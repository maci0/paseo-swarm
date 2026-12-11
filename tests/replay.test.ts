import { readFileSync } from "node:fs";
import { join } from "node:path";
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

test("span and one-line clipping stay in their unit at the boundaries", async () => {
  const { mock } = await import("bun:test");
  // Superset mock (same shape as render.test.ts): registering a partial react-native leaks
  // into later files that import the real module's named exports.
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
  const { fmtSpan } = await import("../client/common");
  const { oneLine } = await import("../server/native");
  // 59.5s rounds to a minute, not "60s"; just below still reads as seconds.
  expect(fmtSpan(59_500)).toBe("1m");
  expect(fmtSpan(59_499)).toBe("59s");
  expect(fmtSpan(5_000)).toBe("5s");
  expect(fmtSpan(Number.NaN)).toBe("");
  // A non-positive clip length must not return (nearly) the whole string.
  expect(oneLine("hello world", 0)).toBe("…");
  expect(oneLine("hello world", -3)).toBe("…");
  expect(oneLine("hello world", 5)).toBe("hell…");
  // Fast path: already-normalized short labels pass through; anything the transforms would
  // touch (markup, whitespace runs, edge space) still goes the full way.
  expect(oneLine("Read lexer.rs")).toBe("Read lexer.rs");
  expect(oneLine("  padded  label ")).toBe("padded label");
  expect(oneLine("a\tb  c")).toBe("a b c");
  expect(oneLine("`code` **bold**")).toBe("code bold");
});

test("overview counts: unsafe/fractional counts rejected, as_of_seq clamped to head", async () => {
  const { sanitizeView } = await import("../server/overview");
  const roster = new Set(["a"]);
  const ws = (extra: object) =>
    sanitizeView({ workstreams: [{ id: "w", title: "t", refs: [{ seq: 1 }], ...extra }] }, roster, 13)?.workstreams[0]?.progress;
  expect(ws({ progress: { done: 1, total: 1e21 } })).toBeNull();
  expect(ws({ progress: { done: 2.9, total: 3.9 }, note: "3/4 done" })).toEqual({ done: 3, total: 4 });
  expect(ws({ progress: 42.4 })).toEqual({ done: 42, total: 100 });
  expect(sanitizeView({ phase: { label: "x", index: 2.9, total: 3.9 } }, roster, 13)?.phase).toEqual({ label: "x", index: 0, total: 0 });
  expect(sanitizeView({ as_of_seq: 999 }, roster, 13)?.asOfSeq).toBe(13);
  expect(sanitizeView({ as_of_seq: 1e21 }, roster, 13)?.asOfSeq).toBe(0);
  const cited = sanitizeView(
    JSON.parse('{"attention":[{"id":"a","kind":"fyi","severity":"low","title":"","why":"","refs":[{"seq":9007199254740993}],"actions":[]}]}'),
    roster,
    2 ** 53,
  );
  expect(cited?.attention).toEqual([]);
});

test("readView snapshots the roster: a fileOk that mutates it mid-parse cannot poison the memo", async () => {
  const { readView } = await import("../server/overview");
  // The file action is consulted after the member ref is admitted; deleting
  // "b" from the caller's set inside fileOk must not let the stored memo key
  // ({a}) describe a parse made against {a,b} — the next call with {a} would
  // then serve refs to the gone member forever.
  const path = `mem:roster-snap-${Date.now()}`;
  const text = JSON.stringify({
    attention: [
      { id: "a1", kind: "fyi", severity: "low", title: "f", why: "", refs: [{ member: "b" }], actions: [{ type: "file", target: "/brain/x" }] },
    ],
  });
  const roster: Set<string> = new Set(["a", "b"]);
  let flipped = false;
  const first = readView(path, text, roster, 13, () => {
    if (!flipped) {
      flipped = true;
      roster.delete("b");
    }
    return false;
  });
  // The parse itself runs against the entry snapshot, so b's ref is admitted once...
  expect(first?.attention.map((a) => a.id)).toEqual(["a1"]);
  // ...but the memo key must describe that same snapshot: with roster now {a},
  // a fresh judgement drops the item instead of serving the cached ref.
  expect(readView(path, text, roster, 13, () => false)?.attention).toEqual([]);
});

