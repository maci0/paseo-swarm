import type { PluginServerContext } from "@getpaseo/plugin/server";
import { afterEach, expect, setSystemTime, test } from "bun:test";
import { mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import contribute, { type SwarmServerOptions, registerSwarmServer } from "../index.server";
import { PARENT_LABEL, buildPaseoSwarm } from "../server/paseo";
import { type PaseoApi, type StoredAgent, buildPaseoSwarmsFromAgents, createPaseoCache, runPaseoWatch, timelineCached } from "../server/paseo-watch";
import { fileRpc, getSwarmRpc, rawRpc, seenRpc, sendRpc, watchSwarmSub, watchSwarmsSub } from "../shared/swarm";
import { postMentions, transcriptAlerts } from "./agy-read";
import { clearRoots, handlerServer, pluginClientStub, pluginUiStub, reactNativeStub, trackedRoot, waitFor } from "./scratch";
import { activityFromTranscript, agyRawFiles, idleFromTranscript, inspectAgySwarm, parseAgySwarm } from "../server/agy";
import { channelBoard, controlOf, sees } from "../server/channels";
import { mergeTail } from "../server/timeline";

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
const makeRoot = () => trackedRoot(scratchRoots, "srv-");

afterEach(() => {
  setSystemTime();
  clearRoots(scratchRoots);
});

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
                ? Bun.sleep(20).then(() => { throw new Error("timeline subscribe unavailable"); })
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
  const { server: rawServer, handlers } = handlerServer();
  const server = rawServer as PluginServerContext;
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

// Serial: setSystemTime freezes the process clock across this test's awaits,
// so a concurrent sibling reading Date.now() for stuck/recency math (the agy
// watch tests under `bun test --concurrent`) decides on the frozen instant
// and times out. Proven: full-file --concurrent fails those two watches at
// their waitFor probes while each passes alone; this test is the only
// setSystemTime caller besides the afterEach restore.
test.serial("a re-polled Paseo swarm reuses its build but follows status and the stuck clock", async () => {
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

  agents[1] = { ...agents[1]!, status: "closed", updatedAt: new Date(T0 + 10 * MINUTE).toISOString() };
  expect((await get("paseo:root01"))?.members.find((m) => m.name === "codex-kid001")).toMatchObject({ state: "waiting", alert: null });
});

test("swarm.get.watch on Paseo pushes on agent_update, ignores unrelated agents, fires stuck timer, and releases on abort", async () => {
  const now = Date.now();
  const agents: FakeAgent[] = [
    { id: "root01", provider: "claude", model: null, title: "lead", status: "idle", labels: {}, updatedAt: new Date(now - 20).toISOString() },
    { id: "kid001", provider: "codex", model: null, title: "kid", status: "running", labels: { [PARENT_LABEL]: "root01" }, updatedAt: new Date(now - 20).toISOString() },
    { id: "other1", provider: "claude", model: null, title: "unrelated", status: "idle", labels: {}, updatedAt: new Date(now - 20).toISOString() },
  ];
  const daemon = fakeDaemon(agents);
  // Long enough for the first build to finish before kid001 counts as stuck, also on a loaded host.
  const { subscribe } = serve(daemon, { debounceMs: 15, stuckMs: 1500 });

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
    // Settling is signalled, not slept: the follow-up stuck/deadline probe below
    // (waitFor) proves the debounce window has passed, so a slow runner cannot
    // pass this negative on a window that has not run yet, and a regression
    // that rebuilds late is still caught by the post-probe re-assert.
    daemon.emitUpsert({ ...agents[2]!, status: "running", updatedAt: new Date().toISOString() });

    // No agent_update arrives; the single stuck deadline timer fires and marks kid001 stuck.
    // Reaching this timer proves the 15 ms debounce window above has elapsed.
    await waitFor(() => sub.events.at(-1)?.swarm?.members.find((m) => m.name === "codex-kid001")?.alert === "stuck", 10_000);
    // Post-probe re-assert: a late rebuild from the unrelated upsert would land
    // by now and fail here instead of passing on the short pre-probe window.
    expect(daemon.lists()).toBe(1);
    expect(daemon.reads()).toBe(readsBefore);
    // Exact, not >1: only the stuck push may follow the first event, so a
    // second push (e.g. a late rebuild re-emitting the stuck frame) refuses
    // here instead of passing on length alone. The every() below pins its
    // content; this pins its count.
    expect(sub.events.length, `events=${sub.events.length} alerts=${sub.events.map((e) => e.swarm?.members.find((m) => m.name === "codex-kid001")?.alert).join(",")}`).toBe(2);
    expect(sub.events.slice(1).every((e) => e.swarm?.members.find((m) => m.name === "codex-kid001")?.alert === "stuck")).toBe(true);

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

    // Idle window: zero extra daemon calls. No sleep proves a negative: the
    // running-child probe below is the settling signal (reaching it passes the
    // 15 ms debounce window), and the negatives are re-asserted after it, so a
    // late idle/irrelevant rebuild fails there instead of hiding behind a
    // fixed 200 ms wait on a slow runner.
    // Update that touches only fields swarms do not render (for example usage/metadata): zero reads, zero pushes
    // (reads are re-checked by the exact event count after the probe: a rebuild
    // from the irrelevant upsert would push a second event).
    daemon.emitUpsert({ ...agents[1]!, ...({ lastUsage: { inputTokens: 999 } } as object) });

    // Child starts running -> summary updates without re-listing all agents.
    // Reaching this event proves both windows above elapsed; the asserts after
    // it re-checks the two negatives: exactly one new event (the running child)
    // may follow the first, with no extra daemon list (the running rebuild's own
    // timeline read is expected, so reads are not re-asserted here).
    daemon.emitUpsert({ ...agents[1]!, status: "running", updatedAt: new Date().toISOString() });
    await waitFor(() => sub.events.at(-1)?.swarms[0]?.working === 1);
    expect(daemon.lists()).toBe(1);
    expect(sub.events).toHaveLength(2);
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
  expect(await awaitWatchOutcome(sub)).toBe("timeline unavailable");
  expect(daemon.activeAgentSubs()).toBe(0);
});

test("reopening the Paseo swarm list re-reads no unchanged timeline", async () => {
  const now = Date.now();
  const agents: FakeAgent[] = [
    { id: "root01", provider: "claude", model: null, title: "lead", status: "idle", labels: {}, updatedAt: new Date(now - 50).toISOString() },
    { id: "kid001", provider: "codex", model: null, title: "kid", status: "idle", labels: { [PARENT_LABEL]: "root01" }, updatedAt: new Date(now - 50).toISOString() },
    { id: "root02", provider: "claude", model: null, title: "other", status: "idle", labels: {}, updatedAt: new Date(now - 50).toISOString() },
    { id: "kid002", provider: "codex", model: null, title: "kid", status: "idle", labels: { [PARENT_LABEL]: "root02" }, updatedAt: new Date(now - 50).toISOString() },
  ];
  const daemon = fakeDaemon(agents);
  const { get, subscribe } = serve(daemon, { debounceMs: 15 });
  const open = async () => {
    const sub = subscribe(watchSwarmsSub, { source: "paseo" });
    await waitFor(() => sub.events.length >= 1);
    await sub.stop();
    return sub.events[0]?.swarms;
  };
  const first = await open();
  // A read of one swarm must not evict the list's timelines.
  await get("paseo:root01");
  const reads = daemon.reads();
  expect(await open()).toEqual(first);
  expect(daemon.reads()).toBe(reads);
  agents[1]!.updatedAt = new Date(now).toISOString();
  await open();
  // Only the changed swarm's two members are read again.
  expect(daemon.reads()).toBe(reads + 2);
});

test("a Paseo member with a pending permission needs you, whatever its attentionReason says", async () => {
  // As the daemon sends it: an unread earlier finish stays the attention reason while the request waits.
  const stamp = new Date().toISOString();
  const root = { id: "root01", provider: "claude", model: null, title: "lead", status: "idle", labels: {}, updatedAt: stamp };
  const kid = { id: "kid001", provider: "codex", model: null, title: "kid", status: "running", labels: { [PARENT_LABEL]: "root01" }, updatedAt: stamp, attentionReason: "finished" };
  const daemon = fakeDaemon([root, { ...kid, pendingPermissions: [{ id: "p1" }] } as FakeAgent]);
  const { subscribe } = serve(daemon, { debounceMs: 15 });
  const sub = subscribe(watchSwarmsSub, { source: "paseo" });
  try {
    await waitFor(() => sub.events.length >= 1);
    expect(sub.events[0]?.swarms[0]?.needsYou).toBe(1);
    // Answered, with no other field changed.
    daemon.emitUpsert({ ...kid, pendingPermissions: [] } as FakeAgent);
    await waitFor(() => sub.events.at(-1)?.swarms[0]?.needsYou === 0);
  } finally { await sub.stop(); }
});

test("cached timelines drop tool output but build the same swarm", async () => {
  const stamp = "2026-12-10T09:00:00Z";
  const agent = (id: string, status: string, parent?: string): StoredAgent => ({
    id, provider: "claude", model: null, title: id, status, labels: parent ? { [PARENT_LABEL]: parent } : {}, updatedAt: stamp, workspace: "p",
  });
  const agents = [agent("root01", "running"), agent("kid001", "idle", "root01")];
  const big = "x".repeat(10_000);
  const items: unknown[] = [
    { type: "user_message", text: "go", messageId: "m1" },
    { type: "reasoning", text: big },
    { type: "tool_call", callId: "c1", name: "Agent", status: "completed", detail: { type: "sub_agent", subAgentType: "scout", description: "look", log: "found it", actions: [1] } },
    { type: "tool_call", callId: "c2", name: "spawn_agent", status: "completed", detail: { type: "unknown", input: { agent: "worker", task: "dig" }, output: { result: "dug" } } },
    { type: "assistant_message", text: "done" },
    { type: "tool_call", callId: "c3", name: "Bash", status: "completed", detail: { type: "shell", command: "echo `hi`\n**now**", output: big } },
  ];
  const entries = items.map((item, i) => ({ item, timestamp: stamp, turnId: "t", seqStart: i + 1, seqEnd: i + 1 }));
  const paseo = {
    agents: { ref: () => ({ timeline: { refetch: async () => ({ epoch: "e", hasOlder: false, startCursor: null, entries }) } }) },
  } as unknown as PaseoApi;
  const cache = createPaseoCache();
  const now = Date.parse(stamp);
  const { swarms } = await buildPaseoSwarmsFromAgents(paseo, cache, agents, undefined, { now });
  expect(swarms[0]).toEqual(buildPaseoSwarm(agents[0]!, agents, new Map(agents.map((a) => [a.id, entries])), now));
  expect(swarms[0]?.members[0]?.activity).toBe("Run echo hi now");
  expect(JSON.stringify([...cache.timelines.values()])).not.toContain(big);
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
    await waitFor(() => (sub.events.at(-1)?.swarm?.posts ?? []).some((p) => p.text === "late task for kid001"));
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
  expect(await awaitWatchOutcome(sub)).toBe("timeline subscribe unavailable");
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
  expect(await awaitWatchOutcome(sub)).toContain("nextCursor");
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
    // Signal the debounce deterministically: a real upsert after the initial
    // event proves the 15 ms window ran before the failing read is attempted.
    daemon.emitUpsert({ ...agents[1]!, status: "running", updatedAt: new Date().toISOString() });
    await waitFor(() => sub.events.length >= 2);
    // Planted: new epoch, older claimed, no cursor to reach it -> backfill can never complete.
    daemon.setTimelinePage(() => ({ epoch: "x", hasOlder: true, startCursor: null, entries: [{ item: { type: "user_message", text: "only tail" }, timestamp: "2026-12-10T09:00:00Z", seqStart: 2, seqEnd: 2 }] }));
    daemon.emitUpsert({ ...agents[1]!, status: "idle", updatedAt: new Date().toISOString() });
    expect(await awaitWatchOutcome(sub)).toContain("backfill incomplete");
  } finally { await sub.stop(); }
  expect(daemon.activeAgentSubs()).toBe(0);
});

