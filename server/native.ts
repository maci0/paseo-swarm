// Provider-native subagents reach Paseo as `tool_call` timeline rows. Claude, Codex, OpenCode,
// Pi and Oh My Pi map them to detail type `sub_agent`; Grok (ACP, `spawn_subagent`),
// Antigravity (`invoke_subagent`) and `spawn_agent` calls arrive as raw tool calls,
// recognized here by name.
import { BRIEF_KEYS, RESULT_KEYS, TYPE_KEYS, UNKNOWN_INPUT_KEYS, isRecord, isWsCode } from "../shared/swarm";

type NativeStatus = "running" | "completed" | "failed" | "canceled";

interface NativeSubagent {
  readonly callId: string;
  readonly kind: string;
  readonly description: string;
  readonly status: NativeStatus;
  readonly actions: number;
  readonly time: string;
  /** Time of its newest row: the completion, once it finished. */
  readonly endTime: string;
  /** The subagent's own output, when the provider reports one. */
  readonly result: string;
}

export interface TimelineEntryLike {
  readonly item: unknown;
  readonly timestamp?: string | undefined;
  readonly turnId?: string | undefined;
}

/** Flat agy conversation id (a UUID). One definition for the server modules that parse agy folders. */
export const CONV_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** An error text that says the provider refused for quota, not a plain failure. */
export const QUOTA_ERROR = /RESOURCE_EXHAUSTED|\b429\b|quota|rate.?limit|usage limit|exhausted your capacity|exhausted.*capacity/i;

/** ASCII half of the `[\w-]` name test, by char code: a 128-entry table needs no regex exec or one-char string per character. */
export const ASCII_NAME_CHAR: readonly boolean[] = (() => {
  const table = new Array<boolean>(128).fill(false);
  for (const ch of "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-") table[ch.charCodeAt(0)] = true;
  // Shared process-wide by server/agy.ts and server/channels.ts: freeze it so no
  // importer can flip a bit and silently reclassify member/channel names everywhere.
  return Object.freeze(table);
})();

/**
 * A count the JSON and downstream arithmetic can carry exactly: a non-negative safe integer.
 * `1e999` parses to Infinity and `1e21` to an integer no double can increment exactly; flooring
 * either (or a fractional `2.9`) would silently mint a different count at this boundary, so a
 * non-integer or unsafe value is not a count. A string total like "10" is not a count either.
 * `-0` is a safe integer `>= 0`, so it would slip through as-is; `v + 0` normalises it to `0`
 * so stored counts never carry a negative zero (JSON `-0` parses to it).
 */
export const countOf = (v: unknown): number | null =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v + 0 : null;

const STATUSES: ReadonlySet<string> = new Set(["running", "completed", "failed", "canceled"]);
const SUBAGENT_TOOL = /^(spawn_subagent|invoke_subagent|spawn_agent)$/i;
/** Claude sends to a running subagent; Paseo maps it to sub_agent without naming the target. */
const CONTINUE_TOOL = "SendMessage";
const isContinue = (name: string) => name === CONTINUE_TOOL;
/** Lowercase names run in the loops below; the regex stays the test for odd casing.
 *  The fast probes are exact: each lowercase name shares its first letter's
 *  code with the regex (s/i), so a name starting with anything else cannot
 *  match the anchored alternation and skips the exec, while a name starting
 *  with s/i still takes the full test. */
const isSubagentTool = (name: string) => {
  if (name === "spawn_subagent" || name === "invoke_subagent" || name === "spawn_agent") return true;
  const c = name.charCodeAt(0) | 32;
  return (c === 115 || c === 105) && SUBAGENT_TOOL.test(name);
};

/**
 * Last distinct JSON string -> parsed value, one slot per caller: input strings and output strings
 * are read alternately (kind, description, then result), so a single shared slot thrashed between
 * the two and never hit across them. Duplicate rows carry the same input/output strings verbatim,
 * so the repeated input and the repeated output each hit their own slot. Bounded: one entry per
 * slot, strings already held by the rows. A failed parse is memoized too, in its own slot holding
 * no value: the repeat returns the raw string exactly as the catch did, so a torn string repeated
 * per progress row pays one throw per slot instead of one per row, and can never read the previous
 * string's fields the way publishing the key before parsing once did. Ceiling: one slot per kind,
 * so alternating distinct malformed strings within one set still re-throw (as alternating valid
 * ones re-parse); alternating across key sets does not.
 */
