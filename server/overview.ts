// agy's narrator Overview: <swarm dir>/view.json, else <brain>/<narratorConv>/swarm_view/view.json.
// The file is untrusted model output, so every field is checked here the way agy's own pane
// re-validates it: unknown enums coerced, strings and lists clamped, bad actions dropped, refs to
// posts past the board head or to non-members dropped, and items left with no citation removed.
import type { Overview, Plan, ViewAction, ViewRef } from "../shared/swarm";
import { dropTrailingHighs, isRecord, isWsCode } from "../shared/swarm";
import { countOf } from "./native";

/** agy ignores a larger view.json. */
export const VIEW_MAX_BYTES = 64 * 1024;
const TEXT_MAX = 400;
const LIST_MAX = 30;
const ID_MAX = 40;
const ID = /^[a-z0-9-]{1,40}$/;

const KINDS = ["decision", "failure", "review", "stuck", "quota", "error", "fyi"] as const;
const SEVERITIES = ["high", "med", "low"] as const;
const STATES = ["queued", "active", "blocked", "review", "done", "failed"] as const;
/** agy's pane ranks attention by severity; the narrator's order holds within one. */
const SEVERITY_RANK: Record<(typeof SEVERITIES)[number], number> = { high: 0, med: 1, low: 2 };

/** Trimmed and clamped to `max` UTF-16 units, without a trailing half of a surrogate pair. A lone low surrogate is kept as written. */
const str = (v: unknown, max = TEXT_MAX) => {
  if (typeof v !== "string") return "";
  // Not String.trim: it copies the whole of an oversized untrusted field.
  const rawLen = v.length;
  let lo = 0;
  while (lo < rawLen && isWsCode(v.charCodeAt(lo))) lo++;
  if (lo >= rawLen) return "";
  let hi = Math.min(rawLen, lo + max);
  while (hi > lo && isWsCode(v.charCodeAt(hi - 1))) hi--;
  const t = v.slice(lo, hi);
  return dropTrailingHighs(t, t.length);
};
/** An array input and how many of its items to read, at most LIST_MAX. */
const capOf = (v: unknown): { src: unknown[]; lim: number } => (Array.isArray(v) ? { src: v, lim: Math.min(v.length, LIST_MAX) } : { src: [], lim: 0 });
function oneOf<T extends string>(v: unknown, allowed: readonly T[], fallback: T): T {
  return typeof v === "string" && allowed.includes(v as T) ? (v as T) : fallback;
}

function httpsUrl(v: unknown): URL | null {
  if (typeof v !== "string" || !v.startsWith("https://")) return null;
  try {
    const url = new URL(v);
    return url.protocol === "https:" && !url.username && !url.password ? url : null;
  } catch {
    return null; // not a URL; the action is dropped
  }
}

const idOf = (v: unknown, i: number, prefix: string) => (typeof v === "string" && ID.test(v) ? v : `${prefix}-${i}`);
/**
 * Ids must be unique within their list: they are React keys and the thread-to-workstream join.
 * The first use keeps the id; later ones get a numbered form no other item has.
 */
const uniqueIds = <T extends { id: string }>(items: T[]): T[] => {
  let taken: Set<string> | null = null;
  const seen = new Set<string>();
  // Copied only on the first rename.
  let out: T[] | null = null;
  for (let i = 0; i < items.length; i++) {
    const x = items[i]!;
    const base = x.id;
    if (!seen.has(base)) {
      seen.add(base);
      out?.push(x);
      continue;
    }
    if (!taken) {
      taken = new Set<string>();
      for (const y of items) taken.add(y.id);
    }
    const prefix = base.includes("-") ? base.slice(0, base.lastIndexOf("-")) : base;
    let n = i;
    const candOf = (k: number) => {
      const suffix = `-${k}`;
      return `${prefix.slice(0, ID_MAX - suffix.length)}${suffix}`;
    };
    let cand = candOf(n);
    while (taken.has(cand)) cand = candOf(++n);
    taken.add(cand);
    seen.add(cand);
    out ??= items.slice(0, i);
    out.push({ ...x, id: cand });
  }
  return out ?? items;
};
const PROGRESS_IN_NOTE = /(?<!cl\/)(?<!\d\.)(?<![\d/])\b(\d{1,2})\s*(?:\/|of)\s*(\d{1,2})\b(?![\d/])(?!\s*(?:AM|PM|am|pm))/;
const NOTE_TOTAL_MIN = 2;
const NOTE_TOTAL_MAX = 60;
const PERCENT = 100;

