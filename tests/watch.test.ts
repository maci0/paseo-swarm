import { afterEach, expect, mock, test } from "bun:test";

// client/overview.tsx (doneAndLatest below) imports react-native; stub it here so
// this file passes standalone, not only when another suite leaks its mock first
// (same stub as tests/narrator.test.ts). Registered before any dynamic import.
mock.module("react-native", () => reactNativeStub)
mock.module("@getpaseo/plugin/client/ui", () => pluginUiStub)
// Same leak one module over: client/overview.tsx reaches the real plugin
// client here (its build lacks useActionScope, which client/screens.tsx
// imports), and in a shared serial process the cached real module wins
// over every later file's mock, failing their screens imports with
// "Export named 'useActionScope' not found". Register the superset stub
// first so the cache holds it whichever file runs first. The stub has no
// effect under --parallel --isolate, where each file gets a fresh process.
mock.module("@getpaseo/plugin/client", () => pluginClientStub)
import { chmodSync, mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { exchange, seenRpc, swarm, swarmSummary, type Swarm } from "../shared/swarm";
import { type AgySwarmUpdate, watchAgyList, watchAgySwarm } from "../server/agy-watch";
import { parseAgySwarm, readAgySwarms } from "../server/agy";
import { nativeSubagents, oneLine } from "../server/native";
import { framePayload, navigateAction, narratorDocument } from "../shared/narrator";
import { captureTimerDelays, clearRoots, trackedRoot, waitFor, pluginClientStub, pluginUiStub, reactNativeStub } from "./scratch";

/** Upper bound for an expected event. A wait ends when the event arrives, so only a busy host gets near it. */
const EVENT_MS = 10_000;

const scratchRoots: string[] = [];
const makeRoot = () => trackedRoot(scratchRoots, "watch-");

afterEach(() => clearRoots(scratchRoots));

// Stacked Date.parse capture: one dispatcher fans each parse out to every
// active capture, restored in any order without stranding another capture
// (the blind per-test write-back killed a still-active sibling capture
// installed earlier). Mirrors captureTimerDelays in tests/scratch.ts.
interface ParseCapture { count: (stamp: string) => void }
const parseCaptures: ParseCapture[] = [];
let preCaptureParse: typeof Date.parse | null = null;
const dispatchCapturedParse = ((stamp: string) => {
  for (const c of [...parseCaptures]) c.count(stamp);
  return (preCaptureParse ?? Date.parse)(stamp);
}) as typeof Date.parse;
function captureDateParse(count: (stamp: string) => void): () => void {
  const capture: ParseCapture = { count };
  if (parseCaptures.length === 0) {
    preCaptureParse = Date.parse;
    Date.parse = dispatchCapturedParse;
  }
  parseCaptures.push(capture);
  let restored = false;
  return () => {
    if (restored) return;
    restored = true;
    const at = parseCaptures.indexOf(capture);
    if (at >= 0) parseCaptures.splice(at, 1);
    if (parseCaptures.length === 0 && preCaptureParse !== null) {
      if (Date.parse === dispatchCapturedParse) Date.parse = preCaptureParse;
      preCaptureParse = null;
    }
  };
}

const COORD = "11111111-1111-4111-8111-111111111111";
const WORKER = "22222222-2222-4222-8222-222222222222";
const SWARM_ID = `agy:antigravity-cli:${COORD}`;

function writeSwarmFixture(root: string, conv: string, title: string, workerConv = WORKER) {
  const brain = join(root, "antigravity-cli", "brain");
  const dir = join(brain, conv, ".system_generated", "swarm");
  const logs = join(brain, workerConv, ".system_generated", "logs");
  mkdirSync(dir, { recursive: true });
  mkdirSync(logs, { recursive: true });
  writeFileSync(
    join(dir, "members.json"),
    JSON.stringify({
      title,
      members: {
        coordinator: { conversation_id: conv, model: "m1", role: "Coordinator", wake_mode: "mentions" },
        worker: { conversation_id: workerConv, model: "m1", wake_mode: "working" },
      },
    }),
  );
  writeFileSync(
    join(dir, "board.jsonl"),
    `${JSON.stringify({ seq: 1, agent: "coordinator", text: "@worker start", time: "2026-12-10 10:00:00", kind: "brief" })}\n`,
  );
  // Idle transcript for worker by default (finished turn, no tool calls).
  writeFileSync(join(logs, "transcript.jsonl"), `${JSON.stringify({ type: "PLANNER_RESPONSE", tool_calls: [] })}\n`);
  return { brain, dir, logs };
}

test("watchAgySwarm pushes on file change, does zero reads when unchanged, and stops watching on cleanup", async () => {
  const root = makeRoot();
  const { dir, logs } = writeSwarmFixture(root, COORD, "alpha");
  const updates: AgySwarmUpdate[] = [];
  let reads = 0;

  const stop = watchAgySwarm(SWARM_ID, (u) => updates.push(u), {
    root,
    debounceMs: 20,
    onRead: () => {
      reads++;
    },
  });

  try {
    expect(updates).toHaveLength(1);
    expect(updates[0]?.swarm?.posts).toHaveLength(1);
    expect(reads).toBe(1);

    // Unchanged swarm: no reads and no pushes over a quiet window. Poll with
    // the shared waitFor (whose timeout doubles as the window) instead of a
    // bare Bun.sleep: a sleep-only window states no bound, so its length --
    // and whether any fs event could fire inside it -- is invisible to the
    // reader; the named timeout is the window, and expiry is the pass.
    await expect(waitFor(() => reads > 1 || updates.length > 1, 250, "quiet-window reads or pushes on an unchanged swarm")).rejects.toThrow("timed out");
    expect(reads).toBe(1);
    expect(updates).toHaveLength(1);

    // Append a board post: change reaches the subscriber.
    writeFileSync(
      join(dir, "board.jsonl"),
      [
        { seq: 1, agent: "coordinator", text: "@worker start", time: "2026-12-10 10:00:00", kind: "brief" },
        { seq: 2, agent: "worker", text: "[done] @coordinator ready", time: "2026-12-10 10:01:00" },
      ]
        .map((l) => JSON.stringify(l))
        .join("\n") + "\n",
    );
    await waitFor(() => updates.length >= 2);
    expect(updates.at(-1)?.swarm?.posts).toHaveLength(2);
    const readsAfterBoard = reads;

    // Update worker transcript to working: reaches the subscriber too.
    writeFileSync(
      join(logs, "transcript.jsonl"),
      `${JSON.stringify({ type: "PLANNER_RESPONSE", tool_calls: [{ name: "read_file", args: { Path: "/a/b.ts" } }] })}\n`,
    );
    await waitFor(() => updates.at(-1)?.swarm?.members.find((m) => m.name === "worker")?.state === "working");
    expect(updates.at(-1)?.swarm?.members.find((m) => m.name === "worker")?.activity).toBe("Read b.ts");
    // Exact work count, not >: one refresh per delivered change. A loose bound passes a
    // watcher that re-reads the whole swarm per poll (the cost this test guards against).
    expect(reads).toBe(readsAfterBoard + 1);
  } finally {
    stop();
  }

  // After stop(), further file changes cause zero reads. The window is the
  // named waitFor timeout (expiry is the pass), not a bare sleep.
  const readsAtStop = reads;
  const countAtStop = updates.length;
  writeFileSync(join(dir, "board.jsonl"), "");
  await expect(waitFor(() => reads > readsAtStop || updates.length > countAtStop, 150, "reads or pushes after stop()")).rejects.toThrow("timed out");
  expect(reads).toBe(readsAtStop);
  expect(updates.length).toBe(countAtStop);
});

test("watchAgySwarm raises stuck alert at its deadline with no file change", async () => {
  const root = makeRoot();
  const { logs } = writeSwarmFixture(root, COORD, "stuck-check");
  // Active tool call so idle === false (working).
  writeFileSync(
    join(logs, "transcript.jsonl"),
    `${JSON.stringify({ type: "PLANNER_RESPONSE", tool_calls: [{ name: "read_file", args: { Path: "/x.ts" } }] })}\n`,
  );

  const updates: AgySwarmUpdate[] = [];
  let reads = 0;
  // Capture the deadline delay handed to setTimeout instead of judging only the
  // wall-clock arrival of the stuck alert: a short waitFor on a short stuck
  // deadline false-fails an unchanged build when a loaded runner stalls timers
  // past the bound, and a stuck alert that arrives via a flattened debounce
  // timer would pass. Fire captured timers promptly (5 ms) so the alert still
  // arrives through the real refresh loop; the captured delay is the verdict
  // (same pattern as the settle-deadline test below).
  const { delays, restore: restoreTimers } = captureTimerDelays();
  let stop: ReturnType<typeof watchAgySwarm> | undefined;
  try {
    stop = watchAgySwarm(SWARM_ID, (u) => updates.push(u), {
      root,
      debounceMs: 20,
      // Long enough for the first read to finish before the deadline, also on a loaded host.
      stuckMs: 1500,
      onRead: () => {
        reads++;
      },
    });
    expect(updates).toHaveLength(1);
    expect(updates[0]?.swarm?.members.find((m) => m.name === "worker")?.alert).toBeNull();
    // No file write happens; the deadline timer fires and marks the worker stuck.
    // Accelerated, each refresh re-arms the same deadline with a shrinking delay
    // until it passes, so arrival takes many firings, not one 1550 ms wait.
    await waitFor(() => updates.at(-1)?.swarm?.members.find((m) => m.name === "worker")?.alert === "stuck", EVENT_MS);
    // First timer armed is the stuck deadline (the initial refresh is synchronous):
    // stuckMs (1500) + DEADLINE_PAD_MS (50) less the few ms since the fixture write,
    // so it exceeds the 20 ms debounce and never the 1550 ms construction bound —
    // a flattened debounce or the default stuck span fails here on any runner load.
    expect(typeof delays[0] === "number" && delays[0] > 20 && delays[0] <= 1550, `delays=${JSON.stringify(delays)}`).toBe(true);
    const readsAtStuck = reads;
    const delaysAtStuck = delays.length;
    // Once stuck, no further timers run: any re-arm would fire within the
    // 5 ms acceleration and read again inside this window. The window is the
    // named waitFor timeout (expiry is the pass), not a bare sleep; a re-arm
    // is itself a captured setTimeout, so the predicate can only turn true
    // if a timer was armed again.
    await expect(waitFor(() => reads > readsAtStuck || delays.length > delaysAtStuck, 250, "re-armed timer after stuck alert")).rejects.toThrow("timed out");
    expect(reads).toBe(readsAtStuck);
    expect(delays.length).toBe(delaysAtStuck);
  } finally {
    restoreTimers();
    stop?.();
  }
});

test("watchAgySwarm raises settled tool-error alert at its deadline with no file change", async () => {
  const root = makeRoot();
  const { logs } = writeSwarmFixture(root, COORD, "settle-check");
  writeFileSync(
    join(logs, "transcript.jsonl"),
    [
      { type: "PLANNER_RESPONSE", tool_calls: [{ name: "run_command" }] },
      { type: "TOOL_RESULT", status: "ERROR", error: "429 quota exceeded" },
    ]
      .map((l) => JSON.stringify(l))
      .join("\n") + "\n",
  );

  const updates: AgySwarmUpdate[] = [];
  // The delay handed to setTimeout is the verdict: the deadline, not the 20 ms debounce or the stuck deadline,
  // drove the alert. Captured timers fire after 5 ms and re-arm until the step has settled.
  const { delays, restore: restoreTimers } = captureTimerDelays();
  let stop: ReturnType<typeof watchAgySwarm> | undefined;
  try {
    stop = watchAgySwarm(SWARM_ID, (u) => updates.push(u), {
      root,
      debounceMs: 20,
      settleMs: 1500,
      stuckMs: 60_000,
    });
    expect(updates[0]?.swarm?.members.find((m) => m.name === "worker")?.alert).toBeNull();
    await waitFor(() => updates.at(-1)?.swarm?.members.find((m) => m.name === "worker")?.alert === "quota", EVENT_MS);
    stop();
    stop = undefined;
    // Armed at settleMs + DEADLINE_PAD_MS (1550) less the time since the fixture write, which a busy host stretches.
    const longest = Math.max(...delays.filter((d) => typeof d === "number"));
    expect(longest, `delays=${JSON.stringify(delays.slice(0, 5))}`).toBeGreaterThan(200);
    expect(longest).toBeLessThanOrEqual(1550);
  } finally {
    restoreTimers();
    stop?.();
  }
});

test("watchAgyList scans once, does zero reads while idle, and discovers new swarms", async () => {
  const root = makeRoot();
  writeSwarmFixture(root, COORD, "first");
  // Unrelated non-swarm conversation folders that must never be re-scanned.
  for (let i = 0; i < 10; i++) {
    mkdirSync(join(root, "antigravity-cli", "brain", `00000000-0000-4000-8000-00000000000${i}`), { recursive: true });
  }

  let scans = 0;
  const readIds: string[] = [];
  const snapshots: Swarm[][] = [];

  const stop = watchAgyList((list) => snapshots.push(list), {
    root,
    debounceMs: 20,
    onScan: () => {
      scans++;
    },
    onRead: (id) => readIds.push(id),
  });

  try {
    expect(scans).toBe(1);
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]?.map((s) => s.title)).toEqual(["first"]);

    // Quiet window: zero scans and zero reads. The window is the named
    // waitFor timeout (expiry is the pass), not a bare sleep.
    const readsBefore = readIds.length;
    await expect(waitFor(() => scans > 1 || readIds.length > readsBefore, 250, "quiet-window scans or reads")).rejects.toThrow("timed out");
    expect(scans).toBe(1);
    expect(readIds.length).toBe(readsBefore);

    // Create a brand new swarm conversation under brain/.
    const secondConv = "33333333-3333-4333-8333-333333333333";
    const secondWorker = "44444444-4444-4444-8444-444444444444";
    writeSwarmFixture(root, secondConv, "second", secondWorker);

    await waitFor(() => (snapshots.at(-1)?.length ?? 0) === 2);
    expect(snapshots.at(-1)?.map((s) => s.title).sort()).toEqual(["first", "second"]);
    // Discovery did not trigger another full brain scan.
    expect(scans).toBe(1);
  } finally {
    stop();
  }
});

test("watchAgySwarm follows a member whose transcript folder appears after its roster entry", async () => {
  const root = makeRoot();
  const { brain } = writeSwarmFixture(root, COORD, "late logs");
  rmSync(join(brain, WORKER), { recursive: true });
  const updates: AgySwarmUpdate[] = [];
  const activity = () => updates.at(-1)?.swarm?.members.find((m) => m.name === "worker")?.activity;
  const stop = watchAgySwarm(SWARM_ID, (u) => updates.push(u), { root, debounceMs: 5 });
  try {
    const logs = join(brain, WORKER, ".system_generated", "logs");
    mkdirSync(logs, { recursive: true });
    for (const name of ["first", "second"]) {
      writeFileSync(join(logs, "transcript.jsonl"), `${JSON.stringify({ type: "PLANNER_RESPONSE", tool_calls: [{ name }] })}\n`);
      await waitFor(() => activity() === name, EVENT_MS, `activity ${name}`);
    }
  } finally {
    stop();
  }
});

test("watchAgySwarm reads again when a file changes between its first read and its watch", async () => {
  const root = makeRoot();
  const { dir } = writeSwarmFixture(root, COORD, "before");
  const updates: AgySwarmUpdate[] = [];
  let writes = 0;
  const stop = watchAgySwarm(SWARM_ID, (u) => updates.push(u), {
    root,
    debounceMs: 5,
    // Read after members.json and before the watches go in.
    get settleMs() {
      if (writes++ === 0) writeFileSync(join(dir, "members.json"), JSON.stringify({ title: "after", members: { coordinator: { role: "coordinator" } } }));
      return undefined;
    },
  });
  try {
    expect(updates.at(-1)?.swarm?.title).toBe("before");
    await waitFor(() => updates.at(-1)?.swarm?.title === "after", EVENT_MS, "the write before the watch");
  } finally {
    stop();
  }
});

