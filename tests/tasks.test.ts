import { expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { inspectAgySwarm, parseAgySwarm } from "../server/agy";
import { boardModel, briefTitle } from "../shared/tasks";
import { scratchRoot } from "./scratch";

// Brief texts from a real agy swarm ("tiny date CLI"); expected titles are what agy 1.5.25's own Members tab shows.
const CHECKER = '@checker You are the reviewer; never edit files. Review README.md (from docs-writer, channel "docs").';
const WRITER = '@code-writer You own date.sh in the workspace root (only that file). Write it in under 10 lines.';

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

test("alert helpers read only the newest step; a torn newest line is skipped", async () => {
  const { alertFromTranscript, idleFromTranscript } = await import("../server/agy");
  const step = (o: object) => JSON.stringify(o);
  const toolError = step({ type: "RUN_COMMAND", status: "ERROR", error: "exit 1" });
  expect(alertFromTranscript(toolError, 120_000)).toBe("error");
  expect(alertFromTranscript(`${toolError}\n{"type":"RUN_COMMAND"`, 120_000)).toBe("error");
  expect(alertFromTranscript(`[${step({ type: "ERROR_MESSAGE", error: "429" })}]`)).toBeNull();
  expect(alertFromTranscript(`${step({ type: "ERROR_MESSAGE", error: "429" })}\n${step({ type: "PLANNER_RESPONSE", tool_calls: [] })}`)).toBeNull();
  const wait = step({ type: "PLANNER_RESPONSE", tool_calls: [{ name: "swarm_wait" }] });
  expect(idleFromTranscript(`${step({ type: "GENERIC", status: "DONE" })}\n${wait}`)).toBe(false);
});