/** agy's reading of a workstream's progress: an object, a percent, or a count in its note. */
function progressOf(v: unknown, note: string): { done: number; total: number } | null {
  if (isRecord(v)) {
    const total = countOf(v.total);
    // A present but invalid `done` is not 0 done: it falls through to the note, as an invalid total does.
    const done = countOf(v.done);
    if (total !== null && total > 0 && (done !== null || !("done" in v))) {
      return { done: Math.min(total, done ?? 0), total };
    }
  }
  // A fractional percent is not a count and falls through too.
  if (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v <= PERCENT) return { done: v + 0, total: PERCENT };
  const m = PROGRESS_IN_NOTE.exec(note);
  const done = Number(m?.[1]);
  const total = Number(m?.[2]);
  return m && total >= NOTE_TOTAL_MIN && total <= NOTE_TOTAL_MAX && done <= total ? { done, total } : null;
}
const titledOf = (v: unknown, titleMax: number, lineMax: number) => {
  if (!isRecord(v)) return null;
  const title = str(v.title, titleMax);
  return title ? { title, line: str(v.line, lineMax) } : null;
};
const goalOf = (v: unknown) => titledOf(v, 80, 120);
const shortOf = (v: unknown) => titledOf(v, 60, 90);

/** plan.json, checked like view.json: unknown members dropped, text and lists clamped. */
export function sanitizePlan(raw: unknown, roster: ReadonlySet<string>): Plan | null {
  if (!isRecord(raw)) return null;
  const tasks: Plan["tasks"] = {};
  if (isRecord(raw.tasks)) {
    // By roster, not by key: a plan can hold thousands of unknown names.
    for (const n of roster) {
      if (!Object.hasOwn(raw.tasks, n)) continue;
      const t = raw.tasks[n];
      const s = typeof t === "string" ? str(t, 120) : "";
      // Assigning a member named "__proto__" would run the setter and drop the task.
      if (s) Object.defineProperty(tasks, n, { value: s, writable: true, enumerable: true, configurable: true });
    }
  }
  const threadRows: Array<{ id: string; title: string; goal: string; tasks: string[] }> = [];
  {
    const { src, lim: srcLim } = capOf(raw.threads);
    for (let i = 0; i < srcLim; i++) {
      const t = src[i];
      if (!isRecord(t) || !Array.isArray(t.tasks)) continue;
      const title = str(t.title, 80);
      if (!title) continue;
      const threadTasks: string[] = [];
      const lim = Math.min(t.tasks.length, LIST_MAX);
      for (let j = 0; j < lim; j++) {
        const n = t.tasks[j];
        if (typeof n === "string" && roster.has(n) && !threadTasks.includes(n)) threadTasks.push(n);
      }
      threadRows.push({ id: idOf(t.id, i, "t"), title, goal: str(t.goal), tasks: threadTasks });
    }
  }
  const threads = uniqueIds(threadRows);
  return { goal: goalOf(raw.goal), threads, tasks };
}

/** agy stops checking `file` actions past this many. */
const MAX_FILE_ACTIONS = 64;