test("paseo build prunes timelines of roots that left the agent list, and reuses unchanged builds", async () => {
  const now = Date.parse("2026-12-10T10:00:00Z");
  const mk = (id: string, parent?: string): StoredAgent => ({
    id,
    provider: "claude",
    model: null,
    title: id,
    status: "idle",
    labels: parent ? { [PARENT_LABEL]: parent } : {},
    archivedAt: null,
    lastError: undefined,
    updatedAt: new Date(now - 1000).toISOString(),
    workspace: "p",
  });
  let reads = 0;
  const paseo = {
    agents: {
      ref: (id: string) => ({
        timeline: {
          refetch: async () => {
            reads++;
            return {
              epoch: "e",
              hasOlder: false,
              startCursor: null,
              entries: [
                { item: { type: "user_message", text: `hi ${id}` }, timestamp: "2026-12-10T09:00:00Z", seqStart: 1, seqEnd: 1 },
              ],
            };
          },
        },
      }),
    },
  } as unknown as PaseoApi;
  const cache = createPaseoCache();
  const groupA = [mk("rootA1"), mk("kidA01", "rootA1")];
  const groupB = [mk("rootB1"), mk("kidB01", "rootB1")];

  const first = await buildPaseoSwarmsFromAgents(paseo, cache, groupA, undefined, { now });
  expect(first.swarms.map((s) => s.id)).toEqual(["paseo:rootA1"]);
  expect(cache.timelines.has("kidA01")).toBe(true);
  const readsAfterFirst = reads;

  // Unchanged projected records rebuild to the identical swarm object with zero timeline reads.
  const again = await buildPaseoSwarmsFromAgents(paseo, cache, groupA, undefined, { now });
  expect(again.swarms[0]).toBe(first.swarms[0]);
  expect(reads).toBe(readsAfterFirst);

  // Root A disappears from the list: its built entry and timelines must not linger unbounded.
  await buildPaseoSwarmsFromAgents(paseo, cache, groupB, undefined, { now });
  expect(cache.built.has("rootA1")).toBe(false);
  expect(cache.timelines.has("rootA1")).toBe(false);
  expect(cache.timelines.has("kidA01")).toBe(false);
  expect(cache.timelines.has("kidB01")).toBe(true);
});

test("buildPaseoSwarmsFromAgents: non-finite/negative stuckMs and now fall back instead of corrupting stuck/recency math", async () => {
  const now = Date.parse("2026-12-10T10:00:00Z");
  const mk = (id: string, parent?: string, updatedMs = now - 1000): StoredAgent => ({
    id,
    provider: "claude",
    model: null,
    title: id,
    status: parent ? "running" : "idle",
    labels: parent ? { [PARENT_LABEL]: parent } : {},
    archivedAt: null,
    lastError: undefined,
    updatedAt: new Date(updatedMs).toISOString(),
    workspace: "p",
  });
  const paseo = {
    agents: {
      ref: (id: string) => ({
        timeline: {
          refetch: async () => ({
            epoch: "e",
            hasOlder: false,
            startCursor: null,
            entries: [{ item: { type: "user_message", text: `hi ${id}` }, timestamp: "2026-12-10T09:00:00Z", seqStart: 1, seqEnd: 1 }],
          }),
        },
      }),
    },
  } as unknown as PaseoApi;
  const fresh = [mk("root01"), mk("kid001", "root01")];
  // -1/NaN would mark a 1s-old agent stuck (or never stuck); Infinity would never fire. All fall back to the 10m default.
  for (const stuckMs of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
    const r = await buildPaseoSwarmsFromAgents(paseo, createPaseoCache(), fresh, undefined, { now, stuckMs });
    expect(r.swarms[0]?.members.find((m) => m.name.includes("kid001"))?.alert).toBeNull();
  }
  const stale = [mk("root01"), mk("kid001", "root01", now - 11 * MINUTE)];
  const rStale = await buildPaseoSwarmsFromAgents(paseo, createPaseoCache(), stale, undefined, { now, stuckMs: Number.NaN });
  expect(rStale.swarms[0]?.members.find((m) => m.name.includes("kid001"))?.alert).toBe("stuck");
  // NaN now: recency cutoff is NaN pre-fix, dropping a just-updated lone root from watchedAgents.
  const lone = [mk("root01", undefined, Date.now())];
  const rNow = await buildPaseoSwarmsFromAgents(paseo, createPaseoCache(), lone, undefined, { now: Number.NaN });
  expect(rNow.watchedAgents.map((a) => a.id)).toEqual(["root01"]);
});

// Serial: the global setTimeout capture below spans an await, so a
// concurrent sibling's own timers would land in `delays` (proven:
// --concurrent polluted the verdict with a sibling's 1 ms arm).
test.serial("runPaseoWatch: oversized/NaN durations emit once and stop quietly on abort", async () => {
  const now = Date.now();
  const entry = (a: object) => ({ agent: a, project: { projectName: "p" } });
  const root = { id: "root01", provider: "claude", model: null, title: "lead", status: "idle", labels: {}, updatedAt: new Date(now).toISOString(), archivedAt: null, attentionReason: null };
  const kid = { id: "kid001", provider: "codex", model: null, title: "kid", status: "running", labels: { [PARENT_LABEL]: "root01" }, updatedAt: new Date(now).toISOString(), archivedAt: null, attentionReason: null };
  const paseo = {
    agents: {
      list: async (opts?: { subscribe?: object }) => {
        const base = { entries: [entry(root), entry(kid)], pageInfo: { hasMore: false, nextCursor: null } };
        if (!opts?.subscribe) return base;
        return { ...base, subscription: { subscriptionId: "sub-1", subscribe: () => () => {}, release: async () => {} } };
      },
      ref: (id: string) => ({ timeline: { refetch: async () => timelinePage([timelineEntry(`hi ${id}`, 1)]) } }),
    },
  } as never;
  // Capture the timer delays handed to setTimeout instead of judging by a
  // fixed 200 ms wall sleep: under load that sleep can expire before a
  // 1 ms-clamped (NaN) debounce rebuild fires, passing the regression, and
  // a healthy deadline armed at the 600 s fallback is judged by scheduling
  // rather than by the normalized value. Capturing decides load-independently
  // (same pattern as tests/replay.test.ts backoff capture): NaN debounce
  // falls back to 50 ms via spanMs but no update arrives to arm it here, so
  // the deciding arm is the stuck deadline — kid updated at `now` under the
  // 2**40 (unarmable) stuckMs must fall back to 600_000+50 padded, never to
  // a 1 ms wrap (2**40 exceeds int32) or a MAX_TIMER_MS park.
  const realSetTimeout = globalThis.setTimeout;
  const delays: unknown[] = [];
  globalThis.setTimeout = ((fn: unknown, delay?: unknown, ...args: unknown[]) => {
    delays.push(delay);
    return realSetTimeout(fn as never, 3_600_000, ...(args as never[]));
  }) as typeof setTimeout;
  const ac = new AbortController();
  const outputs: unknown[] = [];
  let done: Promise<void>;
  try {
    done = runPaseoWatch(paseo, createPaseoCache(), ac.signal, (swarms) => swarms, (o) => outputs.push(o), { debounceMs: Number.NaN, stuckMs: 2 ** 40 });
    // Poll on the observed output (waitFor's monotonic deadline), not a fixed
    // 500-microtask budget and not a wall sleep: the initial rebuild emits
    // without any timer firing, but its awaits can need macrotask turns a
    // turn-counted budget expires before — failing a healthy build on
    // scheduling alone. Here the captured delay is the verdict, and a 1 ms
    // regression would land in `delays` before waitFor could hide it.
    await waitFor(() => outputs.length >= 1, 2000, "runPaseoWatch initial emit", 1);
    expect(outputs).toHaveLength(1);
    expect(delays.length, `delays=${JSON.stringify(delays)}`).toBeGreaterThanOrEqual(1);
    expect(delays.every((d) => d !== 1 && d !== 0), `delays=${JSON.stringify(delays)}`).toBe(true);
    expect(delays.some((d) => typeof d === "number" && d >= 599_000 && d <= 600_100), `delays=${JSON.stringify(delays)}`).toBe(true);
  } finally {
    ac.abort();
    globalThis.setTimeout = realSetTimeout;
  }
  await done!;
  expect(outputs).toHaveLength(1);
});

// Serial: the shared module-level scratchRoots afterEach sweep (clearRoots)
// splices every root this file created, so a concurrent sibling finishing
// deletes this watch's live root mid-poll (proven under --concurrent: both
// agy watch tests time out at their edit probes while passing alone).
test.serial("swarm.get.watch on agy pushes file edits and does zero reads when unchanged", async () => {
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

    // No fixed 200 ms negative: on a stalled runner that sleep can expire
    // before a >3x-slowed periodic re-read fires, passing the regression.
    // The file-edit probe below is the settling signal (its event proves the
    // idle window elapsed); the count is re-asserted after it, so a late
    // idle re-read (3+ reads) fails there instead of hiding behind the sleep.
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
    // Exactly one read for the edit: a late idle-window re-read would push this to 3.
    expect(reads).toBe(2);
    expect(sub.events.length).toBe(2);
  } finally {
    await sub.stop();
  }

  const readsAtStop = reads;
  writeFileSync(join(dir, "board.jsonl"), "");
  // sub.stop() above already aborted and awaited the handler to settling, and
  // the stopped watch clears its debounce/deadline timers synchronously, so
  // no refresh can still be in flight when this assert runs. The old fixed
  // 120 ms sleep judged by wall time instead: on a stalled runner a late read
  // landed after the sleep, passing a stopped-watch regression it could not
  // see. Await the drain and decide on the count, not on the clock.
  await sub.done;
  expect(reads).toBe(readsAtStop);
});

// Serial: same shared-scratchRoots afterEach sweep as the swarm.get twin.
test.serial("swarm.list.watch on agy scans once, pushes file edits, and does zero reads when unchanged", async () => {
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

    // Same fail-closed rule as the swarm.get.watch twin: no fixed sleep; the
    // probe below settles the idle window and the counts are re-asserted.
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
    expect(reads).toBe(2); // exactly one read for the edit, as in the swarm.get twin
    expect(sub.events.length).toBe(2);
  } finally {
    await sub.stop();
  }

  const readsAtStop = reads;
  writeFileSync(join(dir, "board.jsonl"), "");
  // Same settling rule as the swarm.get twin: the handler was aborted and
  // awaited by sub.stop(), so any late read has already landed; deciding on
  // the count after drain, not on a fixed wall sleep a stalled runner beats.
  await sub.done;
  expect(reads).toBe(readsAtStop);
});

/**
 * Awaits a watch's terminal outcome, refusing rather than guessing when the
 * watch stays open: the old Promise.race against a 1s sleep returned the
 * sentinel "still open", which toBe/toContain then failed on only as an
 * opaque mismatch, and on a slow runner a healthy-but-late outcome raced
 * the sleep the same way. Race in bounded 100ms slices up to 5s total and
 * throw an explicit timeout: "still open" is inconclusive, never a pass,
 * never mistaken for another error's text.
 */
