import { expect, test } from "bun:test";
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
  const rnd = () => {
    seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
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
