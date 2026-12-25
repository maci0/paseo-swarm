// Antigravity (`agy` / the app) native swarms, read from the files its own Swarm pane reads:
// <appData>/brain/<coordinatorConv>/.system_generated/swarm/{members.json,board.jsonl}
// with appData = each ~/.gemini/<product> that has a brain/ dir.
import { closeSync, existsSync, fstatSync, openSync, readSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { narratorRank } from "../shared/narrator";
import type { ControlLine, Member, Post, Swarm } from "../shared/swarm";
import { isRecord, isWsCode } from "../shared/swarm";
import { swarmClosed } from "../shared/tasks";
import { type Control, channelBoard, controlOf, sees } from "./channels";
import { coordinatorConversation } from "./agysend";
import { CONV_ID, countOf, errorAlertOf, oneLine } from "./native";
import { VIEW_MAX_BYTES, readView, sanitizePlan } from "./overview";
import { DEADLINE_PAD_MS, MAX_TIMER_MS, STUCK_MS, saneNow, spanMs } from "./timers";

/** agy's name characters around a mention: letters and digits of any script. */
const ENDS_IN_NAME_CHAR = /[\p{L}\p{Nd}_-]$/u;
const STARTS_WITH_NAME_CHAR = /^[\p{L}\p{Nd}_-]/u;
/** agy swarms carry no Paseo project, so they share one group in the list. */
const AGY_WORKSPACE = "Antigravity";
/** agy names its default channel "main"; posts there carry no channel tag. */
const MAIN_CHANNEL = "main";

interface RosterMember {
  conversation_id: string | undefined;
  model: string | undefined;
  role: string | undefined;
  wake_mode?: string;
  killed?: boolean;
  channels?: unknown;
  last_read_seq?: unknown;
}

const strOf = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

/** members.json's members in file order; an entry that is not an object, or a text field of another type, is skipped, or it would fail the whole swarm list. */
const rosterEntries = (members: Record<string, unknown>): [string, RosterMember][] =>
  Object.entries(members).flatMap(([name, m]): [string, RosterMember][] =>
    isRecord(m) ? [[name, { ...m, conversation_id: strOf(m.conversation_id), model: strOf(m.model), role: strOf(m.role) }]] : [],
  );

const NARRATOR_ROLE = /narrator/i;
const NARRATOR_NAME = /^narrator(-\d+)?$/;
const COORD_ROLE = /coord/i;
const SUPPORT_NAME = /^(narrator|monitor)(-\d+)?$/;

/** agy's narrator: highest-ranked live narrator member, else highest-ranked stopped one. */
function narratorConversation(entries: readonly (readonly [string, RosterMember])[]): string | undefined {
  let dead: { member: RosterMember; rank: number } | undefined;
  let live: { member: RosterMember; rank: number } | undefined;
  for (const [n, m] of entries) {
    const role = m.role ?? "";
    if (!isSupport(n, role) || !(NARRATOR_ROLE.test(role) || NARRATOR_NAME.test(n))) continue;
    const rank = narratorRank(n);
    if (m.killed) {
      if (!dead || rank > dead.rank) dead = { member: m, rank };
    } else if (!live || rank > live.rank) {
      live = { member: m, rank };
    }
  }
  return (live ?? dead)?.member.conversation_id;
}

interface Mentionable {
  readonly name: string;
  /** Lowercased "@name", and "@prefix" for a copy named "<prefix>-<N>". */
  readonly needles: readonly string[];
}

const mentionable = (name: string): Mentionable => {
  const needle = `@${name.toLowerCase()}`;
  const prefix = needle.replace(/-\d+$/, "");
  return { name, needles: prefix === needle || prefix === "@" ? [needle] : [needle, prefix] };
};

/** Whether the lowercased text holds `needle` with no name character on either side. */
function namedInLowered(lower: string, needle: string): boolean {
  for (let i = lower.indexOf(needle); i >= 0; i = lower.indexOf(needle, i + 1)) {
    const end = i + needle.length;
    // Two units on each side hold a whole surrogate pair.
    if (!ENDS_IN_NAME_CHAR.test(lower.slice(Math.max(0, i - 2), i)) && !STARTS_WITH_NAME_CHAR.test(lower.slice(end, end + 2))) return true;
  }
  return false;
}

/**
 * Members a post calls: `@name` at a word start, not followed by more name characters. A copy
 * "<prefix>-<N>" is also called by "@<prefix>", as agy's board reads it. `all` is set by `@all`.
 */
function mentionsIn(text: string, roster: readonly Mentionable[], from: string): { to: string[]; all: boolean } {
  if (!text.includes("@")) return { to: [], all: false };
  const lower = text.toLowerCase();
  const to = roster.filter((m) => m.name !== from && m.needles.some((needle) => namedInLowered(lower, needle))).map((m) => m.name);
  return { to, all: namedInLowered(lower, "@all") };
}

const TRANSCRIPT_TAIL_BYTES = 64 * 1024;
/** Characters of a coordinator's question kept, as in agy. */
const QUESTION_MAX = 200;
/** A failed tool step counts once it has stayed the newest step this long; agents usually carry on after one. */
const STEP_ERROR_SETTLE_MS = 60 * 1000;

/** Parsed steps newest-first, one line at a time as the consumer pulls; torn and non-record lines are skipped. */
function* stepsBackward(tail: string): Generator<Record<string, unknown>> {
  for (let end = tail.length; end > 0; ) {
    const nl = tail.lastIndexOf("\n", end - 1);
    const start = nl + 1;
    const lineEnd = end;
    end = nl;
    let s = start;
    while (s < lineEnd && isWsCode(tail.charCodeAt(s))) s++;
    if (s >= lineEnd || tail.charCodeAt(s) !== 123) continue;
    try {
      const v: unknown = JSON.parse(tail.slice(start, lineEnd));
      if (isRecord(v)) yield v;
    } catch {
      // torn line: skip it
    }
  }
}

/**
 * Render-only SDK SYSTEM_MESSAGE cards appended after a turn ends.
 * They do not reopen the turn or mask a preceding final reply or step failure.
 */
function isUiOnlySystemMessage(step: Record<string, unknown>): boolean {
  return (
    step.type === "SYSTEM_MESSAGE" &&
    step.source === "SYSTEM_SDK" &&
    step.status === "DONE" &&
    !step.error &&
    (step.content === undefined || step.content === null || step.content === "") &&
    (!Array.isArray(step.media) || step.media.length === 0)
  );
}

/** The last parsed non-UI-only step; older steps are never parsed. */
function lastStepOf(tail: string): Record<string, unknown> | undefined {
  for (const step of stepsBackward(tail)) {
    if (!isUiOnlySystemMessage(step)) return step;
  }
  return undefined;
}

interface TranscriptRead {
  readonly idle: boolean | null;
  readonly stepAlert: "error" | "quota" | null;
  readonly toolError: boolean;
  readonly activity: string;
  readonly question: string;
}

/**
 * agy's step failure: the newest step is a model error, or a failed tool step that is `age` ms
 * old (the transcript's last write) and so has settled. Quota when the error says so.
 */
function stepAlertOf(last: Record<string, unknown> | undefined, modelError: boolean, toolError: boolean, age: number, settleMs: number): TranscriptRead["stepAlert"] {
  return modelError || (toolError && age >= settleMs) ? errorAlertOf(last?.error) : null;
}

function callsSwarmWait(calls: unknown): boolean {
  if (!Array.isArray(calls)) return false;
  for (let i = 0; i < calls.length; i++) {
    const c = calls[i];
    if (isRecord(c) && c.name === "swarm_wait") return true;
  }
  return false;
}

/** Drops the "[channel]" tag agy puts before a control line's text. */
function stripChannelTag(text: string): string {
  if (!text.startsWith("[channel]")) return text;
  let i = "[channel]".length;
  while (i < text.length && isWsCode(text.charCodeAt(i))) i++;
  return text.slice(i);
}

/**
 * The last question a final reply asks the user, "" for none (agy's replyQuestion). Code, collapsed
 * details, blockquotes, tables, headings, URLs and quoted text do not count.
 */
function replyQuestion(text: string): string {
  const plain = text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/^[ \t]*<details\b[\s\S]*?<\/details>/gim, " ")
    .replace(/^[ \t]*>.*$/gm, " ")
    .replace(/^[ \t]*\|.*\|[ \t]*$/gm, " ")
    .replace(/^[ \t]*#{1,6}\s+.*$/gm, " ")
    .replace(/`([^`\n]*)`/g, (_, s: string) => s.replace(/\?/g, ""))
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/"[^"\n]*"|\u201c[^\u201d\n]*\u201d/g, " ")
    .replace(/(^|[\s(])'([^'\n]*)'(?=[\s.,;:!?)]|$)/g, (_, pre: string, s: string) => `${pre}'${s.replace(/\?/g, "")}'`)
    .replace(/\*\*|__/g, "");
  const question = plain
    .split(/\n+|(?<=[.!?])\s+/)
    .map((x) => x.replace(/^[\s*-]+/, "").trim())
    .findLast((x) => x.endsWith("?") && x.length > 3);
  return question ? oneLine(question, QUESTION_MAX) : "";
}

/** A post's stated seq. 0 is a valid read cursor but not a post number (shared/swarm.ts), so it reads as missing. */
const statedSeqOf = (v: unknown): number | null => {
  const s = countOf(v);
  return s !== null && s > 0 ? s : null;
};

/** `age` and `settleMs` are ms; `activity` is read only for a working member, `question` for an idle one. */
function readTranscript(tail: string, age: number, settleMs: number): TranscriptRead {
  const last = lastStepOf(tail);
  const modelError = last?.type === "ERROR_MESSAGE";
  const toolError = !modelError && last?.status === "ERROR";
  const idle = idleFromTranscript(tail);
  return {
    idle,
    stepAlert: stepAlertOf(last, modelError, toolError, age, settleMs),
    toolError,
    activity: idle === false ? activityFromTranscript(tail) : "",
    // A turn that ended on swarm_wait has a tool result last, not a reply.
    question: idle === true && last?.type === "PLANNER_RESPONSE" ? replyQuestion(String(last.content || "")) : "",
  };
}

/**
 * Whether a member's run has stopped, from its transcript tail (agy's turnEnded): a final
 * reply with no tool calls and no trailing tool results, or a batch containing swarm_wait once all
 * call results are in and swarm_wait's own result is DONE. Render-only SYSTEM_SDK cards are
 * skipped; a torn final line or any other non-GENERIC/non-PLANNER step counts as mid-turn.
 * Null when the tail holds no such step, also when it starts inside a line longer than itself.
 * shortcut: ignores agy's background-command exception (a member whose shell still runs shows waiting).
 */
export function idleFromTranscript(tail: string): boolean | null {
  const results: Record<string, unknown>[] = [];
  let sawStep = false;
  for (let end = tail.length; end > 0; ) {
    const nl = tail.lastIndexOf("\n", end - 1);
    const start = nl + 1;
    const lineEnd = end;
    end = nl;
    let s = start;
    while (s < lineEnd && isWsCode(tail.charCodeAt(s))) s++;
    if (s >= lineEnd) continue;
    let step: unknown;
    try {
      step = JSON.parse(tail.slice(start, lineEnd));
    } catch {
      const cutAtStart = start === 0 && lineEnd < tail.length;
      return cutAtStart && !sawStep ? null : false;
    }
    if (!isRecord(step)) return false;
    if (isUiOnlySystemMessage(step)) continue;
    sawStep = true;
    if (step.type === "GENERIC") {
      results.push(step);
      continue;
    }
    if (step.type !== "PLANNER_RESPONSE") return false;
    const calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
    if (calls.length === 0) return results.length === 0;
    const wait = calls.findIndex((c) => isRecord(c) && c.name === "swarm_wait");
    return wait >= 0 && results.length >= calls.length && results[results.length - 1 - wait]?.status === "DONE";
  }
  return sawStep ? false : null;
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

/**
 * The last bold heading alone on its line: the last capture of
 * `/(?:^|\n)\s*\*\*([^*\n]{3,96})\*\*\s*(?=\n|$)/g`, scanned backward from the end.
 */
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
      // The capture is greedy, so only the longest run before this closer can have an opener.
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
  // Own properties only: a tool named `toString` must not find Object.prototype's.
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
  for (const step of stepsBackward(tail)) {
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
  readonly question?: string;
  readonly stepFailed?: boolean;
}
const NO_RUN: MemberRun = { idle: null, alert: null, activity: "" };

const KILLED_STEP_CACHE_MAX = 512;
const killedStepCache = new Map<string, { stamp: string; failed: boolean }>();

/**
 * Whether a killed member's newest transcript step failed. No settle time: no later step can follow.
 * Cached by file stamp, so an unchanged transcript is read once.
 */
function killedStepFailed(path: string): boolean {
  const stamp = fileStamp(path);
  const hit = killedStepCache.get(path);
  if (hit && hit.stamp === stamp) return hit.failed;
  killedStepCache.delete(path);
  const got = stamp ? readFileOrNull(path, "tail", TRANSCRIPT_TAIL_BYTES) : null;
  if (!got) return false;
  const last = lastStepOf(got.text);
  const failed = last?.type === "ERROR_MESSAGE" || last?.status === "ERROR";
  killedStepCache.set(path, { stamp: stampOf(got), failed });
  if (killedStepCache.size > KILLED_STEP_CACHE_MAX) killedStepCache.delete(killedStepCache.keys().next().value!);
  return failed;
}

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

/** Byte cap for members.json (its head; a cut file does not parse) and board.jsonl (its tail), which are re-read on every watcher refresh. */
const WHOLE_MAX_BYTES = 1024 * 1024;

interface FileRead {
  readonly text: string;
  /** The whole file's size; `bytesRead` is how much of it `text` holds. */
  readonly size: number;
  readonly bytesRead: number;
  readonly mtimeMs: number;
  readonly ino: number;
}

/**
 * Reads up to `max` bytes ("whole": WHOLE_MAX_BYTES) through one open handle, so size, mtime and
 * text belong to the same file while agy rewrites it. Null when the file cannot be read; a file
 * that shrinks under the read returns what arrived.
 */
function readFileOrNull(path: string, mode: "head" | "tail" | "whole", max: number): FileRead | null {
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
    const buf = Buffer.allocUnsafe(len);
    let off = 0;
    while (off < len) {
      const n = readSync(fd, buf, off, len - off, mode === "tail" ? size - len + off : off);
      if (n <= 0) break; // shrunk under us: decode what arrived
      off += n;
    }
    return { text: buf.toString("utf8", 0, off), size, bytesRead: off, mtimeMs: st.mtimeMs, ino: st.ino };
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
  /** `boardJsonl` is the end of a longer board: channels may have been created before it. */
  boardCut = false,
): Swarm | null {
  let roster: unknown;
  try {
    roster = JSON.parse(membersJson);
  } catch {
    return null; // members.json mid-write; the next read gets it whole
  }
  if (!isRecord(roster) || !isRecord(roster.members)) return null;
  const entries = rosterEntries(roster.members);
  const names: string[] = new Array(entries.length);
  const supportOf = new Map<string, boolean>();
  for (let ei = 0; ei < entries.length; ei++) {
    names[ei] = entries[ei]![0];
    supportOf.set(entries[ei]![0], isSupport(entries[ei]![0], entries[ei]![1].role ?? ""));
  }

  const lines: { seq: number; agent: string; text: string; raw: Record<string, unknown>; control: Control | null }[] = [];
  // Index in `posts` of each line, or -1 for a control line.
  const postIndexByLine: number[] = [];
  let prevSeq: number | undefined;
  let hasControl = false;
  const maxSafeSeq = Number.MAX_SAFE_INTEGER;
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
    // Seqs are map keys and unread cursors, so they must be unique, increasing and safe: a missing or
    // non-increasing seq becomes prev+1, and past MAX_SAFE_INTEGER, where that repeats, the line is dropped.
    const stated = statedSeqOf(raw.seq);
    if (prevSeq !== undefined && prevSeq >= maxSafeSeq && (stated === null || stated <= prevSeq)) continue;
    const seq = stated !== null && (prevSeq === undefined || stated > prevSeq) ? stated : (prevSeq ?? 0) + 1;
    prevSeq = seq;
    const control = controlOf(raw);
    if (control) hasControl = true;
    const text = control ? stripChannelTag(raw.text) : raw.text;
    lines.push({ seq, agent: raw.agent, text, raw, control });
  }
  const channel = hasControl || boardCut
    ? channelBoard(
        lines,
        lines.map((l) => l.text),
        entries.map(([name, m]) => ({
          name,
          role: m.role ?? "",
          stored: Array.isArray(m.channels) ? m.channels.filter((c): c is string => typeof c === "string") : null,
        })),
        boardCut,
      )
    : null;
  const setsAt = channel?.sets ?? null;
  const mentionables = names.map(mentionable);
  const posts: Post[] = [];
  const controls: ControlLine[] = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!;
    const time = typeof l.raw.time === "string" ? l.raw.time : "";
    const postChannel = typeof l.raw.channel === "string" && l.raw.channel !== MAIN_CHANNEL ? l.raw.channel : "";
    if (l.control) {
      controls.push({ seq: l.seq, from: l.agent, text: l.text, time, channel: postChannel });
      postIndexByLine.push(-1);
      continue;
    }
    const text = l.text;
    const named = mentionsIn(text, mentionables, l.agent);
    // Like agy's graph, narrators and monitors are not counted as reached.
    const viaSrc = channel?.recipients[i] ?? [];
    const agent = l.agent;
    const via = viaSrc.filter((n) => n !== agent && !named.to.includes(n) && !supportOf.get(n));
    posts.push({
      seq: l.seq,
      from: agent,
      ...named,
      via,
      text,
      time,
      brief: l.raw.kind === "brief",
      channel: postChannel,
    });
    postIndexByLine.push(posts.length - 1);
  }

  const head = prevSeq ?? 0;
  // Each member's last post. Posters outside the roster must not count toward the early stop.
  const nameSet = new Set(names);
  const lastPostOf = new Map<string, string>();
  for (let pi = posts.length - 1; pi >= 0 && lastPostOf.size < names.length; pi--) {
    const p = posts[pi]!;
    if (nameSet.has(p.from) && !lastPostOf.has(p.from)) lastPostOf.set(p.from, p.text);
  }
  const convTail = basename(id.split(":").at(-1) ?? "");
  let coordinator = names[0] ?? "coordinator";
  let byRole: string | undefined;
  let byConv: string | undefined;
  for (const [n, m] of entries) {
    if (byRole === undefined && COORD_ROLE.test(m.role ?? "")) byRole = n;
    if (byConv === undefined && m.conversation_id === convTail) byConv = n;
    if (byRole !== undefined && byConv !== undefined) break;
  }
  coordinator = byRole ?? byConv ?? coordinator;
  const members: Member[] = new Array(entries.length);
  let question = "";
  for (let ei = 0; ei < entries.length; ei++) {
    const name = entries[ei]![0];
    const m = entries[ei]![1];
    const support = supportOf.get(name) ?? false;
    const run = m.conversation_id ? runOf(m.conversation_id, { killed: Boolean(m.killed), support }) : NO_RUN;
    const state = stateOf(m, run.idle);
    const read = countOf(m.last_read_seq);
    const last = lastPostOf.get(name) ?? "";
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
      needsYou: false,
      support,
      // agy raises no system alerts for narrators and monitors.
      alert: state === "killed" || support ? null : run.alert,
      ...(state === "killed" && run.stepFailed ? { stepFailed: true } : {}),
      activity: state === "working" ? run.activity : "",
      unread: read === null ? null : unreadOf(name, read, head, memberSets, lines, posts, postIndexByLine),
      channels: setsAt ? [...(memberSets?.at(-1) ?? [])] : null,
    };
    if (name === coordinator && state === "waiting") question = run.question ?? "";
  }
  // agy's "Needs you": the coordinator stopped on a chat reply that asks the user something, unless it closed the swarm.
  if (question && !swarmClosed({ members, posts, coordinator })) {
    const lead = members.find((m) => m.name === coordinator);
    if (lead) Object.assign(lead, { needsYou: true, question });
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
  postIndexByLine: readonly number[],
): number {
  if (!setsAt) return Math.max(0, head - read);
  // Seqs increase, so the unread lines are a suffix.
  let from = 0;
  let to = lines.length;
  while (from < to) {
    const mid = from + Math.floor((to - from) / 2);
    if ((lines[mid]?.seq ?? Number.POSITIVE_INFINITY) <= read) from = mid + 1;
    else to = mid;
  }
  let count = 0;
  for (let i = from; i < lines.length; i++) {
    const p = posts[postIndexByLine[i]!];
    if (!p) continue; // a channel line
    if (p.from === name || sees(setsAt[i] ?? [], p.channel) || p.all || p.to.includes(name) || p.via.includes(name)) count++;
  }
  return count;
}

function stateOf(m: RosterMember, idle: boolean | null): Member["state"] {
  if (m.killed) return "killed";
  if (idle !== null) return idle ? "waiting" : "working";
  // Without a transcript, agy's own pane also falls back to wake_mode.
  return m.wake_mode === "mentions" || m.wake_mode === "anything" ? "waiting" : "working";
}

/** A folder name safe to put in an id and a path; "." and ".." match, so callers refuse them. */
export const SAFE_SEGMENT = /^[\w.-]+$/;
const ACTOR_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}(?:@[A-Za-z0-9][A-Za-z0-9_.-]{0,63})?$/;
export const isSafeSegment = (s: string): boolean => SAFE_SEGMENT.test(s) && s !== "." && !s.includes("..");
/** Actor segment, as agy matches it: allows one "@" between identifier parts, never "..". */
export const isActorSegment = (s: string): boolean => !s.includes("..") && ACTOR_SEGMENT.test(s);

/**
 * Conversation dirs under brain/: flat <uuid>, remote v1/<realm>/<actor>/<id>, and
 * v2/<realm>/<actor>/<hint>/<id>. Symlinks are followed; unreadable dirs count as empty.
 */
function conversationDirs(brain: string): string[] {
  let entries;
  try {
    entries = readdirSync(brain, { withFileTypes: true });
  } catch {
    return [];
  }
  const dirs: string[] = [];
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]!;
    if (CONV_ID.test(e.name)) dirs.push(join(brain, e.name));
  }
  const sub = (d: string, ok: (n: string) => boolean = isSafeSegment): string[] => {
    let listed;
    try {
      listed = readdirSync(d, { withFileTypes: true });
    } catch {
      return []; // not a directory (file, dangling/dead link) or vanished; the next scan picks it up
    }
    const names: string[] = [];
    for (let i = 0; i < listed.length; i++) {
      const e = listed[i]!;
      if ((e.isDirectory() || e.isSymbolicLink()) && ok(e.name)) names.push(e.name);
    }
    return names;
  };
  const v1 = join(brain, "v1");
  for (const realm of sub(v1)) for (const actor of sub(join(v1, realm), isActorSegment)) for (const leaf of sub(join(v1, realm, actor))) {
    dirs.push(join(v1, realm, actor, leaf));
  }
  const v2 = join(brain, "v2");
  for (const realm of sub(v2)) for (const actor of sub(join(v2, realm), isActorSegment)) {
    for (const hint of sub(join(v2, realm, actor))) for (const leaf of sub(join(v2, realm, actor, hint))) {
      dirs.push(join(v2, realm, actor, hint, leaf));
    }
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
  if (tag !== "agy" || !product || !conv || rest.length > 0 || !SAFE_SEGMENT.test(product) || product.startsWith(".")) return null;
  if (conv.includes("..")) return null;
  const parts = conv.split("/");
  const flat = parts.length === 1 && CONV_ID.test(conv);
  const v1 = parts.length === 4 && parts[0] === "v1" && isSafeSegment(parts[1]!) && isActorSegment(parts[2]!) && isSafeSegment(parts[3]!);
  const v2 =
    parts.length === 5 &&
    parts[0] === "v2" &&
    isSafeSegment(parts[1]!) &&
    isActorSegment(parts[2]!) &&
    isSafeSegment(parts[3]!) &&
    isSafeSegment(parts[4]!);
  if (!flat && !v1 && !v2) return null;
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
  // A read shorter than asked for means the file shrank: the text is not its whole tail.
  return got ? { text: got.text, truncated: got.size > max || got.bytesRead < Math.min(got.size, max) } : null;
}

export function transcriptPath(brain: string, conv: string): string {
  return join(brain, conv, ".system_generated", "logs", "transcript.jsonl");
}

/** The narrator's view.json candidates, preferred first: in the swarm dir, else in its own swarm_view dir. */
function viewCandidates(dir: string, brain: string, narratorConv: string | undefined): string[] {
  const local = join(dir, "view.json");
  if (!narratorConv || !CONV_ID.test(narratorConv)) return [local];
  return [local, join(brain, narratorConv, "swarm_view", "view.json")];
}

/** Reads the first candidate that opens; `size` lets the caller tell an oversized file. */
function readViewFile(dir: string, brain: string, narratorConv: string | undefined, read = readFileOrNull): { path: string; got: FileRead | null } {
  const candidates = viewCandidates(dir, brain, narratorConv);
  for (const path of candidates) {
    const got = read(path, "head", VIEW_MAX_BYTES);
    if (got) return { path, got };
    // An existing but unreadable view keeps the last good parse instead of falling back to an older one.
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
  /** The files this read depends on, each with its `fileStamp` as read. */
  readonly stamps: ReadonlyMap<string, string | null>;
}

const stampOf = (st: { ino: number; size: number; mtimeMs: number }): string => `${st.ino}:${st.size}:${st.mtimeMs}`;

/** Identity of a file's current version; null when it is missing or its folder cannot be searched. */
export function fileStamp(path: string): string | null {
  try {
    return stampOf(statSync(path));
  } catch {
    return null;
  }
}

export interface InspectOptions {
  readonly stuckMs?: number | undefined;
  readonly settleMs?: number | undefined;
}

/** Set once the negative-`now` line in inspectAgySwarm has been printed. */
let negNowCapWarned = false;

/** Reads one agy swarm folder and returns the swarm, paths and next clock deadline a watcher needs. */
export function inspectAgySwarm(
  { id, dir, brain }: AgySwarmLocation,
  now = Date.now(),
  options?: InspectOptions,
): AgySwarmInspection {
  now = saneNow(now);
  const membersPath = join(dir, "members.json");
  const stamps = new Map<string, string | null>();
  const read = (path: string, mode: "head" | "tail" | "whole", max: number): FileRead | null => {
    const got = readFileOrNull(path, mode, max);
    stamps.set(path, got && stampOf(got));
    return got;
  };
  // The read's own open decides `exists`, so a file deleted meanwhile reads as gone, not as torn.
  const membersGot = read(membersPath, "whole", 0);
  if (!membersGot) {
    return { swarm: null, exists: false, memberConvs: [], narratorConv: undefined, nextDeadlineMs: null, stamps };
  }
  const membersJson = membersGot.text;
  const stuckMs = spanMs(options?.stuckMs, STUCK_MS);
  const settleMs = spanMs(options?.settleMs, STEP_ERROR_SETTLE_MS);
  const memberConvs: string[] = [];
  let narratorConv: string | undefined;
  let nextDeadlineMs: number | null = null;
  const noteDeadline = (at: number) => {
    // The watcher arms only whole epoch ms within MAX_TIMER_MS: floor the fractional mtimeMs, cap a
    // deadline past that horizon (mtime ahead of the clock) at it, where the watcher re-reads, and
    // raise a pre-epoch one to 0, which fires at once.
    if (!Number.isFinite(at)) return;
    const whole = Math.floor(at);
    // A negative `now` would put the cap in the past, so the cap is taken from the wall clock.
    let capFrom = now;
    if (capFrom < 0) {
      capFrom = Date.now();
      if (!negNowCapWarned) {
        negNowCapWarned = true;
        console.error("agy: negative now prices the deadline cap from the wall clock; refusing to read the cap as now-based");
      }
    }
    // Saturated: a sum past MAX_SAFE_INTEGER is a deadline the watcher refuses.
    const capped = whole < 0 ? 0 : whole - capFrom > MAX_TIMER_MS || !Number.isSafeInteger(whole) ? Math.min(capFrom + MAX_TIMER_MS, Number.MAX_SAFE_INTEGER) : whole;
    if (nextDeadlineMs === null || capped < nextDeadlineMs) nextDeadlineMs = capped;
  };
  // Members' conversations are flat uuids beside the coordinator's.
  const runOf = (conv: string, info?: { killed: boolean; support: boolean }): MemberRun => {
    if (!CONV_ID.test(conv)) return NO_RUN;
    // A killed member's transcript is not watched; a failure only marks its task stopped.
    if (info?.killed) {
      return { idle: null, alert: null, activity: "", stepFailed: killedStepFailed(transcriptPath(brain, conv)) };
    }
    memberConvs.push(conv);
    const path = transcriptPath(brain, conv);
    // Text and mtime from one open: a separate stat could see a newer append's mtime.
    const got = read(path, "tail", TRANSCRIPT_TAIL_BYTES);
    const tail = got?.text ?? "";
    const hasFile = got !== null;
    const mtimeMs = got?.mtimeMs ?? 0;
    // An mtime ahead of the clock, or an impossible difference, is age 0.
    const rawAge = hasFile ? Math.max(0, now - mtimeMs) : 0;
    const age = Number.isFinite(rawAge) && rawAge <= Number.MAX_SAFE_INTEGER ? rawAge : 0;
    const { idle, stepAlert, toolError, activity, question } = readTranscript(tail, age, settleMs);
    const alert = stepAlert ?? (idle === false && age > stuckMs ? "stuck" : null);
    if (hasFile && !info?.support) {
      if (toolError && age < settleMs) noteDeadline(mtimeMs + settleMs + DEADLINE_PAD_MS);
      else if (idle === false && alert === null && age <= stuckMs) noteDeadline(mtimeMs + stuckMs + DEADLINE_PAD_MS);
    }
    return { idle, alert, activity, question };
  };
  const viewSource: ViewSource = (conv) => {
    narratorConv = conv;
    const { path, got: viewGot } = readViewFile(dir, brain, conv, read);
    // Resolved once for all the view's file actions.
    const brainRoot = brainFileRoot(brain);
    const fileOk = (target: string) => brainRoot !== null && brainFileResolved(brainRoot, target) !== null;
    const htmlPath = join(dirname(path), "view.html");
    const htmlGot = read(htmlPath, "head", VIEW_MAX_BYTES);
    const html = htmlGot && htmlGot.size <= VIEW_MAX_BYTES ? htmlGot.text : null;
    // Only a missing file is null, which forgets the last good parse. "" does not parse, so an
    // unreadable or oversized file keeps it.
    if (!viewGot) return { path, text: existsSync(path) ? "" : null, html, fileOk };
    return { path, text: viewGot.size > VIEW_MAX_BYTES ? "" : viewGot.text, html, fileOk };
  };
  const planPath = join(dir, "plan.json");
  const planGot = read(planPath, "head", VIEW_MAX_BYTES);
  const planJson = planGot && planGot.size <= VIEW_MAX_BYTES ? planGot.text : "";
  // The tail: past the cap the oldest posts go, never the newest, and the parser skips the cut first line.
  const board = read(join(dir, "board.jsonl"), "tail", WHOLE_MAX_BYTES);
  const swarm = parseAgySwarm(id, membersJson, board?.text ?? "", runOf, viewSource, planJson, board !== null && board.size > WHOLE_MAX_BYTES);
  return { swarm, exists: true, memberConvs, narratorConv, nextDeadlineMs, stamps };
}

export function readAgySwarms(root?: string, only?: string, now = Date.now()): Swarm[] {
  const dirs = only === undefined ? listAgySwarmDirs(root) : [agySwarmDir(only, root)].filter((d) => d !== null);
  return dirs.flatMap((loc) => {
    const { swarm, exists } = inspectAgySwarm(loc, now);
    if (!swarm && exists) {
      // Say so, or a swarm missing from one read looks deleted.
      console.error(`agy: swarm ${loc.id} did not parse on this read; omitting it (next read gets it whole)`);
    }
    return swarm ? [swarm] : [];
  });
}

const PATH_MAX = 4096;
const NOT_LINKED = "Could not show that file: it or the narrator's view cannot be read, or the view no longer links to it.";

/** Resolved `brain` root for `brainFile`, or null when it cannot resolve. */
function brainFileRoot(brain: string): string | null {
  try {
    return realpathSync(brain);
  } catch {
    return null;
  }
}

/**
 * agy's allow-list for view.json `file` actions: an absolute path with no "." or ".." segments and
 * no %, NUL or backslash that resolves, symlinks followed, to a regular file under `root` (from
 * `brainFileRoot`). Returns the resolved path, or null.
 */
function brainFileResolved(root: string, target: string): string | null {
  if (!target || target.length > PATH_MAX || !isAbsolute(target)) return null;
  if (["%", "\0", "\\"].some((c) => target.includes(c)) || target.split("/").some((seg) => seg === "." || seg === "..")) return null;
  try {
    const real = realpathSync(target);
    return real.startsWith(`${root}/`) && statSync(real).isFile() ? real : null;
  } catch {
    return null;
  }
}

export function brainFile(brain: string, target: string): string | null {
  const root = brainFileRoot(brain);
  return root === null ? null : brainFileResolved(root, target);
}

/**
 * `brainFile` plus the identity (dev, ino) of the file it checked, for `readHeadOfVerified` to
 * compare with the handle it opens: a file swapped in after the check has another inode.
 */
function brainFileVerified(brain: string, target: string): { real: string; dev: number; ino: number } | null {
  const real = brainFile(brain, target);
  if (!real) return null;
  try {
    const st = statSync(real);
    if (!st.isFile()) return null;
    // Stamp between two resolves: only a name pointing at `real` before and after can vouch for it.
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
 * Whether the swarm's current view lists `target` as a file action. Reads the raw view, not the
 * sanitized one the Overview shows, so an item dropped there still links its file; whether the
 * file may be read is `brainFileVerified`'s decision.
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
  const entries = rosterEntries(roster.members);
  const { got: viewGot } = readViewFile(dir, brain, narratorConversation(entries));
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
  if (!verified) throw new Error(NOT_LINKED);
  const file = readHeadOfVerified(hit!.brain, verified.real, verified);
  return { name: basename(verified.real), ...file };
}

/**
 * The first RAW_MAX_BYTES of the file `brainFileVerified` checked. The open handle must have the
 * checked inode, so a name swapped after the check cannot redirect the read; a mismatch is
 * retried in case the swap settles, then refused.
 */
function readHeadOfVerified(brain: string, path: string, verified: { dev: number; ino: number }): { text: string; truncated: boolean } {
  for (let attempt = 0; attempt < 3; attempt++) {
    let fd: number;
    try {
      fd = openSync(path, "r");
    } catch {
      throw new Error(NOT_LINKED);
    }
    try {
      const opened = fstatSync(fd);
      if (!opened.isFile() || opened.dev !== verified.dev || opened.ino !== verified.ino) continue;
      let real: string;
      let root: string;
      try {
        real = realpathSync(path);
        root = realpathSync(brain);
      } catch {
        throw new Error(NOT_LINKED);
      }
      if (!real.startsWith(`${root}/`)) continue;
      const len = Math.min(opened.size, RAW_MAX_BYTES);
      const buf = Buffer.allocUnsafe(len);
      let off = 0;
      while (off < len) {
        const n = readSync(fd, buf, off, len - off, off);
        if (n <= 0) break;
        off += n;
      }
      // A short read is a cut file, whatever its size said.
      return { text: buf.toString("utf8", 0, off), truncated: opened.size > RAW_MAX_BYTES || off < len };
    } finally {
      closeSync(fd);
    }
  }
  throw new Error(NOT_LINKED);
}

/** members.json, board.jsonl and the narrator's view.json of one agy swarm, for the Raw tab. */
export function agyRawFiles(id: string, root?: string): { name: string; text: string; truncated: boolean }[] {
  const hit = agySwarmDir(id, root);
  if (!hit) return [];
  // The narrator lookup needs JSON that parses, so a members.json cut to its tail is read again
  // from the start.
  const membersFile = readTailOf(join(hit.dir, "members.json"), RAW_MAX_BYTES);
  let narratorConv: string | undefined;
  try {
    const members: unknown = JSON.parse(
      membersFile?.truncated ? (readFileOrNull(join(hit.dir, "members.json"), "whole", 0)?.text ?? "") : (membersFile?.text ?? ""),
    );
    const all = isRecord(members) && isRecord(members.members) ? rosterEntries(members.members) : [];
    narratorConv = narratorConversation(all);
  } catch {
    narratorConv = undefined; // roster mid-write; the view is looked up in the swarm dir only
  }
  const files: { name: string; text: string; truncated: boolean }[] = [];
  if (membersFile) files.push({ name: "members.json", ...membersFile });
  const board = readTailOf(join(hit.dir, "board.jsonl"), RAW_MAX_BYTES);
  if (board) files.push({ name: "board.jsonl", ...board });
  for (const path of viewCandidates(hit.dir, hit.brain, narratorConv)) {
    const file = readTailOf(path, RAW_MAX_BYTES);
    if (file) {
      files.push({ name: "view.json", ...file });
      break;
    }
  }
  return files;
}
