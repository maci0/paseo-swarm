import { afterEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { channelBoard, channelMentions } from "../server/channels";
import { lineCount, parseMarkdown } from "../client/markdown";
import { parseAgySwarm, readAgySwarms } from "../server/agy";
import { PARENT_LABEL, buildPaseoSwarm, childrenByParent, descendants, handleOf, parentOf } from "../server/paseo";
import { errorText } from "../shared/swarm";
import { postMentions, transcriptAlerts } from "./agy-read";
import { clearRoots, handlerServer, trackedRoot, waitFor } from "./scratch";

const ROSTER = JSON.stringify({
  title: "parser rewrite",
  members: {
    coordinator: { conversation_id: "c0", model: "gemini-4", role: "Coordinator", wake_mode: "mentions" },
    parser: { conversation_id: "c1", model: "gemini-4", wake_mode: "working" },
    verifier: { conversation_id: "c2", model: "claude-sonnet-5-5", killed: true },
  },
});
const BOARD = [
  { seq: 1, agent: "coordinator", text: "@parser own src/parser.rs", time: "2026-12-10 10:00:00", kind: "brief" },
  { seq: 2, agent: "parser", text: "[done] @coordinator @verifier diff ready", time: "2026-12-10 10:05:00", channel: "main" },
  { seq: 3, agent: "coordinator", text: "@all wrap up", time: "2026-12-10 10:06:00", channel: "release" },
]
  .map((l) => JSON.stringify(l))
  .join("\n");

const scratchRoots: string[] = [];
const makeScratchRoot = () => trackedRoot(scratchRoots, "gemini-");
afterEach(() => clearRoots(scratchRoots));

test("mentions need a word start and a name end", () => {
  const names = ["parser", "parser-2", "verifier"];
  // "@parser" also calls its copy "parser-2", as agy's board reads mentions.
  expect(postMentions("ping @parser, and me@verifier", names, "x")).toEqual({ to: ["parser", "parser-2"], all: false });
  expect(postMentions("@parser-2 only", names, "x")).toEqual({ to: ["parser-2"], all: false });
  expect(postMentions("@ALL go", names, "parser")).toEqual({ to: [], all: true });
  expect(postMentions("@allison", names, "parser").all).toBe(false);
});

test("a letter or digit of any script beside @name is part of the name, as on agy's board", () => {
  const names = ["parser", "verifier"];
  for (const text of ["@parser\u8bf7\u68c0\u67e5", "@parser\u00e9", "\u00e9@parser", "\u{10400}@parser", "@parser\u{10400}", "@parser\u0663"]) {
    expect(postMentions(text, names, "x")).toEqual({ to: [], all: false });
  }
  expect(postMentions("@all\u8bf7", names, "x").all).toBe(false);
  for (const text of ["\u8bf7 @parser \u68c0\u67e5", "\u{1f600}@parser", "@parser\u{1f600}", "\uff0c@parser\uff0c"]) {
    expect(postMentions(text, names, "x")).toEqual({ to: ["parser"], all: false });
  }
});

test("agy board and roster become posts and members", () => {
  const s = parseAgySwarm("agy:antigravity:c0", ROSTER, `${BOARD}\n{"seq":4,"agent":"par`);
  expect(s?.title).toBe("parser rewrite");
  expect(s?.coordinator).toBe("coordinator");
  expect(s?.workspace).toBe("Antigravity");
  expect(s?.posts.map((p) => [p.seq, p.from, p.to, p.all, p.brief, p.channel])).toEqual([
    [1, "coordinator", ["parser"], false, true, ""],
    [2, "parser", ["coordinator", "verifier"], false, false, ""],
    [3, "coordinator", [], true, false, "release"],
  ]);
  expect(s?.members.map((m) => [m.name, m.state, m.last])).toEqual([
    ["coordinator", "waiting", "@all wrap up"],
    ["parser", "working", "[done] @coordinator @verifier diff ready"],
    ["verifier", "killed", ""],
  ]);
});

test("torn members.json is skipped, not thrown", () => {
  expect(parseAgySwarm("x", '{"members":', BOARD)).toBeNull();
});

test("non-string role, model and conversation_id in members.json do not leak wrong types or crash path joins", () => {
  const conv = "0f8fad5b-d9cb-469f-a165-70867728950e";
  const members = JSON.stringify({
    members: {
      lead: { role: 123, model: ["gemini"], conversation_id: [conv] },
      narrator: { role: ["narrator"], conversation_id: [conv] },
    },
  });
  const swarm = parseAgySwarm(`agy:antigravity-cli:${conv}`, members, "");
  expect(swarm?.members.map((m) => [m.name, m.role, m.model])).toEqual([
    ["lead", "", ""],
    ["narrator", "", ""],
  ]);
  // Full disk read path: array conversation_id must not pass CONV_ID.test() and throw inside path.join().
  const root = makeScratchRoot();
  const dir = join(root, "antigravity-cli", "brain", conv, ".system_generated", "swarm");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "members.json"), members);
  expect(() => readAgySwarms(root)).not.toThrow();
  expect(readAgySwarms(root)).toHaveLength(1);
});

test("reads swarm dirs from every ~/.gemini product", () => {
  const root = makeScratchRoot();
  const conv = "0f8fad5b-d9cb-469f-a165-70867728950e";
  const dir = join(root, "antigravity-cli", "brain", conv, ".system_generated", "swarm");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "members.json"), ROSTER);
  writeFileSync(join(dir, "board.jsonl"), BOARD);
  mkdirSync(join(root, "antigravity", "brain", "not-a-uuid"), { recursive: true });
  const swarms = readAgySwarms(root);
  expect(swarms.map((s) => [s.id, s.posts.length])).toEqual([[`agy:antigravity-cli:${conv}`, 3]]);
  expect(readAgySwarms(root, `agy:antigravity-cli:${conv}`).map((s) => s.id)).toEqual([`agy:antigravity-cli:${conv}`]);
  for (const bad of [`agy:antigravity-cli:../${conv}`, `agy:..:${conv}`, `agy:antigravity:${conv}`, `agy:antigravity-cli:${conv}:x`]) {
    expect(readAgySwarms(root, bad)).toEqual([]);
  }
});

test("paseo tree with a native subagent becomes one board", () => {
  const root = { id: "aaaaaa111", provider: "claude", model: "opus", title: "lead", status: "running", labels: {}, workspace: "maci / main" };
  const child = {
    id: "bbbbbb222",
    provider: "codex",
    model: null,
    title: "worker",
    status: "idle",
    labels: { [PARENT_LABEL]: root.id },
  };
  const timelines = new Map([
    [
      root.id,
      [
        { item: { type: "user_message", text: "fix it" }, timestamp: "2026-12-10T10:00:00Z", turnId: "t1" },
        {
          item: { type: "tool_call", callId: "call_9z9z", name: "Task", status: "completed", detail: { type: "sub_agent", subAgentType: "Explore", description: "find bug", actions: [] } },
          timestamp: "2026-12-10T10:01:00Z",
          turnId: "t1",
        },
        { item: { type: "assistant_message", text: "thinking" }, timestamp: "2026-12-10T10:02:00Z", turnId: "t1" },
        { item: { type: "assistant_message", text: "fixed" }, timestamp: "2026-12-10T10:09:00Z", turnId: "t1" },
      ],
    ],
    [
      child.id,
      [
        { item: { type: "user_message", text: "run tests" }, timestamp: "2026-12-10T10:03:00Z", turnId: "u1" },
        { item: { type: "assistant_message", text: "green" }, timestamp: "2026-12-10T10:04:00Z", turnId: "u1" },
      ],
    ],
  ]);
  const s = buildPaseoSwarm(root, [root, child], timelines);
  expect(s.coordinator).toBe("claude-aaaaaa");
  expect(s.workspace).toBe("maci / main");
  expect(s.posts.map((p) => `${p.seq} ${p.from}>${p.to.join(",")}${p.brief ? " (brief)" : ""} ${p.text}`)).toEqual([
    "1 you>claude-aaaaaa fix it",
    "2 claude-aaaaaa>Explore-9z9z (brief) find bug",
    "3 Explore-9z9z>claude-aaaaaa [completed] 0 actions",
    "4 claude-aaaaaa>codex-bbbbbb (brief) run tests",
    "5 codex-bbbbbb>claude-aaaaaa green",
    "6 claude-aaaaaa>you fixed",
  ]);
  expect(s.members.map((m) => [m.name, m.state])).toEqual([
    ["claude-aaaaaa", "working"],
    ["Explore-9z9z", "killed"],
    ["codex-bbbbbb", "waiting"],
  ]);
});

test("agy member state follows the transcript tail", async () => {
  const { idleFromTranscript } = await import("../server/agy");
  const step = (o: object) => JSON.stringify(o);
  expect(idleFromTranscript("")).toBeNull();
  expect(idleFromTranscript(`cut line\n${step({ type: "PLANNER_RESPONSE", tool_calls: [] })}`)).toBe(true);
  expect(idleFromTranscript(step({ type: "PLANNER_RESPONSE", tool_calls: [{ name: "run_command" }] }))).toBe(false);
  const wait = step({ type: "PLANNER_RESPONSE", tool_calls: [{ name: "swarm_wait" }] });
  expect(idleFromTranscript(wait)).toBe(false);
  expect(idleFromTranscript(`${wait}\n${step({ type: "GENERIC", status: "DONE" })}`)).toBe(true);
});

test("idleFromTranscript and alerts match agy 1.6.3 turnEnded and isUiOnlySystemMessage", async () => {
  const { idleFromTranscript } = await import("../server/agy");
  const step = (o: object) => JSON.stringify(o);
  const idle = step({ type: "PLANNER_RESPONSE", tool_calls: [] });
  const uiOnly = step({ type: "SYSTEM_MESSAGE", source: "SYSTEM_SDK", status: "DONE", content: "" });
  const waking = step({ type: "SYSTEM_MESSAGE", source: "SYSTEM_SDK", status: "DONE", content: "wake up" });
  // UI-only SDK cards do not reopen a turn or mask a preceding failure.
  expect(idleFromTranscript(`${idle}\n${uiOnly}`)).toBe(true);
  expect(transcriptAlerts([
    { tail: `${step({ type: "ERROR_MESSAGE", error: "429 quota" })}\n${uiOnly}` },
    { tail: `${step({ type: "RUN_COMMAND", status: "ERROR", error: "exit 1" })}\n${uiOnly}`, age: 120_000 },
  ])).toEqual(["quota", "error"]);
  // Non-GENERIC, non-PLANNER steps after an idle planner reopen the turn (working).
  expect(idleFromTranscript(`${idle}\n${step({ type: "USER_INPUT" })}`)).toBe(false);
  expect(idleFromTranscript(`${idle}\n${waking}`)).toBe(false);
  expect(idleFromTranscript(`${idle}\n${step({ type: "ERROR_MESSAGE", error: "retry" })}`)).toBe(false);
  // A torn trailing line counts as mid-turn.
  expect(idleFromTranscript(`${idle}\n{torn`)).toBe(false);
  // A GENERIC step after a tool-less planner means not ended.
  expect(idleFromTranscript(`${idle}\n${step({ type: "GENERIC", status: "DONE" })}`)).toBe(false);
  // swarm_wait must have all call results in and its own result must be DONE.
  const pair = step({ type: "PLANNER_RESPONSE", tool_calls: [{ name: "run_command" }, { name: "swarm_wait" }] });
  const done = step({ type: "GENERIC", status: "DONE" });
  const running = step({ type: "GENERIC", status: "RUNNING" });
  expect(idleFromTranscript(`${pair}\n${done}`)).toBe(false);
  expect(idleFromTranscript(`${pair}\n${done}\n${running}`)).toBe(false);
  expect(idleFromTranscript(`${pair}\n${running}\n${done}`)).toBe(true);
});

test("idleFromTranscript: a final reply longer than the tail read leaves the state unknown", async () => {
  const { idleFromTranscript } = await import("../server/agy");
  const reply = JSON.stringify({ type: "PLANNER_RESPONSE", tool_calls: [], content: "x".repeat(200) });
  expect(idleFromTranscript(`${reply}\n`.slice(-100))).toBeNull();
  // A line still being written has no newline yet: mid-turn.
  expect(idleFromTranscript(reply.slice(0, 100))).toBe(false);
});

test("agy coordinator needsYou comes from finalReply question, not the last board post", () => {
  const root = makeScratchRoot();
  const conv = "33333333-3333-4333-8333-333333333333";
  const dir = join(root, "antigravity", "brain", conv, ".system_generated", "swarm");
  const logs = join(root, "antigravity", "brain", conv, ".system_generated", "logs");
  mkdirSync(dir, { recursive: true });
  mkdirSync(logs, { recursive: true });
  writeFileSync(join(dir, "members.json"), JSON.stringify({ members: { lead: { conversation_id: conv, role: "Coordinator" } } }));
  // Board post ends in "?" (to a worker), final chat reply is a plain statement -> NOT needsYou.
  writeFileSync(join(dir, "board.jsonl"), `${JSON.stringify({ seq: 1, agent: "lead", text: "Can you check this?", time: "2026-12-25 10:00:00" })}\n`);
  writeFileSync(join(logs, "transcript.jsonl"), `${JSON.stringify({ type: "PLANNER_RESPONSE", tool_calls: [], content: "The stack is back up." })}\n`);
  expect(readAgySwarms(root)[0]?.members[0]?.needsYou).toBe(false);
  // Final chat reply asks a question (even with board post having no "?") -> needsYou.
  writeFileSync(join(dir, "board.jsonl"), `${JSON.stringify({ seq: 1, agent: "lead", text: "Working on it.", time: "2026-12-25 10:00:00" })}\n`);
  writeFileSync(join(logs, "transcript.jsonl"), `${JSON.stringify({ type: "PLANNER_RESPONSE", tool_calls: [], content: "Should I deploy now?" })}\n`);
  expect(readAgySwarms(root)[0]?.members[0]?.needsYou).toBe(true);
  expect(readAgySwarms(root)[0]?.members[0]?.question).toBe("Should I deploy now?");
  // A coordinator that closed the swarm no longer needs you, whatever its chat reply asks.
  writeFileSync(join(dir, "board.jsonl"), `${JSON.stringify({ seq: 1, agent: "lead", text: "[done] Deployed.", time: "2026-12-25 10:00:00" })}\n`);
  expect(readAgySwarms(root)[0]?.members[0]).toMatchObject({ state: "waiting", needsYou: false });
  expect(readAgySwarms(root)[0]?.members[0]?.question).toBeUndefined();
  writeFileSync(join(dir, "board.jsonl"), "");
  // Code block / heading / inline code / blockquote "?" do not count as questions.
  const quoted = [
    "# What changed?",
    "```ts\nconst ok = a ? b : c;\n```",
    "> Is this needed?",
    "Checked `foo?` and \"bar?\" and 'baz?'.",
    "All green.",
  ].join("\n");
  writeFileSync(join(logs, "transcript.jsonl"), `${JSON.stringify({ type: "PLANNER_RESPONSE", tool_calls: [], content: quoted })}\n`);
  expect(readAgySwarms(root)[0]?.members[0]?.needsYou).toBe(false);
});

