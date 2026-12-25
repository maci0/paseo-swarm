// Change-driven watchers for Paseo swarms: the daemon's owned agent-list subscription
// (`paseo.agents.list({ subscribe: {} })`), live timeline subscriptions for running members of
// an open swarm, and one timer for the earliest stuck deadline.
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { type Swarm, isRecord } from "../shared/swarm";
import { activityOf, isSubagentTool } from "./native";
import { type AgentLike, PARENT_LABEL, buildPaseoSwarm, childrenByParent, descendants, parentOf } from "./paseo";
import { type Entry, mergeTail } from "./timeline";
import { DEADLINE_PAD_MS, MAX_TIMER_MS, STUCK_MS, saneNow, spanMs, timerDelay } from "./timers";

/** The daemon client handed to plugin handlers, typed through `@getpaseo/plugin` because `@getpaseo/client` is only its peer dependency. */
export type PaseoApi = PluginHandlerContext["paseo"];

const PAGE_LIMIT = 200;
/** Pages walked per agent list or timeline backfill before giving up, so a daemon that never ends its cursors cannot hang the caller. */
const MAX_LIST_PAGES = 1000;
const TIMELINE_PAGE = 400;
/** Entries kept per agent; past it the oldest drop off the board. */
const TIMELINE_MAX = 6000;
/** Concurrent timeline fetches per root. */
const TIMELINE_FETCH_CONCURRENCY = 8;
/** Concurrent root builds; daemon reads peak at this times the per-root limit. */
const ROOT_BUILD_CONCURRENCY = 4;
/** Roots without Paseo subagents that were idle longer than this are not read for native ones. */
const RECENT_MS = 7 * 24 * 3600 * 1000;
const DEFAULT_DEBOUNCE_MS = 50;
const TIMELINE_DEBOUNCE_MS = 150;
/** When the list rebuilds after a swarm failed to read, since no event need follow. */
const FAILED_READ_RETRY_MS = 10_000;
const INSTANT_CACHE_MAX = 4096;
/** Least recently used stamp first. */
const instantCache = new Map<string, number>();

/** `Date.parse` memoized by stamp: rebuilds repeat the same `updatedAt` strings. NaN for "" or an unparseable stamp. Exported for tests. */
export function instantOfStamp(stamp: string): number {
  if (!stamp) return Number.NaN;
  const hit = instantCache.get(stamp);
  if (hit !== undefined) {
    instantCache.delete(stamp);
    instantCache.set(stamp, hit);
    return hit;
  }
  const ms = Date.parse(stamp);
  if (instantCache.size >= INSTANT_CACHE_MAX) {
    const oldest = instantCache.keys().next().value;
    if (oldest !== undefined) instantCache.delete(oldest);
  }
  instantCache.set(stamp, ms);
  return ms;
}

export type StoredAgent = AgentLike & { updatedAt: string };

/** Keeps only the fields `buildPaseoSwarm` reads; returns `prev` itself when none of them changed, so usage and metric updates are no-ops. */
function pickAgent(a: AgentLike & { updatedAt: string; pendingPermissions?: readonly unknown[] }, workspace: string, prev?: StoredAgent): StoredAgent {
  const parent = parentOf(a);
  const next: StoredAgent = {
    id: a.id,
    provider: a.provider,
    model: a.model,
    title: a.title,
    status: a.status,
    labels: parent ? { [PARENT_LABEL]: parent } : {},
    archivedAt: a.archivedAt ?? null,
    // Not `attentionReason`: the daemon leaves that null or "finished" while a request is pending.
    awaitsPermission: Boolean(a.pendingPermissions?.length),
    lastError: a.lastError,
    updatedAt: a.updatedAt,
    workspace,
  };
  return prev && sameAgent(prev, next) ? prev : next;
}

function sameAgent(a: StoredAgent, b: StoredAgent): boolean {
  return (
    a.id === b.id &&
    a.provider === b.provider &&
    a.model === b.model &&
    a.title === b.title &&
    a.status === b.status &&
    (a.labels[PARENT_LABEL] ?? null) === (b.labels[PARENT_LABEL] ?? null) &&
    a.archivedAt === b.archivedAt &&
    a.awaitsPermission === b.awaitsPermission &&
    a.lastError === b.lastError &&
    a.updatedAt === b.updatedAt &&
    a.workspace === b.workspace
  );
}

interface CachedTimeline {
  readonly updatedAt: string;
  readonly epoch: string;
  readonly entries: readonly Entry[];
  /** The cache's `fetchSeq` when this fetch settled. A counter, because two fetches can share a millisecond and the clock can step back. */
  readonly fetchedAt?: number;
}

/**
 * Timelines and built swarms, shared by concurrent callers. A fetch or build that started earlier
 * never overwrites one that started later, and nothing in flight across a clear writes after it.
 */
