import { expect, mock, test } from "bun:test";
import { type Entry, mergeTail } from "../server/timeline";

const e = (seqStart: number, seqEnd = seqStart, item: unknown = seqStart): Entry => ({ item, seqStart, seqEnd });
const page = (entries: Entry[], hasOlder = true, epoch = "a") => ({ epoch, hasOlder, startCursor: null, entries });

test("mergeTail: a tail with no older entries is the whole timeline", () => {
  expect(mergeTail(undefined, page([e(1), e(2)], false))?.map((x) => x.seqStart)).toEqual([1, 2]);
});

test("mergeTail: overlapping tail replaces held entries from its start and keeps older ones", () => {
  const held = { epoch: "a", entries: [e(1), e(2), e(3, 4, "old")] };
  const out = mergeTail(held, page([e(3, 5, "grown"), e(6)]));
  expect(out?.map((x) => [x.seqStart, x.item])).toEqual([[1, 1], [2, 2], [3, "grown"], [6, 6]]);
});

test("mergeTail: a tail that starts right after the held end joins without a gap", () => {
  expect(mergeTail({ epoch: "a", entries: [e(1), e(2, 4)] }, page([e(5)]))?.length).toBe(3);
});

/** The binary-search splice must match the naive filter-and-append reference on every
 * cut: a wrong mid or off-by-one keeps a stale held row or drops a held one silently,
 * and post numbers shift. Fixed seed, so reruns are identical; the counter keeps the
 * comparison from going vacuous if generation ever yields no overlapping cases. */
test("mergeTail: binary-search cut matches the filter reference on generated histories", () => {
  const naive = (held: Entry[], tail: Entry[]): number[] | null => {
    const first = tail[0]?.seqStart;
    const end = held.at(-1)?.seqEnd;
    if (first === undefined || end === undefined || end < first - 1) return null;
    return [...held.filter((x) => x.seqStart < first), ...tail].map((x) => x.seqStart);
  };
  let seed = 0x5eed;
  // Divide by 2^31, not 2^31-1: seed == 0x7fffffff would scale to exactly 1
  // and floor(rnd()*10) would mint an 11th held entry outside the named
  // 0..9 domain. The pinned branch counts below are unchanged by the rescale.
  const rnd = () => {
    seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
    return seed / 0x80000000;
  };
  let compared = 0;
  let overlaps = 0;
  let binaryCuts = 0;
  let wholeReplaces = 0;
  let gapNulls = 0;
  let pureAppends = 0;
  for (let iter = 0; iter < 400; iter++) {
    const n = Math.floor(rnd() * 10);
    const heldEntries = Array.from({ length: n }, (_, i) => e(i + 1, i + 1 + Math.floor(rnd() * 3)));
    const m = Math.floor(rnd() * 5);
    const tailStart = 1 + Math.floor(rnd() * 9);
    const tailEntries = Array.from({ length: m }, (_, i) => e(tailStart + i));
    const expected = naive(heldEntries, tailEntries);
    const got = mergeTail({ epoch: "a", entries: heldEntries }, page(tailEntries));
    expect(got === null ? null : got.map((x) => x.seqStart)).toEqual(expected);
    // Full-entry compare, not starts only: the splice decides board identity
    // by seqEnd (gap check, grown-entry replace), so a cut that kept starts
    // but corrupted seqEnd/item — or swapped the grown tail row for the held
    // one at the same start — passed while every later post number shifted.
    // seqEnd is derived here (held rows carry pseudo-random ends, tail rows
    // end=start), items are the held/tail items named by seqStart.
    if (expected !== null) {
      const tailByStart = new Map(tailEntries.map((t) => [t.seqStart, t]));
      const heldByStart = new Map(heldEntries.map((h) => [h.seqStart, h]));
      const wantEntries = expected.map((s) => tailByStart.get(s) ?? heldByStart.get(s)!);
      expect(got!.map((x) => [x.seqStart, x.seqEnd, x.item])).toEqual(
        wantEntries.map((x) => [x.seqStart, x.seqEnd, x.item]),
      );
    }
    compared++;
    if (expected !== null && heldEntries.some((x) => x.seqStart >= tailStart)) overlaps++;
    // Branch counters: the cut proof is vacuous if generation never reaches the
    // binary search (a mid-cut replacing a suffix), the whole-replace fast path,
    // a pure append, or a gap refusal. Counts pinned below from the fixed seed.
    if (expected === null && heldEntries.length > 0 && tailEntries.length > 0) gapNulls++;
    else if (expected !== null && heldEntries.length > 0 && tailStart <= heldEntries[0]!.seqStart) wholeReplaces++;
    else if (expected !== null && heldEntries.length > 0) {
      if (heldEntries.every((x) => x.seqStart < tailStart)) pureAppends++; else binaryCuts++;
    }
  }
  expect(compared).toBe(400);
  // Exact counts for the fixed seed: loose floors (overlaps >50 of 164, binary
  // >50 of 122, whole/appends >10 of 42/51, gaps >20 of 75) passed a generator
  // change that shrank the compared set by two-thirds while still reaching
  // every branch. Exact pins fail on any drift, as in overview.test.ts.
  expect(overlaps).toBe(164);
  expect(binaryCuts).toBe(122);
  expect(wholeReplaces).toBe(42);
  expect(pureAppends).toBe(51);
  expect(gapNulls).toBe(75);
});

