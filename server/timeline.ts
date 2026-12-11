// Keeps an agent's whole timeline across polls by re-reading only the tail, so board post numbers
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
  if (!held || held.epoch !== tail.epoch || first === undefined) return null;
  const end = held.entries.at(-1)?.seqEnd;
  if (end === undefined || end < first - 1) return null;
  // The tail re-reads its first entry whole, so held entries from that point on are replaced.
  return [...held.entries.filter((e) => e.seqStart < first), ...tail.entries];
}