interface PaseoCache {
  readonly timelines: GuardedMap<string, CachedTimeline>;
  /** Per root: the last built swarm, the agent records and stuck flags it was built from, and the newest timeline fetch it includes. */
  readonly built: GuardedMap<string, { agents: readonly StoredAgent[]; stuck: readonly boolean[]; swarm: Swarm; timelinesAt?: number }>;
  /** Every unsettled timeline fetch by agent id, oldest first, with the `updatedAt` it reads for. */
  readonly inflight: Map<string, { readonly updatedAt: string; readonly pending: Promise<CachedTimeline> }[]>;
  /** Newest {@link CachedTimeline.fetchedAt} handed out. */
  fetchSeq: number;
}

/** The next larger double: `v + 1` below 2^53, one ulp above, where `+ 1` stops changing the value. An unusable `v` restarts at 1. */
function nextStamp(v: number): number {
  if (!Number.isFinite(v) || v < 0) return 1;
  if (v <= 4503599627370496) return v + 1;
  let e = Math.floor(Math.log2(v));
  while (2 ** (e + 1) <= v) e++;
  while (2 ** e > v) e--;
  const next = v + 2 ** (e - 52);
  return Number.isFinite(next) ? next : 1;
}

/** A map whose async writers claim a key first; the write is dropped if the key was claimed, set or deleted, or the map cleared, since. */
export class GuardedMap<K, V> extends Map<K, V> {
  /** Advances on every clear. */
  generation = 0;
  /** Shared by all keys, so a stamp is never reused after `delete` drops its key. */
  private seq = 0;
  /** Newest stamp per key; dropped with the key. */
  private stamps = new Map<K, number>();

  /** Claims the next write of `key`, superseding every earlier claim. */
  claim(key: K): { generation: number; stamp: number } {
    const stamp = (this.seq = nextStamp(this.seq));
    this.stamps.set(key, stamp);
    return { generation: this.generation, stamp };
  }

  /** Whether nothing superseded `claimed`. */
  isCurrent(key: K, claimed: { generation: number; stamp: number }): boolean {
    return claimed.generation === this.generation && this.stamps.get(key) === claimed.stamp;
  }

  /** Writes `value` only when `claimed` is still current; returns whether it wrote. */
  setIfCurrent(key: K, value: V, claimed: { generation: number; stamp: number }): boolean {
    if (!this.isCurrent(key, claimed)) return false;
    super.set(key, value);
    return true;
  }

  /** An unconditional write supersedes every earlier claim. */
  override set(key: K, value: V): this {
    // Map's constructor calls this before the fields above are initialized.
    if (this.seq === undefined || this.stamps === undefined) return super.set(key, value);
    const stamp = (this.seq = nextStamp(this.seq));
    this.stamps.set(key, stamp);
    super.set(key, value);
    return this;
  }

  /** Newest stamp for `key`, 0 without one. */
  stampOf(key: K): number {
    return this.stamps.get(key) ?? 0;
  }

  /** Ends a claim. One that never wrote and left `key` without a value drops its stamp, so failed fetches leave nothing behind. */
  releaseClaim(key: K, claimed: { generation: number; stamp: number }): void {
    if (!this.has(key) && this.isCurrent(key, claimed)) this.stamps.delete(key);
  }

  override clear(): void {
    this.generation = nextStamp(this.generation);
    this.stamps.clear();
    super.clear();
  }

  override delete(key: K): boolean {
    this.stamps.delete(key);
    return super.delete(key);
  }
}

export function createPaseoCache(): PaseoCache {
  return { timelines: new GuardedMap(), built: new GuardedMap(), inflight: new Map(), fetchSeq: 0 };
}

/** Empties the cache; writes still in flight are dropped, and later callers do not join earlier fetches. */
export function clearPaseoCache(cache: PaseoCache): void {
  cache.timelines.clear();
  cache.built.clear();
  cache.inflight.clear();
}

/** "project" or "project / workspace" when the workspace has its own name. */
export function workspaceLabel(p: { projectName: string; workspaceName?: string | null | undefined }): string {
  const ws = p.workspaceName?.trim();
  return ws && ws !== p.projectName ? `${p.projectName} / ${ws}` : p.projectName;
}

/** Every agent the daemon lists except internal ones. Throws rather than return a truncated list. */
export async function listAllAgents(paseo: PaseoApi): Promise<StoredAgent[]> {
  const out: StoredAgent[] = [];
  let cursor: string | undefined;
  for (let pages = 0; ; pages++) {
    const page = await paseo.agents.list({ includeBackground: true, page: { limit: PAGE_LIMIT, cursor } });
    const entries = page.entries;
    for (let ei = 0; ei < entries.length; ei++) {
      const e = entries[ei]!;
      if (!e.agent.internal) out.push(pickAgent(e.agent, workspaceLabel(e.project)));
    }
    if (page.pageInfo.hasMore && !page.pageInfo.nextCursor) throw new Error("agent list page hasMore without a nextCursor");
    cursor = page.pageInfo.hasMore ? (page.pageInfo.nextCursor ?? undefined) : undefined;
    if (!cursor) break;
    if (pages >= MAX_LIST_PAGES) throw new Error(`agent list exceeded ${MAX_LIST_PAGES} pages`);
  }
  return out;
}

/**
 * An entry with only what `buildPaseoSwarm` reads: command output, diffs and reasoning are most of a
 * timeline, and the list cache keeps every agent's.
 */
