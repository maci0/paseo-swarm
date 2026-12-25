import { afterEach, expect, mock, test } from "bun:test";

// screens.tsx imports react-native and the plugin client (whose installed build
// lacks useActionScope); stub both so the sheet-name tests below run standalone.
// In a shared process another file's thinner mock can win: the sheet tests
// re-register these before importing screens (see below).
mock.module("react-native", () => reactNativeStub)
mock.module("@getpaseo/plugin/client", () => pluginClientStub)
mock.module("@getpaseo/plugin/client/ui", () => pluginUiStub)

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { inspectAgySwarm, parseAgySwarm } from "../server/agy";
import { boardModel, briefTitle } from "../shared/tasks";
import { transcriptAlerts } from "./agy-read";
import { scratchRoot, pluginClientStub, pluginUiStub, reactNativeStub } from "./scratch";

// Timer installs below restore in finally; a timed-out test never runs its
// finally, so afterEach restores the module-load reals (runs on timeout too).
const REAL_SET_TIMEOUT = globalThis.setTimeout;
const REAL_CLEAR_TIMEOUT = globalThis.clearTimeout;
afterEach(() => {
  globalThis.setTimeout = REAL_SET_TIMEOUT;
  globalThis.clearTimeout = REAL_CLEAR_TIMEOUT;
});

// Brief texts from a real agy swarm ("tiny date CLI"); expected titles are what agy 1.5.25's own Members tab shows.
const CHECKER = '@checker You are the reviewer; never edit files. Review README.md (from docs-writer, channel "docs").';
const WRITER = '@code-writer You own date.sh in the workspace root (only that file). Write it in under 10 lines.';

test.serial("keep() stores nothing for values JSON cannot name instead of throwing into the effect", async () => {
  const data = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      get length() { return data.size; },
      key: (i: number) => [...data.keys()][i] ?? null,
      getItem: (k: string) => data.get(k) ?? null,
      setItem: (k: string, v: string) => void data.set(k, v),
      removeItem: (k: string) => void data.delete(k),
    },
  });
  mock.module("react-native", () => reactNativeStub)
  mock.module("@getpaseo/plugin/client", () => pluginClientStub)
  mock.module("@getpaseo/plugin/client/ui", () => pluginUiStub)
  const { keep, recall } = await import("../client/stash");
  const { z } = await import("zod");
  const schema = z.object({ n: z.number() });
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  try {
    expect(() => keep("undef", undefined)).not.toThrow();
    expect(() => keep("fn", () => 1)).not.toThrow();
    expect(() => keep("cycle", cyclic)).not.toThrow();
    expect(recall("undef", schema)).toBeUndefined();
    expect(recall("fn", schema)).toBeUndefined();
    expect(recall("cycle", schema)).toBeUndefined();
    keep("undef", { n: 1 });
    expect(recall("undef", schema)).toEqual({ n: 1 });
  } finally {
    Reflect.deleteProperty(globalThis, "localStorage");
  }
});

test("brief titles shorten like agy's", () => {
  expect(briefTitle(CHECKER, "checker")).toBe("Reviewer; never edit files");
  expect(briefTitle(WRITER, "code-writer")).toBe("Date.sh in the workspace root (only that file)");
  expect(briefTitle("@x You are `x`, a harsh critic of every line in the parser and the lexer and the docs too.", "x")).toBe(
    "Harsh critic of every line in the parser and the lexer and the docs too",
  );
});

const ROSTER = JSON.stringify({
  members: {
    coordinator: { conversation_id: "c0", role: "coordinator" },
    checker: { conversation_id: "c1", role: "worker" },
    "code-writer": { conversation_id: "c2", role: "worker" },
    planner: { conversation_id: "c3", role: "worker" },
  },
});
const line = (seq: number, agent: string, text: string, kind = "") => JSON.stringify({ seq, agent, text, time: "2026-12-11 12:29:49", kind });
const idle = () => ({ idle: true, alert: null, activity: "" });

test("a member asking someone who has not answered waits on them; the swarm closes on [done]", () => {
  const posts = [line(1, "coordinator", CHECKER, "brief"), line(2, "coordinator", WRITER, "brief"), line(3, "code-writer", "@checker please review date.sh")];
  const open = boardModel(parseAgySwarm("x", ROSTER, posts.join("\n"), idle)!);
  expect(open.closed).toBe(false);
  expect([...open.waiting]).toEqual([["code-writer", { on: "checker", seq: 3 }]]);
  expect(open.tasks.map((t) => [t.id, t.title, t.state])).toEqual([
    ["checker", "Reviewer; never edit files", "queued"],
    ["code-writer", "Date.sh in the workspace root (only that file)", "blocked"],
    ["planner", "planner", "queued"],
  ]);

  const answered = [...posts, line(4, "checker", "@code-writer re #3: approved"), line(5, "coordinator", "@all [done] wrapping up")];
  const done = boardModel(parseAgySwarm("x", ROSTER, answered.join("\n"), idle)!);
  expect(done.closed).toBe(true);
  expect(done.waiting.size).toBe(0);
  expect(done.tasks.map((t) => t.state)).toEqual(["done", "done", "queued"]);
});

test("a dash after the leading mentions is a separator, as in agy", () => {
  const posts = [line(1, "coordinator", "@checker You are checker — the reviewer.", "brief"), line(2, "checker", "@coordinator — looks fine"), line(3, "coordinator", "@all — [done] wrapping up")];
  const m = boardModel(parseAgySwarm("x", ROSTER, posts.join("\n"), idle)!);
  expect(m.closed).toBe(true);
  expect(m.tasks[0]).toMatchObject({ title: "Reviewer", line: "looks fine", state: "done" });
});

test("a worker the plan does not name keeps its brief title, whatever its name", () => {
  const roster = JSON.stringify({ members: { coordinator: { conversation_id: "c0", role: "coordinator" }, checker: { conversation_id: "c1", role: "worker" }, constructor: { conversation_id: "c2", role: "worker" } } });
  const plan = JSON.stringify({ goal: { title: "Ship", line: "" }, threads: [], tasks: {} });
  const m = boardModel(parseAgySwarm("x", roster, line(1, "coordinator", CHECKER, "brief"), idle, undefined, plan)!);
  expect([...m.titles]).toEqual([["checker", "Reviewer; never edit files"]]);
  expect(m.tasks.map((t) => t.title)).toEqual(["Reviewer; never edit files", "constructor"]);
});

test("plan.json names tasks and threads when no narrator writes a view", () => {
  const plan = JSON.stringify({
    goal: { title: "Ship date CLI", line: "two files" },
    threads: [{ id: "t1", title: "Code", tasks: ["code-writer", "checker", "ghost"] }],
    tasks: { "code-writer": "Write date.sh", ghost: "nobody" },
  });
  const m = boardModel(parseAgySwarm("x", ROSTER, line(1, "coordinator", WRITER, "brief"), idle, undefined, plan)!);
  expect(m.goal).toEqual({ title: "Ship date CLI", line: "two files" });
  expect(m.titles.get("code-writer")).toBe("Write date.sh");
  expect(m.threads.map((t) => [t.title, t.tasks.map((x) => x.id)])).toEqual([["Code", ["code-writer", "checker"]]]);
  expect(parseAgySwarm("x", ROSTER, "", idle, undefined, "{not json")?.plan).toBeNull();
});

test("narrated workstreams use the short copy and pick up a waiting owner", () => {
  const view = JSON.stringify({
    workstreams: [
      { id: "ws-code", title: "date.sh, executable, prints ISO date", owners: ["code-writer"], state: "active", refs: [{ seq: 2 }], short: { title: "Write date.sh", line: "in review" } },
    ],
  });
  const posts = [line(1, "coordinator", WRITER, "brief"), line(2, "code-writer", "@checker can you review?")];
  const m = boardModel(parseAgySwarm("x", ROSTER, posts.join("\n"), idle, () => ({ path: "mem:tasks-view", text: view, html: null, fileOk: () => false }))!);
  expect(m.tasks.map((t) => [t.title, t.line, t.state, t.waiting])).toEqual([["Write date.sh", "in review", "blocked", { on: "checker", seq: 2 }]]);
});

test("a copy's title comes from its own brief, not one that calls it by prefix", () => {
  const roster = JSON.stringify({ members: { coordinator: { role: "coordinator" }, parser: { role: "worker" }, "parser-2": { role: "worker" } } });
  const posts = [line(1, "coordinator", "@parser You own the lexer.", "brief"), line(2, "coordinator", "@parser-2 You own the parser tests.", "brief")];
  const m = boardModel(parseAgySwarm("x", roster, posts.join("\n"))!);
  expect([...m.titles]).toEqual([
    ["parser", "Lexer"],
    ["parser-2", "Parser tests"],
  ]);
});

test("a worker's decision, review or quota item in the narrator's view waits on the coordinator", () => {
  const view = JSON.stringify({
    attention: [
      { id: "a1", kind: "decision", severity: "high", title: "Which date format?", refs: [{ seq: 2 }] },
      { id: "a2", kind: "failure", severity: "high", title: "tests fail", refs: [{ member: "checker" }] },
      { id: "a3", kind: "fyi", title: "fyi", refs: [{ member: "planner" }] },
    ],
  });
  const posts = [line(1, "coordinator", WRITER, "brief"), line(2, "code-writer", "Started on date.sh")];
  const m = boardModel(parseAgySwarm("x", ROSTER, posts.join("\n"), idle, () => ({ path: "mem:asks-view", text: view, html: null, fileOk: () => false }))!);
  expect([...m.waiting]).toEqual([["code-writer", { on: "coordinator", seq: 2 }]]);
});

test("a worker out of quota waits on the coordinator", () => {
  const quota = (conv: string) => ({ idle: true, alert: conv === "c2" ? ("quota" as const) : null, activity: "" });
  const m = boardModel(parseAgySwarm("x", ROSTER, line(1, "coordinator", WRITER, "brief"), quota)!);
  expect([...m.waiting]).toEqual([["code-writer", { on: "coordinator", seq: 0 }]]);
});


