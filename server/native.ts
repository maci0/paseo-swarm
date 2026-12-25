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
  /** Null when the provider reports no actions, as raw spawn calls do. */
  readonly actions: number | null;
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

/** Flat agy conversation id (a UUID). */
export const CONV_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const QUOTA_ERROR = /RESOURCE_EXHAUSTED|\b429\b|quota|rate.?limit|usage limit|exhausted your capacity|exhausted.*capacity/i;

/** "quota" when an error says the provider refused for quota, else a plain "error". */
export const errorAlertOf = (error: unknown): "quota" | "error" => (QUOTA_ERROR.test(String(error ?? "")) ? "quota" : "error");

/** `v` when it is a non-negative safe integer, else null: rounding any other number would invent a count. `+ 0` turns -0 into 0. */
export const countOf = (v: unknown): number | null =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v + 0 : null;

const STATUSES: ReadonlySet<string> = new Set(["running", "completed", "failed", "canceled"]);
const SUBAGENT_TOOL = /^(spawn_subagent|invoke_subagent|spawn_agent)$/i;
/** Claude sends to a running subagent; Paseo maps it to sub_agent without naming the target. */
const CONTINUE_TOOL = "SendMessage";
const isContinue = (name: string) => name === CONTINUE_TOOL;
/** SUBAGENT_TOOL, with the regex run only for names it could match. */
export const isSubagentTool = (name: string) => {
  if (name === "spawn_subagent" || name === "invoke_subagent" || name === "spawn_agent") return true;
  const c = name.charCodeAt(0) | 32;
  return (c === 115 || c === 105) && SUBAGENT_TOOL.test(name);
};

/**
 * The last JSON string parsed: one call's rows repeat the same input and output verbatim. Input and
 * output strings alternate, so each has its own cache.
 */
interface PickCache {
  key: string;
  value: unknown;
  /** Last string that failed to parse, per key set. */
  bad: Map<readonly string[], string>;
  /** Torn texts already named on stderr. */
  badWarned: Set<string>;
}
const inputPickCache: PickCache = { key: "", value: null, bad: new Map(), badWarned: new Set() };
const outputPickCache: PickCache = { key: "", value: null, bad: new Map(), badWarned: new Set() };

/** `v.trim()`, without the copy when neither end can be whitespace. */
const trimmedOrSelf = (v: string): string => {
  const a = v.charCodeAt(0);
  const b = v.charCodeAt(v.length - 1);
  return a > 0x20 && a < 0xa0 && b > 0x20 && b < 0xa0 ? v : v.trim();
};

/** Decodes a field agy quoted as a JSON string; other text returns trimmed, as written. */
function unquote(v: string): string {
  if (v.startsWith('"') && v.endsWith('"')) {
    if (v.length === 1) return "";
    try {
      return trimmedOrSelf(String(JSON.parse(v)));
    } catch {
      // Prose that starts and ends with a quoted word.
    }
  }
  return trimmedOrSelf(v);
}

/** First string field among `keys`, also one level down in a JSON string. A string source without one returns whole. */
function pick(source: unknown, keys: readonly string[], cache: PickCache): string {
  if (typeof source === "string") {
    if (source === cache.key) return pick(cache.value, keys, cache) || source;
    const c0 = source.charCodeAt(0);
    if (c0 > 0x20 && c0 < 0xa0 && c0 !== 0x7b && c0 !== 0x5b && c0 !== 0x22) return source;
    if (cache.bad.get(keys) === source) return source;
    const trimmed = source.trimStart();
    if (trimmed[0] !== "{" && trimmed[0] !== "[" && trimmed[0] !== '"') return source;
    try {
      // Parse before setting the key: a throw must not pair this string with the previous value.
      const parsed = ((cache.value = JSON.parse(source)), (cache.key = source), cache.value);
      return pick(parsed, keys, cache) || source;
    } catch {
      cache.bad.set(keys, source);
      if ((trimmed[0] === "{" || trimmed[0] === "[") && !cache.badWarned.has(source)) {
        if (cache.badWarned.size >= 64) cache.badWarned.clear();
        cache.badWarned.add(source);
        try {
          console.error(`native: torn JSON kept verbatim as plain text (${source.slice(0, 80)})`);
        } catch {
          // The warning is diagnostics only.
        }
      }
      return source;
    }
  }
  if (!isRecord(source)) return "";
  for (const k of keys) {
    const v = source[k];
    if (typeof v === "string") {
      // A quoted empty value still decides its key; a blank one falls through to the next.
      if (v.trim() === "") continue;
      return unquote(v);
    }
  }
  return "";
}

/** The type a raw spawn call names. A string input without one is the brief, not a type. */
const rawKind = (input: unknown): string => {
  const kind = pick(input, TYPE_KEYS, inputPickCache);
  return kind === "" || kind === input ? "subagent" : kind;
};

/**
 * One record per callId, merged field by field because a later progress row can be sparse or stale:
 * the first named kind, description, the largest action count, the earliest `time` and latest
 * `endTime` are kept. A finished row's status and result stand unless a running row is strictly
 * newer (a retry). Rows arrive oldest first; that order decides equal or unparseable stamps.
 */