test("stale view equals a fresh parse at the same head/roster, degenerate heads included", async () => {
  const { readView, sanitizeView } = await import("../server/overview");
  // Mixed refs and owners: a shrunk roster must prune per-ref/per-owner like a
  // fresh parse, not drop the whole item (every-ref gate) or keep gone owners.
  const raw = {
    as_of_seq: 5,
    attention: [
      {
        id: "a", kind: "fyi", severity: "low", title: "t", why: "",
        refs: [{ seq: 2 }, { member: "b" }],
        actions: [{ type: "file", target: "/brain/x" }, { type: "board_post", target: 3 }, { type: "open_conv", target: "b" }, { type: "url", target: "https://ex.com/p" }],
      },
    ],
    workstreams: [{ id: "w", title: "t", refs: [{ seq: 1 }], owners: ["a", "b"], state: "active", note: "", progress: null, short: null }],
    threads: [{ id: "t", title: "th", goal: "", now: "", workstreams: ["w", "gone"] }],
    milestones: [{ id: "m", text: "ms", refs: [{ member: "b" }] }],
  };
  const path = `mem:stale-eq-${Date.now()}`;
  expect(readView(path, JSON.stringify(raw), new Set(["a", "b"]), 13, () => true)?.stale).toBe(false);
  for (const head of [NaN, -3, 2.9, 1e21, Infinity, 0, 2, 13]) {
    for (const fileOk of [() => true, () => false]) {
      const freshView = sanitizeView(raw, new Set(["a"]), head, fileOk);
      expect(freshView).not.toBeNull();
      expect(readView(path, "{torn", new Set(["a"]), head, fileOk)).toEqual({ ...freshView!, stale: true });
    }
  }
  // -0 is a count of zero, not a signed zero downstream arithmetic can distinguish.
  const pz = sanitizeView({ workstreams: [{ id: "w", title: "t", refs: [{ seq: 1 }], progress: -0 }] }, new Set(["a"]), 13)?.workstreams[0]?.progress;
  expect(pz).toEqual({ done: 0, total: 100 });
  expect(Object.is(pz?.done, -0)).toBe(false);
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
  // Empty name takes the hash fallback (2166136261 % 18 === 7): pin the exact class, not mere definedness.
  expect(characterFor("", "lead")).toBe("knight");
  // Every BY_ROLE branch beats the hash, and the coordinator is always commander, even with a keyword name.
  expect(characterFor("test-runner", "lead")).toBe("alchemist");
  expect(characterFor("doc-writer", "lead")).toBe("scholar");
  expect(characterFor("monitor-1", "lead")).toBe("automaton");
  expect(characterFor("crack-1", "lead")).toBe("rogue");
  expect(characterFor("ui-design", "lead")).toBe("bard");
  expect(characterFor("plan-bot", "lead")).toBe("mage");
  expect(characterFor("build-bot", "lead")).toBe("engineer");
  expect(characterFor("verifier", "verifier")).toBe("commander");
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
  // Many posts: an early addressed reply does not answer a later re-ask, a via reply does,
  // and a reply before the ask never answers it (the latest-reply index must look past both).
  const many: unknown[] = [p(1, "b", ["a"], "early"), ask, p(3, "b", ["coord"], "busy"), p(4, "b", [], "note", true)];
  expect([...boardModel(swarm(many)).waiting]).toEqual([["a", { on: "b", seq: 1 }]]);
  expect([...boardModel(swarm([...many, { ...p(5, "b", [], "ok"), via: ["a"] }])).waiting]).toEqual([]);
  expect([...boardModel(swarm([...many, p(5, "b", ["a"], "sure")])).waiting]).toEqual([]);
});

test("native subagents: a merged row's discarded fields never replace the kept ones", async () => {
  const { nativeSubagents } = await import("../server/native");
  const raw = (status: string, ts: string, input: object, output: object) => ({
    item: { type: "tool_call", callId: "r", name: "spawn_subagent", status, detail: { input: JSON.stringify(input), output: JSON.stringify(output) } },
    timestamp: ts,
  });
  // First row carries kind/description; later rows' JSON (even when it parses to other
  // values) must not overwrite them; between two terminal rows the later result wins.
  expect(nativeSubagents([
    raw("completed", "2026-12-11T10:00:01Z", { subagent_type: "scout", description: "look" }, { summary: "found" }),
    raw("completed", "2026-12-11T10:00:02Z", { subagent_type: "other", description: "changed" }, { summary: "changed too" }),
  ])).toEqual([
    { callId: "r", kind: "scout", description: "look", status: "completed", actions: 0, time: "2026-12-11T10:00:01Z", endTime: "2026-12-11T10:00:02Z", result: "changed too" },
  ]);
  // A stale running row after a completed one: kept result stands, status stays completed.
  const after = nativeSubagents([
    raw("completed", "2026-12-11T10:00:05Z", { subagent_type: "scout", description: "look" }, { summary: "done" }),
    raw("running", "2026-12-11T10:00:01Z", { description: "stale" }, { summary: "stale result" }),
  ]);
  expect(after[0]?.status).toBe("completed");
  expect(after[0]?.result).toBe("done");
  // SendMessage is still not a subagent; an oddly-cased spawn name still is.
  expect(nativeSubagents([{ item: { type: "tool_call", callId: "s", name: "SendMessage", detail: { type: "sub_agent", subAgentType: "X" } }, timestamp: "" }])).toEqual([]);
  expect(nativeSubagents([{ item: { type: "tool_call", callId: "s", name: "SPAWN_SUBAGENT", detail: { input: { description: "d" } } }, timestamp: "" }])[0]?.description).toBe("d");
});

