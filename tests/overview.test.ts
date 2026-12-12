import { afterEach, expect, mock, test } from "bun:test";
import { captureErrors, lcg, pluginUiStub, reactNativeStub, waitFor } from "./scratch";
import type { Control, Line } from "../server/channels";
import { VIEW_MAX_BYTES, readView, sanitizePlan, sanitizeView } from "../server/overview";
import { boardModel, briefTitle } from "../shared/tasks";

const ROSTER = new Set(["coordinator", "docs-writer", "checker"]);

// Global plants below (localStorage via defineProperty, matchMedia,
// add/removeEventListener) restore in their own try/finally, but a test that
// times out or is killed never runs its finally, leaking the fake global into
// every later test in this process (proven in isolation: a hanging plant
// test leaves localStorage readable by the next test). afterEach runs on
// timeout too (same verified pattern as tests/art.test.ts), so restore every
// planted global from its module-load capture after each test.
const PLANTED_GLOBALS = {
  matchMedia: (globalThis as { matchMedia?: unknown }).matchMedia,
  addEventListener: (globalThis as { addEventListener?: unknown }).addEventListener,
  removeEventListener: (globalThis as { removeEventListener?: unknown }).removeEventListener,
  // captureErrors tests restore in finally; a timeout strands the dispatcher
  // (and its stale errorCaptures stack) the same way.
  error: console.error,
};
afterEach(() => {
  console.error = PLANTED_GLOBALS.error;
  Reflect.deleteProperty(globalThis, "localStorage");
  (globalThis as { matchMedia?: unknown }).matchMedia = PLANTED_GLOBALS.matchMedia;
  (globalThis as { addEventListener?: unknown }).addEventListener = PLANTED_GLOBALS.addEventListener;
  (globalThis as { removeEventListener?: unknown }).removeEventListener = PLANTED_GLOBALS.removeEventListener;
});

// Shape copied from a real narrator view.json (agy 1.5.25, "tiny date CLI" swarm).
const VIEW = {
  version: 1,
  as_of_seq: 13,
  updated_at: "2026-12-11T04:30:00Z",
  headline: "README.md approved by checker; work complete.",
  goal: { title: "Write and review date CLI docs", line: "Approved (#11, #12)." },
  running_summary: "All work finished and approved.",
  phase: { label: "Done", index: 3, total: 3 },
  attention: [
    { id: "a1", kind: "fyi", severity: "low", title: "note", why: "", refs: [{ seq: 2 }] },
    {
      id: "a2",
      kind: "decision",
      severity: "high",
      title: "pick a license",
      why: "checker asked",
      refs: [{ member: "checker" }],
      actions: [
        { type: "open_conv", target: "checker" },
        { type: "url", target: "http://example.com", label: "plain http" },
        { type: "url", target: "https://spdx.org/licenses/", label: "SPDX" },
        { type: "file", target: "/etc/passwd" },
        { type: "board_post", target: 99 },
      ],
    },
    { id: "a3", kind: "bogus", severity: "urgent", title: "uncited", refs: [] },
  ],
  workstreams: [
    { id: "ws-readme", title: "README.md", owners: ["docs-writer", "ghost"], state: "done", note: "Approved in #11", refs: [{ seq: 11 }] },
    { id: "ws-future", title: "future", owners: [], state: "weird", refs: [{ seq: 40 }] },
  ],
  threads: [{ id: "t-date-cli", title: "Date CLI", goal: "Ship it.", now: "Approved", workstreams: ["ws-readme", "ws-future"] }],
  milestones: [{ id: "m-12", text: "Checker approved", refs: [{ seq: 12 }, { seq: 13 }] }],
  risks: [],
};

test("narrator view is checked like agy checks it", () => {
  const o = sanitizeView(VIEW, ROSTER, 13);
  expect(o?.goal).toEqual({ title: "Write and review date CLI docs", line: "Approved (#11, #12)." });
  expect(o?.phase).toEqual({ label: "Done", index: 3, total: 3 });
  // uncited a3 dropped, decision ranked before fyi
  expect(o?.attention.map((a) => [a.id, a.kind, a.severity])).toEqual([
    ["a2", "decision", "high"],
    ["a1", "fyi", "low"],
  ]);
  expect(o?.attention[0]?.actions).toEqual([
    { type: "open_conv", target: "checker", label: "Open checker" },
    { type: "url", target: "https://spdx.org/licenses/", label: "SPDX" },
  ]);
  // ws-future cites a post past the board head, so it has no refs left and is dropped
  expect(o?.workstreams.map((w) => [w.id, w.owners, w.state, w.progress])).toEqual([["ws-readme", ["docs-writer"], "done", null]]);
  const progress = (w: object) => sanitizeView({ workstreams: [{ id: "w", title: "t", refs: [{ seq: 1 }], ...w }] }, ROSTER, 13)?.workstreams[0]?.progress;
  expect(progress({ note: "14/30 tokens ported" })).toEqual({ done: 14, total: 30 });
  expect(progress({ note: "3 of 4 files" })).toEqual({ done: 3, total: 4 });
  expect(progress({ note: "at 12/1 PM, cl/12/34" })).toBeNull();
  expect(progress({ progress: { done: 9, total: 4 } })).toEqual({ done: 4, total: 4 });
  expect(progress({ progress: 42 })).toEqual({ done: 42, total: 100 });
  // A present-but-invalid done is not 0 done: it falls through to the note (or null),
  // like an invalid total, instead of minting a 0/total bar. An absent done stays 0.
  expect(progress({ progress: { done: 9.5, total: 10 }, note: "9 of 10 done" })).toEqual({ done: 9, total: 10 });
  expect(progress({ progress: { done: Number.NaN, total: 10 } })).toBeNull();
  expect(progress({ progress: { done: -1, total: 10 } })).toBeNull();
  expect(progress({ progress: { done: 1e21, total: 10 } })).toBeNull();
  expect(progress({ progress: { total: 10 } })).toEqual({ done: 0, total: 10 });
  expect(o?.threads[0]?.workstreams).toEqual(["ws-readme"]);
  expect(o?.milestones[0]?.refs).toEqual([{ seq: 12 }, { seq: 13 }]);
  expect(sanitizeView([], ROSTER, 13)).toBeNull();
});

// The clamp must not leave a lone high surrogate behind: 398 units + a lone high + a pair
// straddling the 400-unit cut left `\ud800` trailing under a one-strip (399 units, last
// 0xd800); the loop strips both.
test("sanitizeView clamp never ends on a lone high surrogate", () => {
  const headline = sanitizeView({ headline: "x".repeat(398) + "\ud800" + "\ud83d\ude00" }, ROSTER, 13)?.headline;
  expect(headline?.length).toBe(398);
  expect(headline?.charCodeAt(headline.length - 1)).toBe(0x78);
  const plain = sanitizeView({ headline: "x".repeat(159) + "\ud83d\ude00" + "y".repeat(300) }, ROSTER, 13)?.headline;
  expect(plain?.length).toBe(400);
  expect(plain?.charCodeAt(399)).toBe(0x79);
});

test("a torn or oversized view keeps the last good parse, marked stale", () => {
  const path = "mem:view.json";
  expect(readView(path, null, ROSTER, 13)).toBeNull();
  expect(readView(path, JSON.stringify(VIEW), ROSTER, 13)?.stale).toBe(false);
  const torn = readView(path, '{"headline": "half', ROSTER, 13);
  expect([torn?.stale, torn?.headline]).toEqual([true, VIEW.headline]);
  const big = JSON.stringify({ ...VIEW, headline: "x".repeat(VIEW_MAX_BYTES) });
  expect(readView(path, big, ROSTER, 13)?.stale).toBe(true);
  expect(readView(path, null, ROSTER, 13)).toBeNull();
  expect(readView(path, "{", ROSTER, 13)).toBeNull();
});

test("a reentrant read of a small view parses; an oversized inner text falls back stale", () => {
  const path = "mem:reentrant.json";
  expect(readView(path, JSON.stringify(VIEW), ROSTER, 13)?.stale).toBe(false);
  let inner: ReturnType<typeof readView> | undefined;
  let calls = 0;
  const fileOk = (t: string) => {
    if (t === "in.txt" && calls++ === 0) inner = readView(path, JSON.stringify(VIEW), ROSTER, 13, () => true);
    return true;
  };
  const outer = readView(
    path,
    JSON.stringify({ attention: [{ id: "a1", kind: "decision", severity: "high", title: "t", refs: [{ seq: 1 }], actions: [{ type: "file", target: "in.txt" }] }] }),
    ROSTER,
    13,
    fileOk,
  );
  expect(outer?.stale).toBe(false);
  expect(inner?.headline).toBe(VIEW.headline);
  expect(inner?.stale).toBe(false);
  let innerBig: ReturnType<typeof readView> | undefined;
  let calls2 = 0;
  const fileOk2 = (t: string) => {
    if (t === "in.txt" && calls2++ === 0) {
      innerBig = readView(path, JSON.stringify({ headline: "x".repeat(VIEW_MAX_BYTES) }), ROSTER, 13, () => true);
    }
    return true;
  };
  readView(
    path,
    JSON.stringify({ attention: [{ id: "a1", kind: "decision", severity: "high", title: "t", refs: [{ seq: 1 }], actions: [{ type: "file", target: "in.txt" }] }] }),
    ROSTER,
    13,
    fileOk2,
  );
  expect(innerBig?.stale).toBe(true);
});

// The reentrant stale fallback must prune to the inner read's roster/head/fileOk exactly
// like the outer fallthrough: serving the cached parse verbatim showed a seq past the
// inner head, a ghost member's refs/owners, and a file action the inner fileOk never
// allowed (no fileOk reads as not-allowed, as on a fresh parse).
test("a reentrant torn read falls back stale pruned like a direct torn read", () => {
  const path = "mem:reentrant-stale.json";
  const seeded = {
    ...VIEW,
    attention: [
      { id: "a1", kind: "fyi", severity: "low", title: "seq", refs: [{ seq: 11 }] },
      { id: "a2", kind: "fyi", severity: "low", title: "seq-file", refs: [{ seq: 1 }], actions: [{ type: "file", target: "in.txt" }] },
      { id: "a3", kind: "fyi", severity: "low", title: "mixed", refs: [{ seq: 99 }, { member: "checker" }], actions: [{ type: "board_post", target: 99 }, { type: "open_conv", target: "ghost" }] },
      { id: "a4", kind: "fyi", severity: "low", title: "member", refs: [{ member: "docs-writer" }] },
    ],
    workstreams: [{ id: "w1", title: "ws", owners: ["docs-writer", "ghost"], state: "active", refs: [{ seq: 5 }] }],
    threads: [{ id: "t1", title: "T", workstreams: ["w1"] }],
  };
  expect(readView(path, JSON.stringify(seeded), ROSTER, 13, () => true)?.stale).toBe(false);
  const shrunk = new Set(["coordinator", "checker"]);
  // Direct torn read in the shrunk world is the reference.
  const direct = readView(path, '{"torn"', shrunk, 2, undefined);
  expect(direct?.stale).toBe(true);
  expect(direct?.asOfSeq).toBe(2);
  expect(direct?.attention.map((a) => [a.id, a.actions])).toEqual([["a2", []], ["a3", []]]);
  expect(direct?.workstreams).toEqual([]);
  expect(direct?.threads).toEqual([{ id: "t1", title: "T", goal: "", now: "", workstreams: [] }]);
  // Reseed (the direct read left lastGood untouched, so this is belt-safe), then reenter
  // from outer fileOk with the same torn text and shrunk inputs.
  expect(readView(path, JSON.stringify(seeded), ROSTER, 13, () => true)?.stale).toBe(false);
  let inner: ReturnType<typeof readView> | undefined;
  let calls = 0;
  const outerFileOk = (t: string) => {
    if (t === "trigger.txt" && calls++ === 0) inner = readView(path, '{"torn"', shrunk, 2, undefined);
    return true;
  };
  readView(
    path,
    JSON.stringify({ attention: [{ id: "ax", kind: "fyi", severity: "low", title: "t", refs: [{ seq: 1 }], actions: [{ type: "file", target: "trigger.txt" }] }] }),
    ROSTER,
    13,
    outerFileOk,
  );
  expect(inner).toEqual(direct);
});

/** Concurrency: fileOk is caller code running mid-parse; a callback that mutates the caller's
 * roster (deleting "checker" here) must not tear one sanitizeView parse across two rosters —
 * items resolved before the callback kept their member refs/owners, items after it dropped
 * theirs. The parse snapshots the roster once at entry, so it matches the unmutated-roster parse. */
test("sanitizeView: roster mutated inside fileOk does not tear one parse across two rosters", () => {
  const roster = new Set(["coordinator", "checker", "docs-writer"]);
  const raw = {
    attention: [
      { id: "a1", kind: "decision", severity: "high", title: "t1", refs: [{ seq: 1 }], actions: [{ type: "file", target: "x.txt" }] },
      { id: "a2", kind: "decision", severity: "high", title: "t2", refs: [{ member: "checker" }], actions: [{ type: "open_conv", target: "checker" }] },
    ],
    workstreams: [{ id: "w1", title: "ws", owners: ["checker", "docs-writer"], state: "active", refs: [{ member: "checker" }] }],
  };
  const expected = sanitizeView(raw, new Set(["coordinator", "checker", "docs-writer"]), 13, () => true);
  let fired = false;
  const raced = sanitizeView(raw, roster, 13, () => {
    if (!fired) { fired = true; roster.delete("checker"); }
    return true;
  });
  expect(fired).toBe(true);
  expect(raced).toEqual(expected);
  expect(raced?.attention.map((a) => a.id)).toEqual(["a1", "a2"]);
  expect(raced?.workstreams[0]?.owners).toEqual(["checker", "docs-writer"]);
});

test("attention is ranked by severity, keeping the narrator's order within one", () => {
  const items = [
    { id: "d", kind: "decision", severity: "med", title: "d", refs: [{ seq: 1 }] },
    { id: "f", kind: "failure", severity: "high", title: "f", refs: [{ seq: 1 }] },
    { id: "r", kind: "review", severity: "med", title: "r", refs: [{ seq: 1 }] },
  ];
  expect(sanitizeView({ attention: items }, ROSTER, 13)?.attention.map((a) => a.id)).toEqual(["f", "d", "r"]);
});

// Proof for the one-pass channel scan and single-pass phase scan: expected values are the
// outputs the previous code produced on these inputs; phasesOf is checked per name against
// phaseAt, kept as the reference, so an engine change that alters either fails on rerun.
test("channel routing keeps its per-line sets and recipients", async () => {
  const { channelRecipients, memberChannels } = await import("../server/channels");
  const ctrl = (op: string, channel: string, members: string[] = [], prev: Record<string, string[] | null> = {}, next: Record<string, string[] | null> = {}): Control => ({ op, channel, members, prev, next });
  const line = (seq: number, control: Control | null = null): Line => ({ seq, control });
  const lines = [
    line(1, ctrl("create", "release")),
    line(2, ctrl("subscribe", "release", ["docs"], { docs: null }, { docs: ["release"] })),
    line(3),
    line(4, ctrl("subscribe", "release", ["parser"], { parser: null }, { parser: ["release"] })),
    line(5),
    line(6, ctrl("unsubscribe", "release", ["docs"], { docs: ["release"] }, { docs: [] })),
    line(7),
    line(8, ctrl("archive", "release")),
  ];
  const texts = ["", "x", "@#release hi @main", "y", "@#release again", "z", "@#release late", "@#release archived"];
  const roster = [
    { name: "docs", role: "worker", stored: null },
    { name: "parser", role: "worker", stored: null },
    { name: "coord", role: "coordinator", stored: null },
    { name: "narrator", role: "narrator", stored: null },
  ];
  expect(channelRecipients(lines, texts, roster)).toEqual([null, null, ["docs", "coord", "narrator"], null, ["docs", "parser", "coord", "narrator"], null, ["parser", "coord", "narrator"], null]);
  expect([...(memberChannels(lines, roster) ?? [])]).toEqual([
    ["docs", [[], ["release"], ["release"], ["release"], ["release"], [], [], []]],
    ["parser", [[], [], [], ["release"], ["release"], ["release"], ["release"], ["release"]]],
    ["coord", [["*"], ["*"], ["*"], ["*"], ["*"], ["*"], ["*"], ["*"]]],
    ["narrator", [["*"], ["*"], ["*"], ["*"], ["*"], ["*"], ["*"], ["*"]]],
  ]);
  expect(channelRecipients(lines.slice(0, 3), ["@#release hi"], roster)).toEqual([null, null, null]);
  // Prefix before the first touch takes that touch's prev (docs' stored default is [main-ish]
  // here via prev), members never touched keep their stored set, and a board whose mentions
  // name no live channel pays no member scan but still returns nulls.
  expect(channelRecipients(lines, lines.map(() => "plain post"), roster)).toEqual(lines.map(() => null));
  const late = [
    line(1, ctrl("create", "release")),
    line(2),
    line(3, ctrl("subscribe", "release", ["docs"], { docs: ["main"] }, { docs: ["release"] })),
    line(4),
  ];
  const lateTexts = ["@#release first", "@#release second", "@#release third", "@#release fourth"];
  const lateRoster = [
    { name: "docs", role: "worker", stored: ["stored"] },
    { name: "other", role: "worker", stored: ["stored"] },
    { name: "coord", role: "coordinator", stored: null },
  ];
  // docs: prefix set before its first touch is that touch's prev ["main"] (no ALL, no release)
  // -> not called on lines 1-2; other: untouched, stored ["stored"] -> never called;
  // coord sees all -> called on every live mention.
  expect(channelRecipients(late, lateTexts, lateRoster)).toEqual([null, ["coord"], null, ["docs", "coord"]]);
  expect([...(memberChannels(late, lateRoster) ?? [])]).toEqual([
    ["docs", [["main"], ["main"], ["release"], ["release"]]],
    ["other", [["stored"], ["stored"], ["stored"], ["stored"]]],
    ["coord", [["*"], ["*"], ["*"], ["*"]]],
  ]);
});

test("phasesOf matches phaseAt per name, including @all and absent members", async () => {
  const { phaseAt, phasesOf, edgesOf, stepDelay } = await import("../shared/replay");
  const post = (seq: number, from: string, to: string[] = [], text = "", all = false, via: string[] = []) => ({ seq, from, to, all, via, text, time: "2026-01-01T00:00:00Z", brief: false, channel: "" });
  const cases = [
    [],
    [post(1, "a", [], "hi", true)],
    [post(1, "a", ["a"])],
    [post(1, "a", ["b"], "[done] x"), post(2, "b", ["a"])],
    [post(1, "coord", ["a", "b"], "go"), post(2, "a", ["coord"], "[done] ok"), post(3, "coord", [], "@all hi", true), post(4, "b", ["coord"], "q?", false, ["a"])],
  ];
  for (const posts of cases) {
    const fast = phasesOf(["a", "b", "coord", "zed"], posts);
    for (const n of ["a", "b", "coord", "zed"]) expect(fast.get(n) ?? null).toBe(phaseAt(n, posts));
  }
  expect(phasesOf(["zed"], []).has("zed")).toBe(false);
  expect(phasesOf(["zed"], [post(1, "a", [], "hi", true)]).get("zed")).toBe("working");
  expect(edgesOf([post(1, "a", [], "", true)], true, ["a", "b", "b"]).map((e) => [e.from, e.to, e.count])).toEqual([["a", "b", 1]]);
  expect(stepDelay("2026-01-01T00:00:00Z", "2026-01-01T00:00:04Z", 0)).toBe(50);
  expect(stepDelay("2026-01-01T00:00:00Z", "2026-01-01T00:00:04Z", -2)).toBe(50);
});

