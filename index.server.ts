import type { PluginServerContext } from "@getpaseo/plugin/server";
import { existsSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { agyRawFiles, agyViewFile, readAgySwarms } from "./server/agy";
import { ART } from "./server/art";
import { renderSwarmGif } from "./server/gif";
import { lastExchange, sendToAgy } from "./server/agysend";
import { seenStore, stateDir } from "./server/seen";
import { type Entry, mergeTail } from "./server/timeline";
import { type AgentLike, buildPaseoSwarm, childrenByParent, descendants, isStuck, parentOf } from "./server/paseo";
import { type Member, PARTY_SIZE, type Swarm, type SwarmSummary, assetsRpc, byUrgency, exportGifRpc, fileRpc, getSwarmRpc, listSwarmsRpc, rawRpc, seenRpc, sendRpc } from "./shared/swarm";

type Paseo = Parameters<Parameters<PluginServerContext["handle"]>[1]>[1]["paseo"];

const PAGE_LIMIT = 200;
const TIMELINE_PAGE = 400;
/** Per-agent history cap; past it the oldest entries drop off the board. */
const TIMELINE_MAX = 6000;
/** Roots idle longer than this are not scanned for native subagents. */
const RECENT_MS = 7 * 24 * 3600 * 1000;


/** "project" or "project / workspace" when the workspace has its own name. */
function workspaceLabel(p: { projectName: string; workspaceName?: string | null }): string {
  const ws = p.workspaceName?.trim();
  return ws && ws !== p.projectName ? `${p.projectName} / ${ws}` : p.projectName;
}
interface CachedTimeline {
  readonly updatedAt: string;
  readonly epoch: string;
  readonly entries: readonly Entry[];
}

export default function contribute(server: PluginServerContext) {
  const timelines = new Map<string, CachedTimeline>();
  /** Per root: the last built swarm and the agent records it was built from. */
  const built = new Map<string, { key: string; swarm: Swarm }>();
  const seen = seenStore();
  const sendLogs = join(stateDir(), "agy-send");

  async function listAgents(paseo: Paseo): Promise<(AgentLike & { updatedAt: string; internal?: boolean })[]> {
    const out = [];
    let cursor: string | undefined;
    do {
      const page = await paseo.agents.list({ includeBackground: true, page: { limit: PAGE_LIMIT, cursor } });
      out.push(...page.entries.map((e) => ({ ...e.agent, workspace: workspaceLabel(e.project) })));
      cursor = page.pageInfo.hasMore ? (page.pageInfo.nextCursor ?? undefined) : undefined;
    } while (cursor);
    return out.filter((a) => !a.internal);
  }

  /** Re-reads a timeline only when the agent changed, fetching just the tail when it joins the held history. */
  async function timelineOf(paseo: Paseo, a: { id: string; updatedAt: string }) {
    const hit = timelines.get(a.id);
    if (hit?.updatedAt === a.updatedAt) return hit.entries;
    const ref = paseo.agents.ref(a.id).timeline;
    let page = await ref.refetch({ direction: "tail", limit: TIMELINE_PAGE });
    let entries = mergeTail(hit, page);
    if (!entries) {
      entries = [...page.entries];
      while (page.hasOlder && page.startCursor && entries.length < TIMELINE_MAX) {
        page = await ref.refetch({ direction: "before", cursor: page.startCursor, limit: TIMELINE_PAGE });
        entries = [...page.entries, ...entries];
      }
    }
    entries = entries.slice(-TIMELINE_MAX);
    timelines.set(a.id, { updatedAt: a.updatedAt, epoch: page.epoch, entries });
    return entries;
  }

  async function paseoSwarms(paseo: Paseo, onlyRoot?: string): Promise<Swarm[]> {
    const agents = await listAgents(paseo);
    const children = childrenByParent(agents);
    const now = Date.now();
    const roots = agents.filter((a) =>
      onlyRoot !== undefined
        ? a.id === onlyRoot
        : !parentOf(a) && !a.archivedAt && (children.has(a.id) || now - Date.parse(a.updatedAt) < RECENT_MS),
    );
    const swarms = await Promise.all(
      roots.map(async (root) => {
        const tree = descendants(root, children) as typeof agents;
        // Same records (so the same timelines, cached by updatedAt) and stuck flags build the same swarm.
        const key = JSON.stringify(tree.map((a) => [a, isStuck(a, now)]));
        const hit = built.get(root.id);
        if (hit?.key === key) return hit.swarm;
        const lines = new Map(await Promise.all(tree.map(async (a) => [a.id, await timelineOf(paseo, a)] as const)));
        const swarm = buildPaseoSwarm(root, tree, lines, now);
        built.set(root.id, { key, swarm });
        return swarm;
      }),
    );
    if (onlyRoot === undefined) for (const id of built.keys()) if (!roots.some((r) => r.id === id)) built.delete(id);
    // A lone agent with no Paseo or native subagents is not a swarm.
    return swarms.filter((s) => s.members.length > 1);
  }

  /** Builds only the swarm asked for: one agy dir, or one Paseo root's tree. */
  async function swarmById(paseo: Paseo, id: string): Promise<Swarm | null> {
    if (id.startsWith("agy:")) return readAgySwarms(undefined, id)[0] ?? null;
    if (id.startsWith("paseo:")) return (await paseoSwarms(paseo, id.slice("paseo:".length)))[0] ?? null;
    return null;
  }

  const PARTY_ORDER: Record<Member["state"], number> = { working: 0, waiting: 1, killed: 2 };

  server.handle(listSwarmsRpc, async ({ source }, { paseo }) => {
    const read = source === "antigravity" ? readAgySwarms() : await paseoSwarms(paseo);
    const swarms: SwarmSummary[] = read.map((s) => ({
      id: s.id,
      source: s.source,
      title: s.title,
      workspace: s.workspace,
      coordinator: s.coordinator,
      members: s.members.filter((m) => !m.support).length,
      working: s.members.filter((m) => !m.support && m.state === "working").length,
      alerts: s.members.filter((m) => m.alert !== null).length,
      needsYou: s.members.filter((m) => m.needsYou).length,
      providers: [...new Set(s.members.map((m) => m.provider))],
      party: s.members
        .filter((m) => m.name !== s.coordinator && !m.support)
        .sort((a, b) => PARTY_ORDER[a.state] - PARTY_ORDER[b.state])
        .slice(0, PARTY_SIZE)
        .map((m) => ({ name: m.name, state: m.state })),
      posts: s.posts.length,
      updated: s.posts.at(-1)?.time ?? "",
    }));
    return { swarms: swarms.sort(byUrgency) };
  });

  server.handle(getSwarmRpc, async ({ id }, { paseo }) => {
    return { swarm: await swarmById(paseo, id), exchange: lastExchange(id, sendLogs) };
  });

  server.handle(exportGifRpc, async ({ id }, { paseo }) => {
    const swarm = await swarmById(paseo, id);
    if (!swarm) throw new Error("Swarm not found");
    const downloads = join(homedir(), "Downloads");
    const slug = swarm.title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "swarm";
    const path = join(existsSync(downloads) ? downloads : homedir(), `${slug}-${Date.now()}.gif`);
    writeFileSync(path, renderSwarmGif(swarm));
    return { path };
  });

  server.handle(rawRpc, async ({ id }, { paseo }) => {
    if (id.startsWith("agy:")) return { files: agyRawFiles(id) };
    const s = await swarmById(paseo, id);
    if (!s) throw new Error("Swarm not found.");
    // Paseo swarms have no files of their own; show what the tabs are drawn from.
    return { files: [{ name: "swarm.json", text: JSON.stringify(s, null, 2), truncated: false }] };
  });

  server.handle(sendRpc, async ({ id, text }, { paseo }) => {
    if (id.startsWith("agy:")) await sendToAgy(id, text, sendLogs);
    else await paseo.agents.ref(id.slice("paseo:".length)).send(text);
    return { ok: true as const };
  });

  server.handle(fileRpc, async ({ id, path }) => {
    if (!id.startsWith("agy:")) throw new Error("Only Antigravity narrator views link files.");
    return agyViewFile(id, path);
  });

  server.handle(seenRpc, async ({ id, seq }) => ({ previous: seen.mark(id, seq) }));

  server.handle(assetsRpc, async () => ({ images: ART }));

  return () => {
    timelines.clear();
    built.clear();
  };
}
