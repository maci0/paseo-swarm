// Change-driven watchers for Antigravity swarms under ~/.gemini.
// Uses fs.watch on only the directories that feed the subscribed swarm(s), plus a single
// timer for the earliest stuck or tool-error-settle deadline (none when no member can trip one).
import { type FSWatcher, existsSync, readdirSync, statSync, watch } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { Exchange, Swarm } from "../shared/swarm";
import { type AgySwarmLocation, type InspectOptions, inspectAgySwarm, listAgySwarmDirs, parseAgySwarmId } from "./agy";
import { coordinatorConversation, lastExchange, onAgySendChange } from "./agysend";

const CONV_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_SEGMENT = /^[\w.-]+$/;
const SWARM_FILES = new Set(["members.json", "board.jsonl", "view.json", "view.html", "plan.json"]);
const DEFAULT_DEBOUNCE_MS = 50;
const TORN_RETRY_MS = 150;
/** Cap on newly created non-swarm conversations watched during one list session. */
const MAX_PENDING_CONVS = 64;

type NameFilter = (name: string | null) => boolean;

/** Reconciles a set of non-recursive directory watchers, updating filters in place without churn. */
class DirWatchPool {
  private readonly entries = new Map<string, { watcher: FSWatcher; filters: NameFilter[] }>();
  private closed = false;

  constructor(private readonly onHit: (dir: string, name: string | null) => void) {}