test("finds remote brain/v1 swarms and reads members' transcripts", () => {
  const root = makeScratchRoot();
  const brain = join(root, "antigravity", "brain");
  const dir = join(brain, "v1", "realm1", "actor1", "conv1", ".system_generated", "swarm");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "members.json"), JSON.stringify({ members: { parser: { conversation_id: "0f8fad5b-d9cb-469f-a165-70867728950e", wake_mode: "working" } } }));
  writeFileSync(join(dir, "board.jsonl"), "");
  const logs = join(brain, "0f8fad5b-d9cb-469f-a165-70867728950e", ".system_generated", "logs");
  mkdirSync(logs, { recursive: true });
  writeFileSync(join(logs, "transcript.jsonl"), JSON.stringify({ type: "PLANNER_RESPONSE", content: "done" }));
  const [s] = readAgySwarms(root);
  expect(s?.id).toBe("agy:antigravity:v1/realm1/actor1/conv1");
  expect(s?.members[0]?.state).toBe("waiting");
  expect(readAgySwarms(root, "agy:antigravity:v1/realm1/actor1/conv1")[0]?.id).toBe(s?.id);
  expect(readAgySwarms(root, "agy:antigravity:v1/realm1/../conv1")).toEqual([]);
});

test("a roster entry that is not an object is skipped, and does not hide the other swarms", () => {
  const root = makeScratchRoot();
  const roster = (members: object) => JSON.stringify({ members });
  for (const [i, members] of [{ lead: { role: "coordinator" }, gone: null, odd: 3 }, { lead: { role: "coordinator" } }].entries()) {
    const dir = join(root, "antigravity", "brain", `${i}1111111-1111-4111-8111-111111111111`, ".system_generated", "swarm");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "members.json"), roster(members));
  }
  expect(readAgySwarms(root).map((s) => s.members.map((m) => m.name))).toEqual([["lead"], ["lead"]]);
});

test("agy alerts come from the newest transcript step", () => {
  const step = (o: object) => JSON.stringify(o);
  const toolError = step({ type: "RUN_COMMAND", status: "ERROR", error: "exit 1" });
  expect(transcriptAlerts([
    { tail: step({ type: "ERROR_MESSAGE", error: "RESOURCE_EXHAUSTED: 429" }) },
    { tail: step({ type: "ERROR_MESSAGE", error: "stream reset" }) },
    { tail: `${step({ type: "ERROR_MESSAGE", error: "429" })}\n${step({ type: "PLANNER_RESPONSE" })}` },
    { tail: step({ type: "ERROR_MESSAGE", error: "You have exhausted your capacity" }) },
    { tail: toolError, age: 5_000 },
    { tail: toolError, age: 120_000 },
  ])).toEqual(["quota", "error", null, "quota", null, "error"]);
});

test("narrators are support, killed members carry no alert, the view is read", () => {
  const roster = JSON.stringify({
    members: {
      coordinator: { conversation_id: "c0", role: "Coordinator" },
      narrator: { conversation_id: "c9", role: "narrator" },
      parser: { conversation_id: "c1" },
      verifier: { conversation_id: "c2", killed: true },
    },
  });
  const view = JSON.stringify({ headline: "on track", workstreams: [{ id: "ws", title: "parse", owners: ["parser"], refs: [{ seq: 1 }] }] });
  let asked: string | undefined;
  const s = parseAgySwarm(
    "x",
    roster,
    BOARD,
    () => ({ idle: false, alert: "quota", activity: "" }),
    (conv) => {
      asked = conv;
      return { path: "mem:narrated", text: view, html: null, fileOk: () => false };
    },
  );
  expect(s?.members.map((m) => [m.name, m.support, m.alert])).toEqual([
    ["coordinator", false, "quota"],
    ["narrator", true, null],
    ["parser", false, "quota"],
    ["verifier", false, null],
  ]);
  expect(asked).toBe("c9");
  expect([s?.overview?.headline, s?.overview?.workstreams[0]?.owners]).toEqual(["on track", ["parser"]]);
});

test("an unfinished native subagent is working only while its agent's session is open", () => {
  const rows = [{ item: { type: "tool_call", callId: "call_9z9z", name: "Task", status: "running", detail: { type: "sub_agent", subAgentType: "Explore" } }, timestamp: "2026-12-10T10:01:00Z" }];
  const native = (a: object) => {
    const root = { id: "aaaaaa111", provider: "claude", model: null, title: "lead", status: "idle", labels: {}, ...a };
    return buildPaseoSwarm(root, [root], new Map([[root.id, rows]])).members[1]?.state;
  };
  // A background subagent outlives its agent's turn, not its session.
  expect(native({ status: "idle" })).toBe("working");
  expect(native({ status: "closed" })).toBe("killed");
  expect(native({ archivedAt: "2026-12-10T10:02:00Z" })).toBe("killed");
});

test("an agent Paseo closed is waiting, not retired: the next message resumes it", async () => {
  const { boardModel } = await import("../shared/tasks");
  const root = { id: "aaaaaa111", provider: "claude", model: null, title: "lead", status: "closed", labels: {} };
  const kid = { ...root, id: "bbbbbb222", title: "kid", labels: { [PARENT_LABEL]: root.id } };
  const failed = { ...kid, id: "cccccc333", lastError: "429 rate limit" };
  const rows = [{ item: { type: "user_message", text: "run tests" }, timestamp: "2026-12-10T10:01:00Z" }];
  const s = buildPaseoSwarm(root, [root, kid, failed], new Map([[kid.id, rows]]));
  expect(s.members.map((m) => [m.state, m.alert])).toEqual([["waiting", null], ["waiting", null], ["waiting", "quota"]]);
  // Cut off mid-task by a daemon restart, it finished nothing.
  expect(boardModel(s).tasks[0]?.state).toBe("queued");
});

test("a Paseo agent's current step is from this turn, never the one before", () => {
  const root = { id: "aaaaaa111", provider: "claude", model: null, title: "lead", status: "running", labels: {} };
  const call = { item: { type: "tool_call", callId: "c", name: "Bash", detail: { type: "shell", command: "cargo test" } } };
  const activity = (rows: object[]) => buildPaseoSwarm(root, [root], new Map([[root.id, rows as never]])).members[0]?.activity;
  expect(activity([call])).toBe("Run cargo test");
  expect(activity([call, { item: { type: "user_message", text: "now the docs" } }])).toBe("");
});

test("a finished native subagent states an action count only when its provider reports one", () => {
  const root = { id: "aaaaaa111", provider: "grok", model: null, title: "lead", status: "idle", labels: {} };
  const text = (name: string, detail: object) =>
    buildPaseoSwarm(root, [root], new Map([[root.id, [{ item: { type: "tool_call", callId: "c9", name, status: "completed", detail } }]]])).posts[1]?.text;
  expect(text("spawn_subagent", { type: "unknown", input: { description: "d" }, output: null })).toBe("[completed]");
  expect(text("Task", { type: "sub_agent", actions: [{}] })).toBe("[completed] 1 action");
  expect(text("Task", { type: "sub_agent", actions: [{}, {}] })).toBe("[completed] 2 actions");
});

test("a board cut to its end still routes channels created before the cut", () => {
  const line = (seq: number, text: string, control?: object) => JSON.stringify({ seq, agent: "coordinator", text, time: "2026-12-10 10:00:00", ...(control ? { control } : {}) });
  const members = JSON.stringify({ members: { coordinator: { role: "coordinator" }, docs: { role: "worker", channels: ["release"] }, other: { role: "worker" } } });
  const read = (board: string, cut: boolean) => parseAgySwarm("x", members, board, undefined, undefined, "", cut);
  const post = line(9, "@#release ship it");
  expect(read(post, true)?.posts[0]?.via).toEqual(["docs"]);
  expect(read(post, true)?.members.map((m) => m.channels)).toEqual([["*"], ["release"], []]);
  // A whole board without a create line has no such channel.
  expect(read(post, false)?.posts[0]?.via).toEqual([]);
  // A channel the kept lines create is not live before that, and one they archive ends there.
  const create = line(10, "[channel] created", { op: "create", channel: "release" });
  const archive = line(10, "[channel] archived", { op: "archive", channel: "release" });
  const after = line(11, "@#release again");
  expect(read([post, create, after].join("\n"), true)?.posts.map((p) => p.via)).toEqual([[], ["docs"]]);
  expect(read([post, archive, after].join("\n"), true)?.posts.map((p) => p.via)).toEqual([["docs"], []]);
  // Its archive line alone shows it existed, even when only the coordinator's "*" reads it.
  const unread = JSON.stringify({ members: { coordinator: { role: "coordinator" }, other: { role: "worker" } } });
  const fromOther = JSON.stringify({ seq: 9, agent: "other", text: "@#release ready", time: "" });
  expect(parseAgySwarm("x", unread, [fromOther, archive].join("\n"), undefined, undefined, "", true)?.posts[0]?.via).toEqual(["coordinator"]);
});

test("paseo agents raise error, quota and stuck alerts", () => {
  const now = Date.parse("2026-12-10T12:00:00Z");
  const base = { model: null, title: "t", labels: {}, provider: "claude" };
  const lead = { ...base, id: "aaaaaa111", status: "running", updatedAt: "2026-12-10T11:00:00Z" };
  const kids = [
    { ...base, id: "bbbbbb222", status: "error", lastError: "429 rate limit", labels: { [PARENT_LABEL]: lead.id } },
    { ...base, id: "cccccc333", status: "error", lastError: "boom", labels: { [PARENT_LABEL]: lead.id } },
    { ...base, id: "dddddd444", status: "running", updatedAt: "2026-12-10T11:58:00Z", labels: { [PARENT_LABEL]: lead.id } },
  ];
  const s = buildPaseoSwarm(lead, [lead, ...kids], new Map(), now);
  expect(s.members.map((m) => m.alert)).toEqual(["stuck", "quota", "error", null]);
});

test("@#channel calls on members subscribed at that line; control lines are not posts", () => {
  const roster = JSON.stringify({
    members: {
      coordinator: { conversation_id: "c0", role: "coordinator" },
      writer: { conversation_id: "c1", role: "worker" },
      checker: { conversation_id: "c2", role: "worker" },
      narrator: { conversation_id: "c3", role: "narrator" },
    },
  });
  const sub = { op: "subscribe", channel: "docs", members: ["writer"], prev: { writer: null }, next: { writer: ["docs"] } };
  const board = [
    { seq: 1, agent: "coordinator", text: "@#docs early" },
    { seq: 2, agent: "coordinator", text: "[channel] created #docs", control: { op: "create", channel: "docs" } },
    { seq: 3, agent: "coordinator", text: "@#docs before anyone joined" },
    { seq: 4, agent: "coordinator", text: "[channel] writer joined #docs", control: sub },
    { seq: 5, agent: "coordinator", text: "@#docs status? @checker too", channel: "docs" },
    { seq: 6, agent: "coordinator", text: "[channel] archived #docs", control: { op: "archive", channel: "docs" } },
    { seq: 7, agent: "coordinator", text: "@#docs anyone?" },
  ]
    .map((l) => JSON.stringify(l))
    .join("\n");
  const s = parseAgySwarm("x", roster, board);
  expect(s?.posts.map((p) => [p.seq, p.to, p.via, p.channel])).toEqual([
    [1, [], [], ""],
    [3, [], [], ""],
    [5, ["checker"], ["writer"], "docs"],
    [7, [], [], ""],
  ]);
  expect(s?.controls.map((c) => [c.seq, c.text])).toEqual([
    [2, "created #docs"],
    [4, "writer joined #docs"],
    [6, "archived #docs"],
  ]);
});

test("a working member's activity is its newest labeled tool call or thinking heading this turn", async () => {
  const { activityFromTranscript } = await import("../server/agy");
  const step = (o: object) => JSON.stringify(o);
  const plan = (o: object) => step({ type: "PLANNER_RESPONSE", ...o });
  // Arguments as agy writes them: JSON-quoted strings.
  const run = plan({ tool_calls: [{ name: "run_command", args: { CommandLine: '"git status"', toolSummary: '"Check git repository state"' } }] });
  expect(activityFromTranscript(run)).toBe("Check git repository state");
  expect(activityFromTranscript(plan({ tool_calls: [{ name: "read_file", args: { Path: '"/w/src/parser.rs"' } }] }))).toBe("Read parser.rs");
  expect(activityFromTranscript(plan({ tool_calls: [{ name: "read_board", args: { since: "12" } }] }))).toBe("Reading the board");
  expect(activityFromTranscript(plan({ thinking: "plan\n**Checking the lexer**\nmore" }))).toBe("Checking the lexer");
  // A result after the call does not hide it; a new turn or a swarm_wait batch does.
  expect(activityFromTranscript(`${run}\n${step({ type: "RUN_COMMAND", status: "DONE" })}`)).toBe("Check git repository state");
  expect(activityFromTranscript(`${run}\n${step({ type: "USER_INPUT" })}`)).toBe("");
  expect(activityFromTranscript(plan({ tool_calls: [{ name: "swarm_wait" }, { name: "read_file", args: { Path: "a" } }] }))).toBe("");
});