test("boardModel attention refs: first member ref and first resolvable seq ref win, in either order", async () => {
  const { boardModel } = await import("../shared/tasks");
  const mem = (name: string, state: string, alert: string | null = null) => ({
    name, role: "", model: "", state, last: "", agentId: name, provider: "", native: false, needsYou: false, support: false, alert, activity: "", unread: null, channels: null,
  });
  const post = (seq: number, from: string, text: string) => ({ seq, from, to: [] as string[], all: false, via: [] as string[], text, time: "", brief: false, channel: "" });
  const swarmWith = (refs: unknown[]) =>
    ({
      id: "x", source: "paseo", title: "t", workspace: "", coordinator: "coord", goal: null, plan: null,
      overview: { asOfSeq: 9, updatedAt: "", headline: "", goal: null, runningSummary: "", phase: null,
        attention: [{ id: "1", kind: "decision", severity: "high", title: "", why: "", refs, actions: [] }],
        workstreams: [], threads: [], milestones: [], risks: [], feedbackAck: "", stale: false },
      members: [mem("coord", "working"), mem("a", "working"), mem("b", "working"), mem("dead", "killed", "quota")],
      posts: [post(2, "b", "note"), post(3, "a", "note")], controls: [],
    }) as never;
  // member ref before seq ref: member names the waiter, seq ref supplies the seq.
  expect([...boardModel(swarmWith([{ member: "a" }, { seq: 2 }])).waiting]).toEqual([["a", { on: "coord", seq: 2 }]]);
  // seq ref first, member second: same picks.
  expect([...boardModel(swarmWith([{ seq: 3 }, { member: "b" }])).waiting]).toEqual([["b", { on: "coord", seq: 3 }]]);
  // Unresolvable seq refs are skipped for the next seq ref; a killed member is not a waiter,
  // and the coordinator is never its own waiter.
  expect([...boardModel(swarmWith([{ seq: 99 }, { seq: 2 }, { member: "a" }])).waiting]).toEqual([["a", { on: "coord", seq: 2 }]]);
  expect([...boardModel(swarmWith([{ member: "dead" }, { seq: 2 }])).waiting]).toEqual([]);
  expect([...boardModel(swarmWith([{ member: "coord" }, { seq: 2 }])).waiting]).toEqual([]);
  // No member ref: the post's author waits, at that post's seq. No refs at all: nobody waits.
  expect([...boardModel(swarmWith([{ seq: 2 }])).waiting]).toEqual([["b", { on: "coord", seq: 2 }]]);
  expect([...boardModel(swarmWith([])).waiting]).toEqual([]);
});

test("art: every cast class and scene the UI draws ships an embedded sheet", async () => {
  const { CHARACTERS } = await import("../shared/cast");
  const { ART, BEDS } = await import("../server/art");
  for (const name of [...CHARACTERS, "commander", "bubbles", "campfire", "chest"]) {
    const sheet = ART[name];
    if (!sheet) throw new Error(`${name}: missing embedded sheet`);
    expect(sheet.uri.startsWith("data:image/png;base64,"), name).toBe(true);
    // Not just the data: prefix — the payload must decode to a real PNG (magic bytes), or a
    // corrupt/truncated embed that no browser can draw would still pass the prefix check.
    // Full 8-byte signature, not the first 4: a truncated/shifted payload sharing the
    // first 4 bytes would still draw nothing.
    const bytes = Buffer.from(sheet.uri.slice("data:image/png;base64,".length), "base64");
    expect([...bytes.subarray(0, 8)], name).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect([sheet.frameW > 0, sheet.frameH > 0], name).toEqual([true, true]);
  }
  // The backdrops ride their own RPC so first paint never waits on them; they ship halved.
  for (const name of ["camp", "inn"]) {
    expect(ART[name], name).toBeUndefined();
    const sheet = BEDS[name];
    if (!sheet) throw new Error(`${name}: missing embedded backdrop`);
    expect(sheet.uri.startsWith("data:image/png;base64,"), name).toBe(true);
    expect([sheet?.rows, sheet?.cols, sheet?.frameW, sheet?.frameH], name).toEqual([1, 1, 480, 270]);
  }
  for (const name of [...CHARACTERS, "commander"]) expect([ART[name]?.rows, ART[name]?.cols], name).toEqual([3, 4]);
  // Scene sheets have their own fixed grids (bubbles 1x6 strip, camp/inn single frames): pin them,
  // so a swapped or regenerated sheet with the wrong grid fails instead of drawing garbled frames.
  expect(["bubbles", "campfire", "chest"].map((n) => [ART[n]?.rows, ART[n]?.cols])).toEqual([[1, 6], [1, 4], [1, 4]]);
  // Backdrops moved to BEDS (asserted absent from ART above), so pin their grids there.
  expect(["camp", "inn"].map((n) => [BEDS[n]?.rows, BEDS[n]?.cols])).toEqual([[1, 1], [1, 1]]);
  // The halving refuses interlaced sources (see scripts/embed-art.ts); pin the premise here
  // so an interlaced re-export fails the proof instead of the stride walk scrambling it.
  for (const name of ["camp", "inn"] as const) {
    const source = readFileSync(join(import.meta.dir, "..", "assets", "art", `${name}.png`));
    expect(source[28], name).toBe(0);
  }
});

