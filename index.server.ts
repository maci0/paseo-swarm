import type { PluginServerContext } from "@getpaseo/plugin/server";
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, fsyncSync, linkSync, openSync, unlinkSync, writeFileSync } from "node:fs";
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

// Rank lookup lifted out of the per-member loop by the ternary in summarizeSwarms:
// state rank per member is a pure function of m.state (working 0, waiting 1, killed 2).
// The watch party pin (tests/watch.test.ts) covers the exact party output.
// Compiled once at module load: the slug replaces run per export call, not per regex compile.
const NON_ASCII = /[^\x00-\x7f]/;
const SLUG_NON_ALNUM = /[^a-z0-9]+/g;
const SLUG_EDGE_DASH = /^-|-$/g;
const SLUG_TRAILING_DASH = /-$/;
// Cap for the synthetic paseo swarm.json in swarm.raw: a swarm's posts grow unbounded, and
// pretty-printing the whole build was the one raw path with no byte bound (agy files cap at
// RAW_MAX_BYTES in server/agy.ts). Same 256 KiB budget; over it, keep the tail (most recent
// posts) and report truncated, matching the raw view's "showing only its end" for agy tails.
// The budget is bytes (UTF-8), matching the agy byte cap it mirrors: a char-count cap let
// multibyte text (100k "€" = 100k chars but 300KB bytes) sail past untruncated at ~4x the
// budget (worst case 4-byte chars: a 256K-char tail is 1MiB). The tail is cut on a UTF-8
// lead byte below, so it never strands a lone surrogate (a char-slice tail could start
// mid-pair) nor invents a U+FFFD replacement from a mid-character byte cut.
const RAW_JSON_MAX = 256 * 1024;
const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });
function boundedSwarmJson(s: Swarm): { text: string; truncated: boolean } {
  const text = JSON.stringify(s);
  // Char length bounds byte length (<=4 bytes/char): at most RAW_JSON_MAX/4 chars is
  // provably within budget, so the common under-budget case skips the full encode.
  // Between the bound and the budget the encode decides, and is reused for the tail.
  if (text.length <= RAW_JSON_MAX / 4) return { text, truncated: false };
  // ASCII fast lane for provably over-budget strings: char length == byte
  // length, so the last RAW_JSON_MAX chars are byte-exact, decided from the
  // whole-string scan below without the full encode the multibyte lane
  // needs. The scan runs over the whole string, not just the kept tail: a
  // multibyte char before the tail with an ASCII tail still takes the encode
  // lane (bytes > chars, so the last RAW chars are not the last RAW bytes),
  // and that lane's byte-length verdict is unchanged. Under-budget strings
  // in (RAW/4, RAW] also take that path.
  // Same verdict as the charCode scan it replaces (any unit > 0x7f forbids the lane):
  // a non-ASCII regex test runs in the engine's native scan instead of a JS loop over
  // every char of an over-budget string. Byte-exactness is pinned by the lane tests
  // in tests/narrator.test.ts (boundedSwarmJson lanes), which compare full text.
  // ASCII here means bytes == chars, so at most RAW_JSON_MAX chars is provably
  // within budget (returned untruncated) and more is truncated by chars.
  if (!NON_ASCII.test(text)) {
    return text.length > RAW_JSON_MAX
      ? { text: text.slice(text.length - RAW_JSON_MAX), truncated: true }
      : { text, truncated: false };
  }
  const bytes = utf8Encoder.encode(text);
  if (bytes.length <= RAW_JSON_MAX) return { text, truncated: false };
  // Cut on a UTF-8 lead byte (continuation bytes are 10xxxxxx), at most 3 bytes past the
  // budget, then decode once: no lone surrogate (a char-slice tail could start mid-pair)
  // and no U+FFFD from a mid-character cut. Encodes once instead of per tail character.
  let start = bytes.length - RAW_JSON_MAX;
  while ((bytes[start]! & 0xc0) === 0x80) start++;
  return { text: utf8Decoder.decode(bytes.subarray(start)), truncated: true };
}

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
    // Frame-constant for this swarm: read once instead of per member below
    // and again for the summary field (s is a freshly built Swarm).
    const coordinator = s.coordinator;
    const posts = s.posts;
    // Post count read once for the summary: `posts.length` was read for the
    // field and again twice in the updated ternary (the test and the last
    // index), three reads per swarm per summarize. Hoisted verbatim.
    const postCount = posts.length;
    // Party candidates bucketed by state rank; taking the top PARTY_SIZE in rank order
    // preserves the old stable sort, so ties keep member order within a bucket.
    const buckets: Member[][] = [[], [], []];
    // Indexed scan, not a for-of iterator: this runs per swarm per watch delivery, and the
    // party-lane pin (tests/narrator.test.ts summarize party) compares the exact output.
    const memberList = s.members;
    for (let mi = 0; mi < memberList.length; mi++) {
      const m = memberList[mi]!;
      // `providers` is a handful of names (providers a swarm runs), so a linear
      // `includes` skips the per-swarm Set allocation this rescan does per reply.
      // No speed figure is claimed for that choice (none was recorded beside an
      // interleaved base); the pin is the same provider list in first-seen order.
      if (!providers.includes(m.provider)) providers.push(m.provider);
      if (m.alert !== null) alerts++;
      if (m.needsYou) needsYou++;
      const rank = m.state === "working" ? 0 : m.state === "waiting" ? 1 : 2;
      if (m.support) continue;
      members++;
      if (rank === 0) working++;
      // Only the first PARTY_SIZE per rank can reach the party (the drain below stops
      // there), so later same-rank members pay neither the push nor the bucket scan.
      if (m.name !== coordinator) {
        const bucket = buckets[rank]!;
        if (bucket.length < PARTY_SIZE) bucket.push(m);
      }
    }
    const party: { name: string; state: Member["state"] }[] = [];
    // Drain buckets in rank order, stopping at PARTY_SIZE total: identical to
    // iterating every bucket, since only the first PARTY_SIZE entries overall
    // are ever pushed and buckets hold at most PARTY_SIZE each.
    // `remaining` is PARTY_SIZE - party.length read once per bucket: the loop
    // condition and the take below each read party.length per bucket, and
    // party.length is re-read after each bucket's pushes either way, so the
    // condition verdict and take are unchanged.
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
      posts: postCount,
      updated: postCount ? posts[postCount - 1]!.time : "",
    };
  }
  return out.sort(byUrgency);
}

