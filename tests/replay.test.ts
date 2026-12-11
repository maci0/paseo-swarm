import { expect, test } from "bun:test";
import { allCounts, appearanceOrder, edgesOf, phaseAt } from "../shared/replay";

const post = (seq: number, from: string, to: string[], text = "", all = false) => ({ seq, from, to, all, via: [], text, time: "", brief: false, channel: "" });
const posts = [
  post(1, "coord", ["a", "b"], "go"),
  post(2, "a", ["coord"], "[done] shipped"),
  post(3, "b", ["coord"], "question?"),
  post(4, "coord", ["b"], "answer"),
];

test("phase follows the replay prefix", () => {
  expect(phaseAt("a", posts.slice(0, 1))).toBe("working");
  expect(phaseAt("a", posts)).toBe("done");
  expect(phaseAt("b", posts.slice(0, 3))).toBe("waiting");
  expect(phaseAt("b", posts)).toBe("working");
  expect(phaseAt("zed", posts)).toBeNull();
  expect(phaseAt("a", [])).toBeNull();
});

test("edges count posts per direction and flag the newest", () => {
  expect(edgesOf(posts)).toEqual([
    { from: "coord", to: "a", count: 1, viaAll: false, fresh: false },
    { from: "coord", to: "b", count: 2, viaAll: false, fresh: true },
    { from: "a", to: "coord", count: 1, viaAll: false, fresh: false },
    { from: "b", to: "coord", count: 1, viaAll: false, fresh: false },
  ]);
  expect(edgesOf([])).toEqual([]);
});

test("@all calls on everyone, draws edges only when expanded, and counts per sender", () => {
  const ps = [post(1, "coord", ["a"], "@a @all go", true), post(2, "a", ["coord"], "@coord [done] ok")];
  expect(phaseAt("b", ps.slice(0, 1))).toBe("working");
  expect(edgesOf(ps).map((e) => `${e.from}>${e.to}`)).toEqual(["coord>a", "a>coord"]);
  expect(edgesOf(ps.slice(0, 1), true, ["coord", "a", "b"])).toEqual([
    { from: "coord", to: "a", count: 1, viaAll: false, fresh: true },
    { from: "coord", to: "b", count: 1, viaAll: true, fresh: true },
  ]);
  expect([...allCounts(ps)]).toEqual([["coord", 1]]);
  // An @all to someone already named on another post adds to that edge instead of overlapping it.
  expect(edgesOf([post(1, "coord", ["b"]), post(2, "coord", [], "", true)], true, ["coord", "a", "b"])).toEqual([
    { from: "coord", to: "b", count: 2, viaAll: false, fresh: true },
    { from: "coord", to: "a", count: 1, viaAll: true, fresh: true },
  ]);
  // A [done] tag after leading mentions still counts, as agy reads it.
  expect(phaseAt("a", ps)).toBe("done");
});

test("appearance order starts at the coordinator", () => {
  expect(appearanceOrder("coord", posts)).toEqual(["coord", "a", "b"]);
  expect(appearanceOrder("coord", [])).toEqual(["coord"]);
});

test("real-time gaps scale by speed and clamp", async () => {
  const { stepDelay } = await import("../shared/replay");
  expect(stepDelay("2026-12-10 10:00:00", "2026-12-10 10:00:04", 2)).toBe(2000);
  expect(stepDelay("2026-12-10T10:00:00Z", "2026-12-11T10:00:00Z", 1)).toBe(10_000);
  expect(stepDelay("2026-12-10 10:00:00", "2026-12-10 10:00:00", 1)).toBe(50);
  expect(stepDelay(undefined, "garbage", 1)).toBe(50);
});