test("briefs: an at-name opening names the maximal word-char run, hyphen included", async () => {
  const { boardModel } = await import("../shared/tasks");
  const p = (seq: number, from: string, to: string[], text: string) => ({ seq, from, to, all: false, via: [] as string[], text, time: "", brief: true, channel: "" });
  const member = (name: string) => ({
    name, role: "", model: "", state: "working", last: "", agentId: name, provider: "", native: false, needsYou: false, support: false, alert: null, activity: "", unread: null, channels: null,
  });
  const swarm = (posts: unknown[]) =>
    ({
      id: "x", source: "paseo", title: "t", workspace: "", coordinator: "coord", goal: null, plan: null, overview: null,
      members: [member("coord"), member("parser"), member("parser-2")], posts, controls: [],
    }) as never;
  const model = boardModel(swarm([
    p(1, "coord", ["parser-2"], "@parser-2 Build the lexer. Extra detail follows here."),
    p(2, "coord", ["parser"], "@parser-2x Write other things. Extra detail follows here."),
    p(3, "coord", ["parser"], "@parser Write the parser. Extra detail follows here."),
  ]));
  expect(model.titles.get("parser-2")).toBe("Build the lexer");
  expect(model.titles.get("parser")).toBe("Write the parser");
  const lone = boardModel(swarm([
    p(1, "coord", ["parser"], "You are a parser. Lone brief sentence here."),
    p(2, "coord", ["parser"], "@parser Write the parser. Extra detail follows here."),
  ]));
  expect(lone.titles.get("parser")).toBe("Write the parser");
});

test("memo comparators: a group header keys on group identity; a chip needs the same press target", async () => {
  const { mock } = await import("bun:test");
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
  mock.module("@getpaseo/plugin/client", () => ({
    useActionScope: () => null,
    useRpc: () => async () => ({}),
    useSubscription: () => ({ status: "pending" }),
    useQuery: () => ({}),
    useMutation: () => ({}),
    useQueryClient: () => ({}),
  }));
  mock.module("@getpaseo/plugin/client/ui", () => ({ FlatList: () => null, HtmlFrame: () => null, Markdown: () => null, ScrollView: () => null, SidebarRow: () => null }));
  const { workspaceHeaderPropsEqual } = await import("../client/screens");
  const { chipPropsEqual } = await import("../client/common");
  const group = [{ working: 1, needsYou: 2 }];
  const base = { colors: {} as never, name: "ws", swarms: group as never, open: true, onToggle: () => {} };
  expect(workspaceHeaderPropsEqual(base, { ...base, onToggle: () => {} })).toBe(true);
  expect(workspaceHeaderPropsEqual(base, { ...base, swarms: [...group] as never })).toBe(false);
  expect(workspaceHeaderPropsEqual(base, { ...base, open: false })).toBe(false);
  expect(workspaceHeaderPropsEqual(base, { ...base, name: "other" })).toBe(false);
  const press = () => {};
  const chip = { colors: {} as never, label: "x", onPress: press, on: true };
  expect(chipPropsEqual(chip, { ...chip })).toBe(true);
  expect(chipPropsEqual(chip, { ...chip, onPress: () => {} })).toBe(false);
  expect(chipPropsEqual(chip, { ...chip, on: false })).toBe(false);
  expect(chipPropsEqual(chip, { ...chip, label: "y" })).toBe(false);
});

test("richPropsEqual keys the memo on handler identity, not handler presence", async () => {
  // Proof owed by Rich's memo skip (client/rich.tsx richPropsEqual): a fresh closure over
  // the SAME handler is safe to skip (true), a handler bound to a DIFFERENT target must
  // re-render (false) or the old press target stays wired in, and a fresh blocks/colors
  // identity must re-render even with the same handlers. A presence-only comparator
  // (onMention != null) passes the first claim and fails the different-target one, so
  // this is the test that fails if the identity compare is weakened.
  const { mock } = await import("bun:test");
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
  const { richPropsEqual } = await import("../client/rich");
  const colors = {} as never;
  const blocks = [{ kind: "para", spans: [] }] as never;
  const mentionA = () => {};
  const mentionB = () => {};
  const refA = () => {};
  const refB = () => {};
  const base = { colors, blocks, links: { onMention: mentionA, onRef: refA } };
  // Fresh links object, same handler identities: memo may skip.
  expect(richPropsEqual(base, { colors, blocks, links: { onMention: mentionA, onRef: refA } })).toBe(true);
  expect(richPropsEqual(base, base)).toBe(true);
  // Same handler presence, different press target: must re-render.
  expect(richPropsEqual(base, { colors, blocks, links: { onMention: mentionB, onRef: refA } })).toBe(false);
  expect(richPropsEqual(base, { colors, blocks, links: { onMention: mentionA, onRef: refB } })).toBe(false);
  // Handler dropped or added: must re-render.
  expect(richPropsEqual(base, { colors, blocks, links: { onRef: refA } })).toBe(false);
  expect(richPropsEqual({ colors, blocks }, base)).toBe(false);
  // Fresh content identity with the same handlers: must re-render.
  expect(richPropsEqual(base, { colors: {} as never, blocks, links: base.links })).toBe(false);
  expect(richPropsEqual(base, { colors, blocks: [...blocks] as never, links: base.links })).toBe(false);
});

