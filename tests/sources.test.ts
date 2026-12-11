import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mentionsOf, parseAgySwarm, readAgySwarms } from "../server/agy";
import { PARENT_LABEL, buildPaseoSwarm } from "../server/paseo";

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

test("mentions need a word start and a name end", () => {
  const names = ["parser", "parser-2", "verifier"];
  expect(mentionsOf("ping @parser, and me@verifier", names, "x")).toEqual(["parser"]);
  expect(mentionsOf("@parser-2 only", names, "x")).toEqual(["parser-2"]);
  expect(mentionsOf("@ALL go", names, "parser")).toEqual(["parser-2", "verifier"]);
});

test("agy board and roster become posts and members", () => {
  const s = parseAgySwarm("agy:antigravity:c0", ROSTER, `${BOARD}\n{"seq":4,"agent":"par`);
  expect(s?.title).toBe("parser rewrite");
  expect(s?.coordinator).toBe("coordinator");
  expect(s?.workspace).toBe("Antigravity");
  expect(s?.posts.map((p) => [p.seq, p.from, p.to, p.brief, p.channel])).toEqual([
    [1, "coordinator", ["parser"], true, ""],
    [2, "parser", ["coordinator", "verifier"], false, ""],
    [3, "coordinator", ["parser", "verifier"], false, "release"],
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

test("reads swarm dirs from every ~/.gemini product", () => {
  const root = mkdtempSync(join(import.meta.dir, "../.scratch/gemini-"));
  const conv = "0f8fad5b-d9cb-469f-a165-70867728950e";
  const dir = join(root, "antigravity-cli", "brain", conv, ".system_generated", "swarm");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "members.json"), ROSTER);
  writeFileSync(join(dir, "board.jsonl"), BOARD);
  mkdirSync(join(root, "antigravity", "brain", "not-a-uuid"), { recursive: true });
  const swarms = readAgySwarms(root);
  expect(swarms.map((s) => [s.id, s.posts.length])).toEqual([[`agy:antigravity-cli:${conv}`, 3]]);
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
          item: { type: "tool_call", callId: "call_9z9z", name: "Task", status: "completed", detail: { type: "sub_agent", subAgentType: "Explore", description: "find bug" } },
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

test("finds remote brain/v1 swarms and reads members' transcripts", () => {
  const root = mkdtempSync(join(import.meta.dir, "../.scratch/gemini-"));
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
});
