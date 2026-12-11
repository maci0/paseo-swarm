// Keeps an agent's whole timeline across reads by re-reading only the tail, so board post numbers
// stay stable while a busy root pushes old entries out of any fixed-size window.

export interface Cursor {
  readonly epoch: string;
  readonly seq: number;
}

export interface Entry {
  readonly item: unknown;
  readonly timestamp?: string;
  readonly turnId?: string;
  readonly seqStart: number;
  readonly seqEnd: number;
}

export interface Page<E extends Entry = Entry> {
  readonly epoch: string;
  readonly hasOlder: boolean;
  readonly startCursor: Cursor | null;
  readonly entries: readonly E[];
}

export interface Held<E extends Entry = Entry> {
  readonly epoch: string;
  readonly entries: readonly E[];
}

/** A seq is a board identity: only a safe non-negative integer can key/compare/sort without lying (2^53+1 rounds back). */
const saneSeq = (v: number | undefined): v is number => v !== undefined && Number.isSafeInteger(v) && v >= 0;
/** Normalises a `-0` seq (JSON `-0` parses to it) to `0`, as countOf/seen do for cursors:
 * persisted, `-0` round-trips through JSON.stringify as `0` and flips Object.is snapshots. */
const normZero = (v: number): number => v + 0;

/** Copy entries with `-0` seqs normalised to `0`: spreading the caller's objects would
 * persist a `-0` identity (JSON round-trips it to `0`, flipping Object.is snapshots). */
function normEntries<X extends Entry>(list: readonly X[]): X[] {
  return list.map((e) => (Object.is(e.seqStart, -0) || Object.is(e.seqEnd, -0) ? { ...e, seqStart: normZero(e.seqStart), seqEnd: normZero(e.seqEnd) } : e));
}

/**
 * Splices a fresh tail page onto the held history. Returns null when the two cannot be joined
 * (new epoch, or a gap between the held end and the tail start) and the caller must backfill.
 */
export function mergeTail<E extends Entry>(held: Held<E> | undefined, tail: Page<E>): E[] | null {
  // Validate every tail seq this result would persist (including the no-older shortcut's
  // copy) and, when splicing, every held seq a bad interior seqStart/seqEnd (fractional,
  // negative, NaN, unsafe) would be cached as board identity and break the next splice's
  // cut/gap logic. Refusing (null) routes the caller to backfill instead of splicing.
  // seqEnd < seqStart is incoherent (an entry cannot end before it starts): persisted, it would
  // fail the next splice's gap check (`end < first - 1`) and force a needless backfill forever.
  // One pass over the tail validates its seqs and its strictly-increasing order:
  // a page must be in seq order (seqStart strictly increasing), since the splice
  // below binary-searches held by seqStart and appends tail whole, so an
  // out-of-order or duplicate interior (e.g. held [5,1] + tail [6]) was persisted
  // as board identity and shifted every later post number / broke the next cut.
  // Refuse (null) like a gap. Ranges may overlap (a grown entry re-read whole):
  // only seqStart order is load-bearing.
  let prevTailStart = -1;
  const tailEntries = normEntries(tail.entries);
  for (const e of tailEntries) {
    if (!saneSeq(e.seqStart) || !saneSeq(e.seqEnd) || e.seqEnd < e.seqStart || e.seqStart <= prevTailStart) return null;
    prevTailStart = e.seqStart;
  }
  if (!tail.hasOlder) return tailEntries;
  // Held's interior seqs and order are validated the same way, in one pass.
  const heldEntries = normEntries(held?.entries ?? []);
  let prevHeldStart = -1;
  for (const e of heldEntries) {
    if (!saneSeq(e.seqStart) || !saneSeq(e.seqEnd) || e.seqEnd < e.seqStart || e.seqStart <= prevHeldStart) return null;
    prevHeldStart = e.seqStart;
  }
  // Hoisted: heldLen is read five times below (empty test, last/first entry,
  // binary-search bound); one local fetch serves them all, verbatim.
  const heldLen = heldEntries.length;
  const first = tailEntries[0]?.seqStart;
  if (!held || held.epoch !== tail.epoch || first === undefined || heldLen === 0) return null;
  const end = heldEntries[heldLen - 1]?.seqEnd;
  if (end === undefined || end < first - 1) return null;
  // The tail re-reads its first entry whole, so held entries from that point on are replaced.
  // Held is in seq order; find the cut once instead of filtering (and copying) the whole history.
  // Fast paths: tail starts at/before the held start (whole suffix replaced) or at the held end
  // (pure append) skip the binary search; neither copies beyond the result itself.
  if (first <= (heldEntries[0]?.seqStart ?? Number.POSITIVE_INFINITY)) {
    return tailEntries;
  }
  // Pure append (tail starts past the held end): the binary-search cut is the whole
  // history, so slice+concat copies it once more than needed. Spread is identical.
  if (end < first) return [...heldEntries, ...tailEntries];
  let lo = 0;
  let hi = heldLen;
  while (lo < hi) {
    // lo + (hi-lo)/2, not (lo+hi)>>1: >> truncates to int32, negative once lo+hi passes 2^31.
    const mid = lo + Math.floor((hi - lo) / 2);
    if ((heldEntries[mid]?.seqStart ?? Number.POSITIVE_INFINITY) < first) lo = mid + 1;
    else hi = mid;
  }
  // Native slice/concat for the kept prefix and tail: same elements, same order,
  // one allocation each instead of two element-copy loops.
  return heldEntries.slice(0, lo).concat(tailEntries);
}
