// Antigravity (`agy` / the app) native swarms, read from the files its own Swarm pane reads:
// <appData>/brain/<coordinatorConv>/.system_generated/swarm/{members.json,board.jsonl}
// with appData = each ~/.gemini/<product> that has a brain/ dir.
import { closeSync, existsSync, fstatSync, openSync, readSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import type { ControlLine, Member, Post, Swarm } from "../shared/swarm";
import { isRecord, isWsCode } from "../shared/swarm";
import { type Control, channelBoard, controlOf, sees } from "./channels";
import { coordinatorConversation } from "./agysend";
import { ASCII_NAME_CHAR, CONV_ID, QUOTA_ERROR, countOf, oneLine } from "./native";
import { VIEW_MAX_BYTES, readView, sanitizePlan } from "./overview";
import { DEADLINE_PAD_MS, MAX_TIMER_MS, saneNow, spanMs } from "./timers";
function isNameChar(ch: string | undefined): boolean {
  if (ch === undefined) return false;
  const c = ch.charCodeAt(0);
  return c < 128 && ASCII_NAME_CHAR[c]!;
}
/** Char-code form of `isNameChar` for in-place scans: `text[j]` allocated a fresh
 *  1-unit string per unit of every mention token on every board parse. */
const isNameCode = (c: number): boolean => c < 128 && ASCII_NAME_CHAR[c]!;
/** agy swarms carry no Paseo project, so they share one group in the list. */
const AGY_WORKSPACE = "Antigravity";
/** agy names its default channel "main"; posts there carry no channel tag. */
const MAIN_CHANNEL = "main";
/** Shared empty channel set: `sees` only reads it (never mutates), so the unread suffix walk reuses one instance instead of allocating `[]` per item. */
const EMPTY_CHANNELS: readonly string[] = [];

interface RosterMember {
  conversation_id?: string;
  model?: string;
  role?: string;
  wake_mode?: string;
  killed?: boolean;
  channels?: unknown;
  last_read_seq?: unknown;
}

/** Shared roster-scan patterns: one literal per pattern, not a fresh RegExp per entry. */
const NARRATOR_ROLE = /narrator/i;
const NARRATOR_NAME = /^narrator(-\d+)?$/;
const COORD_ROLE = /coord/i;
const SUPPORT_NAME = /^(narrator|monitor)(-\d+)?$/;

/** agy's narrator: the newest live narrator member, else the newest stopped one. */
function narratorConversation(entries: readonly (readonly [string, RosterMember])[]): string | undefined {
  let last: RosterMember | undefined;
  let lastLive: RosterMember | undefined;
  for (const [n, m] of entries) {
    if (!(NARRATOR_ROLE.test(m.role ?? "") || NARRATOR_NAME.test(n))) continue;
    last = m;
    if (!m.killed) lastLive = m;
  }
  return (lastLive ?? last)?.conversation_id;
}

/**
 * `@name` at a word start, not followed by more name characters; a copy "<prefix>-<N>" is also
 * called by "@<prefix>", as agy's board reads it. `all` is set by `@all`.
 */
/**
 * Needles for one roster, built per call: keying a cache on the roster array's identity
 * serves stale needles if a caller mutates a retained array, and parseAgySwarm mints a
 * fresh roster per parse so an identity cache would never hit there anyway.
 */
/** `^(.+)-\d+$` prefix (before the final `-digits`) by char code, or null. Same result as the regex pair it replaces: only digits after the last `-`, group non-empty. One lastIndexOf replaces a regex test (+ replace scan) per roster name per parse. */
function numericSuffixPrefix(name: string): string | null {
  const dash = name.lastIndexOf("-");
  if (dash <= 0 || dash + 1 >= name.length) return null;
  for (let i = dash + 1; i < name.length; i++) {
    const c = name.charCodeAt(i);
    if (c < 48 || c > 57) return null;
  }
  return name.slice(0, dash);
}
function mentionNeedlesOf(names: readonly string[]): { needles: string[]; prefixNeedles: (string | null)[] } {
  // One indexed pass builds both arrays instead of two `map` walks (two closures
  // + two intermediate arrays per parse / mentionsOf call): same entries, same
  // order, same lowercasing.
  const needles: string[] = [];
  const prefixNeedles: (string | null)[] = [];
  for (let i = 0; i < names.length; i++) {
    const n = names[i]!;
    needles.push(`@${n.toLowerCase()}`);
    const p = numericSuffixPrefix(n);
    prefixNeedles.push(p === null ? null : `@${p.toLowerCase()}`);
  }
  return { needles, prefixNeedles };
}

export function mentionsOf(text: string, names: readonly string[], from: string): { to: string[]; all: boolean } {
  // Every needle starts with "@": a post with no "@" can name nobody, so skip the
  // roster needle/index build entirely (mentionsWithNeedles applies the same cheap
  // reject; doing it here too spares mentionsOf-only callers that build).
  if (!text.includes("@")) return { to: [], all: false };
  const hit = mentionNeedlesOf(names);
  return mentionsWithNeedles(text, names, from, hit.needles, hit.prefixNeedles, mentionIndexOf(names, hit.needles, hit.prefixNeedles));
}

const ALL_NEEDLE = "@all";

/**
 * Token index for one roster's needles: maps every needle spelt only with name
 * characters to the roster indices it calls. A post's `@token`s are enumerated
 * once and looked up here, so a post with a "@" identifies its callees in one
 * scan of the text instead of one `indexOf` scan per roster member (a needle
 * miss scans the whole text, so the old form cost O(posts × roster × len)).
 * Needles carrying a non-name character (`@a.b`, `@café`) are not token-spelt:
 * they are absent from the index and keep the per-needle boundary scan below,
 * which is the only form that can match them.
 */
interface MentionIndex {
  readonly byNeedle: ReadonlyMap<string, readonly number[]>;
  readonly needlesPlain: readonly boolean[];
  readonly prefixPlain: readonly (boolean | null)[];
}

/** Boundary scan for one needle in already-lowered text: the needle (starting `@`) not flanked by name chars. The non-ASCII fallback path. Char-code flanks: a 1-unit `lower[x]` slice allocated per candidate (the fast token pass already takes this form). */
function namedInLowered(lower: string, needle: string): boolean {
  for (let i = lower.indexOf(needle); i >= 0; i = lower.indexOf(needle, i + 1)) {
    const before = i > 0 ? lower.charCodeAt(i - 1) : NaN;
    const afterIdx = i + needle.length;
    const after = afterIdx < lower.length ? lower.charCodeAt(afterIdx) : NaN;
    if (!isNameCode(before) && !isNameCode(after)) {
      return true;
    }
  }
  return false;
}

function mentionIndexOf(names: readonly string[], needles: readonly string[], prefixNeedles: readonly (string | null)[]): MentionIndex {
  const byNeedle = new Map<string, number[]>();
  const plain = (needle: string): boolean => {
    for (let i = 1; i < needle.length; i++) if (!isNameCode(needle.charCodeAt(i))) return false;
    return true;
  };
  const needlesPlain: boolean[] = [];
  const prefixPlain: (boolean | null)[] = [];
  names.forEach((_n, k) => {
    const needle = needles[k]!;
    const isPlain = plain(needle);
    needlesPlain.push(isPlain);
    if (isPlain) {
      const hit = byNeedle.get(needle);
      if (hit) hit.push(k);
      else byNeedle.set(needle, [k]);
    }
    const pre = prefixNeedles[k]!;
    if (pre === null) prefixPlain.push(null);
    else if (pre === needle) prefixPlain.push(isPlain);
    else {
      const isPrePlain = plain(pre);
      prefixPlain.push(isPrePlain);
      if (isPrePlain) {
        const hit = byNeedle.get(pre);
        if (hit) hit.push(k);
        else byNeedle.set(pre, [k]);
      }
    }
  });
  return { byNeedle, needlesPlain, prefixPlain };
}

  /** Boundary scan for one needle in the ORIGINAL text: the needle (as lowercased) must
   * match at `@` positions under a case fold equal to `needle`'s, not flanked by name chars.
   * Each `@` candidate's span (needle length, in lowered units) is folded from the original:
   * an all-ASCII span folds by A-Z alone; a span holding U+0130 folds via slice+lowercase
   * (it lowers to `i` + U+0307, two units, so no fixed-length span can match a needle
   * through it — the slice fold decides, keeping the old full-text verdict).
   * Candidates are `@` positions in the original; a match's lowered start is the same `@`
   * (no fold before it changes length except U+0130, handled by the slice fold when the
   * span reaches it). The flanking tests read the lowered neighbours: the char before `@`
   * in the lowered text is the last unit of the previous original char's fold; U+0130
   * before `@` folds to U+0307 (not a name char), Kelvin folds to `k` (a name char). */
  function namedIn(text: string, needle: string, lowered?: string): boolean {
    const needleLen = needle.length;
    for (let i = text.indexOf("@"); i >= 0; i = text.indexOf("@", i + 1)) {
      // Any non-ASCII neighbour or span char: its fold can create/destroy a
      // name char at the boundary (Kelvin → `k`, İ → `i` + U+0307), so the
      // lowered-text scan decides this needle exactly. `lowered` is the same
      // text.toLowerCase() built once for this post (its caller's non-plain
      // scans share it); an unshared call builds it here as before.
      if (i > 0 && text.charCodeAt(i - 1) >= 128) return namedInLowered(lowered ?? text.toLowerCase(), needle);
      if (i > 0 && isNameCode(text.charCodeAt(i - 1))) continue;
      // Compare the span [i, i + needleLen) of the original against the needle
      // in place, exiting at the first mismatch: building the folded string
      // allocated (and scanned the full span) even for the common miss, where
      // the first post-`@` char usually already decides. Same verdicts: a
      // non-ASCII span char still defers to the lowered scan, a short span
      // still mismatches, and A-Z folds by +32 exactly as the build did.
      let mismatch = false;
      const spanEnd = Math.min(i + needleLen, text.length);
      for (let k = i; k < spanEnd; k++) {
        const c = text.charCodeAt(k);
        if (c >= 128) return namedInLowered(lowered ?? text.toLowerCase(), needle);
        const folded = c >= 65 && c <= 90 ? c + 32 : c;
        if (folded !== needle.charCodeAt(k - i)) {
          mismatch = true;
          break;
        }
      }
      if (mismatch || spanEnd - i !== needleLen) continue;
      const afterIdx = i + needle.length;
      if (afterIdx >= text.length) return true;
      if (text.charCodeAt(afterIdx) >= 128) return namedInLowered(lowered ?? text.toLowerCase(), needle);
      if (!isNameCode(text.charCodeAt(afterIdx))) return true;
    }
    return false;
  }

function mentionsWithNeedles(
  text: string,
  names: readonly string[],
  from: string,
  needles: readonly string[],
  prefixNeedles: readonly (string | null)[],
  index?: MentionIndex,
): { to: string[]; all: boolean } {
  // Every needle starts with "@": a post with no "@" can name nobody, so skip the
  // case fold and one needle scan per roster member.
  if (!text.includes("@")) return { to: [], all: false };
  const ix = index ?? mentionIndexOf(names, needles, prefixNeedles);
  // One pass over the "@tokens" of the ORIGINAL text: a token is "@" plus the
  // maximal run of name chars (name chars are ASCII, so lowercasing never
  // creates or destroys one, and the run in the original is the run in the
  // lowered text), folded per token — exactly the boundary the per-needle scan
  // required. The char before "@" must not be a name char in the lowered text;
  // that is the last unit of the previous char's fold (U+0130 folds to
  // `i`+U+0307, last unit not a name char; Kelvin folds to `k`, a name char;
  // every other char folds within itself). A token equal to a plain needle
  // therefore names its members, and "@all" sets `all`. No full-text lowercase
  // copy: only the short token slices fold.
  const hitIdx = new Set<number>();
  let all = false;
  let loweredFallback = false;
  for (let i = text.indexOf("@"); i >= 0; i = text.indexOf("@", i + 1)) {
    // A non-ASCII char the token run stops at (after the token) or one sitting
    // right before `@` folds into/away from a name char in the lowered text
    // (Kelvin → `k`, a name char; İ → `i` + U+0307), so the lowered token run
    // differs from the original run: restart this post on the exact lowered
    // path below. ASCII text never reaches here, so the fast path is exact.
    if (i > 0 && text.charCodeAt(i - 1) >= 128) { loweredFallback = true; break; }
    if (i > 0 && isNameCode(text.charCodeAt(i - 1))) continue;
    let j = i + 1;
    // The token run in one pass: the fold facts the span slicing below needs
    // (whether any span unit is uppercase) are recorded on the same walk
    // instead of a second charCodeAt scan over [i, j) — the run's own chars,
    // plus the leading `@` (never A-Z). Same `j`, same `needsFold` verdict,
    // so the token slice/fold below is byte-identical.
    let needsFold = false;
    while (j < text.length) {
      const c = text.charCodeAt(j);
      if (!isNameCode(c)) break;
      if (c >= 65 && c <= 90) needsFold = true;
      j++;
    }
    if (j < text.length && text.charCodeAt(j) >= 128) {
      // The lowered run continues past j iff this char folds to a name char.
      // Only Kelvin (→`k`) and İ (→`i`+U+0307) do; any other non-ASCII char
      // stops both runs alike. Every other char is decided by inspecting its
      // fold's first unit — cheap, and only once per token.
      const first = String.fromCodePoint(text.codePointAt(j)!).toLowerCase().charAt(0);
      if (isNameChar(first)) { loweredFallback = true; break; }
    }
    // Fold the token span [i, j) from the run's recorded fact: an all-lowercase
    // token (the common case) slices with no fold at all instead of a
    // per-character build. When a fold is needed the span is all-ASCII name
    // chars plus `@`, where the native lowercase of the slice is exactly the
    // A-Z fold the per-char loop built.
    const token = needsFold ? text.slice(i, j).toLowerCase() : text.slice(i, j);
    if (token === ALL_NEEDLE) all = true;
    const hit = ix.byNeedle.get(token);
    if (hit) for (const k of hit) hitIdx.add(k);
  }
  if (loweredFallback) {
    // Exact old lowered path for this post (see the bailout above): same token
    // pass and same boundary scans over the folded text, every verdict pinned
    // by the lowered-reference tests (tests/assets.test.ts Kelvin/dotted-I
    // lanes and tests/server.test.ts token-index reference). The fast path
    // above handled the common all-ASCII post without copying the whole text.
    const lower = text.toLowerCase();
    hitIdx.clear();
    all = false;
    for (let i = lower.indexOf("@"); i >= 0; i = lower.indexOf("@", i + 1)) {
      if (i > 0 && isNameCode(lower.charCodeAt(i - 1))) continue;
      let j = i + 1;
      while (j < lower.length && isNameCode(lower.charCodeAt(j))) j++; 
      const token = lower.slice(i, j);
      if (token === ALL_NEEDLE) all = true;
      const hit = ix.byNeedle.get(token);
      if (hit) for (const k of hit) hitIdx.add(k);
    }
    const toF: string[] = [];
    for (let k = 0; k < names.length; k++) {
      const n = names[k]!;
      if (n === from) continue;
      if (hitIdx.has(k)) { toF.push(n); continue; }
      const pre = prefixNeedles[k]!;
      if ((!ix.needlesPlain[k] && namedInLowered(lower, needles[k]!)) || (pre !== null && pre !== needles[k]! && ix.prefixPlain[k] === false && namedInLowered(lower, pre))) toF.push(n);
    }
    return { to: toF, all };
  }
  // The boundary scan is module-level `namedIn`: a per-post closure here allocated
  // even on all-plain rosters where the scan never runs.
  const to: string[] = [];
  // Pure hoist: a post's lowered text built at most once for every non-plain
  // scan below, instead of one full-text fold per needle that reaches a
  // non-ASCII boundary. Identical string instance, identical verdicts; a
  // roster with no non-plain needle never builds it.
  let lowered: string | undefined;
  const loweredOf = (): string => (lowered ??= text.toLowerCase());
  for (let k = 0; k < names.length; k++) {
    const n = names[k]!;
    if (n === from) continue;
    if (hitIdx.has(k)) {
      to.push(n);
      continue;
    }
    // A plain needle the token pass missed names nobody; a non-plain needle
    // (a body char outside the name set) can only be found by the scan.
    const pre = prefixNeedles[k]!;
    if ((!ix.needlesPlain[k] && namedIn(text, needles[k]!, loweredOf())) || (pre !== null && pre !== needles[k]! && ix.prefixPlain[k] === false && namedIn(text, pre, loweredOf()))) to.push(n);
  }
  return { to, all };
}

const TRANSCRIPT_TAIL_BYTES = 64 * 1024;
/** agy's rule: a member neither parked nor moving for this long is stuck. */
export const STUCK_MS = 10 * 60 * 1000;
/** A failed tool step counts once it has stayed the newest step this long; agents usually carry on after one. */
const STEP_ERROR_SETTLE_MS = 60 * 1000;

/**
 * Parsed steps newest-first, skipping torn/non-record lines. Lazy: idle/alert/activity only read
 * the newest planner step (plus any DONE after it); the generator parses a line only when a
 * consumer pulls it. No speed-up for the backward form over a forward parse is claimed (none was
 * recorded beside an interleaved base); the same-stop verdicts are what the transcript tests pin.
 */
function* stepsBackward(tail: string): Generator<Record<string, unknown>> {
  for (let end = tail.length; end > 0; ) {
    const nl = tail.lastIndexOf("\n", end - 1);
    const start = nl + 1;
    const lineEnd = end;
    end = nl;
    // First non-whitespace char must be `{` (what trim().startsWith("{") tested),
    // checked in place; only a `{` line is sliced for JSON.parse. No speed-up is
    // claimed for skipping the slice (none was recorded beside an interleaved base).
    let s = start;
    while (s < lineEnd && isWsCode(tail.charCodeAt(s))) s++;
    if (s >= lineEnd || tail.charCodeAt(s) !== 123) continue;
    try {
      const v: unknown = JSON.parse(tail.slice(start, lineEnd));
      if (isRecord(v)) yield v;
    } catch {
      // torn line: keep scanning backward, as a forward parse would skip it
    }
  }
}

/** The last parsed step; older steps are never parsed. */
function lastStepOf(tail: string): Record<string, unknown> | undefined {
  return stepsBackward(tail).next().value;
}

/** Idle, step alert and tool error from one backward scan of the tail; pure readings of those fields. */
interface TranscriptRead {
  readonly idle: boolean | null;
  readonly stepAlert: "error" | "quota" | null;
  readonly toolError: boolean;
  readonly activity: string;
}

function stepAlertOf(last: Record<string, unknown> | undefined, modelError: boolean, toolError: boolean, age: number, settleMs: number): TranscriptRead["stepAlert"] {
  return modelError || (toolError && age >= settleMs) ? (quotaVerdict(last?.error) ? "quota" as const : "error" as const) : null;
}

/** Quota verdict for a transcript error field, guarded like paseo's quotaOf: QUOTA_ERROR is
 *  module-shared (native.ts) with the DONE pattern, so home its cursor before and after the
 *  test. Coerce inside the window's try but before test(): a hostile error value whose
 *  toString re-enters or throws runs during String(), never mid-test, and the finally homes
 *  the cursor on a throwing coercion instead of stranding a poisoned cursor. */
function quotaVerdict(error: unknown): boolean {
  try {
    const coerced = String(error ?? "");
    QUOTA_ERROR.lastIndex = 0;
    return QUOTA_ERROR.test(coerced);
  } finally {
    QUOTA_ERROR.lastIndex = 0;
  }
}

/** Whether the planner step's calls include swarm_wait. Index loop: the `.some`
 * callback closed over nothing but allocated per planner step on the fused
 * transcript walk; same short-circuit, same verdicts. */
function callsSwarmWait(calls: unknown): boolean {
  if (!Array.isArray(calls)) return false;
  for (let i = 0; i < calls.length; i++) {
    const c = calls[i];
    if (isRecord(c) && c.name === "swarm_wait") return true;
  }
  return false;
}

/** Strip a leading "[channel]" tag and following whitespace; absent tag returns text unchanged. */
function stripChannelTag(text: string): string {
  if (!text.startsWith("[channel]")) return text;
  let i = "[channel]".length;
  while (i < text.length && isWsCode(text.charCodeAt(i))) i++;
  return text.slice(i);
}

/** `?\s*$` by scanning back from the end: last non-whitespace char is `?`. No speed-up is claimed for the in-place scan (none was recorded beside an interleaved base). */
function endsWithQuestion(s: string): boolean {
  let i = s.length;
  while (i > 0 && isWsCode(s.charCodeAt(i - 1))) i--;
  return i > 0 && s.charCodeAt(i - 1) === 63;
}

/**
 * A stated board seq for a post/control line must also be positive: the swarm schema
 * (shared/swarm.ts post/control seq) is int().positive(), so a stated 0 minted a post the
 * output parse drops whole. 0 stays valid as a last_read_seq cursor (nothing read yet),
 * which is why countOf keeps allowing it and only the stated-seq mint checks > 0: a stated
 * 0 is treated as missing and takes prev+1 (or 1 for the first line).
 */
const statedSeqOf = (v: unknown): number | null => {
  const s = countOf(v);
  return s !== null && s > 0 ? s : null;
};

/**
 * Idle, step alert and tool error from one backward scan: the newest step is the first line read,
 * and the scan stops at the newest planner step (plus a DONE after a swarm_wait). A member parked
 * on swarm_wait with no DONE scans to the first planner — exactly the lines a forward parse read.
 */
function readTranscript(tail: string, age: number, settleMs: number): TranscriptRead {
  const steps = stepsBackward(tail);
  const last = steps.next().value as Record<string, unknown> | undefined;
  const modelError = last?.type === "ERROR_MESSAGE";
  const toolError = !modelError && last?.status === "ERROR";
  const stepAlert = stepAlertOf(last, modelError, toolError, age, settleMs);
  let idle: boolean | null = null;
  let activity = "";
  // Revisit the newest step when it is itself the planner step; else walk to the planner,
  // remembering whether a DONE already passed (that DONE sits after the planner). The walk
  // also carries the activity scan: it stops at the same USER_INPUT / swarm_wait /
  // labelled-planner / heading-planner exits `activityFromTranscript` does, beyond the first
  // planner when that planner yields no label, so one parse serves both readings.
  let sawDoneAfterPlan = false;
  // A USER_INPUT already passed (newer than the walk position) ends the activity scan — its
  // label/heading exits are turn-scoped — but not the idle reading, which ignores USER_INPUT
  // and still decides from the newest planner below it. Breaking on it with idle unset read a
  // parked member as working (wake_mode fallback) whenever a user message followed its planner.
  let activityEnded = false;
  let step: Record<string, unknown> | undefined = last;
  for (;;) {
    if (step !== undefined && step.type === "USER_INPUT") {
      if (idle !== null) break; // idle decided: activity scan is over (label, if any, already taken)
      activityEnded = true; // keep walking: idle still decides at the planner below
    }
    if (step !== undefined && step.type === "PLANNER_RESPONSE") {
      const calls = step.tool_calls;
      // Hoisted verbatim: the idle test below and this planner's activity exit both
      // ask the same question; one local serves both. No speed-up is claimed for
      // sharing it (none was recorded beside an interleaved base).
      const waited = Array.isArray(calls) && callsSwarmWait(calls);
      if (idle === null) {
        if (!Array.isArray(calls) || calls.length === 0) idle = true;
        else if (waited) {
          idle = sawDoneAfterPlan;
          activity = "";
          break;
        } else idle = false;
      }
      // Activity's own swarm_wait exit, on every planner the fused walk reaches: an older
      // swarm_wait planner ends the activity scan ("") even when idle was already decided by a
      // newer unlabelled planner, whose walk here continues past it. Gating this on `idle === null`
      // above labelled that older wait "Waiting for posts" where activityFromTranscript returns "".
      if (idle !== true && waited) {
        activity = "";
        break;
      }
      if (idle !== true && activity === "" && !activityEnded) {
        const list = Array.isArray(calls) ? calls : [];
        let label = "";
        for (let j = list.length - 1; j >= 0; j--) { label = describeToolCall(list[j]); if (label) break; }
        if (label) activity = label;
        else if (typeof step.thinking === "string") {
          const heading = lastHeading(step.thinking as string);
          if (heading) activity = oneLine(heading);
        }
        if (activity) break;
      }
      if (idle === true) break;
      // Unlabelled tool planner: keep walking for an older labelled planner.
    }
    if (step?.status === "DONE") sawDoneAfterPlan = true;
    const next = steps.next();
    if (next.done) break;
    step = next.value;
  }
  return { idle, stepAlert, toolError, activity };
}

/**
 * Whether a member's run has stopped, from its transcript tail (agy's own rule): the last planner
 * step called no tools, or called swarm_wait and that step's results are in. Null without a transcript.
 * shortcut: ignores agy's background-command exception (a member whose shell still runs shows waiting).
 */
export function idleFromTranscript(tail: string): boolean | null {
  let sawDoneAfterPlan = false;
  for (const step of stepsBackward(tail)) {
    if (step.type === "PLANNER_RESPONSE") {
      const calls = step.tool_calls;
      if (!Array.isArray(calls) || calls.length === 0) return true;
      if (!callsSwarmWait(calls)) return false;
      return sawDoneAfterPlan;
    }
    if (step.status === "DONE") sawDoneAfterPlan = true;
  }
  return null;
}

/**
 * agy's step failure: the newest step is a model error, or a failed tool step that is `age` ms
 * old (the transcript's last write) and so has settled. Quota when the error says so.
 */
export function alertFromTranscript(tail: string, age = 0): "error" | "quota" | null {
  // A bad clock diff must not settle a failed step instantly: non-finite or past the
  // safe-integer range (1e308, 2^53) reads as age 0. Fractional ages stay valid: they
  // are real (inspect derives age from fractional fs mtimeMs), and magnitudes up to
  // MAX_SAFE_INTEGER still settle a genuinely ancient failed step.
  if (!Number.isFinite(age) || age > Number.MAX_SAFE_INTEGER) age = 0;
  age = Math.max(0, age); // a negative clock diff (future mtime/callers) is age 0, as the fused path clamps
  const last = lastStepOf(tail);
  const modelError = last?.type === "ERROR_MESSAGE";
  if (!modelError && !(last?.status === "ERROR" && age >= STEP_ERROR_SETTLE_MS)) return null;
  return quotaVerdict(last?.error) ? "quota" : "error";
}

/** agy's own labels for its board tools. */
const BOARD_ACTIVITY: Record<string, string> = {
  swarm_wait: "Waiting for posts",
  read_board: "Reading the board",
  post_message: "Posting to the board",
};
const FILE_VERBS: Record<string, string> = { read_file: "Read", write_file: "Write", edit_file: "Edit" };

/** agy quotes some tool arguments as JSON strings. */
function unquote(v: unknown): string {
  if (typeof v !== "string") return v == null ? "" : String(v);
  const t = v.trim();
  if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) {
    try {
      return String(JSON.parse(t));
    } catch {
      return t; // not JSON after all; show it as written
    }
  }
  return t;
}

