// Who does what, read off a swarm the way agy's Overview does (hive.js in its swarm_board sidecar):
// tasks from the narrator's workstreams, else one per member named by plan.json or its brief;
// "waiting on" from a member's last post asking someone who has not answered since; and a
// closed swarm once the coordinator posts [done] while nobody works and nothing alerts.
import { saysFailed } from "./replay";
import { dropTrailingHighs, isWsCode, type Member, type Overview, type Post, type Swarm, type ViewRef } from "./swarm";

/** Narrator workstream states plus "stopped" for a killed member that never posted or ended on a failed step, as in agy. */
export type TaskState = Overview["workstreams"][number]["state"] | "stopped";

export interface Waiting {
  readonly on: string;
  readonly seq: number;
}

export interface Task {
  readonly id: string;
  readonly title: string;
  readonly line: string;
  readonly owners: readonly string[];
  readonly state: TaskState;
  readonly refs: readonly ViewRef[];
  readonly progress: { readonly done: number; readonly total: number } | null;
  /** Why a task is blocked: its owner waits on this member. */
  readonly waiting: Waiting | null;
}

export interface Thread {
  readonly id: string;
  readonly title: string;
  readonly goal: string;
  readonly now: string;
  readonly tasks: readonly Task[];
}

export interface BoardModel {
  /** The coordinator closed the swarm with [done]; earlier asks are history. */
  readonly closed: boolean;
  readonly goal: { readonly title: string; readonly line: string } | null;
  readonly tasks: readonly Task[];
  readonly threads: readonly Thread[];
  /** Members (not the coordinator) by their task name. */
  readonly titles: ReadonlyMap<string, string>;
  readonly waiting: ReadonlyMap<string, Waiting>;
}

const isWsAt = (s: string, i: number): boolean => isWsCode(s.charCodeAt(i));
/** `[\w-]` at `i`; false past the end. */
const isNameAt = (s: string, i: number): boolean => {
  const c = s.charCodeAt(i);
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 45;
};
/**
 * Index past the leading `@name` mentions of `text` from `i`, and the whitespace, commas, colons
 * and dashes agy allows after each.
 */
