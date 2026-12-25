import type { Edge, Phase } from "../shared/replay";
import type { Post } from "../shared/swarm";
import { type AgentLike, buildPaseoSwarm } from "../server/paseo";
import { buildPaseoSwarmsFromAgents, createPaseoCache } from "../server/paseo-watch";

// Plain per-member and per-post references that the one-pass code (phasesOf, replayEdgesAndCounts,
// renderSwarmGif) is checked against, and the two stuck verdicts read through the live builders.

const DONE_POST = /^\s*(?:@[\w-]+(?:[\s,:–—][\s,:–—-]*)?)*(?:\*\*|\*|`|_)?\[(?:done|completed|failed|canceled|verified|committed)\]/i;
const callsOn = (p: Post, name: string) => p.to.includes(name) || p.via.includes(name) || (p.all && name !== p.from);

/** A member's phase after `posts`; null until it posts or is called on. */
export function phaseAt(name: string, posts: readonly Post[]): Phase | null {
  for (let i = posts.length - 1; i >= 0; i--) {
    const p = posts[i]!;
    if (p.from === name) return DONE_POST.test(p.text) ? "done" : "waiting";
    if (callsOn(p, name)) return "working";
  }
  return null;
}

/** Mention edges in creation order; with `expandAll`, each @all post also adds a via-@all edge to every member in `names`. */
export function edgesOf(posts: readonly Post[], expandAll = false, names: readonly string[] = []): Edge[] {
  type Rec = { from: string; to: string; viaAll: boolean; count: number };
  const records: Rec[] = [];
  const find = (from: string, to: string, viaAll: boolean) => records.find((r) => r.from === from && r.to === to && r.viaAll === viaAll);
  const add = (from: string, to: string, viaAll: boolean) => {
    const rec = find(from, to, viaAll);
    if (rec) rec.count++;
    else records.push({ from, to, viaAll, count: 1 });
  };
  for (const p of posts) {
    for (const t of [...p.to, ...p.via]) add(p.from, t, false);
    if (!expandAll || !p.all) continue;
    for (const n of new Set(names)) if (n !== p.from && !p.to.includes(n) && !p.via.includes(n)) add(p.from, n, true);
  }
  const last = posts.at(-1);
  return records
    .filter((r) => !(r.viaAll && find(r.from, r.to, false)))
    .map((r) => ({
      ...r,
      count: r.count + (r.viaAll ? 0 : (find(r.from, r.to, true)?.count ?? 0)),
      fresh: last !== undefined && r.from === last.from && callsOn(last, r.to),
    }));
}

/** How many @all posts each sender made. */
export function allCounts(posts: readonly Post[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const p of posts) if (p.all) out.set(p.from, (out.get(p.from) ?? 0) + 1);
  return out;
}

/** Senders and named recipients in order of first appearance, coordinator first. */
export function appearanceOrder(coordinator: string, posts: readonly Post[]): string[] {
  return [...new Set([coordinator, ...posts.flatMap((p) => [p.from, ...p.to])])];
}

/** Whether a built swarm shows `a` as stuck. */
export function isStuck(a: AgentLike, now: number, stuckMs?: number): boolean {
  return buildPaseoSwarm(a, [a], new Map(), now, stuckMs).members[0]!.alert === "stuck";
}

/** The stuck deadline the watch would arm for `agents`. */
export async function nextStuckAt(agents: readonly AgentLike[], now: number, stuckMs?: number): Promise<number | null> {
  const refetch = async () => ({ epoch: "e", hasOlder: false, startCursor: null, entries: [] });
  const paseo = { agents: { ref: () => ({ timeline: { refetch } }) } };
  return (await buildPaseoSwarmsFromAgents(paseo as never, createPaseoCache(), agents as never, undefined, { now, stuckMs })).nextStuckAt;
}
