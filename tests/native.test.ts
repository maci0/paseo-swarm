import { expect, mock, test } from "bun:test";
import { activityOf, countOf, nativeSubagents, oneLine } from "../server/native";
import { BRIEF_KEYS, RESULT_KEYS, TYPE_KEYS, UNKNOWN_INPUT_KEYS, isRecord } from "../shared/swarm";
import { lcg, pluginClientStub, pluginUiStub, reactNativeStub, waitFor } from "./scratch";

const call = (callId: string, status: string, detail: object) => ({
  item: { type: "tool_call", callId, name: "Task", status, detail },
});

test.serial("float lanes are bit-exact at integer bits: countOf and swarm count() -0 lanes", async () => {
  for (const [v, want] of [
    [-0, 0],
    [0, 0],
    [5, 5],
    [Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER],
  ] as const) {
    const got = countOf(v);
    expect(got, String(v)).toBe(want);
    expect(Object.is(got, -0), "countOf sign of zero for " + String(v)).toBe(false);
  }
  expect(countOf(2 ** 53)).toBeNull();
  expect(countOf(1e21)).toBeNull();
  const { seenRpc, overview, sheet } = await import("../shared/swarm");
  // Exact value, not only "not -0": a transform minting 7 from -0 passed the
  // sign check alone. `prev` is nullable, so a null lane must also fail here.
  const seqNegZero = seenRpc.input.shape.seq.safeParse(-0);
  expect(seqNegZero.success).toBe(true);
  if (seqNegZero.success) {
    expect(seqNegZero.data).toBe(0);
    expect(Object.is(seqNegZero.data, -0), "seq -0 lane").toBe(false);
  }
  const prevNegZero = seenRpc.output.shape.previous.safeParse(-0);
  expect(prevNegZero.success).toBe(true);
  if (prevNegZero.success) {
    expect(prevNegZero.data).toBe(0);
    expect(Object.is(prevNegZero.data ?? 0, -0), "previous -0 lane").toBe(false);
  }
  const base = { updatedAt: "", headline: "", goal: null, runningSummary: "", phase: null, attention: [], workstreams: [], threads: [], milestones: [], risks: [], feedbackAck: "", stale: false };
  const parsed = overview.safeParse({ ...base, asOfSeq: -0 });
  expect(parsed.success).toBe(true);
  if (parsed.success) {
    expect(parsed.data.asOfSeq).toBe(0);
    expect(Object.is(parsed.data.asOfSeq, -0), "asOfSeq -0 lane").toBe(false);
  }
  expect(overview.safeParse({ ...base, asOfSeq: 2 ** 53 }).success).toBe(false);
  // pos() shares the count() -0 rule by construction: a -0 frame width must
  // not round-trip (JSON.stringify(-0) is "0") into a different stored value.
  // -0 also fails `.positive()` here, so the lane proves no -0 is admitted.
  for (const field of ["rows", "cols", "frameW", "frameH"] as const) {
    const parsedSheet = sheet.safeParse({ uri: "x", rows: 1, cols: 1, frameW: 1, frameH: 1, [field]: -0 });
    expect(parsedSheet.success, field).toBe(false);
  }
  const okSheet = sheet.safeParse({ uri: "x", rows: 1, cols: 1, frameW: 1, frameH: 1 });
  expect(okSheet.success).toBe(true);
  if (okSheet.success) expect(Object.is(okSheet.data.frameW, -0)).toBe(false);
});