// Default GIF export dir, resolved once: ~/Downloads when present, else home.
// `cachedProbedExportDir` is that Downloads path when the default resolved to it
// (else null): the export handler needs to know whether its dir came from the
// existsSync probe so a Downloads deleted in the probe-to-write window can fall
// back to home once, without masking an explicit exportDir's errors.
let cachedExportDir: string | null = null;
let cachedProbedExportDir: string | null = null;
function defaultExportDir(): string {
  if (cachedExportDir !== null) return cachedExportDir;
  const home = homedir();
  const downloads = join(home, "Downloads");
  const probed = existsSync(downloads);
  cachedExportDir = probed ? downloads : home;
  cachedProbedExportDir = probed ? downloads : null;
  return cachedExportDir;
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
 *
 * `prepare`, when given, runs synchronously at delivery time (never at enqueue time): an
 * event may sit in the pending slot and then be overwritten by a newer snapshot before it
 * is ever pushed, so any per-event state a later event depends on (the narrator-page dedupe
 * in `watchSwarmSub`) must be derived from what is actually delivered, in delivery order —
 * deriving it when the event is merely queued lets a coalesced-away full page strand the
 * client on the previous page forever (the next event carries the "" sentinel for a page it
 * never got), and lets a still-queued repeat carry the full page again. `prepare` returns
 * the event to push plus a commit run only after that push resolves, so a failed push
 * commits nothing and the next event re-derives against the last page actually received.
 *
 * Exported for tests: the production `prepare`/`commit` cannot throw today, so the
 * containment above is only reachable (and only pinnable) by driving a throwing hook.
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
        // Prepare/commit are caller code run inside the pump: a throw from either must
        // not escape as an unhandled rejection from `void pump()` (which can crash the
        // host process) nor strand the stream. Treat a failed prepare exactly like a
        // failed push: drop this snapshot (superseded by the next), commit nothing, and
        // keep pumping whatever queued during delivery. A throwing commit means the
        // event was already delivered; the next snapshot re-derives against whatever
        // state the failed commit left, so just keep the stream alive.
        // No-prepare deliveries push the raw snapshot directly: wrapping it in a
        // fresh {event, commit} object plus a no-op closure per delivery was pure
        // allocation on the per-refresh watch path. Only a prepare result needs
        // the wrapper, and its commit runs after a successful push exactly as before.
        let event = raw as unknown as U;
        let commit: (() => void) | undefined;
        if (prepare) {
          let prepared: { event: U; commit: () => void };
          try {
            prepared = prepare(raw);
          } catch {
            // Dropped snapshot: name it once per site that it decides nothing,
            // instead of reading as delivered (commit skipped, stream alive).
            console.error("pusher: prepare failed; snapshot dropped (decides nothing; no commit)");
            continue;
          }
          event = prepared.event;
          commit = prepared.commit;
        }
        try {
          await push(event);
        } catch {
          // A dropped snapshot is superseded by the next one; keep the stream alive.
          // No commit: the client never received this event, so later events must
          // still derive against the last delivered snapshot. Name the drop
          // (decides nothing) so it does not read as delivered.
          console.error("pusher: push failed; snapshot dropped (decides nothing; no commit)");
          continue;
        }
        // Abort landed while push was in flight: the subscription is dead, so
        // committing would publish dedupe state for a snapshot no live client
        // owns (and a late commit can race a fresh subscription's first
        // delivery). Skip it; the loop condition drops the stream next round.
        if (commit && !signal.aborted) {
          try {
            commit();
          } catch {
            // The snapshot landed but its commit failed; keep pumping the next one.
            // Name it (decides nothing): dedupe state did not advance, so the
            // next snapshot re-derives against the last committed page.
            console.error("pusher: commit failed after delivery; dedupe state not advanced (decides nothing)");
          }
        }
      }
    } finally {
      // Drop only an event queued for a dead (aborted) subscription. An event a
      // reentrant emit queued from inside push/prepare/commit must survive the
      // finally: clearing it here strands the client on the previous snapshot
      // until some unrelated change happens to re-emit.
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
    // Summarize at delivery (makePusher's prepare), not at enqueue: while a push is in
    // flight, newer snapshots overwrite the pending slot, so summarizing eagerly paid
    // a whole-list scan + sort for events that never reached the wire. The raw list is
    // the pending payload; prepare derives the wire shape only for what is delivered.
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
    // A watch owns its cache: sharing the one-shot cache let a long-lived watch's rebuilds
    // race one-shot builds on the same maps (see `serializedBuild` above).
    await runPaseoWatch(
      paseo,
      createPaseoCache(),
      signal,
      (swarms) => swarms,
      emit,
      { debounceMs: options.debounceMs, stuckMs: options.stuckMs },
    );
  });

  server.handle(getSwarmRpc, async ({ id }, { paseo }) => {
    return { swarm: await swarmById(paseo, id), exchange: lastExchange(id, sendLogs) };
  });

  server.handle(watchSwarmSub, async ({ id }, { paseo, push, signal }) => {
    // Per-subscription page dedupe (see dedupeNarratorPage): the first push and every page
    // change carry the page in full; unchanged repeats carry "" and the client restores its
    // last full page. Paseo swarms have no page (always null), so they pass through untouched.
    // The dedupe itself runs inside the pusher at delivery time (see makePusher's prepare):
    // a snapshot queued behind a slow push can be coalesced away by a newer one, so deriving
    // the "" sentinel (and advancing `sentPage`) at enqueue time would strand the client on
    // the previous page when the full-page event carrying the new page never reaches it.
    let sentPage: string | null = null;
    const emitDeduped = makePusher<Parameters<typeof dedupeNarratorPage>[1]>(push, signal, (update) => {
      const deduped = dedupeNarratorPage(sentPage, update);
      return {
        event: deduped.event,
        // Commit only what was actually delivered: a failed push leaves `sentPage`
        // at the last page the client received, so the next event re-sends in full.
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
    // The 60-char slice can strand a separator dash at the cut (59 alnum + "-"
    // + more text): strip it so the name never ends in the "-" the `-<stamp>`
    // suffix then doubles. Only a trailing dash can be created by the slice —
    // the slug is ASCII [a-z0-9-] by construction here, so no surrogate split.
    const slug = swarm.title.toLowerCase().replace(SLUG_NON_ALNUM, "-").replace(SLUG_EDGE_DASH, "").slice(0, 60).replace(SLUG_TRAILING_DASH, "") || "swarm";
    // Default dir resolved once (see defaultExportDir): one homedir()/probe per
    // process, not per export. cachedProbedExportDir is set only when that
    // default came from the Downloads probe, so the retry below can tell a
    // probed dir from an explicit exportDir.
    // The Downloads probe is check-then-act across the render below: another process can
    // delete/replace that directory in between (concurrent rm/mv of ~/Downloads during a
    // long render), so a vanished probed dir must fall back to the home dir the probe
    // would have picked had it run late, instead of failing the export with ENOENT.
    // An explicit exportDir keeps its exact semantics (its errors still surface).
    const defaultDir = options.exportDir === undefined ? defaultExportDir() : undefined;
    let probedDir = defaultDir !== undefined && cachedProbedExportDir === defaultDir ? cachedProbedExportDir : undefined;
    let dir = options.exportDir ?? defaultDir!;
    const gif = renderSwarmGif(swarm);
    // Date.now() alone collides for concurrent exports in the same millisecond (both would
    // write the same path). Write a uniquely named temp in the same directory, then hard-link
    // it into place: link fails with EEXIST instead of overwriting, and a crash mid-write
    // leaves only the temp behind, never a partial GIF at the returned path.
    // One clock read per export: retries differ by seq + random suffix alone,
    // and a retry landing in a later millisecond painted a fresh timestamp
    // into the name for no benefit.
    const stamp = Date.now();
    for (let attempt = 0; attempt < 10; attempt++) {
      // Wrap the sequence rather than letting it cross 2^53 (where ++ stops changing it):
      // two exports in the same ms would then differ only by the random suffix, still unique,
      // but a wrapped seq keeps names short and the counter honest indefinitely.
      exportSeq = exportSeq >= Number.MAX_SAFE_INTEGER ? 1 : exportSeq + 1;
      // 4 bytes as hex = the 8 hex chars the UUID prefix kept (same 32 bits).
      const name = `${slug}-${stamp}-${exportSeq}-${randomBytes(4).toString("hex")}.gif`;
      const path = join(dir, name);
      const tmp = join(dir, `.${name}.tmp`);
      let tmpWritten = false;
      try {
        writeFileSync(tmp, gif, { flag: "wx" });
        tmpWritten = true;
        // fsync before link: without it a power loss can rename-in a
        // zero-length GIF at the returned path (the seen.json pattern).
        const fd = openSync(tmp, "r+"); // writable: fsync on a read-only fd does not reliably flush the just-written GIF bytes before the rename
        try { fsyncSync(fd); } finally { closeSync(fd); }
        linkSync(tmp, path);
        // fsync the parent directory: the file sync above does not persist
        // the new directory entry, so a power loss could drop the export
        // even though write+link succeeded. Best-effort where unsupported.
        const parentDir = dirname(path);
        try {
          const dfd = openSync(parentDir, "r");
          try { fsyncSync(dfd); } finally { closeSync(dfd); }
        } catch { console.error(`export: directory sync for ${parentDir} failed; GIF entry durability rests on the file fsync alone (decides nothing)`); }
        try {
          unlinkSync(tmp);
        } catch {
          // The export itself is already complete at the final path; a
          // leftover temp must say so instead of reading as cleaned up.
          console.error(`export: temp cleanup for ${tmp} failed after link; GIF at ${path} is complete but temp may linger (decides nothing)`);
        }
        return { path };
      } catch (e) {
        if (tmpWritten) {
          try {
            unlinkSync(tmp);
          } catch {
            console.error(`export: temp cleanup for ${tmp} failed; export failure above still decides and temp may linger (decides nothing)`);
          }
        }
        const code = (e as { code?: unknown })?.code;
        // Probed Downloads vanished (or stopped being usable) between the existsSync
        // above and this write/link: retry once in the home dir. Consuming the
        // fallback (probedDir = undefined) bounds this to a single switch, so a
        // home-dir failure still surfaces instead of looping.
        if (probedDir !== undefined && dir === probedDir && (code === "ENOENT" || code === "ENOTDIR")) {
          probedDir = undefined;
          dir = homedir();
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
    else await paseo.agents.ref(id.slice("paseo:".length)).send(text);
    return { ok: true as const };
  });

  server.handle(fileRpc, async ({ id, path }) => {
    if (!id.startsWith("agy:")) throw new Error("Only Antigravity narrator views link files.");
    return agyViewFile(id, path, options.agyRoot);
  });

  server.handle(seenRpc, async ({ id, seq }, { paseo }) => {
    // Clamp to the board head the server can prove: seen.mark only advances, so a
    // seq past head (buggy or hostile client; seq is any safe non-negative int at
    // the schema) pins the cursor past every future post and the "New" divider
    // never fires again. Head 0 on a missing/empty swarm leaves the cursor
    // unmoved (mark 0 is a no-op returning the stored cursor). One swarmById
    // read per mark: marks fire once per swarm open, not per render.
    const swarm = await swarmById(paseo, id);
    const head = swarm ? boardHead(swarm) : 0;
    return { previous: seen.mark(id, Math.min(seq, head)) };
  });

  server.handle(assetsRpc, async ({ sheets }) => ({ images: pickSheets(ART, sheets) }));
  server.handle(bedsRpc, async ({ beds }) => ({ images: pickSheets(BEDS, beds) }));

  return () => {
    // Full clear, not the two guarded maps alone: clearing timelines/built
    // advances their generations so in-flight writes drop, but a surviving
    // `inflight` registration lets a post-teardown caller join (and be served
    // by) a fetch that started before teardown, and a surviving `treeIds`
    // entry lets a stale prune identity-match a pre-teardown Set. Fetch
    // promises dropped here still settle for their original callers; their
    // finally only deletes the registration if it still names them.
    // Via clearPaseoCache, not the four clears by hand: it also drops the
    // per-cache inflight registry, which the hand-rolled clears left behind,
    // so a post-teardown caller joined a pre-teardown fetch still reading
    // the same updatedAt and was served its stale entries.
    clearPaseoCache(cache);
  };
}

export default function contribute(server: PluginServerContext) {
  return registerSwarmServer(server);
}