async function awaitWatchOutcome(sub: { outcome: () => Promise<string> }): Promise<string> {
  const outcome = sub.outcome();
  // Monotonic deadline (performance.now), as in scratch.ts waitFor: a backwards
  // wall-clock step would recede a Date.now() deadline and hang a hung watch.
  const deadline = performance.now() + 5000;
  for (;;) {
    const winner = await Promise.race([outcome.then((v) => ({ v })), Bun.sleep(100).then(() => null)]);
    if (winner !== null) return winner.v;
    if (performance.now() > deadline) throw new Error("watch outcome inconclusive: still open after 5s");
  }
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const timelineEntry = (text: string, seq: number) => ({
  item: { type: "user_message", text },
  timestamp: "2026-12-10T09:00:00Z",
  seqStart: seq,
  seqEnd: seq,
});
const timelinePage = (entries: ReturnType<typeof timelineEntry>[]) => ({ epoch: "e", hasOlder: false, startCursor: null, entries });

test("timelineCached: a late-settling stale fetch must not overwrite a newer cached timeline", async () => {
  const cache = createPaseoCache();
  const stale = deferred<ReturnType<typeof timelinePage>>();
  let calls = 0;
  const paseo = {
    agents: {
      ref: () => ({
        timeline: {
          refetch: async () => {
            calls++;
            if (calls === 1) return stale.promise;
            return timelinePage([timelineEntry("NEW", 2)]);
          },
        },
      }),
    },
  } as never;

  const older = timelineCached(paseo, cache, { id: "a1", updatedAt: "v1" }, true);
  const newer = timelineCached(paseo, cache, { id: "a1", updatedAt: "v2" }, true);
  expect((await newer).entries).toEqual([timelineEntry("NEW", 2)]);
  stale.resolve(timelinePage([timelineEntry("OLD", 1)]));
  expect((await older).entries).toEqual([timelineEntry("OLD", 1)]);
  expect(cache.timelines.get("a1")?.updatedAt).toBe("v2");
  expect(cache.timelines.get("a1")?.entries).toEqual([timelineEntry("NEW", 2)]);
  expect((await timelineCached(paseo, cache, { id: "a1", updatedAt: "v2" })).entries).toEqual([timelineEntry("NEW", 2)]);
  expect(calls).toBe(2);
});

test("timelineCached: concurrent reads for the same agent share one in-flight fetch", async () => {
  const cache = createPaseoCache();
  const gate = deferred<ReturnType<typeof timelinePage>>();
  let calls = 0;
  const paseo = {
    agents: {
      ref: () => ({
        timeline: {
          refetch: async () => {
            calls++;
            return gate.promise;
          },
        },
      }),
    },
  } as never;

  const first = timelineCached(paseo, cache, { id: "a1", updatedAt: "v1" });
  const second = timelineCached(paseo, cache, { id: "a1", updatedAt: "v1" });
  gate.resolve(timelinePage([timelineEntry("only fetch", 1)]));
  expect((await first).entries).toEqual([timelineEntry("only fetch", 1)]);
  expect((await second).entries).toEqual([timelineEntry("only fetch", 1)]);
  expect(calls).toBe(1);
});

// Mixed-target lane of the same sharing: a concurrent caller for a NEWER
// updatedAt must not join the older in-flight fetch (it would receive the
// older fetch's bytes for a version it never asked for). The force=true pair
// above cannot catch a dropped updatedAt check — force bypasses the join
// either way — and the same-version share above cannot either, so pin the
// non-force mixed form against the serial bytes directly: both fetches start
// before either settles, each caller gets its own version's entries exactly,
// and the late older settle must not overwrite the newer cache.
test("timelineCached: concurrent read for a newer updatedAt does not join the older in-flight fetch", async () => {
  const cache = createPaseoCache();
  const gate = deferred<ReturnType<typeof timelinePage>>();
  let calls = 0;
  const paseo = {
    agents: {
      ref: () => ({
        timeline: {
          refetch: async () => {
            calls++;
            if (calls === 1) return gate.promise;
            return timelinePage([timelineEntry("NEW", 2)]);
          },
        },
      }),
    },
  } as never;

  const older = timelineCached(paseo, cache, { id: "a1", updatedAt: "v1" });
  const newer = timelineCached(paseo, cache, { id: "a1", updatedAt: "v2" });
  // Both fetches are in flight before the gated older one settles: a join
  // would leave calls at 1 here and hand the v2 caller the v1 bytes.
  expect(calls).toBe(2);
  expect((await newer).entries).toEqual([timelineEntry("NEW", 2)]);
  gate.resolve(timelinePage([timelineEntry("OLD", 1)]));
  expect((await older).entries).toEqual([timelineEntry("OLD", 1)]);
  expect(cache.timelines.get("a1")?.updatedAt).toBe("v2");
  expect(cache.timelines.get("a1")?.entries).toEqual([timelineEntry("NEW", 2)]);
  expect(calls).toBe(2);
});

test("buildPaseoSwarmsFromAgents: a late-settling stale build must not overwrite a newer cached swarm", async () => {
  const now = Date.now();
  const mkAgent = (id: string, title: string, labels: Record<string, string> = {}) => ({
    id,
    provider: "claude",
    model: null,
    title,
    status: "idle",
    labels,
    archivedAt: null,
    lastError: undefined,
    updatedAt: new Date(now).toISOString(),
    workspace: "p",
  });
  const cache = createPaseoCache();
  const stale = deferred<ReturnType<typeof timelinePage>>();
  let calls = 0;
  const paseo = {
    agents: {
      ref: () => ({
        timeline: {
          refetch: async () => {
            calls++;
            if (calls === 1) return stale.promise;
            return timelinePage([timelineEntry("posts", 1)]);
          },
        },
      }),
    },
  } as never;

  const oldAgents = [mkAgent("root01", "OLD-title"), mkAgent("kid001", "kid", { [PARENT_LABEL]: "root01" })];
  const newAgents = [mkAgent("root01", "NEW-title"), mkAgent("kid001", "kid", { [PARENT_LABEL]: "root01" })];
  for (const a of oldAgents) a.updatedAt = new Date(now - 1000).toISOString();
  for (const a of newAgents) a.updatedAt = new Date(now).toISOString();
  const oldBuild = buildPaseoSwarmsFromAgents(paseo, cache, oldAgents as never, undefined, { now });
  // Observed entry into the held fetch, not a sleep(0): a loaded runner can
  // outrun one macrotask before the old build reaches its first refetch, and
  // the newer build would then win the race the test claims to stage.
  await waitFor(() => calls >= 1, 5_000, "stale build to enter its held timeline fetch", 1);
  const newResult = await buildPaseoSwarmsFromAgents(paseo, cache, newAgents as never, undefined, { now });
  expect(newResult.swarms[0]?.title).toBe("NEW-title");
  stale.resolve(timelinePage([timelineEntry("posts", 1)]));
  const oldResult = await oldBuild;
  expect(oldResult.swarms[0]?.title).toBe("OLD-title");
  expect(cache.built.get("root01")?.swarm.title).toBe("NEW-title");
  const callsBefore = calls;
  const again = await buildPaseoSwarmsFromAgents(paseo, cache, newAgents as never, undefined, { now });
  expect(again.swarms[0]?.title).toBe("NEW-title");
  expect(again.swarms[0]).toBe(newResult.swarms[0]);
  expect(calls).toBe(callsBefore);
});

// Two processes advancing different cursors on one seen.json: without cross-process
// exclusion both merge the same snapshot and the later rename drops the earlier
// advance (reproduced 5/5 runs pre-fix). Each worker import is a fresh process, so
// only the on-disk lock can serialize them.
// Serial: the workers run from this test's scratch root, which the shared
// afterEach sweep deletes on any concurrent sibling's completion (proven
// under --concurrent: worker exits "Module not found" for its own script).
test.serial("seen cursors from two processes on one file never lose an advance", async () => {
  const dir = makeRoot();
  const path = join(dir, "seen.json");
  const seenModule = `${import.meta.dir}/../server/seen.ts`;
  const worker = join(dir, "mark-worker.ts");
  writeFileSync(
    worker,
    [
      `import { seenStore } from ${JSON.stringify(seenModule)};`,
      "const [path, id, n] = [process.argv[2], process.argv[3], Number(process.argv[4])];",
      "const s = seenStore(path);",
      "for (let i = 1; i <= n; i++) s.mark(id, i);",
    ].join("\n"),
  );
  const run = async (id: string) => {
    const proc = Bun.spawn(["bun", "run", worker, path, id, "300"], { stdout: "pipe", stderr: "pipe" });
    const code = await proc.exited;
    if (code !== 0) throw new Error(`mark worker ${id} exited ${code}: ${await new Response(proc.stderr).text()}`);
  };
  await Promise.all([run("agy:a"), run("agy:b")]);
  expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ "agy:a": 300, "agy:b": 300 });
});

test("runPaseoWatch: aborting mid-pagination applies no partial snapshot and releases the subscription", async () => {
  const now = Date.now();
  const root = { id: "root01", provider: "claude", model: null, title: "lead", status: "idle", labels: {}, updatedAt: new Date(now).toISOString(), archivedAt: null, attentionReason: null };
  const kid = { id: "kid001", provider: "codex", model: null, title: "kid", status: "idle", labels: { [PARENT_LABEL]: "root01" }, updatedAt: new Date(now).toISOString(), archivedAt: null, attentionReason: null };
  const gate = deferred<unknown>();
  let lists = 0;
  let released = false;
  const paseo = {
    agents: {
      list: async (opts?: { subscribe?: object; page?: { cursor?: string } }) => {
        lists++;
        if (opts?.page?.cursor === "c1") {
          await gate.promise;
          return { entries: [{ agent: kid, project: { projectName: "p" } }], pageInfo: { hasMore: false, nextCursor: null } };
        }
        const base = { entries: [{ agent: root, project: { projectName: "p" } }], pageInfo: { hasMore: true, nextCursor: "c1" } };
        if (!opts?.subscribe) return base;
        return {
          ...base,
          subscription: {
            subscriptionId: "sub-1",
            subscribe: () => () => {},
            release: async () => {
              released = true;
            },
          },
        };
      },
      ref: () => ({ timeline: { refetch: async () => timelinePage([timelineEntry("hi", 1)]) } }),
    },
  } as never;

  const ac = new AbortController();
  const outputs: unknown[] = [];
  const done = runPaseoWatch(paseo, createPaseoCache(), ac.signal, (swarms) => swarms, (o) => outputs.push(o), { debounceMs: 5 });
  await waitFor(() => lists >= 2);
  ac.abort();
  gate.resolve(undefined);
  await done;
  expect(released).toBe(true);
  expect(outputs).toEqual([]);
});

// swarm.send is the only write path from the board: it must route the exact
// text to the root agent (`paseo:` prefix stripped) and return the literal
// ok, and an agy id must refuse through sendToAgy rather than reaching the
// Paseo ref. Pinning the ref'd id + text catches a swapped dispatch that a
// mock-returning-mock test would wave through.
// Serial: makeRoot's shared scratchRoots + afterEach clearRoots sweep —
// a concurrent sibling finishing deletes this test's live roots mid-await
// (proven for the agy-watch twins above; masked here only because these
// handlers never re-read the root after the awaits).
test.serial("swarm.send routes text to the paseo root agent ref and returns ok", async () => {
  const { server: rawServer, handlers } = handlerServer();
  const server = rawServer as PluginServerContext;
  registerSwarmServer(server, { agyRoot: makeRoot(), sendLogs: join(makeRoot(), "send") });
  const fn = handlers.get(sendRpc.name);
  if (!fn) throw new Error("swarm.send not registered");
  const sent: [string, string][] = [];
  const paseo = { agents: { ref: (id: string) => ({ send: async (text: string) => { sent.push([id, text]); } }) } };
  expect(await fn({ id: "paseo:root01", text: "hello root" }, { paseo })).toEqual({ ok: true });
  expect(sent).toEqual([["root01", "hello root"]]);
  await expect(fn({ id: "agy:antigravity:whatever", text: "hi" }, { paseo })).rejects.toThrow("Only Antigravity CLI");
  await expect(fn({ id: "foo:bar", text: "hi" }, { paseo })).rejects.toThrow("Swarm not found.");
  expect(sent).toEqual([["root01", "hello root"]]);
});

// swarm.raw is the Raw tab's only backend: agy ids delegate to agyRawFiles (the brain
// files, in order), paseo ids return the built swarm as compact swarm.json, and an
// unknown paseo root refuses instead of serving an empty file list. Pin all three
// branches: returning {files: []} for a missing paseo swarm read as "no files" in
// the tab, and a truncated compact print or swapped name would pass a name-only check.
// Serial: same shared-scratchRoots sweep as swarm.send above — this test
// writes brain files under its root only after two awaits, so a sibling's
// afterEach deleting the root there passed only via mkdirSync(recursive).
test.serial("swarm.raw serves agy brain files, paseo swarm.json, and refuses an unknown paseo root", async () => {
  const { server: rawServer, handlers } = handlerServer();
  const server = rawServer as PluginServerContext;
  const root = makeRoot();
  registerSwarmServer(server, { agyRoot: root });
  const fn = handlers.get(rawRpc.name);
  if (!fn) throw new Error("swarm.raw not registered");
  const daemon = fakeDaemon([
    { id: "root01", provider: "claude", model: null, title: "lead", status: "idle", labels: {}, updatedAt: new Date().toISOString() },
    { id: "kid001", provider: "codex", model: null, title: "kid", status: "idle", labels: { [PARENT_LABEL]: "root01" }, updatedAt: new Date().toISOString() },
  ]);
  const paseoRaw = (await fn({ id: "paseo:root01" }, { paseo: daemon.paseo })) as { files: { name: string; text: string; truncated: boolean }[] };
  expect(paseoRaw.files).toHaveLength(1);
  expect(paseoRaw.files[0]?.name).toBe("swarm.json");
  expect(paseoRaw.files[0]?.truncated).toBe(false);
  const parsed = JSON.parse(paseoRaw.files[0]!.text) as { id?: unknown; coordinator?: unknown; posts?: { text?: unknown }[] };
  expect(parsed.id).toBe("paseo:root01");
  expect(parsed.coordinator).toBe("claude-root01");
  expect(parsed.posts?.[0]?.text).toBe("task for root01");
  expect(paseoRaw.files[0]!.text).toContain("\"id\":\"paseo:root01\"");
  await expect(fn({ id: "paseo:missing" }, { paseo: daemon.paseo })).rejects.toThrow("Swarm not found.");
  const conv = "99999999-9999-4999-8999-999999999999";
  const dir = join(root, "antigravity-cli", "brain", conv, ".system_generated", "swarm");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "members.json"), "{\"members\":{\"coordinator\":{\"conversation_id\":\"" + conv + "\",\"role\":\"Coordinator\"}}}");
  writeFileSync(join(dir, "board.jsonl"), "{\"seq\":1,\"agent\":\"coordinator\",\"text\":\"hi\"}\n");
  writeFileSync(join(dir, "view.json"), "{\"view\":1}");
  const agyRaw = (await fn({ id: "agy:antigravity-cli:" + conv }, { paseo: daemon.paseo })) as { files: { name: string; text: string; truncated: boolean }[] };
  expect(agyRaw.files.map((f) => f.name)).toEqual(["members.json", "board.jsonl", "view.json"]);
  expect(agyRaw.files.map((f) => f.truncated)).toEqual([false, false, false]);
  expect(agyRaw.files.at(-1)).toMatchObject({ name: "view.json", text: "{\"view\":1}" });
});

