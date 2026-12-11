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
  mock.module("react-native", () => ({
    AccessibilityInfo: { isReduceMotionEnabled: async () => false, addEventListener: () => ({ remove() {} }) },
    Animated: { Value: class {}, View: () => null, loop: () => ({ start() {}, stop() {} }), timing: () => ({}) },
    Easing: { linear: (v: number) => v },
    Image: () => null,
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