test("postCounts: one-pass counts equal the per-member reference at scale", async () => {
  const { mock } = await import("bun:test");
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
  mock.module("@getpaseo/plugin/client", () => ({
    useActionScope: () => null,
    useRpc: () => async () => ({}),
    useSubscription: () => ({ status: "pending" }),
    useQuery: () => ({}),
    useMutation: () => ({}),
    useQueryClient: () => ({}),
  }));
  mock.module("@getpaseo/plugin/client/ui", () => ({ FlatList: () => null, HtmlFrame: () => null, Markdown: () => null, ScrollView: () => null, SidebarRow: () => null }));
  const { postCounts } = await import("../client/members");
  const { calls } = await import("../shared/replay");
  // Deterministic pseudo-random fixture (LCG): 40 members x 600 posts with outsiders,
  // duplicate mentions, via links and @all posts. The one-pass postCounts must equal
  // the per-member reference exactly, including duplicate member names.
  // BigInt LCG: seed*1103515245 exceeds 2^53 by the second step, so the double
  // recurrence silently loses low bits and stops being the claimed LCG (still
  // deterministic, but a different, correlated sequence than the fixture states).
  let seed = 42n;
  const rand = () => {
    seed = (seed * 1103515245n + 12345n) % 2147483648n;
    return Number(seed) / 2147483648;
  };
  const names = Array.from({ length: 40 }, (_, i) => `m${i}`);
  const pool = [...names, "outsider-a", "outsider-b"];
  const pick = () => pool[Math.floor(rand() * pool.length)]!;
  const posts = Array.from({ length: 600 }, (_, i) => ({
    seq: i + 1,
    from: pick(),
    to: [pick(), pick()],
    via: rand() < 0.3 ? [pick()] : [],
    all: rand() < 0.15,
    text: "",
    time: "",
    brief: false,
    channel: "",
  }));
  const members = [...names, "m0", "m7"].map((name) => ({ name }) as never);
  const reference = new Map<string, number>();
  for (const name of new Set(names)) {
    let n = 0;
    for (const p of posts) if (p.from === name || calls(p as never, name)) n++;
    reference.set(name, n);
  }
  expect([...postCounts(members, posts as never)]).toEqual([...reference]);
});

test("lastSeqBySender: out-of-order posts still point at the highest seq", async () => {
  const { mock } = await import("bun:test");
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
  mock.module("@getpaseo/plugin/client", () => ({
    useActionScope: () => null,
    useRpc: () => async () => ({}),
    useSubscription: () => ({ status: "pending" }),
    useQuery: () => ({}),
    useMutation: () => ({}),
    useQueryClient: () => ({}),
  }));
  mock.module("@getpaseo/plugin/client/ui", () => ({ FlatList: () => null, HtmlFrame: () => null, Markdown: () => null, ScrollView: () => null, SidebarRow: () => null }));
  const { lastSeqBySender } = await import("../client/members");
  const p = (seq: number, from: string) => ({ seq, from, to: [] as string[], all: false, via: [] as string[], text: "", time: "", brief: false, channel: "" });
  // The mark is the maximum, not the array-last: [3, 1] must still resolve to 3.
  expect([...lastSeqBySender([p(3, "a"), p(1, "a"), p(2, "b")])]).toEqual([["a", 3], ["b", 2]]);
  expect([...lastSeqBySender([p(1, "a"), p(3, "a")])]).toEqual([["a", 3]]);
  expect([...lastSeqBySender([])]).toEqual([]);
  // A NaN/Infinity seq must not stick as the mark (NaN > cur is always false, so it
  // would block every later real seq); a later finite seq still wins.
  expect([...lastSeqBySender([p(Number.NaN, "a"), p(2, "a")])]).toEqual([["a", 2]]);
  expect([...lastSeqBySender([p(2, "a"), p(Number.NaN, "a"), p(Infinity, "a")])]).toEqual([["a", 2]]);
  expect([...lastSeqBySender([p(Number.NaN, "a")])]).toEqual([]);
  // Finite but not a seq identity (schema: int().positive()): negatives, fractions
  // and integers past 2^53-1 (where seq+1 no-ops) must not win or show.
  expect([...lastSeqBySender([p(-3, "a")])]).toEqual([]);
  expect([...lastSeqBySender([p(2.9, "a"), p(2, "a")])]).toEqual([["a", 2]]);
  expect([...lastSeqBySender([p(2, "a"), p(1e21, "a")])]).toEqual([["a", 2]]);
  expect([...lastSeqBySender([p(Number.MAX_SAFE_INTEGER, "a")])]).toEqual([["a", Number.MAX_SAFE_INTEGER]]);
  // Finite is not a seq: fractional, non-positive, and past-2^53 seqs are corrupt identity
  // (post schema: positive int; screens.tsx/rich.tsx admit only safe positive seqs), so they
  // must not stick as the mark either — 3.5 or 2**53 winning would point #seq at a post
  // no lookup (p.seq === peek) can ever open.
  expect([...lastSeqBySender([p(2, "a"), p(3.5, "a")])]).toEqual([["a", 2]]);
  expect([...lastSeqBySender([p(0.5, "a"), p(-1, "a"), p(0, "a"), p(2 ** 53, "a")])]).toEqual([]);
  expect([...lastSeqBySender([p(2 ** 53, "a"), p(2, "a")])]).toEqual([["a", 2]]);
});

