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

/** A seq is a board identity: only a safe non-negative integer can key/compare/sort without lying (2^53+1 rounds back). */
const saneSeq = (v: number | undefined): v is number => v !== undefined && Number.isSafeInteger(v) && v >= 0;
/** Normalises a `-0` seq (JSON `-0` parses to it) to `0`, as countOf/seen do for cursors:
 * persisted, `-0` round-trips through JSON.stringify as `0` and flips Object.is snapshots. */
const normZero = (v: number): number => v + 0;

/**
 * One pass over `list`: validate every seq (safe, non-negative, seqEnd >= seqStart,
 * strictly increasing seqStart) AND normalise any `-0` seqs, returning the entries to
 * splice, or null on the first bad seq. Merging the two walks that validation and
 * `normEntries` used to make (norm map + validate loop per list) into one pass walks
 * the held history (up to TIMELINE_MAX entries) once per fetch instead of twice,
 * without changing any verdict: the increasing-start check reads the normalised
 * start, and `-0 + 0` is `0`, so the comparisons are identical, and a `-0` entry
 * is copied only when one is present. No speed-up figure is claimed for the
 * single pass (none was recorded beside an interleaved base); what is pinned
 * is that the merged verdict matches the two-walk form (tests/timeline.test.ts).
 */
function checkedEntries<X extends Entry>(list: readonly X[], copy: boolean): X[] | null {
  let prevStart = -1;
  let out: X[] | null = null;
  for (let i = 0; i < list.length; i++) {
    const e = list[i]!;
    if (!saneSeq(e.seqStart) || !saneSeq(e.seqEnd) || e.seqEnd < e.seqStart) return null;
    const start = normZero(e.seqStart);
    if (start <= prevStart) return null;
    prevStart = start;
    // Hoisted verbatim: the -0 test ran twice per entry once the copy started
    // (once to open it, once to pick the normalised copy); one local serves both.
    // Gated on ===0: -0 is the only ===0 value Object.is treats as -0 ≠ 0, so
    // positions holding any other value (the common case) skip both Object.is
    // calls with the same verdict.
    const negEnd = e.seqEnd === 0 && Object.is(e.seqEnd, -0);
    const negZero = negEnd || (start === 0 && Object.is(e.seqStart, -0));
    if (out === null && negZero) {
      // One preallocated pass copies the prefix when persisted: the slice+map
      // form allocated a prefix array then read it to allocate the copies.
      // Same elements, same order; `copy=false` still reuses the entries.
      if (copy) {
        const prefix: X[] = new Array(i);
        for (let j = 0; j < i; j++) prefix[j] = { ...list[j]! };
        out = prefix;
      } else out = list.slice(0, i) as X[];
    }
    if (out !== null) out.push(negZero ? { ...e, seqStart: start, seqEnd: normZero(e.seqEnd) } : copy ? { ...e } : e);
  }
  // Copy when returning the list itself: mergeTail persists the result as the
  // held history, so handing back the caller's array would let a later caller
  // mutation (a reused page buffer) rewrite held entries under the next splice.
  // A mergeTail splice passes copy=false to validate (and normalise `-0`
  // copies) without copying: the caller copies only the kept prefix below,
  // so a whole-replace pays no held copies and a cut pays none for its
  // dropped suffix; the no-splice returns (whole page, wholesale replace)
  // copy because the result aliases the caller's page.
  // Entry objects copy too on every path that persists them: the fetch keeps
  // the daemon page's entry objects in the held history across awaits and
  // renders, so a producer mutating or reusing those objects' seq fields
  // would rewrite the held board identity under the next splice (cut/gap
  // verdicts) — shallow copies break that alias, `item` stays shared by
  // design (it is the page payload, never seq-keyed here), and `-0` entries
  // copy on every path because their seqs normalise.
  if (out !== null) return out;
  if (!copy) return list as X[];
  // Preallocated copy: one array, entries written by index, same shallow copies.
  const copies: X[] = new Array(list.length);
  for (let i = 0; i < list.length; i++) copies[i] = { ...list[i]! };
  return copies;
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
  // Cheap rejects first, exact: a splice with no/empty held history, a new
  // epoch, an empty tail, or a gap between held end and tail start returns
  // null below whether the entries validate or not (invalid also returns
  // null), so those cases skip the tail's validating copy (up to a 400-entry
  // page) and the held scan (up to TIMELINE_MAX entries). The gap test reads
  // the same first/last seqs the checks below read; saneSeq gates it so a
  // corrupt seq falls through to the validating null, never a guessed one,
  // and normZero keeps -0 comparisons identical.
  if (tail.hasOlder) {
    const heldList = held?.entries;
    if (!held || held.epoch !== tail.epoch || !heldList?.length || tail.entries.length === 0) return null;
    const rawFirst: number | undefined = tail.entries[0]?.seqStart;
    const rawEnd: number | undefined = heldList[heldList.length - 1]?.seqEnd;
    if (saneSeq(rawFirst) && saneSeq(rawEnd) && normZero(rawEnd) < normZero(rawFirst) - 1) return null;
  }
  const tailEntries = checkedEntries(tail.entries, true);
  if (tailEntries === null) return null;
  if (!tail.hasOlder) return tailEntries;
  // Held's interior seqs and order are validated the same way, in one pass,
  // but held entry objects are NOT copied yet: a whole-replace below discards
  // every held entry, and a cut discards its suffix, so copying on ingest
  // paid spreads for entries that never reach the persisted result. Only
  // the kept prefix copies at the returns, which keeps the ingest contract:
  // a producer mutating a held seq after the merge cannot rewrite the
  // persisted result's board identity. (`-0` entries already arrive
  // normalised copies from checkedEntries.)
  const heldEntries = checkedEntries(held?.entries ?? [], false);
  if (heldEntries === null) return null;
  // Hoisted: heldLen is read five times below (empty test, last/first entry,
  // binary-search bound); one local serves them all, verbatim. No speed-up is
  // claimed for the hoist (none was recorded beside an interleaved base).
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
  // history, so slice+concat copies it once more than needed. Same preallocated-copy +
  // concat form as the cut return below. No speed-up figure is claimed for it (none
  // was recorded beside an interleaved base); identity/order unchanged.
  // Held objects copy here (not on ingest): the result persists every one.
  if (end < first) {
    // One result array, one pass: the preallocated prefix + concat allocated
    // the prefix array, copied it into the result, then dropped it — two
    // array allocations and two element copies per splice refresh.
    const out: E[] = new Array<E>(heldLen + tailEntries.length);
    for (let i = 0; i < heldLen; i++) out[i] = { ...heldEntries[i]! };
    for (let i = 0; i < tailEntries.length; i++) out[heldLen + i] = tailEntries[i]!;
    return out;
  }
  let lo = 0;
  let hi = heldLen;
  while (lo < hi) {
    // lo + (hi-lo)/2, not (lo+hi)>>1: >> truncates to int32, negative once lo+hi passes 2^31.
    const mid = lo + Math.floor((hi - lo) / 2);
    if ((heldEntries[mid]?.seqStart ?? Number.POSITIVE_INFINITY) < first) lo = mid + 1;
    else hi = mid;
  }
  // Same preallocated-copy + concat form as the pure-append return above: one
  // array allocation for the kept prefix, copies written by index, then one
  // concat with the tail — instead of slice allocating a prefix array that
  // map then reads to allocate a second array of copies. Same elements, same
  // order, only the kept prefix's objects copy; the dropped suffix (from
  // `lo`) never reaches the persisted result. The splice verdicts are what
  // the generated-history test in tests/timeline.test.ts pins.
  const out: E[] = new Array<E>(lo + tailEntries.length);
  for (let i = 0; i < lo; i++) out[i] = { ...heldEntries[i]! };
  for (let i = 0; i < tailEntries.length; i++) out[lo + i] = tailEntries[i]!;
  return out;
}