function skipMentions(text: string, i: number): number {
  while (text[i] === "@" && isNameAt(text, i + 1)) {
    i++;
    while (isNameAt(text, i)) i++;
    while (i < text.length && (isWsAt(text, i) || ",:-–—".includes(text[i]!))) i++;
  }
  return i;
}
const DONE_TAG = /(?:\*\*|\*|`|_)?\[done\]/iy;
/**
 * Whether `text` opens with `[done]` after whitespace, `@name` mentions and one emphasis run:
 * agy's closed-swarm test. A walk, so a post of many mentions cannot backtrack.
 */
function isClosedPost(text: string): boolean {
  let i = 0;
  while (isWsAt(text, i)) i++;
  DONE_TAG.lastIndex = skipMentions(text, i);
  return DONE_TAG.test(text);
}
/** A post that asks its first recipient for something. */
const ASKS = /\?|could you|can you|please|ping me|waiting on/i;
/** A board seq that can be compared and copied exactly: a positive safe integer, else null. */
const seqOf = (v: number): number | null => (Number.isSafeInteger(v) && v > 0 ? v : null);
/** Progress as the swarm schema states it: safe-integer counts, `done` >= 0, `total` > 0. */
const progressOf = (p: { readonly done: number; readonly total: number } | null): { readonly done: number; readonly total: number } | null =>
  p && Number.isSafeInteger(p.done) && p.done >= 0 && Number.isSafeInteger(p.total) && p.total > 0 ? { done: p.done + 0, total: p.total } : null;
/** Copies of workstream refs, without seq refs that are not valid board positions. */
const validRefs = (refs: readonly ViewRef[]): ViewRef[] => {
  const out: ViewRef[] = [];
  for (const r of refs) {
    if (!("seq" in r)) out.push({ member: r.member });
    else {
      const seq = seqOf(r.seq);
      if (seq !== null) out.push({ seq });
    }
  }
  return out;
};
const TITLE_WORDS = 16;
/** Words kept past TITLE_WORDS so the strips in briefTitle can delete words and still fill the title. A strip wider than this shortens the title. */
const TITLE_HEADROOM_WORDS = 64;
/** Bounds that head in chars too: one token of any length counts as one word. */
const TITLE_HEAD_MAX_CHARS = 4096;
/** Narrator attention kinds agy routes to the coordinator; failures, stuck and errors are issues, fyi nothing. */
const ASKS_COORDINATOR: ReadonlySet<string> = new Set(["decision", "review", "quota"]);

function clipWords(s: string, max: number): string {
  let lo = 0;
  const n = s.length;
  while (lo < n && isWsAt(s, lo)) lo++;
  const words: string[] = [];
  let over = false;
  while (lo < n) {
    let hi = lo;
    while (hi < n && !isWsAt(s, hi)) hi++;
    words.push(s.slice(lo, hi));
    if (words.length >= max) {
      let j = hi;
      while (j < n && isWsAt(s, j)) j++;
      over = j < n;
      break;
    }
    lo = hi;
    while (lo < n && isWsAt(s, lo)) lo++;
  }
  const joined = words.join(" ");
  return over ? `${joined.replace(STRIP_TRAILING, "")}…` : joined.replace(STRIP_TRAILING_PERIOD, "");
}

/** One "@name" and the separators after it. A name the text runs on from, as in "@bob's", "@bob/x.ts" or "@bob请",
 *  is part of the text, and so are a colon or hyphen that opens a word, as in "@bob :tada:" or "@bob --force", and
 *  a dash on a later line, which is a list. That line keeps its indent, so list items stay level. */
const LEADING_MENTION = /\s*@([\w.-]+)(?=[\s,:\u2013\u2014]|$)(?:[,:]|\s+[,:](?![^\s@]))?(?:[ \t]*(?:[\u2013\u2014]+|-+(?!\S)))?(?:\s*\n(?=[^\S\n]*\S)|\s*)/y;
/**
 * The post's text without the leading mentions its header lists. Any other leading "@" stays, such as a file
 * path or a decorator. A copy "parser-2" is also called by "@parser", as on the server.
 */
export function bodyText({ text, to, all }: Post): string {
  const called = new Set<string>(all ? ["all"] : []);
  for (const name of to) {
    const lower = name.toLowerCase();
    called.add(lower).add(lower.replace(/-\d+$/, ""));
  }
  let at = 0;
  for (;;) {
    LEADING_MENTION.lastIndex = at;
    const m = LEADING_MENTION.exec(text);
    // A period ends the sentence, not the name.
    if (!m || !called.has(m[1]!.toLowerCase().replace(/\.+$/, ""))) break;
    at += m[0].length;
  }
  return text.slice(at) || text;
}

/** A post's display line: `bodyText` without the indent it can start with, whitespace folded, at most 180 chars
 *  without splitting a surrogate pair. */
function clipLine(post: Post): string {
  const body = bodyText(post);
  const text = body === post.text ? body : body.trimStart();
  let i = 0;
  let out = "";
  let pendingSpace = false;
  while (i < text.length) {
    const ch = text[i]!;
    if (isWsAt(text, i)) {
      pendingSpace = true;
      i++;
      continue;
    }
    if (pendingSpace) {
      if (out.length >= 180) break;
      out += " ";
      pendingSpace = false;
    }
    if (out.length >= 180) break;
    out += ch;
    i++;
  }
  if (pendingSpace && i >= text.length && out.length < 180) out += " ";
  return dropTrailingHighs(out, out.length);
}

/** Strip-name pattern per member name, oldest out first. */
const NAME_PATTERNS = new Map<string, RegExp>();
const NAME_PATTERNS_MAX = 128;
function namePattern(name: string): RegExp {
  let re = NAME_PATTERNS.get(name);
  if (re) return re;
  const nm = name.replace(/[.*+?^${}()|[\]\\-]/g, "\\$&");
  re = new RegExp(`^[\`'"*]*@?${nm}(?![\\w-])[\`'"*]*\\s*(?:[,:–—-]|\\bis\\b)?\\s*`, "i");
  if (NAME_PATTERNS.size >= NAME_PATTERNS_MAX) NAME_PATTERNS.delete(NAME_PATTERNS.keys().next().value!);
  NAME_PATTERNS.set(name, re);
  return re;
}

/** End of the `keep`-th word of `s`, at most `maxChars`, even mid-word. */
function wordHeadEnd(s: string, keep: number, maxChars: number): number {
  let lo = 0;
  const n = Math.min(s.length, maxChars);
  let seen = 0;
  while (lo < n) {
    while (lo < n && isWsAt(s, lo)) lo++;
    if (lo >= n) break;
    let hi = lo;
    while (hi < n && !isWsAt(s, hi)) hi++;
    if (++seen >= keep) return hi;
    lo = hi;
  }
  return n;
}