interface PickCache {
  key: string;
  value: unknown;
  /** Last bad string per key set (`keys` identity); a torn string repeated under one set (kind,
   *  then description, each on another torn string) takes the catch's return verbatim instead
   *  of re-throwing its parse per row. One map per pick cache, so input/output never alias. */
  bad: Map<readonly string[], string>;
  /** Distinct torn/non-JSON texts already named on stderr, so the catch's
   *  one-time `console.error` stays once per text, not once per row. */
  badWarned: Set<string>;
}
const inputPickCache: PickCache = { key: "", value: null, bad: new Map(), badWarned: new Set() };
const outputPickCache: PickCache = { key: "", value: null, bad: new Map(), badWarned: new Set() };

/** Literal `\n` inside a quoted pick field, hoisted before `pick` (its only user): `pick` runs per timeline row. */
const QUOTED_NEWLINE = /\\n/g;

/** `v.trim()`, skipping the copy when both ends are already non-whitespace. Ends in (0x20, 0xa0) are never JS whitespace (below 0xa0 the trim set is only 0x09-0x0d and 0x20); either end at or below 0x20, or at or above 0xa0 (NBSP and the rest), falls through to the one trim. Empty string: charCodeAt is NaN, both tests false, trim returns "" as before. */
const trimmedOrSelf = (v: string): string => {
  const a = v.charCodeAt(0);
  const b = v.charCodeAt(v.length - 1);
  return a > 0x20 && a < 0xa0 && b > 0x20 && b < 0xa0 ? v : v.trim();
};

/** First string field among `keys`, also one level down in a JSON string (agy quotes its args). */
function pick(source: unknown, keys: readonly string[], cache: PickCache): string {
  if (typeof source === "string") {
    // A memo hit needs no whitespace scan at all: duplicate rows carry the same
    // strings verbatim, so the repeat is served before any trim work.
    if (source === cache.key) return pick(cache.value, keys, cache) || source;
    // Most strings start with a plain ASCII non-space, so their first char decides
    // without trimStart's scan+copy (exactness pinned by test; no speed-up claimed
    // without an interleaved measurement). Bound (c0 > 0x20 && c0 < 0xa0) excludes every
    // JS-whitespace char that can start a string (0x09-0x0d, 0x20, 0x85, 0xa0, BOM)
    // except the `{`/`[`/`"` openers, so the fall-through below runs exactly the old
    // trimStart test on everything else (leading spaces, NBSP, BOM, empty). This probe
    // runs before the `bad` memo below: that memo only ever holds a string whose
    // trimmed form opened with `{`/`[`/`"` and then failed to parse, and every such
    // string fails this probe (a leading-space string falls through to the trim lane,
    // an opener start is excluded), so a plain-text repeat skips the map lookup and a
    // torn repeat still reaches it exactly as before.
    const c0 = source.charCodeAt(0);
    if (c0 > 0x20 && c0 < 0xa0 && c0 !== 0x7b && c0 !== 0x5b && c0 !== 0x22) return source;
    // Memoized failure (see PickCache): a repeat returns `source` verbatim
    // without re-paying the parse throw. Only opener strings can be in `bad`,
    // so the probe above already decided every plain-text repeat.
    if (cache.bad.get(keys) === source) return source;
    // Plain-text output cannot parse as an object; skip the throwaway parse+exception.
    const trimmed = source.trimStart();
    if (trimmed[0] !== "{" && trimmed[0] !== "[" && trimmed[0] !== '"') return source;
    try {
      // Parse before publishing: assigning the key first left a torn string memoized
      // with the previous string's value, so a repeat of the torn text returned
      // another row's field instead of the raw fallback.
      const parsed = ((cache.value = JSON.parse(source)), (cache.key = source), cache.value);
      return pick(parsed, keys, cache) || source;
    } catch {
      cache.bad.set(keys, source);
      // Names that it decides nothing, for the torn-JSON case only: a string
      // opening with `{`/`[` that fails to parse is a truncated row reading
      // as plain text with no trace otherwise (the stash/seen warnOnce
      // shape, one line per distinct torn text). Ordinary plain text, which
      // never reaches this parse, stays silent as before. Guarded: a
      // console.error that throws (or re-enters pick, publishing another
      // string into this cache slot) must not escape this lane — the
      // warning is diagnostics, the fallback below is the verdict, and a
      // throw here turned one torn row into a failed timeline rebuild.
      if ((trimmed[0] === "{" || trimmed[0] === "[") && !cache.badWarned.has(source)) {
        if (cache.badWarned.size >= 64) cache.badWarned.clear();
        cache.badWarned.add(source);
        try {
          console.error(`native: torn JSON kept verbatim as plain text (decides nothing; ${source.slice(0, 80)})`);
        } catch {
          // Stderr itself failed (or a capture's extra threw): the bad memo
          // above already recorded this text, so the retry still returns
          // the raw fallback without re-paying the parse throw.
        }
      }
      return source; // plain text output (or torn JSON: same raw fallback)
    }
  }
  if (!isRecord(source)) return "";
  for (const k of keys) {
    const v = source[k];
    if (typeof v === "string") {
      // Quoted lane first: it returns without the outer trim (a quoted value
      // trims to at least the two quotes, so the non-empty gate below could
      // never skip it — `""` and even a lone `"` return "" through this lane
      // exactly as the trim-gated form did). The unquoted lane's one trim is
      // both its non-empty gate and its result, as before.
      if (v.startsWith('"') && v.endsWith('"')) return trimmedOrSelf(v.slice(1, -1).replace(QUOTED_NEWLINE, "\n"));
      const trimmed = trimmedOrSelf(v);
      if (!trimmed) continue;
      return trimmed;
    }
  }
  return "";
}
/**
 * One record per callId. Rows arrive oldest-first per provider, but a later sparse progress row
 * (no log, fewer actions) or a re-emitted earlier row must not erase a completed row's result:
 * merge field-wise, keep the first non-empty kind/description/result and the largest action count,
 * keep `time` from the earliest row and `endTime` from the latest, and never let a `running` row
 * overwrite a terminal status (or a stale terminal row overwrite a newer running retry's status
 * while discarding its result). Same-timestamp rows merge; array order breaks ties.
 */
