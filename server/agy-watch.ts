// Change-driven watchers for Antigravity swarms under ~/.gemini: fs.watch on the directories that
// feed the subscribed swarms, plus one timer per swarm for its next stuck or tool-error deadline.
import { type FSWatcher, existsSync, readdirSync, statSync, watch } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import type { Exchange, Swarm } from "../shared/swarm";
import { type AgySwarmLocation, type InspectOptions, SAFE_SEGMENT, fileStamp, inspectAgySwarm, isActorSegment, isSafeSegment, parseAgySwarmId, transcriptPath } from "./agy";
import { coordinatorConversation, lastExchange, onAgySendChange, runsTurn } from "./agysend";
import { CONV_ID } from "./native";
import { MAX_TIMER_MS, monoNowMs, timerDelay } from "./timers";

const SWARM_FILES = new Set(["members.json", "board.jsonl", "view.json", "view.html", "plan.json"]);
const DEFAULT_DEBOUNCE_MS = 50;
const TORN_RETRY_MS = 150;
/** Ceiling of the retry backoff for a members.json that stays torn. */
const TORN_RETRY_MAX_MS = 2000;
const CLAIM_CHECK_MS = 5000;
/** Whole ms within setTimeout's range; anything else takes the default. */
const debounceDelay = (v: number | undefined): number =>
  v !== undefined && Number.isSafeInteger(v) && v >= 0 ? Math.min(v + 0, MAX_TIMER_MS) : DEFAULT_DEBOUNCE_MS;
/** Cap on conversations without a swarm watched by one list subscription. */
const MAX_PENDING_CONVS = 64;

type NameFilter = (name: string | null) => boolean;

/** Which folder a path names, so one deleted and made again is told apart; null when there is none. */
function dirId(dir: string): string | null {
  const st = statSync(dir, { throwIfNoEntry: false });
  return st ? `${st.dev}:${st.ino}:${st.birthtimeMs}` : null;
}

/** A set of non-recursive directory watchers; a hit is an event one of the directory's filters accepts. */
class DirWatchPool {
  private readonly entries = new Map<string, { watcher: FSWatcher; filters: NameFilter[]; id: string | null }>();
  private closed = false;
  private readonly onHit: (dir: string, name: string | null) => void;

  constructor(onHit: (dir: string, name: string | null) => void) {
    this.onHit = onHit;
  }

  /** Directories whose watch() failed, so a retry on every sync logs once. */
  private readonly unwatched = new Set<string>();

  /** Watches exactly the `desired` directories, keeping the watchers that stay. True when it added one. */
  sync(desired: ReadonlyMap<string, NameFilter[]>): boolean {
    let added = false;
    if (this.closed) return added;
    for (const [dir, entry] of this.entries) {
      if (!desired.has(dir)) {
        try { entry.watcher.close(); } catch { console.error(`agy-watch: watcher.close() threw for ${dir}; entry dropped anyway, remaining sync decides`); }
        this.entries.delete(dir);
      }
    }
    for (const [dir, filters] of desired) {
      const id = dirId(dir);
      const existing = this.entries.get(dir);
      if (existing?.id === id) {
        existing.filters = filters;
        continue;
      }
      // Another folder has the name now; the old watch is on the deleted one.
      existing?.watcher.close();
      this.entries.delete(dir);
      try {
        const entry = {
          id,
          filters,
          watcher: watch(dir, { persistent: false }, (_event, raw) => {
            if (this.closed) return;
            const name = typeof raw === "string" ? raw : raw ? String(raw) : null;
            for (const fn of entry.filters) {
              if (fn(name)) { this.onHit(dir, name); break; }
            }
          }),
        };
        entry.watcher.on("error", () => {
          // Directory removed or unreadable: drop the watch and report a hit, whose
          // refresh reinstalls it.
          try { entry.watcher.close(); } catch { console.error(`agy-watch: error-handler watcher.close() threw for ${dir}; entry still dropped below`); }
          if (this.entries.get(dir) === entry) this.entries.delete(dir);
          if (!this.closed) this.onHit(dir, null);
        });
        this.entries.set(dir, entry);
        added = true;
        this.unwatched.delete(dir);
      } catch {
        // Gone since the caller looked, or unreadable. The next sync tries again.
        if (this.unwatched.has(dir)) continue;
        this.unwatched.add(dir);
        console.error(`agy-watch: watch(${dir}) failed; changes under it are missed until a later reconcile`);
      }
    }
    return added;
  }

