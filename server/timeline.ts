// Keeps an agent's whole timeline across reads by re-reading only the tail, so board post numbers
// stay stable while a busy root pushes old entries out of any fixed-size window.

interface Cursor {
  readonly epoch: string;
  readonly seq: number;
}

export interface Entry {
  readonly item: unknown;
  readonly timestamp?: string | undefined;
  readonly turnId?: string | undefined;
  readonly turnMetrics?: unknown[] | undefined;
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

/** Seqs are post identities, so only safe non-negative integers can be compared and stored. */
const saneSeq = (v: number | undefined): v is number => v !== undefined && Number.isSafeInteger(v) && v >= 0;
/** -0 to 0: JSON writes both as 0, but Object.is tells them apart. */
const normZero = (v: number): number => v + 0;

/** Copies of the entries with -0 seqs as 0, or null when a seq is unsafe, an entry ends before it starts, or starts do not strictly increase. */
function checkedEntries<X extends Entry>(list: readonly X[]): X[] | null {
  let prevStart = -1;
  const out: X[] = [];
  for (const e of list) {
    if (!saneSeq(e.seqStart) || !saneSeq(e.seqEnd) || e.seqEnd < e.seqStart || e.seqStart <= prevStart) return null;
    prevStart = e.seqStart;
    out.push({ ...e, seqStart: normZero(e.seqStart), seqEnd: normZero(e.seqEnd) });
  }
  return out;
}

/**
 * Splices a fresh tail page onto the held history. Returns null when the two cannot be joined
 * (new epoch, a gap between the held end and the tail start, or bad seqs in either) and the caller
 * must backfill. The result shares no entry object with `held` or `tail`, only their `item`s, so a
 * page buffer reused by the daemon client cannot change held seqs. Entry ranges may overlap: an
 * entry that grew is read again whole.
 */
export function mergeTail<E extends Entry>(held: Held<E> | undefined, tail: Page<E>): E[] | null {
  const tailEntries = checkedEntries(tail.entries);
  if (tailEntries === null || !tail.hasOlder) return tailEntries;
  const first = tailEntries[0]?.seqStart;
  if (!held || held.epoch !== tail.epoch || first === undefined) return null;
  const heldEntries = checkedEntries(held.entries);
  const end = heldEntries?.at(-1)?.seqEnd;
  if (!heldEntries || end === undefined || end < first - 1) return null;
  // The tail re-reads its first entry whole, so held entries from that point on are replaced.
  return [...heldEntries.filter((e) => e.seqStart < first), ...tailEntries];
}
