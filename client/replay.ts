import type { Member, Post } from "../shared/swarm";

export type Phase = "working" | "waiting" | "done";

const DONE = /^\s*\[(done|completed|failed|canceled|verified|committed)\]/i;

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
    if (p.to.includes(name)) lastCalled = i;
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
  /** Carried by the newest post in view: drawn as "message just sent". */
  readonly fresh: boolean;
}

export function edgesOf(posts: readonly Post[]): Edge[] {
  const counts = new Map<string, number>();
  for (const p of posts) for (const t of p.to) counts.set(`${p.from}\n${t}`, (counts.get(`${p.from}\n${t}`) ?? 0) + 1);
  const last = posts.at(-1);
  return [...counts].map(([key, count]) => {
    const [from = "", to = ""] = key.split("\n");
    return { from, to, count, fresh: last !== undefined && last.from === from && last.to.includes(to) };
  });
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

/** Real-time replay delay between two posts at `speed`, clamped; unparseable times step at the minimum. */
export function stepDelay(prev: string | undefined, next: string | undefined, speed: number): number {
  const ms = (t?: string) => (t ? Date.parse(t.includes("T") ? t : t.replace(" ", "T")) : Number.NaN);
  const gap = (ms(next) - ms(prev)) / speed;
  return Number.isFinite(gap) ? Math.min(MAX_STEP_MS, Math.max(MIN_STEP_MS, gap)) : MIN_STEP_MS;
}
