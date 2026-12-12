// Change-driven watchers for Paseo swarms using the daemon's owned agent-list subscription
// (`paseo.agents.list({ subscribe: {} })`), live timeline subscriptions for running members of
// an open swarm, and a single timer for the earliest stuck deadline.
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { Swarm } from "../shared/swarm";
import { STUCK_MS } from "./agy";
import { type AgentLike, PARENT_LABEL, buildPaseoSwarm, parentOf } from "./paseo";
import { type Entry, mergeTail } from "./timeline";
import { DEADLINE_PAD_MS, MAX_TIMER_MS, saneNow, spanMs, timerDelay } from "./timers";

/** The daemon client handed to plugin handlers. `@getpaseo/client` is not installed in a plugin checkout. */
export type PaseoApi = PluginHandlerContext["paseo"];

const PAGE_LIMIT = 200;
/** Hard cap on pages walked per agent-list fetch, so an endless-cursor daemon cannot hang/OOM the caller. */
const MAX_LIST_PAGES = 1000;
const TIMELINE_PAGE = 400;
/** Per-agent history cap; past it the oldest entries drop off the board. */
const TIMELINE_MAX = 6000;
/** Max concurrent timeline fetches in one build: unbounded Promise.all opened one daemon
 *  refetch per miss, so a large cold roster hammered the daemon socket pool at once. */
const TIMELINE_FETCH_CONCURRENCY = 8;
/** Max roots built concurrently in one build: each root's per-tree fetch window above is
 *  bounded, but roots themselves ran unbounded in parallel, so those windows stacked
 *  (R roots x up to 8 fetches) on a large cold roster. Bounds the cross-root stack; the
 *  per-tree window bounds fetches inside one root. */
const ROOT_BUILD_CONCURRENCY = 4;
/** Roots idle longer than this are not scanned for native subagents. */
const RECENT_MS = 7 * 24 * 3600 * 1000;
const DEFAULT_DEBOUNCE_MS = 50;
const TIMELINE_DEBOUNCE_MS = 150;
/** Bound for the updatedAt→instant cache below. Eviction drops the least-recently-used stamp (a hit re-inserts at the tail), never the whole cache: clearing on full forced every hot stamp through a re-parse in the same frame. */
const INSTANT_CACHE_MAX = 4096;
const instantCache = new Map<string, number>();

/**
 * Date.parse memoised by the stamp string itself: a roster's updatedAt strings repeat
 * across rebuilds verbatim, so each distinct stamp parses once per cache-clear instead
 * of per rebuild. No speed-up figure is claimed for the memo (none was recorded beside
 * an interleaved base in this repo; a 5k-stamp in-isolation pass would not measure the
 * rebuild verdict); what is pinned is the work count and the verdict: a repeat stamp
 * reuses the one parsed instant, keyed by string never by id, so two records sharing
 * an id with different stamps keep their own instants (tests/watch.test.ts
 * instantOfStamp reuse + planted-fault cases). Exported for tests: the memo's parse
 * count and clear-when-full bound are observable only here.
 */