// Single-pass scans (phasesOf, channelRecipients/memberChannels) must reproduce the scalar
// per-member/per-line references bit-for-bit on every board: a dropped @all, a stale channel
// set, or an off-by-one seq boundary changes who is called on. Generated boards use a fixed
// seed, so reruns are identical; counters below keep the comparisons from going vacuous.
test("single-pass phase and channel scans match scalar references on generated boards", async () => {
  const { calls: callsOn, edgesOf, phaseAt, phasesOf } = await import("../shared/replay");
  const { channelMentions, channelRecipients, memberChannels } = await import("../server/channels");
  const next = lcg(0x5eed);
  // Divide by 2^31, not 2^31-1 (lcg draws 0..2^31-1): a max draw scaled to
  // exactly 1 (seed == 0x7fffffff) is outside the named [0,1) domain.
  const rnd = () => next() / 0x80000000;
  // Clamp stays: it keeps pick() in range for any future rescale of rnd()
  // (floor(rnd() * length) at rnd() == 1 would index one past the end).
  const pick = <T,>(arr: readonly T[]): T => arr[Math.min(arr.length - 1, Math.floor(rnd() * arr.length))]!;
  const NAMES = ["a", "b", "coord", "narrator", "zed"];
  const subsets = () => NAMES.filter(() => rnd() < 0.3);
  const makePost = (seq: number) => ({
    seq,
    from: pick(NAMES),
    to: subsets(),
    all: rnd() < 0.3,
    via: subsets(),
    text: pick(["", "[done] x", "hi", "**[completed] y", "q?"]),
    time: "",
    brief: false,
    channel: "",
  });
  type PostT = ReturnType<typeof makePost>;
  const naiveEdges = (ps: PostT[], expandAll: boolean, namesList: string[]) => {
    const counts = new Map<string, number>();
    const add = (key: string) => counts.set(key, (counts.get(key) ?? 0) + 1);
    const expanded = [...new Set(namesList)];
    for (const p of ps) {
      for (const t of p.to) add(`${p.from}\n${t}\n`);
      for (const t of p.via) add(`${p.from}\n${t}\n`);
      if (expandAll && p.all) {
        const named = new Set([...p.to, ...p.via]);
        for (const n of expanded) if (n !== p.from && !named.has(n)) add(`${p.from}\n${n}\nall`);
      }
    }
    for (const [key, count] of [...counts]) {
      const namedKey = key.replace(/all$/, "");
      if (namedKey !== key && counts.has(namedKey)) {
        counts.set(namedKey, (counts.get(namedKey) ?? 0) + count);
        counts.delete(key);
      }
    }
    const last = ps.at(-1);
    return [...counts].map(([key, count]) => {
      const [from = "", to = "", via = ""] = key.split("\n");
      return { from, to, count, viaAll: via === "all", fresh: last !== undefined && last.from === from && callsOn(last, to) };
    });
  };
  let phaseCompared = 0;
  let phaseNonNull = 0;
  let edgeCompared = 0;
  for (let iter = 0; iter < 400; iter++) {
    const posts = Array.from({ length: Math.floor(rnd() * 13) }, (_, i) => makePost(i + 1));
    const fast = phasesOf(NAMES, posts);
    const fastDup = phasesOf(["a", "a", "b", "b", "ghost"], posts);
    for (const n of NAMES) {
      const expected = phaseAt(n, posts);
      phaseCompared++;
      if (expected !== null) phaseNonNull++;
      expect(fast.get(n) ?? null).toBe(expected);
    }
    for (const n of ["a", "b"]) expect(fastDup.get(n) ?? null).toBe(phaseAt(n, posts));
    expect(fastDup.has("coord")).toBe(false);
    expect(fast.has("ghost")).toBe(false);
    expect(fastDup.get("ghost") ?? null).toBe(phaseAt("ghost", posts));
    const edgeNames = pick([[], NAMES, [...NAMES, ...NAMES], ["a", "a"]]);
    const expectedEdges = naiveEdges(posts, true, edgeNames);
    edgeCompared += expectedEdges.length;
    expect(edgesOf(posts, true, edgeNames)).toEqual(expectedEdges);
    expect(edgesOf(posts)).toEqual(naiveEdges(posts, false, []));
  }
  // Exact counts for the fixed seed (400 boards x 5 names): a looser bound would
  // pass a generator change that silently shrinks the comparison to near-vacuity.
  expect(phaseCompared).toBe(2000);
  expect(phaseNonNull).toBe(1758);
  expect(edgeCompared).toBe(4546);

  type RosterT = { name: string; role: string; stored: readonly string[] | null };
  type CtrlT = { op: string; channel: string; members: string[]; prev: Record<string, readonly string[] | null>; next: Record<string, readonly string[] | null> };
  type LineT = { seq: number; control: CtrlT | null };
  const SEES_ALL_ROLES = new Set(["coordinator", "narrator", "monitor"]);
  const ROLE_WORKER_NAME = /^(?:narrator|monitor)(?:-\d+)?$/;
  const fallbackSet = (m: RosterT): readonly string[] => {
    if (SEES_ALL_ROLES.has(m.role)) return ["*"];
    return (!m.role || m.role === "worker") && ROLE_WORKER_NAME.test(m.name) ? ["*"] : [];
  };
  const naiveEffective = (lines: LineT[], roster: RosterT[]) => {
    const firstPrev = new Map<string, readonly string[] | null>();
    for (const l of lines) {
      const c = l.control;
      if (!c || (c.op !== "subscribe" && c.op !== "unsubscribe")) continue;
      for (const n of c.members) if (!firstPrev.has(n)) firstPrev.set(n, c.prev[n] ?? null);
    }
    return lines.map((_, idx) => {
      const at = new Map<string, readonly string[]>();
      for (const m of roster) {
        let set: readonly string[] | null = firstPrev.has(m.name) ? (firstPrev.get(m.name) ?? null) : m.stored;
        for (let j = 0; j <= idx; j++) {
          const c = lines[j]!.control;
          if (c && (c.op === "subscribe" || c.op === "unsubscribe") && c.members.includes(m.name)) set = c.next[m.name] ?? null;
        }
        at.set(m.name, set ?? fallbackSet(m));
      }
      return at;
    });
  };
  const naiveRecipients = (lines: LineT[], texts: string[], roster: RosterT[]) => {
    const segments = new Map<string, { from: number; to: number }[]>();
    for (const l of lines) {
      const op = l.control?.op;
      const channel = l.control?.channel;
      if (!op || !channel) continue;
      if (op === "create") {
        const segs = segments.get(channel) ?? [];
        const open = segs.at(-1);
        if (open && open.to === Infinity) open.to = l.seq;
        segs.push({ from: l.seq, to: Infinity });
        segments.set(channel, segs);
      } else if (op === "archive") {
        const open = segments.get(channel)?.at(-1);
        if (open && open.to === Infinity) open.to = l.seq;
      }
    }
    const live = (c: string, seq: number) => segments.get(c)?.some((sg) => seq >= sg.from && seq < sg.to) ?? false;
    const effective = naiveEffective(lines, roster);
    return lines.map((l, i) => {
      if (l.control || !(texts[i] ?? "").includes("@#")) return null;
      const chans = channelMentions(texts[i] ?? "").filter((c) => c !== "main" && live(c, l.seq));
      if (chans.length === 0) return null;
      return roster
        .filter((m) => {
          const s = effective[i]!.get(m.name);
          return Boolean(s?.includes("*") || chans.some((c) => s?.includes(c)));
        })
        .map((m) => m.name);
    });
  };
  const storedPool: (readonly string[] | null)[] = [null, [], ["*"], ["main"], ["release"]];
  let recipientHits = 0;
  for (let iter = 0; iter < 300; iter++) {
    const roster: RosterT[] = [
      { name: "docs", role: pick(["worker", "coordinator", "", "narrator"]), stored: pick(storedPool) },
      { name: "parser", role: pick(["worker", "monitor", "coordinator"]), stored: pick(storedPool) },
      { name: "narrator", role: pick(["worker", "", "narrator"]), stored: pick(storedPool) },
      { name: "narrator-2", role: pick(["worker", ""]), stored: pick(storedPool) },
      { name: "coord", role: "coordinator", stored: pick(storedPool) },
    ];
    const lines: LineT[] = [];
    const texts: string[] = [];
    const memberNames = roster.map((m) => m.name);
    const nLines = Math.floor(rnd() * 14);
    for (let i = 0; i < nLines; i++) {
      if (rnd() < 0.4) {
        const members = memberNames.filter(() => rnd() < 0.5);
        const prev: Record<string, readonly string[] | null> = {};
        const next: Record<string, readonly string[] | null> = {};
        for (const mm of members) {
          if (rnd() < 0.85) prev[mm] = pick(storedPool);
          if (rnd() < 0.85) next[mm] = pick(storedPool);
        }
        lines.push({ seq: i + 1, control: { op: pick(["create", "archive", "subscribe", "unsubscribe"]), channel: pick(["release", "dev", "main"]), members, prev, next } });
        texts.push("");
      } else {
        lines.push({ seq: i + 1, control: null });
        texts.push(pick(["hi", "@#release hi", "@#dev x @#main", "a@#release", "@#release @#dev", " @#release", "@#main hi"]));
      }
    }
    const expectedRecipients = naiveRecipients(lines, texts, roster);
    recipientHits += expectedRecipients.filter((r) => r !== null && r.length > 0).length;
    expect(channelRecipients(lines, texts, roster)).toEqual(expectedRecipients);
    if (!lines.some((l) => l.control)) {
      expect(memberChannels(lines, roster)).toBeNull();
    } else {
      const effective = naiveEffective(lines, roster);
      expect([...(memberChannels(lines, roster) ?? [])]).toEqual(roster.map((m) => [m.name, effective.map((at) => at.get(m.name) ?? [])] as const));
    }
  }
  // Exact for the fixed seed: the old >80 floor sat within 16% of the observed 93,
  // so a small generator drift passes while the compared set shrinks.
  expect(recipientHits).toBe(93);

  const edgeRoster: RosterT[] = [
    { name: "docs", role: "worker", stored: ["release"] },
    { name: "parser", role: "worker", stored: null },
    { name: "coord", role: "coordinator", stored: null },
  ];
  const ctrlLine = (seq: number, op: string, channel: string): LineT => ({ seq, control: { op, channel, members: [], prev: {}, next: {} } });
  const postLine = (seq: number): LineT => ({ seq, control: null });
  const boundary = [ctrlLine(10, "archive", "release"), postLine(9), ctrlLine(10, "create", "release"), postLine(10), ctrlLine(20, "archive", "release"), postLine(20), postLine(21)];
  const boundaryTexts = ["", "@#release early", "", "@#release at-create", "", "@#release at-archive", "@#release after"];
  expect(channelRecipients(boundary, boundaryTexts, edgeRoster)).toEqual([null, null, null, ["docs", "coord"], null, null, null]);
  expect([...(memberChannels(boundary, edgeRoster) ?? [])]).toEqual([
    ["docs", boundary.map(() => ["release"])],
    ["parser", boundary.map(() => [])],
    ["coord", boundary.map(() => ["*"])],
  ]);
  const recreated = [ctrlLine(1, "create", "release"), postLine(2), ctrlLine(3, "archive", "release"), postLine(4), ctrlLine(5, "create", "release"), postLine(6)];
  expect(channelRecipients(recreated, ["", "@#release hi", "", "@#release hi", "", "@#release hi"], edgeRoster)).toEqual([null, ["docs", "coord"], null, null, null, ["docs", "coord"]]);
  expect(channelRecipients([ctrlLine(1, "create", "main"), postLine(2)], ["", "@#main hi"], edgeRoster)).toEqual([null, null]);
  expect(memberChannels([], edgeRoster)).toBeNull();
  expect(channelRecipients([], [], edgeRoster)).toEqual([]);
  expect(channelRecipients([postLine(1)], ["@#release hi"], edgeRoster)).toEqual([null]);
  expect(channelMentions("@#release hi @#main")).toEqual(["release", "main"]);
  expect(channelMentions("@#release hi @main")).toEqual(["release"]);
  expect(channelMentions("a@#release")).toEqual([]);
  expect(channelMentions("@#release @#release")).toEqual(["release"]);
  expect(channelMentions("@#all @#here @#dev")).toEqual(["dev"]);
  expect(channelMentions("x @#release-2 y")).toEqual(["release-2"]);
  expect(channelMentions("@#Release_2")).toEqual([]);
  expect(channelMentions("@#1dev")).toEqual([]);
  expect(channelMentions("@#abcdefghijklmnopqrstuvwx")).toEqual(["abcdefghijklmnopqrstuvwx"]);
  expect(channelMentions("@#abcdefghijklmnopqrstuvwxy")).toEqual([]);
});

// Sprite lanes: the web clock and the native interpolation must produce the same frames the
// scalar frameTransform formula gives, every target painted exactly once per tick (a skipped
// paint jumps a frame, a double paint repeats one), with no -0 leaking into a transform.
test("sprite clock paints every target once per tick, bit-for-bit", async () => {
  mock.module("react-native", () => reactNativeStub)
  const { createSpriteClock, frameTransform, stepInterpolation } = await import("../client/art");
  expect(frameTransform(0, 48, 0)).toBe("translate3d(0px, 0px, 0)");
  expect(frameTransform(3, 16, 32)).toBe("translate3d(-48px, -32px, 0)");
  for (let frame = 0; frame < 8; frame++) {
    for (const w of [0, 1, 16, 40, 48]) {
      for (const rowOffset of [0, 48, -48]) {
        const x = frame * w;
        const y = rowOffset;
        expect(frameTransform(frame, w, rowOffset)).toBe(`translate3d(${x ? -x : 0}px, ${y ? -y : 0}px, 0)`);
      }
    }
  }
  const referenceSteps = (colsIn: number, frameWidthIn: number, phaseIn: number) => {
    // Mirror production guards (client/art.tsx normalizedCols/stepInterpolation):
    // cols past MAX_SAFE_INTEGER reads 0 and cols past the 1024 step cap is
    // still — without those lanes the reference looped per col on a corrupt
    // cols (1e308 cols = a freeze/OOM in the test itself) and disagreed with
    // the shipped still-frame verdict past the cap.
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
      const px = product <= 4096 ? Math.round(product) : 0;
      const x = px ? -px : 0;
      inputRange.push(i, i === cols - 1 ? cols : i + 1 - 1e-5);
      outputRange.push(x, x);
    }
    return { inputRange, outputRange };
  };
  for (const cols of [0, 1, 2, 3, 4, 5, 8, 1025, 1e21]) {
    for (const w of [0, 7, 40, 5000, -1]) {
      // Negative fractional phases pin trunc-toward-zero (Math.trunc in both
      // the production stepInterpolation and referenceSteps above): a floor
      // swap reads phase -1.5 at cols 4 as offset 2, trunc as offset 3, and
      // -0.5 as 3 vs 0 — integer phases (-1) cannot tell them apart.
      for (const phase of [0, 1, cols - 1, cols, -1, cols + 2, 1.5, -0.5, -1.5, -2.5]) {
        const got = stepInterpolation(cols, w, phase);
        const exp = referenceSteps(cols, w, phase);
        expect(got.inputRange).toHaveLength(exp.inputRange.length);
        expect(got.outputRange).toHaveLength(exp.outputRange.length);
        for (let i = 0; i < exp.inputRange.length; i++) {
          expect(Object.is(got.inputRange[i], exp.inputRange[i])).toBe(true);
          expect(Object.is(got.outputRange[i], exp.outputRange[i])).toBe(true);
        }
        for (let i = 1; i < got.inputRange.length; i++) expect(got.inputRange[i]! > got.inputRange[i - 1]!).toBe(true);
      }
    }
  }
  const recorder = () => {
    const seen: string[] = [];
    let current = "";
    const style = { willChange: "" } as { transform: string; willChange: string };
    Object.defineProperty(style, "transform", {
      get: () => current,
      set: (v: string) => {
        current = v;
        seen.push(v);
      },
      enumerable: true,
    });
    return { style, seen };
  };
  const clock = createSpriteClock(5);
  const targets = [
    { cols: 4, w: 10, phase: 0, rowOffset: 0 },
    { cols: 4, w: 10, phase: 2, rowOffset: 48 },
    { cols: 3, w: 16, phase: 5, rowOffset: 0 },
    { cols: 1, w: 10, phase: 0, rowOffset: 32 },
  ];
  const recorders = targets.map(recorder);
  const stops = targets.map((t, i) => clock.add({ style: recorders[i]!.style, ...t }));
  await waitFor(() => !recorders.some((r, i) => targets[i]!.cols > 1 && r.seen.length < 4), 2000, "sprite clock ticks");
  // Refuse, not pass: a clock that never ticked leaves seen at the add() paint only
  // (1 entry). cols>1 targets must have ticked at least 3 times past that paint.
  for (const [i, r] of recorders.entries()) {
    if (targets[i]!.cols > 1) expect(r.seen.length).toBeGreaterThanOrEqual(4);
  }
  for (let i = 0; i < targets.length; i++) {
    const t = targets[i]!;
    const seen = recorders[i]!.seen;
    // Exact paint sequence for the first cols paints: startFrame, then each
    // tick advances by one modulo cols. Loose >=4 passed a clock that
    // painted the same frame forever (length grew, sequence did not move).
    const startFrame = ((t.phase % t.cols) + t.cols) % t.cols;
    const frames = seen.slice(0, Math.max(1, t.cols)).map((s) => {
      const m = /^translate3d\((-?\d+)px, (-?\d+)px, 0\)$/.exec(s);
      if (!m) throw new Error(`bad transform ${s}`);
      return t.w === 0 ? 0 : (-Number(m[1]) / t.w) + 0;
    });
    expect(frames).toEqual(Array.from({ length: Math.max(1, t.cols) }, (_, k) => (startFrame + k) % t.cols));
    expect(seen[0]).toBe(frameTransform(startFrame, t.w, t.rowOffset));
    let prevFrame: number | null = null;
    for (const s of seen) {
      const m = /^translate3d\((-?\d+)px, (-?\d+)px, 0\)$/.exec(s);
      expect(m).not.toBeNull();
      expect(Object.is(Number(m![2]), t.rowOffset ? -t.rowOffset : 0)).toBe(true);
      const frame = t.w === 0 ? 0 : -Number(m![1]) / t.w;
      if (t.w !== 0) {
        expect(Number.isInteger(frame)).toBe(true);
        expect(frame).toBeGreaterThanOrEqual(0);
        expect(frame).toBeLessThan(t.cols);
      }
      if (prevFrame !== null) expect(frame + 0).toBe(((prevFrame + 0) + 1) % t.cols);
      prevFrame = frame;
    }
  }
  stops.forEach((s) => s());
  expect(clock.size()).toBe(0);
  expect(clock.running()).toBe(false);
  const clock2 = createSpriteClock(5);
  const rec = recorder();
  const sharedTarget = { style: rec.style, cols: 4, w: 10, phase: 1, rowOffset: 0 };
  const stop1 = clock2.add(sharedTarget);
  const stop2 = clock2.add(sharedTarget);
  expect(clock2.size()).toBe(1);
  // One shared stop must not kill the refcounted twin: after stop1 the
  // clock keeps painting (sequence advances by +1 mod 4 from the pre-stop
  // frame), and size stays 1 until stop2.
  const beforeStop = rec.seen.length;
  const lastFrame = (s: string) => -Number(/^translate3d\((-?\d+)px/.exec(s)![1]) / 10;
  const frameAtStop = lastFrame(rec.seen[beforeStop - 1]!);
  stop1();
  expect(clock2.size()).toBe(1);
  expect(clock2.running()).toBe(true);
  await waitFor(() => rec.seen.length > beforeStop, 2000, "shared stop keeps painting");
  expect(rec.seen.length).toBeGreaterThan(beforeStop);
  expect(lastFrame(rec.seen[beforeStop]!)).toBe(((frameAtStop + 1) % 4 + 4) % 4);
  stop2();
  expect(rec.style.transform).toBe(frameTransform(0, 10, 0));
  expect(clock2.size()).toBe(0);
  expect(clock2.running()).toBe(false);
  const settled = rec.seen.length;
  // Work-count control, not a fixed sleep: a leaked interval ticking slower
  // than the sleep (this clock ticks at 5 ms, so 40 ms read as "settled"
  // whatever its cadence on a loaded runner — a stop that left a >40 ms
  // interval alive passed vacuously, its first post-stop tick unlanded).
  // A fresh control target on a NEW clock must tick at least once past
  // add() before the stopped clock's silence is read: ticks demonstrably
  // land in this window, so zero paints on clock2 is the stop verdict,
  // never a timer that simply had not fired yet.
  const controlClock = createSpriteClock(5);
  const control = recorder();
  const stopControl = controlClock.add({ style: control.style, cols: 4, w: 10, phase: 0, rowOffset: 0 });
  await waitFor(() => control.seen.length >= 2, 2000, "control clock tick to land past the stopped clock");
  stopControl();
  expect(controlClock.running()).toBe(false);
  expect(rec.seen.length, "stopped clock painted after its final stop while control ticks landed").toBe(settled);
  stop2();
  stop1();
  expect(rec.seen.length).toBe(settled);
});