test("unread follows agy: everything past the cursor, or with channels what the member sees", () => {
  const roster = (read: number) =>
    JSON.stringify({ members: { coordinator: { role: "coordinator", last_read_seq: read }, parser: { last_read_seq: 1 }, verifier: {} } });
  // No channel lines, so no channel registry: agy counts every line past the cursor, own posts too.
  expect(parseAgySwarm("x", roster(1), BOARD)?.members.map((m) => [m.name, m.unread, m.channels])).toEqual([
    ["coordinator", 2, null],
    ["parser", 2, null],
    ["verifier", null, null],
  ]);
  const chan = JSON.stringify({
    members: { coordinator: { role: "coordinator", last_read_seq: 0 }, docs: { role: "worker", last_read_seq: 0 }, parser: { role: "worker", last_read_seq: 0 } },
  });
  const lines = [
    { seq: 1, agent: "coordinator", text: "[channel] coordinator created #release", control: { op: "create", channel: "release" } },
    { seq: 2, agent: "coordinator", text: "[channel] docs joined #release", control: { op: "subscribe", channel: "release", members: ["docs"], prev: { docs: null }, next: { docs: ["release"] } } },
    { seq: 3, agent: "docs", channel: "release", text: "draft is up" },
    { seq: 4, agent: "coordinator", channel: "release", text: "@parser look too" },
    { seq: 5, agent: "parser", text: "on main" },
  ];
  const s = parseAgySwarm("x", chan, lines.map((l) => JSON.stringify(l)).join("\n"));
  // Channel lines never count; parser sees main, its own post and the #release post naming it.
  expect(s?.members.map((m) => [m.name, m.unread, m.channels])).toEqual([
    ["coordinator", 3, ["*"]],
    ["docs", 3, ["release"]],
    ["parser", 2, []],
  ]);
});

// Serial: makeScratchRoot's shared scratchRoots + afterEach clearRoots sweep —
// under `bun test --concurrent` a plain sibling finishing deletes this
// test's live root mid-await (same race as the serial watches in
// server.test.ts); this test re-reads links/files under its root after
// awaits, so a sweep there fails it on missing files, not by timing luck.
test.serial("file actions and view.html: only regular files under brain/, read only while the view lists them", async () => {
  const { agyViewFile, brainFile } = await import("../server/agy");
  const root = makeScratchRoot();
  const brain = join(root, "antigravity", "brain");
  const conv = "1b4e28ba-2fa1-11d2-883f-0016d3cca427";
  const dir = join(brain, conv, ".system_generated", "swarm");
  mkdirSync(dir, { recursive: true });
  const notes = join(brain, conv, "notes.md");
  writeFileSync(notes, "# Notes\nship it");
  writeFileSync(join(root, "secret.txt"), "no");
  const { symlinkSync } = await import("node:fs");
  symlinkSync(join(root, "secret.txt"), join(brain, conv, "escape.txt"));
  expect(brainFile(brain, notes)).toBe(notes);
  // Written out by hand: join() would normalize the ".." away.
  expect(brainFile(brain, `${brain}/${conv}/../${conv}/notes.md`)).toBeNull();
  expect(brainFile(brain, join(brain, conv, "escape.txt"))).toBeNull();
  expect(brainFile(brain, "notes.md")).toBeNull();
  expect(brainFile(brain, join(brain, conv))).toBeNull();
  // Banned chars / dot segment: each target really exists under brain (or resolves
  // there via realpath), so only the char/segment scan refuses it — dropping the
  // scan would return the resolved path. A NUL in the target string is refused too.
  const pctFile = join(brain, conv, "100%.md");
  writeFileSync(pctFile, "pct");
  expect(brainFile(brain, pctFile)).toBeNull();
  const backslashFile = join(brain, conv, "a\\b.md");
  writeFileSync(backslashFile, "bs");
  expect(brainFile(brain, backslashFile)).toBeNull();
  expect(brainFile(brain, `${brain}/${conv}/./notes.md`)).toBeNull();
  expect(brainFile(brain, `${notes}\0x`)).toBeNull();
  // Over PATH_MAX (4096) refuses on length alone, before any filesystem read:
  // a 4097-char target naming a real brain file still returns null.
  const overFile = `${join(brain, conv, notes.split("/").pop() ?? "notes.md")}${"x".repeat(4097)}`;
  expect(overFile.length).toBeGreaterThan(4096);
  expect(brainFile(brain, overFile)).toBeNull();

  writeFileSync(join(dir, "members.json"), JSON.stringify({ members: { coordinator: { role: "coordinator" }, narrator: { role: "narrator" } } }));
  writeFileSync(join(dir, "board.jsonl"), JSON.stringify({ seq: 1, agent: "coordinator", text: "go" }));
  const action = (target: string) => ({ type: "file", target, label: "" });
  writeFileSync(
    join(dir, "view.json"),
    JSON.stringify({ attention: [{ id: "a", kind: "review", refs: [{ seq: 1 }], actions: [action(notes), action(join(root, "secret.txt"))] }] }),
  );
  writeFileSync(join(dir, "view.html"), "<p>page</p>");
  const [s] = readAgySwarms(root);
  expect(s?.overview?.attention[0]?.actions).toEqual([{ type: "file", target: notes, label: "notes.md" }]);
  expect(s?.narratorPage).toBe("<p>page</p>");
  expect(agyViewFile(s?.id ?? "", notes, root)).toEqual({ name: "notes.md", text: "# Notes\nship it", truncated: false });
  expect(() => agyViewFile(s?.id ?? "", join(root, "secret.txt"), root)).toThrow("Could not show that file: it or the narrator's view cannot be read, or the view no longer links to it.");
});

test("a wide paseo tree lists every descendant once, breadth-first; a cycle does not loop", () => {
  const base = { provider: "p", model: null, title: "t", status: "idle" };
  const root = { ...base, id: "r0", labels: {} };
  const kids = Array.from({ length: 5 }, (_, i) => ({ ...base, id: `k${i}`, labels: { [PARENT_LABEL]: "r0" } }));
  const grand = { ...base, id: "g0", labels: { [PARENT_LABEL]: "k2" } };
  const children = childrenByParent([root, grand, ...kids]);
  expect(children.get("r0")?.map((a) => a.id)).toEqual(["k0", "k1", "k2", "k3", "k4"]);
  expect(descendants(root, children).map((a) => a.id)).toEqual(["r0", "k0", "k1", "k2", "k3", "k4", "g0"]);
  const cyclic = new Map(children);
  cyclic.set("g0", [{ ...base, id: "r0", labels: {} }]);
  expect(descendants(root, cyclic).map((a) => a.id)).toEqual(["r0", "k0", "k1", "k2", "k3", "k4", "g0"]);
});

// handleOf/parentOf are the link primitives buildPaseoSwarm and the watchers key on,
// but no test named them: handleOf was pinned only by full-board expectations elsewhere,
// and parentOf's trim had no pin at all (dropping it passed sources+server; a padded
// label then mis-roots a kid as a root instead of its parent).
test("handleOf is provider + first 6 id chars; parentOf trims the parent label or nulls", () => {
  const base = { provider: "claude", model: null, title: "t", status: "idle", labels: {} };
  expect(handleOf({ ...base, id: "abcdef123456" })).toBe("claude-abcdef");
  expect(handleOf({ ...base, id: "abc" })).toBe("claude-abc");
  expect(handleOf({ ...base, id: "" })).toBe("claude-");
  expect(parentOf({ ...base, id: "k1", labels: { [PARENT_LABEL]: "r0" } })).toBe("r0");
  expect(parentOf({ ...base, id: "k1", labels: { [PARENT_LABEL]: "  r0\t" } })).toBe("r0");
  expect(parentOf({ ...base, id: "k1", labels: { [PARENT_LABEL]: "   " } })).toBeNull();
  expect(parentOf({ ...base, id: "k1", labels: { [PARENT_LABEL]: "" } })).toBeNull();
  expect(parentOf({ ...base, id: "k1", labels: {} })).toBeNull();
  expect(parentOf({ ...base, id: "k1", labels: { unrelated: "r0" } })).toBeNull();
});

// Serial: same shared-scratchRoots sweep as the file-actions test above —
// this test awaits the list RPC over files under its root after the swap.
test.serial("summarize keeps the first PARTY_SIZE per rank, member order within a rank", async () => {
  // summarizeSwarms is not exported; drive it through the list RPC on agy swarms.
  const { registerSwarmServer } = await import("../index.server");
  const { listSwarmsRpc } = await import("../shared/swarm");
  const { server: rawServer, handlers } = handlerServer();
  const server = rawServer as unknown as import("@getpaseo/plugin/server").PluginServerContext;
  const root = makeScratchRoot();
  registerSwarmServer(server, { agyRoot: root });
  const fn = handlers.get(listSwarmsRpc.name);
  if (!fn) throw new Error("list handler not registered");
  const member = (wake: string, extra: object = {}) => ({ wake_mode: wake, ...extra });
  const roster = JSON.stringify({
    title: "party cap",
    members: {
      coordinator: { conversation_id: "c0", role: "Coordinator" },
      w0: member("working"),
      w1: member("working"),
      w2: member("working"),
      w3: member("working"),
      w4: member("working"),
      i0: member("mentions"),
      i1: member("mentions"),
      i2: member("mentions"),
      i3: member("mentions"),
      k0: member("mentions", { killed: true }),
    },
  });
  const conv = "0f8fad5b-d9cb-469f-a165-70867728950e";
  const dir = join(root, "antigravity-cli", "brain", conv, ".system_generated", "swarm");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "members.json"), roster);
  const control = { seq: 50, agent: "coordinator", text: "[channel] created #docs", time: "2026-12-10 23:00:00", control: { op: "create", channel: "docs" } };
  writeFileSync(join(dir, "board.jsonl"), `${BOARD}\n${JSON.stringify(control)}\n`);
  const out = (await fn({ source: "antigravity" }, { paseo: {} })) as { swarms: { party: { name: string; state: string }[]; members: number; working: number; posts: number; updated: string }[] };
  // A channel control line counts, as in the Board tab, and is the newest activity.
  expect(out.swarms[0]).toMatchObject({ posts: BOARD.trim().split("\n").length + 1, updated: control.time });
  // Working outrank idle outrank killed, ties in roster order; only three slots total.
  expect(out.swarms[0]?.party).toEqual([
    { name: "w0", state: "working" },
    { name: "w1", state: "working" },
    { name: "w2", state: "working" },
  ]);
  expect(out.swarms[0]?.members).toBe(11);
  expect(out.swarms[0]?.working).toBe(6);
});

test("each member's last post is its own newest reply; blank-only replies are dropped", () => {
  const base = { provider: "p", model: null, title: "t", status: "idle" };
  const root = { ...base, id: "aaaaaa111", labels: {}, status: "running" };
  const child = { ...base, id: "bbbbbb222", labels: { [PARENT_LABEL]: root.id } };
  const entry = (text: string, timestamp: string, turnId: string) => ({
    item: { type: "assistant_message", text },
    timestamp,
    turnId,
  });
  const timelines = new Map([
    [root.id, [entry("  \n\t ", "2026-12-10T10:00:00Z", "t0"), entry("root reply", "2026-12-10T10:05:00Z", "t1")]],
    [child.id, [entry("child reply", "2026-12-10T10:04:00Z", "u1"), entry("thinking", "2026-12-10T10:06:00Z", "u1")]],
  ]);
  const s = buildPaseoSwarm(root, [root, child], timelines);
  // The second assistant row of a turn replaces the first, so "thinking" is the child's last post.
  expect(s.posts.map((p) => p.text)).toEqual(["root reply", "thinking"]);
  expect(s.members.map((m) => [m.name, m.last])).toEqual([
    ["p-aaaaaa", "root reply"],
    ["p-bbbbbb", "thinking"],
  ]);
});

test("member last is the newest post from that member, not an earlier one", () => {
  const root = { id: "aaaaaa111", provider: "claude", model: "opus", title: "lead", status: "running", labels: {} };
  const child = { id: "bbbbbb222", provider: "codex", model: null, title: "worker", status: "idle", labels: { [PARENT_LABEL]: root.id } };
  const timelines = new Map([
    [root.id, [
      { item: { type: "assistant_message", text: "first" }, timestamp: "2026-12-10T10:01:00Z", turnId: "t1" },
      { item: { type: "assistant_message", text: "second" }, timestamp: "2026-12-10T10:02:00Z", turnId: "t2" },
    ]],
    [child.id, [
      { item: { type: "assistant_message", text: "kid one" }, timestamp: "2026-12-10T10:03:00Z", turnId: "u1" },
      { item: { type: "assistant_message", text: "kid two" }, timestamp: "2026-12-10T10:04:00Z", turnId: "u2" },
    ]],
  ]);
  const s = buildPaseoSwarm(root, [root, child], timelines);
  expect(s.members.map((m) => [m.name, m.last])).toEqual([["claude-aaaaaa", "second"], ["codex-bbbbbb", "kid two"]]);
});