// Proof for boundedSwarmJson (index.server.ts): the paseo swarm.json was the one raw path
// with no byte bound — a long-lived swarm's posts stringify unbounded, pretty-printed. The
// compact print now caps at the agy RAW_MAX_BYTES budget (256 KiB): over it the tail (newest
// posts) survives, `truncated` is honest, and the payload stays in budget.
test("swarm.raw bounds an oversized paseo swarm.json to its tail and marks it truncated", async () => {
  const { server: rawServer, handlers } = handlerServer();
  const server = rawServer as PluginServerContext;
  registerSwarmServer(server, {});
  const fn = handlers.get(rawRpc.name);
  if (!fn) throw new Error("swarm.raw not registered");
  const daemon = fakeDaemon([
    { id: "root01", provider: "claude", model: null, title: "lead", status: "idle", labels: {}, updatedAt: new Date().toISOString() },
    { id: "kid001", provider: "codex", model: null, title: "kid", status: "idle", labels: { [PARENT_LABEL]: "root01" }, updatedAt: new Date().toISOString() },
  ]);
  daemon.setTimelineText("x".repeat(300 * 1024));
  const big = (await fn({ id: "paseo:root01" }, { paseo: daemon.paseo })) as { files: { name: string; text: string; truncated: boolean }[] };
  expect(big.files).toHaveLength(1);
  expect(big.files[0]?.name).toBe("swarm.json");
  expect(big.files[0]?.truncated).toBe(true);
  expect(big.files[0]!.text.length).toBe(256 * 1024);
  // Tail kept: the newest post ends the build, so the payload still ends with the closing brace.
  expect(big.files[0]!.text.endsWith("}")).toBe(true);
  expect(big.files[0]!.text).toContain("x".repeat(1024));
});

// swarm.file's prefix gate: a paseo id must refuse before any filesystem read.
// Without this pin, dropping the startsWith check would leak brain files.
// Serial: same shared-scratchRoots sweep as swarm.send above.
test.serial("swarm.file refuses non-agy ids before reading any file", async () => {
  const { server: rawServer, handlers } = handlerServer();
  const server = rawServer as PluginServerContext;
  const root = makeRoot();
  registerSwarmServer(server, { agyRoot: root });
  const fn = handlers.get(fileRpc.name);
  if (!fn) throw new Error("swarm.file not registered");
  await expect(fn({ id: "paseo:root01", path: join(root, "secret.txt") }, { paseo: {} })).rejects.toThrow(
    "Only Antigravity narrator views link files.",
  );
  await expect(fn({ id: "agy:antigravity:missing", path: join(root, "secret.txt") }, { paseo: {} })).rejects.toThrow(
    "Could not show that file: it or the narrator's view cannot be read, or the view no longer links to it.",
  );
});

// Concurrent-writer race on the file-action allow-list: brainFile resolves the
// listed path, then a writer swaps that name to a symlink escaping brain/ before
// the read opens it. The verified read must refuse (or read the verified inode),
// never return the swapped-in secret.
// Serial: makeRoot's shared scratchRoots + afterEach clearRoots sweep — a
// concurrent sibling finishing at its await would delete this root mid-test
// (proven with a two-test --concurrent repro against trackedRoot/clearRoots).
test.serial("agyViewFile refuses a path swapped to an out-of-brain symlink during the read", async () => {
  const { agyViewFile } = await import("../server/agy");
  const { symlinkSync, rmSync, renameSync } = await import("node:fs");
  const root = makeRoot();
  const brain = join(root, "antigravity", "brain");
  const conv = "22222222-2222-4222-8222-222222222222";
  const dir = join(brain, conv, ".system_generated", "swarm");
  mkdirSync(dir, { recursive: true });
  const notes = join(brain, conv, "notes.md");
  writeFileSync(notes, "ALLOWED");
  writeFileSync(join(root, "secret.txt"), "SECRET");
  writeFileSync(join(dir, "members.json"), JSON.stringify({ members: { coordinator: { role: "coordinator" }, narrator: { role: "narrator" } } }));
  writeFileSync(join(dir, "board.jsonl"), JSON.stringify({ seq: 1, agent: "coordinator", text: "go" }));
  writeFileSync(
    join(dir, "view.json"),
    JSON.stringify({ attention: [{ id: "a", kind: "review", refs: [{ seq: 1 }], actions: [{ type: "file", target: notes, label: "" }] }] }),
  );
  const id = `agy:antigravity:${conv}`;
  expect(agyViewFile(id, notes, root)).toEqual({ name: "notes.md", text: "ALLOWED", truncated: false });
  // Swap the verified name out from under the reader, then re-list the swapped name.
  const staging = join(brain, conv, ".swap-staging");
  symlinkSync(join(root, "secret.txt"), staging);
  renameSync(staging, notes);
  let leaked = false;
  try {
    leaked = agyViewFile(id, notes, root).text === "SECRET";
  } catch {
    leaked = false;
  }
  expect(leaked).toBe(false);
  rmSync(staging, { force: true });
});

// Optimization proof: the Raw tab parses members.json once for both the chip and
// the narrator lookup. When the roster exceeds the 256 KiB tail cap, that tail text alone
// fails to parse and the narrator is missed, dropping a view.json that lives only in the
// narrator's swarm_view dir. Pin the oversized case against the small-roster reference so a
// tail-only parse cannot regress it silently; the chip still shows the tail, flagged truncated.
test("agyRawFiles: an oversized roster still finds the narrator-only view.json", () => {
  const root = makeRoot();
  const conv = "77777777-7777-4777-8777-777777777777";
  const narrator = "88888888-8888-4888-8888-888888888888";
  const brain = join(root, "antigravity-cli", "brain");
  const dir = join(brain, conv, ".system_generated", "swarm");
  mkdirSync(join(brain, narrator, "swarm_view"), { recursive: true });
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(brain, narrator, "swarm_view", "view.json"), '{"view":1}');
  writeFileSync(join(dir, "board.jsonl"), '{"seq":1}\n');
  const roster = (filler: string) =>
    JSON.stringify({
      members: {
        coordinator: { conversation_id: conv, role: "Coordinator", filler },
        narrator: { conversation_id: narrator, role: "narrator" },
      },
    });
  writeFileSync(join(dir, "members.json"), roster(""));
  expect(agyRawFiles(`agy:antigravity-cli:${conv}`, root).map((f) => f.name)).toEqual(["members.json", "board.jsonl", "view.json"]);
  // 300 KiB roster: past the 256 KiB tail cap, under the 1 MiB whole-read cap inspect parses.
  writeFileSync(join(dir, "members.json"), roster("x".repeat(300 * 1024)));
  const files = agyRawFiles(`agy:antigravity-cli:${conv}`, root);
  expect(files.map((f) => f.name)).toEqual(["members.json", "board.jsonl", "view.json"]);
  expect(files[0]?.truncated).toBe(true);
  expect(files.at(-1)).toMatchObject({ name: "view.json", text: '{"view":1}', truncated: false });
});


// A non-finite `now` (bad clock/test injection) must not corrupt stuck/alert math:
// NaN made `age` NaN (never stuck, no deadline armed), +Infinity flagged a just-touched
// member stuck at once, -Infinity armed a deadline at mtime+span (unarmable) forever.
test("inspectAgySwarm: non-finite now falls back to the wall clock instead of corrupting stuck math", () => {
  const root = makeRoot();
  const conv = "11111111-1111-4111-8111-111111111111";
  const dir = join(root, conv, ".system_generated", "swarm");
  const logs = join(root, conv, ".system_generated", "logs");
  mkdirSync(logs, { recursive: true });
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "members.json"), JSON.stringify({ members: { coordinator: { conversation_id: conv, role: "Coordinator" } } }));
  writeFileSync(join(dir, "board.jsonl"), `${JSON.stringify({ seq: 1, agent: "coordinator", text: "hi" })}\n`);
  writeFileSync(
    join(logs, "transcript.jsonl"),
    `${JSON.stringify({ type: "PLANNER_RESPONSE", tool_calls: [{ name: "read_file", args: { Path: "/x" } }] })}\n`,
  );
  const loc = { id: `agy:antigravity-cli:${conv}`, dir, brain: root };
  // Pin the fallback deadline exactly instead of judging it by wall-clock
  // bracketing: a `before = Date.now()` captured under load can land
  // arbitrarily late, so `before < deadline <= before + 600_050` passes any
  // garbage deadline inside the window and fails the correct one on a stalled
  // runner. Set the transcript mtime to a fixed epoch the fixture controls and
  // judge against the derived deadline (`mtime + stuckMs + DEADLINE_PAD_MS`):
  // the fallback only substitutes the clock (saneNow -> Date.now()), never the
  // deadline math, so a finite `now` at the same instant must agree exactly.
  // mtime just behind the live fallback clock (a few seconds, so the member is
  // working, not stuck, under either clock): the deadline is then mtime-derived
  // and exact, while a far-past fixed epoch would read stuck on the wall clock.
  const FIXED_MTIME = Date.now() - 5_000;
  utimesSync(join(logs, "transcript.jsonl"), new Date(FIXED_MTIME), new Date(FIXED_MTIME));
  const EXPECTED_DEADLINE = FIXED_MTIME + 600_000 + 50; // mtime + stuckMs + pad (settle branch not taken: no tool error)
  for (const badNow of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    const out = inspectAgySwarm(loc, badNow, { stuckMs: 600_000, settleMs: 60_000 });
    expect(out.swarm?.members[0]?.alert).toBeNull();
    expect(out.nextDeadlineMs).toBe(EXPECTED_DEADLINE);
  }
  // Control: the same fixture at a finite `now` on the fallback clock reads the
  // identical deadline, so the pin cannot manufacture its own verdict.
  const wall = inspectAgySwarm(loc, Date.now(), { stuckMs: 600_000, settleMs: 60_000 });
  expect(wall.nextDeadlineMs).toBe(EXPECTED_DEADLINE);
  // Merely finite but not safe-integer epoch ms passed the old isFinite guard: 1e308 /
  // 2^53 made age saturate huge (just-touched member stuck at once, no deadline), and a
  // fractional now crossed the integer stuck threshold sub-ms early. Same guard as paseo.ts.
  for (const badNow of [1e308, 9007199254740992, Date.now() + 0.5, -1]) {
    const out = inspectAgySwarm(loc, badNow);
    expect(out.swarm?.members[0]?.alert).toBeNull();
    // Same exact pin as the non-finite lane above, not a wall bracket:
    // `before < deadline <= before + 600_050` passes any garbage deadline
    // in the window and false-fails the correct one when the wall clock
    // steps (or the runner stalls) between the FIXED_MTIME capture and
    // this read. The fallback only substitutes the clock, so the
    // mtime-derived deadline is exact under either clock.
    expect(out.nextDeadlineMs).toBe(EXPECTED_DEADLINE);
  }
});

// A stated board seq of 0 passed seqOf (>= 0) and minted a post/control with seq 0, which
// the swarm schema (post/control seq int().positive()) rejects whole — the swarm vanished
// from every client. A stated 0 is missing, not a seq: it takes prev+1 (1 on line one),
// while last_read_seq 0 stays a valid nothing-read cursor.
test("parseAgySwarm: a stated seq of 0 mints the next positive seq instead of a schema-invalid post", async () => {
  const { swarm: swarmSchema } = await import("../shared/swarm");
  const members = JSON.stringify({ members: { a: { role: "worker", last_read_seq: 0 } } });
  const board = [
    JSON.stringify({ seq: 0, agent: "a", text: "first" }),
    JSON.stringify({ seq: 0, agent: "a", text: "second" }),
    JSON.stringify({ seq: 5, agent: "a", text: "third" }),
  ].join("\n");
  const s = parseAgySwarm("x", members, board);
  expect(s?.posts.map((p) => p.seq)).toEqual([1, 2, 5]);
  // No channels on this roster, so unread is head - cursor (5 - 0), not a post count.
  expect(s?.members[0]?.unread).toBe(5);
  expect(swarmSchema.safeParse(s).success).toBe(true);
});