export function nativeSubagents(entries: readonly TimelineEntryLike[]): NativeSubagent[] {
  const byCall = new Map<string, NativeSubagent>();
  // `Date.parse` is a pure function of the stamp string, and a merge re-parses the
  // previous row's two endpoints on every duplicate row (they are earlier rows' stamps,
  // and rows sharing a resolution repeat stamps wholesale). Memoizing within this call
  // turns those repeat parses into map hits; the cache dies with the call, so its size
  // is bounded by the distinct stamps in one timeline.
  // Created on first duplicate merge only: a timeline with no repeated callId never
  // compares stamps, so the common path pays no cache allocation.
  let parseCache: Map<string, number> | undefined;
  const parseMs = (t: string): number => {
    parseCache ??= new Map();
    let v = parseCache.get(t);
    if (v === undefined) {
      v = Date.parse(t);
      parseCache.set(t, v);
    }
    return v;
  };
  // Stamp comparators are pure in (parseMs, a, b): hoisted once per call, not re-created
  // per duplicate row in the loop below. Bodies verbatim from the per-row closures.
  const cmpStamp = (a: string, b: string): number | null => {
    // aMs>bMs => 1, aMs<bMs => -1, equal/uncomparable => null (caller falls back to row order).
    const aMs = a ? parseMs(a) : Number.NaN;
    const bMs = b ? parseMs(b) : Number.NaN;
    if (!Number.isFinite(aMs) || !Number.isFinite(bMs) || aMs === bMs) return null;
    return aMs > bMs ? 1 : -1;
  };
  // `time` keeps the earliest stamp: the current row replaces it only when provably earlier;
  // uncomparable stamps keep the first-seen (array-order earliest) stamp.
  const isBeforePrev = (a: string, b: string) => cmpStamp(a, b) === -1;
  // Parseability verdicts read the parseMs memo directly: Number.isFinite on the
  // memoized ms is the same verdict a second boolean cache stored, without a
  // second Map lookup + set per distinct stamp on every duplicate row.
  const parses = (t: string): boolean => t !== "" && Number.isFinite(parseMs(t));
  for (const { item, timestamp } of entries) {
    if (!isRecord(item) || item.type !== "tool_call" || typeof item.callId !== "string") continue;
    const detail = item.detail;
    if (!isRecord(detail)) continue;
    if (typeof item.name === "string" && isContinue(item.name)) continue;
    const mapped = detail.type === "sub_agent";
    if (!mapped && !(typeof item.name === "string" && isSubagentTool(item.name))) continue;
    const status =
      typeof item.status === "string" && STATUSES.has(item.status) ? (item.status as NativeStatus) : "running";
    const prev = byCall.get(item.callId);
    // Fields are read only when the merge keeps them: a `pick` (a possible JSON parse) on a
    // row whose kind/description/result the earlier row already carries is work that never
    // reaches the output. The merge rules for each field decide the read. Inline thunks:
    // no speed-up is claimed for dropping the per-row closures (no interleaved
    // measurement is recorded); the merge rules they fed are pinned by test.
    const actions = Array.isArray(detail.actions) ? detail.actions.length : 0;
    if (!prev) {
      byCall.set(item.callId, {
        callId: item.callId,
        // An empty subAgentType is no kind at all: store the generic placeholder, which the
        // merge below upgrades on the first named kind. Storing "" stuck there instead —
        // mergedKind recomputed, but the fallback kept prev.kind, so an empty-first row
        // stayed "" where the same rows reversed read "subagent".
        kind: mapped
          ? typeof detail.subAgentType === "string" ? detail.subAgentType || "subagent" : String(item.name ?? "subagent")
          : pick(detail.input, TYPE_KEYS, inputPickCache) || "subagent",
        description: mapped ? (typeof detail.description === "string" ? detail.description : "") : pick(detail.input, BRIEF_KEYS, inputPickCache),
        status,
        actions,
        time: timestamp ?? "",
        endTime: timestamp ?? "",
        result: mapped ? (typeof detail.log === "string" ? trimmedOrSelf(detail.log) : "") : pick(detail.output, RESULT_KEYS, outputPickCache),
      });
      continue;
    }
    // ISO timestamps compare lexicographically only within one offset spelling; offsets or
    // fractional seconds break that ("…T09:00:00Z" < "…T10:00:00+02:00" as text, but is later
    // in time). Compare parsed instants when both parse; when both parse to the same millisecond
    // (sub-millisecond fractions Date.parse truncates) or either does not parse, fall back to
    // array order — rows arrive oldest-first, so the later row wins endTime and keeps time —
    // never to text order, which would let an unparseable stamp like "zzzz" outrank a real
    // instant. Empty timestamps never move an endpoint (and never prove a retry newer).
    const ts = timestamp ?? "";
    // One comparison of this row's stamp against the stored endTime serves the
    // retry test and the endTime merge below, replacing two cmpStamp passes over
    // the same pair (each re-parsing both stamps through the memo map). Snapshot
    // endTime first: the merge writes it in place below. null means equal,
    // uncomparable, or an empty side — the old wrappers read that as "not
    // provably earlier/later", which is exactly how endCmp is consumed.
    const prevEndTime = prev.endTime;
    const endCmp = ts && prevEndTime ? cmpStamp(ts, prevEndTime) : null;
    // An unparseable stamp never overwrites a parseable endTime: the garbage
    // stamp would poison the stored endpoint, so the completion post sorts
    // before every real post (paseo.ts puts unparseable times first) and a
    // later genuine retry can no longer prove itself newer against it. Two
    // unparseable stamps still merge by row order (neither parses, below wins).
    // Verbatim reuse of the parses cmpStamp just memoized (parseMs), not a fresh pair:
    // the factors are identical (Number.isFinite on the same parse result).
    // Route both through the memo above: `cmpStamp` already parsed these stamps
    // when `endCmp` was computed, so a bare `Date.parse` here re-parsed them per
    // duplicate row, outside the cache the merge pays to maintain.
    // A non-null `endCmp` already proved both stamps finite inside `cmpStamp`
    // (it returns null for either unparseable side or equal ms), so both
    // verdicts are true without two memo re-reads of the values just computed;
    // the null lane (equal, unparseable, or an empty side — `parses("")` is
    // false by definition) keeps the memo reads, verdicts verbatim.
    const tsParses = endCmp !== null ? true : parses(ts);
    const prevEndParses = endCmp !== null ? true : parses(prevEndTime);
    const prevTerminal = prev.status !== "running";
    const curTerminal = status !== "running";
    // A terminal row dominates a running one unless the running row is strictly newer (a retry);
    // between two terminal rows the later wins. An untimestamped running row cannot prove it is newer.
    const newerRunning = !curTerminal && ts !== "" && (prevEndTime === "" || endCmp === 1);
    const keepPrevTerminal = prevTerminal && !curTerminal && !newerRunning;
    const mergedKind =
      prev.kind === "subagent" || prev.kind === ""
        ? mapped
          ? typeof detail.subAgentType === "string" ? detail.subAgentType : String(item.name ?? "subagent")
          : pick(detail.input, TYPE_KEYS, inputPickCache) || "subagent"
        : prev.kind;
    // Mutate `prev` in place instead of allocating a fresh record + Map.set per duplicate
    // row: in a merge-heavy timeline most rows are duplicates whose merged value equals
    // `prev` field-for-field, so the old code allocated an object that was immediately
    // discarded. `prev` is created inside this call and never escapes until the return
    // spread, so in-place field writes are unobservable outside this function.
    const kind = mergedKind !== "subagent" && mergedKind !== "" ? mergedKind : prev.kind;
    if (kind !== prev.kind) (prev as { kind: string }).kind = kind;
    if (!prev.description) {
      const description = mapped ? (typeof detail.description === "string" ? detail.description : "") : pick(detail.input, BRIEF_KEYS, inputPickCache);
      if (description) (prev as { description: string }).description = description;
    }
    const mergedStatus = keepPrevTerminal ? prev.status : status;
    if (mergedStatus !== prev.status) (prev as { status: NativeStatus }).status = mergedStatus;
    if (actions > prev.actions) (prev as { actions: number }).actions = actions;
    // When the stored endpoints are the same stamp string (the single-row case),
    // the time comparison is the endTime comparison just computed. A stored time
    // that does not parse loses to a parseable arriving stamp, mirroring the
    // endTime guard above: otherwise a garbage first row pinned `time` to
    // "zzzz" forever (sorting the start post before every real post) while
    // endTime moved on to real stamps. Two unparseable stamps keep row order.
    // prev.time's parseability is read only in the first arm below (`tsParses && …`);
    // computing it unconditionally before the ternary re-checked the stored stamp
    // on every duplicate row even when that arm could never fire (no ts, no stored
    // time, or an unparseable arriving stamp). Short-circuit keeps the verdicts
    // identical: `tsParses && !parses(prev.time)` is false whenever `!tsParses`,
    // exactly as `tsParses && !prevTimeParses` was for any prevTimeParses value.
    const mergedTime = prev.time && ts ? (tsParses && !parses(prev.time) ? ts : prev.time === prevEndTime ? (endCmp === -1 ? ts : prev.time) : isBeforePrev(ts, prev.time) ? ts : prev.time) : prev.time || ts;
    if (mergedTime !== prev.time) (prev as { time: string }).time = mergedTime;
    const mergedEndTime = !ts || (prevEndParses && !tsParses) ? prevEndTime : !prevEndTime || endCmp !== -1 ? ts : prevEndTime;
    if (mergedEndTime !== prev.endTime) (prev as { endTime: string }).endTime = mergedEndTime;
    // A kept terminal row's result stands even when empty: a stale running row must not
    // fill it (the pre-cut merge, 190122c). Reading it would also pay the parse just to
    // surface a stale result, defeating the skip-discarded-reads cut.
    if (!keepPrevTerminal) {
      const result = (mapped ? (typeof detail.log === "string" ? trimmedOrSelf(detail.log) : "") : pick(detail.output, RESULT_KEYS, outputPickCache)) || prev.result;
      if (result !== prev.result) (prev as { result: string }).result = result;
    }
  }
  return [...byCall.values()];
}