test("GuardedMap: a late release after clear() cannot eat a post-clear claim", async () => {
  const { GuardedMap } = await import("../server/paseo-watch");
  const m = new GuardedMap<string, string>();
  const stale = m.claim("a");
  m.clear();
  const fresh = m.claim("a");
  m.releaseClaim("a", stale);
  m.delete("a");
  expect(m.isCurrent("a", fresh)).toBe(false);
  const reclaimed = m.claim("a");
  expect(m.setIfCurrent("a", "STALE", stale)).toBe(false);
  expect(m.get("a")).toBeUndefined();
  expect(m.setIfCurrent("a", "fresh", reclaimed)).toBe(true);
  expect(m.get("a")).toBe("fresh");
  const next = m.claim("a");
  m.releaseClaim("a", next);
  m.releaseClaim("a", next);
  expect(m.isCurrent("a", next)).toBe(true);
});

test("timelineOf: a failed fetch settles its claim so a retry refetches and caches", async () => {
  const { createPaseoCache, timelineOf } = await import("../server/paseo-watch");
  let calls = 0;
  const paseo = { agents: { ref: () => ({ timeline: { refetch: async () => { calls++; if (calls === 1) throw new Error("daemon down"); return { epoch: "e", hasOlder: false, startCursor: null, entries: [{ item: { type: "user_message", text: "recovered" }, timestamp: "2026-12-10T09:00:00Z", seqStart: 1, seqEnd: 1 }] }; } } }) } } as never;
  const cache = createPaseoCache();
  await expect(timelineOf(paseo, cache, { id: "a1", updatedAt: "v1" }, true)).rejects.toThrow("daemon down");
  const entries = await timelineOf(paseo, cache, { id: "a1", updatedAt: "v1" }, true);
  expect((entries[0]?.item as { text: string }).text).toBe("recovered");
  expect(calls).toBe(2);
  expect(cache.timelines.get("a1")?.updatedAt).toBe("v1");
  expect(cache.inflight.size).toBe(0);
});

