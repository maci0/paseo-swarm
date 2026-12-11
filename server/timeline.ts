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
  for (const e of tail.entries) if (!saneSeq(e.seqStart) || !saneSeq(e.seqEnd) || e.seqEnd < e.seqStart) return null;
  // A page must be in seq order (seqStart strictly increasing): the splice below
  // binary-searches held by seqStart and appends tail whole, so an out-of-order or
  // duplicate interior (e.g. held [5,1] + tail [6]) was persisted as board identity
  // and shifted every later post number / broke the next cut. Refuse (null) like a gap.
  // Ranges may overlap (a grown entry re-read whole): only seqStart order is load-bearing.
  const ordered = (entries: readonly Entry[]): boolean => {
    for (let i = 1; i < entries.length; i++) {
      if (entries[i]!.seqStart <= entries[i - 1]!.seqStart) return false;
    }
    return true;
  };
  if (!ordered(tail.entries)) return null;
  if (!tail.hasOlder) return [...tail.entries];
  for (const e of held?.entries ?? []) if (!saneSeq(e.seqStart) || !saneSeq(e.seqEnd) || e.seqEnd < e.seqStart) return null;
  if (held && !ordered(held.entries)) return null;
  const first = tail.entries[0]?.seqStart;
  if (!held || held.epoch !== tail.epoch || first === undefined) return null;
  const end = held.entries.at(-1)?.seqEnd;
  if (end === undefined || end < first - 1) return null;
  // The tail re-reads its first entry whole, so held entries from that point on are replaced.
  // Held is in seq order; find the cut once instead of filtering (and copying) the whole history.
  // Fast paths: tail starts at/before the held start (whole suffix replaced) or at the held end
  // (pure append) skip the binary search; neither copies beyond the result itself.
  if (first <= (held.entries[0]?.seqStart ?? Number.POSITIVE_INFINITY)) {
    return [...tail.entries];
  }
  // Pure append (tail starts past the held end): the binary-search cut is the whole
  // history, so slice+concat copies it once more than needed. Spread is identical.
  if (end < first) return [...held.entries, ...tail.entries];
  let lo = 0;
  let hi = held.entries.length;
  while (lo < hi) {
    // lo + (hi-lo)/2, not (lo+hi)>>1: >> truncates to int32, negative once lo+hi passes 2^31.
    const mid = lo + Math.floor((hi - lo) / 2);
    if ((held.entries[mid]?.seqStart ?? Number.POSITIVE_INFINITY) < first) lo = mid + 1;
    else hi = mid;
  }
  // Native slice/concat for the kept prefix and tail: same elements, same order,
  // one allocation each instead of two element-copy loops.
  return held.entries.slice(0, lo).concat(tail.entries);
}
