import type { PaseoApi } from "@getpaseo/client";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { existsSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { agyRawFiles, agyViewFile, readAgySwarms } from "./server/agy";
import { watchAgyList, watchAgySwarm } from "./server/agy-watch";
import { lastExchange, sendToAgy } from "./server/agysend";
import { ART } from "./server/art";
import { renderSwarmGif } from "./server/gif";
import { buildPaseoSwarmsFromAgents, createPaseoCache, listAllAgents, runPaseoWatch } from "./server/paseo-watch";
import { seenStore, stateDir } from "./server/seen";
import {
  type Member,
  PARTY_SIZE,
  type Swarm,
  type SwarmSummary,
  assetsRpc,
  byUrgency,
  exportGifRpc,
  fileRpc,
  getSwarmRpc,
  listSwarmsRpc,
  rawRpc,
  seenRpc,
  sendRpc,
  watchSwarmSub,
  watchSwarmsSub,
} from "./shared/swarm";

const PARTY_ORDER: Record<Member["state"], number> = { working: 0, waiting: 1, killed: 2 };

function summarizeSwarms(read: readonly Swarm[]): SwarmSummary[] {
  return read
    .map((s) => ({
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
    }))
    .sort(byUrgency);
}

function waitUntilAborted(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
}

/** Serializes pushes for one subscriber so rapid updates arrive in order and stop on abort. */
function makePusher<T>(push: (event: T) => Promise<void>, signal: AbortSignal): (event: T) => void {
  let chain = Promise.resolve();
  return (event: T) => {
    chain = chain
      .then(() => (signal.aborted ? undefined : push(event)))
      .catch(() => {});
  };
}

export interface SwarmServerOptions {
  readonly agyRoot?: string;
  readonly sendLogs?: string;
  readonly seenPath?: string;
  readonly debounceMs?: number;
  readonly stuckMs?: number;
  readonly settleMs?: number;
  readonly onAgyRead?: (id?: string) => void;
  readonly onAgyScan?: () => void;
}

export function registerSwarmServer(server: PluginServerContext, options: SwarmServerOptions = {}) {
  const cache = createPaseoCache();
  const seen = seenStore(options.seenPath);
  const sendLogs = options.sendLogs ?? join(stateDir(), "agy-send");

  async function paseoSwarms(paseo: PaseoApi, onlyRoot?: string): Promise<Swarm[]> {
    const agents = await listAllAgents(paseo);
    const { swarms } = await buildPaseoSwarmsFromAgents(paseo, cache, agents, onlyRoot, { stuckMs: options.stuckMs });
    return swarms;
  }

  /** Builds only the swarm asked for: one agy dir, or one Paseo root's tree. */
  async function swarmById(paseo: PaseoApi, id: string): Promise<Swarm | null> {
    if (id.startsWith("agy:")) return readAgySwarms(options.agyRoot, id)[0] ?? null;
    if (id.startsWith("paseo:")) return (await paseoSwarms(paseo, id.slice("paseo:".length)))[0] ?? null;
    return null;
  }

  server.handle(listSwarmsRpc, async ({ source }, { paseo }) => {
    const read = source === "antigravity" ? readAgySwarms(options.agyRoot) : await paseoSwarms(paseo);
    return { swarms: summarizeSwarms(read) };
  });

  server.handle(watchSwarmsSub, async ({ source }, { paseo, push, signal }) => {
    const emit = makePusher(push, signal);
    if (source === "antigravity") {
      const stop = watchAgyList((swarms) => emit({ swarms: summarizeSwarms(swarms) }), {
        root: options.agyRoot,
        debounceMs: options.debounceMs,
        stuckMs: options.stuckMs,
        settleMs: options.settleMs,
        onScan: options.onAgyScan,
        onRead: options.onAgyRead ? (id) => options.onAgyRead?.(id) : undefined,
      });
      try {
        await waitUntilAborted(signal);
      } finally {
        stop();
      }
      return;
    }
    await runPaseoWatch(
      paseo,
      cache,
      signal,
      (swarms) => ({ swarms: summarizeSwarms(swarms) }),
      emit,
      { debounceMs: options.debounceMs, stuckMs: options.stuckMs },
    );
  });

  server.handle(getSwarmRpc, async ({ id }, { paseo }) => {
    return { swarm: await swarmById(paseo, id), exchange: lastExchange(id, sendLogs) };
  });

  server.handle(watchSwarmSub, async ({ id }, { paseo, push, signal }) => {
    const emit = makePusher(push, signal);
    if (id.startsWith("agy:")) {
      const stop = watchAgySwarm(id, (update) => emit(update), {
        root: options.agyRoot,
        sendLogs,
        debounceMs: options.debounceMs,
        stuckMs: options.stuckMs,
        settleMs: options.settleMs,
        onRead: options.onAgyRead ? () => options.onAgyRead?.(id) : undefined,
      });
      try {
        await waitUntilAborted(signal);
      } finally {
        stop();
      }
      return;
    }
    if (id.startsWith("paseo:")) {
      const rootId = id.slice("paseo:".length);
      await runPaseoWatch(
        paseo,
        cache,
        signal,
        (swarms) => ({ swarm: swarms[0] ?? null, exchange: null }),
        emit,
        { onlyRoot: rootId, debounceMs: options.debounceMs, stuckMs: options.stuckMs },
      );
      return;
    }
    emit({ swarm: null, exchange: null });
    await waitUntilAborted(signal);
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
    if (id.startsWith("agy:")) return { files: agyRawFiles(id, options.agyRoot) };
    const s = await swarmById(paseo, id);
    if (!s) throw new Error("Swarm not found.");
    // Paseo swarms have no files of their own; show what the tabs are drawn from.
    return { files: [{ name: "swarm.json", text: JSON.stringify(s, null, 2), truncated: false }] };
  });

  server.handle(sendRpc, async ({ id, text }, { paseo }) => {
    if (id.startsWith("agy:")) await sendToAgy(id, text, sendLogs, options.agyRoot);
    else await paseo.agents.ref(id.slice("paseo:".length)).send(text);
    return { ok: true as const };
  });

  server.handle(fileRpc, async ({ id, path }) => {
    if (!id.startsWith("agy:")) throw new Error("Only Antigravity narrator views link files.");
    return agyViewFile(id, path, options.agyRoot);
  });

  server.handle(seenRpc, async ({ id, seq }) => ({ previous: seen.mark(id, seq) }));

  server.handle(assetsRpc, async () => ({ images: ART }));

  return () => {
    cache.timelines.clear();
    cache.built.clear();
  };
}

export default function contribute(server: PluginServerContext) {
  return registerSwarmServer(server);
}
