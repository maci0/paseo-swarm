import { type Member, type Post, parseTime } from "./swarm";

export type Phase = "working" | "waiting" | "done";

/** A [done]-style tag after any leading @mentions and markdown emphasis, as agy matches it. A separator run starts
 *  with a non-dash: a dash that could end the name or start the separator makes matching exponential. */
export const DONE = /^\s*(?:@[\w-]+(?:[\s,:–—][\s,:–—-]*)?)*(?:\*\*|\*|`|_)?\[(?:done|completed|failed|canceled|verified|committed)\]/i;

/** Whether the tag `text` opens with is [failed]. */
export const saysFailed = (text: string): boolean => DONE.exec(text)?.[0].toLowerCase().endsWith("[failed]") === true;

/** Whether `p` calls on `name`: named in it, reached through an "@#channel", or addressed through @all. */
export function calls(p: Post, name: string): boolean {
  return p.to.includes(name) || p.via.includes(name) || (p.all && name !== p.from);
}

/**
 * Each member's phase after `posts` (a replay prefix), in `names` order without duplicates; names
 * that have neither posted nor been called on are left out. Done once its last post opens with a
 * [done]-style tag and nobody called on it after; working when called on after its last post;
 * waiting otherwise. `limit` reads posts[0, limit): truncated and clamped to the board, and empty
 * when negative or NaN.
 */
export function phasesOf(names: readonly string[], posts: readonly Post[], limit?: number): Map<string, Phase> {
  const unresolved = new Set(names);
  const settled = new Map<string, Phase>();
  const bound = limit === undefined ? posts.length : Math.min(posts.length, Math.max(0, Math.trunc(limit) || 0));
  for (let i = bound - 1; i >= 0 && unresolved.size > 0; i--) {
    const p = posts[i]!;
    if (unresolved.has(p.from)) {
      settled.set(p.from, DONE.test(p.text) ? "done" : "waiting");
      unresolved.delete(p.from);
    }
    if (p.all) {
      // Deleting the current entry while iterating a Set is safe.
      for (const n of unresolved) {
        if (n !== p.from) {
          settled.set(n, "working");
          unresolved.delete(n);
        }
      }
    }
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

const MIN_STEP_MS = 50;
// shortcut: gaps longer than this are cut to it so overnight pauses do not stall replay.
const MAX_STEP_MS = 10_000;

/** Real-time replay delay in whole ms between two posts at `speed`, clamped. Unparseable times and a non-positive
 *  or non-finite speed step at the minimum. */
export function stepDelay(prev: string | undefined, next: string | undefined, speed: number): number {
  if (!Number.isFinite(speed) || speed <= 0) return MIN_STEP_MS;
  const gap = (parseTime(next ?? "") - parseTime(prev ?? "")) / speed;
  // A tiny speed overflows the gap to Infinity, which clamps to the maximum; only NaN is bad input.
  if (Number.isNaN(gap)) return MIN_STEP_MS;
  return Math.round(Math.min(MAX_STEP_MS, Math.max(MIN_STEP_MS, gap)));
}

