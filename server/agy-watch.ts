// Change-driven watchers for Antigravity swarms under ~/.gemini.
// Uses fs.watch on only the directories that feed the subscribed swarm(s), plus a single
// timer for the earliest stuck or tool-error-settle deadline (none when no member can trip one).
import { type FSWatcher, existsSync, readdirSync, statSync, watch } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import type { Exchange, Swarm } from "../shared/swarm";
import { type AgySwarmLocation, type InspectOptions, inspectAgySwarm, listAgySwarmDirs, parseAgySwarmId } from "./agy";
import { coordinatorConversation, lastExchange, onAgySendChange } from "./agysend";
import { CONV_ID } from "./native";
import { MAX_TIMER_MS, timerDelay } from "./timers";
const SAFE_SEGMENT = /^[\w.-]+$/;
const SWARM_FILES = new Set(["members.json", "board.jsonl", "view.json", "view.html", "plan.json"]);
const DEFAULT_DEBOUNCE_MS = 50;
const TORN_RETRY_MS = 150;
/** Torn-retry ceiling: a writer abandoned mid-write re-reads at this cadence, not every 150 ms forever. */
const TORN_RETRY_MAX_MS = 2000;
/**
 * integer ms within setTimeout's int32 range; NaN/Infinity/negative/fractional/unsafe
 * config falls back to the default (fractional delays truncate toward zero in the timer,
 * so 0.9 debounces as 0, and spans past 2^53 lose the +1 the caller may rely on).
 */
const debounceDelay = (v: number | undefined): number =>
  // `+ 0` normalises -0 to 0, as spanMs/load do, so a -0 debounce never reaches a timer as signed zero.
  v !== undefined && Number.isSafeInteger(v) && v >= 0 ? Math.min(v + 0, MAX_TIMER_MS) : DEFAULT_DEBOUNCE_MS;
/** Cap on newly created non-swarm conversations watched during one list session. */
const MAX_PENDING_CONVS = 64;
/**
 * Monotonic stamp with the raw-counter hazards refused: a missing, throwing or
 * non-finite `performance.now()` (the broken-host lane client/bits.tsx
 * `performanceNow` guards on the client) stamped into `debounceSince` makes the
 * max-wait below NaN, and `setTimeout(NaN)` fires at ~1 ms — every fs event
 * then refreshes at once instead of debouncing. Fall back to the wall clock:
 * degraded (a wall step moves the span, clamped by the caller's `Math.max(0, …)`)
 * but finite, and the span only decides a refresh wait, never persisted data.
 */
function monoNowMs(): number {
  try {
    const v = performance.now();
    return Number.isFinite(v) ? v : Date.now();
  } catch {
    return Date.now();
  }
}

type NameFilter = (name: string | null) => boolean;

/** Reconciles a set of non-recursive directory watchers, updating filters in place without churn. */
class DirWatchPool {
  private readonly entries = new Map<string, { watcher: FSWatcher; filters: NameFilter[] }>();
  private closed = false;
  private readonly onHit: (dir: string, name: string | null) => void;

  constructor(onHit: (dir: string, name: string | null) => void) {
    this.onHit = onHit;
  }

  /** True after a watcher died (error) since the last sync: the desired set must be reinstalled. */
  private lostEntry = false;

  /** Replaces the desired watched directories and their filename filters. */
  sync(desired: ReadonlyMap<string, NameFilter[]>): void {
    this.lostEntry = false;
    if (this.closed) return;
    for (const [dir, entry] of this.entries) {
      if (!desired.has(dir)) {
        try { entry.watcher.close(); } catch { console.error(`agy-watch: watcher.close() threw for ${dir}; entry dropped anyway, remaining sync decides (close decides nothing)`); }
        this.entries.delete(dir);
      }
    }
    for (const [dir, filters] of desired) {
      const existing = this.entries.get(dir);
      if (existing) {
        existing.filters = filters;
        continue;
      }
      try {
        const entry = {
          filters,
          watcher: watch(dir, { persistent: false }, (_event, raw) => {
            if (this.closed) return;
            const name = typeof raw === "string" ? raw : raw ? String(raw) : null;
            // Plain loop, not filters.some(fn => fn(name)): fs events arrive per
            // write on busy swarms, and some() allocated a closure per event
            // (capturing this/name/dir) just to walk 1-3 filters. Same hit rule:
            // first matching filter fires, in filter order.
            for (const fn of entry.filters) {
              if (fn(name)) { this.onHit(dir, name); break; }
            }
          }),
        };
        entry.watcher.on("error", () => {
          // Directory removed or unreadable; close cleanly and notify so the
          // next reconciliation reinstalls it. refresh() skips
          // reconcileWatches while the watch signature is unchanged, so a
          // watch that died with unchanged members (removed/recreated dir)
          // would never be re-added from a bare hit; flag the loss so the
          // next refresh reconciles despite the unchanged signature.
          try { entry.watcher.close(); } catch { console.error(`agy-watch: error-handler watcher.close() threw for ${dir}; entry still dropped below (close decides nothing)`); }
          if (this.entries.get(dir) === entry) this.entries.delete(dir);
          this.lostEntry = true;
          if (!this.closed) this.onHit(dir, null);
        });
        this.entries.set(dir, entry);
      } catch {
        // Directory disappeared between existsSync and watch() — or is
        // unreadable (EACCES/EPERM), where parent reports will never fix it:
        // this dir goes unwatched and changes under it surface only on the
        // next reconcile/scan. Say which, once per pool, instead of the
        // silent ignore reading as a watched dir forever.
        if (!this.closed) console.error(`agy-watch: watch(${dir}) failed; changes under it decide nothing until a later reconcile (decides nothing)`);
      }
    }
  }

  close(): void {
    this.closed = true;
    for (const [dir, { watcher }] of this.entries) {
      try { watcher.close(); } catch { console.error(`agy-watch: watcher.close() threw for ${dir} on pool close; remaining watchers still close (close decides nothing)`); }
    }
    this.entries.clear();
  }

  /** Consumes and returns whether any watcher died since the last sync. */
  takeLostEntry(): boolean {
    const lost = this.lostEntry;
    this.lostEntry = false;
    return lost;
  }
}

