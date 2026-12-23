// agy board channels, as its swarm_board sidecar (channels.mjs, mirroring the Go board package)
// reads them: control lines create, archive, subscribe and unsubscribe; "@#name" calls on every
// member whose channel set, as of that line, holds #name or "*", while #name exists and is not
// archived. Coordinators, narrators and monitors see every channel by default, others only main.
import { isRecord } from "../shared/swarm";
import { ASCII_NAME_CHAR } from "./native";

const MAIN = "main";
const ALL = "*";
const NAME_CHAR = /[\p{L}\p{Nd}_-]/u;

const RESERVED = new Set(["main", "all", "here"]);
const SEES_ALL_ROLES = new Set(["coordinator", "narrator", "monitor"]);
const ROLE_WORKER_NAME = /^(?:narrator|monitor)(?:-\d+)?$/;

export interface Line {
  readonly seq: number;
  readonly control: Control | null;
}

export interface Control {
  readonly op: string;
  readonly channel: string;
  readonly members: readonly string[];
  /** Member name to stored channel set before and after; null is the role default. */
  readonly prev: Readonly<Record<string, readonly string[] | null>>;
  readonly next: Readonly<Record<string, readonly string[] | null>>;
}

interface RosterChannels {
  readonly name: string;
  readonly role: string;
  /** members.json `channels`: a stored set, or null for the role default. */
  readonly stored: readonly string[] | null;
}

/** Own-entry read of a prev/next map: a plain-object map (hand-built, or a
 *  future caller that skips controlOf) answers inherited Object.prototype
 *  members for prototype-named members with no own entry, and spreading that
 *  function crashes the sweep. Missing reads as null (role default). A
 *  null/undefined map (a hand-built control that skipped controlOf's sets()
 *  normalization) reads as missing too, never throws on hasOwn. */
const ownSet = (map: Record<string, readonly string[] | null> | null | undefined, n: string): readonly string[] | null =>
  map != null && Object.hasOwn(map, n) ? (map[n] ?? null) : null;

const strings = (v: unknown): string[] | null => {
  if (!Array.isArray(v)) return null;
  // Indexed push, not filter(): no per-call callback allocation per control
  // line; same string elements in same order (torn shrink ends the scan).
  const out: string[] = [];
  const n = v.length;
  for (let i = 0; i < n; i++) {
    const x = v[i];
    if (typeof x === "string") out.push(x);
  }
  return out;
};
const sets = (v: unknown): Record<string, readonly string[] | null> => {
  // Null-prototype result: member names are untrusted strings, and a plain
  // object's inherited keys ("toString", "constructor", …) read back as
  // functions for members with no own prev/next entry, so the sweep's
  // `prev[n] ?? null` / `next[n] ?? null` spread a function and crash.
  // Direct assignment on the null-prototype object defines "__proto__" as an
  // own data property (no setter on the chain), as Object.fromEntries did —
  // one pass with no intermediate entries/map arrays per control line.
  const out: Record<string, readonly string[] | null> = Object.create(null);
  if (!isRecord(v)) return out;
  for (const k of Object.keys(v)) out[k] = strings(v[k]);
  return out;
};

/** A board line's `control`, or null for an ordinary post. */
export function controlOf(raw: Record<string, unknown>): Control | null {
  const c = raw.control;
  if (!isRecord(c)) return null;
  return {
    op: typeof c.op === "string" ? c.op : "",
    channel: typeof c.channel === "string" ? c.channel : "",
    members: strings(c.members) ?? [],
    prev: sets(c.prev),
    next: sets(c.next),
  };
}

function effectiveChannels(role: string, set: readonly string[] | null, name: string): readonly string[] {
  if (set) return set;
  if (SEES_ALL_ROLES.has(role)) return [ALL];
  return (!role || role === "worker") && ROLE_WORKER_NAME.test(name) ? [ALL] : [];
}

/**
 * Effective channel set per member, in one sweep instead of a per-member rescan: a member's
 * stored set starts at its first subscribe/unsubscribe `prev` (else members.json's `stored`,
 * the log's cached end), then follows each touching line's `next`. The role default for a
 * null set never changes, so it is resolved once per member rather than allocated per line.
 *
 * `at` holds one entry per line in `picked` (the wanted indices in ascending order) instead
 * of a members×lines array: boards are long and mentions sparse, so the dense form paid
 * O(members×lines) slots to record a handful of reads.
 */
