import type { Member, Post } from "./swarm";

export type Phase = "working" | "waiting" | "done";

/** A [done]-style tag, after any leading @mentions and markdown emphasis, as agy matches it. */
export const DONE = /^\s*(@[\w-]+[\s,:-]*)*(\*\*|\*|`|_)?\[(done|completed|failed|canceled|verified|committed)\]/i;

/**
 * Whether the text from `text()` opens with a [done]-style tag, guarded on
 * the shared DONE cursor. The thunk keeps the read inside the try: a hostile
 * getter read before the reset would poison `lastIndex`, and read at the call
 * site would throw before this guard's finally could home the cursor.
 */
export function testDone(text: () => string | null | undefined): boolean {
  let done: boolean;
  try {
    const t = text() ?? "";
    DONE.lastIndex = 0;
    done = DONE.test(t);
  } finally {
    DONE.lastIndex = 0;
  }
  return done;
}

/** Whether `p` calls on `name`: named in it, reached through an "@#channel", or addressed through @all. */
export function calls(p: Post, name: string): boolean {
  return p.to.includes(name) || p.via.includes(name) || (p.all && name !== p.from);
}

/**
 * A member's phase after `posts` (a replay prefix). Absent until it posts or is mentioned. Done
 * once its last post opens with a [done]-style tag and nobody called on it after; working when
 * called on after its last post; waiting otherwise.
 */
export function phaseAt(name: string, posts: readonly Post[]): Phase | null {
  // Scan back from the newest post: the first hit is the later of last-own/last-called, so
  // the phase settles there. A post that is both (from === name and naming itself) counts
  // as own, matching the old called > own test (equal indices are not "working").
  // DONE is module-shared and exported: reset lastIndex before each test so the verdict
  // never depends on a prior caller's leftover cursor — with a future /g or /y flag the
  // cursor would otherwise advance across calls and false-negative mid-string (the same
  // guard client/overview.tsx's donePosts applies to this object). The reset also leaves
  // the shared cursor at 0 on exit, so no caller can poison the next one.
  for (let i = posts.length - 1; i >= 0; i--) {
    const p = posts[i]!;
    if (p.from === name) {
      return testDone(() => p.text) ? "done" : "waiting";
    }
    if (calls(p, name)) return "working";
  }
  return null;
}

/**
 * `phaseAt` for every name in one backward pass over `posts`, instead of one rescan per member
 * (O(members × posts) → O(posts)), stopping once every name is settled: scanning back, the
 * first event for a name is the later of its last own post and last call, exactly as `phaseAt`
 * decides (an own post wins over a call on the same post). An @all post therefore settles
 * every still-unresolved name at once instead of being charged to every member on every post.
 * Names absent until a post never appear; the result is emitted in `names` order, de-duplicated.
 */
export function phasesOf(names: readonly string[], posts: readonly Post[], limit?: number): Map<string, Phase> {
  const unresolved = new Set(names);
  const settled = new Map<string, Phase>();
  // Bounded prefix (replay): scan posts[0..limit) without materializing the
  // slice. A fractional/infinite/over-length limit truncates/clamps to the
  // slice count; a negative or NaN bound reads empty, never end-relative.
  const bound = limit === undefined ? posts.length : Math.min(posts.length, Math.max(0, Math.trunc(limit) || 0));
  for (let i = bound - 1; i >= 0 && unresolved.size > 0; i--) {
    const p = posts[i]!;
    if (unresolved.has(p.from)) {
      settled.set(p.from, testDone(() => p.text) ? "done" : "waiting");
      unresolved.delete(p.from);
    }
    if (p.all) {
      // Settle the @all call first, before the to/via scans: every still-unresolved
      // name but the sender is called on by this post, so one pass settles them all
      // and the scans below then find nothing left for those names (same verdicts:
      // an @all call and a named call on the same post both read "working"). The
      // sender, if unresolved, was already settled as its own post above; deleting
      // the current entry during Set iteration is specified-safe and skips nothing.
      for (const n of unresolved) {
        if (n !== p.from) {
          settled.set(n, "working");
          unresolved.delete(n);
        }
      }
    }
    // Settled by the own/@all lanes above: the to/via scans can settle
    // nobody (every has() reads false), and the loop condition would exit
    // on the next post anyway — break here instead of paying both scans.
    if (unresolved.size === 0) break;
    for (const t of p.to) {
      if (unresolved.has(t)) {
        settled.set(t, "working");
        unresolved.delete(t);
      }
    }
    if (unresolved.size === 0) break;
    for (const t of p.via) {
      if (unresolved.has(t)) {
        settled.set(t, "working");
        unresolved.delete(t);
      }
    }
  }
  // Emit in names order, de-duplicated: `settled` already holds each name once,
  // so walk it in names order without a second Set allocation.
  const out = new Map<string, Phase>();
  for (const n of names) {
    if (out.has(n)) continue;
    const phase = settled.get(n);
    if (phase !== undefined) out.set(n, phase);
  }
  return out;
}

export function livePhase(m: Member): Phase {
  return m.state === "killed" ? "done" : m.state;
}

export interface Edge {
  readonly from: string;
  readonly to: string;
  readonly count: number;
  /** Drawn from @all posts only (Expand @all); a pair also named elsewhere folds into its named edge. */
  readonly viaAll: boolean;
  /** Carried by the newest post in view: drawn as "message just sent". */
  readonly fresh: boolean;
}

/** Mention edges; with `expandAll`, each @all post also adds a via-@all edge to every member in `names`. */
export function edgesOf(posts: readonly Post[], expandAll = false, names: readonly string[] = []): Edge[] {
  // Nested From -> To -> two counts: no joined key string per mention, suffixed-key
  // regex folds, or split/rejoin when emitting.
  // Record 0 is the pair's named count, record 1 its @all-only count. Emission
  // walks `records` in creation order (the old joined-key order), folding an
  // `all` record into its named counterpart's slot (deleting the `all` slot),
  // exactly as the old pass did — array order carries the order, no field needed.
  interface Rec {
    from: string;
    to: string;
    viaAll: boolean;
    count: number;
  }
  const byPair = new Map<string, Map<string, Rec[]>>();
  const records: Rec[] = [];
  const add = (from: string, to: string, viaAll: boolean) => {
    let inner = byPair.get(from);
    if (inner === undefined) byPair.set(from, (inner = new Map()));
    let pair = inner.get(to);
    if (pair === undefined) inner.set(to, (pair = []));
    let rec = pair[viaAll ? 1 : 0];
    if (rec === undefined) {
      rec = { from, to, viaAll, count: 0 };
      pair[viaAll ? 1 : 0] = rec;
      records.push(rec);
    }
    rec.count++;
  };
  // Duplicate names in `names` added one edge per copy under the old `includes` scan; dedup
  // preserves counts for callers that pass roster order, and the reused Set keeps each @all
  // membership test O(1) instead of O(|direct|) per name.
  const expanded = expandAll ? [...new Set(names)] : [];
  const named = expandAll ? new Set<string>() : null;
  // Expand-@all aggregate: a pair's via-@all count is (sender's @all posts) minus (those
  // naming the member), so the per-post per-member add() scans collapse to per-sender
  // totals plus one overlap bump per named member per @all post. First-touch order (the
  // record creation order above) is kept by minting each viaAll record at the first @all
  // post that does not name the member: per sender a `remaining` set holds the members not
  // yet touched, and it drains after the first one or two @all posts, so touch work is
  // O(senders x members) plus the named scans the plain pass already pays. Posts naming
  // over half the roster keep the plain per-member pass instead: there the overlap and
  // remaining bookkeeping (re-scanning a barely-draining set per post) would cost more
  // than the add() calls it saves, so the gate below falls back and both shapes stay exact.
  // The gate scans posts solely for an @all post naming over half the roster.
  // Posts with `all` false cannot flip it, so the scan stops at the first such
  // post instead of walking the whole board; verdict unchanged.
  let aggregateAll = expandAll && expanded.length > 0;
  if (aggregateAll) {
    for (const p of posts) {
      if (p.all && p.to.length + p.via.length > expanded.length / 2) {
        aggregateAll = false;
        break;
      }
    }
  }
  const allTotal = aggregateAll ? new Map<string, number>() : null;
  const overlaps = aggregateAll ? new Map<string, Map<string, number>>() : null;
  const remaining = aggregateAll ? new Map<string, Set<string>>() : null;
  const viaRec = aggregateAll ? new Map<string, Map<string, Rec>>() : null;
  for (const p of posts) {
    for (const t of p.to) add(p.from, t, false);
    for (const t of p.via) add(p.from, t, false);
    if (!expandAll || !p.all) continue;
    if (!aggregateAll) {
      named!.clear();
      for (const t of p.to) named!.add(t);
      for (const t of p.via) named!.add(t);
      for (const n of expanded) if (n !== p.from && !named!.has(n)) add(p.from, n, true);
      continue;
    }
    allTotal!.set(p.from, (allTotal!.get(p.from) ?? 0) + 1);
    named!.clear();
    for (const t of p.to) named!.add(t);
    for (const t of p.via) named!.add(t);
    if (named!.size > 0) {
      let ov = overlaps!.get(p.from);
      if (ov === undefined) overlaps!.set(p.from, (ov = new Map()));
      for (const t of named!) ov.set(t, (ov.get(t) ?? 0) + 1);
    }
    let rem = remaining!.get(p.from);
    if (rem === undefined) {
      rem = new Set(expanded);
      rem.delete(p.from);
      remaining!.set(p.from, rem);
    }
    if (rem.size === 0) continue;
    // Mint first-touch records in roster order. Copy first: deleting from `rem`
    // survived iteration, but the names this post names stay for a later post.
    for (const n of [...rem]) {
      if (named!.has(n)) continue;
      rem.delete(n);
      let inner = byPair.get(p.from);
      if (inner === undefined) byPair.set(p.from, (inner = new Map()));
      let pair = inner.get(n);
      if (pair === undefined) inner.set(n, (pair = []));
      let rec = pair[1];
      if (rec === undefined) {
        rec = { from: p.from, to: n, viaAll: true, count: 0 };
        pair[1] = rec;
        records.push(rec);
      }
      let vm = viaRec!.get(p.from);
      if (vm === undefined) viaRec!.set(p.from, (vm = new Map()));
      vm.set(n, rec);
    }
  }
  if (aggregateAll) {
    // Settle viaAll counts: a touched member's count is the sender's @all total minus the
    // @all posts that named it (>= 1 by construction of first touch). Untouched members
    // were named by every @all post, so their plain-pass count would be 0 and no record
    // exists for them, exactly as here.
    for (const [sender, total] of allTotal!) {
      const vm = viaRec!.get(sender);
      if (!vm) continue;
      const ov = overlaps!.get(sender);
      for (const [member, rec] of vm) rec.count = total - (ov?.get(member) ?? 0);
    }
  }
  const last = posts.length ? posts[posts.length - 1] : undefined;
  // Fold each @all record into its named counterpart (count added, `all` slot removed),
  // then emit in key-creation order.
  const folded = new Set<Rec>();
  for (const rec of records) {
    if (!rec.viaAll) continue;
    const namedRec = byPair.get(rec.from)?.get(rec.to)?.[0];
    if (namedRec !== undefined) {
      namedRec.count += rec.count;
      folded.add(rec);
    }
  }
  const out: Edge[] = [];
  // `last` calls on: members it names directly (`to`/`via`) plus, for `@all`, everyone but
  // its sender. Hoist the two Sets so the emission loop tests membership, not calls() scans.
  const lastFrom = last?.from;
  const lastNamed = last === undefined ? null : new Set(last.to);
  if (lastNamed !== null) for (const t of last!.via) lastNamed.add(t);
  // Emission skips folded recs only when a fold happened (expandAll): the
  // common named-only graph pays no per-record Set probe. Same order/counts.
  const anyFolded = folded.size > 0;
  for (const rec of records) {
    if (anyFolded && folded.has(rec)) continue;
    const fresh = last !== undefined && rec.from === lastFrom && (lastNamed!.has(rec.to) || (last!.all && rec.to !== lastFrom));
    out.push({ from: rec.from, to: rec.to, count: rec.count, viaAll: rec.viaAll, fresh });
  }
  return out;
}

/** How many @all posts each sender made. */
export function allCounts(posts: readonly Post[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const p of posts) if (p.all) out.set(p.from, (out.get(p.from) ?? 0) + 1);
  return out;
}

/** Names in order of first appearance, coordinator first. */
export function appearanceOrder(coordinator: string, posts: readonly Post[]): string[] {
  const seen = new Set([coordinator]);
  for (const p of posts) {
    seen.add(p.from);
    for (const n of p.to) seen.add(n);
  }
  return [...seen];
}

const MIN_STEP_MS = 50;
// shortcut: gaps longer than this are cut to it so overnight pauses do not stall replay.
const MAX_STEP_MS = 10_000;

/**
 * Real-time replay delay between two posts at `speed`, clamped; unparseable times (and a
 * non-positive or non-finite speed) step at the minimum. Returned whole: the only
 * consumers are timer delays, which truncate fractional ms anyway, so a fractional
 * delay would read as one value here and fire as another.
 */
// Two-slot memo for the replay arm: the graph effect re-arms on every commit/poll
// update at the same `at`, re-parsing the same two stamps each time. Two slots, not
// one: the render path and the effect path both resolve the current step, so the
// two callers alternate on the same key (and a step change alternates old/new) —
// with one slot each lookup evicted the other and every call re-parsed. Keyed by
// every input (prev, next, speed); a miss replaces the older slot, so output is exact.
interface StepEntry { prev: string | undefined; next: string | undefined; speed: number; result: number }
let stepCacheA: StepEntry | null = null;
let stepCacheB: StepEntry | null = null;
let stepCacheNext = 0;

export function stepDelay(prev: string | undefined, next: string | undefined, speed: number): number {
  // A non-finite/non-positive speed steps at MIN_STEP_MS without parsing (stepDelayUncached's
  // first guard), so return it before the memo: `NaN === NaN` is false, so a NaN-speed entry
  // could never hit and re-parsed every call — and storing it evicted a live slot each time.
  if (!Number.isFinite(speed) || speed <= 0) return MIN_STEP_MS;
  if (stepCacheA !== null && stepCacheA.prev === prev && stepCacheA.next === next && stepCacheA.speed === speed) return stepCacheA.result;
  if (stepCacheB !== null && stepCacheB.prev === prev && stepCacheB.next === next && stepCacheB.speed === speed) return stepCacheB.result;
  const entry = { prev, next, speed, result: stepDelayUncached(prev, next, speed) };
  if (stepCacheNext === 0) stepCacheA = entry; else stepCacheB = entry;
  stepCacheNext ^= 1;
  return entry.result;
}

function stepDelayUncached(prev: string | undefined, next: string | undefined, speed: number): number {
  if (!Number.isFinite(speed) || speed <= 0) return MIN_STEP_MS;
  // Date.parse reads "YYYY-MM-DD HH:mm:ss" directly (verified: same instant as the
  // space-to-T rewrite, local-time both ways), so no includes/replace per call.
  const gap = ((next ? Date.parse(next) : Number.NaN) - (prev ? Date.parse(prev) : Number.NaN)) / speed;
  // Clamp before the finiteness test: a tiny positive speed overflows gap to Infinity,
  // which is a huge real gap (clamp to MAX), not a bad input (MIN). NaN gaps still step at MIN.
  if (Number.isNaN(gap)) return MIN_STEP_MS;
  return Math.round(Math.min(MAX_STEP_MS, Math.max(MIN_STEP_MS, gap)));
}