// `-0` passes Number.isSafeInteger and `>= 0`, so JSON `-0` cursors/seqs rode through as a
// distinct value: `countOf`/`seen` normalise them with `v + 0`, seqOf/mergeTail did not.
// JSON.stringify(-0) is "0", so a persisted -0 flips Object.is snapshots on round-trip.
test("numeric: -0 seqs/cursors normalise to 0, negative alert age clamps to 0", () => {
  const members = '{"members":{"a":{"role":"worker","last_read_seq":-0}}}';
  const board = `${JSON.stringify({ seq: 1, agent: "a", text: "hi" })}\n${JSON.stringify({ seq: 2, agent: "b", text: "yo" })}`;
  const s = parseAgySwarm("x", members, board);
  expect(s?.members[0]?.unread).toBe(2);
  expect(Object.is(s?.members[0]?.unread, -0)).toBe(false);
  const e = (seqStart: number, seqEnd = seqStart) => ({ item: seqStart, seqStart, seqEnd });
  const whole = mergeTail(undefined, { epoch: "a", hasOlder: false, startCursor: null, entries: [e(-0), e(1)] });
  expect(whole?.map((x) => Object.is(x.seqStart, -0))).toEqual([false, false]);
  expect(whole?.map((x) => x.seqStart)).toEqual([0, 1]);
  const spliced = mergeTail({ epoch: "a", entries: [e(-0)] }, { epoch: "a", hasOlder: true, startCursor: null, entries: [e(1)] });
  expect(spliced?.map((x) => Object.is(x.seqStart, -0))).toEqual([false, false]);
  // A negative age is a future clock diff: never a settled step (fused path clamps the same way).
  // The settle bound itself is inclusive: age == STEP_ERROR_SETTLE_MS (60s) already
  // alerts, so a `>` for `>=` slip (boundary age returning null) or a 1ms-shorter
  // settle window fails here instead of passing at 120s.
  const tail = JSON.stringify({ status: "ERROR", error: "boom" });
  expect(transcriptAlerts([-60_000, 59_999, 60_000].map((age) => ({ tail, age })))).toEqual([null, null, "error"]);
});

// Whom a post calls, over plain and dotted or accented names, copy prefixes, boundary characters
// and @all, against a naive reference; the counts keep every kind of case reached.
test("board mentions match the per-needle reference", () => {
  const NAME_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-";
  const isNameChar = (ch: string | undefined): boolean => ch !== undefined && ch.length === 1 && NAME_CHARS.includes(ch);
  const refMentions = (text: string, names: readonly string[], from: string): { to: string[]; all: boolean } => {
    if (!text.includes("@")) return { to: [], all: false };
    const lower = text.toLowerCase();
    const named = (needle: string): boolean => {
      for (let i = lower.indexOf(needle); i >= 0; i = lower.indexOf(needle, i + 1)) {
        if (!isNameChar(lower[i - 1]) && !isNameChar(lower[i + needle.length])) return true;
      }
      return false;
    };
    const to: string[] = [];
    for (const n of names) {
      if (n === from) continue;
      const needle = `@${n.toLowerCase()}`;
      const pre = /^(.+)-\d+$/.test(n) ? `@${n.replace(/-\d+$/, "").toLowerCase()}` : null;
      if (named(needle) || (pre !== null && pre !== needle && named(pre))) to.push(n);
    }
    return { to, all: named("@all") };
  };
  const cases: [string, string[], string][] = [
    ["ping @parser, and me@verifier", ["parser", "parser-2", "verifier"], "x"],
    ["@parser-2 only", ["parser", "parser-2", "verifier"], "x"],
    ["@ALL go", ["parser"], "parser"],
    ["@allison", ["parser"], "x"],
    ["see @a.b and @café", ["a.b", "café", "a"], "x"],
    ["@a-b-c hi", ["a-b-c", "a-b", "a"], "x"],
    ["@@parser @parser-", ["parser"], "x"],
    ["x@parser", ["parser"], "x"],
    ["@parser2", ["parser", "parser2"], "x"],
    ["@parser-2x", ["parser", "parser-2"], "x"],
    ["mail a@b.co @B", ["b", "B"], "x"],
    ["@all @all-2", ["all", "all-2"], "x"],
    ["no mentions", ["parser"], "x"],
    ["@PARSER", ["parser"], "x"],
    ["_@parser", ["parser"], "x"],
    ["-@parser", ["parser"], "x"],
    ["@parser_2", ["parser_2", "parser"], "x"],
    ["@parser_2", ["parser"], "x"],
    ["@a.b-c", ["a.b-c", "a.b", "a"], "x"],
    ["@café-x", ["café-x", "café"], "x"],
    ["pre @parser-2 post", ["parser", "parser-2"], "Parser"],
    ["@parser-2 @parser", ["parser", "parser-2"], "x"],
    ["@a.b @a", ["a.b", "a"], "x"],
    ["@café ping", ["café-2"], "x"],
  ];
  let hit = 0;
  let all = 0;
  let plainHit = 0;
  let nonPlainHit = 0;
  let prefixHit = 0;
  for (const [text, names, from] of cases) {
    const got = postMentions(text, names, from);
    expect(got).toEqual(refMentions(text, names, from));
    if (got.to.length > 0) hit++;
    if (got.all) all++;
    for (const n of got.to) {
      const needle = `@${n.toLowerCase()}`;
      if ([...needle.slice(1)].every((c) => isNameChar(c))) plainHit++;
      else nonPlainHit++;
      // Prefix lane: named only via the copy prefix (needle absent as a token).
      const pre = /^(.+)-\d+$/.test(n) ? `@${n.replace(/-\d+$/, "").toLowerCase()}` : null;
      if (pre !== null && pre !== needle) prefixHit++;
    }
  }
  expect(cases.length).toBe(24);
  // Non-vacuity, exact for this fixed case list: every lane was exercised —
  // plain token hits, non-plain needle scans (dotted/accented names),
  // copy-prefix hits, and @all. >0 floors passed dropping most cases while
  // one lane-kept case each kept the proof green.
  expect(hit).toBe(16);
  expect(all).toBe(2);
  expect(plainHit).toBe(18);
  expect(nonPlainHit).toBe(6);
  expect(prefixHit).toBe(6);
});

// mergeTail validated only the join keys (tail first seqStart, held last seqEnd): a bad
// interior seq in either input (or in a whole-timeline tail) was spliced/copied into the
// cached history, where NaN/fractional seqs break the next splice's cut and gap checks.
test("mergeTail refuses bad interior seqs in tail or held instead of persisting them", () => {
  const e = (seqStart: number, seqEnd = seqStart) => ({ item: seqStart, seqStart, seqEnd });
  const bads = [Number.NaN, 2.5, -1, Number.POSITIVE_INFINITY, 9007199254740992];
  for (const bad of bads) {
    expect(mergeTail(undefined, { epoch: "a", hasOlder: false, startCursor: null, entries: [e(1), e(bad)] })).toBeNull();
    expect(mergeTail({ epoch: "a", entries: [e(1)] }, { epoch: "a", hasOlder: true, startCursor: null, entries: [e(2), e(bad)] })).toBeNull();
    expect(mergeTail({ epoch: "a", entries: [e(1), e(bad, 3)] }, { epoch: "a", hasOlder: true, startCursor: null, entries: [e(3)] })).toBeNull();
    expect(mergeTail({ epoch: "a", entries: [e(1), e(2, bad)] }, { epoch: "a", hasOlder: true, startCursor: null, entries: [e(2)] })).toBeNull();
  }
  expect(mergeTail({ epoch: "a", entries: [e(1), e(2)] }, { epoch: "a", hasOlder: true, startCursor: null, entries: [e(3)] })?.map((x) => x.seqStart)).toEqual([1, 2, 3]);
  expect(mergeTail(undefined, { epoch: "a", hasOlder: false, startCursor: null, entries: [e(1), e(2)] })?.map((x) => x.seqStart)).toEqual([1, 2]);
  // Inverted seqEnd < seqStart is incoherent: persisted, the next splice's gap check
  // (held seqEnd < tail first - 1) refuses every successor and forces a backfill forever.
  expect(mergeTail(undefined, { epoch: "a", hasOlder: false, startCursor: null, entries: [e(3, 1)] })).toBeNull();
  expect(mergeTail({ epoch: "a", entries: [e(5, 0)] }, { epoch: "a", hasOlder: true, startCursor: null, entries: [e(6)] })).toBeNull();
  expect(mergeTail({ epoch: "a", entries: [e(1)] }, { epoch: "a", hasOlder: true, startCursor: null, entries: [e(2, 1)] })).toBeNull();
  // Out-of-order / duplicate interiors passed the per-entry checks: the binary-search cut
  // assumes held seqStart order and appends tail whole, so held [5,1] + tail [6] spliced
  // unsorted as board identity, shifting post numbers and breaking the next cut. Refuse.
  expect(mergeTail({ epoch: "a", entries: [e(5), e(1)] }, { epoch: "a", hasOlder: true, startCursor: null, entries: [e(6)] })).toBeNull();
  expect(mergeTail({ epoch: "a", entries: [e(1), e(1)] }, { epoch: "a", hasOlder: true, startCursor: null, entries: [e(2)] })).toBeNull();
  expect(mergeTail(undefined, { epoch: "a", hasOlder: false, startCursor: null, entries: [e(3), e(2)] })).toBeNull();
  // Legit pages still splice: a grown entry re-read whole (range past its old end) precedes
  // its successor, and overlapping ranges with increasing seqStart are tolerated (only
  // seqStart order is load-bearing for the cut).
  expect(mergeTail({ epoch: "a", entries: [e(1), e(2), e(3, 4)] }, { epoch: "a", hasOlder: true, startCursor: null, entries: [e(3, 5), e(6)] })?.map((x) => x.seqStart)).toEqual([1, 2, 3, 6]);
  expect(mergeTail(undefined, { epoch: "a", hasOlder: false, startCursor: null, entries: [e(1, 2), e(3, 4)] })?.map((x) => x.seqStart)).toEqual([1, 3]);
});

// The fused production scan (inspectAgySwarm -> readTranscript) must equal the standalone
// readings it replaced: idleFromTranscript for state, and activityFromTranscript (taken only
// when idle is false, as the pre-fusion caller did) for the member's activity label. The
// standalone functions are compared against a forward reference below, but production never
// calls them: it calls the fused scan, whose shared USER_INPUT / swarm_wait exits can stop
// the idle reading or label an older wait. Pin the fused output against the standalone
// readings over generated tails, and require every activity lane to be exercised.
test("inspectAgySwarm fused transcript scan matches the standalone idle/activity readings", () => {
  const J = (o: unknown) => JSON.stringify(o);
  const plan = (calls: unknown, extra = {}) => J({ type: "PLANNER_RESPONSE", tool_calls: calls, ...extra });
  // One fixture root for every tail: members.json/board.jsonl are identical per
  // case, so per-case mkdtemp + two rewrites was 2380 redundant dir creations
  // and file writes against the only varying input (the transcript tail).
  // inspectAgySwarm reads files fresh per call, so rewriting just the tail
  // between calls exercises the same paths.
  const fixtureRoot = makeRoot();
  const fixtureConv = "11111111-1111-4111-8111-111111111111";
  const fixtureDir = join(fixtureRoot, fixtureConv, ".system_generated", "swarm");
  const fixtureLogs = join(fixtureRoot, fixtureConv, ".system_generated", "logs");
  mkdirSync(fixtureLogs, { recursive: true });
  mkdirSync(fixtureDir, { recursive: true });
  writeFileSync(join(fixtureDir, "members.json"), J({ members: { coordinator: { conversation_id: fixtureConv, role: "Coordinator" } } }));
  writeFileSync(join(fixtureDir, "board.jsonl"), `${J({ seq: 1, agent: "coordinator", text: "hi" })}\n`);
  const memberOf = (tail: string) => {
    writeFileSync(join(fixtureLogs, "transcript.jsonl"), `${tail}\n`);
    return inspectAgySwarm({ id: `agy:antigravity-cli:${fixtureConv}`, dir: fixtureDir, brain: fixtureRoot }, Date.now()).swarm?.members[0];
  };
  // Planted shapes for the fusion exits (also covered exhaustively below): an older
  // swarm_wait planner must END the activity scan (""), not label "Waiting for posts";
  // a USER_INPUT newer than an idle planner reopens the turn (state working, agy 1.6.3 turnEnded);
  // a USER_INPUT newer than a labelled planner blanks activity but keeps state working.
  expect(memberOf([plan([{ name: "swarm_wait" }]), plan([{ args: {} }])].join("\n"))).toMatchObject({ state: "working", activity: "" });
  expect(memberOf([plan([]), J({ type: "USER_INPUT" })].join("\n"))).toMatchObject({ state: "working", activity: "" });
  expect(memberOf([plan([{ name: "read_file", args: { Path: "/x" } }]), J({ type: "USER_INPUT" })].join("\n"))).toMatchObject({ state: "working", activity: "" });
  const atoms = [
    plan([]),
    plan([{ name: "swarm_wait" }]),
    plan([{ name: "read_file", args: { Path: "/x/f.rs" } }]),
    plan([{ args: {} }]),
    plan([{ args: {} }], { thinking: "**Valid Head**\n" }),
    plan([], { thinking: "**Valid Head**\n" }),
    J({ status: "DONE" }),
    J({ type: "GENERIC" }),
    J({ type: "USER_INPUT" }),
    J({ type: "ERROR_MESSAGE", error: "boom" }),
    J({ status: "ERROR", error: "boom" }),
    "torn{",
    "",
  ];
  let compared = 0;
  let labelled = 0;
  let waiting = 0;
  let blankWorking = 0;
  for (let len = 0; len <= 3; len++) {
    for (let n = 0, combos = atoms.length ** len; n < combos; n++) {
      let x = n;
      const lines: string[] = [];
      for (let i = 0; i < len; i++) { lines.push(atoms[x % atoms.length]!); x = Math.floor(x / atoms.length); }
      const tail = lines.join("\n");
      const refIdle = idleFromTranscript(tail);
      const m = memberOf(tail);
      expect(m?.state).toBe(refIdle === null ? "working" : refIdle ? "waiting" : "working");
      expect(m?.activity).toBe(refIdle === false ? activityFromTranscript(tail) : "");
      if (m?.activity) labelled++;
      else if (m?.state === "waiting") waiting++;
      else blankWorking++;
      compared++;
    }
  }
  expect(compared).toBe(2380);
  // Non-vacuity, exact for this fixed alphabet: labelled, parked and
  // blank-working outcomes all occurred. >0 floors passed a narrowed
  // alphabet that dropped a whole fusion-exit lane.
  expect(labelled).toBe(810);
  expect(waiting).toBe(396);
  expect(blankWorking).toBe(1174);
}, 120_000); // 2380 file rewrites: 2 s alone, most of a minute on a contended disk