  close(): void {
    this.closed = true;
    for (const [dir, { watcher }] of this.entries) {
      try { watcher.close(); } catch { console.error(`agy-watch: watcher.close() threw for ${dir} on pool close; remaining watchers still close`); }
    }
    this.entries.clear();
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
  /** How often a turn another process started is checked, in ms. Default CLAIM_CHECK_MS. */
  readonly claimCheckMs?: number | undefined;
  readonly debounceMs?: number | undefined;
  /** Test hook: called whenever the swarm files are actually read from disk. */
  readonly onRead?: (() => void) | undefined;
}

export interface AgySwarmUpdate {
  readonly swarm: Swarm | null;
  readonly exchange: Exchange | null;
}

/** Same own keys with Object.is-equal values, or both null. */
export function exchangeEqual(a: Exchange | null, b: Exchange | null): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  const ar = a as Record<string, unknown>;
  const br = b as Record<string, unknown>;
  const keys = Object.keys(ar);
  return keys.length === Object.keys(br).length && keys.every((k) => Object.is(ar[k], br[k]));
}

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
  let tornRetryMs = TORN_RETRY_MS;
  let inspectFailed = false;
  let exchangeFailed = false;
  /** Set once this watcher has reported a refused deadline. */
  let deadlineRefusedPrinted = false;
  let lastDeadlineMs: number | null = null;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let deadlineTimer: ReturnType<typeof setTimeout> | null = null;
  // First write the pending refresh is for: steady writes keep resetting the debounce, so the wait is
  // also bounded from here.
  let debounceSince: number | null = null;
  const DEBOUNCE_MAX_MS = 300;

  const schedule = (delayMs?: number) => {
    if (stopped) return;
    if (debounceTimer !== null) clearTimeout(debounceTimer);
    const explicit = delayMs !== undefined;
    if (delayMs === undefined) delayMs = debounceMs;
    // An explicit delay (a send change, the retry backoff, the claim check) is a requested wait, not a
    // debounce: DEBOUNCE_MAX_MS neither caps it nor counts from it.
    debounceSince = explicit ? null : (debounceSince ?? monoNowMs());
    const wait =
      debounceSince === null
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
    // timerDelay would park a deadline past the horizon at MAX_TIMER_MS (~25 days) instead of firing it.
    const nowMs = Date.now();
    const valid =
      atMs !== null && Number.isSafeInteger(atMs) && atMs >= 0 && atMs - nowMs <= MAX_TIMER_MS ? atMs : null;
    if (atMs !== null && valid === null && !deadlineRefusedPrinted) {
      deadlineRefusedPrinted = true;
      console.error(`agy-watch: deadline ${atMs} for ${loc.id} is outside the armable horizon; stuck detection disarmed this round`);
    }
    // Keep an armed timer when the deadline has not moved.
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

  const reconcileWatches = (memberConvs: readonly string[], narratorConv: string | undefined): boolean => {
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
      // The log and the claim, as agysend names them.
      const conv = sendConv.toLowerCase();
      addWatchTarget(desired, sendLogs, dirname(sendLogs), (name) => name === null || name === `${conv}.jsonl` || name === `${conv}.lock`);
    }
    return pool.sync(desired);
  };

  const refresh = () => {
    if (stopped) return;
    try {
      options.onRead?.();
    } catch {
      console.error(`agy-watch: onRead hook threw for ${loc.id}; reading anyway`);
    }
    let inspected: ReturnType<typeof inspectAgySwarm>;
    try {
      inspected = inspectAgySwarm(loc, Date.now(), options);
    } catch {
      // Retry: a quiet swarm may raise no further event. On the backoff, because a 0 ms debounce would spin.
      if (!inspectFailed) {
        inspectFailed = true;
        console.error(`agy-watch: inspect failed for ${loc.id}; holding last snapshot and retrying (subscriber keeps stale view)`);
      }
      schedule(tornRetryMs);
      tornRetryMs = Math.min(tornRetryMs * 2, TORN_RETRY_MAX_MS);
      return;
    }
    inspectFailed = false;
    if (stopped) return;
    // On every refresh, not only when the members change: a watch on the nearest existing
    // ancestor has to move down as the missing folders appear, and the narrator's view folder
    // is watched only while the swarm folder has no view.json.
    const added = reconcileWatches(inspected.memberConvs, inspected.narratorConv);
    // A write between the read and a new watch raises no event.
    if (added && [...inspected.stamps].some(([path, stamp]) => fileStamp(path) !== stamp)) schedule();
    armDeadline(inspected.nextDeadlineMs);

    // members.json is mid-write: hold the last good swarm, or the first emit, and read again shortly
    // instead of reporting the swarm as gone. The write may finish without an event.
    if (inspected.exists && inspected.swarm === null && (lastSwarm !== null || !hasEmitted)) {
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
      if (!exchangeFailed) {
        exchangeFailed = true;
        console.error(`agy-watch: send-exchange read failed for ${loc.id}; serving null exchange`);
      }
    }
    lastExchangeValue = exchange;
    if (stopped) return;
    // A turn started before a plugin reload can die without writing to its log, which raises no event.
    if (exchange?.working && sendConv && !runsTurn(sendConv) && debounceTimer === null) schedule(options.claimCheckMs ?? CLAIM_CHECK_MS);
    const payload: AgySwarmUpdate = { swarm: inspected.swarm, exchange };
    // Every parse makes a new swarm object, so this holds only while the swarm stays null.
    const unchanged = hasEmitted && inspected.swarm === prevSwarm && exchangeEqual(exchange, prevExchange);
    const serialized = unchanged ? lastSerialized : JSON.stringify(payload);
    if (!hasEmitted || serialized !== lastSerialized) {
      hasEmitted = true;
      lastSerialized = serialized;
      try {
        onChange(payload);
      } catch {
        // Contained: a throw must not end this watcher from inside a timer or fs callback.
        console.error(`agy-watch: subscriber threw for ${loc.id}; payload recorded emitted, next change re-emits`);
      }
      if (stopped) return;
    }
  };

  try {
    refresh();
  } catch {
    console.error(`agy-watch: initial refresh failed for ${loc.id}; no snapshot emitted this round, next change re-reads`);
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
      console.error(`agy-watch: send watcher stop threw; pool still closing`);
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

/** A watched folder whose children are conversations: brain/ itself, or a remote v1/<realm>/<actor> or v2/<realm>/<actor>/<hint>. */
interface BrainDir {
  readonly product: string;
  readonly brain: string;
  /** The folder's path under brain/, "" for brain/ itself. */
  readonly prefix: string;
}

/** Whether a child of `dir` can be a conversation folder. */
const isConvName = (dir: BrainDir, name: string): boolean =>
  dir.prefix ? isSafeSegment(name) : CONV_ID.test(name);

/** When a conversation last ran: its transcript's mtime, else its folder's; 0 when neither can be read. */
function lastUsedMs(brain: string, conv: string): number {
  try {
    return (statSync(transcriptPath(brain, conv), { throwIfNoEntry: false }) ?? statSync(join(brain, conv))).mtimeMs;
  } catch {
    return 0;
  }
}

/**
 * Watches the Antigravity swarm list under `root` (~/.gemini). Conversation folders are listed on
 * subscribe and when their parent (brain/ or a remote v1 or v2 folder) is first seen; after that
 * fs events name the new ones. Each swarm found gets its own `watchAgyLocation`. Emits the list at
 * once and then on change. Returns a cleanup function that closes every watcher and timer.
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
  /** Conversations without a swarm, watched in case /swarm starts in them. */
  const pending = new Map<string, AgySwarmLocation>();
  let emitTimer: ReturnType<typeof setTimeout> | null = null;

  let lastList: Swarm[] | null = null;
  // Paths already reported as unreadable.
  const loggedUnreadable = new Set<string>();

  const emitNow = () => {
    if (stopped) return;
    // Each swarm's watcher sets a new object only when its content changed.
    const list = [...swarms.values()];
    if (lastList !== null && lastList.length === list.length && list.every((s, i) => s === lastList![i])) return;
    lastList = list;
    try {
      onChange(list);
    } catch {
      // Contained: a throw must not escape the emit timer.
      console.error(`agy-watch: subscriber threw on list emit; list recorded emitted, next change re-emits`);
    }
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
      console.error(`agy-watch: attach failed for ${loc.id}; swarm not watched this round`);
      return;
    }
    // The first read runs caller hooks synchronously, and one may have unsubscribed.
    if (stopped || watchers.has(loc.id)) {
      try {
        stop();
      } catch {
        console.error(`agy-watch: duplicate/stopped watcher stop threw for ${loc.id}; attach skipped`);
      }
      return;
    }
    watchers.set(loc.id, stop);
  };

  /** Attaches the conversation's swarm, or registers it as pending; true when newly pending, so its watch needs installing. */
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

  /** Conversation hits since the last discovery run, by watched dir and name. */
  const dirtyBrains = new Map<string, BrainDir & { name: string | null }>();
  let reconcileDue = false;
  let discoveryTimer: ReturnType<typeof setTimeout> | null = null;
  const scheduleDiscovery = () => {
    if (discoveryTimer !== null) return;
    discoveryTimer = setTimeout(() => {
      discoveryTimer = null;
      runDiscovery();
    }, debounceMs);
  };

  const discoveryPool = new DirWatchPool((dir, name) => {
    if (stopped) return;
    if (dir === root) {
      reconcileDue = true;
      scheduleDiscovery();
      return;
    }
    // A pending conversation may have its swarm now. The watch is not recursive, so the hit's name is a
    // direct child of `dir`; without a name, check them all.
    let dirPrefix = "";
    for (const loc of pending.values()) {
      if (name !== null && loc.dir !== dir) {
        if (dirPrefix === "") dirPrefix = dir + sep;
        if (!loc.dir.startsWith(dirPrefix)) continue;
        // Compares the first segment under `dir` in place.
        const segStart = dirPrefix.length;
        const segEnd = loc.dir.indexOf(sep, segStart);
        const segLen = (segEnd === -1 ? loc.dir.length : segEnd) - segStart;
        if (segLen !== name.length || !loc.dir.startsWith(name, segStart)) continue;
      }
      if (existsSync(join(loc.dir, "members.json"))) attachSwarm(loc);
    }
    const meta = brainByDir.get(dir);
    if (meta) dirtyBrains.set(`${dir}\u0000${name ?? ""}`, { ...meta, name });
    else reconcileDue = true;
    scheduleDiscovery();
  });

  const brainByDir = new Map<string, BrainDir>();

  /** True the first time `d` is reported; the set is emptied at 128 paths. */
  const noteUnreadable = (d: string): boolean => {
    if (loggedUnreadable.has(d)) return false;
    if (loggedUnreadable.size >= 128) loggedUnreadable.clear();
    loggedUnreadable.add(d);
    return true;
  };
  const subDirsOrNull = (d: string, ok: (n: string) => boolean = isSafeSegment): string[] | null => {
    try {
      if (!statSync(d).isDirectory()) return null;
      const names = readdirSync(d);
      const out: string[] = [];
      for (let i = 0; i < names.length; i++) {
        const n = names[i]!;
        if (ok(n)) out.push(n);
      }
      return out;
    } catch (e) {
      // Absence is ordinary; any other failure hides what is there, so say so.
      const code = (e as { code?: unknown })?.code;
      if (code !== "ENOENT" && code !== "ENOTDIR" && noteUnreadable(d)) {
        console.error(`agy-watch: listing ${d} failed (${String(code ?? e)}); skipping it this round`);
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
        console.error(`agy-watch: stat ${d} failed (${String(code ?? e)}); skipping it this round`);
      }
      return false;
    }
  };

  const runDiscovery = () => {
    if (stopped) return;
    const items = [...dirtyBrains.values()];
    dirtyBrains.clear();
    let needsReconcile = reconcileDue;
    reconcileDue = false;
    for (const item of items) {
      if (stopped) return;
      try {
        if (item.name === null) {
          // The platform gave no filename: list every conversation folder again.
          scanAll();
          needsReconcile = false;
        } else if (isConvName(item, item.name)) {
          // Only a newly pending conversation needs a watch of its own.
          if (checkConvDir(item.product, item.brain, `${item.prefix}${item.name}`)) needsReconcile = true;
        } else if (item.name === "v1" || item.name === "v2") {
          needsReconcile = true;
        }
      } catch {
        console.error(`agy-watch: discovery failed for one dirty brain (product=${item.product}, name=${item.name}); its swarms stay undiscovered this round`);
      }
    }
    if (needsReconcile) reconcileDiscovery();
  };

  /** Re-derives the watched folders, looking inside each conversation parent not watched before. */
  const reconcileDiscovery = () => {
    if (stopped) return;
    const desired = new Map<string, NameFilter[]>();
    const nextByDir = new Map<string, BrainDir>();
    const rootProducts = subDirsOrNull(root);
    if (rootProducts !== null || existsSync(root)) {
      desired.set(root, [(name) => name === null || (SAFE_SEGMENT.test(name) && isDir(join(root, name)))]);
      for (const product of rootProducts ?? []) {
        const brain = join(root, product, "brain");
        if (!isDir(brain)) {
          if (isDir(join(root, product))) desired.set(join(root, product), [(name) => name === null || name === "brain"]);
          continue;
        }
        nextByDir.set(brain, { product, brain, prefix: "" });
        desired.set(brain, [(name) => name === null || name === "v1" || name === "v2" || CONV_ID.test(name)]);
        const v1 = join(brain, "v1");
        const v1Realms = subDirsOrNull(v1);
        if (v1Realms !== null) {
          desired.set(v1, [() => true]);
          for (const realm of v1Realms) {
            const realmDir = join(v1, realm);
            desired.set(realmDir, [() => true]);
            for (const actor of subDirsOrNull(realmDir, isActorSegment) ?? []) {
              const actorDir = join(realmDir, actor);
              const meta: BrainDir = { product, brain, prefix: `v1/${realm}/${actor}/` };
              nextByDir.set(actorDir, meta);
              desired.set(actorDir, [(name) => name === null || isConvName(meta, name)]);
            }
          }
        }
        const v2 = join(brain, "v2");
        const v2Realms = subDirsOrNull(v2);
        if (v2Realms !== null) {
          desired.set(v2, [() => true]);
          for (const realm of v2Realms) {
            const realmDir = join(v2, realm);
            desired.set(realmDir, [() => true]);
            for (const actor of subDirsOrNull(realmDir, isActorSegment) ?? []) {
              const actorDir = join(realmDir, actor);
              desired.set(actorDir, [() => true]);
              for (const hint of subDirsOrNull(actorDir) ?? []) {
                const hintDir = join(actorDir, hint);
                const meta: BrainDir = { product, brain, prefix: `v2/${realm}/${actor}/${hint}/` };
                nextByDir.set(hintDir, meta);
                desired.set(hintDir, [(name) => name === null || isConvName(meta, name)]);
              }
            }
          }
        }
      }
    }
    const added = [...nextByDir].filter(([dir]) => !brainByDir.has(dir));
    brainByDir.clear();
    for (const [dir, meta] of nextByDir) brainByDir.set(dir, meta);
    // Conversations already in a newly watched folder raise no event of their own: attach their
    // swarms, and register the bare ones as pending so a later /swarm in them is seen.
    try {
      const found = added.flatMap(([dir, meta]) =>
        (subDirsOrNull(dir) ?? []).filter((name) => isConvName(meta, name)).map((name) => ({ meta, conv: `${meta.prefix}${name}`, usedMs: 0 })),
      );
      // Past the cap checkConvDir drops the first registered, so the least recently used go first.
      if (found.length > MAX_PENDING_CONVS) {
        for (const c of found) c.usedMs = lastUsedMs(c.meta.brain, c.conv);
        found.sort((a, b) => a.usedMs - b.usedMs);
      }
      for (const { meta, conv } of found) {
        if (stopped) return;
        checkConvDir(meta.product, meta.brain, conv);
      }
    } catch {
      console.error(`agy-watch: bare-conv registration failed; existing conversations are missed until a later event`);
    }
    for (const loc of pending.values()) {
      addWatchTarget(desired, loc.dir, loc.brain, (name) => name === null || name === "members.json");
    }
    discoveryPool.sync(desired);
    // A members.json written before its folder's watch went in raises no event either.
    for (const loc of pending.values()) {
      if (existsSync(join(loc.dir, "members.json"))) attachSwarm(loc);
    }
  };

  const scanAll = () => {
    try {
      options.onScan?.();
    } catch {
      console.error(`agy-watch: onScan hook threw; scan continues`);
    }
    brainByDir.clear();
    reconcileDiscovery();
  };

  scanAll();
  ready = true;
  emitNow();

  return () => {
    if (stopped) return;
    stopped = true;
    if (emitTimer !== null) clearTimeout(emitTimer);
    if (discoveryTimer !== null) clearTimeout(discoveryTimer);
    emitTimer = null;
    discoveryTimer = null;
    for (const [id, stop] of [...watchers.entries()]) {
      try {
        stop();
      } catch {
        console.error(`agy-watch: watcher stop threw for ${id} on teardown; remaining watchers still close`);
      }
    }
    watchers.clear();
    pending.clear();
    swarms.clear();
    discoveryPool.close();
  };
}