export function nativeSubagents(entries: readonly TimelineEntryLike[]): NativeSubagent[] {
  const byCall = new Map<string, NativeSubagent>();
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
  // 1 later, -1 earlier, null when equal or not comparable. By instant: ISO text misorders mixed offsets.
  const cmpStamp = (a: string, b: string): number | null => {
    const aMs = a ? parseMs(a) : Number.NaN;
    const bMs = b ? parseMs(b) : Number.NaN;
    if (!Number.isFinite(aMs) || !Number.isFinite(bMs) || aMs === bMs) return null;
    return aMs > bMs ? 1 : -1;
  };
  const isBeforePrev = (a: string, b: string) => cmpStamp(a, b) === -1;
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
    const actions = Array.isArray(detail.actions) ? detail.actions.length : null;
    if (!prev) {
      byCall.set(item.callId, {
        callId: item.callId,
        kind: mapped
          ? typeof detail.subAgentType === "string" ? detail.subAgentType || "subagent" : String(item.name ?? "subagent")
          : rawKind(detail.input),
        description: mapped ? (typeof detail.description === "string" ? detail.description : "") : pick(detail.input, BRIEF_KEYS, inputPickCache),
        status,
        actions,
        time: timestamp ?? "",
        endTime: timestamp ?? "",
        result: mapped ? (typeof detail.log === "string" ? trimmedOrSelf(detail.log) : "") : pick(detail.output, RESULT_KEYS, outputPickCache),
      });
      continue;
    }
    const ts = timestamp ?? "";
    const prevEndTime = prev.endTime;
    const endCmp = ts && prevEndTime ? cmpStamp(ts, prevEndTime) : null;
    // An unparseable stamp never replaces one that parses.
    const tsParses = endCmp !== null ? true : parses(ts);
    const prevEndParses = endCmp !== null ? true : parses(prevEndTime);
    const prevTerminal = prev.status !== "running";
    const curTerminal = status !== "running";
    const newerRunning = !curTerminal && ts !== "" && (prevEndTime === "" || endCmp === 1);
    const keepPrevTerminal = prevTerminal && !curTerminal && !newerRunning;
    const mergedKind =
      prev.kind === "subagent" || prev.kind === ""
        ? mapped
          ? typeof detail.subAgentType === "string" ? detail.subAgentType : String(item.name ?? "subagent")
          : rawKind(detail.input)
        : prev.kind;
    const kind = mergedKind !== "subagent" && mergedKind !== "" ? mergedKind : prev.kind;
    if (kind !== prev.kind) (prev as { kind: string }).kind = kind;
    if (!prev.description) {
      const description = mapped ? (typeof detail.description === "string" ? detail.description : "") : pick(detail.input, BRIEF_KEYS, inputPickCache);
      if (description) (prev as { description: string }).description = description;
    }
    const mergedStatus = keepPrevTerminal ? prev.status : status;
    if (mergedStatus !== prev.status) (prev as { status: NativeStatus }).status = mergedStatus;
    if (actions !== null && actions > (prev.actions ?? -1)) (prev as { actions: number }).actions = actions;
    const mergedTime = prev.time && ts ? (tsParses && !parses(prev.time) ? ts : prev.time === prevEndTime ? (endCmp === -1 ? ts : prev.time) : isBeforePrev(ts, prev.time) ? ts : prev.time) : prev.time || ts;
    if (mergedTime !== prev.time) (prev as { time: string }).time = mergedTime;
    const mergedEndTime = !ts || (prevEndParses && !tsParses) ? prevEndTime : !prevEndTime || endCmp !== -1 ? ts : prevEndTime;
    if (mergedEndTime !== prev.endTime) (prev as { endTime: string }).endTime = mergedEndTime;
    // A finished row's empty result stays empty: the stale running row's is not its output.
    if (!keepPrevTerminal) {
      const result = (mapped ? (typeof detail.log === "string" ? trimmedOrSelf(detail.log) : "") : pick(detail.output, RESULT_KEYS, outputPickCache)) || prev.result;
      if (result !== prev.result) (prev as { result: string }).result = result;
    }
  }
  return [...byCall.values()];
}

const ACTIVITY_MAX = 96;
const CODE_SPAN = /`([^`]+)`/g;
const BOLD_SPAN = /\*\*([^*]+)\*\*/g;
const WS_RUN = /\s+/g;
/**
 * One line, without Markdown code and bold marks, clipped to `max` code units with an ellipsis
 * (agy's oneLine). An unusable `max` reads as 0.
 */
export function oneLine(s: string, max = ACTIVITY_MAX): string {
  max = Number.isFinite(max) ? Math.max(0, Math.floor(max)) : 0;
  if (!Number.isSafeInteger(max)) max = 0;
  if (max > 0 && s.length <= max) {
    // Text with none of what the replacements below change returns as is.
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
  let last = cut.charCodeAt(cut.length - 1);
  // Do not end on half a surrogate pair.
  while (last >= 0xd800 && last <= 0xdbff) {
    cut = cut.slice(0, -1).trimEnd();
    last = cut.charCodeAt(cut.length - 1);
  }
  return `${cut}…`;
}

const str = (v: unknown) => (typeof v === "string" ? v : "");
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
