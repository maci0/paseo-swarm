// Change-driven watchers for Paseo swarms using the daemon's owned agent-list subscription
// (`paseo.agents.list({ subscribe: {} })`), live timeline subscriptions for running members of
// an open swarm, and a single timer for the earliest stuck deadline.
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { Swarm } from "../shared/swarm";
import { STUCK_MS } from "./agy";
import { type AgentLike, PARENT_LABEL, buildPaseoSwarm, childrenByParent, descendants, isStuck, nextPaseoStuckAt, parentOf } from "./paseo";
import { type Entry, mergeTail } from "./timeline";

/** The daemon client handed to plugin handlers. `@getpaseo/client` is not installed in a plugin checkout. */
export type PaseoApi = PluginHandlerContext["paseo"];

export const PAGE_LIMIT = 200;
const TIMELINE_PAGE = 400;
/** Per-agent history cap; past it the oldest entries drop off the board. */
const TIMELINE_MAX = 6000;
/** Roots idle longer than this are not scanned for native subagents. */
const RECENT_MS = 7 * 24 * 3600 * 1000;
const DEFAULT_DEBOUNCE_MS = 50;
const TIMELINE_DEBOUNCE_MS = 150;

export type StoredAgent = AgentLike & { updatedAt: string };

/** Keeps only the fields `buildPaseoSwarm` reads so unrelated updates (usage, metrics, metadata) are no-ops. */
function pickAgent(a: AgentLike & { updatedAt: string }, workspace: string): StoredAgent {
  const parent = parentOf(a);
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
  return (
    a.id === b.id &&
    a.provider === b.provider &&
    a.model === b.model &&
    a.title === b.title &&
    a.status === b.status &&
    parentOf(a) === parentOf(b) &&
    a.archivedAt === b.archivedAt &&
    a.attentionReason === b.attentionReason &&
    a.lastError === b.lastError &&
    a.updatedAt === b.updatedAt &&
    a.workspace === b.workspace
  );
}

export interface CachedTimeline {
  readonly updatedAt: string;
  readonly epoch: string;
  readonly entries: readonly Entry[];
}

export interface PaseoCache {
  readonly timelines: Map<string, CachedTimeline>;
  /** Per root: the last built swarm and the agent records + stuck flags it was built from. */
  readonly built: Map<string, { key: string; swarm: Swarm }>;
}

export function createPaseoCache(): PaseoCache {
  return { timelines: new Map(), built: new Map() };
}

/** "project" or "project / workspace" when the workspace has its own name. */
export function workspaceLabel(p: { projectName: string; workspaceName?: string | null }): string {
  const ws = p.workspaceName?.trim();
  return ws && ws !== p.projectName ? `${p.projectName} / ${ws}` : p.projectName;
}

export async function listAllAgents(paseo: PaseoApi): Promise<StoredAgent[]> {
  const out: StoredAgent[] = [];
  let cursor: string | undefined;
  do {
    const page = await paseo.agents.list({ includeBackground: true, page: { limit: PAGE_LIMIT, cursor } });
    for (const e of page.entries) {
      if (!e.agent.internal) out.push(pickAgent(e.agent, workspaceLabel(e.project)));
    }
    // Refuse a truncated listing instead of passing it off as every agent: the daemon said
    // more remain but handed out no cursor to reach them.
    if (page.pageInfo.hasMore && !page.pageInfo.nextCursor) throw new Error("agent list page hasMore without a nextCursor");
    cursor = page.pageInfo.hasMore ? (page.pageInfo.nextCursor ?? undefined) : undefined;
  } while (cursor);
  return out;
}

/** Re-reads a timeline only when the agent changed (or was marked dirty by a live stream event). */
export async function timelineOf(
  paseo: PaseoApi,
  cache: PaseoCache,
  a: { id: string; updatedAt: string },
  force = false,
): Promise<readonly Entry[]> {
  const hit = cache.timelines.get(a.id);
  if (!force && hit?.updatedAt === a.updatedAt) return hit.entries;
  const ref = paseo.agents.ref(a.id).timeline;
  let page = await ref.refetch({ direction: "tail", limit: TIMELINE_PAGE });
  let entries = mergeTail(hit, page);
  if (!entries) {
    entries = [...page.entries];
    while (page.hasOlder && page.startCursor && entries.length < TIMELINE_MAX) {
      page = await ref.refetch({ direction: "before", cursor: page.startCursor, limit: TIMELINE_PAGE });
      entries = [...page.entries, ...entries];
    }
    // Refuse a backfill that never reached the start instead of caching the partial
    // history as complete (only the TIMELINE_MAX cap may truncate, by design).
    if (page.hasOlder && entries.length < TIMELINE_MAX) throw new Error(`timeline backfill incomplete for ${a.id}`);
  }
  entries = entries.slice(-TIMELINE_MAX);
  cache.timelines.set(a.id, { updatedAt: a.updatedAt, epoch: page.epoch, entries });
  return entries;
}