test("watchAgySwarm keeps following a swarm folder deleted and made again at once", async () => {
  const root = makeRoot();
  const { dir } = writeSwarmFixture(root, COORD, "one");
  const updates: AgySwarmUpdate[] = [];
  const stop = watchAgySwarm(SWARM_ID, (u) => updates.push(u), { root, debounceMs: 20 });
  try {
    rmSync(dir, { recursive: true });
    for (const title of ["two", "three"]) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "members.json"), JSON.stringify({ title, members: { coordinator: { role: "coordinator" } } }));
      await waitFor(() => updates.at(-1)?.swarm?.title === title, EVENT_MS, `title ${title}`);
    }
  } finally {
    stop();
  }
});

test("watchAgySwarm sees the send log of a conversation folder spelled in upper case", async () => {
  const root = makeRoot();
  const conv = "ABCDEF11-1111-4111-8111-111111111111";
  writeSwarmFixture(root, conv, "upper");
  const sendLogs = join(root, "sends");
  mkdirSync(sendLogs);
  const updates: AgySwarmUpdate[] = [];
  const stop = watchAgySwarm(`agy:antigravity-cli:${conv}`, (u) => updates.push(u), { root, sendLogs, debounceMs: 5 });
  try {
    writeFileSync(join(sendLogs, `${conv.toLowerCase()}.jsonl`), `${JSON.stringify({ event: "sent", text: "hi", at: 1 })}\n`);
    await waitFor(() => updates.at(-1)?.exchange?.text === "hi", EVENT_MS, "the sent message");
  } finally {
    stop();
  }
});

test("watchAgySwarm falls back to watching the narrator's view when the swarm folder's copy goes", async () => {
  const root = makeRoot();
  const { brain, dir } = writeSwarmFixture(root, COORD, "views");
  writeFileSync(join(dir, "members.json"), JSON.stringify({ members: { coordinator: { role: "coordinator", conversation_id: COORD }, narrator: { role: "narrator", conversation_id: WORKER } } }));
  const view = (headline: string) => JSON.stringify({ as_of_seq: 1, headline });
  const viewDir = join(brain, WORKER, "swarm_view");
  mkdirSync(viewDir);
  writeFileSync(join(viewDir, "view.json"), view("narrator one"));
  writeFileSync(join(dir, "view.json"), view("local"));
  const updates: AgySwarmUpdate[] = [];
  const headline = () => updates.at(-1)?.swarm?.overview?.headline;
  const stop = watchAgySwarm(SWARM_ID, (u) => updates.push(u), { root, debounceMs: 5 });
  try {
    expect(headline()).toBe("local");
    rmSync(join(dir, "view.json"));
    await waitFor(() => headline() === "narrator one", EVENT_MS, "fallback view");
    writeFileSync(join(viewDir, "view.json"), view("narrator two"));
    await waitFor(() => headline() === "narrator two", EVENT_MS, "narrator view update");
  } finally {
    stop();
  }
});

test("watchAgySwarm shows a swarm whose member's transcript folder is locked", () => {
  const root = makeRoot();
  const { logs } = writeSwarmFixture(root, COORD, "locked logs");
  chmodSync(logs, 0o000);
  const updates: AgySwarmUpdate[] = [];
  const stop = watchAgySwarm(SWARM_ID, (u) => updates.push(u), { root, debounceMs: 5 });
  try {
    expect(updates.at(-1)?.swarm?.title).toBe("locked logs");
  } finally {
    stop();
    chmodSync(logs, 0o700);
  }
});

test("a view.json that is there but cannot be read keeps the last good view, marked stale", () => {
  const root = makeRoot();
  const { dir } = writeSwarmFixture(root, COORD, "unreadable view");
  const view = join(dir, "view.json");
  const overview = () => readAgySwarms(root, SWARM_ID)[0]?.overview;
  writeFileSync(view, JSON.stringify({ headline: "good" }));
  expect(overview()).toMatchObject({ headline: "good", stale: false });
  chmodSync(view, 0o000);
  expect(overview()).toMatchObject({ headline: "good", stale: true });
  rmSync(view);
  expect(overview()).toBeNull();
});

test("watchAgyList finds the first swarm of a new product and of a new remote actor", async () => {
  const root = makeRoot();
  const snapshots: Swarm[][] = [];
  const ids = () => snapshots.at(-1)?.map((s) => s.id).sort();
  const stop = watchAgyList((list) => snapshots.push(list), { root, debounceMs: 5 });
  const put = (dir: string, title: string) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "members.json"), JSON.stringify({ title, members: { coordinator: { role: "coordinator" } } }));
  };
  try {
    // brain/ created well after its product folder was noticed.
    mkdirSync(join(root, "antigravity"));
    await expect(waitFor(() => snapshots.length > 1, 60, "no swarm yet")).rejects.toThrow("timed out");
    const brain = join(root, "antigravity", "brain");
    put(join(brain, COORD, ".system_generated", "swarm"), "flat");
    await waitFor(() => ids()?.length === 1, EVENT_MS, "first flat swarm");
    put(join(brain, "v1", "realm", "actor", "conv", ".system_generated", "swarm"), "remote");
    await waitFor(() => ids()?.length === 2, EVENT_MS, "first remote swarm");
    expect(ids()).toEqual([`agy:antigravity:${COORD}`, "agy:antigravity:v1/realm/actor/conv"]);
  } finally {
    stop();
  }
});

test("watchAgyList attaches a swarm written while its conversation's watch moves down a level", async () => {
  const root = makeRoot();
  const conv = join(root, "antigravity", "brain", COORD);
  mkdirSync(conv, { recursive: true });
  const snapshots: Swarm[][] = [];
  const stop = watchAgyList((list) => snapshots.push(list), { root, debounceMs: 100 });
  try {
    mkdirSync(join(conv, ".system_generated"));
    // The hit on .system_generated is in, the re-watch it schedules is not: nothing watches swarm/ yet.
    await expect(waitFor(() => false, 30, "event delivery")).rejects.toThrow("timed out");
    const dir = join(conv, ".system_generated", "swarm");
    mkdirSync(dir);
    writeFileSync(join(dir, "members.json"), JSON.stringify({ members: { coordinator: { role: "coordinator" } } }));
    await waitFor(() => snapshots.at(-1)?.length === 1, EVENT_MS, "swarm attach");
  } finally {
    stop();
  }
});

test("watchAgyList sees /swarm start in the most recently used of many older conversations", async () => {
  const root = makeRoot();
  const brain = join(root, "antigravity-cli", "brain");
  const convs = Array.from({ length: 80 }, (_, i) => `${String(i).padStart(8, "0")}-1111-4111-8111-111111111111`);
  // Used in creation order, but for one early conversation whose transcript is the newest file of all.
  convs.forEach((conv, i) => {
    mkdirSync(join(brain, conv), { recursive: true });
    utimesSync(join(brain, conv), 1_000_000 + i, 1_000_000 + i);
  });
  const logs = join(brain, convs[3]!, ".system_generated", "logs");
  mkdirSync(logs, { recursive: true });
  writeFileSync(join(logs, "transcript.jsonl"), "");
  utimesSync(join(brain, convs[3]!), 1, 1);
  const snapshots: Swarm[][] = [];
  const stop = watchAgyList((list) => snapshots.push(list), { root, debounceMs: 5 });
  try {
    const recent = [convs[3]!, ...convs.slice(-63)];
    for (const conv of recent) {
      const dir = join(brain, conv, ".system_generated", "swarm");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "members.json"), JSON.stringify({ members: { coordinator: { role: "coordinator" } } }));
    }
    await waitFor(() => snapshots.at(-1)?.length === recent.length, EVENT_MS, "every recent conversation's swarm");
  } finally {
    stop();
  }
});

test("watchAgyList finds same-named conversations two remote actors create at once", async () => {
  const root = makeRoot();
  const realm = join(root, "antigravity", "brain", "v1", "realm");
  const actors = ["ann", "bob"];
  for (const actor of actors) mkdirSync(join(realm, actor), { recursive: true });
  const snapshots: Swarm[][] = [];
  const stop = watchAgyList((list) => snapshots.push(list), { root, debounceMs: 20 });
  try {
    for (const actor of actors) {
      const dir = join(realm, actor, "conv", ".system_generated", "swarm");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "members.json"), JSON.stringify({ members: { coordinator: { role: "coordinator" } } }));
    }
    await waitFor(() => snapshots.at(-1)?.length === 2, EVENT_MS, "both actors' swarms");
  } finally {
    stop();
  }
});

test("watchAgyList ignores new v1/v2 leaf folders whose names contain '..'", async () => {
  const root = makeRoot();
  const brain = join(root, "antigravity", "brain");
  const v1Actor = join(brain, "v1", "realm", "user@example.com");
  const v2Hint = join(brain, "v2", "realm", "user@example.com", "hint-1");
  mkdirSync(v1Actor, { recursive: true });
  mkdirSync(v2Hint, { recursive: true });
  const snapshots: Swarm[][] = [];
  const ids = () => snapshots.at(-1)?.map((s) => s.id).sort() ?? [];
  const stop = watchAgyList((list) => snapshots.push(list), { root, debounceMs: 10 });
  const put = (base: string, leaf: string) => {
    const dir = join(base, leaf, ".system_generated", "swarm");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "members.json"), JSON.stringify({ members: { coordinator: { role: "coordinator" } } }));
  };
  try {
    put(v1Actor, "bad..v1");
    put(v1Actor, "good-v1");
    put(v2Hint, "bad..v2");
    put(v2Hint, "good-v2");
    const want = [
      "agy:antigravity:v1/realm/user@example.com/good-v1",
      "agy:antigravity:v2/realm/user@example.com/hint-1/good-v2",
    ];
    await waitFor(() => want.every((id) => ids().includes(id)), EVENT_MS, "valid v1 and v2 swarms");
    expect(ids()).toEqual(want);
  } finally {
    stop();
  }
});

// Concurrency regressions for the narrator shim/payload (kept here: watch/narrator scope).
const N_ROSTER = JSON.stringify({ members: { coordinator: { role: "coordinator" }, writer: { role: "worker" }, narrator: { role: "narrator" } } });
const N_BOARD = [1, 2, 3].map((seq) => JSON.stringify({ seq, agent: "writer", text: "post " + seq })).join("\n");
const N_VIEW = JSON.stringify({ as_of_seq: 3, headline: "on track", attention: [{ id: "a1", kind: "review", severity: "med", title: "T", refs: [{ seq: 2 }] }], workstreams: [{ id: "w1", title: "W", owners: ["writer"], state: "active", note: "n", refs: [{ seq: 3 }] }] });
const narratorSwarm = () => parseAgySwarm("x", N_ROSTER, N_BOARD, undefined, () => ({ path: "mem:t", text: N_VIEW, html: "<p>hi</p>", fileOk: () => false }))!;

test("framePayload copies mutable containers so page-side mutation cannot corrupt the swarm", () => {
  const s = narratorSwarm();
  const p = framePayload(s)!;
  (p.view.attention[0]!.refs as { seq: number }[]).push({ seq: 999 });
  expect(s.overview!.attention[0]!.refs).toHaveLength(1);
  (p.view.workstreams[0]!.owners as string[]).push("evil");
  expect(s.overview!.workstreams[0]!.owners).toEqual(["writer"]);
});

test("a DATA_UPDATE re-entered mid-dispatch is queued: every subscriber sees each generation once, in order", () => {
  const s = narratorSwarm();
  const p = framePayload(s)!;
  const doc = narratorDocument("<p>page</p>", p, {});
  const shimStart = doc.indexOf("<script>") + "<script>".length;
  const shim = doc.slice(shimStart, doc.indexOf("</script>", shimStart));
  const listeners: ((e: { data: unknown }) => void)[] = [];
  const win = {
    parent: { postMessage: () => {} },
    addEventListener: (n: string, f: (e: { data: unknown }) => void) => { if (n === "message") listeners.push(f); },
  } as unknown as { narrator: { onData: (fn: (d: { headline: string }) => void) => void; data: { headline: string } } };
  const fakeDoc = { getElementById: () => ({ textContent: JSON.stringify(p) }), documentElement: { style: { setProperty: () => {} } } };
  new Function("window", "document", shim)(win, fakeDoc);
  const dispatch = (headline: string) => listeners[0]!({ data: { type: "DATA_UPDATE", view: { ...p.view, headline }, meta: p.meta } });
  const seen: string[] = [];
  let nested = false;
  win.narrator.onData((d) => { seen.push("A:" + d.headline); if (d.headline === "gen1" && !nested) { nested = true; dispatch("gen2"); } });
  win.narrator.onData((d) => seen.push("B:" + d.headline));
  seen.length = 0;
  dispatch("gen1");
  expect(seen).toEqual(["A:gen1", "B:gen1", "A:gen2", "B:gen2"]);
  expect(win.narrator.data.headline).toBe("gen2");
});
test("framePayload head is the largest valid seq, never a fractional/unsafe trailing control", () => {
  const s = narratorSwarm();
  const bogus = {
    ...s,
    posts: [{ seq: 3 }, { seq: 2.5 }, { seq: 0 }, { seq: -999 }, { seq: 2 ** 53 + 1 }, { seq: NaN }],
    controls: [{ seq: 9.5 }, { seq: -999 }, { seq: Infinity }],
  } as unknown as Swarm;
  expect(framePayload(bogus)?.meta.head).toBe(3);
  expect(framePayload({ ...bogus, posts: [], controls: [] } as unknown as Swarm)?.meta.head).toBe(0);
});

test("framePayload drops Infinity/NaN counts a view.json can carry, which JSON turns to null", () => {
  const s = narratorSwarm();
  const wild = {
    ...s,
    overview: {
      ...s.overview!,
      asOfSeq: Infinity,
      phase: { label: "P", index: Infinity, total: NaN },
      attention: [{ id: "a", kind: "fyi", severity: "low", title: "t", why: "w", refs: [{ seq: 2 ** 53 + 1 }], actions: [{ type: "board_post", target: 2.5, label: "x" }] }],
    },
  } as unknown as Swarm;
  const p = framePayload(wild)!;
  expect(p.view.as_of_seq).toBe(0);
  expect(p.view.phase).toEqual({ label: "P", index: 0, total: 0 });
  expect(p.view.attention[0]?.refs).toEqual([]);
  expect(p.view.attention[0]?.actions).toEqual([]);
});

test("NAVIGATE board_post rejects spellings Number() accepts and unsafe integers", () => {
  const s = narratorSwarm();
  for (const target of ["0x2", " 2 ", "2\\n", "2e0", "2.0", "", "+2", "02", "9007199254740993", 2.5, NaN, Infinity, 2 ** 53 + 1]) {
    expect(navigateAction({ type: "board_post", target }, s)).toBeNull();
  }
  expect(navigateAction({ type: "board_post", target: "2" }, s)).toEqual({ type: "board_post", target: 2, label: "#2" });
  expect(navigateAction({ type: "board_post", target: 3 }, s)?.target).toBe(3);
});

// §2/§8: navigateAction must not scan posts/controls (headOf) for actions that never read head.
test("navigateAction scans the board only for a valid board_post target", () => {
  const s = narratorSwarm();
  let postsRead = 0;
  const posts = s.posts;
  Object.defineProperty(s, "posts", { get: () => (postsRead++, posts) });
  expect(navigateAction({ type: "url", target: "https://example.com/x" }, s)?.type).toBe("url");
  expect(navigateAction({ type: "board_post", target: "0x2" }, s)).toBeNull();
  expect(postsRead).toBe(0);
  expect(navigateAction({ type: "board_post", target: 3 }, s)?.target).toBe(3);
  // Exact read count, not >0: a valid board_post reads posts once — the
  // membership scan `s.posts.some((p) => p.seq === seq)` in navigateAction.
  // One read proves the scan ran (zero would mean the verdict came from
  // headOf alone, which also admits control-only seqs and gaps); more would
  // mean a rescan per post. (The former tail-check headOf read is gone:
  // seriesHead now always scans, so headOf is no longer the membership test.)
  expect(postsRead).toBe(1);
  // A valid target with no matching post needs the same one read and returns null.
  expect(navigateAction({ type: "board_post", target: 999 }, s)).toBeNull();
  expect(postsRead).toBe(2);
});