/** `fileOk` says whether a `file` action's target may be shown (agy's brain/ allow-list); none by default. */
export function sanitizeView(
  raw: unknown,
  roster: ReadonlySet<string>,
  head: number,
  fileOk: (target: string) => boolean = () => false,
  /** A roster copy the caller already took and will not change; by default it is copied here. */
  rosterSnapIn?: ReadonlySet<string>,
): Overview | null {
  if (!isRecord(raw)) return null;
  // fileOk is caller code and runs mid-parse: it must not change which members this parse admits.
  const rosterSnap = rosterSnapIn ?? new Set(roster);
  let fileChecks = 0;
  // An invalid head admits no seq.
  const headOk = countOf(head);
  const refsOf = (v: unknown): ViewRef[] => {
    const out: ViewRef[] = [];
    const { src, lim } = capOf(v);
    for (let j = 0; j < lim; j++) {
      const r = src[j];
      if (!isRecord(r)) continue;
      if (typeof r.seq === "number" && Number.isSafeInteger(r.seq) && r.seq > 0 && headOk !== null && r.seq <= headOk) out.push({ seq: r.seq });
      else if (typeof r.member === "string" && rosterSnap.has(r.member)) out.push({ member: r.member });
    }
    return out;
  };
  const actionsOf = (v: unknown): ViewAction[] => {
    const out: ViewAction[] = [];
    const { src, lim } = capOf(v);
    for (let j = 0; j < lim; j++) {
      const a = src[j];
      if (!isRecord(a)) continue;
      const { type, target } = a;
      const label = str(a.label, 60);
      if (type === "open_conv") {
        if (typeof target === "string" && rosterSnap.has(target)) out.push({ type, target, label: label || `Open ${target}` });
      } else if (type === "board_post") {
        if (typeof target === "number" && Number.isSafeInteger(target) && target > 0 && headOk !== null && target <= headOk) out.push({ type, target, label: label || `#${target}` });
      } else if (type === "url") {
        const url = httpsUrl(target);
        if (url) out.push({ type, target: url.href, label: label || url.host });
      } else if (type === "file" && typeof target === "string" && ++fileChecks <= MAX_FILE_ACTIONS && fileOk(target)) {
        out.push({ type, target, label: label || target.slice(target.lastIndexOf("/") + 1) || target });
      }
    }
    return out;
  };
  // Items without a valid ref are dropped before their other fields are read, but their file actions still
  // count toward MAX_FILE_ACTIONS.
  const attention: Overview["attention"] = [];
  {
    const { src, lim: srcLim } = capOf(raw.attention);
    for (let i = 0; i < srcLim; i++) {
      const a = src[i];
      if (!isRecord(a)) continue;
      const refs = refsOf(a.refs);
      if (!refs.length) {
        const { src, lim } = capOf(a.actions);
        for (let j = 0; j < lim; j++) {
          const act = src[j];
          if (isRecord(act) && act.type === "file" && typeof act.target === "string") fileChecks++;
        }
        continue;
      }
      attention.push({
        id: idOf(a.id, i, "att"),
        kind: oneOf(a.kind, KINDS, "fyi"),
        severity: oneOf(a.severity, SEVERITIES, "low"),
        title: str(a.title),
        why: str(a.why),
        refs,
        actions: actionsOf(a.actions),
      });
    }
  }
  const dedupedAttention = uniqueIds(attention).sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity]);
  // Ids are final before threads join on them.
  const workstreams: Overview["workstreams"] = [];
  {
    const { src, lim: srcLim } = capOf(raw.workstreams);
    for (let i = 0; i < srcLim; i++) {
      const w = src[i];
      if (!isRecord(w)) continue;
      const refs = refsOf(w.refs);
      if (!refs.length) continue;
      const note = str(w.note);
      const owners: string[] = [];
      if (Array.isArray(w.owners)) {
        const lim = Math.min(w.owners.length, LIST_MAX);
        for (let j = 0; j < lim; j++) {
          const o = w.owners[j];
          if (typeof o === "string" && rosterSnap.has(o) && !owners.includes(o)) owners.push(o);
        }
      }
      workstreams.push({
        id: idOf(w.id, i, "ws"),
        title: str(w.title),
        owners,
        state: oneOf(w.state, STATES, "active"),
        note,
        refs,
        short: shortOf(w.short),
        progress: progressOf(w.progress, note),
      });
    }
  }
  const dedupedWorkstreams = uniqueIds(workstreams);
  const notes = (v: unknown, prefix: string) => {
    const out: Array<{ id: string; text: string; refs: ViewRef[] }> = [];
    const { src, lim: srcLim } = capOf(v);
    for (let i = 0; i < srcLim; i++) {
      const n = src[i];
      if (!isRecord(n)) continue;
      const refs = refsOf(n.refs);
      if (refs.length) out.push({ id: idOf(n.id, i, prefix), text: str(n.text), refs });
    }
    return uniqueIds(out);
  };
  const goal = goalOf(raw.goal);
  const phaseRaw = isRecord(raw.phase) ? raw.phase : null;
  const phaseTotal = countOf(phaseRaw?.total) ?? 0;
  const phaseLabel = phaseRaw ? str(phaseRaw.label, 40) : "";
  const phase = phaseRaw && phaseLabel
    ? {
        label: phaseLabel,
        index: Math.min(phaseTotal, countOf(phaseRaw.index) ?? 0),
        total: phaseTotal,
      }
    : null;
  const known = new Set<string>();
  if (Array.isArray(raw.threads) && raw.threads.length) for (const w of dedupedWorkstreams) known.add(w.id);
  const threadRows: Array<{ id: string; title: string; goal: string; now: string; workstreams: string[] }> = [];
  {
    const { src, lim: srcLim } = capOf(raw.threads);
    for (let i = 0; i < srcLim; i++) {
      const t = src[i];
      if (!isRecord(t)) continue;
      const title = str(t.title, 80);
      if (!title) continue;
      const threadWs: string[] = [];
      if (Array.isArray(t.workstreams)) {
        const lim = Math.min(t.workstreams.length, LIST_MAX);
        for (let j = 0; j < lim; j++) {
          const w = t.workstreams[j];
          if (typeof w === "string" && known.has(w) && !threadWs.includes(w)) threadWs.push(w);
        }
      }
      threadRows.push({
        id: idOf(t.id, i, "t"),
        title,
        goal: str(t.goal),
        now: str(t.now),
        workstreams: threadWs,
      });
    }
  }
  const threads = uniqueIds(threadRows);
  return {
    // Clamped: a position past the head would read as posts ahead of the board.
    asOfSeq: Math.min(countOf(raw.as_of_seq) ?? 0, headOk ?? 0),
    updatedAt: str(raw.updated_at, 40),
    headline: str(raw.headline),
    goal,
    runningSummary: str(raw.running_summary),
    phase,
    attention: dedupedAttention,
    workstreams: dedupedWorkstreams,
    threads,
    milestones: notes(raw.milestones, "m"),
    risks: notes(raw.risks, "r"),
    feedbackAck: isRecord(raw.feedback_ack) ? str(raw.feedback_ack.text) : "",
    feedbackAckSeq: Math.min((isRecord(raw.feedback_ack) ? countOf(raw.feedback_ack.through_seq) : null) ?? 0, headOk ?? 0),
    stale: false,
  };
}