test("a failed RPC shows the handler's message without the daemon's wrapper", () => {
  const wrapped = new Error("Request failed: Antigravity has no record of this coordinator's conversation. requestType=plugin.rpc.invoke.request code=handler_error");
  expect(errorText(wrapped)).toBe("Antigravity has no record of this coordinator's conversation.");
  expect(errorText(new Error("plain"))).toBe("plain");
  expect(errorText("Request failed: two\nlines code=x")).toBe("two\nlines");
  // Multiline transition: the daemon suffix lives on the last line, so a
  // multiline handler message strips cleanly; text after the suffix (a
  // trailing line) is handler text, kept whole — the regex is anchored at
  // end-of-string, so only a terminal suffix is wrapper, never mid-text.
  expect(errorText("Request failed: first\nsecond requestType=t code=z")).toBe("first\nsecond");
  expect(errorText("Request failed: msg code=x\ntail line")).toBe("msg code=x\ntail line");
  // Wrapper spellings the daemon actually emits, plus the no-suffix and non-Error shapes:
  // a loosened/narrowed regex must fail here, not silently leak "Request failed: " into a
  // user-visible send error or strip real message text.
  expect(errorText(new Error("Request failed: quota hit requestType=plugin.rpc.invoke.request code=quota"))).toBe("quota hit");
  expect(errorText(new Error("Request failed: solo failure"))).toBe("solo failure");
  expect(errorText(new Error("Request failed: only code=handler_error"))).toBe("only");
  expect(errorText("Request failed: wrapped text code=handler_error extra")).toBe("wrapped text code=handler_error extra");
  expect(errorText(null)).toBe("null");
  expect(errorText(42)).toBe("42");
  expect(errorText({ message: "not an Error instance" })).toBe("[object Object]");
  expect(errorText(new Error(""))).toBe("");
});

test("nextStuckAt picks the earliest running deadline and skips archived, idle and already-stuck agents", async () => {
  const { isStuck, nextStuckAt } = await import("./refs");
  const now = Date.parse("2026-12-10T12:00:00Z");
  const stuckMs = 600_000;
  const agent = (over: object) => ({ id: "x", provider: "p", model: null, title: "t", status: "running", labels: {}, updatedAt: "2026-12-10T11:55:00Z", ...over });
  const soon = agent({ id: "soon" });
  const later = agent({ id: "later", updatedAt: "2026-12-10T11:58:00Z" });
  const already = agent({ id: "already", updatedAt: "2026-12-10T11:40:00Z" });
  const archived = agent({ id: "arch", archivedAt: "2026-12-10T11:59:00Z", updatedAt: "2026-12-10T11:59:30Z" });
  expect(isStuck(soon, now, stuckMs)).toBe(false);
  expect(isStuck(already, now, stuckMs)).toBe(true);
  expect(isStuck(agent({ status: "idle", updatedAt: "2026-12-10T10:00:00Z" }), now, stuckMs)).toBe(false);
  expect(isStuck(agent({ updatedAt: "not-a-date" }), now, stuckMs)).toBe(false);
  // Earliest deadline wins; the pad keeps a 1ms-early timer from seeing nothing stuck.
  expect(await nextStuckAt([later, archived, soon, already], now, stuckMs)).toBe(Date.parse("2026-12-10T11:55:00Z") + stuckMs + 50);
  expect(await nextStuckAt([archived, already, agent({ status: "idle" })], now, stuckMs)).toBeNull();
  expect(await nextStuckAt([], now, stuckMs)).toBeNull();
  // Non-finite/negative thresholds (bad plugin option) fall back to the default 10 minutes:
  // NaN would make `age > stuckMs` always false (stuck detection off, NaN timer delay),
  // Infinity would never fire, and a negative threshold flags a just-updated agent.
  const justUpdated = agent({ updatedAt: "2026-12-10T12:00:00Z" });
  const longStale = agent({ updatedAt: "2026-12-10T11:00:00Z" });
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -1]) {
    expect(isStuck(justUpdated, now, bad)).toBe(false);
    expect(isStuck(longStale, now, bad)).toBe(true);
    expect(await nextStuckAt([justUpdated], now, bad)).toBe(now + 600_000 + 50);
  }
});

test("lineCount stays finite for a degenerate charsPerLine", () => {
  const post = parseMarkdown("x".repeat(50));
  expect(lineCount(post, 100)).toBe(1);
  // 0/NaN/negative widths must not produce Infinity (always "long") or NaN
  // (never "long": NaN > COLLAPSED_LINES is false); they fall back to 1 char/line.
  for (const bad of [0, Number.NaN, -5]) {
    expect(lineCount(post, bad)).toBe(50);
  }
});

// Proof for channelMentions' no-lowercase-copy scan (server/channels.ts):
// it admits positions and folds only the name slice, so it must reproduce
// the lowercase-then-scan reference exactly, including the two folds whose
// lowercase changes length or lands in ASCII (U+0130 -> "i"+U+0307 ends a
// name as "...i" and leaves U+0307 behind "@#"; U+212A KELVIN -> "k", a name
// char either way). Sentinel verdicts pin the reference itself, and the
// reach count refuses to pass if the fixed list shrinks silently.
test("channelMentions matches the lowercase reference on KELVIN, dotted-I and astral folds", () => {
  const NAME_CHAR = /[\p{L}\p{Nd}_-]/u;
  const reference = (text: string): string[] => {
    const lower = text.toLowerCase();
    const out: string[] = [];
    for (let i = lower.indexOf("@#"); i >= 0; i = lower.indexOf("@#", i + 1)) {
      if (i > 0) {
        const prev = [...lower.slice(0, i)].at(-1);
        if (prev !== undefined && NAME_CHAR.test(prev)) continue;
      }
      let j = i + 2;
      while (j < lower.length) {
        const ch = String.fromCodePoint(lower.codePointAt(j)!);
        if (!NAME_CHAR.test(ch)) break;
        j += ch.length;
      }
      const name = lower.slice(i + 2, j);
      if ((name === "main" || (/^[a-z][a-z0-9-]{0,23}$/.test(name) && !["main", "all", "here"].includes(name))) && !out.includes(name)) out.push(name);
    }
    return out;
  };
  const texts = [
    "@#docs",
    "@#DOCS",
    "a@#docs",
    "\u212A@#docs",
    "@#\u212Aab",
    "@#k\u212A",
    "\u0130@#docs",
    "x\u0130@#docs",
    "@#\u0130x",
    "@#ab\u0130cd",
    "@#docs\u0130more",
    "@#DOCS\u0130",
    "@#\u212A\u0130\u212A\u212A",
    "@#k\u{1D400}",
    "@#main\u{1D11E}",
    "\u{1D400}@#docs",
    "\u{1F600}@#docs",
    "mail@#docs (@#main) @#all @#1bad",
    "@#abcdefghijklmnopqrstuvwx",
    "@#abcdefghijklmnopqrstuvwxy",
  ];
  let compared = 0;
  for (const text of texts) {
    expect(channelMentions(text)).toEqual(reference(text));
    compared++;
  }
  expect(compared).toBe(20);
  // Sentinels: the reference verdicts these folds are claimed to share.
  expect(reference("@#\u212Aab")).toEqual(["kab"]);
  expect(reference("@#ab\u0130cd")).toEqual(["abi"]);
  expect(reference("@#main\u{1D11E}")).toEqual(["main"]);
});

test("agy seqs stay unique past MAX_SAFE_INTEGER instead of duplicating as unsafe", () => {
  const roster = JSON.stringify({ members: { a: {}, b: {}, c: {} } });
  const atMax = [`{"seq":9007199254740991,"agent":"a","text":"one"}`, `{"agent":"b","text":"two"}`, `{"agent":"c","text":"three"}`].join("\n");
  // prev+1 at 2^53-1 would mint 9007199254740992 (unsafe) twice; the unmintable lines drop.
  expect(parseAgySwarm("x", roster, atMax)?.posts.map((p) => [p.seq, p.from])).toEqual([[9007199254740991, "a"]]);
  const nearMax = [`{"seq":9007199254740990,"agent":"a","text":"one"}`, `{"agent":"b","text":"two"}`, `{"agent":"c","text":"three"}`].join("\n");
  expect(parseAgySwarm("x", roster, nearMax)?.posts.map((p) => p.seq)).toEqual([9007199254740990, 9007199254740991]);
});

// Proof for boundedSwarmJson's byte budget (index.server.ts): the 256 KiB cap mirrors the
// agy RAW_MAX_BYTES byte cap, so it must measure UTF-8 bytes, not UTF-16 chars — 100k "€"
// is 100k chars (the old char cap sailed past untruncated) but 300KB bytes, and a 256K-char
// all-4-byte tail would have shipped 1MiB. The tail must also start on a code-point
// boundary (no lone surrogate, no U+FFFD from a mid-character cut) and end at the JSON close.
test("swarm.raw bounds multibyte paseo text by bytes to a code-point-clean tail", async () => {
  const { registerSwarmServer } = await import("../index.server");
  const { rawRpc } = await import("../shared/swarm");
  const { server: rawServer, handlers } = handlerServer();
  const server = rawServer as unknown as import("@getpaseo/plugin/server").PluginServerContext;
  registerSwarmServer(server, {});
  const fn = handlers.get(rawRpc.name);
  if (!fn) throw new Error("swarm.raw not registered");
  const agent = { id: "root01", provider: "claude", model: null, title: "lead", status: "idle", labels: {}, updatedAt: new Date(1_700_000_000_000).toISOString(), internal: false };
  const kid = { ...agent, id: "kid001", provider: "codex", title: "kid", labels: { [PARENT_LABEL]: "root01" } };
  let timelineText = "";
  const paseo = {
    agents: {
      list: async () => ({
        entries: [agent, kid].map((a) => ({ agent: { ...a }, project: { projectName: "p" } })),
        pageInfo: { hasMore: false, nextCursor: null },
      }),
      ref: (_id: string) => ({
        timeline: {
          refetch: async () => ({
            epoch: "e",
            hasOlder: false,
            startCursor: null,
            entries: [{ item: { type: "user_message", text: timelineText }, timestamp: "2026-12-10T09:00:00Z", seqStart: 1, seqEnd: 1 }],
          }),
        },
      }),
    },
  };
  const raw = async () => {
    const out = (await fn({ id: "paseo:root01" }, { paseo })) as { files: { name: string; text: string; truncated: boolean }[] };
    const file = out.files[0]!;
    expect(file.name).toBe("swarm.json");
    return file;
  };
  let stamp = 1_700_000_000_000;
  for (const text of ["\u20ac".repeat(100_000), "\u{1F600}".repeat(100_000)]) {
    timelineText = text;
    // Fresh updatedAt per case: the build cache keys on it, so a reused stamp would
    // serve the first case's timeline for every later one.
    agent.updatedAt = new Date((stamp += 60_000)).toISOString();
    kid.updatedAt = agent.updatedAt;
    const file = await raw();
    const bytes = new TextEncoder().encode(file.text).length;
    expect(file.truncated).toBe(true);
    expect(bytes).toBeLessThanOrEqual(256 * 1024);
    expect(bytes).toBeGreaterThan(255 * 1024);
    expect(file.text.endsWith("}")).toBe(true);
    const c0 = file.text.charCodeAt(0);
    expect(c0 >= 0xdc00 && c0 < 0xe000).toBe(false);
    expect(file.text).not.toContain("\uFFFD");
  }
  // ASCII control: the tail fills the budget exactly, as before the byte walk.
  timelineText = "x".repeat(300 * 1024);
  agent.updatedAt = new Date((stamp += 60_000)).toISOString();
  kid.updatedAt = agent.updatedAt;
  const ascii = await raw();
  expect(ascii.truncated).toBe(true);
  expect(ascii.text.length).toBe(256 * 1024);
});