function keptEntry(e: Entry): Entry {
  const { item, timestamp, turnId, seqStart, seqEnd } = e;
  const kept = (item: unknown): Entry => ({ item, timestamp, turnId, seqStart, seqEnd });
  if (!isRecord(item)) return kept(item);
  const { type, name, detail } = item;
  if (type === "user_message" || type === "assistant_message") return kept({ type, text: item.text });
  if (type !== "tool_call") return kept({ type });
  // Subagent calls become posts, output included.
  if (isRecord(detail) && (detail.type === "sub_agent" || (typeof name === "string" && isSubagentTool(name)))) return kept(item);
  // Any other call only labels what its agent is doing now.
  return kept({ type, name, detail: { type: "plain_text", label: activityOf([e]) } });
}

/** Reads the tail and joins it to `hit`, or walks back to the start when they do not join. Caches the result unless a newer fetch started since. */
async function fetchTimeline(
  paseo: PaseoApi,
  cache: PaseoCache,
  a: { id: string; updatedAt: string },
  hit: CachedTimeline | undefined,
): Promise<CachedTimeline> {
  const claimed = cache.timelines.claim(a.id);
  try {
    const ref = paseo.agents.ref(a.id).timeline;
    let page = await ref.refetch({ direction: "tail", limit: TIMELINE_PAGE });
    let entries = mergeTail(hit, { ...page, entries: page.entries.map(keptEntry) });
    if (!entries) {
      // Copies, because a page may be reused by its producer before the walk ends. `+ 0` turns a -0 seq into 0, as mergeTail does.
      const snap = (list: typeof page.entries) =>
        list.map((e) => keptEntry({ ...e, seqStart: e.seqStart + 0, seqEnd: e.seqEnd + 0 }));
      let pages = [snap(page.entries)];
      let held = page.entries.length;
      let backfillPages = 0;
      while (page.hasOlder && page.startCursor && held < TIMELINE_MAX) {
        // Empty older pages never advance `held`.
        if (++backfillPages > MAX_LIST_PAGES) throw new Error(`timeline backfill incomplete for ${a.id}`);
        page = await ref.refetch({ direction: "before", cursor: page.startCursor, limit: TIMELINE_PAGE });
        // The history was replaced since the last page (new epoch): this page is its tail, so start over from it.
        if (page.reset) {
          pages = [];
          held = 0;
        }
        pages.push(snap(page.entries));
        held += page.entries.length;
      }
      // Only the TIMELINE_MAX cap may truncate.
      if (page.hasOlder && held < TIMELINE_MAX) throw new Error(`timeline backfill incomplete for ${a.id}`);
      entries = pages.reverse().flat();
    }
    if (entries.length > TIMELINE_MAX) entries = entries.slice(-TIMELINE_MAX);
    // A dropped fetch must not advance the sequence: its stamp would pass for the cached entry's.
    const lands = cache.timelines.isCurrent(a.id, claimed);
    if (lands) cache.fetchSeq = nextStamp(cache.fetchSeq);
    const fetched: CachedTimeline = { updatedAt: a.updatedAt, epoch: page.epoch, entries, fetchedAt: cache.fetchSeq };
    cache.timelines.setIfCurrent(a.id, fetched, claimed);
    return fetched;
  } finally {
    cache.timelines.releaseClaim(a.id, claimed);
  }
}

/**
 * Re-reads a timeline only when `updatedAt` changed or `force` is set. Rows can be appended without
 * moving `updatedAt`, so an agent marked dirty by a timeline event must be forced. Exported for tests.
 */
export async function timelineCached(
  paseo: PaseoApi,
  cache: PaseoCache,
  a: { id: string; updatedAt: string },
  force = false,
): Promise<CachedTimeline> {
  const hit = cache.timelines.get(a.id);
  if (!force && hit?.updatedAt === a.updatedAt) return hit;
  // A forced read never joins a fetch: that one may have started before the event that forced it.
  const running = cache.inflight.get(a.id) ?? [];
  const joined = force ? undefined : running.findLast((f) => f.updatedAt === a.updatedAt);
  if (joined) return joined.pending;
  const own = { updatedAt: a.updatedAt, pending: fetchTimeline(paseo, cache, a, hit) };
  running.push(own);
  cache.inflight.set(a.id, running);
  try {
    return await own.pending;
  } finally {
    running.splice(running.indexOf(own), 1);
    // A cache clear may have dropped this list and a later caller started another.
    if (running.length === 0 && cache.inflight.get(a.id) === running) cache.inflight.delete(a.id);
  }
}

/**
 * Builds the swarm of every live root in `agents`, or only `onlyRoot`'s, reusing cached swarms whose
 * agents, stuck flags and timelines are unchanged. Evicts every cached swarm and timeline that is in
 * no tree built here. `watchedAgents` lists every tree member; `nextStuckAt` is the earliest epoch ms
 * at which one crosses the stuck mark.
 *
 * Without `onlyRoot`, a root whose read fails keeps its last built swarm or is left out, and
 * `incomplete` is set; it throws only when every root fails or no swarm is left to show.
 *
 * Once `cancelled` returns true no further timeline read starts, and the build throws.
 */
