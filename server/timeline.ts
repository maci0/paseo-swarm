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

/**
 * Splices a fresh tail page onto the held history. Returns null when the two cannot be joined
 * (new epoch, or a gap between the held end and the tail start) and the caller must backfill.
 */
export function mergeTail<E extends Entry>(held: Held<E> | undefined, tail: Page<E>): E[] | null {
  if (!tail.hasOlder) return [...tail.entries];
  const first = tail.entries[0]?.seqStart;
  // A non-finite/unsafe seqStart makes comparisons below lie (2^53+1 rounds back) and would
  // splice across a gap; seqs are board identities, so only safe non-negative integers join.
  if (!held || held.epoch !== tail.epoch || first === undefined || !Number.isSafeInteger(first) || first < 0) return null;
  const end = held.entries.at(-1)?.seqEnd;
  if (end === undefined || !Number.isSafeInteger(end) || end < 0 || end < first - 1) return null;
  // The tail re-reads its first entry whole, so held entries from that point on are replaced.
  // Held is in seq order; find the cut once instead of filtering (and copying) the whole history.
  // Fast paths: tail starts at/before the held start (whole suffix replaced) or at the held end
  // (pure append) skip the binary search; neither copies beyond the result itself.
  if (first <= (held.entries[0]?.seqStart ?? Number.POSITIVE_INFINITY)) {
    return [...tail.entries];
  }
  let lo = 0;
  let hi = held.entries.length;
  while (lo < hi) {
    // lo + (hi-lo)/2, not (lo+hi)>>1: >> truncates to int32, negative once lo+hi passes 2^31.
    const mid = lo + Math.floor((hi - lo) / 2);
    if ((held.entries[mid]?.seqStart ?? Number.POSITIVE_INFINITY) < first) lo = mid + 1;
    else hi = mid;
  }
  const out: E[] = new Array(lo + tail.entries.length);
  for (let i = 0; i < lo; i++) out[i] = held.entries[i]!;
  for (let i = 0; i < tail.entries.length; i++) out[lo + i] = tail.entries[i]!;
  return out;
}