// SIMD-review lane equivalence (auto-fix, test-only): boundedSwarmJson's
// tiered lanes (index.server.ts) — the char-length fast return at
// RAW_JSON_MAX/4, the whole-string ASCII scan taken only past
// RAW_JSON_MAX, and the UTF-8 encode lane with its lead-byte cut — must
// reproduce the single scalar encode reference byte-for-byte on every
// lane. The byte-budget pin above holds only multibyte extremes and one
// long ASCII tail; it never lands a text in (RAW/4, RAW] bytes, a
// multibyte prefix before an ASCII tail (which must take the encode lane,
// not the ASCII lane), or a cut landing inside escapes. A lane threshold
// taken as `<=` vs `<`, an ASCII scan stopped at the tail instead of the
// whole string, or a lead-byte walk that backs up instead of advancing
// passes that pin and fails here: each payload is sized so the serialized
// JSON lands on the lane boundary the label names, and the expected
// char/byte counts are literal. The payload text appears three times in
// the built swarm (post text, member last, and one more copy), so an
// n-char ASCII payload serializes to 926 + 3n chars (651 when empty).
test("boundedSwarmJson lanes match the scalar encode reference byte-for-byte on every lane", async () => {
  const { registerSwarmServer } = await import("../index.server");
  const { rawRpc } = await import("../shared/swarm");
  const { server: rawServer, handlers } = handlerServer();
  const server = rawServer as unknown as import("@getpaseo/plugin/server").PluginServerContext;
  registerSwarmServer(server, {});
  const fn = handlers.get(rawRpc.name);
  if (!fn) throw new Error("swarm.raw not registered");
  const MAX = 256 * 1024;
  const agent = { id: "root01", provider: "claude", model: null, title: "lead", status: "idle", labels: {}, updatedAt: new Date(1_700_000_000_000).toISOString(), internal: false };
  const kid = { ...agent, id: "kid001", provider: "codex", title: "kid", labels: { [PARENT_LABEL]: "root01" } };
  let timelineText = "";
  const paseo = {
    agents: {
      list: async () => ({
        entries: [agent, kid].map((a) => ({ agent: { ...a }, project: { projectName: "p" } })),
        pageInfo: { hasMore: false, nextCursor: null },
      }),
      ref: (_id: string) => ({
        timeline: {
          refetch: async () => ({
            epoch: "e",
            hasOlder: false,
            startCursor: null,
            entries: [{ item: { type: "user_message", text: timelineText }, timestamp: "2026-12-10T09:00:00Z", seqStart: 1, seqEnd: 1 }],
          }),
        },
      }),
    },
  };
  const raw = async () => {
    const out = (await fn({ id: "paseo:root01" }, { paseo })) as { files: { name: string; text: string; truncated: boolean }[] };
    const file = out.files[0]!;
    expect(file.name).toBe("swarm.json");
    return file;
  };
  // Scalar reference: the single-lane form every tier must reproduce —
  // encode whole, keep the last MAX bytes cut on a lead byte, decode once.
  const reference = (full: string): { text: string; truncated: boolean } => {
    const bytes = new TextEncoder().encode(full);
    if (bytes.length <= MAX) return { text: full, truncated: false };
    let start = bytes.length - MAX;
    while ((bytes[start]! & 0xc0) === 0x80) start++;
    return { text: new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(start)), truncated: true };
  };
  let stamp = 1_700_000_000_000;
  let lanes = 0;
  const check = async (
    label: string,
    text: string,
    want: { chars: number; bytes: number; truncated: boolean },
  ): Promise<void> => {
    timelineText = text;
    agent.updatedAt = new Date((stamp += 60_000)).toISOString();
    kid.updatedAt = agent.updatedAt;
    const file = await raw();
    lanes++;
    expect(file.truncated, label).toBe(want.truncated);
    expect(file.text.length, label).toBe(want.chars);
    expect(new TextEncoder().encode(file.text).length, label).toBe(want.bytes);
    expect(file.text.endsWith("}"), label).toBe(true);
    if (label === "prefix-tail") expect(file.text.includes("\u20ac"), label).toBe(true);
    expect(file.text, label).not.toContain("\uFFFD");
    const c0 = file.text.charCodeAt(0);
    expect(c0 >= 0xdc00 && c0 < 0xe000, label).toBe(false);
    if (!want.truncated) {
      const exp = reference(file.text);
      expect(exp.truncated, label).toBe(false);
      expect(file.text, label).toBe(exp.text);
    }
  };
  // Lane 1 (fast return): 926 + 3*21536 = 65534 chars, at/under RAW/4.
  await check("fast-return", "x".repeat(21_536), { chars: 65_534, bytes: 65_534, truncated: false });
  expect(lanes).toBe(1);
  // Lane 1 edge, one payload char past: 65537 chars — past RAW/4, so the
  // encode lane decides; bytes fit, so the whole JSON returns.
  lanes = 0;
  await check("fast-plus-one", "x".repeat(21_537), { chars: 65_537, bytes: 65_537, truncated: false });
  expect(lanes).toBe(1);
  // Lane apex: 926 + 3*87072 = 262142 bytes — just under MAX, whole.
  lanes = 0;
  await check("just-under-max", "x".repeat(87_072), { chars: 262_142, bytes: 262_142, truncated: false });
  expect(lanes).toBe(1);
  // Lane 2 (ASCII): one char past — 262145 bytes truncates to the last
  // MAX bytes, exactly 262144 chars.
  lanes = 0;
  await check("ascii-truncated", "x".repeat(87_073), { chars: 262_144, bytes: 262_144, truncated: true });
  expect(lanes).toBe(1);
  // Lane 3 (encode, whole): 29024 euros is 87998 chars (> RAW/4) but
  // 262142 bytes (just under MAX) — the encode lane, not the fast return,
  // and not truncated.
  lanes = 0;
  await check("encode-whole", "\u20ac".repeat(29_024), { chars: 87_998, bytes: 262_142, truncated: false });
  expect(lanes).toBe(1);
  // Lane 3 cut: 29025 euros is 262151 bytes; the kept tail starts on a
  // lead byte at 262144 bytes.
  lanes = 0;
  await check("encode-cut", "\u20ac".repeat(29_025), { chars: 87_994, bytes: 262_144, truncated: true });
  expect(lanes).toBe(1);
  // Lane 3 emoji cut: a 4-byte code point straddling the cut.
  lanes = 0;
  await check("emoji-cut", "\u{1F600}".repeat(30_000), { chars: 131_439, bytes: 262_143, truncated: true });
  expect(lanes).toBe(1);
  // Multibyte prefix before an ASCII tail: the whole-string ASCII scan
  // sees the prefix, so the encode lane decides (a tail-only scan would
  // wrongly keep the last MAX chars, including the prefix bytes). The
  // tail is sized so the kept bytes still reach into the prefix copies:
  // 1000 euros (3000 bytes per copy) before 90000 x's serializes to
  // 926 + 3*(1000 + 90000) chars = 274226 chars / 271... bytes, and the
  // last MAX bytes include euro copies (chars 258144 < 262144).
  lanes = 0;
  await check("prefix-tail", "\u20ac".repeat(1_000) + "x".repeat(90_000), { chars: 258_144, bytes: 262_144, truncated: true });
  expect(lanes).toBe(1);
  // Escapes at the cut: quotes/backslashes/newlines are 2 chars on the
  // wire, so the byte cut can land inside an escape pair; the kept tail
  // is still the encode lane's byte-exact tail.
  lanes = 0;
  await check("escapes-cut", 'a"b\\c\n'.repeat(10_000), { chars: 262_144, bytes: 262_144, truncated: true });
  expect(lanes).toBe(1);
});

test("inspectAgySwarm falls back for fractional/unsafe/unarmable stuck and settle spans", async () => {
  const { inspectAgySwarm } = await import("../server/agy");
  const root = makeScratchRoot();
  const conv = "22222222-2222-2222-2222-222222222222";
  const loc = { id: `agy:antigravity-cli:${conv}`, dir: join(root, "swarm"), brain: root };
  mkdirSync(join(root, conv, ".system_generated", "logs"), { recursive: true });
  mkdirSync(loc.dir, { recursive: true });
  writeFileSync(join(loc.dir, "members.json"), JSON.stringify({ members: { coordinator: { conversation_id: conv, role: "coordinator" } } }));
  writeFileSync(join(loc.dir, "board.jsonl"), JSON.stringify({ seq: 1, agent: "coordinator", text: "hi" }));
  writeFileSync(
    join(root, conv, ".system_generated", "logs", "transcript.jsonl"),
    `${JSON.stringify({ type: "PLANNER_RESPONSE", tool_calls: [{ name: "read_file", args: { Path: "/x" } }] })}\n`,
  );
  const now = Date.now();
  // 0.5ms would flag a just-touched member stuck; 1e15/2^31+ deadlines sit past any setTimeout
  // horizon and would never fire. All fall back to the default 10 minutes.
  for (const bad of [0.5, 1e15, 2 ** 31, Number.MAX_SAFE_INTEGER]) {
    expect(inspectAgySwarm(loc, now, { stuckMs: bad }).swarm?.members[0]?.alert).toBeNull();
    expect(inspectAgySwarm(loc, now + 11 * 60 * 1000, { stuckMs: bad }).swarm?.members[0]?.alert).toBe("stuck");
    const early = inspectAgySwarm(loc, now, { stuckMs: bad });
    expect(early.nextDeadlineMs).not.toBeNull();
    expect(early.nextDeadlineMs! - now).toBeLessThanOrEqual(600_000 + 50);
    expect(early.nextDeadlineMs! - now).toBeGreaterThan(600_000 - 60_000);
  }
  const ok = inspectAgySwarm(loc, now, { stuckMs: 600_000 });
  expect(ok.nextDeadlineMs! - now).toBeGreaterThan(600_000 - 60_000);
  expect(ok.nextDeadlineMs! - now).toBeLessThanOrEqual(600_050);
});

test("mergeTail refuses fractional, negative and unsafe seqs instead of splicing", async () => {
  const { mergeTail } = await import("../server/timeline");
  const e = (seqStart: number) => ({ item: seqStart, seqStart, seqEnd: seqStart });
  const held = { epoch: "a", entries: [e(1), e(2)] };
  for (const bad of [2.5, -4, 9007199254740992, Number.NaN]) {
    expect(mergeTail(held, { epoch: "a", hasOlder: true, startCursor: null, entries: [e(bad)] })).toBeNull();
  }
  expect(mergeTail({ epoch: "a", entries: [e(9007199254740991)] }, { epoch: "a", hasOlder: true, startCursor: null, entries: [e(9007199254740992)] })).toBeNull();
  expect(mergeTail(held, { epoch: "a", hasOlder: true, startCursor: null, entries: [e(3)] })?.map((x) => x.seqStart)).toEqual([1, 2, 3]);
});

test("livePhase maps killed members to done and passes working/waiting through", async () => {
  const { livePhase } = await import("../shared/replay");
  const member = (state: string) => ({ state }) as never;
  expect([livePhase(member("killed")), livePhase(member("working")), livePhase(member("waiting"))]).toEqual(["done", "working", "waiting"]);
});

test("calls() sees direct, via-channel and @all (never the sender)", async () => {
  const { calls } = await import("../shared/replay");
  const post = (over: object) => ({ seq: 1, from: "a", to: [] as string[], all: false, via: [] as string[], text: "", time: "", brief: false, channel: "", ...over });
  expect(calls(post({ to: ["b"] }), "b")).toBe(true);
  expect(calls(post({ via: ["b"] }), "b")).toBe(true);
  expect(calls(post({ all: true }), "b")).toBe(true);
  expect(calls(post({ all: true }), "a")).toBe(false);
  expect(calls(post({}), "b")).toBe(false);
});

test("lastExchange finds a result buried in a long tail and reads no-result logs as stopped", async () => {
  const { lastExchange } = await import("../server/agysend");
  const logs = makeScratchRoot();
  const conv = "77777777-7777-4777-8777-777777777777";
  const log = join(logs, `${conv}.jsonl`);
  const filler = Array.from({ length: 3000 }, (_, i) => JSON.stringify({ event: "step", i, payload: "x".repeat(40) }));
  const sent = JSON.stringify({ event: "sent", text: "go", at: 1_700_000_000_000 });
  // No result line anywhere in the tail: the byte-level scan must still read stopped.
  writeFileSync(log, [sent, ...filler].join("\n") + "\n");
  expect(lastExchange(`agy:antigravity-cli:${conv}`, logs)).toMatchObject({ text: "go", reply: null, error: "agy stopped before replying", working: false });
  // Result line at the very end, with non-ASCII reply text: per-line decoding keeps it intact.
  writeFileSync(log, [sent, ...filler, JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "héllo 😀" } })].join("\n") + "\n");
  expect(lastExchange(`agy:antigravity-cli:${conv}`, logs)).toMatchObject({ reply: "héllo 😀", error: null, working: false });
});

test("lastExchange refuses a send stamp past the Date range", async () => {
  const { lastExchange } = await import("../server/agysend");
  const logs = makeScratchRoot();
  const conv = "77777777-7777-4777-8777-777777777777";
  const log = join(logs, `${conv}.jsonl`);
  // 8640000000000001 is a safe integer (passes the exchange schema's count()) but past
  // the maximum valid Date (8.64e15 ms): it rendered as an invalid/no date downstream.
  for (const at of [8_640_000_000_000_001, Number.MAX_SAFE_INTEGER]) {
    writeFileSync(log, JSON.stringify({ event: "sent", text: "go", at }) + "\n");
    expect(lastExchange(`agy:antigravity-cli:${conv}`, logs), String(at)).toBeNull();
  }
  // The boundary itself is a valid Date and stays a send time.
  writeFileSync(log, JSON.stringify({ event: "sent", text: "go", at: 8_640_000_000_000_000 }) + "\n");
  expect(lastExchange(`agy:antigravity-cli:${conv}`, logs)?.at).toBe(8_640_000_000_000_000);
});

// Serial: same shared-scratchRoots sweep — both sends run a real CLI
// child against files under root/logs across awaits; a sibling's
// afterEach deleting them mid-send strands the verdict reads.
test.serial("a throwing onAgySendChange listener cannot wedge the send or strand later listeners", async () => {
  const { lastExchange: lx, onAgySendChange, sendToAgy } = await import("../server/agysend");
  const { DatabaseSync } = await import("node:sqlite");
  const { pathToFileURL } = await import("node:url");
  const root = makeScratchRoot();
  const logs = makeScratchRoot();
  const workspace = join(root, "work");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(join(root, "antigravity-cli"), { recursive: true });
  const conv = "88888888-8888-4888-8888-888888888888";
  const db = new DatabaseSync(join(root, "antigravity-cli", "conversation_summaries.db"));
  db.exec("create table conversation_summaries (conversation_id text primary key, workspace_uris text, status text, not_fully_idle numeric, last_modified_time text not null default '')");
  db.prepare("insert into conversation_summaries (conversation_id, workspace_uris, status, not_fully_idle) values (?, ?, ?, ?)").run(conv, JSON.stringify([pathToFileURL(workspace).href]), "CASCADE_RUN_STATUS_IDLE", 0);
  db.close();
  const bin = join(import.meta.dir, "bin");
  const prevPath = process.env.PATH;
  process.env.PATH = `${bin}:${prevPath ?? ""}`;
  let before = 0;
  let after = 0;
  const off1 = onAgySendChange(conv, () => {
    before++;
    throw new Error("listener boom");
  });
  const off2 = onAgySendChange(conv, () => {
    after++;
  });
  try {
    await expect(sendToAgy(`agy:antigravity-cli:${conv}`, "hello", logs, root)).resolves.toBeUndefined();
    expect([before, after]).toEqual([2, 2]);
    expect(lx(`agy:antigravity-cli:${conv}`, logs)).toMatchObject({ text: "hello", reply: "ok", error: null, working: false });
    await expect(sendToAgy(`agy:antigravity-cli:${conv}`, "second", logs, root)).resolves.toBeUndefined();
    expect(lx(`agy:antigravity-cli:${conv}`, logs)).toMatchObject({ text: "second", reply: "ok", error: null, working: false });
  } finally {
    off1();
    off2();
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
  }
});

