import type { PluginServerContext } from "@getpaseo/plugin/server";
import { afterEach, expect, setSystemTime, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import contribute, { type SwarmServerOptions, registerSwarmServer } from "../index.server";
import { PARENT_LABEL } from "../server/paseo";
import { getSwarmRpc, watchSwarmSub, watchSwarmsSub } from "../shared/swarm";

const T0 = Date.parse("2026-12-10T10:00:00Z");
const MINUTE = 60_000;

interface FakeAgent {
  id: string;
  provider: string;
  model: string | null;
  title: string | null;
  status: string;
  labels: Record<string, string>;
  updatedAt: string;
  archivedAt?: string | null;
}

interface FakeObserver {
  snapshot?: (snap: unknown) => void;
  update?: (msg: unknown) => void;
}

const scratchRoots: string[] = [];
function makeRoot(): string {
  // `.scratch/` is gitignored and never created on a fresh checkout; mkdtemp needs the parent.
  const parent = join(import.meta.dir, "../.scratch");
  mkdirSync(parent, { recursive: true });
  const dir = mkdtempSync(join(parent, "srv-"));
  scratchRoots.push(dir);
  return dir;
}

afterEach(() => {
  setSystemTime();
  for (const dir of scratchRoots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function waitFor(cond: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for condition");
    await Bun.sleep(15);
  }
}

/** The daemon side of `paseo.agents`, supporting both one-shot lists and owned subscriptions. */
function fakeDaemon(agents: FakeAgent[]) {
  let listCalls = 0;
  let timelineReads = 0;
  let activeAgentSubs = 0;
  let activeTimelineSubs = 0;
  let failReads = false;
  let failTimelineReady = false;
  let timelineText = "";
  let pageInfoOverride: { hasMore: boolean; nextCursor: string | null } | null = null;
  let timelinePageOverride: ((id: string) => { epoch: string; hasOlder: boolean; startCursor: unknown; entries: unknown[] }) | null = null;
  const observers = new Set<FakeObserver>();
  const timelineHandlers = new Map<string, Set<(ev: unknown) => void>>();

  const snapshot = () => ({
    subscriptionId: "sub-1",
    entries: agents.map((agent) => ({ agent: { ...agent }, project: { projectName: "p" } })),
    pageInfo: pageInfoOverride ?? { hasMore: false, nextCursor: null },
  });

  const paseo = {
    agents: {
      list: async (opts?: { subscribe?: object }) => {
        listCalls++;
        const base = snapshot();
        if (!opts?.subscribe) return base;
        activeAgentSubs++;
        let released = false;
        const localObservers = new Set<FakeObserver>();
        const subscription = {
          subscriptionId: "sub-1",
          ready: Promise.resolve(base),
          subscribe: (obs: FakeObserver) => {
            observers.add(obs);
            localObservers.add(obs);
            obs.snapshot?.(base);
            return () => {
              observers.delete(obs);
              localObservers.delete(obs);
            };
          },
          release: async () => {
            if (released) return;
            released = true;
            activeAgentSubs--;
            for (const o of localObservers) observers.delete(o);
            localObservers.clear();
          },
        };
        return { ...base, subscription };
      },
      ref: (id: string) => ({
        timeline: {
          refetch: async () => {
            timelineReads++;
            if (failReads) throw new Error("timeline unavailable");
            if (timelinePageOverride) return timelinePageOverride(id);
            return {
              epoch: "e",
              hasOlder: false,
              startCursor: null,
              entries: [{ item: { type: "user_message", text: timelineText || `task for ${id}` }, timestamp: "2026-12-10T09:00:00Z", seqStart: 1, seqEnd: 1 }],
            };
          },
          subscribe: (handler: (ev: unknown) => void) => {
            activeTimelineSubs++;
            let set = timelineHandlers.get(id);
            if (!set) timelineHandlers.set(id, (set = new Set()));
            set.add(handler);
            let released = false;
            const stop = () => {
              if (released) return;
              released = true;
              activeTimelineSubs--;
              set?.delete(handler);
            };
            return Object.assign(stop, {
              ready: failTimelineReady
                ? (async () => { await Bun.sleep(20); throw new Error("timeline subscribe unavailable"); })()
                : Promise.resolve(),
              release: async () => stop(),
            });
          },
        },
      }),
    },
  };

  const emitUpsert = (agent: FakeAgent) => {
    const idx = agents.findIndex((a) => a.id === agent.id);
    if (idx >= 0) agents[idx] = agent;
    else agents.push(agent);
    for (const o of observers) {
      o.update?.({ type: "agent_update", payload: { kind: "upsert", agent: { ...agent }, project: { projectName: "p" } } });
    }
  };

  const emitTimeline = (id: string) => {
    for (const fn of timelineHandlers.get(id) ?? []) {
      fn({ agentId: id, event: { type: "timeline_updated" } });
    }
  };

  return {
    paseo,
    emitUpsert,
    emitTimeline,
    lists: () => listCalls,
    reads: () => timelineReads,
    activeAgentSubs: () => activeAgentSubs,
    activeTimelineSubs: () => activeTimelineSubs,
    failReads: (on: boolean) => {
      failReads = on;
    },
    failTimelineReady: (on: boolean) => {
      failTimelineReady = on;
    },
    setTimelineText: (text: string) => {
      timelineText = text;
    },
    setPageInfo: (pageInfo: { hasMore: boolean; nextCursor: string | null } | null) => {
      pageInfoOverride = pageInfo;
    },
    setTimelinePage: (fn: ((id: string) => { epoch: string; hasOlder: boolean; startCursor: unknown; entries: unknown[] }) | null) => {
      timelinePageOverride = fn;
    },
  };
}

function serve(daemon: ReturnType<typeof fakeDaemon>, options?: SwarmServerOptions) {
  const handlers = new Map<string, (input: unknown, ctx: unknown) => unknown>();
  const server = {
    handle: (contract: { name: string }, fn: (input: unknown, ctx: unknown) => unknown) => handlers.set(contract.name, fn),
  } as unknown as PluginServerContext;
  if (options) registerSwarmServer(server, options);
  else contribute(server);

  const get = handlers.get(getSwarmRpc.name);
  if (!get) throw new Error("swarm.get not registered");

  const subscribe = <T>(
    contract: { name: string; event: { parse: (v: unknown) => T } },
    input: unknown,
  ) => {
    const fn = handlers.get(contract.name);
    if (!fn) throw new Error(`${contract.name} not registered`);
    const events: T[] = [];
    const ac = new AbortController();
    const push = async (ev: unknown) => {
      if (!ac.signal.aborted) events.push(contract.event.parse(ev));
    };
    const rawDone = Promise.resolve(fn(input, { paseo: daemon.paseo, push, signal: ac.signal }));
    // Capture the outcome now: attaching handlers only after a sleep would surface as
    // an unhandled rejection in the test runner even though the watch failed correctly.
    let doneError: unknown = null;
    const done = rawDone.then(
      () => {},
      (e: unknown) => { doneError = e; },
    );
    return {
      events,
      stop: async () => {
        ac.abort();
        await done;
      },
      outcome: async () => {
        await done;
        return doneError instanceof Error ? doneError.message : doneError ? String(doneError) : "ended quietly";
      },
      done,
    };
  };

  return {
    get: async (id: string) => getSwarmRpc.output.parse(await get({ id }, { paseo: daemon.paseo })).swarm,
    subscribe,
  };
}

test("a re-polled Paseo swarm reuses its build but follows status and the stuck clock", async () => {
  setSystemTime(new Date(T0));
  const agents: FakeAgent[] = [
    { id: "root01", provider: "claude", model: null, title: "lead", status: "idle", labels: {}, updatedAt: new Date(T0 - MINUTE).toISOString() },
    { id: "kid001", provider: "codex", model: null, title: "kid", status: "running", labels: { [PARENT_LABEL]: "root01" }, updatedAt: new Date(T0 - MINUTE).toISOString() },
  ];
  const daemon = fakeDaemon(agents);
  const { get } = serve(daemon);

  const first = await get("paseo:root01");
  expect(first?.members.map((m) => [m.name, m.state, m.alert])).toEqual([
    ["claude-root01", "waiting", null],
    ["codex-kid001", "working", null],
  ]);
  const reads = daemon.reads();
  expect(await get("paseo:root01")).toEqual(first);
  expect(daemon.reads()).toBe(reads);

  // Nothing but the clock moves: the running child passes the 10 minute stuck mark.
  setSystemTime(new Date(T0 + 10 * MINUTE));
  expect((await get("paseo:root01"))?.members.find((m) => m.name === "codex-kid001")?.alert).toBe("stuck");

  agents[1] = { ...agents[1], status: "closed", updatedAt: new Date(T0 + 10 * MINUTE).toISOString() };
  expect((await get("paseo:root01"))?.members.find((m) => m.name === "codex-kid001")).toMatchObject({ state: "killed", alert: null });
});

test("swarm.get.watch on Paseo pushes on agent_update, ignores unrelated agents, fires stuck timer, and releases on abort", async () => {
  const now = Date.now();
  const agents: FakeAgent[] = [
    { id: "root01", provider: "claude", model: null, title: "lead", status: "idle", labels: {}, updatedAt: new Date(now - 20).toISOString() },
    { id: "kid001", provider: "codex", model: null, title: "kid", status: "running", labels: { [PARENT_LABEL]: "root01" }, updatedAt: new Date(now - 20).toISOString() },
    { id: "other1", provider: "claude", model: null, title: "unrelated", status: "idle", labels: {}, updatedAt: new Date(now - 20).toISOString() },
  ];
  const daemon = fakeDaemon(agents);
  const { subscribe } = serve(daemon, { debounceMs: 15, stuckMs: 200 });

  const sub = subscribe(watchSwarmSub, { id: "paseo:root01" });
  try {
    await waitFor(() => sub.events.length >= 1);
    expect(sub.events[0]?.swarm?.members.find((m) => m.name === "codex-kid001")).toMatchObject({ state: "working", alert: null });
    expect(daemon.lists()).toBe(1);
    expect(daemon.activeAgentSubs()).toBe(1);
    // Timeline subscription opened only for the running member in this tree.
    expect(daemon.activeTimelineSubs()).toBe(1);

    const readsBefore = daemon.reads();
    // Unrelated agent changes: zero timeline reads, zero pushed events.
    daemon.emitUpsert({ ...agents[2]!, status: "running", updatedAt: new Date().toISOString() });
    await Bun.sleep(60);
    expect(daemon.lists()).toBe(1);
    expect(daemon.reads()).toBe(readsBefore);
    expect(sub.events).toHaveLength(1);

    // No agent_update arrives; the single stuck deadline timer fires and marks kid001 stuck.
    await waitFor(() => sub.events.at(-1)?.swarm?.members.find((m) => m.name === "codex-kid001")?.alert === "stuck", 1500);
    expect(daemon.lists()).toBe(1);
    expect(daemon.reads()).toBe(readsBefore);

    // Member finishes via agent_update: alert clears and its timeline subscription closes.
    daemon.emitUpsert({ ...agents[1]!, status: "idle", updatedAt: new Date().toISOString() });
    await waitFor(() => sub.events.at(-1)?.swarm?.members.find((m) => m.name === "codex-kid001")?.state === "waiting");
    expect(sub.events.at(-1)?.swarm?.members.find((m) => m.name === "codex-kid001")?.alert).toBeNull();
    expect(daemon.activeTimelineSubs()).toBe(0);
    expect(daemon.lists()).toBe(1);
  } finally {
    await sub.stop();
  }
  expect(daemon.activeAgentSubs()).toBe(0);
  expect(daemon.activeTimelineSubs()).toBe(0);
});

test("swarm.list.watch on Paseo pushes on agent_update and releases on abort", async () => {
  const now = Date.now();
  const agents: FakeAgent[] = [
    { id: "root01", provider: "claude", model: null, title: "lead", status: "idle", labels: {}, updatedAt: new Date(now - 50).toISOString() },
    { id: "kid001", provider: "codex", model: null, title: "kid", status: "idle", labels: { [PARENT_LABEL]: "root01" }, updatedAt: new Date(now - 50).toISOString() },
  ];
  const daemon = fakeDaemon(agents);
  const { subscribe } = serve(daemon, { debounceMs: 15, stuckMs: 10_000 });

  const sub = subscribe(watchSwarmsSub, { source: "paseo" });
  try {
    await waitFor(() => sub.events.length >= 1);
    expect(sub.events[0]?.swarms.map((s) => [s.id, s.working])).toEqual([["paseo:root01", 0]]);
    expect(daemon.lists()).toBe(1);

    // Idle window: zero extra daemon calls.
    await Bun.sleep(120);
    expect(daemon.lists()).toBe(1);
    expect(sub.events).toHaveLength(1);

    // Update that touches only fields swarms do not render (e.g. usage/metadata): zero reads, zero pushes.
    const readsBefore = daemon.reads();
    daemon.emitUpsert({ ...agents[1]!, ...({ lastUsage: { inputTokens: 999 } } as object) });
    await Bun.sleep(60);
    expect(daemon.reads()).toBe(readsBefore);
    expect(sub.events).toHaveLength(1);

    // Child starts running -> summary updates without re-listing all agents.
    daemon.emitUpsert({ ...agents[1]!, status: "running", updatedAt: new Date().toISOString() });
    await waitFor(() => sub.events.at(-1)?.swarms[0]?.working === 1);
    expect(daemon.lists()).toBe(1);
  } finally {
    await sub.stop();
  }
  expect(daemon.activeAgentSubs()).toBe(0);
});

test("swarm.list.watch on Paseo ends with the error when a rebuild fails, releasing its subscription", async () => {
  const now = Date.now();
  const agents: FakeAgent[] = [
    { id: "root01", provider: "claude", model: null, title: "lead", status: "idle", labels: {}, updatedAt: new Date(now - 50).toISOString() },
    { id: "kid001", provider: "codex", model: null, title: "kid", status: "idle", labels: { [PARENT_LABEL]: "root01" }, updatedAt: new Date(now - 50).toISOString() },
  ];
  const daemon = fakeDaemon(agents);
  const { subscribe } = serve(daemon, { debounceMs: 15, stuckMs: 10_000 });

  const sub = subscribe(watchSwarmsSub, { source: "paseo" });
  await waitFor(() => sub.events.length >= 1);
  daemon.failReads(true);
  daemon.emitUpsert({ ...agents[1]!, status: "running", updatedAt: new Date().toISOString() });
  expect(await Promise.race([sub.outcome(), Bun.sleep(1000).then(() => "still open")])).toBe("timeline unavailable");
  expect(daemon.activeAgentSubs()).toBe(0);
});

test("planted fault: a dirty timeline is re-read even when updatedAt is unchanged", async () => {
  const now = Date.now();
  const agents: FakeAgent[] = [
    { id: "root01", provider: "claude", model: null, title: "lead", status: "idle", labels: {}, updatedAt: new Date(now - 50).toISOString() },
    { id: "kid001", provider: "codex", model: null, title: "kid", status: "running", labels: { [PARENT_LABEL]: "root01" }, updatedAt: new Date(now - 50).toISOString() },
  ];
  const daemon = fakeDaemon(agents);
  const { subscribe } = serve(daemon, { debounceMs: 15, stuckMs: 10_000 });
  const sub = subscribe(watchSwarmSub, { id: "paseo:root01" });
  try {
    await waitFor(() => sub.events.length >= 1);
    expect(sub.events[0]?.swarm?.posts.map((p) => p.text)).toContain("task for kid001");
    const readsBefore = daemon.reads();
    daemon.setTimelineText("late task for kid001");
    daemon.emitTimeline("kid001");
    await waitFor(() => sub.events.at(-1)?.swarm?.posts.some((p) => p.text === "late task for kid001"));
    expect(daemon.reads()).toBeGreaterThan(readsBefore);
  } finally { await sub.stop(); }
});

test("swarm.get.watch on Paseo ends with the error when its timeline subscription never becomes ready", async () => {
  const now = Date.now();
  const agents: FakeAgent[] = [
    { id: "root01", provider: "claude", model: null, title: "lead", status: "idle", labels: {}, updatedAt: new Date(now - 50).toISOString() },
    { id: "kid001", provider: "codex", model: null, title: "kid", status: "running", labels: { [PARENT_LABEL]: "root01" }, updatedAt: new Date(now - 50).toISOString() },
  ];
  const daemon = fakeDaemon(agents);
  daemon.failTimelineReady(true);
  const { subscribe } = serve(daemon, { debounceMs: 15, stuckMs: 10_000 });
  const sub = subscribe(watchSwarmSub, { id: "paseo:root01" });
  await waitFor(() => sub.events.length >= 1);
  expect(await Promise.race([sub.outcome(), Bun.sleep(1000).then(() => "still open")])).toBe("timeline subscribe unavailable");
  expect(daemon.activeAgentSubs()).toBe(0);
  expect(daemon.activeTimelineSubs()).toBe(0);
});

test("a list page claiming more without a cursor ends the watch instead of silently truncating", async () => {
  const now = Date.now();
  const agents: FakeAgent[] = [
    { id: "root01", provider: "claude", model: null, title: "lead", status: "idle", labels: {}, updatedAt: new Date(now - 50).toISOString() },
    { id: "kid001", provider: "codex", model: null, title: "kid", status: "idle", labels: { [PARENT_LABEL]: "root01" }, updatedAt: new Date(now - 50).toISOString() },
  ];
  const daemon = fakeDaemon(agents);
  daemon.setPageInfo({ hasMore: true, nextCursor: null });
  const { subscribe } = serve(daemon, { debounceMs: 15, stuckMs: 10_000 });
  const sub = subscribe(watchSwarmsSub, { source: "paseo" });
  expect(await Promise.race([sub.outcome(), Bun.sleep(1000).then(() => "still open")])).toContain("nextCursor");
  expect(daemon.activeAgentSubs()).toBe(0);
});

test("an incomplete timeline backfill fails the rebuild instead of caching a partial history", async () => {
  const now = Date.now();
  const agents: FakeAgent[] = [
    { id: "root01", provider: "claude", model: null, title: "lead", status: "idle", labels: {}, updatedAt: new Date(now - 50).toISOString() },
    { id: "kid001", provider: "codex", model: null, title: "kid", status: "idle", labels: { [PARENT_LABEL]: "root01" }, updatedAt: new Date(now - 50).toISOString() },
  ];
  const daemon = fakeDaemon(agents);
  const { subscribe } = serve(daemon, { debounceMs: 15, stuckMs: 10_000 });
  const sub = subscribe(watchSwarmsSub, { source: "paseo" });
  try {
    await waitFor(() => sub.events.length >= 1);
    await Bun.sleep(50);
    // Planted: new epoch, older claimed, no cursor to reach it -> backfill can never complete.
    daemon.setTimelinePage(() => ({ epoch: "x", hasOlder: true, startCursor: null, entries: [{ item: { type: "user_message", text: "only tail" }, timestamp: "2026-12-10T09:00:00Z", seqStart: 2, seqEnd: 2 }] }));
    daemon.emitUpsert({ ...agents[1]!, status: "running", updatedAt: new Date().toISOString() });
    expect(await Promise.race([sub.outcome(), Bun.sleep(1000).then(() => "still open")])).toContain("backfill incomplete");
  } finally { await sub.stop(); }
  expect(daemon.activeAgentSubs()).toBe(0);
});

test("swarm.get.watch on agy pushes file edits and does zero reads when unchanged", async () => {
  const root = makeRoot();
  const conv = "55555555-5555-4555-8555-555555555555";
  const dir = join(root, "antigravity-cli", "brain", conv, ".system_generated", "swarm");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "members.json"),
    JSON.stringify({
      title: "watch-rpc",
      members: { coordinator: { conversation_id: conv, role: "Coordinator", wake_mode: "mentions" } },
    }),
  );
  writeFileSync(join(dir, "board.jsonl"), `${JSON.stringify({ seq: 1, agent: "coordinator", text: "hi", time: "2026-12-10 10:00:00" })}\n`);

  let reads = 0;
  const daemon = fakeDaemon([]);
  const { subscribe } = serve(daemon, {
    agyRoot: root,
    sendLogs: join(root, "send"),
    debounceMs: 15,
    onAgyRead: () => {
      reads++;
    },
  });

  const sub = subscribe(watchSwarmSub, { id: `agy:antigravity-cli:${conv}` });
  try {
    await waitFor(() => sub.events.length >= 1);
    expect(sub.events[0]?.swarm?.posts).toHaveLength(1);
    expect(reads).toBe(1);

    await Bun.sleep(200);
    expect(reads).toBe(1);

    writeFileSync(
      join(dir, "board.jsonl"),
      [
        { seq: 1, agent: "coordinator", text: "hi", time: "2026-12-10 10:00:00" },
        { seq: 2, agent: "coordinator", text: "update", time: "2026-12-10 10:01:00" },
      ]
        .map((l) => JSON.stringify(l))
        .join("\n") + "\n",
    );
    await waitFor(() => sub.events.at(-1)?.swarm?.posts.length === 2);
  } finally {
    await sub.stop();
  }

  const readsAtStop = reads;
  writeFileSync(join(dir, "board.jsonl"), "");
  await Bun.sleep(120);
  expect(reads).toBe(readsAtStop);
});

test("swarm.list.watch on agy scans once, pushes file edits, and does zero reads when unchanged", async () => {
  const root = makeRoot();
  const conv = "66666666-6666-4666-8666-666666666666";
  const dir = join(root, "antigravity-cli", "brain", conv, ".system_generated", "swarm");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "members.json"),
    JSON.stringify({
      title: "list-watch",
      members: { coordinator: { conversation_id: conv, role: "Coordinator", wake_mode: "mentions" } },
    }),
  );
  writeFileSync(join(dir, "board.jsonl"), `${JSON.stringify({ seq: 1, agent: "coordinator", text: "hi", time: "2026-12-10 10:00:00" })}\n`);

  let scans = 0;
  let reads = 0;
  const daemon = fakeDaemon([]);
  const { subscribe } = serve(daemon, {
    agyRoot: root,
    sendLogs: join(root, "send"),
    debounceMs: 15,
    onAgyScan: () => {
      scans++;
    },
    onAgyRead: () => {
      reads++;
    },
  });

  const sub = subscribe(watchSwarmsSub, { source: "antigravity" });
  try {
    await waitFor(() => sub.events.length >= 1);
    expect(sub.events[0]?.swarms.map((s) => [s.title, s.posts])).toEqual([["list-watch", 1]]);
    expect(scans).toBe(1);
    expect(reads).toBe(1);

    await Bun.sleep(200);
    expect(scans).toBe(1);
    expect(reads).toBe(1);

    writeFileSync(
      join(dir, "board.jsonl"),
      [
        { seq: 1, agent: "coordinator", text: "hi", time: "2026-12-10 10:00:00" },
        { seq: 2, agent: "coordinator", text: "second post", time: "2026-12-10 10:01:00" },
      ]
        .map((l) => JSON.stringify(l))
        .join("\n") + "\n",
    );
    await waitFor(() => sub.events.at(-1)?.swarms[0]?.posts === 2);
    expect(scans).toBe(1);
  } finally {
    await sub.stop();
  }

  const readsAtStop = reads;
  writeFileSync(join(dir, "board.jsonl"), "");
  await Bun.sleep(120);
  expect(reads).toBe(readsAtStop);
});