/** Last heading capture, without minting or scanning a regex: walk `**` closers
 * backward from the end and take the first whose capture (3..96 units, no `*`
 * or newline) opens at line start (start of text, or a newline in the
 * whitespace run before the opener — the `(?:^|\n)\s*` anchor) and whose
 * trailing whitespace reaches end-of-text or crosses a newline (the `\s*`
 * plus `(?=\n|$)` lookahead). Forward `exec` collected every match to keep
 * only the last; this stops at the last valid closer, so a long thinking
 * blob with its heading last costs one `lastIndexOf` instead of a full
 * regex scan. No shared `/g` state, so reentrancy needs no guard. Same
 * verdict as `/(?:^|\n)\s*\*\*([^*\n]{3,96})\*\*\s*(?=\n|$)/g` (fuzz-pinned
 * against it in tests/assets.test.ts). */
function lastHeading(text: string): string | undefined {
  const n = text.length;
  let searchEnd = n;
  while (searchEnd > 0) {
    const close = text.lastIndexOf("**", Math.min(searchEnd - 1, n - 2));
    if (close < 0) return undefined;
    let p = close + 2;
    let sawNl = false;
    while (p < n && isWsCode(text.charCodeAt(p))) {
      if (text.charCodeAt(p) === 10) sawNl = true;
      p++;
    }
    if (p >= n || sawNl) {
      // Longest valid capture at this closer: walk back from the closer over
      // non-`*`/non-newline units (stopping at the first `*` or newline, or
      // at 96 units) instead of trying every length 96..3 with a fresh inner
      // scan per length. Verdict identical: the regex capture is greedy, so
      // at a valid closer the longest admissible run (3..96, no `*`/newline)
      // bounded below by a `**` opener is the only capture that can match —
      // any shorter length's `**` opener would sit inside this run, on a
      // non-`*` unit, so it cannot open; a closer whose opener check fails
      // for the longest run fails for the run's own `*` bounds the same way.
      // The old per-length loop re-scanned the same run per closer:
      // opener-less `**` runs cost O(96 * run) per closer (measured 114 ms
      // at 128k units); this walk costs one unit per position total.
      let cs = close;
      while (cs > 0 && close - cs < 96) {
        const c = text.charCodeAt(cs - 1);
        if (c === 42 || c === 10) break;
        cs--;
      }
      if (
        close - cs >= 3 &&
        cs >= 2 &&
        text.charCodeAt(cs - 1) === 42 &&
        text.charCodeAt(cs - 2) === 42
      ) {
        const o = cs - 2;
        let anchored = o === 0;
        if (!anchored) {
          let b = o;
          let nl = false;
          while (b > 0 && isWsCode(text.charCodeAt(b - 1))) {
            if (text.charCodeAt(b - 1) === 10) nl = true;
            b--;
          }
          anchored = b === 0 || nl;
        }
        if (anchored) return text.slice(cs, close);
      }
    }
    searchEnd = close;
  }
  return undefined;
}

