import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test } from "bun:test";
import { pluginClientStub, pluginUiStub, reactNativeStub } from "./scratch";
import { allCounts, appearanceOrder, DONE, edgesOf, phaseAt, testDone } from "../shared/replay";

// Timer mocks below restore in try/finally, but a test that times out (or is
// killed) never runs its finally, leaking the mocked globalThis timers into
// every later test in the process. afterEach runs on timeout too (verified),
// so restoring the module-load real timers here makes the leak impossible.
const REAL_TIMERS = {
  setTimeout: globalThis.setTimeout,
  clearTimeout: globalThis.clearTimeout,
  setInterval: globalThis.setInterval,
  clearInterval: globalThis.clearInterval,
};
/** The real Date.now, captured at load beside the timers (see art.test.ts):
 *  a stepped-clock plant restored only in a test finally leaks past a
 *  timeout/kill into every later test sharing this process. */
const REAL_NOW = Date.now;
afterEach(() => {
  globalThis.setTimeout = REAL_TIMERS.setTimeout;
  globalThis.clearTimeout = REAL_TIMERS.clearTimeout;
  globalThis.setInterval = REAL_TIMERS.setInterval;
  globalThis.clearInterval = REAL_TIMERS.clearInterval;
  Date.now = REAL_NOW;
});

const post = (seq: number, from: string, to: string[], text = "", all = false) => ({ seq, from, to, all, via: [], text, time: "", brief: false, channel: "" });
const posts = [
  post(1, "coord", ["a", "b"], "go"),
  post(2, "a", ["coord"], "[done] shipped"),
  post(3, "b", ["coord"], "question?"),
  post(4, "coord", ["b"], "answer"),
];

// testDone is the shared DONE gate behind phaseAt/phasesOf, graph's
// replayPhasesOf, gif's applyPost and overview's done scans. Its own
// contract — thunk read inside the try, null/undefined as "", cursor homed
// on every exit including a throwing thunk — was only pinned indirectly
// through those callers' lanes (which feed string texts), so a rewrite
// dropping the `?? ""`, dropping the finally, or reading text() outside
// the try passed every one of them. Bug it catches: a null text from a
// board post without text() (gif/overview lanes) reading as done, or a
// hostile getter throw leaving DONE.lastIndex=7 to poison the next caller.
test("testDone: null/undefined read as not-done, a throwing thunk homes the cursor and still propagates", () => {
  expect(testDone(() => null)).toBe(false);
  expect(testDone(() => undefined)).toBe(false);
  expect(testDone(() => "")).toBe(false);
  expect(testDone(() => "[done] shipped")).toBe(true);
  expect(testDone(() => "still working")).toBe(false);
  expect(DONE.lastIndex).toBe(0);
  // Leftover cursor from another caller must not flip the verdict.
  DONE.lastIndex = 5;
  expect(testDone(() => "[done] shipped")).toBe(true);
  expect(DONE.lastIndex).toBe(0);
  // Throwing thunk: the throw propagates (nothing swallowed) and the
  // shared cursor still homes, even though the getter poisoned it first.
  expect(() => testDone(() => { DONE.lastIndex = 7; throw new Error("hostile thunk"); })).toThrow("hostile thunk");
  expect(DONE.lastIndex).toBe(0);
  // Poisoning-but-returning thunk: verdict is the plain one, cursor homed.
  expect(testDone(() => { DONE.lastIndex = 7; return "[done] shipped"; })).toBe(true);
  expect(DONE.lastIndex).toBe(0);
});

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
  // Per-sender counts accumulate in first-@all order; non-@all posts count nothing.
  expect([...allCounts([post(1, "a", [], "", true), post(2, "b", [], "", true), post(3, "a", [], "", true), post(4, "a", [], "")])]).toEqual([["a", 2], ["b", 1]]);
  expect([...allCounts([])]).toEqual([]);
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
  // via names are deliberately skipped (graph.tsx resolves them via Mentions edges);
  // from/to dedupe in first-appearance order, coordinator never repeated.
  const viaOnly = [post(1, "lead", [], "x"), post(2, "lead", ["w1"], "x")];
  (viaOnly[0] as { via: string[] }).via = ["ghost-via"];
  (viaOnly[1] as { via: string[] }).via = ["w1", "ghost2"];
  expect(appearanceOrder("lead", viaOnly)).toEqual(["lead", "w1"]);
  expect(appearanceOrder("lead", [post(1, "lead", ["lead", "w1"]), post(2, "w1", ["lead"])])).toEqual(["lead", "w1"]);
});

// forEachCodePoint is phaseOf's walk (client/art.tsx), but no test called it directly:
// splitting a surrogate pair inside it passed art+hermes (their inlined walks are separate
// code), so astral member names would silently get a wrong sprite phase. Pin it against
// Array.from's code-point reference on paired, lone, and boundary shapes.
test("forEachCodePoint yields Array.from code points on astral and lone-surrogate strings", async () => {
  const { forEachCodePoint } = await import("../shared/cast");
  const collect = (s: string) => {
    const out: number[] = [];
    forEachCodePoint(s, (cp) => out.push(cp));
    return out;
  };
  const ref = (s: string) => Array.from(s).map((ch) => ch.codePointAt(0)!);
  const cases = ["", "a", "plain-name", "bot\u{1F600}", "bot\uD83D", "bot\uDE00", "\u{1F600}", "x\uD83D\uDE00y", "\uD83Dx", "\uDC00x", "\u{10000}", "\u{10FFFF}", "\uD83D\uD83D\uDE00\uDC00", "e\u0301", "\uD83D\n"];
  for (const s of cases) expect(collect(s), JSON.stringify(s)).toEqual(ref(s));
  expect(collect("\u{1F600}")).toEqual([128512]);
  expect(collect("\uD83D")).toEqual([0xd83d]);
});

// Bench-verdict §6 (in-scope pin): forEachCodePoint above is exported and
// pinned, but characterFor's hash lane inlines its own surrogate walk
// (shared/cast.ts hash()) — the narr/hermes astral pins compare
// characterFor only against itself, and the replay role-gate/cache pins
// hash only ASCII names. A hash walk that split a pair (hashing the two
// UTF-16 units instead of one code point) still landed on a valid class,
// so it passed every suite while silently reclassing astral members.
// Pin hash-lane astral/lone names against an independent scalar
// reference: FNV-1a over Array.from(s) code points, imul-exact, then
// CHARACTERS[h % 18] — no reuse of cast's walk, no tolerance.
test("characterFor hash lane: astral and lone-surrogate names match the code-point reference", async () => {
  const { CHARACTERS, characterFor } = await import("../shared/cast");
  const refHashClass = (s: string): string => {
    let h = 2166136261;
    for (const ch of s) h = Math.imul(h ^ (ch.codePointAt(0) ?? 0), 16777619) >>> 0;
    return CHARACTERS[h % CHARACTERS.length]!;
  };
  // Fresh hash-lane names (no role keyword, so ANY_ROLE cannot mask the
  // hash lane): paired astral, lone high/low, trailing high, boundary
  // pair, min/max astral, and a pair after ASCII. At least one must
  // differ from the UTF-16-unit hash, or the pin cannot tell a
  // split-pair walk from the code-point walk.
  const unitHashClass = (s: string): string => {
    let h = 2166136261;
    for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619) >>> 0;
    return CHARACTERS[h % CHARACTERS.length]!;
  };
  const names = [
    "zz\u{1F600}zz", "zz\uD83Dzz", "zz\uDE00zz", "zz\u{10000}zz",
    "zz\u{10FFFF}zz", "bot\u{1F600}", "x\uD83D\uDE00y", "zz\uD83D",
  ];
  let discriminating = 0;
  for (const name of names) {
    expect(characterFor(name, "__coordinator__"), JSON.stringify(name)).toBe(refHashClass(name) as ReturnType<typeof characterFor>);
    if (unitHashClass(name) !== refHashClass(name)) discriminating++;
  }
  // Exact count, not ">0": a >0 lane still passes if the sweep above
  // silently shrinks to a single discriminating name (a case never
  // reaching the compared work passes as a pin). 4 of the 8 names
  // separate the walks by construction — pinned so a dropped case
  // refuses here by name, not by a later class drift.
  expect(discriminating, "names separating code-point hash from unit hash").toBe(4);
});

// SIMD-review lane equivalence (auto-fix, test-only): both walks in
// shared/cast.ts join a pair only when the first unit is a HIGH surrogate
// (0xD800..0xDBFF: `cp >= 0xd800 && cp < 0xdc00`) and the next is a low
// (0xDC00..0xDFFF). The pins above put a low after ASCII, a high, or the
// end — never a low before a low, nor U+D7FF (last unit below 0xD800)
// before a low. Widening either bound (`cp < 0xe000` accepts lows as
// highs; `cp >= 0xd000` accepts U+D000..U+D7FF) joins bogus code points
// and passed both pins above (and art.test's hash sweep) while
// reclassing those members: verified by planting each widening in both
// walks — all four tests passed. Pin the join's lower/upper edges and
// the ASCII-side neighbours against the independent scalar references
// (Array.from for the exported walk, FNV-1a over its code points for
// the hash lane, whose copy of the walk is separate code). Fresh
// hash-lane names (no role keyword, so ANY_ROLE cannot mask the hash):
// exactly four separate the correct class from a low-as-high join and
// one from a U+D000-as-high join, pinned by count so a dropped case
// refuses here instead of silently unpinning an edge.
test("surrogate join edges: low-before-low and U+D7FF-before-low stay unjoined in both walks", async () => {
  const { CHARACTERS, characterFor, forEachCodePoint } = await import("../shared/cast");
  const collect = (s: string) => {
    const out: number[] = [];
    forEachCodePoint(s, (cp) => out.push(cp));
    return out;
  };
  const refCps = (s: string) => Array.from(s).map((ch) => ch.codePointAt(0)!);
  const refHashClass = (s: string): string => {
    let h = 2166136261;
    for (const ch of s) h = Math.imul(h ^ (ch.codePointAt(0) ?? 0), 16777619) >>> 0;
    return CHARACTERS[h % CHARACTERS.length]!;
  };
  // A walk with the high-surrogate range widened to 0xD800..0xDFFF (lows
  // join as highs): hashes `s` over its bogus joined code points.
  const wideHighClass = (s: string): string => {
    let h = 2166136261;
    for (let i = 0; i < s.length; i++) {
      let cp = s.charCodeAt(i);
      if (cp >= 0x80 && cp >= 0xd800 && cp < 0xe000 && i + 1 < s.length) {
        const next = s.charCodeAt(i + 1);
        if (next >= 0xdc00 && next < 0xe000) {
          cp = 0x10000 + (cp - 0xd800) * 0x400 + (next - 0xdc00);
          i++;
        }
      }
      h = Math.imul(h ^ cp, 16777619) >>> 0;
    }
    return CHARACTERS[h % CHARACTERS.length]!;
  };
  // Same walk with the range's low edge widened to 0xD000 (U+D7FF joins).
  const wideLowClass = (s: string): string => {
    let h = 2166136261;
    for (let i = 0; i < s.length; i++) {
      let cp = s.charCodeAt(i);
      if (cp >= 0x80 && cp >= 0xd000 && cp < 0xdc00 && i + 1 < s.length) {
        const next = s.charCodeAt(i + 1);
        if (next >= 0xdc00 && next < 0xe000) {
          cp = 0x10000 + (cp - 0xd800) * 0x400 + (next - 0xdc00);
          i++;
        }
      }
      h = Math.imul(h ^ cp, 16777619) >>> 0;
    }
    return CHARACTERS[h % CHARACTERS.length]!;
  };
  const names = [
    "zz\uDC00\uDC00zz", // low before low (first interior low-low)
    "zz\uDC00\uDE00zz", // low before a different low
    "zz\uDFFF\uDFFFzz", // max low before max low
    "zz\uD7FF\uDC00zz", // last BMP unit below the high range, before a low
    "zz\uE000\uDC00zz", // first unit above the low range, before a low
    "zz\u0080\uDC00zz", // first non-ASCII unit, before a low
    "zz\u007F\uDC00zz", // last ASCII-lane unit, before a low
    "\uDC00\uDC00", // low-low is the whole string
  ];
  let wideHigh = 0;
  let wideLow = 0;
  for (const name of names) {
    expect(collect(name), JSON.stringify(name)).toEqual(refCps(name));
    expect(characterFor(name, "__coordinator__"), JSON.stringify(name)).toBe(refHashClass(name) as ReturnType<typeof characterFor>);
    if (wideHighClass(name) !== refHashClass(name)) wideHigh++;
    if (wideLowClass(name) !== refHashClass(name)) wideLow++;
  }
  // Exact counts (see the hash-lane pin above for why not ">0"): the
  // three interior low-low names plus the whole-string pair separate a
  // low-as-high join by class; only U+D7FF-before-low separates a
  // widened low edge. A dropped case fails here by name, not by drift.
  expect(wideHigh, "names separating the true high range from a low-as-high join").toBe(4);
  expect(wideLow, "names separating the true high range from a U+D000-as-high join").toBe(1);
});