// Backward transcript scan must equal the forward reference it replaced, lane for lane:
// idleFromTranscript and the alert read newest-first (stopping at the newest planner)
// where the old forward parse read every line. A reversed DONE/planner order, a torn line
// hiding the planner, or a settled tool error read from a non-newest step would flip a
// member between working/waiting/error with no other test noticing. Compare over an
// exhaustive small alphabet plus torn/blank/whitespace lines, at both settle ages.
test("backward transcript scan matches the forward reference on generated tails", () => {
  const isRec = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
  // Independent forward parse: every line in order, torn/non-record skipped.
  const forwardSteps = (tail: string): Record<string, unknown>[] => {
    const out: Record<string, unknown>[] = [];
    for (const line of tail.split("\n")) {
      if (!line.trim().startsWith("{")) continue;
      try {
        const v: unknown = JSON.parse(line);
        if (isRec(v)) out.push(v);
      } catch {
        // torn line skipped, as the backward scan does
      }
    }
    return out;
  };
  const refIdle = (tail: string): boolean | null => {
    const rawLines = tail.split("\n").filter((l) => l.trim().length > 0);
    const results: Record<string, unknown>[] = [];
    let sawStep = false;
    for (let i = rawLines.length - 1; i >= 0; i--) {
      let step: unknown;
      try { step = JSON.parse(rawLines[i]!); } catch {
        // The tail's first line, ended by a newline, is the end of a longer line: nothing known.
        const cutAtStart = i === 0 && tail.includes("\n") && tail.startsWith(rawLines[0]!);
        return cutAtStart && !sawStep ? null : false;
      }
      if (!isRec(step)) return false;
      const uiOnly = step.type === "SYSTEM_MESSAGE" && step.source === "SYSTEM_SDK" && step.status === "DONE" && !step.error && (step.content === undefined || step.content === null || step.content === "") && (!Array.isArray(step.media) || step.media.length === 0);
      if (uiOnly) continue;
      sawStep = true;
      if (step.type === "GENERIC") { results.unshift(step); continue; }
      if (step.type !== "PLANNER_RESPONSE") return false;
      const calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
      if (calls.length === 0) return results.length === 0;
      const wait = calls.findIndex((c) => isRec(c) && c.name === "swarm_wait");
      return wait >= 0 && results.length >= calls.length && results[wait]?.status === "DONE";
    }
    return sawStep ? false : null;
  };
  const QUOTA = /RESOURCE_EXHAUSTED|\b429\b|quota|rate.?limit|usage limit|exhausted your capacity|exhausted.*capacity/i;
  const refAlert = (tail: string, age: number): "error" | "quota" | null => {
    if (!Number.isFinite(age)) age = 0;
    const last = forwardSteps(tail).at(-1);
    const modelError = last?.type === "ERROR_MESSAGE";
    if (!modelError && !(last?.status === "ERROR" && age >= 60_000)) return null;
    return QUOTA.test(String(last?.error ?? "")) ? "quota" : "error";
  };
  const J = (o: unknown) => JSON.stringify(o);
  const plan = (calls: unknown[]) => J({ type: "PLANNER_RESPONSE", tool_calls: calls });
  const atoms = [
    plan([]),
    plan([{ name: "swarm_wait" }]),
    plan([{ name: "read_file" }]),
    J({ status: "DONE" }),
    J({ type: "GENERIC" }),
    J({ type: "ERROR_MESSAGE", error: "429 quota" }),
    J({ status: "ERROR", error: "boom" }),
    "torn{",
    "",
    "  " + plan([{ name: "swarm_wait" }]) + "  ",
  ];
  let compared = 0;
  let idleTrue = 0;
  let idleFalse = 0;
  let idleNull = 0;
  const alertCases: { tail: string; age: number }[] = [];
  for (let len = 0; len <= 4; len++) {
    for (let n = 0, combos = atoms.length ** len; n < combos; n++) {
      let x = n;
      const lines: string[] = [];
      for (let i = 0; i < len; i++) { lines.push(atoms[x % atoms.length]!); x = Math.floor(x / atoms.length); }
      const tail = lines.join("\n");
      const idle = idleFromTranscript(tail);
      expect(idle).toBe(refIdle(tail));
      if (idle === true) idleTrue++;
      else if (idle === false) idleFalse++;
      else idleNull++;
      // The alert reads one step, so short tails cover it, at a fraction of the files.
      if (len <= 2) for (const age of [0, 120_000]) alertCases.push({ tail, age });
      compared++;
    }
  }
  expect(compared).toBe(11_111);
  // Non-vacuity, exact for this fixed alphabet: every lane was exercised.
  // >0 floors passed a narrowed alphabet that dropped a whole lane.
  expect(idleTrue).toBe(1234);
  expect(idleFalse).toBe(9869);
  expect(idleNull).toBe(8);
  const alerts = transcriptAlerts(alertCases);
  expect(alerts).toEqual(alertCases.map(({ tail, age }) => refAlert(tail, age)));
  expect(alerts.filter((a) => a !== null).length).toBe(39);
});

// unreadOf binary-searches the suffix past the read cursor and walks it through
// postIndexByLine (skipping control lines) where the old form scanned every line
// forward. A wrong mid, a suffix starting on a control line, or a postIndex off by
// one would miscount unread for channel members only. Compare every member at every
// cursor against a naive forward scan over the same boards (channels subscribed and
// unsubscribed mid-board, trailing controls, omitted/duplicated seqs).
test("unreadOf suffix search matches the forward-scan reference on generated boards", () => {
  const seqOf = (v: unknown): number | null =>
    typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null;
  // Naive reference: rebuild lines/channels/posts exactly as the parse does, then scan
  // forward from line 0 counting every visible post past the cursor.
  const refUnread = (membersJson: string, boardJsonl: string): Map<string, number | null> => {
    const roster = JSON.parse(membersJson) as { members: Record<string, { role?: string; channels?: unknown; last_read_seq?: unknown }> };
    const entries = Object.entries(roster.members);
    const lines: { seq: number; agent: string; text: string; raw: Record<string, unknown>; control: ReturnType<typeof controlOf> }[] = [];
    for (const line of boardJsonl.split("\n")) {
      if (!line.trim()) continue;
      let raw: unknown;
      try { raw = JSON.parse(line); } catch { continue; }
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) continue;
      const rec = raw as Record<string, unknown>;
      if (typeof rec.agent !== "string" || typeof rec.text !== "string") continue;
      const prevSeq = lines.at(-1)?.seq;
      const stated = seqOf(rec.seq);
      if (prevSeq !== undefined && prevSeq >= Number.MAX_SAFE_INTEGER && (stated === null || stated <= prevSeq)) continue;
      const seq = stated !== null && (prevSeq === undefined || stated > prevSeq) ? stated : (prevSeq ?? 0) + 1;
      lines.push({ seq, agent: rec.agent, text: rec.text, raw: rec, control: controlOf(rec) });
    }
    const rosterChannels = entries.map(([name, m]) => ({
      name,
      role: m.role ?? "",
      stored: Array.isArray(m.channels) ? m.channels.filter((c): c is string => typeof c === "string") : null,
    }));
    const setsAt = channelBoard(lines, [], rosterChannels).sets;
    const swarm = parseAgySwarm("x", membersJson, boardJsonl);
    const postByLine = new Map<number, NonNullable<typeof swarm>["posts"][number]>();
    let pi = 0;
    lines.forEach((l, i) => { if (!l.control) postByLine.set(i, swarm!.posts[pi++]!); });
    const out = new Map<string, number | null>();
    for (const [name, m] of entries) {
      const cursor = seqOf(m.last_read_seq);
      if (cursor === null) { out.set(name, null); continue; }
      if (!setsAt) { out.set(name, Math.max(0, (lines.at(-1)?.seq ?? 0) - cursor)); continue; }
      let count = 0;
      lines.forEach((l, i) => {
        if (l.control || l.seq <= cursor) return;
        const p = postByLine.get(i);
        if (!p) return;
        if (p.from === name || sees(setsAt.get(name)?.[i] ?? [], p.channel) || p.all || p.to.includes(name) || p.via.includes(name)) count++;
      });
      out.set(name, count);
    }
    return out;
  };
  const crew = ["coordinator", "docs", "parser", "verifier"];
  let seed = 0x5eed1234;
  // Divide by the modulus 2^31, not the max 2^31-1: seed == 0x7fffffff would give
  // exactly 1.0, and Math.floor(1.0 * crew.length) = crew.length is out of bounds.
  const rnd = () => { seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff; return seed / 0x80000000; };
  let boards = 0;
  let comparisons = 0;
  let channelBoards = 0;
  for (let iter = 0; iter < 300; iter++) {
    const nLines = 1 + Math.floor(rnd() * 14);
    const lines: Record<string, unknown>[] = [];
    for (let i = 0; i < nLines; i++) {
      const r = rnd();
      const agent = crew[Math.floor(rnd() * crew.length)]!;
      if (r < 0.18) {
        lines.push({ seq: i + 1, agent, text: "[channel] c", control: { op: "subscribe", channel: "release", members: [crew[Math.floor(rnd() * crew.length)]], prev: {}, next: {} } });
      } else if (r < 0.28) {
        lines.push({ agent, text: `post ${i} @parser @all #release`, channel: rnd() < 0.5 ? "release" : "" });
      } else {
        lines.push({ seq: i + 1, agent, text: `post ${i} hello @${crew[Math.floor(rnd() * crew.length)]}`, channel: rnd() < 0.5 ? "release" : "" });
      }
    }
    const board = lines.map((l) => JSON.stringify(l)).join("\n");
    if (board.includes('"control"')) channelBoards++;
    for (const read of [0, 1, 2, 3, 5, 8, 13, 999]) {
      const members: Record<string, unknown> = {};
      for (const name of crew) members[name] = { role: name === "coordinator" ? "coordinator" : "worker", last_read_seq: read };
      const membersJson = JSON.stringify({ members });
      const expected = refUnread(membersJson, board);
      const got = parseAgySwarm("x", membersJson, board);
      for (const name of crew) {
        expect(got?.members.find((m) => m.name === name)?.unread).toBe(expected.get(name));
        comparisons++;
      }
    }
    boards++;
  }
  expect(boards).toBe(300);
  expect(comparisons).toBe(300 * 8 * crew.length);
  // Exact for the fixed seed: >0 passed a generator that rarely emitted a
  // control line, leaving the suffix-on-control case barely compared.
  expect(channelBoards).toBe(207);
});

// Tool names come from the transcript (model/agent-controlled JSON), so a call named
// `toString`/`constructor` must not hit Object.prototype on the activity tables: the
// bare lookup returned the inherited function as Member.activity, which fails the
// swarm schema (z.string) and drops the whole swarm. Pin own-property behavior.
test("activityFromTranscript: prototype-named tools label as themselves, not inherited functions", async () => {
  const { activityFromTranscript } = await import("../server/agy");
  const plan = (calls: unknown) => JSON.stringify({ type: "PLANNER_RESPONSE", tool_calls: calls });
  for (const name of ["toString", "constructor", "__proto__", "valueOf", "hasOwnProperty"]) {
    expect(activityFromTranscript(plan([{ name, args: {} }]))).toBe(name);
    expect(activityFromTranscript(plan([{ name, args: { Path: "/x/evil.txt" } }]))).toBe(name);
  }
  // Real board/file labels still win.
  expect(activityFromTranscript(plan([{ name: "read_board", args: {} }]))).toBe("Reading the board");
  expect(activityFromTranscript(plan([{ name: "read_file", args: { Path: "/w/parser.rs" } }]))).toBe("Read parser.rs");
});