function effectiveSetsAt(
  lines: readonly Line[],
  roster: readonly RosterChannels[],
  picked: readonly number[] | null,
  // memberChannels hands its history to callers, so each pick copies the set
  // (one consumer's push must not rewrite other slots). channelRecipients only
  // reads its picks synchronously and retains nothing, so it shares the
  // ingress snapshot: the sweep replaces `resolved` entries, never mutates
  // them, and the stored/prev/next copies at ingress already broke aliasing
  // with caller-owned arrays. Skipping the per-pick copy keeps a dense-mention
  // board at O(members × picks) slots with no O(set) copy per slot.
  copyPicks: boolean,
): { name: string; at: readonly (readonly string[] | undefined)[] }[] {
  // `null` picks every line in order (memberChannels): slot === line index, no array to build.
  const pickCount = picked === null ? lines.length : picked.length;
  // De-duplicate by name with Map semantics (first position, last record wins) directly
  // into parallel arrays, so the seeding scan, the sweep, and the seed materialization
  // below share one roster->index map instead of re-deriving membership per phase.
  const members: RosterChannels[] = [];
  const indexOf = new Map<string, number>();
  for (let r = 0; r < roster.length; r++) {
    // A torn (shrunk/sparse) roster hole carries no member: skip it like the
    // sibling list builds end at the torn slot, never throw on `m.name`.
    const m = roster[r];
    if (!m) continue;
    const at = indexOf.get(m.name);
    if (at === undefined) {
      indexOf.set(m.name, members.length);
      members.push(m);
    } else members[at] = m;
  }
  const firstPrev = new Map<string, readonly string[] | null>();
  // Stop once every roster name has its first-touch prev: later touches are skipped by the
  // has() guard anyway, so the remaining board tail can neither seed nor overwrite anything.
  let unseeded = members.length;
  const lineCount = lines.length;
  for (let li = 0; li < lineCount; li++) {
    if (unseeded === 0) break;
    // A torn (shrunk/sparse) board hole is no line: skip it (the sweep below
    // does the same), never throw on `l.control`.
    const l = lines[li];
    if (!l) continue;
    const c = l.control;
    if (!c || (c.op !== "subscribe" && c.op !== "unsubscribe")) continue;
    const controlMembers = c.members ?? [];
    const controlMemberCount = controlMembers.length;
    for (let mi = 0; mi < controlMemberCount; mi++) {
      const n = controlMembers[mi]!;
      // Seeding reads firstPrev only for roster members, so a non-roster name's
      // prev set is never copied (its presence entry would never be read back).
      // One map probe: indexOf values are indices (never undefined), so an
      // undefined get() is exactly the old has() miss.
      if (indexOf.get(n) === undefined || firstPrev.has(n)) continue;
      const pv = ownSet(c.prev, n);
      firstPrev.set(n, pv ? [...pv] : pv);
      unseeded--;
    }
  }
  // Resolved form of the seeded/current set (or its role fallback), updated only
  // where that set changes: the slot fill then stores one array read per member
  // instead of re-resolving the fallback at every picked line.
  const resolved: (readonly string[])[] = [];
  const fallback: (readonly string[])[] = [];
  const out: (readonly string[] | undefined)[][] = [];
  for (let idx = 0; idx < members.length; idx++) {
    const m = members[idx]!;
    // indexOf already maps this name to idx from the dedup above.
    // Copy caller-owned sets once at ingress: this sweep runs synchronously (no await
    // between snapshot and sweep), so what the caller later mutates — or a concurrent
    // rebuild racing async consumers of the returned map — must not rewrite
    // already-recorded slots retroactively. Fallback is computed fresh here (no
    // shared module array), and control next/prev sets are copied the same way below.
    // A firstPrev entry is already that ingress copy (sweep-private, read once
    // here), so seeding reuses it instead of copying it a second time. One
    // probe: stored values are arrays or null, never `undefined`, so a get()
    // result of `undefined` means no entry (a present null seeds the fallback).
    const seeded = firstPrev.get(m.name);
    const cur = seeded !== undefined ? seeded : m.stored ? [...m.stored] : m.stored;
    const fb = effectiveChannels(m.role, null, m.name);
    fallback.push(fb);
    resolved.push(cur ?? fb);
    out.push(new Array(pickCount));
  }
  // `picked` is ascending (built by index order, or every index), so one cursor replaces a
  // Set lookup per line; lines before the first pick still apply their control updates.
  let slot = 0;
  for (let i = 0; i < lines.length; i++) {
    const c = lines[i]?.control;
    if (c && (c.op === "subscribe" || c.op === "unsubscribe")) {
      const controlMembers = c.members ?? [];
      const controlMemberCount = controlMembers.length;
      for (let mi = 0; mi < controlMemberCount; mi++) {
        const n = controlMembers[mi]!;
        const idx = indexOf.get(n);
        if (idx !== undefined) {
          const nx = ownSet(c.next, n);
          const cur = nx ? [...nx] : nx;
          resolved[idx] = cur ?? fallback[idx]!;
        }
      }
    }
    if (slot < pickCount && (picked === null || picked[slot] === i)) {
      // Copy at each pick when the history escapes (memberChannels): one
      // resolved array spans every line until the next subscribe/unsubscribe,
      // so handing it out by reference aliases all those slots (and one
      // consumer's push rewrites every history entry — including the empty
      // set, whose length-only guard would still share the one array).
      // channelRecipients only reads its picks synchronously, memberChannels
      // returns them to callers. Sets of 0/1 entries are the overwhelming
      // boards (role defaults, one channel): inlining their copy skips the
      // spread/iterator path the allocator otherwise pays per slot.
      if (copyPicks) {
        for (let idx = 0; idx < members.length; idx++) {
          const set = resolved[idx]!;
          out[idx]![slot] = set.length === 0 ? [] : set.length === 1 ? [set[0]!] : [...set];
        }
      } else {
        for (let idx = 0; idx < members.length; idx++) out[idx]![slot] = resolved[idx]!;
      }
      slot++;
      // Every pick is recorded: control updates on later lines change `resolved` only for
      // readers that no longer exist (memberChannels picks every line, so this fires only
      // at the last line there), so the rest of the board is never walked.
      if (slot === pickCount) break;
    }
  }
  // Manual loop, not map: no per-member closure/destructure for an array-pair
  // this sweep already holds in `out` (same entries, same order).
  const result: { name: string; at: readonly (readonly string[] | undefined)[] }[] = new Array(members.length);
  for (let idx = 0; idx < members.length; idx++) result[idx] = { name: members[idx]!.name, at: out[idx]! };
  return result;
}

