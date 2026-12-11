import { expect, test } from "bun:test";
import { activityOf, nativeSubagents } from "../server/native";

const call = (callId: string, status: string, detail: object) => ({
  item: { type: "tool_call", callId, name: "Task", status, detail },
});

test("collects sub_agent tool calls, newest row per callId", () => {
  const out = nativeSubagents([
    { item: { type: "assistant_message", text: "hi" } },
    call("a", "running", { type: "sub_agent", subAgentType: "Explore", description: "find x" }),
    call("b", "completed", { type: "shell", command: "ls" }),
    call("a", "completed", {
      type: "sub_agent",
      subAgentType: "Explore",
      description: "find x",
      actions: [{ index: 0, toolName: "Read" }, { index: 1, toolName: "Grep" }],
    }),
  ]);
  expect(out).toEqual([
    { callId: "a", kind: "Explore", description: "find x", status: "completed", actions: 2, time: "", endTime: "", result: "" },
  ]);
});

test("falls back on missing type and unknown status", () => {
  expect(nativeSubagents([call("c", "weird", { type: "sub_agent" })])).toEqual([
    { callId: "c", kind: "Task", description: "", status: "running", actions: 0, time: "", endTime: "", result: "" },
  ]);
});

test("empty and malformed input", () => {
  expect(nativeSubagents([])).toEqual([]);
  expect(nativeSubagents([{ item: null }, { item: { type: "tool_call" } }])).toEqual([]);
});

test("grok spawn_subagent and agy invoke_subagent raw tool calls count as subagents", () => {
  const raw = (callId: string, name: string, input: unknown, output: unknown, status = "completed") => ({
    item: { type: "tool_call", callId, name, status, detail: { type: "unknown", input, output } },
  });
  const out = nativeSubagents([
    raw("g1", "spawn_subagent", { agent_type: "explore", prompt: "find callers" }, { summary: "3 callers" }),
    raw("a1", "invoke_subagent", { Prompt: '"Match these\\nfunctions"' }, "all matched", "running"),
    raw("x1", "run_command", { CommandLine: "ls" }, ""),
  ]);
  expect(out.map((n) => [n.callId, n.kind, n.description, n.result, n.status])).toEqual([
    ["g1", "explore", "find callers", "3 callers", "completed"],
    ["a1", "subagent", "Match these\nfunctions", "all matched", "running"],
  ]);
});

test("SendMessage continues an existing subagent and is not a new one", () => {
  const send = { item: { type: "tool_call", callId: "s", name: "SendMessage", status: "completed", detail: { type: "sub_agent", log: "", actions: [] } } };
  expect(nativeSubagents([send, call("t", "running", { type: "sub_agent", subAgentType: "Explore" })]).map((n) => n.callId)).toEqual(["t"]);
});

test("a Paseo agent's step reads its newest tool call's typed detail", () => {
  const call = (name: string, detail: object) => ({ item: { type: "tool_call", callId: name, name, status: "running", detail } });
  expect(activityOf([call("Bash", { type: "shell", command: "cargo test --all" })])).toBe("Run cargo test --all");
  expect(activityOf([call("Read", { type: "read", filePath: "/w/src/lexer.rs" })])).toBe("Read lexer.rs");
  expect(activityOf([call("Grep", { type: "search", query: "TODO" })])).toBe("Search TODO");
  expect(activityOf([call("spawn_subagent", { type: "unknown", input: '{"description":"\\"audit docs\\""}', output: null })])).toBe("spawn_subagent: audit docs");
  expect(activityOf([call("Read", { type: "read", filePath: "a.ts" }), { item: { type: "assistant_message", text: "done" } }])).toBe("Read a.ts");
  expect(activityOf([{ item: { type: "assistant_message", text: "hi" } }])).toBe("");
});

test("frameTransform and stepInterpolation never serialize an overflowed product as Infinity", async () => {
  const { mock } = await import("bun:test");
  // Superset mock (same shape as render.test.ts/replay.test.ts): a partial mock leaks into
  // later files sharing this mock registry, where board.tsx/screens.tsx read
  // Keyboard/Linking/AppState at import or use time and would see undefined.
  mock.module("react-native", () => ({
    AccessibilityInfo: { isReduceMotionEnabled: async () => false, addEventListener: () => ({ remove() {} }) },
    Animated: { Value: class {}, View: () => null, loop: () => ({ start() {}, stop() {} }), timing: () => ({}) },
    AppState: { currentState: "active", addEventListener: () => ({ remove() {} }) },
    Easing: { linear: (v: number) => v },
    Image: () => null,
    Keyboard: { addListener: () => ({ remove() {} }) },
    Linking: { openURL: async () => {} },
    Platform: { OS: "web", select: (o: Record<string, string>) => o.default },
    Pressable: () => null,
    Text: () => null,
    TextInput: () => null,
    View: () => null,
  }));
  const { frameTransform, stepInterpolation } = await import("../client/art");
  // 1e308 and 10 are each finite, but their product is Infinity: the transform must fall back to 0.
  expect(frameTransform(1e308, 10, 0)).toBe("translate3d(0px, 0px, 0)");
  expect(frameTransform(2, 48, 96)).toBe("translate3d(-96px, -96px, 0)");
  const { inputRange, outputRange } = stepInterpolation(4, 1e308, 2);
  expect(outputRange.every((n) => Number.isFinite(n))).toBe(true);
  for (let i = 1; i < inputRange.length; i++) expect(inputRange[i]! > inputRange[i - 1]!).toBe(true);
});

