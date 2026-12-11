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

test("mergeTail: gaps, new epochs, empty history and empty tails ask for a backfill", () => {
  expect(mergeTail({ epoch: "a", entries: [e(1), e(2)] }, page([e(9)]))).toBeNull();
  expect(mergeTail({ epoch: "a", entries: [e(1)] }, page([e(2)], true, "b"))).toBeNull();
  expect(mergeTail({ epoch: "a", entries: [] }, page([e(2)]))).toBeNull();
  expect(mergeTail(undefined, page([e(2)]))).toBeNull();
  expect(mergeTail({ epoch: "a", entries: [e(1)] }, page([]))).toBeNull();
});