test("swarm schema refuses fractional, negative and unsafe seq/count/stamp numbers", () => {
  const post = (seq: unknown) => ({ seq, from: "a", to: [], all: false, via: [], text: "hi", time: "", brief: false, channel: "" });
  const base = { id: "x", source: "paseo", title: "t", workspace: "w", coordinator: "c", members: [], posts: [post(1)], controls: [], overview: null, plan: null, narratorPage: null, canSend: true };
  expect(swarm.safeParse(base).success).toBe(true);
  for (const seq of [2.5, -1, 0, 2 ** 53, Number.NaN, Number.POSITIVE_INFINITY]) {
    expect(swarm.safeParse({ ...base, posts: [post(seq)] }).success).toBe(false);
    expect(swarm.safeParse({ ...base, controls: [{ seq, from: "a", text: "x", time: "", channel: "" }] }).success).toBe(false);
  }
  expect(swarm.safeParse({ ...base, posts: [post(2 ** 53 - 1)] }).success).toBe(true);
  for (const at of [-5, 1.5, Number.NaN, 2 ** 53]) {
    expect(exchange.safeParse({ text: "", at, reply: null, error: null, working: false }).success).toBe(false);
  }
  expect(exchange.safeParse({ text: "", at: Date.now(), reply: null, error: null, working: false }).success).toBe(true);
  expect(seenRpc.output.safeParse({ previous: 2.5 }).success).toBe(false);
  expect(seenRpc.output.safeParse({ previous: null }).success).toBe(true);
  const summary = { id: "x", source: "paseo", title: "t", workspace: "w", coordinator: "c", members: 1, working: 0, needsYou: 0, alerts: 0, posts: 0, updated: "", providers: [], party: [] };
  expect(swarmSummary.safeParse(summary).success).toBe(true);
  expect(swarmSummary.safeParse({ ...summary, members: 1.5 }).success).toBe(false);
  const overview = narratorSwarm().overview!;
  expect(swarm.safeParse({ ...base, overview: { ...overview, phase: { label: "P", index: -1, total: 2 } } }).success).toBe(false);
  expect(swarm.safeParse({ ...base, overview: { ...overview, workstreams: [{ ...overview.workstreams[0]!, progress: { done: 1.5, total: 2 } }] } }).success).toBe(false);
  expect(swarm.safeParse({ ...base, overview: { ...overview, workstreams: [{ ...overview.workstreams[0]!, progress: { done: 1, total: 0 } }] } }).success).toBe(false);
});

// The wire enums above were only refused on numbers: a dropped/renamed enum member is a
// silent contract break (client switches on state/alert/source forever). Every declared
// value must parse, and near-miss spellings must refuse, on member, summary source and
// the action URL protocol (https only, never http).
test("swarm wire enums accept exactly their declared values and refuse near misses", async () => {
  const { member, viewAction } = await import("../shared/swarm");
  const base = { id: "x", source: "paseo", title: "t", workspace: "w", coordinator: "c", members: [], posts: [], controls: [], overview: null, plan: null, narratorPage: null, canSend: true };
  const summary = { id: "x", source: "paseo", title: "t", workspace: "w", coordinator: "c", members: 1, working: 0, needsYou: 0, alerts: 0, posts: 0, updated: "", providers: [], party: [] };
  const memberBase = {
    name: "a", role: "r", model: "m", state: "working", last: "", agentId: null, provider: "p",
    native: false, needsYou: false, support: false, alert: null, activity: "", unread: null, channels: null,
  };
  for (const state of ["working", "waiting", "killed"]) {
    expect(member.safeParse({ ...memberBase, state }).success, state).toBe(true);
  }
  for (const state of ["Working", "idle", "running", "", null]) {
    expect(member.safeParse({ ...memberBase, state }).success, String(state)).toBe(false);
  }
  for (const alert of ["error", "quota", "stuck", null]) {
    expect(member.safeParse({ ...memberBase, alert }).success, String(alert)).toBe(true);
  }
  for (const alert of ["warning", "Error", "", "quota-exceeded", 0]) {
    expect(member.safeParse({ ...memberBase, alert }).success, String(alert)).toBe(false);
  }
  for (const source of ["antigravity", "paseo"]) {
    expect(swarm.safeParse({ ...base, source }).success, source).toBe(true);
    expect(swarmSummary.safeParse({ ...summary, source }).success, source).toBe(true);
  }
  for (const source of ["agy", "cli", "Paseo", ""]) {
    expect(swarm.safeParse({ ...base, source }).success, source).toBe(false);
    expect(swarmSummary.safeParse({ ...summary, source }).success, source).toBe(false);
  }
  expect(viewAction.safeParse({ type: "url", target: "https://example.com/x", label: "ok" }).success).toBe(true);
  for (const bad of ["http://example.com/x", "ftp://example.com/x", "javascript:alert(1)"]) {
    expect(viewAction.safeParse({ type: "url", target: bad, label: "x" }).success, bad).toBe(false);
  }
  // A fractional/unsafe member unread count refuses while 0 and the max safe int pass:
  // the same count() guard the summary fields use, on the per-member field the list UI trusts.
  for (const bad of [-1, 1.5, Number.NaN, 2 ** 53]) {
    expect(member.safeParse({ ...memberBase, unread: bad }).success, String(bad)).toBe(false);
  }
  for (const good of [0, 1, 2 ** 53 - 1]) {
    expect(member.safeParse({ ...memberBase, unread: good }).success, String(good)).toBe(true);
  }
});

// oneLine fast path must equal its slow-path transforms on every whitespace spelling, not
// only on double spaces: a single tab/newline/NBSP between words folds to one ordinary space.
test("oneLine folds every whitespace spelling to a single space", () => {
  const tick = String.fromCharCode(96);
  // Hoisted out of `reference`: it runs per whitespace/string case below, and
  // compiling both patterns per call paid construction 160x for two constants.
  const tickRe = new RegExp(tick + "([^" + tick + "]+)" + tick, "g");
  const boldRe = new RegExp("\\*\\*([^*]+)\\*\\*", "g");
  const reference = (s: string) => s.replace(tickRe, "$1").replace(boldRe, "$1").replace(/\s+/g, " ").trim();
  const whitespace = [" ", "\t", "\n", "\r", "\v", "\f", "\u00a0", "\u1680", "\u2000", "\u2003", "\u2028", "\u2029", "\u202f", "\u205f", "\u3000", "\ufeff"];
  for (const w of whitespace) {
    for (const s of ["a" + w + "b", "Read" + w + "lexer.rs", "a" + w + "b" + w + "c", w + "a" + w, "a" + w + w + "b"]) {
      expect(oneLine(s)).toBe(reference(s));
    }
  }
  expect(oneLine("Read lexer.rs")).toBe("Read lexer.rs");
  expect(oneLine("a\tb\tc")).toBe("a b c");
});

// boardModel counts and seqs: NaN compared false both ways and vanished an ask, Infinity
// never answered, and fractional/unsafe progress copied verbatim (JSON turns Inf/NaN to null).
test("boardModel drops unsafe seqs and progress counts instead of comparing or copying them", async () => {
  const { boardModel } = await import("../shared/tasks");
  const base = { id: "x", source: "paseo", title: "t", workspace: "w", coordinator: "c", members: [{ name: "c", state: "waiting", alert: null, support: false, needsYou: false }, { name: "a", state: "waiting", alert: null, support: false, needsYou: false }], posts: [], controls: [], overview: null, plan: null, narratorPage: null, canSend: true } as unknown as Swarm;
  const post = (seq: number, from: string, to: string[], text: string) => ({ seq, from, to, all: false, via: [], text, time: "", brief: false, channel: "" });
  for (const seq of [Number.NaN, Number.POSITIVE_INFINITY, 1.5, -1, 0, 2 ** 53]) {
    const m = boardModel({ ...base, posts: [post(seq, "a", ["c"], "q?"), post(5, "c", ["a"], "sure")] });
    expect([...m.waiting]).toEqual([]);
  }
  expect([...boardModel({ ...base, posts: [post(1, "a", ["c"], "q?")] }).waiting]).toEqual([["a", { on: "c", seq: 1 }]]);
  expect([...boardModel({ ...base, posts: [post(1, "a", ["c"], "q?"), post(2, "c", ["a"], "sure")] }).waiting]).toEqual([]);
  const overview = narratorSwarm().overview!;
  const withProgress = (progress: unknown) => boardModel({ ...base, overview: { ...overview, workstreams: [{ ...overview.workstreams[0]!, progress }] } } as unknown as Swarm).tasks[0]?.progress;
  for (const progress of [{ done: 5, total: 0 }, { done: -1, total: 10 }, { done: 1.5, total: 10 }, { done: Number.POSITIVE_INFINITY, total: 10 }, { done: 5, total: Number.NaN }, { done: 1e21, total: 10 }]) expect(withProgress(progress)).toBeNull();
  expect(withProgress({ done: -0, total: 10 })).toEqual({ done: 0, total: 10 });
  expect(Object.is(withProgress({ done: -0, total: 10 })?.done, -0)).toBe(false);
  expect(withProgress({ done: 9, total: 4 })).toEqual({ done: 9, total: 4 });
});

// A non-finite clip length (1e999 parses to Infinity) must not disable oneLine's clip.
test("oneLine reads a non-finite max as 0, never as uncapped", () => {
  expect(oneLine("hello world", Number.POSITIVE_INFINITY)).toBe("…");
  expect(oneLine("x".repeat(200), Number.POSITIVE_INFINITY)).toBe("…");
  expect(oneLine("hello world", Number.NaN)).toBe("…");
  expect(oneLine("hello world", 5.9)).toBe("hell…");
  // Unsafe finite max (1e21, 2^53) disabled the clip the same way Infinity did.
  expect(oneLine("x".repeat(200), 1e21)).toBe("…");
  expect(oneLine("hello world", 2 ** 53)).toBe("…");
});

// boardModel task refs: an unsafe seq copied verbatim would mint a wrong post link
// downstream (shownCount floors 2.5 to #2); invalid seq refs drop, valid/member refs keep.
test("boardModel drops unsafe workstream seq refs instead of copying them", async () => {
  const { boardModel } = await import("../shared/tasks");
  const base = { id: "x", source: "paseo", title: "t", workspace: "w", coordinator: "c", members: [{ name: "c", state: "waiting", alert: null, support: false, needsYou: false }, { name: "a", state: "waiting", alert: null, support: false, needsYou: false }], posts: [], controls: [], overview: null, plan: null, narratorPage: null, canSend: true } as unknown as Swarm;
  const overview = narratorSwarm().overview!;
  const withRefs = (refs: unknown) => boardModel({ ...base, overview: { ...overview, workstreams: [{ ...overview.workstreams[0]!, refs }] } } as unknown as Swarm).tasks[0]?.refs;
  for (const seq of [2.5, -1, 0, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53]) expect(withRefs([{ seq }])).toEqual([]);
  expect(withRefs([{ seq: 2 }])).toEqual([{ seq: 2 }]);
  expect(withRefs([{ seq: 2.5 }, { seq: 3 }, { member: "a" }])).toEqual([{ seq: 3 }, { member: "a" }]);
  // Copied refs are fresh objects: mutating a task ref must not corrupt the overview's.
  const refs = withRefs([{ seq: 2 }])!;
  (refs[0] as { seq: number }).seq = 999;
  expect(overview.workstreams[0]!.refs).toEqual([{ seq: 3 }]);
});

// A lone high surrogate already in the text, right before the pair the 96-unit clip
// straddles, must not trail the clip either: one strip removed only the straddling
// half and left the earlier lone half as the last unit before the ellipsis.
test("oneLine clip drops a lone high surrogate before the straddling pair", () => {
  const clipped = oneLine("a".repeat(93) + "\uD83D" + "\uD83D\uDE00" + "b".repeat(10));
  expect(clipped).toBe("a".repeat(93) + "…");
  expect(clipped.charCodeAt(clipped.length - 2)).toBe(0x61);
});

// pick() memoizes the last JSON input string (native.ts): duplicate rows for one call
// carry the same input/output verbatim, so a repeat string must hit the memo, and
// interleaved distinct strings must still resolve to their own fields.
test("nativeSubagents resolves interleaved distinct JSON inputs correctly", () => {
  const rows = [0, 1, 2].map((i) => ({
    item: {
      type: "tool_call",
      callId: `c${i}`,
      name: "spawn_subagent",
      status: "completed",
      detail: { type: "unknown", input: JSON.stringify({ description: `desc ${i}`, agent_type: `kind${i}` }), output: JSON.stringify({ summary: `res ${i}` }) },
    },
    timestamp: "2026-12-11T10:00:00Z",
  }));
  expect(nativeSubagents([...rows, ...rows]).map((n) => [n.kind, n.description, n.result])).toEqual([
    ["kind0", "desc 0", "res 0"],
    ["kind1", "desc 1", "res 1"],
    ["kind2", "desc 2", "res 2"],
  ]);
});

// A torn (mid-write) JSON string must not poison the one-entry pick memo: publishing
// the key before parsing left the torn text memoized with the previous row's value,
// so a re-emitted torn row returned that other row's description. The repeat of the
// torn text must read as the raw fallback, twice.
test("nativeSubagents does not return another row's field for a repeated torn JSON input", () => {
  const torn = '{"description":"half';
  const row = (callId: string, input: unknown) => ({
    item: { type: "tool_call", callId, name: "spawn_subagent", status: "completed", detail: { type: "unknown", input, output: {} } },
    timestamp: "2026-12-11T10:00:00Z",
  });
  const out = nativeSubagents([
    row("b", JSON.stringify({ description: "B-desc", agent_type: "kindB" })),
    row("a", torn),
    row("a", torn),
  ]);
  expect(out.find((n) => n.callId === "b")?.description).toBe("B-desc");
  expect(out.find((n) => n.callId === "a")?.description).toBe(torn);
});

// pick() memoizes only successful parses: a malformed JSON string must fall back to
// the raw text on every read, never to the previous good row's fields. Caching the
// key before parsing served the stale value under the bad string's key.
test("nativeSubagents malformed JSON never reads the previous row's fields", () => {
  const good = {
    item: {
      type: "tool_call", callId: "g", name: "spawn_subagent", status: "completed",
      detail: { type: "unknown", input: JSON.stringify({ description: "GOOD DESC", agent_type: "goodkind" }), output: JSON.stringify({ summary: "GOOD RES" }) },
    },
    timestamp: "2026-12-11T10:00:00Z",
  };
  const badStr = '{"description": broken json';
  const bad = {
    item: {
      type: "tool_call", callId: "b", name: "spawn_subagent", status: "completed",
      detail: { type: "unknown", input: badStr, output: badStr },
    },
    timestamp: "2026-12-11T10:00:00Z",
  };
  expect(nativeSubagents([good]).map((n) => [n.kind, n.description, n.result])).toEqual([["goodkind", "GOOD DESC", "GOOD RES"]]);
  // First malformed read and a repeat of the identical malformed string (the memo-hit
  // path) both fall back to the raw text; the good row still resolves after them.
  for (const rows of [[bad], [bad, bad], [good, bad, bad, good]]) {
    for (const n of nativeSubagents(rows)) {
      if (n.callId === "b") expect([n.description, n.result]).toEqual([badStr, badStr]);
      else expect([n.kind, n.description, n.result]).toEqual(["goodkind", "GOOD DESC", "GOOD RES"]);
    }
  }
});