test("cast: coordinator commands, roles pick classes, the rest hash stably", async () => {
  const { CHARACTERS, characterFor } = await import("../shared/cast");
  expect(characterFor("lead", "lead")).toBe("commander");
  expect(characterFor("v35b-verifier", "lead")).toBe("knight");
  expect(characterFor("sr-synth-explore", "lead")).toBe("ranger");
  expect(characterFor("d-lint", "lead")).toBe("knight");
  expect(characterFor("web-fetch-jJSB", "lead")).toBe("ranger");
  const a = characterFor("general-purpose-8ZEr", "lead");
  expect(characterFor("general-purpose-8ZEr", "lead")).toBe(a);
  expect(CHARACTERS).toContain(a as (typeof CHARACTERS)[number]);
  expect(characterFor("", "lead")).toBeDefined();
});

test("native subagents: sparse or stale row never erases a completed row", async () => {
  const { nativeSubagents } = await import("../server/native");
  const row = (status: string, ts: string, log = "", actions: object[] = [{}]) => ({
    item: { type: "tool_call", callId: "a", name: "Task", status, detail: { type: "sub_agent", subAgentType: "Explore", description: "find x", log, actions } },
    timestamp: ts,
  });
  const done = row("completed", "2026-12-11T10:00:02Z", "done");
  const sparse = { item: { type: "tool_call", callId: "a", name: "Task", status: "completed", detail: { type: "sub_agent" } }, timestamp: "2026-12-11T10:00:03Z" };
  expect(nativeSubagents([row("running", "2026-12-11T10:00:01Z"), done, sparse])).toEqual([
    { callId: "a", kind: "Explore", description: "find x", status: "completed", actions: 1, time: "2026-12-11T10:00:01Z", endTime: "2026-12-11T10:00:03Z", result: "done" },
  ]);
  expect(nativeSubagents([done, row("running", "2026-12-11T10:00:01Z")])[0]?.status).toBe("completed");
  expect(nativeSubagents([done, row("running", "2026-12-11T10:00:01Z")])[0]?.result).toBe("done");
  expect(nativeSubagents([done, row("running", "2026-12-11T10:00:09Z")])[0]?.status).toBe("running");
});

test("waiting-on: only a reply addressed back to the asker answers the ask", async () => {
  const { boardModel } = await import("../shared/tasks");
  const p = (seq: number, from: string, to: string[], text: string, all = false) => ({ seq, from, to, all, via: [] as string[], text, time: "", brief: false, channel: "" });
  const member = (name: string, state: string) => ({
    name, role: "", model: "", state, last: "", agentId: name, provider: "", native: false, needsYou: false, support: false, alert: null, activity: "", unread: null, channels: null,
  });
  const swarm = (posts: unknown[]) =>
    ({
      id: "x", source: "paseo", title: "t", workspace: "", coordinator: "coord", goal: null, plan: null, overview: null,
      members: [member("coord", "working"), member("a", "waiting"), member("b", "working")], posts, controls: [],
    }) as never;
  const ask = p(1, "a", ["b"], "can you review?");
  expect([...boardModel(swarm([ask, p(2, "b", ["coord"], "status")])).waiting]).toEqual([["a", { on: "b", seq: 1 }]]);
  expect([...boardModel(swarm([ask, p(2, "b", [], "note", true)])).waiting]).toEqual([["a", { on: "b", seq: 1 }]]);
  expect([...boardModel(swarm([ask, p(2, "b", ["a"], "sure")])).waiting]).toEqual([]);
});

test("art: every cast class and scene the UI draws ships an embedded sheet", async () => {
  const { CHARACTERS } = await import("../shared/cast");
  const { ART } = await import("../server/art");
  for (const name of [...CHARACTERS, "commander", "bubbles", "campfire", "chest", "camp", "inn"]) {
    const sheet = ART[name];
    expect(sheet, name).toBeDefined();
    expect(sheet?.uri.startsWith("data:image/png;base64,"), name).toBe(true);
  }
  for (const name of [...CHARACTERS, "commander"]) expect([ART[name]?.rows, ART[name]?.cols], name).toEqual([3, 4]);
});