/** A throwing fileOk reads as "not allowed" and is logged once per target. */
const fileOkWarned = new Set<string>();
const safeFileOk = (fileOk: ((target: string) => boolean) | undefined, target: string): boolean => {
  if (!fileOk) return false;
  try {
    return fileOk(target);
  } catch {
    if (!fileOkWarned.has(target)) {
      if (fileOkWarned.size >= 128) fileOkWarned.delete(fileOkWarned.keys().next().value!);
      fileOkWarned.add(target);
      console.error(`overview: fileOk threw for ${target}; dropping its file action (next read may restore it)`);
    }
    return false;
  }
};
/** Logs once per path and reason that a view could not be used. At most FALLBACK_WARNED_MAX keys, oldest out first. */
const fallbackWarned = new Set<string>();
const FALLBACK_WARNED_MAX = 128;
function warnUnusable(path: string, reason: string): void {
  const key = path + "\0" + reason;
  if (fallbackWarned.has(key)) return;
  if (fallbackWarned.size >= FALLBACK_WARNED_MAX) fallbackWarned.delete(fallbackWarned.keys().next().value!);
  fallbackWarned.add(key);
  console.error(`overview: view ${path} ${reason}; showing the last good one, if any`);
}
const lastGood = new Map<string, Overview>();
/** Bounds the cache: a swarm can be deleted without a final null read. */
const LAST_GOOD_MAX = 32;