  /** Replaces the desired watched directories and their filename filters. */
  sync(desired: ReadonlyMap<string, NameFilter[]>): void {
    if (this.closed) return;
    for (const [dir, entry] of this.entries) {
      if (!desired.has(dir)) {
        entry.watcher.close();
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
            if (entry.filters.some((fn) => fn(name))) this.onHit(dir, name);
          }),
        };
        entry.watcher.on("error", () => {
          // Directory removed or unreadable; close cleanly and let the next reconciliation recover.
          entry.watcher.close();
          if (this.entries.get(dir) === entry) this.entries.delete(dir);
        });
        this.entries.set(dir, entry);
      } catch {
        // Directory disappeared between existsSync and watch(); ignore until parent reports it.
      }
    }
  }

  close(): void {
    this.closed = true;
    for (const { watcher } of this.entries.values()) watcher.close();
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

export interface WatchAgySwarmOptions extends InspectOptions {
  readonly root?: string;
  /** When set, also watches agy-send/<conv>.jsonl and includes `exchange` in emitted updates. */
  readonly sendLogs?: string;
  readonly debounceMs?: number;
  /** Test hook: called whenever the swarm files are actually read from disk. */
  readonly onRead?: () => void;
}

export interface AgySwarmUpdate {
  readonly swarm: Swarm | null;
  readonly exchange: Exchange | null;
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
  const debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
  const sendLogs = options.sendLogs;
  const sendConv = sendLogs ? coordinatorConversation(loc.id) : null;

  let stopped = false;
  let hasEmitted = false;
  let lastSwarm: Swarm | null = null;
  let lastSerialized = "";
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let deadlineTimer: ReturnType<typeof setTimeout> | null = null;

  const schedule = (delayMs = debounceMs) => {
    if (stopped) return;
    if (debounceTimer !== null) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      refresh();
    }, delayMs);
  };

  const pool = new DirWatchPool(() => schedule());
  const stopSend = sendConv ? onAgySendChange(sendConv, () => schedule(0)) : null;

  const armDeadline = (atMs: number | null) => {
    if (deadlineTimer !== null) {
      clearTimeout(deadlineTimer);
      deadlineTimer = null;
    }
    if (stopped || atMs === null) return;
    const wait = Math.max(10, atMs - Date.now());
    deadlineTimer = setTimeout(() => {
      deadlineTimer = null;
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
    options.onRead?.();
    const inspected = inspectAgySwarm(loc, Date.now(), options);
    reconcileWatches(inspected.memberConvs, inspected.narratorConv);
    armDeadline(inspected.nextDeadlineMs);

    // If members.json exists on disk but failed JSON.parse mid-write, hold the last good swarm
    // and retry once shortly rather than flashing "Swarm not found".
    if (inspected.exists && inspected.swarm === null && hasEmitted && lastSwarm !== null) {
      schedule(TORN_RETRY_MS);
      return;
    }

    lastSwarm = inspected.swarm;
    const exchange = sendLogs ? lastExchange(loc.id, sendLogs) : null;
    const payload: AgySwarmUpdate = { swarm: inspected.swarm, exchange };
    const serialized = JSON.stringify(payload);
    if (!hasEmitted || serialized !== lastSerialized) {
      hasEmitted = true;
      lastSerialized = serialized;
      onChange(payload);
    }
  };

  refresh();

  return () => {
    stopped = true;
    if (debounceTimer !== null) clearTimeout(debounceTimer);
    if (deadlineTimer !== null) clearTimeout(deadlineTimer);
    stopSend?.();
    pool.close();
  };
}

export interface WatchAgyListOptions extends InspectOptions {
  readonly root?: string;
  readonly debounceMs?: number;
  /** Test hook: called whenever a full brain scan runs (should be once on subscribe). */
  readonly onScan?: () => void;
  /** Test hook: called whenever an individual swarm's files are read. */
  readonly onRead?: (id: string) => void;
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
  const debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;

  let stopped = false;
  let ready = false;
  const swarms = new Map<string, Swarm>();
  const watchers = new Map<string, () => void>();
  /** Newly created non-swarm conv folders watched in case /swarm initializes inside them. */
  const pending = new Map<string, AgySwarmLocation>();
  let emitTimer: ReturnType<typeof setTimeout> | null = null;
  let lastSerialized = "";

  const emitNow = () => {
    if (stopped) return;
    const list = [...swarms.values()];
    const serialized = JSON.stringify(list);
    if (serialized === lastSerialized && ready) return;
    lastSerialized = serialized;
    onChange(list);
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
    const stop = watchAgyLocation(
      loc,
      ({ swarm }) => {
        if (swarm) swarms.set(loc.id, swarm);
        else swarms.delete(loc.id);
        scheduleEmit();
      },
      {
        ...options,
        sendLogs: undefined,
        onRead: options.onRead ? () => options.onRead?.(loc.id) : undefined,
      },
    );
    watchers.set(loc.id, stop);
  };

  const checkConvDir = (product: string, brain: string, conv: string) => {
    const id = `agy:${product}:${conv}`;
    if (watchers.has(id)) return;
    const dir = join(brain, conv, ".system_generated", "swarm");
    const loc: AgySwarmLocation = { id, dir, brain };
    if (existsSync(join(dir, "members.json"))) {
      attachSwarm(loc);
      return;
    }
    if (!existsSync(join(brain, conv))) {
      pending.delete(id);
      return;
    }
    if (!pending.has(id)) {
      if (pending.size >= MAX_PENDING_CONVS) {
        const oldest = pending.keys().next().value;
        if (oldest !== undefined) pending.delete(oldest);
      }
      pending.set(id, loc);
    }
  };

  let discoveryTimer: ReturnType<typeof setTimeout> | null = null;
  const dirtyBrains = new Set<{ product: string; brain: string; prefix: string; name: string | null }>();

  const discoveryPool = new DirWatchPool((dir, name) => {
    if (stopped) return;
    if (dir === root) {
      if (discoveryTimer === null) {
        discoveryTimer = setTimeout(() => {
          discoveryTimer = null;
          reconcileDiscovery();
        }, debounceMs);
      }
      return;
    }
    // Check if any pending conv just created its swarm/members.json.
    for (const loc of [...pending.values()]) {
      if (existsSync(join(loc.dir, "members.json"))) attachSwarm(loc);
    }
    // Check if a newly created conv under a watched brain (or v1/<realm>/<actor>) dir appeared.
    const meta = brainByDir.get(dir);
    if (meta) {
      dirtyBrains.add({ ...meta, name });
      if (discoveryTimer === null) {
        discoveryTimer = setTimeout(() => {
          discoveryTimer = null;
          processDirtyBrains();
        }, debounceMs);
      }
      return;
    }
    if (discoveryTimer === null) {
      discoveryTimer = setTimeout(() => {
        discoveryTimer = null;
        reconcileDiscovery();
      }, debounceMs);
    }
  });

  const brainByDir = new Map<string, { product: string; brain: string; prefix: string }>();

  const subDirs = (d: string) => {
    if (!existsSync(d)) return [];
    try {
      if (!statSync(d).isDirectory()) return [];
      return readdirSync(d).filter((n) => SAFE_SEGMENT.test(n) && n !== "." && n !== "..");
    } catch {
      return [];
    }
  };

  const processDirtyBrains = () => {
    const items = [...dirtyBrains];
    dirtyBrains.clear();
    for (const item of items) {
      if (item.name && (item.prefix ? SAFE_SEGMENT.test(item.name) && item.name !== "." && item.name !== ".." : CONV_ID.test(item.name))) {
        checkConvDir(item.product, item.brain, `${item.prefix}${item.name}`);
      } else if (!item.prefix && item.name === "v1") {
        reconcileDiscovery();
      } else if (item.name === null) {
        // Fallback when fs.watch omits filename: check only known dirs via full scan.
        options.onScan?.();
        for (const loc of listAgySwarmDirs(root)) attachSwarm(loc);
      }
    }
    reconcileDiscovery();
  };

  const reconcileDiscovery = () => {
    if (stopped) return;
    const desired = new Map<string, NameFilter[]>();
    brainByDir.clear();
    if (existsSync(root)) {
      desired.set(root, [(name) => name === null || (SAFE_SEGMENT.test(name) && existsSync(join(root, name, "brain")))]);
      for (const product of subDirs(root)) {
        const brain = join(root, product, "brain");
        if (!existsSync(brain)) continue;
        try {
          if (!statSync(brain).isDirectory()) continue;
        } catch {
          continue;
        }
        brainByDir.set(brain, { product, brain, prefix: "" });
        desired.set(brain, [(name) => name === null || name === "v1" || CONV_ID.test(name)]);
        const v1 = join(brain, "v1");
        if (existsSync(v1)) {
          desired.set(v1, [() => true]);
          for (const realm of subDirs(v1)) {
            const realmDir = join(v1, realm);
            desired.set(realmDir, [() => true]);
            for (const actor of subDirs(realmDir)) {
              const actorDir = join(realmDir, actor);
              brainByDir.set(actorDir, { product, brain, prefix: `v1/${realm}/${actor}/` });
              desired.set(actorDir, [(name) => name === null || (SAFE_SEGMENT.test(name) && name !== "." && name !== "..")]);
            }
          }
        }
      }
    }
    for (const loc of pending.values()) {
      addWatchTarget(desired, loc.dir, loc.brain, (name) => name === null || name === "members.json");
    }
    discoveryPool.sync(desired);
  };

  // Initial scan: once on subscribe.
  options.onScan?.();
  for (const loc of listAgySwarmDirs(root)) attachSwarm(loc);
  reconcileDiscovery();
  ready = true;
  emitNow();

  return () => {
    stopped = true;
    if (emitTimer !== null) clearTimeout(emitTimer);
    if (discoveryTimer !== null) clearTimeout(discoveryTimer);
    for (const stop of watchers.values()) stop();
    watchers.clear();
    pending.clear();
    discoveryPool.close();
  };
}