test("mergeTail: gaps, new epochs, empty history and empty tails ask for a backfill", () => {
  expect(mergeTail({ epoch: "a", entries: [e(1), e(2)] }, page([e(9)]))).toBeNull();
  expect(mergeTail({ epoch: "a", entries: [e(1)] }, page([e(2)], true, "b"))).toBeNull();
  expect(mergeTail({ epoch: "a", entries: [] }, page([e(2)]))).toBeNull();
  expect(mergeTail(undefined, page([e(2)]))).toBeNull();
  expect(mergeTail({ epoch: "a", entries: [e(1)] }, page([]))).toBeNull();
});

test("stepDelay: a tiny positive speed overflows the gap to Infinity and clamps to the max, not the min", async () => {
  const { stepDelay } = await import("../shared/replay");
  // 4000ms / 1e-320 overflows to Infinity: a huge real gap at a slow speed, so MAX_STEP_MS.
  // The old Number.isFinite(gap) gate read Infinity as a bad input and stepped at MIN (50ms).
  expect(stepDelay("2026-01-01T00:00:00Z", "2026-01-01T00:00:04Z", 1e-320)).toBe(10_000);
  expect(stepDelay("2026-01-01T00:00:00Z", "2026-01-01T00:00:04Z", 5e-324)).toBe(10_000);
  // Unparseable times (NaN gap) still step at the minimum, as do non-positive speeds.
  expect(stepDelay(undefined, "garbage", 1)).toBe(50);
  expect(stepDelay("2026-01-01T00:00:00Z", "2026-01-01T00:00:04Z", 0)).toBe(50);
});

// Overflow/edge exactness for the replay clock (shared/replay stepDelay, consumed by the
// Graph replay timer): every clamp lane must hold exactly, including a zero gap, a
// backwards gap (negative clamps to MIN), gaps at and past MAX, and non-finite speeds.
// A clamp-order swap fails here.
test("stepDelay: clamp bounds and overflow are exact at every edge", async () => {
  const { stepDelay } = await import("../shared/replay");
  const t0 = "2026-01-01T00:00:00Z";
  const t = (ms: number) => new Date(Date.parse(t0) + ms).toISOString();
  expect(stepDelay(t0, t(0), 1)).toBe(50);
  expect(stepDelay(t0, t(-5000), 1)).toBe(50);
  expect(stepDelay(t0, t(49), 1)).toBe(50);
  expect(stepDelay(t0, t(50), 1)).toBe(50);
  expect(stepDelay(t0, t(51), 1)).toBe(51);
  expect(stepDelay(t0, t(10000), 1)).toBe(10000);
  expect(stepDelay(t0, t(10001), 1)).toBe(10000);
  expect(stepDelay(t0, t(4000), 2)).toBe(2000);
  expect(stepDelay(t0, t(4000), 0.5)).toBe(8000);
  expect(stepDelay(t0, t(4000), Number.NaN)).toBe(50);
  expect(stepDelay(t0, t(4000), Number.POSITIVE_INFINITY)).toBe(50);
  expect(stepDelay(t0, t(4000), -1)).toBe(50);
  expect(stepDelay(undefined, t0, 1)).toBe(50);
  expect(stepDelay(t0, undefined, 1)).toBe(50);
  expect(stepDelay("garbage", t0, 1)).toBe(50);
});