// Member names come from members.json/board control lines, so a member named
// `toString`/`constructor` must not hit Object.prototype on a control line's
// prev/next maps: the plain-object lookup returned the inherited function for
// a member with no own entry, and the sweep spread it (`[...fn]`) — a board
// with such a subscribe line crashed channelBoard instead
// of falling back to the role default. Own entries ("__proto__" included)
// must still win; controlOf is exercised via JSON.parse, as agy.ts feeds it.
test("channel controls: prototype-named members fall back to role defaults, own sets win", () => {
  const ctrl = (s: string) => controlOf(JSON.parse(s) as Record<string, unknown>);
  const create = { seq: 1, control: ctrl('{"control":{"op":"create","channel":"docs","members":[],"prev":{},"next":{}}}') };
  const noOwn = { seq: 2, control: ctrl('{"control":{"op":"subscribe","channel":"docs","members":["toString","constructor"],"prev":{},"next":{}}}') };
  const own = {
    seq: 2,
    control: ctrl('{"control":{"op":"subscribe","channel":"docs","members":["toString","constructor"],"prev":{"toString":[],"constructor":["docs"]},"next":{"toString":["docs"],"constructor":[]}}}'),
  };
  const proto = {
    seq: 2,
    control: ctrl('{"control":{"op":"subscribe","channel":"docs","members":["__proto__"],"prev":{"__proto__":["x"]},"next":{"__proto__":["docs"]}}}'),
  };
  const roster = [
    { name: "toString", role: "worker", stored: null },
    { name: "constructor", role: "coordinator", stored: null },
    { name: "__proto__", role: "worker", stored: null },
    { name: "plain", role: "worker", stored: null },
  ];
  const post = { seq: 3, control: null };
  // No own prev/next: toString (worker) defaults to [], constructor (coordinator) to ["*"].
  expect([...(channelBoard([create, noOwn, post], [], roster).sets ?? [])]).toEqual([
    ["toString", [[], [], []]],
    ["constructor", [["*"], ["*"], ["*"]]],
    ["__proto__", [[], [], []]],
    ["plain", [[], [], []]],
  ]);
  expect(channelBoard([create, noOwn, post], ["", "", "@#docs hi"], roster).recipients).toEqual([null, null, ["constructor"]]);
  // Own entries win, and the prefix before the first touch takes prev.
  expect([...(channelBoard([create, own, post], [], roster).sets ?? [])].slice(0, 2)).toEqual([
    ["toString", [[], ["docs"], ["docs"]]],
    ["constructor", [["docs"], [], []]],
  ]);
  expect(channelBoard([create, own, post], ["", "", "@#docs hi"], roster).recipients).toEqual([null, null, ["toString"]]);
  // "__proto__" as an own JSON key is a data property, not a prototype write.
  expect([...(channelBoard([create, proto, post], [], roster).sets ?? [])].find(([n]) => n === "__proto__")).toEqual(["__proto__", [["x"], ["docs"], ["docs"]]]);
});

// timelineCached's in-flight sharing (server/paseo-watch.ts) must keep the
// one-thread result bit-for-bit when the same agent is read concurrently:
// concurrent callers for one agent share a single fetch and all receive that
// fetch's entries, while a later read after settlement refetches. The existing
// "concurrent reads share one in-flight fetch" test pins the shared value for
// one agent at one updatedAt; this pins the exact byte contract across the
// batch shapes a banded timeline build issues: several agents at once (each
// exactly once, no cross-agent bleed), a repeated concurrent caller collapsing
// to the same fetch, and odd sizes (zero/one/many entries) with the
// destination history pre-filled with noise so an unwritten or stale entry shows.
test("timelineCached concurrent batch equals the serial fetch bytes for every agent, exactly once", async () => {
  const entry = (text: string, seq: number) => ({ item: { type: "user_message", text }, timestamp: "2026-12-10T09:00:00Z", seqStart: seq, seqEnd: seq });
  const pageFor = (id: string, n: number) => ({ epoch: "e", hasOlder: false, startCursor: null, entries: Array.from({ length: n }, (_, i) => entry(`${id}:${i}`, i + 1)) });
  // Serial reference: one fetch per agent, awaited in order on a fresh cache.
  const serial = async (ids: readonly string[], counts: Readonly<Record<string, number>>) => {
    const cache = createPaseoCache();
    let calls = 0;
    const paseo = {
      agents: {
        ref: (id: string) => ({
          timeline: {
            refetch: async () => {
              calls++;
              return pageFor(id, counts[id] ?? 0);
            },
          },
        }),
      },
    } as never;
    const out = new Map<string, Awaited<ReturnType<typeof timelineCached>>["entries"]>();
    for (const id of ids) out.set(id, (await timelineCached(paseo, cache, { id, updatedAt: "v1" })).entries);
    return { out, calls };
  };
  const cases: [string[], Record<string, number>][] = [
    [["a1"], { a1: 1 }],
    [["a1", "a2"], { a1: 0, a2: 3 }],
    [["a1", "a2", "a3", "a4", "a5"], { a1: 2, a2: 0, a3: 1, a4: 5, a5: 2 }],
  ];
  for (const [ids, counts] of cases) {
    const want = await serial(ids, counts);
    expect(want.calls).toBe(ids.length);
    // Concurrent form: every agent in flight at once, each asked twice so a
    // duplicate fetch (or a dropped band) fails the exact call count and bytes.
    const cache = createPaseoCache();
    // Pre-fill with noise: an unwritten row must show, not pass as empty.
    for (const id of ids) cache.timelines.set(id, { updatedAt: "noise", epoch: "noise", entries: [entry("NOISE", 999)] });
    let calls = 0;
    const seen: string[] = [];
    const paseo = {
      agents: {
        ref: (id: string) => ({
          timeline: {
            refetch: async () => {
              calls++;
              seen.push(id);
              await Bun.sleep(1);
              return pageFor(id, counts[id] ?? 0);
            },
          },
        }),
      },
    } as never;
    const jobs = ids.flatMap((id) => [id, id].map((one) => timelineCached(paseo, cache, { id: one, updatedAt: "v1" }).then((t) => t.entries)));
    const results = await Promise.all(jobs);
    expect(calls, `fetch count for ${ids.join(",")}`).toBe(ids.length);
    expect([...seen].sort()).toEqual([...ids].sort());
    ids.forEach((id, i) => {
      expect(results[2 * i], `first caller ${id}`).toEqual(want.out.get(id));
      expect(results[2 * i + 1], `second caller ${id}`).toEqual(want.out.get(id));
      expect(cache.timelines.get(id)?.entries, `cached ${id}`).toEqual(want.out.get(id));
    });
    // A settled re-read serves the cache with no new fetch and identical bytes.
    const again = (await timelineCached(paseo, cache, { id: ids[0]!, updatedAt: "v1" })).entries;
    expect(again).toEqual(want.out.get(ids[0]!)!);
    expect(calls).toBe(ids.length);
  }
});

// SIMD-review lane equivalence (auto-fix, test-only): seriesHead's ordered
// fast lane (last post's seq strictly above its predecessor's) must answer
// exactly the max-head scan for every tail shape: descending, equal-head,
// corrupt last, corrupt predecessor, singleton, and -0. The scalar
// reference is the full scan (max of finite integer seqs, else undefined).
// A lane that returns the last seq unguarded, or scans only when the head
// is not the last element, must fail one of these refuse/land lanes.
test("seriesHead ordered lane matches the max scan lane-for-lane", async () => {
  const { restoreNarratorPage } = await import("../shared/swarm");
  type Ev = ReturnType<typeof restoreNarratorPage>;
  const mk = (page: string, seqs: number[]): Ev =>
    ({ swarm: { narratorPage: page, overview: null, posts: seqs.map((seq) => ({ seq })) }, exchange: null }) as unknown as Ev;
  const pageOf = (e: Ev) => (e.swarm?.narratorPage ?? null) as string | null;
  // Reference verdict: undefined head on either side lands the incoming
  // page; otherwise only a strictly lower incoming head is refused.
  const reference = (prevSeqs: number[], nextSeqs: number[]): string => {
    const head = (seqs: number[]) => {
      let best = 0;
      for (let i = 0; i < seqs.length; i++) {
        const s = seqs[i]!;
        if (s > best && Number.isSafeInteger(s)) best = s;
      }
      return best;
    };
    const ph = head(prevSeqs);
    const nh = head(nextSeqs);
    return ph === undefined || nh === undefined || !(nh < ph) ? "next" : "prev";
  };
  const cases: [number[], number[]][] = [
    [[30], [10]],
    [[30], [40]],
    // Tail ascent is not the max: [50, 10, 30] heads at 50. A tail-trusting
    // lane lands the stale [40] and refuses the fresh [50, 10, 30] over [40].
    [[50, 10, 30], [40]],
    [[40], [50, 10, 30]],
    [[30, 10], [20, 5]],
    [[30, 10], [40, 35]],
    [[25, 30], [30, 10]],
    [[30, 10], [20, 20]],
    [[10, 30], [20, 40]],
    [[30, Number.NaN], [20, Number.NaN]],
    [[30, Number.NaN], [40, Number.NaN]],
    [[10], [10, 30]],
    [[-0], [-1]],
    [[5], [-0]],
    [[30, 10], [20]],
    [[30, 10], [-5]],
  ];
  let refused = 0;
  let landed = 0;
  for (let c = 0; c < cases.length; c++) {
    const prevSeqs = cases[c]![0];
    const nextSeqs = cases[c]![1];
    const want = reference(prevSeqs, nextSeqs);
    if (want === "prev") refused++;
    else landed++;
    const kept = restoreNarratorPage(undefined, mk("prev", prevSeqs));
    const got = pageOf(restoreNarratorPage(kept, mk("next", nextSeqs)));
    expect(got, `prev ${JSON.stringify(prevSeqs)} next ${JSON.stringify(nextSeqs)}`).toBe(want === "prev" ? "prev" : "next");
  }
  // Exact for this fixed 16-case list (8 refused, 8 landed), not >0 floors:
  // a head lane that stopped refusing all but one case still passed >0.
  expect(refused).toBe(8);
  expect(landed).toBe(8);
});

// Per-push exact cut: isOlderPage skips both board-head scans when incoming
// and prev share the identical posts array (same max by definition), so the
// stamp lane alone orders the pair — exactly the equal-head fall-through the
// full scans reached. Pin both stamp directions on the shared-array lane
// and the equal-heads-different-arrays lane beside it.
test("restoreNarratorPage shared-posts lane orders by stamp alone", async () => {
  const { restoreNarratorPage } = await import("../shared/swarm");
  type Ev = ReturnType<typeof restoreNarratorPage>;
  const posts = [{ seq: 5 }, { seq: 9 }];
  const mk = (page: string, updatedAt: string, shared = true): Ev =>
    ({
      swarm: {
        narratorPage: page,
        overview: { updatedAt, asOfSeq: 9 },
        posts: shared ? posts : posts.map((p) => ({ ...p })),
      },
      exchange: null,
    }) as unknown as Ev;
  const pageOf = (e: Ev) => e.swarm?.narratorPage ?? null;
  const kept = restoreNarratorPage(undefined, mk("v1", "2026-01-01T00:00:00Z"));
  // Shared array, newer stamp lands; older stamp is refused (kept page wins).
  expect(pageOf(restoreNarratorPage(kept, mk("v2", "2026-01-02T00:00:00Z")))).toBe("v2");
  expect(pageOf(restoreNarratorPage(kept, mk("v0", "2025-12-31T00:00:00Z")))).toBe("v1");
  // Distinct arrays with equal heads take the scans and reach the same stamp verdicts.
  expect(pageOf(restoreNarratorPage(kept, mk("v2", "2026-01-02T00:00:00Z", false)))).toBe("v2");
  expect(pageOf(restoreNarratorPage(kept, mk("v0", "2025-12-31T00:00:00Z", false)))).toBe("v1");
});