// Numeric-review lane: orderByUrgency indexes its buckets with
// STATE_ORDER[x.state]. An unknown state (a board version ahead of this
// client, cast past the schema) made that index undefined — or, for
// inherited names like "constructor"/"__proto__", an inherited function —
// so buckets[idx].push threw and took the whole Overview render down.
// Unknown states now take the active bucket (the lane server/overview's
// oneOf sanitizer assigns unknown workstream states), keep input order
// within it, never count as done, and still respect the owner filter.
test("orderByUrgency: unknown task states take the active bucket instead of crashing", async () => {
  const { mock } = await import("bun:test");
  // Superset mock (same shape as the donePosts test at the end of this file):
  // overview's import graph reaches @getpaseo/plugin/client, and registering
  // only the ui submodule here would load the real client module and poison
  // later tests in this process.
  mock.module("react-native", () => reactNativeStub);
  mock.module("@getpaseo/plugin/client", () => pluginClientStub);
  mock.module("@getpaseo/plugin/client/ui", () => pluginUiStub);
  const { orderByUrgency } = await import("../client/overview");
  const task = (id: string, state: unknown, owners: string[] = ["a"]) =>
    ({ id, state, title: id, line: "", owners, refs: [], progress: null, waiting: null }) as unknown as import("../shared/tasks").Task;
  const mixed = [task("done1", "done"), task("blk", "blocked"), task("act", "active"), task("rev", "review")];
  for (const bogus of ["paused", "constructor", "__proto__", "toString", "", undefined, null]) {
    const got = orderByUrgency([task("x", bogus), ...mixed], null);
    // Active bucket is 1: after blocked, alongside act (input order kept), before review/done.
    expect(got.shown.map((t) => t.id), String(bogus)).toEqual(["blk", "x", "act", "rev", "done1"]);
    expect(got.done, String(bogus)).toBe(1);
    expect(orderByUrgency([task("x", bogus, ["z"])], "a").shown, String(bogus)).toEqual([]);
    expect(orderByUrgency([task("x", bogus)], "a").shown.map((t) => t.id), String(bogus)).toEqual(["x"]);
  }
  // Known lanes unchanged: done still counts only done, blocked/failed lead.
  expect(orderByUrgency([task("d", "done"), task("f", "failed")], null).shown.map((t) => t.id)).toEqual(["f", "d"]);
});

