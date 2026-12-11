import type { Member, Post } from "./swarm";

export type Phase = "working" | "waiting" | "done";

/** A [done]-style tag, after any leading @mentions and markdown emphasis, as agy matches it. */
export const DONE = /^\s*(@[\w-]+[\s,:-]*)*(\*\*|\*|`|_)?\[(done|completed|failed|canceled|verified|committed)\]/i;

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
      DONE.lastIndex = 0;
      const done = DONE.test(p.text ?? "");
      DONE.lastIndex = 0;
      return done ? "done" : "waiting";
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
export function phasesOf(names: readonly string[], posts: readonly Post[]): Map<string, Phase> {
  const unresolved = new Set(names);
  const settled = new Map<string, Phase>();
  for (let i = posts.length - 1; i >= 0 && unresolved.size > 0; i--) {
    const p = posts[i]!;
    if (unresolved.has(p.from)) {
      // Same shared-cursor guard as phaseAt: reset before the test and on settle.
      DONE.lastIndex = 0;
      const done = DONE.test(p.text ?? "");
      DONE.lastIndex = 0;
      settled.set(p.from, done ? "done" : "waiting");
      unresolved.delete(p.from);
    }
    for (const t of p.to) {
      if (unresolved.has(t)) {
        settled.set(t, "working");
        unresolved.delete(t);
      }
    }
    for (const t of p.via) {
      if (unresolved.has(t)) {
        settled.set(t, "working");
        unresolved.delete(t);
      }
    }
    if (p.all) {
      // Every still-unresolved name but the sender is called on by this post; settle them
      // now (the sender, if unresolved, was already settled as its own post above).
      // Deleting the current entry during Set iteration is specified-safe and skips nothing.
      for (const n of unresolved) {
        if (n !== p.from) {
          settled.set(n, "working");
          unresolved.delete(n);
        }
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
  // Record 0 is the pair's named count, record 1 its @all-only count, each carrying
  // the creation order of its old joined key (`from\nto\n` / `...all`): emission
  // follows that order, folding an `all` record into its named counterpart's slot
  // (deleting the `all` slot), exactly as the old pass did.
  interface Rec {
    from: string;
    to: string;
    viaAll: boolean;
    count: number;
    order: number;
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
      rec = { from, to, viaAll, count: 0, order: records.length };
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
  for (const p of posts) {
    for (const t of p.to) add(p.from, t, false);
    for (const t of p.via) add(p.from, t, false);
    if (expandAll && p.all) {
      named!.clear();
      for (const t of p.to) named!.add(t);
      for (const t of p.via) named!.add(t);
      for (const n of expanded) if (n !== p.from && !named!.has(n)) add(p.from, n, true);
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
  for (const rec of records) {
    if (folded.has(rec)) continue;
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
export function stepDelay(prev: string | undefined, next: string | undefined, speed: number): number {
  if (!Number.isFinite(speed) || speed <= 0) return MIN_STEP_MS;
  // Date.parse reads "YYYY-MM-DD HH:mm:ss" directly (verified: same instant as the
  // space-to-T rewrite, local-time both ways), so no includes/replace per call.
  const gap = ((next ? Date.parse(next) : Number.NaN) - (prev ? Date.parse(prev) : Number.NaN)) / speed;
  // Clamp before the finiteness test: a tiny positive speed overflows gap to Infinity,
  // which is a huge real gap (clamp to MAX), not a bad input (MIN). NaN gaps still step at MIN.
  if (Number.isNaN(gap)) return MIN_STEP_MS;
  return Math.round(Math.min(MAX_STEP_MS, Math.max(MIN_STEP_MS, gap)));
}

