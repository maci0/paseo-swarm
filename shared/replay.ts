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
  let lastOwn = -1;
  let lastCalled = -1;
  posts.forEach((p, i) => {
    if (p.from === name) lastOwn = i;
    if (calls(p, name)) lastCalled = i;
  });
  if (lastOwn < 0 && lastCalled < 0) return null;
  if (lastCalled > lastOwn) return "working";
  return DONE.test(posts[lastOwn]?.text ?? "") ? "done" : "waiting";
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
  // Duplicate names in `names` added one edge per copy under the old `includes` scan (which was
  // also O(|direct|) per name); dedup preserves counts for every caller that passes roster order.
  const expanded = expandAll ? [...new Set(names)] : [];
  for (const p of posts) {
    const direct = [...p.to, ...p.via];
    for (const t of direct) add(`${p.from}\n${t}\n`);
    if (expandAll && p.all) {
      const named = new Set(direct);
      for (const n of expanded) if (n !== p.from && !named.has(n)) add(`${p.from}\n${n}\nall`);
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
  for (const p of posts) for (const n of [p.from, ...p.to]) seen.add(n);
  return [...seen];
}

const MIN_STEP_MS = 50;
// shortcut: gaps longer than this are cut to it so overnight pauses do not stall replay.
const MAX_STEP_MS = 10_000;

/** Real-time replay delay between two posts at `speed`, clamped; unparseable times (and a non-positive or non-finite speed) step at the minimum. */
export function stepDelay(prev: string | undefined, next: string | undefined, speed: number): number {
  if (!Number.isFinite(speed) || speed <= 0) return MIN_STEP_MS;
  const ms = (t?: string) => (t ? Date.parse(t.includes("T") ? t : t.replace(" ", "T")) : Number.NaN);
  const gap = (ms(next) - ms(prev)) / speed;
  return Number.isFinite(gap) ? Math.min(MAX_STEP_MS, Math.max(MIN_STEP_MS, gap)) : MIN_STEP_MS;
}

/**
 * Phases for every name after the full `posts`, in one pass. `phaseAt(name, posts)` rescans the
 * whole log per member (members x posts on every Graph/GIF frame); this keeps the same last-own /
 * last-called indices per name and the same DONE test, so output matches `phaseAt` per name.
 */
export function phasesOf(names: readonly string[], posts: readonly Post[]): Map<string, Phase> {
  const lastOwn = new Map<string, number>();
  const lastCalled = new Map<string, number>();
  posts.forEach((p, i) => {
    lastOwn.set(p.from, i);
    // `calls(p, name)` per name is: name in to/via, or (@all and name != from). Record direct
    // hits per target; @all hits are derived below from the last @all post not sent by the name.
    for (const t of p.to) lastCalled.set(t, i);
    for (const t of p.via) lastCalled.set(t, i);
  });
  // Last @all index per sender, and the last two @all posts overall (for the sender exclusion).
  let lastAll = -1;
  let lastAllFrom = "";
  let prevAll = -1;
  let prevAllFrom = "";
  posts.forEach((p, i) => {
    if (!p.all) return;
    prevAll = lastAll;
    prevAllFrom = lastAllFrom;
    lastAll = i;
    lastAllFrom = p.from;
  });
  const out = new Map<string, Phase>();
  for (const name of names) {
    const own = lastOwn.get(name) ?? -1;
    let called = lastCalled.get(name) ?? -1;
    const viaAll = lastAll >= 0 && lastAllFrom !== name ? lastAll : prevAll >= 0 && prevAllFrom !== name ? prevAll : -1;
    if (viaAll > called) called = viaAll;
    if (own < 0 && called < 0) continue;
    if (called > own) {
      out.set(name, "working");
    } else {
      // Sentinel-filled lookup mirrors phaseAt's `posts[lastOwn]?.text ?? ""` for an own index.
      out.set(name, DONE.test(posts[own]?.text ?? "") ? "done" : "waiting");
    }
  }
  return out;
}