// nativeSubagents: a later row whose kind is the generic default (or empty for mapped
// rows) must not lock in over a named kind from any later row: the first named kind
// wins, a generic-first row is upgraded by the first named kind.
test("nativeSubagents keeps the first named kind across sparse rows", () => {
  const upgraded = nativeSubagents([
    { item: { type: "tool_call", callId: "a", name: "spawn_subagent", status: "running", detail: { type: "unknown", input: { description: "d" }, output: {} } }, timestamp: "2026-12-11T10:00:00Z" },
    { item: { type: "tool_call", callId: "a", name: "Task", status: "completed", detail: { type: "sub_agent", subAgentType: "Explore", description: "d", log: "done" } }, timestamp: "2026-12-11T10:00:01Z" },
  ]);
  expect(upgraded[0]?.kind).toBe("Explore");
  const kept = nativeSubagents([
    { item: { type: "tool_call", callId: "a", name: "Task", status: "running", detail: { type: "sub_agent", subAgentType: "Explore" } }, timestamp: "2026-12-11T10:00:00Z" },
    { item: { type: "tool_call", callId: "a", name: "spawn_subagent", status: "completed", detail: { type: "unknown", input: { agent_type: "exp" }, output: {} } }, timestamp: "2026-12-11T10:00:01Z" },
  ]);
  expect(kept[0]?.kind).toBe("Explore");
  const midNamed = nativeSubagents([
    { item: { type: "tool_call", callId: "a", name: "spawn_subagent", status: "running", detail: { type: "unknown", input: {}, output: {} } } },
    { item: { type: "tool_call", callId: "a", name: "spawn_subagent", status: "running", detail: { type: "unknown", input: { agent_type: "exp" }, output: {} } } },
    { item: { type: "tool_call", callId: "a", name: "Task", status: "completed", detail: { type: "sub_agent", subAgentType: "" } } },
  ]);
  expect(midNamed[0]?.kind).toBe("exp");
  const emptyFirst = nativeSubagents([
    { item: { type: "tool_call", callId: "a", name: "Task", status: "running", detail: { type: "sub_agent", subAgentType: "" } } },
    { item: { type: "tool_call", callId: "a", name: "spawn_subagent", status: "completed", detail: { type: "unknown", input: { agent_type: "exp" }, output: {} } } },
  ]);
  expect(emptyFirst[0]?.kind).toBe("exp");
});

// buildPaseoSwarm's per-entry native gate must collect exactly the rows nativeSubagents
// accepts on the name side: the hoisted SPAWN_TOOL (case-insensitive) is that test, so a
// mixed-case spawn/invoke/agent name yields a native member while lookalikes (extra
// suffix, prefix, trailing space) and SendMessage yield none. Reference is nativeSubagents
// itself on the same single row; a drift in either spelling fails here.
test("buildPaseoSwarm native gate matches nativeSubagents on tool-name casing and lookalikes", async () => {
  const { buildPaseoSwarm } = await import("../server/paseo");
  const agent = { id: "r000001", provider: "p", model: null, title: "r", status: "idle", labels: {}, workspace: "w" };
  const row = (name: string) => ({
    item: { type: "tool_call", callId: "c1", name, status: "completed", detail: { type: "unknown", input: { description: "d", agent_type: "exp" }, output: { summary: "res" } } },
    timestamp: "2026-12-11T10:00:00Z",
  });
  for (const name of ["spawn_subagent", "SPAWN_SUBAGENT", "Spawn_Subagent", "invoke_subagent", "INVOKE_SUBAGENT", "spawn_agent", "SPAWN_AGENT"]) {
    expect(nativeSubagents([row(name)])[0]?.callId, name).toBe("c1");
    const s = buildPaseoSwarm(agent as never, [agent] as never, new Map([["r000001", [row(name)]]]) as never);
    expect(s.members.some((m) => m.native && m.agentId === "r000001"), name).toBe(true);
    expect(s.posts.some((p) => p.text === "[completed] res"), name).toBe(true);
  }
  for (const name of ["SendMessage", "spawn_subagent_x", "xspawn_subagent", "spawn_subagent ", "spawn_agentx", "invoke_subagents", "read_file"]) {
    expect(nativeSubagents([row(name)]), name).toEqual([]);
    const s = buildPaseoSwarm(agent as never, [agent] as never, new Map([["r000001", [row(name)]]]) as never);
    expect(s.members.some((m) => m.native), name).toBe(false);
  }
});

// Date.parse truncates sub-millisecond fractions, so two stamps can share a millisecond
// while differing in time; text order would likewise let an unparseable stamp outrank a
// real instant. Uncomparable stamps fall back to row order (oldest first), never spelling:
// a terminal row keeps its status against a same-ms or garbage-stamped running row, and a
// completion in the same millisecond as its start still lands.
test("nativeSubagents merge falls back to row order on equal-ms or unparseable stamps", () => {
  const row = (status: string, timestamp: string | undefined, log: string) => ({
    item: { type: "tool_call", callId: "a", name: "Task", status, detail: { type: "sub_agent", subAgentType: "Explore", description: "d", log, actions: [] } },
    timestamp,
  });
  const sameMs = nativeSubagents([row("completed", "2026-12-11T10:00:00.0009Z", "done"), row("running", "2026-12-11T10:00:00.0001Z", "partial")]);
  expect([sameMs[0]?.status, sameMs[0]?.result]).toEqual(["completed", "done"]);
  const landed = nativeSubagents([row("running", "2026-12-11T10:00:00.0009Z", "partial"), row("completed", "2026-12-11T10:00:00.0001Z", "done")]);
  expect([landed[0]?.status, landed[0]?.result]).toEqual(["completed", "done"]);
  const garbageRetry = nativeSubagents([row("completed", "2026-12-11T10:00:00Z", "done"), row("running", "zzzz", "partial")]);
  expect(garbageRetry[0]?.status).toBe("completed");
  const garbageDone = nativeSubagents([row("completed", "zzzz", "done"), row("running", "2026-12-11T10:00:00Z", "partial")]);
  expect(garbageDone[0]?.status).toBe("completed");
  const bothGarbage = nativeSubagents([row("running", "zeta", "r1"), row("running", "alpha", "r2")]);
  expect([bothGarbage[0]?.time, bothGarbage[0]?.endTime]).toEqual(["zeta", "alpha"]);
});

// Proof for the summarizeSwarms party buckets (index.server.ts): the party is the
// first PARTY_SIZE non-coordinator members by state rank (working, then waiting,
// then killed), member (roster) order within a rank. The bucket-cap form keeps only
// the first PARTY_SIZE per rank, so a waiting member can fill the party only when
// fewer than PARTY_SIZE working members exist, and the waiting slot is the first
// waiting member in roster order even when killed members precede it. The scalar
// reference (stable rank sort + slice) must agree on an interleaved roster.
test("summarize party matches the rank-sort reference on an interleaved roster", async () => {
  const { registerSwarmServer } = await import("../index.server");
  const { listSwarmsRpc, PARTY_SIZE } = await import("../shared/swarm");
  const handlers = new Map<string, (input: unknown, ctx: unknown) => unknown>();
  const server = { handle: (contract: { name: string }, fn: (input: unknown, ctx: unknown) => unknown) => handlers.set(contract.name, fn) } as unknown as import("@getpaseo/plugin/server").PluginServerContext;
  const root = makeRoot();
  registerSwarmServer(server, { agyRoot: root });
  const fn = handlers.get(listSwarmsRpc.name);
  if (!fn) throw new Error("list handler not registered");
  const member = (wake: string, extra: object = {}) => ({ wake_mode: wake, ...extra });
  // Roster order interleaves ranks so insertion order differs from rank order:
  // killed, waiting, working, waiting, killed, waiting, working.
  const roster = JSON.stringify({
    title: "party order",
    members: {
      coordinator: { conversation_id: "c0", role: "Coordinator" },
      k0: member("mentions", { killed: true }),
      i0: member("mentions"),
      w0: member("working"),
      i1: member("mentions"),
      k1: member("mentions", { killed: true }),
      i2: member("mentions"),
      w1: member("working"),
    },
  });
  const conv = "0f8fad5b-d9cb-469f-a165-70867728950e";
  const dir = join(root, "antigravity-cli", "brain", conv, ".system_generated", "swarm");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "members.json"), roster);
  writeFileSync(join(dir, "board.jsonl"), "");
  const out = (await fn({ source: "antigravity" }, { paseo: {} })) as { swarms: { party: { name: string; state: string }[] }[] };
  const everyone = [
    ["k0", "killed"], ["i0", "waiting"], ["w0", "working"], ["i1", "waiting"],
    ["k1", "killed"], ["i2", "waiting"], ["w1", "working"],
  ].map(([name, state]) => ({ name: name!, state: state! }));
  const rank = (s: string) => (s === "working" ? 0 : s === "waiting" ? 1 : 2);
  const reference = everyone
    .slice()
    .sort((a, b) => rank(a.state) - rank(b.state))
    .slice(0, PARTY_SIZE);
  expect(out.swarms[0]?.party).toEqual(reference);
  expect(out.swarms[0]?.party).toEqual([
    { name: "w0", state: "working" },
    { name: "w1", state: "working" },
    { name: "i0", state: "waiting" },
  ]);
});

// Concurrency: a build whose timeline fetch loses the claim race to a concurrent
// newer fetch must stamp its built entry with the fetch it actually read, not the
// live cache entry. Stamping with the newer's seq while holding the stale lines
// made the next rebuild's hit check (`fetchedAt > builtAt`) fail and serve the
// stale swarm. The rebuild after the newer fetch settles must re-read the live
// (newer) timeline instead of hitting the stale built entry.
test("buildPaseoSwarmsFromAgents: a stale fetch's build does not stamp the newer fetch's seq", async () => {
  const { buildPaseoSwarmsFromAgents, createPaseoCache } = await import("../server/paseo-watch");
  const { PARENT_LABEL } = await import("../server/paseo");
  const now = Date.parse("2026-12-10T10:00:00Z");
  const mk = (id: string, parent?: string) => ({
    id, provider: "claude", model: null, title: id, status: "idle",
    labels: parent ? { [PARENT_LABEL]: parent } : {}, archivedAt: null, attentionReason: null,
    lastError: undefined, updatedAt: new Date(now - 1000).toISOString(), workspace: "p",
  });
  // Build A's kid fetch is gated; build B's forced kid fetch returns NEW at once.
  // A settles after B cached NEW, holding OLD lines. A's built entry must stamp
  // OLD's seq, so the next build misses the hit (NEW's seq is ahead) and re-reads.
  // The root's timeline is fetched once by A (ungated) and cache-hit by B, so only
  // the kid fetch is raced.
  let kidCalls = 0;
  let releaseOld!: () => void;
  const oldGate = new Promise<void>((resolve) => { releaseOld = resolve; });
  const entry = (text: string) => ({ item: { type: "user_message", text }, timestamp: "2026-12-10T09:00:00Z", seqStart: 1, seqEnd: 1 });
  const paseo = {
    agents: {
      ref: (id: string) => ({
        timeline: {
          refetch: async () => {
            if (id === "kid001") {
              kidCalls++;
            }
            if (id === "kid001" && kidCalls === 1) {
              await oldGate;
              return { epoch: "e", hasOlder: false, startCursor: null, entries: [entry(`OLD ${id}`)] };
            }
            return { epoch: "e", hasOlder: false, startCursor: null, entries: [entry(`NEW ${id}`)] };
          },
        },
      }),
    },
  } as never;
  const cache = createPaseoCache();
  const agents = [mk("root01"), mk("kid001", "root01")] as never[];
  const buildA = buildPaseoSwarmsFromAgents(paseo, cache, agents, undefined, { now });
  // Same monotonic bound as the stage1/stage3 gates beside it: a bare await
  // on the fetch-begin mark hangs the whole suite if the build never reaches
  // the fetch (no verdict at all), where waitFor refuses by name in 4 s.
  await waitFor(() => kidCalls >= 1, 4000).catch((e) => { throw new Error(`kid fetch never began (kidCalls=${kidCalls}): ${e}`); });
  // Build B (forced fresh fetch) settles first and caches NEW.
  const fresh = new Set(["kid001"]);
  const builtB = await buildPaseoSwarmsFromAgents(paseo, cache, agents, undefined, { now, dirtyTimelines: fresh });
  expect(builtB.swarms[0]?.posts.map((p) => p.text)).toContain("NEW kid001");
  releaseOld();
  const builtA = await buildA;
  expect(builtA.swarms[0]?.posts.map((p) => p.text)).toContain("OLD kid001");
  // The next rebuild must not serve A's stale swarm from the built hit: NEW's
  // fetch seq is ahead of the stamp A wrote, so it re-reads the live timeline.
  const rebuilt = await buildPaseoSwarmsFromAgents(paseo, cache, agents, undefined, { now });
  expect(rebuilt.swarms[0]?.posts.map((p) => p.text)).toContain("NEW kid001");
});

// Concurrency: a `sub.ready` failure that lands while a rebuild is in flight ends
// the watch, and that rebuild settling afterwards must not emit, resubscribe
// timelines, or arm a deadline timer past teardown. The stale rebuild held the
// gate below across the failure; releasing it after `runPaseoWatch` rejected
// used to push a second output and leave a live timeline sub + timer behind
// (the watch's own `finally` had already run and could not clean either up).
test("runPaseoWatch: a rebuild settling after a timeline-ready failure stays silent and arms nothing", async () => {
  const { runPaseoWatch, createPaseoCache } = await import("../server/paseo-watch");
  const { PARENT_LABEL } = await import("../server/paseo");
  const now = Date.now();
  const mk = (id: string, status: string, parent?: string) => ({
    id, provider: "claude", model: null, title: id, status,
    labels: parent ? { [PARENT_LABEL]: parent } : {},
    updatedAt: new Date(now).toISOString(), archivedAt: null, attentionReason: null, lastError: undefined,
  });
  const root = mk("root01", "idle");
  const kid = mk("kid001", "running", "root01");
  let observer: { snapshot?: (s: unknown) => void; update?: (m: unknown) => void } | undefined;
  let releaseRebuild!: () => void;
  const rebuildGate = new Promise<void>((resolve) => { releaseRebuild = resolve; });
  let kidFetches = 0;
  let baseFetches = 1;
  let kidSubs = 0;
  let kidSubStops = 0;
  let failReady!: (e: Error) => void;
  const entry = (a: object) => ({ agent: a, project: { projectName: "p" } });
  const paseo = {
    agents: {
      list: async (opts?: { subscribe?: object }) => {
        const base = { entries: [entry(root), entry(kid)], pageInfo: { hasMore: false, nextCursor: null } };
        if (!opts?.subscribe) return base;
        return {
          ...base,
          subscription: {
            subscriptionId: "sub-1",
            subscribe: (obs: typeof observer) => { observer = obs; return () => {}; },
            release: async () => {},
          },
        };
      },
      ref: (id: string) => ({
        timeline: {
          refetch: async () => {
            if (id === "kid001") {
              kidFetches++;
              // First fetch (initial rebuild) answers at once so the watch emits and
              // subscribes; the second (post-update rebuild) is gated across the failure.
              if (kidFetches > baseFetches) await rebuildGate;
            }
            return {
              epoch: "e", hasOlder: false, startCursor: null,
              entries: [{ item: { type: "user_message", text: `hi ${id}` }, timestamp: "2026-12-10T09:00:00Z", seqStart: 1, seqEnd: 1 }],
            };
          },
          subscribe: (_handler: (ev: unknown) => void) => {
            kidSubs++;
            const ready = new Promise<unknown>((_resolve, reject) => { failReady = reject; });
            const stop = Object.assign(() => { kidSubStops++; }, { ready, release: async () => { kidSubStops++; } });
            return stop;
          },
        },
      }),
    },
  } as never;
  const ac = new AbortController();
  const outputs: unknown[] = [];
  let watchError: unknown;
  let watchSettled = false;
  const done = runPaseoWatch(paseo, createPaseoCache(), ac.signal, (s) => s, (o) => outputs.push(o), {
    debounceMs: 5,
    stuckMs: 60_000,
    onlyRoot: "root01",
  }).then(
    () => { watchSettled = true; },
    (e: unknown) => { watchSettled = true; watchError = e; },
  );
  try {
    await waitFor(() => outputs.length >= 1 && kidSubs >= 1, 4000).catch((e) => { throw new Error(`stage1 outputs=${outputs.length} kidSubs=${kidSubs} kidFetches=${kidFetches}: ${e}`); });
    baseFetches = kidFetches;
    // A kid update starts a rebuild that parks on the gated fetch.
    observer!.update?.({ type: "agent_update", payload: { kind: "upsert", agent: { ...kid, title: "kid-v2", updatedAt: new Date(Date.now() + 1000).toISOString() }, project: { projectName: "p" } } });
    // Monotonic waitFor bound decides, not a sleep race: under load the sleep
    // lane could win before the parked rebuild's fetch mark ran, failing a
    // correct watch for scheduler order (the file's stage1/stage3 form).
    await waitFor(() => kidFetches > baseFetches, 3000).catch((e) => { throw new Error(`stage2 kidFetches=${kidFetches} outputs=${outputs.length}: ${e}`); });
    // The live timeline sub fails ready mid-rebuild: the watch ends with that error.
    failReady(new Error("timeline subscribe unavailable"));
    await waitFor(() => watchSettled, 4000).catch((e) => { throw new Error(`stage3: ${e}`); });
    expect(watchError).toBeInstanceOf(Error);
    expect((watchError as Error).message).toBe("timeline subscribe unavailable");
    const outputsAtFailure = outputs.length;
    const subsAtFailure = kidSubs;
    const stopsAtFailure = kidSubStops;
    // The parked rebuild now settles, after teardown already ran. Negative
    // verdict over a named window (expiry is the pass), not a bare sleep.
    releaseRebuild();
    await expect(waitFor(() => outputs.length > outputsAtFailure || kidSubs > subsAtFailure || kidSubStops > stopsAtFailure, 150, "settled rebuild emitted or subscribed after teardown")).rejects.toThrow("timed out");
    expect(outputs.length).toBe(outputsAtFailure);
    expect(kidSubs).toBe(subsAtFailure);
    expect(kidSubStops).toBe(stopsAtFailure);
  } finally {
    ac.abort();
    releaseRebuild();
    await done.catch(() => {});
  }
});