// SIMD-review lane equivalence (auto-fix, bug+test): swarmRowPropsEqual
// (client/screens.tsx) compared every field SwarmRow reads except
// s.workspace, which the row does not render but listSheetNames keys
// sheet demand on (closed.has(s.workspace || "Other")): a workspace-only
// change kept the memo verdict true, so the row kept its old props and
// the warm/art demand stayed on the old group. The comparator must flip
// on workspace exactly as on id/title/coordinator, and still skip a
// same-content rebuild (fresh providers/party arrays) on every other lane.
// Serial: mock.module registrations are process-wide and this test awaits a
// dynamic import under them, so a concurrent sibling importing screens (or
// re-mocking the same modules) swaps the registry under the import — the
// same proven corruption as the hermes.test.ts serial twin above.
test.serial("swarmRowPropsEqual flips on a workspace-only change, skips same-content rebuilds", async () => {
  const { mock } = await import("bun:test");
  mock.module("react-native", () => reactNativeStub);
  mock.module("@getpaseo/plugin/client", () => pluginClientStub);
  mock.module("@getpaseo/plugin/client/ui", () => pluginUiStub);
  const { swarmRowPropsEqual, workspaceHeaderPropsEqual } = await import("../client/screens");
  const s = {
    id: "1", title: "T", source: "paseo" as const, workspace: "W", coordinator: "c", members: 2, working: 1,
    needsYou: 0, alerts: 0, posts: 3, updated: "2026-01-01", providers: ["a"],
    party: [{ name: "p", state: "working" as const }],
  };
  const open = () => {}, warm = () => {}, cool = () => {};
  const base = { colors: {} as never, art: undefined, s, compact: false, onOpen: open, onWarm: warm, onCool: cool };
  expect(swarmRowPropsEqual(base, { ...base, s: { ...s, workspace: "Other" } })).toBe(false);
  expect(swarmRowPropsEqual(base, { ...base, s: { ...s, workspace: "" } })).toBe(false);
  expect(swarmRowPropsEqual(base, { ...base, s: { ...s, id: "2" } })).toBe(false);
  expect(swarmRowPropsEqual(base, { ...base, s: { ...s } })).toBe(true);
  expect(swarmRowPropsEqual(base, { ...base, s: { ...s, providers: ["a"], party: [{ name: "p", state: "working" as const }] } })).toBe(true);
  expect(swarmRowPropsEqual(base, { ...base, onWarm: () => {} })).toBe(false);
  // Sibling lanes in the same file, pinned against their references here so
  // a loosened gate fails in this file too: the header comparator flips on
  // every rendered lane (onToggle alone never flips).
  const wh = { colors: base.colors, name: "W", swarms: [s] as never, open: true, onToggle: () => {} };
  expect(workspaceHeaderPropsEqual(wh, { ...wh })).toBe(true);
  expect(workspaceHeaderPropsEqual(wh, { ...wh, onToggle: () => {} })).toBe(true);
  expect(workspaceHeaderPropsEqual(wh, { ...wh, swarms: [{ ...s }] as never })).toBe(false);
  expect(workspaceHeaderPropsEqual(wh, { ...wh, open: false })).toBe(false);
  expect(workspaceHeaderPropsEqual(wh, { ...wh, name: "X" })).toBe(false);
  expect(workspaceHeaderPropsEqual(wh, { ...wh, colors: {} as never })).toBe(false);
});

// Numerics lane for isOlderPage's stamp compares (equal board heads only):
// updatedAt/asOfSeq are schema strings/`count()`s on the wire, but an
// unparsed value must not decide by coercion. Ungated, `"3" < 5` and
// `null < 5` refused a fresh page, `2**53` compared as if exact, and a
// differing non-string updatedAt short-circuited to `undefined < str`
// (false), landing a snapshot its asOfSeq lane provably predates. A lane
// with an unusable side is skipped (land incoming, as a corrupt board head
// does); both lanes usable decide exactly as before.
test("restoreNarratorPage stamp lanes gate unusable updatedAt/asOfSeq instead of coercing", async () => {
  const { restoreNarratorPage: restore2 } = await import("../shared/swarm");
  type Ev2 = ReturnType<typeof restore2>;
  const mk2 = (page: string, asOfSeq: unknown, updatedAt: unknown): Ev2 =>
    ({ swarm: { narratorPage: page, posts: [{ seq: 5 }], overview: { updatedAt, asOfSeq } }, exchange: null }) as unknown as Ev2;
  const pageOf2 = (e: Ev2) => (e.swarm?.narratorPage ?? null) as string | null;
  const prev2 = mk2("fresh", 5, "2026-01-01T00:00:00Z");
  const kept2 = (inc: Ev2) => pageOf2(restore2(prev2, inc));
  // Valid lanes unchanged: older stamp refuses, newer/equal lands.
  expect(kept2(mk2("in", 5, "2025-12-31T00:00:00Z"))).toBe("fresh");
  expect(kept2(mk2("in", 5, "2026-01-02T00:00:00Z"))).toBe("in");
  expect(kept2(mk2("in", 3, "2026-01-01T00:00:00Z"))).toBe("fresh");
  expect(kept2(mk2("in", 9, "2026-01-01T00:00:00Z"))).toBe("in");
  expect(kept2(mk2("in", 5, "2026-01-01T00:00:00Z"))).toBe("in");
  // Unusable asOfSeq (either side): lane skipped, never a coerced refusal.
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53, 5.5, "3", null, undefined, 10n]) {
    expect(kept2(mk2("in", bad, "2026-01-01T00:00:00Z")), `incoming asOfSeq ${String(bad)}`).toBe("in");
    expect(pageOf2(restore2(mk2("fresh", bad, "2026-01-01T00:00:00Z"), mk2("in", 3, "2026-01-01T00:00:00Z"))), `prev asOfSeq ${String(bad)}`).toBe("in");
  }
  // Unusable updatedAt: skipped to the asOfSeq lane, which then decides —
  // the pre-fix short-circuit landed the older-seq case below.
  for (const bad of [undefined, null, 10n, 42]) {
    expect(kept2(mk2("in", 3, bad)), `updatedAt ${String(bad)} + older seq`).toBe("fresh");
    expect(kept2(mk2("in", 9, bad)), `updatedAt ${String(bad)} + newer seq`).toBe("in");
    expect(kept2(mk2("in", 5, bad)), `updatedAt ${String(bad)} + equal seq`).toBe("in");
  }
});

// Data integrity: the seen cursor only advances (seen.mark), so a seq past the
// board head persisted by the RPC would pin the cursor past every future post
// and the "New" divider would never fire again. The handler clamps to the head
// the server reads for that swarm; a missing swarm clamps to 0 (no movement).
test("seenRpc clamps a beyond-head seq to the board head and never stores past it", async () => {
  const root = makeRoot();
  const conv = "0f8fad5b-d9cb-469f-a165-70867728950e";
  const id = `agy:antigravity-cli:${conv}`;
  const dir = join(root, "antigravity-cli", "brain", conv, ".system_generated", "swarm");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "members.json"), JSON.stringify({ title: "t", members: { coordinator: { conversation_id: conv, role: "Coordinator" } } }));
  writeFileSync(
    join(dir, "board.jsonl"),
    `${JSON.stringify({ agent: "coordinator", text: "hello", seq: 3 })}\n${JSON.stringify({ agent: "coordinator", text: "world", seq: 5 })}\n`,
  );
  const seenPath = join(root, "seen.json");
  const { server: rawServer, handlers } = handlerServer();
  registerSwarmServer(rawServer as PluginServerContext, { agyRoot: root, seenPath });
  const fn = handlers.get(seenRpc.name);
  if (!fn) throw new Error("swarm.seen not registered");
  const ctx = { paseo: {} };
  // Beyond head clamps to head 5 (stored as 5, previous null on first view). The
  // first advancing mark persists synchronously, so the file is readable at once.
  expect(await fn({ id, seq: 999999 }, ctx)).toEqual({ previous: null });
  expect(JSON.parse(readFileSync(seenPath, "utf8"))).toEqual({ [id]: 5 });
  // MAX_SAFE_INTEGER cannot poison the cursor past head either.
  expect(await fn({ id, seq: Number.MAX_SAFE_INTEGER }, ctx)).toEqual({ previous: 5 });
  expect(JSON.parse(readFileSync(seenPath, "utf8"))).toEqual({ [id]: 5 });
  // A missing swarm clamps to 0: no entry is created for it.
  const missing = await fn({ id: "agy:antigravity-cli:deadbeef-dead-4ead-8ead-deaddeaddead", seq: 999999 }, ctx);
  expect(missing).toEqual({ previous: null });
  expect(JSON.parse(readFileSync(seenPath, "utf8"))).toEqual({ [id]: 5 });
});

// Vector/threaded-review lane equivalence (auto-fix, test-only): the
// index.client teardown runs its four registration cleanups as a parallel
// band (`await Promise.all(cleanups.map(...))` with a per-cleanup try). The
// stated contract is: every cleanup starts and runs exactly once, a
// synchronous throw in one does not stop the rest from starting, the shared
// teardown does not settle until every cleanup has settled, and the one
// failure it surfaces is the first failure in registration order. The
// existing pins cover double-invocation sharing and an ignored rejection,
// but every cleanup there is async: a sync throw at band[0] stopping the
// map, a band that settled on the first rejection while a gated cleanup
// was still running, or a last-failure-wins overwrite each passed them.
// This test drives the banded form against that scalar/sequential-pin
// reference: band[0] throws synchronously, band[2] rejects asynchronously,
// band[1] is gated until after both failures are already in. Serial:
// mock.module registrations are process-wide and this test awaits a
// dynamic import under them (same proven corruption as the serial twins).
test.serial("client teardown band: sync throw starts every cleanup once, settles after all, first failure wins", async () => {
  const { mock } = await import("bun:test");
  mock.module("react-native", () => reactNativeStub);
  mock.module("@getpaseo/plugin/client", () => pluginClientStub);
  mock.module("@getpaseo/plugin/client/ui", () => pluginUiStub);
  const { default: contribute } = await import(`../index.client?teardown-band=${Date.now()}${Math.random()}`);
  const syncBoom = new Error("sync boom");
  const asyncBoom = new Error("async boom");
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const starts: string[] = [];
  const lane = (id: string, run: () => unknown) => () => {
    starts.push(id);
    return run();
  };
  const band = [
    lane("screen:swarms", () => {
      throw syncBoom;
    }),
    lane("screen:swarm", async () => {
      await gate;
      starts.push("settled:screen:swarm");
    }),
    lane("side:swarms", async () => {
      throw asyncBoom;
    }),
    lane("cmd:open-swarms", () => {}),
  ];
  let next = 0;
  const client = {
    addScreen: () => band[next++] as never,
    addSidebarHeaderItem: () => band[next++] as never,
    addCommandCenterItem: () => band[next++] as never,
  };
  const cleanup = contribute(client as never) as () => Promise<void>;
  const first = cleanup();
  const second = cleanup();
  expect(second).toBe(first);
  expect(starts).toEqual(["screen:swarms", "screen:swarm", "side:swarms", "cmd:open-swarms"]);
  let settled = false;
  void first.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  expect(settled).toBe(false);
  release();
  await expect(first).rejects.toBe(syncBoom);
  await expect(second).rejects.toBe(syncBoom);
  expect(settled).toBe(true);
  expect(starts).toEqual(["screen:swarms", "screen:swarm", "side:swarms", "cmd:open-swarms", "settled:screen:swarm"]);
  await expect(cleanup()).rejects.toBe(syncBoom);
  expect(starts).toEqual(["screen:swarms", "screen:swarm", "side:swarms", "cmd:open-swarms", "settled:screen:swarm"]);
});

// native pick cache (server/native.ts): the torn-JSON warning rides
// console.error inside pick's catch. A console.error that throws (dead
// stderr, a throwing capture extra) used to escape pick, turn one torn row
// into a failed nativeSubagents rebuild, and crash the caller — even
// though the bad memo was already recorded before the warning. The warning
// is diagnostics; the raw-text fallback is the verdict and must survive.
// Serial: console.error is process-wide process state, and a concurrent
// sibling reading it (or logging through it) races the swap.
test.serial("nativeSubagents: a throwing console.error cannot escape the torn-JSON warning", async () => {
  const { nativeSubagents } = await import("../server/native");
  const torn = '{"subagent_type": "TORN"';
  const row = (callId: string) => ({
    item: {
      type: "tool_call",
      callId,
      name: "spawn_subagent",
      status: "completed",
      detail: { type: "other", input: torn, output: "plain result" },
    },
    timestamp: "2026-01-01T00:00:00Z",
  });
  const realError = console.error;
  let calls = 0;
  console.error = () => {
    calls++;
    throw new Error("stderr exploded");
  };
  try {
    const out = nativeSubagents([row("torn-1") as never]);
    expect(out).toHaveLength(1);
    expect([out[0]!.kind, out[0]!.description]).toEqual(["subagent", torn]);
    expect(out[0]!.result).toBe("plain result");
    expect(calls).toBe(1);
    const again = nativeSubagents([row("torn-2") as never]);
    expect(again[0]!.description).toBe(torn);
    expect(calls).toBe(1);
  } finally {
    console.error = realError;
  }
});