// Concurrency: a send whose postMessage reenters (a newer commit's send, or a
// reload READY) must not let the outer post mark its own older value sent over
// the inner newer mark. The epoch guard alone left the no-READY inner case:
// outer DATA_UPDATE(v2) -> inner commit posts v3 and marks sent=v3 -> outer
// resumes and overwrote sent=v2, so the next v3 commit deduped against v2 and
// never re-posted: the live frame sat on v2 forever. Same for THEME. Pin the
// captured-before-mark identity guard at both slots. React is stubbed with
// captured effects and per-hook slots (module loaded via a cache-buster import).
test("narrator send/sendTheme: a reentrant newer send is not overwritten by the outer stale mark", async () => {
  const effects: (() => void)[] = [];
  const layouts: (() => void)[] = [];
  const slots: unknown[] = [];
  let slot = 0;
  // Superset stub: real react exports every hook other client modules import
  // (art/graph need useState &c. when this file runs before them in one process,
  // and the export list is bound on first import). Missing names must be inert
  // stubs, never absent, or a later real-module import dies on the named export.
  const noopHook = () => undefined;
  mock.module("react", () => ({
    // Identity memo plus a self `.type`: in a shared (non-isolate) process this
    // stub may bind client/art first for every later file, and a bare identity
    // leaves Sprite without the `.type` body the art/seen Sprite tests unwrap
    // (real memo returns {type: fn}). The self-ref keeps this file's direct
    // function calls working while presenting the real memo shape downstream.
    memo: (fn: unknown) => (typeof fn === "function" ? Object.assign(fn, { type: fn }) : fn),
    createContext: () => ({ Provider: () => null, Consumer: () => null }),
    useContext: () => null,
    useState: (v: unknown) => [typeof v === "function" ? (v as () => unknown)() : v, () => {}],
    useReducer: (_r: unknown, v: unknown) => [v, () => {}],
    useSyncExternalStore: () => undefined,
    useId: () => ":r0:",
    useTransition: () => [false, (fn: () => void) => fn()],
    useDeferredValue: (v: unknown) => v,
    useImperativeHandle: noopHook,
    useDebugValue: noopHook,
    startTransition: (fn: () => void) => fn(),
    lazy: () => () => null,
    forwardRef: (fn: unknown) => fn,
    Fragment: Symbol.for("react.fragment"),
    StrictMode: Symbol.for("react.strict_mode"),
    Suspense: Symbol.for("react.suspense"),
    useRef: (init: unknown) => {
      const i = slot++;
      if (slots[i] === undefined) slots[i] = { current: init };
      return slots[i];
    },
    useMemo: (fn: () => unknown, deps: unknown[]) => {
      const i = slot++;
      const cur = slots[i] as { deps: unknown[]; val: unknown } | undefined;
      if (cur && cur.deps.length === deps.length && cur.deps.every((d, j) => Object.is(d, deps[j]))) return cur.val;
      const v = fn();
      slots[i] = { deps: [...deps], val: v };
      return v;
    },
    useCallback: (fn: unknown) => fn,
    useEffect: (fn: () => void) => { effects.push(fn); },
    useLayoutEffect: (fn: () => void) => { layouts.push(fn); },
  }));
  mock.module("react/jsx-runtime", () => ({ jsx: (t: unknown, p: unknown) => ({ type: t, props: p }), jsxs: (t: unknown, p: unknown) => ({ type: t, props: p }), Fragment: Symbol.for("react.fragment") }));
  // Superset stub for the same reason: art/graph import the full react-native
  // surface, and a Platform-only mock bound first in a shared process starves them.
  mock.module("react-native", () => ({
    AccessibilityInfo: { isReduceMotionEnabled: async () => false, addEventListener: () => ({ remove() {} }) },
    Animated: { Value: class {}, View: () => null, loop: () => ({ start() {}, stop() {} }), timing: () => ({}) },
    Easing: { linear: (v: unknown) => v },
    Image: () => null,
    Keyboard: { addListener: () => ({ remove() {} }) },
    Linking: { openURL: async () => {} },
    Platform: { OS: "web", select: (o: Record<string, string>) => o.default ?? o.web },
    Pressable: () => null,
    Text: () => null,
    TextInput: () => null,
    View: () => null,
    ScrollView: () => null,
    FlatList: () => null,
    AppState: { currentState: "active", addEventListener: () => ({ remove() {} }) },
  }));
  let frameProps: { onMessage?: (m: unknown) => void; ref?: { current: unknown } } | null = null;
  const posted: { type: string; view?: { headline: string }; tokens?: Record<string, string> }[] = [];
  let duringPost: (() => void) | null = null;
  const handle = {
    postMessage(m: (typeof posted)[number]) {
      posted.push(structuredClone(m));
      const r = duringPost; duringPost = null; if (r) r();
    },
  };
  // Superset mock: other files may have registered a ScrollView-only mock for
  // this specifier in a shared process, and mock.module replaces the whole
  // module, so the exports this import needs must ride along.
  mock.module("@getpaseo/plugin/client/ui", () => ({
    FlatList: () => null,
    Markdown: () => null,
    ScrollView: () => null,
    HtmlFrame: (props: NonNullable<typeof frameProps> & { ref: { current: unknown } }) => { frameProps = props; if (props.ref) props.ref.current = handle; return null; },
  }));
  const { NarratorPage } = await import(`../client/narrator?race=${Date.now()}${Math.random()}`);
  const colors = { surface0: "s0", foreground: "fg", surface1: "s1", border: "b", accent: "a1", accentForeground: "af", surface2: "s2", foregroundMuted: "fm", statusDanger: "d" } as never;
  const ov = (headline: string) => ({ asOfSeq: 3, updatedAt: "", headline, goal: null, runningSummary: "", phase: null, attention: [], workstreams: [], threads: [], milestones: [], risks: [], feedbackAck: "", stale: false }) as never;
  const mk = (headline: string) => ({ narratorPage: "<p>hi</p>", overview: ov(headline), members: [], posts: [], controls: [], coordinator: "c" }) as never;
  const v1 = mk("v1"); const v2 = mk("v2"); const v3 = mk("v3");
  const render = (props: Record<string, unknown>) => {
    slot = 0;
    const el = (NarratorPage as (p: Record<string, unknown>) => { type: (p: never) => unknown; props: never } | null)(props);
    if (el && typeof el.type === "function") el.type(el.props);
  };
  const flush = () => { for (const fn of layouts.splice(0)) fn(); for (const fn of effects.splice(0)) fn(); };
  render({ colors, swarm: v1, onAction: () => {}, onFail: () => {} });
  flush();
  frameProps!.onMessage!({ type: "READY" });
  expect(posted.map((p) => p.type)).toEqual(["DATA_UPDATE", "THEME"]);
  // Outer commit v2 posts DATA_UPDATE; inside that post a v3 commit runs to completion.
  posted.length = 0;
  duringPost = () => { render({ colors, swarm: v3, onAction: () => {}, onFail: () => {} }); flush(); };
  render({ colors, swarm: v2, onAction: () => {}, onFail: () => {} });
  flush();
  const headlines = () => posted.filter((p) => p.type === "DATA_UPDATE").map((p) => p.view?.headline);
  expect(headlines()).toEqual(["v2", "v3"]);
  // A repeat v3 commit must dedupe (sent === v3), posting nothing, exactly once.
  posted.length = 0;
  render({ colors, swarm: v3, onAction: () => {}, onFail: () => {} });
  flush();
  expect(headlines()).toEqual([]);
  // Theme twin: outer sendTheme(a2) post reenters a commit that posts a3.
  const flushPost = (c: never) => { render({ colors: c, swarm: v3, onAction: () => {}, onFail: () => {} }); flush(); };
  const c2 = { ...(colors as object), accent: "a2" } as never;
  const c3 = { ...(colors as object), accent: "a3" } as never;
  posted.length = 0;
  duringPost = () => flushPost(c3);
  flushPost(c2);
  const primaries = () => posted.filter((p) => p.type === "THEME").map((p) => p.tokens?.["--primary"]);
  // The outer a2 post must not mark a2 sent over the newer a3.
  expect(primaries()).toEqual(["a2", "a3"]);
  posted.length = 0;
  flushPost(c3);
  expect(primaries()).toEqual([]);
  // A READY past the gap (a reloaded page lost its data) re-posts the live payload and theme.
  posted.length = 0;
  const realDescriptor = Object.getOwnPropertyDescriptor(globalThis, "performance")!;
  const later = performance.now() + 1000;
  Object.defineProperty(globalThis, "performance", { value: { now: () => later }, configurable: true });
  try {
    frameProps!.onMessage!({ type: "READY" });
  } finally {
    Object.defineProperty(globalThis, "performance", realDescriptor);
  }
  expect(headlines()).toEqual(["v3"]);
  expect(primaries()).toEqual(["a3"]);
  // And the re-posted values mark sent: a repeat commit still dedupes.
  posted.length = 0;
  flushPost(c3);
  expect(headlines()).toEqual([]);
  expect(primaries()).toEqual([]);
  // Error reasons clamp to 160 UTF-16 units without splitting a pair: 158 units + lone
  // high + a pair straddling the cut left the lone high trailing under a bare slice.
  const reasons: string[] = [];
  render({ colors, swarm: v3, onAction: () => {}, onFail: (r: string) => reasons.push(r) });
  flush();
  frameProps!.onMessage!({ type: "ERROR", message: "x".repeat(158) + "\ud800" + "\ud83d\ude00tail\nignored" });
  expect(reasons).toEqual(["x".repeat(158)]);
  frameProps!.onMessage!({ type: "ERROR", message: "x".repeat(159) + "\ud83d\ude00tail" });
  expect(reasons[1]?.length).toBe(159);
  expect(reasons[1]?.charCodeAt(158)).toBe(0x78);
});