test("span and one-line clipping stay in their unit at the boundaries", async () => {
  const { mock } = await import("bun:test");
  // Superset mock (same shape as render.test.ts): registering a partial react-native leaks
  // into later files that import the real module's named exports.
  mock.module("react-native", () => reactNativeStub)
  const { fmtSpan } = await import("../client/bits");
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
  // A fractional percent is not a count (942a0df): it refuses instead of
  // rounding to 42/100, and falls through to the note like every other
  // invalid done (the exact-count lane in progressOf; the
  // markdown.test.ts percent pin covers 99.5/0.5/-0).
  expect(ws({ progress: 42 })).toEqual({ done: 42, total: 100 });
  expect(ws({ progress: 42.4 })).toBeNull();
  expect(ws({ progress: 42.4, note: "3/4 done" })).toEqual({ done: 3, total: 4 });
  expect(ws({ progress: 99.5 })).toBeNull();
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

// SIMD-review lane equivalence (auto-fix, test-only): characterFor's
// ANY_ROLE gate (shared/cast.ts) claims one scan rejects exactly the
// names the BY_ROLE loop would class by role, and that loop claims the
// BY_ROLE order. The cast test above pins one keyword per class; the
// other 38 keywords, every cross-class pair, and the `ci\b` lane are
// unpinned, so dropping one keyword from ANY_ROLE (its name still
// matches in the loop, but the gate now hashes it) or swapping two
// BY_ROLE rows (alone, a pair name flips class) passed. Pin every
// keyword on the gate lane and every ordered pair of class
// representatives against the scalar BY_ROLE-then-hash reference built
// here (fresh names, never the cache's holdovers): each single-keyword
// name is chosen so its hash class differs from its role class, so a
// gate miss cannot hide behind a hash coincidence.
test("cast role gate: every keyword and ordered class pair match the BY_ROLE order", async () => {
  const { CHARACTERS, characterFor } = await import("../shared/cast");
  const BY_ROLE: readonly [RegExp, string][] = [
    [/verif|review|audit|check|guard|lint/i, "knight"],
    [/explor|search|scan|find|fetch|research|scout|harvest/i, "ranger"],
    [/test|bench|perf|profil/i, "alchemist"],
    [/doc|write|readme|scribe|summar|narrat/i, "scholar"],
    [/build|engine|codegen|compile|infra|fix/i, "engineer"],
    [/monitor|watch|ci\b|deploy|ops/i, "automaton"],
    [/crack|stub|unblock|hack|exploit/i, "rogue"],
    [/design|ui|ux|art|render/i, "bard"],
    [/plan|architect|spec/i, "mage"],
  ];
  const refHash = (s: string): string => {
    let h = 2166136261;
    for (const ch of s) h = Math.imul(h ^ (ch.codePointAt(0) ?? 0), 16777619) >>> 0;
    return CHARACTERS[h % CHARACTERS.length]!;
  };
  const refClass = (s: string): string => {
    for (const [re, c] of BY_ROLE) if (re.test(s)) return c;
    return refHash(s);
  };
  // One name per keyword: hash class != role class, so the name can
  // only land on its role class through the gate and the loop.
  const keywordNames: [string, string][] = [
    ["zz-verif-zz", "knight"], ["zz-review-zz", "knight"], ["zz-audit-zz", "knight"],
    ["zz-check-zz", "knight"], ["zz-guard-zz", "knight"], ["zz-lint-zz", "knight"],
    ["zz-explor-zz", "ranger"], ["zz-search-zz", "ranger"], ["zz-scan-zz", "ranger"],
    ["zzx1-find-zz", "ranger"], ["zz-fetch-zz", "ranger"], ["zz-research-zz", "ranger"],
    ["zz-scout-zz", "ranger"], ["zz-harvest-zz", "ranger"],
    ["zz-test-zz", "alchemist"], ["zz-bench-zz", "alchemist"], ["zz-perf-zz", "alchemist"], ["zz-profil-zz", "alchemist"],
    ["zz-doc-zz", "scholar"], ["zz-write-zz", "scholar"], ["zzx1-readme-zz", "scholar"],
    ["zz-scribe-zz", "scholar"], ["zz-summar-zz", "scholar"], ["zz-narrat-zz", "scholar"],
    ["zz-build-zz", "engineer"], ["zz-engine-zz", "engineer"], ["zz-codegen-zz", "engineer"],
    ["zz-compile-zz", "engineer"], ["zz-infra-zz", "engineer"], ["zz-fix-zz", "engineer"],
    ["zz-monitor-zz", "automaton"], ["zz-watch-zz", "automaton"], ["zz-ci-zz", "automaton"],
    ["zz-deploy-zz", "automaton"], ["zz-ops-zz", "automaton"],
    ["zz-crack-zz", "rogue"], ["zz-stub-zz", "rogue"], ["zz-unblock-zz", "rogue"],
    ["zz-hack-zz", "rogue"], ["zz-exploit-zz", "rogue"],
    ["zz-design-zz", "bard"], ["zz-ui-zz", "bard"], ["zz-ux-zz", "bard"],
    ["zz-art-zz", "bard"], ["zz-render-zz", "bard"],
    ["zz-plan-zz", "mage"], ["zz-architect-zz", "mage"], ["zz-spec-zz", "mage"],
  ];
  expect(keywordNames.length).toBe(48);
  for (const [name, role] of keywordNames) {
    expect(refHash(name), `hash lane ${name}`).not.toBe(role);
    expect(characterFor(name, "__coordinator__"), name).toBe(role as ReturnType<typeof characterFor>);
  }
  // Ordered cross-class pairs: the earlier BY_ROLE row wins either way,
  // so a swapped-row drift flips these directly.
  const reps: [string, string][] = [
    ["verif", "knight"], ["explor", "ranger"], ["test", "alchemist"], ["doc", "scholar"],
    ["build", "engineer"], ["watch", "automaton"], ["hack", "rogue"], ["render", "bard"], ["plan", "mage"],
  ];
  let pairs = 0;
  for (const [a, ca] of reps) {
    for (const [b, cb] of reps) {
      if (a === b) continue;
      const name = `${a}-${b}`;
      const winner = BY_ROLE.findIndex(([re]) => re.test(a)) < BY_ROLE.findIndex(([re]) => re.test(b)) ? ca : cb;
      expect(characterFor(name, "__coordinator__"), name).toBe(winner as ReturnType<typeof characterFor>);
      expect(refClass(name), name).toBe(winner);
      pairs++;
    }
  }
  expect(pairs).toBe(72);
  // Non-vacuity: every class except the last BY_ROLE row (mage, which
  // loses every pair by construction) must win some ordered pair, so a
  // dropped rep cannot shrink the sweep while pairs still reads
  // reps*(reps-1) off the shrunk list and pass as an order pin.
  // Winners are the `winner` values already asserted in the sweep above
  // (same findIndex rule); re-deriving them here ran nine regexes per
  // name twice more for a set derivable from the loop just run.
  const pairWinners = new Set<string>();
  for (const [a, ca] of reps) {
    const ia = BY_ROLE.findIndex(([re]) => re.test(a));
    for (const [b, cb] of reps) {
      if (a === b) continue;
      pairWinners.add(ia < BY_ROLE.findIndex(([re]) => re.test(b)) ? ca : cb);
    }
  }
  expect(pairWinners.size, "ordered pairs must cover every non-last class as a winner").toBe(reps.length - 1);
  // `ci\b` lane: word boundary after ci, so zzci/CI-9 match but
  // ci-prefixed words (city, science, circle) fall through to the hash.
  for (const name of ["zzci", "ci", "my-ci-x", "CI-9", "city", "science", "circle"]) {
    expect(characterFor(name, "__coordinator__"), name).toBe(refClass(name) as ReturnType<typeof characterFor>);
  }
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
    // Only the 8-byte signature is decided here, so decode just its 12 base64 chars
    // (8 bytes = 11 chars + the next char's high bits) instead of the whole sheet
    // (~205 KB across the roster): same signature verdict, no full-payload decode.
    const bytes = Buffer.from(sheet.uri.slice("data:image/png;base64,".length, "data:image/png;base64,".length + 12), "base64");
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
  mock.module("react-native", () => reactNativeStub)
  mock.module("@getpaseo/plugin/client", () => pluginClientStub)
  mock.module("@getpaseo/plugin/client/ui", () => pluginUiStub)
  const { workspaceHeaderPropsEqual } = await import("../client/screens");
  const { chipPropsEqual } = await import("../client/bits");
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
  mock.module("react-native", () => reactNativeStub)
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
  mock.module("react-native", () => reactNativeStub)
  mock.module("@getpaseo/plugin/client", () => pluginClientStub)
  mock.module("@getpaseo/plugin/client/ui", () => pluginUiStub)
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
  mock.module("react-native", () => reactNativeStub)
  mock.module("@getpaseo/plugin/client", () => pluginClientStub)
  mock.module("@getpaseo/plugin/client/ui", () => pluginUiStub)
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

// Serial cluster: timer-mocking tests below replace globalThis timers for
// long awaits (3.6e6 ms delay); under --concurrent that leaks into
// siblings (watch tests starve/timeout), so mutators and victims run serially.
test.serial("agy-watch torn retry backs off past the debounce max-wait instead of flattening to it", async () => {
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
  // Capture the delay handed to setTimeout instead of judging wall gaps: a
  // "third gap > 500 ms" verdict false-fails on a loaded runner (a throttled
  // 600 ms timer fires late past the 6 s poll, an early timer coalesces) and
  // passes a flattened 300 ms backoff that merely has not fired yet. The
  // explicit torn-retry delays (150 -> 300 -> 600) are the deciding values;
  // fs-event/deadline timers also arm here, so record every delay and require
  // the backoff subsequence, in order, rather than any single wall gap.
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const delays: unknown[] = [];
  globalThis.setTimeout = ((fn: unknown, delay?: unknown, ...args: unknown[]) => {
    delays.push(delay);
    return realSetTimeout(fn as never, 5, ...(args as never[]));
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((id?: unknown) => realClearTimeout(id as never)) as typeof clearTimeout;
  let stop: ReturnType<typeof watchAgySwarm> | undefined;
  try {
    stop = watchAgySwarm(`agy:antigravity-cli:${conv}`, () => {}, {
      root,
      debounceMs: 20,
      onRead: () => reads.push(performance.now()),
    });
    await waitFor(() => reads.length >= 4, 6000);
    stop();
    stop = undefined;
    // Read times still prove the retries ran (count, not gaps); delays prove
    // the backoff was not flattened to the 300 ms debounce cap.
    expect(reads.length).toBeGreaterThanOrEqual(4);
    const backoff = delays.filter((d) => d === 150 || d === 300 || d === 600 || d === 1200 || d === 2000);
    expect(backoff.slice(0, 3), `delays=${JSON.stringify(delays)}`).toEqual([150, 300, 600]);
  } finally {
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
    stop?.();
    sweepScratch();
  }
});

test.serial("seen fractional flushMs falls back to the default window instead of truncating to 0", async () => {
  const { readFileSync } = await import("node:fs");
  const { join: jn } = await import("node:path");
  const { seenStore } = await import("../server/seen");
  const { scratchRoot, sweepScratch } = await import("./scratch");
  const path = jn(scratchRoot("seen-frac-"), "seen.json");
  // 0.9 ms is not a safe integer: setTimeout would truncate it to 0 and flush
  // the second mark at once; the fallback (1000 ms window) keeps it in memory.
  // Assert the flush delay handed to setTimeout, not the absence of a flush
  // after a fixed 120 ms wall sleep: under load that sleep can expire before
  // a 0-delay timer fires (passing the truncated regression), and an early
  // return can read stale bytes. Capturing the delay decides either way.
  const realSetTimeout = globalThis.setTimeout;
  const delays: unknown[] = [];
  globalThis.setTimeout = ((fn: unknown, delay?: unknown, ...args: unknown[]) => {
    delays.push(delay);
    return realSetTimeout(fn as never, 3_600_000, ...(args as never[]));
  }) as typeof setTimeout;
  try {
    const s = seenStore(path, { flushMs: 0.9 });
    s.mark("agy:x", 5);
    s.mark("agy:x", 9);
    expect(readFileSync(path, "utf8")).toContain('"agy:x":5');
    expect(readFileSync(path, "utf8")).not.toContain('"agy:x":9');
    // Flush + quiet timers arm past the first mark; the flush window delay
    // must be the 1000 ms fallback (flushSoon clamps to flushMs minus elapsed
    // since lastFlush, so a same-tick re-arm can hand 999), never the 0 a
    // truncated 0.9 ms would produce. The 50 ms quiet timer is a separate
    // knob. The elapsed subtraction is wall-clock: under parallel load the
    // first persist plus two marks can span 2+ ms (observed 998), so pin
    // "near the window, never truncated", not a 1 ms band — a 0.9-truncating
    // regression still hands 0 and fails every lane below.
    // Exactly the two timers the two marks arm (50 ms quiet + flush window),
    // not >=1: a >=1 lane still passes if the second mark stopped arming
    // its flush timer (a case never reaching the compared work, bench-verdict
    // §4) — the exact count refuses that drop here by name.
    expect(delays.length, `delays=${JSON.stringify(delays)}`).toBe(2);
    expect(delays.every((d) => d !== 0), `delays=${JSON.stringify(delays)}`).toBe(true);
    expect(delays).toContain(50);
    // The flush window handed to setTimeout must sit beside the 1000 ms
    // fallback — never 0 (the truncated 0.9 regression). The old band
    // (>=500 && <=1000) judged this by the wall-clock elapsed subtraction
    // inside flushSoon: on a loaded runner the first persist plus two
    // marks can stretch past 500 ms of elapsed (observed 998), so the
    // band failed an unchanged build for scheduling, and a flushSoon
    // that handed, say, 600 ms for a 0.9-rounded-to-600 fault passed.
    // Pin the delay exactly with a stepped clock instead: with
    // performance.now frozen at the first mark's persist stamp, flushSoon's
    // since-lastFlush is 0 by construction, so the handed delay is the
    // full fallback window (1000), not a wall gap that load can move.
    // flushSoon reads the monotonic clock (commit 7876385), so freezing
    // Date.now alone leaves real elapsed (~0.1 ms) in the subtraction and
    // hands 999.9..., never exactly 1000.
    // A truncating regression (0.9 -> 0) still hands 0 and fails here on
    // any runner; the correct code hands 1000 on every runner.
    const realPerformance = Object.getOwnPropertyDescriptor(globalThis, "performance");
    try {
      const frozenNow = performance.now();
      Object.defineProperty(globalThis, "performance", { value: { now: () => frozenNow }, configurable: true });
      const frozen = seenStore(jn(scratchRoot("seen-frac-frozen-"), "seen.json"), { flushMs: 0.9 });
      frozen.mark("agy:x", 5);
      // First mark persists synchronously and stamps lastFlushMono from the
      // frozen clock; a second advancing mark arms the deferred flush.
      frozen.mark("agy:x", 9);
      expect(delays.slice(-2)).toContain(1000);
      expect(delays.slice(-2).every((d) => d !== 0), `delays=${JSON.stringify(delays)}`).toBe(true);
    } finally {
      if (realPerformance) Object.defineProperty(globalThis, "performance", realPerformance);
      else delete (globalThis as { performance?: unknown }).performance;
    }
    expect(delays.some((d) => d === 1000), `delays=${JSON.stringify(delays)}`).toBe(true);
  } finally {
    globalThis.setTimeout = realSetTimeout;
    sweepScratch();
  }
});

// Proof owed by the watch-set parts compare (server/agy-watch.ts, replacing the
// joined signature): a changed member set must still reconcile watches, or the
// new member's transcript is never watched and its activity never lands. The
// retained memberConvs are snapshotted on store, so a later in-place edit of
// the inspector's array cannot make the next compare read last==curr.
test.serial("agy-watch reconciles watches when the member set grows", async () => {
  const { mkdirSync, writeFileSync } = await import("node:fs");
  const { join: jn } = await import("node:path");
  const { watchAgySwarm } = await import("../server/agy-watch");
  const { scratchRoot, sweepScratch, waitFor } = await import("./scratch");
  const root = scratchRoot("watch-grow-");
  const coord = "11111111-1111-4111-8111-111111111111";
  const worker = "22222222-2222-4222-8222-222222222222";
  const late = "33333333-3333-4333-8333-333333333333";
  const brain = jn(root, "antigravity-cli", "brain");
  const dir = jn(brain, coord, ".system_generated", "swarm");
  mkdirSync(dir, { recursive: true });
  mkdirSync(jn(brain, worker, ".system_generated", "logs"), { recursive: true });
  const members = (extra: boolean) =>
    JSON.stringify({
      title: "t",
      members: {
        coordinator: { conversation_id: coord, model: "m", role: "Coordinator", wake_mode: "mentions" },
        worker: { conversation_id: worker, model: "m", wake_mode: "working" },
        ...(extra ? { late: { conversation_id: late, model: "m", wake_mode: "working" } } : {}),
      },
    });
  writeFileSync(jn(dir, "members.json"), members(false));
  writeFileSync(jn(dir, "board.jsonl"), "");
  writeFileSync(jn(brain, worker, ".system_generated", "logs", "transcript.jsonl"), `${JSON.stringify({ type: "PLANNER_RESPONSE", tool_calls: [] })}\n`);
  const updates: { swarm: { members: { name: string; activity?: string | null }[] } | null }[] = [];
  let reads = 0;
  const stop = watchAgySwarm(`agy:antigravity-cli:${coord}`, (u) => updates.push(u as never), {
    root,
    debounceMs: 20,
    onRead: () => reads++,
  });
  try {
    await waitFor(() => updates.length >= 1, 3000);
    mkdirSync(jn(brain, late, ".system_generated", "logs"), { recursive: true });
    writeFileSync(jn(brain, late, ".system_generated", "logs", "transcript.jsonl"), `${JSON.stringify({ type: "PLANNER_RESPONSE", tool_calls: [] })}\n`);
    writeFileSync(jn(dir, "members.json"), members(true));
    await waitFor(() => updates.at(-1)?.swarm?.members.some((m) => m.name === "late") === true, 3000);
    const readsAtGrow = reads;
    writeFileSync(
      jn(brain, late, ".system_generated", "logs", "transcript.jsonl"),
      `${JSON.stringify({ type: "PLANNER_RESPONSE", tool_calls: [{ name: "read_file", args: { Path: "/late.ts" } }] })}\n`,
    );
    await waitFor(() => updates.at(-1)?.swarm?.members.find((m) => m.name === "late")?.activity === "Read late.ts", 3000);
    // Exactly one further read: the transcript edit arms one debounced
    // refresh of the (now watched) late member. A > readsAtGrow lane still
    // passes on one unrelated poll read, never proving that edit reached
    // the late watch (bench-verdict §4: a case never reaching the compared
    // work passes as its pin); the exact increment refuses that here.
    expect(reads - readsAtGrow, "reads after late transcript edit").toBe(1);
  } finally {
    stop();
    sweepScratch();
  }
});

// Proof owed by the exchangeUnchanged fast path (server/agy-watch.ts): skipping
// the whole-payload stringify when the swarm ref is unchanged and all five
// Exchange fields match is claimed byte-identical to the serialized compare.
// inspectAgySwarm builds a fresh swarm object per refresh, so on the direct
// watchAgySwarm path the swarm ref always differs and the serialized compare
// decides -- every transition below re-emits there regardless of the hand
// list. The fast path only engages when the swarm ref is reused, which no
// public watcher path does today (watchAgyList strips sendLogs and reuses
// swarm refs in its own sig cache, a different compare). So this test pins
// the observable contract the fast path must preserve -- each single-field
// send-log transition re-emits through the public watcher, and an identical
// re-read does not strand a later change -- plus a schema guard: a new
// Exchange field fails here until it gets its own isolated transition below.
// The public path does NOT isolate a dropped compare field (the fresh swarm
// ref masks it: serialized !== lastSerialized decides regardless), so the
// same-ref isolation lives in the next test, against the shipped
// exchangeEqual by construction -- no same-ref refresh seam faked, no sleep.
test.serial("agy-watch re-emits exchange transitions and preserves the serialized verdict", async () => {
  const { mkdirSync, writeFileSync } = await import("node:fs");
  const { join: jn } = await import("node:path");
  const { watchAgySwarm } = await import("../server/agy-watch");
  const { scratchRoot, sweepScratch, waitFor } = await import("./scratch");
  const root = scratchRoot("watch-exchange-");
  const conv = "44444444-4444-4444-8444-444444444444";
  const brain = jn(root, "antigravity-cli", "brain");
  const dir = jn(brain, conv, ".system_generated", "swarm");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    jn(dir, "members.json"),
    JSON.stringify({ title: "t", members: { coordinator: { conversation_id: conv, model: "m", role: "Coordinator", wake_mode: "mentions" } } }),
  );
  writeFileSync(jn(dir, "board.jsonl"), "");
  const sendLogs = jn(root, "send");
  mkdirSync(sendLogs, { recursive: true });
  const logPath = jn(sendLogs, `${conv}.jsonl`);
  const sent = (text: string, at: number) => JSON.stringify({ event: "sent", text, at });
  const resultLine = (response: string) => JSON.stringify({ event: "result", result: { status: "SUCCESS", response } });
  const errorLine = (error: string) => JSON.stringify({ event: "result", result: { status: "ERROR", error } });
  const writeLog = (lines: string[]) => writeFileSync(logPath, lines.join("\n") + "\n");
  writeLog([sent("hello", 1_700_000_000_000)]);
  type Upd = { exchange: { text: string; at: number; reply: string | null; error: string | null; working: boolean } | null };
  const updates: Upd[] = [];
  const stop = watchAgySwarm(`agy:antigravity-cli:${conv}`, (u) => updates.push(u as never), { root, sendLogs, debounceMs: 20 });
  try {
    await waitFor(() => updates.length >= 1 && updates.at(-1)?.exchange?.text === "hello", 3000);
    expect(updates.at(-1)?.exchange).toMatchObject({ text: "hello", at: 1_700_000_000_000, reply: null, working: false });
    const steps: { label: string; lines: string[]; want: (e: Upd["exchange"]) => boolean }[] = [
      { label: "text", lines: [sent("hello again", 1_700_000_000_000)], want: (e) => e?.text === "hello again" },
      { label: "at", lines: [sent("hello again", 1_700_000_001_000)], want: (e) => e?.at === 1_700_000_001_000 },
      { label: "reply appears", lines: [sent("hello again", 1_700_000_001_000), resultLine("hi back")], want: (e) => e?.reply === "hi back" && e?.error === null },
      { label: "reply text", lines: [sent("hello again", 1_700_000_001_000), resultLine("hi again")], want: (e) => e?.reply === "hi again" },
      { label: "error appears", lines: [sent("hello again", 1_700_000_001_000), errorLine("boom")], want: (e) => e?.error === "boom" && e?.reply === null },
      { label: "error text", lines: [sent("hello again", 1_700_000_001_000), errorLine("kaboom")], want: (e) => e?.error === "kaboom" },
    ];
    for (const step of steps) {
      const before = updates.length;
      writeLog(step.lines);
      await waitFor(() => step.want(updates.at(-1)?.exchange ?? null), 3000);
      // Exactly one new update per step, not >before: a > lane accepts
      // extra re-emits (a double-emit regression) as this step's pass and
      // would still pass if a step emitted twice and the next emitted
      // correctly — the transition count is the verdict, so pin it.
      expect(updates.length - before, step.label).toBe(1);
    }
    // Identical re-read must not strand the next change: rewrite same bytes,
    // then change only `at`; the change still lands.
    writeLog(steps.at(-1)!.lines);
    writeLog([sent("hello again", 1_700_000_002_000), errorLine("kaboom")]);
    await waitFor(() => updates.at(-1)?.exchange?.at === 1_700_000_002_000, 3000);
    // Schema guard: a new Exchange field fails here until it gets its own
    // isolated transition in the exchangeEqual test below.
    // (`working` transitions need a live child process, not a log edit --
    // they still isolate by construction there.)
    const { exchange: exchangeSchema } = await import("../shared/swarm");
    expect(Object.keys(exchangeSchema.shape).sort()).toEqual(["at", "error", "reply", "text", "working"]);
  } finally {
    stop();
    sweepScratch();
  }
});

// Same-ref isolation owed by the exchangeUnchanged fast path (section 6: an
// optimization's proof must fail on the fault it guards). On the public
// watcher path inspectAgySwarm returns a fresh swarm ref per refresh, so
// `unchanged` never engages there and the serialized compare re-emits
// regardless -- a compare that drops one field passes every public
// transition above. The shipped compare is exchangeEqual itself, so each
// single-field transition is pinned here by construction: dropping any
// field's check (or adding a schema field without a transition here) fails
// below, with no live child process and no wall-clock wait involved.
test("agy-watch exchangeEqual isolates every Exchange field transition", async () => {
  const { exchangeEqual } = await import("../server/agy-watch");
  const { exchange: exchangeSchema } = await import("../shared/swarm");
  type Ex = { text: string; at: number; reply: string | null; error: string | null; working: boolean };
  const base: Ex = { text: "hello", at: 1_700_000_000_000, reply: null, error: null, working: false };
  // Identical values in fresh objects compare equal (the lastExchange-rebuilt
  // case the fast path exists for); null equals only null.
  expect(exchangeEqual(base, { ...base })).toBe(true);
  expect(exchangeEqual(null, null)).toBe(true);
  expect(exchangeEqual(base, null)).toBe(false);
  expect(exchangeEqual(null, base)).toBe(false);
  // Each field alone decides: one changed field must read as changed.
  const transitions: [string, Ex][] = [
    ["text", { ...base, text: "hello again" }],
    ["at", { ...base, at: 1_700_000_001_000 }],
    ["reply", { ...base, reply: "hi back" }],
    ["error", { ...base, error: "boom" }],
    ["working", { ...base, working: true }],
  ];
  for (const [label, next] of transitions) {
    expect(exchangeEqual(base, next), label).toBe(false);
    expect(exchangeEqual(next, base), `${label} symmetric`).toBe(false);
  }
  // Key-set guard: every schema field is covered by a transition above, and a
  // shape drift (extra/missing key) reads as changed, never as equal -- so a
  // new Exchange field cannot pass silently before its transition is added.
  expect(transitions.map(([label]) => label).sort()).toEqual(Object.keys(exchangeSchema.shape).sort());
  expect(exchangeEqual(base, { ...base, extra: 1 } as Ex)).toBe(false);
  const { working: _dropped, ...missing } = base;
  expect(exchangeEqual(base, missing as Ex)).toBe(false);
});

test.serial("agy-watch inspect-failure retry backs off instead of spinning on a 0 ms debounce", async () => {
  // The inspect-throw retry rode the plain debounce schedule(): with
  // debounceMs 0 a permanently unreadable swarm re-read every macrotask
  // forever. It now rides the torn-retry backoff like the torn path.
  // Assert the delays handed to setTimeout, not wall gaps, for the same
  // load reasons as the torn-retry test above.
  const { mkdirSync, writeFileSync } = await import("node:fs");
  const { join: jn } = await import("node:path");
  const { watchAgySwarm } = await import("../server/agy-watch");
  const { scratchRoot, sweepScratch, waitFor } = await import("./scratch");
  const root = scratchRoot("inspect-retry-");
  const conv = "11111111-1111-4111-8111-111111111111";
  const dir = jn(root, "antigravity-cli", "brain", conv, ".system_generated", "swarm");
  mkdirSync(dir, { recursive: true });
  writeFileSync(jn(dir, "members.json"), "{");
  const reads: number[] = [];
  const realSetTimeout = globalThis.setTimeout;
  const delays: unknown[] = [];
  globalThis.setTimeout = ((fn: unknown, delay?: unknown, ...args: unknown[]) => {
    delays.push(delay);
    return realSetTimeout(fn as never, 5, ...(args as never[]));
  }) as typeof setTimeout;
  let stop: ReturnType<typeof watchAgySwarm> | undefined;
  try {
    stop = watchAgySwarm(`agy:antigravity-cli:${conv}`, () => {}, {
      root,
      debounceMs: 0,
      onRead: () => reads.push(performance.now()),
    });
    await waitFor(() => reads.length >= 4, 6000);
    stop();
    stop = undefined;
    expect(reads.length).toBeGreaterThanOrEqual(4);
    // No 0 ms timer may be armed for the retry: the torn backoff floors it.
    expect(delays.every((d) => d !== 0), `delays=${JSON.stringify(delays)}`).toBe(true);
  } finally {
    globalThis.setTimeout = realSetTimeout;
    stop?.();
    sweepScratch();
  }
});

test("stash keep refuses a value whose second read flips finite, keeping the previous copy", async () => {
  // keep() decides finiteness from a walk that re-reads the value after
  // stringify. A stateful toJSON/getter returning NaN on the serialization
  // read and a finite number on the walk read passed the walk and stored
  // the first read's text, where the NaN slot had already mangled to null:
  // recall then handed a nullable schema a genuine-looking {n:null} the
  // reply never held. Re-serializing before the walk must refuse any
  // changed second text (previous copy stays), exactly like a second-read
  // throw, while genuine nulls and steady values still keep.
  const { keep, recall } = await import("../client/stash");
  const { z } = await import("zod");
  const data = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      get length() {
        return data.size;
      },
      key: (i: number) => [...data.keys()][i] ?? null,
      getItem: (k: string) => data.get(k) ?? null,
      setItem: (k: string, v: string) => void data.set(k, v),
      removeItem: (k: string) => void data.delete(k),
    },
  });
  try {
    const nullable = z.object({ n: z.number().nullable() });
    keep("a", { n: 1 });
    let calls = 0;
    const flippingHook = {
      toJSON() {
        calls++;
        return calls % 2 === 1 ? { n: Number.NaN } : { n: 5 };
      },
    };
    expect(() => keep("a", flippingHook)).not.toThrow();
    expect(recall("a", nullable)).toEqual({ n: 1 });
    expect(data.get("paseo-swarm:last:a")).toBe('{"n":1}');
    let reads = 0;
    const flippingGetter: Record<string, unknown> = {};
    Object.defineProperty(flippingGetter, "n", {
      enumerable: true,
      get() {
        reads++;
        return reads % 2 === 1 ? Number.NaN : 5;
      },
    });
    expect(() => keep("a", flippingGetter)).not.toThrow();
    expect(recall("a", nullable)).toEqual({ n: 1 });
    // Genuine nulls and steady finite reads keep byte-for-byte.
    keep("a", { n: null });
    expect(recall("a", nullable)).toEqual({ n: null });
    keep("a", { n: 5 });
    expect(recall("a", nullable)).toEqual({ n: 5 });
  } finally {
    Reflect.deleteProperty(globalThis, "localStorage");
  }
});

// SIMD-review lane equivalence (auto-fix, test-only): parseTime's canonical
// fast path (client/bits.tsx) claims byte-identical verdicts to the legacy
// rewrite on every shape it accepts, and fall-through everywhere else. The
// narrator shapes pin one representative per family; here every lane
// boundary of the gate is swept against that scalar reference: each
// HH/MM/SS/offset hour and minute, fraction lengths, and separators that
// are accepted runs vs runs containing U+2028/U+2029 (which the legacy
// parser rejects while the rewrite accepts). A gate loosened by one lane
// (offset minute <= 60, hour <= 99, a 2028 separator admitted) resurrects
// an instant the rewrite reads as NaN -- or vice versa -- and fails here
// even though the representative shapes still pass.
test("parseTime fast path equals the legacy rewrite on every gate boundary lane", async () => {
  const { mock } = await import("bun:test");
  mock.module("react-native", () => reactNativeStub);
  const { parseTime } = await import("../client/bits");
  const legacy = (t: string) => {
    const s = t.trim();
    return Date.parse(s.includes("T") ? s : s.replace(/\s+/, "T"));
  };
  const eq = (a: number, b: number) => (Number.isNaN(a) && Number.isNaN(b)) || a === b;
  const p2 = (n: number) => String(n).padStart(2, "0");
  const shapes: string[] = [];
  for (let hh = 0; hh < 100; hh++) {
    shapes.push(`2026-12-10 ${p2(hh)}:00:00`, `2026-12-10 ${p2(hh)}:00:00Z`, `2026-12-10 ${p2(hh)}:00:00.5+02:00`, `2026-12-10 ${p2(hh)}:00`);
  }
  for (let mm = 0; mm < 100; mm++) {
    shapes.push(`2026-12-10 10:${p2(mm)}:00`, `2026-12-10 10:${p2(mm)}`);
  }
  for (let ss = 0; ss < 100; ss++) {
    shapes.push(`2026-12-10 10:00:${p2(ss)}`, `2026-12-10 10:00:${p2(ss)}-05:30`);
  }
  for (let oh = 0; oh < 100; oh++) {
    for (const om of [0, 30, 59, 60, 99]) shapes.push(`2026-12-10 10:00:00+${p2(oh)}:${p2(om)}`, `2026-12-10 10:00:00.123-${p2(oh)}:${p2(om)}`);
  }
  for (let om = 0; om < 100; om++) shapes.push(`2026-12-10 10:00:00+02:${p2(om)}`);
  for (let n = 1; n <= 20; n++) {
    const f = "1".repeat(n);
    shapes.push(`2026-12-10 10:00:00.${f}`, `2026-12-10 10:00:00.${f}Z`, `2026-12-10 24:00:00.${f}+02:00`, `2026-12-10 10:00:60.${f}`);
  }
  for (const sep of [" ", "\t\n", "\u00a0", "\u2003", "\u202f", "\u3000", "\ufeff", " \u00a0\t"]) {
    shapes.push(`2026-12-10${sep}10:00:00`, `2026-12-10${sep}10:00:00+02:00`);
  }
  for (const sep of ["\u2028", "\u2029", " \u2028 ", "\u2028 ", " \u2029"]) {
    shapes.push(`2026-12-10${sep}10:00:00`);
  }
  for (const y of ["0000", "0001", "0099", "0100", "0999"]) shapes.push(`${y}-06-15 12:00:00`);
  // Exact count (400+200+200+1000+100+80+16+5+5): a ">1500" lane still
  // passes if a whole push family above silently empties (e.g. a loop
  // bound typo), judging the survivors as the sweep — a case never
  // reaching the compared work passing as its pin (§4 non-vacuity).
  expect(shapes.length).toBe(2006);
  for (const t of shapes) {
    const got = parseTime(t);
    const want = legacy(t);
    // No JSON.stringify message: eagerly stringified per shape (~1500);
    // keep the shape in the failure via the eq inputs only.
    expect(eq(got, want)).toBe(true);
  }
});

// SIMD-review lane equivalence (auto-fix, test-only): the single-scan
// mayHoldMangledNull gate (client/stash.ts) replaces four includes passes
// and must keep the same verdicts: a candidate null (index 0, or after
// colon/comma/[) earns the finiteness walk. The object-slot shapes are
// pinned in tests/assets.test.ts; here the lanes it does not reach:
// top-level non-finite (text exactly "null", the index-0 lane), array-root
// non-finite, a genuine top-level null and a "null" string (both keep),
// and a string faking a candidate slot while a real mangled slot hides
// later in the same text (the walk must still run and refuse).
test("stash mangled-null gate covers top-level and array lanes, keeps genuine nulls", async () => {
  const { keep, recall } = await import("../client/stash");
  const { z } = await import("zod");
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
  try {
    keep("top-nan", Number.NaN);
    expect(data.has("paseo-swarm:last:top-nan"), "top-level NaN").toBe(false);
    keep("top-inf", Number.POSITIVE_INFINITY);
    expect(data.has("paseo-swarm:last:top-inf"), "top-level Infinity").toBe(false);
    keep("top-neginf", Number.NEGATIVE_INFINITY);
    expect(data.has("paseo-swarm:last:top-neginf"), "top-level -Infinity").toBe(false);
    keep("arr-first", [Number.NaN, 1]);
    expect(data.has("paseo-swarm:last:arr-first"), "array first NaN").toBe(false);
    keep("arr-later", [1, Number.POSITIVE_INFINITY]);
    expect(data.has("paseo-swarm:last:arr-later"), "array later Infinity").toBe(false);
    keep("arr-nested", [{ n: 1 }, [Number.NaN]]);
    expect(data.has("paseo-swarm:last:arr-nested"), "nested array NaN").toBe(false);
    keep("fake-then-real", { s: ":null", n: Number.NaN });
    expect(data.has("paseo-swarm:last:fake-then-real"), "fake then real").toBe(false);
    keep("arr-fake-then-real", [":null", Number.NaN]);
    expect(data.has("paseo-swarm:last:arr-fake-then-real"), "array fake then real").toBe(false);
    keep("good-top-null", null);
    expect(data.get("paseo-swarm:last:good-top-null")).toBe("null");
    expect(recall("good-top-null", z.null())).toBeNull();
    keep("good-top-str", "null");
    expect(data.get("paseo-swarm:last:good-top-str")).toBe('"null"');
    keep("good-arr-nulls", [null, 1, null]);
    expect(data.get("paseo-swarm:last:good-arr-nulls")).toBe("[null,1,null]");
    keep("good-fake", { s: ":null,null[null" });
    expect(data.get("paseo-swarm:last:good-fake")).toBe('{"s":":null,null[null"}');
    keep("keep-me", { n: 1 });
    keep("keep-me", [Number.NaN]);
    expect(recall("keep-me", z.object({ n: z.number() }))).toEqual({ n: 1 });
  } finally {
    Reflect.deleteProperty(globalThis, "localStorage");
  }
});

// SIMD-review lane equivalence (auto-fix, test-only): exchangeEqual
// (server/agy-watch.ts) compares Exchange values with Object.is per key,
// which differs from === on NaN (Object.is equal) and -0/+0 (not equal).
// Pin both lanes by construction, like the field-transition test above.
test("agy-watch exchangeEqual uses Object.is lanes (NaN equal, -0 differs)", async () => {
  const { exchangeEqual } = await import("../server/agy-watch");
  type Ex = { text: string; at: number; reply: string | null; error: string | null; working: boolean };
  const base: Ex = { text: "hello", at: 1_700_000_000_000, reply: null, error: null, working: false };
  expect(exchangeEqual({ ...base, at: Number.NaN }, { ...base, at: Number.NaN })).toBe(true);
  expect(exchangeEqual({ ...base, at: -0 }, { ...base, at: 0 })).toBe(false);
  expect(exchangeEqual({ ...base, at: 0 }, { ...base, at: -0 })).toBe(false);
  expect(exchangeEqual({ ...base, at: -0 }, { ...base, at: -0 })).toBe(true);
  // Key-count lane: a present-but-undefined reply vs a missing reply differ
  // in key count, so the shipped compare reads changed (shape drift), never
  // equal -- the per-key undefined read is only reached at equal counts.
  const withUndef = { ...base, reply: undefined } as unknown as Ex;
  const missingReply = { ...base } as unknown as Ex;
  delete (missingReply as Record<string, unknown>).reply;
  expect(exchangeEqual(withUndef, missingReply)).toBe(false);
});

// Concurrency lane: an abort landing while push() is in flight must not run
// commit afterwards. The pusher awaits push, so the check-then-act window is
// exactly the abort: without the post-push re-check, a dead subscription's
// commit publishes dedupe state for a snapshot no live client owns.
test("makePusher: abort during in-flight push skips commit, normal delivery still commits", async () => {
  const { makePusher } = await import("../index.server");
  const ac = new AbortController();
  let commits = 0;
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  let first = true;
  const delivered: string[] = [];
  // Completion witness for the first push: pushedAtPush is set inside the push
  // itself, after its await, so gating on it proves the aborted push settled
  // (not merely that wall time passed) before the commit verdict is read.
  let pushedAtPush = false;
  const emit = makePusher<string>(
    async (ev) => {
      if (first) {
        first = false;
        await gate;
        pushedAtPush = true;
      }
      delivered.push(ev);
    },
    ac.signal,
    (ev) => ({
      event: ev,
      commit: () => {
        commits++;
      },
    }),
  );
  emit("A");
  await Promise.resolve();
  await Promise.resolve();
  ac.abort();
  release();
  // Poll on the settled-push witnesses (pushedAtPush and delivered A) instead
  // of Bun.sleep(10): a fixed sleep can expire before the pump resumes after
  // the gate (loaded/worker-throttled runner, pump still parked awaiting the
  // gate), then commits is still 0 vacuously and emitting B would queue
  // behind A on a live pump rather than hitting the aborted-drop path — the
  // verdict cannot tell a skipped commit from a not-yet-run one, and the
  // asserts below would pass without the post-push abort re-check ever
  // running (the same false-pass shape art.test.ts pins for throttled
  // ticks). waitFor times out (fail) if the push never settles, never a
  // vacuous pass.
  const { waitFor } = await import("./scratch");
  await waitFor(() => pushedAtPush && delivered.length >= 1, 3000, "gated first pusher push settled and delivered A after release");
  // Deliveries after the abort are dropped; a second emit cannot advance
  // delivered/commits, so no settle wait is owed for it.
  emit("B");
  expect(delivered).toEqual(["A"]);
  expect(commits).toBe(0);
  const ac2 = new AbortController();
  let commits2 = 0;
  const delivered2: string[] = [];
  const emit2 = makePusher<string>(
    async (ev) => {
      delivered2.push(ev);
    },
    ac2.signal,
    (ev) => ({
      event: ev,
      commit: () => {
        commits2++;
      },
    }),
  );
  emit2("X");
  // Same settle-witness rule as above: no fixed sleep; the commit runs inside
  // the pump after push resolves, so wait until it lands (timeout fails).
  await waitFor(() => delivered2.length >= 1 && commits2 === 1, 3000, "normal pusher delivery X to commit");
  expect(delivered2).toEqual(["X"]);
  expect(commits2).toBe(1);
  ac2.abort();
});

// SIMD-review lane equivalence (auto-fix, test-only): capped() in
// server/agysend.ts is resultOf's hand-walked "at most max UTF-16 units, no
// split pair" form, reached through lastExchange for both the 4000-unit
// reply cap and the 300-unit error cap. Existing pins cover a reply cut
// inside a pair at 3999; the boundary lanes around both caps are unpinned:
// exact-cap lengths (a `<=` flipped to `<` truncates a full-length reply),
// one-past (an off-by-one admits a unit extra), a pair ending exactly on
// the cap (kept whole) vs straddling it (dropped whole, never a lone high
// surrogate), the reply trim applied before the cap (padding past the cap
// must not consume cap units), and the error fallbacks (empty/non-string
// error reads the generic message; a whitespace-only error is kept, not
// trimmed). Expectations are the scalar reference from this fixture, never
// read back from the code under test.
test("lastExchange cap lanes: exact, one-past, straddle, trim-before-cap, error fallbacks", async () => {
  const { lastExchange } = await import("../server/agysend");
  const { scratchRoot, sweepScratch } = await import("./scratch");
  const dir = scratchRoot("agysend-cap-lanes-");
  try {
    const conv = "11111111-1111-4111-8111-111111111111";
    const sent = JSON.stringify({ event: "sent", text: "go", at: 1_700_000_000_000 });
    const refCapped = (s: string, max: number): string => {
      const limit = Number.isFinite(max) ? Math.max(0, Math.trunc(max)) : 0;
      if (s.length <= limit) return s;
      let end = limit;
      if (end <= 0) return "";
      const c = s.charCodeAt(end - 1);
      if (c >= 0xd800 && c <= 0xdbff) end--;
      return s.slice(0, end);
    };
    const smoke = (result: unknown) => {
      writeFileSync(join(dir, `${conv}.jsonl`), [sent, JSON.stringify({ event: "result", result })].join("\n") + "\n");
      return lastExchange(`agy:antigravity-cli:${conv}`, dir);
    };
    const hi = "\uD83D";
    const lo = "\uDE00";
    // Reply cap (4000): exact fits whole, one past truncates, a pair on the
    // cap survives, a straddling pair drops whole (no lone surrogate out).
    expect(smoke({ status: "SUCCESS", response: "r".repeat(4000) })?.reply).toBe("r".repeat(4000));
    expect(smoke({ status: "SUCCESS", response: "r".repeat(4001) })?.reply).toBe(refCapped("r".repeat(4001), 4000));
    expect(smoke({ status: "SUCCESS", response: "r".repeat(3998) + hi + lo })?.reply).toBe("r".repeat(3998) + hi + lo);
    const straddled = smoke({ status: "SUCCESS", response: "r".repeat(3999) + hi + lo + "tail" })?.reply ?? "";
    expect(straddled).toBe("r".repeat(3999));
    expect(straddled.charCodeAt(straddled.length - 1)).toBe(0x72);
    // Trim runs before the cap: surrounding padding must not eat cap units,
    // and a whitespace-only reply caps to empty, not to spaces.
    expect(smoke({ status: "SUCCESS", response: "  " + "r".repeat(4000) + "  " })?.reply).toBe("r".repeat(4000));
    expect(smoke({ status: "SUCCESS", response: " \n\t " })?.reply).toBe("");
    // Error cap (300): same boundary lanes, and no trim on the error text.
    expect(smoke({ status: "FAIL", error: "e".repeat(300) })?.error).toBe("e".repeat(300));
    const errStraddled = smoke({ status: "FAIL", error: "e".repeat(299) + hi + lo + "tail" })?.error ?? "";
    expect(errStraddled).toBe("e".repeat(299));
    expect(smoke({ status: "FAIL", error: "e".repeat(298) + hi + lo })?.error).toBe("e".repeat(298) + hi + lo);
    expect(smoke({ status: "FAIL", error: "   " })?.error).toBe("   ");
    // Fallbacks: empty and non-string errors read the generic message; a
    // non-SUCCESS status never surfaces the response as a reply.
    expect(smoke({ status: "FAIL", error: "" })?.error).toBe("agy reported an error");
    expect(smoke({ status: "FAIL", error: 42 })?.error).toBe("agy reported an error");
    expect(smoke({ status: "FAIL" })?.error).toBe("agy reported an error");
    expect(smoke({ status: "success", response: "x", error: "e" })).toMatchObject({ reply: null, error: "e" });
    expect(smoke(null)?.error).toBe("agy reported an error");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    sweepScratch();
  }
});

// SIMD-review lane equivalence (auto-fix, test-only): coordinatorConversation
// (server/agysend.ts) is the index-slice form of the split-and-rejoin rule
// its comment states: exactly the `agy:antigravity-cli:` prefix plus a
// CONV_ID UUID, else null (the conv names a file under the send log dir,
// never a caller's path segment). Existing pins cover the product spelling,
// a traversal spelling, and a trailing `:extra`; the lanes beside them are
// unpinned: prefix case (both halves), a bare prefix with empty conv, the
// UUID length lanes (35/37 chars), a non-hex lane, a dash-shape lane, an
// uppercase UUID (CONV_ID is case-insensitive, so it names the conv), and
// the all-zero/all-f UUID bounds. Every lane is judged against the scalar
// startsWith/slice reference built here, so a loosened prefix or a widened
// CONV_ID class fails here even though the representative shapes pass.
test("coordinatorConversation lanes equal the split reference on prefix and UUID boundaries", async () => {
  const { coordinatorConversation } = await import("../server/agysend");
  const { CONV_ID } = await import("../server/native");
  const prefix = "agy:antigravity-cli:";
  const ref = (id: string): string | null => {
    if (!id.startsWith(prefix)) return null;
    const conv = id.slice(prefix.length);
    return conv !== "" && CONV_ID.test(conv) ? conv : null;
  };
  const uuid = "123e4567-e89b-42d3-a456-426614174000";
  const ids = [
    "",
    prefix,
    prefix + uuid,
    prefix + uuid.toUpperCase(),
    "AGY:antigravity-cli:" + uuid,
    "agy:ANTIGRAVITY-CLI:" + uuid,
    prefix + uuid + ":x",
    prefix + uuid + " ",
    " " + prefix + uuid,
    "agy:antigravity-cli",
    "x" + prefix + uuid,
    prefix + uuid.slice(0, 35),
    prefix + uuid + "0",
    prefix + "123e4567-e89b-42d3-a456-42661417400g",
    prefix + "123e4567xe89b-42d3-a456-426614174000",
    prefix + uuid.replaceAll("-", ""),
    prefix + uuid + "\n",
    prefix + "ffffffff-ffff-ffff-ffff-ffffffffffff",
    prefix + "00000000-0000-0000-0000-000000000000",
    prefix + ":",
    prefix + "../../etc",
  ];
  // Exact count: a ">15" lane still passes if several boundary shapes
  // above are silently dropped, judging the survivors as the sweep.
  expect(ids.length).toBe(21);
  for (const id of ids) expect(coordinatorConversation(id), JSON.stringify(id)).toBe(ref(id));
  // The case-insensitive UUID lane keeps its spelling: the conv extracted
  // is the suffix verbatim, never lowercased, so the log file named is the
  // caller's own hex case.
  expect(coordinatorConversation(prefix + uuid.toUpperCase())).toBe(uuid.toUpperCase());
});

// Concurrency (auto-fix): overview's done scans share the module-level DONE
// regex with shared/replay.ts. The reset-before-test guard only protects the
// next test; a throw mid-walk (a hostile text getter on a post-like board
// object) used to escape with the shared cursor wherever the failing test
// left it — today a no-op under /i-only flags, a poisoned cursor that
// false-negatives the next caller the day DONE gains /g or /y. The scans'
// finally blocks must restore lastIndex = 0 on the throw path too, and the
// throw itself must still propagate (nothing swallowed).
test("donePosts/doneAndLatest restore the shared DONE cursor when a post text throws", async () => {
  const { mock } = await import("bun:test");
  mock.module("react-native", () => reactNativeStub);
  mock.module("@getpaseo/plugin/client", () => pluginClientStub);
  mock.module("@getpaseo/plugin/client/ui", () => pluginUiStub);
  const { donePosts, doneAndLatest } = await import("../client/overview");
  const { DONE } = await import("../shared/replay");
  const poisoned = () =>
    Object.defineProperty({ seq: 1, from: "coord", text: "[done] x" }, "text", {
      get() {
        DONE.lastIndex = 7;
        throw new Error("hostile getter");
      },
    });
  // donePosts: the throwing post is walked first (newest), so the throw
  // escapes with the cursor poisoned unless the finally restores it.
  DONE.lastIndex = 0;
  expect(() => donePosts([poisoned()] as never)).toThrow("hostile getter");
  expect(DONE.lastIndex).toBe(0);
  // doneAndLatest: same walk, same restore.
  DONE.lastIndex = 0;
  expect(() => doneAndLatest([poisoned()] as never, "coord")).toThrow("hostile getter");
  expect(DONE.lastIndex).toBe(0);
  // A normal walk still matches exactly the done posts, cursor home after.
  const ok = [
    post(1, "a", [], "[done] shipped"),
    post(2, "b", [], "still working"),
    post(3, "c", [], "[completed] landed"),
  ];
  expect(donePosts(ok).map((p) => p.seq)).toEqual([3, 1]);
  expect(DONE.lastIndex).toBe(0);
  expect(doneAndLatest(ok, "a").done.map((p) => p.seq)).toEqual([3, 1]);
  expect(DONE.lastIndex).toBe(0);
});

// Proof owed by the shared EMPTY_POSTS return (client/overview.tsx
// doneAndLatest): with no done post it hands back the module singleton
// (stable across calls), so `===` memo compares see no change. The
// singleton is returned as-is (not frozen/copied), so a caller mutating
// the result would poison every later call; Summary only reads length/map.
// Pin identity here so handing back a fresh [] per call (defeating the
// stable-ref optimisation) or a shared non-empty array fails.
test("doneAndLatest empty-done identity: stable shared empty across calls", async () => {
  const { mock } = await import("bun:test");
  mock.module("react-native", () => reactNativeStub);
  mock.module("@getpaseo/plugin/client", () => pluginClientStub);
  mock.module("@getpaseo/plugin/client/ui", () => pluginUiStub);
  const { doneAndLatest } = await import("../client/overview");
  const a = doneAndLatest([], "coord");
  const b = doneAndLatest([post(1, "coord", [], "hello")], "coord");
  expect(a.done).toBe(b.done);
  expect(a.done).toEqual([]);
  expect(b.latest?.seq).toBe(1);
  // Non-empty done stays a per-call array (never the shared empty).
  const c = doneAndLatest([post(1, "a", [], "[done] shipped")], "coord");
  expect(c.done).not.toBe(a.done);
  expect(c.done.map((p) => p.seq)).toEqual([1]);
});

// SIMD-review lane equivalence (auto-fix, test-only): narratorOf
// (client/overview.tsx) is the hoisted first-support-match scan behind
// PageStatus's "@name updating/watching" line, with no direct test: its
// support gate, role/name regex lanes, first-match order and
// short-circuit are all unpinned, so dropping the support gate (a crew
// member named *narrator* wins), testing name only (a support member
// whose role names the narrator is missed), or returning the last
// match passed every suite. Pin every lane against the scalar
// reference built here (fresh regex, never the module's /narrator/i):
// support+role, support+name (either case, substring), support matching
// neither, non-support matching both, first of two matches, []
// throughout, plus a generated sweep over support/role/name shapes.
test("narratorOf lanes equal the support-gated first-match reference", async () => {
  const { mock } = await import("bun:test");
  mock.module("react-native", () => reactNativeStub);
  mock.module("@getpaseo/plugin/client", () => pluginClientStub);
  mock.module("@getpaseo/plugin/client/ui", () => pluginUiStub);
  const { narratorOf } = await import("../client/overview");
  type M = { name: string; role: string; support: boolean };
  const m = (name: string, role: string, support: boolean): M => ({ name, role, support });
  // Hoisted verbatim: the regex literal is a per-call invariant; compiling it per
  // ref() call (once per case and once per generated iter below) paid a RegExp
  // construction on every sweep step for the same pattern and flags.
  const NARRATOR_RE = /narrator/i;
  const ref = (members: readonly M[]): M | undefined => {
    for (const x of members) if (x.support && (NARRATOR_RE.test(x.role) || NARRATOR_RE.test(x.name))) return x;
    return undefined;
  };
  const cases: M[][] = [
    [],
    [m("narrator", "narrator", true)],
    [m("scribe-1", "narrator", true)],
    [m("NARRATOR-2", "monitor", true)],
    [m("my-Narrator-bot", "watcher", true)],
    [m("plain", "narrat", true)],
    [m("plain", "monitor", true)],
    [m("narrator", "narrator", false)],
    [m("narrator", "crew", false), m("scribe", "narrator", true)],
    [m("a", "narrator", true), m("b", "narrator", true)],
    [m("a", "crew", true), m("narrator", "crew", false), m("z-narrator-z", "crew", true)],
    [m("x", "", true)],
    [m("", "narrator", true)],
  ];
  let roleLane = 0;
  let nameLane = 0;
  let gatedLane = 0;
  for (const [caseIdx, members] of cases.entries()) {
    const got = narratorOf(members as never);
    // No JSON.stringify message: eagerly stringified per case (same rule as the parseTime sweep below).
    expect(got, `narratorOf case ${caseIdx}`).toBe(ref(members) as never);
    // Hoisted verbatim: got.role is tested once and reused; the old pair
    // re-ran the same role test (and rebuilt the literal) per case, and the
    // gated scan re-allocated its literal per member — same verdicts.
    if (got !== undefined && NARRATOR_RE.test(got.role)) roleLane++;
    else if (got !== undefined && NARRATOR_RE.test(got.name)) nameLane++;
    if (members.some((x) => !x.support && (NARRATOR_RE.test(x.role) || NARRATOR_RE.test(x.name)))) gatedLane++;
  }
  // Non-vacuity: each lane the reference distinguishes must have fired.
  // Exact counts over the fixed case list above, not >0: role hits at
  // indices 1,2,8,9,12 = 5; name hits at 3,4,10 = 3; gated rows at
  // 7,8,10 = 3. A >0 lane still passes if a case above drops and a lane
  // shrinks to one hit (a case never reaching the compared work passing
  // as its pin, bench-verdict §4), so a dropped case now refuses here.
  expect(roleLane).toBe(5);
  expect(nameLane).toBe(3);
  expect(gatedLane).toBe(3);
  // Generated sweep: support x role-match x name-match shapes in both
  // orders, judged lane-for-lane against the reference so a gate drop,
  // a name-only or role-only test, or a last-match walk flips a case.
  let seed = 99;
  const rnd = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 0x100000000;
  };
  const roles = ["", "narrator", "NARRATOR bot", "monitor", "narrat"];
  const names = ["", "narrator", "xNarratorx", "scribe", "narrat"];
  let swept = 0;
  for (let iter = 0; iter < 200; iter++) {
    const n = Math.floor(rnd() * 5);
    const members: M[] = Array.from({ length: n }, () =>
      m(names[Math.floor(rnd() * names.length)]!, roles[Math.floor(rnd() * roles.length)]!, rnd() < 0.5),
    );
    expect(narratorOf(members as never), `iter ${iter}`).toBe(ref(members) as never);
    swept++;
  }
  expect(swept).toBe(200);
});

// SIMD-review lane equivalence (auto-fix, test-only): characterFor's
// 1024-entry name cache (shared/cast.ts) claims bounded FIFO eviction
// ("evict just enough of the oldest ... so a full cache keeps its hot
// names"): the same name must return the same class before the fill,
// after eviction past the cap, and while resident — and a coordinator
// visit must not poison the cached member class. The hermes/art suites
// pin the 512-entry phaseCache eviction and the hash reference, but no
// test fills characterCache past 1024: an eviction that corrupts the
// map (wrong-entry drop served as stale class, unbounded growth, or
// clear-all losing the resident newest lane) passed every suite.
// Fill with 1100 distinct hash-lane names (past the cap even counting
// earlier tests' entries in this process), then re-check the oldest
// (evicted, must re-hash to the same class), a role-lane name, and the
// newest (resident) against the scalar BY_ROLE-then-hash reference.
test("characterFor cache eviction past 1024 reproduces the scalar class", async () => {
  const { CHARACTERS, characterFor } = await import("../shared/cast");
  const BY_ROLE: readonly [RegExp, string][] = [
    [/verif|review|audit|check|guard|lint/i, "knight"],
    [/explor|search|scan|find|fetch|research|scout|harvest/i, "ranger"],
    [/test|bench|perf|profil/i, "alchemist"],
    [/doc|write|readme|scribe|summar|narrat/i, "scholar"],
    [/build|engine|codegen|compile|infra|fix/i, "engineer"],
    [/monitor|watch|ci\b|deploy|ops/i, "automaton"],
    [/crack|stub|unblock|hack|exploit/i, "rogue"],
    [/design|ui|ux|art|render/i, "bard"],
    [/plan|architect|spec/i, "mage"],
  ];
  const refHash = (s: string): string => {
    let h = 2166136261;
    for (const ch of s) h = Math.imul(h ^ (ch.codePointAt(0) ?? 0), 16777619) >>> 0;
    return CHARACTERS[h % CHARACTERS.length]!;
  };
  const refClass = (s: string): string => {
    for (const [re, c] of BY_ROLE) if (re.test(s)) return c;
    return refHash(s);
  };
  const first = "cache-evict-first-zz";
  const roleName = "cache-evict-verifier-zz";
  const firstClass = characterFor(first, "__coordinator__");
  expect(firstClass, first).toBe(refClass(first) as typeof firstClass);
  expect(characterFor(roleName, "__coordinator__"), roleName).toBe("knight" as ReturnType<typeof characterFor>);
  expect(refClass(roleName)).toBe("knight");
  let checked = 0;
  for (let i = 0; i < 1100; i++) {
    const name = `cache-evict-fill-${i}`;
    expect(characterFor(name, "__coordinator__"), name).toBe(refClass(name) as ReturnType<typeof characterFor>);
    checked++;
  }
  expect(checked).toBe(1100);
  // Oldest lane was evicted during the fill: re-hash reproduces it exactly,
  // and a coordinator visit in between does not poison the member class.
  expect(characterFor(first, "__coordinator__"), first).toBe(firstClass);
  expect(characterFor(first, first)).toBe("commander");
  expect(characterFor(first, "__coordinator__"), first).toBe(firstClass);
  expect(characterFor(roleName, "__coordinator__"), roleName).toBe("knight" as ReturnType<typeof characterFor>);
  // Newest lane (resident at the cap) still reproduces after the re-checks.
  expect(characterFor("cache-evict-fill-1099", "__coordinator__")).toBe(refClass("cache-evict-fill-1099") as ReturnType<typeof characterFor>);
});

// SIMD-review lane equivalence (auto-fix, test-only): runAction's
// board_post lane (client/overview.tsx) routes through exactSeq like
// every other seq there (fractional/unsafe/zero targets open nothing,
// only an exact positive safe integer names a post), while open_conv
// and file pass their target verbatim. Only the url lane was pinned
// (tests/overview.test.ts, refused-open warns once): a board_post lane
// that floored 2.5 to post 2, opened #-0/0, or dropped a valid seq
// passed every suite. Pin each dispatch lane against the scalar
// reference rebuilt here: onRef fires only for exact positive safe
// seqs, onOpenConv/onFile fire verbatim, nothing else fires.
test("runAction dispatch lanes equal exactSeq reference on board_post targets", async () => {
  const { mock } = await import("bun:test");
  mock.module("react-native", () => reactNativeStub);
  mock.module("@getpaseo/plugin/client", () => pluginClientStub);
  mock.module("@getpaseo/plugin/client/ui", () => pluginUiStub);
  const { runAction } = await import("../client/overview");
  const calls: string[] = [];
  const links = {
    onRef: (seq: number) => calls.push(`ref:${seq}`),
    onMember: (name: string) => calls.push(`member:${name}`),
    onOpenConv: (name: string) => calls.push(`conv:${name}`),
    onFile: (path: string) => calls.push(`file:${path}`),
    onFeedback: null,
  };
  for (const target of [1, 2, 99, Number.MAX_SAFE_INTEGER]) {
    calls.length = 0;
    runAction({ type: "board_post", target, label: "x" } as never, links as never);
    expect(calls, `board_post ${target}`).toEqual([`ref:${target}`]);
  }
  for (const target of [0, -0, 2.5, -1, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53, 1e21, Number.MIN_SAFE_INTEGER]) {
    calls.length = 0;
    runAction({ type: "board_post", target, label: "x" } as never, links as never);
    expect(calls, `board_post bad ${String(target)}`).toEqual([]);
  }
  calls.length = 0;
  runAction({ type: "open_conv", target: "w1", label: "x" } as never, links as never);
  runAction({ type: "file", target: "/brain/x", label: "x" } as never, links as never);
  expect(calls).toEqual(["conv:w1", "file:/brain/x"]);
});

// Concurrency: the reset-before-test in donePosts/doneAndLatest must run
// AFTER p.text is captured. Resetting first left a window where a hostile
// text getter poisons DONE.lastIndex between reset and test (with a
// future /g or /y that flips the verdict — attacker-controlled ordering).
// Pin the ordering by stubbing DONE.test to record the cursor it sees.
test("donePosts/doneAndLatest capture text before resetting DONE (getter cannot poison the cursor)", async () => {
  const { mock } = await import("bun:test");
  mock.module("react-native", () => reactNativeStub);
  mock.module("@getpaseo/plugin/client", () => pluginClientStub);
  mock.module("@getpaseo/plugin/client/ui", () => pluginUiStub);
  const { donePosts, doneAndLatest } = await import("../client/overview");
  const { DONE } = await import("../shared/replay");
  const realTest = DONE.test.bind(DONE);
  const seenCursors: number[] = [];
  DONE.test = ((s: string) => {
    seenCursors.push(DONE.lastIndex);
    return realTest(s);
  }) as typeof DONE.test;
  try {
    const evil = Object.defineProperty({ seq: 401, from: "mallory" }, "text", {
      get() {
        DONE.lastIndex = 7;
        return "[done] shipped";
      },
    });
    expect(donePosts([evil] as never)).toHaveLength(1);
    expect(seenCursors).toEqual([0]);
    seenCursors.length = 0;
    const evil2 = Object.defineProperty({ seq: 402, from: "mallory" }, "text", {
      get() {
        DONE.lastIndex = 7;
        return "[done] shipped";
      },
    });
    expect(doneAndLatest([evil2] as never, "nobody").done).toHaveLength(1);
    expect(seenCursors).toEqual([0]);
  } finally {
    DONE.test = realTest;
    DONE.lastIndex = 0;
  }
});

// SIMD-review lane equivalence (auto-fix, test-only): rich.tsx's ref lane
// (client/rich.tsx Spans) claims only a "#"+plain-digits ref naming a safe
// positive seq fires onRef; Number() alone would accept "#1e3"/"#0x10"/
// "#+12"/"#12.0"/"# 12" as a different post. The hermes pin drives Rich
// through a full React tree and collectPress; replay.test's pin covers
// richPropsEqual handler identity. This lane pins the press path directly
// from the memo body (no tree walk): no links (onRef absent) fires
// nothing whatever the text, the flat safe lanes fire verbatim
// ("#0012" -> 12), and every Number()-only spelling, zero/#, non-string
// text, and past-safe digits fire nothing - a lane widened to Number()
// alone or missing the safe-integer guard passes the comparator pin
// while opening the wrong post here.
test("Rich ref press lane: only plain-digit safe seqs fire, no-links fires nothing", async () => {
  const { mock } = await import("bun:test");
  mock.module("react-native", () => reactNativeStub);
  const { Rich } = await import("../client/rich");
  const React = await import("react");
  const richBody = ((Rich as unknown as { type?: unknown }).type ?? Rich) as (p: never) => { props: { children: unknown[] } };
  const firedFor = (text: unknown, withRef = true): number[] => {
    const fired: number[] = [];
    const blocks = [{ kind: "para", spans: [{ kind: "ref", text }] }] as never;
    const links = (withRef ? { onRef: (n: number) => fired.push(n) } : {}) as never;
    const el = React.createElement(Rich as never, { colors: {} as never, blocks, links } as never) as unknown as { props: never };
    const tree = richBody(el.props as never);
    const para = tree.props.children[0] as { props: { children: { type: unknown; props: never } } };
    const spansEl = para.props.children;
    const spansBody = (((spansEl.type as { type?: unknown } | undefined)?.type ?? spansEl.type) as (p: never) => { props: { children: Array<{ props: { onPress?: unknown } }> } });
    const spansTree = spansBody(spansEl.props);
    const span = spansTree.props.children[0]!;
    if (typeof span.props.onPress === "function") (span.props.onPress as () => void)();
    return fired;
  };
  expect(firedFor("#12")).toEqual([12]);
  expect(firedFor("#0012")).toEqual([12]);
  expect(firedFor("#9007199254740991")).toEqual([9007199254740991]);
  expect(firedFor("#12", false)).toEqual([]);
  for (const bad of ["# 12", "#12 ", "#1e3", "#0x10", "#+12", "#12.0", "#1.5", "#-3", "#0", "#-0", "#", "#9007199254740992", "#9007199254740993", "#1_2", "12", "", 12, null, undefined]) {
    expect(firedFor(bad), JSON.stringify(bad)).toEqual([]);
  }
});

// SIMD-review lane equivalence (auto-fix, test-only): rich.tsx's bullet
// depth lane (client/rich.tsx Rich) clamps a hand-built depth to the
// prebuilt 0..3 rows (Number.isInteger && >=0 ? min(depth,3)+0 : 0, the
// +0 folding -0 to +0): in-range 0..3 keep their indent, above 3 keeps
// the deepest, negative/non-integer/NaN fall to 0. render.test pins the
// happy depths through a tree walk; this lane pins every edge from the
// memo body directly, including -0 and Infinity. A lane dropping the
// integer guard (1.5 -> row "1.5" undefined style) or the clamp (9 ->
// undefined) passes the parser-cap pins, which never hand-build these.
test("Rich bullet depth lane: clamps to 0..3 rows, non-integer falls to 0", async () => {
  const { mock } = await import("bun:test");
  mock.module("react-native", () => reactNativeStub);
  const { Rich } = await import("../client/rich");
  const React = await import("react");
  const richBody = ((Rich as unknown as { type?: unknown }).type ?? Rich) as (p: never) => { props: { children: unknown[] } };
  const rowOf = (depth: number): { paddingLeft: number; width: number } => {
    const blocks = [{ kind: "bullet", marker: "\u2022", depth, spans: [{ kind: "text", text: "x" }] }] as never;
    const el = React.createElement(Rich as never, { colors: {} as never, blocks } as never) as unknown as { props: never };
    const tree = richBody(el.props as never);
    const row = tree.props.children[0] as { props: { style: { paddingLeft: number }; children: unknown[] } };
    const marker = row.props.children[0] as { props: { style: { width: number } } };
    return { paddingLeft: row.props.style.paddingLeft, width: marker.props.style.width };
  };
  const want = (depth: number) => {
    const d = Number.isInteger(depth) && depth >= 0 ? Math.min(depth, 3) + 0 : 0;
    return { paddingLeft: d * 14, width: 14 };
  };
  for (const depth of [0, -0, 1, 2, 3, 4, 9, 100, -1, -3, 1.5, 2.9, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    const got = rowOf(depth);
    const exp = want(depth);
    expect(Object.is(got.paddingLeft, exp.paddingLeft), `depth ${String(depth)} paddingLeft`).toBe(true);
    expect(Object.is(got.width, exp.width), `depth ${String(depth)} width`).toBe(true);
  }
});

// SIMD-review lane equivalence (auto-fix, test-only): rich.tsx's mention
// lane (client/rich.tsx Spans) renders a "@name" span with a press twin
// only when onMention exists; the text kind renders plain. The lane pins
// all three from the memo body directly: with onMention the "@x" span
// carries onPress firing x (and no onRef, the ref kind alone fires
// onRef); without links the same span carries no onPress at all (a lane
// keying press off kind alone would wire a dead handler / wrong role);
// and a plain text span never gains a press under either handler set.
// A lane collapsing mention into the ref path (onRef(seq) for "@x") or
// dropping the onMention guard passes the richPropsEqual pin, which
// only compares handler identity, never press behaviour.
test("Rich mention/text lanes: press only for mention with onMention, plain otherwise", async () => {
  const { mock } = await import("bun:test");
  mock.module("react-native", () => reactNativeStub);
  const { Rich } = await import("../client/rich");
  const React = await import("react");
  const richBody = ((Rich as unknown as { type?: unknown }).type ?? Rich) as (p: never) => { props: { children: unknown[] } };
  const spanOf = (kind: string, text: unknown, links: unknown): { onPress: unknown; role: unknown; body: unknown } => {
    const blocks = [{ kind: "para", spans: [{ kind, text }] }] as never;
    const el = React.createElement(Rich as never, { colors: {} as never, blocks, links } as never) as unknown as { props: never };
    const tree = richBody(el.props as never);
    const para = tree.props.children[0] as { props: { children: { type: unknown; props: never } } };
    const spansEl = para.props.children;
    const spansBody = (((spansEl.type as { type?: unknown } | undefined)?.type ?? spansEl.type) as (p: never) => { props: { children: unknown[] } });
    const spansTree = spansBody(spansEl.props);
    const span = spansTree.props.children[0] as { props: { onPress?: unknown; accessibilityRole?: unknown; children?: unknown } };
    return { onPress: span.props.onPress, role: span.props.accessibilityRole, body: span.props.children };
  };
  const firedMention = (text: string): string[] => {
    const got: string[] = [];
    const s = spanOf("mention", text, { onMention: (n: string) => got.push(n) });
    if (typeof s.onPress === "function") (s.onPress as () => void)();
    return got;
  };
  expect(firedMention("@ada")).toEqual(["ada"]);
  expect(firedMention("@")).toEqual([""]);
  expect(firedMention("ada")).toEqual(["da"]);
  expect(firedMention("")).toEqual([""]);
  const withRole = spanOf("mention", "@ada", { onMention: (_n: string) => {} });
  expect(withRole.role).toBe("link");
  // No onMention: no press twin, no link role, text verbatim.
  const bare = spanOf("mention", "@ada", {});
  expect(bare.onPress).toBeFalsy();
  expect(bare.role).toBeUndefined();
  expect(bare.body).toBe("@ada");
  const bareNone = spanOf("mention", "@ada", undefined);
  expect(bareNone.onPress).toBeFalsy();
  // Plain text never presses under either handler set.
  const plain = spanOf("text", "@ada", { onMention: (_n: string) => {}, onRef: (_n: number) => {} });
  expect(plain.onPress).toBeUndefined();
  expect(plain.body).toBe("@ada");
});