export async function buildPaseoSwarmsFromAgents(
  paseo: PaseoApi,
  cache: PaseoCache,
  agents: readonly StoredAgent[],
  onlyRoot?: string,
  options?: { readonly now?: number | undefined; readonly stuckMs?: number | undefined; readonly dirtyTimelines?: ReadonlySet<string> | undefined; readonly cancelled?: (() => boolean) | undefined },
): Promise<{ swarms: Swarm[]; watchedAgents: StoredAgent[]; nextStuckAt: number | null; incomplete: boolean }> {
  const sane = saneNow(options?.now);
  // Clamped to the range Date.parse can return, so the age and deadline math below stays exact.
  const now = sane > 8_640_000_000_000_000 ? 8_640_000_000_000_000 : sane < -8_640_000_000_000_000 ? -8_640_000_000_000_000 : sane;
  const stuckMs = spanMs(options?.stuckMs, STUCK_MS);
  const dirty = options?.dirtyTimelines;
  const cancelled = options?.cancelled ?? (() => false);
  const childrenIdx = new Map<string, number[]>();
  const parents: (string | null)[] = new Array(agents.length);
  for (let i = 0; i < agents.length; i++) {
    const a = agents[i]!;
    const parent = parentOf(a);
    parents[i] = parent;
    if (!parent) continue;
    const kidIdx = childrenIdx.get(parent);
    if (kidIdx) kidIdx.push(i);
    else childrenIdx.set(parent, [i]);
  }
  const recentFrom = now - RECENT_MS;
  // Parsed on demand, by position: two records can share an id with different stamps.
  const instants: (number | undefined)[] = new Array(agents.length);
  const instantOf = (i: number): number => {
    const hit = instants[i];
    if (hit !== undefined) return hit;
    const ms = instantOfStamp(agents[i]!.updatedAt);
    instants[i] = ms;
    return ms;
  };
  const roots: StoredAgent[] = [];
  const rootIdx: number[] = [];
  const rootIds = new Set<string>();
  for (let ai = 0; ai < agents.length; ai++) {
    const a = agents[ai]!;
    const aid = a.id;
    const isRoot =
      onlyRoot !== undefined ? aid === onlyRoot : !a.archivedAt && !parents[ai] && (childrenIdx.has(aid) || instantOf(ai) > recentFrom);
    if (isRoot) {
      roots.push(a);
      rootIdx.push(ai);
      rootIds.add(aid);
    }
  }
  // Each root's tree as positions in `agents`, breadth first, each id once.
  const treePositions: number[][] = rootIdx.map((ri) => {
    const seen = new Set<string>([agents[ri]!.id]);
    const out = [ri];
    for (let head = 0; head < out.length; head++) {
      const kids = childrenIdx.get(agents[out[head]!]!.id);
      if (!kids) continue;
      for (let ki = 0; ki < kids.length; ki++) {
        const ci = kids[ki]!;
        const cid = agents[ci]!.id;
        if (!seen.has(cid)) {
          seen.add(cid);
          out.push(ci);
        }
      }
    }
    return out;
  });
  const trees: (StoredAgent[] | undefined)[] = new Array(treePositions.length);
  const treeAt = (ti: number): StoredAgent[] => {
    const hit = trees[ti];
    if (hit) return hit;
    const built = treePositions[ti]!.map((i) => agents[i]!);
    trees[ti] = built;
    return built;
  };
  const watchedAgents: StoredAgent[] = [];
  const liveIds = new Set<string>();
  const dirtyFlags: boolean[] = [];
  const dirtyByTree: boolean[][] = [];
  const stuckByTree: boolean[][] = [];
  let nextStuckAt: number | null = null;
  for (let ti = 0; ti < treePositions.length; ti++) {
    const positions = treePositions[ti]!;
    let anyDirty = false;
    const stuck: boolean[] = [];
    const dirtyHere: boolean[] = [];
    for (let mi = 0; mi < positions.length; mi++) {
      const pos = positions[mi]!;
      const a = agents[pos]!;
      watchedAgents.push(a);
      const aid = a.id;
      liveIds.add(aid);
      const candidate = a.status === "running" && !a.archivedAt;
      const updated = candidate ? instantOf(pos) : Number.NaN;
      const finite = candidate && Number.isFinite(updated);
      const isRunningStuck = finite && now - updated > stuckMs;
      stuck.push(isRunningStuck);
      if (finite && !isRunningStuck) {
        // Members of a tree only: a timer for any other agent would fire, change nothing and rearm at once.
        const at = updated + stuckMs + DEADLINE_PAD_MS;
        if (nextStuckAt === null || at < nextStuckAt) nextStuckAt = at;
      }
      const isDirty = dirty?.has(aid) ?? false;
      dirtyHere.push(isDirty);
      if (isDirty) anyDirty = true;
    }
    dirtyFlags.push(anyDirty);
    dirtyByTree.push(dirtyHere);
    stuckByTree.push(stuck);
  }
  // Prune candidates with their stamps at entry: a concurrent newer build that rewrites one while
  // this build awaits must keep it.
  const builtStampsAtStart = new Map<string, number>();
  for (const k of cache.built.keys()) if (!rootIds.has(k)) builtStampsAtStart.set(k, cache.built.stampOf(k));
  const timelineStampsAtStart = new Map<string, number>();
  for (const k of cache.timelines.keys()) if (!liveIds.has(k)) timelineStampsAtStart.set(k, cache.timelines.stampOf(k));

  // `hit.agents` holds the records as built; records are replaced, never mutated, so `===` is enough to compare them.
  const buildOne = async (root: StoredAgent, i: number): Promise<Swarm> => {
      const anyDirty = dirtyFlags[i]!;
      // Claimed before the awaits below, so a build that started earlier cannot overwrite a newer one.
      const claimed = cache.built.claim(root.id);
      try {
      const stuck = stuckByTree[i]!;
      const hit = cache.built.get(root.id);
      const builtAt = hit?.timelinesAt;
      const positions = treePositions[i]!;
      if (!anyDirty && hit && hit.agents.length === positions.length) {
        let unchanged = true;
        for (let pi = 0; pi < positions.length; pi++) {
          const a = agents[positions[pi]!]!;
          if (!(hit.agents[pi] === a || sameAgent(hit.agents[pi]!, a)) || stuck[pi] !== hit.stuck[pi]) {
            unchanged = false;
            break;
          }
          // A forced fetch can bring new rows under an unchanged `updatedAt`.
          if (builtAt !== undefined) {
            const t = cache.timelines.get(a.id);
            if (t && t.fetchedAt !== undefined && t.fetchedAt > builtAt) {
              unchanged = false;
              break;
            }
          }
        }
        if (unchanged) {
          return hit.swarm;
        }
      }
      const tree = treeAt(i);
      const lines = new Map<string, readonly Entry[]>();
      const misses: StoredAgent[] = [];
      const missDirty: boolean[] = [];
      const hitTimelines: (readonly [string, CachedTimeline])[] = [];
      let timelinesAt = 0;
      const treeDirty = dirtyByTree[i]!;
      for (let pi = 0; pi < tree.length; pi++) {
        const a = tree[pi]!;
        const aid = a.id;
        const hit = cache.timelines.get(aid);
        const fetchedAt = hit?.fetchedAt ?? 0;
        if (fetchedAt > timelinesAt) timelinesAt = fetchedAt;
        if (!treeDirty[pi] && hit?.updatedAt === a.updatedAt) {
          lines.set(aid, hit.entries);
          hitTimelines.push([aid, hit]);
        } else {
          misses.push(a);
          missDirty.push(treeDirty[pi]!);
        }
      }
      let superseded = false;
      if (misses.length > 0) {
        const fetchedMisses: (readonly [string, CachedTimeline])[] = new Array(misses.length);
        let nextMiss = 0;
        const workers = Array.from({ length: Math.min(TIMELINE_FETCH_CONCURRENCY, misses.length) }, async () => {
          while (nextMiss < misses.length) {
            if (cancelled()) throw new Error("build cancelled");
            const mi = nextMiss++;
            fetchedMisses[mi] = [misses[mi]!.id, await timelineCached(paseo, cache, misses[mi]!, missDirty[mi]!)] as const;
          }
        });
        await Promise.all(workers);
        for (let fi = 0; fi < fetchedMisses.length; fi++) {
          // Stamp with the fetch the lines came from, not the live entry: a concurrent newer fetch would
          // otherwise mark these older lines as current.
          const [id, fetched] = fetchedMisses[fi]!;
          lines.set(id, fetched.entries);
          const fetchedAt = fetched.fetchedAt ?? 0;
          if (fetchedAt > timelinesAt) timelinesAt = fetchedAt;
          // These lines are already out of date: return the swarm uncached.
          if (cache.timelines.get(id) !== fetched) superseded = true;
        }
        // So is one served from cache whose entry was replaced meanwhile: a miss's higher fetchedAt would hide
        // the newer entry. An evicted entry is not newer.
        for (const [id, used] of hitTimelines) {
          const cur = cache.timelines.get(id);
          if (cur && cur !== used) superseded = true;
        }
      }
      const swarm = buildPaseoSwarm(root, tree, lines, now, stuckMs);
      if (!superseded) cache.built.setIfCurrent(root.id, { agents: tree, stuck, swarm, timelinesAt }, claimed);
      return swarm;
      } finally {
        cache.built.releaseClaim(root.id, claimed);
      }
  };
  const results: (Swarm | undefined)[] = new Array(roots.length);
  const failures: unknown[] = [];
  let nextRoot = 0;
  await Promise.all(
    Array.from({ length: Math.min(ROOT_BUILD_CONCURRENCY, roots.length) }, async () => {
      while (nextRoot < roots.length) {
        const i = nextRoot++;
        const root = roots[i]!;
        try {
          results[i] = await buildOne(root, i);
        } catch (error) {
          if (onlyRoot !== undefined || cancelled()) throw error;
          failures.push(error);
          results[i] = cache.built.get(root.id)?.swarm;
          console.error(`paseo-watch: reading swarm ${root.id} failed, ${results[i] ? "showing its last state" : "leaving it out"}: ${String(error)}`);
        }
      }
    }),
  );
  // Also when nothing else is a swarm: an empty list would say there is none.
  if (failures.length > 0 && (failures.length === roots.length || !results.some((s) => s !== undefined && s.members.length > 1))) throw failures[0];
  for (const [id, stamp] of builtStampsAtStart) {
    if (cache.built.stampOf(id) === stamp) cache.built.delete(id);
  }
  // Timelines of agents that left every tree built here, members of a live root included.
  for (const [id, stamp] of timelineStampsAtStart) {
    if (cache.timelines.stampOf(id) === stamp) cache.timelines.delete(id);
  }
  // A lone agent with no Paseo or native subagents is not a swarm.
  const swarms = results.filter((s): s is Swarm => s !== undefined && s.members.length > 1);
  return { swarms, watchedAgents, nextStuckAt, incomplete: failures.length > 0 };
}