export function instantOfStamp(stamp: string): number {
  if (!stamp) return Number.NaN;
  const hit = instantCache.get(stamp);
  if (hit !== undefined) {
    // Re-insert at the tail: eviction below drops the head (least-recently-used),
    // so a stamp recurring verbatim across rebuilds survives one-off churn stamps
    // instead of being evicted in insertion order while they stay. No parse-count
    // figure is claimed for the touch (no interleaved recurring+fresh roster bench
    // is kept in this repo; the reuse case in tests/watch.test.ts pins the touch
    // survives >cap churn, not a 20k-vs-28k count); what is pinned is the verdict:
    // a touched stamp stays cached, an untouched one is the eviction head.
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

/** Keeps only the fields `buildPaseoSwarm` reads so unrelated updates (usage, metrics, metadata) are no-ops.
 * `prev` is the stored record for this id, when one exists: an unchanged upsert/snapshot entry
 * — the common event, every usage/metric-only tick the daemon pushes — reuses that object
 * instead of allocating a fresh record (and a fresh labels object) just for `sameAgent` to
 * compare-equal and discard. Same verdicts as the sameAgent gate it replaces at both call
 * sites: the stored label read is the trimmed parent (`labels` here holds exactly that or
 * `{}`), and every field compares with `===` against the same normalisations (`?? null`) the
 * constructed record carried — each field is read once, off `a`, here and there. A hand-built
 * `prev` with an untrimmed label only misses the reuse (a fresh record, same output), as
 * sameAgent already allowed. `prev === undefined` (first sight, or a record from another
 * registration) always builds fresh. */
function pickAgent(a: AgentLike & { updatedAt: string }, workspace: string, prev?: StoredAgent): StoredAgent {
  const parent = parentOf(a);
  if (
    prev !== undefined &&
    prev.id === a.id &&
    prev.provider === a.provider &&
    prev.model === a.model &&
    prev.title === a.title &&
    prev.status === a.status &&
    (prev.labels[PARENT_LABEL] ?? null) === parent &&
    prev.archivedAt === (a.archivedAt ?? null) &&
    prev.attentionReason === (a.attentionReason ?? null) &&
    prev.lastError === a.lastError &&
    prev.updatedAt === a.updatedAt &&
    prev.workspace === workspace
  ) {
    return prev;
  }
  return {
    id: a.id,
    provider: a.provider,
    model: a.model,
    title: a.title,
    status: a.status,
    labels: parent ? { [PARENT_LABEL]: parent } : {},
    archivedAt: a.archivedAt ?? null,
    attentionReason: a.attentionReason ?? null,
    lastError: a.lastError,
    updatedAt: a.updatedAt,
    workspace,
  };
}

function sameAgent(a: StoredAgent | undefined, b: StoredAgent): boolean {
  if (!a) return false;
  // Stored records come from pickAgent, which stores the trimmed parent label (or {}),
  // so comparing the stored label is the same verdict as two parentOf trims per update;
  // a hand-built record with an untrimmed label only misses the reuse (extra rebuild,
  // same output), never serves a stale record.
  return (
    a.id === b.id &&
    a.provider === b.provider &&
    a.model === b.model &&
    a.title === b.title &&
    a.status === b.status &&
    (a.labels[PARENT_LABEL] ?? null) === (b.labels[PARENT_LABEL] ?? null) &&
    a.archivedAt === b.archivedAt &&
    a.attentionReason === b.attentionReason &&
    a.lastError === b.lastError &&
    a.updatedAt === b.updatedAt &&
    a.workspace === b.workspace
  );
}

/** Refills `buf` with the map's values in map order and returns it, so rebuilds reuse one roster-sized array instead of copying the roster per rebuild. Read only until the build settles, before the next rebuild refills it. */
function agentsArrayOf(m: Map<string, StoredAgent>, buf: StoredAgent[]): StoredAgent[] {
  let n = 0;
  for (const a of m.values()) buf[n++] = a;
  buf.length = n;
  return buf;
}

interface CachedTimeline {
  readonly updatedAt: string;
  readonly epoch: string;
  readonly entries: readonly Entry[];
  /**
   * Monotonic fetch sequence this fetch settled at; the built-swarm cache must not outlive a newer
   * timeline fetch. A counter, not `Date.now()`: wall-clock equality (two fetches in one ms) or a
   * backward clock step made a newer fetch compare `<=` the built stamp, serving the stale swarm.
   */
  readonly fetchedAt?: number;
}

/**
 * Shared across every concurrent caller (one-shot RPCs and live watchers) for one server registration.
 * Writes are generation-guarded: a fetch/build that started earlier must never overwrite a result
 * that settled later, and a second caller for the same agent reuses the in-flight fetch instead of
 * starting a duplicate one that could settle out of order. `generation` advances on every cache
 * clear so a fetch that was in flight across a clear cannot resurrect cleared entries.
 */
interface PaseoCache {
  readonly timelines: GuardedMap<string, CachedTimeline>;
  /** Per root: the last built swarm, the agent records + stuck flags it was built from, and the newest timeline fetch it included. */
  readonly built: GuardedMap<string, { agents: readonly StoredAgent[]; stuck: readonly boolean[]; swarm: Swarm; timelinesAt?: number }>;
  /** In-flight timeline fetches by agent id, shared by concurrent callers. */
  readonly inflight: Map<string, Promise<CachedTimeline>>;
  readonly treeIds: Map<string, ReadonlySet<string>>;
  /** Next {@link CachedTimeline.fetchedAt} sequence; incremented once per settled fetch, never wall-clock. */
  fetchSeq: number;
}

/**
 * A map whose writes carry a generation stamp: a write claimed under an older generation (that is,
 * started before a clear) is dropped instead of resurrecting cleared entries. Clearing the map
 * advances the generation, so the existing server teardown (`cache.timelines.clear()` in
 * `index.server.ts`) invalidates in-flight writes without needing a dedicated clear call.
 *
 * Next value for a monotonic stamp/counter held in a double. Plain `+1` stalls at/above 2^53
 * (9007199254740992 + 1 === 9007199254740992) and a fixed `+2` step only moves the stall to
 * 2^54, so step by the ulp spacing at the current magnitude (1 below 2^53, 2 in [2^53, 2^54),
 * 4 in [2^54, 2^55), …): every step lands on a distinct representable double and stays strictly
 * increasing at any finite magnitude a seeded/aged counter can reach short of the top binade.
 * A non-finite or negative counter (reachable only through a corrupted/seeded field — production
 * counters start at 0) wraps to 1 rather than stalling at Infinity/NaN, as `exportSeq` in
 * index.server.ts wraps, and Number.MAX_VALUE wraps the same way: its ulp step is the one step
 * past the largest finite double, so the unguarded sum is Infinity — a stamp no later finite
 * stamp can exceed in the `fetchedAt > builtAt` freshness test, and one JSON cannot represent.
 * Below 2^54 this is exactly the old `>= MAX_SAFE_INTEGER ? +2 : +1` sequence.
 */
function nextStamp(v: number): number {
  if (!Number.isFinite(v) || v < 0) return 1;
  if (v <= 4503599627370496) return v + 1; // 2^52: below here the ulp is <= 1, +1 is exact (covers -0 too)
  let e = Math.floor(Math.log2(v));
  while (2 ** (e + 1) <= v) e++;
  while (2 ** e > v) e--;
  const next = v + 2 ** (e - 52);
  return Number.isFinite(next) ? next : 1;
}

export class GuardedMap<K, V> extends Map<K, V> {
  /** Bumped on every clear; writes stamped with an older generation are dropped. */
  generation = 0;
  /** One monotonic counter for every key: a stamp is never reused, so a stale claim can
   *  never match a re-claim after `delete` drops the key's stamp (the old per-key counter
   *  reset to 1 and needed a retained per-key epoch to tell the claims apart). */
  private seq = 0;
  /** Newest claim stamp per key. Entries drop on `delete`, so bookkeeping is bounded by
   *  live keys + in-flight claims, not every key ever seen. */
  private stamps = new Map<K, number>();
  /** Claims not yet settled, per key. */
  private outstanding = new Map<K, number>();
  /** Claim identities not yet released; a release that does not name an outstanding claim is a no-op. */
  private live = new Set<object>();

  /** Claims the next write stamp for `key` under the current generation. */
  claim(key: K): { generation: number; stamp: number } {
    // Step by the ulp spacing at the current magnitude (nextStamp): `++seq` past 2^53
    // stalls, so two distinct claims would share a stamp and a stale write could match
    // a re-claim; saturating at MAX_SAFE_INTEGER aliases the same way. Spacing steps
    // keep stamps unique and increasing at every finite magnitude.
    const stamp = (this.seq = nextStamp(this.seq));
    this.stamps.set(key, stamp);
    this.outstanding.set(key, (this.outstanding.get(key) ?? 0) + 1);
    const claimed = { generation: this.generation, stamp };
    this.live.add(claimed);
    return claimed;
  }

  /** True only when `stamp` is still the newest for `key` and no clear happened since it was claimed. */
  isCurrent(key: K, claimed: { generation: number; stamp: number }): boolean {
    return claimed.generation === this.generation && this.stamps.get(key) === claimed.stamp;
  }

  /** Writes `value` only when `claimed` is still current; returns whether it wrote. */
  setIfCurrent(key: K, value: V, claimed: { generation: number; stamp: number }): boolean {
    if (!this.isCurrent(key, claimed)) return false;
    super.set(key, value);
    return true;
  }

  /**
   * Unconditional write (test/direct seeding): routed through the same stamp
   * bookkeeping as a claim, instead of the inherited Map.set. The inherited
   * set wrote untracked: a value seeded between a claim and its settle kept
   * the claim's stamp current, so the claimed writer settling later
   * overwrote the newer seeded value, and a prune snapshot taken before the
   * seed still matched the stamp and could delete the seeded entry. Claiming
   * here mints a fresh stamp, so older in-flight claims stop being current
   * (their late writes drop) and pre-seed prune snapshots see an advanced
   * stamp and leave the entry alone. The Map-constructor iterable lane calls
   * set before the field initializers have run (and they would wipe any
   * stamps recorded then), so that lane falls back to the plain write —
   * entries it seeds read as unclaimed (stamp 0) until their first claim,
   * exactly as an inherited-set write did; no production caller seeds by
   * constructor.
   */
  override set(key: K, value: V): this {
    if (this.seq === undefined || this.stamps === undefined) return super.set(key, value);
    // Step by the ulp spacing at the current magnitude as in claim() (nextStamp):
    // saturating would reuse the ceiling stamp, so a claim minted at the ceiling still
    // compared current after this seed and its late write overwrote the seeded value,
    // two seeds (or a pre-seed prune snapshot) shared one stamp, and a prune snapshot
    // taken before a newer seed still matched (stampOf equal), so the stale prune
    // deleted the newer entry.
    const stamp = (this.seq = nextStamp(this.seq));
    this.stamps.set(key, stamp);
    super.set(key, value);
    return this;
  }

  /** Newest claim stamp for `key` (0 when never claimed). Build pruning snapshots these at entry. */
  stampOf(key: K): number {
    return this.stamps.get(key) ?? 0;
  }

  /**
   * Releases `claimed` once its write has settled (written or dropped). The claim object
   * itself is the handle: an untied release (double release, or one landing after a
   * `clear()` dropped the bookkeeping) must not eat a newer claim's outstanding count —
   * that eat, followed by a `delete()`, dropped the newer claim's stamp and let a stale
   * claim match a re-claim and resurrect its write (reproduced). `key` is accepted for
   * the existing call sites; identity, not the key, decides.
   */
  releaseClaim(key: K, claimed: { generation: number; stamp: number }): void {
    if (!this.live.delete(claimed)) return;
    const left = (this.outstanding.get(key) ?? 0) - 1;
    if (left > 0) {
      this.outstanding.set(key, left);
      return;
    }
    this.outstanding.delete(key);
  }

  override clear(): void {
    // Step as in claim() (nextStamp): a stalled generation (plain `generation++` at/above
    // 2^53, a fixed +2 at 2^54, or saturating at MAX_SAFE_INTEGER) would let a pre-clear
    // claim compare equal again and resurrect cleared entries.
    this.generation = nextStamp(this.generation);
    this.stamps.clear();
    this.outstanding.clear();
    this.live.clear();
    super.clear();
  }

  override delete(key: K): boolean {
    // Dropping the stamp invalidates outstanding claims for `key` (their stamps no
    // longer match; the global counter keeps a later re-claim from reusing one)
    // without touching other keys' in-flight writes. `stampOf` reads 0 for a dropped
    // key, which no live claim's stamp equals, so prune snapshots stay consistent.
    this.stamps.delete(key);
    return super.delete(key);
  }
}

export function createPaseoCache(): PaseoCache {
  return { timelines: new GuardedMap(), built: new GuardedMap(), inflight: new Map(), treeIds: new Map(), fetchSeq: 0 };
}

/** Empties every cache map and drops in-flight fetch registrations. In-flight writes are dropped by the generation guard. */
export function clearPaseoCache(cache: PaseoCache): void {
  cache.timelines.clear();
  cache.built.clear();
  cache.inflight.clear();
  cache.treeIds.clear();
  inflightFetches.delete(cache);
}

/** What an in-flight fetch is reading, so later callers know whether joining it would serve stale data. */
const inflightTargets = new WeakMap<Promise<unknown>, { id: string; updatedAt: string }>();
/**
 * Every in-flight fetch per agent, newest registration last. `cache.inflight` holds only the newest
 * fetch, so a forced/newer fetch settling deleted the one registration and orphaned a still-running
 * older fetch: the next caller for that older `updatedAt` started a duplicate fetch whose later claim
 * overwrote the newer cached entry with older bytes. Keeping each fetch registered until it settles
 * lets that caller join the fetch already running instead (proven: v1 gated, v2 settles, v1 caller
 * duplicated the fetch and downgraded the cache v2->v1). Identity-checked removal keeps a superseded
 * fetch's settle from unregistering its successor; a cache clear drops the whole registry with it.
 */
const inflightFetches = new WeakMap<PaseoCache, Map<string, Promise<CachedTimeline>[]>>();

function inflightRegistry(cache: PaseoCache): Map<string, Promise<CachedTimeline>[]> {
  let byAgent = inflightFetches.get(cache);
  if (!byAgent) {
    byAgent = new Map();
    inflightFetches.set(cache, byAgent);
  }
  return byAgent;
}

/** "project" or "project / workspace" when the workspace has its own name. */
export function workspaceLabel(p: { projectName: string; workspaceName?: string | null | undefined }): string {
  const ws = p.workspaceName?.trim();
  return ws && ws !== p.projectName ? `${p.projectName} / ${ws}` : p.projectName;
}

// Per-object memo for workspaceLabel: a page/snapshot carries one project object
// for many entries (PAGE_LIMIT=200), each re-trimming the same workspaceName.
// Keyed by the project object itself (WeakMap), storing the two source fields
// beside the label, so a mutated object (same identity, new field values)
// never serves a stale label: a hit counts only while both fields still match
// the stored pair, and a miss re-derives with the verbatim trim expression.
const workspaceLabelCache = new WeakMap<object, { projectName: string; workspaceName: string | null | undefined; label: string }>();
function workspaceLabelCached(p: { projectName: string; workspaceName?: string | null | undefined }): string {
  const hit = workspaceLabelCache.get(p);
  if (hit !== undefined && hit.projectName === p.projectName && hit.workspaceName === p.workspaceName) return hit.label;
  const label = workspaceLabel(p);
  workspaceLabelCache.set(p, { projectName: p.projectName, workspaceName: p.workspaceName, label });
  return label;
}

export async function listAllAgents(paseo: PaseoApi): Promise<StoredAgent[]> {
  const out: StoredAgent[] = [];
  let cursor: string | undefined;
  for (let pages = 0; ; pages++) {
    const page = await paseo.agents.list({ includeBackground: true, page: { limit: PAGE_LIMIT, cursor } });
    const entries = page.entries;
    for (let ei = 0; ei < entries.length; ei++) {
      const e = entries[ei]!;
      if (!e.agent.internal) out.push(pickAgent(e.agent, workspaceLabelCached(e.project)));
    }
    // Refuse a truncated listing instead of passing it off as every agent: the daemon said
    // more remain but handed out no cursor to reach them.
    if (page.pageInfo.hasMore && !page.pageInfo.nextCursor) throw new Error("agent list page hasMore without a nextCursor");
    cursor = page.pageInfo.hasMore ? (page.pageInfo.nextCursor ?? undefined) : undefined;
    if (!cursor) break;
    if (pages >= MAX_LIST_PAGES) throw new Error(`agent list exceeded ${MAX_LIST_PAGES} pages`);
  }
  return out;
}

async function fetchTimeline(
  paseo: PaseoApi,
  cache: PaseoCache,
  a: { id: string; updatedAt: string },
  hit: CachedTimeline | undefined,
): Promise<CachedTimeline> {
  const claimed = cache.timelines.claim(a.id);
  // A throwing refetch/backfill must still settle the claim: skipping releaseClaim leaks
  // the outstanding count, so the key's stamp bookkeeping is pinned forever and a later
  // prune cannot forget it (unbounded on a churny watch).
  try {
    const ref = paseo.agents.ref(a.id).timeline;
    let page = await ref.refetch({ direction: "tail", limit: TIMELINE_PAGE });
    let entries = mergeTail(hit, page);
    if (!entries) {
      // Collect pages newest-first and flatten once: spread-prepending each page copies
      // the accumulated history per page (O(pages^2)).
      // Snapshot each page's entries (shallow-copied objects, -0 seqs normalised)
      // before the next await: the pages are flattened and persisted as the held
      // history only after every backfill await settles, so a producer reusing
      // its page buffer or entry objects between calls would rewrite already-
      // collected pages under the flatten — the same aliasing mergeTail's
      // checkedEntries copies guard against on the splice lane. Normalising -0
      // here keeps the flattened history identical to a mergeTail result (a -0
      // seq persisted raw flips Object.is identity checks on the next splice).
      const snap = (list: typeof page.entries) =>
        list.map((e) => ({ ...e, seqStart: e.seqStart + 0, seqEnd: e.seqEnd + 0 }));
      const pages = [snap(page.entries)];
      let held = page.entries.length;
      let backfillPages = 0;
      while (page.hasOlder && page.startCursor && held < TIMELINE_MAX) {
        // Bound pages, not just entries: a daemon returning endless empty older
        // pages (hasOlder + a fresh cursor, zero entries) never advances `held`
        // toward TIMELINE_MAX, so the entry cap alone loops (and grows `pages`)
        // forever instead of refusing the incomplete backfill below.
        if (++backfillPages > MAX_LIST_PAGES) throw new Error(`timeline backfill incomplete for ${a.id}`);
        page = await ref.refetch({ direction: "before", cursor: page.startCursor, limit: TIMELINE_PAGE });
        pages.push(snap(page.entries));
        held += page.entries.length;
      }
      // Refuse a backfill that never reached the start instead of caching the partial
      // history as complete (only the TIMELINE_MAX cap may truncate, by design).
      if (page.hasOlder && held < TIMELINE_MAX) throw new Error(`timeline backfill incomplete for ${a.id}`);
      entries = pages.reverse().flat();
    }
    if (entries.length > TIMELINE_MAX) entries = entries.slice(-TIMELINE_MAX);
    // Stamp the fetch beside updatedAt/epoch: the built-swarm cache keys on it, so a
    // timeline replaced after the swarm was built (same updatedAt, no dirty mark) cannot be
    // served stale from that cache. Epoch alone cannot prove freshness — a refetch in the same
    // epoch returns newer entries under the same epoch string. The stamp is the cache's monotonic
    // fetch sequence, not Date.now(): same-ms fetches or a backward clock step would otherwise
    // compare `<=` the built stamp and hide the newer fetch.
    // A fetch started before a newer fetch for this agent (or before a cache clear) keeps its own
    // result for its caller but must not overwrite the newer cached entry when it settles late.
    // Stamp fetchSeq only when this settle actually lands in the cache (no await between the
    // check and the write, so the guard cannot flip in between): a dropped stale fetch must not
    // advance the sequence past the live entry's stamp, or it claims to be the newest fetch
    // while the cache holds a different entry and built stamps cannot tell them apart.
    const lands = cache.timelines.isCurrent(a.id, claimed);
    // Step fetchSeq by the ulp spacing at the current magnitude as in
    // GuardedMap.claim (nextStamp): past 2^53 `++` (and at 2^54 a fixed `+2`)
    // stalls, and saturating would stamp every later fetch equal to the live
    // entry, so a newer fetch's freshness (`fetchedAt > built stamp`) could
    // never register and stale built swarms would be served as fresh.
    if (lands) cache.fetchSeq = nextStamp(cache.fetchSeq);
    const fetched: CachedTimeline = { updatedAt: a.updatedAt, epoch: page.epoch, entries, fetchedAt: cache.fetchSeq };
    cache.timelines.setIfCurrent(a.id, fetched, claimed);
    return fetched;
  } finally {
    // Settled by success, a truncated-backfill throw, or a daemon error alike: without
    // this a failed fetch pins its stamp/outstanding forever.
    cache.timelines.releaseClaim(a.id, claimed);
  }
}

/**
 * Re-reads a timeline only when the agent changed (or was marked dirty by a live stream event).
 * `updatedAt` equality is a heuristic, not a proof the timeline is unchanged: entries can be
 * appended or rewritten without the agent's updatedAt moving (the dirty path exists for exactly
 * that case). Callers with no live dirty mark that need a verdict must pass `force`.
 */
async function timelineCached(
  paseo: PaseoApi,
  cache: PaseoCache,
  a: { id: string; updatedAt: string },
  force = false,
): Promise<CachedTimeline> {
  const hit = cache.timelines.get(a.id);
  if (!force && hit?.updatedAt === a.updatedAt) return hit;
  // Concurrent callers for the same agent share one fetch instead of racing duplicate refetches
  // whose completion order need not match their start order. A forced (dirty) read never joins a
  // fetch started before the dirty mark, and a read for a newer `updatedAt` never joins an older fetch.
  // The registry keeps every in-flight fetch (see `inflightFetches`): the newest-only `cache.inflight`
  // slot orphaned a still-running older fetch once its successor settled, so its next caller duplicated
  // the fetch and downgraded the cache. Join the newest fetch reading this caller's `updatedAt`.
  if (!force) {
    const running = inflightRegistry(cache).get(a.id);
    if (running) {
      for (let i = running.length - 1; i >= 0; i--) {
        if (inflightTargets.get(running[i]!)?.updatedAt === a.updatedAt) return running[i]!;
      }
    }
  }
  const existing = cache.inflight.get(a.id);
  const existingAt = existing ? inflightTargets.get(existing) : undefined;
  const pending = fetchTimeline(paseo, cache, a, hit);
  inflightTargets.set(pending, { id: a.id, updatedAt: a.updatedAt });
  const registry = inflightRegistry(cache);
  const mine = registry.get(a.id);
  if (mine) mine.push(pending);
  else registry.set(a.id, [pending]);
  if (!existing || force || existingAt?.updatedAt !== a.updatedAt) cache.inflight.set(a.id, pending);
  try {
    return await pending;
  } finally {
    inflightTargets.delete(pending);
    const running = registry.get(a.id);
    if (running) {
      const at = running.indexOf(pending);
      if (at >= 0) running.splice(at, 1);
      if (running.length === 0) registry.delete(a.id);
    }
    if (cache.inflight.get(a.id) === pending) cache.inflight.delete(a.id);
  }
}

export async function timelineOf(
  paseo: PaseoApi,
  cache: PaseoCache,
  a: { id: string; updatedAt: string },
  force = false,
): Promise<readonly Entry[]> {
  return (await timelineCached(paseo, cache, a, force)).entries;
}

export async function buildPaseoSwarmsFromAgents(
  paseo: PaseoApi,
  cache: PaseoCache,
  agents: readonly StoredAgent[],
  onlyRoot?: string,
  options?: { readonly now?: number | undefined; readonly stuckMs?: number | undefined; readonly dirtyTimelines?: ReadonlySet<string> | undefined },
): Promise<{ swarms: Swarm[]; watchedAgents: StoredAgent[]; nextStuckAt: number | null }> {
  // Safe-integer epoch ms, as saneNow in paseo.ts: a merely finite 1e308 honored here made
  // recentFrom ~1e308 (dropping every recent lone root) while isStuck fell back to the wall
  // clock — the two clocks in one build disagreed. Unsafe/fractional now falls back the same way.
  // A safe integer outside the datable epoch range (±8.64e15 ms, Date.parse's span) passes
  // saneNow verbatim and poisons this build's own clock math: now=-MAX_SAFE_INTEGER makes
  // recentFrom unsafe and keeps every lone root regardless of age, and a negative now never
  // crosses the stuck threshold (negative age) while its deadline arms past the timer
  // horizon — stuck detection silently off. Clamp to the datable span; in-range values
  // (every production Date.now()) are untouched, out-of-range keep the clamped verdicts
  // (far-future: everything stale; far-past: nothing recent, nothing stuck) instead of
  // overflowed ones. buildPaseoSwarm re-sanitises via saneNow for its own reads.
  const sane = saneNow(options?.now);
  const now = sane > 8_640_000_000_000_000 ? 8_640_000_000_000_000 : sane < -8_640_000_000_000_000 ? -8_640_000_000_000_000 : sane;
  const stuckMs = spanMs(options?.stuckMs, STUCK_MS);
  const dirty = options?.dirtyTimelines;
  // One pass builds the parent map and records each agent's parent: root selection below
  // otherwise re-read (and re-trimmed) every parent label a second time per rebuild.
  // `parents[i]` is parentOf(agents[i]) verbatim; childrenByParent's own walk did the same.
  // `childrenIdx` alone serves both readers: the tree walk below and root selection's
  // `childrenIdx.has(a.id)` (a parent-keyed map with identical keys; a parallel
  // object-valued map read only by `.has()` duplicated its allocation per rebuild).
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
  // Each agent's stamp parsed at most once for the whole rebuild (NaN = unparseable): the
  // recency test below, the per-tree stuck flags, and runPaseoWatch's earliest-deadline
  // scan (returned as `nextStuckAt`) each re-parsed the same stamps — up to 3x per running
  // agent per rebuild (the watch fold keeps its own parse per claimed stamp at
  // most once; no before/after wall figure is claimed for this fusion — no
  // interleaved base or saved result is kept in this repo, and the remaining
  // first-build parses are buildPaseoSwarm's own, in paseo.ts). Parses are
  // lazy: only the two readers below parse, and each gates on the cheap tests it already
  // made (recency: unarchived, parentless, childless; stuck/deadline: running, unarchived),
  // so idle/error/archived/non-root stamps — the majority on a large roster — never parse
  // here at all. `instants[i] === undefined` means not yet parsed; a parsed NaN is kept.
  // Agents are replaced, never mutated in place, so a parsed instant stays valid for the
  // frame's records. Indexed by record position, never by id: two records can share an id
  // with different stamps, and an id-keyed map would serve the last one's instant (a
  // too-early stuck flag and deadline) to every earlier record.
  const instants: (number | undefined)[] = new Array(agents.length);
  const instantOf = (i: number): number => {
    const hit = instants[i];
    if (hit !== undefined) return hit;
    const ms = instantOfStamp(agents[i]!.updatedAt);
    instants[i] = ms;
    return ms;
  };
  // Earliest deadline is folded into the stuck-flag walk below, which visits exactly the
  // watched tree members armDeadline used to scan (nextPaseoStuckAt over watchedAgents):
  // a running non-member must never arm the timer, or the rebuild it fires would set no
  // stuck flag and re-arm the same past deadline in a busy loop. buildPaseoSwarm still
  // parses its own tree's stamps for member alerts (paseo.ts, out of scope here).
  // One pass selects the roots and records their ids together: the separate
  // `filter` + `map` + `Set` walk rescanned every agent a second time per rebuild.
  // Cheap tests precede the costly one for the all-roots case: `childrenIdx.has`
  // (a Map lookup) before `Date.parse`, and the parse runs only when the cheap
  // tests pass -- a root with children is selected without parsing at all, and
  // a non-root (parented or archived) never reaches the parse. Same verdict:
  // `!parent && !archived && (hasChildren || recent)` either way.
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
  // Per-root trees as record positions, walked on `childrenIdx` in the same BFS order and
  // id-dedup `descendants` used: the stuck walk reads `instants` by position and the per-root
  // mapper materializes record objects only from these positions, so no identity map
  // (`positionOf`) or parallel position arrays are built per rebuild. A record deduped away
  // by id in the BFS never appears, exactly as `descendants` dropped it.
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
  // Object trees materialize lazily in the per-root build below: the watched/stuck
  // walk here reads positions directly, so a full materialization up front allocated
  // an array of record refs per root in a second pass before any of it was read.
  // `treeAt(i)` memoizes its one materialization per rebuild, shared by the cache-hit
  // compare and the rebuild path of that root.
  const trees: (StoredAgent[] | undefined)[] = new Array(treePositions.length);
  const treeAt = (ti: number): StoredAgent[] => {
    const hit = trees[ti];
    if (hit) return hit;
    const built = treePositions[ti]!.map((i) => agents[i]!);
    trees[ti] = built;
    return built;
  };
  // One walk over every tree builds the watched list, this build's live-id set for the
  // prune below, and each tree's dirty flag together. The separate `trees.flat()`,
  // post-await liveIds walk over `cache.treeIds`, and per-root `tree.some(dirty)`
  // rescanned every agent two more times per rebuild; capturing liveIds pre-await is
  // sound because the prune's stamp/identity guards (below) already protect entries a
  // concurrent newer build created or rewrote while this build awaited.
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
      // `a.id` read once for this member: the live-id add and the dirty lookup
      // below each read it again (three reads per tree member per rebuild).
      // Hoisted verbatim; agents are replaced never mutated in place, and no
      // await intervenes in this walk.
      const aid = a.id;
      liveIds.add(aid);
      // Stuck reads the frame's parsed instant (NaN = never): same verdict as isStuck
      // without re-parsing (see `instants` above). Cheap status/archived tests precede
      // the parse: a non-running or archived member's stamp never decides a stuck
      // verdict or a deadline, so it is not parsed on this rebuild. A running agent
      // not yet stuck also arms the earliest deadline (strict `<` keeps the first
      // minimum, as nextPaseoStuckAt did).
      const candidate = a.status === "running" && !a.archivedAt;
      const updated = candidate ? instantOf(pos) : Number.NaN;
      const finite = candidate && Number.isFinite(updated);
      const isRunningStuck = finite && now - updated > stuckMs;
      stuck.push(isRunningStuck);
      if (finite && !isRunningStuck) {
        const at = updated + stuckMs + DEADLINE_PAD_MS;
        if (nextStuckAt === null || at < nextStuckAt) nextStuckAt = at;
      }
      // The dirty verdict is taken once per agent here and reused by the
      // per-root miss walk below: `dirty` is this build's own set (the watch
      // swaps in a fresh set for mid-build marks before calling, so marks
      // landing during the awaits below accumulate elsewhere and cannot
      // mutate this set) — same boolean, no second Set lookup per agent.
      const isDirty = dirty?.has(aid) ?? false;
      dirtyHere.push(isDirty);
      if (isDirty) anyDirty = true;
    }
    dirtyFlags.push(anyDirty);
    dirtyByTree.push(dirtyHere);
    stuckByTree.push(stuck);
  }
  // Prune guard snapshot: key -> claim stamp at entry, for both guarded caches. Pruning
  // below evicts only keys whose stamp is unchanged since entry, so a slow stale build
  // cannot delete entries a concurrent newer build created or rewrote while this build
  // awaited (the writes were generation-guarded; the prune previously was not —
  // reproduced: a stale all-roots build evicted the newer build's built/timelines/
  // treeIds and forced a refetch). Built by direct loop: the spread+map form allocated
  // a key array and a pair per key. Only keys this prune can evict are stamped: a live
  // root's `built` entry is never pruned here, and its members' timelines are live, so
  // copying stamps for those keys (the hot majority on every rebuild) was pure cost.
  // Direct loops, no `keep` callback: the two snapshots ran once per rebuild over the
  // whole cache, allocating a closure each to test the same membership inline below.
  const builtStampsAtStart = new Map<string, number>();
  for (const k of cache.built.keys()) if (!rootIds.has(k)) builtStampsAtStart.set(k, cache.built.stampOf(k));
  const timelineStampsAtStart = new Map<string, number>();
  for (const k of cache.timelines.keys()) if (!liveIds.has(k)) timelineStampsAtStart.set(k, cache.timelines.stampOf(k));
  // One entry pass serves both snapshots below: capturing the keys into a second Set
  // (`new Set(cache.treeIds.keys())`) only so `treeIdsAtStart.has(id)` reads the same
  // membership the identity map already answers costs a copy of every key per rebuild.
  // The prune reads membership exactly as before (has on this one map). Only a non-root
  // key can be pruned below — a live root's entry is skipped, and a root absent from
  // `built` at entry but present in `treeIds` is captured (it is not a live root) — so
  // the captured Sets are the treeIds values themselves, for non-root keys only.
  const treeIdsAtStart = new Map<string, ReadonlySet<string>>();
  for (const [id, ids] of cache.treeIds) if (!rootIds.has(id)) treeIdsAtStart.set(id, ids);
  // Identity snapshot for the unguarded treeIds map: a prune may delete an entry only
  // while the very Set object captured here is still installed. A concurrent newer
  // build installs a fresh Set when it rewrites a tree, so identity mismatch proves
  // the entry was rewritten after entry and must survive (the unconditional second
  // prune loop previously deleted a newer build's treeIds for a root whose built
  // entry was absent from the snapshot — reproduced in tests/replay.test.ts).
  // This is `treeIdsAtStart` above: its values are the same captured Sets.
  const buildOne = async (root: StoredAgent, i: number): Promise<Swarm> => {
      const anyDirty = dirtyFlags[i]!;
      // Same projected records and stuck flags build the same swarm — only while no timeline
      // fetch for this tree has settled since the cached swarm was built. updatedAt equality
      // alone does not prove a timeline unchanged (see timelineOf), so a newer forced fetch
      // for a member must invalidate the hit even when every record compares equal.
      // Stored refs are this tree's records as built (callers replace agentsById entries, never mutate in place),
      // so reference equality is sound here and lets the hit skip the per-rebuild key serialization.
      // Claim the write stamp before awaiting timelines: a build that started earlier must not
      // overwrite a newer build's cached swarm when its fetches settle late.
      const claimed = cache.built.claim(root.id);
      // A throwing timeline fetch/build must still settle the claim (finally below):
      // skipping releaseClaim leaks the outstanding count and pins the root's stamp
      // bookkeeping for the watch's lifetime. The hit path returns inside the try, so its
      // releaseClaim must not double-settle — the finally settles every path exactly once.
      try {
      const stuck = stuckByTree[i]!;
      const hit = cache.built.get(root.id);
      // Legacy entries without a stamp have no timelinesAt to compare; their absence proves
      // nothing, so they still hit (first build after an upgrade rebuilds and stamps).
      const builtAt = hit?.timelinesAt;
      const positions = treePositions[i]!;
      if (!anyDirty && hit && hit.agents.length === positions.length) {
        // One pass over the tree: agent/stuck equality and timeline freshness are
        // independent per-agent checks (short-circuit order within an agent differs
        // from the old separate passes, but the conjunction — and so the hit-or-
        // rebuild verdict — is identical, and dirty trees still skip the walk).
        // The walk reads record positions directly: the object tree below
        // materializes only on a miss, so an unchanged rebuild — the common
        // case — allocates no per-root tree array just to compare it against
        // the cached one element by element.
        let unchanged = true;
        for (let pi = 0; pi < positions.length; pi++) {
          const a = agents[positions[pi]!]!;
          if (!(hit.agents[pi] === a || sameAgent(hit.agents[pi]!, a)) || stuck[pi] !== hit.stuck[pi]) {
            unchanged = false;
            break;
          }
          if (builtAt !== undefined) {
            const t = cache.timelines.get(a.id);
            if (t && t.fetchedAt !== undefined && t.fetchedAt > builtAt) {
              unchanged = false;
              break;
            }
          }
        }
        if (unchanged) {
          // No write follows on this path; the finally below settles the claim.
          return hit.swarm;
        }
      }
      const tree = treeAt(i);
      // One walk records the tree ids, serves timeline cache hits, collects misses,
      // and stamps the newest fetch included below -- the three walks this replaced
      // (ids Set, hit/miss split, fetchedAt max) each rescanned the tree with no
      // await between them, so they read identical cache state. `timelinesAt` is
      // computed over the pre-fetch cache here; a miss's fetch settles after, so the
      // stamp the built-swarm hit keys on must be re-read for misses once they land
      // (the fetched entry's fetchedAt). Hits keep their pre-fetch stamp, misses take
      // their fetched entry's.
      const lines = new Map<string, readonly Entry[]>();
      const misses: StoredAgent[] = [];
      const missDirty: boolean[] = [];
      const treeIds = new Set<string>();
      let timelinesAt = 0;
      const treeDirty = dirtyByTree[i]!;
      for (let pi = 0; pi < tree.length; pi++) {
        const a = tree[pi]!;
        const aid = a.id;
        treeIds.add(aid);
        const hit = cache.timelines.get(aid);
        const fetchedAt = hit?.fetchedAt ?? 0;
        if (fetchedAt > timelinesAt) timelinesAt = fetchedAt;
        if (!treeDirty[pi] && hit?.updatedAt === a.updatedAt) lines.set(aid, hit.entries);
        else {
          misses.push(a);
          missDirty.push(treeDirty[pi]!);
        }
      }
      cache.treeIds.set(root.id, treeIds);
      // Cache hits are synchronous in timelineOf, so serve them without allocating a
      // promise per agent; only misses go through Promise.all.
      let superseded = false;
      if (misses.length > 0) {
        // Bounded-concurrency window over misses (order preserved): full Promise.all
        // put every miss's refetch (plus its backfill walk) in flight at once on a cold
        // roster. Workers pull indices in order; results land by index, so the loop
        // below consumes the same sequence Promise.all produced.
        const fetchedMisses: (readonly [string, CachedTimeline])[] = new Array(misses.length);
        let nextMiss = 0;
        const workers = Array.from({ length: Math.min(TIMELINE_FETCH_CONCURRENCY, misses.length) }, async () => {
          while (nextMiss < misses.length) {
            const mi = nextMiss++;
            fetchedMisses[mi] = [misses[mi]!.id, await timelineCached(paseo, cache, misses[mi]!, missDirty[mi]!)] as const;
          }
        });
        await Promise.all(workers);
        for (let fi = 0; fi < fetchedMisses.length; fi++) {
          const [id, fetched] = fetchedMisses[fi]!;
          // Pair the lines with the fetch that produced them, and stamp against that
          // same fetch (`fetched.fetchedAt`). Reading the live cache entry here raced
          // a concurrent newer fetch: this build could stamp `timelinesAt` with the
          // newer's seq while its lines held the stale fetch's entries, so the
          // built-swarm hit (`fetchedAt > builtAt` fails) served the stale swarm
          // until the next agent change. The newer fetch still advances the stamp
          // past this build's on its own; the next rebuild then misses the hit and
          // re-reads the live entry.
          lines.set(id, fetched.entries);
          const fetchedAt = fetched.fetchedAt ?? 0;
          if (fetchedAt > timelinesAt) timelinesAt = fetchedAt;
          // A superseded fetch (its write dropped by the timeline guard) proves nothing
          // about the live entry: stamping `timelinesAt` with `fetchSeq` would claim this
          // built entry already includes the live timeline and the next build would hit it
          // and serve these stale lines forever. Return the swarm uncached instead; the
          // next build re-reads the live entry.
          if (cache.timelines.get(id) !== fetched) superseded = true;
        }
      }
      const swarm = buildPaseoSwarm(root, tree, lines, now, stuckMs);
      if (!superseded) cache.built.setIfCurrent(root.id, { agents: tree, stuck, swarm, timelinesAt }, claimed);
      return swarm;
      } finally {
        // Cache-hit, built, and failed-build (a timeline fetch threw) paths all settle
        // the claim; without this a failed build pins its stamp/outstanding forever.
        cache.built.releaseClaim(root.id, claimed);
      }
  };
  // Bounded-concurrency window over roots (order preserved, as the per-tree
  // fetch window below): unbounded Promise.all over roots stacked each root's
  // fetch window on a large cold roster. Workers pull indices in order;
  // results land by index, so the array is exactly the one Promise.all produced.
  const swarms: Swarm[] = new Array(roots.length);
  let nextRoot = 0;
  await Promise.all(
    Array.from({ length: Math.min(ROOT_BUILD_CONCURRENCY, roots.length) }, async () => {
      while (nextRoot < roots.length) {
        const i = nextRoot++;
        swarms[i] = await buildOne(roots[i]!, i);
      }
    }),
  );
  if (onlyRoot === undefined) {
    // liveIds is this build's own tree membership (captured above, before the await):
    // a member of a root this build did not build is live only if a concurrent newer
    // build rewrote its treeIds entry, which the stamp/identity guards below protect.
    // Evict only snapshot keys nobody claimed since entry: a key created/rewritten by a
    // concurrent newer build (stamp advanced, or absent from the snapshot) survives.
    for (const [id, stamp] of builtStampsAtStart) {
      if (rootIds.has(id) || cache.built.stampOf(id) !== stamp) continue;
      cache.built.delete(id);
      for (const agentId of cache.treeIds.get(id) ?? []) {
        if (liveIds.has(agentId)) continue;
        const tStamp = timelineStampsAtStart.get(agentId);
        if (tStamp !== undefined && cache.timelines.stampOf(agentId) === tStamp) cache.timelines.delete(agentId);
      }
      const startIds = treeIdsAtStart.get(id);
      if (startIds !== undefined && cache.treeIds.get(id) === startIds) cache.treeIds.delete(id);
    }
    for (const [id, startIds] of treeIdsAtStart) {
      if (builtStampsAtStart.has(id)) continue;
      // Identity guard (see snapshot above): only the Set captured at entry may go;
      // a newer build's replacement Set for this root survives this stale prune.
      // `rootIds.has(id)` is already false for every snapshot key (the snapshot
      // captured only non-root keys), so that retest matched nothing.
      if (cache.treeIds.get(id) === startIds) cache.treeIds.delete(id);
    }
  } else {
    // A single-root watch prunes nothing above, so departed members' timelines (up to
    // TIMELINE_MAX entries each) would accumulate for the watch's lifetime. Keep only
    // the current tree's entries; the next rebuild refetches any that return. Snapshot
    // keys only, stamp-checked like the all-roots prune above. The snapshot holds the
    // non-live keys only, so this walk visits exactly the keys the old all-keys walk
    // could delete.
    for (const [id, stamp] of timelineStampsAtStart) {
      if (cache.timelines.stampOf(id) === stamp) cache.timelines.delete(id);
    }
  }
  // A lone agent with no Paseo or native subagents is not a swarm. In-place compaction
  // keeps order and returns the same array Promise.all produced (callers read it once
  // per rebuild; `filter` copied every kept swarm into a second array).
  let keptSwarm = 0;
  for (let i = 0; i < swarms.length; i++) if (swarms[i]!.members.length > 1) swarms[keptSwarm++] = swarms[i]!;
  swarms.length = keptSwarm;
  return { swarms, watchedAgents, nextStuckAt };
}