// SIMD-review lane equivalence (auto-fix, test-only): dotEnd's long lane
// (client/markdown.ts, capture span > 32) is a second implementation of
// the heading/bullet regex terminator test, reached only past 32 chars.
// The pins in tests/markdown.test.ts and tests/assets.test.ts put every
// line terminator (CR, U+2028, U+2029) inside a short capture, so
// dropping the long lane's U+2029 indexOf check (or any one of its four)
// passed both files while a long line with that terminator parsed as a
// bullet/heading instead of degrading to a paragraph. Pin every
// terminator on both sides of the 32-char boundary, on heading and
// bullet captures, against the HEADING/BULLET regex reference kept whole
// here, plus the clean long captures that must still match.
test("parseMarkdown long-capture lanes reject every terminator like the regex reference", async () => {
  const { parseMarkdown } = await import("../client/markdown");
  // Hoisted: the reference ran per case below (3 terms x 5 prefixes x 7
  // lengths + 3 = 108 calls), recompiling both regexes on every line.
  const HEADING_RE = /^#{1,6}\s+(.*)$/;
  const BULLET_RE = /^(\s*)([-*•]|\d+[.)])\s+(.*)$/;
  const CRLF_RE = /\r\n/g;
  const referenceKinds = (text: string): string => {
    const lines = text.replace(CRLF_RE, "\n").split("\n");
    const kinds: string[] = [];
    let inPara = false;
    const flush = () => {
      if (inPara) kinds.push("para");
      inPara = false;
    };
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i] ?? "";
      if (line.trimStart().startsWith("```")) {
        flush();
        for (i++; i < lines.length && !(lines[i] ?? "").trimStart().startsWith("```"); i++) { /* skip body */ }
        kinds.push("code");
        continue;
      }
      const h = HEADING_RE.exec(line);
      const b = h ? null : BULLET_RE.exec(line);
      if (h) { flush(); kinds.push("heading"); }
      else if (b) { flush(); kinds.push("bullet"); }
      else if (line.trim()) inPara = true;
      else flush();
    }
    flush();
    return kinds.join(",");
  };
  const kindsOf = (text: string) => parseMarkdown(text).map((x) => x.kind).join(",");
  const terms = ["\r", " ", " "];
  const prefixes = ["- ", "# ", "1. ", "* ", "## "];
  let compared = 0;
  let longPara = 0;
  for (const term of terms) {
    for (const pre of prefixes) {
      for (const n of [31, 32, 33, 34, 40, 100]) {
        const s = pre + "a".repeat(n) + term + "b".repeat(5);
        // Reuse the verdict already compared: parseMarkdown is pure over
        // `s` (no cache/state in client/markdown.ts), so a second call
        // re-parsed this exact input for nothing.
        const gotKinds = kindsOf(s);
        expect(gotKinds).toBe(referenceKinds(s));
        compared++;
        if (n > 32 && gotKinds === "para") longPara++;
      }
      const clean = pre + "a".repeat(40);
      expect(kindsOf(clean)).toBe(referenceKinds(clean));
      compared++;
    }
  }
  for (const term of terms) {
    const s = "-" + term + "a".repeat(40);
    expect(kindsOf(s)).toBe(referenceKinds(s));
    compared++;
  }
  expect(compared).toBe(terms.length * prefixes.length * 7 + terms.length);
  expect(longPara).toBe(60);
});