// The last good parse as a fresh parse at this roster, head and fileOk would keep it, marked stale.
// `roster` must be a copy: fileOk is caller code and may change the caller's set.
const staleView = (
  prev: Overview,
  roster: ReadonlySet<string>,
  head: number,
  fileOk: ((target: string) => boolean) | undefined,
): Overview => {
  const headOk = countOf(head);
  const refOk = (r: ViewRef) => ("seq" in r ? headOk !== null && r.seq <= headOk : roster.has(r.member));
  // The kept refs, or null when all pass.
  const pruneRefs = (refs: ViewRef[]): ViewRef[] | null => {
    let out: ViewRef[] | null = null;
    for (let i = 0; i < refs.length; i++) {
      const r = refs[i]!;
      if (refOk(r)) {
        if (out) out.push(r);
      } else if (!out) {
        out = refs.slice(0, i);
      }
    }
    return out;
  };
  // One verdict per target per read, as in a fresh parse. Without fileOk every file action is dropped.
  const staleVerdicts = new Map<string, boolean>();
  const fileOkOnce = (target: string): boolean => {
    const recorded = staleVerdicts.get(target);
    if (recorded !== undefined) return recorded;
    const ok = safeFileOk(fileOk, target);
    staleVerdicts.set(target, ok);
    return ok;
  };
  const actionOk = (a: ViewAction) =>
    a.type === "file"
      ? fileOkOnce(a.target)
      : a.type === "open_conv"
        ? roster.has(a.target)
        : a.type === "board_post"
          ? headOk !== null && a.target <= headOk
          : true;
  const citedRefs = <T extends { refs: ViewRef[] }>(items: readonly T[]): T[] => {
    const out: T[] = [];
    for (const i of items) {
      const pruned = pruneRefs(i.refs);
      if (pruned === null) {
        if (i.refs.length) out.push(i);
      } else if (pruned.length) out.push({ ...i, refs: pruned });
    }
    return out;
  };
  const pruneStrings = <T extends { owners: readonly string[] }>(items: T[]): T[] => {
    const out: T[] = [];
    for (const w of items) {
      let owners: string[] | null = null;
      for (let i = 0; i < w.owners.length; i++) {
        const o = w.owners[i]!;
        if (roster.has(o)) {
          owners?.push(o);
        } else if (!owners) {
          owners = w.owners.slice(0, i) as string[];
        }
      }
      out.push(owners ? { ...w, owners } : w);
    }
    return out;
  };
  const pruneThreadWs = (items: Overview["threads"]) => {
    const out: Overview["threads"] = [];
    let knownIds: Set<string> | null = null;
    for (const t of items) {
      let kept: string[] | null = null;
      for (let i = 0; i < t.workstreams.length; i++) {
        const w = t.workstreams[i]!;
        if (!knownIds) {
          knownIds = new Set<string>();
          for (const ws of workstreams) knownIds.add(ws.id);
        }
        if (knownIds.has(w)) {
          kept?.push(w);
        } else if (!kept) {
          kept = t.workstreams.slice(0, i);
        }
      }
      out.push(kept ? { ...t, workstreams: kept } : t);
    }
    return out;
  };
  const attention: Overview["attention"] = [];
  for (const a of citedRefs(prev.attention)) {
    if (a.actions.length === 1 && actionOk(a.actions[0]!)) {
      attention.push(a);
      continue;
    }
    let actions: Overview["attention"][number]["actions"] | null = null;
    for (let i = 0; i < a.actions.length; i++) {
      const x = a.actions[i]!;
      if (actionOk(x)) {
        actions?.push(x);
      } else if (!actions) {
        actions = a.actions.slice(0, i);
      }
    }
    attention.push(actions ? { ...a, actions } : a);
  }
  const workstreams = pruneStrings(citedRefs(prev.workstreams));
  const filtered = {
    ...prev,
    attention,
    workstreams,
    milestones: citedRefs(prev.milestones),
    risks: citedRefs(prev.risks),
    threads: pruneThreadWs(prev.threads),
    asOfSeq: Math.min(countOf(prev.asOfSeq) ?? 0, headOk ?? 0),
    feedbackAckSeq: Math.min(countOf(prev.feedbackAckSeq) ?? 0, headOk ?? 0),
    stale: true,
  };
  return structuredClone(filtered);
};