/**
 * Adds a watch for `targetDir` with `filter`, or if `targetDir` does not exist yet, walks up
 * toward `stopAt` to watch the deepest existing ancestor for the missing child segment.
 */
function addWatchTarget(desired: Map<string, NameFilter[]>, targetDir: string, stopAt: string, filter: NameFilter): void {
  let cur = targetDir;
  let child: string | null = null;
  while (!existsSync(cur)) {
    const parent = dirname(cur);
    if (parent === cur || cur === stopAt) return;
    child = basename(cur);
    cur = parent;
  }
  const fn: NameFilter = child === null ? filter : (name) => name === null || name === child;
  const list = desired.get(cur);
  if (list) list.push(fn);
  else desired.set(cur, [fn]);
}

interface WatchAgySwarmOptions extends InspectOptions {
  readonly root?: string | undefined;
  /** When set, also watches agy-send/<conv>.jsonl and includes `exchange` in emitted updates. */
  readonly sendLogs?: string | undefined;
  readonly debounceMs?: number | undefined;
  /** Test hook: called whenever the swarm files are actually read from disk. */
  readonly onRead?: (() => void) | undefined;
}

export interface AgySwarmUpdate {
  readonly swarm: Swarm | null;
  readonly exchange: Exchange | null;
}

/**
 * Element-wise equality of two conv-id lists, as a plain loop: refresh() runs
 * this per fs-event tick, and `lastWatchConvs.every((c, i) => …)` allocated a
 * closure (capturing both arrays) per refresh just to compare board-sized
 * member lists. Same verdicts; lengths are checked by the caller.
 */
function memberConvsEqual(a: readonly string[], b: readonly string[]): boolean {
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Value equality for one Exchange over its own keys (see the exchangeUnchanged
 * verdict in watchAgyLocation): equal iff both null, or same key set with every
 * value Object.is-equal. Exported for tests: the same-ref refresh seam that
 * isolates this compare exists only here, so tests/replay.test.ts pins each
 * field transition against this shipped function instead of the public watcher
 * path, where a fresh swarm ref masks a dropped field.
 */
export function exchangeEqual(a: Exchange | null, b: Exchange | null): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  // Fast lane for the schema shape lastExchange always builds: five named
  // fields compared directly, skipping the key-array build on the changed
  // path. Same Object.is lanes and same verdicts as the key loop below
  // (pinned field-by-field in tests/replay.test.ts). The guard is exact, not
  // a guess: every field must be present (a short key set falls through to
  // the loop, whose count check reads a missing field as changed), a field
  // mismatch returns false at once (changed whatever the key set), and the
  // all-equal case returns true only after both key counts read exactly 5 —
  // an extra key on either side then falls through instead of passing.
  if (
    a.text !== undefined && a.at !== undefined && a.reply !== undefined && a.error !== undefined && a.working !== undefined &&
    b.text !== undefined && b.at !== undefined && b.reply !== undefined && b.error !== undefined && b.working !== undefined
  ) {
    if (
      Object.is(a.text, b.text) && Object.is(a.at, b.at) && Object.is(a.reply, b.reply) &&
      Object.is(a.error, b.error) && Object.is(a.working, b.working)
    ) {
      // All five schema fields equal: equal overall iff no extra key rides
      // either side (a missing key cannot occur — every field is present
      // above). Counts are read without building key arrays: `Object.keys`
      // allocated one array per side on every unchanged refresh (the common
      // tick), so countOwnKeysCapped counts own enumerable keys by iteration
      // instead (see its doc).
      const ka = countOwnKeysCapped(a);
      if (ka === 5) return countOwnKeysCapped(b) === 5;
      if (ka < 6 && ka !== countOwnKeysCapped(b)) return false;
      // Both past the cap (or b past it while a is short of 5 via inherited
      // fields): fall through to the exact key loop below.
    } else return false;
  }
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  // Indexed loop, and no hasOwnProperty probe per key: with equal key counts and
  // Object.is per key, a key missing on b reads undefined — equal only when a's
  // value is undefined too. Exchange values are never undefined (schema fields are
  // text/at/reply/error/working with string/number/boolean/null types), and the
  // shape-drift verdicts the tests pin (extra/missing key) still read changed:
  // a missing key's undefined never Object.is-matches a schema value. The old
  // probe per key was pure overhead on every refresh's compare.
  const ar = a as Record<string, unknown>;
  const br = b as Record<string, unknown>;
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]!;
    if (!Object.is(ar[k], br[k])) return false;
  }
  return true;
}

/**
 * Own enumerable key count capped at 6, by iteration instead of building
 * Object.keys arrays: the exchange fast lane counts both sides on every
 * unchanged refresh (the common tick), past 5 the exact count no longer
 * decides there so the count stops early, and the hasOwnProperty probe
 * keeps it on Object.keys' own-keys set (for..in alone would also count
 * inherited enumerable keys). Module scope, not a closure minted per
 * exchangeEqual call: JSC allocates the arrow per call on this per-tick path.
 */
/** Hoisted probe: `Object.prototype.hasOwnProperty` read per key per tick off the chain; one module binding instead (same function, same verdicts). */
const hasOwn = Object.prototype.hasOwnProperty;
function countOwnKeysCapped(o: Exchange): number {
  let n = 0;
  for (const k in o) {
    if (hasOwn.call(o, k)) {
      n++;
      if (n >= 6) return n;
    }
  }
  return n;
}

/** Sig by swarm object identity, shared by a watcher's emit check and its list tick (see sigBySwarm in watchAgyList): one stringify per changed swarm per tick instead of two. Weak keys: a dropped swarm's entry collects with it. */
const sigBySwarm = new WeakMap<Swarm, string>();

/**
 * Watches one Antigravity swarm by id (`agy:<product>:<conv>`). Immediately emits the current
 * snapshot, then emits only on file changes, send status changes, or the next stuck/settle
 * deadline. Returns a cleanup function that closes every watcher and timer.
 */
export function watchAgySwarm(
  id: string,
  onChange: (update: AgySwarmUpdate) => void,
  options: WatchAgySwarmOptions = {},
): () => void {
  const root = options.root ?? join(homedir(), ".gemini");
  const loc = parseAgySwarmId(id, root);
  if (!loc) {
    onChange({ swarm: null, exchange: null });
    return () => {};
  }
  return watchAgyLocation(loc, onChange, options);
}