// SIMD-review lane equivalence (auto-fix, test-only): the torn-retry
// backoff lanes in watchAgySwarm (server/agy-watch.ts) -- schedule the
// current tornRetryMs, then double it capped at TORN_RETRY_MAX_MS, on both
// the inspect-throw lane and the torn-members lane. The pin beside it in
// tests/replay.test.ts asserts only the first three delays [150, 300, 600],
// so a cap fault (2400 uncapped, or capped at 1200), a post-cap doubling
// (2000, 4000), or a schedule-after-double order swap at the far end
// passed it while a permanently torn writer was re-read off-cadence for
// the watcher's life. Drive both lanes past the cap against the
// independent doubling-with-cap reference.
test("agy-watch torn-retry lane doubles to the cap against the reference ladder", async () => {
  const { watchAgySwarm } = await import("../server/agy-watch");
  const { mkdirSync, writeFileSync } = await import("node:fs");
  const { join: jn } = await import("node:path");
  const { scratchRoot, sweepScratch, waitFor } = await import("./scratch");
  const reference = (n: number) => {
    const out: number[] = [];
    let cur = 150;
    for (let i = 0; i < n; i++) {
      out.push(cur);
      cur = Math.min(cur * 2, 2000);
    }
    return out;
  };
  // Both retry lanes share the one tornRetryMs ladder. The torn-members
  // lane is the reachable one (members.json present but unparseable, so
  // inspect yields exists:true with no swarm and the schedule below
  // re-arms). The inspect-throw lane needs inspectAgySwarm itself to
  // throw, which its contained readers do not do for ordinary bad files,
  // so no lane is fabricated here: the torn lane alone decides the
  // ladder, cap included.
  const runLane = async () => {
    const root = scratchRoot("torn-cap-");
    const conv = "44444444-4444-4444-8444-444444444444";
    const dir = jn(root, "antigravity-cli", "brain", conv, ".system_generated", "swarm");
    mkdirSync(dir, { recursive: true });
    writeFileSync(jn(dir, "members.json"), "{ torn");
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    const delays: unknown[] = [];
    globalThis.setTimeout = ((fn: unknown, delay?: unknown, ...args: unknown[]) => {
      delays.push(delay);
      return realSetTimeout(fn as never, 1, ...(args as never[]));
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((id?: unknown) => realClearTimeout(id as never)) as typeof clearTimeout;
    let stop: ReturnType<typeof watchAgySwarm> | undefined;
    try {
      stop = watchAgySwarm(`agy:antigravity-cli:${conv}`, () => {}, { root, debounceMs: 20 });
      // waitFor polls until at least 8 delays hit the five capped rungs;
      // the final compare needs the full eight-rung prefix. Counting
      // every poll re-scanned `delays` with a fresh filter array each
      // tick; a plain walk reads the same occurrences (a rung past the
      // cap repeats 2000, counted identically) with no array per poll.
      // The final sweep keeps its filter, now over the one shared rung
      // list instead of a second inline disjunction.
      const backoffRungs = [150, 300, 600, 1200, 2000, 2400, 4000];
      const isBackoff = (d: unknown): d is number => backoffRungs.includes(d as number);
      const cappedCount = () => {
        let n = 0;
        for (const d of delays) if (d === 150 || d === 300 || d === 600 || d === 1200 || d === 2000) n++;
        return n;
      };
      await waitFor(() => cappedCount() >= 8, 6000, "torn-retry cap");
      const backoff = delays.filter(isBackoff);
      expect(backoff.slice(0, 8), `torn delays=${JSON.stringify(delays)}`).toEqual(reference(8));
    } finally {
      globalThis.setTimeout = realSetTimeout;
      globalThis.clearTimeout = realClearTimeout;
      stop?.();
      sweepScratch();
    }
  };
  await runLane();
});

// SIMD-review lane equivalence (auto-fix, test-only): exchangeEqual's fast
// lane (server/agy-watch.ts) counts own enumerable keys by for..in capped at
// 6, keeping the count on Object.keys' own-keys set via hasOwnProperty --
// inherited enumerable keys must not count. The replay.test.ts pins use
// plain objects, so dropping the hasOwnProperty probe (for..in counting
// inherited keys too) or loosening the cap passed them while an object with
// inherited extras read as changed (or, past the cap, fell through wrong).
// Pin every lane against the Object.keys + Object.is scalar reference kept
// whole here: inherited-only extras are equal, an own extra beside inherited
// keys is changed, and a field shadowed by a different inherited value still
// reads its own value.
test("agy-watch exchangeEqual ignores inherited keys on every fast-lane lane", async () => {
  const { exchangeEqual } = await import("../server/agy-watch");
  const reference = (a: Record<string, unknown> | null, b: Record<string, unknown> | null): boolean => {
    if (a === b) return true;
    if (a === null || b === null) return false;
    const ka = Object.keys(a);
    if (ka.length !== Object.keys(b).length) return false;
    return ka.every((k) => Object.is(a[k], b[k]));
  };
  const base = { text: "t", at: 1, reply: null, error: null, working: false };
  const withProto = (proto: Record<string, unknown>, own: Record<string, unknown>) =>
    Object.assign(Object.create(proto), own) as never;
  const cases: [string, unknown, unknown][] = [
    ["inherited-only extra, other plain", withProto({ inheritedExtra: 1 }, { ...base }), { ...base }],
    ["plain vs inherited-only extra", { ...base }, withProto({ inheritedExtra: 1 }, { ...base })],
    ["both inherited-only, different protos", withProto({ a: 1 }, { ...base }), withProto({ b: 2, c: 3 }, { ...base })],
    ["own extra beside inherited keys", withProto({ inheritedExtra: 1 }, { ...base, extraOwn: 1 }), { ...base }],
    ["inherited extra beside own extra", { ...base }, withProto({ inheritedExtra: 1 }, { ...base, extraOwn: 1 })],
    ["own field shadows inherited", withProto({ text: "proto", at: 999 }, { ...base }), { ...base }],
    ["inherited field differs, own equal", withProto({ reply: "proto" }, { ...base }), withProto({ reply: "other" }, { ...base })],
    ["missing own field, inherited fills", withProto({ reply: null }, { text: "t", at: 1, error: null, working: false }), { ...base }],
    ["own extra past the count cap", withProto({ inheritedExtra: 1 }, { ...base, e1: 1, e2: 2 }), { ...base, e1: 1 }],
    ["six own keys with inherited beside", withProto({ inheritedExtra: 1 }, { ...base, e1: 1 }), { ...base, e1: 1 }],
  ];
  let compared = 0;
  for (const [label, a, b] of cases) {
    expect(exchangeEqual(a as never, b as never), label).toBe(
      reference(a as Record<string, unknown>, b as Record<string, unknown>),
    );
    expect(exchangeEqual(b as never, a as never), `${label} symmetric`).toBe(
      reference(b as Record<string, unknown>, a as Record<string, unknown>),
    );
    compared += 2;
  }
  expect(compared).toBe(20);
  // Named lanes outright (not only via the reference): inherited-only reads
  // equal in both directions; an own extra reads changed even when inherited
  // keys would push a naive for..in count past the cap.
  expect(exchangeEqual(withProto({ inheritedExtra: 1 }, { ...base }), { ...base })).toBe(true);
  expect(exchangeEqual(withProto({ inheritedExtra: 1 }, { ...base, extraOwn: 1 }), { ...base })).toBe(false);
});

// SIMD-review lane equivalence (auto-fix, test-only): debounceDelay
// (server/agy-watch.ts) maps the caller debounceMs to the value the
// debounce path hands timerDelay: safe non-negative integers pass
// through, everything else takes the 50 ms default. schedule() then
// bounds a first debounce wait at DEBOUNCE_MAX_MS (300) and timerDelay
// floors/clamps it, so the observable armed lanes are the reference
// below (the +0 normalisation and MAX_TIMER_MS cap inside
// debounceDelay are masked by timerDelay and the 300 bound -- dropping
// either arms the same delay, verified by planted fault -- so this pin
// does not claim them). The existing pins arm only well-formed delays
// (20/5/0 ms) on other paths, so dropping the safe-integer gate passed
// them while a fractional config armed 0 and an unsafe/huge config
// armed the 300 bound instead of the 50 ms default. The debounce wait
// is armed only from an fs-event schedule(), so drive one pool hit per
// case and pin the delay it hands setTimeout (Object.is, sign of zero
// included) against the reference kept whole here. A torn
// members.json keeps the initial refresh on the explicit torn-retry
// ladder, which never arms the debounce lane, so it cannot mask the hit.
test("agy-watch debounceDelay lanes arm the reference delay on every lane", async () => {
  const { watchAgySwarm } = await import("../server/agy-watch");
  const { mkdirSync, writeFileSync, rmSync } = await import("node:fs");
  const { join: jn } = await import("node:path");
  const { randomUUID } = await import("node:crypto");
  const { MAX_TIMER_MS } = await import("../server/timers");
  const { waitFor } = await import("./scratch");
  const reference = (v: number | undefined): number => {
    const delay = v !== undefined && Number.isSafeInteger(v) && v >= 0 ? Math.min(v + 0, MAX_TIMER_MS) : 50;
    return Math.min(delay, 300);
  };
  const conv = "11111111-1111-4111-8111-111111111111";
  const root = jn(import.meta.dir, "..", ".scratch", `deb-lanes-${randomUUID()}`);
  const dir = jn(root, "antigravity-cli", "brain", conv, ".system_generated", "swarm");
  mkdirSync(dir, { recursive: true });
  // A readable roster with nobody working: a torn one would arm its own retry timers, 300 ms among them.
  writeFileSync(jn(dir, "members.json"), JSON.stringify({ members: { lead: { role: "coordinator", conversation_id: conv, wake_mode: "anything" } } }));
  writeFileSync(jn(dir, "board.jsonl"), "");
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const realSleep = (ms: number) => new Promise<void>((r) => realSetTimeout(r, ms));
  const delays: unknown[] = [];
  globalThis.setTimeout = ((fn: unknown, delay?: unknown, ...args: unknown[]) => {
    delays.push(delay);
    return realSetTimeout(fn as never, 1, ...(args as never[]));
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((id?: unknown) => realClearTimeout(id as never)) as typeof clearTimeout;
  const cases: [string, number | undefined][] = [
    ["negative zero", -0],
    ["zero", 0],
    ["plain", 7],
    ["fractional", 0.9],
    ["negative", -1],
    ["NaN", Number.NaN],
    ["infinite", Number.POSITIVE_INFINITY],
    ["unsafe integer", 2 ** 53],
    ["at cap", MAX_TIMER_MS],
    ["past cap", MAX_TIMER_MS + 1],
    ["huge safe integer", 1e15],
    ["absent", undefined],
  ];
  // The 300 ms cap counts from the first event of a burst, so a capped wait is a little under it.
  const armed = (d: unknown, want: number) => (want === 300 ? typeof d === "number" && d > 250 && d <= 300 : Object.is(d, want));
  let compared = 0;
  let stop: ReturnType<typeof watchAgySwarm> | undefined;
  try {
    const touch = (n: number) => writeFileSync(jn(dir, "board.jsonl"), `x${n}\n`);
    for (let ci = 0; ci < cases.length; ci++) {
      const [label, v] = cases[ci]!;
      const want = reference(v);
      delays.length = 0;
      stop?.();
      stop = undefined;
      await realSleep(30);
      delays.length = 0;
      stop = watchAgySwarm(`agy:antigravity-cli:${conv}`, () => {}, { root, debounceMs: v });
      delays.length = 0;
      touch(ci);
      await waitFor(
        () => delays.length > 0,
        3000,
        `debounce armed for ${label}`,
        2,
      );
      expect(delays.filter((d) => !armed(d, want)), label).toEqual([]);
      compared++;
      // Named lanes outright (not only via the reference): -0 arms +0,
      // never signed zero, and flags the downstream timerDelay lane if
      // that normalisation ever moves.
      if (label === "negative zero") {
        expect(delays.some((d) => Object.is(d, -0)), label).toBe(false);
        expect(delays.some((d) => Object.is(d, 0)), label).toBe(true);
      }
    }
    expect(compared).toBe(cases.length);
  } finally {
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
    stop?.();
    rmSync(root, { recursive: true, force: true });
  }
});