interface WatchPaseoOptions {
  readonly debounceMs?: number | undefined;
  readonly stuckMs?: number | undefined;
  /** When set, watches only this root agent's tree (plus live timelines of its running members). */
  readonly onlyRoot?: string;
}

/**
 * Watches Paseo swarms via `paseo.agents.list({ subscribe: {} })`.
 * Resolves only when `signal` aborts; rejects if establishing the initial subscription fails.
 * Releases every daemon subscription and timer in `finally` on abort or error.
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
    // A failed early release leaks the daemon subscription for this watch's
    // lifetime; say so instead of reading as a clean abort.
    await first.subscription.release().catch(() => { console.error("paseo-watch: early subscription release failed; daemon subscription may leak (decides nothing)"); });
    return;
  }

  const agentsById = new Map<string, StoredAgent>();
  const agentsBuf: StoredAgent[] = [];
  let dirtyTimelines = new Set<string>();
  const timelineSubs = new Map<string, () => void>();
  // Agents warned as timeline-unavailable, so a rebuild retry names the lane once, not per rebuild.
  const timelineWarned = new Set<string>();
  let trackedTreeIds = new Set<string>();
  // Membership in onlyRoot's live tree, rebuilt once per settled rebuild (and
  // maintained incrementally by the update path below): the current-tree
  // verdict the onlyRoot relevance filter needs, where trackedTreeIds (last
  // settled frame) lags a mid-build join by one frame. Replaces the per-update
  // parent-chain walk (O(depth) map lookups + trims per untracked upsert):
  // the chain verdict and this set answer the same question — an id is rebuilt
  // here exactly when its parent chain reaches onlyRoot in agentsById.
  const liveTreeIds = new Set<string>();
  // Persistent children-by-parent index over agentsById (stored trimmed labels,
  // as pickAgent writes them), maintained at every agentsById mutation below
  // (snapshot swap set/delete, upsert set/delete, remove delete): rebuildLiveTree
  // then BFSes only the live tree instead of re-indexing the whole roster per
  // rebuild. Records are replaced, never mutated, so unindexing the outgoing
  // record and indexing the incoming one keeps the index an exact mirror.
  // Bucket order may differ from a fresh roster pass (incremental moves append),
  // but the BFS reads membership only, so the collected set is identical.
  // A hand-built untrimmed label only misses membership here, never adds a wrong
  // member; the watch stores pick-built records only.
  const childrenByParent = new Map<string, string[]>();
  const liveTreeQueue: string[] = [];
  const indexAdd = (rec: StoredAgent): void => {
    const parent = rec.labels[PARENT_LABEL] as string | undefined;
    if (parent === undefined) return;
    const kids = childrenByParent.get(parent);
    if (kids) kids.push(rec.id);
    else childrenByParent.set(parent, [rec.id]);
  };
  const indexRemove = (rec: StoredAgent): void => {
    const parent = rec.labels[PARENT_LABEL] as string | undefined;
    if (parent === undefined) return;
    const kids = childrenByParent.get(parent);
    if (!kids) return;
    const at = kids.indexOf(rec.id);
    if (at >= 0) kids.splice(at, 1);
    if (kids.length === 0) childrenByParent.delete(parent);
  };
  const rebuildLiveTree = (): void => {
    liveTreeIds.clear();
    if (onlyRoot === undefined) return;
    if (!agentsById.has(onlyRoot)) return;
    liveTreeIds.add(onlyRoot);
    liveTreeQueue.length = 0;
    liveTreeQueue.push(onlyRoot);
    for (let head = 0; head < liveTreeQueue.length; head++) {
      const kids = childrenByParent.get(liveTreeQueue[head]!);
      if (!kids) continue;
      for (const kid of kids) {
        if (!liveTreeIds.has(kid)) {
          liveTreeIds.add(kid);
          liveTreeQueue.push(kid);
        }
      }
    }
  };
  const inLiveTree = (id: string | null): boolean => id !== null && liveTreeIds.has(id);
  let lastSwarms: readonly Swarm[] | null = null;
  let lastSerialized = "";
  // Per-swarm sig for the identity-projection frame (watchSwarmsSub passes
  // `swarms` through): one swarm changing used to re-stringify every swarm in
  // the frame per rebuild. Pieces join byte-identically to
  // JSON.stringify(swarms) ("[" + pieces.join(",") + "]"), and keying by swarm
  // identity rests on the same no-in-place-mutation assumption as the
  // unchanged fast path below (built swarms are replaced, never mutated).
  // Weak keys: a dropped swarm's sig collects with it.
  const sigBySwarm = new WeakMap<Swarm, string>();
  let hasEmitted = false;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let deadlineTimer: ReturnType<typeof setTimeout> | null = null;
  let building = false;
  let pendingRebuild = false;
  // A rebuild that throws ends the stream with its error, so the screen says it could not refresh and resubscribes.
  const failure: { set: boolean; error?: unknown } = { set: false };
  let wake = () => {};
  const fail = (error: unknown) => {
    if (!failure.set) {
      failure.set = true;
      failure.error = error;
    } else {
      // Later failures lose the verdict (the first error still ends the watch)
      // but must not vanish silently: name the dropped error so a second
      // fault reads as itself, not as the survivor. Deciding verdict unchanged.
      console.error(`paseo-watch: later failure dropped (first failure decides the watch): ${String(error)} (decides nothing)`);
    }
    wake();
  };
  // A failure ends the watch exactly like an abort does: an in-flight rebuild that
  // settles after the failure must not emit, re-arm timers, or resubscribe timelines
  // once `runPaseoWatch` has torn down (its `finally` cannot clear a timer armed
  // afterwards, and `onOutput` would push past the ended stream). Abort already
  // reads this way at every guard below; failure joins it so both exits share one
  // "watch over" test. (`failure` itself is still read directly where the throw
  // site details matter.)
  // `exiting` flips as `finally` is entered, above the awaited release: a throw
  // out of the initial rebuild reaches `finally` without `failure.set` ever
  // being set, so until this flag `stopped()` read false through the whole
  // teardown and a snapshot delivered while `release()` was parked swapped in
  // and emitted past the dead watch (its timers then outlived teardown).
  let exiting = false;
  const stopped = () => exiting || signal.aborted || failure.set;

  // Snapshot loads are serialized with a monotonically increasing generation. The initial load runs
  // before any observer is attached, so it shares generation 0. A later snapshot supersedes any load
  // still in flight: the stale load must not clear/replace `agentsById` when it finally settles, and
  // must not trigger a rebuild from its outdated page.
  let snapshotGeneration = 0;
  // Updates arriving while a snapshot paginates would be wiped by its swap-in; queue them and
  // replay onto the fresh snapshot (in arrival order) once it lands. `null` = no load in flight.
  let queuedUpdates: ((() => void) | null)[] | null = null;
  const loadSnapshot = async (
    page: { entries: typeof first.entries; pageInfo: typeof first.pageInfo },
    generation = snapshotGeneration,
  ): Promise<boolean> => {
    const next = new Map<string, StoredAgent>();
    const add = (entries: typeof first.entries) => {
      for (const e of entries) {
        if (e.agent.internal) continue;
        // Reuse the previous object when the projected record is unchanged (inside
        // pickAgent), so snapshot swaps keep identity and the built-swarm
        // reference-equality hit (and the runPaseoWatch emit fast path) survives a
        // no-op snapshot — without allocating a throwaway record per entry.
        const eid = e.agent.id;
        const prev = generation === snapshotGeneration ? agentsById.get(eid) : undefined;
        next.set(eid, pickAgent(e.agent, workspaceLabelCached(e.project), prev));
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
    // Aborted mid-pagination: refuse the partial snapshot instead of swapping it in
    // (callers check `signal.aborted` right after and stop without rebuilding).
    // A stale generation likewise refuses its outdated page.
    if (stopped() || generation !== snapshotGeneration) return false;
    // A failed load throws out of here; the caller ends the watch, so the queue dies with it.
    // In place, not clear+refill: a snapshot supersedes the map object readers hold, and
    // clear() forces every surviving entry through delete+set rehash. No speed-up figure (call-count only; no interleaved base kept)
    // is claimed for the in-place form (none was recorded beside an interleaved base in
    // this repo; map rehash cost at one roster size would not measure the snapshot
    // verdict); membership is identical either way (big-offender churn is the common
    // snapshot case).
    for (const id of agentsById.keys()) {
      if (next.has(id)) continue;
      const stale = agentsById.get(id);
      if (stale) indexRemove(stale);
      agentsById.delete(id);
    }
    for (const [id, a] of next) {
      // One get per entry: the identity test and the outgoing-record read
      // below each called agentsById.get(id) for the same entry. Hoisted
      // verbatim; no callback between the reads can mutate the map.
      const prevRec = agentsById.get(id);
      if (prevRec !== a) {
        if (prevRec) indexRemove(prevRec);
        indexAdd(a);
      }
      agentsById.set(id, a);
    }
    // Replay updates that arrived mid-pagination onto the fresh snapshot, in arrival order.
    // A superseding snapshot owns `queuedUpdates` now, so only the current generation drains it.
    const queued = queuedUpdates;
    if (queued) {
      queuedUpdates = null;
      for (const apply of queued) if (apply) apply();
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

  const syncTimelineSubs = (watched: readonly StoredAgent[]) => {
    if (onlyRoot === undefined || stopped()) return;
    const wanted = new Set<string>();
    for (let wi = 0; wi < watched.length; wi++) { const a = watched[wi]!; if (a.status === "running" && !a.archivedAt) wanted.add(a.id); }
    // timelineWarned is a keep-watched set, not a permanent record: drop every
    // warn latch whose id left the wanted set (the agent departed, stopped
    // running, or this watch's watched list changed) so a long-lived
    // single-root watch churning ids cannot grow the set without bound for
    // its lifetime. A returning id re-warns once, as a first sighting would.
    // Set iteration tolerates deleting the current key.
    for (const id of timelineWarned) if (!wanted.has(id)) timelineWarned.delete(id);
    // Map iteration tolerates deleting the current key, and stop() only mutates
    // timelineSubs itself (never this map), so the spread snapshot was pure alloc.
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
        // A running member with no live timeline reads clean while never
        // pushing updates: name it once that this lane decides nothing
        // instead of silently skipping the subscription.
        if (!timelineWarned.has(id)) {
          timelineWarned.add(id);
          console.error(`paseo-watch: timeline subscribe unavailable for ${id}; live updates for this agent decide nothing (decides nothing)`);
        }
        continue;
      }
      const sub = timeline.subscribe(() => {
        if (stopped()) return;
        dirtyTimelines.add(id);
        scheduleRebuild(TIMELINE_DEBOUNCE_MS);
      });
      // A live timeline that never became ready ends the watch (shown as "could not refresh")
      // instead of silently never pushing updates for a running member.
      // A handle without a ready promise cannot be awaited: name that it
      // decides nothing instead of reading as ready-and-clean.
      if (sub.ready && typeof sub.ready.catch === "function") void sub.ready.catch(fail);
      else console.error(`paseo-watch: timeline subscribe returned no ready promise for ${id}; readiness decides nothing (decides nothing)`);
      timelineSubs.set(id, () => {
        try {
          sub();
        } catch {
          console.error(`paseo-watch: timeline unsubscribe for ${id} threw; that subscription may leak (decides nothing)`);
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
        // Hand the live dirty set to this build and take a fresh empty one in its
        // place: the build only reads it (`.has`), and marks landing mid-build
        // accumulate in the new set for the next pass — so no per-rebuild copy of
        // every dirty id. The build retains no reference past its return.
        const dirty = dirtyTimelines.size > 0 ? dirtyTimelines : undefined;
        if (dirty) dirtyTimelines = new Set<string>();
        const now = Date.now();
        const { swarms, watchedAgents, nextStuckAt } = await buildPaseoSwarmsFromAgents(
          paseo,
          cache,
          agentsArrayOf(agentsById, agentsBuf),
          onlyRoot,
          { now, stuckMs, dirtyTimelines: dirty },
        );
        if (stopped()) return;
        // `trackedTreeIds` is consulted only by the onlyRoot update checks below; the
        // all-roots watch never reads it, so rebuilding that Set per rebuild was pure cost there.
        if (onlyRoot !== undefined) {
          // In place, not re-allocated per rebuild: `trackedTreeIds` is read only by
          // the update callbacks below, which look it up by name at call time, so
          // clearing/refilling the same Set is identical and skips one roster-sized
          // Set allocation per rebuild on the single-root watch.
          trackedTreeIds.clear();
          for (let wi = 0; wi < watchedAgents.length; wi++) trackedTreeIds.add(watchedAgents[wi]!.id);
          // The live-tree memo settles here too: mid-build upserts since the
          // last rebuild changed agentsById, so membership is re-derived once
          // per rebuild instead of walking a parent chain per untracked upsert.
          rebuildLiveTree();
        }
        syncTimelineSubs(watchedAgents);
        armDeadline(nextStuckAt);
        // Fast path: when every swarm reused its exact cached object, skip projection and JSON serialization.
        // Plain loop, not `.every(fn)`: the callback allocated per rebuild to do what
        // the index loop below the build already does inline elsewhere in this file.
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
        // Identity-projection frames (output is the swarms array itself) reuse
        // per-swarm sigs: unchanged swarms keep their piece, so the joined
        // frame is byte-identical to stringifying the whole array while only
        // the changed swarms pay a stringify. Any other projection takes the
        // whole-output stringify exactly as before.
        let serialized: string;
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
    } finally {
      building = false;
      // A rebuild requested in the gap between the loop's last `pendingRebuild`
      // check and `building = false` above (e.g. reentrantly from `onOutput`, or
      // from a timer firing while this stack unwinds) set `pendingRebuild` while
      // `building` was still true and no loop remains to drain it — the update
      // would be lost until the next unrelated change. Drain it now: we just
      // cleared `building`, so a fresh `rebuild()` re-checks `building` itself.
      // Guarded so an abort (or a synchronous re-request loop) cannot spin here.
      if (pendingRebuild && !stopped()) {
        pendingRebuild = false;
        void rebuild().catch(fail);
      }
    }
  };

  const scheduleRebuild = (delay = debounceMs) => {
    if (stopped()) return;
    if (debounceTimer !== null) clearTimeout(debounceTimer);
    // Identity-checked clear, as in armDeadline: a callback the host already
    // dequeued when this reschedule ran (clearTimeout cannot recall it) must
    // not null the newer timer's handle — a lost handle means the teardown
    // above misses that timer too, and it fires `rebuild()` after exit.
    const timer = setTimeout(() => {
      if (debounceTimer === timer) debounceTimer = null;
      void rebuild().catch(fail);
    }, timerDelay(Number.isFinite(delay) ? delay : debounceMs));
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
        if (snap.subscriptionId === lastSubId) return;
        lastSubId = snap.subscriptionId;
        // Step as in GuardedMap.claim (nextStamp): past 2^53 `++` (and at 2^54 a
        // fixed `+2`) stalls and saturating would leave the generation unchanged, so
        // a superseded load's generation would equal the current one again, letting
        // stale pages replace fresh agents.
        const generation = (snapshotGeneration = nextStamp(snapshotGeneration));
        // A superseding load takes over the update queue; entries queued for the stale load
        // replay onto whichever load lands, since the daemon's updates postdate its snapshot.
        if (!queuedUpdates) queuedUpdates = [];
        void loadSnapshot(snap, generation)
          .then((fresh) => (fresh ? rebuild() : undefined))
          .catch((error: unknown) => {
            // A superseded load's failure is stale, like its `false` settle: a newer
            // snapshot already owns `agentsById`/`queuedUpdates`, so failing here
            // would end the watch on an error the current generation never hit
            // (proven: gated stale page-2 throw after the newer snapshot landed
            // killed the watch). Only the current generation's failure ends it;
            // a stale load that must stop paginating still unwinds via the
            // generation checks inside loadSnapshot.
            if (generation === snapshotGeneration) fail(error);
          });
      },
      update: (message) => {
        if (stopped() || message.type !== "agent_update") return;
        const payload = message.payload;
        const apply = () => {
          if (payload.kind === "upsert") {
            const id = payload.agent.id;
            const prev = agentsById.get(id);
            // Trimmed parent of the stored record, set on the else arm below;
            // the internal arm keeps the payload read (no record stored).
            let storedParent: string | null = null;
            if (payload.agent.internal) {
              if (!prev) return;
              indexRemove(prev);
              agentsById.delete(id);
            } else {
              const workspace = payload.project ? workspaceLabel(payload.project) : (prev?.workspace ?? "");
              // pickAgent reads the parent label once (`parentOf`, a trim) to build
              // or reuse the record; the onlyRoot relevance check below needs that
              // same read. It is the stored record's label on either arm: a fresh
              // record carries the trimmed parent, a reused `prev` matched it in
              // pickAgent's reuse test — so read it off `next`, not off the payload
              // a second time.
              const next = pickAgent(payload.agent, workspace, prev);
              if (next === prev) return;
              if (prev) indexRemove(prev);
              indexAdd(next);
              agentsById.set(id, next);
              storedParent = next.labels[PARENT_LABEL] ?? null;
            }
            if (onlyRoot !== undefined) {
              const parent = payload.agent.internal ? parentOf(payload.agent) : storedParent;
              // Relevance must also cover agents whose membership the last settled
              // frame does not yet know: trackedTreeIds holds the previous frame's
              // tree (empty until the first rebuild settles), so a mid-build
              // upsert joining via the root — or a child of an agent that joined
              // moments ago — read as irrelevant, was applied to agentsById, and
              // never scheduled the rebuild that would show it (lost wakeup,
              // stale frame until an unrelated event). Membership in the live
              // tree (liveTreeIds, rebuilt per settled rebuild and maintained
              // below) is the current verdict — the same parent-chain question
              // the old walk answered, now one set lookup; the tracked set
              // stays the fast path for agents already framed.
              const relevant =
                !hasEmitted || id === onlyRoot || trackedTreeIds.has(id) || inLiveTree(parent);
              if (!relevant) return;
              // Keep the tracked set current for relevance itself: a child
              // arriving next via this agent (parent not yet in the last
              // frame) must read relevant too, without waiting for a rebuild.
              // The live-tree set takes the same incremental member: this
              // agent descends from onlyRoot (tracked, live-tree, or the
              // root itself / first frame), so its later children read
              // relevant off the set without a chain walk.
              trackedTreeIds.add(id);
              liveTreeIds.add(id);
            }
            scheduleRebuild();
          } else if (payload.kind === "remove") {
            const id = payload.agentId;
            const removed = agentsById.get(id);
            const existed = agentsById.delete(id);
            if (!existed) return;
            if (removed) indexRemove(removed);
            if (onlyRoot !== undefined && id !== onlyRoot && !trackedTreeIds.has(id) && hasEmitted) return;
            // A departed member must not stay "known": its children would read
            // relevant via the stale tracked entry and churn rebuilds forever.
            trackedTreeIds.delete(id);
            liveTreeIds.delete(id);
            scheduleRebuild();
          }
        };
        // While a snapshot paginates, applying now would be wiped by its swap-in; replay after.
        if (queuedUpdates) queuedUpdates.push(apply);
        else apply();
      },
    });

    await rebuild();
    if (stopped()) return;

    let abortListener: (() => void) | null = null;
    await new Promise<void>((resolve) => {
      wake = resolve;
      if (signal.aborted || failure.set) resolve();
      else {
        abortListener = () => resolve();
        signal.addEventListener("abort", abortListener, { once: true });
      }
    });
    // The `{ once: true }` listener above is removed by the abort itself, but a
    // failure wake (no abort) leaves it registered on a long-lived signal,
    // retaining this closure for the signal's lifetime. The watch is ending
    // (failure throws below, abort returns), so remove it explicitly.
    if (abortListener) signal.removeEventListener?.("abort", abortListener);
    if (failure.set) throw failure.error;
  } finally {
    exiting = true;
    if (debounceTimer !== null) clearTimeout(debounceTimer);
    if (deadlineTimer !== null) clearTimeout(deadlineTimer);
    // Cleanup must never throw out of `finally` and mask the real error (or a clean abort): a throwing
    // unsubscribe/stop would skip the subscription release below and leak the daemon subscription.
    // Each failure still prints once per site that it decides nothing: a swallowed
    // throw that reads as a clean teardown hides a leaked daemon subscription.
    try {
      unsubscribeObserver?.();
    } catch {
      console.error("paseo-watch: observer unsubscribe threw on teardown; that subscription may leak (decides nothing)");
    }
    unsubscribeObserver = null;
    for (const stop of timelineSubs.values()) {
      try {
        stop();
      } catch {
        console.error("paseo-watch: timeline stop threw on teardown; that subscription may leak (decides nothing)");
      }
    }
    timelineSubs.clear();
    await first.subscription.release().catch(() => { console.error("paseo-watch: subscription release failed on teardown; daemon subscription may leak (decides nothing)"); });
  }
}