// Same interleaving with the newer fetch unserialized (a direct timelineCached, no
// competing build claim): the stale build's built entry must not mask the live
// NEWER timeline, or every later rebuild hits the stale stamp and serves OLD
// forever while the cache holds NEW.
test("buildPaseoSwarmsFromAgents: a stale build does not mask a direct newer timelineCached fetch", async () => {
  const { buildPaseoSwarmsFromAgents, createPaseoCache, timelineCached } = await import("../server/paseo-watch");
  const { PARENT_LABEL } = await import("../server/paseo");
  const now = Date.parse("2026-12-10T10:00:00Z");
  const mk = (id: string, parent?: string) => ({
    id, provider: "claude", model: null, title: id, status: "idle",
    labels: parent ? { [PARENT_LABEL]: parent } : {}, archivedAt: null, attentionReason: null,
    lastError: undefined, updatedAt: new Date(now - 1000).toISOString(), workspace: "p",
  });
  let kidCalls = 0;
  let releaseOld!: () => void;
  const oldGate = new Promise<void>((resolve) => { releaseOld = resolve; });
  const entry = (text: string) => ({ item: { type: "user_message", text }, timestamp: "2026-12-10T09:00:00Z", seqStart: 1, seqEnd: 1 });
  const paseo = {
    agents: {
      ref: (id: string) => ({
        timeline: {
          refetch: async () => {
            if (id === "kid001") {
              kidCalls++;
              if (kidCalls === 1) {
                await oldGate;
                return { epoch: "e", hasOlder: false, startCursor: null, entries: [entry("OLD kid001")] };
              }
            }
            return { epoch: "e", hasOlder: false, startCursor: null, entries: [entry(`NEW ${id}`)] };
          },
        },
      }),
    },
  } as never;
  const cache = createPaseoCache();
  const agents = [mk("root01"), mk("kid001", "root01")] as never[];
  const buildA = buildPaseoSwarmsFromAgents(paseo, cache, agents, undefined, { now });
  // Same monotonic bound as the stage1/stage3 gates beside it: a bare await
  // on the fetch-begin mark hangs the whole suite if the build never reaches
  // the fetch (no verdict at all), where waitFor refuses by name in 4 s.
  await waitFor(() => kidCalls >= 1, 4000).catch((e) => { throw new Error(`kid fetch never began (kidCalls=${kidCalls}): ${e}`); });
  // Direct forced fetch settles first and caches NEW; no build competes for the built claim.
  const direct = (await timelineCached(paseo, cache, agents[1]!, true)).entries;
  expect(direct[0]?.item).toMatchObject({ type: "user_message", text: "NEW kid001" });
  releaseOld();
  const builtA = await buildA;
  expect(builtA.swarms[0]?.posts.map((p) => p.text)).toContain("OLD kid001");
  const rebuilt = await buildPaseoSwarmsFromAgents(paseo, cache, agents, undefined, { now });
  expect(rebuilt.swarms[0]?.posts.map((p) => p.text)).toContain("NEW kid001");
  expect(rebuilt.swarms[0]?.posts.map((p) => p.text)).not.toContain("OLD kid001");
});

test("buildPaseoSwarmsFromAgents: a stale build does not mask a newer fetch of a cached sibling", async () => {
  const { buildPaseoSwarmsFromAgents, createPaseoCache, timelineCached } = await import("../server/paseo-watch");
  const { PARENT_LABEL } = await import("../server/paseo");
  const now = Date.parse("2026-12-10T10:00:00Z");
  const mk = (id: string, parent: string | undefined, updatedAt: string) => ({
    id, provider: "claude", model: null, title: id, status: "idle",
    labels: parent ? { [PARENT_LABEL]: parent } : {}, archivedAt: null, attentionReason: null,
    lastError: undefined, updatedAt, workspace: "p",
  });
  const t1 = new Date(now - 2000).toISOString();
  const t2 = new Date(now - 1000).toISOString();
  let kid1Calls = 0;
  let kid2Calls = 0;
  let releaseKid2!: () => void;
  const kid2Gate = new Promise<void>((resolve) => { releaseKid2 = resolve; });
  const entry = (text: string) => ({ item: { type: "user_message", text }, timestamp: "2026-12-10T09:00:00Z", seqStart: 1, seqEnd: 1 });
  const paseo = {
    agents: {
      ref: (id: string) => ({
        timeline: {
          refetch: async () => {
            if (id === "kid001") {
              kid1Calls++;
              return { epoch: "e", hasOlder: false, startCursor: null, entries: [entry(kid1Calls === 1 ? "OLD kid001" : "NEW kid001")] };
            }
            if (id === "kid002") {
              kid2Calls++;
              if (kid2Calls === 1) await kid2Gate;
              return { epoch: "e", hasOlder: false, startCursor: null, entries: [entry("kid002")] };
            }
            return { epoch: "e", hasOlder: false, startCursor: null, entries: [entry(id)] };
          },
        },
      }),
    },
  } as never;
  const cache = createPaseoCache();
  const seed = [mk("root01", undefined, t1), mk("kid001", "root01", t1)] as never[];
  await buildPaseoSwarmsFromAgents(paseo, cache, seed, undefined, { now });
  const agents = [mk("root01", undefined, t1), mk("kid001", "root01", t1), mk("kid002", "root01", t2)] as never[];
  // kid001 hits cache (fetchedAt=1); kid002 misses and waits.
  const buildA = buildPaseoSwarmsFromAgents(paseo, cache, agents, undefined, { now });
  await waitFor(() => kid2Calls >= 1, 4000).catch((e) => { throw new Error(`kid002 fetch never began (kid2Calls=${kid2Calls}): ${e}`); });
  // While kid002 is in flight, kid001 is force-refetched with new rows under the same updatedAt (fetchedAt=2).
  await timelineCached(paseo, cache, agents[1]!, true);
  // kid002 then settles with a higher fetchedAt (3); buildA must not cache OLD kid001 under timelinesAt=3.
  releaseKid2();
  const builtA = await buildA;
  expect(builtA.swarms[0]?.posts.map((p) => p.text)).toContain("OLD kid001");
  const rebuilt = await buildPaseoSwarmsFromAgents(paseo, cache, agents, undefined, { now });
  expect(rebuilt.swarms[0]?.posts.map((p) => p.text)).toContain("NEW kid001");
  expect(rebuilt.swarms[0]?.posts.map((p) => p.text)).not.toContain("OLD kid001");
});

// Proof for the doneAndLatest fusion (client/overview.tsx): one newest-first walk
// must return exactly the last eight done posts, newest first, and the newest post
// by the name. Covers early stop (8 done found before any older
// coordinator post), a coordinator post older than 8 done posts, no coordinator
// post at all (full walk), empty board, and a DONE match on the coordinator's
// own newest post. A fusion that stops at the first settled half, or tests
// other posts than DONE, fails against the pinned references here.
test("doneAndLatest matches two plain scans on early-stop, late-lead and empty boards", async () => {
  const { doneAndLatest } = await import("../client/overview");
  const { DONE } = await import("../shared/replay");
  const post = (seq: number, from: string, text: string) => ({ seq, from, to: [] as string[], all: false, via: [] as string[], text, brief: false, channel: "", time: "2026-01-01T00:00:00Z" });
  const boards: ReturnType<typeof post>[][] = [
    // 10 done posts, coordinator newest of all: both halves settle in the first 8.
    [...Array.from({ length: 10 }, (_, i) => post(i + 1, "writer", "[done] x" + i)), post(11, "lead", "newest")],
    // Coordinator post older than 8 done posts: latest settles only on the full walk.
    [post(1, "lead", "old lead"), ...Array.from({ length: 10 }, (_, i) => post(i + 2, "writer", "[done] y" + i))],
    // No coordinator post: latest stays undefined, done caps at 8.
    Array.from({ length: 12 }, (_, i) => post(i + 1, "writer", i % 2 ? "[completed] z" : "hello " + i)),
    // Fewer than 8 done posts interleaved with coordinator posts.
    [post(1, "lead", "[done] mine"), post(2, "writer", "hi"), post(3, "lead", "later"), post(4, "writer", "[failed] nope")],
    [],
  ];
  for (const posts of boards) {
    const got = doneAndLatest(posts, "lead");
    expect(got.done).toEqual(posts.filter((p) => DONE.test(p.text)).slice(-8).reverse());
    expect(got.latest).toBe(posts.filter((p) => p.from === "lead").at(-1));
  }
});

// boardHead (shared/narrator.ts) is the number PageStatus/Header print as the board
// head and subtract asOfSeq from, and the value the seen cursor moves to: a tail-only
// scan reported 2 for posts [99, 2], so 49 newer posts hid behind a negative behind,
// and shownCount flooring minted head=2 from a corrupt 2.5 tail. Pin the
// largest-exact-seq scan on out-of-order, fractional, NaN, unsafe and negative seqs,
// in both series.
test("boardHead is the largest exact seq, never the tail or a floored corrupt seq", async () => {
  const { boardHead } = await import("../shared/narrator");
  expect(boardHead({ posts: [{ seq: 99 }, { seq: 2 }], controls: [] })).toBe(99);
  expect(boardHead({ posts: [{ seq: 2.5 }], controls: [] })).toBe(0);
  expect(boardHead({ posts: [{ seq: 3 }, { seq: 2.5 }], controls: [] })).toBe(3);
  expect(boardHead({ posts: [{ seq: 1 }], controls: [{ seq: 7 }, { seq: 3 }] })).toBe(7);
  expect(boardHead({ posts: [{ seq: Number.NaN }, { seq: 2 ** 53 }, { seq: -3 }], controls: [{ seq: 4 }] })).toBe(4);
  expect(boardHead({ posts: [], controls: [] })).toBe(0);
});

// Proof for the parse-once fusion (server/paseo-watch.ts): each claimed stamp
// parses exactly once per parse site (the watch fold, plus buildPaseoSwarm's
// own parse in paseo.ts where that path claims it) and the stuck
// flags/deadline equal the old per-agent references. Two records sharing an
// id with different stamps pin the per-record instant: an id-keyed instant
// map serves the last record's stamp to both, minting a too-early deadline
// this case catches.
// Exact per-stamp counts are the verdict, not a <=2 allowance: a budget of 2
// passes a planted extra parse in either site alone (one site going 1 -> 2
// still fits), so a redundant parse could land unseen. The total below is
// checked too, so a parse of a stamp outside the fixture (or a dropped
// claimed parse) fails rather than passing silently. Claimed stamps are:
// loneold/lonerec by the recency walk alone (1 each); kidrun/kidstk/dup001
// by the stuck fold + the paseo.ts parse (2 each, never 1 or 3); every other
// fixture stamp by nothing (0).
test("buildPaseoSwarmsFromAgents parses each stamp once in the watch fold and keeps per-record stuck verdicts", async () => {
  const { buildPaseoSwarmsFromAgents, createPaseoCache } = await import("../server/paseo-watch");
  const originalParse = Date.parse;
  const counts = new Map<string, number>();
  const restoreParse = captureDateParse((value) => {
    counts.set(value, (counts.get(value) ?? 0) + 1);
  });
  try {
    const paseo = {
      agents: {
        ref: () => ({
          timeline: { refetch: async () => ({ epoch: "e", hasOlder: false, startCursor: null, entries: [] }) },
        }),
      },
    };
    const agent = (id: string, status: string, parent: string | null, updatedAt: string, archivedAt: string | null = null) => ({
      id,
      provider: "p",
      model: null,
      title: id,
      status,
      labels: parent ? { "paseo.parent-agent-id": parent } : {},
      archivedAt,
      attentionReason: null,
      lastError: undefined,
      updatedAt,
      workspace: "w",
    });
    // Every stamp carries a .001 ms tail no sibling test uses: instantOfStamp
    // memoises process-globally (server/paseo-watch.ts), so the plain
    // whole-second spellings may already be held by an earlier test in this
    // process (--randomize/concurrent order) and would parse 0 times there,
    // false-failing the exact counts below. +1ms on now keeps every relative
    // verdict (60s stuck window, kidrun deadline) unchanged.
    const now = originalParse("2026-12-10T12:00:00.001Z");
    const agents = [
      agent("root01", "idle", null, "2026-12-10T11:59:00.001Z"),
      agent("kidrun", "running", "root01", "2026-12-10T11:59:30.001Z"),
      agent("kidstk", "running", "root01", "2026-12-10T11:58:00.001Z"),
      agent("kididl", "idle", "root01", "2026-12-10T11:59:50.001Z"),
      agent("kidarc", "running", "root01", "2026-12-10T11:59:55.001Z", "2026-12-10T11:59:00.001Z"),
      agent("dup001", "running", "root01", "2026-12-10T11:59:35.001Z"),
      agent("dup001", "running", "root01", "2026-12-10T11:59:10.001Z"),
      agent("loneold", "running", null, "2020-01-01T00:00:00.001Z"),
      agent("lonerec", "idle", null, "2026-12-10T11:59:40.001Z"),
    ];
    const out = await buildPaseoSwarmsFromAgents(paseo as never, createPaseoCache(), agents as never, undefined, { now, stuckMs: 60_000 });
    const parsesInBuild = new Map(counts);
    restoreParse();
    expect(out.nextStuckAt).toBe(originalParse("2026-12-10T12:00:30.051Z"));
    // descendants() dedups by id, so only the first dup001 reaches the fold;
    // it must keep its own 11:59:35 stamp, not the trimmed record 11:59:10.
    expect(out.watchedAgents.filter((a) => a.id === "dup001").map((a) => a.updatedAt)).toEqual(["2026-12-10T11:59:35.001Z"]);
    // Exact work counts (not a <=2 budget, which a planted second parse in
    // either site alone would pass): each claimed stamp is parsed once per
    // claiming site. Foreign stamps from a concurrently running sibling
    // test (its own Date.parse calls fan out to this capture) are filtered
    // out — the exact counts for this fixture's stamps still decide.
    const claimedStamps = new Set([
      "2020-01-01T00:00:00.001Z",
      "2026-12-10T11:58:00.001Z",
      "2026-12-10T11:59:30.001Z",
      "2026-12-10T11:59:35.001Z",
      "2026-12-10T11:59:40.001Z",
    ]);
    expect([...parsesInBuild.entries()].filter(([s]) => claimedStamps.has(s)).sort() as [string, number][]).toEqual([
      ["2020-01-01T00:00:00.001Z", 1],
      ["2026-12-10T11:58:00.001Z", 2],
      ["2026-12-10T11:59:30.001Z", 2],
      ["2026-12-10T11:59:35.001Z", 2],
      ["2026-12-10T11:59:40.001Z", 1],
    ] as [string, number][]);
    expect(parsesInBuild.get("2020-01-01T00:00:00.001Z")).toBe(1);
    // Recency reader alone: lonerec (idle lone root, still claimed by the root
    // test) parses exactly once — a parentless stamp the fold never claims
    // would read 0, so this pins that the recency path actually ran.
    expect(parsesInBuild.get("2026-12-10T11:59:40.001Z")).toBe(1);
    // Lazy-parse verdict (a work count, not wall time): stamps no root test or
    // stuck walk claims are never parsed. kididl (idle member) and kidarc
    // (archived member) decide nothing in the stuck walk, so their stamps must
    // not appear; before the lazy fix the eager every-agent map parsed both.
    // kidstk is running, so its stamp is parsed exactly twice (fold + the
    // paseo.ts parse), as pinned by the exact-count table above.
    expect(parsesInBuild.get("2026-12-10T11:59:50.001Z") ?? 0, "idle member stamp parsed").toBe(0);
    expect(parsesInBuild.get("2026-12-10T11:59:55.001Z") ?? 0, "archived member stamp parsed").toBe(0);
    expect(parsesInBuild.get("2026-12-10T11:58:00.001Z") ?? 0, "stuck member stamp not parsed").toBe(2);
    expect(out.watchedAgents.some((a) => a.id === "kidrun" && a.status === "running")).toBe(true);
    expect(out.nextStuckAt).not.toBeNull();
  } finally {
    restoreParse();
  }
});