// Proof for the Hive one-pass bucket cut: hiveBuckets must reproduce the old
// filter-per-group form (workers, done count, per-phase loose lists) on every
// roster below, with threaded members in no bucket and the coordinator in none.
test("hiveBuckets matches the filter-per-group form, coordinator and threaded members excluded", async () => {
  mock.module("@getpaseo/plugin/client/ui", () => pluginUiStub)
  const { hiveBuckets } = await import("../client/graph");
  type Phase = "working" | "waiting" | "done";
  const reference = (phases: ReadonlyMap<string, Phase>, coordinator: string, threadNames: readonly string[]) => {
    const threaded = new Set(threadNames);
    const workers = [...phases].filter(([n]) => n !== coordinator);
    const loose = workers.filter(([n]) => !threaded.has(n));
    return {
      byPhase: {
        working: loose.filter(([, p]) => p === "working").map(([n]) => n),
        waiting: loose.filter(([, p]) => p === "waiting").map(([n]) => n),
        done: loose.filter(([, p]) => p === "done").map(([n]) => n),
      },
      workers: workers.length,
      doneCount: workers.filter(([, p]) => p === "done").length,
    };
  };
  const cases: { phases: Map<string, Phase>; coordinator: string; threads: { names: string[] }[] }[] = [
    { phases: new Map(), coordinator: "lead", threads: [] },
    { phases: new Map([["lead", "working"]]), coordinator: "lead", threads: [] },
    { phases: new Map<string, Phase>([["lead", "done"], ["a", "done"], ["b", "working"], ["c", "waiting"]]), coordinator: "lead", threads: [] },
    { phases: new Map<string, Phase>([["lead", "working"], ["a", "done"], ["b", "working"], ["c", "waiting"], ["d", "done"]]), coordinator: "lead", threads: [{ names: ["a", "c"] }, { names: ["lead", "z"] }] },
    { phases: new Map<string, Phase>([["a", "waiting"], ["a2", "done"]]), coordinator: "nobody", threads: [{ names: ["a2"] }] },
  ];
  for (const c of cases) {
    const names = c.threads.flatMap((t) => t.names);
    expect(hiveBuckets(c.phases, c.coordinator, c.threads)).toEqual(reference(c.phases, c.coordinator, names));
  }
  // Planted-fault sensitivity: counting the coordinator as a worker would change
  // workers/doneCount on the first cases above; bucketing a threaded member would
  // appear in byPhase. Both fail the equality checks.
});

test("channelMentions and controlOf read agy spellings exactly; sees() follows channel rules", async () => {
  const { channelMentions, controlOf, sees } = await import("../server/channels");
  expect(channelMentions("@#docs hi @#release, @#DOCS again")).toEqual(["docs", "release"]);
  expect(channelMentions("mail@#docs a@#docs (@#main) @#all @#1bad @#a_b")).toEqual(["main"]);
  expect(channelMentions("plain text")).toEqual([]);
  expect(controlOf({ control: { op: "subscribe", channel: "docs", members: ["w", 1, null], prev: { w: null }, next: { w: ["docs"] } } })).toEqual({
    op: "subscribe", channel: "docs", members: ["w"], prev: { w: null }, next: { w: ["docs"] },
  });
  expect(controlOf({ control: "nope" })).toBeNull();
  expect(controlOf({})).toBeNull();
  expect(controlOf({ control: { op: 5, channel: null, members: "x", prev: [1], next: null } })).toEqual({ op: "", channel: "", members: [], prev: {}, next: {} });
  expect([sees([], ""), sees([], "main"), sees(["*"], "release"), sees(["docs"], "docs"), sees(["docs"], "release"), sees([], "docs")]).toEqual([true, true, true, true, false, false]);
});

test("sanitizePlan keeps only roster tasks, threads and a titled goal", () => {
  expect(sanitizePlan({ goal: { title: "G", line: "L" }, threads: [{ id: "t1", title: "T", goal: "g", tasks: ["coordinator", "ghost", 3] }], tasks: { coordinator: " do x ", ghost: "no", checker: 5 } }, ROSTER)).toEqual({
    goal: { title: "G", line: "L" },
    threads: [{ id: "t1", title: "T", goal: "g", tasks: ["coordinator"] }],
    tasks: { coordinator: "do x" },
  });
  expect(sanitizePlan(null, ROSTER)).toBeNull();
  expect(sanitizePlan([], ROSTER)).toBeNull();
  expect(sanitizePlan({ threads: "nope", tasks: null }, ROSTER)).toEqual({ goal: null, threads: [], tasks: {} });
  expect(sanitizePlan({ goal: { title: 5 } }, ROSTER)?.goal).toBeNull();
  // Roster-first short-circuit + LIST_MAX-capped thread loop: a ghost-heavy plan
  // (the adversarial shape the fast path exists for) still yields exactly the
  // roster survivors, in order, with the thread task list capped at 30.
  const ghostTasks: Record<string, string> = {};
  for (let i = 0; i < 500; i++) ghostTasks[`ghost${i}`] = "x".repeat(200);
  ghostTasks["docs-writer"] = " kept ";
  const manyIds = [...Array.from({ length: 35 }, () => "ghost"), "checker", "docs-writer"];
  const ghostPlan = sanitizePlan(
    { threads: [{ id: "t1", title: "T", goal: "g", tasks: manyIds }], tasks: ghostTasks },
    ROSTER,
  );
  expect(ghostPlan?.tasks).toEqual({ "docs-writer": "kept" });
  // 35 ghosts fill the 30-cap before the roster ids: the loop must stop at 30,
  // exactly as list()+filter() did, so neither survivor appears.
  expect(ghostPlan?.threads[0]?.tasks).toEqual([]);
  const cappedPlan = sanitizePlan(
    { threads: [{ id: "t1", title: "T", goal: "g", tasks: ["checker", ...Array.from({ length: 40 }, () => "ghost")] }] },
    ROSTER,
  );
  expect(cappedPlan?.threads[0]?.tasks).toEqual(["checker"]);
});

test("byUrgency ranks needs-you, then working, then newest update", async () => {
  const { byUrgency } = await import("../shared/swarm");
  type SwarmSummary = Awaited<ReturnType<typeof import("../shared/swarm")["swarmSummary"]["parse"]>>;
  const summary = (needsYou: number, working: number, updated: string): SwarmSummary =>
    ({ needsYou, working, updated }) as SwarmSummary;
  const ordered = [
    summary(1, 0, "2026-01-01T00:00:00Z"),
    summary(0, 3, "2026-01-01T00:00:00Z"),
    summary(0, 1, "2026-12-01T00:00:00Z"),
    summary(0, 1, "2026-01-01T00:00:00Z"),
  ].sort(byUrgency);
  expect(ordered.map((s) => [s.needsYou, s.working, s.updated])).toEqual([
    [1, 0, "2026-01-01T00:00:00Z"],
    [0, 3, "2026-01-01T00:00:00Z"],
    [0, 1, "2026-12-01T00:00:00Z"],
    [0, 1, "2026-01-01T00:00:00Z"],
  ]);
});

test("GuardedMap drops stale-generation writes and clearPaseoCache empties every map", async () => {
  const { GuardedMap, clearPaseoCache, createPaseoCache, workspaceLabel } = await import("../server/paseo-watch");
  const gm = new GuardedMap<string, number>();
  const c1 = gm.claim("k");
  expect(gm.setIfCurrent("k", 1, c1)).toBe(true);
  expect(gm.get("k")).toBe(1);
  const c2 = gm.claim("k");
  // A write claimed under the older stamp must not overwrite the newer claim.
  expect(gm.setIfCurrent("k", 99, c1)).toBe(false);
  expect(gm.get("k")).toBe(1);
  gm.clear();
  // Generation bump invalidates c2: a fetch started before teardown cannot resurrect entries.
  expect(gm.setIfCurrent("k", 2, c2)).toBe(false);
  expect(gm.has("k")).toBe(false);
  const c3 = gm.claim("k");
  expect(gm.setIfCurrent("k", 3, c3)).toBe(true);
  expect(gm.delete("k")).toBe(true);
  expect(gm.isCurrent("k", c3)).toBe(false);
  const cache = createPaseoCache();
  cache.timelines.set("a", {} as never);
  cache.built.set("b", {} as never);
  cache.inflight.set("x", Promise.resolve({} as never));
  cache.treeIds.set("r", new Set(["a"]));
  clearPaseoCache(cache);
  expect([cache.timelines.size, cache.built.size, cache.inflight.size, cache.treeIds.size]).toEqual([0, 0, 0, 0]);
  // workspaceLabel: only a distinct non-blank workspace suffixes the project.
  expect([
    workspaceLabel({ projectName: "p" }),
    workspaceLabel({ projectName: "p", workspaceName: "w" }),
    workspaceLabel({ projectName: "p", workspaceName: "p" }),
    workspaceLabel({ projectName: "p", workspaceName: "  w  " }),
    workspaceLabel({ projectName: "p", workspaceName: "   " }),
    workspaceLabel({ projectName: "p", workspaceName: null }),
  ]).toEqual(["p", "p / w", "p", "p / w", "p", "p"]);
});