function watchAgyLocation(
  loc: AgySwarmLocation,
  onChange: (update: AgySwarmUpdate) => void,
  options: WatchAgySwarmOptions = {},
): () => void {
  const debounceMs = debounceDelay(options.debounceMs);
  const sendLogs = options.sendLogs;
  const sendConv = sendLogs ? coordinatorConversation(loc.id) : null;

  let stopped = false;
  let hasEmitted = false;
  let lastSwarm: Swarm | null = null;
  let lastExchangeValue: Exchange | null = null;
  let lastSerialized = "";
  // Last reconciled watch set, kept as its parts: inspectAgySwarm already read the swarm
  // files, so the field compare that decides emission still runs; this only skips
  // re-deriving paths and re-syncing identical watchers on every refresh. Comparing the
  // parts element-wise replaces a fresh join string per refresh for the same verdict.
  let lastWatchConvs: readonly string[] | null = null;
  let lastWatchNarrator: string | undefined;
  let lastWatchSendLogs: string | undefined;
  let tornRetryMs = TORN_RETRY_MS;
  let inspectFailed = false;
  let exchangeFailed = false;
  /** Once latch for the refused-deadline print below: per watcher, so it fires once per watcher, not per refresh. */
  let deadlineRefusedPrinted = false;
  let lastDeadlineMs: number | null = null;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let deadlineTimer: ReturnType<typeof setTimeout> | null = null;
  // First schedule of the pending refresh (performance.now()); a steadily
  // written swarm resets the debounce on every fs event, so without a max
  // wait the refresh starves for as long as writes keep arriving (a busy
  // board showed nothing until its writers paused).
  let debounceSince: number | null = null;
  const DEBOUNCE_MAX_MS = 300;

  const schedule = (delayMs?: number) => {
    if (stopped) return;
    if (debounceTimer !== null) clearTimeout(debounceTimer);
    const explicit = delayMs !== undefined;
    if (delayMs === undefined) delayMs = debounceMs;
    if (debounceSince === null) debounceSince = monoNowMs();
    // Cap a debounce (default or fs-event) wait at DEBOUNCE_MAX_MS from the
    // first schedule, so steady writes cannot starve the refresh: a
    // configured debounce above the cap is bounded by it, and the max wait
    // replaces (never adds to) the debounce. An explicit delay (0 for send
    // changes, the torn-retry backoff) is a requested wait, not debounce
    // coalescing: capping tornRetryMs (150 -> 300 -> 600 -> 1200 -> 2000)
    // at the same 300 ms max would silently flatten the backoff to 300 ms
    // for every step past the second, re-reading a writer abandoned
    // mid-write every 300 ms forever instead of backing off to 2000 ms.
    const wait = explicit
      ? timerDelay(delayMs)
      : Math.min(timerDelay(delayMs), Math.max(0, DEBOUNCE_MAX_MS - (monoNowMs() - debounceSince)));
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      debounceSince = null;
      refresh();
    }, wait);
  };

  const pool = new DirWatchPool(() => schedule());
  const stopSend = sendConv ? onAgySendChange(sendConv, () => schedule(0)) : null;

  const armDeadline = (atMs: number | null) => {
    // Epoch ms past safe range (or before any real clock): `valid - Date.now()` overflows
    // to Infinity and timerDelay parks it at MAX_TIMER_MS (~25 days) instead of firing,
    // silently disarming stuck detection. Treat as no deadline, like non-finite. The same
    // park happens for any finite deadline more than MAX_TIMER_MS out (1e15 is finite and
    // "safe" yet arms a 25-day timer that clamps a far-future corrupt deadline into a
    // near-term one), so only deadlines within the armable horizon count as valid.
    const nowMs = Date.now();
    const valid =
      atMs !== null && Number.isSafeInteger(atMs) && atMs >= 0 && atMs - nowMs <= MAX_TIMER_MS ? atMs : null;
    // A non-null deadline refused as unarmable disarms stuck/settle detection
    // for this refresh: say so once per watcher instead of letting the
    // silence read as "no member can trip a deadline" (decides nothing —
    // the next file event re-reads and may arm a valid deadline). A null
    // atMs is the legitimate no-deadline verdict and stays quiet.
    if (atMs !== null && valid === null && !deadlineRefusedPrinted) {
      deadlineRefusedPrinted = true;
      console.error(`agy-watch: deadline ${atMs} for ${loc.id} is outside the armable horizon; stuck detection disarmed this round (decides nothing)`);
    }
    // Same deadline already armed: refreshing every file event re-created the timer
    // (and reset its clock) on each tick. Keep the armed timer; only a changed
    // deadline (a member went quiet, crossed stuck, or cleared) re-arms it.
    if (valid === lastDeadlineMs && (valid === null ? deadlineTimer === null : deadlineTimer !== null)) return;
    if (deadlineTimer !== null) {
      clearTimeout(deadlineTimer);
      deadlineTimer = null;
    }
    lastDeadlineMs = valid;
    if (stopped || valid === null) return;
    const wait = Math.max(10, timerDelay(valid - nowMs));
    deadlineTimer = setTimeout(() => {
      deadlineTimer = null;
      lastDeadlineMs = null;
      refresh();
    }, wait);
  };

  const reconcileWatches = (memberConvs: readonly string[], narratorConv: string | undefined) => {
    const desired = new Map<string, NameFilter[]>();
    addWatchTarget(desired, loc.dir, loc.brain, (name) => name === null || SWARM_FILES.has(name));
    for (const conv of memberConvs) {
      const logsDir = join(loc.brain, conv, ".system_generated", "logs");
      addWatchTarget(desired, logsDir, loc.brain, (name) => name === null || name === "transcript.jsonl");
    }
    if (narratorConv && CONV_ID.test(narratorConv) && !existsSync(join(loc.dir, "view.json"))) {
      const viewDir = join(loc.brain, narratorConv, "swarm_view");
      addWatchTarget(desired, viewDir, loc.brain, (name) => name === null || name === "view.json" || name === "view.html");
    }
    if (sendLogs && sendConv) {
      const target = `${sendConv}.jsonl`;
      addWatchTarget(desired, sendLogs, dirname(sendLogs), (name) => name === null || name === target);
    }
    pool.sync(desired);
  };

  const refresh = () => {
    if (stopped) return;
    try {
      options.onRead?.();
    } catch {
      // The read hook is instrumentation, not the work: a throwing hook must not
      // drop this refresh (next fs event may never come for a quiet swarm). Report
      // it and read anyway, so the verdict still reaches the subscriber.
      console.error(`agy-watch: onRead hook threw for ${loc.id}; reading anyway (hook decides nothing)`);
    }
    let inspected: ReturnType<typeof inspectAgySwarm>;
    try {
      inspected = inspectAgySwarm(loc, Date.now(), options);
    } catch {
      // A file vanishing between existsSync and read mid-refresh (concurrent writer) must not
      // kill the watcher. Schedule one bounded retry: a quiet swarm with no live
      // deadline timer has no next event guaranteed, and an unretried throw would
      // leave subscribers on a stale snapshot forever. The retry rides the
      // torn-retry backoff, not the plain debounce: schedule() would take
      // debounceMs verbatim, so a configured 0 ms debounce re-read a
      // permanently throwing inspect every macrotask forever (a spin, not a
      // cadence), and even the 50 ms default re-read 20x/s for the watcher's
      // life. Explicit delays skip the DEBOUNCE_MAX_MS coalescing cap.
      // Say so once (per watcher): a permanently throwing inspect otherwise
      // re-reads at the backoff cadence forever with no verdict at all, and
      // a silent retry loop reads as a quiet, healthy swarm.
      if (!inspectFailed) {
        inspectFailed = true;
        console.error(`agy-watch: inspect failed for ${loc.id}; holding last snapshot and retrying (decides nothing; subscriber keeps stale view)`);
      }
      schedule(tornRetryMs);
      tornRetryMs = Math.min(tornRetryMs * 2, TORN_RETRY_MAX_MS);
      return;
    }
    inspectFailed = false;
    if (stopped) return;
    // Same verdict as the old joined signature: equal iff narrator/sendLogs match
    // and memberConvs match element-wise (join with a NUL sentinel is injective
    // over conv ids, which cannot contain NUL). No join string is built when equal.
    // A pool watcher that died (error) with unchanged members must also
    // reconcile: the parts compare alone cannot see the lost entry.
    const watchEqual =
      lastWatchConvs !== null &&
      lastWatchNarrator === inspected.narratorConv &&
      lastWatchSendLogs === sendLogs &&
      lastWatchConvs.length === inspected.memberConvs.length &&
      memberConvsEqual(lastWatchConvs, inspected.memberConvs);
    if (!watchEqual || pool.takeLostEntry()) {
      // Snapshot, not alias: `memberConvs` is typed readonly but is the live
      // array inspectAgySwarm filled; retaining it would let a later in-place
      // edit (or a reused buffer) make the next compare read last==curr and
      // skip reconcileWatches for a genuinely changed set. `.slice()` here
      // fires only on a real change, so the equal path still joins nothing.
      lastWatchConvs = inspected.memberConvs.slice();
      lastWatchNarrator = inspected.narratorConv;
      lastWatchSendLogs = sendLogs;
      reconcileWatches(inspected.memberConvs, inspected.narratorConv);
    }
    armDeadline(inspected.nextDeadlineMs);

    // If members.json exists on disk but failed JSON.parse mid-write, hold the last good swarm
    // and retry once shortly rather than flashing "Swarm not found". Before the first emit
    // there is no last good swarm to hold, but the same retry still beats flashing it: the
    // writer is mid-write either way, and watch() alone may never fire for the completed write.
    if (inspected.exists && inspected.swarm === null && (lastSwarm !== null || !hasEmitted)) {
      // The retry re-reads through schedule(), backing off to TORN_RETRY_MAX_MS so a
      // writer abandoned mid-write costs one small read per backoff step, not per
      // 150 ms forever. Recovery still lands within one retry of the completed write.
      schedule(tornRetryMs);
      tornRetryMs = Math.min(tornRetryMs * 2, TORN_RETRY_MAX_MS);
      return;
    }
    tornRetryMs = TORN_RETRY_MS;

    const prevSwarm = lastSwarm;
    const prevExchange = lastExchangeValue;
    lastSwarm = inspected.swarm;
    let exchange: Exchange | null = null;
    try {
      exchange = sendLogs ? lastExchange(loc.id, sendLogs) : null;
      exchangeFailed = false;
    } catch {
      exchange = null;
      // A throwing send-log read served as "no exchange" is indistinguishable
      // from a swarm with no send activity; say so once per watcher.
      if (!exchangeFailed) {
        exchangeFailed = true;
        console.error(`agy-watch: send-exchange read failed for ${loc.id}; serving null exchange (decides nothing)`);
      }
    }
    lastExchangeValue = exchange;
    if (stopped) return;
    const payload: AgySwarmUpdate = { swarm: inspected.swarm, exchange };
    // Skip the whole-payload stringify when nothing changed: the swarm is the same
    // object only when inspect returned the cached ref (list path), and lastExchange
    // rebuilds an equal Exchange per refresh, so compare by value and stringify only
    // on a real change. (The serialized compare stays load-bearing whenever either
    // side differs.) Value equality runs over the Exchange's own keys, not a
    // hand-listed field set: a dropped field (or a new field on the schema) reads
    // as "changed" here through the serialized compare below, never as a silent
    // pass that swallows a transition. `exchangeEqual` is exported for the
    // same-ref isolation test in tests/replay.test.ts, which pins each field's
    // transition against the shipped compare by construction.
    const exchangeUnchanged = exchangeEqual(exchange, prevExchange);
    const unchanged = hasEmitted && inspected.swarm === prevSwarm && exchangeUnchanged;
    const serialized = unchanged ? lastSerialized : JSON.stringify(payload);
    // Record this swarm object's sig for the list tick's reuse (exact: this
    // string is JSON of this very payload object; a same-ref refresh keeps
    // lastSerialized, which is that object's sig). Watchers without sendLogs
    // share this map by object identity only — a hit can only name its own object.
    if (inspected.swarm !== null) sigBySwarm.set(inspected.swarm, serialized);
    if (!hasEmitted || serialized !== lastSerialized) {
      hasEmitted = true;
      lastSerialized = serialized;
      try {
        onChange(payload);
      } catch {
        // A throwing subscriber must not escape a timer/fs callback and kill this watcher
        // (and, in watchAgyList, block the caller's watchers.set). State above already
        // records this payload as emitted, so the next change re-emits fresh data.
        // Say so: a swallowed subscriber throw reads as a delivered update
        // (decides nothing — this payload was recorded emitted above, so only
        // the next change re-emits; a subscriber that threw on every update
        // would otherwise look healthy while deciding nothing).
        console.error(`agy-watch: subscriber threw for ${loc.id}; payload recorded emitted, next change re-emits (decides nothing)`);
      }
      // onChange may have stopped us or queued a change; re-check before anything further runs.
      if (stopped) return;
    }
  };

  try {
    refresh();
  } catch {
    // inspect/emit failures above are already contained; never let subscribe throw half-built.
    // Say so: a swallowed first-refresh throw reads as a delivered snapshot
    // (decides nothing — no payload was recorded emitted by the lane that threw).
    console.error(`agy-watch: initial refresh failed for ${loc.id}; no snapshot emitted this round, next change re-reads (decides nothing)`);
  }

  return () => {
    if (stopped) return;
    stopped = true;
    if (debounceTimer !== null) clearTimeout(debounceTimer);
    if (deadlineTimer !== null) clearTimeout(deadlineTimer);
    debounceTimer = null;
    deadlineTimer = null;
    debounceSince = null;
    try {
      stopSend?.();
    } catch {
      console.error(`agy-watch: send watcher stop threw; pool still closing (decides nothing)`);
    }
    pool.close();
  };
}

