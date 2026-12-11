import { expect, test } from "bun:test";
import { nativeSubagents } from "../server/native";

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
    { callId: "a", kind: "Explore", description: "find x", status: "completed", actions: 2, time: "", result: "" },
  ]);
});

test("falls back on missing type and unknown status", () => {
  expect(nativeSubagents([call("c", "weird", { type: "sub_agent" })])).toEqual([
    { callId: "c", kind: "Task", description: "", status: "running", actions: 0, time: "", result: "" },
  ]);
});

test("empty and malformed input", () => {
  expect(nativeSubagents([])).toEqual([]);
  expect(nativeSubagents([{ item: null }, { item: { type: "tool_call" } }])).toEqual([]);
});