test("lzw and encodeGif refuse sizes and frame/delay counts that would corrupt the stream", async () => {
  const { encodeGif, lzw } = await import("../server/gif");
  for (const minSize of [0, 1, 9, -1, 2.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    expect(() => lzw(new Uint8Array([0, 1, 2]), minSize)).toThrow(RangeError);
  }
  // Boundary-valid min sizes emit the exact stream (clear + literals + EOI
  // packed at that code width), pinned byte-for-byte: a bare not.toThrow
  // passed an encoder emitting an empty or garbage stream at sizes 2 and 8.
  expect([...lzw(new Uint8Array([0, 1, 2]), 2)]).toEqual([0x44, 0x54]);
  expect([...lzw(new Uint8Array([0, 1, 2]), 8)]).toEqual([0x00, 0x01, 0x04, 0x10, 0x10, 0x10]);
  const px = new Uint8Array(4);
  expect(() => encodeGif(2, 2, [px, px], [20])).toThrow(RangeError);
  expect(() => encodeGif(2, 2, [px], [20, 20])).toThrow(RangeError);
  // The valid form is a whole GIF89a: header, looping extension, one frame, trailer.
  const gif = encodeGif(2, 2, [px], [20]);
  expect(new TextDecoder().decode(gif.subarray(0, 6))).toBe("GIF89a");
  expect([gif[6], gif[7], gif[8], gif[9]]).toEqual([2, 0, 2, 0]);
  expect(gif.at(-1)).toBe(0x3b);
  expect(gif.length).toBe(81);
});

// Proof for the oneLine fast path (0f7d30a): a short normalized label returns itself, but a
// lone tab/newline is still whitespace the slow path collapses to a space. The old double-space
// guard passed a tabbed label through unchanged while the reference gave a spaced one;
// reverting the non-space-whitespace guard fails here. Reference is the pre-cut form.
test("oneLine fast path collapses lone non-space whitespace like the reference", async () => {
  const { oneLine } = await import("../server/native");
  const reference = (s: string, max = 96) => {
    // Mirror the shipped clamp (server/native.ts oneLine): floor(Infinity) is truthy, so the
    // old `floor(max) || 0` kept Infinity/unsafe max as an uncapped length while shipped reads
    // them as 0 ("hello world" uncapped here vs "…" shipped) — a reference that disagreed with
    // the code it pins on exactly the non-finite lanes.
    max = Number.isFinite(max) ? Math.max(0, Math.floor(max)) : 0;
    if (!Number.isSafeInteger(max)) max = 0;
    const out = s.replace(/`([^`]+)`/g, "$1").replace(/\*\*([^*]+)\*\*/g, "$1").replace(/\s+/g, " ").trim();
    if (out.length <= max) return out;
    let cut = out.slice(0, Math.max(0, max - 1)).trimEnd();
    const last = cut.charCodeAt(cut.length - 1);
    if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1).trimEnd();
    return `${cut}…`;
  };
  for (const s of ["Read lexer.rs", "a b", "a\tb", "a\nb", "a\rb", "a\u00a0b", "a\tb  c", "  padded  label ", "`code` **bold**", "hello world"]) {
    expect(oneLine(s)).toBe(reference(s));
  }
  expect(oneLine("a\tb")).toBe("a b");
  expect(oneLine("a\nb")).toBe("a b");
  expect(oneLine("Read lexer.rs")).toBe("Read lexer.rs");
  // Non-finite/unsafe max reads as 0 in both: the clip collapses to the ellipsis, never uncapped.
  for (const bad of [Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NaN, 1e21]) {
    expect(oneLine("hello world", bad), String(bad)).toBe(reference("hello world", bad));
    expect(oneLine("hello world", bad), String(bad)).toBe("…");
  }
});

// Proof for the keysLikely memoization (ceea90d/bf0bc54): one matchMedia parse, but the
// cached list's `matches` is read live. A snapshot-at-cache-time cost would freeze the
// first answer; flipping `matches` in place must flip the verdict with no new parse.
test("keysLikely memoizes the query parse but reads matches live", async () => {
  const { mock } = await import("bun:test");
  mock.module("react-native", () => ({
    Platform: { OS: "web" },
  }));
  const g = globalThis as unknown as { matchMedia?: ((q: string) => { matches: boolean }) | undefined };
  const prev = g.matchMedia;
  let calls = 0;
  const live = { matches: false };
  g.matchMedia = (q: string) => {
    calls++;
    if (q !== "(pointer: fine)") throw new Error(`unexpected query ${q}`);
    return live;
  };
  try {
    const fresh = await import(`../client/keys?keys-live=${Date.now()}${Math.random()}`);
    expect(fresh.keysLikely()).toBe(false);
    expect(fresh.keysLikely()).toBe(false);
    expect(calls).toBe(1);
    live.matches = true;
    expect(fresh.keysLikely()).toBe(true);
    expect(calls).toBe(1);
    live.matches = false;
    expect(fresh.keysLikely()).toBe(false);
    expect(calls).toBe(1);
  } finally {
    g.matchMedia = prev;
  }
});

// Proof for the typing() char-dispatch (02b040f/89b1c83): the listener must still
// ignore keydowns in text fields (INPUT/TEXTAREA/SELECT/contentEditable) and with
// modifiers, claim unmodified keys outside fields, and invoke the latest callback.
// No React renderer runs under bun test, so react is stubbed with captured effects
// and a persistent ref, mirroring a mounted component across re-renders.
test("useKeys ignores typing targets and modifiers, claims other keys, calls the latest handler", async () => {
  const effects: (() => void)[] = [];
  const layouts: (() => void)[] = [];
  const refBox: { current: unknown } = { current: undefined };
  mock.module("react", () => ({
    useRef: (init: unknown) => {
      if (refBox.current === undefined) refBox.current = init;
      return refBox;
    },
    useEffect: (fn: () => void) => {
      effects.push(fn);
    },
    useLayoutEffect: (fn: () => void) => {
      layouts.push(fn);
    },
  }));
  mock.module("react-native", () => ({ Platform: { OS: "web" } }));
  const g = globalThis as unknown as {
    addEventListener?: ((t: string, fn: (e: unknown) => void) => void) | undefined;
    removeEventListener?: ((t: string, fn: (e: unknown) => void) => void) | undefined;
  };
  const prevAdd = g.addEventListener;
  const prevRemove = g.removeEventListener;
  let listener: ((e: unknown) => void) | null = null;
  g.addEventListener = (_t, fn) => {
    listener = fn;
  };
  g.removeEventListener = () => {
    listener = null;
  };
  try {
    const { useKeys } = await import(`../client/keys?keys-hook=${Date.now()}${Math.random()}`);
    const seen: string[] = [];
    let prevented = 0;
    const fire = (e: Record<string, unknown>) => {
      const ev = { altKey: false, ctrlKey: false, metaKey: false, target: null, preventDefault: () => prevented++, ...e };
      listener!(ev as never);
      return ev;
    };
    useKeys((key: string) => {
      seen.push(`first:${key}`);
      return true;
    }, true);
    for (const fn of layouts.splice(0)) fn();
    for (const fn of effects.splice(0)) fn();
    expect(listener).not.toBeNull();
    fire({ key: "k", target: { tagName: "DIV" } });
    // Latest-callback semantics: a re-render publishes the new handler in a layout
    // effect; the already-registered listener must invoke it, not the first closure.
    useKeys((key: string) => {
      seen.push(`second:${key}`);
      return false;
    }, true);
    for (const fn of layouts.splice(0)) fn();
    fire({ key: "j", target: { tagName: "DIV" } });
    expect(seen).toEqual(["first:k", "second:j"]);
    // Returning false claims nothing: no preventDefault for the second key.
    expect(prevented).toBe(1);
    const before = seen.length;
    for (const target of [
      { tagName: "INPUT" },
      { tagName: "TEXTAREA" },
      { tagName: "SELECT" },
      { tagName: "DIV", isContentEditable: true },
    ]) {
      fire({ key: "x", target });
    }
    // Lowercase "input" is not an HTML typing target: the pre-cut exact
    // comparisons (and the char dispatch) let it through to the handler.
    // Sweep every first-letter lane of the dispatch (I/T/S) plus lookalikes
    // that share a first letter but are not the exact tag, an empty tag, and
    // a missing tag: each must still let the key through. None reaching the
    // handler would pass the count below while letting the dispatch claim
    // keys it must not — the count alone cannot tell which lane fired.
    fire({ key: "x", target: { tagName: "input" } });
    fire({ key: "x", target: { tagName: "I" } });
    fire({ key: "x", target: { tagName: "TEXT" } });
    fire({ key: "x", target: { tagName: "T" } });
    fire({ key: "x", target: { tagName: "SPAN" } });
    fire({ key: "x", target: { tagName: "S" } });
    fire({ key: "x", target: { tagName: "" } });
    fire({ key: "x", target: {} });
    fire({ key: "x", target: { tagName: "DIV" }, altKey: true });
    fire({ key: "x", target: { tagName: "DIV" }, ctrlKey: true });
    fire({ key: "x", target: { tagName: "DIV" }, metaKey: true });
    // 8 lookalike/non-typing targets above let the key through; the 3
    // modifier fires claim nothing. Exactly one handler call per non-typing
    // target, none for modifiers — a dispatch that swallowed any lane
    // (first-letter strcmp, empty-tag read) fails this count by name.
    expect(seen.length).toBe(before + 8);
    expect(seen.at(-1)).toBe("second:x");
  } finally {
    g.addEventListener = prevAdd;
    g.removeEventListener = prevRemove;
  }
});

// renderSwarmGif's incremental per-frame phases are checked against scalar references
// two ways: per-prefix renders are byte-identical to themselves (checked below), and
// the drawn pixels of the full-board render are decoded and each node's border index
// must equal the phase the scalar reference assigns it on that frame's prefix, and
// the frames whose last post draws a fresh edge must contain FRESH pixels. Asserting
// only that two renders hash equal (the old form) passes even if every frame drew
// the wrong phase: the reference was computed but never compared with the drawing.
test("renderSwarmGif incremental frames match scalar per-prefix phases and edges byte-for-byte", async () => {
  const { createHash } = await import("node:crypto");
  const { renderSwarmGif } = await import("../server/gif");
  const { appearanceOrder, calls, DONE, phasesOf } = await import("../shared/replay");
  type P = { seq: number; from: string; to: string[]; all: boolean; via: string[]; text: string; time: string; brief: boolean; channel: string };
  const post = (seq: number, from: string, to: string[] = [], o: Partial<P> = {}): P => ({ seq, from, to, all: false, via: [], text: "", time: "", brief: false, channel: "", ...o });
  const mem = (name: string, support = false) => ({
    name, role: "", model: "m", state: "working" as const, last: "", agentId: null, support,
    alert: null, provider: "p", native: false, needsYou: false, activity: "", unread: null, channels: null,
  });
  type Phase = import("../shared/replay").Phase;
  const refPhase = (name: string, prefix: P[]): Phase | null => {
    let own = -1;
    let called = -1;
    prefix.forEach((p, i) => {
      if (p.from === name) own = i;
      if (calls(p, name)) called = i;
    });
    if (own < 0 && called < 0) return null;
    return called > own ? "working" : DONE.test(prefix[own]?.text ?? "") ? "done" : "waiting";
  };
  const boards: P[][] = [
    [post(1, "lead", [], { via: ["w1"] }), post(2, "w1", ["lead"], { text: "[done] ok" }), post(3, "lead", ["w1"])],
    [post(1, "lead", [], { all: true }), post(2, "w2", ["lead"]), post(3, "w2", ["lead"], { text: "**[done]** x" })],
    [post(1, "lead", ["w1"]), post(2, "w1", ["w1"], { text: "[done] self" }), post(3, "lead", [], { all: true })],
    [post(1, "lead", ["ghost"]), post(2, "ghost", ["lead"], { text: "[done] ok" }), post(3, "lead", ["w1"], { all: true })],
    [post(1, "lead", ["sup", "w1"]), post(2, "sup", ["lead"]), post(3, "w1", ["lead"], { text: "[done] x" })],
  ];
  const members = [mem("lead"), mem("w1"), mem("w2"), mem("sup", true)];
  const memberNames = new Set(members.filter((m) => !m.support).map((m) => m.name));
  // Exact byte pin per board x prefix: a stale phase or a lost fresh edge
  // changes the drawn border/edge colour and so the hash, while the old
  // determinism check (render twice, compare) passed any wrong-but-stable
  // frame. Hashes are sha256(encodeGif(...)) for the boards above.
  const expectedHashes = [
    [
      "2d3ff8d6f9f8b3e5539a07bc9914640ec765f50a5de6478fb6c910ec3fb8b6d4",
      "6a87950750e4f08f81230122806b0e20d19a21ff2c990411d2941250ce775e23",
      "67584ca87f36350dc278f27000b4faa023d2a74b279a9b561b5ab65b2b4099f3",
      "0d9b1fe011dc5158dab003e26c498633a7a1e05549557eef575a011fc7ac7abf",
    ],
    [
      "2d3ff8d6f9f8b3e5539a07bc9914640ec765f50a5de6478fb6c910ec3fb8b6d4",
      "6a87950750e4f08f81230122806b0e20d19a21ff2c990411d2941250ce775e23",
      "4f2b06fae0f4cdf1263abb332ef7d425f3e78b7354b7993bf68d4f82ee71c7b6",
      "741b81bd6c32a4fe591818138499f7309f8932c7e85c7e312ab320d8fb27e93c",
    ],
    [
      "2d3ff8d6f9f8b3e5539a07bc9914640ec765f50a5de6478fb6c910ec3fb8b6d4",
      "51e7d6d21b5ce5b298eed74b95fdf28230aed3767761a33b9f04804854bf6d31",
      "363f8d1dbde34d2592c4f571a6c135d5f113b9cf337973a2bacad4501d785169",
      "bfd6bfd8ee2d5601b0216b5f6a0e1f66d272a4cae83f43fa2189a1ce685e58f0",
    ],
    [
      "2d3ff8d6f9f8b3e5539a07bc9914640ec765f50a5de6478fb6c910ec3fb8b6d4",
      "4a3513a0d96ff8592ca2aa2f3778345cf38c08b02d102ca24f8011d73c35ffd2",
      "175db0e6385c7fd37390c4f6edaeae712794f3b38f79f815cebc272fe60f48f9",
      "7778dc824611e473b0e2d30ed4467ebd8e95dee9955dcc83bbe54e314e171917",
    ],
    [
      "2d3ff8d6f9f8b3e5539a07bc9914640ec765f50a5de6478fb6c910ec3fb8b6d4",
      "51e7d6d21b5ce5b298eed74b95fdf28230aed3767761a33b9f04804854bf6d31",
      "35a67b69571e62dfefe43df6a864cd481347f3c6b702b5d7900e6a3af2c4aa12",
      "982824ad1229ce2b1388116589f06ba35b3231f7252331b138c34e7289261284",
    ],
  ];
  // Decode the GIF container (LSD + global palette, NETSCAPE/GCE extensions, LZW
  // image blocks) into per-frame palette indices, mirroring server/gif.ts's writer:
  // 720px wide, palette BG=0 DONE=1 EDGE=2 FRESH=5 WORK=3 WAIT=4.
  const parseFrames = (gif: Uint8Array): Uint8Array[] => {
    let o = 6;
    const packed = gif[o + 4]!;
    o += 7;
    if (packed & 0x80) o += 3 * (1 << ((packed & 7) + 1));
    const frames: Uint8Array[] = [];
    const subs = (): Uint8Array[] => {
      const chunks: Uint8Array[] = [];
      for (;;) {
        const n = gif[o++]!;
        if (!n) break;
        chunks.push(gif.subarray(o, o + n));
        o += n;
      }
      return chunks;
    };
    const exts = () => {
      while (gif[o] === 0x21) {
        const label = gif[o + 1]!;
        o += 2;
        // Separate statements: `o += gif[o++]` captures the pre-increment value in
        // this engine and lands one byte short, mid-"NETSCAPE2.0".
        if (label === 0xff) {
          const n = gif[o++]!;
          o += n;
        }
        subs();
      }
    };
    exts();
    while (gif[o] === 0x2c) {
      o++;
      const iw = gif[o + 4]! | (gif[o + 5]! << 8);
      const ih = gif[o + 6]! | (gif[o + 7]! << 8);
      const ipacked = gif[o + 8]!;
      o += 9;
      if (ipacked & 0x80) o += 3 * (1 << ((ipacked & 7) + 1));
      const min = gif[o++]!;
      const chunks = subs();
      const data = new Uint8Array(chunks.reduce((a, c) => a + c.length, 0));
      let p = 0;
      for (const c of chunks) {
        data.set(c, p);
        p += c.length;
      }
      let acc = 0;
      let bits = 0;
      let bp = 0;
      const read = (size: number): number => {
        while (bits < size) {
          if (bp >= data.length) throw new Error("LZW overrun");
          acc |= data[bp++]! << bits;
          bits += 8;
        }
        const v = acc & ((1 << size) - 1);
        acc >>>= size;
        bits -= size;
        return v;
      };
      const clear = 1 << min;
      const eoi = clear + 1;
      let dict: number[][] = [];
      let size = min + 1;
      let prev: number[] | null = null;
      const px = new Uint8Array(iw * ih);
      let np = 0;
      const reset = () => {
        dict = Array.from({ length: clear }, (_, i) => [i]);
        dict[clear] = [];
        dict[eoi] = [];
        size = min + 1;
      };
      reset();
      for (;;) {
        const code = read(size);
        if (code === clear) {
          reset();
          prev = null;
          continue;
        }
        if (code === eoi) break;
        let entry: number[];
        if (code < dict.length && dict[code]?.length) entry = dict[code]!;
        else if (code === dict.length && prev) entry = [...prev, prev[0]!];
        else throw new Error("bad LZW code");
        // Guard the pixel count: a typed-array write past iw*ih is silently dropped, so a
        // corrupt/overshooting stream would compare as a truncated frame instead of failing.
        for (const b of entry) {
          if (np >= px.length) throw new Error("LZW pixel overrun");
          px[np++] = b;
        }
        if (prev) dict.push([...prev, entry[0]!]);
        prev = entry;
        if (dict.length === (1 << size) && size < 12) size++;
      }
      expect(np).toBe(iw * ih);
      frames.push(px);
      exts();
    }
    return frames;
  };
  // gif.ts layout constants a border/fresh check must mirror: coordinator centered
  // in the top row, the rest on staggered 5-column rows, 720 wide, 130x18 nodes.
  const TOP = 40;
  const NODE_H = 18;
  const ROW_GAP = 56;
  const COLS = 5;
  const WIDTH = 720;
  const NODE_W = 130;
  let prefixes = 0;
  let phasesChecked = 0;
  let freshEdges = 0;
  let bordersChecked = 0;
  let freshFrames = 0;
  let frameTotal = 0;
  for (const [boardIndex, posts] of boards.entries()) {
    const drawn = appearanceOrder("lead", posts).filter((n) => n !== "sup");
    for (let upto = 0; upto <= posts.length; upto++) {
      const prefix = posts.slice(0, upto);
      prefixes++;
      for (const n of drawn) {
        phasesChecked++;
        // Scalar reference vs the single-pass phasesOf (gif.ts applies phasesOf
        // incrementally): they must agree on every prefix, or the border check
        // below would pin gif.ts to the wrong oracle.
        expect(phasesOf(drawn, prefix).get(n) ?? null).toBe(refPhase(n, prefix));
      }
      const last = prefix.at(-1);
      if (last) for (const t of [...last.to, ...last.via]) if (calls(last, t)) freshEdges++;
      const swarm = { id: "x", source: "paseo" as const, title: "demo", coordinator: "lead", members, posts: prefix, controls: [], overview: null, plan: null, narratorPage: null, canSend: true, workspace: "" };
      const a = renderSwarmGif(swarm as never);
      expect(createHash("sha256").update(a).digest("hex"), `board ${boardIndex} prefix ${upto}`).toBe(expectedHashes[boardIndex]![upto]!);
    }
    // Full-board render decoded: frame f must draw prefix f+1's phases. Node layout
    // follows full-board appearance order (sup excluded), as gif.ts lays out once.
    const swarm = { id: "x", source: "paseo" as const, title: "demo", coordinator: "lead", members, posts, controls: [], overview: null, plan: null, narratorPage: null, canSend: true, workspace: "" };
    const frames = parseFrames(renderSwarmGif(swarm as never));
    expect(frames.length).toBe(posts.length);
    const pos = new Map(
      drawn.map((n, i) => {
        if (i === 0) return [n, { x: WIDTH / 2, y: TOP + NODE_H }] as const;
        const k = i - 1;
        const col = k % COLS;
        const cell = WIDTH / COLS;
        return [n, { x: cell * col + cell / 2, y: TOP + NODE_H + ROW_GAP * (Math.floor(k / COLS) + 1) + (col % 2) * (ROW_GAP / 4) }] as const;
      })
    );
    for (let f = 0; f < frames.length; f++) {
      frameTotal++;
      const prefix = posts.slice(0, f + 1);
      const phases = phasesOf(drawn, prefix);
      for (const n of drawn) {
        const at = pos.get(n)!;
        // Top-left border pixel of the node rect: palette WORK=3, WAIT=4, else DONE=1.
        const border = frames[f]![(at.y - NODE_H / 2) * WIDTH + (at.x - NODE_W / 2)]!;
        const want = !memberNames.has(n) ? 1 : phases.get(n) === "working" ? 3 : phases.get(n) === "waiting" ? 4 : 1;
        bordersChecked++;
        expect(border).toBe(want);
      }
      let freshPx = 0;
      for (const v of frames[f]!) if (v === 5) freshPx++;
      if (freshPx > 0) freshFrames++;
    }
  }
  expect(prefixes).toBe(20);
  // Exact for these boards: 44 name-prefix pairs, 14 fresh-edge targets. A
  // >=20 / >0 floor let a board shrink (or drop every fresh edge) while
  // still passing; generation is fixed here, so pin the counts.
  expect(phasesChecked).toBe(44);
  expect(freshEdges).toBe(14);
  // Exact drawn totals on these boards: 33 node-frames (2+2+2+3+2 nodes x 3 frames),
  // fresh pixels in 11 of 15 frames (the @all-only frame, the self-edge frame, the
  // frame whose only fresh edge ends at the off-roster support node, and the frame
  // whose fresh diagonal is overdrawn by the later edge draw none).
  expect(bordersChecked).toBe(33);
  expect(frameTotal).toBe(15);
  expect(freshFrames).toBe(11);
});

// A task line clipped at 180 code units must not end on a lone high surrogate: an emoji
// straddling the cut used to leave half a pair in the model (rendered as U+FFFD downstream).
test("boardModel task line never ends on a lone surrogate half", async () => {
  const { boardModel } = await import("../shared/tasks");
  const text = "x".repeat(179) + "\uD83D\uDE00" + "yyyy";
  const swarm = {
    id: "x", source: "paseo", title: "t", workspace: "w", coordinator: "coord",
    members: [{ name: "w", provider: "p", state: "waiting", alert: null, needsYou: false, support: false, activity: "", role: "worker" }],
    posts: [{ seq: 1, from: "w", to: ["coord"], all: false, via: [], text, time: "", brief: false, channel: "" }],
    controls: [], overview: null, plan: null, narratorPage: null, canSend: true,
  } as never;
  const line = boardModel(swarm).tasks[0]!.line;
  expect(line).toBe("x".repeat(179));
  expect(line.charCodeAt(line.length - 1)).toBe(0x78);
  // A lone high already in the text, right before the pair the 180-unit cut straddles:
  // one strip removed only the straddling half and left the earlier lone half trailing.
  const text2 = "x".repeat(178) + "\uD83D\uD83D\uDE00" + "yyyy";
  const swarm2 = {
    id: "x", source: "paseo", title: "t", workspace: "w", coordinator: "coord",
    members: [{ name: "w", provider: "p", state: "waiting", alert: null, needsYou: false, support: false, activity: "", role: "worker" }],
    posts: [{ seq: 1, from: "w", to: ["coord"], all: false, via: [], text: text2, time: "", brief: false, channel: "" }],
    controls: [], overview: null, plan: null, narratorPage: null, canSend: true,
  } as never;
  const line2 = boardModel(swarm2).tasks[0]!.line;
  expect(line2).toBe("x".repeat(178));
  expect(line2.charCodeAt(line2.length - 1)).toBe(0x78);
});
// Proof for the 7ecb8db skips in boardModel: with narrator workstreams the
// per-author `last` map is built only for waiting workers, so a non-waiting
// worker's ask (state "working", last post "q?") must still not wait, a
// waiting worker's unanswered ask must still wait, and closed+workstreams
// must still close with no waiting. Reverting the waiting-only index (or
// indexing nobody) changes the waiting map below and fails here.
test("boardModel waiting-only last index keeps waiting verdicts with workstreams present", async () => {
  const { boardModel } = await import("../shared/tasks");
  const mem = (name: string, state: string) => ({
    name, provider: "p", state, alert: null, needsYou: false, support: false, activity: "", role: "worker",
  });
  const post = (seq: number, from: string, text: string) => ({
    seq, from, to: ["lead"], all: false, via: [] as string[], text, time: "", brief: false, channel: "",
  });
  const workstream = { id: "ws1", title: "T", owners: ["w2"], state: "active", note: "", refs: [{ seq: 1 }], short: null, progress: null };
  const overview = {
    asOfSeq: 9, updatedAt: "", headline: "", goal: null, runningSummary: "", phase: null,
    attention: [], workstreams: [workstream], threads: [], milestones: [], risks: [], feedbackAck: "", stale: false,
  };
  const base = {
    id: "x", source: "paseo", title: "t", workspace: "w", coordinator: "lead",
    members: [mem("lead", "working"), mem("w1", "working"), mem("w2", "waiting")],
    controls: [], overview, plan: null, narratorPage: null, canSend: true,
  };
  // w2 waits unanswered on lead; w1 asks but is working, so its ask is not read.
  const open = boardModel({
    ...base,
    posts: [post(1, "w1", "q?"), post(2, "w2", "q?"), post(3, "w1", "still here?")],
  } as never);
  expect([...open.waiting.entries()]).toEqual([["w2", { on: "lead", seq: 2 }]]);
  expect(open.tasks[0]).toMatchObject({ id: "ws1", state: "blocked", waiting: { on: "lead", seq: 2 } });
  // Closed swarm carrying workstreams: no readers, waiting stays empty, task done.
  const closed = boardModel({
    ...base,
    members: [mem("lead", "idle"), mem("w1", "idle"), mem("w2", "idle")],
    posts: [post(1, "w2", "q?"), post(2, "lead", "[done] all")],
  } as never);
  expect(closed.closed).toBe(true);
  expect(closed.waiting.size).toBe(0);
  expect(closed.tasks[0]).toMatchObject({ id: "ws1", state: "done", waiting: null });
});

// Proof for the lazy `taken` set in uniqueIds (72e9d9a): a duplicate-free list
// never builds it, yet generated ids must still skip ids a sibling already
// owns. The taken set is seeded from every item, so "att-1" owned at index 0
// forces the missing id at index 1 to a fresh suffix, and a repeated valid id
// moves past both. Seeding `taken` only from items seen so far (or dropping
// the rename) fails the exact ids here.
test("sanitizeView generated ids skip later siblings' ids, duplicate-free and duplicate lists alike", () => {
  const roster = new Set(["lead"]);
  const dupFree = sanitizeView(
    {
      attention: [
        { id: "att-2", title: "A", refs: [{ seq: 1 }] },
        { title: "B", refs: [{ seq: 1 }] },
        { title: "C", refs: [{ seq: 1 }] },
      ],
    },
    roster, 13,
  );
  expect(dupFree?.attention.map((a) => a.id)).toEqual(["att-2", "att-1", "att-3"]);
  const withDup = sanitizeView(
    {
      attention: [
        { id: "att-1", title: "A", refs: [{ seq: 1 }] },
        { id: "att-1", title: "B", refs: [{ seq: 1 }] },
        { title: "C", refs: [{ seq: 1 }] },
      ],
    },
    roster, 13,
  );
  expect(withDup?.attention.map((a) => a.id)).toEqual(["att-1", "att-3", "att-2"]);
});

// Proof for the roster-first sanitizePlan loop (ca91691): the pre-cut form
// (Object.fromEntries over Object.entries, trim-first) must agree key-for-key,
// order included, on ghost-heavy, mixed, and hostile-key plans. The kept
// reference below is that old form with its own str/list/uniqueIds inline, so
// a roster-order, cap, or __proto__ drift in the loop fails here on rerun
// rather than passing on a hand-checked figure. A plain `tasks[n] = s`
// assignment drops a "__proto__" roster task (the setter swallows the
// string); Object.fromEntries kept it as an own entry.
test("sanitizePlan matches the pre-cut Object.fromEntries reference on ghost and hostile plans", () => {
  const isRec = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
  const strRef = (v: unknown, max = 400) => {
    if (typeof v !== "string") return "";
    const t = v.trim().slice(0, max);
    const last = t.charCodeAt(t.length - 1);
    return last >= 0xd800 && last <= 0xdbff ? t.slice(0, -1) : t;
  };
  const listRef = (v: unknown) => (Array.isArray(v) ? (v.length > 30 ? v.slice(0, 30) : v) : []);
  // Hoisted: the inline literal recompiled per task id across the generated
  // plans below. One compiled constant, same pattern, same verdicts.
  const ID_OK = /^[a-z0-9-]{1,40}$/;
  const idOfRef = (v: unknown, i: number, prefix: string) => (typeof v === "string" && ID_OK.test(v) ? v : `${prefix}-${i}`);
  const uniqueRef = <T extends { id: string }>(items: T[]): T[] => {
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
  const goalRef = (v: unknown) => {
    if (!isRec(v)) return null;
    const title = strRef(v.title, 80);
    return title ? { title, line: strRef(v.line, 120) } : null;
  };
  const reference = (raw: unknown, roster: ReadonlySet<string>) => {
    if (!isRec(raw)) return null;
    const tasks = isRec(raw.tasks)
      ? Object.fromEntries(
          Object.entries(raw.tasks).flatMap(([n, t]) => {
            const s = typeof t === "string" ? strRef(t, 120) : "";
            return roster.has(n) && s ? [[n, s]] : [];
          }),
        )
      : {};
    const threads = uniqueRef(listRef(raw.threads).flatMap((t, i) => {
      if (!isRec(t) || !Array.isArray(t.tasks)) return [];
      const title = strRef(t.title, 80);
      return title
        ? [{ id: idOfRef(t.id, i, "t"), title, goal: strRef(t.goal), tasks: listRef(t.tasks).filter((n): n is string => typeof n === "string" && roster.has(n)) }]
        : [];
    }));
    return { goal: goalRef(raw.goal), threads, tasks };
  };
  const plans: { raw: unknown; roster: ReadonlySet<string> }[] = [];
  const ghostTasks: Record<string, string> = {};
  for (let i = 0; i < 2000; i++) ghostTasks[`ghost${i}`] = "x".repeat(200);
  ghostTasks["lead"] = " kept-lead ";
  ghostTasks["w1"] = `  ${"y".repeat(200)}  `;
  plans.push({
    raw: { goal: { title: " G ", line: " L " }, tasks: ghostTasks, threads: [{ id: "t1", title: "T", goal: "g", tasks: [...Array.from({ length: 35 }, () => "ghost"), "w1", "lead"] }] },
    roster: new Set(["lead", "w1"]),
  });
  plans.push({
    raw: JSON.parse('{"goal":null,"threads":[],"tasks":{"__proto__":"own-proto","constructor":"own-ctor","lead":" kept "}}'),
    roster: new Set(["__proto__", "constructor", "lead"]),
  });
  plans.push({
    raw: {
      goal: { title: "  ", line: "x" },
      tasks: { lead: " do it ", w1: "   ", ghost: "no", w2: 42, w3: null },
      threads: [
        { id: "t-1", title: "A", tasks: ["w1", "ghost", "lead", null, 7] },
        { id: "t-1", title: "B", tasks: Array.from({ length: 40 }, (_, i) => (i === 39 ? "lead" : "ghost")) },
        { title: "C", tasks: "nope" },
        { title: "", tasks: ["lead"] },
      ],
    },
    roster: new Set(["lead", "w1", "w2", "w3"]),
  });
  plans.push({ raw: null, roster: new Set(["lead"]) });
  plans.push({ raw: { tasks: [1, 2], threads: "nope" }, roster: new Set(["lead"]) });
  for (const p of plans) {
    const got = sanitizePlan(p.raw, p.roster);
    const exp = reference(p.raw, p.roster);
    expect(got).toEqual(exp);
    expect(Object.keys(got?.tasks ?? {})).toEqual(Object.keys(exp?.tasks ?? {}));
    if (exp && Object.prototype.hasOwnProperty.call(exp.tasks, "__proto__")) {
      expect(Object.prototype.hasOwnProperty.call(got!.tasks, "__proto__")).toBe(true);
      expect(got!.tasks["__proto__"]).toBe("own-proto");
      expect(Object.getPrototypeOf(got!.tasks)).toBe(Object.prototype);
    }
  }
  const heavy = plans[0]!;
  expect(Object.keys(sanitizePlan(heavy.raw, heavy.roster)?.tasks ?? {})).toEqual(["lead", "w1"]);
  expect(sanitizePlan(heavy.raw, heavy.roster)?.threads[0]?.tasks).toEqual([]);
});

// Proof for the fused one-pass loops in client/overview.tsx: orderByUrgency
// (counting buckets in place of filter+stable sort), doneAndLatest / donePosts
// / latestFrom (one newest-first walk in place of two scans), leadAndCrew and
// shownThreads. Each must reproduce its scalar reference element-for-element
// on generated boards: a bucket placed out of order, an early stop that drops
// the latest coordinator post past a full done list, or a done count over
// filtered rather than all tasks fails here. Fixed seed (as in
// timeline.test.ts), with branch counters pinned so generation cannot
// silently shrink to cases that never exercise a branch.
test("fused overview loops match scalar references on generated boards", async () => {
  mock.module("react-native", () => reactNativeStub);
  mock.module("@getpaseo/plugin/client/ui", () => pluginUiStub);
  const { orderByUrgency, doneAndLatest, donePosts, latestFrom, leadAndCrew, shownThreads } = await import("../client/overview");
  const { DONE } = await import("../shared/replay");
  let seed = 0x5eed1;
  const rnd = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 0x100000000;
  };
  const ri = (n: number) => Math.floor(rnd() * n);
  const states = ["blocked", "failed", "active", "review", "queued", "done"] as const;
  // Hoisted per-iteration: the inline literal in the donePastLatest check below
  // recompiled a fresh RegExp on every one of the 400 boards (and on every
  // post it scanned). One compiled constant, same pattern, same verdicts.
  const DONE_TAG = /\[done\]|\[completed\]|\[failed\]|\[verified\]/i;
  const ORDER: Record<(typeof states)[number], number> = { blocked: 0, failed: 0, active: 1, review: 2, queued: 3, done: 4 };
  const owners = ["lead", "w1", "w2"] as const;
  const texts = ["[done] x", "hello", "[DONE] y", "@lead [done]", "@lead: [completed] foo", "[failed] z", "plain", "**[verified]** ok", "x [done]"];
  let filteredCases = 0;
  let donePastLatest = 0;
  let emptyBoards = 0;
  for (let iter = 0; iter < 400; iter++) {
    const n = ri(14);
    const tasks = Array.from({ length: n }, (_, i) => ({
      id: `t${i}`,
      title: `t${i}`,
      line: "",
      owners: [owners[ri(owners.length)]!],
      state: states[ri(states.length)]!,
      refs: [],
      progress: null,
      waiting: null,
    })) as unknown as import("../shared/tasks").Task[];
    const who = rnd() < 0.5 ? null : (["lead", "w1", "ghost"] as (string | null)[])[ri(3)]!;
    const got = orderByUrgency(tasks, who);
    const refShown = tasks
      .filter((t) => who === null || t.owners.includes(who))
      .slice()
      .sort((a, b) => ORDER[a.state]! - ORDER[b.state]!)
      .map((t) => t.id);
    expect(got.shown.map((t) => t.id), `urgency iter ${iter}`).toEqual(refShown);
    expect(got.done, `done iter ${iter}`).toBe(tasks.filter((t) => t.state === "done").length);
    if (who !== null) filteredCases++;
    // Input untouched: the bucket walk must not sort or drain the caller's list.
    expect(tasks.map((t) => t.id)).toEqual(Array.from({ length: n }, (_, i) => `t${i}`));

    const np = ri(20);
    const posts = Array.from({ length: np }, (_, i) => ({
      seq: i + 1,
      from: ["lead", "w1", "w2"][ri(3)]!,
      to: [] as string[],
      all: false,
      via: [] as string[],
      text: texts[ri(texts.length)]!,
      brief: false,
      channel: "",
      time: "",
    }));
    // Pollute the shared DONE cursor before each call: verdicts must depend
    // only on the post, never on a previous call's match position.
    DONE.lastIndex = 3;
    const refDone = posts
      .filter((p) => {
        DONE.lastIndex = 0;
        const r = DONE.test(p.text);
        DONE.lastIndex = 0;
        return r;
      })
      .slice(-8)
      .reverse();
    DONE.lastIndex = 5;
    expect(donePosts(posts).map((p) => p.seq), `donePosts iter ${iter}`).toEqual(refDone.map((p) => p.seq));
    expect(DONE.lastIndex).toBe(0);
    DONE.lastIndex = 2;
    const fused = doneAndLatest(posts, "lead");
    const refLatest = [...posts].reverse().find((p) => p.from === "lead");
    expect(fused.done.map((p) => p.seq), `fused done iter ${iter}`).toEqual(refDone.map((p) => p.seq));
    expect(fused.latest?.seq, `fused latest iter ${iter}`).toBe(refLatest?.seq);
    expect(latestFrom(posts, "lead")?.seq).toBe(refLatest?.seq);
    expect(DONE.lastIndex).toBe(0);
    if (np === 0) emptyBoards++;
    // The early-stop hazard: a full done list sits above the newest "lead"
    // post, so stopping on done alone would lose latest.
    const latestIdx = refLatest ? posts.indexOf(refLatest) : -1;
    // Backwards count (same verdict as the forward filter length): stops at
    // the 8th match instead of materialising the suffix slice plus a filtered
    // array of every post past latest on each full board.
    if (latestIdx >= 0 && refDone.length === 8) {
      let past = 0;
      for (let pi = posts.length - 1; pi > latestIdx && past < 8; pi--) {
        if (DONE_TAG.test(posts[pi]!.text)) past++;
      }
      if (past >= 8) donePastLatest++;
    }

    const members = Array.from({ length: ri(7) }, () => ({ name: ["lead", "a", "b"][ri(3)]!, support: rnd() < 0.3 })) as never[];
    const crew = leadAndCrew(members as never, "lead");
    expect(crew.lead).toBe((members as never[]).find((m: never) => (m as { name: string }).name === "lead"));
    expect(crew.crew).toEqual((members as never[]).filter((m: never) => (m as { name: string }).name !== "lead" && !(m as { support: boolean }).support));

    const threads = Array.from({ length: ri(4) }, (_, ti) => ({
      id: `th${ti}`,
      title: `th${ti}`,
      goal: "",
      now: "",
      tasks: Array.from({ length: ri(8) }, (_, i) => ({
        id: `th${ti}-${i}`,
        title: `th${ti}-${i}`,
        line: "",
        owners: [owners[ri(owners.length)]!],
        state: states[ri(states.length)]!,
        refs: [],
        progress: null,
        waiting: null,
      })),
    })) as unknown as import("../shared/tasks").Thread[];
    const shown = shownThreads(threads, who);
    const expThreads = threads
      .map((t) => ({
        id: t.id,
        shown: t.tasks
          .filter((x) => who === null || x.owners.includes(who))
          .slice()
          .sort((a, b) => ORDER[a.state]! - ORDER[b.state]!)
          .map((x) => x.id),
        done: t.tasks.filter((x) => x.state === "done").length,
      }))
      .filter((t) => t.shown.length > 0);
    expect(shown.map((t) => [t.id, t.shown.map((x) => x.id), t.done]), `threads iter ${iter}`).toEqual(expThreads.map((t) => [t.id, t.shown, t.done]));
  }
  // Branch proof: generation must actually reach filtered urgency, empty
  // boards, and the done-list-above-latest early-stop hazard.
  // Exact for the fixed seed: floors passed a generator shrink that kept
  // one token case in each branch; exact pins fail on any drift.
  expect(filteredCases).toBe(192);
  expect(emptyBoards).toBe(17);
  expect(donePastLatest).toBe(5);
  DONE.lastIndex = 0;
});

// Proof for the 7ecb8db boardModel skips beyond the waiting-only index
// above: with a plan, briefs are never scanned (planned titles only); with
// no plan, opening briefs win and the lone map titles the rest; an empty
// threadRows must not change tasks. Swapping any of these changes titles
// here and fails.
test("boardModel titles: planned-only with plan, opening and lone briefs without", async () => {
  const { boardModel } = await import("../shared/tasks");
  const mem = (name: string, state: string) => ({
    name, provider: "p", state, alert: null, needsYou: false, support: false, activity: "", role: "worker",
  });
  const post = (seq: number, from: string, to: string[], text: string, brief = false) => ({
    seq, from, to, all: false, via: [] as string[], text, time: "", brief, channel: "",
  });
  const base = {
    id: "x", source: "paseo", title: "t", workspace: "w", coordinator: "lead",
    members: [mem("lead", "working"), mem("w1", "idle"), mem("w2", "idle"), mem("w3", "idle")],
    controls: [], overview: null, narratorPage: null, canSend: true,
  };
  const plan = {
    goal: null,
    threads: [{ id: "t1", title: "T", goal: "", tasks: ["w1", "w2", "w3"] }],
    tasks: { w1: "Planned one" },
  };
  const posts = [
    post(1, "lead", ["w1"], "@w1 You own the lexer. Second sentence here.", true),
    post(2, "lead", ["w2"], "@w2 You own the parser.", true),
    post(3, "lead", ["w3"], "Group brief for w3", true),
    post(4, "w3", ["lead"], "w3 own note"),
  ];
  // With a plan present briefs are null (pre-cut too: `briefs = plan ? null
  // : …`), so only the planned title lands; w2/w3 fall back to member
  // names. Without a plan the opening briefs win, and the lone group brief
  // titles w3 through the lone map.
  const withPlan = boardModel({ ...base, posts, plan } as never);
  expect([...withPlan.titles.entries()].sort()).toEqual([
    ["w1", "Planned one"],
  ]);
  expect(withPlan.titles.has("w3")).toBe(false);
  expect(withPlan.tasks.find((t) => t.id === "w3")?.title).toBe("w3");
  expect(withPlan.threads[0]?.tasks.map((t) => t.id)).toEqual(["w1", "w2", "w3"]);
  const noPlan = boardModel({ ...base, posts, plan: null } as never);
  expect([...noPlan.titles.entries()].sort()).toEqual([
    ["w1", "Lexer"],
    ["w2", "Parser"],
    ["w3", "Group brief for w3"],
  ]);
  const noThreads = boardModel({ ...base, posts, plan: { goal: null, threads: [], tasks: { w1: "Planned one" } } } as never);
  expect(noThreads.threads).toEqual([]);
  expect(noThreads.tasks.map((t) => [t.id, t.title])).toEqual(withPlan.tasks.map((t) => [t.id, t.title]));
});

// A throwing fileOk must print (once per target) that it decides nothing,
// not drop every file action silently. Unique target so the module-level
// warn set cannot have seen it in an earlier test.
test("a throwing fileOk warns once per target that it decides nothing", () => {
  const { errors, restore } = captureErrors();
  try {
    const target = "throws-" + Date.now() + ".txt";
    const raw = { attention: [{ id: "a1", kind: "fyi", severity: "low", title: "t", refs: [{ seq: 1 }], actions: [{ type: "file", target }] }] };
    const boom = () => { throw new Error("planted"); };
    // readView wraps fileOk (sanitizeView alone lets a throw escape); two reads,
    // fresh parse then memo recheck, both drop the action with exactly one warning.
    const path = "mem:throw-warn-" + Date.now() + ".json";
    expect(readView(path, JSON.stringify(raw), ROSTER, 13, boom)?.attention[0]?.actions).toEqual([]);
    expect(readView(path, JSON.stringify(raw), ROSTER, 13, boom)?.attention[0]?.actions).toEqual([]);
    const hits = errors.filter((m) => m.includes("fileOk threw") && m.includes(target) && m.includes("decides nothing"));
    expect(hits.length, errors.join(" | ")).toBe(1);
  } finally { restore(); }
});

// A refused openURL must print (once per URL) that it decides nothing, not
// vanish into an empty catch. Re-mock react-native with a rejecting Linking
// and a cache-busted import so runAction binds the rejecting stub.
test("a refused openURL warns once per URL that it decides nothing", async () => {
  const { errors, restore } = captureErrors();
  try {
    mock.module("react-native", () => ({
      ...reactNativeStub,
      Linking: { openURL: async () => { throw new Error("no handler"); } },
    }));
    mock.module("@getpaseo/plugin/client/ui", () => pluginUiStub);
    const mod = await import("../client/overview?openurl=" + Date.now() + Math.random());
    const links = { onRef: () => {}, onMember: () => {}, onOpenConv: () => {}, onFile: () => {}, onFeedback: null };
    const url = "https://refused-" + Date.now() + ".example/";
    mod.runAction({ type: "url", target: url, label: "x" } as never, links as never);
    mod.runAction({ type: "url", target: url, label: "x" } as never, links as never);
    // The catch runs on a microtask; drain the queue deterministically.
    // A fixed sleep(0) is a wall-time verdict: on a loaded runner the timers
    // phase may run before the rejection settles, reading 0 hits and failing
    // an unchanged build. waitFor polls the actual work (the warning).
    await waitFor(() => errors.some((m) => m.includes("openURL refused") && m.includes(url)), 2000, "openURL refusal warning");
    const hits = errors.filter((m) => m.includes("openURL refused") && m.includes(url) && m.includes("decides nothing"));
    expect(hits.length, errors.join(" | ")).toBe(1);
  } finally {
    restore();
    mock.module("react-native", () => reactNativeStub);
    mock.module("@getpaseo/plugin/client/ui", () => pluginUiStub);
  }
});

// briefTitle's `**` unwrap runs on the word/char-bounded head, not the whole
// brief, and clipLine's mention strip stops past the kept window. Pin both
// on inputs where the cut can bite: bold spans crossing the head, unclosed
// `**`, a boundary inside emphasis, a star-dense tail, one huge token, and
// a mention flood in a task line.
test("briefTitle head-bounded unwrap stays bounded on huge briefs", () => {
  const cases: Array<[string, string, string]> = [
    ["**You are** the lexer owner and builder of many fine tools here today", "x", "Lexer owner and builder of many fine tools here today"],
    ["You are **a harsh critic** of every line in the parser and the lexer docs", "x", "Harsh critic of every line in the parser and the lexer docs"],
    ["**unclosed bold words continue here and more words follow onward today now", "x", "Unclosed bold words continue here and more words follow onward today now"],
    ["**one** two **three** four five six seven eight nine ten eleven twelve", "x", "One two three four five six seven eight nine ten eleven twelve"],
    ["**Send the report.** Then stop.", "x", "Send the report"],
    ["**x** You own the lexer and parser and docs and many more things here", "x", "You own the lexer and parser and docs and many more things here"],
    ["word ".repeat(90) + "**bold words here** tail words follow after", "x", "Word " + "word ".repeat(15).trim() + "…"],
  ];
  for (const [text, name, want] of cases) expect(briefTitle(text, name), text.slice(0, 40)).toBe(want);
  const huge = "**" + "a".repeat(200000) + "** tail";
  // Wall time decides nothing here: a shared/CI machine can stall past any
  // millisecond bound and fail an unchanged build, while a whole-string
  // scan under a quiet machine still passes. Assert the sink result and
  // the bounded output instead; the 4000-char cap is the load-independent
  // proof the scan stopped at the head (a whole-brief scan returns the
  // 200k-char token whole, not this length).
  const title = briefTitle(huge, "x");
  expect(title.length).toBeLessThanOrEqual(4096);
  // Exact sink: first char uppercased, remaining 4093 lowercase, no ellipsis
  // (the single huge word is the whole head; the tail past it never arrives).
  // 4094: the 4096-char head minus the two deleted bold markers.
  expect(title).toBe("A" + "a".repeat(4093));
  expect(briefTitle("*".repeat(200000), "x")).toBe("");
  expect(briefTitle("word ".repeat(40000), "x")).toBe("Word " + "word ".repeat(15).trim() + "…");
});

// briefTitle ceiling (shared/tasks.ts TITLE_HEADROOM_WORDS): a strip span
// wider than the 80-word head diverges from the whole-string form by
// construction - the head cut drops the title words past it. Pin both the
// divergent output and whole-string ground truth so a headroom change
// (or a widened head) fails here instead of silently redefining titles.
test("briefTitle head ceiling: wide (you ...) aside diverges from the whole-string form", () => {
  const wide = "(you " + "aside ".repeat(80) + ") the real title here today now onwards";
  // Production: head holds only the aside; the strip eats it, nothing left.
  expect(briefTitle(wide, "x")).toBe("");
  // Whole-string ground truth (pre-head-cut form, strips whole): title survives.
  const whole = wide.replace(/\s*\((?:you\b|your\b)[^)]*\)?/gi, "");
  expect(whole).toBe(" the real title here today now onwards");
  // Narrow aside inside the headroom: both forms agree (control).
  const narrow = "(you brief) the real title here today now onwards";
  expect(briefTitle(narrow, "x")).toBe("The real title here today now onwards");
});

