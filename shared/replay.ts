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
  for (let i = posts.length - 1; i >= 0; i--) {
    const p = posts[i]!;
    if (p.from === name) return DONE.test(p.text ?? "") ? "done" : "waiting";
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
      settled.set(p.from, DONE.test(p.text ?? "") ? "done" : "waiting");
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
      for (const n of [...unresolved]) {
        if (n !== p.from) {
          settled.set(n, "working");
          unresolved.delete(n);
        }
      }
    }
  }
  const out = new Map<string, Phase>();
  for (const n of new Set(names)) {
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
  const counts = new Map<string, number>();
  const add = (key: string) => counts.set(key, (counts.get(key) ?? 0) + 1);
  // Duplicate names in `names` added one edge per copy under the old `includes` scan; dedup
  // preserves counts for callers that pass roster order, and the reused Set keeps each @all
  // membership test O(1) instead of O(|direct|) per name.
  const expanded = expandAll ? [...new Set(names)] : [];
  const named = expandAll ? new Set<string>() : null;
  for (const p of posts) {
    for (const t of p.to) add(`${p.from}\n${t}\n`);
    for (const t of p.via) add(`${p.from}\n${t}\n`);
    if (expandAll && p.all) {
      named!.clear();
      for (const t of p.to) named!.add(t);
      for (const t of p.via) named!.add(t);
      for (const n of expanded) if (n !== p.from && !named!.has(n)) add(`${p.from}\n${n}\nall`);
    }
  }
  // A pair also named somewhere keeps one solid edge carrying its @all count too.
  for (const [key, count] of counts) {
    const named = key.replace(/all$/, "");
    if (named !== key && counts.has(named)) {
      counts.set(named, (counts.get(named) ?? 0) + count);
      counts.delete(key);
    }
  }
  const last = posts.at(-1);
  return [...counts].map(([key, count]) => {
    const [from = "", to = "", via = ""] = key.split("\n");
    return { from, to, count, viaAll: via === "all", fresh: last !== undefined && last.from === from && calls(last, to) };
  });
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
  const ms = (t?: string) => (t ? Date.parse(t.includes("T") ? t : t.replace(" ", "T")) : Number.NaN);
  const gap = (ms(next) - ms(prev)) / speed;
  // Clamp before the finiteness test: a tiny positive speed overflows gap to Infinity,
  // which is a huge real gap (clamp to MAX), not a bad input (MIN). NaN gaps still step at MIN.
  if (Number.isNaN(gap)) return MIN_STEP_MS;
  return Math.round(Math.min(MAX_STEP_MS, Math.max(MIN_STEP_MS, gap)));
}