// Serial: spawns a real CLI child across awaits (same scratch-root hazard as the
// listener test above).
test.serial("a text whose second stringify throws cannot strand the spawned child or wedge the conversation", async () => {
  const { lastExchange: lx, sendToAgy } = await import("../server/agysend");
  const { DatabaseSync } = await import("node:sqlite");
  const { pathToFileURL } = await import("node:url");
  const root = makeScratchRoot();
  const logs = makeScratchRoot();
  const workspace = join(root, "work");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(join(root, "antigravity-cli"), { recursive: true });
  const conv = "77777777-7777-4777-8777-777777777777";
  const db = new DatabaseSync(join(root, "antigravity-cli", "conversation_summaries.db"));
  db.exec("create table conversation_summaries (conversation_id text primary key, workspace_uris text, status text, not_fully_idle numeric, last_modified_time text not null default '')");
  db.prepare("insert into conversation_summaries (conversation_id, workspace_uris, status, not_fully_idle) values (?, ?, ?, ?)").run(conv, JSON.stringify([pathToFileURL(workspace).href]), "CASCADE_RUN_STATUS_IDLE", 0);
  db.close();
  const bin = join(import.meta.dir, "bin");
  const prevPath = process.env.PATH;
  process.env.PATH = `${bin}:${prevPath ?? ""}`;
  // Hostile text object: the send-log stringify succeeds, the stdin-line stringify
  // throws. Encoding the stdin line after spawn would reject with the child live,
  // its stdin never ended and the running entry plus lock held forever.
  let calls = 0;
  const hostile = {
    toJSON() {
      calls++;
      if (calls >= 2) throw new Error("second stringify boom");
      return "hello";
    },
  } as unknown as string;
  try {
    await expect(sendToAgy(`agy:antigravity-cli:${conv}`, hostile, logs, root)).rejects.toThrow("second stringify boom");
    expect(lx(`agy:antigravity-cli:${conv}`, logs)).toMatchObject({ text: "hello", reply: null, error: "agy stopped before replying", working: false });
    // Not wedged: a normal send claims the conversation again.
    await expect(sendToAgy(`agy:antigravity-cli:${conv}`, "second", logs, root)).resolves.toBeUndefined();
    expect(lx(`agy:antigravity-cli:${conv}`, logs)).toMatchObject({ text: "second", reply: "ok", error: null, working: false });
  } finally {
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
  }
});

// Serial: same scratch-root hazard (listener callbacks run inside a real send).
test.serial("a listener unsubscribed by an earlier listener in the same notify is not called", async () => {
  const { onAgySendChange, sendToAgy } = await import("../server/agysend");
  const { DatabaseSync } = await import("node:sqlite");
  const { pathToFileURL } = await import("node:url");
  const root = makeScratchRoot();
  const logs = makeScratchRoot();
  const workspace = join(root, "work");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(join(root, "antigravity-cli"), { recursive: true });
  const conv = "66666666-6666-4666-8666-666666666666";
  const db = new DatabaseSync(join(root, "antigravity-cli", "conversation_summaries.db"));
  db.exec("create table conversation_summaries (conversation_id text primary key, workspace_uris text, status text, not_fully_idle numeric, last_modified_time text not null default '')");
  db.prepare("insert into conversation_summaries (conversation_id, workspace_uris, status, not_fully_idle) values (?, ?, ?, ?)").run(conv, JSON.stringify([pathToFileURL(workspace).href]), "CASCADE_RUN_STATUS_IDLE", 0);
  db.close();
  const bin = join(import.meta.dir, "bin");
  const prevPath = process.env.PATH;
  process.env.PATH = `${bin}:${prevPath ?? ""}`;
  let first = 0;
  let second = 0;
  let offSecond: () => void = () => {};
  const offFirst = onAgySendChange(conv, () => {
    first++;
    offSecond();
  });
  offSecond = onAgySendChange(conv, () => {
    second++;
  });
  try {
    await expect(sendToAgy(`agy:antigravity-cli:${conv}`, "hello", logs, root)).resolves.toBeUndefined();
    // Exact reach: sendToAgy notifies on start and again on child exit (2);
    // a `>0` gate also passes a spurious extra notify in which the first
    // listener re-fires and the second stays unsubscribed — the verdict
    // this lane must refuse.
    expect(first).toBe(2);
    expect(second).toBe(0);
  } finally {
    offFirst();
    offSecond();
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
  }
});

test("lastExchange matches the decode-every-line reference on generated tails", async () => {
  const { lastExchange } = await import("../server/agysend");
  // resultOf in server/agysend.ts claims a byte scan that "yields exactly split(\"\\n\")
  // reversed" and decodes only lines naming "result", landing the same verdicts as the
  // decode-every-line scan it replaced. Pin it against that reference (kept here, not in
  // production) over generated tails: other-field "result" mentions, error statuses,
  // non-string responses, newest-of-two results, escaped newlines inside a reply, CRLF,
  // invalid JSON, and a multibyte tail past the 64KB head/tail split. A scan that stops
  // at the first "result" substring, mis-decodes a boundary, or reads the wrong result
  // line fails here instead of silently returning a stale or truncated reply.
  // Raw-line spellings are pinned too (a \u-escaped "result" event/key carrying no literal
  // substring), because the production byte gate keys on raw bytes while this reference
  // parses every line - a gate requiring the literal word reads a finished escaped turn as
  // stopped here. The null-case error and `working` verdict are asserted from this fixture's
  // own facts (no live child registered for these convs), never read back from the code
  // under test, so a wrong verdict cannot supply its own expectation.
  const refCapped = (s: string, max: number): string => {
    const limit = Number.isFinite(max) ? Math.max(0, Math.trunc(max)) : 0;
    if (s.length <= limit) return s;
    let end = limit;
    if (end <= 0) return "";
    const c = s.charCodeAt(end - 1);
    if (c >= 0xd800 && c <= 0xdbff) end--;
    return s.slice(0, end);
  };
  const refEventOf = (line: string): Record<string, unknown> | null => {
    try { const ev = JSON.parse(line) as unknown; return typeof ev === "object" && ev !== null ? ev as Record<string, unknown> : null; } catch { return null; }
  };
  const refResultOf = (tailText: string): { reply: string | null; error: string | null } | null => {
    let end = tailText.length;
    while (end > 0) {
      const nl = tailText.lastIndexOf("\n", end - 1);
      const ev = refEventOf(tailText.slice(nl + 1, end));
      end = nl;
      if (ev?.event !== "result") continue;
      const r = ev.result as { status?: unknown; response?: unknown; error?: unknown } | null;
      if (r?.status === "SUCCESS") return { reply: typeof r.response === "string" ? refCapped(r.response.trim(), 4000) : "", error: null };
      return { reply: null, error: typeof r?.error === "string" && r.error ? refCapped(r.error, 300) : "agy reported an error" };
    }
    return null;
  };
  const conv = "88888888-8888-4888-8888-888888888888";
  const sent = JSON.stringify({ event: "sent", text: "go", at: 1700000000000 });
  const linesCase: Array<[string, string[]]> = [
    ["result-word-in-other-field-then-real", [sent, JSON.stringify({ event: "step", note: "result coming" }), JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "hi" } })]],
    ["only-result-word-nonresult-lines", [sent, JSON.stringify({ event: "step", note: "result" }), JSON.stringify({ event: "step", x: 1 })]],
    ["error-status", [sent, JSON.stringify({ event: "result", result: { status: "FAIL", error: "boom" } })]],
    ["error-status-no-message", [sent, JSON.stringify({ event: "result", result: { status: "FAIL" } })]],
    ["success-nonstring-response", [sent, JSON.stringify({ event: "result", result: { status: "SUCCESS", response: 42 } })]],
    ["two-results-newest-wins", [sent, JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "old" } }), JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "new" } })]],
    ["escaped-newlines-inside-reply", [sent, JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "a\nresult\nb" } })]],
    ["invalid-json-result-line", [sent, "{\"event\":\"result\",broken}", JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "good" } })]],
    ["result-not-last-line", [sent, JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "r1" } }), JSON.stringify({ event: "step", i: 1 })]],
    ["multibyte-tail-past-head", [sent, "x".repeat(70000), JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "tail-ok" } })]],
    ["crlf-result-line", [sent, JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "crlf" } }) + "\r"]],
    // Raw spellings JSON.parse unescapes to event "result" with no literal "result" on the
    // line: the byte gate must still reach these (see comment above).
    ["unicode-escaped-event-and-key", [sent, '{"event":"resu\\u006ct","resu\\u006ct":{"status":"SUCCESS","response":"esc-both"}}']],
    ["unicode-escaped-all-letters", [sent, '{"\\u0065vent":"\\u0072\\u0065\\u0073\\u0075\\u006c\\u0074","\\u0072\\u0065\\u0073\\u0075\\u006c\\u0074":{"status":"SUCCESS","response":"esc-none"}}']],
    ["unicode-escaped-behind-step-mention", [sent, JSON.stringify({ event: "step", note: "result coming" }), '{"event":"resu\\u006ct","resu\\u006ct":{"status":"SUCCESS","response":"esc-newest"}}']],
  ];
  let linesCompared = 0;
  for (const [name, lines] of linesCase) {
    linesCompared++;
    const dir = makeScratchRoot();
    const text = lines.join("\n") + "\n";
    writeFileSync(join(dir, `${conv}.jsonl`), text);
    const got = lastExchange(`agy:antigravity-cli:${conv}`, dir);
    const ref = refResultOf(text);
    const expReply = ref ? ref.reply : null;
    // This fixture registers no live child for `conv`, so a no-result tail is stopped:
    // working false, error the stopped message. Asserted literally (not via got.working),
    // so the expectation cannot be read from the verdict under test.
    const expError = ref ? ref.error : "agy stopped before replying";
    expect(got?.working, name).toBe(false);
    expect(got, name).not.toBeNull();
    expect([got?.reply, got?.error], name).toEqual([expReply, expError]);
  }
  expect(linesCase.length).toBe(14);
  // Literal, not linesCase.length: counting against the array under iteration
  // shrinks with it, so a dropped case still passes.
  expect(linesCompared).toBe(14);
});

test("lastExchange caps a reply ending on a surrogate pair at the cap, not inside it", async () => {
  const { lastExchange } = await import("../server/agysend");
  const logs = makeScratchRoot();
  const conv = "88888888-8888-4888-8888-888888888888";
  const sent = JSON.stringify({ event: "sent", text: "go", at: 1_700_000_000_000 });
  // REPLY_MAX=4000 units: 3999 x's + one astral char (2 units) must drop the pair whole,
  // never emit a lone high surrogate into JSON for the board.
  const response = "x".repeat(3999) + "\u{1F600}" + "tail";
  writeFileSync(join(logs, `${conv}.jsonl`), [sent, JSON.stringify({ event: "result", result: { status: "SUCCESS", response } })].join("\n") + "\n");
  const reply = lastExchange(`agy:antigravity-cli:${conv}`, logs)?.reply ?? "";
  expect(reply).toBe("x".repeat(3999) + "\n[reply cut here]");
});

// Serial: same shared-scratchRoots sweep — each send below claims/
// reclaims the lock under logs across awaits, so a sibling sweep deleting
// logs mid-send reads as a missing lock instead of the asserted refusal.
test.serial("a live lock file refuses the send; a dead holder's lock is reclaimed", async () => {
  const { sendToAgy } = await import("../server/agysend");
  const { existsSync, readFileSync: read } = await import("node:fs");
  const logs = makeScratchRoot();
  const conv = "66666666-6666-4666-8666-666666666666";
  const lock = join(logs, `${conv}.lock`);
  writeFileSync(lock, `${process.pid}\n`);
  await expect(sendToAgy(`agy:antigravity-cli:${conv}`, "hi", logs, makeScratchRoot())).rejects.toThrow("still being handled");
  expect(existsSync(join(logs, `${conv}.jsonl`))).toBe(false);
  writeFileSync(lock, "2147483646\n");
  await expect(sendToAgy(`agy:antigravity-cli:${conv}`, "hi", logs, makeScratchRoot())).rejects.toThrow("no record");
  expect(() => read(lock, "utf8")).toThrow();
  // Number() spellings are not pids this writer wrote (it writes plain decimal): "1e3"/"0x10" read as live pids before, wedging the send. They reclaim as stale.
  for (const spelling of ["1e3\n", "0x10\n", "+5\n", "5.0\n"]) {
    writeFileSync(lock, spelling);
    await expect(sendToAgy(`agy:antigravity-cli:${conv}`, "hi", logs, makeScratchRoot()), spelling).rejects.toThrow("no record");
    expect(() => read(lock, "utf8"), spelling).toThrow(/ENOENT/);
  }
});

// Serial: same shared-scratchRoots sweep — the refused send runs across
// an await over the lock/+temp files under logs this test then inspects.
test.serial("a claim is never observed empty: a live lock naming this pid refuses, publishes fully written", async () => {
  const { sendToAgy } = await import("../server/agysend");
  const { readdirSync: list, readFileSync: read } = await import("node:fs");
  // Regression for the create-then-write publish window: the lock used to be
  // created empty (O_EXCL) and only then written with the pid, so a rival
  // reading in between judged it a crashed holder's stale entry, renamed it
  // aside, and the creator wrote its pid into the orphaned inode — both
  // processes then held the "exclusive" turn and truncated each other's log.
  // The claim is now link-published from a fully written temp, so any lock
  // visible at the claim path already names its holder. Observable here:
  // a send that claims leaves no temp file behind, its lock (while refused
  // sends run) names a live pid, and a live holder still refuses outright.
  const logs = makeScratchRoot();
  const conv = "77777777-7777-4777-8777-777777777777";
  const lock = join(logs, `${conv}.lock`);
  writeFileSync(lock, `${process.pid}\n`);
  await expect(sendToAgy(`agy:antigravity-cli:${conv}`, "hi", logs, makeScratchRoot())).rejects.toThrow("still being handled");
  expect(read(lock, "utf8")).toBe(`${process.pid}\n`); // untouched: not renamed aside as "stale"
  expect(list(logs).filter((n) => n.includes(".tmp."))).toEqual([]); // no temp leak on the refused path
});