/** A task name from a brief, as agy shortens it: first sentence, without "You are", the name or an article. */
export function briefTitle(text: string, name: string): string {
  // Cached per (text, name) because every reply derives the titles again. Nested, so no key copies the brief.
  const byName = titleCache.get(text);
  const hit = byName?.get(name);
  if (hit !== undefined) return hit;
  const out = titleUncached(text, name);
  if (byName) {
    if (byName.size >= 128) byName.delete(byName.keys().next().value!);
    byName.set(name, out);
  } else {
    if (titleCache.size >= 512) titleCache.delete(titleCache.keys().next().value!);
    titleCache.set(text, new Map([[name, out]]));
  }
  return out;
}
const titleCache = new Map<string, Map<string, string>>();
const STRIP_BOLD = /\*\*([^*]+)\*\*/g;
const STRIP_PAREN = /\s*\((?:you\b|your\b)[^)]*\)?/gi;
const STRIP_YOU = /^(?:you\s+(?:are|own|handle|drive|run|lead|manage)|your\s+(?:role|job|task|assignment|goal|focus)\s+is(?:\s+to)?|assignment\s*:|role\s*:|task\s*:)\s*/i;
const STRIP_MARKS = /\*\*|__|`/g;
const STRIP_ARTICLE = /^(?:the|a|an|this\s+swarm's)\s+/i;
const STRIP_TRAILING = /[,;:.]+$/;
const STRIP_TRAILING_PERIOD = /[.:]+$/;
function titleUncached(text: string, name: string): string {
  let s = text;
  if (s[0] === "@") {
    let j = 1;
    while (j < s.length && !isWsAt(s, j)) j++;
    while (j < s.length && (isWsAt(s, j) || s[j] === "," || s[j] === ":")) j++;
    s = s.slice(j);
  }
  {
    // Only the head is scanned: words past it cannot reach the title.
    const headEnd = wordHeadEnd(s, TITLE_WORDS + TITLE_HEADROOM_WORDS, TITLE_HEAD_MAX_CHARS);
    const scanEnd = Math.min(headEnd, s.length);
    let end = s.length;
    for (let i = 0; i < scanEnd; i++) {
      const ch = s[i]!;
      if (ch === "\n") {
        end = i;
        break;
      }
      if (ch === "." || ch === "!" || ch === "?") {
        // `**. Next` is a boundary too, since the `**` is stripped below.
        let k = i + 1;
        while (s[k] === "*" && s[k + 1] === "*") k += 2;
        if (k < s.length && isWsAt(s, k)) {
          end = i + 1;
          break;
        }
      }
    }
    const head = s.slice(0, Math.min(end, headEnd));
    s = head.includes("**") ? head.replace(STRIP_BOLD, "$1") : head;
  }
  // The gates below only skip replaces that could not match.
  if (s.includes("(")) s = s.replace(STRIP_PAREN, "");
  { const c0 = s.charCodeAt(0); if ((c0 >= 65 && c0 <= 90) || (c0 >= 97 && c0 <= 122)) s = s.replace(STRIP_YOU, ""); }
  s = s.replace(namePattern(name), "");
  {
    let hasMark = false;
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      if (c === 42 || c === 95 || c === 96) { hasMark = true; break; }
    }
    if (hasMark) s = s.replace(STRIP_MARKS, "");
  }
  { const c0 = s.charCodeAt(0); if (c0 === 84 || c0 === 116 || c0 === 65 || c0 === 97) s = s.replace(STRIP_ARTICLE, ""); }
  s = clipWords(s, TITLE_WORDS);
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : "";
}

/** Whether `text` opens with exactly `atName` ("@" + name): "@parser-2" does not open with "@parser". */
function opensWith(text: string, atName: string): boolean {
  return text.startsWith(atName) && !isNameAt(text, atName.length);
}
/** Names the "@" + [\w-] index below can hold; others, like "a.b", are searched for. */
const WORD_NAME = /^[\w-]+$/;

/** The coordinator's closing [done] is the last post and no one but narrators and monitors works or has an alert. */
export function swarmClosed({ members, posts, coordinator }: Pick<Swarm, "members" | "posts" | "coordinator">): boolean {
  const last = posts[posts.length - 1];
  if (last?.from !== coordinator || !isClosedPost(last.text)) return false;
  return !members.some((m) => !m.support && (m.state === "working" || m.alert !== null));
}

export function boardModel(s: Swarm): BoardModel {
  const workers: typeof s.members = [];
  const support = new Set<string>();
  let anyWaitingWorker = false;
  for (const m of s.members) {
    if (m.support) {
      support.add(m.name);
      continue;
    }
    if (m.name === s.coordinator) continue;
    if (m.state === "waiting") anyWaitingWorker = true;
    workers.push(m);
  }
  const closed = swarmClosed(s);

  // One board pass collects the last post per worker and the briefs, only as far as they are read below.
  const viewHasWorkstreams = (s.overview?.workstreams.length ?? 0) > 0;
  const planEarly = s.overview ? null : s.plan;
  const needLast = !viewHasWorkstreams || (!closed && anyWaitingWorker);
  // Own keys only: a member named "constructor" must not read Object.prototype.
  const plannedTitle = (name: string) => (planEarly && Object.hasOwn(planEarly.tasks, name) ? planEarly.tasks[name] : undefined);
  const needBriefs = workers.some((m) => !plannedTitle(m.name));
  const last = new Map<string, Post>();
  const opened: Post[] = [];
  const lone = new Map<string, Post>();
  if (needBriefs) {
    for (const p of s.posts) {
      if (p.brief && p.to.length === 1 && !lone.has(p.to[0]!)) lone.set(p.to[0]!, p);
      if (p.from === s.coordinator && p.text[0] === "@") opened.push(p);
    }
  }
  if (needLast) {
    let wanted: Set<string> | null = null;
    for (const m of workers) if (!viewHasWorkstreams || m.state === "waiting") (wanted ??= new Set<string>()).add(m.name);
    if (wanted) {
      let remaining = wanted.size;
      for (let i = s.posts.length - 1; i >= 0 && remaining > 0; i--) {
        const p = s.posts[i]!;
        if (wanted.has(p.from) && !last.has(p.from)) {
          last.set(p.from, p);
          if (--remaining === 0) break;
        }
      }
    }
  }
  const briefs = needBriefs ? { opened, lone } : null;

  const waiting = new Map<string, Waiting>();
  if (!closed) {
    // Only a waiting worker whose last post asks its first recipient waits; narrators and monitors do not
    // count as recipients, as in agy. Any later post from that recipient clears the wait. In a Paseo swarm only
    // one addressed to the asker does: there each turn is a post to the agent's own parent, or to "you".
    const asks: { name: string; to: string; seq: number }[] = [];
    for (const m of workers) {
      if (m.state !== "waiting") continue;
      const lp = last.get(m.name);
      const to = lp?.to.find((n) => !support.has(n));
      if (!lp || !to || lp.all || !ASKS.test(lp.text)) continue;
      const seq = seqOf(lp.seq);
      if (seq === null) continue;
      asks.push({ name: m.name, to, seq });
    }
    if (asks.length) {
      const paseo = s.source === "paseo";
      const targets = new Set<string>();
      for (const a of asks) targets.add(a.to);
      // Highest valid seq posted by each target, in a Paseo swarm by each target to each recipient.
      const maxSeq = new Map<string, number>();
      const keyOf = (from: string, to: string | undefined) => (paseo ? JSON.stringify([from, to]) : from);
      for (const p of s.posts) {
        if (!targets.has(p.from)) continue;
        const seq = seqOf(p.seq);
        if (seq === null) continue;
        // A Paseo post has one recipient.
        const key = keyOf(p.from, p.to[0]);
        const cur = maxSeq.get(key);
        if (cur === undefined || seq > cur) maxSeq.set(key, seq);
      }
      for (const a of asks) {
        const latest = maxSeq.get(keyOf(a.to, a.name));
        if (latest === undefined || latest <= a.seq) waiting.set(a.name, { on: a.to, seq: a.seq });
      }
    }
    // agy: a worker's decision, review or quota item in the narrator's view waits on the coordinator.
    let bySeq: ReadonlyMap<number, Post> | null = null;
    let workerState: ReadonlyMap<string, Member["state"]> | null = null;
    for (const a of s.overview?.attention ?? []) {
      if (!ASKS_COORDINATOR.has(a.kind)) continue;
      let post: Post | undefined;
      let from: string | undefined;
      for (const r of a.refs) {
        if ((from === undefined || from === s.coordinator) && "member" in r) from = r.member;
        if (post === undefined && "seq" in r) {
          const rSeq = seqOf(r.seq);
          if (rSeq !== null) {
            if (!bySeq) {
              const m = new Map<number, Post>();
              for (const p of s.posts) { const seq = seqOf(p.seq); if (seq !== null) m.set(seq, p); }
              bySeq = m;
            }
            post = bySeq.get(rSeq);
          }
        }
        if (from !== undefined && from !== s.coordinator && post !== undefined) break;
      }
      from ??= post?.from;
      if (!from || from === s.coordinator || waiting.has(from)) continue;
      if (!workerState) {
        const ws = new Map<string, Member["state"]>();
        for (const m of workers) ws.set(m.name, m.state);
        workerState = ws;
      }
      const state = workerState.get(from);
      if (state === undefined || state === "killed") continue;
      waiting.set(from, { on: s.coordinator, seq: (post && seqOf(post.seq)) || 0 });
    }
    // agy: a worker out of quota waits on the coordinator too; errors and stuck are issues, not asks.
    for (const m of workers) if (m.alert === "quota" && m.state !== "killed" && !waiting.has(m.name)) waiting.set(m.name, { on: s.coordinator, seq: 0 });
  }

  const plan = planEarly;
  const titles = new Map<string, string>();
  // First coordinator opening per "@name", built on first use. A coordinator's opening wins over a lone brief.
  let openedByName: Map<string, string> | null = null;
  const openedIndex = (): Map<string, string> => {
    if (openedByName) return openedByName;
    const idx = new Map<string, string>();
    for (const p of briefs!.opened) {
      let end = 1;
      while (isNameAt(p.text, end)) end++;
      const atName = p.text.slice(0, end);
      if (!idx.has(atName)) idx.set(atName, p.text);
    }
    openedByName = idx;
    return idx;
  };
  for (const m of workers) {
    const planned = plannedTitle(m.name);
    if (planned) {
      titles.set(m.name, planned);
      continue;
    }
    if (!briefs) continue;
    const atName = "@" + m.name;
    const brief = WORD_NAME.test(m.name)
      ? (openedIndex().get(atName) ?? briefs.lone.get(m.name)?.text)
      : (briefs.opened.find((p) => opensWith(p.text, atName))?.text ?? briefs.lone.get(m.name)?.text);
    const title = brief !== undefined ? briefTitle(brief, m.name) : "";
    if (title) titles.set(m.name, title);
  }

  const view = s.overview;
  const tasks: Task[] = [];
  if (view?.workstreams.length) {
    for (const w of view.workstreams) {
      const state: TaskState = closed && w.state !== "failed" ? "done" : w.state;
      let blockedBy: Waiting | undefined;
      if (state !== "done") for (const o of w.owners) if ((blockedBy = waiting.get(o))) break;
      tasks.push({
        id: w.id,
        title: w.short?.title || w.title,
        line: w.short?.line || w.note,
        // Copied: the model outlives the reply it was read from.
        owners: w.owners.length ? [...w.owners] : [s.coordinator],
        state: blockedBy && state !== "blocked" ? "blocked" : state,
        refs: validRefs(w.refs),
        progress: progressOf(w.progress),
        waiting: blockedBy ?? null,
      });
    }
  } else {
    for (const m of workers) {
      const lp = last.get(m.name);
      const w = waiting.get(m.name) ?? null;
      const state: TaskState =
        m.state === "killed"
          ? // A native subagent posts once, when it ends, opening with the status its provider reported. One
            // without a post was cut off.
            m.native && (!lp || saysFailed(lp.text))
            ? "failed"
            : !lp || m.stepFailed
              ? "stopped"
              : "done"
          : w || m.alert !== null
            ? "blocked"
            : m.state === "working" || m.needsYou
              ? "active"
              : lp
                ? closed || isClosedPost(lp.text)
                  ? "done"
                  : "review"
                : "queued";
      tasks.push({
        id: m.name,
        title: titles.get(m.name) || m.name,
        line: lp ? clipLine(lp) : "No posts yet",
        owners: [m.name],
        state,
        refs: lp && seqOf(lp.seq) !== null ? [{ seq: lp.seq }] : [],
        progress: null,
        waiting: w,
      });
    }
  }

  const threads: Thread[] = [];
  const threadRows = view ? view.threads : plan?.threads ?? [];
  let byId: Map<string, Task> | null = null;
  for (const t of threadRows) {
    if (!byId) {
      byId = new Map<string, Task>();
      for (const task of tasks) byId.set(task.id, task);
    }
    const own: Task[] = [];
    for (const id of "workstreams" in t ? t.workstreams : t.tasks) {
      const task = byId.get(id);
      if (task) own.push(task);
    }
    if (own.length) threads.push({ id: t.id, title: t.title, goal: t.goal, now: "now" in t ? t.now : "", tasks: own });
  }
  const goal = view?.goal ?? plan?.goal ?? null;
  return { closed, goal: goal ? { ...goal } : null, tasks, threads, titles, waiting };
}