// exactSeq (client/overview.tsx): a seq is an identity, not a count. shownCount
// floors fractional values for done/total text, but flooring a seq identity
// mints a different post (2.5 -> #2 opens post 2 via runAction/Refs and
// shrinks `behind` to a phantom 1 at head 3). Only an exact positive safe
// integer survives; counts still floor through shownCount.
test("exactSeq refuses fractional/unsafe seq identities instead of flooring them to a wrong post", async () => {
  const { exactSeq, shownCount } = await import("../client/overview");
  expect(exactSeq(2)).toBe(2);
  expect(exactSeq(Number.MAX_SAFE_INTEGER)).toBe(Number.MAX_SAFE_INTEGER);
  for (const bad of [2.5, 2.9, 0.9, 0, -1, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53, 1e21]) {
    expect(exactSeq(bad), String(bad)).toBe(0);
  }
  // Counts keep their flooring contract beside it.
  expect(shownCount(2.5)).toBe(2);
  expect(shownCount(2.9)).toBe(2);
});

// Timeline backfill page bound (server/paseo-watch.ts fetchTimeline): the
// entries cap alone never fires when a daemon keeps returning hasOlder with a
// fresh cursor but zero entries per page, so the backfill walked forever
// instead of refusing the incomplete history. Empty pages must still end in
// the incomplete-backfill error after the page cap, with bounded refetches.
test("timeline backfill refuses endless empty older pages instead of looping forever", async () => {
  const { timelineCached, createPaseoCache } = await import("../server/paseo-watch");
  let refetches = 0;
  let cursorN = 0;
  const paseo = {
    agents: {
      ref: () => ({
        timeline: {
          refetch: async () => {
            refetches++;
            return { epoch: "e", hasOlder: true, startCursor: { epoch: "e", seq: ++cursorN }, entries: [] };
          },
        },
      }),
    },
  };
  await expect(
    timelineCached(paseo as never, createPaseoCache(), { id: "a1", updatedAt: "2026-12-10T12:00:00Z" }),
  ).rejects.toThrow("backfill incomplete");
  // Exact work count, not a bound: the tail fetch plus backfill pages until
  // ++backfillPages > 1000 throws (MAX_LIST_PAGES in server/paseo-watch.ts —
  // 1 tail + 1001 backfill attempts at zero entries each). The old ≤1002 bound
  // let one extra page pass unseen and a lost bound read as "still looping"
  // only after the test itself times out; exact equality fails on either drift.
  expect(refetches).toBe(1001);
});

// Index-BFS trees (server/paseo-watch.ts buildPaseoSwarmsFromAgents): trees are walked as
// record positions over the child-index map instead of materialized objects + an identity
// position map. The verdicts must match the old descendants() trees exactly: BFS order,
// id-dedup keeping the first record per id (a later duplicate-id record's stamp never
// reaches the stuck walk), and per-record stuck/deadline from the kept record's position.
test("buildPaseoSwarmsFromAgents index trees keep BFS order, id-dedup and per-record stuck", async () => {
  const { buildPaseoSwarmsFromAgents, createPaseoCache } = await import("../server/paseo-watch");
  const paseo = {
    agents: {
      ref: () => ({
        timeline: { refetch: async () => ({ epoch: "e", hasOlder: false, startCursor: null, entries: [] }) },
      }),
    },
  };
  const agent = (id: string, status: string, parent: string | null, updatedAt: string) => ({
    id,
    provider: "p",
    model: null,
    title: id,
    status,
    labels: parent ? { "paseo.parent-agent-id": parent } : {},
    archivedAt: null,
    attentionReason: null,
    lastError: undefined,
    updatedAt,
    workspace: "w",
  });
  const now = Date.parse("2026-12-10T12:00:00Z");
  const agents = [
    agent("root01", "idle", null, "2026-12-10T11:59:00Z"),
    agent("a00001", "running", "root01", "2026-12-10T11:59:30Z"),
    agent("b00001", "running", "root01", "2026-12-10T11:59:30Z"),
    agent("c00001", "running", "a00001", "2026-12-10T11:59:35Z"),
    agent("c00001", "running", "b00001", "2026-12-10T11:50:00Z"),
    agent("d00001", "running", "b00001", "2026-12-10T11:58:00Z"),
    agent("orphan", "running", "missing", "2020-01-01T00:00:00Z"),
  ];
  const out = await buildPaseoSwarmsFromAgents(paseo as never, createPaseoCache(), agents as never, undefined, { now, stuckMs: 60_000 });
  expect(out.watchedAgents.map((a) => a.id)).toEqual(["root01", "a00001", "b00001", "c00001", "d00001"]);
  expect(out.watchedAgents.find((a) => a.id === "c00001")?.updatedAt).toBe("2026-12-10T11:59:35Z");
  expect(out.nextStuckAt).toBe(Date.parse("2026-12-10T12:00:30.050Z"));
});

// Promise.all over roots (buildPaseoSwarmsFromAgents): roots complete out of
// order (the first root's timeline fetch settles last), yet `swarms` must stay
// in root order — every root exactly once, none dropped or duplicated — exactly
// as the one-thread sequential build over the same agents produces. A
// completion-ordered (push-on-settle) collection would emit the later roots
// first here; a band that skipped a root would drop it. The gated first root
// proves more than one root really ran concurrently: the later roots settle
// while it is still held, so a sequential fallback cannot pass by coincidence.
test("buildPaseoSwarmsFromAgents keeps root order under out-of-order completion, every root once", async () => {
  const { buildPaseoSwarmsFromAgents, createPaseoCache } = await import("../server/paseo-watch");
  const { PARENT_LABEL } = await import("../server/paseo");
  const now = Date.parse("2026-12-10T12:00:00Z");
  const mk = (id: string, parent?: string) => ({
    id, provider: "p", model: null, title: id, status: "idle",
    labels: parent ? { [PARENT_LABEL]: parent } : {}, archivedAt: null, attentionReason: null,
    lastError: undefined, updatedAt: new Date(now - 1000).toISOString(), workspace: "w",
  });
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
  let settled = 0;
  const entry = (text: string) => ({ item: { type: "user_message", text }, timestamp: "2026-12-10T11:59:00Z", seqStart: 1, seqEnd: 1 });
  const paseo = {
    agents: {
      ref: (id: string) => ({
        timeline: {
          refetch: async () => {
            // The first root's own fetch is held until every later root has
            // settled, so completion order is the reverse of root order.
            if (id === "root-a") await firstGate;
            settled++;
            if (settled === 3) releaseFirst();
            return { epoch: "e", hasOlder: false, startCursor: null, entries: [entry(`hi ${id}`)] };
          },
        },
      }),
    },
  } as never;
  // Three roots, each with one kid (members > 1 keeps the swarm past compaction).
  const agents = [
    mk("root-a"), mk("kid-a", "root-a"),
    mk("root-b"), mk("kid-b", "root-b"),
    mk("root-c"), mk("kid-c", "root-c"),
  ] as never[];
  const out = await buildPaseoSwarmsFromAgents(paseo, createPaseoCache(), agents, undefined, { now });
  // Exact fetch count, not a floor: every agent of every tree fetches exactly
  // once on this cold cache (3 roots + 3 kids), so a dropped band (a root
  // never fetched) or a duplicated fetch fails here even if the surviving
  // swarms still read in order. The gate above still proves overlap: settled
  // reached 6 only because root-a's fetch was held on firstGate until the
  // later roots released it, so only the indexed Promise.all result order —
  // not coincidence or a sequential fallback — can put root-a back first.
  expect(settled).toBe(6);
  // Reference: the same roots built one at a time (onlyRoot), in root order.
  const sequential: string[] = [];
  for (const root of ["root-a", "root-b", "root-c"]) {
    const one = await buildPaseoSwarmsFromAgents(paseo, createPaseoCache(), agents, root, { now });
    expect(one.swarms.map((s) => s.id), root).toEqual([`paseo:${root}`]);
    sequential.push(...one.swarms.map((s) => s.id));
  }
  expect(sequential).toEqual(["paseo:root-a", "paseo:root-b", "paseo:root-c"]);
  // The concurrent form equals the sequential reference byte-for-byte on ids,
  // and every root appears exactly once.
  expect(out.swarms.map((s) => s.id)).toEqual(sequential);
  expect(new Set(out.swarms.map((s) => s.id)).size).toBe(3);
  // Each swarm carries its own root's posts (no cross-root bleed under concurrency).
  for (const s of out.swarms) {
    const tag = s.id.replace("paseo:root-", "");
    expect(s.posts.map((p) => p.text), s.id).toEqual(expect.arrayContaining([`hi kid-${tag}`]));
  }
});

test("Raw passes stable per-file Chip press callbacks", async () => {
  const src = await Bun.file(join(import.meta.dir, "..", "client", "raw.tsx")).text();
  expect(src).toContain("pressCache.get(name)");
  expect(src).not.toContain("onPress={() => setPick(f.name)}");
  expect(src).toContain("onPress={pressFor(f.name)}");
  expect(src).toContain("onPress={onRefresh}");
});

test("runPaseoWatch: a snapshot during initial-throw teardown does not resurrect the watch", async () => {
  const { runPaseoWatch, createPaseoCache } = await import("../server/paseo-watch");
  const { PARENT_LABEL } = await import("../server/paseo");
  const now = Date.now();
  const mk = (id: string, parent?: string, title = id) => ({
    id, provider: "claude", model: null, title, status: "idle",
    labels: parent ? { [PARENT_LABEL]: parent } : {},
    updatedAt: new Date(now).toISOString(), archivedAt: null, attentionReason: null, lastError: undefined,
  });
  const root = mk("root01");
  const kid = mk("kid001", "root01");
  let observer: { snapshot?: (s: unknown) => void; update?: (m: unknown) => void } | undefined;
  let releaseResolve!: () => void;
  const releaseGate = new Promise<void>((resolve) => { releaseResolve = resolve; });
  let failFetches = true;
  const entry = (a: object) => ({ agent: a, project: { projectName: "p" } });
  const paseo = {
    agents: {
      list: async (opts?: { subscribe?: object }) => {
        const base = { entries: [entry(root), entry(kid)], pageInfo: { hasMore: false, nextCursor: null } };
        if (!opts?.subscribe) return base;
        return {
          ...base,
          subscription: {
            subscriptionId: "sub-1",
            subscribe: (obs: typeof observer) => { observer = obs; return () => {}; },
            release: async () => { await releaseGate; },
          },
        };
      },
      ref: () => ({
        timeline: {
          refetch: async () => {
            if (failFetches) throw new Error("initial daemon down");
            return { epoch: "e", hasOlder: false, startCursor: null, entries: [{ item: { type: "user_message", text: "hi" }, timestamp: "2026-12-10T09:00:00Z", seqStart: 1, seqEnd: 1 }] };
          },
        },
      }),
    },
  } as never;
  const ac = new AbortController();
  const outputs: unknown[] = [];
  let watchErr: unknown;
  let settled = false;
  const done = runPaseoWatch(paseo, createPaseoCache(), ac.signal, (s) => s, (o) => outputs.push(o), {
    debounceMs: 5, stuckMs: 60_000,
  }).then(() => { settled = true; }, (e: unknown) => { settled = true; watchErr = e; });
  try {
    // The initial rebuild throws out of the try: teardown parks in the gated
    // release with the watch still unsettled and no failure flag set.
    await waitFor(() => observer !== undefined, 4000);
    // Negative verdict over a named window (expiry is the pass), not a bare
    // sleep: the window length is stated where the verdict is read.
    await expect(waitFor(() => settled || outputs.length > 0, 80, "watch settled during gated teardown")).rejects.toThrow("timed out");
    expect(settled).toBe(false);
    expect(outputs).toEqual([]);
    // The daemon is healthy again, so a resurrecting snapshot would emit here.
    failFetches = false;
    observer!.snapshot?.({ subscriptionId: "sub-2", entries: [entry(root), entry({ ...kid, title: "kid-v3" })], pageInfo: { hasMore: false, nextCursor: null } });
    await expect(waitFor(() => settled || outputs.length > 0, 150, "snapshot resurrected the watch")).rejects.toThrow("timed out");
    expect(outputs).toEqual([]);
    expect(settled).toBe(false);
  } finally {
    releaseResolve();
    ac.abort();
    await done.catch(() => {});
  }
  expect(watchErr).toBeInstanceOf(Error);
  expect((watchErr as Error).message).toBe("initial daemon down");
});

test("runPaseoWatch: updates queued for a superseded snapshot do not overwrite the newer one", async () => {
  const { runPaseoWatch, createPaseoCache } = await import("../server/paseo-watch");
  const { PARENT_LABEL } = await import("../server/paseo");
  const mk = (id: string, title: string, parent?: string) => ({
    id, provider: "claude", model: null, title, status: "idle", labels: parent ? { [PARENT_LABEL]: parent } : {},
    updatedAt: new Date().toISOString(), archivedAt: null, attentionReason: null, lastError: undefined,
  });
  const entry = (a: object) => ({ agent: a, project: { projectName: "p" } });
  const root = mk("root01", "root");
  const whole = { hasMore: false, nextCursor: null };
  let observer: { snapshot: (s: unknown) => void; update: (m: unknown) => void } | undefined;
  let releasePage!: (page: unknown) => void;
  const heldPage = new Promise((resolve) => { releasePage = resolve; });
  const paseo = {
    agents: {
      list: async (opts: { subscribe?: object }) => opts.subscribe
        ? { entries: [entry(root), entry(mk("kid001", "v1", "root01"))], pageInfo: whole, subscriptionId: "sub-1", subscription: { subscribe: (o: typeof observer) => { observer = o; return () => {}; }, release: async () => {} } }
        : heldPage,
      ref: () => ({ timeline: { refetch: async () => ({ epoch: "e", hasOlder: false, startCursor: null, entries: [] }) } }),
    },
  } as never;
  const ac = new AbortController();
  const titles: (string | undefined)[] = [];
  const done = runPaseoWatch(paseo, createPaseoCache(), ac.signal, (s) => s[0]?.members[1]?.role, (t) => titles.push(t), { debounceMs: 5 });
  try {
    await waitFor(() => titles.length === 1);
    // The second snapshot is still paging when an update arrives; a third, newer one replaces both.
    observer!.snapshot({ subscriptionId: "sub-2", entries: [entry(root)], pageInfo: { hasMore: true, nextCursor: "c" } });
    observer!.update({ type: "agent_update", payload: { kind: "upsert", agent: mk("kid001", "v2", "root01"), project: { projectName: "p" } } });
    observer!.snapshot({ subscriptionId: "sub-3", entries: [entry(root), entry(mk("kid001", "v3", "root01"))], pageInfo: whole });
    await waitFor(() => titles.length > 1);
    await expect(waitFor(() => titles.includes("v2"), 60)).rejects.toThrow("Timed out");
    expect(titles).toEqual(["v1", "v3"]);
  } finally {
    releasePage({ entries: [], pageInfo: whole });
    ac.abort();
    await done;
  }
});