/** A tool call's label: board name, model summary, file verb, or tool name. */
function describeToolCall(call: unknown): string {
  if (!isRecord(call) || typeof call.name !== "string" || !call.name) return "";
  const name = call.name;
  // Own-property only: the tool name comes from the transcript, so `toString`/`constructor`
  // would otherwise hit Object.prototype and hand back a function as the activity label.
  if (Object.hasOwn(BOARD_ACTIVITY, name)) return BOARD_ACTIVITY[name]!;
  const args = isRecord(call.args) ? call.args : {};
  const summary = unquote(args.toolSummary) || unquote(args.toolAction);
  if (summary) return oneLine(summary);
  const verb = Object.hasOwn(FILE_VERBS, name) ? FILE_VERBS[name] : undefined;
  const file = verb ? unquote(args.Path ?? args.AbsolutePath ?? args.TargetFile) : "";
  if (file && verb) return `${verb} ${basename(file)}`;
  if (name === "code_search" && args.Query) return oneLine(`Search ${unquote(args.Query)}`);
  if (name === "swarm" && args.action) return oneLine(`swarm ${unquote(args.action)} ${unquote(args.name)}`);
  return name;
}

/**
 * What a member is doing in its current turn (agy's rule): the newest planner step since the turn
 * began (user input or a swarm_wait batch) that names a tool, else its last bold thinking heading.
 * shortcut: reads only the transcript tail, so a turn that started before it shows "".
 */