test("inspectAgySwarm tolerates a swarm folder vanishing mid-poll (concurrent rotation)", () => {
  const root = scratchRoot("tasks-race-");
  try {
    const loc = { id: "agy:antigravity-cli:11111111-1111-1111-1111-111111111111", dir: join(root, "swarm"), brain: root };
    mkdirSync(loc.dir, { recursive: true });
    writeFileSync(join(loc.dir, "members.json"), JSON.stringify({ members: { coordinator: { role: "coordinator" } } }));
    writeFileSync(join(loc.dir, "board.jsonl"), line(1, "coordinator", "hi"));
    expect(inspectAgySwarm({ id: loc.id, dir: loc.dir, brain: loc.brain }).swarm?.id).toBe(loc.id);
    // Writer deletes everything between polls: the next read must not throw ENOENT.
    rmSync(loc.dir, { recursive: true, force: true });
    expect(() => inspectAgySwarm({ id: loc.id, dir: loc.dir, brain: loc.brain })).not.toThrow();
    expect(inspectAgySwarm({ id: loc.id, dir: loc.dir, brain: loc.brain }).swarm).toBeNull();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test.serial("alert helpers read only the newest step; a torn newest line is skipped", async () => {
  const { idleFromTranscript } = await import("../server/agy");
  const step = (o: object) => JSON.stringify(o);
  const toolError = step({ type: "RUN_COMMAND", status: "ERROR", error: "exit 1" });
  const modelError = step({ type: "ERROR_MESSAGE", error: "429" });
  expect(transcriptAlerts([
    { tail: toolError, age: 59_999 },
    { tail: toolError, age: 60_000 },
    { tail: toolError, age: 120_000 },
    { tail: `${toolError}\n{"type":"RUN_COMMAND"`, age: 120_000 },
    { tail: `[${modelError}]` },
    { tail: `${modelError}\n${step({ type: "PLANNER_RESPONSE", tool_calls: [] })}` },
  ])).toEqual([null, "error", "error", "error", null, null]);
  const wait = step({ type: "PLANNER_RESPONSE", tool_calls: [{ name: "swarm_wait" }] });
  expect(idleFromTranscript(`${step({ type: "GENERIC", status: "DONE" })}\n${wait}`)).toBe(false);
});

test("board seqs that are not safe integers are renumbered monotonically, and unread stays an integer count", () => {
  // 1e999 parses to Infinity in JSON; 1.5/-5/1e21 are not seq identities (1e21 and 1e21+1 collapse to one double).
  const board = [
    '{"seq":1e999,"agent":"coordinator","text":"a"}',
    '{"seq":1.5,"agent":"coordinator","text":"b"}',
    '{"seq":-5,"agent":"coordinator","text":"c"}',
    '{"seq":1000000000000000000000,"agent":"coordinator","text":"d"}',
    '{"seq":1000000000000000000001,"agent":"coordinator","text":"e"}',
    '{"seq":10,"agent":"coordinator","text":"f"}',
    '{"agent":"coordinator","text":"g"}',
  ].join("\n");
  const s = parseAgySwarm("x", ROSTER, board)!;
  // Valid stated seqs are kept (10, then the missing one takes 11); invalid ones are renumbered.
  expect(s.posts.map((p) => p.seq)).toEqual([1, 2, 3, 4, 5, 10, 11]);
  // A fractional read cursor is untracked (null), not 0.1 unread.
  const frac = JSON.stringify({ members: { coordinator: { role: "coordinator" }, checker: { role: "worker", last_read_seq: 1.9 } } });
  expect(parseAgySwarm("x", frac, line(2, "coordinator", "hi"))?.members.find((m) => m.name === "checker")?.unread).toBeNull();
});

test("missing seqs still get unique monotone numbers after explicit and torn lines", () => {
  const board = ['{"seq":10,"agent":"coordinator","text":"a"}', "not json", '{"agent":"coordinator","text":"b"}', '{"seq":2,"agent":"coordinator","text":"c"}'].join("\n");
  expect(parseAgySwarm("x", ROSTER, board)?.posts.map((p) => [p.seq, p.text])).toEqual([
    [10, "a"],
    [11, "b"],
    [12, "c"],
  ]);
});

test("inspectAgySwarm ignores NaN stuck/settle spans (uses the defaults)", () => {
  const root = scratchRoot("tasks-nan-span-");
  try {
    const conv = "22222222-2222-2222-2222-222222222222";
    const loc = { id: `agy:antigravity-cli:${conv}`, dir: join(root, "swarm"), brain: root };
    mkdirSync(join(root, conv, ".system_generated", "logs"), { recursive: true });
    mkdirSync(loc.dir, { recursive: true });
    writeFileSync(join(loc.dir, "members.json"), JSON.stringify({ members: { coordinator: { conversation_id: conv, role: "coordinator" } } }));
    writeFileSync(join(loc.dir, "board.jsonl"), line(1, "coordinator", "hi"));
    writeFileSync(
      join(root, conv, ".system_generated", "logs", "transcript.jsonl"),
      `${JSON.stringify({ type: "PLANNER_RESPONSE", tool_calls: [{ name: "read_file", args: { Path: "/x" } }] })}\n`,
    );
    const now = Date.now();
    // 11 minutes on with stuckMs NaN: the default 10 minutes has passed, so the member is stuck
    // (with the NaN span it was never stuck and no deadline was armed).
    const out = inspectAgySwarm(loc, now + 11 * 60 * 1000, { stuckMs: Number.NaN, settleMs: Number.NaN });
    expect(out.swarm?.members[0]?.alert).toBe("stuck");
    // Before the default deadline, a deadline must still be armed.
    const early = inspectAgySwarm(loc, now, { stuckMs: Number.NaN });
    expect(early.nextDeadlineMs).not.toBeNull();
    expect(early.nextDeadlineMs!).toBeGreaterThan(now);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test.serial("listSheetNames matches the flatMap reference as a class set", async () => {
  mock.module("@getpaseo/plugin/client", () => pluginClientStub)
  mock.module("react-native", () => reactNativeStub)
  mock.module("@getpaseo/plugin/client/ui", () => pluginUiStub)
  const { listSheetNames } = await import("../client/screens");
  const { characterSheets } = await import("../client/art");
  const listSheetNamesReference = (swarms: Parameters<typeof listSheetNames>[0]) =>
    swarms.flatMap((s) => characterSheets([s.coordinator, ...s.party.map((m) => m.name)], s.coordinator));
  const summary = (coordinator: string, party: string[]) =>
    ({ coordinator, party: party.map((name) => ({ name, state: "working" })) }) as never;
  const swarms = [
    summary("lead", ["writer", "checker"]),
    summary("lead", ["writer", "planner"]),
    summary("other", ["lead", "writer"]),
    summary("lead", []),
    summary("zzz-no-match", ["writer"]),
  ];
  const got = listSheetNames(swarms);
  const want = listSheetNamesReference(swarms);
  // Same class set; the reference repeats a class per swarm, the deduped form once per coordinator.
  expect([...new Set(got)].sort()).toEqual([...new Set(want)].sort());
  // Deduped per coordinator, not globally: the same class under two coordinators repeats.
  expect(got.length).toBeLessThan(want.length);
  expect(listSheetNames([])).toEqual([]);
  expect(new Set(listSheetNames([summary("lead", ["lead"])])).size).toBe(1);
});

test.serial("listSheetNames skips folded workspaces, whose rows draw nothing", async () => {
  mock.module("@getpaseo/plugin/client", () => pluginClientStub)
  mock.module("react-native", () => reactNativeStub)
  mock.module("@getpaseo/plugin/client/ui", () => pluginUiStub)
  const { listSheetNames } = await import("../client/screens");
  const { characterSheets } = await import("../client/art");
  const summary = (coordinator: string, party: string[], workspace: string): { coordinator: string; workspace: string; party: { name: string; state: string }[] } =>
    ({ coordinator, workspace, party: party.map((name) => ({ name, state: "working" })) });
  const swarms = [summary("lead", ["writer"], "Alpha"), summary("other", ["mage"], "Beta"), summary("solo", [], "")];
  const classesOf = (s: (typeof swarms)[number]) => characterSheets([s.coordinator, ...s.party.map((m) => m.name)], s.coordinator);
  // Folding Beta drops exactly Beta's classes; Alpha and the "" workspace (grouped as "Other") stay.
  // Classes shared with a still-open swarm (both coordinators draw commander) stay fetched.
  const folded = listSheetNames(swarms as never, new Set(["Beta"]));
  expect([...new Set(folded)].sort()).toEqual([...new Set([...classesOf(swarms[0]!), ...classesOf(swarms[2]!)])].sort());
  const betaOnly = classesOf(swarms[1]!).filter((c) => ![...classesOf(swarms[0]!), ...classesOf(swarms[2]!)].includes(c));
  expect(betaOnly.length).toBeGreaterThan(0);
  for (const c of betaOnly) expect(folded).not.toContain(c);
  // Folding "Other" drops the workspace-less swarm; unfolding (empty set) restores every class.
  // Floor mirrors betaOnly above: solo is a lone coordinator (commander), which
  // Alpha's lead also draws, so otherOnly may legitimately be empty here — assert
  // the exact folded set instead of letting an empty loop pass vacuously.
  const otherOnly = classesOf(swarms[2]!).filter((c) => ![...classesOf(swarms[0]!), ...classesOf(swarms[1]!)].includes(c));
  const foldedOther = listSheetNames(swarms as never, new Set(["Other"]));
  expect([...new Set(foldedOther)].sort()).toEqual([...new Set([...classesOf(swarms[0]!), ...classesOf(swarms[1]!)])].sort());
  for (const c of otherOnly) expect(foldedOther).not.toContain(c);
  expect([...new Set(listSheetNames(swarms as never))].sort()).toEqual([...new Set(swarms.flatMap(classesOf))].sort());
});


test.serial("listRows flattens groups for the virtualized list and omits folded rows", async () => {
  mock.module("@getpaseo/plugin/client", () => pluginClientStub)
  mock.module("react-native", () => reactNativeStub)
  mock.module("@getpaseo/plugin/client/ui", () => pluginUiStub)
  const { listRows } = await import("../client/screens");
  const row = (id: string) => ({ id }) as never;
  const groups: [string, never[]][] = [
    ["A", [row("a1"), row("a2")]],
    ["B", [row("b1")]],
  ];
  const label = (rows: ReturnType<typeof listRows>) => rows.map((r) => (r.kind === "header" ? `H:${r.name}` : r.s.id));
  expect(label(listRows(groups, new Set()))).toEqual(["H:A", "a1", "a2", "H:B", "b1"]);
  expect(label(listRows(groups, new Set(["A"])))).toEqual(["H:A", "H:B", "b1"]);
  expect(listRows([], new Set(["A"]))).toEqual([]);
});

test.serial("swarmSheetNames matches the undeduped reference as a class set", async () => {
  mock.module("@getpaseo/plugin/client", () => pluginClientStub)
  mock.module("react-native", () => reactNativeStub)
  mock.module("@getpaseo/plugin/client/ui", () => pluginUiStub)
  const { swarmSheetNames } = await import("../client/screens");
  const { characterSheets } = await import("../client/art");
  // Roster-only by design: poster-only classes (the "ghost" below) stay off the
  // open-time fetch and load with the Graph tab (graphSheetNames), which still
  // covers every sender. The reference here is the roster form.
  const swarmSheetNamesReference = (s: Parameters<typeof swarmSheetNames>[0]) =>
    characterSheets([s.coordinator, ...s.members.map((m) => m.name)], s.coordinator);
  const post = (from: string) => ({ from }) as never;
  const s = {
    coordinator: "lead",
    members: [{ name: "lead" }, { name: "writer" }, { name: "writer" }, { name: "checker" }],
    posts: [post("writer"), post("writer"), post("ghost"), post("lead")],
  } as never;
  const got = swarmSheetNames(s);
  const want = swarmSheetNamesReference(s);
  expect([...got].sort()).toEqual([...want].sort());
  expect(new Set(got).size).toBe(got.length);
  expect(swarmSheetNames({ coordinator: "lead", members: [] } as never)).toEqual(["commander"]);
  // Graph's own set still covers every poster the ring hero-draws.
  const { graphSheetNames } = await import("../client/graph");
  const graphReference = (g: { coordinator: string; members: readonly { name: string }[]; posts: readonly { from: string }[] }) =>
    characterSheets([g.coordinator, ...g.members.map((m) => m.name), ...g.posts.map((p) => p.from)], g.coordinator);
  const graphGot = graphSheetNames("lead", [{ name: "lead" }, { name: "writer" }, { name: "checker" }] as never, [{ from: "writer" }, { from: "ghost" }, { from: "lead" }] as never);
  expect([...graphGot].sort()).toEqual([...graphReference({ coordinator: "lead", members: [{ name: "lead" }, { name: "writer" }, { name: "checker" }], posts: [{ from: "writer" }, { from: "ghost" }, { from: "lead" }] })].sort());
  expect(new Set(graphGot).size).toBe(graphGot.length);
  // Hive (the default Graph view) draws the roster and each thread's owners, not
  // poster-only senders: its sheet set is the roster form plus thread owners, so
  // poster-only sheets defer to the Mentions view instead of the Hive paint.
  const { hiveSheetNames } = await import("../client/graph");
  const thread = (owners: readonly string[]) => ({
    tasks: [{ owners }],
  }) as never;
  const hiveReference = (owners: readonly string[]) =>
    characterSheets(["lead", "writer", "checker", ...owners], "lead");
  const hiveGot = hiveSheetNames(
    "lead",
    [{ name: "lead" }, { name: "writer" }, { name: "checker" }] as never,
    [thread(["owner-x"]), thread(["writer", "owner-y"])] as never,
  );
  expect([...hiveGot].sort()).toEqual([...hiveReference(["owner-x", "owner-y"])].sort());
  expect(new Set(hiveGot).size).toBe(hiveGot.length);
  // No threads: exactly the roster set, with no poster-only classes.
  expect(hiveSheetNames("lead", [{ name: "writer" }] as never, [] as never).sort()).toEqual(
    [...characterSheets(["lead", "writer"], "lead")].sort(),
  );
});

/** Bounded prefix walks (replayPhasesOf/replayEdgesAndCounts in
 *  client/graph.tsx) must reproduce the shared/replay references on the sliced
 *  prefix at every limit: the replay cursor walks the whole prefix per step,
 *  so a settle/count/order/fresh drift changes the drawn phases and edges.
 *  References are phasesOf/edgesOf/allCounts over posts.slice(0, limit). */
test.serial("bounded prefix walks match the sliced shared/replay references at every limit", async () => {
  mock.module("@getpaseo/plugin/client", () => pluginClientStub)
  mock.module("react-native", () => reactNativeStub)
  mock.module("@getpaseo/plugin/client/ui", () => pluginUiStub)
  const { replayEdgesAndCounts, replayPhasesOf } = await import("../client/graph");
  const { phasesOf } = await import("../shared/replay");
  const { allCounts, edgesOf } = await import("./refs");
  const post = (seq: number, from: string, to: string[] = [], text = "", all = false, via: string[] = []) =>
    ({ seq, from, to, via, all, text, time: "2026-01-01T00:00:00Z", brief: false, channel: "" }) as never;
  const posts = [
    post(1, "coord", ["a", "b"], "go"),
    post(2, "a", ["coord"], "[done] ok"),
    post(3, "coord", [], "@all hi", true),
    post(4, "b", ["coord"], "q?", false, ["a"]),
    post(5, "ghost", ["a"], "@all yo", true, ["coord"]),
    post(6, "a", ["a", "ghost"], "[failed] x"),
  ];
  const names = ["a", "b", "coord", "zed", "a", ""];
  const roster = ["coord", "a", "b", "a"];
  for (let limit = 0; limit <= posts.length + 1; limit++) {
    const clamped = Math.min(posts.length, limit);
    const sliced = posts.slice(0, limit);
    expect([...replayPhasesOf(names, posts, clamped)], `phases limit ${limit}`).toEqual([...phasesOf(names, sliced)]);
    for (const expandAll of [false, true]) {
      expect(replayEdgesAndCounts(posts, clamped, expandAll, roster).edges, `edges limit ${limit} expand=${expandAll}`).toEqual(edgesOf(sliced, expandAll, roster));
    }
    expect([...replayEdgesAndCounts(posts, clamped).counts], `allCounts limit ${limit}`).toEqual([...allCounts(sliced)]);
  }
});

test.serial("characterSheets stops at saturation and repeats as the plain deduped walk", async () => {
  mock.module("@getpaseo/plugin/client", () => pluginClientStub)
  mock.module("react-native", () => reactNativeStub)
  mock.module("@getpaseo/plugin/client/ui", () => pluginUiStub)
  const { characterSheets } = await import("../client/art");
  const { CHARACTERS, characterFor } = await import("../shared/cast");
  // Reference: the undeduped walk (characterFor per name, class dedup only).
  const reference = (names: readonly string[], coordinator: string) => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const n of names) {
      const c = characterFor(n, coordinator);
      if (!seen.has(c)) { seen.add(c); out.push(c); }
    }
    return out;
  };
  // Names spanning every class (found by probing), then a long tail of repeats and
  // fresh names: the saturated walk must return the same classes in the same order.
  const probes: string[] = [];
  const covered = new Set<string>(["commander"]);
  probes.push("lead");
  for (let i = 0; covered.size < CHARACTERS.length + 1 && i < 5000; i++) {
    const n = "probe-" + i;
    const c = characterFor(n, "lead");
    if (!covered.has(c)) { covered.add(c); probes.push(n); }
  }
  expect(covered.size).toBe(CHARACTERS.length + 1);
  const tail = [...probes, ...Array.from({ length: 200 }, (_, i) => "tail-" + i), ...probes];
  expect(characterSheets(tail, "lead")).toEqual(reference(tail, "lead"));
  expect(characterSheets([...tail, ...tail], "lead")).toEqual(reference([...tail, ...tail], "lead"));
});

/** Search fast-path proof (client/members.tsx memberSearchMatches): the per-field
 * spaceless form must equal the joined-haystack reference on every query. The
 * reference joins name/role/model/provider/activity/title with single spaces
 * and lowercases once — that join is also the only form that can match across
 * a field boundary ("ab cd"), so a spaced query must keep the joined form.
 * A cut that routes spaced queries through the per-field form, or spaceless
 * queries through a join that drops/merges a field, fails here: each field is
 * the unique hit for some query below, and each adjacent pair is joined. */
test.serial("memberSearchMatches equals the joined-haystack reference on every query", async () => {
  mock.module("@getpaseo/plugin/client/ui", () => pluginUiStub)
  mock.module("react-native", () => reactNativeStub)
  mock.module("@getpaseo/plugin/client", () => pluginClientStub)
  const { memberSearchMatches } = await import("../client/members");
  const m = { name: "lead", role: "coordinator", model: "opus-4", provider: "claude", activity: "Read lexer.rs" } as never;
  const title = "Write date.sh";
  const joined = "lead coordinator opus-4 claude read lexer.rs write date.sh";
  const reference = (q: string) => !q || joined.includes(q);
  // Empty query matches everyone; one spaceless hit per field (title last);
  // cross-field pairs only the joined form can see; a tab query is spaceless
  // yet matches no field (and no join), keeping the two forms in agreement.
  for (const q of ["", "lead", "coord", "opus", "claude", "lexer", "date.sh", "lead coordinator", "coordinator opus-4", "opus-4 claude", "claude read", "lexer.rs write", "lead coordinator opus-4 claude read lexer.rs write date.sh", "nope", "lead  coordinator", "lead\tcoordinator"]) {
    expect(memberSearchMatches(m, title, q), JSON.stringify(q)).toBe(reference(q));
  }
  expect(memberSearchMatches(m, title, "")).toBe(true);
  expect(memberSearchMatches(m, title, "lead coordinator")).toBe(true);
  expect(memberSearchMatches(m, title, "lead\tcoordinator")).toBe(false);
});

test.serial("Progress percent lanes are bit-exact against the shownCount-sanitized scalar reference", async () => {
  mock.module("react-native", () => reactNativeStub)
  mock.module("@getpaseo/plugin/client", () => pluginClientStub)
  mock.module("@getpaseo/plugin/client/ui", () => pluginUiStub)
  const { shownCount, exactSeq } = await import("../client/overview");
  const clampPct = (done: number, total: number): number => { const d = shownCount(done), tt = shownCount(total); return tt <= 0 ? 0 : Math.min(100, Math.max(0, (d / tt) * 100)); };
  const refShown = (v: number): number => {
    if (!Number.isFinite(v) || v <= 0) return 0;
    const f = Math.floor(v);
    return f <= Number.MAX_SAFE_INTEGER ? f : 0;
  };
  const signedZero: number[] = [-0, 0];
  for (const d of signedZero) {
    for (const t of signedZero) {
      const got = clampPct(d, t);
      expect(got, "clampPct(" + String(d) + "," + String(t) + ")").toBe(0);
      expect(Object.is(got, -0)).toBe(false);
    }
  }
  for (const v of [Number.MAX_SAFE_INTEGER, 2 ** 53, 1e21, Number.MAX_VALUE, 2.9, 0.5, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    expect(shownCount(v), "shownCount " + String(v)).toBe(refShown(v));
    expect(Object.is(shownCount(v), -0), "shownCount -0 for " + String(v)).toBe(false);
  }
  for (const d of [0, 1, 2, 3, 9]) {
    for (const t of [1, 4, 7, 100]) {
      expect(clampPct(d, t)).toBe(Math.min(100, Math.max(0, (refShown(d) / refShown(t)) * 100)));
    }
  }
  for (const bad of [2.5, 0.9, -1, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53, 1e21]) {
    expect(exactSeq(bad), "exactSeq " + String(bad)).toBe(0);
    expect(Object.is(exactSeq(bad), -0)).toBe(false);
  }
  expect(exactSeq(Number.MAX_SAFE_INTEGER)).toBe(Number.MAX_SAFE_INTEGER);
  expect(Object.is(clampPct(0, 4), -0)).toBe(false);
  // Full lane sweep: every lane bit-compared against the scalar reference (sign of zero
  // included), not only the values above. A `-0` lane through shownCount (e.g. `v < 0`
  // guard instead of `v <= 0`), an unsafe lane through clampPct's divide (1e21/4),
  // subnormal/epsilon lanes, and Infinity/NaN in either clampPct operand all have to
  // land on the reference bit. The grid above only pairs sanitized totals with
  // sanitized dones, so a dropped sanitizer in pctOf's caller passed it.
  const lanes: number[] = [
    -0, 0, 1, -1, 0.5, 2.9, 5, 9, 100, Number.MAX_SAFE_INTEGER, 2 ** 53, -(2 ** 53), 1e21, 1e308, -1e308,
    Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.MIN_VALUE, Number.EPSILON,
  ];
  const refPct = (d: number, t: number): number => {
    const dd = refShown(d);
    const tt = refShown(t);
    if (tt <= 0) return 0;
    return Math.min(100, Math.max(0, (dd / tt) * 100));
  };
  for (const v of lanes) {
    const shown = shownCount(v);
    expect(shown, "shownCount lane " + String(v)).toBe(refShown(v));
    expect(Object.is(shown, -0), "shownCount -0 lane " + String(v)).toBe(false);
    const seq = exactSeq(v);
    expect(seq, "exactSeq lane " + String(v)).toBe(Number.isSafeInteger(v) && v > 0 ? v : 0);
    expect(Object.is(seq, -0), "exactSeq -0 lane " + String(v)).toBe(false);
  }
  for (const d of lanes) {
    for (const t of lanes) {
      const got = clampPct(d, t);
      expect(got, `clampPct(${String(d)}, ${String(t)})`).toBe(refPct(d, t));
      expect(Object.is(got, -0), `clampPct -0 (${String(d)}, ${String(t)})`).toBe(false);
    }
  }
});

test.serial("lint-shell shebang discovery matches check.sh token-for-token", async () => {
  const { readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const root = join(import.meta.dir, "..");
  const grab = (file: string): string => {
    const src = readFileSync(join(root, file), "utf8");
    const start = src.indexOf("is_shell_shebang() {");
    expect(start, file).toBeGreaterThanOrEqual(0);
    const end = src.indexOf("\n}\n", start);
    expect(end, file).toBeGreaterThan(start);
    return src.slice(start, end + 3);
  };
  expect(grab("scripts/lint-shell.sh")).toBe(grab("scripts/check.sh"));
  // First-line reads in both shell-discovery entry points must keep a
  // newline-less final line: `read` fails at EOF without a trailing newline
  // yet fills its variable, so the `|| [ -n "$first" ]` form is load-bearing
  // — dropping it silently drops a newline-less shell script from the gate
  // while it still passes. lint-shell defines the read once in
  // discover_shell_files — the single shared discovery walk, called for
  // both the first walk and the re-walk — so one textual site serves both
  // walks; check.sh has its own one walk. Count every read site per entry
  // point so a one-sided revert in either entry point fails here instead
  // of passing silently. The shared walk is the post-refactor form.
  // Its effective walks are also counted as sites x invocations, so the
  // shared unit must serve exactly the two walks (first walk + re-walk).
  const readForm = 'IFS= read -r first < "$f" 2>/dev/null || [ -n "$first" ] || continue';
  const bareForm = 'IFS= read -r first < "$f" 2>/dev/null || continue';
  const lintSrc = readFileSync(join(root, "scripts/lint-shell.sh"), "utf8");
  expect(lintSrc.split(readForm).length - 1).toBe(1);
  expect(lintSrc.split("discover_shell_files() {").length - 1).toBe(1);
  expect(lintSrc.split('discover_shell_files "$shell_find_err" warn').length - 1).toBe(1);
  expect(lintSrc.split('discover_shell_files "$shell_rewalk_err" quiet').length - 1).toBe(1);
  const lintSites = lintSrc.split(readForm).length - 1;
  const lintWalks = lintSrc.split("discover_shell_files ").length - 1;
  expect(lintSites * lintWalks).toBe(2);
  expect(lintSrc.includes(bareForm)).toBe(false);
  const checkSrc = readFileSync(join(root, "scripts/check.sh"), "utf8");
  expect(checkSrc.split(readForm).length - 1).toBe(1);
  expect(checkSrc.includes(bareForm)).toBe(false);
});

// SIMD-review lane equivalence (auto-fix, test-only): rc_or_q() in
// scripts/check.sh echoes a raw rc file value only when it is a plain
// unsigned integer, else "?". No test referenced it: `printf %d` maps ""
// to 0 and errors on "x", so an echo-verbatim or %-d rewrite would format
// a missing/garbage rc as a confident "exit 0" on the gate's wall lines.
// Pin every lane against the plain-unsigned-integer reference.
test.serial("gate rc_or_q lanes match the plain-unsigned-integer reference", async () => {
  const { readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const gate = readFileSync(join(import.meta.dir, "..", "scripts", "check.sh"), "utf8");
  const start = gate.indexOf("rc_or_q() {");
  const end = gate.indexOf("\n}\n", start);
  expect(start, "rc_or_q() block start").toBeGreaterThanOrEqual(0);
  expect(end, "rc_or_q() block end").toBeGreaterThan(start);
  const inputs = ["", "0", "1", "127", "143", "007", "2147483647", "9".repeat(30), "x", "1x", "x1", "-1", "+1", " 1", "1 ", "1.0", "1e3", "0x1", "\t1"];
  const reference = (s: string) => (/^[0-9]+$/.test(s) ? s : "?");
  const body = inputs.map((s) => `rc_or_q ${JSON.stringify(s)}; echo`).join("\n");
  const proc = Bun.spawn(["bash", "-c", `${gate.slice(start, end + 3)}\n${body}`], { stdout: "pipe", stderr: "pipe" });
  const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  expect(code, err).toBe(0);
  const got = out.trimEnd().split("\n");
  expect(got.length).toBe(inputs.length);
  let checked = 0;
  for (let i = 0; i < inputs.length; i++) {
    expect(got[i], JSON.stringify(inputs[i])).toBe(reference(inputs[i]!));
    checked++;
  }
  expect(checked).toBe(inputs.length);
  // Sentinels against the printf-%d failure mode named in the comment.
  expect(reference("")).toBe("?");
  expect(reference("0")).toBe("0");
});

/** secs() rounds the difference once at nanosecond precision: truncating the
 *  fractions to microseconds first flipped the half-up centisecond lane at
 *  the boundary (a true 4999.5us gap read as exactly 5000us and printed
 *  0.01s). Pin every lane against an exact BigInt reference, half-up at the
 *  centisecond, with the split sec/frac arithmetic staying exact at a
 *  12-digit epoch where a single nanosecond product would overflow int64. */
// Fewer results than cases must refuse, never pass: the declared-vs-collected
// extractors in scripts/check.sh ended in `|| true`, so a dead awk emptied both
// lanes and the multiset compare read empty==empty as a clean match — cases
// that never reached the gate passed it. A failed extractor now names itself
// on the lane's stdout (the sibling missing/phantom/zero lanes' shape) and the
// compare refuses on the unmatched sentinel. Plant the fault with a failing
// awk shim: both statements must surface their refusal, never an empty lane.
// With a live awk the same statements must still extract the expected rows.
test.serial("gate case extractors refuse on awk death instead of matching empty to empty", async () => {
  const { readFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const gate = readFileSync(join(import.meta.dir, "..", "scripts", "check.sh"), "utf8");
  const grab = (from: string, to: string): string => {
    const s = gate.indexOf(from);
    expect(s, from).toBeGreaterThanOrEqual(0);
    const e = gate.indexOf(to, s);
    expect(e, to).toBeGreaterThan(s);
    return gate.slice(s, e);
  };
  const collStmt = grab("collected_cases=$(", "\n  # One awk pass decodes every declared name");
  const declStmt = grab("declared_cases=$(", "\n  # Multiset difference both ways");
  expect(collStmt).toContain('|| collected_cases="check: collected-cases lane failed');
  expect(declStmt).toContain('|| declared_cases="check: declared-cases lane failed');
  const dir = mkdtempSync(join(tmpdir(), "gate-case-lanes-"));
  try {
    const probe = join(dir, "probe.test.ts");
    writeFileSync(probe, 'test("alpha case", () => {});\n');
    const body = [
      "junit_cases='<testcase name=\"alpha case\" file=\"" + probe + "\" line=\"1\" time=\"0.001\" />'",
      'test_files="' + probe + '"',
      collStmt.trim(),
      declStmt.trim(),
      "printf 'COLL=<%s>\\n' \"$collected_cases\"",
      "printf 'DECL=<%s>\\n' \"$declared_cases\"",
    ].join("\n");
    const runWith = async (pathEnv: string) => {
      const proc = Bun.spawn(["bash", "-c", "set -euo pipefail\n" + body], {
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, PATH: pathEnv },
      });
      const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
      return { code, out, err };
    };
    const live = await runWith(process.env.PATH ?? "");
    expect(live.code, live.err).toBe(0);
    expect(live.out).toContain("COLL=<" + probe + "\talpha case>");
    expect(live.out).toContain("DECL=<" + probe + "\talpha case>");
    const shim = join(dir, "shim");
    mkdirSync(shim);
    writeFileSync(join(shim, "awk"), "#!/bin/sh\nprintf 'partial-row\\n'\nexit 3\n", { mode: 0o755 });
    const dead = await runWith(shim + ":" + (process.env.PATH ?? ""));
    expect(dead.out).toContain("check: collected-cases lane failed>");
    expect(dead.out).toContain("check: declared-cases lane failed>");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("gate secs lanes match the exact nanosecond reference", async () => {
  const { readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const gate = readFileSync(join(import.meta.dir, "..", "scripts", "check.sh"), "utf8");
  const start = gate.indexOf("secs() {");
  const end = gate.indexOf("\n}\n", start);
  expect(start, "secs() block start").toBeGreaterThanOrEqual(0);
  expect(end, "secs() block end").toBeGreaterThan(start);
  const inputs: [string, string][] = [
    ["0.0000009", "0.0050004"],
    ["0.000000001", "0.005000001"],
    ["0.000000001", "0.004999999"],
    ["0.0049", "0.0051"],
    ["0.005", "0.014"],
    ["0", "0.005"],
    ["0", "0.0049999"],
    ["9999999999.0049", "9999999999.0051"],
    ["1.9999999", "2.0"],
    ["1.123456789", "2.0"],
    ["0.000001", "0.000002"],
    ["100.0", "101.5"],
    ["0001.5", "0002.5"],
    ["0.999999999", "1.000000001"],
    ["999999999999.0", "999999999999.999999"],
    ["999999999999.999999999", "999999999999.999999999"],
    ["123456789012.0", "123456789013.5"],
    ["500000000000.123456789", "500000000001.123456788"],
    ["1.5", "1.5"],
    ["0", "0"],
    [".", "1.0"],
    ["1.", "2.0"],
    [".5", "1.5"],
    ["5.", "6.0"],
    ["1.0..0", "2.0"],
    ["1234567890123.0", "1234567890124.0"],
    ["-1.0", "2.0"],
    ["1.5x", "2.0"],
    ["", "2.0"],
    ["2.0", "1.0"],
    ["0.123456789123456789", "1.0"],
  ];
  const parseNs = (s: string): bigint | null => {
    if (s === "" || s.length > 20 || s === "." || s.startsWith(".") || s.endsWith(".") || /[^0-9.]/.test(s) || (s.match(/\./g)?.length ?? 0) > 1) return null;
    const dot = s.indexOf(".");
    const ip = dot < 0 ? s : s.slice(0, dot);
    const fp = dot < 0 ? "" : s.slice(dot + 1);
    if ((ip.replace(/^0+/, "") || "0").length > 12) return null;
    return BigInt(ip || "0") * 1_000_000_000n + BigInt((fp + "000000000").slice(0, 9) || "0");
  };
  const reference = (a: string, b: string): string => {
    const x = parseNs(a);
    const y = parseNs(b);
    if (x === null || y === null || y < x) return "unknown";
    const cs = (y - x + 5_000_000n) / 10_000_000n;
    return `${cs / 100n}.${String(cs % 100n).padStart(2, "0")}`;
  };
  const body = inputs.map(([a, b]) => `secs ${JSON.stringify(a)} ${JSON.stringify(b)}; echo`).join("\n");
  const proc = Bun.spawn(["bash", "-c", `${gate.slice(start, end + 3)}\n${body}`], { stdout: "pipe", stderr: "pipe" });
  const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  expect(code, err).toBe(0);
  const got = out.trimEnd().split("\n");
  expect(got.length).toBe(inputs.length);
  let checked = 0;
  for (let i = 0; i < inputs.length; i++) {
    const [a, b] = inputs[i]!;
    expect(got[i], `${a} -> ${b}`).toBe(reference(a, b));
    checked++;
  }
  expect(checked).toBe(inputs.length);
  // The boundary lane truncating fractions to microseconds got wrong.
  expect(reference("0.0000009", "0.0050004")).toBe("0.00");
});

/** validate-timings.ts keys ride check.sh's stdout one key per line, so a key
 *  carrying a line break fans out into phantom keys there ("tests/a\n.test.ts"
 *  reads as two keys and the gate refuses a valid run as naming files not on
 *  disk): such a file must exit 1 (drop whole) like any other bad shape, while
 *  ordinary keys still print OK plus one key per line. Empty keys likewise:
 *  they vanish from the line protocol entirely. */
test.serial("validate-timings refuses keys carrying line breaks or empty keys instead of fanning out phantom keys", async () => {
  const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "timings-keys-"));
  try {
    const run = async (files: Record<string, unknown>) => {
      const p = join(dir, "timings.json");
      writeFileSync(p, JSON.stringify({ version: 1, files }));
      const proc = Bun.spawn(["bun", join(import.meta.dir, "..", "scripts", "validate-timings.ts"), p], { stdout: "pipe", stderr: "pipe" });
      const [code, out] = await Promise.all([proc.exited, new Response(proc.stdout).text()]);
      return { code, out };
    };
    for (const bad of [{ "tests/a\n.test.ts": 5 }, { "tests/a\r.test.ts": 5 }, { "": 5 }]) {
      const r = await run(bad);
      expect(r.code, JSON.stringify(Object.keys(bad))).toBe(1);
      expect(r.out, JSON.stringify(Object.keys(bad))).toBe("");
    }
    const good = await run({ "tests/a.test.ts": 5, "tests/b.test.ts": 6 });
    expect(good.code).toBe(0);
    expect(good.out).toBe("OK\ntests/a.test.ts\ntests/b.test.ts\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// SIMD-review lane equivalence (auto-fix, test-only): validate-timings.ts
// decides reuse-vs-drop of a previous run's scheduler input on exact shape
// lanes check.sh reads (version 1, plain-object files, safe positive-int
// values). Only the key-bytes lanes above were pinned: a dropped version
// check, a loosened value check (0, fractional, unsafe, -0), or a dropped
// array-files guard accepted shape-invalid input whole and let check.sh
// schedule from phantom keys. Pin every shape lane against a reference
// spelling the stated contract; good lanes pin the sorted-key stdout
// (code-unit order, never locale) check.sh consumes.
test.serial("validate-timings shape lanes match the stated contract on version, files and values", async () => {
  const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "timings-shape-"));
  const script = join(import.meta.dir, "..", "scripts", "validate-timings.ts");
  const runRaw = async (raw: string) => {
    const p = join(dir, "timings.json");
    writeFileSync(p, raw);
    const proc = Bun.spawn(["bun", script, p], { stdout: "pipe", stderr: "pipe" });
    const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    return { code, out, err };
  };
  const run = (doc: unknown) => runRaw(JSON.stringify(doc));
  try {
    const badDocs: [string, string][] = [
      ["top null", "null"],
      ["top array", "[]"],
      ["top string", '"x"'],
      ["top number", "1"],
      ["version 0", JSON.stringify({ version: 0, files: {} })],
      ["version 2", JSON.stringify({ version: 2, files: {} })],
      ["version str", JSON.stringify({ version: "1", files: {} })],
      ["files null", JSON.stringify({ version: 1, files: null })],
      ["files array", JSON.stringify({ version: 1, files: [] })],
      ["files string", JSON.stringify({ version: 1, files: "x" })],
      ["value 0", JSON.stringify({ version: 1, files: { "tests/a.test.ts": 0 } })],
      ["value -0", '{"version":1,"files":{"tests/a.test.ts":-0}}'],
      ["value negative", JSON.stringify({ version: 1, files: { "tests/a.test.ts": -5 } })],
      ["value fractional", JSON.stringify({ version: 1, files: { "tests/a.test.ts": 1.5 } })],
      ["value unsafe", '{"version":1,"files":{"tests/a.test.ts":9007199254740993}}'],
      ["value string", JSON.stringify({ version: 1, files: { "tests/a.test.ts": "5" } })],
      ["value null", JSON.stringify({ version: 1, files: { "tests/a.test.ts": null } })],
      ["value bool", JSON.stringify({ version: 1, files: { "tests/a.test.ts": true } })],
      ["value object", JSON.stringify({ version: 1, files: { "tests/a.test.ts": {} } })],
      ["second value bad", JSON.stringify({ version: 1, files: { "tests/a.test.ts": 5, "tests/b.test.ts": 0 } })],
      ["unparseable", "{nope"],
    ];
    let checked = 0;
    for (const [name, raw] of badDocs) {
      const r = await runRaw(raw);
      expect(r.code, name).toBe(1);
      expect(r.out, name).toBe("");
      // Every refusal names itself on stderr (stdout stays the drop signal):
      // a silent exit 1 posed as an unnamed verdict, and check.sh discarded
      // the reason besides, so a pin/shape refusal read as a corrupt file.
      expect(r.err, name).toStartWith("validate-timings: ");
      expect(r.err, name).not.toContain("duplicate keys");
      checked++;
    }
    expect(checked).toBe(badDocs.length);
    // Good lanes: exact stdout — "OK" then code-unit-sorted keys, one per
    // line (empty files prints "OK\n\n": the join of no keys is the empty
    // third line check.sh's reader skips via `[ -n "$k" ] || continue`).
    const good = await run({ version: 1, files: {} });
    expect(good.code).toBe(0);
    expect(good.out).toBe("OK\n\n");
    const sorted = await run({ version: 1, files: { "tests/z.test.ts": 9, "tests/a.test.ts": 1, "tests/A.test.ts": Number.MAX_SAFE_INTEGER } });
    expect(sorted.code).toBe(0);
    expect(sorted.out).toBe("OK\ntests/A.test.ts\ntests/a.test.ts\ntests/z.test.ts\n");
    const extra = await run({ version: 1, files: { "tests/a.test.ts": 5 }, extra: true });
    expect(extra.code).toBe(0);
    expect(extra.out).toBe("OK\ntests/a.test.ts\n");
    // A missing/unreadable input refuses cleanly (exit 1, nothing on stdout,
    // stderr names the drop) instead of an uncaught stack trace posing as a
    // crash: check.sh drops it whole on a non-zero exit either way.
    for (const badPath of [join(dir, "missing-timings.json"), dir, ""]) {
      const proc = Bun.spawn(["bun", script, ...(badPath ? [badPath] : [])], { stdout: "pipe", stderr: "pipe" });
      const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
      expect(code, `missing input ${JSON.stringify(badPath)}`).toBe(1);
      expect(out, `missing input ${JSON.stringify(badPath)}`).toBe("");
      expect(err, `missing input ${JSON.stringify(badPath)}`).toContain("cannot read/parse");
      expect(err, `missing input ${JSON.stringify(badPath)}`).not.toContain("ENOENT:");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Duplicate keys in timings.json collapsed silently under JSON.parse (last
// value wins), so {"a":0,"a":5} blessed a file plainly stating a refused
// 0-ms entry and {"a":5,"a":0} scheduled from a value its first half never
// stated. The writer never emits duplicates, so refuse them whole like any
// bad shape — at the root and inside "files", including escape-spelled
// collisions ("tests/a" vs "tests\u002fa"). A duplicate inside an ignored
// extra field is not this contract's key set and stays accepted.
test.serial("validate-timings refuses duplicate keys instead of blessing the collapsed last value", async () => {
  const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "timings-dup-"));
  const script = join(import.meta.dir, "..", "scripts", "validate-timings.ts");
  const runRaw = async (raw: string) => {
    const p = join(dir, "timings.json");
    writeFileSync(p, raw);
    const proc = Bun.spawn(["bun", script, p], { stdout: "pipe", stderr: "pipe" });
    const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    return { code, out, err };
  };
  try {
    const bad: [string, string][] = [
      ["files dup good-then-bad", '{"version":1,"files":{"tests/a.test.ts":5,"tests/a.test.ts":0}}'],
      ["files dup bad-then-good", '{"version":1,"files":{"tests/a.test.ts":0,"tests/a.test.ts":5}}'],
      ["root dup version", '{"version":1,"version":2,"files":{"tests/a.test.ts":5}}'],
      ["root dup files after value", '{"files":{"tests/a.test.ts":5},"version":1,"version":1}'],
      ["escape-spelled dup", '{"version":1,"files":{"tests/a.test.ts":5,"tests\\u002fa.test.ts":6}}'],
    ];
    let checked = 0;
    for (const [name, raw] of bad) {
      const r = await runRaw(raw);
      expect(r.code, name).toBe(1);
      expect(r.out, name).toBe("");
      expect(r.err, name).toContain("duplicate keys");
      checked++;
    }
    expect(checked).toBe(bad.length);
    const extraDup = await runRaw('{"version":1,"files":{"tests/a.test.ts":5},"extra":{"x":1,"x":2}}');
    expect(extraDup.code).toBe(0);
    expect(extraDup.out).toBe("OK\ntests/a.test.ts\n");
    const good = await runRaw('{"version":1,"files":{"tests/a.test.ts":5,"tests/b.test.ts":6}}');
    expect(good.code).toBe(0);
    expect(good.out).toBe("OK\ntests/a.test.ts\ntests/b.test.ts\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** SIMD-review lane equivalence (auto-fix, test-only): validate-timings'
 *  hasDuplicateKeys scanner lanes (scripts/validate-timings.ts: decoded-key
 *  duplicates at the root and inside "files" refuse before JSON.parse collapses
 *  them; malformed escapes/strings fail the scan). The named duplicate pin lanes
 *  plain and escape-spelled root/files duplicates plus an ignored "extra" dup,
 *  but never a nested-object value inside "files", a non-object "files" value
 *  carrying a duplicated object, a brace/quote-bearing key, a bad escape, or an
 *  unterminated string: a scanner regression that stopped recursing into nested
 *  values, accepted a bad escape as a literal backslash, or missed a structural
 *  char inside a string would bless/drop the wrong scheduler input while the
 *  named pins still pass. Pin every lane against the stated contract. */
test.serial("validate-timings duplicate scanner lanes match the decoded-key contract", async () => {
  const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "timings-dupscan-"));
  const script = join(import.meta.dir, "..", "scripts", "validate-timings.ts");
  const runRaw = async (raw: string) => {
    const path = join(dir, "timings.json");
    writeFileSync(path, raw);
    const proc = Bun.spawn(["bun", script, path], { stdout: "pipe", stderr: "pipe" });
    const [code, out] = await Promise.all([proc.exited, new Response(proc.stdout).text()]);
    return { code, out };
  };
  try {
    const bad: [string, string][] = [
      ["nested dup in files value", '{"version":1,"files":{"tests/a.test.ts":{"x":1,"x":2}}}'],
      ["dup in array files value", '{"version":1,"files":[{"x":1,"x":2}]}'],
      ["dup root files key", '{"version":1,"files":{"tests/a.test.ts":5},"files":{"tests/b.test.ts":6}}'],
      ["escape-spelled root version", '{"ver\\u0073ion":1,"version":1,"files":{"tests/a.test.ts":5}}'],
      ["quote-bearing key dup", '{"version":1,"files":{"a\\"b":5,"a\\"b":6}}'],
      ["bad escape in key", '{"version":1,"files":{"a\\q":5}}'],
      ["bad json trailing comma", '{"version":1,"files":{"tests/a.test.ts":5,}}'],
    ];
    let checked = 0;
    for (const [name, raw] of bad) {
      const r = await runRaw(raw);
      expect(r.code, name).toBe(1);
      expect(r.out, name).toBe("");
      checked++;
    }
    expect(checked).toBe(bad.length);
    const braceKey = await runRaw('{"version":1,"files":{"a{b}c":5,"a{b}c":6}}');
    expect(braceKey.code).toBe(1);
    expect(braceKey.out).toBe("");
    const distinct = await runRaw('{"version":1,"files":{"a{b}c":5,"a{b}d":6}}');
    expect(distinct.code).toBe(0);
    expect(distinct.out).toBe("OK\na{b}c\na{b}d\n");
    const emptyFiles = await runRaw('{"version":1,"files":{}}');
    expect(emptyFiles.code).toBe(0);
    expect(emptyFiles.out).toBe("OK\n\n");
    const dupAfterEmpty = await runRaw('{"version":1,"files":{},"version":1}');
    expect(dupAfterEmpty.code).toBe(1);
    expect(dupAfterEmpty.out).toBe("");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** SIMD-review lane equivalence (auto-fix, test-only): the duplicate-key
 *  scanner (scripts/validate-timings.ts hasDuplicateKeys readString) decodes
 *  keys before comparing, so the JSON escape `\/` (solidus) must decode to
 *  the same lane as a plain `/`: `"a\/b"` and `"a/b"` are one file key, and
 *  JSON.parse collapses them to the last value. The existing scanner pin
 *  lanes only `\uXXXX`/`\\`/`\"` spellings: a map that drops (or mistypes)
 *  the `/` lane passes every pin while a solidus-spelled dup decides
 *  timings. Pin both orders, the cross-spelling lane, the top-level lane,
 *  and the non-dup solidus lane against JSON.parse decoding. */
test.serial("validate-timings refuses a solidus-spelled duplicate key (decoded-key lane)", async () => {
  const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "vt-solidus-"));
  const runRaw = async (text: string) => {
    const path = join(dir, "case.json");
    writeFileSync(path, text);
    const proc = Bun.spawn(["bun", join(import.meta.dir, "..", "scripts", "validate-timings.ts"), path], { stdout: "pipe", stderr: "pipe" });
    const [out, errB, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { out, err: errB, code };
  };
  try {
    // Reference: JSON.parse decodes `\/` to `/`, so both orders collapse.
    expect(JSON.parse('{"a\\/b":5,"a/b":6}')).toEqual({ "a/b": 6 });
    expect(JSON.parse('{"a/b":5,"a\\/b":6}')).toEqual({ "a/b": 6 });
    for (const text of [
      '{"version":1,"files":{"a/b":5,"a\\/b":6}}',
      '{"version":1,"files":{"a\\/b":5,"a/b":6}}',
      '{"version":1,"files":{"a\\/b":5,"a\\u002fb":6}}',
      '{"version":1,"ver\\u0073ion":1,"files":{"a/b":5}}',
    ]) {
      const r = await runRaw(text);
      expect(r.code, text).toBe(1);
      expect(r.out, text).toBe("");
      expect(r.err, text).toContain("duplicate keys");
    }
    // Non-dup solidus lane: one `\/` spelling alone accepts and prints the decoded key.
    const solo = await runRaw('{"version":1,"files":{"a\\/b":5}}');
    expect(solo.code).toBe(0);
    expect(solo.out).toContain("a/b");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// The wall figures are diagnostic only, but a refused stamp must read as unknown, never as a
// measured duration, and every line names the build mode. BSD `date` prints a literal "%N" and
// exits 0: that, bare epoch seconds and garbage must mint no stamp and say so on stderr.
test.serial("gate wall figures label refused stamps and now_s mints no stamp from a misshaped date", async () => {
  const { mkdtempSync, mkdirSync, rmSync, writeFileSync, chmodSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const gate = await Bun.file(join(import.meta.dir, "..", "scripts", "check.sh")).text();
  const start = gate.indexOf("secs() {");
  const end = gate.indexOf("gate_start=$(now_s)");
  expect(start, "secs() block start").toBeGreaterThanOrEqual(0);
  expect(end, "now_s() block end").toBeGreaterThan(start);
  const helpers = gate.slice(start, end);
  const dir = mkdtempSync(join(tmpdir(), "gate-wall-"));
  try {
    writeFileSync(join(dir, "helpers.sh"), helpers);
    const src = `. "${join(dir, "helpers.sh")}"`;
    const run = async (body: string) => {
      const proc = Bun.spawn(["bash", "-c", body], { cwd: dir, stdout: "pipe", stderr: "pipe" });
      const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
      return { code, out: out.trim(), err };
    };
    const lane = async (args: string) => (await run(`${src}; mode_label=M; wall_line ${args}`)).out;
    expect(await lane(`step 100.0 101.5`)).toBe("step: 1.50s wall mode=M");
    expect(await lane(`step 100.0 101.5 "exit 0"`)).toBe("step: 1.50s wall mode=M (exit 0)");
    expect(await lane(`step "" ""`)).toBe("step: unknown wall mode=M");
    expect(await lane(`step garbage 101.5`)).toBe("step: unknown wall mode=M");
    const bin = join(dir, "bin");
    mkdirSync(bin, { recursive: true });
    const fakeDate = async (payload: string) => {
      writeFileSync(join(bin, "date"), `#!/bin/sh\nprintf '%s\\n' '${payload}'\n`);
      chmodSync(join(bin, "date"), 0o755);
      const proc = Bun.spawn(["bash", "-c", `${src}; unset EPOCHREALTIME; s=$(now_s); printf 'stamp=[%s]\\n' "$s"; secs 100.0 "$s"`], {
        cwd: dir, stdout: "pipe", stderr: "pipe",
        env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` },
      });
      const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
      return { code, out: out.trim(), err };
    };
    for (const payload of ["1700000000.%N", "1700000000", "garbage", "1.2.3", ".5", "5."]) {
      const r = await fakeDate(payload);
      expect(r.code, payload).toBe(0);
      expect(r.err, payload).toContain("no wall time");
      expect(r.out, payload).toBe("stamp=[]\nunknown");
    }
    const good = await fakeDate("1700000000.500000");
    expect(good.err).toBe("");
    expect(good.out).toBe("stamp=[1700000000.500000]\n1699999900.50");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// timers.ts guards every deadline in the watchers/builders, but is only reached
// indirectly (a fractional stuckMs here, a huge now there): a boundary flip in
// spanMs/saneNow (off-by-one on the setTimeout horizon, fractional now honored)
// passes those indirect tests while arming unarmable timers / corrupting every
// age comparison. Pin both edges directly: MAX_TIMER_MS honored, one past
// refused; safe-integer now honored (incl. pre-epoch negatives), unsafe /
// fractional / non-finite falls back to the wall clock.
test.serial("spanMs honors the timer horizon exactly and refuses values past it", async () => {
  const { spanMs, saneNow, MAX_TIMER_MS, DEADLINE_PAD_MS } = await import("../server/timers");
  expect(MAX_TIMER_MS).toBe(2147483647);
  expect(DEADLINE_PAD_MS).toBe(50);
  expect(spanMs(0, 600000)).toBe(0);
  expect(spanMs(1, 600000)).toBe(1);
  expect(spanMs(MAX_TIMER_MS, 600000)).toBe(MAX_TIMER_MS);
  for (const bad of [MAX_TIMER_MS + 1, -1, 0.5, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 2 ** 53, undefined]) {
    expect(spanMs(bad, 600000), String(bad)).toBe(600000);
  }
  // Distinct fallback: the fallback is returned verbatim, not a clamped value.
  expect(spanMs(Number.NaN, 42)).toBe(42);
  expect(spanMs(7, 42)).toBe(7);
  for (const good of [0, 123, -1000, Number.MAX_SAFE_INTEGER, -Number.MAX_SAFE_INTEGER]) {
    expect(saneNow(good), String(good)).toBe(good);
  }
  // `MAX_SAFE_INTEGER + 1` is exactly 2**53 (the next double), not a distinct
  // value: spelling it as the sum would test the same lane twice and let a
  // guard flipped to `<=` pass. Name the unsafe lane itself.
  for (const bad of [2 ** 53, 1.5, 0.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, undefined]) {
    // Bracket the fallback between wall reads either side of the call: a
    // fixed <1000ms window off a later read false-fails an unchanged build
    // when the runner stalls >1s between the two reads, while the bracket
    // still refuses a stale/frozen fallback however long the stall.
    const before = Date.now();
    const got = saneNow(bad);
    const after = Date.now();
    // Min/max, not before/after in order: a wall-clock step between the
    // reads inverts them, and either spelling of the step is still a
    // fresh fallback read inside the pair.
    expect(got, String(bad)).toBeGreaterThanOrEqual(Math.min(before, after));
    expect(got, String(bad)).toBeLessThanOrEqual(Math.max(before, after));
  }
});

/** Members search fast path must equal the verbatim per-field lowercased test on every
 *  casing shape: already-lowercase fields hit raw, mixed case hits through the fallback,
 *  and capital-sigma fields keep word-final-sigma semantics (a double-sigma query still
 *  misses a double-sigma field, a final-sigma query still hits it). */
test.serial("fieldHits matches the per-field lowercased reference incl. sigma context", async () => {
  mock.module("react-native", () => reactNativeStub)
  mock.module("@getpaseo/plugin/client", () => pluginClientStub)
  mock.module("@getpaseo/plugin/client/ui", () => pluginUiStub)
  const { fieldHits } = await import("../client/members");
  const reference = (field: string, q: string) => field.toLowerCase().includes(q);
  const cases: [string, string][] = [
    ["modelfoo", "mol"],
    ["ModelFoo", "mol"],
    ["\u0130STANBUL", "i\u0307"],
    ["\u0130STANBUL", "istanbul"],
    ["\u03a3\u03a3", "\u03c3\u03c2"],
    ["\u03a3\u03a3", "\u03c3\u03c3"],
    ["\u039f\u03a3\u0391\u03a3", "\u03bf\u03c3"],
    ["\u039f\u03a3\u0391\u03a3", "\u03bf\u03c2"],
    ["\u03a3\u038a\u03a3\u03a5\u03a6\u039f\u03a3", "\u03c3\u03af\u03c3\u03c5\u03c6\u03bf\u03c2"],
    ["\u03a3\u038a\u03a3\u03a5\u03a6\u039f\u03a3", "\u03c3\u03af\u03c3\u03c5\u03c6\u03bf\u03c3"],
    ["\ufb00fi", "ffi"],
    ["Stra\u00dfe", "strasse"],
    ["Stra\u00dfe", "stra\u00dfe"],
    ["claude-opus", "opus"],
    ["", "x"],
    ["tool", ""],
  ];
  for (const [field, q0] of cases) {
    const q = q0.toLowerCase();
    expect(fieldHits(field, q)).toBe(reference(field, q));
  }
});

// lint-yaml's empty-document verdict must cover every document in a stream:
// Bun.YAML folds multi-document input into an array, so a lone null check
// passed a trailing empty doc ("a: 1" + "---") and a both-empty stream as
// checked, while a lone empty file refused. The stream reading must not
// swallow single-document sequences either: Bun also returns an array for
// `- null` / `[null]`, whose nulls are elements, not documents, and reading
// them as documents refused well-formed YAML. Pin the verdict directly:
// the probe-file spawn this replaced wrote one fixed path in the tree, so
// parallel runs overwrote, read, and deleted each other's case. The CLI
// wiring (spawn, refusal printing) stays pinned in tests/preload.test.ts.
test.serial("lint:yaml refuses an empty document anywhere in a multi-document stream", async () => {
  const { yamlLintVerdict } = await import("../scripts/lint-yaml");
  const refused = (yaml: string) => yamlLintVerdict(yaml) === "empty YAML document";
  expect(["---\n", "a: 1\n---\n", "---\n---\nb: 2\n", "---\n---\n"].filter(refused)).toHaveLength(4);
  expect(yamlLintVerdict("a: 1\n")).toBeNull();
  expect(yamlLintVerdict("name: check\non: push\n")).toBeNull();
  // A single-document sequence is one document, not a stream: its null
  // elements are data, so it passes however Bun's array shape spells it.
  for (const yaml of ["---\n-\n-\n", "- null\n- null\n", "[null]\n", "--- [null]\n", "---\n- a\n- b\n"]) {
    expect(yamlLintVerdict(yaml), JSON.stringify(yaml)).toBeNull();
  }
  // A multi-document stream whose documents are sequences: a null element
  // inside one document is still data, and an empty document still refuses.
  expect(yamlLintVerdict("---\n-\n...\n- b\n")).toBeNull();
  expect(yamlLintVerdict("a: 1\n...\nb: 2\n")).toBeNull();
  expect(refused("---\na: 1\n...\n---\n")).toBe(true);
  // Marker shapes the column-0 scan must agree with Bun on: a tab after the
  // dashes is valid YAML 1.2 separation and opens a document for flow and
  // scalar forms alike; block content on the marker line itself
  // ("--- a: 1", "---\ta: 1") is valid YAML too, but the pinned Bun parser
  // refuses it, so the verdict rewrites such lines onto the next line and
  // retries (see scripts/lint-yaml.ts) rather than refusing well-formed
  // YAML as unparseable. Indented dashes inside a block scalar do not open
  // a document, and content after a bare `...` is a second document.
  expect(yamlLintVerdict("---\t\na: 1\n")).toBeNull();
  expect(yamlLintVerdict("---\t{a: 1}\n")).toBeNull();
  expect(yamlLintVerdict("---\tfoo\n")).toBeNull();
  expect(yamlLintVerdict("---\ta: 1\n")).toBeNull();
  expect(refused("---\t\n")).toBe(true);
  // Inline block content after `---` (space or tab) parses via the retry:
  // a second such document in a stream is still its own document.
  expect(yamlLintVerdict("--- a: 1\n")).toBeNull();
  expect(yamlLintVerdict("--- a: 1\n--- b: 2\n")).toBeNull();
  expect(yamlLintVerdict("a: |\n  ---\n  b\n")).toBeNull();
  // A trailing end marker alone closes the document; it does not open a
  // second, empty one (Bun parses "a: 1\n...\n" as the single document
  // {a: 1}). A leading end marker does open an empty document 1 before
  // the document that follows it. Content after a bare `...` opens a
  // second document: a trailing `---` after it still opens an empty one.
  expect(yamlLintVerdict("a: 1\n...\n")).toBeNull();
  expect(refused("...\na: 1\n")).toBe(true);
  expect(yamlLintVerdict("a: 1\n...\nb: 2\n")).toBeNull();
  expect(refused("a: 1\n...\n---\n")).toBe(true);
  // CRLF (and bare-CR) line endings are YAML line breaks the parser splits
  // documents on, so the marker scan must end lines there too: ending spans
  // only at "\n" left the trailing "\r" in the line, "---\r" missed the
  // marker test, and a CRLF trailing/leading empty document counted one
  // document and passed where its LF twin refuses.
  expect(refused("a: 1\r\n---\r\n")).toBe(true);
  expect(refused("---\r\n---\r\nb: 2\r\n")).toBe(true);
  expect(refused("...\r\na: 1\r\n")).toBe(true);
  expect(refused("a: 1\r\n...\r\n---\r\n")).toBe(true);
  expect(refused("a: 1\r---\r")).toBe(true);
  expect(yamlLintVerdict("a: 1\r\n")).toBeNull();
  expect(yamlLintVerdict("a: 1\r\n---\r\nb: 2\r\n")).toBeNull();
  expect(yamlLintVerdict("a: 1\r\n...\r\n")).toBeNull();
  expect(yamlLintVerdict("a: 1\r\n...\r\nb: 2\r\n")).toBeNull();
  expect(yamlLintVerdict("a: |\r\n  ---\r\n  b\r\n")).toBeNull();
  expect(yamlLintVerdict("---\r\n- null\r\n")).toBeNull();
});

// lint-yaml must also refuse a duplicate mapping key: Bun.YAML silently
// last-wins it (a repeated workflow key hides the first value from GitHub
// exactly as a duplicate JSON key hides it here), while lint-json already
// refused its twin. Pin the proved shapes — block mappings by indent,
// sequence-entry mappings, flow mappings in value position, quoted-key
// decoding — and the no-invention side: block-scalar bodies, comments,
// quoted scalars, sibling sequence entries and a second document's
// mappings never mint a duplicate. The CLI wiring (spawn, refusal
// printing) is pinned with the rest of lint:yaml in tests/preload.test.ts.
test.serial("lint:yaml refuses a duplicate mapping key (block, flow, sequence-entry)", async () => {
  const { yamlLintVerdict } = await import("../scripts/lint-yaml");
  const dupOf = (key: string) => `duplicate mapping key ${JSON.stringify(key)}`;
  // Block mappings: top level, nested, a merge key, and across a document
  // boundary reset (the same key in a second document is no duplicate).
  expect(yamlLintVerdict("a: 1\na: 2\n")).toBe(dupOf("a"));
  expect(yamlLintVerdict("a:\n  b: 1\n  b: 2\n")).toBe(dupOf("b"));
  expect(yamlLintVerdict("name: check\non:\n  push:\n  push:\n")).toBe(dupOf("push"));
  expect(yamlLintVerdict("a:\n  <<: 1\n  <<: 2\n")).toBe(dupOf("<<"));
  expect(yamlLintVerdict("a: 1\n---\nb: 1\nb: 2\n")).toBe(dupOf("b"));
  expect(yamlLintVerdict("a: 1\n---\na: 2\n")).toBeNull();
  // Quoted and plain spellings of one key collide, as JSON.parse last-wins.
  expect(yamlLintVerdict('"a": 1\na: 2\n')).toBe(dupOf("a"));
  expect(yamlLintVerdict("a: 1\n'a': 2\n")).toBe(dupOf("a"));
  expect(yamlLintVerdict("'a:b': 1\n'a:b': 2\n")).toBe(dupOf("a:b"));
  expect(yamlLintVerdict("'a:b': 1\n'a:c': 2\n")).toBeNull();
  // Sequence entries: a continuation line at the entry's mapping column
  // duplicates, sibling entries and nested `- -` entries do not.
  expect(yamlLintVerdict("- a: 1\n  a: 2\n")).toBe(dupOf("a"));
  expect(yamlLintVerdict("- - a: 1\n    a: 2\n")).toBe(dupOf("a"));
  expect(yamlLintVerdict("- a: 1\n- a: 2\n")).toBeNull();
  expect(yamlLintVerdict("- - a: 1\n  - a: 2\n")).toBeNull();
  // Flow mappings: document-level, in a value, and inside a flow sequence;
  // a quoted scalar carrying braces stays text.
  expect(yamlLintVerdict("{a: 1, a: 2}\n")).toBe(dupOf("a"));
  expect(yamlLintVerdict("--- {a: 1, a: 2}\n")).toBe(dupOf("a"));
  expect(yamlLintVerdict("a: {b: 1, b: 2}\n")).toBe(dupOf("b"));
  expect(yamlLintVerdict('a: {"b": 1, b: 2}\n')).toBe(dupOf("b"));
  expect(yamlLintVerdict("a: [{b: 1, b: 2}]\n")).toBe(dupOf("b"));
  expect(yamlLintVerdict('a: "x{b: 1, b: 2}"\n')).toBeNull();
  // Multi-line flow: a group spanning lines is one mapping, so a repeat
  // on a continuation line refuses exactly as on one line (Bun last-wins
  // it otherwise, and the per-line lanes proved nothing past line one).
  // Clean spans, blank lines inside a span, block scalars after a span,
  // and keys after the span stay clean/counting, as on one line.
  expect(yamlLintVerdict("a: {b: 1,\n  b: 2}\n")).toBe(dupOf("b"));
  expect(yamlLintVerdict("{b: 1,\n b: 2}\n")).toBe(dupOf("b"));
  expect(yamlLintVerdict("- {b: 1,\n   b: 2}\n")).toBe(dupOf("b"));
  expect(yamlLintVerdict("a: [\n  {b: 1,\n   b: 2}]\n")).toBe(dupOf("b"));
  expect(yamlLintVerdict("a: {b: 1,\n\n  b: 2}\n")).toBe(dupOf("b"));
  expect(yamlLintVerdict("x: 1\n---\na: {b: 1,\n  b: 2}\n")).toBe(dupOf("b"));
  expect(yamlLintVerdict("a: {b: {c: 1,\n      c: 2}}\n")).toBe(dupOf("c"));
  expect(yamlLintVerdict("a: {\n  b: 1,\n  c: 2}\n")).toBeNull();
  expect(yamlLintVerdict("a: {b: 1,\n  c: 2}\na: 3\n")).toBe(dupOf("a"));
  expect(yamlLintVerdict("a: {b: 1,\n  c: 2}\nd: |\n  e: 1\n  e: 2\n")).toBeNull();
  // A quoted scalar spanning lines is not a flow node: brace text inside
  // it mints no duplicate, the same no-invention rule as one line.
  expect(yamlLintVerdict('a: "x\n  y {b: 1, b: 2}"\n')).toBeNull();
  // No invention: block-scalar bodies, comments, anchors and nested
  // levels reusing a key stay clean, and keys after a scalar still count.
  expect(yamlLintVerdict("a: |\n  a: 1\n  a: 2\n")).toBeNull();
  expect(yamlLintVerdict("a: >\n  a: 1\n  a: 2\n")).toBeNull();
  expect(yamlLintVerdict("run: |\n  sudo apt-get update\n  a: 1\n  a: 2\n")).toBeNull();
  expect(yamlLintVerdict("a: |\n  x: 1\n  x: 2\nb: 1\nb: 2\n")).toBe(dupOf("b"));
  expect(yamlLintVerdict("# a: 1\na: 2\n")).toBeNull();
  expect(yamlLintVerdict("a: 1 # a: 2\n")).toBeNull();
  expect(yamlLintVerdict("a: &x 1\nb: *x\n")).toBeNull();
  expect(yamlLintVerdict("a: &x 1\na: 2\n")).toBe(dupOf("a"));
  expect(yamlLintVerdict("a: 1\nb:\n  a: 2\n")).toBeNull();
  expect(yamlLintVerdict("name: check\non:\n  push:\n    branches: [main]\n  pull_request:\n")).toBeNull();
});

/** Rerun proof for keysLikely's failure memo (client/keys.ts): the catch
 * caches {matches:false} so a throwing matchMedia in a broken webview is
 * not re-entered per render. The overview pin covers the memoizing happy
 * path (one parse, live matches); no test pinned the throwing lane, so
 * dropping the catch-cache (re-probing per call) or caching a stale
 * consumer-side value passed every verdict. Pin: throw once, cached
 * false thereafter, matchMedia never re-entered. */
test.serial("keysLikely caches a throwing matchMedia as false and never re-enters it", async () => {
  const fresh = await import(`../client/keys?keys-throw=${Date.now()}${Math.random()}`);
  const g = globalThis as unknown as { matchMedia?: ((q: string) => { matches: boolean }) | undefined };
  const prev = g.matchMedia;
  const prevOS = (await import("react-native")).Platform?.OS;
  void prevOS;
  let calls = 0;
  g.matchMedia = () => {
    calls++;
    throw new Error("broken webview");
  };
  try {
    expect(fresh.keysLikely()).toBe(false);
    expect(fresh.keysLikely()).toBe(false);
    expect(fresh.keysLikely()).toBe(false);
    expect(calls).toBe(1);
  } finally {
    if (prev === undefined) delete g.matchMedia;
    else g.matchMedia = prev;
  }
});

/** Planted-fault proof for typing()'s char dispatch (client/keys.ts): the
 * overview pin asserts only a handler-call total, so a compensating swap
 * (INPUT lane checking "I", I lane checking INPUT) keeps the total while
 * blocking real typing targets and claiming lookalikes. Pin each lane by
 * name: the three real tags and contentEditable block; every lookalike
 * sharing their first letter lets through. A dispatch edit that swaps,
 * drops or widens any lane fails here, not in a count. */
test.serial("typing dispatch: each real tag blocks and each first-letter lookalike lets through", async () => {
  const { mock } = await import("bun:test");
  const effects: (() => void)[] = [];
  const layouts: (() => void)[] = [];
  const refBox: { current: unknown } = { current: undefined };
  mock.module("react", () => ({
    useRef: (init: unknown) => {
      if (refBox.current === undefined) refBox.current = init;
      return refBox;
    },
    useEffect: (fn: () => void) => {
      effects.push(fn);
    },
    useLayoutEffect: (fn: () => void) => {
      layouts.push(fn);
    },
  }));
  mock.module("react-native", () => ({ Platform: { OS: "web" } }));
  const g = globalThis as unknown as {
    addEventListener?: ((t: string, fn: (e: unknown) => void) => void) | undefined;
    removeEventListener?: ((t: string, fn: (e: unknown) => void) => void) | undefined;
  };
  const prevAdd = g.addEventListener;
  const prevRemove = g.removeEventListener;
  let listener: ((e: unknown) => void) | null = null;
  g.addEventListener = (_t, fn) => {
    listener = fn;
  };
  g.removeEventListener = () => {
    listener = null;
  };
  try {
    const { useKeys } = await import(`../client/keys?keys-lanes=${Date.now()}${Math.random()}`);
    const seen: string[] = [];
    let prevented = 0;
    const fire = (e: Record<string, unknown>) => {
      const ev = { altKey: false, ctrlKey: false, metaKey: false, target: null, preventDefault: () => prevented++, ...e };
      listener!(ev as never);
      return ev;
    };
    useKeys((key: string) => {
      seen.push(key);
      return true;
    }, true);
    for (const fn of layouts.splice(0)) fn();
    for (const fn of effects.splice(0)) fn();
    expect(listener).not.toBeNull();
    const refTyping = (target: unknown): boolean => {
      if (typeof target !== "object" || target === null) return false;
      if ("isContentEditable" in target && target.isContentEditable === true) return true;
      const tag = "tagName" in target ? String(target.tagName) : "";
      return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
    };
    const targets: unknown[] = [
      { tagName: "INPUT" }, { tagName: "TEXTAREA" }, { tagName: "SELECT" },
      { tagName: "DIV", isContentEditable: true },
      { tagName: "input" }, { tagName: "I" }, { tagName: "TEXT" }, { tagName: "T" },
      { tagName: "SPAN" }, { tagName: "S" }, { tagName: "" }, {},
      { tagName: "INPU" }, { tagName: "INPUTS" }, { tagName: "TEXTARE" },
      { tagName: "SELEC" }, { tagName: "SELECTS" }, { tagName: "DIV" },
      { tagName: 123 }, { tagName: null }, null, undefined, "INPUT",
      { isContentEditable: false, tagName: "INPUT" },
      { isContentEditable: true, tagName: "BUTTON" },
    ];
    for (const target of targets) {
      const beforeSeen = seen.length;
      const beforePrev = prevented;
      fire({ key: "x", target });
      const blocked = refTyping(target);
      expect(seen.length, `target ${JSON.stringify(target)} blocked=${blocked}`).toBe(blocked ? beforeSeen : beforeSeen + 1);
      expect(prevented, `target ${JSON.stringify(target)}`).toBe(blocked ? beforePrev : beforePrev + 1);
    }
  } finally {
    g.addEventListener = prevAdd;
    g.removeEventListener = prevRemove;
  }
});

/** Rerun pin for scripts/typecheck.sh's warm seed (its build-info
 * comment): seed and write-back are the mechanism the comment claims
 * - a private copy beside the shared file, seeded from a passing
 * run's verdicts, and only a passing run writing back. Pin it on
 * work counts, not wall time: drive the real script in a scratch
 * root with a planted tsc that records the per-run build-info path,
 * whether that file already held the seed when tsc opened it, and
 * what the shared path holds afterward. A run that seeds /tmp-side
 * (foreign roots, every file rechecks) or drops the write-back
 * (every bun run typecheck from a clean .scratch stays cold)
 * fails here, whatever the host clock says; a failing tsc writing
 * back would bless its errors into the next seed. */
test.serial("typecheck.sh seeds a private build-info beside the shared file and writes back only on pass", async () => {
  const fs = await import("node:fs");
  const { chmodSync, existsSync, mkdirSync: mk, readFileSync: read, rmSync: rm } = fs;
  const repoRoot = join(import.meta.dir, "..");
  const scratch = scratchRoot("typecheck-seed-");
  try {
    const rootDir = join(scratch, "root");
    mk(join(rootDir, "scripts"), { recursive: true });
    mk(join(rootDir, "node_modules", ".bin"), { recursive: true });
    mk(join(rootDir, "node_modules", "typescript", "bin"), { recursive: true });
    mk(join(rootDir, ".scratch"), { recursive: true });
    writeFileSync(join(rootDir, "package.json"), "{}\n");
    writeFileSync(join(rootDir, "tsconfig.json"), "{}\n");
    writeFileSync(join(rootDir, ".tool-versions"), `bun ${Bun.version}\n`);
    writeFileSync(join(rootDir, "scripts", "typecheck.sh"), read(join(repoRoot, "scripts", "typecheck.sh"), "utf8"));
    writeFileSync(join(rootDir, "node_modules", ".bin", "tsc"), "#!/bin/sh\n");
    chmodSync(join(rootDir, "node_modules", ".bin", "tsc"), 0o755);
    const tscPath = join(rootDir, "node_modules", "typescript", "bin", "tsc");
    const shared = join(rootDir, ".scratch", "tsconfig.tsbuildinfo");
    const installTsc = (body: string) => {
      writeFileSync(tscPath, body);
      chmodSync(tscPath, 0o755);
    };
    const run = async () => {
      const p = Bun.spawn(["bash", "scripts/typecheck.sh"], { cwd: rootDir, stdout: "pipe", stderr: "pipe" });
      const [code, out, err] = await Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()]);
      return { code, out, err };
    };
    const recorder = (exit: number, verdict: string) =>
      "const fs=require('fs');const path=require('path');" +
      "const p=process.argv[process.argv.indexOf('--tsBuildInfoFile')+1];" +
      "const seed=fs.existsSync(p)?fs.readFileSync(p,'utf8'):null;" +
      "console.log(JSON.stringify({path:p,seed,dir:path.dirname(p),entries:fs.readdirSync(path.dirname(p))}));" +
      "fs.writeFileSync(p,'mapped:" + verdict + "');process.exit(" + exit + ");\n";
    writeFileSync(shared, "mapped:seed");
    installTsc(recorder(0, "warm"));
    const pass = await run();
    expect(pass.code, pass.err).toBe(0);
    const rec = JSON.parse(pass.out.trim().split("\n").at(-1)!) as { path: string; seed: string | null; dir: string; entries: string[] };
    expect(rec.seed).toBe("mapped:seed");
    expect(rec.path).not.toBe(shared);
    // The script passes a cwd-relative path beside the shared file
    // (.scratch/.typecheck-XXXXXX) — beside, never a foreign /tmp root.
    expect(rec.dir).toBe(".scratch");
    expect(rec.path.startsWith(".scratch/")).toBe(true);
    expect(rec.entries.some((n) => n.startsWith(".typecheck-"))).toBe(true);
    expect(read(shared, "utf8")).toBe("mapped:warm");
    installTsc(recorder(42, "failed"));
    const fail = await run();
    expect(fail.code).toBe(42);
    expect(read(shared, "utf8")).toBe("mapped:warm");
    expect(existsSync(shared)).toBe(true);
  } finally {
    rm(scratch, { recursive: true, force: true });
  }
});

// Hover-warm dwell (client/screens.tsx): sweeping the pointer across list rows used to
// fire a full swarm.get plus party sheets (8-14 KB of base64 each) per row entered.
// The dwell gate must hold a sweep at zero fires, fire once on a rested hover, fire
// immediately on press, and never stack a second timer for a re-entered row. Timers are
// captured and driven by hand, so no wall-clock verdict is taken.
test.serial("WarmScheduler dwells hover, cancels on leave, fires press at once", async () => {
  mock.module("react-native", () => reactNativeStub)
  mock.module("@getpaseo/plugin/client", () => pluginClientStub)
  mock.module("@getpaseo/plugin/client/ui", () => pluginUiStub)
  const { WarmScheduler, WARM_DWELL_MS } = await import("../client/screens");
  expect(WARM_DWELL_MS).toBe(250);
  type Timer = { fn: () => void; delay: number; cleared: boolean };
  const timers: Timer[] = [];
  const realSet = globalThis.setTimeout;
  const realClear = globalThis.clearTimeout;
  globalThis.setTimeout = ((fn: Timer["fn"], delay: number) => {
    const timer: Timer = { fn, delay, cleared: false };
    timers.push(timer);
    return timer as unknown as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((timer: unknown) => {
    const hit = timers.find((x) => (x as unknown) === timer);
    if (hit) hit.cleared = true;
  }) as typeof clearTimeout;
  const fired: string[] = [];
  const sched = new WarmScheduler((id) => fired.push(id));
  const runDue = () => {
    for (const timer of timers.splice(0)) if (!timer.cleared) timer.fn();
  };
  try {
    // Sweep: enter then leave each row before the dwell elapses — zero fires, every arm cleared.
    sched.enter("a");
    sched.leave("a");
    sched.enter("b");
    sched.leave("b");
    runDue();
    expect(fired).toEqual([]);
    expect(timers).toEqual([]);
    // Rested hover: one arm at the dwell delay, fires exactly once when it elapses.
    sched.enter("a");
    expect(fired).toEqual([]);
    expect(timers.map((x) => x.delay)).toEqual([WARM_DWELL_MS]);
    runDue();
    expect(fired).toEqual(["a"]);
    // Re-enter restarts the dwell instead of stacking: the first arm is cleared, one live arm remains.
    sched.enter("a");
    const first = timers[0]!;
    sched.enter("a");
    expect(first.cleared).toBe(true);
    runDue();
    expect(fired).toEqual(["a", "a"]);
    // Press is intent now: fires synchronously, and the pending dwell arm never fires again.
    sched.enter("b");
    sched.press("b");
    expect(fired).toEqual(["a", "a", "b"]);
    runDue();
    expect(fired).toEqual(["a", "a", "b"]);
    // Clear (unmount) drops every pending arm.
    sched.enter("c");
    sched.clear();
    runDue();
    expect(fired).toEqual(["a", "a", "b"]);
  } finally {
    globalThis.setTimeout = realSet;
    globalThis.clearTimeout = realClear;
  }
});

/** SIMD-review lane equivalence (auto-fix, test-only): check.sh's SOURCE_DATE_EPOCH
 *  sanitizer lane (scripts/check.sh, lines before the pin exports take effect:
 *  empty/non-digit -> 0, leading zeros stripped for the compare only, >16 digits
 *  or lexicographically past 9007199254740991 -> 0, valid values exported verbatim)
 *  decides the epoch regen:art embeds, so local and CI share one epoch. The
 *  sibling sanitizers in typecheck.sh/lint-lines.sh/lint-shell.sh are pinned by
 *  source+rule in tests/narrator.test.ts, but this check.sh copy (the gate entry
 *  point itself) had no lane pin: a widened ceiling, a stripped-verbatim break, or
 *  a dropped length lane exported a past-safe epoch verbatim while those pins pass
 *  (they read typecheck.sh, not this copy). Pin the shipped block itself by
 *  extraction+exec against the scalar reference spelling the stated contract. */
test.serial("gate SOURCE_DATE_EPOCH lanes match the safe-integer scalar reference", async () => {
  const { readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const gate = readFileSync(join(import.meta.dir, "..", "scripts", "check.sh"), "utf8");
  const startAnchor = 'case "${SOURCE_DATE_EPOCH:-}"';
  const start = gate.indexOf(startAnchor);
  expect(start, "check.sh SDE block start").toBeGreaterThanOrEqual(0);
  const endAnchor = "unset sde_norm";
  const endMark = gate.indexOf(endAnchor, start);
  expect(endMark, "check.sh SDE block end").toBeGreaterThan(start);
  const fiMark = gate.indexOf("\nfi\n", endMark);
  expect(fiMark, "check.sh SDE block fi").toBeGreaterThan(endMark);
  const blockEnd = fiMark + 3;
  const block = gate.slice(start, blockEnd + 1);
  expect(block).toContain("9007199254740991");
  const MAX = "9007199254740991";
  const reference = (raw: string): string => {
    if (!/^[0-9]+$/.test(raw)) return "0";
    const norm = raw.replace(/^0+/, "") || "0";
    if (norm.length > 16 || (norm.length === 16 && norm > MAX)) return "0";
    return raw;
  };
  const inputs = ["", "x", "12x", "-1", " 1", "1.5", "0", "00", "0000", "1", "1700000000", "0001700000000", "9007199254740991", "9007199254740992", "99999999999999999999", "10000000000000000", "09007199254740992", "0009007199254740991"];
  const body = inputs.map((v) => `SOURCE_DATE_EPOCH=${JSON.stringify(v)}; export SOURCE_DATE_EPOCH; ${block.trimEnd()}; printf '%s\n' "$SOURCE_DATE_EPOCH"`).join("\n");
  const proc = Bun.spawn(["bash", "-c", body], { stdout: "pipe", stderr: "pipe" });
  const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  expect(code, err).toBe(0);
  const got = out.trimEnd().split("\n");
  expect(got.length).toBe(inputs.length);
  let checked = 0;
  for (let i = 0; i < inputs.length; i++) {
    expect(got[i], JSON.stringify(inputs[i])).toBe(reference(inputs[i]!));
    checked++;
  }
  expect(checked).toBe(inputs.length);
  expect(reference("9007199254740992")).toBe("0");
  expect(reference("0001700000000")).toBe("0001700000000");
});

test("boardModel counts killed members without a post or after a failed step as stopped, and alerted live members as blocked", () => {
  const mk = (name: string, o: Partial<import("../shared/swarm").Member> = {}): import("../shared/swarm").Member => ({
    name, role: name === "lead" ? "coordinator" : "worker", model: "", state: "waiting", last: "", agentId: null,
    provider: "antigravity", native: false, needsYou: false, support: false, alert: null, activity: "", unread: null, channels: null, ...o,
  });
  const p = (seq: number, from: string, text: string): import("../shared/swarm").Post => ({
    seq, from, to: [], all: false, via: [], text, brief: false, channel: "", time: "2026-12-25 10:00:00",
  });
  const swarm = (members: import("../shared/swarm").Member[], posts: import("../shared/swarm").Post[]): import("../shared/swarm").Swarm => ({
    id: "agy:test:11111111-1111-4111-8111-111111111111", source: "antigravity", title: "t", workspace: "Antigravity",
    coordinator: "lead", members, posts, controls: [], overview: null, plan: null, narratorPage: null, canSend: false,
  });
  const states = (s: import("../shared/swarm").Swarm) => Object.fromEntries(boardModel(s).tasks.map((t) => [t.id, t.state]));

  // Matches agy 1.6.3 hive.js fallbackState even when the coordinator closed the swarm with [done].
  expect(states(swarm(
    [
      mk("lead"),
      mk("silent", { state: "killed" }),
      mk("errored-dead", { state: "killed", stepFailed: true }),
      mk("clean-dead", { state: "killed" }),
      mk("native-dead", { state: "killed", native: true }),
    ],
    [
      p(1, "errored-dead", "partial"),
      p(3, "clean-dead", "all set"),
      p(4, "lead", "[done] wrap up"),
    ],
  ))).toEqual({
    silent: "stopped",
    "errored-dead": "stopped",
    "clean-dead": "done",
    "native-dead": "failed",
  });

  // Live workers with error or stuck alerts are blocked (not active/review/queued), matching agy 1.6.3 hive.js.
  expect(states(swarm(
    [
      mk("lead"),
      mk("err-live", { state: "working", alert: "error" }),
      mk("stuck-live", { state: "working", alert: "stuck" }),
      mk("ok-live", { state: "working" }),
    ],
    [],
  ))).toEqual({
    "err-live": "blocked",
    "stuck-live": "blocked",
    "ok-live": "active",
  });
});

test("inspectAgySwarm marks a killed member ending in a failed step as stopped without watching or alerting", () => {
  const root = scratchRoot("tasks-killed-failed-");
  try {
    const killedConv = "0f8fad5b-d9cb-469f-a165-70867728950e";
    const liveConv = "1f8fad5b-d9cb-469f-a165-70867728950e";
    const cleanDeadConv = "2f8fad5b-d9cb-469f-a165-70867728950e";
    const swarmDir = join(root, liveConv, ".system_generated", "swarm");
    mkdirSync(swarmDir, { recursive: true });
    for (const c of [killedConv, liveConv, cleanDeadConv]) {
      mkdirSync(join(root, c, ".system_generated", "logs"), { recursive: true });
    }
    writeFileSync(
      join(root, killedConv, ".system_generated", "logs", "transcript.jsonl"),
      `${JSON.stringify({ type: "ERROR_MESSAGE", error: "quota exceeded" })}\n`,
    );
    writeFileSync(
      join(root, cleanDeadConv, ".system_generated", "logs", "transcript.jsonl"),
      `${JSON.stringify({ type: "PLANNER_RESPONSE", tool_calls: [] })}\n`,
    );
    writeFileSync(
      join(root, liveConv, ".system_generated", "logs", "transcript.jsonl"),
      `${JSON.stringify({ type: "PLANNER_RESPONSE", tool_calls: [] })}\n`,
    );
    writeFileSync(
      join(swarmDir, "members.json"),
      JSON.stringify({
        members: {
          lead: { conversation_id: liveConv, role: "Coordinator" },
          errored: { conversation_id: killedConv, killed: true, role: "worker" },
          clean: { conversation_id: cleanDeadConv, killed: true, role: "worker" },
        },
      }),
    );
    writeFileSync(
      join(swarmDir, "board.jsonl"),
      `${JSON.stringify({ seq: 1, agent: "errored", text: "partial", time: "2026-12-25 10:00:00" })}\n` +
        `${JSON.stringify({ seq: 2, agent: "clean", text: "all set", time: "2026-12-25 10:01:00" })}\n`,
    );
    const out = inspectAgySwarm({ id: `agy:antigravity:${liveConv}`, dir: swarmDir, brain: root }, Date.now());
    expect(out.memberConvs).toEqual([liveConv]);
    const errored = out.swarm!.members.find((m) => m.name === "errored")!;
    expect(errored).toMatchObject({ state: "killed", alert: null, activity: "", needsYou: false });
    const states = Object.fromEntries(boardModel(out.swarm!).tasks.map((t) => [t.id, t.state]));
    expect(states).toEqual({ errored: "stopped", clean: "done" });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("closed swarm with a killed failed member stays closed with zero alerts in list and model", async () => {
  const { registerSwarmServer } = await import("../index.server");
  const { listSwarmsRpc } = await import("../shared/swarm");
  const root = scratchRoot("tasks-closed-killed-failed-");
  try {
    const killedConv = "0f8fad5b-d9cb-469f-a165-70867728950e";
    const leadConv = "1f8fad5b-d9cb-469f-a165-70867728950e";
    const brain = join(root, "antigravity", "brain");
    const swarmDir = join(brain, leadConv, ".system_generated", "swarm");
    mkdirSync(swarmDir, { recursive: true });
    for (const c of [killedConv, leadConv]) mkdirSync(join(brain, c, ".system_generated", "logs"), { recursive: true });
    writeFileSync(
      join(brain, killedConv, ".system_generated", "logs", "transcript.jsonl"),
      `${JSON.stringify({ type: "ERROR_MESSAGE", error: "model error" })}\n`,
    );
    writeFileSync(
      join(brain, leadConv, ".system_generated", "logs", "transcript.jsonl"),
      `${JSON.stringify({ type: "PLANNER_RESPONSE", tool_calls: [] })}\n`,
    );
    writeFileSync(
      join(swarmDir, "members.json"),
      JSON.stringify({
        members: {
          lead: { conversation_id: leadConv, role: "Coordinator" },
          errored: { conversation_id: killedConv, killed: true, role: "worker" },
        },
      }),
    );
    writeFileSync(
      join(swarmDir, "board.jsonl"),
      `${JSON.stringify({ seq: 1, agent: "errored", text: "partial", time: "2026-12-25 10:00:00" })}\n` +
        `${JSON.stringify({ seq: 2, agent: "lead", text: "[done] wrap up", time: "2026-12-25 10:01:00" })}\n`,
    );
    const agy = inspectAgySwarm({ id: `agy:antigravity:${leadConv}`, dir: swarmDir, brain }, Date.now()).swarm!;
    expect(agy.members.find((m) => m.name === "errored")).toMatchObject({ state: "killed", alert: null, stepFailed: true });
    expect(boardModel(agy).closed).toBe(true);
    expect(boardModel(agy).tasks.find((t) => t.id === "errored")?.state).toBe("stopped");

    // List RPC reports 0 alerts for the closed swarm with a killed failed member.
    const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
    const fakeServer = {
      handle: (def: { name: string }, fn: (input: unknown, ctx: unknown) => Promise<unknown>) => handlers.set(def.name, fn),
      onSubscribe: () => {},
    };
    registerSwarmServer(fakeServer as never, { agyRoot: root });
    const listRes = (await handlers.get(listSwarmsRpc.name)!({ source: "antigravity" }, {})) as { swarms: { alerts: number }[] };
    expect(listRes.swarms[0]?.alerts).toBe(0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