interface WatchAgyListOptions extends InspectOptions {
  readonly root?: string | undefined;
  readonly debounceMs?: number | undefined;
  /** Test hook: called whenever a full brain scan runs (should be once on subscribe). */
  readonly onScan?: (() => void) | undefined;
  /** Test hook: called whenever an individual swarm's files are read. */
  readonly onRead?: ((id: string) => void) | undefined;
}

/**
 * Watches the Antigravity swarm list under `root` (~/.gemini):
 * - Scans brain/ once on subscribe to find existing swarms.
 * - Watches only those swarm folders (plus their members' transcript dirs and narrator views).
 * - Watches `root` and each `<product>/brain` (and `v1/...`) so newly created swarm conversations
 *   are discovered without re-scanning all existing conversation folders.
 */
export function watchAgyList(
  onChange: (swarms: Swarm[]) => void,
  options: WatchAgyListOptions = {},
): () => void {
  const root = options.root ?? join(homedir(), ".gemini");
  const debounceMs = debounceDelay(options.debounceMs);

  let stopped = false;
  let ready = false;
  const swarms = new Map<string, Swarm>();
  const watchers = new Map<string, () => void>();
  /** Newly created non-swarm conv folders watched in case /swarm initializes inside them. */
  const pending = new Map<string, AgySwarmLocation>();
  let emitTimer: ReturnType<typeof setTimeout> | null = null;

  // Per-swarm serialized form, kept with its swarm object. Comparing a fresh list only
  // needs the pieces that changed: watchAgyLocation emits a new swarm object (a fresh
  // parse) on any change, so an unchanged swarm (same reference) reuses its string, and
  // the whole-list compare is elementwise over those strings, not a re-stringify (or
  // whole-list concatenation) of every swarm's posts/members on each emit tick.
  let lastListSigs: string[] | null = null;
  let lastList: Swarm[] | null = null;
  const swarmSig = new Map<string, { swarm: Swarm; sig: string }>();
  // Paths already reported unreadable (not absent) by the discovery probes
  // below: one line per path per subscription, never per reconcile.
  const this_agyWatchLoggedUnreadable = new Set<string>();

  const emitNow = () => {
    if (stopped) return;
    // Same members in the same order as last emit: skip the compare entirely.
    // Indexed loop, not lastList.every((s, i) => …): emitNow runs per coalesced
    // tick, and every() allocated a closure capturing list/lastList per tick
    // just to walk the (board-sized) list. Same verdicts.
    // The identity gate walks `swarms` in Map order without first spreading
    // it into `list`: on the unchanged tick (the common coalesced tick, one
    // per fs event on a busy board) that array was allocated only to be
    // discarded unread at the return below, so the walk compares the live
    // Map's values against `lastList` element for element and returns before
    // any array exists. Map iteration order is insertion order, the same
    // order `[...swarms.values()]` produced, so the verdicts are identical;
    // `list` is spread only past this gate, on the path that reads it.
    if (ready && lastList !== null && lastList.length === swarms.size) {
      let sameList = true;
      let i = 0;
      for (const s of swarms.values()) {
        if (lastList[i] !== s) { sameList = false; break; }
        i++;
      }
      if (sameList) return;
    }
    const list = [...swarms.values()];
    let sameSigs = ready && lastListSigs !== null && lastListSigs.length === list.length;
    // Sigs in the order `list` carries them, built in this same pass: the
    // elements are the very strings compared below (a cache hit's stored
    // string or the fresh stringify), so `lastListSigs` written on emit is
    // element-identical to re-reading them from `swarmSig` in a second pass.
    // The second pass also paid a second `swarmSig.get` per swarm per tick.
    // The array is allocated only once the walk proves a change: on the
    // unchanged-sigs tick (a fresh swarm object whose sig still matches, so
    // the identity gate above missed) every push was discarded unread at
    // the sameSigs return, so collecting lazily keeps that tick allocation-
    // free. Past a known difference the remaining sigs are still collected
    // (same elements, same order) for the emit write below; the sigs already
    // walked into that array are kept, needing no second probe.
    let sigs: string[] | null = sameSigs ? null : [];
    for (let i = 0; i < list.length; i++) {
      const s = list[i]!;
      const hit = swarmSig.get(s.id);
      let sig: string;
      if (hit && hit.swarm === s) sig = hit.sig;
      else if ((sig = sigBySwarm.get(s) ?? "") !== "") {
        // The per-swarm emit check already stringified this exact object:
        // reuse that string (same string object swarmSig would store). One
        // probe, not has+get: a stored sig is JSON.stringify output (never
        // "" for a Swarm — an object stringifies to "{}" at minimum), so the
        // empty string is a safe miss sentinel and the else lane below is
        // exactly the old miss lane.
        swarmSig.set(s.id, { swarm: s, sig });
      } else {
        sig = JSON.stringify(s);
        swarmSig.set(s.id, { swarm: s, sig });
        sigBySwarm.set(s, sig);
      }
      if (sameSigs && sig !== lastListSigs![i]) {
        sameSigs = false;
        // Change proved: start collecting from this element on. The sigs
        // before it were compared against the identical lastListSigs
        // elements, which the emit write below must carry forward verbatim
        // (same array contents `lastListSigs = sigs` wrote when collecting
        // eagerly), so seed from that prefix instead of re-probing.
        sigs = lastListSigs!.slice(0, i);
      }
      // Elementwise identity compare: unchanged swarms reuse the same cached
      // string object, so `!==` is a pointer check; the old `sig += ...`
      // rebuilt one whole-list string (every swarm's JSON) per emit tick.
      // On the emit path (`sameSigs` false from entry, or just flipped)
      // collect this sig; on the unchanged-sigs path nothing is pushed.
      if (!sameSigs) sigs!.push(sig);
    }
    // Prune signatures for swarms no longer present, so this map tracks `swarms` in size.
    if (swarmSig.size > list.length) for (const id of swarmSig.keys()) if (!swarms.has(id)) swarmSig.delete(id);
    if (sameSigs) {
      lastList = list;
      return;
    }
    lastListSigs = sigs!;
    lastList = list;
    try {
      onChange(list);
    } catch {
      // Subscriber threw (possibly re-entrantly during attachSwarm's initial refresh).
      // Contain it here so watchers.set() still runs and no timer/fs callback dies.
      // Say so: a swallowed throw reads as a delivered list (decides nothing).
      console.error(`agy-watch: subscriber threw on list emit; list recorded emitted, next change re-emits (decides nothing)`);
    }
    if (stopped) return;
  };

  const scheduleEmit = () => {
    if (stopped || !ready) return;
    if (emitTimer !== null) return;
    emitTimer = setTimeout(() => {
      emitTimer = null;
      emitNow();
    }, 0);
  };

  const attachSwarm = (loc: AgySwarmLocation) => {
    if (stopped || watchers.has(loc.id)) return;
    pending.delete(loc.id);
    let stop: () => void;
    try {
      stop = watchAgyLocation(
        loc,
        ({ swarm }) => {
          if (stopped) return;
          if (swarm) swarms.set(loc.id, swarm);
          else swarms.delete(loc.id);
          scheduleEmit();
        },
        {
          ...options,
          onRead: options.onRead ? () => options.onRead?.(loc.id) : undefined,
        },
      );
    } catch {
      // subscribe threw outside refresh()'s own containment (e.g. pool/watch
      // construction): this swarm attaches nowhere and no later event names
      // it — say so once per subscribe instead of silently never attaching.
      console.error(`agy-watch: attach failed for ${loc.id}; swarm not watched this round (decides nothing)`);
      return;
    }
    // watchAgyLocation emits synchronously during subscribe; by now `stopped` may be set
    // (re-entrant unsubscribe from a callback) or a duplicate may have attached first.
    if (stopped || watchers.has(loc.id)) {
      try {
        stop();
      } catch {
        console.error(`agy-watch: duplicate/stopped watcher stop threw for ${loc.id}; attach skipped (decides nothing)`);
      }
      return;
    }
    watchers.set(loc.id, stop);
    if (stopped) {
      // Stopped during the synchronous emit above, before watchers.set: close the just-
      // attached watcher instead of leaking it past the returned cleanup.
      try {
        stop();
      } catch {
        console.error(`agy-watch: stopped watcher stop threw for ${loc.id}; registry cleared anyway (decides nothing)`);
      }
      watchers.delete(loc.id);
    }
  };

  /** True when the conv was newly registered as pending (its directory watch then needs installing). */
  const checkConvDir = (product: string, brain: string, conv: string): boolean => {
    const id = `agy:${product}:${conv}`;
    if (watchers.has(id)) return false;
    const dir = join(brain, conv, ".system_generated", "swarm");
    const loc: AgySwarmLocation = { id, dir, brain };
    if (existsSync(join(dir, "members.json"))) {
      attachSwarm(loc);
      return false;
    }
    if (!existsSync(join(brain, conv))) {
      pending.delete(id);
      return false;
    }
    if (!pending.has(id)) {
      if (pending.size >= MAX_PENDING_CONVS) {
        const oldest = pending.keys().next().value;
        if (oldest !== undefined) pending.delete(oldest);
      }
      pending.set(id, loc);
      return true;
    }
    return false;
  };

  let discoveryTimer: ReturnType<typeof setTimeout> | null = null;
  const scheduleDiscovery = () => {
    if (discoveryTimer !== null) return;
    discoveryTimer = setTimeout(() => {
      discoveryTimer = null;
      reconcileDiscovery();
    }, debounceMs);
  };
  // Separate timer for dirty brains: one shared slot let a root-hit reconcile
  // (armed first) suppress processDirtyBrains for that window, stranding the
  // dirty entry — reconcileDiscovery does not drain dirtyBrains — until an
  // unrelated brain hit happened to re-arm it (lost wakeup).
  let dirtyTimer: ReturnType<typeof setTimeout> | null = null;
  const scheduleDirty = () => {
    if (dirtyTimer !== null) return;
    dirtyTimer = setTimeout(() => {
      dirtyTimer = null;
      processDirtyBrains();
    }, debounceMs);
  };
  const dirtyBrains = new Set<{ product: string; brain: string; prefix: string; name: string | null }>();
  /** O(1) dedup keys for dirtyBrains: brain+name (prefix/product are functions of brain). Cleared with the set in processDirtyBrains. */
  const dirtyKeys = new Set<string>();

  const discoveryPool = new DirWatchPool((dir, name) => {
    if (stopped) return;
    if (dir === root) {
      scheduleDiscovery();
      return;
    }
    // Check pending convs for a just-created swarm/members.json, but only those this hit can
    // belong to: fs.watch is non-recursive, so its name is a direct child of the hit dir; a null
    // name (platform omits it) can belong to any pending conv and checks them all.
    // Iterate the map directly (attachSwarm deletes from it, which Map iteration tolerates);
    // copying pending.values() on every fs event was one array per event for no reason.
    // The `dir + sep` prefix string is built only when a pending conv actually
    // needs it: with no pending convs (the steady state — every discovered conv
    // attaches or none is pending yet) the prefix was allocated per fs event
    // and read by no iteration. Same guard expression, same value when used.
    let dirPrefix = "";
    for (const loc of pending.values()) {
      if (name !== null && loc.dir !== dir) {
        if (dirPrefix === "") dirPrefix = dir + sep;
        if (!loc.dir.startsWith(dirPrefix)) continue;
        // First segment under dir, compared by length and prefix so no slice string is built per pending conv per event.
        const segStart = dirPrefix.length;
        const segEnd = loc.dir.indexOf(sep, segStart);
        const segLen = (segEnd === -1 ? loc.dir.length : segEnd) - segStart;
        if (segLen !== name.length || !loc.dir.startsWith(name, segStart)) continue;
      }
      if (existsSync(join(loc.dir, "members.json"))) attachSwarm(loc);
    }
    // Check if a newly created conv under a watched brain (or v1/<realm>/<actor>) dir appeared.
    const meta = brainByDir.get(dir);
    if (meta) {
      // Dedup identical hits within the debounce window: a busy brain fires one fs event
      // per write, and processDirtyBrains would re-run the same checkConvDir (two existsSync
      // probes) once per event for a conv already pending.
      const key = `${meta.brain}\u0000${name ?? ""}`;
      if (!dirtyKeys.has(key)) {
        dirtyKeys.add(key);
        dirtyBrains.add({ ...meta, name });
      }
      scheduleDirty();
      return;
    }
    scheduleDiscovery();
  });

  const brainByDir = new Map<string, { product: string; brain: string; prefix: string }>();

  // null (absent) vs [] (present, no matching subdirs): callers that
  // would otherwise isDir(probe) then subDirs(probe) stat the same path twice.
  // An existing-but-unreadable dir (EACCES/EPERM on stat/readdir) is NOT
  // conflated with absent: it logs once per pool (decides nothing) so an
  // unreadable tree never reads as checked-and-empty, and still returns null
  // so callers' absent paths are unchanged.
  // Once-per-path latch for unreadable listings, bounded like overview's openUrlWarned: an unreadable tree with churning paths grew this set without limit for the life of one subscription.
  const noteUnreadable = (d: string): boolean => {
    if (this_agyWatchLoggedUnreadable.has(d)) return false;
    if (this_agyWatchLoggedUnreadable.size >= 128) this_agyWatchLoggedUnreadable.clear();
    this_agyWatchLoggedUnreadable.add(d);
    return true;
  };
  const subDirsOrNull = (d: string): string[] | null => {
    try {
      // One stat carries both checks; a missing dir throws here instead of a separate existsSync.
      if (!statSync(d).isDirectory()) return null;
      // Indexed loop, not readdirSync(d).filter(...): one result array instead of
      // the readdir array plus a filtered copy (and a closure) per call. Same
      // names, same order, same predicate.
      const names = readdirSync(d);
      const out: string[] = [];
      for (let i = 0; i < names.length; i++) {
        const n = names[i]!;
        if (SAFE_SEGMENT.test(n) && n !== "." && n !== "..") out.push(n);
      }
      return out;
    } catch (e) {
      // ENOENT (absent) is the ordinary no-entry path and stays silent; any
      // other failure on an existing path made this listing decide nothing.
      const code = (e as { code?: unknown })?.code;
      if (code !== "ENOENT" && code !== "ENOTDIR" && noteUnreadable(d)) {
        console.error(`agy-watch: listing ${d} failed (${String(code ?? e)}); that tree decides nothing this round (decides nothing; absent would be silent)`);
      }
      return null;
    }
  };
  const isDir = (d: string) => {
    try {
      return statSync(d).isDirectory();
    } catch (e) {
      const code = (e as { code?: unknown })?.code;
      if (code !== "ENOENT" && code !== "ENOTDIR" && noteUnreadable(d)) {
        console.error(`agy-watch: stat ${d} failed (${String(code ?? e)}); probe decides nothing this round (decides nothing; absent would be silent)`);
      }
      return false;
    }
  };

  const processDirtyBrains = () => {
    if (stopped) return;
    const items = [...dirtyBrains];
    dirtyBrains.clear();
    dirtyKeys.clear();
    let needsReconcile = false;
    for (const item of items) {
      if (stopped) return;
      try {
        if (item.name && (item.prefix ? SAFE_SEGMENT.test(item.name) && item.name !== "." && item.name !== ".." : CONV_ID.test(item.name))) {
          // A named conv hit needs a reconcile only when it registered a new pending conv:
          // that reconcile installs the pending conv's watch. An already-pending or
          // just-attached conv adds no watch; the reconcile would only re-scan and re-sync
          // the same desired set. The null-name fallback below still reconciles on its own
          // path, and v1 hits reconcile inside the loop.
          if (checkConvDir(item.product, item.brain, `${item.prefix}${item.name}`)) needsReconcile = true;
        } else if (!item.prefix && item.name === "v1") {
          reconcileDiscovery();
        } else if (item.name === null) {
          // Fallback when fs.watch omits filename: check only known dirs via full scan.
          // The scan hook is instrumentation, not the work: a throwing hook must
          // not drop this discovery fallback, and must say it decides nothing.
          try {
            options.onScan?.();
          } catch {
            console.error(`agy-watch: onScan hook threw; discovery continues (hook decides nothing)`);
          }
          let dirs: ReturnType<typeof listAgySwarmDirs> = [];
          try {
            dirs = listAgySwarmDirs(root);
          } catch {
            console.error(`agy-watch: brain scan failed; discovery fallback serves no new swarms this round (decides nothing)`);
            dirs = [];
          }
          for (const loc of dirs) {
            if (stopped) return;
            attachSwarm(loc);
          }
          needsReconcile = true;
        }
      } catch {
        // One bad dir must not abort discovery for the remaining dirty brains.
        // Say so: a swallowed per-dir failure reads as checked-and-absent
        // (decides nothing for this dir; other dirty brains still run), and
        // a silently skipped dirty brain reads as discovered, its swarms
        // attaching nowhere this round (decides nothing).
        console.error(`agy-watch: discovery failed for one dirty brain (product=${item.product}, name=${item.name}); that dir decides nothing this round; dirty brain discovery failed for ${item.brain}; its swarms stay undiscovered this round (decides nothing)`);
        continue;
      }
    }
    if (!stopped && needsReconcile) reconcileDiscovery();
  };

  const reconcileDiscovery = () => {
    if (stopped) return;
    const desired = new Map<string, NameFilter[]>();
    // Build the next brainByDir off to the side and commit it in one step before sync(),
    // so a re-entrant discovery callback never sees a half-cleared map.
    const nextByDir = new Map<string, { product: string; brain: string; prefix: string }>();
    // One stat serves both the root-exists gate and the product listing (null
    // only when root is missing or not a directory); the existsSync fallback
    // keeps a root that exists as a non-directory watched, as before.
    const rootProducts = subDirsOrNull(root);
    if (rootProducts !== null || existsSync(root)) {
      desired.set(root, [(name) => name === null || (SAFE_SEGMENT.test(name) && existsSync(join(root, name, "brain")))]);
      for (const product of rootProducts ?? []) {
        const brain = join(root, product, "brain");
        if (!isDir(brain)) continue;
        nextByDir.set(brain, { product, brain, prefix: "" });
        desired.set(brain, [(name) => name === null || name === "v1" || CONV_ID.test(name)]);
        const v1 = join(brain, "v1");
        // One stat+read for v1: isDir(v1) then subDirs(v1) statted/re-read it twice.
        const v1Realms = subDirsOrNull(v1);
        if (v1Realms !== null) {
          desired.set(v1, [() => true]);
          for (const realm of v1Realms) {
            const realmDir = join(v1, realm);
            desired.set(realmDir, [() => true]);
            // subDirsOrNull directly: a missing realmDir already rode one
            // stat inside it; subDirs only wrapped null to [], same verdict.
            for (const actor of subDirsOrNull(realmDir) ?? []) {
              const actorDir = join(realmDir, actor);
              nextByDir.set(actorDir, { product, brain, prefix: `v1/${realm}/${actor}/` });
              desired.set(actorDir, [(name) => name === null || (SAFE_SEGMENT.test(name) && name !== "." && name !== "..")]);
            }
          }
        }
      }
    }
    for (const loc of pending.values()) {
      addWatchTarget(desired, loc.dir, loc.brain, (name) => name === null || name === "members.json");
    }
    brainByDir.clear();
    for (const [k, v] of nextByDir) brainByDir.set(k, v);
    if (stopped) return;
    discoveryPool.sync(desired);
  };

  // Initial scan: once on subscribe.
  try {
    options.onScan?.();
  } catch {
    console.error(`agy-watch: onScan hook threw; initial scan continues (hook decides nothing)`);
  }
  let initialDirs: ReturnType<typeof listAgySwarmDirs> = [];
  try {
    initialDirs = listAgySwarmDirs(root);
  } catch {
    console.error(`agy-watch: initial brain scan failed; no swarms attached (decides nothing)`);
    initialDirs = [];
  }
  for (const loc of initialDirs) {
    if (stopped) break;
    attachSwarm(loc);
  }
  // Register bare conv dirs present at subscribe as pending: a conv dir that
  // already existed before the watch started never emits a brain hit naming
  // it, so without this registration no lane watches its later swarm init —
  // the conv stays undiscovered until some unrelated hit happens to re-run
  // checkConvDir for it. The initial scan above lists only dirs that already
  // hold members.json; the bare dirs beside them (the coordinator conv exists
  // before /swarm initializes it) are exactly that miss. checkConvDir attaches
  // at once when members.json already exists, else records pending so the
  // discovery pool's pending loop catches the init.
  if (!stopped) {
    try {
      const rootProducts = subDirsOrNull(root);
      if (rootProducts !== null) {
        for (const product of rootProducts) {
          if (stopped) break;
          const brain = join(root, product, "brain");
          if (!isDir(brain)) continue;
          for (const name of subDirsOrNull(brain) ?? []) {
            if (stopped) break;
            // Flat convs only, same admission as the brain hit filter.
            if (CONV_ID.test(name)) checkConvDir(product, brain, name);
          }
          const v1Realms = subDirsOrNull(join(brain, "v1"));
          if (v1Realms !== null) {
            for (const realm of v1Realms) {
              if (stopped) break;
              const realmDir = join(brain, "v1", realm);
              for (const actor of subDirsOrNull(realmDir) ?? []) {
                if (stopped) break;
                const actorDir = join(realmDir, actor);
                for (const leaf of subDirsOrNull(actorDir) ?? []) {
                  if (stopped) break;
                  checkConvDir(product, brain, `v1/${realm}/${actor}/${leaf}`);
                }
              }
            }
          }
        }
      }
    } catch {
      console.error(`agy-watch: bare-conv registration failed; pre-existing conv dirs decide nothing until a later hit (decides nothing)`);
    }
  }
  if (!stopped) reconcileDiscovery();
  ready = true;
  emitNow();

  return () => {
    if (stopped) return;
    stopped = true;
    if (emitTimer !== null) clearTimeout(emitTimer);
    if (discoveryTimer !== null) clearTimeout(discoveryTimer);
    if (dirtyTimer !== null) clearTimeout(dirtyTimer);
    emitTimer = null;
    discoveryTimer = null;
    dirtyTimer = null;
    for (const [id, stop] of [...watchers.entries()]) {
      try {
        stop();
      } catch {
        // one failing watcher must not strand the rest
        console.error(`agy-watch: watcher stop threw for ${id} on teardown; remaining watchers still close (decides nothing)`);
      }
    }
    watchers.clear();
    pending.clear();
    swarms.clear();
    discoveryPool.close();
  };
}