export function activityFromTranscript(tail: string): string {
  return activityOfSteps(stepsBackward(tail));
}

function activityOfSteps(steps: Iterable<Record<string, unknown>>): string {
  for (const step of steps) {
    if (step.type === "USER_INPUT") return "";
    if (step.type !== "PLANNER_RESPONSE") continue;
    const calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
    if (callsSwarmWait(calls)) return "";
    let label = "";
    for (let j = calls.length - 1; j >= 0; j--) { label = describeToolCall(calls[j]); if (label) break; }
    if (label) return label;
    const heading = typeof step.thinking === "string" ? lastHeading(step.thinking) : undefined;
    if (heading) return oneLine(heading);
  }
  return "";
}

/** A narrator or monitor (agy role workers), by role or, on older boards, by name. */
function isSupport(name: string, role: string): boolean {
  return (role !== "" && role !== "worker" && !COORD_ROLE.test(role)) || SUPPORT_NAME.test(name);
}

interface MemberRun {
  readonly idle: boolean | null;
  readonly alert: Member["alert"];
  readonly activity: string;
}
const NO_RUN: MemberRun = { idle: null, alert: null, activity: "" };

/**
 * Where the narrator's view.json is and its text (null when absent), its view.html (null when
 * absent or too large), and which `file` action targets may be shown.
 */
type ViewSource = (narratorConversation: string | undefined) => {
  path: string;
  text: string | null;
  html: string | null;
  fileOk: (target: string) => boolean;
};

/** Cap for a "whole" read: board/members/view are re-read on every watcher refresh, so one huge file must not allocate without bound. */
const WHOLE_MAX_BYTES = 1024 * 1024;

/**
 * Unzeroed buffer for a read capped at `len` bytes: every byte decoded is written by the
 * readSync loop that fills it (both callers decode only buf[0..off)), so Buffer.alloc's
 * zero-fill buys nothing on the 1 MiB whole-read cap. No speed-up figure is claimed for
 * the unzeroed form (none was recorded beside an interleaved base); what is pinned is
 * that the bytes past `off` are never read and a short read decodes as-is.
 */
function allocBuf(len: number): Buffer {
  return Buffer.allocUnsafe(len);
}

/** Bounded whole-file read: reads at most `max` bytes from the head (view/plan cap at VIEW_MAX_BYTES). */
function readBoundedOrNull(path: string, max: number): { text: string; size: number } | null {
  return readFileOrNull(path, "head", max);
}

/**
 * Reads a file through one open handle, so a concurrent writer (agy appends transcripts/board
 * and rewrites members/view mid-read) cannot change the size between the guard and the read.
 * Returns null when the file is absent (or vanished mid-read); callers keep their last good
 * parse until the next read. Short reads are decoded as-is: a torn tail line is skipped by
 * the parsers. "whole" reads stop at WHOLE_MAX_BYTES: the truncated text parses as the
 * oversized/unparseable case callers already handle (last good parse / null).
 */