// Last successful parse per path with its inputs, since every watcher refresh reads view.json again. fileOk is a
// new closure per refresh, so its verdicts are kept per target and re-checked on a hit.
interface ViewMemo { readonly text: string; readonly head: number; readonly roster: ReadonlySet<string>; readonly verdicts: ReadonlyMap<string, boolean>; readonly parsed: Overview }
const viewMemo = new Map<string, ViewMemo>();
const VIEW_MEMO_MAX = 32;

/**
 * Parses `text` (the file at `path`, or null when absent). A torn or oversized file serves the last
 * good parse, pruned to this roster and head and marked stale; a deleted file is forgotten. Every
 * caller gets its own copy.
 */
export function readView(
  path: string,
  text: string | null,
  roster: ReadonlySet<string>,
  head: number,
  fileOk?: (target: string) => boolean,
): Overview | null {
  if (text === null) {
    lastGood.delete(path);
    viewMemo.delete(path);
    return null;
  }
  const sameRoster = (snap: ReadonlySet<string>) => {
    if (roster.size !== snap.size) return false;
    for (const m of snap) if (!roster.has(m)) return false;
    return true;
  };
  const memo = viewMemo.get(path);
  if (memo && memo.text === text && memo.head === head && sameRoster(memo.roster)) {
    let same = true;
    for (const [target, okTarget] of memo.verdicts) {
      if (safeFileOk(fileOk, target) !== okTarget) { same = false; break; }
    }
    // fileOk may have changed the caller's roster.
    if (same && (memo.verdicts.size === 0 || sameRoster(memo.roster))) return structuredClone(memo.parsed);
  }
  // Copied for the same reason: the parse, the memo key and the stale pruning must see one roster.
  const rosterSnap = new Set(roster);
  let parsed: Overview | null = null;
  const verdicts = new Map<string, boolean>();
  if (Buffer.byteLength(text) > VIEW_MAX_BYTES) warnUnusable(path, "exceeds the byte cap");
  else {
    try {
      parsed = sanitizeView(JSON.parse(text), rosterSnap, head, (target) => {
        // One verdict per target per parse, since the memo re-check compares a single one.
        const recorded = verdicts.get(target);
        if (recorded !== undefined) return recorded;
        const okTarget = safeFileOk(fileOk, target);
        verdicts.set(target, okTarget);
        return okTarget;
      }, rosterSnap);
    } catch {
      // server/agy.ts passes "" for a view it cannot read or that is over the cap.
      warnUnusable(path, text === "" ? "is empty, unreadable or over 64 KB" : "could not be parsed");
      parsed = null; // half-written; fall back to the last good parse below
    }
  }
  if (parsed) {
    // Only the copy is handed out; both caches share the original.
    const cached = parsed;
    const handedOut = structuredClone(parsed);
    viewMemo.delete(path);
    viewMemo.set(path, { text, head, roster: rosterSnap, verdicts, parsed: cached });
    while (viewMemo.size > VIEW_MEMO_MAX) {
      const oldestMemo = viewMemo.keys().next().value;
      if (oldestMemo === undefined) break;
      viewMemo.delete(oldestMemo);
    }
    lastGood.delete(path);
    lastGood.set(path, cached);
    while (lastGood.size > LAST_GOOD_MAX) {
      const oldest = lastGood.keys().next().value;
      if (oldest === undefined) break;
      lastGood.delete(oldest);
    }
    return handedOut;
  }
  const prev = lastGood.get(path);
  if (!prev) return null;
  return staleView(prev, rosterSnap, head, fileOk);
}