// Debounce handle race (server/paseo-watch.ts scheduleRebuild): the armed
// callback used to null `debounceTimer` unconditionally, absent the identity
// check armDeadline already had. Interleaving: update 1 arms timer T1; the
// host dequeues T1's callback; update 2 reschedules (clearTimeout cannot
// recall T1, T2 is armed and published); the dequeued T1 runs and nulls the
// handle — T2 is now unowned: update 3 cannot cancel it (two rebuilds per
// burst) and the teardown's clearTimeout(debounceTimer) misses it, so T2
// fires `rebuild()` after the watch exited. Replay it deterministically
// with virtual timers: capture T1's callback, reschedule, run the dequeued
// callback by hand, then read ownership — live-timer count after update 3
// (1 when T2 is still owned and cleared, 2 when it was orphaned) and after
// teardown (0 only when the finally reached the live timer).
test("runPaseoWatch: a dequeued debounce callback cannot clobber the newer timer's handle", async () => {
  const { runPaseoWatch, createPaseoCache } = await import("../server/paseo-watch");
  const { PARENT_LABEL } = await import("../server/paseo");
  const now = Date.now();
  const mk = (id: string, parent?: string, title = id, stamp = now) => ({
    id, provider: "claude", model: null, title, status: "idle",
    labels: parent ? { [PARENT_LABEL]: parent } : {},
    updatedAt: new Date(stamp).toISOString(), archivedAt: null, attentionReason: null, lastError: undefined,
  });
  const root = mk("root01");
  // Running, so its timeline is watched; an unparseable stamp arms no stuck deadline among the timers counted below.
  const kid = { ...mk("kid001", "root01"), status: "running", updatedAt: "v1" };
  let emitRow = () => {};
  let observer: { snapshot?: (s: unknown) => void; update?: (m: unknown) => void } | undefined;
  const entry = (a: object) => ({ agent: a, project: { projectName: "p" } });
  const upsert = (agent: object) => ({ type: "agent_update", payload: { kind: "upsert", agent, project: { projectName: "p" } } });
  const paseo = {
    agents: {
      list: async (opts?: { subscribe?: object }) => {
        const base = { entries: [entry(root), entry(kid)], pageInfo: { hasMore: false, nextCursor: null } };
        if (!opts?.subscribe) return base;
        return {
          ...base,
          subscription: {
            subscriptionId: "sub-1",
            subscribe: (obs: typeof observer) => { observer = obs; return () => {}; },
            release: async () => {},
          },
        };
      },
      ref: () => ({
        timeline: {
          subscribe: (emit: (m: unknown) => void) => {
            emitRow = () => emit({ event: { type: "timeline" } });
            return Object.assign(() => {}, { ready: Promise.resolve() });
          },
          refetch: async () => ({
            epoch: "e", hasOlder: false, startCursor: null,
            entries: [{ item: { type: "user_message", text: "hi" }, timestamp: "2026-12-10T09:00:00Z", seqStart: 1, seqEnd: 1 }],
          }),
        },
      }),
    },
  } as never;
  const ac = new AbortController();
  const outputs: string[] = [];
  // Virtual timers: nothing fires unless run by hand below, so the dequeue
  // interleaving is replayed exactly instead of raced against the wall clock.
  interface FakeTimer { fn: () => void; cleared: boolean }
  const timers: FakeTimer[] = [];
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  globalThis.setTimeout = ((fn: () => void) => {
    const t: FakeTimer = { fn, cleared: false };
    timers.push(t);
    return t;
  }) as never;
  globalThis.clearTimeout = ((h: FakeTimer | undefined) => {
    if (h && typeof h === "object") h.cleared = true;
  }) as never;
  const live = () => timers.filter((t) => !t.cleared).length;
  const done = runPaseoWatch(paseo, createPaseoCache(), ac.signal, (s) => s, (o) => outputs.push(JSON.stringify(o)), {
    debounceMs: 30, stuckMs: 60_000, onlyRoot: "root01",
  });
  try {
    await waitFor(() => outputs.length > 0, 4000);
    timers.length = 0;
    // A timeline row arms T1; an agent update is due sooner, so it clears T1 and arms T2.
    emitRow();
    expect(live(), "T1 live").toBe(1);
    const t1Callback = timers.at(-1)!.fn;
    observer!.update?.(upsert({ ...kid, title: "kid-v3" }));
    expect(live(), "only T2 live after reschedule").toBe(1);
    // The already-dequeued T1 callback runs now: it must not null T2's
    // handle. (It also starts a rebuild from the superseded arming — the
    // same benign extra rebuild a real dequeue race produces; the verdict
    // here is only whether T2 stays owned.)
    t1Callback();
    await waitFor(() => outputs.some((o) => o.includes("kid-v3")), 4000);
    // An owned T2 is already due soon enough and is kept; a clobbered handle would arm a T3 beside it.
    observer!.update?.(upsert({ ...kid, title: "kid-v4" }));
    expect(live(), "still one debounce timer after the next update").toBe(1);
    // Abort: the teardown clears `debounceTimer` — the live timer must be
    // that one, or an orphaned timer outlives the exited watch.
    ac.abort();
    await done.catch(() => {});
    expect(live(), "no live debounce timer after teardown").toBe(0);
  } finally {
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
    ac.abort();
    await done.catch(() => {});
  }
});

test("timerDelay floors fractional ms and clamps non-finite delays to the timer cap", async () => {
  const { timerDelay } = await import("../server/timers");
  const MAX_TIMER_MS = 2_147_483_647;
  // Fractional delays floor (never reach setTimeout fractional, matching saneNow/spanMs):
  // 0.5 ms floors to 0 instead of scheduling a sub-ms timer whose truncated value differs
  // from every comparison that re-reads the delay.
  expect(timerDelay(0.5)).toBe(0);
  expect(timerDelay(1.9)).toBe(1);
  expect(timerDelay(2147483647.9)).toBe(MAX_TIMER_MS);
  expect(timerDelay(-0.5)).toBe(0);
  // Non-finite/oversized delays clamp to the cap instead of wrapping through setTimeout's
  // 32-bit conversion to 1 ms; NaN would poison Math.min/max to NaN.
  expect(timerDelay(Number.NaN)).toBe(MAX_TIMER_MS);
  expect(timerDelay(Number.POSITIVE_INFINITY)).toBe(MAX_TIMER_MS);
  // -Infinity is non-finite too: floor(-Infinity) is -Infinity and Math.max(0, -Infinity)
  // is 0, so a NaN-only guard fired the timer immediately instead of parking it at the cap
  // (the agy-watch twin parks every non-finite delay at MAX_TIMER_MS).
  expect(timerDelay(Number.NEGATIVE_INFINITY)).toBe(MAX_TIMER_MS);
  expect(timerDelay(1e21)).toBe(MAX_TIMER_MS);
  expect(timerDelay(-100)).toBe(0);
  expect(timerDelay(250)).toBe(250);
});

// instantOfStamp memo coverage (server/paseo-watch.ts): the memo claims no
// timing figure beside an interleaved base, so the proof it owes is a work
// count (one Date.parse per distinct stamp until the cache clears) plus the
// verdict (same instant every call, keyed by string not id, NaN for empty).
// Counting Date.parse calls replaces a wall-time verdict: on a loaded runner
// a timing bound would false-fail the unchanged memo and pass a
// re-parse-per-call regression on a fast one. The planted-fault half (a
// disagreeing repeat) fails if the memo ever serves a different instant for
// the same stamp or keys by anything but the stamp string.
// Proof for the memberListRows heading cache (client/members.tsx headingRow):
// one shared frozen row per label+count serves every recompute, a count change
// mints a fresh row without rewriting a handed-out one, and a caller mutating a
// handed-out row cannot rewrite the cache. The order-only tests in
// tests/art.test.ts/tests/seen.test.ts pass on fresh unfrozen rows too, so they
// never fail the cache, the freeze or the count-mismatch mint: removing the
// freeze or mutating the cached row in place on a count change kept passing
// them while later recomputes rendered the first section's count forever.
test("memberListRows shares a frozen heading row per label and count, minting fresh on a count change", async () => {
  const { memberListRows } = await import("../client/members");
  const m = (name: string) => ({ name }) as never;
  const one = [["Needs attention", [m("a")]]] as never;
  const two = [["Needs attention", [m("a"), m("b")]]] as never;
  const first = memberListRows(one, [], true)[0]!;
  const againRows = memberListRows(one, [], true);
  // Same label+count: the one shared object, frozen.
  expect(againRows[0]).toBe(first);
  expect(Object.isFrozen(first)).toBe(true);
  // A caller write cannot stick: strict-mode assignment to a frozen row throws,
  // sloppy writes silently no-op — either way the shared row keeps its count.
  try { (first as { count: number }).count = 99; } catch { /* frozen write refused */ }
  expect(first).toEqual({ kind: "heading", label: "Needs attention", count: 1 });
  expect(memberListRows(one, [], true)[0]).toBe(first);
  // Count mismatch mints a fresh row; the handed-out row is never rewritten.
  const grown = memberListRows(two, [], true)[0]!;
  expect(grown).not.toBe(first);
  expect(grown).toEqual({ kind: "heading", label: "Needs attention", count: 2 });
  expect(first).toEqual({ kind: "heading", label: "Needs attention", count: 1 });
  // Member rows stay fresh per call (they carry the member reference).
  const a = memberListRows(one, [], true);
  const b = memberListRows(one, [], true);
  expect(a[1]).not.toBe(b[1]);
  expect(a[1]).toEqual(b[1]);
});

test("instantOfStamp parses each distinct stamp once and reuses its instant", async () => {
  const { instantOfStamp } = await import("../server/paseo-watch");
  const realParse = Date.parse;
  let parses = 0;
  const restoreParse = captureDateParse(() => { parses++; });
  try {
    // Fresh stamp strings per run: the memo is module-global, so an earlier
    // test in this process may already hold these instants (counting would
    // then read 0 parses for a correct memo and false-fail the gate). The
    // tick is digits only after the one fractional dot: a second dot (the
    // old `${Date.now()}.${parses}` shape) made Date.parse return NaN, so
    // every `toBe(realParse(...))` below passed vacuously on NaN==NaN and
    // the memo's instant was never actually verified.
    const tick = `${Date.now()}${String(parses).padStart(3, "0")}`;
    const a = `2026-12-10T11:59:30.${tick}Z`;
    const b = `2026-12-10T11:59:31.${tick}Z`;
    expect(instantOfStamp(a)).toBe(realParse(a));
    expect(parses).toBe(1);
    // Repeat of the same stamp: served from the memo, no second parse, same instant.
    expect(instantOfStamp(a)).toBe(realParse(a));
    expect(parses).toBe(1);
    // A different stamp string parses once for itself (keyed by string, never by id).
    expect(instantOfStamp(b)).toBe(realParse(b));
    expect(parses).toBe(2);
    // Empty stamp never parses (NaN by construction).
    expect(Number.isNaN(instantOfStamp(""))).toBe(true);
    expect(parses).toBe(2);
    // A/A sentinel: a run-unique stamp no earlier test can hold, checked
    // against the real parser. A memo serving a stale instant for an unseen
    // key fails here even where the counts above still read 1/2.
    const c = `2026-12-10T11:59:32.${tick}${parses}Z`;
    expect(instantOfStamp(c)).toBe(realParse(c));
    expect(parses).toBe(3);
    expect(instantOfStamp(c)).toBe(realParse(c));
    expect(parses).toBe(3);
    // LRU: a stamp re-read after one-off churn survives eviction (a hit moves it
    // to the tail); FIFO evicted the oldest recurring stamps first. Run-unique
    // hot stamp, then >cap distinct churn stamps, then the hot stamp again:
    // still served from the memo (no new parse). This also refills the touches
    // above (a/b/c may be evicted by the churn — no later case reads them).
    const hot = `2028-03-04T05:06:07.${tick}Z`;
    expect(instantOfStamp(hot)).toBe(realParse(hot));
    const afterHot = parses;
    instantOfStamp(hot); // touch: now newest
    for (let i = 0; i < 4095; i++) instantOfStamp(`2028-03-04T05:06:08.${tick}${i}Z`);
    expect(instantOfStamp(hot)).toBe(realParse(hot));
    expect(parses).toBe(afterHot + 4095);
  } finally {
    restoreParse();
  }
});

test("normalizedCols refuses counts past the safe-integer range instead of an unrepresentable loop length", async () => {
  const { normalizedCols } = await import("../client/art");
  // Ordinary counts floor as before (pinned in tests/hermes.test.ts; restated here so the
  // unsafe-range refusal below is read against the unchanged small-count behavior).
  expect(normalizedCols(4)).toBe(4);
  expect(normalizedCols(2.9)).toBe(2);
  expect(normalizedCols(Number.MAX_SAFE_INTEGER)).toBe(Number.MAX_SAFE_INTEGER);
  // Past 2^53-1 the count's own arithmetic stops representing it (`2**53 + 1 === 2**53`,
  // `phase % cols` drops low bits a frame index needs), so an unsafe count reads as 0
  // (still) rather than driving a loop period no consumer can reproduce exactly. Pre-fix,
  // Math.floor(1e21) returned 1e21 and the sprite animated over it.
  for (const bad of [2 ** 53, 1e21, Number.POSITIVE_INFINITY, Number.NaN, -3, 0.9]) {
    expect(normalizedCols(bad), String(bad)).toBe(0);
  }
});