/** Merge-rule proofs the discarded-reads cut depends on: the lazy field reads must not
 * change which value wins. A stale running row keeps neither status nor result; a
 * strictly newer running retry does take over both; an untimestamped running row
 * cannot prove it is newer, so a kept terminal row stands. Reverting the lazy-read
 * condition (reading a discarded row's result, or filling an empty kept result from
 * a stale row) fails here instead of passing silently. */
const timedRow = (status: string, ts: string | undefined, log = "") => ({
  item: { type: "tool_call", callId: "a", name: "Task", status, detail: { type: "sub_agent", subAgentType: "Explore", description: "find x", log, actions: [{}] } },
  ...(ts === undefined ? {} : { timestamp: ts }),
});

test("merge: stale running row fills neither status nor result of a completed row", () => {
  const out = nativeSubagents([timedRow("completed", "2026-12-11T10:00:05Z", ""), timedRow("running", "2026-12-11T10:00:01Z", "stale result")]);
  expect(out[0]?.status).toBe("completed");
  expect(out[0]?.result).toBe("");
  expect(out[0]?.endTime).toBe("2026-12-11T10:00:05Z");
});

test("merge: strictly newer running row is a retry and takes status and result", () => {
  const out = nativeSubagents([timedRow("completed", "2026-12-11T10:00:05Z", "old"), timedRow("running", "2026-12-11T10:00:09Z", "partial")]);
  expect(out[0]?.status).toBe("running");
  expect(out[0]?.result).toBe("partial");
  const followed = nativeSubagents([timedRow("completed", "2026-12-11T10:00:05Z", "old"), timedRow("running", "2026-12-11T10:00:09Z", "partial"), timedRow("completed", "2026-12-11T10:00:10Z", "retried")]);
  expect(followed[0]?.status).toBe("completed");
  expect(followed[0]?.result).toBe("retried");
});

test("merge: untimestamped and same-timestamp running rows cannot displace a terminal row", () => {
  const noTs = nativeSubagents([timedRow("completed", undefined, "done"), timedRow("running", undefined, "stale")]);
  expect(noTs[0]?.status).toBe("completed");
  expect(noTs[0]?.result).toBe("done");
  const sameTs = nativeSubagents([timedRow("completed", "2026-12-11T10:00:05Z", "done"), timedRow("running", "2026-12-11T10:00:05Z", "stale")]);
  expect(sameTs[0]?.status).toBe("completed");
  expect(sameTs[0]?.result).toBe("done");
});

// pickSheets must take own keys only: inherited Object.prototype members named by a client are not sheets.
test("pickSheets: prototype names pick nothing, named own sheets survive", async () => {
  const { pickSheets } = await import("../shared/swarm");
  const art = { commander: { uri: "x" }, bubbles: { uri: "y" } };
  const got = pickSheets(art, ["toString", "constructor", "__proto__", "hasOwnProperty", "commander", "nope"]);
  expect(Object.keys(got)).toEqual(["commander"]);
  expect(got.commander).toBe(art.commander);
  expect(Object.getPrototypeOf(got)).toBe(Object.prototype);
  expect(Object.keys(pickSheets(art, undefined)).sort()).toEqual(["bubbles", "commander"]);
  expect(Object.keys(pickSheets(art, []))).toEqual(["commander", "bubbles"]);
});

test("activityOf: newest tool call wins even when older rows carry richer detail", async () => {
  const { activityOf } = await import("../server/native");
  const rows = [
    { item: { type: "tool_call", callId: "1", name: "Read", status: "running", detail: { type: "read", filePath: "/w/old.rs" } } },
    { item: { type: "tool_call", callId: "2", name: "Bash", status: "running", detail: { type: "shell", command: "cargo test" } } },
    { item: { type: "assistant_message", text: "thinking" } },
  ];
  expect(activityOf(rows)).toBe("Run cargo test");
  expect(activityOf([])).toBe("");
  expect(activityOf([{ item: { type: "tool_call", callId: "3", name: "Read", status: "running", detail: { type: "read", filePath: "/w/x.rs" } } }])).toBe("Read x.rs");
});