function readFileOrNull(path: string, mode: "head" | "tail" | "whole", max: number): { text: string; size: number; bytesRead: number; mtimeMs: number } | null {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch {
    return null;
  }
  try {
    const st = fstatSync(fd);
    const size = st.size;
    const len = mode === "whole" ? Math.min(size, WHOLE_MAX_BYTES) : Math.min(size, max);
    const buf = allocBuf(len);
    let off = 0;
    while (off < len) {
      const n = readSync(fd, buf, off, len - off, mode === "tail" ? size - len + off : off);
      if (n <= 0) break; // shrunk under us: decode what arrived
      off += n;
    }
    return { text: buf.toString("utf8", 0, off), size, bytesRead: off, mtimeMs: st.mtimeMs };
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

export function parseAgySwarm(
  id: string,
  membersJson: string,
  boardJsonl: string,
  runOf: (conversationId: string, info?: { killed: boolean; support: boolean }) => MemberRun = () => NO_RUN,
  viewSource?: ViewSource,
  /** The coordinator's plan.json text; "" when absent. */
  planJson = "",
): Swarm | null {
  let roster: unknown;
  try {
    roster = JSON.parse(membersJson);
  } catch {
    return null; // members.json mid-write; the next read gets it whole
  }
  if (!isRecord(roster) || !isRecord(roster.members)) return null;
  const entries = Object.entries(roster.members as Record<string, RosterMember>);
  // Names and the support verdict in one indexed pass: the two map walks (one
  // fresh string array, one fresh [name, bool] tuple array per parse) read the
  // same entries back-to-back on every watcher refresh. Same order, same map.
  const names: string[] = new Array(entries.length);
  const supportOf = new Map<string, boolean>();
  for (let ei = 0; ei < entries.length; ei++) {
    names[ei] = entries[ei]![0];
    supportOf.set(entries[ei]![0], isSupport(entries[ei]![0], entries[ei]![1].role ?? ""));
  }

  const lines: { seq: number; agent: string; text: string; raw: Record<string, unknown>; control: Control | null }[] = [];
  // Line texts in line order, pushed in the same mint loop below: channelBoard
  // reads texts[i] for every line, and a post-mint `lines.map((l) => l.text)`
  // re-walked the whole board (one closure + one fresh string array per parse,
  // paid on every watcher refresh) to rebuild an array this loop already held.
  // No speed-up figure is claimed for the fused push (none was recorded beside
  // an interleaved base); what is pinned is that texts[i] stays lines[i].text
  // verbatim, tag-stripped for control lines exactly as minted.
  // `lineTexts` is read only on the control lane below (`channelBoard` and
  // the fused sweep gate on it); on a control-free board the array is never
  // read, so its per-line pushes were work that cannot reach the output.
  // `lineTextsLive` flips when the first control line mints, and the mint
  // loop backfills the prefix built so far in that same pass — same elements,
  // same order, verbatim strings — so the sweep still reads lines[i].text
  // verbatim for every line. The `hasControl` verdict is unchanged: it is
  // set on that same mint.
  const lineTexts: string[] = [];
  let lineTextsLive = false;
  // postIndexByLine[i] = index of line i in `posts`, or -1 for a control line. Built during the
  // posts pass below so `unreadOf` needs no per-member prefix rescan.
  const postIndexByLine: number[] = [];
  // prevSeq is lines.at(-1)?.seq re-read below; carried as a local so the parse
  // loop does not re-fetch the tail element per line.
  let prevSeq: number | undefined;
  // The mint loop below reads each line's control verdict exactly when it is
  // minted, so the `hasControl` the channel sweep needs is a fact recorded
  // there instead of a second walk over `lines` after mint, and the roster
  // channel records it gates are built only on that sweep's own lane: a
  // control-free board (the common shape) pays neither the records nor the
  // walk. Same verdict verbatim — `hasControl` is true iff some minted line
  // carried a control — pinned by the channel/control parse tests.
  let hasControl = false;
  const maxSafeSeq = Number.MAX_SAFE_INTEGER;
  // Walk lines in place instead of materialising split("\n"): same segments in
  // the same order (including a trailing empty one, skipped below as before),
  // paid per watcher refresh without one fresh string array for the board.
  for (let lineStart = 0; lineStart <= boardJsonl.length; ) {
    const nl = boardJsonl.indexOf("\n", lineStart);
    const lineEnd = nl < 0 ? boardJsonl.length : nl;
    const line = boardJsonl.slice(lineStart, lineEnd);
    lineStart = nl < 0 ? boardJsonl.length + 1 : nl + 1;
    if (!line) continue;
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      continue; // a torn last line while agy appends
    }
    if (!isRecord(raw) || typeof raw.agent !== "string" || typeof raw.text !== "string") continue;
    // Seqs must stay unique, monotone and safe (they are map keys and unread cursors): a
    // missing/invalid seq got lines.length+1, which repeats after an explicit seq and goes
    // backwards after a torn/invalid line that never entered `lines`, so any non-increasing
    // seq takes prev+1. Past MAX_SAFE_INTEGER prev+1 stops advancing (2^53+1 rounds back), so
    // the line is dropped instead of minting a duplicate/unsafe seq.
    const stated = statedSeqOf(raw.seq);
    if (prevSeq !== undefined && prevSeq >= maxSafeSeq && (stated === null || stated <= prevSeq)) continue;
    const seq = stated !== null && (prevSeq === undefined || stated > prevSeq) ? stated : (prevSeq ?? 0) + 1;
    prevSeq = seq;
    const control = controlOf(raw);
    if (control) hasControl = true;
    // Only control lines read the tag-stripped text (posts pass keeps raw.text
    // verbatim; mentions/channel scans read it as-is), so strip once here at
    // mint instead of a startsWith scan per line deferred to the post pass.
    const text = control ? stripChannelTag(raw.text) : raw.text;
    if (control && !lineTextsLive) {
      lineTextsLive = true;
      for (let li = 0; li < lines.length; li++) lineTexts.push(lines[li]!.text);
    }
    lines.push({ seq, agent: raw.agent, text, raw, control });
    if (lineTextsLive) lineTexts.push(text);
  }
  // One fused sweep for recipients + channel history: the two separate sweeps each
  // re-walked the whole board (effectiveSetsAt + channelScan) per parse, and this
  // parse runs on every watcher refresh. `sets` is null exactly when no control
  // line exists, the verdict memberChannels gave. That verdict was recorded in
  // the mint loop above (`hasControl`), so no second walk over `lines` decides
  // it, and the roster channel records are built only on the sweep's lane
  // (below): a control-free board (the common shape) pays no rosterChannels
  // array and no per-member `channels` filter at all. channelBoard's
  // no-control lane then only fills the recipients array: skipping its call
  // on control-free boards keeps both outputs identical — `channelBoard`
  // returns null-filled recipients and null sets there. Control boards take
  // the fused sweep with `lineTexts`, built during the mint loop above.
  // Roster channel records in the same indexed pass shape: one preallocated
  // array, and each member's stored channel list filtered inline (same string
  // members, same order) instead of a map walk plus a filter closure per member.
  const rosterChannels = !hasControl
    ? null
    : (() => {
        const recs: { name: string; role: string; stored: string[] | null }[] = new Array(entries.length);
        for (let ei = 0; ei < entries.length; ei++) {
          const [name, m] = entries[ei]!;
          let stored: string[] | null = null;
          if (Array.isArray(m.channels)) {
            stored = [];
            for (const c of m.channels) if (typeof c === "string") stored.push(c);
          }
          recs[ei] = { name, role: m.role ?? "", stored };
        }
        return recs;
      })();
  const channel = rosterChannels
    ? channelBoard(lines, lineTexts, rosterChannels)
    : { recipients: new Array<null>(lines.length).fill(null) as (string[] | null)[], sets: null };
  const viaChannel = channel.recipients;
  const setsAt = channel.sets;
  // Mention needles depend only on the roster; build once for every post (same needles as mentionsOf).
  const mentionHit = mentionNeedlesOf(names);
  const mentionNeedles = mentionHit.needles;
  const mentionPrefixes = mentionHit.prefixNeedles;
  const mentionIndex = mentionIndexOf(names, mentionNeedles, mentionPrefixes);
  const posts: Post[] = [];
  const controls: ControlLine[] = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!;
    const time = typeof l.raw.time === "string" ? l.raw.time : "";
    const channel = typeof l.raw.channel === "string" && l.raw.channel !== MAIN_CHANNEL ? l.raw.channel : "";
    if (l.control) {
      controls.push({ seq: l.seq, from: l.agent, text: l.text, time, channel });
      postIndexByLine.push(-1);
      continue;
    }
    // The post text is read once for the mention scan and once for the post
    // record below; one local serves both, verbatim (no re-read of l.text).
    const text = l.text;
    const named = mentionsWithNeedles(text, names, l.agent, mentionNeedles, mentionPrefixes, mentionIndex);
    // Inline form of the old filter: same membership, same order (the source list
    // order), no per-post closure allocation and no `includes` rescan per kept name
    // beyond the one membership test the filter already paid. Like agy's graph,
    // narrators and monitors are not counted as reached.
    const viaSrc = viaChannel[i] ?? [];
    // Set membership is exact `includes` for these strings (no duplicates in
    // `named.to`: one push per roster index), hoisted out of the per-candidate
    // scan so a wide viaSrc pays one probe per candidate, not a rescan of
    // `named.to` per candidate. Built only when both sides are non-empty.
    const namedTo = named.to;
    const namedSet = viaSrc.length > 0 && namedTo.length > 0 ? new Set(namedTo) : null;
    const agent = l.agent;
    const via: string[] = [];
    for (const n of viaSrc) {
      if (n === agent || (namedSet ? namedSet.has(n) : namedTo.includes(n)) || supportOf.get(n)) continue;
      via.push(n);
    }
    posts.push({
      seq: l.seq,
      from: agent,
      ...named,
      via,
      text,
      time,
      brief: l.raw.kind === "brief",
      channel,
    });
    postIndexByLine.push(posts.length - 1);
  }

  // `prevSeq` is `lines.at(-1)?.seq` verbatim (the mint loop above assigns it
  // per minted line and never after), so the head needs no tail re-read here.
  const head = prevSeq ?? 0;
  // One backward pass: each member's last post text, as posts.findLast per member would find it.
  // Ghost (non-roster) posters never fill the map: counting them toward the
  // names.length stop cut the walk short and a roster member behind that
  // many ghosts read last "" instead of its own last post.
  const nameSet = new Set(names);
  const lastPostOf = new Map<string, string>();
  for (let pi = posts.length - 1; pi >= 0 && lastPostOf.size < names.length; pi--) {
    const p = posts[pi]!;
    if (nameSet.has(p.from) && !lastPostOf.has(p.from)) lastPostOf.set(p.from, p.text);
  }
  // Coordinator in one pass over the roster (role match, else conversation-id match).
  const convTail = id.split(":").pop();
  let coordinator = names[0] ?? "coordinator";
  let byRole: string | undefined;
  let byConv: string | undefined;
  for (const [n, m] of entries) {
    if (byRole === undefined && COORD_ROLE.test(m.role ?? "")) byRole = n;
    if (byConv === undefined && m.conversation_id === convTail) byConv = n;
    if (byRole !== undefined && byConv !== undefined) break;
  }
  coordinator = byRole ?? byConv ?? coordinator;
  // Indexed pass in place of entries.map (no per-member closure); entries is
  // a local array built this parse, so index reads are exact.
  const members: Member[] = new Array(entries.length);
  for (let ei = 0; ei < entries.length; ei++) {
    const name = entries[ei]![0];
    const m = entries[ei]![1];
    const support = supportOf.get(name) ?? false;
    const run = m.conversation_id ? runOf(m.conversation_id, { killed: Boolean(m.killed), support }) : NO_RUN;
    const state = stateOf(m, run.idle);
    const read = countOf(m.last_read_seq);
    const last = lastPostOf.get(name) ?? "";
    // One setsAt lookup serves both fields below (unread's sets argument and
    // the channels array) instead of two map lookups per member per parse.
    // Same returned array (or undefined), verbatim.
    const memberSets = setsAt?.get(name) ?? null;
    members[ei] = {
      name,
      role: m.role ?? "",
      model: m.model ?? "",
      state,
      last,
      agentId: null,
      provider: "antigravity",
      native: false,
      // agy's "Needs you": the coordinator stopped on a reply that asks the user something.
      needsYou: name === coordinator && state === "waiting" && endsWithQuestion(last),
      support,
      // agy raises no system alerts for narrators and monitors.
      alert: state === "killed" || support ? null : run.alert,
      activity: state === "working" ? run.activity : "",
      unread: read === null ? null : unreadOf(name, read, head, memberSets, lines, posts, postIndexByLine),
      channels: setsAt ? [...(memberSets?.at(-1) ?? [])] : null,
    };
  }
  const title = typeof roster.title === "string" && roster.title ? roster.title : "Antigravity swarm";
  const source = viewSource?.(narratorConversation(entries));
  const overview = source ? readView(source.path, source.text, nameSet, head, source.fileOk) : null;
  let plan: Swarm["plan"] = null;
  try {
    plan = planJson ? sanitizePlan(JSON.parse(planJson), nameSet) : null;
  } catch {
    plan = null; // mid-write or not JSON; the next read gets it whole
  }
  return {
    id,
    source: "antigravity",
    title,
    workspace: AGY_WORKSPACE,
    coordinator,
    members,
    posts,
    controls,
    overview,
    plan,
    narratorPage: source?.html ?? null,
    canSend: coordinatorConversation(id) !== null,
  };
}

/**
 * Lines past a member's read cursor that count as unread, as agy counts them: without channels,
 * everything past the cursor; with them, posts (never channel lines) the member sees with its
 * channel set at that line: main, its own, a subscribed channel, or one naming it, @all or an
 * @#channel it is in.
 */
