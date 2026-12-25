import type { PluginServerContext } from "@getpaseo/plugin/server";
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, fsyncSync, linkSync, openSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { agyRawFiles, agyViewFile, readAgySwarms } from "./server/agy";
import { watchAgyList, watchAgySwarm } from "./server/agy-watch";
import { lastExchange, sendToAgy } from "./server/agysend";
import { ART, BEDS } from "./server/art";
import { renderSwarmGif } from "./server/gif";
import { type PaseoApi, buildPaseoSwarmsFromAgents, clearPaseoCache, createPaseoCache, listAllAgents, runPaseoWatch } from "./server/paseo-watch";
import { seenStore, stateDir } from "./server/seen";
import { boardHead } from "./shared/narrator";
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

const NON_ASCII = /[^\x00-\x7f]/;
const SLUG_NON_ALNUM = /[^a-z0-9]+/g;
const SLUG_EDGE_DASH = /^-|-$/g;
const SLUG_TRAILING_DASH = /-$/;
/** UTF-8 bytes of swarm.json the Raw tab shows: the cap server/agy.ts puts on its files. */
const RAW_JSON_MAX = 256 * 1024;
const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });
/** The swarm as JSON, cut to its last RAW_JSON_MAX bytes without splitting a character. */
function boundedSwarmJson(s: Swarm): { text: string; truncated: boolean } {
  const text = JSON.stringify(s);
  // A char is at most 4 bytes, and exactly 1 in ASCII text: both cases skip the encode.
  if (text.length <= RAW_JSON_MAX / 4) return { text, truncated: false };
  if (!NON_ASCII.test(text)) {
    return text.length > RAW_JSON_MAX
      ? { text: text.slice(text.length - RAW_JSON_MAX), truncated: true }
      : { text, truncated: false };
  }
  const bytes = utf8Encoder.encode(text);
  if (bytes.length <= RAW_JSON_MAX) return { text, truncated: false };
  let start = bytes.length - RAW_JSON_MAX;
  // Skip continuation bytes (10xxxxxx).
  while ((bytes[start]! & 0xc0) === 0x80) start++;
  return { text: utf8Decoder.decode(bytes.subarray(start)), truncated: true };
}

/** List rows, most urgent first. */
function summarizeSwarms(read: readonly Swarm[]): SwarmSummary[] {
  const out: SwarmSummary[] = new Array(read.length);
  for (let i = 0; i < read.length; i++) {
    const s = read[i]!;
    let members = 0;
    let working = 0;
    let alerts = 0;
    let needsYou = 0;
    const providers: string[] = [];
    const coordinator = s.coordinator;
    const lastPost = s.posts.at(-1);
    const lastControl = s.controls.at(-1);
    // The party: working members first, then waiting, then retired, in member order.
    const buckets: Member[][] = [[], [], []];
    const memberList = s.members;
    for (let mi = 0; mi < memberList.length; mi++) {
      const m = memberList[mi]!;
      if (!providers.includes(m.provider)) providers.push(m.provider);
      if (m.alert !== null) alerts++;
      if (m.needsYou) needsYou++;
      const rank = m.state === "working" ? 0 : m.state === "waiting" ? 1 : 2;
      if (m.support) continue;
      members++;
      if (rank === 0) working++;
      if (m.name !== coordinator) {
        const bucket = buckets[rank]!;
        if (bucket.length < PARTY_SIZE) bucket.push(m);
      }
    }
    const party: { name: string; state: Member["state"] }[] = [];
    for (let rank = 0; rank < buckets.length; rank++) {
      const remaining = PARTY_SIZE - party.length;
      if (remaining <= 0) break;
      const bucket = buckets[rank]!;
      const take = Math.min(bucket.length, remaining);
      for (let j = 0; j < take; j++) {
        const m = bucket[j]!;
        party.push({ name: m.name, state: m.state });
      }
    }
    out[i] = {
      id: s.id,
      source: s.source,
      title: s.title,
      workspace: s.workspace,
      coordinator,
      members,
      working,
      alerts,
      needsYou,
      providers,
      party,
      posts: s.posts.length + s.controls.length,
      updated: ((lastControl?.seq ?? 0) > (lastPost?.seq ?? 0) ? lastControl : lastPost)?.time ?? "",
    };
  }
  return out.sort(byUrgency);
}

function waitUntilAborted(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
}

/**
 * Pushes one subscriber's snapshots in order, one at a time, until `signal` aborts. While a push is
 * in flight only the newest later snapshot is kept, since each replaces the last. A failed
 * `prepare` or push drops that snapshot and the stream goes on.
 *
 * `prepare` runs as a snapshot is delivered, not when it is queued, so state carried from one event
 * to the next follows what the client got. Its `commit` runs only after the push succeeded and the
 * subscription is still live. Exported for tests.
 */