export async function buildPaseoSwarmsFromAgents(
  paseo: PaseoApi,
  cache: PaseoCache,
  agents: readonly StoredAgent[],
  onlyRoot?: string,
  options?: { readonly now?: number; readonly stuckMs?: number; readonly dirtyTimelines?: ReadonlySet<string> },
): Promise<{ swarms: Swarm[]; watchedAgents: StoredAgent[] }> {
  const now = options?.now ?? Date.now();
  const stuckMs = options?.stuckMs ?? STUCK_MS;
  const dirty = options?.dirtyTimelines;
  const children = childrenByParent(agents);
  const roots = agents.filter((a) =>
    onlyRoot !== undefined
      ? a.id === onlyRoot
      : !parentOf(a) && !a.archivedAt && (children.has(a.id) || now - Date.parse(a.updatedAt) < RECENT_MS),
  );
  const watchedAgents: StoredAgent[] = [];
  const swarms = await Promise.all(
    roots.map(async (root) => {
      const tree = descendants(root, children) as StoredAgent[];
      watchedAgents.push(...tree);
      const anyDirty = dirty ? tree.some((a) => dirty.has(a.id)) : false;
      // Same projected records (so the same timelines, cached by updatedAt) and stuck flags build the same swarm.
      const key = JSON.stringify(tree.map((a) => [a, isStuck(a, now, stuckMs)]));
      const hit = cache.built.get(root.id);
      if (!anyDirty && hit?.key === key) return hit.swarm;
      const lines = new Map(
        await Promise.all(tree.map(async (a) => [a.id, await timelineOf(paseo, cache, a, Boolean(dirty?.has(a.id)))] as const)),
      );
      const swarm = buildPaseoSwarm(root, tree, lines, now, stuckMs);
      cache.built.set(root.id, { key, swarm });
      return swarm;
    }),
  );
  if (onlyRoot === undefined) for (const id of cache.built.keys()) if (!roots.some((r) => r.id === id)) cache.built.delete(id);
  // A lone agent with no Paseo or native subagents is not a swarm.
  return { swarms: swarms.filter((s) => s.members.length > 1), watchedAgents };
}

export interface WatchPaseoOptions {
  readonly debounceMs?: number;
  readonly stuckMs?: number;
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
  const debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
  const stuckMs = options.stuckMs ?? STUCK_MS;
  const onlyRoot = options.onlyRoot;

  const first = await paseo.agents.list({ includeBackground: true, page: { limit: PAGE_LIMIT }, subscribe: {} });
  if (signal.aborted) {
    await first.subscription.release().catch(() => {});
    return;
  }