function unreadOf(
  name: string,
  read: number,
  head: number,
  setsAt: readonly (readonly string[])[] | null,
  lines: readonly { seq: number }[],
  posts: readonly Post[],
  postIndexByLine?: readonly number[],
): number {
  if (!setsAt) return Math.max(0, head - read);
  // Lines are in board order, so posts past the read cursor are a suffix: binary-search its
  // start instead of scanning (and map-looking-up) the consumed prefix for every member.
  // `setsAt` stays indexed by line, so the suffix walk carries the line index along.
  // `postIndexByLine` (built once per parse) replaces the per-member prefix rescan that
  // walked posts[0..pi] to find where the suffix starts.
  let from = 0;
  let to = lines.length;
  while (from < to) {
    // from + (to-from)/2, not (from+to)>>1: >> truncates to int32, negative once from+to passes 2^31.
    const mid = from + Math.floor((to - from) / 2);
    if ((lines[mid]?.seq ?? Number.POSITIVE_INFINITY) <= read) from = mid + 1;
    else to = mid;
  }
  let count = 0;
  let pi: number;
  if (postIndexByLine) {
    // Suffix start: the first post at or after `from` (postIndexByLine is -1 for control lines).
    pi = from < lines.length ? postIndexByLine[from]! : posts.length;
    if (pi < 0) {
      // from points at a control line: advance to the next post.
      let j = from + 1;
      while (j < lines.length && postIndexByLine[j]! < 0) j++;
      pi = j < lines.length ? postIndexByLine[j]! : posts.length;
    }
  } else {
    pi = 0;
    for (let i = 0; i < from; i++) if (posts[pi]?.seq === lines[i]?.seq) pi++;
  }
  for (let i = from; i < lines.length; i++) {
    const idx = postIndexByLine ? postIndexByLine[i]! : -2;
    let p: Post | undefined;
    if (postIndexByLine) {
      if (idx < 0) continue;
      p = posts[idx];
    } else {
      p = posts[pi];
      if (!p || p.seq !== lines[i]?.seq) continue;
      pi++;
    }
    if (!p) continue;
    // Hoisted verbatim: the `?? []` fallback allocated a fresh empty array per
    // suffix item on an inside-read-cursor lane; a shared empty reads identically
    // (sees only iterates it and never mutates it), so short-circuit verdicts are unchanged.
    const memberSets = setsAt[i] ?? EMPTY_CHANNELS;
    if (p.from === name || sees(memberSets, p.channel) || p.all || p.to.includes(name) || p.via.includes(name)) count++;
  }
  return count;
}

function stateOf(m: RosterMember, idle: boolean | null): Member["state"] {
  if (m.killed) return "killed";
  if (idle !== null) return idle ? "waiting" : "working";
  // Without a transcript, agy's own pane also falls back to wake_mode.
  return m.wake_mode === "mentions" || m.wake_mode === "anything" ? "waiting" : "working";
}

function readOrEmpty(path: string): string {
  return readFileOrNull(path, "whole", 0)?.text ?? "";
}

/** `^[\w.-]+$` by char code: \w is [A-Za-z0-9_] plus literal "." and "-". No speed-up figure is claimed for the char-code form (none was recorded beside an interleaved base); the admitted set is what the v1-conversationDirs tests pin. */
function isSafeSegment(name: string): boolean {
  if (name.length === 0) return false;
  for (let i = 0; i < name.length; i++) {
    const c = name.charCodeAt(i);
    if (!(c < 128 && ASCII_NAME_CHAR_SEG[c])) return false;
  }
  return true;
}
const ASCII_NAME_CHAR_SEG: readonly boolean[] = (() => {
  const table = new Array<boolean>(128).fill(false);
  for (const ch of "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_.-") table[ch.charCodeAt(0)] = true;
  // Freeze it like ASCII_NAME_CHAR in native.ts: this module-wide lookup
  // table classifies every brain path segment, so a stray write flipping
  // one bit would silently misclassify names everywhere. Freezing makes any
  // such write throw instead of corrupting the classification.
  return Object.freeze(table);
})();

/**
 * Conversation dirs under brain/: flat <uuid>, and remote v1/<realm>/<actor>/<id>.
 * One `withFileTypes` readdir per level carries each entry's kind, so the scan
 * pays no statSync per candidate (the old `statSync(d).isDirectory()` probe
 * before every readdir): a directory or a symlink (followed by the readdir
 * below, as statSync followed it — a link to a dir still scans, a link to a
 * file or a dangling link fails that readdir and reads as no entries) lists,
 * anything else (regular file, socket, …) is skipped without a syscall.
 * A brain that is a file or a dangling link fails the first readdir the same
 * way, so no caller-side stat gate is owed.
 */
function conversationDirs(brain: string): string[] {
  let entries;
  try {
    entries = readdirSync(brain, { withFileTypes: true });
  } catch {
    return [];
  }
  // One indexed pass (no filter+map double walk per brain scan, paid per
  // watch-list refresh): same admitted names, same order.
  const dirs: string[] = [];
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]!;
    if (CONV_ID.test(e.name)) dirs.push(join(brain, e.name));
  }
  const v1 = join(brain, "v1");
  const sub = (d: string): string[] => {
    let listed;
    try {
      listed = readdirSync(d, { withFileTypes: true });
    } catch {
      return []; // not a directory (file, dangling/dead link) or vanished; the next scan picks it up
    }
    const names: string[] = [];
    for (let i = 0; i < listed.length; i++) {
      const e = listed[i]!;
      if ((e.isDirectory() || e.isSymbolicLink()) && isSafeSegment(e.name) && e.name !== "..") names.push(e.name);
    }
    return names;
  };
  for (const realm of sub(v1)) for (const actor of sub(join(v1, realm))) for (const leaf of sub(join(v1, realm, actor))) {
    dirs.push(join(v1, realm, actor, leaf));
  }
  return dirs;
}

// shortcut: multi-machine boards (swarm.json anchors read through agy's CLI) are not read.
export function listAgySwarmDirs(root = join(homedir(), ".gemini")): { id: string; dir: string; brain: string }[] {
  let products: string[];
  try {
    products = readdirSync(root);
  } catch {
    return [];
  }
  const out: { id: string; dir: string; brain: string }[] = [];
  for (const product of products) {
    const brain = join(root, product, "brain");
    // No statSync(brain) gate: conversationDirs' first readdir already reads
    // a missing brain, a brain that is a file, and a dangling brain link as
    // no entries, so the separate stat only repeated that probe per product.
    for (const convDir of conversationDirs(brain)) {
      const dir = join(convDir, ".system_generated", "swarm");
      const conv = convDir.slice(brain.length + 1);
      if (existsSync(join(dir, "members.json"))) out.push({ id: `agy:${product}:${conv}`, dir, brain });
    }
  }
  return out;
}

export interface AgySwarmLocation {
  readonly id: string;
  readonly dir: string;
  readonly brain: string;
}

/** Parses an agy swarm id into its expected folders without touching the filesystem. */
export function parseAgySwarmId(id: string, root = join(homedir(), ".gemini")): AgySwarmLocation | null {
  const [tag, product, conv, ...rest] = id.split(":");
  if (tag !== "agy" || !product || !conv || rest.length > 0 || !isSafeSegment(product) || product.startsWith(".")) return null;
  const parts = conv.split("/");
  const flat = parts.length === 1 && CONV_ID.test(conv);
  const remote = parts.length === 4 && parts[0] === "v1" && parts.every((x) => isSafeSegment(x) && x !== "." && x !== "..");
  if (!flat && !remote) return null;
  const brain = join(root, product, "brain");
  const dir = join(brain, conv, ".system_generated", "swarm");
  return { id, dir, brain };
}

/** The folders of one swarm, straight from its id (`agy:<product>:<conversation path>`), without scanning brain/. */
export function agySwarmDir(id: string, root = join(homedir(), ".gemini")): AgySwarmLocation | null {
  const loc = parseAgySwarmId(id, root);
  return loc && existsSync(join(loc.dir, "members.json")) ? loc : null;
}

/** Size cap for one file on the Raw tab; longer files show their tail. */
const RAW_MAX_BYTES = 256 * 1024;

function readTailOf(path: string, max: number): { text: string; truncated: boolean } | null {
  const got = readFileOrNull(path, "tail", max);
  // bytesRead < len (the bytes this read set out to return: min(size, max)) means the
  // file shrank under the read — text that is NOT the file's tail, however honest the
  // fstat size looked. `size > max` alone read that as untruncated (a shrunk-to-""
  // read returned truncated:false), so the Raw chip claimed a whole file it never got.
  return got ? { text: got.text, truncated: got.size > max || got.bytesRead < Math.min(got.size, max) } : null;
}

function transcriptPath(brain: string, conv: string): string {
  return join(brain, conv, ".system_generated", "logs", "transcript.jsonl");
}

/** The narrator's view.json candidates, preferred first: in the swarm dir, else in its own swarm_view dir. */
function viewCandidates(dir: string, brain: string, narratorConv: string | undefined): string[] {
  const local = join(dir, "view.json");
  if (!narratorConv || !CONV_ID.test(narratorConv)) return [local];
  return [local, join(brain, narratorConv, "swarm_view", "view.json")];
}

/**
 * Reads the first candidate that opens: the probe is the read's own open, so a
 * view.json created in the swarm dir between deciding and reading cannot be
 * shadowed by a stale narrator-dir view (the existsSync-then-read TOCTOU), and
 * a local view deleted mid-decision falls through the same way. Size rides
 * along so oversized handling matches the single-path read.
 */
function readViewFile(dir: string, brain: string, narratorConv: string | undefined, max: number): { path: string; got: { text: string; size: number } | null } {
  const candidates = viewCandidates(dir, brain, narratorConv);
  for (const path of candidates) {
    const got = readBoundedOrNull(path, max);
    if (got) return { path, got };
    // Fall through only when the candidate is absent: an existing but unreadable
    // local view (transient fd exhaustion mid-refresh) must keep the last good
    // parse, not be replaced by the narrator dir's older view.
    if (existsSync(path)) return { path, got: null };
  }
  return { path: candidates.at(-1)!, got: null };
}