test("buildPaseoSwarmsFromAgents: a stale build's prune must not evict a newer build's cache", async () => {
  const { buildPaseoSwarmsFromAgents, createPaseoCache } = await import("../server/paseo-watch");
  const { PARENT_LABEL } = await import("../server/paseo");
  const now = Date.now();
  const entry = (text: string, seq: number) => ({ item: { type: "user_message", text }, timestamp: "2026-12-10T09:00:00Z", seqStart: seq, seqEnd: seq });
  type Page = { epoch: string; hasOlder: boolean; startCursor: null; entries: ReturnType<typeof entry>[] };
  const pageOf = (entries: ReturnType<typeof entry>[]): Page => ({ epoch: "e", hasOlder: false, startCursor: null, entries });
  let resolveSlow: (v: Page) => void = () => {};
  const slow = new Promise<Page>((r) => { resolveSlow = r; });
  let calls = 0;
  // The slow fetch must be in flight before the fresh build starts, as an
  // observed event (calls===2 reaching the held promise), not Bun.sleep(0):
  // a 0 ms yield can resume before the stale build's second claim/fetch
  // started, so the fresh build would interleave differently and the prune
  // assertion below could pass vacuously or false-fail on an unchanged build.
  let markSlowStarted!: () => void;
  const slowStarted = new Promise<void>((resolve) => { markSlowStarted = resolve; });
  const paseo = { agents: { ref: (id: string) => ({ timeline: { refetch: async () => { calls++; if (id === "kid001" && calls === 2) { markSlowStarted(); return slow; } return pageOf([entry(`hi ${id}`, 1)]); } } }) } } as never;
  const mk = (id: string, title: string, parent?: string, upd = now) => ({
    id, provider: "claude", model: null, title, status: "idle",
    labels: parent ? { [PARENT_LABEL]: parent } : {}, archivedAt: null, attentionReason: null,
    lastError: undefined, updatedAt: new Date(upd).toISOString(), workspace: "p",
  });
  const cache = createPaseoCache();
  // Stale build (root01 tree) settles late; the newer build (root02 tree) finishes first.
  // The stale build's all-roots prune previously deleted the newer build's built/timelines/
  // treeIds entries, forcing a refetch on the very next build.
  const oldAgents = [mk("root01", "R1-old", undefined, now - 1000), mk("kid001", "kid", "root01", now - 1000)];
  const newAgents = [mk("root02", "R2-new"), mk("kid002", "kid2", "root02")];
  const staleBuild = buildPaseoSwarmsFromAgents(paseo, cache, oldAgents as never, undefined, { now });
  await Promise.race([
    slowStarted,
    Bun.sleep(2000).then(() => { throw new Error(`stale build never reached held fetch: calls=${calls}`); }),
  ]);
  const fresh = await buildPaseoSwarmsFromAgents(paseo, cache, newAgents as never, undefined, { now });
  expect(cache.built.get("root02")?.swarm.title).toBe("R2-new");
  resolveSlow(pageOf([entry("hi kid001", 1)]));
  await staleBuild;
  expect(cache.built.get("root02")?.swarm.title).toBe("R2-new");
  expect(cache.timelines.has("kid002")).toBe(true);
  expect(cache.treeIds.has("root02")).toBe(true);
  const callsBefore = calls;
  const again = await buildPaseoSwarmsFromAgents(paseo, cache, newAgents as never, undefined, { now });
  expect(again.swarms[0]).toBe(fresh.swarms[0]);
  expect(calls).toBe(callsBefore);
});

test("buildPaseoSwarmsFromAgents: a newer timeline fetch invalidates the built-swarm hit", async () => {
  const { buildPaseoSwarmsFromAgents, createPaseoCache, timelineOf } = await import("../server/paseo-watch");
  const { PARENT_LABEL } = await import("../server/paseo");
  const now = Date.now();
  let calls = 0;
  const paseo = {
    agents: {
      ref: (id: string) => ({
        timeline: {
          refetch: async () => {
            calls++;
            return {
              epoch: "e", hasOlder: false, startCursor: null,
              entries: [{ item: { type: "user_message", text: `fetch${calls} ${id}` }, timestamp: "2026-12-10T09:00:00Z", seqStart: 1, seqEnd: 1 }],
            };
          },
        },
      }),
    },
  } as never;
  const mk = (id: string, parent?: string) => ({
    id, provider: "claude", model: null, title: id, status: "idle",
    labels: parent ? { [PARENT_LABEL]: parent } : {}, archivedAt: null, attentionReason: null,
    lastError: undefined, updatedAt: new Date(now - 1000).toISOString(), workspace: "p",
  });
  const agents = [mk("root01"), mk("kid001", "root01")];
  const cache = createPaseoCache();
  const first = await buildPaseoSwarmsFromAgents(paseo, cache, agents as never, undefined, { now });
  // Unchanged rebuild hits the cached swarm object (identical reference, no refetch).
  const hit = await buildPaseoSwarmsFromAgents(paseo, cache, agents as never, undefined, { now });
  expect(hit.swarms[0]).toBe(first.swarms[0]);
  const callsAfterHit = calls;
  // A forced fetch settles a newer timeline for kid001 under the same updatedAt;
  // the hit check must miss on fetchedAt > built timelinesAt and rebuild,
  // picking the fetched entries up with no further refetch.
  await timelineOf(paseo, cache, agents[1]!, true);
  const rebuilt = await buildPaseoSwarmsFromAgents(paseo, cache, agents as never, undefined, { now });
  expect(rebuilt.swarms[0]).not.toBe(first.swarms[0]);
  expect(rebuilt.swarms[0]?.posts.map((p) => p.text)).toContain(`fetch${calls} kid001`);
  expect(calls).toBe(callsAfterHit + 1);
});