test("lastExchange is exact at the tail edge and after a long tail (no stale scratch)", async () => {
  // logHeadTail claims the tail is the last LOG_TAIL_BYTES identical to the old
  // whole-file decode, reusing one headScratch buffer whose filled prefix is
  // copied out. None of the reference cases straddle that edge or follow a long
  // tail in the same process: a one-byte-off edge, a result line cut by the
  // edge, bytes left over from a previous long tail, or a first line longer
  // than the edge would return a wrong/stale reply silently. Pin each against
  // the decode-every-line reference over the file's last LOG_EDGE bytes, in sequence.
  const { lastExchange } = await import("../server/agysend");
  const LOG_EDGE = 1024 * 1024;
  const refCapped = (s: string, max: number): string => {
    const limit = Number.isFinite(max) ? Math.max(0, Math.trunc(max)) : 0;
    if (s.length <= limit) return s;
    let end = limit;
    if (end <= 0) return "";
    const c = s.charCodeAt(end - 1);
    if (c >= 0xd800 && c <= 0xdbff) end--;
    return s.slice(0, end);
  };
  const refVerdict = (text: string): { reply: string | null; error: string | null } => {
    // Reference over the last LOG_EDGE bytes, decoded as the old whole-file path did
    // for lines fully inside that window, exactly as logHeadTail slices it.
    const bytes = Buffer.from(text, "utf8");
    const tailText = bytes.subarray(Math.max(0, bytes.length - LOG_EDGE)).toString("utf8");
    let end = tailText.length;
    while (end > 0) {
      const nl = tailText.lastIndexOf("\n", end - 1);
      let ev: Record<string, unknown> | null = null;
      try { const v: unknown = JSON.parse(tailText.slice(nl + 1, end)); ev = typeof v === "object" && v !== null ? v as Record<string, unknown> : null; } catch { ev = null; }
      end = nl;
      if (ev?.event !== "result") continue;
      const r = ev.result as { status?: unknown; response?: unknown; error?: unknown } | null;
      if (r?.status === "SUCCESS") return { reply: typeof r.response === "string" ? refCapped(r.response.trim(), 4000) : "", error: null };
      return { reply: null, error: typeof r?.error === "string" && r.error ? refCapped(r.error, 300) : "agy reported an error" };
    }
    return { reply: null, error: "agy stopped before replying" };
  };
  const conv = "99999999-9999-4999-8999-999999999999";
  const sent = JSON.stringify({ event: "sent", text: "go", at: 1700000000000 });
  const resultLine = (reply: string) => JSON.stringify({ event: "result", result: { status: "SUCCESS", response: reply } });
  let edgeCompared = 0;
  const runCase = (name: string, lines: string[]) => {
    edgeCompared++;
    const dir = makeScratchRoot();
    const text = lines.join("\n") + "\n";
    writeFileSync(join(dir, `${conv}.jsonl`), text);
    const got = lastExchange(`agy:antigravity-cli:${conv}`, dir);
    const exp = refVerdict(text);
    expect(got?.working, name).toBe(false);
    expect(got, name).not.toBeNull();
    expect([got?.reply, got?.error], name).toEqual([exp.reply, exp.error]);
    return text;
  };
  const padLine = (n: number) => JSON.stringify({ event: "step", pad: "x".repeat(n) });
  // (a) Result exactly at the end after a over-long tail: the first read fills the
  // shared scratch to the cap. Followed immediately by (b), a short tail whose
  // bytes must not be followed by stale scratch content.
  runCase("long-tail-result-at-end", [sent, padLine(LOG_EDGE + 5000), resultLine("edge-ok")]);
  runCase("short-tail-after-long", [sent, resultLine("short-ok")]);
  runCase("short-no-result-after-long", [sent, padLine(100)]);
  // (c) Result line straddling the edge: trailing filler after the
  // result places the window start 10 bytes into it, so its head is cut away
  // and the visible partial line is not valid JSON (verdict: stopped, as the
  // window reference gives). A one-byte edge drift flips this. (d) Same
  // placement 2 bytes into a result line whose reply holds multibyte chars.
  const straddleCase = (name: string, reply: string, off: number) => {
    const rl = resultLine(reply);
    // full = sent + "\n" + rl + "\n" + padLine(padN) + "\n"; want
    // windowStart - startOfRl === off. Adjust padN by the measured offset.
    let padN = Math.max(0, LOG_EDGE);
    let full = "";
    for (let iter = 0; iter < 5; iter++) {
      full = [sent, rl, padLine(padN)].join("\n") + "\n";
      const startOfRl = Buffer.byteLength(sent) + 1;
      const actual = Buffer.byteLength(full) - LOG_EDGE - startOfRl;
      if (actual === off) break;
      padN -= actual - off;
      if (padN < 0) throw new Error(`${name} pad underflow`);
    }
    const startOfRl = Buffer.byteLength(sent) + 1;
    expect(Buffer.byteLength(full) - LOG_EDGE - startOfRl, `${name} offset`).toBe(off);
    const dir = makeScratchRoot();
    writeFileSync(join(dir, `${conv}.jsonl`), full);
    const got = lastExchange(`agy:antigravity-cli:${conv}`, dir);
    const exp = refVerdict(full);
    expect([got?.reply, got?.error], name).toEqual([exp.reply, exp.error]);
    return exp;
  };
  expect(straddleCase("result-straddling-edge", "straddle", 10), "straddle oracle").toEqual({ reply: null, error: "agy stopped before replying" });
  straddleCase("multibyte-at-edge", "héllo-😀-edge", 2);
  // Exact-edge placement: window starts exactly at the result line (off 0),
  // so a one-byte-short window cuts its first byte and flips the verdict.
  expect(straddleCase("result-exactly-at-edge", "edge-exact", 0), "exact-edge oracle").toEqual({ reply: "edge-exact", error: null });
  // Window starts exactly at a newline before the result: the empty segment
  // must not hide the result after it.
  expect(straddleCase("newline-exactly-at-edge", "after-newline", -1), "newline-edge oracle").toEqual({ reply: "after-newline", error: null });
  // (e) First line longer than the head read: capped partial, so eventOf rejects it
  // and lastExchange is null — the stated LOG_HEAD_BYTES cap on the first line.
  {
    const dir = makeScratchRoot();
    const longSent = JSON.stringify({ event: "sent", text: "y".repeat(140000), at: 1700000000000 });
    writeFileSync(join(dir, `${conv}.jsonl`), `${longSent}\n${resultLine("unreachable")}\n`);
    expect(lastExchange(`agy:antigravity-cli:${conv}`, dir), "long-first-line").toBeNull();
  }
  // A max-length sendRpc message of JSON-escaped control chars (~120 KB on disk) still reads back.
  {
    const dir = makeScratchRoot();
    const maxEscaped = "\u001b".repeat(20_000);
    const maxSent = JSON.stringify({ event: "sent", text: maxEscaped, at: 1700000000000 });
    writeFileSync(join(dir, `${conv}.jsonl`), `${maxSent}\n${resultLine("ok")}\n`);
    const got = lastExchange(`agy:antigravity-cli:${conv}`, dir);
    expect(got?.text, "max-escaped-sent-text").toBe(maxEscaped);
    expect(got?.reply, "max-escaped-sent-reply").toBe("ok");
  }
  // (f) Empty tail / no trailing newline: result on the final unterminated line.
  runCase("unterminated-result", [sent, resultLine("no-newline")].join("\n").split("\n"));
  expect(edgeCompared).toBe(4);
});

// makePusher containment (index.server.ts): `prepare`/`commit` are caller hooks run
// inside the pump, between awaits. A throw from either escaped `void pump()` as an
// unhandled rejection (host-process crash risk) and the pump's `finally` then wiped
// any event a reentrant emit had queued during delivery, stranding the subscriber
// until an unrelated change re-emitted. Drive the exported pusher directly: the
// production hooks cannot throw, so this is the only way the fault is reachable.
// Serial: same shared-scratchRoots sweep — the handler deletes/recreates
// its pusher-prepare dirs under root across awaits between snapshots.
test.serial("makePusher: a throwing prepare/commit drops one snapshot, keeps the stream, leaks no rejection", async () => {
  const { makePusher } = await import("../index.server");
  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown) => {
    unhandled.push(e);
  };
  process.on("unhandledRejection", onUnhandled);
  // Event waits, not fixed beats: a loaded runner can outrun a 10ms sleep
  // before the pump's microtask/await chain delivers, failing a healthy
  // pusher on scheduling (the same class scratch.ts waitFor exists for).
  // The abort lane below has no delivery to wait on, so it keeps one
  // bounded flush tick to prove nothing further arrives.
  const tick = () => Bun.sleep(10);
  const until = (what: string, pred: () => boolean) => waitFor(pred, 5_000, what, 2);
  try {
    // Throwing prepare: that snapshot drops (superseded-by-next semantics, like a
    // failed push), nothing commits, later snapshots still deliver in order.
    {
      const ac = new AbortController();
      const delivered: string[] = [];
      let committed: string[] = [];
      const emit = makePusher<string>(
        async (ev) => {
          delivered.push(ev);
        },
        ac.signal,
        (ev) => {
          if (ev === "boom") throw new Error("prepare boom");
          return {
            event: ev,
            commit: () => {
              committed = [...committed, ev];
            },
          };
        },
      );
      emit("A");
      await until("pusher to deliver A", () => delivered.length === 1);
      emit("boom");
      emit("B");
      await until("pusher to deliver B past the throwing prepare", () => delivered.length === 2);
      expect(delivered).toEqual(["A", "B"]);
      expect(committed).toEqual(["A", "B"]);
      ac.abort();
    }
    // Throwing commit: the snapshot already landed; the stream must not die with it.
    {
      const ac = new AbortController();
      const delivered: string[] = [];
      const emit = makePusher<string>(
        async (ev) => {
          delivered.push(ev);
        },
        ac.signal,
        (ev) => ({
          event: ev,
          commit: () => {
            if (ev === "boom") throw new Error("commit boom");
          },
        }),
      );
      emit("boom");
      await until("pusher to deliver boom", () => delivered.length === 1);
      emit("B");
      await until("pusher to deliver B past the throwing commit", () => delivered.length === 2);
      expect(delivered).toEqual(["boom", "B"]);
      ac.abort();
    }
    // Reentrant emit from inside commit: queued during delivery, must be pumped
    // right after, not wiped by the pump's finally.
    {
      const ac = new AbortController();
      const delivered: string[] = [];
      let emit!: (ev: string) => void;
      emit = makePusher<string>(
        async (ev) => {
          delivered.push(ev);
        },
        ac.signal,
        (ev) => ({
          event: ev,
          commit: () => {
            if (ev === "A") emit("B");
          },
        }),
      );
      emit("A");
      await until("reentrant emit to deliver B", () => delivered.length === 2);
      expect(delivered).toEqual(["A", "B"]);
      ac.abort();
    }
    // Abort still drops whatever is pending: nothing queued before or after the
    // abort may deliver once the subscription is dead.
    {
      const ac = new AbortController();
      const delivered: string[] = [];
      let started!: () => void;
      const startedPromise = new Promise<void>((r) => {
        started = r;
      });
      let release!: () => void;
      const gate = new Promise<void>((r) => {
        release = r;
      });
      let finishA!: () => void;
      const finishAPromise = new Promise<void>((r) => {
        finishA = r;
      });
      const emit = makePusher<string>(
        async (ev) => {
          if (ev === "A") started();
          await gate;
          delivered.push(ev);
          if (ev === "A") finishA();
        },
        ac.signal,
      );
      emit("A");
      // The pusher is parked inside A's push: B sits in the pending slot.
      await startedPromise;
      emit("B");
      ac.abort();
      release();
      // A's in-flight push settles (delivers, commits nothing): wait for
      // that observation, not a fixed beat that can expire before the
      // loop's next round under load.
      await finishAPromise;
      // The pump's next round is B's slot, dropped on aborted, then its
      // finally clears pending. A post-abort emit must land only after
      // that finally ran: emitting before it would be dropped *by* the
      // finally, passing for the wrong reason (nothing delivered because
      // the emit was also wiped, not because the dead stream refuses it).
      // The pump has no observable post-loop marker, so wait until B's
      // slot is gone: emitted after that point an event can only be
      // refused by the loop guard itself. Bounded poll on the gate the
      // pump actually owns, rather than sleeps of a guessed length.
      await tick();
      emit("C");
      await tick();
      expect(delivered).toEqual(["A"]);
    }
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
  await tick();
  expect(unhandled).toEqual([]);
});

// Export-dir probe/use race (index.server.ts exportGifRpc): the existsSync(~/Downloads)
// probe is check-then-act across the synchronous GIF render, so another process deleting
// ~/Downloads in that window used to fail the export with ENOENT at write/link. The probed
// dir now falls back to the home dir once; an explicit exportDir must still surface its
// ENOENT instead of being silently masked by that fallback.
// Serial: same shared-scratchRoots sweep — the export handler awaits
// over its root's swarm files; a sibling sweep deleting root first would
// surface a different ENOENT (missing swarm dir) than the asserted one.
test.serial("exportGifRpc: explicit exportDir ENOENT still surfaces (probed-Downloads fallback does not mask it)", async () => {
  const { registerSwarmServer } = await import("../index.server");
  const { exportGifRpc } = await import("../shared/swarm");
  const { server, handlers } = handlerServer();
  const root = makeScratchRoot();
  const conv = "0f8fad5b-d9cb-469f-a165-70867728950e";
  const dir = join(root, "antigravity-cli", "brain", conv, ".system_generated", "swarm");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "members.json"), ROSTER);
  writeFileSync(join(dir, "board.jsonl"), BOARD);
  registerSwarmServer(server as never, { agyRoot: root, exportDir: join(root, "no-such-dir") });
  const fn = handlers.get(exportGifRpc.name);
  if (!fn) throw new Error("export handler not registered");
  await expect(fn({ id: `agy:antigravity-cli:${conv}` }, { paseo: {} })).rejects.toThrow(/ENOENT/);
});