export function makePusher<T, U = T>(
  push: (event: U) => Promise<void>,
  signal: AbortSignal,
  prepare?: (event: T) => { event: U; commit: () => void },
): (event: T) => void {
  let pending: T | undefined;
  let hasPending = false;
  let pumping = false;
  const pump = async () => {
    if (pumping) return;
    pumping = true;
    try {
      while (hasPending && !signal.aborted) {
        const raw = pending as T;
        pending = undefined;
        hasPending = false;
        let event = raw as unknown as U;
        let commit: (() => void) | undefined;
        if (prepare) {
          let prepared: { event: U; commit: () => void };
          try {
            prepared = prepare(raw);
          } catch {
            console.error("pusher: prepare failed; snapshot dropped (no commit)");
            continue;
          }
          event = prepared.event;
          commit = prepared.commit;
        }
        try {
          await push(event);
        } catch {
          console.error("pusher: push failed; snapshot dropped (no commit)");
          continue;
        }
        if (commit && !signal.aborted) {
          try {
            commit();
          } catch {
            console.error("pusher: commit failed after delivery; dedupe state not advanced");
          }
        }
      }
    } finally {
      // An event queued from inside push, prepare or commit is kept unless the subscription is dead.
      if (signal.aborted) {
        pending = undefined;
        hasPending = false;
      }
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
  readonly agyRoot?: string | undefined;
  readonly sendLogs?: string | undefined;
  readonly seenPath?: string | undefined;
  readonly exportDir?: string | undefined;
  readonly debounceMs?: number | undefined;
  readonly stuckMs?: number | undefined;
  readonly settleMs?: number | undefined;
  readonly onAgyRead?: ((id?: string) => void) | undefined;
  readonly onAgyScan?: (() => void) | undefined;
}

/** Registers every handler; returns the teardown. */
export function registerSwarmServer(server: PluginServerContext, options: SwarmServerOptions = {}) {
  /** One-shot reads of a single swarm. Apart from the list's, because a build evicts every tree it does not cover. */
  const cache = createPaseoCache();
  /** Kept between list subscriptions, so only the first open reads every timeline whole. */
  const listCache = createPaseoCache();
  let listReaders = 0;
  /**
   * Runs a read of the Paseo list. When the last one ends only the built swarms are kept, since the
   * timelines can take hundreds of MB: a reopen then re-reads just the swarms that changed.
   */
  const readingList = async <T>(read: () => Promise<T>): Promise<T> => {
    listReaders++;
    try {
      return await read();
    } finally {
      if (--listReaders === 0) listCache.timelines.clear();
    }
  };
  let buildLock: Promise<void> = Promise.resolve();
  /** One-shot reads build one at a time, so a slow older build never replaces a newer one. */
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
    // List inside the lock: builds then run in the order their listings were taken.
    return serializedBuild(async () => {
      const agents = await listAllAgents(paseo);
      const { swarms } = await buildPaseoSwarmsFromAgents(paseo, onlyRoot === undefined ? listCache : cache, agents, onlyRoot, { stuckMs: options.stuckMs });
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
    const read = source === "antigravity" ? readAgySwarms(options.agyRoot) : await readingList(() => paseoSwarms(paseo));
    return { swarms: summarizeSwarms(read) };
  });

  server.handle(watchSwarmsSub, async ({ source }, { paseo, push, signal }) => {
    const emit = makePusher<Swarm[], { swarms: SwarmSummary[] }>(
      push,
      signal,
      (raw): { event: { swarms: SwarmSummary[] }; commit: () => void } => ({ event: { swarms: summarizeSwarms(raw) }, commit: () => {} }),
    );
    if (source === "antigravity") {
      const stop = watchAgyList((swarms) => emit(swarms), {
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
    await readingList(() =>
      runPaseoWatch(paseo, listCache, signal, (swarms) => swarms, emit, { debounceMs: options.debounceMs, stuckMs: options.stuckMs }),
    );
  });

  server.handle(getSwarmRpc, async ({ id }, { paseo }) => {
    return { swarm: await swarmById(paseo, id), exchange: lastExchange(id, sendLogs) };
  });

  server.handle(watchSwarmSub, async ({ id }, { paseo, push, signal }) => {
    // The last narrator page this subscriber received: a page is sent in full once per change, and an
    // unchanged one as "" (see dedupeNarratorPage).
    let sentPage: string | null = null;
    const emitDeduped = makePusher<Parameters<typeof dedupeNarratorPage>[1]>(push, signal, (update) => {
      const deduped = dedupeNarratorPage(sentPage, update);
      return {
        event: deduped.event,
        commit: () => {
          sentPage = deduped.sent;
        },
      };
    });
    if (id.startsWith("agy:")) {
      const stop = watchAgySwarm(id, (update) => emitDeduped(update), {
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
        emitDeduped,
        { onlyRoot: rootId, debounceMs: options.debounceMs, stuckMs: options.stuckMs },
      );
      return;
    }
    emitDeduped({ swarm: null, exchange: null });
    await waitUntilAborted(signal);
  });

  server.handle(exportGifRpc, async ({ id }, { paseo }) => {
    const swarm = await swarmById(paseo, id);
    if (!swarm) throw new Error("Swarm not found");
    // The cut at 60 can end in a dash.
    const slug = swarm.title.toLowerCase().replace(SLUG_NON_ALNUM, "-").replace(SLUG_EDGE_DASH, "").slice(0, 60).replace(SLUG_TRAILING_DASH, "") || "swarm";
    const home = homedir();
    const downloads = join(home, "Downloads");
    let dir = options.exportDir ?? (existsSync(downloads) ? downloads : home);
    const gif = renderSwarmGif(swarm);
    // Written to a temp file and hard-linked into place: a crash leaves no partial GIF at the final
    // path, and link refuses to overwrite.
    const stamp = Date.now();
    for (let attempt = 0; attempt < 10; attempt++) {
      exportSeq = exportSeq >= Number.MAX_SAFE_INTEGER ? 1 : exportSeq + 1;
      const name = `${slug}-${stamp}-${exportSeq}-${randomBytes(4).toString("hex")}.gif`;
      const path = join(dir, name);
      const tmp = join(dir, `.${name}.tmp`);
      try {
        writeFileSync(tmp, gif, { flag: "wx" });
        // Writable: fsync on a read-only fd does not reliably flush the write.
        const fd = openSync(tmp, "r+");
        try { fsyncSync(fd); } finally { closeSync(fd); }
        linkSync(tmp, path);
        const parentDir = dirname(path);
        try {
          // The new directory entry needs its own fsync.
          const dfd = openSync(parentDir, "r");
          try { fsyncSync(dfd); } finally { closeSync(dfd); }
        } catch { console.error(`export: directory sync for ${parentDir} failed; GIF entry durability rests on the file fsync alone`); }
        try {
          unlinkSync(tmp);
        } catch {
          console.error(`export: temp cleanup for ${tmp} failed after link; GIF at ${path} is complete but temp may linger`);
        }
        return { path };
      } catch (e) {
        const code = (e as { code?: unknown })?.code;
        try {
          // A write that failed part way leaves its temp too. The random name makes it this call's own.
          rmSync(tmp, { force: true });
        } catch {
          console.error(`export: temp cleanup for ${tmp} failed; export failure above still decides and temp may linger`);
        }
        // Downloads vanished after the check above: use the home folder. An explicit exportDir's errors surface.
        if (options.exportDir === undefined && dir === downloads && (code === "ENOENT" || code === "ENOTDIR")) {
          dir = home;
          continue;
        }
        if (code !== "EEXIST" || attempt === 9) throw e;
      }
    }
    throw new Error("Could not allocate a unique GIF file name");
  });

  server.handle(rawRpc, async ({ id }, { paseo }) => {
    if (id.startsWith("agy:")) return { files: agyRawFiles(id, options.agyRoot) };
    const s = await swarmById(paseo, id);
    if (!s) throw new Error("Swarm not found.");
    // Paseo swarms have no files of their own; show what the tabs are drawn from.
    const { text, truncated } = boundedSwarmJson(s);
    return { files: [{ name: "swarm.json", text, truncated }] };
  });

  server.handle(sendRpc, async ({ id, text }, { paseo }) => {
    if (id.startsWith("agy:")) await sendToAgy(id, text, sendLogs, options.agyRoot);
    else if (id.startsWith("paseo:")) await paseo.agents.ref(id.slice("paseo:".length)).send(text);
    else throw new Error("Swarm not found.");
    return { ok: true as const };
  });

  server.handle(fileRpc, async ({ id, path }) => {
    if (!id.startsWith("agy:")) throw new Error("Only Antigravity narrator views link files.");
    return agyViewFile(id, path, options.agyRoot);
  });

  server.handle(seenRpc, async ({ id, seq }, { paseo }) => {
    const swarm = await swarmById(paseo, id);
    // The cursor only moves forward, so a seq past the board would hide every later "New" divider.
    const head = swarm ? boardHead(swarm) : 0;
    return { previous: seen.mark(id, Math.min(seq, head)) };
  });

  server.handle(assetsRpc, async ({ sheets }) => ({ images: pickSheets(ART, sheets) }));
  server.handle(bedsRpc, async ({ beds }) => ({ images: pickSheets(BEDS, beds) }));

  return () => {
    clearPaseoCache(cache);
    clearPaseoCache(listCache);
  };
}

export default function contribute(server: PluginServerContext) {
  return registerSwarmServer(server);
}