const ACTIVITY_MAX = 96;
/** Markdown strip + whitespace fold for `oneLine`, hoisted: the fast path misses run these per label. */
const CODE_SPAN = /`([^`]+)`/g;
const BOLD_SPAN = /\*\*([^*]+)\*\*/g;
const WS_RUN = /\s+/g;
/** One line, without Markdown code and bold marks, clipped to `max` with an ellipsis (agy's oneLine). */
export function oneLine(s: string, max = ACTIVITY_MAX): string {
  // Non-finite or unsafe max reads as 0 like NaN did (`floor(NaN) || 0`): floor(Infinity) is truthy, so
  // it slipped through as an uncapped length and a `1e999` JSON number disabled the clip. Unsafe finite
  // values (1e21) disable it the same way, so they read as 0 too, as countOf requires safe integers.
  max = Number.isFinite(max) ? Math.max(0, Math.floor(max)) : 0;
  if (!Number.isSafeInteger(max)) max = 0;
  // Most labels are already short and normalized (`Read lexer.rs`): the three replace passes
  // plus a clipped copy would be pure allocation for a string the transforms leave unchanged.
  // The guards are exactly the transforms' triggers, so the fast path returns the same string:
  // no markup, no whitespace run, no non-space whitespace (a lone tab/newline still collapses
  // to a space), and nothing `trim` would cut.
  if (max > 0 && s.length <= max) {
    // One scan for the guards below, in place of two regex passes, two substring
    // scans, and trim's copy. The triggers are exactly the transforms' triggers:
    // a backtick or `*`, two adjacent whitespace chars, a whitespace char that is
    // not a plain space, or a leading/trailing space (trim's only remaining bite
    // once non-space whitespace is excluded). Plain ASCII (0x21-0x9f) is none of
    // these except the two markup chars; JS `\s` below 0xa0 is only 0x09-0x0d and
    // 0x20 (0x85 is not `\s`), so the rest falls to the explicit set test.
    let prevSpace = false;
    let clean = true;
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      if (c === 0x60 || c === 0x2a) { clean = false; break; }
      if (c > 0x20 && c < 0xa0) { prevSpace = false; continue; }
      if (c === 0x20) {
        if (prevSpace || i === 0) { clean = false; break; }
        prevSpace = true;
        continue;
      }
      if (c !== 0x20 && isWsCode(c)) { clean = false; break; }
      prevSpace = false;
    }
    if (clean && !prevSpace) return s;
  }
  const out = s.replace(CODE_SPAN, "$1").replace(BOLD_SPAN, "$1").replace(WS_RUN, " ").trim();
  if (out.length <= max) return out;
  let cut = out.slice(0, Math.max(0, max - 1)).trimEnd();
  // A cut landing between a surrogate pair would leave a lone half; end the clip before it.
  // Loop: a lone high already in the text can sit right before the straddling pair, so one
  // strip would leave the earlier lone half trailing the clip.
  let last = cut.charCodeAt(cut.length - 1);
  while (last >= 0xd800 && last <= 0xdbff) {
    cut = cut.slice(0, -1).trimEnd();
    last = cut.charCodeAt(cut.length - 1);
  }
  return `${cut}…`;
}

const str = (v: unknown) => (typeof v === "string" ? v : "");
// `lastIndexOf` instead of `split("/").pop()`: same tail by construction (pinned via activityOf tests).
// Empty tail (trailing slash or empty path) falls back to the whole path, as `|| path` did.
const fileName = (path: string) => path.slice(path.lastIndexOf("/") + 1) || path;

/** A Paseo tool call's detail as a step label, in agy's style ("Read lexer.rs", "Run cargo test"). */
function describeDetail(name: string, d: Record<string, unknown>): string {
  switch (d.type) {
    case "shell": {
      const cmd = str(d.command);
      return cmd ? `Run ${cmd}` : name;
    }
    case "read":
      return `Read ${fileName(str(d.filePath))}`;
    case "edit":
      return `Edit ${fileName(str(d.filePath))}`;
    case "write":
      return `Write ${fileName(str(d.filePath))}`;
    case "search":
      return `Search ${str(d.query)}`;
    case "fetch":
      return `Fetch ${str(d.url)}`;
    case "sub_agent":
      return str(d.description) || `${name} subagent`;
    case "plain_text":
      return str(d.label) || str(d.text) || name;
    case "plan":
      return "Planning";
    default: {
      const what = pick(d.input, UNKNOWN_INPUT_KEYS, inputPickCache);
      return what ? `${name}: ${what}` : name;
    }
  }
}

/** A Paseo agent's newest tool call as a step label; "" without one. */
export function activityOf(entries: readonly TimelineEntryLike[]): string {
  // Backward scan instead of findLast: same newest-first verdict, no callback
  // allocation, and no array-method call on the timeline rebuild path (the
  // newest tool call is usually near the tail, so this stops after a probe
  // or two instead of the engine's search machinery).
  let call: unknown;
  for (let i = entries.length - 1; i >= 0; i--) {
    const item = entries[i]!.item;
    if (isRecord(item) && item.type === "tool_call" && typeof item.name === "string") {
      call = item;
      break;
    }
  }
  if (!isRecord(call) || typeof call.name !== "string") return "";
  return oneLine(isRecord(call.detail) ? describeDetail(call.name, call.detail) : call.name);
}