interface AgySwarmInspection {
  readonly swarm: Swarm | null;
  /** Whether members.json existed on disk (distinguishes a deleted swarm from a mid-write torn file). */
  readonly exists: boolean;
  /** Live (non-killed) member conversation UUIDs whose transcript.jsonl feed state/alerts. */
  readonly memberConvs: readonly string[];
  /** Narrator conversation UUID when its view may live under <brain>/<narrator>/swarm_view. */
  readonly narratorConv: string | undefined;
  /** Earliest epoch ms when a working member goes stuck or a failed tool step settles; null when no timer is needed. */
  readonly nextDeadlineMs: number | null;
}

export interface InspectOptions {
  readonly stuckMs?: number | undefined;
  readonly settleMs?: number | undefined;
}

/** Warn-once latch for the negative-`now` deadline-cap substitution in inspectAgySwarm below: that cap is priced from the wall clock, not the caller's `now`, so the substitution must name itself once (as timers.ts/narrator.tsx do for theirs) instead of reading as priced from `now`. */
let negNowCapWarned = false;

/** Reads one agy swarm folder and returns the swarm, paths and next clock deadline a watcher needs. */
export function inspectAgySwarm(
  { id, dir, brain }: AgySwarmLocation,
  now = Date.now(),
  options?: InspectOptions,
): AgySwarmInspection {
  now = saneNow(now);
  const membersPath = join(dir, "members.json");
  // One open carries both the roster text and the exists verdict: a separate existsSync
  // raced a concurrent writer's create/delete, so a file deleted after the check read as
  // exists:true with an empty parse (the watcher held it as torn instead of gone).
  const membersGot = readFileOrNull(membersPath, "whole", 0);
  if (!membersGot) {
    return { swarm: null, exists: false, memberConvs: [], narratorConv: undefined, nextDeadlineMs: null };
  }
  const membersJson = membersGot.text;
  const stuckMs = spanMs(options?.stuckMs, STUCK_MS);
  const settleMs = spanMs(options?.settleMs, STEP_ERROR_SETTLE_MS);
  const memberConvs: string[] = [];
  let narratorConv: string | undefined;
  let nextDeadlineMs: number | null = null;
  const noteDeadline = (at: number) => {
    // Floor to integer ms: mtimeMs is fractional, and the watcher only arms
    // safe-integer deadlines, so a fractional epoch would silently disarm it.
    // A deadline past the safe-integer range (`mtimeMs + span` where a corrupt
    // far-future mtime lands beyond 2^53, or a non-finite sum) would read as
    // armable here and disarm in the watcher (`valid - now` overflows to
    // Infinity): only deadlines within MAX_TIMER_MS of `now` can ever fire.
    // mtime ahead of `now` (clock skew, age clamped to 0 above) is likewise
    // unarmable as-is — cap its deadline at the armable horizon from `now`,
    // where the watcher re-reads and re-decides, instead of a far-future
    // epoch it drops outright (a working member on a skewed clock then
    // never goes stuck). A pre-epoch deadline (whole < 0: a pre-1970 mtime
    // whose absurd-age guard above read age as 0, so a caller does note one)
    // caps at the epoch instead of dropping: dropped, that lane armed no
    // deadline and the member never crossed stuck/settle on the clock alone;
    // at 0 the watcher fires at once and re-reads under the real clock.
    // A non-finite sum still decides nothing and drops.
    if (!Number.isFinite(at)) return;
    const whole = Math.floor(at);
    // `now` itself can be a negative safe integer (saneNow accepts any safe
    // integer): cap from the wall clock then, or `now + MAX_TIMER_MS` lands
    // near the epoch and reads as a deadline long past. The substitution
    // prices this one deadline from a different clock than every age above,
    // so it names itself once: silent, the capped deadline read as priced
    // from the caller's `now` and decided a stuck/settle arrival it never
    // measured. The cap arithmetic is unchanged; only the naming is added.
    let capFrom = now;
    if (capFrom < 0) {
      capFrom = Date.now();
      if (!negNowCapWarned) {
        negNowCapWarned = true;
        console.error("agy: negative now prices the deadline cap from the wall clock (decides nothing from now); refusing to read the cap as now-based");
      }
    }
    // Saturate the cap: `capFrom + MAX_TIMER_MS` past MAX_SAFE_INTEGER (a safe-integer
    // `now` near 2^53, which saneNow admits) rounds to an unsafe double the watcher
    // refuses as unarmable, silently disarming the deadline this cap exists to arm,
    // and an unsafe `whole` (a corrupt far-future mtime past 2^53) reaching the
    // pass-through branch is likewise not an exact deadline. Clamp at
    // MAX_SAFE_INTEGER instead, the largest deadline that stays exactly
    // representable; the subtraction needs no guard of its own, as `whole - capFrom`
    // of two finite values stays finite and exact enough to order against the cap.
    const capped = whole < 0 ? 0 : whole - capFrom > MAX_TIMER_MS || !Number.isSafeInteger(whole) ? Math.min(capFrom + MAX_TIMER_MS, Number.MAX_SAFE_INTEGER) : whole;
    if (nextDeadlineMs === null || capped < nextDeadlineMs) nextDeadlineMs = capped;
  };
  // Members' conversations are flat uuids beside the coordinator's.
  const runOf = (conv: string, info?: { killed: boolean; support: boolean }): MemberRun => {
    if (!CONV_ID.test(conv)) return NO_RUN;
    // A killed member's run reading is discarded wholesale by parseAgySwarm
    // (state "killed", alert null, activity ""), so skip its transcript tail
    // read and backward scan on every watcher refresh: no speed-up figure is
    // claimed for skipping the read (none was recorded beside an interleaved
    // base); the skip is what the memberConvs verdict pins — a killed conv
    // never enters memberConvs, so it is never re-read as a live transcript.
    if (info?.killed) return NO_RUN;
    memberConvs.push(conv);
    const path = transcriptPath(brain, conv);
    // One open+fstat carries the tail and its mtime: a separate statSync(path) could read the
    // mtime of a newer append (or throw ENOENT) while `tail` is from the older snapshot.
    const got = readFileOrNull(path, "tail", TRANSCRIPT_TAIL_BYTES);
    const tail = got?.text ?? "";
    const hasFile = got !== null;
    const mtimeMs = got?.mtimeMs ?? 0;
    // A future mtime (clock skew) is age 0, not a negative age that postpones the deadline by that much.
    // An age past the safe-integer range (a safe-integer `now` near 2^53 minus a pre-1970
    // mtimeMs rounds past it) is a corrupt clock diff, not an elapsed time: read it as 0
    // (unsettled, deadline armed below), exactly as alertFromTranscript guards its own age,
    // instead of settling a failed step and flagging stuck at once with no deadline armed.
    const rawAge = hasFile ? Math.max(0, now - mtimeMs) : 0;
    const age = Number.isFinite(rawAge) && rawAge <= Number.MAX_SAFE_INTEGER ? rawAge : 0;
    const { idle, stepAlert, toolError, activity } = readTranscript(tail, age, settleMs);
    const alert = stepAlert ?? (idle === false && age > stuckMs ? "stuck" : null);
    if (hasFile && !info?.killed && !info?.support) {
      if (toolError && age < settleMs) noteDeadline(mtimeMs + settleMs + DEADLINE_PAD_MS);
      else if (idle === false && alert === null && age <= stuckMs) noteDeadline(mtimeMs + stuckMs + DEADLINE_PAD_MS);
    }
    return { idle, alert, activity };
  };
  const viewSource: ViewSource = (conv) => {
    narratorConv = conv;
    const { path, got: viewGot } = readViewFile(dir, brain, conv, VIEW_MAX_BYTES);
    // `brainFile` re-resolves `brain` (realpathSync) per file-action target;
    // readView checks several per parse, so resolve the root once per inspect
    // and reuse it: same resolved root per target, one syscall instead of N.
    const brainRoot = brainFileRoot(brain);
    const fileOk = (target: string) => brainRoot !== null && brainFileResolved(brainRoot, target) !== null;
    const htmlPath = join(dirname(path), "view.html");
    const htmlGot = readBoundedOrNull(htmlPath, VIEW_MAX_BYTES);
    const html = htmlGot && htmlGot.size <= VIEW_MAX_BYTES ? htmlGot.text : null;
    if (!viewGot) return { path, text: null, html, fileOk };
    // An oversized file reads as unparseable, so the last good parse stays.
    return { path, text: viewGot.size > VIEW_MAX_BYTES ? "" : viewGot.text, html, fileOk };
  };
  const planPath = join(dir, "plan.json");
  const planGot = readBoundedOrNull(planPath, VIEW_MAX_BYTES);
  const planJson = planGot && planGot.size <= VIEW_MAX_BYTES ? planGot.text : "";
  const swarm = parseAgySwarm(id, membersJson, readOrEmpty(join(dir, "board.jsonl")), runOf, viewSource, planJson);
  return { swarm, exists: true, memberConvs, narratorConv, nextDeadlineMs };
}

export function readAgySwarms(root?: string, only?: string, now = Date.now()): Swarm[] {
  const dirs = only === undefined ? listAgySwarmDirs(root) : [agySwarmDir(only, root)].filter((d) => d !== null);
  return dirs.flatMap((loc) => {
    const { swarm, exists } = inspectAgySwarm(loc, now);
    if (!swarm && exists) {
      // members.json exists but did not parse (mid-write torn, same case the watcher holds
      // its last good snapshot for): the swarm is dropped from this one-shot read. Name it,
      // so a swarm vanishing from the list reads as this undecided read and not as deleted.
      console.error(`agy: swarm ${loc.id} did not parse on this read; omitting it (decides nothing; next read gets it whole)`);
    }
    return swarm ? [swarm] : [];
  });
}

const PATH_MAX = 4096;

/**
 * agy's allow-list for view.json `file` actions: an absolute path with no "." or ".." segments and
 * no %, NUL or backslash that resolves, symlinks followed, to a regular file under `brain`.
 * Returns the resolved path, or null.
 */
