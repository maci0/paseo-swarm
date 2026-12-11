import type { PluginServerContext } from "@getpaseo/plugin/server";
import { existsSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { readAgySwarms } from "./server/agy";
import { renderSwarmGif } from "./server/gif";
import type { TimelineEntryLike } from "./server/native";
import { type AgentLike, buildPaseoSwarm, childrenByParent, descendants, parentOf } from "./server/paseo";
import { type Swarm, type SwarmSummary, exportGifRpc, getSwarmRpc, listSwarmsRpc } from "./shared/swarm";

type Paseo = Parameters<Parameters<PluginServerContext["handle"]>[1]>[1]["paseo"];

const PAGE_LIMIT = 200;
const TIMELINE_TAIL = 400;
/** Roots idle longer than this are not scanned for native subagents. */
const RECENT_MS = 7 * 24 * 3600 * 1000;

interface CachedTimeline {
  readonly updatedAt: string;
  readonly entries: readonly TimelineEntryLike[];
}

export default function contribute(server: PluginServerContext) {
  const timelines = new Map<string, CachedTimeline>();

  async function listAgents(paseo: Paseo): Promise<(AgentLike & { updatedAt: string; internal?: boolean })[]> {
    const out = [];
    let cursor: string | undefined;
    do {
      const page = await paseo.agents.list({ includeBackground: true, page: { limit: PAGE_LIMIT, cursor } });
      out.push(...page.entries.map((e) => e.agent));
      cursor = page.pageInfo.hasMore ? (page.pageInfo.nextCursor ?? undefined) : undefined;
    } while (cursor);
    return out.filter((a) => !a.internal);
  }

  /** Re-reads a timeline only when the agent changed since the cached read. */
  async function timelineOf(paseo: Paseo, a: { id: string; updatedAt: string }) {
    const hit = timelines.get(a.id);
    if (hit?.updatedAt === a.updatedAt) return hit.entries;
    const page = await paseo.agents.ref(a.id).timeline.refetch({ direction: "tail", limit: TIMELINE_TAIL });
    timelines.set(a.id, { updatedAt: a.updatedAt, entries: page.entries });
    return page.entries;
  }

  async function paseoSwarms(paseo: Paseo): Promise<Swarm[]> {
    const agents = await listAgents(paseo);
    const children = childrenByParent(agents);
    const now = Date.now();
    const roots = agents.filter(
      (a) => !parentOf(a) && !a.archivedAt && (children.has(a.id) || now - Date.parse(a.updatedAt) < RECENT_MS),
    );
    const swarms = await Promise.all(
      roots.map(async (root) => {
        const tree = descendants(root, children) as typeof agents;
        const lines = new Map(await Promise.all(tree.map(async (a) => [a.id, await timelineOf(paseo, a)] as const)));
        return buildPaseoSwarm(root, tree, lines);
      }),
    );
    // A lone agent with no Paseo or native subagents is not a swarm.
    return swarms.filter((s) => s.members.length > 1);
  }

  async function allSwarms(paseo: Paseo): Promise<Swarm[]> {
    const [paseoSide, agySide] = await Promise.all([paseoSwarms(paseo), Promise.resolve(readAgySwarms())]);
    return [...agySide, ...paseoSide];
  }

  server.handle(listSwarmsRpc, async (_input, { paseo }) => {
    const swarms: SwarmSummary[] = (await allSwarms(paseo)).map((s) => ({
      id: s.id,
      source: s.source,
      title: s.title,
      coordinator: s.coordinator,
      members: s.members.length,
      working: s.members.filter((m) => m.state === "working").length,
      posts: s.posts.length,
      updated: s.posts.at(-1)?.time ?? "",
    }));
    swarms.sort((a, b) => b.working - a.working || b.updated.localeCompare(a.updated));
    return { swarms };
  });

  server.handle(getSwarmRpc, async ({ id }, { paseo }) => {
    // shortcut: rebuilds every swarm to answer for one; index by id if hosts with many agents get slow.
    return { swarm: (await allSwarms(paseo)).find((s) => s.id === id) ?? null };
  });

  server.handle(exportGifRpc, async ({ id }, { paseo }) => {
    const swarm = (await allSwarms(paseo)).find((s) => s.id === id);
    if (!swarm) throw new Error("Swarm not found");
    const downloads = join(homedir(), "Downloads");
    const slug = swarm.title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "swarm";
    const path = join(existsSync(downloads) ? downloads : homedir(), `${slug}-${Date.now()}.gif`);
    writeFileSync(path, renderSwarmGif(swarm));
    return { path };
  });

  return () => timelines.clear();
}