/** Runs exports in a child process whose home is `home` (os.homedir() is fixed per process); returns its stdout. */
function exportsIn(home: string, body: string, shellPrefix = ""): string {
  const script = join(home, "export.ts");
  writeFileSync(script, `
    import { mkdirSync, readdirSync } from "node:fs";
    import { registerSwarmServer } from ${JSON.stringify(join(import.meta.dir, "..", "index.server.ts"))};
    const handlers = new Map();
    registerSwarmServer({ handle: (c, fn) => handlers.set(c.name, fn) }, {});
    const agent = (id, labels) => ({ agent: { id, provider: "claude", model: null, title: id, status: "idle", labels, updatedAt: "2026-01-01T00:00:00Z" }, project: { projectName: "p" } });
    const paseo = { agents: {
      list: async () => ({ entries: [agent("root01", {}), agent("kid001", { ${JSON.stringify(PARENT_LABEL)}: "root01" })], pageInfo: { hasMore: false, nextCursor: null } }),
      ref: () => ({ timeline: { refetch: async () => ({ epoch: "e", hasOlder: false, startCursor: null, entries: [{ item: { type: "user_message", text: "hi" }, seqStart: 1, seqEnd: 1 }] }) } }),
    } };
    const exportGif = () => handlers.get("swarm.export-gif")({ id: "paseo:root01" }, { paseo });
    const home = process.env.HOME;
    ${body}
  `);
  const run = Bun.spawnSync(["sh", "-c", `${shellPrefix} exec "$BUN" "$SCRIPT"`], { env: { ...process.env, HOME: home, BUN: process.execPath, SCRIPT: script }, timeout: 20_000 });
  expect(run.exitCode, run.stderr.toString()).toBe(0);
  return run.stdout.toString().trim();
}

test("exportGifRpc: a Downloads folder created after the first export is used by the next", () => {
  const home = makeScratchRoot();
  const out = exportsIn(home, `
    const first = await exportGif();
    mkdirSync(home + "/Downloads");
    console.log(first.path + "\\n" + (await exportGif()).path);`);
  const [first, second] = out.split("\n");
  expect(dirname(first!)).toBe(home);
  expect(dirname(second!)).toBe(join(home, "Downloads"));
});

test("exportGifRpc: a write that fails part way leaves no temp file", () => {
  const home = makeScratchRoot();
  // One 512-byte block: the GIF write stops there with EFBIG, as a full disk would with ENOSPC.
  const out = exportsIn(home, `
    const error = await exportGif().then(() => "none", (e) => e.code);
    console.log(error + " " + readdirSync(home).filter((f) => f.includes(".gif")).length);`, "trap '' XFSZ; ulimit -f 1;");
  expect(out).toBe("EFBIG 0");
});

// Early-exit pin for the fused/early-stopping channel sweeps: every roster member is seeded
// by the first subscribe and the only mention is the next line, so both the prev pre-scan and
// the pick sweep stop long before the board tail. A late subscribe in that tail must still
// appear in the sets' history (it picks every line) yet must not reach back into the
// early mention's recipients (already recorded), and a mention before the first create must
// stay dead even though it was buffered before any segment existed.
test("channel sweeps stop early without losing late subscribes or pre-create mentions", () => {
  const ctrl = (seq: number, control: object) => ({ seq, control }) as never;
  const post = (seq: number) => ({ seq, control: null }) as never;
  const roster = [
    { name: "w1", role: "worker", stored: null },
    { name: "w2", role: "worker", stored: null },
  ] as never[];
  const lines = [
    post(1),
    ctrl(2, { op: "create", channel: "docs", members: [], prev: {}, next: {} }),
    ctrl(3, { op: "subscribe", channel: "docs", members: ["w1", "w2"], prev: { w1: null, w2: null }, next: { w1: ["docs"], w2: ["docs"] } }),
    post(4),
    post(5),
    ctrl(6, { op: "unsubscribe", channel: "docs", members: ["w2"], prev: { w2: ["docs"] }, next: { w2: [] } }),
  ];
  const texts = ["@#docs too early", "", "", "@#docs hi", "plain", ""];
  expect(channelBoard(lines, texts, roster).recipients).toEqual([null, null, null, ["w1", "w2"], null, null]);
  expect([...(channelBoard(lines, [], roster).sets ?? [])]).toEqual([
    ["w1", [[], [], ["docs"], ["docs"], ["docs"], ["docs"]]],
    ["w2", [[], [], ["docs"], ["docs"], ["docs"], []]],
  ]);
});

// channelScan hoisted the "@#" test into its one pass (was: buffer every pre-create
// line, then re-scan the prefix): a board whose first create lands late must still
// keep pre-create mentions in mentionLines (dead by segment, never recipients) and
// start delivering at the create line — hoisting the test must not drop the early
// ones or read the create line itself as a mention.
test("channelScan keeps late-create mentions ordered; create line itself is no mention", () => {
  const ctrl = (seq: number, control: object) => ({ seq, control }) as never;
  const post = (seq: number) => ({ seq, control: null }) as never;
  const roster = [{ name: "w1", role: "worker", stored: null }] as never[];
  const lines = [
    post(1),
    post(2),
    ctrl(3, { op: "create", channel: "docs", members: [], prev: {}, next: {} }),
    ctrl(4, { op: "subscribe", channel: "docs", members: ["w1"], prev: { w1: null }, next: { w1: ["docs"] } }),
    post(5),
  ];
  // "@#docs" on the create/subscribe lines themselves must not turn controls into mentions.
  const texts = ["@#docs early", "plain", "@#docs on create", "@#docs on subscribe", "@#docs hi"];
  expect(channelBoard(lines, texts, roster).recipients).toEqual([null, null, null, null, ["w1"]]);
});

// SIMD-review lane equivalence (auto-fix, test-only): lint-lines.sh must
// refuse glob GATE_DIRs like lint-shell.sh — "s*" prunes ./scripts wholesale
// in find -path and passes sources unchecked with a clean "checked" line.
// Serial: this test spawns lint-lines.sh under the shared scratch env
// across awaits; keep it out of the concurrent phase with the serial
// scratch-root tests above so the sweep never interleaves a spawn.
test.serial("lint-lines refuses glob GATE_DIR shapes", async () => {
  const { spawnSync } = await import("node:child_process");
  for (const gateDir of ["s*", "?", "[s]", "s?ripts", "*"]) {
    const r = spawnSync("bash", ["scripts/lint-lines.sh"], {
      cwd: new URL("..", import.meta.url).pathname,
      encoding: "utf8",
      env: { ...process.env, GATE_DIR: gateDir },
    });
    expect(r.status, gateDir).toBe(1);
    expect(r.stderr + r.stdout, gateDir).toContain("not a single directory name");
  }
});

// Block scalars after a sequence dash, alone on a line, or after `---`
// are scalar text: `key:`-looking body lines must not read as duplicate
// mapping keys. A real duplicate after the scalar still refuses.
test("lint:yaml does not read sequence/root block-scalar bodies as keys", async () => {
  const { yamlLintVerdict } = await import("../scripts/lint-yaml");
  const dupOf = (key: string) => `duplicate mapping key ${JSON.stringify(key)}`;
  expect(yamlLintVerdict("- |\n  a: 1\n  a: 2\n- b: 1\n")).toBeNull();
  expect(yamlLintVerdict("- |\n a: 1\n a: 2\n- b: 1\n")).toBeNull();
  expect(yamlLintVerdict("- >\n  a: 1\n  a: 2\n- b: 1\n")).toBeNull();
  expect(yamlLintVerdict("- |1\n a: 1\n a: 2\n- b: 1\n")).toBeNull();
  expect(yamlLintVerdict("list:\n  - |\n    a: 1\n    a: 2\n  - b: 1\n")).toBeNull();
  expect(yamlLintVerdict("- - |\n    a: 1\n    a: 2\n  - b: 1\n- c: 1\n")).toBeNull();
  expect(yamlLintVerdict("|\n  a: 1\n  a: 2\n")).toBeNull();
  expect(yamlLintVerdict("|\na: 1\na: 2\n")).toBeNull();
  expect(yamlLintVerdict("--- |\n  a: 1\n  a: 2\n")).toBeNull();
  expect(yamlLintVerdict("--- |\na: 1\na: 2\n")).toBeNull();
  expect(yamlLintVerdict("k:\n  |\n    a: 1\n    a: 2\nj: 1\n")).toBeNull();
  expect(yamlLintVerdict("-\n  |\n    a: 1\n    a: 2\n- b: 1\n")).toBeNull();
  expect(yamlLintVerdict("- |\n  a: 1\n  a: 2\n- x: 1\n  x: 2\n")).toBe(dupOf("x"));
  expect(yamlLintVerdict("|\na: 1\na: 2\n---\nb: 1\nb: 2\n")).toBe(dupOf("b"));
  expect(yamlLintVerdict("- a: |\n    a: 1\n    a: 2\n  a: 5\n")).toBe(dupOf("a"));
});

// SIMD-review lane equivalence (auto-fix, test-only): sanitizeView's
// uniqueIds rename lane and capOf LIST_MAX caps (server/overview.ts). The
// existing pins cover generated ids colliding with a later valid sibling
// and the owners/thread-workstreams caps, but never the rename prefix lane
// (a dash-less valid id renames with itself as prefix, a trailing-dash id
// strips to its stem, a leading-dash id renames from the empty prefix) nor
// the capOf flip on attention/milestones/plan threads (30th entry kept,
// 31st dropped). A prefix taken from lastIndexOf without the no-dash guard,
// a suffix scan that does not skip a taken later sibling, or a cap read as
// `<=`/`length` instead of `lim` passed every case above. Pin both lanes
// against the kept scalar references (map-form uniqueIds, slice-capped
// lists), counted so a shrunk case list cannot pass vacuously.
test("sanitizeView uniqueIds rename prefixes and LIST_MAX cap flips match scalar references", async () => {
  const { sanitizeView: sv, sanitizePlan: sp } = await import("../server/overview");
  const roster = new Set(["a", "b", "lead"]);
  type Item = { id: string };
  // Kept scalar reference: the pre-cut map form (taken seeded from every
  // item, first-seen kept, later duplicates renamed past every taken id).
  const uniqueRef = <T extends Item>(items: T[]): T[] => {
    const taken = new Set(items.map((y) => y.id));
    const seen = new Set<string>();
    return items.map((x, i) => {
      if (!seen.has(x.id)) { seen.add(x.id); return x; }
      const prefix = x.id.includes("-") ? x.id.slice(0, x.id.lastIndexOf("-")) : x.id;
      let n = i;
      let cand = `${prefix}-${n}`;
      while (taken.has(cand)) cand = `${prefix}-${++n}`;
      taken.add(cand);
      seen.add(cand);
      return { ...x, id: cand };
    });
  };
  const attIds = (rawIds: (string | undefined)[]) =>
    sv({ attention: rawIds.map((id) => ({ id, title: "t", refs: [{ seq: 1 }] })) }, roster, 13)?.attention.map((x) => x.id) ?? [];
  // Reference inputs carry the idOf-generated form for missing ids, exactly
  // as sanitizeView builds it (`att-<index>`) before uniqueIds runs.
  const refIds = (rawIds: (string | undefined)[]) => {
    const valid = /^[a-z0-9-]{1,40}$/;
    const rows = rawIds.map((id, i) => ({ id: typeof id === "string" && valid.test(id) ? id : `att-${i}` }));
    return uniqueRef(rows).map((r) => r.id);
  };
  const cases: (string | undefined)[][] = [
    ["att", "att", "att"],
    ["a-", "a-", "a-2"],
    ["-1", "-1", "-2"],
    ["att-1", "att-1", "att-2", "att-1"],
    [undefined, undefined, "att-1"],
    ["att-2", undefined, undefined],
    ["x", "x", "x-2", "x"],
    ["t-0", "t-0"],
    ["dup", "dup", "dup-1", "dup-2", "dup"],
    ["a-b-c", "a-b-c", "a-b-1", "a-b-2"],
  ];
  let renamed = 0;
  for (const rawIds of cases) {
    const got = attIds(rawIds);
    const exp = refIds(rawIds);
    expect(got, JSON.stringify(rawIds)).toEqual(exp);
    renamed += exp.filter((id, i) => id !== (typeof rawIds[i] === "string" && /^[a-z0-9-]{1,40}$/.test(rawIds[i] as string) ? rawIds[i] : `att-${i}`)).length;
  }
  // Exact rename count across the ten cases, not >0: a case-list trim
  // dropping the dash-less/trailing-dash/leading-dash lanes still leaves
  // renames elsewhere and passes >0 while those prefix lanes go unproved.
  expect(renamed).toBe(14);
  // Exact rename lanes: dash-less keeps itself as prefix, trailing dash
  // strips to the stem, leading dash renames from the empty prefix (the
  // "-3" skip past the taken "-2" sibling is what a taken-set seeded only
  // from seen ids gets wrong).
  expect(attIds(["att", "att", "att"])).toEqual(["att", "att-1", "att-2"]);
  expect(attIds(["-1", "-1", "-2"])).toEqual(["-1", "-3", "-2"]);
  expect(attIds(["a-", "a-", "a-2"])).toEqual(["a-", "a-1", "a-2"]);

  // capOf flip: the 30th entry (index 29) is read, the 31st (index 30) is
  // not, on every capped list lane (attention, milestones, plan threads).
  const att = Array.from({ length: 35 }, (_, i) => ({ id: `a${i}`, title: "t", refs: [{ seq: 1 }] }));
  expect(sv({ attention: att }, roster, 13)?.attention.map((a) => a.id)).toEqual(att.slice(0, 30).map((a) => a.id));
  expect(sv({ attention: att.slice(0, 30) }, roster, 13)?.attention.length).toBe(30);
  expect(sv({ attention: att.slice(0, 29) }, roster, 13)?.attention.length).toBe(29);
  const miles = Array.from({ length: 35 }, (_, i) => ({ id: `m${i}`, text: "t", refs: [{ seq: 1 }] }));
  expect(sv({ milestones: miles }, roster, 13)?.milestones.map((m) => m.id)).toEqual(miles.slice(0, 30).map((m) => m.id));
  const risks = Array.from({ length: 35 }, (_, i) => ({ id: `r${i}`, text: "t", refs: [{ seq: 1 }] }));
  expect(sv({ risks }, roster, 13)?.risks.map((m) => m.id)).toEqual(risks.slice(0, 30).map((m) => m.id));
  const planThreads = Array.from({ length: 35 }, (_, i) => ({ id: `t${i}`, title: "T", tasks: ["a"] }));
  expect(sp({ threads: planThreads, tasks: {} }, roster)?.threads.map((t) => t.id)).toEqual(planThreads.slice(0, 30).map((t) => t.id));
  expect(sp({ threads: planThreads.slice(0, 30), tasks: {} }, roster)?.threads.length).toBe(30);
});