/** "@#name" channels a text addresses, lowercased, in order, main included. */
export function channelMentions(text: string): string[] {
  // Scan the original text instead of a full lowercase copy (one O(len) allocation
  // per post, paid on every rebuild even for posts with no mention): only the short
  // name slice is lowercased. Two case folds need care to stay identical to
  // scanning the lowercased text — U+212A KELVIN lowers to ASCII "k" (a name
  // char either way, and the slice lowercases it), and U+0130 (Latin capital
  // I with dot above) lowers to "i" + U+0307, so it ends a name as "...i" and,
  // as the char before "@#", leaves U+0307 (not a name char) behind it. Every
  // other code point lowercases to a single code point, so the scan positions agree.
  // NAME_CHAR tests the lowercased code point: Bun 1.5 lowercases a few letters
  // (U+A7DD) that its \p{L} does not list. Pinned against a lowercase reference in tests.
  const first = text.indexOf("@#");
  if (first < 0) return [];
  const out: string[] = [];
  const textLen = text.length;
  for (let i = first; i >= 0; i = text.indexOf("@#", i + 1)) {
    if (i > 0) {
      // Last code point before i (joining a surrogate pair), without slicing/spreading a string per mention.
      let cp = text.charCodeAt(i - 1);
      if (cp >= 0xdc00 && cp < 0xe000 && i > 1) {
        const hi = text.charCodeAt(i - 2);
        if (hi >= 0xd800 && hi < 0xdc00) cp = 0x10000 + ((hi - 0xd800) << 10) + (cp - 0xdc00);
      }
      if (cp !== 0x130 && (cp < 128 ? ASCII_NAME_CHAR[cp] : NAME_CHAR.test(String.fromCodePoint(cp).toLowerCase()))) continue;
    }
    // One pass over the name span: it records the ASCII/A-Z facts the fold
    // below needs while scanning, instead of a second charCodeAt sweep over
    // the same span (a mention-heavy text paid the span twice per mention).
    // A span over 24 code units cannot fold to a CHANNEL_NAME (folding never
    // shrinks a span: KELVIN stays one unit, astral letters stay a pair, and
    // İ breaks out as dotI below), so it drops before any slice/fold — the
    // old code sliced and folded the whole run only to fail the length gate.
    const start = i + 2;
    let j = start;
    let dotI = false;
    let ascii = true;
    let needsFold = false;
    // Name-pattern facts of the in-span walk (same pass): first folded char
    // [a-z] (ASCII letter, KELVIN->"k", or dotI tail "i" on empty span), no
    // "_", no other non-ASCII (KELVIN alone folds into [a-z0-9-], checked
    // over every code point). Only admitted chars count (j past them), as
    // the old post-fold re-test saw only the span. Pinned in tests/sources.
    let spanFirst = false;
    let spanUnder = false;
    let spanOther = false;
    // Cap the walk at 25 code units in place (condition below): a span past
    // 24 units folds to at least that many units (no code point's lowercase
    // shrinks it — KELVIN stays one unit, astral letters stay a pair, İ
    // breaks out as dotI), so it can never pass the length gate and the rest
    // of the run need not be walked. The outer loop resumes from i+1 via
    // indexOf regardless of j, and '@' is not a name char, so no later
    // "@#" inside the skipped tail is missed. The uncapped walk cost grew
    // with the span (a 5000-char span paid 5000 steps per call, again on
    // every board rebuild); after, the span costs at most 25 steps — the
    // step bound, not a timed figure, is the claim here (no interleaved
    // timing is kept, so no microsecond figure is asserted).
    while (j < textLen && j - start <= 24) {
      const c = text.charCodeAt(j);
      if (c < 128) {
        if (!ASCII_NAME_CHAR[c]) break;
        if (c >= 65 && c <= 90) needsFold = true;
        if (j === start) spanFirst = (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
        else if (c === 95) spanUnder = true;
        j++;
      } else if (c === 0x130) {
        dotI = true;
        break;
      } else {
        ascii = false;
        const cp = text.codePointAt(j)!;
        const r = String.fromCodePoint(cp);
        if (!NAME_CHAR.test(r.toLowerCase())) break;
        if (j === start) spanFirst = cp === 0x212a;
        else if (cp !== 0x212a) spanOther = true;
        j += r.length;
      }
    }
    if (j - start > 24) continue;
    // Ineligible spans fold to a name nothing reads: skip fold and re-test.
    if (spanOther || spanUnder || !(spanFirst || (dotI && j === start))) continue;
    // Fold the name inline over its span [start, j) instead of slicing then
    // lowercasing: an all-ASCII span folds by A-Z alone with no copy at all
    // when already lowercase (channel names are `^[a-z][a-z0-9-]{0,23}$`, so
    // the copy is skipped for the overwhelming case), and any non-ASCII span
    // takes the full slice fold, so KELVIN and İ handling is untouched.
    // Exact: ASCII lowercasing is A-Z→a-z in every context.
    let name: string;
    if (!ascii) {
      name = text.slice(start, j).toLowerCase() + (dotI ? "i" : "");
    } else if (!needsFold) {
      name = text.slice(start, j) + (dotI ? "i" : "");
    } else {
      name = "";
      for (let k = start; k < j; k++) {
        const c = text.charCodeAt(k);
        name += c >= 65 && c <= 90 ? String.fromCharCode(c + 32) : text[k];
      }
      if (dotI) name += "i";
    }
    // Length gate first: CHANNEL_NAME admits at most 24 chars. The span gate
    // above already dropped spans over 24 units; only the dotI tail ("…i")
    // can still push the folded name to 25, and `main` (4) passes either gate.
    // Name pattern implied by the walk facts above; reserved + dupe remain.
    if (name.length <= 24 && (name === MAIN || !RESERVED.has(name)) && !out.includes(name)) out.push(name);
  }
  return out;
}

/** Channels mentioned at line `i` that are live there: some interval covers `i`.
 *  `mentions` is channelScan's ONE channelMentions pass over the text it read
 *  for this line: re-scanning the retained text here re-folded every name
 *  (and re-walked every "@#" span) a second time per mentioning line on
 *  every board rebuild, and re-reading `texts[i]` instead let a getter-backed
 *  (torn) texts array answer "@#docs" to the scan and "plain" to this read
 *  (or the reverse), deciding liveness on a text no single read held. */
function liveChansAt(
  segments: ReadonlyMap<string, { from: number; to: number }[]>,
  mentions: readonly string[],
  i: number,
): string[] {
  const chans: string[] = [];
  for (const c of mentions) {
    if (c === MAIN) continue;
    const segs = segments.get(c);
    if (!segs) continue;
    // Segments are disjoint and ascending by construction (channelScan closes the open
    // interval before pushing the next), so the only segment that can cover i is the
    // last one starting at or before i. Binary search for it instead of a linear scan:
    // a channel created/archived per burst (K segments) paid O(K) per mentioning line
    // -- O(mentions x segments) on a cyclic board -- where the search is O(log K).
    // Disjointness gives from[k+1] >= to[k] > from[k], so `from` is strictly ascending
    // and the last-from<=i segment is unique; it covers i iff i < its to. A linear-scan
    // equivalence pin (tests/sources.test.ts channelBoard generated boards) covers the
    // verdict; no timed figure is claimed for the search (no interleaved
    // before/after bench is kept in this repo).
    let lo = 0, hi = segs.length;
    while (lo < hi) {
      // lo + (hi-lo)/2, not (lo+hi)>>1: the sum overflows int32 (and >> re-signs)
      // once lo+hi passes 2^31, handing back a negative mid and breaking the search.
      const mid = lo + Math.floor((hi - lo) / 2);
      if (segs[mid]!.from <= i) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0) {
      const sg = segs[lo - 1]!;
      if (i < sg.to) chans.push(c);
    }
  }
  return chans;
}

/** One read of every line slot, held for the whole board computation: the
 *  passes in each entry point re-read `lines[i]`, so a getter-backed (torn)
 *  array answering a post to channelScan and a control to the sweep cursor
 *  wedged the mention cursor (every later mention swallowed) or decided
 *  liveness on a text no single read held. One snapshot, one generation. */
const snapshotLines = (lines: readonly Line[]): readonly Line[] => {
  const n = lines.length;
  const out: Line[] = new Array(n);
  for (let i = 0; i < n; i++) out[i] = lines[i]!;
  return out;
};

/** Members of `sets` (one slot per mention, or dense per line) called on by live `chans`. */
function recipientsOf(
  sets: readonly { name: string; at: readonly (readonly string[] | undefined)[] }[],
  chans: readonly string[],
  slot: number,
): string[] {
  // Set membership only pays past one channel: a lone channel is one
  // equality per set entry, while includes() rescans `chans` per entry.
  const chanSet = chans.length > 1 ? new Set(chans) : null;
  const names: string[] = [];
  for (const m of sets) {
    const set = m.at[slot];
    if (!set) continue;
    // One scan for "*" or any live channel (the old includes+some paid two
    // passes plus a closure allocation per member on every mention line).
    for (let k = 0; k < set.length; k++) {
      const s = set[k]!;
      if (s === ALL || (chanSet ? chanSet.has(s) : s === chans[0])) { names.push(m.name); break; }
    }
  }
  return names;
}

/**
 * For each line, the members its "@#channel" mentions call on (null for control lines and posts
 * that address no live channel). Channels exist from their create line; an archived one only
 * before its archive line.
 */
export function channelRecipients(lines: readonly Line[], texts: readonly string[], roster: readonly RosterChannels[]): (string[] | null)[] {
  // Live intervals per channel, keyed by line index (not seq): a create opens one, an
  // archive closes it, a re-create opens a new one. An archive with no open interval is
  // stray and must not poison a later create. Line order is the board's own order, and
  // the seqs minted upstream are monotone, so index and seq order agree there; but
  // comparing seq values (seq >= from && seq < to) drops a live mention whenever seqs
  // are not monotone in line order or a control line carries a non-finite seq (NaN:
  // every comparison false), and a create and archive sharing one seq collapses the
  // interval to empty even though the create line ran first. Index intervals keep the
  // pinned boundary semantics (live at the create line's own index onward, dead from
  // the archive line's index) without trusting seq arithmetic.
  const snap = snapshotLines(lines);
  const { segments, mentionLines, mentionMentions } = channelScan(snap, texts);
  if (segments.size === 0) return new Array<null>(snap.length).fill(null);
  if (mentionLines.length === 0) return new Array<null>(snap.length).fill(null);
  // Built lazily on the first line that addresses a live channel (a board with no such line
  // pays nothing); sets are only read at mentioning lines, so the sweep records them there alone.
  // The map walks `mentionLines` in order, so the slot is a cursor over it — no Set over
  // mentionLines, no slotOfLine Map with a per-line lookup on the hot path.
  let memberSets: { name: string; at: readonly (readonly string[] | undefined)[] }[] | null = null;
  let nextMention = 0;
  // Indexed loop, not lines.map: the callback closure allocated per
  // channelRecipients call (per board rebuild) over the whole line list,
  // plus a method call per line, for a straight-line fill — same slot
  // cursor, same nulls.
  const out: (string[] | null)[] = new Array(snap.length).fill(null);
  for (let i = 0; i < snap.length; i++) {
    // `?.`: a torn (sparse) hole is neither a control line nor a mention —
    // mentionLines holds only real indices, so the cursor never lands on it.
    if (snap[i]?.control || nextMention >= mentionLines.length || mentionLines[nextMention] !== i) continue;
    const slot = nextMention++;
    const chans = liveChansAt(segments, mentionMentions[slot]!, i);
    if (chans.length === 0) continue;
    if (memberSets === null) memberSets = effectiveSetsAt(snap, roster, mentionLines, false);
    out[i] = recipientsOf(memberSets, chans, slot);
  }
  return out;
}

/**
 * Each member's effective channel set at every line ("*" is every channel, [] main only), or null
 * when the board has no channel lines. The history itself is the output (members×lines), so
 * this picks every line; recipients below picks only mentioning lines.
 *
 * One sweep can serve both consumers (agy's parseAgySwarm needs both on every poll
 * rebuild): it previously ran effectiveSetsAt twice — dense+copied for this history,
 * sparse+shared for recipients — plus two segment scans. channelBoard builds the dense
 * copyPicks history once and reads recipients' mentioning-line slots from it (slot =
 * line index, since the dense sweep picks every line), skipping the sparse sweep.
 * Recipients-only callers keep the sparse path in channelRecipients below.
 */
export function channelBoard(
  lines: readonly Line[],
  texts: readonly string[],
  roster: readonly RosterChannels[],
): { recipients: (string[] | null)[]; sets: Map<string, readonly (readonly string[])[]> | null } {
  // No control line anywhere: recipients are all null and there is no history.
  // Indexed scan, not some(): no per-call closure, stops at the first control.
  const snap = snapshotLines(lines);
  let hasControl = false;
  for (let i = 0; i < snap.length; i++) {
    if (snap[i]?.control) { hasControl = true; break; }
  }
  if (!hasControl) return { recipients: new Array<null>(snap.length).fill(null), sets: null };
  const history = effectiveSetsAt(snap, roster, null, true);
  // Set entries straight into the Map: a map() pass would allocate a tuple
  // array (plus closure) only for the constructor to walk it again.
  const sets = new Map<string, readonly (readonly string[])[]>();
  for (const { name, at } of history) sets.set(name, at as readonly (readonly string[])[]);
  const { segments, mentionLines, mentionMentions } = channelScan(snap, texts);
  if (segments.size === 0 || mentionLines.length === 0) return { recipients: new Array<null>(snap.length).fill(null), sets };
  let nextMention = 0;
  // Indexed loop (as in channelRecipients): no per-call callback closure
  // over the whole line list for a straight-line fill.
  const recipients: (string[] | null)[] = new Array(snap.length).fill(null);
  for (let i = 0; i < snap.length; i++) {
    if (snap[i]?.control || nextMention >= mentionLines.length || mentionLines[nextMention] !== i) continue;
    const chans = liveChansAt(segments, mentionMentions[nextMention]!, i);
    nextMention++;
    if (chans.length === 0) continue;
    recipients[i] = recipientsOf(history, chans, i);
  }
  return { recipients, sets };
}

/** Live-channel segments + mentioning line indices in one pass (channelRecipients' scan, factored out for channelBoard). */
function channelScan(
  lines: readonly Line[],
  texts: readonly string[],
): { segments: Map<string, { from: number; to: number }[]>; mentionLines: number[]; mentionMentions: string[][] } {
  const segments = new Map<string, { from: number; to: number }[]>();
  const mentionLines: number[] = [];
  // The mentions each mention line was scanned with, captured at the ONE
  // read + ONE channelMentions pass: liveChansAt decides from this, never a
  // second `texts[i]` read nor a second scan of the retained text.
  const mentionMentions: string[][] = [];
  // One length read: lines is a snapshot (snapshotLines) whose length never
  // changes under the scan, so the per-iteration read was pure repeat work.
  const lineCount = lines.length;
  for (let i = 0; i < lineCount; i++) {
    const c = lines[i]?.control;
    if (c) {
      const { op, channel } = c;
      if (!op || !channel) continue;
      if (op === "create") {
        let segs = segments.get(channel);
        if (segs === undefined) segments.set(channel, (segs = []));
        const open = segs[segs.length - 1];
        if (open && open.to === Infinity) open.to = i;
        segs.push({ from: i, to: Infinity });
      } else if (op === "archive") {
        const segs = segments.get(channel);
        const open = segs?.[segs.length - 1];
        if (open && open.to === Infinity) open.to = i;
      }
    } else {
      // One read of `texts[i]`, scanned once here: liveChansAt decides from
      // these mentions, never a second read/scan than the scan saw.
      const text = texts[i] ?? "";
      if (!text.includes("@#")) continue;
      const mentions = channelMentions(text);
      if (mentions.length === 0) continue;
      // Test "@#" here, in the one pass, rather than buffering every pre-create
      // line and re-scanning the prefix afterwards: a board whose first create
      // lands late buffered the whole prefix (one push per line) for a handful
      // of mentions, then paid a second full `includes` scan over it. Same
      // mentionLines either way (pre-create mentions stay, dead by segment).
      mentionLines.push(i);
      mentionMentions.push(mentions);
    }
  }
  return { segments, mentionLines, mentionMentions };
}

export function memberChannels(lines: readonly Line[], roster: readonly RosterChannels[]): Map<string, readonly (readonly string[])[]> | null {
  const snap = snapshotLines(lines);
  let hasControl = false;
  for (let i = 0; i < snap.length; i++) {
    if (snap[i]?.control) { hasControl = true; break; }
  }
  if (!hasControl) return null;
  // Pick every line without materializing the identity index array; the sweep
  // cursor still needs an ordered `picked`, and `null` means 0..lines.length-1 verbatim.
  // Entries straight into the Map, as in channelBoard (no tuple array between).
  const sets = new Map<string, readonly (readonly string[])[]>();
  for (const { name, at } of effectiveSetsAt(snap, roster, null, true)) sets.set(name, at as readonly (readonly string[])[]);
  return sets;
}

/** Whether a member with channel set `set` sees a post on `channel` (agy's seesIn; "" is main). */
export function sees(set: readonly string[], channel: string): boolean {
  if (channel === "" || channel === MAIN) return true;
  // One scan: the common miss (member with no such channel and no "*") pays one pass,
  // not two includes() passes. Short-circuit order preserved: "*" anywhere wins.
  // Length captured once: a torn shrink mid-scan must not hide a later entry.
  const n = set.length;
  for (let i = 0; i < n; i++) {
    const s = set[i]!;
    if (s === ALL || s === channel) return true;
  }
  return false;
}