test("buildPaseoSwarmsFromAgents: a stale prune must not delete a newer build's treeIds (legacy root without a built entry)", async () => {
  const { buildPaseoSwarmsFromAgents, createPaseoCache } = await import("../server/paseo-watch");
  const { PARENT_LABEL } = await import("../server/paseo");
  const now = Date.now();
  const entry = (text: string, seq: number) => ({ item: { type: "user_message", text }, timestamp: "2026-12-10T09:00:00Z", seqStart: seq, seqEnd: seq });
  type Page = { epoch: string; hasOlder: boolean; startCursor: null; entries: ReturnType<typeof entry>[] };
  const pageOf = (entries: ReturnType<typeof entry>[]): Page => ({ epoch: "e", hasOlder: false, startCursor: null, entries });
  let resolveSlow: (v: Page) => void = () => {};
  const slow = new Promise<Page>((r) => { resolveSlow = r; });
  let markSlowStarted!: () => void;
  const slowStarted = new Promise<void>((resolve) => { markSlowStarted = resolve; });
  let calls = 0;
  const paseo = { agents: { ref: (id: string) => ({ timeline: { refetch: async () => { calls++; if (id === "kidSlow") { markSlowStarted(); return slow; } return pageOf([entry(`hi ${id}`, 1)]); } } }) } } as never;
  const mk = (id: string, parent?: string) => ({
    id, provider: "claude", model: null, title: id, status: "idle",
    labels: parent ? { [PARENT_LABEL]: parent } : {}, archivedAt: null, attentionReason: null,
    lastError: undefined, updatedAt: new Date(now - 1000).toISOString(), workspace: "p",
  });
  const cache = createPaseoCache();
  // Seed the legacy state the second prune loop exists for: a treeIds entry whose
  // built entry is already gone (absent from a later build's built-stamp snapshot).
  await buildPaseoSwarmsFromAgents(paseo, cache, [mk("rootX"), mk("kidX", "rootX")] as never, undefined, { now });
  cache.built.delete("rootX");
  expect(cache.treeIds.has("rootX")).toBe(true);
  expect(cache.built.has("rootX")).toBe(false);
  // Slow stale build for rootS: its snapshots carry rootX in treeIds only.
  const staleBuild = buildPaseoSwarmsFromAgents(paseo, cache, [mk("rootS"), mk("kidSlow", "rootS")] as never, undefined, { now });
  await Promise.race([
    slowStarted,
    Bun.sleep(2000).then(() => { throw new Error(`stale build never reached held fetch: calls=${calls}`); }),
  ]);
  // Newer build for rootX with a different tree rewrites treeIds[rootX] while the stale build awaits.
  const freshTree = [mk("rootX"), mk("kidY", "rootX")];
  const fresh = await buildPaseoSwarmsFromAgents(paseo, cache, freshTree as never, undefined, { now });
  expect([...(cache.treeIds.get("rootX") ?? [])].sort()).toEqual(["kidY", "rootX"]);
  resolveSlow(pageOf([entry("hi kidSlow", 1)]));
  await staleBuild;
  // The stale prune must leave the newer Set installed (identity guard), not delete it.
  expect([...(cache.treeIds.get("rootX") ?? [])].sort()).toEqual(["kidY", "rootX"]);
  expect(cache.built.get("rootX")?.swarm).toBe(fresh.swarms[0]);
  const callsBefore = calls;
  const again = await buildPaseoSwarmsFromAgents(paseo, cache, freshTree as never, undefined, { now });
  expect(again.swarms[0]).toBe(fresh.swarms[0]);
  expect(calls).toBe(callsBefore);
});

test("agy-watch torn retry backs off past the debounce max-wait instead of flattening to it", async () => {
  const { mkdirSync, writeFileSync } = await import("node:fs");
  const { join: jn } = await import("node:path");
  const { watchAgySwarm } = await import("../server/agy-watch");
  const { scratchRoot, sweepScratch, waitFor } = await import("./scratch");
  const root = scratchRoot("torn-retry-");
  const conv = "11111111-1111-4111-8111-111111111111";
  const dir = jn(root, "antigravity-cli", "brain", conv, ".system_generated", "swarm");
  mkdirSync(dir, { recursive: true });
  writeFileSync(jn(dir, "members.json"), "{"); // torn mid-write: exists, never parses
  const reads: number[] = [];
  const stop = watchAgySwarm(`agy:antigravity-cli:${conv}`, () => {}, {
    root,
    debounceMs: 20,
    onRead: () => reads.push(performance.now()),
  });
  try {
    await waitFor(() => reads.length >= 4, 6000);
    // Backoff 150 -> 300 -> 600: the third gap must clear 500 ms. Flattened by
    // the 300 ms debounce cap it would sit at ~300 ms.
    expect(reads[3]! - reads[2]!).toBeGreaterThan(500);
  } finally {
    stop();
    sweepScratch();
  }
});

test("seen fractional flushMs falls back to the default window instead of truncating to 0", async () => {
  const { readFileSync } = await import("node:fs");
  const { join: jn } = await import("node:path");
  const { seenStore } = await import("../server/seen");
  const { scratchRoot, sweepScratch } = await import("./scratch");
  const path = jn(scratchRoot("seen-frac-"), "seen.json");
  // 0.9 ms is not a safe integer: setTimeout would truncate it to 0 and flush
  // the second mark at once; the fallback (1000 ms window) keeps it in memory.
  const s = seenStore(path, { flushMs: 0.9 });
  s.mark("agy:x", 5);
  s.mark("agy:x", 9);
  await Bun.sleep(120);
  expect(readFileSync(path, "utf8")).toContain('"agy:x":5');
  expect(readFileSync(path, "utf8")).not.toContain('"agy:x":9');
  sweepScratch();
});
