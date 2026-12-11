import type { PluginServerContext } from "@getpaseo/plugin/server";
import { randomUUID } from "node:crypto";
import { closeSync, existsSync, fsyncSync, linkSync, openSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { agyRawFiles, agyViewFile, readAgySwarms } from "./server/agy";
import { watchAgyList, watchAgySwarm } from "./server/agy-watch";
import { lastExchange, sendToAgy } from "./server/agysend";
import { ART, BEDS } from "./server/art";
import { renderSwarmGif } from "./server/gif";
import { type PaseoApi, buildPaseoSwarmsFromAgents, createPaseoCache, listAllAgents, runPaseoWatch } from "./server/paseo-watch";
import { seenStore, stateDir } from "./server/seen";
import {
  type Member,
  PARTY_SIZE,
  type Swarm,
  type SwarmSummary,
  assetsRpc,
  bedsRpc,
  byUrgency,
  dedupeNarratorPage,
  exportGifRpc,
  fileRpc,
  getSwarmRpc,
  listSwarmsRpc,
  pickSheets,
  rawRpc,
  seenRpc,
  sendRpc,
  watchSwarmSub,
  watchSwarmsSub,
} from "./shared/swarm";

const PARTY_ORDER: Record<Member["state"], number> = { working: 0, waiting: 1, killed: 2 };
// Compiled once at module load: the slug replaces run per export call, not per regex compile.
const SLUG_NON_ALNUM = /[^a-z0-9]+/g;
const SLUG_EDGE_DASH = /^-|-$/g;

function summarizeSwarms(read: readonly Swarm[]): SwarmSummary[] {
  // One pass per swarm: counts, providers and the party buckets share a single member scan.
  // Built in place (no intermediate array for the sort to copy): the watch path re-summarizes
  // the whole list on every debounced file change.
  const out: SwarmSummary[] = new Array(read.length);
  for (let i = 0; i < read.length; i++) {
    const s = read[i]!;
    let members = 0;
    let working = 0;
    let alerts = 0;
    let needsYou = 0;
    const providers: string[] = [];
    // Party candidates bucketed by state rank; taking the top PARTY_SIZE in rank order
    // preserves the old stable sort, so ties keep member order within a bucket.
    const buckets: Member[][] = [[], [], []];
    for (const m of s.members) {
      // `providers` is a handful of names (providers a swarm runs), so a linear
      // `includes` skips the per-swarm Set allocation this rescan does per reply.
      if (!providers.includes(m.provider)) providers.push(m.provider);
      if (m.alert !== null) alerts++;
      if (m.needsYou) needsYou++;
      if (m.support) continue;
      members++;
      if (m.state === "working") working++;
      // Only the first PARTY_SIZE per rank can reach the party (the drain below stops
      // there), so later same-rank members pay neither the push nor the bucket scan.
      if (m.name !== s.coordinator) {
        const bucket = buckets[PARTY_ORDER[m.state]]!;
        if (bucket.length < PARTY_SIZE) bucket.push(m);
      }
    }
    const party: { name: string; state: Member["state"] }[] = [];
    for (const bucket of buckets) {
      for (const m of bucket) {
        if (party.length >= PARTY_SIZE) break;
        party.push({ name: m.name, state: m.state });
      }
      if (party.length >= PARTY_SIZE) break;
    }
    out[i] = {
      id: s.id,
      source: s.source,
      title: s.title,
      workspace: s.workspace,
      coordinator: s.coordinator,
      members,
      working,
      alerts,
      needsYou,
      providers,
      party,
      posts: s.posts.length,
      updated: s.posts.at(-1)?.time ?? "",
    };
  }
  return out.sort(byUrgency);
}

function waitUntilAborted(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
}

/**
 * Serializes pushes for one subscriber so rapid updates arrive in order and stop on abort.
 * Every event is a full snapshot of the same stream (list or one swarm), so while a push is
 * in flight only the newest pending event matters: coalescing to it keeps memory bounded when
 * producers outpace a slow consumer, instead of chaining one promise (and retained event) per update.
 */
function makePusher<T>(push: (event: T) => Promise<void>, signal: AbortSignal): (event: T) => void {
  let pending: T | undefined;
  let hasPending = false;
  let pumping = false;
  const pump = async () => {
    if (pumping) return;
    pumping = true;
    try {
      while (hasPending && !signal.aborted) {
        const event = pending as T;
        pending = undefined;
        hasPending = false;
        try {
          await push(event);
        } catch {
          // A dropped snapshot is superseded by the next one; keep the stream alive.
        }
      }
    } finally {
      pending = undefined;
      hasPending = false;
      pumping = false;
    }
  };
  return (event: T) => {
    pending = event;
    hasPending = true;
    void pump();
  };
}

export interface SwarmServerOptions {
  readonly agyRoot?: string;
  readonly sendLogs?: string;
  readonly seenPath?: string;
  readonly exportDir?: string;
  readonly debounceMs?: number;
  readonly stuckMs?: number;
  readonly settleMs?: number;
  readonly onAgyRead?: (id?: string) => void;
  readonly onAgyScan?: () => void;
}

export function registerSwarmServer(server: PluginServerContext, options: SwarmServerOptions = {}) {
  // One cache shared by one-shot reads (list/get/export). Builds are serialized through
  // `buildLock`: timelineOf/buildPaseoSwarmsFromAgents read-then-write `timelines`/`built`
  // across awaits, so concurrent one-shots could let a slow stale fetch overwrite fresher
  // entries (then served as cache hits) and duplicate every timeline fetch.
  const cache = createPaseoCache();
  let buildLock: Promise<void> = Promise.resolve();
  const serializedBuild = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = buildLock.then(fn);
    buildLock = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };
  let exportSeq = 0;
  const seen = seenStore(options.seenPath);
  const sendLogs = options.sendLogs ?? join(stateDir(), "agy-send");

  async function paseoSwarms(paseo: PaseoApi, onlyRoot?: string): Promise<Swarm[]> {
    // List inside the lock so snapshots are built in the order they were taken.
    return serializedBuild(async () => {
      const agents = await listAllAgents(paseo);
      const { swarms } = await buildPaseoSwarmsFromAgents(paseo, cache, agents, onlyRoot, { stuckMs: options.stuckMs });
      return swarms;
    });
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
    // A watch owns its cache: sharing the one-shot cache let a long-lived watch's rebuilds
    // race one-shot builds on the same maps (see `serializedBuild` above).
    await runPaseoWatch(
      paseo,
      createPaseoCache(),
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
    // Per-subscription page dedupe (see dedupeNarratorPage): the first push and every page
    // change carry the page in full; unchanged repeats carry "" and the client restores its
    // last full page. Paseo swarms have no page (always null), so they pass through untouched.
    let sentPage: string | null = null;
    const emitSwarm = (update: Parameters<typeof emit>[0]) => {
      const deduped = dedupeNarratorPage(sentPage, update);
      sentPage = deduped.sent;
      emit(deduped.event);
    };
    if (id.startsWith("agy:")) {
      const stop = watchAgySwarm(id, (update) => emitSwarm(update), {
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
        createPaseoCache(),
        signal,
        (swarms) => ({ swarm: swarms[0] ?? null, exchange: null }),
        emitSwarm,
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
    const slug = swarm.title.toLowerCase().replace(SLUG_NON_ALNUM, "-").replace(SLUG_EDGE_DASH, "").slice(0, 60) || "swarm";
    const dir = options.exportDir ?? (existsSync(downloads) ? downloads : homedir());
    const gif = renderSwarmGif(swarm);
    // Date.now() alone collides for concurrent exports in the same millisecond (both would
    // write the same path). Write a uniquely named temp in the same directory, then hard-link
    // it into place: link fails with EEXIST instead of overwriting, and a crash mid-write
    // leaves only the temp behind, never a partial GIF at the returned path.
    for (let attempt = 0; attempt < 10; attempt++) {
      // Wrap the sequence rather than letting it cross 2^53 (where ++ stops changing it):
      // two exports in the same ms would then differ only by the random suffix, still unique,
      // but a wrapped seq keeps names short and the counter honest indefinitely.
      exportSeq = exportSeq >= Number.MAX_SAFE_INTEGER ? 1 : exportSeq + 1;
      const name = `${slug}-${Date.now()}-${exportSeq}-${randomUUID().slice(0, 8)}.gif`;
      const path = join(dir, name);
      const tmp = join(dir, `.${name}.tmp`);
      let tmpWritten = false;
      try {
        writeFileSync(tmp, gif, { flag: "wx" });
        tmpWritten = true;
        // fsync before link: without it a power loss can rename-in a
        // zero-length GIF at the returned path (the seen.json pattern).
        const fd = openSync(tmp, "r");
        try { fsyncSync(fd); } finally { closeSync(fd); }
        linkSync(tmp, path);
        // fsync the parent directory: the file sync above does not persist
        // the new directory entry, so a power loss could drop the export
        // even though write+link succeeded. Best-effort where unsupported.
        try {
          const dfd = openSync(dirname(path), "r");
          try { fsyncSync(dfd); } finally { closeSync(dfd); }
        } catch { /* directory sync unavailable: file sync above still bounds the loss */ }
        try {
          unlinkSync(tmp);
        } catch {
          // The export itself is already complete at the final path.
        }
        return { path };
      } catch (e) {
        if (tmpWritten) {
          try {
            unlinkSync(tmp);
          } catch {}
        }
        if ((e as { code?: unknown })?.code !== "EEXIST" || attempt === 9) throw e;
      }
    }
    throw new Error("Could not allocate a unique GIF file name");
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

  server.handle(assetsRpc, async ({ sheets }) => ({ images: pickSheets(ART, sheets) }));
  server.handle(bedsRpc, async ({ beds }) => ({ images: pickSheets(BEDS, beds) }));

  return () => {
    cache.timelines.clear();
    cache.built.clear();
  };
}

export default function contribute(server: PluginServerContext) {
  return registerSwarmServer(server);
}