// isRecord/countOf guard every parse boundary (overview, agy, channels, native), but no test
// named them: dropping isRecord's array refusal failed only via downstream shapes, and dropping
// countOf's -0 normalisation passed the whole suite — a stored -0 then flips under Object.is.
test("isRecord accepts only non-null non-array objects; countOf accepts only safe non-negative ints", () => {
  for (const v of [{}, { a: 1 }, Object.create(null)]) expect(isRecord(v)).toBe(true);
  for (const v of [[], [1], null, undefined, 0, "x", true, () => 1]) expect(isRecord(v), String(v)).toBe(false);
  const negZero = countOf(-0);
  expect(negZero).toBe(0);
  expect(Object.is(negZero, -0)).toBe(false);
  expect(countOf(0)).toBe(0);
  expect(countOf(5)).toBe(5);
  expect(countOf(Number.MAX_SAFE_INTEGER)).toBe(Number.MAX_SAFE_INTEGER);
  for (const v of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53, "5", null, undefined, {}, []]) {
    expect(countOf(v as never), String(v)).toBeNull();
  }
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
    { callId: "c", kind: "Task", description: "", status: "running", actions: null, time: "", endTime: "", result: "" },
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

/** describeDetail lanes activityOf renders but no earlier case reached:
 * edit/write/fetch labels, sub_agent description-vs-name fallback, plain_text
 * label/text/name precedence, plan, shell with no command, a trailing-slash
 * or empty filePath (fileName falls back to the whole path / ""), and the
 * unknown-type pick over every UNKNOWN_INPUT_KEYS key as sole source plus
 * its earliest-wins order — a mistyped arm in the switch changed no verdict
 * while only shell/read/search/sub_agent-unknown were exercised. */
test("activityOf: every describeDetail arm renders its label, unknown arms pick every input key", () => {
  const call = (name: string, detail: object) => ({ item: { type: "tool_call", callId: name, name, status: "running", detail } });
  expect(activityOf([call("Edit", { type: "edit", filePath: "/w/src/a.rs" })])).toBe("Edit a.rs");
  expect(activityOf([call("Write", { type: "write", filePath: "/w/a.rs" })])).toBe("Write a.rs");
  expect(activityOf([call("Web", { type: "fetch", url: "https://x.dev/p" })])).toBe("Fetch https://x.dev/p");
  expect(activityOf([call("Task", { type: "sub_agent", description: "find x" })])).toBe("find x");
  expect(activityOf([call("Task", { type: "sub_agent" })])).toBe("Task subagent");
  expect(activityOf([call("Read", { type: "plain_text", label: "hello" })])).toBe("hello");
  expect(activityOf([call("Read", { type: "plain_text", text: "body", label: "" })])).toBe("body");
  expect(activityOf([call("Read", { type: "plain_text" })])).toBe("Read");
  expect(activityOf([call("Plan", { type: "plan" })])).toBe("Planning");
  expect(activityOf([call("Bash", { type: "shell" })])).toBe("Bash");
  expect(activityOf([call("Read", { type: "read", filePath: "/w/" })])).toBe("Read /w/");
  expect(activityOf([call("Read", { type: "read", filePath: "" })])).toBe("Read");
  expect(UNKNOWN_INPUT_KEYS).toEqual(["description", "command", "file_path", "path", "pattern", "query", "url"]);
  for (const k of UNKNOWN_INPUT_KEYS) {
    expect(activityOf([call("Mystery", { type: "unknown", input: { [k]: `v-${k}` } })]), `UNKNOWN ${k}`).toBe(`Mystery: v-${k}`);
  }
  expect(activityOf([call("Mystery", { type: "unknown", input: { url: "U", description: "D", command: "C" } })])).toBe("Mystery: D");
  expect(activityOf([call("Mystery", { type: "unknown", input: {} })])).toBe("Mystery");
  // A detail-less or non-record detail falls back to the bare tool name.
  expect(activityOf([{ item: { type: "tool_call", callId: "n", name: "Bash", status: "running" } }])).toBe("Bash");
  expect(activityOf([call("Bash", null as never)])).toBe("Bash");
});

test.serial("frameTransform and stepInterpolation never serialize an overflowed product as Infinity", async () => {
  const { mock } = await import("bun:test");
  // Superset mock (same shape as render.test.ts/replay.test.ts): a partial mock leaks into
  // later files sharing this mock registry, where board.tsx/screens.tsx read
  // Keyboard/Linking/AppState at import or use time and would see undefined.
  mock.module("react-native", () => reactNativeStub)
  // art.tsx also imports useRpc from the plugin client: register that superset mock
  // before the import below, or the real client module lands in the shared cache and
  // no later mock.module can replace it (screens.tsx then fails on useActionScope,
  // which the installed build lacks; see the mentionsLayout test).
  mock.module("@getpaseo/plugin/client", () => pluginClientStub)
  // Superset ui mock too: a concurrent sibling importing graph/screens in
  // this process resolves plugin/client/ui during this await; without the
  // stub registered first the real ui.js (no ScrollView export) caches in
  // the shared registry and poisons every later client import.
  mock.module("@getpaseo/plugin/client/ui", () => pluginUiStub)
  const { frameTransform, stepInterpolation } = await import("../client/art");
  // 1e308 and 10 are each finite, but their product is Infinity: the transform must fall back to 0.
  expect(frameTransform(1e308, 10, 0)).toBe("translate3d(0px, 0px, 0)");
  expect(frameTransform(2, 48, 96)).toBe("translate3d(-96px, -96px, 0)");
  const { inputRange, outputRange } = stepInterpolation(4, 1e308, 2);
  // Exact 2*cols ranges, not a vacuous every(): an empty/undersized range
  // (cols mis-normalised to a still frame) satisfies every() and the
  // strictly-increasing loop below while deciding nothing. frameWidth
  // 1e308 exceeds the layout cap, so every output is the frame-0 fallback 0.
  expect(inputRange).toHaveLength(8);
  expect(outputRange).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
  expect(outputRange.every((n) => Number.isFinite(n))).toBe(true);
  for (let i = 1; i < inputRange.length; i++) expect(inputRange[i]! > inputRange[i - 1]!).toBe(true);
});

/** Lane sweep the overflow-only cases above cannot pin: frameTransform's product cap and
 * rounding, and stepInterpolation's serial frame chain (+1/wrap) against the direct
 * `(i + offset) % cols` scalar reference, every lane bit-compared (sign of zero via
 * Object.is, which JSON.stringify and string interpolation both erase for -0). A cap
 * widened past 4096, a dropped wrap, or a `-px` sign lane minting -0 passed the cases
 * above (small products, phase 0/2 at w=1e308 capped to 0) and fails here. */
test.serial("frameTransform and stepInterpolation lanes are bit-exact against their scalar references", async () => {
  const { mock } = await import("bun:test");
  mock.module("react-native", () => reactNativeStub);
  mock.module("@getpaseo/plugin/client", () => pluginClientStub);
  mock.module("@getpaseo/plugin/client/ui", () => pluginUiStub)
  const { frameTransform, stepInterpolation } = await import("../client/art");
  const lanes: number[] = [-0, 0, 1, -1, 0.5, 1.5, 2, 2.9, -2.5, 48, 4096, 4097, 1e15, 1e308, -1e308, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.MIN_VALUE, Number.EPSILON];
  const refTransform = (frame: number, frameWidth: number, rowOffset: number): string => {
    const product = Number.isFinite(frame) && Number.isFinite(frameWidth) ? frame * frameWidth : 0;
    const x = Number.isFinite(product) && Math.abs(product) <= 4096 ? Math.round(product) : 0;
    const y = Number.isFinite(rowOffset) && Math.abs(rowOffset) <= 4096 ? Math.round(rowOffset) : 0;
    return `translate3d(${x ? -x : 0}px, ${y ? -y : 0}px, 0)`;
  };
  for (const f of lanes) for (const w of lanes) for (const r of [-0, 0, 1, -1, 0.5, 4096, 4097, Number.NaN]) {
    expect(frameTransform(f, w, r), `frameTransform(${String(f)},${String(w)},${String(r)})`).toBe(refTransform(f, w, r));
  }
  const refStep = (colsIn: number, frameWidthIn: number, phaseIn: number): { inputRange: number[]; outputRange: number[] } => {
    const floored = Number.isFinite(colsIn) ? Math.floor(colsIn) : 0;
    const cols = floored > 0 && floored <= Number.MAX_SAFE_INTEGER ? floored : 0;
    if (cols <= 1 || cols > 1024) return { inputRange: [0, 1], outputRange: [0, 0] };
    const frameWidth = Number.isFinite(frameWidthIn) && frameWidthIn >= 0 && frameWidthIn <= 4096 ? frameWidthIn : 0;
    const phase = Number.isFinite(phaseIn) ? Math.trunc(phaseIn) : 0;
    const offset = ((phase % cols) + cols) % cols;
    const inputRange: number[] = [];
    const outputRange: number[] = [];
    for (let i = 0; i < cols; i++) {
      const product = ((i + offset) % cols) * frameWidth;
      const px = Number.isFinite(product) && Math.abs(product) <= 4096 ? Math.round(product) : 0;
      const x = px ? -px : 0;
      inputRange.push(i, i === cols - 1 ? cols : i + 1 - 1e-5);
      outputRange.push(x, x);
    }
    return { inputRange, outputRange };
  };
  for (const cols of [-0, 0, 1, 2, 3, 4, 6, 2.5, -1, Number.NaN, Number.POSITIVE_INFINITY, 1024, 1025, 1e21]) {
    for (const w of [-0, 0, 0.5, 16, 40, 4096, 4097, -5, Number.NaN, 1e308]) {
      for (const phase of [-0, 0, 1, -1, -5, 7, 0.9, -0.9, 1e16, 2 ** 53, Number.NaN, Number.POSITIVE_INFINITY]) {
        const got = stepInterpolation(cols, w, phase);
        const want = refStep(cols, w, phase);
        const where = `stepInterpolation(${String(cols)},${String(w)},${String(phase)})`;
        expect(got.inputRange.length, where).toBe(want.inputRange.length);
        for (let i = 0; i < want.inputRange.length; i++) {
          expect(Object.is(got.inputRange[i], want.inputRange[i]), `${where} input[${i}]`).toBe(true);
          expect(Object.is(got.outputRange[i], want.outputRange[i]), `${where} output[${i}]`).toBe(true);
        }
      }
    }
  }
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

/** pick's single-trim form must equal the old gate+result double trim on every
 * candidate spelling: padded values trim once, a quoted value trims its unquoted
 * text (edge spaces inside the quotes go too), a whitespace-only candidate is
 * skipped for the next key, and a quoted-empty candidate still wins its key
 * (returning "", never falling through to a later key). */
test("pick: padded, quoted-edge and whitespace-only fields read as the double-trim form did", () => {
  const raw = (input: unknown) => ({ item: { type: "tool_call", callId: "g", name: "spawn_subagent", status: "completed", detail: { type: "unknown", input, output: {} } } });
  expect(nativeSubagents([raw({ agent_type: "  explore  ", prompt: "  find x  " })])[0]).toMatchObject({ kind: "explore", description: "find x" });
  expect(nativeSubagents([raw({ prompt: '"  find x  "' })])[0]?.description).toBe("find x");
  expect(nativeSubagents([raw({ description: "   ", prompt: "real brief" })])[0]?.description).toBe("real brief");
  // Quoted empty: trim('"') and trim('""') are truthy gates, so the first key
  // returns "" at once; the later prompt key is never consulted.
  expect(nativeSubagents([raw({ description: '""', prompt: "later" })])[0]?.description).toBe("");
  expect(nativeSubagents([raw({ description: '"', prompt: "later" })])[0]?.description).toBe("");
});

/** Every key in the shared pick sets must decide on its own, and the sets
 * themselves are pinned literally: iterating the imported constants alone
 * would be tautological (a deleted/mistyped key vanishes from both sides
 * and stays green — mutation-checked), and the refPick lanes below copied
 * the literals, so a production-side deletion changed no verdict there
 * either. Later keys (`persona`, `Task`, `Result`, ...) were never the sole
 * source of any field before this pin. Each key alone must yield its field,
 * and the earliest listed key must win when several are present. */
test("pick key sets: every TYPE/BRIEF/RESULT key decides alone and earliest wins", () => {
  expect(TYPE_KEYS).toEqual(["subagent_type", "agent_type", "agentType", "AgentType", "agent", "persona", "name"]);
  expect(BRIEF_KEYS).toEqual(["description", "prompt", "Prompt", "task", "Task", "message", "title"]);
  expect(RESULT_KEYS).toEqual(["summary", "result", "output", "content", "text", "Summary", "Result"]);
  const row = (input: unknown, output: unknown = {}) => nativeSubagents([{ item: { type: "tool_call", callId: "g", name: "spawn_subagent", status: "completed", detail: { type: "unknown", input, output } } }])[0]!;
  for (const k of TYPE_KEYS) expect(row({ [k]: "KIND" }).kind, `TYPE ${k}`).toBe("KIND");
  for (const k of BRIEF_KEYS) expect(row({ [k]: "BRIEF" }).description, `BRIEF ${k}`).toBe("BRIEF");
  for (const k of RESULT_KEYS) expect(row({}, { [k]: "RES" }).result, `RESULT ${k}`).toBe("RES");
  // Earliest key wins per set (reversed-input order must not matter).
  expect(row({ name: "N", persona: "P", agent_type: "A" }).kind).toBe("A");
  expect(row({ title: "T", Prompt: "P2", description: "D" }).description).toBe("D");
  expect(row({}, { Result: "R2", text: "T", summary: "S" }).result).toBe("S");
  // A whitespace-only value under an early key still falls through to a later key.
  expect(row({ description: "   ", title: "later" }).description).toBe("later");
  expect(row({ agent_type: "  ", name: "fallback" }).kind).toBe("fallback");
});

test("quoted arguments decode as JSON strings; text that only starts and ends with quotes stays as written", () => {
  const brief = (description: string) => nativeSubagents([{ item: { type: "tool_call", callId: "g", name: "invoke_subagent", status: "completed", detail: { type: "unknown", input: { description }, output: {} } } }])[0]?.description;
  expect(brief(JSON.stringify('say "hi"\tto C:\\new\nnow'))).toBe('say "hi"\tto C:\\new\nnow');
  expect(brief('"Foo" and "Bar"')).toBe('"Foo" and "Bar"');
});

test("a string input that names no type gives the generic kind, not the whole input", () => {
  const kind = (input: unknown) => nativeSubagents([{ item: { type: "tool_call", callId: "g", name: "spawn_agent", status: "completed", detail: { type: "unknown", input, output: {} } } }])[0]?.kind;
  expect(kind('{"message":"fix the parser"}')).toBe("subagent");
  expect(kind("fix the parser")).toBe("subagent");
  expect(kind('{"agent_type":"worker","message":"fix the parser"}')).toBe("worker");
});

test("pick fast path equals trimStart reference across boundary", () => {
  const rawIn = (input: unknown) => ({ item: { type: "tool_call", callId: "g", name: "spawn_subagent", status: "completed", detail: { type: "unknown", input, output: {} } } });
  const refPick = (src: unknown, keys: readonly string[]): string => {
    if (typeof src === "string") {
      const t = src.trimStart();
      if (t[0] !== "{" && t[0] !== "[" && t[0] !== '"') return src;
      try {
        return refPick(JSON.parse(src), keys) || src;
      } catch {
        return src;
      }
    }
    if (typeof src !== "object" || src === null || Array.isArray(src)) return "";
    for (const k of keys) {
      const v = (src as Record<string, unknown>)[k];
      if (typeof v === "string") {
        const trimmed = v.trim();
        if (!trimmed) continue;
        return v.startsWith('"') && v.endsWith('"') ? v.slice(1, -1).replace(/\\n/g, "\n").trim() : trimmed;
      }
    }
    return "";
  };
  const BRIEF = BRIEF_KEYS;
  expect(nativeSubagents([rawIn("plain text")])[0]?.description).toBe("plain text");
  expect(nativeSubagents([rawIn('{"description":"parsed"}')])[0]?.description).toBe("parsed");
  for (let cp = 0; cp <= 0x3000; cp++) {
    const ch = String.fromCharCode(cp);
    for (const s of [ch + '"hi"', ch + '{"description":"x"}', ch + "x", "a" + ch + "b", ch + "[1]"]) {
      expect(nativeSubagents([rawIn(s)])[0]?.description, "cp " + cp.toString(16)).toBe(refPick(s, BRIEF));
    }
  }
  for (const bad of ['{"description":', '"unterminated', "[1,"]) {
    expect(nativeSubagents([rawIn(bad)])[0]?.description).toBe(bad);
    expect(nativeSubagents([rawIn(bad)])[0]?.description).toBe(bad);
  }
  // A memoized failure must never serve the previous string's fields: the bad
  // string repeated after a good parse still falls back to itself, and a good
  // string after a bad one still parses (the bad slot evicts nothing it must keep).
  const tornAfterGood = nativeSubagents([
    { item: { type: "tool_call", callId: "t1", name: "spawn_subagent", status: "completed", detail: { type: "unknown", input: '{"description":"good first"}', output: {} } } },
    { item: { type: "tool_call", callId: "t2", name: "spawn_subagent", status: "completed", detail: { type: "unknown", input: '{"description":"torn', output: {} } } },
    { item: { type: "tool_call", callId: "t3", name: "spawn_subagent", status: "completed", detail: { type: "unknown", input: '{"description":"torn', output: {} } } },
    { item: { type: "tool_call", callId: "t4", name: "spawn_subagent", status: "completed", detail: { type: "unknown", input: '{"description":"good again"}', output: {} } } },
  ]);
  expect(tornAfterGood.map((n) => n.description)).toEqual(["good first", '{"description":"torn', '{"description":"torn', "good again"]);
  const shared = '{"agent_type":"explore","description":"find x","summary":"ok"}';
  const dual = nativeSubagents([{ item: { type: "tool_call", callId: "d", name: "spawn_subagent", status: "completed", detail: { type: "unknown", input: shared, output: shared } } }]);
  expect(dual[0]).toMatchObject({ kind: "explore", description: "find x", result: "ok" });
  expect({ kind: dual[0]?.kind, description: dual[0]?.description, result: dual[0]?.result }).toEqual({
    kind: refPick(shared, TYPE_KEYS) || "subagent",
    description: refPick(shared, BRIEF),
    result: refPick(shared, RESULT_KEYS),
  });
  const replaced = nativeSubagents([
    { item: { type: "tool_call", callId: "e", name: "spawn_subagent", status: "completed", detail: { type: "unknown", input: '{"description":"first"}', output: {} } } },
    { item: { type: "tool_call", callId: "f", name: "spawn_subagent", status: "completed", detail: { type: "unknown", input: '{"description":"second"}', output: {} } } },
  ]);
  expect(replaced.map((n) => n.description)).toEqual(["first", "second"]);
});

/**
 * postStats counts like a per-member scan with calls(), and its lastSeq skips corrupt seqs. Covers @all posts,
 * outsiders, duplicate and empty member names, and more recipients than the three it tracks inline.
 */
test.serial("postStats: fused counts and lastSeq equal their kept references", async () => {
  const { mock } = await import("bun:test");
  // Same superset mocks as the other members.tsx importers here: a thinner
  // registration would leak into later files sharing this process.
  mock.module("react-native", () => reactNativeStub)
  mock.module("@getpaseo/plugin/client", () => pluginClientStub)
  mock.module("@getpaseo/plugin/client/ui", () => pluginUiStub)
  const { postStats } = await import("../client/members");
  const { calls } = await import("../shared/replay");
  const post = (seq: number, from: string, to: string[] = [], via: string[] = [], all = false) =>
    ({ seq, from, to, via, all, text: "", time: "", brief: false, channel: "" }) as never;
  const names = ["a", "b", "c", "d", "e", "f", "g", ""];
  const members = ["a", "a", "b", "c", "d", "e", "f", "g", ""].map((name) => ({ name }) as never);
  const posts = [
    post(3, "a"),
    post(1, "a"),
    post(2, "b"),
    post(Number.NaN, "a"),
    post(2.9, "a"),
    post(1e21, "a"),
    post(-3, "a"),
    post(10, "outsider", ["a", "b", "c", "d", "e"], ["a", "f", "g"]),
    post(7, "b", [], [], true),
    post(Number.NaN, "b", [], [], true),
    post(4, "c", ["", "a"]),
  ];
  const countsRef = new Map<string, number>();
  for (const name of new Set(names)) {
    let n = 0;
    for (const p of posts) if ((p as { from: string }).from === name || calls(p, name)) n++;
    countsRef.set(name, n);
  }
  const fused = postStats(members, posts);
  expect([...fused.counts]).toEqual([...countsRef]);
  // Highest safe positive seq per sender, in order of first appearance.
  expect([...fused.lastSeq]).toEqual([["a", 3], ["b", 7], ["outsider", 10], ["c", 4]]);
  // Empty inputs stay empty on both maps (no seeded phantom counts).
  expect(postStats([], []).counts.size).toBe(0);
  expect(postStats([], []).lastSeq.size).toBe(0);
});

// pickSheets must take own keys only: inherited Object.prototype members named by a client are not sheets.
test.serial("pickSheets: prototype names pick nothing, named own sheets survive", async () => {
  const { pickSheets } = await import("../shared/swarm");
  const art = { commander: { uri: "x" }, bubbles: { uri: "y" } };
  const got = pickSheets(art, ["toString", "constructor", "__proto__", "hasOwnProperty", "commander", "nope"]);
  expect(Object.keys(got)).toEqual(["commander"]);
  expect(got.commander).toBe(art.commander);
  expect(Object.getPrototypeOf(got)).toBe(Object.prototype);
  expect(Object.keys(pickSheets(art, undefined)).sort()).toEqual(["bubbles", "commander"]);
  expect(Object.keys(pickSheets(art, []))).toEqual(["commander", "bubbles"]);
  // An own "__proto__" sheet (a JSON.parse'd record) must survive as an own key in
  // the named branch too: assignment ran the prototype setter, dropping the sheet
  // and rewriting the result's prototype, while the spread branch kept it.
  const protoArt = JSON.parse('{"__proto__":{"uri":"p"},"commander":{"uri":"x"}}') as Record<string, { uri: string }>;
  const named = pickSheets(protoArt, ["__proto__", "commander"]);
  expect(Object.keys(named)).toEqual(["__proto__", "commander"]);
  expect(Object.hasOwn(named, "__proto__")).toBe(true);
  expect(named["__proto__"]).toEqual({ uri: "p" });
  expect(Object.getPrototypeOf(named)).toBe(Object.prototype);
  expect(Object.keys(pickSheets(protoArt, undefined))).toEqual(["__proto__", "commander"]);
});

/** The merge fields the stale-row proofs above leave identical (kind, description,
 * actions, both endpoints, terminal-over-terminal) must still merge by their rules:
 * a cut that stops reading a discarded row's kind/description/actions, or that
 * lets an older terminal row overwrite a newer one, fails only here. */
test("merge: kind, description, actions and endpoints merge across rows", () => {
  const row = (status: string, ts: string, over: Record<string, unknown> = {}) => ({
    item: { type: "tool_call", callId: "a", name: "Task", status, detail: { type: "sub_agent", log: "", actions: [], ...over } },
    timestamp: ts,
  });
  // Sparse first mapped row (no subAgentType: kind defaults to the tool name and
  // sticks, as before the cut); the later row still fills description and actions.
  const filled = nativeSubagents([row("running", "2026-12-11T10:00:01Z"), row("running", "2026-12-11T10:00:05Z", { subAgentType: "Explore", description: "find x", actions: [{}] })]);
  expect(filled[0]).toMatchObject({ kind: "Task", description: "find x", actions: 1, time: "2026-12-11T10:00:01Z", endTime: "2026-12-11T10:00:05Z" });
  // Same upgrade from the unmapped placeholder: no agent type on either spawn row
  // keeps "subagent"; a typed later row replaces it.
  const rawRow = (input: object, ts: string) => ({ item: { type: "tool_call", callId: "g", name: "spawn_subagent", status: "running", detail: { type: "unknown", input, output: {} } }, timestamp: ts });
  expect(nativeSubagents([rawRow({}, "2026-12-11T10:00:01Z"), rawRow({ agent_type: "explore" }, "2026-12-11T10:00:05Z")])[0]?.kind).toBe("explore");
  // An empty-string subAgentType is no kind: it stores the generic placeholder,
  // upgraded by a later named kind and by a later mapped row's tool-name default.
  // Storing "" stuck (the merge fallback kept prev.kind), so empty-first rows read
  // "" where the same rows reversed read "subagent".
  expect(nativeSubagents([row("running", "2026-12-11T10:00:01Z", { subAgentType: "" })])[0]?.kind).toBe("subagent");
  expect(nativeSubagents([row("running", "2026-12-11T10:00:01Z", { subAgentType: "" }), rawRow({}, "2026-12-11T10:00:05Z")])[0]?.kind).toBe("subagent");
  expect(nativeSubagents([row("running", "2026-12-11T10:00:01Z", { subAgentType: "" }), row("running", "2026-12-11T10:00:05Z")])[0]?.kind).toBe("Task");
  expect(nativeSubagents([row("running", "2026-12-11T10:00:01Z", { subAgentType: "" }), row("running", "2026-12-11T10:00:05Z", { subAgentType: "Explore" })])[0]?.kind).toBe("Explore");
  // Rich first row stands over a sparse later row; actions keep the max, not the last.
  const kept = nativeSubagents([
    row("running", "2026-12-11T10:00:05Z", { subAgentType: "Explore", description: "first", actions: [{}, {}] }),
    row("running", "2026-12-11T10:00:09Z", { actions: [{}] }),
  ]);
  expect(kept[0]).toMatchObject({ kind: "Explore", description: "first", actions: 2, time: "2026-12-11T10:00:05Z", endTime: "2026-12-11T10:00:09Z" });
  // Newer terminal row replaces an older terminal row whole (result included).
  // An older terminal row arriving after it keeps the newer status/endTime and
  // the earliest time, but its own result still merges in (terminal-over-terminal
  // takes the arriving row's result; only a kept terminal row freezes it).
  const replaced = nativeSubagents([
    row("failed", "2026-12-11T10:00:05Z", { log: "boom" }),
    row("completed", "2026-12-11T10:00:09Z", { log: "retried ok" }),
    timedRow("completed", "2026-12-11T10:00:01Z", "stale"),
  ]);
  expect(replaced[0]).toMatchObject({ status: "completed", result: "stale", time: "2026-12-11T10:00:01Z", endTime: "2026-12-11T10:00:09Z" });
  // A newer running retry with no result of its own keeps the old terminal result
  // (only a kept terminal row freezes it); once it completes, its result wins.
  const retry = nativeSubagents([timedRow("completed", "2026-12-11T10:00:05Z", "old"), timedRow("running", "2026-12-11T10:00:09Z", "")]);
  expect(retry[0]).toMatchObject({ status: "running", result: "old" });
  // An unparseable stamp never overwrites a parseable endTime: "zzzz" as endTime
  // sorts the completion post before every real post and blocks the retry below
  // from proving itself newer. Two unparseable stamps still merge by row order.
  const garbageEnd = nativeSubagents([timedRow("completed", "2026-12-11T10:00:00Z", "old"), timedRow("completed", "zzzz", "new")]);
  expect(garbageEnd[0]).toMatchObject({ status: "completed", result: "new", endTime: "2026-12-11T10:00:00Z" });
  const garbageRetry = nativeSubagents([timedRow("completed", "2026-12-11T10:00:00Z", "old"), timedRow("running", "zzzz", "stale"), timedRow("running", "2026-12-11T10:05:00Z", "retry-partial")]);
  expect(garbageRetry[0]).toMatchObject({ status: "running", result: "retry-partial", time: "2026-12-11T10:00:00Z", endTime: "2026-12-11T10:05:00Z" });
  const bothGarbage = nativeSubagents([timedRow("running", "zeta", "r1"), timedRow("running", "alpha", "r2")]);
  expect([bothGarbage[0]?.time, bothGarbage[0]?.endTime]).toEqual(["zeta", "alpha"]);
  // Symmetric stored-garbage case for `time`: the first row's stamp itself does
  // not parse, so the arriving-stamp endTime guard above never fired for it. A
  // parseable arriving stamp replaces a garbage stored `time` (then the
  // earliest parseable stamp still wins). Retry takeover itself stays pinned
  // by tests/watch.test.ts (an uncomparable running row cannot displace a
  // terminal row, whichever side the garbage stamp is on).
  const garbageFirstTime = nativeSubagents([timedRow("running", "zzzz", "r1"), timedRow("running", "2026-12-11T10:00:05Z", "r2"), timedRow("running", "2026-12-11T10:00:01Z", "r3")]);
  expect(garbageFirstTime[0]).toMatchObject({ time: "2026-12-11T10:00:01Z", endTime: "2026-12-11T10:00:05Z" });
});

test.serial("mentionsLayout matches the pre-hoist per-node layout on ring and row swarms", async () => {
  const { mock } = await import("bun:test");
  // Superset UI mock (same shape as render.test.ts/tasks.test.ts): mock.module replaces the
  // registry entry for every later file in a shared (non-isolated) process, so registering
  // only ScrollView here clobbered tasks.test.ts's FlatList/HtmlFrame/Markdown stubs and
  // its screens.tsx import then failed with "Export named 'FlatList' not found".
  mock.module("@getpaseo/plugin/client/ui", () => pluginUiStub)
  // Same leak, one module over: importing graph pulls the real plugin client here,
  // before tasks.test.ts's top-level mocks ever register in a shared process, and
  // the cached real module (whose build lacks useActionScope) then wins over every
  // later mock.module for screens.tsx. Register the superset client mock first so
  // the cache holds the stub, whichever file runs first.
  mock.module("@getpaseo/plugin/client", () => pluginClientStub)
  // client/graph (and ./art, ./common) import react-native eagerly: without
  // this mock the test passes only when an earlier test in this file already
  // registered one, so `bun test -t mentionsLayout` alone dies on the real
  // Flow entry. Superset shape as in the frameTransform test above.
  mock.module("react-native", () => reactNativeStub)
  const { mentionsLayout } = await import("../client/graph");
  // Pre-hoist reference (15197e2^): positions recomputed per node from w, cols and
  // the ring radius; height is max over every placed y. Constants restated here so
  // a changed constant in graph.tsx fails instead of moving both sides together.
  const NODE_W = 132, NODE_H = 32, ROW_GAP = 84, TOP = 24, RING_MAX = 14, RING_H = 300, RING_PAD = 8;
  const reference = (order: readonly string[], hideInactive: boolean, phases: ReadonlyMap<string, string>, width: number) => {
    const visible = order.filter((n, i) => i === 0 || !hideInactive || phases.get(n) !== "done");
    const w = Number.isFinite(width) && width > 0 ? width : 0;
    const cols = Math.max(2, Math.min(visible.length - 1, Math.floor(w / (NODE_W + 12))));
    const map = new Map<string, { x: number; y: number }>();
    const rx = Math.max(NODE_W / 2, w / 2 - NODE_W / 2 - RING_PAD);
    // A ring whose neighbours cover each other falls back to rows, once two row columns fit.
    const onRing = visible.map((_, i) => {
      const a = -Math.PI / 2 + (2 * Math.PI * i) / visible.length;
      return { x: rx * Math.cos(a), y: (RING_H / 2) * Math.sin(a) };
    });
    const crowded = onRing.some((p, i) => onRing.some((q, j) => i !== j && Math.abs(p.x - q.x) < NODE_W && Math.abs(p.y - q.y) < NODE_H));
    const ring = visible.length <= RING_MAX && (w < 2 * NODE_W || !crowded);
    visible.forEach((n, i) => {
      if (ring) {
        const a = -Math.PI / 2 + (2 * Math.PI * i) / visible.length;
        map.set(n, { x: w / 2 + rx * Math.cos(a), y: TOP + RING_H / 2 + (RING_H / 2) * Math.sin(a) });
        return;
      }
      if (i === 0) { map.set(n, { x: w / 2, y: TOP }); return; }
      const k = i - 1;
      const col = k % cols;
      const row = Math.floor(k / cols);
      const cell = w / cols;
      map.set(n, { x: cell * col + cell / 2, y: TOP + ROW_GAP * (row + 1) + (col % 2) * (ROW_GAP / 4) });
    });
    return { names: visible, pos: map, height: Math.max(...[...map.values()].map((p) => p.y), TOP) + NODE_H + TOP };
  };
  const swarm = (n: number) => Array.from({ length: n }, (_, i) => `m${i}`);
  let ringCases = 0, rowCases = 0;
  // Ring cases at both radius lanes: width >= 280 leaves rx unclamped (w/2-74 >= 66),
  // width < 280 clamps rx to NODE_W/2. Without the clamped lane, dropping the
  // Math.max clamp (rx = w/2-74, negative at width 0) passed every case below.
  let ringClampedCases = 0;
  for (const [order, hide, doneNames, width] of [
    [swarm(1), false, [], 800],
    [swarm(3), false, [], 800],
    [swarm(3), false, [], 200],
    [swarm(14), false, [], 800],
    [swarm(14), false, [], 200],
    [swarm(14), false, [], 390],
    [swarm(14), false, [], 279],
    [swarm(2), false, [], 0],
    [swarm(15), false, [], 800],
    [swarm(15), false, [], 144],
    [swarm(20), false, [], 0],
    [swarm(20), false, [], Number.NaN],
    [swarm(20), false, [], -50],
    [swarm(16), false, ["m15"], Infinity],
    [swarm(18), true, ["m1", "m17"], 600],
    [swarm(18), true, ["m0", "m1", "m17"], 600],
    [[], false, [], 800],
  ] as const) {
    const phases = new Map<string, string>(doneNames.map((n) => [n, "done"]));
    const got = mentionsLayout(order, hide, phases as never, width);
    const exp = reference(order, hide, phases, width);
    expect(got.names).toEqual(exp.names);
    expect(got.height).toBe(exp.height);
    expect(got.pos.size).toBe(exp.pos.size);
    for (const [name, p] of exp.pos) expect(got.pos.get(name)).toEqual(p);
    const ring = exp.names.length <= RING_MAX && !(exp.names.length === 14 && (width === 390 || width === 279));
    if (ring) ringCases++; else rowCases++;
    const w = Number.isFinite(width) && width > 0 ? width : 0;
    if (ring && w / 2 - NODE_W / 2 - RING_PAD < NODE_W / 2) ringClampedCases++;
  }
  // Non-vacuity, exact for the case list above: both layouts really ran,
  // including the coordinator-on-top row form, on both ring-radius lanes.
  // Floors passed dropping the clamped lane entirely (its count was 3).
  expect(ringCases).toBe(7);
  expect(rowCases).toBe(10);
  expect(ringClampedCases).toBe(3);
  // From two node widths up, no node covers another, whatever the member count.
  for (let n = 1; n <= 30; n++)
    for (let width = 2 * NODE_W; width <= 1200; width += 24) {
      const nodes = [...mentionsLayout(swarm(n), false, new Map(), width).pos.values()];
      for (let i = 0; i < nodes.length; i++)
        for (let j = 0; j < i; j++) {
          const p = nodes[i]!, q = nodes[j]!;
          if (Math.abs(p.x - q.x) < NODE_W && Math.abs(p.y - q.y) < NODE_H) throw new Error(`nodes ${j} and ${i} of ${n} overlap at width ${width}`);
        }
    }
});

/** Tall-layout pin (60 names, rows past the current page): exercises the capped-height
 * clip and the last-frame canvas alias. Hash recorded pre-cut; must stay identical. */
test.serial("renderSwarmGif bytes: tall 60-node layout unchanged by hot-loop cuts", async () => {
  const { createHash } = await import("node:crypto");
  const { renderSwarmGif } = await import("../server/gif");
  const mem = (name: string) => ({ name, role: "", model: "m", state: "working" as const, last: "", agentId: null, support: false, alert: null, provider: "p", native: false, needsYou: false, activity: "", unread: null, channels: null });
  const post = (seq: number, from: string, to: string[], o: Record<string, unknown> = {}) => ({ seq, from, to, all: false, via: [] as string[], text: "", time: "", brief: false, channel: "", ...o });
  const names = Array.from({ length: 60 }, (_, i) => `m${i}`);
  const posts: unknown[] = [];
  let seq = 0;
  for (const n of names) posts.push(post(++seq, "lead", [n]));
  for (let i = 0; i < names.length; i += 2) posts.push(post(++seq, names[i]!, ["lead"], i % 10 === 0 ? { text: "[done] x" } : {}));
  posts.push(post(++seq, "m59", ["m0"]));
  posts.push(post(++seq, "lead", ["m59"], { all: true }));
  posts.push(post(++seq, "m1", ["lead"], { via: ["viaonly"] }));
  const swarm = { id: "x", source: "paseo" as const, title: "tall", coordinator: "lead", members: [mem("lead"), ...names.map(mem)], posts, controls: [], overview: null, plan: null, narratorPage: null, canSend: true, workspace: "" };
  const gif = renderSwarmGif(swarm as never);
  expect(gif.length).toBe(1492862);
  expect(createHash("sha256").update(gif).digest("hex")).toBe("67a9b3913e865a38e63381abd57bc870977392cbbd60a3e576a3d28d4f566d3a");
}, 30_000);

/** Memo-forwarding proof: graphPropsEqual drops `onFocus`, so presses must reach the
 * caller's latest closure through the wrapper's stable forwarder on every render, skipped
 * ones included. Publishing a newer closure into the ref must redirect the same forwarder;
 * a forwarder bound to its first closure (the in-memo ref the bailout froze) fails here. */
test.serial("latestFocusForwarder redirects presses to the newest published closure", async () => {
  mock.module("react-native", () => reactNativeStub)
  mock.module("@getpaseo/plugin/client", () => pluginClientStub)
  mock.module("@getpaseo/plugin/client/ui", () => pluginUiStub)
  const { latestFocusForwarder } = await import("../client/graph");
  const seen: string[] = [];
  const ref = { current: (n: string) => seen.push(`first:${n}`) };
  const forward = latestFocusForwarder(ref);
  forward("a");
  ref.current = (n: string) => seen.push(`second:${n}`);
  forward("b");
  ref.current = (n: string) => seen.push(`third:${n}`);
  forward("c");
  expect(seen).toEqual(["first:a", "second:b", "third:c"]);
  // Same box, new forwarder: identity need not match, but it must read the current box too.
  ref.current = (n: string) => seen.push(`fourth:${n}`);
  latestFocusForwarder(ref)("d");
  expect(seen).toEqual(["first:a", "second:b", "third:c", "fourth:d"]);
});

test.serial("activityOf: newest tool call wins even when older rows carry richer detail", async () => {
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

// byUrgency must return a finite three-way sign: subtraction overflows to ±Infinity
// for counts near 2^53 (and its NaN diff only looked equal by accident of ||).
test.serial("byUrgency: finite sign at safe-integer extremes, NaN counts fall through to the next key", async () => {
  const { byUrgency } = await import("../shared/swarm");
  const s = (needsYou: number, working: number, updated: string) => ({ needsYou, working, updated }) as never;
  const MAX = Number.MAX_SAFE_INTEGER;
  for (const [a, b] of [
    [s(MAX, 0, "a"), s(0, 0, "z")],
    [s(0, 0, "z"), s(MAX, 0, "a")],
    [s(0, MAX, "a"), s(0, MAX - 1, "z")],
    [s(Number.NaN, 0, "2026-01-02"), s(0, 0, "2026-01-01")],
  ] as const) {
    const r = byUrgency(a, b);
    expect(Number.isFinite(r)).toBe(true);
    expect(Math.sign(r)).toBe(Math.sign(byUrgency(b, a)) * -1);
  }
  expect(byUrgency(s(MAX, 0, "a"), s(0, 0, "z"))).toBe(-1);
  expect(byUrgency(s(Number.NaN, 0, "2026-01-02"), s(0, 0, "2026-01-01"))).toBe(-1);
  expect(byUrgency(s(1, 1, "a"), s(1, 1, "a"))).toBe(0);
  // NaN in the second key falls through to the stamp exactly as NaN in the first
  // falls through to working: the documented three-way form never lets a NaN diff
  // decide. `-0` is neither `>` nor `<` 0, so it falls through too (and never
  // reaches a subtraction that would mint -0/NaN signs).
  expect(byUrgency(s(0, Number.NaN, "2026-01-02"), s(0, 0, "2026-01-01"))).toBe(-1);
  expect(byUrgency(s(0, Number.NaN, "2026-01-01"), s(0, Number.NaN, "2026-01-02"))).toBe(1);
  expect(byUrgency(s(Number.NaN, Number.NaN, "2026-01-02"), s(0, 0, "2026-01-01"))).toBe(-1);
  expect(byUrgency(s(Number.NaN, 5, "2026-01-01"), s(0, 0, "2026-01-02"))).toBe(-1);
  expect(byUrgency(s(Number.NaN, 0, "2026-01-02"), s(0, 5, "2026-01-01"))).toBe(1);
  expect(byUrgency(s(-0, 0, "a"), s(0, 0, "b"))).toBe(1);
  expect(byUrgency(s(0, -0, "a"), s(0, 0, "b"))).toBe(1);
});

/** byUrgency on identical stamps: the fast equal return must stay 0 (never a collation sign),
 *  and distinct stamps order newest-first in both directions. The tie-break is code-unit
 *  order (localeCompare folds case/punctuation), so same-family stamps keep their sign and
 *  mixed-case folds order by code unit, not by locale. */
test.serial("byUrgency: identical stamps are 0, distinct stamps order newest first by code unit", async () => {
  const { byUrgency } = await import("../shared/swarm");
  const s = (updated: string) => ({ needsYou: 0, working: 0, updated }) as never;
  expect(byUrgency(s("2026-01-01"), s("2026-01-01"))).toBe(0);
  // An unorderable stamp (NaN, the stamp-lane twin of a NaN count) satisfies
  // neither `<` nor `>` in either direction: it must read equal both ways,
  // never the old ternary's -1 both ways, which broke comparator
  // antisymmetry and made sort order depend on the compare sequence.
  expect(byUrgency(s(Number.NaN as never), s(Number.NaN as never))).toBe(0);
  expect(byUrgency(s(Number.NaN as never), s("2026-01-01"))).toBe(0);
  expect(byUrgency(s("2026-01-01"), s(Number.NaN as never))).toBe(0);
  expect(Math.sign(byUrgency(s("2026-01-02"), s("2026-01-01")))).toBe(-1);
  expect(Math.sign(byUrgency(s("2026-01-01"), s("2026-01-02")))).toBe(1);
  // Code-unit order: "Z" (0x5a) sorts before "t" (0x74), where localeCompare folds case.
  expect(Math.sign(byUrgency(s("2026-01-01T00:00:00t"), s("2026-01-01T00:00:00Z")))).toBe(-1);
  expect(Math.sign(byUrgency(s("2026-01-01T00:00:00Z"), s("2026-01-01T00:00:00t")))).toBe(1);
});

/** isSubagentTool first-letter gate: names the anchored case-insensitive alternation can
 *  never match (no leading s/i in any case) stay refused, odd-case spellings stay taken.
 *  Exercised through nativeSubagents, its only caller. */
test("nativeSubagents: odd-case spawn names taken, other tool names refused", () => {
  const raw = (callId: string, name: string) => ({
    item: { type: "tool_call", callId, name, status: "completed", detail: { type: "unknown", input: { agent_type: "explore" }, output: { summary: "ok" } } },
  });
  const out = nativeSubagents([raw("a", "Spawn_Subagent"), raw("b", "SPAWN_AGENT"), raw("c", "INVOKE_SUBAGENT"), raw("d", "read_file"), raw("e", "SendMessage"), raw("f", "search")]);
  expect(out.map((n) => n.callId)).toEqual(["a", "b", "c"]);
});

// Streaming encodeGif must stay byte-identical to the array form: the delay travels with its
// frame and the encoder consumes the reused canvas synchronously before the next frame is
// drawn, so one canvas replaces 150 copied frames with no output change. Bad streamed
// delays/pixel lengths refuse exactly as the array form's pre-checks did.
test.serial("encodeGif streamed form matches array form bytes and refuses bad delays/pixels", async () => {
  const { encodeGif, lzw } = await import("../server/gif");
  const a = new Uint8Array(8);
  const b = new Uint8Array(8).fill(5);
  const viaArray = encodeGif(4, 2, [a, b], [7, 300]);
  const viaStream = encodeGif(4, 2, () =>
    (function* () {
      yield [a, 7] as const;
      yield [b, 300] as const;
    })(),
  );
  expect(viaStream).toEqual(viaArray);
  expect(() => encodeGif(4, 2, () => (function* () { yield [a, 20.5] as const; })())).toThrow(RangeError);
  expect(() => encodeGif(4, 2, () => (function* () { yield [a, -1] as const; })())).toThrow(RangeError);
  expect(() => encodeGif(4, 2, () => (function* () { yield [new Uint8Array(3), 20] as const; })())).toThrow(RangeError);
  // Array form without delays keeps the old count-mismatch refusal, not a silent default.
  expect(() => encodeGif(4, 2, [a])).toThrow("GIF frame delay count (0) must match frame count (1)");
  // A pixel at/past the alphabet (8 with minSize 3) packed onto the clear code and
  // decoded to nothing — silent corruption. Both encode forms refuse it via lzw.
  expect(() => encodeGif(2, 2, [new Uint8Array([8, 0, 0, 0])], [20])).toThrow(RangeError);
  expect(() => encodeGif(2, 2, () => (function* () { yield [new Uint8Array([9, 0, 0, 0]), 20] as const; })())).toThrow(RangeError);
  expect(() => lzw(new Uint8Array([200]), 3)).toThrow(RangeError);
  expect(() => lzw(new Uint8Array([4]), 2)).toThrow(RangeError);
  expect([...lzw(new Uint8Array([7, 0, 7]), 3)]).toEqual([...lzw(new Uint8Array([7, 0, 7]), 3)]);
});

/**
 * Replay deadline: an identity-only `times` update (fresh array, same step)
 * must resume the in-flight timer on its original deadline, not restart the
 * step clock. The old effect re-armed the full delay on every `times`
 * identity change, and a live subscription hands a fresh array per update —
 * under a steady stream faster than the step delay playback never advanced
 * (each update cleared the pending step and started a new full-length one).
 * Resuming defers nothing: the step fires at scheduledAt+delayMs regardless of
 * how many identity updates intervened. A changed delay (speed/gaps/times
 * resolving differently for this step) is a new step and arms in full; an
 * already-passed deadline is due immediately rather than skipped.
 */
test.serial("replayStepDue: identity-only updates resume on the original deadline, changed delays re-arm", async () => {
  mock.module("react-native", () => reactNativeStub)
  mock.module("@getpaseo/plugin/client", () => pluginClientStub)
  mock.module("@getpaseo/plugin/client/ui", () => pluginUiStub)
  const { replayStepDelay, replayStepDue } = await import("../client/graph");
  // Even pacing: STEP_MS/speed, corrupt speed falls back to STEP_MS.
  expect(replayStepDelay(["a", "b"], 1, 2, false)).toBe(400);
  expect(replayStepDelay(["a", "b"], 1, 0, false)).toBe(800);
  // Real gaps: stepDelay clamps the gap (4s at 2x = 2s).
  expect(replayStepDelay(["2026-01-01T00:00:00Z", "2026-01-01T00:00:04Z"], 1, 2, true)).toBe(2000);
  expect(replayStepDelay(["2026-01-01T00:00:00Z", "2026-01-01T00:00:04Z"], 1, 2, false)).toBe(400);
  // Step scheduled at t=1000 with 800ms delay; identity updates at 1300/1600
  // resume with 500/200ms remaining — the step still fires at 1800, not 2400.
  expect(replayStepDue(1000, 800, 1300, 800)).toEqual({ due: false, remainingMs: 500 });
  expect(replayStepDue(1000, 800, 1600, 800)).toEqual({ due: false, remainingMs: 200 });
  expect(replayStepDue(1000, 800, 1799, 800)).toEqual({ due: false, remainingMs: 1 });
  // Due exactly at/past the deadline (e.g. suspended across it): fire now,
  // do not skip the step or re-arm a full delay.
  expect(replayStepDue(1000, 800, 1800, 800)).toEqual({ due: true, remainingMs: 0 });
  expect(replayStepDue(1000, 800, 5000, 800)).toEqual({ due: true, remainingMs: 0 });
  // Changed delay (speed toggle / real-gaps toggle / times changed for this
  // step): a new step arms its full new delay, even mid-flight.
  expect(replayStepDue(1000, 800, 1300, 400)).toEqual({ due: false, remainingMs: 400 });
  expect(replayStepDue(1000, 800, 1300, 1600)).toEqual({ due: false, remainingMs: 1600 });
  // Frozen-clock proof of the starvation interleaving: updates every 300ms
  // against an 800ms step. Restart-on-identity never fires (remaining is
  // always re-armed to 800); resume fires at the original deadline.
  let clock = 1000;
  let fired = false;
  for (let i = 0; i < 10 && !fired; i++) {
    clock += 300;
    const r = replayStepDue(1000, 800, clock, 800);
    if (r.due) fired = true;
    else expect(r.remainingMs).toBeLessThan(800);
  }
  expect(fired).toBe(true);
  expect(clock).toBeLessThanOrEqual(1900);
  // NaN delay/clock is due now, not a NaN timeout (`NaN <= 0` is false, so it used
  // to return {due:false, remainingMs:NaN}); an overflowed Infinity delay stays pending.
  expect(replayStepDue(1000, Number.NaN, 1000, Number.NaN)).toEqual({ due: true, remainingMs: 0 });
  expect(replayStepDue(Number.NaN, 800, 1000, 800)).toEqual({ due: true, remainingMs: 0 });
  expect(replayStepDue(1000, Infinity, 1000, Infinity)).toEqual({ due: false, remainingMs: Infinity });
});

/**
 * Client teardown: a second cleanup invocation (host reload racing unmount,
 * or a retry) must not re-run host unregistrations. The old returned cleanup
 * re-invoked every registration's cleanup on each call, so a double teardown
 * could unregister a registration the new contribute re-created under the
 * same id. The claim is synchronous and memoized: concurrent second callers
 * share the in-flight teardown, later callers get the settled outcome, and
 * the first failure still surfaces after every cleanup ran.
 */
test.serial("client cleanup: double invocation shares one teardown, first failure surfaces once", async () => {
  const { mock } = await import("bun:test");
  mock.module("react-native", () => reactNativeStub)
  mock.module("@getpaseo/plugin/client", () => pluginClientStub)
  mock.module("@getpaseo/plugin/client/ui", () => pluginUiStub)
  const { default: contribute } = await import("../index.client");
  const runs: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const reg = (id: string, fail?: Error) => async () => {
    runs.push(`start:${id}`);
    await gate;
    runs.push(`end:${id}`);
    if (fail) throw fail;
  };
  const client = {
    addScreen: (c: { id: string }) => reg(`screen:${c.id}`),
    addSidebarHeaderItem: (c: { id: string }) => reg(`side:${c.id}`),
    addCommandCenterItem: (c: { id: string }) => reg(`cmd:${c.id}`),
  };
  const cleanup = contribute(client as never) as () => Promise<void>;
  // Two overlapping teardowns: one shared run, both callers await the gate.
  const first = cleanup();
  const second = cleanup();
  expect(second).toBe(first);
  release();
  await Promise.all([first, second]);
  expect(runs.filter((r) => r.startsWith("start:"))).toHaveLength(4);
  // A late third call after settlement reuses the settled teardown too.
  await cleanup();
  expect(runs.filter((r) => r.startsWith("start:"))).toHaveLength(4);
  // Failure path: every cleanup runs, first failure surfaces, repeat shares it.
  const boom = new Error("boom");
  const runs2: string[] = [];
  const reg2 = (id: string, fail?: Error) => async () => {
    runs2.push(id);
    if (fail) throw fail;
  };
  const client2 = {
    addScreen: (c: { id: string }) => reg2(`screen:${c.id}`, c.id === "swarms" ? boom : undefined),
    addSidebarHeaderItem: (c: { id: string }) => reg2(`side:${c.id}`),
    addCommandCenterItem: (c: { id: string }) => reg2(`cmd:${c.id}`),
  };
  const cleanup2 = contribute(client2 as never) as () => Promise<void>;
  await expect(cleanup2()).rejects.toBe(boom);
  expect(runs2).toHaveLength(4);
  await expect(cleanup2()).rejects.toBe(boom);
  expect(runs2).toHaveLength(4);
});

// LZW final flush at a capacity boundary: the trailing byte was written without emit's growth
// check, so a stream ending exactly on 1024 bytes (seed 117, 900 bytes at minSize 7) lost its
// last byte and decoded truncated. The flush must grow first; length 1025 pins it.
// Length alone is false confidence: any corruption that also grows the buffer
// (or emits a padding byte) keeps length 1025 while decoding wrong. Round-trip
// through an independent decoder (same shape as tests/gif.test.ts unlzw) so a
// dropped or altered final byte fails on the decoded data, not just the size.
test.serial("lzw: final flush grows past an exactly-full buffer instead of dropping its byte", async () => {
  const { lzw } = await import("../server/gif");
  let s = (117 * 2246822519 + 900 * 31 + 7) >>> 0;
  const d = new Uint8Array(900);
  for (let i = 0; i < 900; i++) {
    s = (Math.imul(s, 1103515245) + 12345) >>> 0;
    d[i] = (s >>> 16) % 128;
  }
  const enc = lzw(d, 7);
  expect(enc.length).toBe(1025);
  // Independent decoder: a dropped final byte reads as truncated, a wrong
  // final byte decodes to a wrong tail — both fail here, not just on length.
  const minSize = 7;
  const clear = 1 << minSize;
  const eoi = clear + 1;
  let size = minSize + 1;
  let table: number[][] = [];
  const reset = () => {
    table = Array.from({ length: clear + 2 }, (_, i) => [i]);
    size = minSize + 1;
  };
  reset();
  const out: number[] = [];
  let pos = 0;
  let prev: number[] | null = null;
  const read = () => {
    if (pos + size > enc.length * 8) throw new Error("truncated LZW stream");
    const byteIdx = pos >> 3;
    const bitOff = pos & 7;
    let v = enc[byteIdx]! >> bitOff;
    if (bitOff + size > 8) {
      v |= enc[byteIdx + 1]! << (8 - bitOff);
      if (bitOff + size > 16) v |= enc[byteIdx + 2]! << (16 - bitOff);
    }
    pos += size;
    return v & ((1 << size) - 1);
  };
  for (;;) {
    const code = read();
    if (code === clear) { reset(); prev = null; continue; }
    if (code === eoi) break;
    const entry: number[] = code < table.length ? table[code]! : [...prev!, prev![0]!];
    out.push(...entry);
    if (prev) table.push([...prev, entry[0]!]);
    prev = entry;
    if (table.length === 1 << size && size < 12) size++;
  }
  expect(Uint8Array.from(out)).toEqual(d);
});

// replayCursor: the scrub/step clamp behind ReplayBar. NaN reads as live (never a cursor),
// -Infinity is the far-left end (first post, not live), +Infinity and >= total are live,
// negatives clamp to 0, and fractional positions round to the whole post slice/label show.
/**
 * Dedupe-vs-coalescing race (index.server.ts makePusher + watchSwarmSub): while a push is in
 * flight the pusher keeps only the newest pending snapshot, so a full-page event can be
 * overwritten before it is pushed. Committing the dedupe state at enqueue time then strands
 * the client: the next event carries "" for a page it never received and restoreNarratorPage
 * resurrects the previous page over the newest posts. Drive the real server handler with a
 * push gated on a deferred: page A delivers, page B and a same-page update queue behind it,
 * then the gate opens. The client must end on page B at the newest post count.
 */
test.serial("watch pusher: a coalesced full narrator page is never stranded behind a later empty-page sentinel", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const { watchSwarmSub, restoreNarratorPage } = await import("../shared/swarm");
  const { registerSwarmServer } = await import("../index.server");

  const root = mkdtempSync(join(tmpdir(), "swarm-race-"));
  const ac = new AbortController();
  type Ev = { swarm: { narratorPage: string | null; posts: unknown[] } | null; exchange: null };
  const delivered: Ev[] = [];
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((r) => {
    releaseFirst = r;
  });
  let pushCalls = 0;
  const push = async (ev: Ev) => {
    pushCalls++;
    if (pushCalls === 1) await firstGate;
    delivered.push(ev);
  };
  const handlers = new Map<string, (input: unknown, ctx: unknown) => unknown>();
  const server = { handle: (contract: { name: string }, fn: (input: unknown, ctx: unknown) => unknown) => handlers.set(contract.name, fn) };
  registerSwarmServer(server as never, { agyRoot: root, sendLogs: join(root, "send"), debounceMs: 5 });
  const fn = handlers.get(watchSwarmSub.name);
  if (!fn) throw new Error("watchSwarmSub not registered");

  const conv = "77777777-7777-4777-8777-777777777777";
  const dir = join(root, "antigravity-cli", "brain", conv, ".system_generated", "swarm");
  mkdirSync(dir, { recursive: true });
  const writeBoard = (posts: number, page: string) => {
    writeFileSync(
      join(dir, "members.json"),
      JSON.stringify({ title: "race", members: { coordinator: { conversation_id: conv, role: "Coordinator" } } }),
    );
    writeFileSync(
      join(dir, "board.jsonl"),
      Array.from({ length: posts }, (_, i) => JSON.stringify({ seq: i + 1, agent: "coordinator", text: `p${i + 1}`, time: "2026-12-10 10:00:00" })).join("\n") + "\n",
    );
    writeFileSync(join(dir, "view.html"), page);
  };

  writeBoard(1, "<p>A</p>");
  const done = Promise.resolve(fn({ id: `agy:antigravity-cli:${conv}` }, { paseo: {}, push, signal: ac.signal }));
  try {
    // Poll on the states under test (first push landed; the coalesced
    // latest board delivered) instead of fixed sleeps standing in for
    // debounce/fs-event timing: under load a guessed 60 ms may elapse
    // before the watcher has even seen the write, passing coincidentally.
    await waitFor(() => pushCalls >= 1, 5000, "first push delivered");
    expect(pushCalls).toBe(1);
    writeBoard(2, "<p>B</p>");
    writeBoard(3, "<p>B</p>");
    releaseFirst();
    await waitFor(() => (delivered.at(-1)?.swarm?.posts.length ?? 0) >= 3, 5000, "coalesced latest board delivered");
    expect(delivered.at(-1)?.swarm?.posts.length).toBe(3);
    expect(delivered.length).toBeGreaterThanOrEqual(2);
    let prev: (typeof delivered)[number] | undefined;
    let clientPage: string | null = null;
    for (const ev of delivered) {
      const restored = restoreNarratorPage(prev as never, ev as never) as unknown as (typeof delivered)[number];
      clientPage = restored.swarm?.narratorPage ?? null;
      prev = restored;
    }
    expect(clientPage).toBe("<p>B</p>");
  } finally {
    ac.abort();
    await done.catch(() => {});
    rmSync(root, { recursive: true, force: true });
  }
});

/**
 * Stale-prefetch-vs-watch race: a hover prefetch (`swarm.get`) snapshots page v1, the watch
 * then delivers the narrator's new page v2 (and a "" repeat), and the prefetch reply lands
 * last. The client must keep v2: accepting the stale full page would poison the restore
 * source, so the next "" repeat resurrects v1 over the newest board forever. The overview
 * stamp in each snapshot is the version that decides.
 */
test.serial("restoreNarratorPage: a late stale full page never overwrites a newer watch page", async () => {
  const { dedupeNarratorPage: dedupe, restoreNarratorPage: restore } = await import("../shared/swarm");
  const mk = (page: string | null, upd: string | null, asOf = 0) =>
    ({ swarm: { narratorPage: page, overview: upd === null ? null : { updatedAt: upd, asOfSeq: asOf }, posts: [] }, exchange: null }) as never;
  let prev = restore(undefined, mk("<p>v1</p>", "2026-01-01T00:00:00Z", 1));
  prev = restore(prev, mk("<p>v2</p>", "2026-01-02T00:00:00Z", 2));
  // Watch repeat of the same page arrives deduped as "" and restores from prev.
  const repeat = dedupe("<p>v2</p>", mk("<p>v2</p>", "2026-01-02T00:00:00Z", 3));
  prev = restore(prev, repeat.event);
  expect((prev as unknown as { swarm: { narratorPage: string } }).swarm.narratorPage).toBe("<p>v2</p>");
  // The stale prefetch reply (snapshot before v2) lands after the watch events.
  const afterStale = restore(prev, mk("<p>v1</p>", "2026-01-01T00:00:00Z", 1));
  expect((afterStale as unknown as { swarm: { narratorPage: string } }).swarm.narratorPage).toBe("<p>v2</p>");
  // The next deduped repeat still restores v2, not the stale v1.
  const repeat2 = dedupe("<p>v2</p>", mk("<p>v2</p>", "2026-01-02T00:00:00Z", 4));
  const final = restore(afterStale, repeat2.event);
  expect((final as unknown as { swarm: { narratorPage: string } }).swarm.narratorPage).toBe("<p>v2</p>");
  // A genuinely newer page still lands.
  const v3 = mk("<p>v3</p>", "2026-01-03T00:00:00Z", 5);
  expect(restore(final, v3)).toBe(v3 as never);
  // Unstamped snapshots (page without overview): the board head orders them.
  // A stale page taken at an earlier head must not overwrite the newer page
  // (the "" repeat after it would resurrect the stale one forever), while an
  // equal head (republished alone) or a later head still lands the incoming.
  const mkBare = (page: string, seqs: number[]) =>
    ({ swarm: { narratorPage: page, overview: null, posts: seqs.map((seq) => ({ seq })) }, exchange: null }) as never;
  const barePrev = restore(undefined, mkBare("<p>v2</p>", [3, 10]));
  const bareStale = restore(barePrev, mkBare("<p>v1</p>", [2, 3]));
  expect((bareStale as unknown as { swarm: { narratorPage: string } }).swarm.narratorPage).toBe("<p>v2</p>");
  const bareNewer = mkBare("<p>v3</p>", [3, 10, 11]);
  expect(restore(bareStale, bareNewer)).toBe(bareNewer as never);
  const bareEqual = mkBare("<p>v3</p>", [3, 10, 11]);
  expect(restore(bareNewer, bareEqual)).toBe(bareEqual as never);
  // One-sided stamps fall back to the head too: `final` is stamped with
  // empty posts (head 0), so an unstamped snapshot at head 0 orders nothing
  // against it and lands; at a later head it lands as newer.
  const unstamped = mkBare("<p>vx</p>", [3, 10, 11]);
  expect(restore(final, unstamped)).toBe(unstamped as never);
  const stampedOverBare = mk("<p>vy</p>", "2026-01-01T00:00:00Z", 1);
  // One-sided stamps still fall back to the head: bareStale keeps v2 at head
  // 10, stampedOverBare is at head 0, so its page is refused (its posts win
  // nothing better) and the result carries the kept page.
  const stampedRefused = restore(bareStale, stampedOverBare) as unknown as { swarm: { narratorPage: string } };
  expect(stampedRefused.swarm.narratorPage).toBe("<p>v2</p>");
});

test.serial("restoreNarratorPage: board head orders a stamped pair, never the narrator stamp alone", async () => {
  const { dedupeNarratorPage: dedupe, restoreNarratorPage: restore } = await import("../shared/swarm");
  const mk = (page: string, upd: string, asOf: number, seqs: number[]) =>
    ({ swarm: { narratorPage: page, overview: { updatedAt: upd, asOfSeq: asOf }, posts: seqs.map((seq) => ({ seq })) }, exchange: null }) as never;
  const pageOf = (e: unknown) => (e as unknown as { swarm: { narratorPage: string } }).swarm.narratorPage;
  // The stamp is narrator-written: updatedAt is the narrator's own clock
  // string and asOfSeq its declared board position (clamped to the read's
  // head). A stale snapshot can carry a NEWER stamp than the fresh page —
  // skewed clock, lagging asOfSeq at a shared updatedAt, clamp tie — while
  // its board predates the kept page's. Deciding on the stamp first accepts
  // the stale page and stamps it with the older head, so every later ""
  // repeat resurrects it over the fresh page. The head decides first.
  const fresh = restore(undefined, mk("<p>fresh</p>", "2026-01-01T00:00:00Z", 5, [30]));
  // Same updatedAt, stale asOfSeq higher, strictly earlier board head.
  const lagging = restore(fresh, mk("<p>stale</p>", "2026-01-01T00:00:00Z", 9, [10]));
  expect(pageOf(lagging)).toBe("<p>fresh</p>");
  expect((lagging as unknown as { swarm: { posts: { seq: number }[] } }).swarm.posts).toEqual([{ seq: 30 }]);
  // Newer updatedAt (skewed narrator clock), strictly earlier board head.
  const skewed = restore(fresh, mk("<p>stale</p>", "2026-01-02T00:00:00Z", 10, [10]));
  expect(pageOf(skewed)).toBe("<p>fresh</p>");
  // The next deduped repeat still restores fresh, not a resurrected stale.
  const repeat = dedupe("<p>fresh</p>", mk("<p>fresh</p>", "2026-01-01T00:00:00Z", 5, [30]));
  expect(pageOf(restore(skewed, repeat.event))).toBe("<p>fresh</p>");
  // Equal heads still order by the stamp: a same-head snapshot with an
  // older stamp refuses, a newer stamp lands (page republished alone).
  const sameHeadStale = restore(fresh, mk("<p>stale</p>", "2025-12-31T00:00:00Z", 5, [30]));
  expect(pageOf(sameHeadStale)).toBe("<p>fresh</p>");
  const republished = mk("<p>republished</p>", "2026-01-02T00:00:00Z", 5, [30]);
  expect(restore(fresh, republished)).toBe(republished as never);
  // A strictly later head lands whatever its stamp claims: the board never
  // moves backwards, so its page is the newer snapshot by construction.
  const laterHead = mk("<p>later</p>", "2025-12-31T00:00:00Z", 5, [40]);
  expect(restore(fresh, laterHead)).toBe(laterHead as never);
});

test.serial("restoreNarratorPage: a refused stale snapshot never wipes the live exchange", async () => {
  const { restoreNarratorPage: restore } = await import("../shared/swarm");
  const mk = (page: string, upd: string, asOf: number, seqs: number[], exchange: unknown) =>
    ({ swarm: { narratorPage: page, overview: { updatedAt: upd, asOfSeq: asOf }, posts: seqs.map((seq) => ({ seq })) }, exchange }) as never;
  const xchg = (at: number, patch: object = {}) => ({ text: "hi", at, reply: null, error: null, working: true, ...patch });
  const exOf = (e: unknown) => (e as unknown as { exchange: { at: number; reply: string | null; working: boolean } | null }).exchange;
  // Watch delivered the settled reply; a stale get snapshot (read before the
  // send settled) resolves after it and its page is refused. Its null
  // exchange predates the live one: accepting it wipes the reply, and no
  // later push need re-deliver it (pushes fire on change; the log did not
  // change again). The refused branch keeps prev's exchange with its page.
  const live = restore(undefined, mk("<p>v2</p>", "2026-01-02T00:00:00Z", 2, [2], xchg(2, { reply: "done", working: false })));
  const wiped = restore(live, mk("<p>v1</p>", "2026-01-01T00:00:00Z", 1, [1], null));
  expect(exOf(wiped)).toMatchObject({ at: 2, reply: "done" });
  // A still-working read of the same send predates the settled reply too.
  const workingRead = restore(live, mk("<p>v1</p>", "2026-01-01T00:00:00Z", 1, [1], xchg(2)));
  expect(exOf(workingRead)).toMatchObject({ at: 2, reply: "done", working: false });
  // An older send never supersedes a newer one, whatever its settle state.
  const olderSend = restore(live, mk("<p>v1</p>", "2026-01-01T00:00:00Z", 1, [1], xchg(1, { reply: "old", working: false })));
  expect(exOf(olderSend)).toMatchObject({ at: 2, reply: "done" });
  // But an exchange that genuinely supersedes prev's still lands on the
  // refused branch: a newer send, and the same send settling.
  const newerSend = xchg(3, { reply: "again", working: false });
  expect(exOf(restore(live, mk("<p>v1</p>", "2026-01-01T00:00:00Z", 1, [1], newerSend)))).toMatchObject({ at: 3, reply: "again" });
  const pending = restore(undefined, mk("<p>v2</p>", "2026-01-02T00:00:00Z", 2, [2], xchg(2)));
  const settled = xchg(2, { reply: "done", working: false });
  expect(exOf(restore(pending, mk("<p>v1</p>", "2026-01-01T00:00:00Z", 1, [1], settled)))).toMatchObject({ at: 2, reply: "done" });
  // An unusable stamp (non-integer `at` off the wire's count()) supersedes
  // nothing: the kept exchange stands rather than a coerced verdict landing.
  const garbage = restore(live, mk("<p>v1</p>", "2026-01-01T00:00:00Z", 1, [1], xchg(Number.NaN, { reply: "x", working: false })));
  expect(exOf(garbage)).toMatchObject({ at: 2, reply: "done" });
});

test.serial("replayCursor: NaN is live, -Infinity is first, fractions round whole", async () => {

  mock.module("react-native", () => reactNativeStub)
  mock.module("@getpaseo/plugin/client", () => pluginClientStub)
  mock.module("@getpaseo/plugin/client/ui", () => pluginUiStub)
  const { replayCursor } = await import("../client/graph");
  expect(replayCursor(Number.NaN, 10)).toBeNull();
  expect(replayCursor(Number.NEGATIVE_INFINITY, 10)).toBe(0);
  expect(replayCursor(Number.POSITIVE_INFINITY, 10)).toBeNull();
  expect(replayCursor(-3, 10)).toBe(0);
  expect(replayCursor(0, 10)).toBe(0);
  expect(replayCursor(2.4, 10)).toBe(2);
  expect(replayCursor(2.6, 10)).toBe(3);
  expect(replayCursor(9.6, 10)).toBeNull();
  expect(replayCursor(10, 10)).toBeNull();
  expect(replayCursor(0, 0)).toBeNull();
  // Degenerate totals have no cursor in [0, total): a negative press on an empty
  // timeline used to return 0 (v >= total is false for v=-5, total=0).
  expect(replayCursor(-5, 0)).toBeNull();
  expect(replayCursor(3, Number.NaN)).toBeNull();
  expect(replayCursor(3, -1)).toBeNull();
  expect(replayCursor(3, Number.POSITIVE_INFINITY)).toBeNull();
  expect(Object.is(replayCursor(-0.4, 10), -0)).toBe(false);
});

// Non-negative count schemas must normalise -0 to 0 (as countOf does server-side): -0 passes
// the int/nonnegative check but JSON.stringify(-0) is "0", so a stored -0 would flip under
// Object.is on the wire. Negative/fractional/unsafe counts stay refused.
test.serial("swarm count schemas: -0 normalises to 0, bad counts stay refused", async () => {
  const { exchange, seenRpc, swarmSummary } = await import("../shared/swarm");
  // Exact 0 on every lane: "not -0" alone passed a transform returning 7, and
  // a null mint on `previous` slipped its `Object.is` lane entirely.
  const seq = seenRpc.input.shape.seq.safeParse(-0);
  expect(seq.success).toBe(true);
  if (seq.success) {
    expect(seq.data).toBe(0);
    expect(Object.is(seq.data, -0), "seq exact lane").toBe(false);
  }
  const prev = seenRpc.output.shape.previous.safeParse(-0);
  expect(prev.success).toBe(true);
  if (prev.success) {
    expect(prev.data).toBe(0);
    expect(Object.is(prev.data ?? 0, -0), "previous exact lane").toBe(false);
  }
  const ex = exchange.safeParse({ text: "", at: -0, reply: null, error: null, working: false });
  expect(ex.success).toBe(true);
  if (ex.success) {
    expect(ex.data.at).toBe(0);
    expect(Object.is(ex.data.at, -0), "exchange.at exact lane").toBe(false);
  }
  const summary = { id: "x", source: "paseo", title: "t", workspace: "w", coordinator: "c", members: -0, working: 0, needsYou: 0, alerts: 0, posts: 0, updated: "", providers: [], party: [] };
  const parsed = swarmSummary.safeParse(summary);
  expect(parsed.success).toBe(true);
  if (parsed.success) {
    expect(parsed.data.members).toBe(0);
    expect(Object.is(parsed.data.members, -0), "members exact lane").toBe(false);
  }
  for (const bad of [-1, 1.5, Number.NaN, 2 ** 53]) {
    expect(seenRpc.input.shape.seq.safeParse(bad).success).toBe(false);
    expect(swarmSummary.safeParse({ ...summary, members: bad }).success).toBe(false);
  }
});

/** Positive-int identities in shared/swarm.ts (post/control/view seqs, board_post target,
 * progress total, sheet rows/cols/frameW/frameH) are safe integers like countOf/seqOf require:
 * past 2^53-1 `+1` no-ops and distinct seqs collapse, so `2**53` / `1e21` must refuse while
 * MAX_SAFE_INTEGER passes. Guards the documented safe-integer identity claim without leaning
 * on the installed zod version's int range. */
test.serial("swarm positive identities: MAX_SAFE_INTEGER passes, unsafe/fractional refuse", async () => {
  const { controlLine, member, overview, post, sheet, viewAction, viewRef } = await import("../shared/swarm");
  const MAX = Number.MAX_SAFE_INTEGER;
  const basePost = { from: "a", to: [], all: false, via: [], text: "", time: "", brief: false, channel: "" };
  expect(post.safeParse({ ...basePost, seq: MAX }).success).toBe(true);
  for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53, 1e21]) {
    expect(post.safeParse({ ...basePost, seq: bad }).success).toBe(false);
    expect(controlLine.safeParse({ seq: bad, from: "a", text: "", time: "", channel: "" }).success).toBe(false);
    expect(viewRef.safeParse({ seq: bad }).success).toBe(false);
    expect(viewAction.safeParse({ type: "board_post", target: bad, label: "x" }).success).toBe(false);
    expect(sheet.safeParse({ uri: "x", rows: bad === 0 ? 0 : 1, cols: 1, frameW: bad, frameH: 1 }).success).toBe(false);
  }
  expect(controlLine.safeParse({ seq: MAX, from: "a", text: "", time: "", channel: "" }).success).toBe(true);
  expect(viewRef.safeParse({ seq: MAX }).success).toBe(true);
  expect(viewRef.safeParse({ member: "a" }).success).toBe(true);
  expect(sheet.safeParse({ uri: "x", rows: MAX, cols: 1, frameW: MAX, frameH: 1 }).success).toBe(true);
  expect(sheet.safeParse({ uri: "x", rows: 1.5, cols: 1, frameW: 1, frameH: 1 }).success).toBe(false);
  const view = (total: number) => ({
    asOfSeq: 0, updatedAt: "", headline: "", goal: null, runningSummary: "", phase: null,
    attention: [], workstreams: [{ id: "w", title: "", owners: [], state: "queued", note: "", refs: [], actions: [], short: null, progress: { done: 0, total } }],
    threads: [], milestones: [], risks: [], feedbackAck: "", stale: false,
  });
  expect(overview.safeParse(view(MAX)).success).toBe(true);
  for (const bad of [0, 2 ** 53, 1e21, 1.5]) expect(overview.safeParse(view(bad)).success).toBe(false);
  const baseMember = { name: "a", role: "", model: "", state: "working", last: "", agentId: null, provider: "p", native: false, needsYou: false, support: false, alert: null, activity: "", channels: null };
  expect(member.safeParse({ ...baseMember, unread: MAX }).success).toBe(true);
  for (const bad of [-1, 0.5, 2 ** 53, 1e21]) expect(member.safeParse({ ...baseMember, unread: bad }).success).toBe(false);
});

/** Every count() lane in shared/swarm.ts, bit-compared: the -0 normalisation the
 *  swarm-count test above pins for seenRpc/exchange/swarmSummary.members must hold
 *  on the other count fields too (member.unread, overview phase index/total,
 *  workstream progress.done, the remaining swarmSummary counts), and the bad
 *  lanes must refuse on each. Dropping count()'s `v + 0` transform minting a
 *  stored -0 on one field passed the whole suite: JSON.stringify(-0) is "0", so
 *  the stored value flips under Object.is on the wire for that field only. */
test.serial("swarm count lanes: every count field normalises -0 and refuses bad lanes", async () => {
  const { member, overview, swarmSummary } = await import("../shared/swarm");
  const baseMember = { name: "a", role: "", model: "", state: "working", last: "", agentId: null, provider: "p", native: false, needsYou: false, support: false, alert: null, activity: "", channels: null };
  const unread = member.safeParse({ ...baseMember, unread: -0 });
  expect(unread.success).toBe(true);
  if (unread.success) {
    expect(unread.data.unread).toBe(0);
    expect(Object.is(unread.data.unread ?? 0, -0), "unread exact lane").toBe(false);
  }
  expect(member.safeParse({ ...baseMember, unread: Number.NaN }).success).toBe(false);
  expect(member.safeParse({ ...baseMember, unread: Number.POSITIVE_INFINITY }).success).toBe(false);
  const baseView = {
    asOfSeq: 0, updatedAt: "", headline: "", goal: null, runningSummary: "", phase: null,
    attention: [], threads: [], milestones: [], risks: [], feedbackAck: "", stale: false,
  };
  const ws = (done: number) => [{ id: "w", title: "", owners: [], state: "queued", note: "", refs: [], actions: [], short: null, progress: { done, total: 3 } }];
  const phaseView = overview.safeParse({ ...baseView, workstreams: ws(-0), phase: { label: "P", index: -0, total: -0 } });
  expect(phaseView.success).toBe(true);
  if (phaseView.success) {
    // Exact 0: Object.is(x,-0) is also false for null/7, so sign-only passed both.
    expect(phaseView.data.phase?.index).toBe(0);
    expect(phaseView.data.phase?.total).toBe(0);
    expect(phaseView.data.workstreams[0]?.progress?.done).toBe(0);
    expect(Object.is(phaseView.data.phase?.index ?? 0, -0), "phase.index exact lane").toBe(false);
    expect(Object.is(phaseView.data.phase?.total ?? 0, -0), "phase.total exact lane").toBe(false);
    expect(Object.is(phaseView.data.workstreams[0]?.progress?.done ?? 0, -0), "progress.done exact lane").toBe(false);
  }
  for (const bad of [-1, 1.5, Number.NaN, 2 ** 53, 1e21]) {
    expect(overview.safeParse({ ...baseView, workstreams: [], phase: { label: "P", index: bad, total: 3 } }).success, "phase.index " + String(bad)).toBe(false);
    expect(overview.safeParse({ ...baseView, workstreams: [], phase: { label: "P", index: 0, total: bad } }).success, "phase.total " + String(bad)).toBe(false);
    expect(overview.safeParse({ ...baseView, workstreams: ws(bad), phase: null }).success, "progress.done " + String(bad)).toBe(false);
  }
  const summary = { id: "x", source: "paseo", title: "t", workspace: "w", coordinator: "c", members: 0, working: -0, needsYou: -0, alerts: -0, posts: -0, updated: "", providers: [], party: [] };
  const parsed = swarmSummary.safeParse(summary);
  expect(parsed.success).toBe(true);
  if (parsed.success) {
    for (const k of ["working", "needsYou", "alerts", "posts"] as const) {
      expect(parsed.data[k], k + " exact lane").toBe(0);
      expect(Object.is(parsed.data[k], -0), k + " -0").toBe(false);
    }
  }
  for (const bad of [-1, 1.5, Number.NaN, 2 ** 53]) {
    expect(swarmSummary.safeParse({ ...summary, working: bad }).success).toBe(false);
    expect(swarmSummary.safeParse({ ...summary, posts: bad }).success).toBe(false);
  }
});

// The trailer byte flushed after the final EOI code must grow the output buffer like emit()
// does: when the packed stream ends exactly on a capacity boundary (1024/2048/4096...) with
// bits still pending, the unguarded write fell off the typed array (silently dropped) and the
// stream decoded truncated. This input (seed-pinned generator below) is one such exact-fit at
// minSize 6: pre-fix it encoded to 2048 bytes and a strict decoder threw "truncated"; fixed, it
// encodes to 2049 bytes and round-trips. Dropping either grow guard fails here.
test.serial("lzw: trailer flush grows a exactly-full output buffer instead of dropping its byte", async () => {
  const { lzw } = await import("../server/gif");
  const unlzwStrict = (bytes: Uint8Array, minSize: number): number[] => {
    const clear = 1 << minSize;
    const eoi = clear + 1;
    let size = minSize + 1;
    let table: number[][] = [];
    const out: number[] = [];
    const reset = () => {
      table = Array.from({ length: clear + 2 }, (_, i) => [i]);
      size = minSize + 1;
    };
    reset();
    let pos = 0;
    let prev: number[] | null = null;
    const read = () => {
      if (pos + size > bytes.length * 8) throw new Error("truncated");
      let v = 0;
      for (let i = 0; i < size; i++, pos++) v |= ((bytes[pos >> 3]! >> (pos & 7)) & 1) << i;
      return v;
    };
    for (;;) {
      const code = read();
      if (code === clear) {
        reset();
        prev = null;
        continue;
      }
      if (code === eoi) break;
      const entry: number[] = code < table.length ? table[code]! : [...prev!, prev![0]!];
      out.push(...entry);
      if (prev) table.push([...prev, entry[0]!]);
      prev = entry;
      if (table.length === (1 << size) && size < 12) size++;
    }
    return out;
  };
  // Generator as found: trial 1558 of the seed sweep (ms = 2 + trial % 7 cycles to 6),
  // truncated to the shortest failing prefix (13096 of the generated 13103 bytes).
  const next = lcg((1558 * 2654435761 + 6 * 97) >>> 0 || 1);
  const rnd = () => next() / 0x80000000;
  const len = 800 + Math.floor(rnd() * 16000);
  const alph = 2 + Math.floor(rnd() * Math.min(1 << 6, 8));
  const full = Uint8Array.from({ length: len }, () => Math.floor(rnd() * alph));
  const data = full.slice(0, 13096);
  expect(data.length).toBe(13096);
  const enc = lzw(data, 6);
  // Exact-fit guard: the pre-fix stream was exactly one 2048-byte capacity; the fixed stream
  // carries the trailer byte it used to drop. If the generator drifts, this fails loudly here
  // instead of silently testing an ordinary length.
  expect(enc.length).toBe(2049);
  expect(unlzwStrict(enc, 6)).toEqual([...data]);
});

test.serial("embed-art: refuses a Bun other than the .tool-versions pin (and a missing pin) instead of generating on the ambient toolchain", async () => {
  const { cpSync, mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const root = mkdtempSync(join(tmpdir(), "embed-pin-"));
  try {
    for (const d of ["assets", "scripts", "server", "shared"]) cpSync(join(import.meta.dir, "..", d), join(root, d), { recursive: true });
    cpSync(join(import.meta.dir, "..", "paseo-plugin.json"), join(root, "paseo-plugin.json"));
    const run = async () => {
      const proc = Bun.spawn(["bun", "scripts/embed-art.ts"], { cwd: root, stdout: "pipe", stderr: "pipe" });
      const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
      return { code, stderr };
    };
    writeFileSync(join(root, ".tool-versions"), "bun 9.9.9\n");
    const wrong = await run();
    expect(wrong.code).toBe(1);
    expect(wrong.stderr).toContain("9.9.9");
    expect(wrong.stderr).toContain(Bun.version);
    rmSync(join(root, ".tool-versions"));
    const missing = await run();
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain(".tool-versions");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test.serial("embed-art: a run waits out a live lock holder past the old 0.5s budget instead of failing", async () => {
  const { cpSync, existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const root = mkdtempSync(join(tmpdir(), "embed-lock-"));
  try {
    for (const d of ["assets", "scripts", "server", "shared"]) cpSync(join(import.meta.dir, "..", d), join(root, d), { recursive: true });
    cpSync(join(import.meta.dir, "..", "paseo-plugin.json"), join(root, "paseo-plugin.json"));
    cpSync(join(import.meta.dir, "..", ".tool-versions"), join(root, ".tool-versions"));
    const lockPath = join(root, "server", "art.ts.lock");
    writeFileSync(lockPath, String(process.pid) + "\n");
    const proc = Bun.spawn(["bun", "scripts/embed-art.ts"], { cwd: root, stdout: "pipe", stderr: "pipe" });
    // The run must have LIVED past the old 0.5 s budget still waiting
    // on the live holder before the release below is meaningful — poll
    // on its liveness (not a fixed 1.5 s guess): a run that died early
    // (the old budget bug) fails here at once, under any load.
    let procExited = false;
    void proc.exited.then(() => { procExited = true; });
    const waitedSince = performance.now();
    await waitFor(
      () => performance.now() - waitedSince > 1500 && !procExited,
      5000,
      "embed run still waiting on the live lock holder past the old 0.5s budget",
    );
    expect(existsSync(lockPath)).toBe(true);
    rmSync(lockPath, { force: true });
    const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
    expect(code, stderr).toBe(0);
    expect(readdirSync(join(root, "server")).filter((f) => f.includes(".lock") || f.includes(".tmp"))).toEqual([]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/** isSubagentTool first-letter gate (server/native.ts): the `charCodeAt(0) | 32`
 *  probe must equal the anchored case-insensitive alternation it guards for
 *  every first character, not only the ASCII s/i spellings the odd-case test
 *  above covers. The probe's `| 32` folds more codes onto s/i than the ASCII
 *  letters, and the regex's case fold in turn admits non-ASCII letters whose
 *  case mapping lands in the alternation (long s, dotless i): a gate edit that
 *  widened the probe (e.g. masking more bits) or a regex edit that dropped
 *  the `i` flag would silently reclassify a name starting with such a letter
 *  while every ASCII case still passed. Sweep every BMP first code through
 *  both the gate (via nativeSubagents, its only caller) and the regex
 *  reference; both must agree on all three names and on near-miss suffixes. */
test("nativeSubagents: first-letter gate equals the case-insensitive alternation at every BMP code", () => {
  const SUBAGENT_TOOL = /^(spawn_subagent|invoke_subagent|spawn_agent)$/i;
  const raw = (callId: string, name: string) => ({
    item: { type: "tool_call", callId, name, status: "completed", detail: { type: "unknown", input: { agent_type: "explore" }, output: { summary: "ok" } } },
  });
  const suffixes = ["pawn_subagent", "nvoke_subagent", "pawn_agent", "pawn_subagents", ""];
  for (let cp = 0; cp <= 0xffff; cp++) {
    const ch = String.fromCharCode(cp);
    const names = suffixes.map((s) => ch + s);
    const taken = new Set(nativeSubagents(names.map((name, i) => raw(`c${i}`, name))).map((n) => n.callId));
    names.forEach((name, i) => {
      expect(taken.has(`c${i}`), `cp ${cp.toString(16)} name ${JSON.stringify(name)}`).toBe(SUBAGENT_TOOL.test(name));
    });
  }
});

/** The clean-scan early return equals the replacements for every character that could flip it: whitespace, markup, surrogates. */
test("oneLine fast path equals its slow-path reference across the whitespace boundary", () => {
  const reference = (s: string, max = 96) => {
    max = Number.isFinite(max) ? Math.max(0, Math.floor(max)) : 0;
    if (!Number.isSafeInteger(max)) max = 0;
    const out = s.replace(/`([^`]+)`/g, "$1").replace(/\*\*([^*]+)\*\*/g, "$1").replace(/\s+/g, " ").trim();
    if (out.length <= max) return out;
    let cut = out.slice(0, Math.max(0, max - 1)).trimEnd();
    let last = cut.charCodeAt(cut.length - 1);
    while (last >= 0xd800 && last <= 0xdbff) { cut = cut.slice(0, -1).trimEnd(); last = cut.charCodeAt(cut.length - 1); }
    return cut + "…";
  };
  for (let cp = 0; cp <= 0x3000; cp++) {
    const ch = String.fromCharCode(cp);
    for (const s of ["a" + ch + "b", ch + "ab", "ab" + ch, "a" + ch + ch + "b"]) expect(oneLine(s), "cp " + cp.toString(16)).toBe(reference(s));
  }
  for (const s of ["`code` **bold**", "a\uD83D\uDE00b", "a \uD83D\uDE00  b", "  padded  label ", "a".repeat(94) + "\uD83D\uDE00" + "b".repeat(10)]) expect(oneLine(s)).toBe(reference(s));
});

/** isMarkdownName 9-char fold proof (client/raw.tsx): the in-place |32 arm must equal the
 * slice+toLowerCase reference on every BMP unit in every "markdown" slot, every pair of
 * ASCII-folding units in two slots (context folds), and the Kelvin lane (U+212A -> 'k',
 * which |32 alone misses). Fails on a missing Kelvin arm or a widened fold. */
// Explicit 30 s per-test timeout (bun default is 5 s): this full-BMP sweep
// takes ~3 s alone and over the default under `--parallel` load, so the
// runner kill read as the verdict instead of a fold mismatch. Same shape
// as tests/art.test.ts's explicit timeout for work under --parallel.
test.serial("isMarkdownName 9-char fold equals toLowerCase reference over the full BMP", async () => {
  mock.module("react-native", () => reactNativeStub);
  mock.module("@getpaseo/plugin/client", () => pluginClientStub);
  mock.module("@getpaseo/plugin/client/ui", () => pluginUiStub);
  const { isMarkdownName } = await import("../client/raw");
  const reference = (name: string) => {
    const dot = name.lastIndexOf(".");
    if (dot < 0) return false;
    const ext = name.slice(dot).toLowerCase();
    return ext === ".md" || ext === ".markdown";
  };
  for (const name of ["x.md", "x.MD", "x.markdown", "x.MARKDOWN", "x.txt", "x.mar\u212Adown"]) expect(isMarkdownName(name), name).toBe(reference(name));
  expect(isMarkdownName("x.mar\u212Adown")).toBe(true);
  const base = "markdown".split("");
  for (let cp = 0; cp <= 0xffff; cp++) {
    const ch = String.fromCharCode(cp);
    for (let slot = 0; slot < 8; slot++) {
      const chars = [...base];
      chars[slot] = ch;
      const name = "x." + chars.join("");
      expect(isMarkdownName(name), `U+${cp.toString(16)} slot ${slot}`).toBe(reference(name));
    }
  }
  const folders: number[] = [];
  for (let cp = 0; cp <= 0xffff; cp++) {
    const low = String.fromCharCode(cp).toLowerCase();
    if (low.length === 1 && low.charCodeAt(0) >= 97 && low.charCodeAt(0) <= 122) folders.push(cp);
  }
  for (let s1 = 0; s1 < 8; s1++) for (let s2 = s1 + 1; s2 < 8; s2++) for (const a of folders) for (const b of folders) {
    const chars = [...base];
    chars[s1] = String.fromCharCode(a);
    chars[s2] = String.fromCharCode(b);
    const name = "x." + chars.join("");
    expect(isMarkdownName(name), `pair ${s1}/${s2}`).toBe(reference(name));
  }
}, 30_000);

/**
 * Volatile-strip proof (scripts/embed-art.ts halvePalettedPng): shipped
 * sheets are volatile-free, so the studio artifact tests never ran the
 * span-concat branch — a span walk that kept volatile bytes, dropped a kept
 * chunk between two spans, or truncated the tail still passed every shipped
 * sheet. Rebuild the shipped artifact shape from the real camp.png plus
 * synthetic tIME/tEXt/iTXt/zTXt chunks at the start, middle and end, and
 * the stripped bytes must equal camp.png exactly (kept bytes verbatim,
 * including length/CRC), with malformed inputs still refusing. Non-vacuity:
 * the synthetic input really carries every volatile type and more bytes
 * than the output.
 *
 * False-confidence fix: the previous body defined its own `strip` replica and
 * asserted on the replica, so no edit to scripts/embed-art.ts could fail it.
 * halvePalettedPng is not exported (the script runs its publish on import),
 * so drive the real code end-to-end instead: plant a volatile-bearing PNG as
 * a sheet in a scratch assets tree, run the real scripts/embed-art.ts there,
 * and decode the published server/art.ts sheet back to bytes. The real walk
 * must strip every volatile chunk and keep the rest verbatim; a kept/dropped
 * chunk or truncated tail in production now fails here.
 */
test.serial("embed-art volatile strip removes every volatile chunk and keeps the rest verbatim", async () => {
  const { existsSync, mkdirSync, readFileSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { crc32: zlibCrc32 } = await import("node:zlib");
  const { scratchRoot, sweepScratch } = await import("./scratch");
  const pngChunk = (type: string, data: Buffer): Buffer => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, "ascii");
    data.copy(out, 8);
    out.writeUInt32BE(zlibCrc32(out.subarray(4, 8 + data.length)) >>> 0, 8 + data.length);
    return out;
  };
  const camp = readFileSync(join(import.meta.dir, "..", "assets", "art", "camp.png"));
  const timeChunk = pngChunk("tIME", Buffer.alloc(7));
  const textChunk = pngChunk("tEXt", Buffer.from("Creation Time\0now"));
  const itxtChunk = pngChunk("iTXt", Buffer.from("k\0\0\0\0v"));
  const ztxtChunk = pngChunk("zTXt", Buffer.from("k\0\0x"));
  const ihdrEnd = 8 + 12 + camp.readUInt32BE(8);
  const withVolatile = Buffer.concat([camp.subarray(0, ihdrEnd), timeChunk, textChunk, camp.subarray(ihdrEnd, camp.length - 12), itxtChunk, ztxtChunk, camp.subarray(camp.length - 12)]);
  expect(withVolatile.length).toBeGreaterThan(camp.length);
  for (const type of ["tIME", "tEXt", "iTXt", "zTXt"]) expect(withVolatile.includes(Buffer.from(type)), type).toBe(true);
  // Halving happens before the strip in embed-art, so the published sheet is
  // the halved camp, not camp itself. Compare against the unmodified camp
  // published through the same scratch tree: any volatile byte the real
  // strip keeps (or kept byte it drops) makes the two published sheets differ.
  const root = scratchRoot("embed-volatile-");
  try {
    const runPublish = async (sheetBytes: Buffer, tag: string) => {
      const tree = join(root, tag);
      mkdirSync(join(tree, "assets", "art"), { recursive: true });
      mkdirSync(join(tree, "server"), { recursive: true });
      mkdirSync(join(tree, "scripts"), { recursive: true });
      writeFileSync(join(tree, "assets", "art", "camp.png"), sheetBytes);
      // inn.png is required by BED_NAMES (publish refuses without it); copy
      // the plain inn so both runs differ only in camp's volatile chunks.
      writeFileSync(join(tree, "assets", "art", "inn.png"), readFileSync(join(import.meta.dir, "..", "assets", "art", "inn.png")));
      writeFileSync(join(tree, "assets", "art", "sheets.json"), "{}\n");
      // projectRoot() walks up from scripts/ for a non-empty paseo-plugin.json,
      // and the bun pin is read from <root>/.tool-versions: plant both.
      writeFileSync(join(tree, "paseo-plugin.json"), "{}\n");
      writeFileSync(join(tree, ".tool-versions"), readFileSync(join(import.meta.dir, "..", ".tool-versions"), "utf8"));
      writeFileSync(join(tree, "scripts", "embed-art.ts"), readFileSync(join(import.meta.dir, "..", "scripts", "embed-art.ts"), "utf8"));
      const proc = Bun.spawn(["bun", "scripts/embed-art.ts"], { cwd: tree, stdout: "pipe", stderr: "pipe" });
      const [code, out, err] = await Promise.all([
        proc.exited,
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]);
      expect(code, `${tag}: embed-art exited ${code}: ${out} ${err}`).toBe(0);
      const artSrc = readFileSync(join(tree, "server", "art.ts"), "utf8");
      const m = /BEDS(?::[^=]+)?=\s*\{[\s\S]*?"camp":\s*\{[^}]*uri:\s*"data:image\/png;base64,([^"]+)"/.exec(artSrc)
        ?? /"camp":\s*\{[^}]*uri:\s*"data:image\/png;base64,([^"]+)"/.exec(artSrc);
      expect(m, `${tag}: published camp sheet uri`).not.toBeNull();
      return Buffer.from(m![1]!, "base64");
    };
    const stripped = await runPublish(withVolatile, "volatile");
    const plain = await runPublish(camp, "plain");
    expect(existsSync(join(root, "volatile", "server", "art.ts"))).toBe(true);
    // Published bytes identical: volatile chunks stripped, kept chunks
    // (incl. length/CRC) verbatim, tail intact — through the real walk.
    expect(stripped.equals(plain), "volatile-bearing sheet publishes byte-identical to the plain sheet").toBe(true);
    for (const type of ["tIME", "tEXt", "iTXt", "zTXt"]) expect(stripped.includes(Buffer.from(type)), type).toBe(false);
  } finally {
    sweepScratch();
  }
});

// Numerics lane: embed-art's chunk walk decoded chunk types with "ascii",
// whose decode masks the high bit (0xC9 -> "I"), so a chunk typed
// [0xC9,"DAT"] classified as "IDAT" and its garbage payload joined the
// pixel stream (inflate refusal), and a "[0xD0,0xCC,0xC4,0xC5]" text chunk
// classified as "PLTE" (the halved IDAT spliced after it). Only genuinely
// letter-typed chunks may classify: with the latin1 decode the alias chunk
// rides through verbatim like any kept chunk. Pin through the real script
// in a scratch tree: the poisoned sheet publishes, carries the alias chunk
// byte-for-byte, and stripping it yields the plain sheet byte-for-byte.
test.serial("embed-art: a high-bit chunk-type alias of IDAT is kept verbatim, never joined to the pixel stream", async () => {
  const { existsSync, mkdirSync, readFileSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { crc32: zlibCrc32 } = await import("node:zlib");
  const { scratchRoot, sweepScratch } = await import("./scratch");
  const aliasChunk = (typeBytes: number[], data: Buffer): Buffer => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    Buffer.from(typeBytes).copy(out, 4);
    data.copy(out, 8);
    out.writeUInt32BE(zlibCrc32(out.subarray(4, 8 + data.length)) >>> 0, 8 + data.length);
    return out;
  };
  const camp = readFileSync(join(import.meta.dir, "..", "assets", "art", "camp.png"));
  const ihdrEnd = 8 + 12 + camp.readUInt32BE(8);
  // [0xC9,"DAT"] aliases "IDAT" and [0xD0,0xCC,0xC4,0xC5] aliases "PLTE"
  // under the old ascii decode (each byte AND 0x7f); neither is either type.
  const fakeIdat = aliasChunk([0xc9, 0x44, 0x41, 0x54], Buffer.from("GARBLEGARBLE"));
  const fakePlte = aliasChunk([0xd0, 0xcc, 0xc4, 0xc5], Buffer.from("PALEPALE"));
  const poisoned = Buffer.concat([camp.subarray(0, ihdrEnd), fakeIdat, fakePlte, camp.subarray(ihdrEnd)]);
  const root = scratchRoot("embed-alias-");
  try {
    const runPublish = async (sheetBytes: Buffer, tag: string) => {
      const tree = join(root, tag);
      mkdirSync(join(tree, "assets", "art"), { recursive: true });
      mkdirSync(join(tree, "server"), { recursive: true });
      mkdirSync(join(tree, "scripts"), { recursive: true });
      writeFileSync(join(tree, "assets", "art", "camp.png"), sheetBytes);
      writeFileSync(join(tree, "assets", "art", "inn.png"), readFileSync(join(import.meta.dir, "..", "assets", "art", "inn.png")));
      writeFileSync(join(tree, "assets", "art", "sheets.json"), "{}\n");
      writeFileSync(join(tree, "paseo-plugin.json"), "{}\n");
      writeFileSync(join(tree, ".tool-versions"), readFileSync(join(import.meta.dir, "..", ".tool-versions"), "utf8"));
      writeFileSync(join(tree, "scripts", "embed-art.ts"), readFileSync(join(import.meta.dir, "..", "scripts", "embed-art.ts"), "utf8"));
      const proc = Bun.spawn(["bun", "scripts/embed-art.ts"], { cwd: tree, stdout: "pipe", stderr: "pipe" });
      const [code, out, err] = await Promise.all([
        proc.exited,
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]);
      expect(code, `${tag}: embed-art exited ${code}: ${out} ${err}`).toBe(0);
      const artSrc = readFileSync(join(tree, "server", "art.ts"), "utf8");
      const m = /"camp":\s*\{[^}]*uri:\s*"data:image\/png;base64,([^"]+)"/.exec(artSrc);
      expect(m, `${tag}: published camp sheet uri`).not.toBeNull();
      return Buffer.from(m![1]!, "base64");
    };
    const published = await runPublish(poisoned, "poison");
    const plain = await runPublish(camp, "plain");
    expect(existsSync(join(root, "poison", "server", "art.ts"))).toBe(true);
    // Both alias chunks survive verbatim (type bytes and payload), so the
    // walk classified neither as IDAT/PLTE; removing exactly them (they
    // sit directly after IHDR, in order) reproduces the plain sheet.
    expect(published.includes(Buffer.from([0xc9, 0x44, 0x41, 0x54])), "alias IDAT type bytes kept verbatim").toBe(true);
    expect(published.includes(Buffer.from("GARBLEGARBLE")), "alias IDAT payload kept verbatim").toBe(true);
    expect(published.includes(Buffer.from([0xd0, 0xcc, 0xc4, 0xc5])), "alias PLTE type bytes kept verbatim").toBe(true);
    expect(published.includes(Buffer.from("PALEPALE")), "alias PLTE payload kept verbatim").toBe(true);
    const aliasSpan = fakeIdat.length + fakePlte.length;
    const rest = Buffer.concat([published.subarray(0, ihdrEnd), published.subarray(ihdrEnd + aliasSpan)]);
    expect(rest.equals(plain), "poisoned sheet minus its alias chunks is the plain sheet byte-for-byte").toBe(true);
  } finally {
    sweepScratch();
  }
});

// A lock left by a crash outlives its pid, which an unrelated process, or this run in a
// restarted container, can get. Such a lock must not be waited on.
test.serial("embed-art: a crashed run's lock is reclaimed when its pid now runs something else", async () => {
  const { cpSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } = await import("node:fs");
  const { tmpdir, uptime } = await import("node:os");
  const { join } = await import("node:path");
  const root = mkdtempSync(join(tmpdir(), "embed-reused-pid-"));
  try {
    for (const d of ["assets", "scripts", "server", "shared", "paseo-plugin.json", ".tool-versions"]) cpSync(join(import.meta.dir, "..", d), join(root, d), { recursive: true });
    const lockPath = join(root, "server", "art.ts.lock");
    const run = async (setup: string) => {
      const proc = Bun.spawn(["bash", "-c", `${setup}; exec bun scripts/embed-art.ts`], { cwd: root, stdout: "pipe", stderr: "pipe" });
      // Waiting on the lock would take 30 s and then fail.
      const timer = setTimeout(() => proc.kill(), 10_000);
      const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
      clearTimeout(timer);
      expect(code, stderr).toBe(0);
      expect(readdirSync(join(root, "server")).filter((f) => f.includes(".lock"))).toEqual([]);
    };
    // Written before the host's boot, by a pid that is live now.
    writeFileSync(lockPath, `${process.pid}\n`);
    const beforeBoot = Date.now() / 1000 - uptime() - 5;
    utimesSync(lockPath, beforeBoot, beforeBoot);
    await run(":");
    // Written since the boot, but before the run that now has the same pid.
    writeFileSync(join(root, "aged"), "");
    utimesSync(join(root, "aged"), Date.now() / 1000 - 5, Date.now() / 1000 - 5);
    await run("echo $$ > server/art.ts.lock; touch -r aged server/art.ts.lock");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

test.serial("embed-art: a missing backdrop sheet leaves server/art.ts alone", async () => {
  const { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const root = mkdtempSync(join(tmpdir(), "embed-no-bed-"));
  try {
    for (const d of ["assets", "scripts", "paseo-plugin.json", ".tool-versions"]) cpSync(join(import.meta.dir, "..", d), join(root, d), { recursive: true });
    rmSync(join(root, "assets", "art", "inn.png"));
    writeFileSync(join(root, "assets", "art", "sheets.json"), "{}\n");
    cpSync(join(import.meta.dir, "..", "server"), join(root, "server"), { recursive: true });
    const before = readFileSync(join(root, "server", "art.ts"), "utf8");
    const proc = Bun.spawn(["bun", "scripts/embed-art.ts"], { cwd: root, stdout: "pipe", stderr: "pipe" });
    const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
    expect(code).toBe(1);
    expect(stderr).toContain("inn.png");
    expect(readFileSync(join(root, "server", "art.ts"), "utf8")).toBe(before);
    // A sheet in another PNG format is named too. Byte 24 is the bit depth.
    const camp = readFileSync(join(root, "assets", "art", "camp.png"));
    camp[24] = 4;
    writeFileSync(join(root, "assets", "art", "camp.png"), camp);
    const wrong = Bun.spawnSync(["bun", "scripts/embed-art.ts"], { cwd: root });
    expect(wrong.exitCode).toBe(1);
    expect(wrong.stderr.toString()).toContain("camp.png: halve: expected an 8-bit paletted PNG");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// Empty-lock grace (settledLockStamp, scripts/embed-art.ts): the EPERM
// create-then-write fallback publishes an empty lock before its pid lands;
// a rival must out-wait that gap instead of reclaiming a live holder
// (rename-aside orphans the pid write, both processes then hold the lock).
// A crashed publisher's empty lock, still empty past the grace, reclaims.
test.serial("embed-art: an empty lock left by a crashed publisher is reclaimed, a filling one is waited out", async () => {
  const { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, watch, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const root = mkdtempSync(join(tmpdir(), "embed-empty-lock-"));
  try {
    for (const d of ["assets", "scripts", "server", "shared"]) cpSync(join(import.meta.dir, "..", d), join(root, d), { recursive: true });
    cpSync(join(import.meta.dir, "..", "paseo-plugin.json"), join(root, "paseo-plugin.json"));
    cpSync(join(import.meta.dir, "..", ".tool-versions"), join(root, ".tool-versions"));
    const lockPath = join(root, "server", "art.ts.lock");
    // Crashed publisher: empty forever. The run graces it (~1s), reclaims,
    // and embeds instead of wedging on a lock nobody holds.
    writeFileSync(lockPath, "");
    const crashed = Bun.spawn(["bun", "scripts/embed-art.ts"], { cwd: root, stdout: "pipe", stderr: "pipe" });
    const [crashedCode, crashedErr] = await Promise.all([crashed.exited, new Response(crashed.stderr).text()]);
    expect(crashedCode, crashedErr).toBe(0);
    expect(readdirSync(join(root, "server")).filter((f) => f.includes(".lock") || f.includes(".tmp") || f.includes(".stale"))).toEqual([]);
    // Filling publisher: empty at first read, pid lands well inside the
    // grace (a stalled fallback publisher). The rival must see the live
    // pid and wait, never rename the live claim aside (reclaim) and embed
    // concurrently. Sync on the rival's failed link attempt, not atime
    // (never moves on noatime mounts) or a fixed sleep (can overshoot the
    // 1 s grace under load): the rival unlinks its `.lock.tmp.` temp and
    // reads the claim with no await between, so once the watch reports the
    // temp gone the grace clock is running and the pid lands inside it. A
    // rival that reclaims the empty claim renames it to a `.stale.` name,
    // which the watch records.
    writeFileSync(lockPath, "");
    const staleSeen: string[] = [];
    let rivalTried = false;
    const watcher = watch(join(root, "server"), (_event, name) => {
      if (name?.includes(".stale.")) staleSeen.push(name);
      if (name?.startsWith("art.ts.lock.tmp.") && !existsSync(join(root, "server", name))) rivalTried = true;
    });
    const filling = Bun.spawn(["bun", "scripts/embed-art.ts"], { cwd: root, stdout: "pipe", stderr: "pipe" });
    try {
      await waitFor(() => rivalTried, 10_000, "rival tried to claim the lock");
      writeFileSync(lockPath, String(process.pid) + "\n");
      // The filler has landed the live pid; the rival must still be
      // WAITING on it (not reclaimed, not exited) when checked after a
      // lived interval past the pid landing: poll on liveness plus the
      // pid file, so an early reclaim/exit fails here under any load,
      // and spawn-startup delay cannot fake the wait (the interval
      // starts at the pid landing, which the rival must have observed).
      let fillingExited = false;
      void filling.exited.then(() => { fillingExited = true; });
      const pidLandedAt = performance.now();
      await waitFor(
        () =>
          performance.now() - pidLandedAt > 400 &&
          !fillingExited &&
          (() => { try { return readFileSync(lockPath, "utf8").trim().length > 0; } catch { return false; } })(),
        5000,
        "rival still waiting on the live pid after it lands",
      );
      watcher.close();
      expect(staleSeen, "rival renamed the live claim aside").toEqual([]);
      expect(existsSync(lockPath)).toBe(true);
      rmSync(lockPath, { force: true });
      const [fillCode, fillErr] = await Promise.all([filling.exited, new Response(filling.stderr).text()]);
      expect(fillCode, fillErr).toBe(0);
      expect(readdirSync(join(root, "server")).filter((f) => f.includes(".lock") || f.includes(".tmp") || f.includes(".stale"))).toEqual([]);
    } finally {
      watcher.close();
      filling.kill(); // a rival left waiting on the claim must not outlive the test
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// A fetchSheets caller that only joins an in-flight fetch did the waiting but
// its local `images` stayed empty, so it returned {} for work that landed:
// fewer results than cases passing silently. Pin both sides: the joiner gets
// the sheet it asked for (and no unasked sheet), the owner gets its own.
test.serial("fetchSheets: a join-only caller returns the sheets it joined for", async () => {
  const { mock } = await import("bun:test");
  mock.module("react-native", () => reactNativeStub);
  mock.module("@getpaseo/plugin/client", () => pluginClientStub)
  mock.module("@getpaseo/plugin/client/ui", () => pluginUiStub)
  const { fetchSheets } = await import("../client/art");
  const cache = new Map<string, unknown>();
  const client = {
    getQueryData: (k: readonly string[]) => cache.get(k[1]!),
    setQueryData: (k: readonly string[], v: unknown) => { cache.set(k[1]!, v); },
    setQueryDefaults: () => {},
  } as never;
  const sheet = { uri: "x", rows: 1, cols: 1, frameW: 1, frameH: 1 } as never;
  let release!: () => void;
  const gate = new Promise<void>((res) => { release = res; });
  // Signal the owner's fetch actually entered assets(), instead of sleeping
  // 10 ms and hoping: under load the joiner could start first and become the
  // owner (roles swapped), and both callers would still return the sheets
  // below, passing a test that never exercised a join.
  let markEntered!: () => void;
  const entered = new Promise<void>((res) => { markEntered = res; });
  const assetCalls: string[][] = [];
  const assets = async (input: { sheets?: string[] }) => {
    assetCalls.push([...(input.sheets ?? [])]);
    markEntered();
    await gate;
    const images: Record<string, unknown> = {};
    for (const n of input.sheets ?? []) images[n] = sheet;
    return { images } as never;
  };
  const owner = fetchSheets(client, assets as never, ["mage", "rogue"]);
  await entered;
  const joiner = fetchSheets(client, assets as never, ["mage"]);
  release();
  const [owned, joined] = await Promise.all([owner, joiner]);
  // One wire fetch, by the owner, for both owner sheets: the joiner joined
  // that fetch instead of becoming a second owner sending ["mage"] itself.
  expect(assetCalls).toEqual([["mage", "rogue"]]);
  expect(Object.keys(owned).sort()).toEqual(["mage", "rogue"]);
  expect(Object.keys(joined)).toEqual(["mage"]);
  expect(joined.mage).toBe(sheet);
  expect(cache.get("mage")).toBe(sheet);
});