interface WatchPaseoOptions {
  readonly debounceMs?: number | undefined;
  readonly stuckMs?: number | undefined;
  /** When set, watches only this root agent's tree, plus live timelines of its running members. */
  readonly onlyRoot?: string;
}

/**
 * Watches Paseo swarms and calls `onOutput` when the projected output changes. Resolves only when
 * `signal` aborts; rejects when a subscription, list or build fails. Releases every daemon
 * subscription and timer either way.
 */
export async function runPaseoWatch<T>(
  paseo: PaseoApi,
  cache: PaseoCache,
  signal: AbortSignal,
  project: (swarms: Swarm[]) => T,
  onOutput: (output: T) => void,
  options: WatchPaseoOptions = {},
): Promise<void> {
  if (signal.aborted) return;
  const debounceMs = spanMs(options.debounceMs, DEFAULT_DEBOUNCE_MS);
  const stuckMs = spanMs(options.stuckMs, STUCK_MS);
  const onlyRoot = options.onlyRoot;

  const first = await paseo.agents.list({ includeBackground: true, page: { limit: PAGE_LIMIT }, subscribe: {} });
  if (signal.aborted) {
    await first.subscription.release().catch(() => { console.error("paseo-watch: early subscription release failed; daemon subscription may leak"); });
    return;
  }

  const agentsById = new Map<string, StoredAgent>();
  let dirtyTimelines = new Set<string>();
  const timelineSubs = new Map<string, () => void>();
  /** Agents already named as having no timeline subscription; pruned with the wanted set. */
  const timelineWarned = new Set<string>();
  /** Agents in onlyRoot's tree: refilled from `agentsById` as each build starts, extended by updates that join it until the next. */
  const treeIds = new Set<string>();
  // Last frame, to skip pushing an unchanged one.
  let lastSwarms: readonly Swarm[] | null = null;
  let lastSerialized = "";
  // JSON per swarm object, so a frame only stringifies the swarms that changed. Built swarms are never mutated.
  const sigBySwarm = new WeakMap<Swarm, string>();
  let hasEmitted = false;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  /** The delay `debounceTimer` was armed with. */
  let debounceDelay = 0;
  let deadlineTimer: ReturnType<typeof setTimeout> | null = null;
  let building = false;
  let pendingRebuild = false;
  const failure: { set: boolean; error?: unknown } = { set: false };
  let wake = () => {};
  // The first failure ends the watch, so the screen says it could not refresh and resubscribes.
  const fail = (error: unknown) => {
    if (!failure.set) {
      failure.set = true;
      failure.error = error;
    } else {
      console.error(`paseo-watch: later failure dropped (first failure decides the watch): ${String(error)}`);
    }
    wake();
  };
  // Set before teardown awaits the release: a snapshot arriving meanwhile must not rebuild, emit or arm timers.
  let exiting = false;
  const stopped = () => exiting || signal.aborted || failure.set;

  // A newer snapshot supersedes a load still paging: the stale one neither writes nor fails the watch.
  let snapshotGeneration = 0;
  // Updates that arrive while a snapshot pages, replayed in order once it lands. Null when none is loading.
  let queuedUpdates: (() => void)[] | null = null;
  /** Replaces `agentsById` with a whole snapshot. False when superseded or the watch ended first. */
  const loadSnapshot = async (
    page: { entries: typeof first.entries; pageInfo: typeof first.pageInfo },
    generation = snapshotGeneration,
  ): Promise<boolean> => {
    const next = new Map<string, StoredAgent>();
    const add = (entries: typeof first.entries) => {
      for (const e of entries) {
        if (e.agent.internal) continue;
        const eid = e.agent.id;
        // Reused when unchanged, so an identical snapshot keeps every cached swarm.
        const prev = generation === snapshotGeneration ? agentsById.get(eid) : undefined;
        next.set(eid, pickAgent(e.agent, workspaceLabel(e.project), prev));
      }
    };
    add(page.entries);
    if (page.pageInfo.hasMore && !page.pageInfo.nextCursor) throw new Error("agent list page hasMore without a nextCursor");
    let cursor = page.pageInfo.hasMore ? (page.pageInfo.nextCursor ?? undefined) : undefined;
    let pages = 0;
    while (cursor && !stopped() && generation === snapshotGeneration) {
      if (++pages > MAX_LIST_PAGES) throw new Error(`agent list exceeded ${MAX_LIST_PAGES} pages`);
      const more = await paseo.agents.list({ includeBackground: true, page: { limit: PAGE_LIMIT, cursor } });
      if (generation !== snapshotGeneration) return false;
      add(more.entries);
      if (more.pageInfo.hasMore && !more.pageInfo.nextCursor) throw new Error("agent list page hasMore without a nextCursor");
      cursor = more.pageInfo.hasMore ? (more.pageInfo.nextCursor ?? undefined) : undefined;
    }
    if (stopped() || generation !== snapshotGeneration) return false;
    for (const id of agentsById.keys()) if (!next.has(id)) agentsById.delete(id);
    for (const [id, a] of next) agentsById.set(id, a);
    const queued = queuedUpdates;
    if (queued) {
      queuedUpdates = null;
      for (const apply of queued) apply();
    }
    return true;
  };

  const armDeadline = (nextAt: number | null) => {
    if (deadlineTimer !== null) {
      clearTimeout(deadlineTimer);
      deadlineTimer = null;
    }
    if (stopped()) return;
    if (nextAt === null) return;
    const timer = setTimeout(() => {
      if (deadlineTimer === timer) deadlineTimer = null;
      void rebuild().catch(fail);
    }, Number.isSafeInteger(nextAt) ? timerDelay(Math.max(10, nextAt - Date.now())) : timerDelay(MAX_TIMER_MS));
    deadlineTimer = timer;
  };


  /** Subscribes to the timelines of running members and drops the rest. */
  const syncTimelineSubs = (watched: readonly AgentLike[]) => {
    const wanted = new Set<string>();
    for (let wi = 0; wi < watched.length; wi++) { const a = watched[wi]!; if (a.status === "running" && !a.archivedAt) wanted.add(a.id); }
    for (const id of timelineWarned) if (!wanted.has(id)) timelineWarned.delete(id);
    for (const [id, stop] of timelineSubs) {
      if (!wanted.has(id)) {
        timelineSubs.delete(id);
        stop();
      }
    }
    for (const id of wanted) {
      if (timelineSubs.has(id)) continue;
      const timeline = paseo.agents.ref(id).timeline;
      if (typeof timeline?.subscribe !== "function") {
        if (!timelineWarned.has(id)) {
          timelineWarned.add(id);
          console.error(`paseo-watch: timeline subscribe unavailable for ${id}; no live updates for this agent`);
        }
        continue;
      }
      // The SDK releases a failed subscription, and rejects `ready` when released before the host
      // accepted it: only a loss this watch did not ask for ends it.
      let released = false;
      const lost = (error: unknown) => {
        if (released) return;
        released = true;
        fail(error);
      };
      const sub = timeline.subscribe(({ event }) => {
        if (stopped()) return;
        if (event.type === "error") return lost(new Error(event.error));
        dirtyTimelines.add(id);
        scheduleRebuild(TIMELINE_DEBOUNCE_MS);
      });
      if (sub.ready && typeof sub.ready.catch === "function") void sub.ready.catch(lost);
      else console.error(`paseo-watch: timeline subscribe returned no ready promise for ${id}; a failed subscription will go unnoticed`);
      timelineSubs.set(id, () => {
        released = true;
        try {
          sub();
        } catch {
          console.error(`paseo-watch: timeline unsubscribe for ${id} threw; that subscription may leak`);
        }
      });
    }
  };

  const rebuild = async () => {
    if (stopped()) return;
    if (building) {
      pendingRebuild = true;
      return;
    }
    building = true;
    try {
      do {
        pendingRebuild = false;
        // The build keeps this set; events during it mark the new one.
        const dirty = dirtyTimelines.size > 0 ? dirtyTimelines : undefined;
        if (dirty) dirtyTimelines = new Set<string>();
        const agents = [...agentsById.values()];
        if (onlyRoot !== undefined) {
          const root = agentsById.get(onlyRoot);
          const tree = root ? descendants(root, childrenByParent(agents)) : [];
          treeIds.clear();
          for (const a of tree) treeIds.add(a.id);
          // Before the build reads the timelines: a row appended during the reads then marks its agent dirty.
          syncTimelineSubs(tree);
        }
        const now = Date.now();
        const { swarms, nextStuckAt, incomplete } = await buildPaseoSwarmsFromAgents(
          paseo,
          cache,
          agents,
          onlyRoot,
          { now, stuckMs, dirtyTimelines: dirty, cancelled: stopped },
        );
        if (stopped()) return;
        const retryAt = incomplete ? Date.now() + FAILED_READ_RETRY_MS : null;
        armDeadline(retryAt !== null && (nextStuckAt === null || retryAt < nextStuckAt) ? retryAt : nextStuckAt);
        let unchanged = false;
        if (hasEmitted && lastSwarms && swarms.length === lastSwarms.length) {
          unchanged = true;
          for (let i = 0; i < swarms.length; i++) {
            if (swarms[i] !== lastSwarms[i]) {
              unchanged = false;
              break;
            }
          }
        }
        if (unchanged) continue;
        lastSwarms = swarms;
        const output = project(swarms);
        let serialized: string;
        // Joined pieces equal JSON.stringify(swarms).
        if (output === (swarms as unknown)) {
          let frame = "[";
          for (let i = 0; i < swarms.length; i++) {
            const piece = sigBySwarm.get(swarms[i]!) ?? JSON.stringify(swarms[i]!);
            sigBySwarm.set(swarms[i]!, piece);
            if (i > 0) frame += ",";
            frame += piece;
          }
          serialized = frame + "]";
        } else {
          serialized = JSON.stringify(output);
        }
        if (!hasEmitted || serialized !== lastSerialized) {
          hasEmitted = true;
          lastSerialized = serialized;
          onOutput(output);
        }
      } while (pendingRebuild && !stopped());
    } catch (error) {
      // A build cut short by the end of the watch is not a failure of its own.
      if (!stopped()) throw error;
    } finally {
      building = false;
      // Set after the loop's last check, or left behind by a build that threw.
      if (pendingRebuild && !stopped()) {
        pendingRebuild = false;
        void rebuild().catch(fail);
      }
    }
  };

  /** Rebuilds within `delay`. A pending rebuild due sooner stands: pushing it back on every event would starve a busy swarm. */
  const scheduleRebuild = (delay = debounceMs) => {
    if (stopped()) return;
    if (debounceTimer !== null) {
      if (debounceDelay <= delay) return;
      clearTimeout(debounceTimer);
    }
    debounceDelay = delay;
    const timer = setTimeout(() => {
      // clearTimeout cannot recall a callback already dequeued; it must not clear a newer timer's handle.
      if (debounceTimer === timer) debounceTimer = null;
      void rebuild().catch(fail);
    }, timerDelay(delay));
    debounceTimer = timer;
  };

  let lastSubId = first.subscriptionId;
  let unsubscribeObserver: (() => void) | null = null;

  try {
    await loadSnapshot(first);
    if (stopped()) return;

    unsubscribeObserver = first.subscription.subscribe({
      snapshot: (snap) => {
        if (stopped()) return;
        // Subscribing replays the snapshot already loaded; a reconnect brings a new id.
        if (snap.subscriptionId === lastSubId) return;
        lastSubId = snap.subscriptionId;
        const generation = (snapshotGeneration = nextStamp(snapshotGeneration));
        // Updates queued for a superseded snapshot are older than this one.
        queuedUpdates = [];
        void loadSnapshot(snap, generation)
          .then((fresh) => (fresh ? rebuild() : undefined))
          .catch((error: unknown) => {
            // A superseded load's failure is stale.
            if (generation === snapshotGeneration) fail(error);
          });
      },
      // The host refused to restore the subscription after a reconnect; the SDK has released it.
      error: fail,
      update: (message) => {
        if (stopped() || message.type !== "agent_update") return;
        const payload = message.payload;
        const apply = () => {
          const id = payload.kind === "remove" ? payload.agentId : payload.agent.id;
          const prev = agentsById.get(id);
          if (payload.kind === "remove" || payload.agent.internal) {
            if (!agentsById.delete(id)) return;
            if (onlyRoot !== undefined && !treeIds.delete(id)) return;
          } else {
            const next = pickAgent(payload.agent, payload.project ? workspaceLabel(payload.project) : (prev?.workspace ?? ""), prev);
            if (next === prev) return;
            agentsById.set(id, next);
            if (onlyRoot !== undefined) {
              const parent = parentOf(next);
              if (id !== onlyRoot && !treeIds.has(id) && !(parent !== null && treeIds.has(parent))) return;
              treeIds.add(id);
            }
          }
          scheduleRebuild();
        };
        // Applied now, the snapshot's swap-in would wipe it.
        if (queuedUpdates) queuedUpdates.push(apply);
        else apply();
      },
    });

    // Not awaited: an abort or a lost subscription ends the watch while the first build still reads.
    void rebuild().catch(fail);

    let abortListener: (() => void) | null = null;
    await new Promise<void>((resolve) => {
      wake = resolve;
      if (signal.aborted || failure.set) resolve();
      else {
        abortListener = () => resolve();
        signal.addEventListener("abort", abortListener, { once: true });
      }
    });
    // A failure leaves the listener on a signal that may outlive this watch.
    if (abortListener) signal.removeEventListener?.("abort", abortListener);
    if (failure.set) throw failure.error;
  } finally {
    // Nothing below may throw: it would mask the watch's error or skip the subscription release.
    exiting = true;
    if (debounceTimer !== null) clearTimeout(debounceTimer);
    if (deadlineTimer !== null) clearTimeout(deadlineTimer);
    try {
      unsubscribeObserver?.();
    } catch {
      console.error("paseo-watch: observer unsubscribe threw on teardown; that subscription may leak");
    }
    unsubscribeObserver = null;
    for (const stop of timelineSubs.values()) {
      try {
        stop();
      } catch {
        console.error("paseo-watch: timeline stop threw on teardown; that subscription may leak");
      }
    }
    timelineSubs.clear();
    await first.subscription.release().catch(() => { console.error("paseo-watch: subscription release failed on teardown; daemon subscription may leak"); });
  }
}