  const agentsById = new Map<string, StoredAgent>();
  const dirtyTimelines = new Set<string>();
  const timelineSubs = new Map<string, () => void>();
  let trackedTreeIds = new Set<string>();
  let lastSwarms: readonly Swarm[] | null = null;
  let lastSerialized = "";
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
    }
    wake();
  };

  const loadSnapshot = async (page: { entries: typeof first.entries; pageInfo: typeof first.pageInfo }) => {
    const next = new Map<string, StoredAgent>();
    const add = (entries: typeof first.entries) => {
      for (const e of entries) {
        if (!e.agent.internal) next.set(e.agent.id, pickAgent(e.agent, workspaceLabel(e.project)));
      }
    };
    add(page.entries);
    if (page.pageInfo.hasMore && !page.pageInfo.nextCursor) throw new Error("agent list page hasMore without a nextCursor");
    let cursor = page.pageInfo.hasMore ? (page.pageInfo.nextCursor ?? undefined) : undefined;
    while (cursor && !signal.aborted) {
      const more = await paseo.agents.list({ includeBackground: true, page: { limit: PAGE_LIMIT, cursor } });
      add(more.entries);
      if (more.pageInfo.hasMore && !more.pageInfo.nextCursor) throw new Error("agent list page hasMore without a nextCursor");
      cursor = more.pageInfo.hasMore ? (more.pageInfo.nextCursor ?? undefined) : undefined;
    }
    // Aborted mid-pagination: refuse the partial snapshot instead of swapping it in
    // (callers check `signal.aborted` right after and stop without rebuilding).
    if (cursor && signal.aborted) return;
    agentsById.clear();
    for (const [id, a] of next) agentsById.set(id, a);
  };

  const armDeadline = (watched: readonly StoredAgent[], now: number) => {
    if (deadlineTimer !== null) {
      clearTimeout(deadlineTimer);
      deadlineTimer = null;
    }
    if (signal.aborted) return;
    const nextAt = nextPaseoStuckAt(watched, now, stuckMs);
    if (nextAt === null) return;
    deadlineTimer = setTimeout(() => {
      deadlineTimer = null;
      void rebuild().catch(fail);
    }, Math.max(10, nextAt - Date.now()));
  };

  const syncTimelineSubs = (watched: readonly StoredAgent[]) => {
    if (onlyRoot === undefined || signal.aborted) return;
    const wanted = new Set(watched.filter((a) => a.status === "running" && !a.archivedAt).map((a) => a.id));
    for (const [id, stop] of timelineSubs) {
      if (!wanted.has(id)) {
        stop();
        timelineSubs.delete(id);
      }
    }
    for (const id of wanted) {
      if (timelineSubs.has(id)) continue;
      const timeline = paseo.agents.ref(id).timeline;
      if (typeof timeline?.subscribe !== "function") continue;
      const sub = timeline.subscribe(() => {
        if (signal.aborted) return;
        dirtyTimelines.add(id);
        scheduleRebuild(TIMELINE_DEBOUNCE_MS);
      });
      // A live timeline that never became ready ends the watch (shown as "could not refresh")
      // instead of silently never pushing updates for a running member.
      void sub.ready?.catch(fail);
      timelineSubs.set(id, () => {
        try {
          sub();
        } catch {
          // ignore cleanup errors on already-closed timeline subscriptions
        }
      });
    }
  };

  const rebuild = async () => {
    if (signal.aborted) return;
    if (building) {
      pendingRebuild = true;
      return;
    }
    building = true;
    try {
      do {
        pendingRebuild = false;
        const dirty = dirtyTimelines.size > 0 ? new Set(dirtyTimelines) : undefined;
        dirtyTimelines.clear();
        const now = Date.now();
        const { swarms, watchedAgents } = await buildPaseoSwarmsFromAgents(
          paseo,
          cache,
          [...agentsById.values()],
          onlyRoot,
          { now, stuckMs, dirtyTimelines: dirty },
        );
        if (signal.aborted) return;
        trackedTreeIds = new Set(watchedAgents.map((a) => a.id));
        syncTimelineSubs(watchedAgents);
        armDeadline(watchedAgents, now);
        // Fast path: when every swarm reused its exact cached object, skip projection and JSON serialization.
        if (hasEmitted && lastSwarms && swarms.length === lastSwarms.length && swarms.every((s, i) => s === lastSwarms![i])) {
          continue;
        }
        lastSwarms = swarms;
        const output = project(swarms);
        const serialized = JSON.stringify(output);
        if (!hasEmitted || serialized !== lastSerialized) {
          hasEmitted = true;
          lastSerialized = serialized;
          onOutput(output);
        }
      } while (pendingRebuild && !signal.aborted);
    } finally {
      building = false;
    }
  };

  const scheduleRebuild = (delay = debounceMs) => {
    if (signal.aborted) return;
    if (debounceTimer !== null) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      void rebuild().catch(fail);
    }, delay);
  };

  let lastSubId = first.subscriptionId;
  let unsubscribeObserver: (() => void) | null = null;

  try {
    await loadSnapshot(first);
    if (signal.aborted) return;

    unsubscribeObserver = first.subscription.subscribe({
      snapshot: (snap) => {
        if (signal.aborted) return;
        if (snap.subscriptionId === lastSubId) return;
        lastSubId = snap.subscriptionId;
        void loadSnapshot(snap).then(() => rebuild()).catch(fail);
      },
      update: (message) => {
        if (signal.aborted || message.type !== "agent_update") return;
        const payload = message.payload;
        if (payload.kind === "upsert") {
          const id = payload.agent.id;
          const prev = agentsById.get(id);
          if (payload.agent.internal) {
            if (!prev) return;
            agentsById.delete(id);
          } else {
            const workspace = payload.project ? workspaceLabel(payload.project) : (prev?.workspace ?? "");
            const next = pickAgent(payload.agent, workspace);
            if (sameAgent(prev, next)) return;
            agentsById.set(id, next);
          }
          if (onlyRoot !== undefined) {
            const parent = parentOf(payload.agent);
            const relevant = id === onlyRoot || trackedTreeIds.has(id) || (parent !== null && trackedTreeIds.has(parent));
            if (!relevant) return;
          }
          scheduleRebuild();
        } else if (payload.kind === "remove") {
          const id = payload.agentId;
          const existed = agentsById.delete(id);
          if (!existed) return;
          if (onlyRoot !== undefined && id !== onlyRoot && !trackedTreeIds.has(id)) return;
          scheduleRebuild();
        }
      },
    });

    await rebuild();
    if (signal.aborted) return;

    await new Promise<void>((resolve) => {
      wake = resolve;
      if (signal.aborted || failure.set) resolve();
      else signal.addEventListener("abort", () => resolve(), { once: true });
    });
    if (failure.set) throw failure.error;
  } finally {
    if (debounceTimer !== null) clearTimeout(debounceTimer);
    if (deadlineTimer !== null) clearTimeout(deadlineTimer);
    unsubscribeObserver?.();
    for (const stop of timelineSubs.values()) stop();
    timelineSubs.clear();
    await first.subscription.release().catch(() => {});
  }
}