/** Resolved `brain` root for `brainFile`, or null when it cannot resolve. */
function brainFileRoot(brain: string): string | null {
  try {
    return realpathSync(brain);
  } catch {
    return null;
  }
}

/** Target half of `brainFile` against an already-resolved root (the `realpathSync(brain)` hoist for callers checking several targets). */
function brainFileResolved(root: string, target: string): string | null {
  if (!target || target.length > PATH_MAX || !isAbsolute(target)) return null;
  // One pass carries both scans verbatim: the banned-char test and the
  // dot-segment boundaries read the same unit once, instead of walking
  // every target unit twice. The segment close at i still fires before
  // the banned-char return at i only when c is '/', which is never banned,
  // so no refusal order changes.
  {
    let segStart = 0;
    for (let i = 0; i <= target.length; i++) {
      if (i !== target.length) {
        const c = target.charCodeAt(i);
        if (c === 0x25 || c === 0 || c === 0x5c) return null;
        if (c !== 47) continue;
      }
      const segLen = i - segStart;
      if ((segLen === 1 && target.charCodeAt(segStart) === 46) || (segLen === 2 && target.charCodeAt(segStart) === 46 && target.charCodeAt(segStart + 1) === 46)) return null;
      segStart = i + 1;
    }
  }
  try {
    const real = realpathSync(target);
    return real.startsWith(`${root}/`) && statSync(real).isFile() ? real : null;
  } catch {
    return null;
  }
}

export function brainFile(brain: string, target: string): string | null {
  // One validation+resolution path: brainFileResolved already carries the
  // banned-char and dot-segment scans, so resolving the brain root first
  // spares brainFileVerified (per file-action read) the second full-target
  // scan pair these used to repeat verbatim. Same verdicts, same order of
  // refusals (root unresolvable reads as null either way).
  const root = brainFileRoot(brain);
  return root === null ? null : brainFileResolved(root, target);
}

/**
 * `brainFile` plus the verified file's identity, captured in the same breath: the
 * returned dev/ino is the inode the allow-list check just resolved. A swap landing
 * after this check — a rename of another brain file onto the name, or a symlink
 * out — changes the inode at the name, so it cannot match this stamp. Taking the
 * stamp in a separate stat after the check would stamp the swapped-in file instead.
 */
function brainFileVerified(brain: string, target: string): { real: string; dev: number; ino: number } | null {
  const real = brainFile(brain, target);
  if (!real) return null;
  try {
    const st = statSync(real);
    if (!st.isFile()) return null;
    // The re-resolve proves the name still points at `real`; the second stat
    // then stamps that path, so ordering matters: stat-then-re-resolve could
    // stamp a swapped-in file that a later swap-back hides. Re-resolve first,
    // then stamp, then re-resolve again: only a name pointing at `real`
    // before and after the stamp can hand out a dev/ino for `real`.
    if (realpathSync(target) !== real) return null;
    const again = statSync(real);
    if (again.dev !== st.dev || again.ino !== st.ino) return null;
    if (realpathSync(target) !== real) return null;
    return { real, dev: again.dev, ino: again.ino };
  } catch {
    return null;
  }
}

/**
 * Whether the swarm's current view lists `target` as a file action. Listing is read from
 * view.json alone (plus members.json only to locate a narrator-only view), not a full
 * inspect, which also reads every member transcript tail, the whole board and plan.json
 * to rebuild state this check discards. The raw view's attention items are scanned before
 * the sanitize's roster/head/file gates: those gates decide what the Overview shows, not
 * whether the view links the file — a seq-ref-only item dropped at head 0 under the
 * sanitized parse still links its target. The decided gate stays `brainFileVerified` +
 * `readHeadOfVerified` on the exact target string: a listed target outside brain/, or
 * swapped out from under the read, is still refused there.
 */
function viewListsFile(dir: string, brain: string, target: string): boolean {
  const membersGot = readFileOrNull(join(dir, "members.json"), "whole", 0);
  if (!membersGot) return false;
  let roster: unknown;
  try {
    roster = JSON.parse(membersGot.text);
  } catch {
    return false;
  }
  if (!isRecord(roster) || !isRecord(roster.members)) return false;
  const entries = Object.entries(roster.members as Record<string, RosterMember>);
  const { got: viewGot } = readViewFile(dir, brain, narratorConversation(entries), VIEW_MAX_BYTES);
  if (!viewGot || viewGot.size > VIEW_MAX_BYTES) return false;
  let view: unknown;
  try {
    view = JSON.parse(viewGot.text);
  } catch {
    return false;
  }
  if (!isRecord(view) || !Array.isArray(view.attention)) return false;
  for (const item of view.attention) {
    if (!isRecord(item) || !Array.isArray(item.actions)) continue;
    for (const action of item.actions) {
      if (isRecord(action) && action.type === "file" && action.target === target) return true;
    }
  }
  return false;
}

/** Reads a view.json `file` action's target, only while the swarm's current view lists it. */
export function agyViewFile(id: string, target: string, root?: string): { name: string; text: string; truncated: boolean } {
  const hit = agySwarmDir(id, root);
  const listed = hit ? viewListsFile(hit.dir, hit.brain, target) : false;
  const verified = hit && listed ? brainFileVerified(hit.brain, target) : null;
  if (!verified) throw new Error("That file is not one the narrator's view links to.");
  const file = readHeadOfVerified(hit!.brain, verified.real, verified);
  return { name: basename(verified.real), ...file };
}

/**
 * Reads head bytes from one open handle, refusing when the name was swapped between
 * the allow-list check and the open. `brainFileVerified` stamped the inode it
 * verified; a concurrent writer swapping that name (symlink out of `brain`, or a
 * rename of another brain file onto it) after the check must not redirect the read.
 * Matching fstat-after-open against that stamp proves the handle is the verified
 * file — a re-check of the path name alone would pass after a swap-back while the
 * handle still held the swapped-in inode, and a fresh stat taken here would stamp
 * the swapped-in file instead. A swap after open cannot change the handle's
 * inode. Mismatches retry briefly (the swap may settle) then refuse.
 */
function readHeadOfVerified(brain: string, path: string, verified: { dev: number; ino: number }): { text: string; truncated: boolean } {
  const refuse = (): never => {
    throw new Error("That file is not one the narrator's view links to.");
  };
  for (let attempt = 0; attempt < 3; attempt++) {
    let fd: number;
    try {
      fd = openSync(path, "r");
    } catch {
      throw new Error("That file is not one the narrator's view links to.");
    }
    try {
      const opened = fstatSync(fd);
      // The handle must be the inode `brainFile` verified moments ago. Matching a
      // fresh stat taken here would only prove self-consistency: a name swapped in
      // after the check (rename of another brain file onto `path`, or a symlink
      // out) stats and opens consistently and reads the wrong file. A mismatch
      // retries briefly (the swap may settle back) then refuses.
      if (!opened.isFile() || opened.dev !== verified.dev || opened.ino !== verified.ino) continue;
      let real: string;
      let root: string;
      try {
        real = realpathSync(path);
        root = realpathSync(brain);
      } catch {
        throw new Error("That file is not one the narrator's view links to.");
      }
      if (!real.startsWith(`${root}/`)) continue;
      const len = Math.min(opened.size, RAW_MAX_BYTES);
      const buf = allocBuf(len);
      let off = 0;
      while (off < len) {
        const n = readSync(fd, buf, off, len - off, off);
        if (n <= 0) break;
        off += n;
      }
      // Same short-read honesty as readTailOf: bytes past `off` never arrived (the
      // file shrank under the read), so claiming untruncated from fstat size alone
      // would hand a torn prefix out as the whole verified file.
      return { text: buf.toString("utf8", 0, off), truncated: opened.size > RAW_MAX_BYTES || off < len };
    } finally {
      closeSync(fd);
    }
  }
  return refuse();
}

/** members.json, board.jsonl and the narrator's view.json of one agy swarm, for the Raw tab. */
export function agyRawFiles(id: string, root?: string): { name: string; text: string; truncated: boolean }[] {
  const hit = agySwarmDir(id, root);
  if (!hit) return [];
  // One tail read of members.json serves both the Raw chip and the narrator lookup; a second
  // whole-file read + parse only to find the narrator paid a full extra read per Refresh.
  // The tail text alone cannot serve the lookup when the file exceeds the cap: its truncated
  // head fails to parse, the narrator is missed, and a view.json living only in the narrator's
  // swarm_view dir silently vanishes from the Raw list. Parse the bounded whole read instead
  // (the same WHOLE_MAX_BYTES cap inspectAgySwarm parses), and only when the tail is truncated.
  const membersFile = readTailOf(join(hit.dir, "members.json"), RAW_MAX_BYTES);
  let narratorConv: string | undefined;
  try {
    const members: unknown = JSON.parse(
      membersFile?.truncated ? (readFileOrNull(join(hit.dir, "members.json"), "whole", 0)?.text ?? "") : (membersFile?.text ?? ""),
    );
    const all = isRecord(members) && isRecord(members.members) ? Object.entries(members.members as Record<string, RosterMember>) : [];
    narratorConv = narratorConversation(all);
  } catch {
    narratorConv = undefined; // roster mid-write; the view is looked up in the swarm dir only
  }
  const files: { name: string; text: string; truncated: boolean }[] = [];
  if (membersFile) files.push({ name: "members.json", ...membersFile });
  const board = readTailOf(join(hit.dir, "board.jsonl"), RAW_MAX_BYTES);
  if (board) files.push({ name: "board.jsonl", ...board });
  // Tail-read candidates in preference order: a local view.json created after the
  // roster parse must win over the narrator dir, not be shadowed by it.
  for (const path of viewCandidates(hit.dir, hit.brain, narratorConv)) {
    const file = readTailOf(path, RAW_MAX_BYTES);
    if (file) {
      files.push({ name: "view.json", ...file });
      break;
    }
  }
  return files;
}