// Concurrency: onlyRoot relevance keys off trackedTreeIds, the previous settled
// frame's tree (empty until the first rebuild lands). An upsert arriving while
// that first build is in flight read irrelevant (parent not yet tracked), was
// applied to agentsById, and never scheduled the rebuild that would show it —
// the emitted frame stayed stale until an unrelated event. Same for a child
// joining mid-life via a parent created after the last frame.
test("runPaseoWatch onlyRoot: updates during the first build and via a mid-build parent are not lost", async () => {
  const { runPaseoWatch, createPaseoCache } = await import("../server/paseo-watch");
  const { PARENT_LABEL } = await import("../server/paseo");
  const now = Date.parse("2026-12-10T10:00:00Z");
  const mk = (id: string, parent?: string, title = id) => ({
    id, provider: "claude", model: null, title, status: "idle",
    labels: parent ? { [PARENT_LABEL]: parent } : {},
    updatedAt: new Date(now).toISOString(), archivedAt: null, attentionReason: null, lastError: undefined,
  });
  const root = mk("root01");
  const kid = mk("kid001", "root01");
  let observer: { snapshot?: (s: unknown) => void; update?: (m: unknown) => void } | undefined;
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((r) => { releaseFirst = r; });
  let calls = 0;
  const entry = (a: object) => ({ agent: a, project: { projectName: "p" } });
  const upsert = (agent: object) => ({ type: "agent_update", payload: { kind: "upsert", agent, project: { projectName: "p" } } });
  const paseo = {
    agents: {
      list: async (opts?: { subscribe?: object }) => {
        const base = { entries: [entry(root), entry(kid)], pageInfo: { hasMore: false, nextCursor: null } };
        if (!opts?.subscribe) return base;
        return { ...base, subscription: { subscriptionId: "s1", subscribe: (obs: typeof observer) => { observer = obs; return () => {}; }, release: async () => {} } };
      },
      ref: (id: string) => ({
        timeline: {
          refetch: async () => {
            calls++;
            if (calls === 1) { await firstGate; }
            return { epoch: "e", hasOlder: false, startCursor: null, entries: [{ item: { type: "user_message", text: `hi ${id}` }, timestamp: "2026-12-10T09:00:00Z", seqStart: 1, seqEnd: 1 }] };
          },
        },
      }),
    },
  } as never;
  const ac = new AbortController();
  const outputs: string[] = [];
  const done = runPaseoWatch(paseo, createPaseoCache(), ac.signal, (s) => s, (o) => { outputs.push(JSON.stringify(o)); }, {
    debounceMs: 5, stuckMs: 60_000, onlyRoot: "root01",
  });
  try {
    // Same monotonic bound as the outputs waitFor below: a bare await on the
    // fetch-begin mark hangs the whole suite if the build never reaches the
    // fetch (no verdict at all), where waitFor refuses by name in 4 s.
    await waitFor(() => calls >= 1, 4000).catch((e) => { throw new Error(`first fetch never began (calls=${calls}): ${e}`); });
    // Mid-first-build: kid retitle (parent not yet in trackedTreeIds).
    observer!.update?.(upsert({ ...kid, title: "kid-TITLED" }));
    releaseFirst();
    await waitFor(() => outputs.some((o) => o.includes("kid-TITLED")), 4000);
    // Explicit verdict, not only the waitFor throw: the mid-build retitle
    // must land as the kid member's role (buildPaseoSwarm maps title ->
    // role, name stays the provider handle), or a frame echoing the string
    // in another field would pass the wait with the update lost.
    // Structured over the serialized frame, not substring-only: the member
    // rows are the swarm projection's observable output.
    const kidFrame = outputs.map((o) => JSON.parse(o) as { members?: { agentId: string; role: string }[] }[]).flat().find((s) => s.members?.some((m) => m.agentId === "kid001" && m.role === "kid-TITLED"));
    // Exact member row, not toBeDefined: a frame carrying kid001 with the old
    // title (or an empty role) would satisfy definedness while losing the update.
    expect(
      kidFrame?.members?.find((m) => m.agentId === "kid001"),
      "mid-build retitle lands as the kid member's role",
    ).toEqual(expect.objectContaining({ agentId: "kid001", role: "kid-TITLED" }));
    // Non-vacuity by work, not a bare >0: the settled kid frame reached
    // the subscriber (the waitFor above already required it), so the
    // output count is at least that one frame — a count that passes on an
    // empty or unrelated frame decides nothing here.
    expect(outputs.length).toBeGreaterThanOrEqual(1);
    expect(kidFrame).toBeDefined();
    // Post-frame join: new parent under root, then its child — neither in the
    // last frame's tracked set when the child arrives.
    observer!.update?.(upsert(mk("mid001", "root01", "mid-TITLED")));
    observer!.update?.(upsert(mk("leaf001", "mid001", "leaf-TITLED")));
    await waitFor(() => outputs.some((o) => o.includes("leaf-TITLED")), 4000);
    const leafFrame = outputs.map((o) => JSON.parse(o) as { members?: { agentId: string; role: string }[] }[]).flat().find((s) => s.members?.some((m) => m.agentId === "leaf001" && m.role === "leaf-TITLED"));
    expect(
      leafFrame?.members?.find((m) => m.agentId === "leaf001"),
      "mid-build child join lands as the leaf member's role",
    ).toEqual(expect.objectContaining({ agentId: "leaf001", role: "leaf-TITLED" }));
    // The intermediate parent is in the same settled frame set (not a
    // half-applied join where the leaf appears without its parent).
    const midFrame = outputs.map((o) => JSON.parse(o) as { members?: { agentId: string; role: string }[] }[]).flat().find((s) => s.members?.some((m) => m.agentId === "mid001" && m.role === "mid-TITLED"));
    expect(
      midFrame?.members?.find((m) => m.agentId === "mid001"),
      "mid-build parent join lands as a member role",
    ).toEqual(expect.objectContaining({ agentId: "mid001", role: "mid-TITLED" }));
    // Same settled frame carries parent and leaf together: a half-applied
    // join (leaf without mid) would pass the two finds above on different
    // frames while showing a child whose parent never landed.
    expect(
      leafFrame?.members?.some((m) => m.agentId === "mid001" && m.role === "mid-TITLED"),
      "leaf frame also carries its mid parent (no half-applied join)",
    ).toBe(true);
  } finally {
    ac.abort();
    releaseFirst();
    await done.catch(() => {});
  }
});

/** A daemon whose timeline reads and subscriptions the test settles by hand, for runPaseoWatch lifetimes. */
function handDaemon(roster: { id: string; status: string; parent?: string }[]) {
  const stamp = new Date().toISOString();
  const agent = (a: { id: string; status: string; parent?: string }, updatedAt = stamp) => ({
    id: a.id, provider: "claude", model: null, title: a.id, status: a.status,
    labels: a.parent ? { "paseo.parent-agent-id": a.parent } : {}, updatedAt,
  });
  type Observer = { update(m: unknown): void; error?(e: unknown): void };
  type Sub = { id: string; emit: (ev: unknown) => void; reject: (e: Error) => void; stopped: boolean };
  const log: string[] = [];
  const subs: Sub[] = [];
  const state = { observer: null as Observer | null, released: 0, text: "hi", onRead: async (_id: string) => {} };
  const paseo = {
    agents: {
      list: async () => ({
        entries: roster.map((a) => ({ agent: agent(a), project: { projectName: "p" } })),
        pageInfo: { hasMore: false, nextCursor: null },
        subscriptionId: "s1",
        subscription: { subscribe: (o: Observer) => { state.observer = o; return () => {}; }, release: async () => { state.released++; } },
      }),
      ref: (id: string) => ({
        timeline: {
          refetch: async () => {
            log.push(`read ${id}`);
            const text = state.text;
            await state.onRead(id);
            return { epoch: "e", hasOlder: false, startCursor: null, entries: [{ item: { type: "user_message", text }, timestamp: stamp, seqStart: 1, seqEnd: 1 }] };
          },
          subscribe: (emit: (ev: unknown) => void) => {
            log.push(`subscribe ${id}`);
            const { promise: ready, reject } = Promise.withResolvers<void>();
            const sub: Sub = { id, emit, reject, stopped: false };
            subs.push(sub);
            // As the SDK: releasing a subscription the host has not accepted yet rejects its `ready`.
            return Object.assign(() => { sub.stopped = true; reject(new Error("Subscription released")); }, { ready });
          },
        },
      }),
    },
  } as never;
  const upsert = (a: { id: string; status: string; parent?: string }) =>
    state.observer!.update({ type: "agent_update", payload: { kind: "upsert", agent: agent(a, new Date(Date.now() + 1000).toISOString()), project: { projectName: "p" } } });
  return { paseo, state, subs, log, upsert };
}

async function handWatch(daemon: ReturnType<typeof handDaemon>, run: (outputs: Swarm[][], outcome: () => string, ac: AbortController) => Promise<void>, onlyRoot: string | null = "root01") {
  const { createPaseoCache, runPaseoWatch } = await import("../server/paseo-watch");
  const ac = new AbortController();
  const outputs: Swarm[][] = [];
  let outcome = "open";
  const done = runPaseoWatch(daemon.paseo, createPaseoCache(), ac.signal, (s) => s, (s) => outputs.push(s), { debounceMs: 5, ...(onlyRoot === null ? {} : { onlyRoot }) })
    .then(() => { outcome = "closed"; }, (e: unknown) => { outcome = String(e); });
  try {
    await run(outputs, () => outcome, ac);
  } finally {
    ac.abort();
    await done;
  }
}

const RUNNING_KID = [{ id: "root01", status: "idle" }, { id: "kid001", status: "running", parent: "root01" }];

test("runPaseoWatch: a member that stops before its timeline subscription is accepted does not end the watch", async () => {
  const daemon = handDaemon(RUNNING_KID);
  await handWatch(daemon, async (outputs, outcome) => {
    await waitFor(() => outputs.length === 1 && daemon.subs.length === 1);
    daemon.upsert({ id: "kid001", status: "idle", parent: "root01" });
    await waitFor(() => daemon.subs[0]!.stopped && outputs.length === 2);
    daemon.upsert({ id: "late01", status: "idle", parent: "root01" });
    await waitFor(() => outcome() !== "open" || outputs.length === 3);
    expect(outcome()).toBe("open");
    expect(outputs.at(-1)?.[0]?.members.map((m) => m.agentId)).toEqual(["root01", "kid001", "late01"]);
  });
});

test("runPaseoWatch: a lost timeline or agent-list subscription ends the watch with its error", async () => {
  const lost: [string, (d: ReturnType<typeof handDaemon>) => void][] = [
    ["timeline lost", (d) => d.subs[0]!.emit({ agentId: "kid001", event: { type: "error", error: "timeline lost" } })],
    ["list lost", (d) => d.state.observer!.error?.(new Error("list lost"))],
  ];
  for (const [message, lose] of lost) {
    const daemon = handDaemon(RUNNING_KID);
    await handWatch(daemon, async (outputs, outcome) => {
      await waitFor(() => outputs.length === 1 && daemon.subs.length === 1);
      lose(daemon);
      await waitFor(() => outcome() !== "open", 1000).catch(() => {});
      expect(outcome()).toBe(`Error: ${message}`);
      expect(daemon.state.released).toBe(1);
    });
  }
});

test("runPaseoWatch: a loss or an abort during the first build ends the watch at once", async () => {
  const ends: [string, (d: ReturnType<typeof handDaemon>, ac: AbortController) => void][] = [
    ["Error: list lost", (d) => d.state.observer!.error?.(new Error("list lost"))],
    ["Error: timeline lost", (d) => d.subs[0]!.emit({ agentId: "kid001", event: { type: "error", error: "timeline lost" } })],
    ["closed", (_d, ac) => ac.abort()],
  ];
  for (const [expected, end] of ends) {
    const daemon = handDaemon(RUNNING_KID);
    const { promise: gate, resolve: openGate } = Promise.withResolvers<void>();
    daemon.state.onRead = () => gate;
    await handWatch(daemon, async (outputs, outcome, ac) => {
      try {
        await waitFor(() => daemon.log.includes("read kid001"));
        end(daemon, ac);
        await waitFor(() => outcome() !== "open", 1000).catch(() => {});
        expect(outcome()).toBe(expected);
        expect(daemon.state.released).toBe(1);
        expect(outputs).toEqual([]);
      } finally {
        openGate();
      }
    });
  }
});

test("runPaseoWatch: closing the list mid-build starts no further timeline read", async () => {
  const roster = Array.from({ length: 40 }, (_, i) => ({ id: `root${i}`, status: "idle" }));
  const daemon = handDaemon(roster);
  const { promise: gate, resolve: openGate } = Promise.withResolvers<void>();
  daemon.state.onRead = () => gate;
  const reads = () => daemon.log.filter((l) => l.startsWith("read ")).length;
  let started = 0;
  await handWatch(daemon, async (_outputs, outcome, ac) => {
    await waitFor(() => reads() > 0);
    started = reads();
    ac.abort();
    await waitFor(() => outcome() !== "open");
    openGate();
    await Bun.sleep(20);
    expect(outcome()).toBe("closed");
  }, null);
  expect(started).toBeLessThan(roster.length);
  expect(reads()).toBe(started);
});

test("runPaseoWatch: a row appended while the first build reads is shown without another agent update", async () => {
  const daemon = handDaemon(RUNNING_KID);
  let appended = false;
  daemon.state.onRead = async (id) => {
    if (id !== "kid001" || appended) return;
    appended = true;
    daemon.state.text = "appended mid-read";
    for (const s of daemon.subs) s.emit({ agentId: id, event: { type: "timeline" } });
  };
  await handWatch(daemon, async (outputs) => {
    await waitFor(() => outputs.at(-1)?.[0]?.posts.some((p) => p.text === "appended mid-read") ?? false, 1000).catch(() => {});
    expect(outputs.at(-1)?.[0]?.posts.map((p) => p.text)).toContain("appended mid-read");
    expect(daemon.log[0]).toBe("subscribe kid001");
  });
});

test("timeline backfill restarts from the daemon's new tail when the history is replaced mid-walk", async () => {
  const { createPaseoCache, timelineCached } = await import("../server/paseo-watch");
  const row = (text: string, seq: number) => ({ item: { type: "assistant_message", text }, seqStart: seq, seqEnd: seq });
  // A `before` cursor from a dead epoch answers with the new epoch's tail and `reset`.
  const pages = [
    { epoch: "old", reset: false, hasOlder: true, startCursor: { epoch: "old", seq: 5 }, entries: [row("old 5", 5), row("old 6", 6)] },
    { epoch: "new", reset: true, hasOlder: true, startCursor: { epoch: "new", seq: 2 }, entries: [row("new 2", 2), row("new 3", 3)] },
    { epoch: "new", reset: false, hasOlder: false, startCursor: { epoch: "new", seq: 1 }, entries: [row("new 1", 1)] },
  ];
  const paseo = { agents: { ref: () => ({ timeline: { refetch: async () => pages.shift() } }) } } as never;
  const entries = (await timelineCached(paseo, createPaseoCache(), { id: "a1", updatedAt: "v1" })).entries;
  expect(entries.map((e) => (e.item as { text: string }).text)).toEqual(["new 1", "new 2", "new 3"]);
});

test("runPaseoWatch: one unreadable swarm neither ends the list watch nor hides the others", async () => {
  const daemon = handDaemon([
    { id: "root01", status: "idle" }, { id: "kid001", status: "idle", parent: "root01" },
    { id: "root02", status: "idle" }, { id: "kid002", status: "idle", parent: "root02" },
  ]);
  daemon.state.onRead = async (id) => { if (id === "kid002") throw new Error("timeline gone"); };
  await handWatch(daemon, async (outputs, outcome) => {
    await waitFor(() => outputs.length > 0 || outcome() !== "open");
    expect(outcome()).toBe("open");
    expect(outputs[0]!.map((s) => s.id)).toEqual(["paseo:root01"]);
    daemon.state.onRead = async () => {};
    daemon.upsert({ id: "root01", status: "idle" });
    await waitFor(() => outputs.at(-1)!.length === 2);
  }, null);
});

test("runPaseoWatch: a steady stream of rows still refreshes the swarm", async () => {
  const daemon = handDaemon(RUNNING_KID);
  await handWatch(daemon, async (outputs) => {
    await waitFor(() => outputs.length === 1 && daemon.subs.length === 1);
    daemon.state.text = "busy";
    // Rows arrive faster than the timeline debounce and never pause.
    const rows = setInterval(() => daemon.subs[0]!.emit({ agentId: "kid001", event: { type: "timeline" } }), 20);
    try {
      await waitFor(() => outputs.at(-1)![0]!.posts.some((p) => p.text === "busy"), EVENT_MS);
    } finally {
      clearInterval(rows);
    }
  });
});

test("a one-swarm read drops every other cached swarm", async () => {
  const { buildPaseoSwarmsFromAgents, createPaseoCache, listAllAgents } = await import("../server/paseo-watch");
  const daemon = handDaemon([
    { id: "root01", status: "idle" }, { id: "kid001", status: "idle", parent: "root01" },
    { id: "root02", status: "idle" }, { id: "kid002", status: "idle", parent: "root02" },
  ]);
  const cache = createPaseoCache();
  const agents = await listAllAgents(daemon.paseo);
  await buildPaseoSwarmsFromAgents(daemon.paseo, cache, agents, "root01");
  await buildPaseoSwarmsFromAgents(daemon.paseo, cache, agents, "root02");
  expect([...cache.built.keys()]).toEqual(["root02"]);
  expect([...cache.timelines.keys()].sort()).toEqual(["kid002", "root02"]);
});