test("boardModel task line keeps flood mentions as written past the strip window", () => {
  const post = (seq: number, from: string, text: string) => ({ seq, from, to: [] as string[], via: [] as string[], text, time: "2026-12-11 12:00:00", all: false, brief: false });
  const members = [
    { name: "lead", state: "working", support: false, role: "coordinator", alert: null, needsYou: false, last: "" },
    { name: "w", state: "waiting", support: false, role: "worker", alert: null, needsYou: false, last: "" },
  ];
  const swarm = (text: string) => ({
    coordinator: "lead", members, controls: [] as never[], overview: null, plan: null,
    posts: [post(1, "w", text)],
  }) as never;
  const model = boardModel(swarm("@x ".repeat(40000) + "hello there friend"));
  expect(model.tasks[0]!.line.length).toBe(180);
  expect(model.tasks[0]!.line.startsWith("@x @x")).toBe(true);
  expect(boardModel(swarm("@w please review the lexer today")).tasks[0]!.line).toBe("please review the lexer today");
});

// SIMD-review lane equivalence (auto-fix, test-only): the hand-walked forms in
// shared/tasks.ts claim output identical to their whole-string/scalar
// references — clipLine (mention walk + fold + 180 cap), clipWords via
// briefTitle (word walk, ellipsis/trailing-punct), briefTitle's head-bounded
// ** unwrap, and the openedByName index vs the linear opensWith find. The
// references below are those scalar forms kept whole; generated inputs must
// match lane-for-lane, with branch counters pinned (fixed seed) so generation
// cannot shrink to cases that never exercise a branch. A drift in the 256-
// char mention bound, the 180 cap, the ellipsis punctuation set, the word/
// char head, or the index key (word-name vs non-word-name) fails here.
test("clipLine, briefTitle and boardModel titles match scalar references on generated inputs", () => {
  let seed = 0x1a2e;
  const rnd = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 0x100000000;
  };
  const ri = (n: number) => Math.floor(rnd() * n);
  const pick = <T,>(xs: readonly T[]): T => xs[ri(xs.length)]!;

  // clipLine reference: unbounded leading-mention strip, regex fold, cap, lone-high loop.
  const clipLineRef = (text: string): string => {
    let s = text;
    const re = /^@[\w-]+[\s,:-]*/;
    let m: RegExpExecArray | null;
    while ((m = re.exec(s)) && m[0].length > 1) s = s.slice(m[0].length);
    s = s.replace(/\s+/g, " ").slice(0, 180);
    let last = s.charCodeAt(s.length - 1);
    while (last >= 0xd800 && last <= 0xdbff) {
      s = s.slice(0, -1);
      last = s.charCodeAt(s.length - 1);
    }
    return s;
  };
  const clipWordsRef = (s: string, max: number): string => {
    const words = s.split(/\s+/).filter(Boolean);
    const over = words.length > max;
    const joined = words.slice(0, max).join(" ");
    return over ? `${joined.replace(/[,;:.]+$/, "")}…` : joined.replace(/[.:]+$/, "");
  };
  // Compiled once per name, like the shipped namePattern (shared/tasks.ts): this reference
  // ran per generated case, so a fresh RegExp per call for seven names decided nothing.
  const namePatternRef = new Map<string, RegExp>();
  // One compiled whitespace test for the three inner walks below: the inline
  // `/\s/` literal recompiled per character per briefTitleRef call (2000
  // generated titles). Same `\s` set, reused constant — verdicts unchanged.
  const WS_CHAR = /\s/;
  const briefTitleRef = (text: string, name: string): string => {
    let s = text;
    if (s[0] === "@") {
      let j = 1;
      while (j < s.length && !WS_CHAR.test(s[j]!)) j++;
      while (j < s.length && (WS_CHAR.test(s[j]!) || s[j] === "," || s[j] === ":")) j++;
      s = s.slice(j);
    }
    let end = s.length;
    for (let i = 0; i < s.length; i++) {
      const ch = s[i]!;
      if (ch === "\n") { end = i; break; }
      if (ch === "." || ch === "!" || ch === "?") {
        let k = i + 1;
        while (s[k] === "*" && s[k + 1] === "*") k += 2;
        if (k < s.length && WS_CHAR.test(s[k]!)) { end = i + 1; break; }
      }
    }
    s = s.slice(0, end).replace(/\*\*([^*]+)\*\*/g, "$1");
    s = s.replace(/\s*\((?:you\b|your\b)[^)]*\)?/gi, "");
    s = s.replace(/^(?:you\s+(?:are|own|handle|drive|run|lead|manage)|your\s+(?:role|job|task|assignment|goal|focus)\s+is(?:\s+to)?|assignment\s*:|role\s*:|task\s*:)\s*/i, "");
    let nameRe = namePatternRef.get(name);
    if (!nameRe) {
      const nm = name.replace(/[.*+?^${}()|[\]\\-]/g, "\\$&");
      nameRe = new RegExp(`^[\\x60'"*]*@?${nm}(?![\\w-])[\\x60'"*]*\\s*(?:[,:-]|\\bis\\b)?\\s*`, "i");
      namePatternRef.set(name, nameRe);
    }
    s = s.replace(nameRe, "").replace(/\*\*|__|`/g, "");
    s = s.replace(/^(?:the|a|an|this\s+swarm's)\s+/i, "");
    s = clipWordsRef(s, 16);
    return s ? s.charAt(0).toUpperCase() + s.slice(1) : "";
  };

  const lineOf = (text: string): string => {
    const swarm = {
      id: "x", source: "paseo", title: "t", workspace: "w", coordinator: "coord",
      members: [{ name: "w", provider: "p", state: "waiting", alert: null, needsYou: false, support: false, activity: "", role: "worker" }],
      posts: [{ seq: 1, from: "w", to: ["coord"], all: false, via: [], text, time: "", brief: false, channel: "" }],
      controls: [], overview: null, plan: null, narratorPage: null, canSend: true,
    } as never;
    return boardModel(swarm).tasks[0]!.line;
  };

  const linePieces = ["a", " ", "  ", "\t", "\n", "@x ", "@long-name-123 , ", "@a.b ", "@ ", "@- ", "@@x ", "😀", "\uD800", "\uDC00", "xxxx", ",", ":", "-", "@w9_ "] as const;
  let lineCases = 0, lineMentions = 0, lineCaps = 0;
  for (let iter = 0; iter < 2000; iter++) {
    let t = "";
    const n = ri(25);
    for (let i = 0; i < n; i++) t += pick(linePieces);
    const got = lineOf(t);
    if (t.startsWith("@")) lineMentions++;
    if (got.length >= 179) lineCaps++;
    // No eager message: expect's second arg evaluates every pass, so ~2000 JSON.stringify
    // slices here decided nothing; generated loops are named by position (see art.test.ts).
    expect(got).toBe(clipLineRef(t));
    lineCases++;
  }
  expect(lineCases).toBe(2000);
  // Exact for the fixed seed, as in timeline.test.ts: a floor passed a
  // generator shrink that kept one token mention case.
  expect(lineMentions).toBe(681);
  // Cap branch: long generated lines must hit the 180 cut (short inputs above never reach it).
  for (const t of ["x".repeat(400), "@x " + "word ".repeat(100), "a ".repeat(200) + "\uD83D\uDE00tail"]) {
    expect(lineOf(t)).toBe(clipLineRef(t));
    if (lineOf(t).length >= 179) lineCaps++;
  }
  // The 3 deterministic cap cases above are the only cap hits.
  expect(lineCaps).toBe(3);

  const bPieces = ["you", "are", "the", "lexer", "parser", "**bold**", "**unclosed", "word.", "word,", "(you aside)", "x", "@x", "@bob", "bob", "a", "`code`", "__em__", "hello;", "end:", "more", "things", "...", "**", "*", "(your stuff) here", "you own", "your role is to", "-", "@a.b"] as const;
  const bNames = ["x", "bob", "a.b", "a+b", "w[1]", "a(b)", "é"] as const;
  let titleCases = 0, titleEllipsis = 0, titleBold = 0;
  for (let iter = 0; iter < 2000; iter++) {
    let t = "";
    const n = ri(30);
    for (let i = 0; i < n; i++) t += pick(bPieces) + (rnd() < 0.8 ? " " : "\n");
    const name = pick(bNames);
    const got = briefTitle(t, name);
    if (got.endsWith("…")) titleEllipsis++;
    if (t.includes("**")) titleBold++;
    expect(got).toBe(briefTitleRef(t, name));
    titleCases++;
  }
  expect(titleCases).toBe(2000);
  // Exact for the fixed seed: titleEllipsis sat 1 past its >10 floor.
  expect(titleEllipsis).toBe(11);
  expect(titleBold).toBe(1359);

  // openedByName index vs linear opensWith find: word names take the index,
  // non-word names keep the find; both must land on the same first opening.
  const names = ["a", "parser", "parser-2", "a.b", "a😀b", "x_y", "A1", "a-", "-a", "_", "__proto__", "é", "aé", "M", "m.d", "a."] as const;
  const naiveTitle = (posts: readonly { from: string; to: readonly string[]; text: string; brief: boolean }[], coord: string, name: string): string => {
    const lone = posts.find((p) => p.brief && p.to.length === 1 && p.to[0] === name);
    let opened: (typeof posts)[number] | undefined;
    for (const p of posts) {
      if (p.from !== coord || p.text[0] !== "@") continue;
      const at = "@" + name;
      if (!p.text.startsWith(at)) continue;
      const c = p.text.charCodeAt(at.length);
      const word = (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 45;
      if (!word) { opened = p; break; }
    }
    const brief = opened?.text ?? lone?.text;
    return brief !== undefined ? briefTitle(brief, name) : "";
  };
  let boardCases = 0, indexedHits = 0;
  for (let iter = 0; iter < 600; iter++) {
    const posts: Array<{ seq: number; from: string; to: string[]; all: boolean; via: string[]; text: string; time: string; brief: boolean; channel: string }> = [];
    let seq = 1;
    const n = ri(8);
    for (let i = 0; i < n; i++) {
      const nm = pick(names);
      const variant = ri(5);
      let text: string;
      if (variant === 0) text = "@" + nm + " You are the helper doing things";
      else if (variant === 1) text = "@" + nm + "-extra You are fake";
      else if (variant === 2) text = "@" + nm + "2 You are fake2";
      else if (variant === 3) text = "@other You are other";
      else text = "prefix @" + nm + " hello";
      posts.push({ seq: seq++, from: rnd() < 0.7 ? "coord" : "w", to: [nm], all: false, via: [], text, time: "", brief: rnd() < 0.5, channel: "" });
    }
    const members = [
      { name: "coord", provider: "p", state: "working", alert: null, needsYou: false, support: false, activity: "", role: "coord" },
      ...names.map((nm) => ({ name: nm, provider: "p", state: "idle", alert: null, needsYou: false, support: false, activity: "", role: "worker" })),
    ];
    const swarm = { id: "x", source: "paseo", title: "t", workspace: "w", coordinator: "coord", members, posts, controls: [], overview: null, plan: null, narratorPage: null, canSend: true } as never;
    const got = boardModel(swarm);
    for (const nm of names) {
      const exp = naiveTitle(posts, "coord", nm);
      if (exp) indexedHits++;
      expect(got.titles.get(nm) ?? "", nm).toBe(exp);
      boardCases++;
    }
  }
  expect(boardCases).toBe(9600);
  expect(indexedHits).toBe(1270);
  // Hoisted out of the 600-board loop: the per-board tally is a property of
  // `names` alone, so one pass replaces 600 identical per-board regex tests.
  // The closing assertion recomputes the same product from the roster.
  const WORD_NAME = /^[\w-]+$/;
  let nonWordCases = 0;
  for (const nm of names) if (!WORD_NAME.test(nm)) nonWordCases += 600;
  expect(nonWordCases).toBe(600 * names.filter((nm) => !WORD_NAME.test(nm)).length);
});

// Equivalence proof for the char-code whitespace set in shared/tasks.ts
// (No speed-up is claimed for it, but the claim that its set is "the
// same `\s` set ... (pinned by check)" over all 65536 code units needs a
// rerun proof: a dropped or added code unit changes clipWords (via
// briefTitle) or clipLine (via boardModel's task line) with no test failing.
// Sweep every code unit through both consumers and compare against the
// regex `\s` reference, pinning the accepted set exactly. U+000A is the
// one exception: briefTitle cuts the first sentence at a newline before
// clipWords ever sees it, so its fold answer is "Alpha" by construction
// (not a whitespace-set verdict); clipLine folds it, and that lane is
// pinned here too. A narrow aside: String.fromCharCode over surrogates
// yields lone halves, which neither set admits.
test("tasks whitespace folds exactly the regex \\s set over all 65536 code units", () => {
  const WS = /\s/;
  const expected: number[] = [];
  for (let c = 0; c < 65536; c++) if (WS.test(String.fromCharCode(c))) expected.push(c);
  expect(expected).toHaveLength(25);
  const mem = (name: string, state: string) => ({
    name, provider: "p", state, alert: null, needsYou: false, support: false, activity: "", role: "worker",
  });
  const lineOf = (text: string) =>
    boardModel({
      id: "x", source: "paseo", title: "t", workspace: "w", coordinator: "lead",
      members: [mem("lead", "working"), mem("w", "waiting")], controls: [], overview: null, plan: null,
      narratorPage: null, canSend: true,
      posts: [{ seq: 1, from: "w", to: ["lead"], all: false, via: [], text, time: "", brief: false, channel: "" }],
    } as never).tasks[0]!.line;
  const foldedTitle: number[] = [];
  const foldedLine: number[] = [];
  for (let c = 0; c < 65536; c++) {
    const ch = String.fromCharCode(c);
    if (briefTitle(`alpha${ch}beta gamma delta`, "x") === "Alpha beta gamma delta") foldedTitle.push(c);
    if (lineOf(`alpha${ch}beta`) === "alpha beta") foldedLine.push(c);
  }
  // briefTitle: every \s unit except U+000A (sentence cut first, by design).
  expect(foldedTitle).toEqual(expected.filter((c) => c !== 0x0a));
  // clipLine: the whole \s set, newline included.
  expect(foldedLine).toEqual(expected);
  // Both flip sides of the lane: a non-set char never folds.
  expect(briefTitle("alphaZbeta gamma delta", "x")).toBe("AlphaZbeta gamma delta");
  expect(lineOf("alphaZbeta")).toBe("alphaZbeta");
});

// SIMD-review lane equivalence (auto-fix, test-only): pin the two bounded
// hand walks at their exact flip points, which the generated cases above
// only approach from one side. clipLine's leading-mention walk stops at
// `i >= 256` (shared/tasks.ts): 86 "@x " repeats end at 258 chars, so the
// last mention still starts before 256, is stripped, and the tail shows;
// the 87th repeat leaves that mention at/past the bound, so it (and the
// rest) stays as written. briefTitle keeps TITLE_WORDS + headroom words
// (80) before the (you …) strip: an aside of 77 words after "you" still
// pulls the title words after it into the head, 78 does not, and the
// stripped head leaves an empty title. A drift of either constant by one
// flips these pins; short/empty batches pin the no-work fallback lanes.
test("clipLine mention bound and briefTitle head flip at their exact boundaries", () => {
  const post = (text: string) => ({
    seq: 1, from: "w", to: ["lead"], all: false, via: [], text, time: "", brief: false, channel: "",
  });
  const swarm = (text: string) => ({
    coordinator: "lead",
    members: [
      { name: "lead", state: "working", support: false, role: "coordinator", alert: null, needsYou: false, last: "", provider: "p", activity: "" },
      { name: "w", state: "waiting", support: false, role: "worker", alert: null, needsYou: false, last: "", provider: "p", activity: "" },
    ],
    controls: [], overview: null, plan: null, posts: [post(text)],
  }) as never;
  const lineOf = (text: string) => boardModel(swarm(text)).tasks[0]!.line;

  // Short batch: empty, whitespace-only and a lone "@" keep their exact
  // scalar fold (whitespace-only folds to one space, as pinned above).
  expect(lineOf("")).toBe("");
  expect(lineOf("   \t\n  ")).toBe(" ");
  expect(lineOf("@")).toBe("@");
  expect(briefTitle("", "x")).toBe("");

  // The 256-char mention bound, both sides of the flip.
  expect(lineOf("@x ".repeat(86) + "hello there friend")).toBe("hello there friend");
  expect(lineOf("@x ".repeat(87) + "hello there friend")).toBe("@x hello there friend");

  // The 80-word head (16 + 64 headroom), both sides of the flip.
  expect(briefTitle("(you " + "aside ".repeat(77) + ") the real title here today now onwards", "x")).toBe("The");
  expect(briefTitle("(you " + "aside ".repeat(78) + ") the real title here today now onwards", "x")).toBe("");
});

// SIMD-review lane equivalence (auto-fix, test-only): the in-place capped
// roster/known filters in sanitizeView (server/overview.ts, workstream
// owners and thread workstreams) claim the same result as the old
// list(...).filter(...) form: first LIST_MAX (30) entries only, then keep
// string entries the roster/known set admits, in order. sanitizePlan's
// twin cap is pinned above and in the ghost-plan test, but no case fed
// sanitizeView an owners/workstreams list past the cap, so dropping the
// cap, capping after the filter, or off-by-one on the limit passed the
// whole suite. Pin both capped lanes at the flip, with the scalar
// reference kept whole; non-string entries inside the cap are dropped
// without admitting past-cap entries, exactly as the reference filter on
// the capped list does.
test("sanitizeView owners and thread workstreams stop at the 30-entry cap like the scalar filter", () => {
  const roster = new Set(["a", "b", "lead"]);
  const cappedFilter = (v: unknown, keep: (s: string) => boolean): string[] =>
    (Array.isArray(v) ? v.slice(0, 30) : []).filter((o): o is string => typeof o === "string" && keep(o));
  const ownersOf = (owners: unknown) =>
    sanitizeView({ workstreams: [{ id: "w", title: "t", refs: [{ seq: 1 }], owners }] }, roster, 13)?.workstreams[0]?.owners;
  const cases: unknown[][] = [
    [...Array.from({ length: 35 }, () => "ghost"), "a", "b"],
    ["a", ...Array.from({ length: 40 }, () => "ghost"), "b"],
    [...Array.from({ length: 29 }, () => "ghost"), "a", "b"],
    [...Array.from({ length: 30 }, () => "ghost"), "a"],
    ["a", 5, null, "b", ...Array.from({ length: 40 }, () => "ghost"), "a"],
    Array.from({ length: 35 }, (_, i) => (i % 2 ? "b" : "a")),
    [],
    ["a", "b"],
  ];
  let pastCapDropped = 0;
  for (const owners of cases) {
    const exp = cappedFilter(owners, (o) => roster.has(o));
    expect(ownersOf(owners)).toEqual(exp);
    if (Array.isArray(owners) && owners.length > 30 && exp.length < owners.filter((o) => o === "a" || o === "b").length) pastCapDropped++;
  }
  // Exact for these fixed cases: a floor passed a case-list shrink that kept
  // one token past-cap drop while the cap lane itself went unexercised.
  expect(pastCapDropped).toBe(6);
  // Exact flip: the 30th entry (index 29) is read, the 31st (index 30) is not.
  expect(ownersOf([...Array.from({ length: 29 }, () => "ghost"), "a", "b"])).toEqual(["a"]);
  expect(ownersOf([...Array.from({ length: 30 }, () => "ghost"), "a"])).toEqual([]);

  const threadWsOf = (workstreams: unknown, wsIds: string[]) =>
    sanitizeView(
      {
        workstreams: wsIds.map((id) => ({ id, title: "t", refs: [{ seq: 1 }] })),
        threads: [{ id: "t", title: "T", workstreams }],
      },
      roster, 13,
    )?.threads[0]?.workstreams;
  const wsCases: { list: unknown[]; ids: string[] }[] = [
    { list: [...Array.from({ length: 35 }, () => "gone"), "ws0", "ws1"], ids: ["ws0", "ws1"] },
    { list: ["ws0", ...Array.from({ length: 40 }, () => "gone"), "ws0"], ids: ["ws0"] },
    { list: [...Array.from({ length: 29 }, () => "gone"), "ws0", "ws1"], ids: ["ws0", "ws1"] },
    { list: [...Array.from({ length: 30 }, () => "gone"), "ws0"], ids: ["ws0"] },
    { list: ["ws0", 7, null, "ws1"], ids: ["ws0", "ws1"] },
    { list: [], ids: ["ws0"] },
  ];
  let threadPastCapDropped = 0;
  for (const { list, ids } of wsCases) {
    const known = new Set(ids);
    const exp = cappedFilter(list, (w) => known.has(w));
    expect(threadWsOf(list, ids)).toEqual(exp);
    if (list.length > 30 && exp.length < list.filter((w) => typeof w === "string" && known.has(w)).length) threadPastCapDropped++;
  }
  expect(threadPastCapDropped).toBe(4);
  expect(threadWsOf([...Array.from({ length: 29 }, () => "gone"), "ws0", "ws1"], ["ws0", "ws1"])).toEqual(["ws0"]);
  expect(threadWsOf([...Array.from({ length: 30 }, () => "gone"), "ws0"], ["ws0"])).toEqual([]);
});

// SIMD-review lane equivalence (auto-fix, test-only): boardModel's
// workstream copy lanes -- validRefs (seq refs survive only as positive
// safe integers, member refs pass through, order kept) and progressOf
// (non-negative safe-integer done, positive safe-integer total, -0 done
// normalised to +0) in shared/tasks.ts -- claim the scalar rules stated
// in their comments, but only member/seq-2 refs and null progress ride
// the generated boards above, so a dropped safe-integer guard, a kept
// 2.5/2^53 ref, or a -0 done passing through passed unnoticed. Pin every
// lane against the scalar reference, sign of zero included.
test("boardModel workstream refs and progress match the scalar guards lane-for-lane", () => {
  const mem = (name: string, state: string) => ({
    name, provider: "p", state, alert: null, needsYou: false, support: false, activity: "", role: "worker",
  });
  const swarmWith = (refs: unknown[], progress: unknown) => ({
    id: "x", source: "paseo", title: "t", workspace: "w", coordinator: "lead",
    members: [mem("lead", "working"), mem("w", "idle")],
    controls: [], narratorPage: null, canSend: true, plan: null,
    posts: [],
    overview: {
      asOfSeq: 1, updatedAt: "", headline: "", goal: null, runningSummary: "", phase: null,
      attention: [], workstreams: [{ id: "ws", title: "T", owners: ["w"], state: "active", note: "", refs, short: null, progress }],
      threads: [], milestones: [], risks: [], feedbackAck: "", stale: false,
    },
  }) as never;
  const seqOf = (v: number): number | null => (Number.isSafeInteger(v) && v > 0 ? v : null);
  type RefIn = { member?: string; seq?: number };
  const refsRef = (refs: readonly RefIn[]): ({ member: string } | { seq: number })[] => {
    const kept: ({ member: string } | { seq: number })[] = [];
    for (const r of refs) {
      if (!("seq" in r) || r.seq === undefined) kept.push({ member: r.member! });
      else {
        const s = seqOf(r.seq);
        if (s !== null) kept.push({ seq: s });
      }
    }
    return kept;
  };
  const laneSeqs = [2.5, 2 ** 53, -0, 0, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -3, 0.5, 3, Number.MAX_SAFE_INTEGER];
  let keptSeq = 0;
  let droppedSeq = 0;
  for (const seq of laneSeqs) {
    const refs: RefIn[] = [{ member: "w" }, { seq }, { seq: 2 }];
    const exp = refsRef(refs);
    expect(boardModel(swarmWith(refs, null)).tasks[0]!.refs, `seq ${String(seq)}`).toEqual(exp);
    if (seqOf(seq) !== null) keptSeq++; else droppedSeq++;
  }
  expect(keptSeq).toBe(2);
  expect(droppedSeq).toBe(laneSeqs.length - 2);
  // Member refs pass through verbatim, even names no roster admits.
  expect(boardModel(swarmWith([{ member: "ghost" }, { member: "w" }], null)).tasks[0]!.refs).toEqual([{ member: "ghost" }, { member: "w" }]);
  expect(boardModel(swarmWith([], null)).tasks[0]!.refs).toEqual([]);

  const progRef = (p: { done: number; total: number } | null) =>
    p && Number.isSafeInteger(p.done) && p.done >= 0 && Number.isSafeInteger(p.total) && p.total > 0
      ? { done: p.done + 0, total: p.total }
      : null;
  const progs: ({ done: number; total: number } | null)[] = [
    { done: -0, total: 100 }, { done: 0, total: 100 }, { done: 5, total: 0 }, { done: 2.5, total: 10 },
    { done: -1, total: 10 }, { done: 0, total: 2 ** 53 }, { done: 2 ** 53, total: 10 },
    { done: Number.NaN, total: 10 }, { done: 1, total: Number.POSITIVE_INFINITY },
    { done: Number.MAX_SAFE_INTEGER, total: Number.MAX_SAFE_INTEGER }, null,
  ];
  let keptProg = 0;
  for (const p of progs) {
    const got = boardModel(swarmWith([{ seq: 1 }], p)).tasks[0]!.progress;
    const exp = progRef(p);
    expect(got, `progress ${JSON.stringify(p)}`).toEqual(exp);
    if (exp !== null) {
      keptProg++;
      expect(Object.is(got!.done, -0), `done -0 for ${JSON.stringify(p)}`).toBe(false);
    }
  }
  expect(keptProg).toBe(3);
});

// Concurrency (stash reentry): store() reads the global's localStorage
// property; a getter that calls keep() (a shimmed or proxied global) reentered
// BEFORE the depth guard armed, so the inner keep completed inside the read
// and the older outer call overwrote it last (same key) or listed itself
// most-recent (different keys). Armed before the read, the inner keep queues
// behind the outer one and replays after it, in arrival order, like a
// mid-serialization reentry.
test("a keep reentered from the localStorage property getter queues behind the outer keep, in arrival order", async () => {
  const { keep, recall } = await import("../client/stash");
  const { z } = await import("zod");
  const schema = z.object({ n: z.number() });
  const hookData = new Map<string, string>();
  let fired = false;
  const hookStore = {
    get length() { return hookData.size; },
    key: (i: number) => [...hookData.keys()][i] ?? null,
    getItem: (k: string) => hookData.get(k) ?? null,
    setItem: (k: string, v: string) => void hookData.set(k, v),
    removeItem: (k: string) => void hookData.delete(k),
  };
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    get() {
      if (!fired) {
        fired = true;
        keep("k", { n: 2 });
      }
      return hookStore;
    },
  });
  try {
    keep("k", { n: 1 });
    expect(recall("k", schema)).toEqual({ n: 2 });
    expect(JSON.parse(hookData.get("paseo-swarm:last:order") ?? "[]")).toEqual(["k"]);
  } finally {
    Reflect.deleteProperty(globalThis, "localStorage");
  }
});

test("a keep reentered from the localStorage property getter to another key keeps arrival order", async () => {
  const { keep, recall } = await import("../client/stash");
  const { z } = await import("zod");
  const schema = z.object({ n: z.number() });
  const hookData = new Map<string, string>();
  let fired = false;
  const hookStore = {
    get length() { return hookData.size; },
    key: (i: number) => [...hookData.keys()][i] ?? null,
    getItem: (k: string) => hookData.get(k) ?? null,
    setItem: (k: string, v: string) => void hookData.set(k, v),
    removeItem: (k: string) => void hookData.delete(k),
  };
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    get() {
      if (!fired) {
        fired = true;
        keep("inner", { n: 2 });
      }
      return hookStore;
    },
  });
  try {
    keep("outer", { n: 1 });
    expect(recall("outer", schema)).toEqual({ n: 1 });
    expect(recall("inner", schema)).toEqual({ n: 2 });
    expect(JSON.parse(hookData.get("paseo-swarm:last:order") ?? "[]")).toEqual(["outer", "inner"]);
  } finally {
    Reflect.deleteProperty(globalThis, "localStorage");
  }
});

// A thrown fileOk must warn once per target even past the 128-entry warn
// cap: clearing the whole set at the cap re-warned every target on its next
// throw (two warnings for one target), so the "warns once" verdict above
// only held below the cap. FIFO eviction of the oldest keeps hot targets
// warned-once; the 129th distinct target evicts the first, which alone may
// re-warn. Unique targets so earlier tests' warns cannot collide.
test("a throwing fileOk warns once per target past the 128-entry cap", () => {
  const { errors, restore } = captureErrors();
  try {
    const stamp = Date.now() + "-" + Math.random();
    const target = (i: number) => `cap-${stamp}-${i}.txt`;
    const rawFor = (t: string) => ({ attention: [{ id: "a1", kind: "fyi", severity: "low", title: "t", refs: [{ seq: 1 }], actions: [{ type: "file", target: t }] }] });
    const boom = () => { throw new Error("planted"); };
    const path = `mem:throw-cap-${stamp}.json`;
    for (let i = 0; i < 130; i++) readView(path, JSON.stringify(rawFor(target(i))), ROSTER, 13, boom);
    // Repeat the first (evicted) and a surviving hot target: only the
    // evicted one may warn a second time.
    readView(path, JSON.stringify(rawFor(target(0))), ROSTER, 13, boom);
    readView(path, JSON.stringify(rawFor(target(129))), ROSTER, 13, boom);
    const hits = (t: string) => errors.filter((m) => m.includes("fileOk threw") && m.includes(t) && m.includes("decides nothing")).length;
    expect(hits(target(0)), errors.join(" | ")).toBe(2);
    expect(hits(target(129)), errors.join(" | ")).toBe(1);
    expect(hits(target(65)), errors.join(" | ")).toBe(1);
  } finally { restore(); }
});

// Stash read fallbacks (client/stash.ts getItem/storedKeys): a store that
// throws on read or enumeration reads as absent/unenumerable but must print
// once that it decides nothing, like the quota/remove writers beside it —
// a silent blocked read made recall() undefined on every cold open with no
// trace. Unique keys so module-level warn-once sets cannot collide with
// earlier tests in this file's process.
test("stash blocked reads warn once that they decide nothing", async () => {
  const { errors, restore } = captureErrors();
  const stamp = Date.now() + "-" + Math.random();
  try {
    const blocked = new Map<string, string>();
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        get length() { return blocked.size; },
        key: (i: number) => [...blocked.keys()][i] ?? null,
        getItem: (_k: string) => { throw new Error("SecurityError blocked"); },
        setItem: (k: string, v: string) => { blocked.set(k, v); },
        removeItem: (k: string) => { blocked.delete(k); },
      },
    });
    // Cache-busted import (the openURL lane's shape above): stash's warn-once
    // set is module-level and kind-keyed, so in the serial `bun run test:one`
    // loop an earlier file's blocked store (tests/narrator.test.ts) has
    // already fired the "enumerate" kind in this process and this lane's
    // exactly-one pin would read 0. A fresh module instance re-arms it.
    const { keep, recall } = await import("../client/stash?blockedreads=" + stamp);
    const { z } = await import("zod");
    const schema = z.object({ n: z.number() });
    const key = `readwarn-${stamp}`;
    keep(key, { n: 1 });
    keep(key, { n: 1 });
    expect(recall(key, schema)).toBeUndefined();
    expect(recall(key, schema)).toBeUndefined();
    // Warn-once is by kind ("read"), and keep()'s first read is the order key:
    // exactly one blocked-read warning across both keeps and recalls.
    const readWarns = errors.filter((m) => m.includes("read of paseo-swarm:last:") && m.includes("blocked store") && m.includes("decides nothing"));
    expect(readWarns.length, errors.join(" | ")).toBe(1);
    // Enumeration of a store whose length throws: unenumerable, warned once.
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        get length(): number { throw new Error("SecurityError blocked"); },
        key: (_i: number) => null,
        getItem: (k: string) => blocked.get(k) ?? null,
        setItem: (k: string, v: string) => { blocked.set(k, v); },
        removeItem: (k: string) => { blocked.delete(k); },
      },
    });
    const enumKey = `enumwarn-${stamp}`;
    keep(enumKey, { n: 2 });
    keep(enumKey, { n: 3 });
    const enumWarns = errors.filter((m) => m.includes("store enumeration failed") && m.includes("decides nothing"));
    expect(enumWarns.length, errors.join(" | ")).toBe(1);
  } finally {
    restore();
    Reflect.deleteProperty(globalThis, "localStorage");
  }
});

// A localStorage getter that reenters keep() on EVERY read must terminate:
// the queueing branch resolved the store unguarded, recursing
// store()->keep()->store() without bound and never returning (the pinned
// once-only getter tests above could not see it). The successor refusal now
// runs before the store read and the read is depth-pinned, so the getter's
// reentry is refused at depth 2 and the outer keep completes.
test("a keep reentered from the localStorage getter on every read terminates and keeps the outer value", async () => {
  const { keep, recall } = await import("../client/stash");
  const { z } = await import("zod");
  const schema = z.object({ n: z.number() });
  const data = new Map<string, string>();
  const hookStore = {
    get length() { return data.size; },
    key: (i: number) => [...data.keys()][i] ?? null,
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    removeItem: (k: string) => void data.delete(k),
  };
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    get() { keep("inner", { n: 2 }); return hookStore; },
  });
  try {
    keep("outer", { n: 1 });
    expect(recall("outer", schema)).toEqual({ n: 1 });
    expect(recall("inner", schema)).toEqual({ n: 2 });
  } finally {
    Reflect.deleteProperty(globalThis, "localStorage");
  }
});

// Serializing in one pass (client/stash.ts nonFiniteReplacer) reads the
// value once, so a toJSON that flips to a cycle on a second read never gets
// one: the first read's text alone decides, and a value whose first read is
// finite serializes finite. The keep is decided by that single text.
test("a stateful toJSON cyclic only on a later read is not re-read by keep", async () => {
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
    let reads = 0;
    const evil: Record<string, unknown> = {};
    Object.defineProperty(evil, "toJSON", { value: () => {
      reads++;
      if (reads <= 1) return { a: null };
      const cyc: Record<string, unknown> = {}; cyc.self = cyc;
      return cyc;
    }});
    keep("evil", evil);
    expect(reads).toBe(1);
    expect(recall("evil", z.object({ a: z.null() }))).toEqual({ a: null });
  } finally {
    Reflect.deleteProperty(globalThis, "localStorage");
  }
});

// briefTitle memo keyed (text, name) as text + NUL + name: a NUL in either
// string forged the other pair key, serving one pair cached title for a
// pair whose name strip differs. The length-prefixed key keeps the boundary.
test("briefTitle cache keys do not collide across a NUL in text or name", async () => {
  const { briefTitle } = await import("../shared/tasks");
  expect(briefTitle("Hello world\0x", "y")).toBe("Hello world\0x");
  expect(briefTitle("Hello world", "x\0y")).toBe("Hello world");
  expect(briefTitle("AB", "C\0D")).toBe("AB");
  expect(briefTitle("AB\0C", "D")).toBe("AB\0C");
});

// SIMD-review lane equivalence (auto-fix, test-only): secs() in
// scripts/check.sh decides gate wall figures by exact integer arithmetic
// (difference in microseconds, fractions truncated to 6 digits, centiseconds
// rounded half-up once on the difference). tests/preload.test.ts pins only
// garbage/backwards stamps and a 1.50 gap, so a loosened lane passed it:
// rounding each endpoint to centiseconds before subtracting invents/erases
// a centisecond on sub-centisecond gaps (0.0049->0.0051 and 0.005->0.014),
// rounding (not truncating) the fraction past 6 digits carries
// 1.9999999->2.0 a whole microsecond high, dropping the half-up term
// truncates an exact 0.005 gap, and dropping a shape guard admits
// ".5"/"5."/13-digit stamps (.5 and 5. reach the arithmetic otherwise).
// Pin every lane against the exact BigInt reference kept whole here.
test("gate secs lanes match the exact integer reference on rounding, truncation and shape edges", async () => {
  const { mkdtempSync, readFileSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const gate = readFileSync(join(import.meta.dir, "..", "scripts", "check.sh"), "utf8");
  const start = gate.indexOf("secs() {");
  const end = gate.indexOf("gate_start=$(now_s)");
  expect(start, "secs() block start").toBeGreaterThanOrEqual(0);
  expect(end, "now_s() block end").toBeGreaterThan(start);
  const dir = mkdtempSync(join(tmpdir(), "secs-lanes-"));
  try {
    const helpers = join(dir, "helpers.sh");
    writeFileSync(helpers, gate.slice(start, end));
    // Exact reference: truncate each fraction to 6 digits (microseconds), subtract
    // in integers, round half-up to centiseconds once; "unknown" for any stamp
    // secs() refuses (non-digit/dot char, bare or endpoint dot, >20 chars,
    // >12-digit integer part, backwards step).
    const parse = (s: string): bigint | null => {
      if (s === "" || s.length > 20 || s === "." || s.startsWith(".") || s.endsWith(".") || /[^0-9.]/.test(s) || (s.match(/\./g) ?? []).length > 1) return null;
      const dot = s.indexOf(".");
      const intPart = dot === -1 ? s : s.slice(0, dot);
      const fracPart = dot === -1 ? "" : s.slice(dot + 1);
      if (intPart.replace(/^0+(?=\d)/, "").length > 12) return null;
      return BigInt(intPart || "0") * 1000000n + BigInt((fracPart + "000000").slice(0, 6) || "0");
    };
    const refSecs = (a: string, b: string): string => {
      const x = parse(a);
      const y = parse(b);
      if (x === null || y === null || y < x) return "unknown";
      const cs = (y - x + 5000n) / 10000n;
      return `${cs / 100n}.${String(cs % 100n).padStart(2, "0")}`;
    };
    const pairs: [string, string][] = [
      ["0.0049", "0.0051"], ["0.005", "0.014"], ["0", "0.005"], ["0", "0.0049999"],
      ["9999999999.0049", "9999999999.0051"], ["1.9999999", "2.0"], ["1.123456789", "2.0"],
      ["0.000001", "0.000002"], ["100.0", "101.5"], ["0001.5", "0002.5"],
      [".", "1.0"], ["1.", "2.0"], [".5", "1.5"], ["5.", "6.0"], ["1.0..0", "2.0"],
      ["1234567890123.0", "1234567890124.0"], ["123456789012.0", "123456789013.5"],
      ["-1.0", "2.0"], ["1.5x", "2.0"], ["2.0", "1.0"],
    ];
    const body = pairs.map(([a, b]) => `secs ${JSON.stringify(a)} ${JSON.stringify(b)}; echo`).join("\n");
    const proc = Bun.spawn(["bash", "-c", `. "${helpers}"\n${body}`], { stdout: "pipe", stderr: "pipe" });
    const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    expect(code, err).toBe(0);
    const got = out.trim().split("\n");
    expect(got.length).toBe(pairs.length);
    let checked = 0;
    for (let i = 0; i < pairs.length; i++) {
      expect(got[i], `${pairs[i]![0]} -> ${pairs[i]![1]}`).toBe(refSecs(pairs[i]![0]!, pairs[i]![1]!));
      checked++;
    }
    expect(checked).toBe(pairs.length);
    // Sentinels the reference must not drift on: the two endpoint-rounding
    // traps and the half-up lane, named outright.
    expect(refSecs("0.0049", "0.0051")).toBe("0.00");
    expect(refSecs("0.005", "0.014")).toBe("0.01");
    expect(refSecs("0", "0.005")).toBe("0.01");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// SIMD-review lane equivalence (auto-fix, test-only): sum_counts() in
// scripts/check.sh sums junit counts in bash int64 instead of awk doubles
// (past 2^53 awk rounds: 9007199254740993 reads back ...992) and prints
// "overflow" for a >18-digit count or a sum that would pass INT64_MAX, so
// no caller ever string-compares a rounded or wrapped total against the
// root count. No test referenced it au courant: an awk-double swap, a
// dropped length/wrap guard, or a dropped unterminated-last-line case
// passed the gate suites while a crafted junit total read wrong. Pin every
// lane against the exact BigInt reference kept whole here.

// Bench-review: now_s() in scripts/check.sh with no readable clock
// (EPOCHREALTIME empty, date failing) must mint NO stamp, so every
// wall figure priced from it reads "unknown" — never a coarse
// date +%s fallback that secs() prints as a measured duration. The
// preload.test.ts pin covers the stderr refusal only and allowed the
// digits fallback; a restored fallback fails the empty-stamp half here.
test("gate now_s with a refused clock mints no stamp, so secs prints unknown", async () => {
  const { mkdtempSync, readFileSync, rmSync, writeFileSync, chmodSync, mkdirSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const gate = readFileSync(join(import.meta.dir, "..", "scripts", "check.sh"), "utf8");
  const start = gate.indexOf("secs() {");
  const end = gate.indexOf("gate_start=$(now_s)");
  expect(start, "secs() block start").toBeGreaterThanOrEqual(0);
  expect(end, "now_s() block end").toBeGreaterThan(start);
  const dir = mkdtempSync(join(tmpdir(), "nows-refused-"));
  try {
    const helpers = join(dir, "helpers.sh");
    writeFileSync(helpers, gate.slice(start, end));
    const bin = join(dir, "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "date"), "#!/bin/sh\nexit 1\n");
    chmodSync(join(bin, "date"), 0o755);
    const proc = Bun.spawn(["bash", "-c", `. "${helpers}"; unset EPOCHREALTIME; s=$(now_s); printf 'stamp=[%s]\\n' "$s"; secs 100.0 "$s"; echo; secs "$s" 101.5; echo`], {
      stdout: "pipe", stderr: "pipe",
      env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` },
    });
    const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    expect(code, err).toBe(0);
    expect(err).toContain("decides nothing");
    expect(out, err).toContain("stamp=[]");
    expect(out.trim().split("\n")).toEqual(["stamp=[]", "unknown", "unknown"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Bench-review: the silent fallback catches in server/agy-watch.ts
// (DirWatchPool.sync watch() failure, attachSwarm subscribe failure,
// watcher-stop throws on teardown/dedupe, a dirty brain whose discovery
// threw, a teardown stop that threw) and the Atomics.wait spin
// fallback in server/seen.ts must print that they decide nothing, like
// every neighbouring fallback (onRead/onScan/inspect/exchange). A watch
// that failed to install (unreadable dir) otherwise reads as watched
// forever, a swarm whose subscribe threw attaches nowhere with no
// trace, a skipped dirty brain reads as discovered, and a spin reads
// as blocking sleep so a wall-time verdict over it passes/fails on
// load; each restore of a silent catch fails here.
test("agy-watch silent fallbacks print decides-nothing instead of swallowing the failure", async () => {
  const { readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const src = readFileSync(join(import.meta.dir, "..", "server", "agy-watch.ts"), "utf8");
  expect(src, "pool sync watch failure must log").toContain("watch(${dir}) failed; changes under it decide nothing until a later reconcile (decides nothing)");
  expect(src, "attach failure must log").toContain("attach failed for ${loc.id}; swarm not watched this round (decides nothing)");
  // Subscriber throws were the two remaining silent catches: payload/list
  // recorded emitted above the catch, so a swallowed throw read as delivered.
  expect(src, "swarm subscriber throw must log").toContain("subscriber threw for ${loc.id}; payload recorded emitted, next change re-emits (decides nothing)");
  expect(src, "list subscriber throw must log").toContain("subscriber threw on list emit; list recorded emitted, next change re-emits (decides nothing)");
  // Initial-refresh and per-dirty-brain catches were the remaining silent
  // lanes: an unlogged first-refresh throw reads as a delivered snapshot,
  // an unlogged per-dir discovery throw reads as checked-and-absent.
  expect(src, "initial refresh failure must log").toContain("initial refresh failed for ${loc.id}; no snapshot emitted this round, next change re-reads (decides nothing)");
  expect(src, "per-dirty-brain discovery failure must log").toContain("discovery failed for one dirty brain (product=${item.product}, name=${item.name}); that dir decides nothing this round");
  expect(src, "old silent pool comment must not return").not.toContain("Directory disappeared between existsSync and watch(); ignore until parent reports it.");
  expect(src, "send watcher stop throw must log").toContain("send watcher stop threw; pool still closing (decides nothing)");
  expect(src, "duplicate watcher stop throw must log").toContain("duplicate/stopped watcher stop threw for ${loc.id}; attach skipped (decides nothing)");
  expect(src, "stopped watcher stop throw must log").toContain("stopped watcher stop threw for ${loc.id}; registry cleared anyway (decides nothing)");
  expect(src, "teardown watcher stop throw must log").toContain("watcher stop threw for ${id} on teardown; remaining watchers still close (decides nothing)");
  expect(src, "dirty brain discovery throw must log").toContain("dirty brain discovery failed for ${item.brain}; its swarms stay undiscovered this round (decides nothing)");
  expect(src, "refused deadline must log disarmed stuck detection").toContain("outside the armable horizon; stuck detection disarmed this round (decides nothing)");
  expect(src, "no silent catch {} may return").not.toContain("} catch {}");
  const seenSrc = readFileSync(join(import.meta.dir, "..", "server", "seen.ts"), "utf8");
  expect(seenSrc, "spin fallback must say it decides nothing").toContain("busy-spin fallback decides nothing about lock-wait timing");
  expect(seenSrc, "fchmod refusal must say permissions decide nothing").toContain("fchmod 0600 failed; permissions decide nothing beyond the write mode");
  expect(seenSrc, "silent fchmod comment must not return").not.toContain("/* unsupported platform */");
  // Bare-conv registration at subscribe: a conv dir that already existed
  // before the watch started never emits a brain hit naming it, so the
  // initial scan must register it pending (checkConvDir) or its later
  // swarm init is never watched — the registration's failure line must
  // name that it decides nothing.
  expect(src, "bare-conv registration failure must log").toContain("bare-conv registration failed; pre-existing conv dirs decide nothing until a later hit (decides nothing)");
  expect(src, "bare convs register via checkConvDir at subscribe").toContain("if (CONV_ID.test(name)) checkConvDir(product, brain, name);");
  expect(src, "v1 bare convs register via checkConvDir at subscribe").toContain("checkConvDir(product, brain, `v1/${realm}/${actor}/${leaf}`);");
});

test("watchAgyList discovers a pre-existing bare conv initialized after subscribe", async () => {
  // Concurrency pin: the conv dir exists before watchAgyList subscribes
  // (no members.json), then /swarm initializes it (swarm dir + members.json
  // created in one sync burst, as a real run does). No brain hit ever names
  // the pre-existing conv, so only the subscribe-time pending registration
  // can watch the init; without it the swarm stayed undiscovered forever
  // (reproduced: 0 emits past the initial empty list).
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { watchAgyList } = await import("../server/agy-watch");
  const root = mkdtempSync(join(tmpdir(), "bare-conv-"));
  const COORD = "11111111-1111-4111-8111-111111111111";
  const WORKER = "22222222-2222-4222-8222-222222222222";
  const brain = join(root, "antigravity-cli", "brain");
  mkdirSync(join(brain, COORD), { recursive: true });
  mkdirSync(join(brain, WORKER, ".system_generated", "logs"), { recursive: true });
  writeFileSync(join(brain, WORKER, ".system_generated", "logs", "transcript.jsonl"), `${JSON.stringify({ type: "PLANNER_RESPONSE", tool_calls: [] })}\n`);
  const seen: string[][] = [];
  const stop = watchAgyList((swarms) => { seen.push(swarms.map((s) => s.title)); }, { root });
  try {
    const { waitFor } = await import("./scratch");
    await waitFor(() => seen.length >= 1, 5000, "initial empty list emit");
    expect(seen[0]).toEqual([]);
    const dir = join(brain, COORD, ".system_generated", "swarm");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "members.json"), JSON.stringify({
      title: "LateInit",
      members: {
        coordinator: { conversation_id: COORD, model: "m1", role: "Coordinator", wake_mode: "mentions" },
        worker: { conversation_id: WORKER, model: "m1", wake_mode: "working" },
      },
    }));
    writeFileSync(join(dir, "board.jsonl"), `${JSON.stringify({ seq: 1, agent: "coordinator", text: "hi", time: "2026-12-10 10:00:00", kind: "brief" })}\n`);
    await waitFor(() => seen.some((titles) => titles.includes("LateInit")), 5000, "pre-existing bare conv attaches on init");
    // A later write still reaches the subscriber: the attach is live, not a one-shot scan hit.
    writeFileSync(join(dir, "board.jsonl"), `${JSON.stringify({ seq: 1, agent: "coordinator", text: "hi2", time: "2026-12-10 10:00:00", kind: "brief" })}\n${JSON.stringify({ seq: 2, agent: "worker", text: "done", time: "2026-12-10 10:01:00", kind: "report" })}\n`);
    const before = seen.length;
    await waitFor(() => seen.length > before, 5000, "post-attach board write emits");
  } finally {
    stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test("gate sum_counts lanes match the exact integer reference on precision, overflow and tail edges", async () => {
  const { mkdtempSync, readFileSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const gate = readFileSync(join(import.meta.dir, "..", "scripts", "check.sh"), "utf8");
  const start = gate.indexOf("sum_counts() {");
  const end = gate.indexOf("\n}\n", start);
  expect(start, "sum_counts() block start").toBeGreaterThanOrEqual(0);
  expect(end, "sum_counts() block end").toBeGreaterThan(start);
  const dir = mkdtempSync(join(tmpdir(), "sum-lanes-"));
  try {
    const helpers = join(dir, "helpers.sh");
    writeFileSync(helpers, gate.slice(start, end + 2) + "\n");
    // Exact reference: blank lines skipped; any non-digit line or a line
    // over 18 digits is "overflow"; the shipped pre-add guard refuses once
    // the running sum already passes INT64_MAX, and a wrapped (negative)
    // sum after an add refuses too; a final line with no newline counts.
    const refSum = (lines: readonly string[]): string => {
      let s = 0n;
      for (const n of lines) {
        if (n === "") continue;
        if (/[^0-9]/.test(n) || n.length > 18) return "overflow";
        if (s > 9223372036854775807n || s < -9223372036854775807n) return "overflow";
        s += BigInt(n);
        // bash int64 wraps past INT64_MAX to negative; the shipped
        // post-add check refuses that wrap (ten 18-digit counts).
        if (s > 9223372036854775807n) s -= 18446744073709551616n;
        if (s < 0n) return "overflow";
      }
      return s.toString();
    };
    const label = (lines: readonly string[]) => lines.map((l) => JSON.stringify(l)).join(" | ");
    const cases: readonly string[][] = [
      ["9007199254740993", "9007199254740993"],
      ["9007199254740993"],
      ["010", "08"],
      ["007"],
      ["41"],
      [""],
      ["", "5", ""],
      ["1000000000000000000"],
      ["99999999999999999999999"],
      ["999999999999999999", "999999999999999999", "999999999999999999", "999999999999999999", "999999999999999999",
        "999999999999999999", "999999999999999999", "999999999999999999", "999999999999999999", "999999999999999999"],
      ["x"],
      ["-1"],
      ["1.5"],
      ["1", "x", "2"],
      ["0", "0", "0"],
    ];
    const body = cases.map((ls, i) => {
      const input = ls.join("\n") + (i === 4 ? "" : "\n");
      return `{ printf '%b' ${JSON.stringify(input)} | sum_counts; echo; }`;
    }).join("\n");
    const proc = Bun.spawn(["bash", "-c", `. "${helpers}"\n${body}`], { stdout: "pipe", stderr: "pipe" });
    const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    expect(code, err).toBe(0);
    const got = out.trim().split("\n");
    expect(got.length).toBe(cases.length);
    let checked = 0;
    for (let i = 0; i < cases.length; i++) {
      expect(got[i], label(cases[i]!)).toBe(refSum(cases[i]!));
      checked++;
    }
    expect(checked).toBe(cases.length);
    // Sentinels the reference must not drift on: the awk-double trap
    // (9007199254740993 + itself is exact odd*2, never ...984) and the
    // 19-digit refusal named outright.
    expect(refSum(["9007199254740993", "9007199254740993"])).toBe("18014398509481986");
    expect(refSum(["1000000000000000000"])).toBe("overflow");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
