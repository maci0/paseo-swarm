// agy's narrator Overview: <swarm dir>/view.json, else <brain>/<narratorConv>/swarm_view/view.json.
// The file is untrusted model output, so every field is checked here the way agy's own pane
// re-validates it: unknown enums coerced, strings and lists clamped, bad actions dropped, refs to
// posts past the board head or to non-members dropped, and items left with no citation removed.
import type { Overview, Plan, ViewAction, ViewRef } from "../shared/swarm";
import { isRecord, isWsCode } from "../shared/swarm";
import { countOf } from "./native";

/** agy ignores a larger view.json. */
export const VIEW_MAX_BYTES = 64 * 1024;
const TEXT_MAX = 400;
const LIST_MAX = 30;
const ID = /^[a-z0-9-]{1,40}$/;

const KINDS = ["decision", "failure", "review", "stuck", "quota", "error", "fyi"] as const;
const SEVERITIES = ["high", "med", "low"] as const;
const STATES = ["queued", "active", "blocked", "review", "done", "failed"] as const;
/** agy's pane ranks attention by severity; the narrator's order holds within one. */
const SEVERITY_RANK: Record<(typeof SEVERITIES)[number], number> = { high: 0, med: 1, low: 2 };

/**
 * Trimmed and clamped to `max` UTF-16 units — never splitting a surrogate pair: a cut between
 * a high and low surrogate would store a lone half that JSON-encodes as `\ud83d` and renders
 * broken (the same clip `oneLine` in native.ts already guards). Drop a trailing high surrogate
 * the cut leaves behind; a lone low surrogate already in the input is kept as written.
 */
const str = (v: unknown, max = TEXT_MAX) => {
  if (typeof v !== "string") return "";
  // Windowed trim: String.trim walks (and copies) the whole input, so an
  // oversized untrusted field paid both before the max clamp below. The
  // kept window is [leadWs, +max) plus the trailing-ws run below: walk
  // leading \s by char code (same set as trim's — checked against trim in
  // tests), then the trailing run from the window's end, and slice once.
  const rawLen = v.length;
  let lo = 0;
  while (lo < rawLen && isWsCode(v.charCodeAt(lo))) lo++;
  if (lo >= rawLen) return "";
  let hi = Math.min(rawLen, lo + max);
  while (hi > lo && isWsCode(v.charCodeAt(hi - 1))) hi--;
  // The old form trimmed first, clamped second: a trailing-ws run longer
  // than the slack past the window (v[lo+max..rawLen) all whitespace) pulls
  // kept chars from past the window into the slice, so walk that run too —
  // the window end extends over it and the clamp below still caps at max.
  if (hi === lo + max && hi < rawLen) {
    let end = rawLen;
    while (end > hi && isWsCode(v.charCodeAt(end - 1))) end--;
    if (end === hi) hi = rawLen;
  }
  const t = v.slice(lo, Math.min(hi, lo + max));
  // Loop, as in clipLine: a lone high already in the text can sit right before the pair the
  // cut straddles, so one strip would leave that earlier lone half trailing the clamp.
  // Count trailing highs first, then slice once: each slice(0, -1) here copied the
  // whole (<= max) prefix again per lone high.
  let end = t.length;
  // Explicit bounds: at end 0 charCodeAt(-1) is NaN, and the old loop ended only
  // because NaN fails the range test below (the empty-tag lane keys.ts names).
  while (end > 0) {
    const last = t.charCodeAt(end - 1);
    if (!(last >= 0xd800 && last <= 0xdbff)) break;
    end--;
  }
  return end === t.length ? t : t.slice(0, end);
};
/** Items of an array input capped at LIST_MAX, read in place: looping to this bound examines exactly the entries the old capped slice kept, with no copy when over the cap. */
const capOf = (v: unknown): { src: unknown[]; lim: number } => (Array.isArray(v) ? { src: v, lim: Math.min(v.length, LIST_MAX) } : { src: [], lim: 0 });
function oneOf<T extends string>(v: unknown, allowed: readonly T[], fallback: T): T {
  return typeof v === "string" && allowed.includes(v as T) ? (v as T) : fallback;
}

function httpsUrl(v: unknown): URL | null {
  if (typeof v !== "string" || !v.startsWith("https://")) return null;
  try {
    const url = new URL(v);
    return url.protocol === "https:" ? url : null;
  } catch {
    return null; // not a URL; the action is dropped
  }
}

const idOf = (v: unknown, i: number, prefix: string) => (typeof v === "string" && ID.test(v) ? v : `${prefix}-${i}`);
/**
 * Generated ids must not collide within their list: a valid "att-1" at index 0 and a
 * missing id generated as "att-1" at index 1 would share a React key (and a thread->
 * workstream join), conflating two items. Keep first-seen ids; rename later duplicates
 * to the generated form, skipping suffixes already taken in the list.
 */
const uniqueIds = <T extends { id: string }>(items: T[]): T[] => {
  // `taken` (every id in the list) is only consulted when a duplicate is
  // renamed, so build it lazily on the first duplicate: the common
  // duplicate-free list pays one `seen` set, not two sets plus a map array.
  // A plain loop fills `out` with the same items in the same order and
  // returns it directly when no rename happened: `.map` copied the whole
  // list on every parse for what is usually a zero-copy result.
  let taken: Set<string> | null = null;
  const seen = new Set<string>();
  // Null until the first rename forces a copy list: a duplicate-free list
  // returns the caller's array itself (callers here own it fresh per parse;
  // the attention sort below is the only in-place reader of the result).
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
      // Loop-built, not `new Set(items.map(...))`: the pair-array map allocated
      // one throwaway array plus a closure per item on the (rare) duplicate
      // path — same ids, same order, pinned against the .map reference in tests.
      taken = new Set<string>();
      for (const y of items) taken.add(y.id);
    }
    const prefix = base.includes("-") ? base.slice(0, base.lastIndexOf("-")) : base;
    let n = i;
    let cand = `${prefix}-${n}`;
    while (taken.has(cand)) cand = `${prefix}-${++n}`;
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
    // A present-but-invalid done (fractional, NaN, unsafe, negative) is not 0 done: coercing it
    // mints a plausible 0/total bar and blocks the note fallback below, exactly as an invalid
    // total already falls through. An absent done alone reads as 0 done.
    const done = countOf(v.done);
    if (total !== null && total > 0 && (done !== null || !("done" in v))) {
      return { done: Math.min(total, done ?? 0), total };
    }
  }
  // Same exact-count lane as the object form: a fractional percent (99.5, 0.5) is not a
  // count, and Math.round minted a full 100/100 bar (or a phantom 1/100) from it instead
  // of falling through to the note like every other invalid done. `-0` reads as 0 done.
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
  // Roster check first: ghost entries (the adversarial case, plus every unknown
  // task name in a real plan) skip the trim/slice entirely, and a plain loop
  // avoids Object.entries+flatMap's throwaway pair arrays per entry. The
  // equivalence to that old form is pinned by test (tests/overview.test.ts)
  // against a kept reference on ghost-heavy and mixed plans; no speed-up
  // figure is claimed here, as none was recorded with host and harness.
  const tasks: Plan["tasks"] = {};
  if (isRecord(raw.tasks)) {
    // Iterate the roster and look up, not Object.keys(raw.tasks): keys() materialised
    // every key of an untrusted plan.json (a 64 KiB file can hold ~4k ghost keys, all
    // scanned-and-dropped per watcher refresh) to keep at most roster.size entries.
    // `Object.hasOwn` keeps the keys() verdicts: inherited and non-enumerable task
    // entries were never kept, and a roster member named "__proto__" still needs its
    // own entry (defineProperty below). Output order becomes roster order; consumers
    // read tasks by member name (boardModel `plan?.tasks[m.name]`), never by key order.
    for (const n of roster) {
      if (!Object.hasOwn(raw.tasks, n)) continue;
      const t = raw.tasks[n];
      const s = typeof t === "string" ? str(t, 120) : "";
      // defineProperty, not assignment: a roster member literally named
      // "__proto__" must land as an own entry (the old Object.fromEntries
      // form did), where `tasks[n] = s` hits the __proto__ setter and the
      // task is silently dropped. Defining keeps the plain-loop cost while
      // matching the reference exactly (pinned by test below).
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
      // In-place LIST_MAX-capped roster filter: list()+filter() allocated a sliced
      // copy plus a result array per thread even when every id was a ghost.
      const threadTasks: string[] = [];
      const lim = Math.min(t.tasks.length, LIST_MAX);
      for (let j = 0; j < lim; j++) {
        const n = t.tasks[j];
        if (typeof n === "string" && roster.has(n)) threadTasks.push(n);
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
): Overview | null {
  if (!isRecord(raw)) return null;
  // Snapshot the roster once: fileOk runs mid-parse (in actionsOf below, and
  // again only via readView's wrapper) as caller code, so a callback mutating
  // the caller's set mid-parse must not change which members this one parse
  // admits — refsOf/actionsOf/owners would otherwise read two rosters in a
  // single parse (items before the callback kept, items after dropped).
  const rosterSnap = new Set(roster);
  let fileChecks = 0;
  // A degenerate head (fractional, negative, non-finite, unsafe) admits no seq:
  // the stale fallback in readView already drops them via countOf, and a fresh
  // `seq <= head` kept them (2 <= 2.9, 3 <= Infinity), so the same file flipped
  // refs/actions/asOfSeq between a clean parse and a torn-file fallback.
  const headOk = countOf(head);
  // Push straight into one array: flatMap built a singleton array per kept
  // ref/action and a fresh empty array per drop, on every item of every parse.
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
      // The label is only read when the action is kept below, so the
      // type/target gates decide first: an unknown type or a dropped
      // target paid the str() trim+slice for a label never used.
      // fileOk is still consulted only for a string-target file action
      // (and counted exactly as before), so the cap verdict is unchanged.
      const kept =
        (a.type === "open_conv" && typeof a.target === "string" && rosterSnap.has(a.target)) ||
        (a.type === "board_post" && typeof a.target === "number" && Number.isSafeInteger(a.target) && a.target > 0 && headOk !== null && a.target <= headOk) ||
        a.type === "url" ||
        (a.type === "file" && typeof a.target === "string" && ++fileChecks <= MAX_FILE_ACTIONS && fileOk(a.target));
      if (!kept) continue;
      const label = str(a.label, 60);
      if (a.type === "open_conv" && typeof a.target === "string" && rosterSnap.has(a.target)) {
        out.push({ type: "open_conv", target: a.target, label: label || `Open ${a.target}` });
      } else if (a.type === "board_post" && typeof a.target === "number" && Number.isSafeInteger(a.target) && a.target > 0 && headOk !== null && a.target <= headOk) {
        out.push({ type: "board_post", target: a.target, label: label || `#${a.target}` });
      } else if (a.type === "url") {
        const url = httpsUrl(a.target);
        if (url) out.push({ type: "url", target: url.href, label: label || url.host });
      } else if (a.type === "file") {
        // Basename without split(): one lastIndexOf + slice instead of an
        // array of every path segment (same label, same trailing-slash edge:
        // pop() of "a/b/" is "", falsy, so the full target is the label).
        const tgt = a.target as string;
        const slash = tgt.lastIndexOf("/");
        out.push({ type: "file", target: tgt, label: label || tgt.slice(slash + 1) || tgt });
      }
    }
    return out;
  };
  // Items with no valid refs are dropped below, so resolve refs first and only
  // pay the remaining field work (trims, enum lookups, actions incl. fileOk)
  // for survivors. fileChecks still counts the file actions this skip passes
  // over (one per string-target file action, capped as before), so the
  // MAX_FILE_ACTIONS budget — and every kept item's actions — is unchanged.
  // Each builder below pushes straight into one array (no singleton flatMap
  // arrays, no second cited() filter pass over items it already kept):
  // the pushed items are exactly the cited survivors, in order, so the old
  // flatMap+filter composition produced this same list.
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
  // Dedup before the thread join below: threads name workstreams by id, so a
  // generated id colliding with a valid sibling would join the wrong item.
  const workstreams: Overview["workstreams"] = [];
  {
    const { src, lim: srcLim } = capOf(raw.workstreams);
    for (let i = 0; i < srcLim; i++) {
      const w = src[i];
      if (!isRecord(w)) continue;
      const refs = refsOf(w.refs);
      if (!refs.length) continue;
      const note = str(w.note);
      // In-place LIST_MAX-capped roster filter, like sanitizePlan's thread tasks:
      // list()+filter() copied a capped array plus a result array per workstream
      // even when every owner was a ghost.
      const owners: string[] = [];
      if (Array.isArray(w.owners)) {
        const lim = Math.min(w.owners.length, LIST_MAX);
        for (let j = 0; j < lim; j++) {
          const o = w.owners[j];
          if (typeof o === "string" && rosterSnap.has(o)) owners.push(o);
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
      // In-place LIST_MAX-capped known filter (see workstream owners above).
      const threadWs: string[] = [];
      if (Array.isArray(t.workstreams)) {
        const lim = Math.min(t.workstreams.length, LIST_MAX);
        for (let j = 0; j < lim; j++) {
          const w = t.workstreams[j];
          if (typeof w === "string" && known.has(w)) threadWs.push(w);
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
    // Clamped to the board head like a stale parse below: `as_of_seq: 999` at head 13 would
    // make every consumer's `head - asOfSeq` negative (a false "posts ahead of the board").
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
    stale: false,
  };
}

/**
 * Deep copy of a sanitized Overview for the cache hand-out below. The shape is closed
 * (zod `overview`: scalars, nullable goal/phase/short/progress, and five arrays of flat
 * items whose refs/actions are flat too), so copying field by field is a full clone
 * instead of structuredClone's generic walk on a max-size view (30 items per array,
 * the LIST_MAX cap). Host, harness, input and noise floor are unrecorded, so it
 * decides nothing and no speed-up is claimed
 * from it here. The equivalence is pinned by test
 * against structuredClone, so a shape change that breaks the hand clone fails there.
 * Strings and numbers are immutable, so only containers are copied; every array and
 * nested object gets a fresh identity.
 */
/** Fresh copies of one refs list, in order (see `cloneView`). Module-level so a hand-out allocates no closure for it. */
const cloneRefs = (refs: Overview["milestones"][number]["refs"]): Overview["milestones"][number]["refs"] => {
  const out: Overview["milestones"][number]["refs"] = [];
  for (const r of refs) out.push({ ...r });
  return out;
};
const cloneView = (o: Overview): Overview => {
  // Plain loops, not chained `.map` closures: this runs per readView hand-out
  // (every watcher refresh), allocating one closure per item per nesting level
  // across five arrays. Same items, same order, fresh container identities —
  // pinned against structuredClone in tests/render.test.ts.
  const attention: Overview["attention"] = [];
  for (const a of o.attention) {
    const actions: Overview["attention"][number]["actions"] = [];
    for (const x of a.actions) actions.push({ ...x });
    attention.push({ ...a, refs: cloneRefs(a.refs), actions });
  }
  const workstreams: Overview["workstreams"] = [];
  for (const w of o.workstreams) {
    workstreams.push({
      ...w,
      owners: [...w.owners],
      refs: cloneRefs(w.refs),
      short: w.short ? { ...w.short } : w.short,
      progress: w.progress ? { ...w.progress } : w.progress,
    });
  }
  const threads: Overview["threads"] = [];
  for (const t of o.threads) threads.push({ ...t, workstreams: [...t.workstreams] });
  const milestones: Overview["milestones"] = [];
  for (const m of o.milestones) milestones.push({ ...m, refs: cloneRefs(m.refs) });
  const risks: Overview["risks"] = [];
  for (const m of o.risks) risks.push({ ...m, refs: cloneRefs(m.refs) });
  return {
    ...o,
    goal: o.goal ? { ...o.goal } : o.goal,
    phase: o.phase ? { ...o.phase } : o.phase,
    attention,
    workstreams,
    threads,
    milestones,
    risks,
  };
};

/**
 * Reentrancy guard for readView: JS here is single-threaded, so the only
 * interleaving is a fileOk callback (caller code) reentering readView on the
 * same path mid-parse. Without it the inner call overwrites lastGood/viewMemo
 * between the outer call's get and set, and the outer call then overwrites
 * the inner (newer) result or serves a torn fallback built from a parse the
 * inner call replaced. A reentrant same-path call parses and returns its
 * result without storing it (the outer parse owns the cache entry); other
 * paths are unaffected because they touch disjoint cache entries.
 * Ceiling: a path's parse is
 * not reentrant - if a future fileOk legitimately needs a nested parse of
 * the same path, replace this with a per-path queue.
 */
const readViewActive = new Set<string>();
/** fileOk is caller code over the filesystem (brainFile): a throw reads as "not allowed", never escapes readView to kill the watcher refresh. The drop still prints once per path (as seen.ts warnOnce does) that it decides nothing — not silently, or a throwing fileOk hides every file action forever while looking like a clean allow-list verdict. */
const fileOkWarned = new Set<string>();
const safeFileOk = (fileOk: ((target: string) => boolean) | undefined, target: string): boolean => {
  if (!fileOk) return false;
  try {
    return fileOk(target);
  } catch {
    if (!fileOkWarned.has(target)) {
      // Bound the set FIFO-oldest-out, not clear-whole: clearing at the cap
      // re-warned every already-warned target on its next throw (a verdict
      // the "once per target" pin forbids), while oldest-out keeps every
      // still-hot target warned-once and only re-warns the coldest.
      if (fileOkWarned.size >= 128) fileOkWarned.delete(fileOkWarned.keys().next().value!);
      fileOkWarned.add(target);
      console.error(`overview: fileOk threw for ${target}; dropping its file action (decides nothing; next read may restore it)`);
    }
    return false;
  }
};
/** Warn-once per (path, reason) that a torn or oversized read fell back to the last
 *  good parse: the stale badge is the client verdict, but server-side the fallback was
 *  silent -- a writer torn on every read served an old view here with no trace. */
const fallbackWarned = new Set<string>();
/** Bound the warn-once set FIFO-oldest-out like `fileOkWarned` above: a long-lived server watching many swarms (each torn write a new path+reason key) otherwise grew it without bound for the process lifetime. Oldest-out keeps hot keys warned-once; only the coldest key re-warns after eviction. */
const FALLBACK_WARNED_MAX = 128;
function warnFallbackDecidesNothing(fallbackPath: string, reason: string): void {
  const key = fallbackPath + "\0" + reason;
  if (fallbackWarned.has(key)) return;
  if (fallbackWarned.size >= FALLBACK_WARNED_MAX) fallbackWarned.delete(fallbackWarned.keys().next().value!);
  fallbackWarned.add(key);
  console.error(`overview: read for ${fallbackPath} ${reason}; serving last good parse (stale decides nothing)`);
}
/** Warn-once per path that this runtime has no Buffer counter, so the byte cap
 *  decides nothing: a text between the quarter-cap shortcut and the char cap
 *  parses unchecked here, while the same text is refused stale where Buffer
 *  exists (bench-review section 1: a refused counter must not fall back
 *  silently to a verdict that decides nothing). Parsing continues — refusing
 *  every mid-size read would kill the watcher on a Buffer-less runtime — but
 *  the log says the cap did not decide, once per path. */
const byteCapWarned = new Set<string>();
const BYTE_CAP_WARNED_MAX = 128;
function warnByteCapDecidesNothing(fallbackPath: string): void {
  const key = fallbackPath + "\0byte-cap-unchecked";
  if (byteCapWarned.has(key)) return;
  if (byteCapWarned.size >= BYTE_CAP_WARNED_MAX) byteCapWarned.delete(byteCapWarned.keys().next().value!);
  byteCapWarned.add(key);
  console.error(`overview: read for ${fallbackPath} has no Buffer byte counter; byte cap decides nothing (parsing unchecked)`);
}
/** Byte length, or null when this runtime has no usable Buffer counter (absent,
 *  non-function, throwing, or non-finite/negative): a refused counter decides no
 *  byte-cap verdict, so callers parse unchecked and warn — never throw past
 *  readView nor silently read an oversized text as within cap. */
const byteLengthOf = (text: string): number | null => {
  try {
    const b: { byteLength?: unknown } | undefined = (globalThis as { Buffer?: { byteLength?: unknown } }).Buffer;
    if (typeof b?.byteLength !== "function") return null;
    const v = (b.byteLength as (s: string) => unknown).call(b, text);
    return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
  } catch {
    return null;
  }
};
const lastGood = new Map<string, Overview>();
/** Bounds the per-path cache: a swarm deleted without a final null read would otherwise stay forever. */
const LAST_GOOD_MAX = 32;

// The last good parse pruned to one read's roster/head/fileOk, marked stale: a torn or
// oversized file must not keep refs, owners or file actions a fresh parse at these inputs
// would drop (the fresh path admits a seq only against a safe head via refsOf, and asOfSeq
// clamps the same way). Shared by the outer readView fallthrough and the reentrant
// same-path fallback below, so the two stale reads cannot diverge. `roster` must be a
// snapshot: fileOk is caller code, and a callback mutating the caller's set mid-filter
// must not change which roster this read prunes against.
const staleView = (
  prev: Overview,
  roster: ReadonlySet<string>,
  head: number,
  fileOk: ((target: string) => boolean) | undefined,
): Overview => {
  const headOk = countOf(head);
  // Per-ref, like fresh refsOf: drop only the invalid refs and keep the item while one
  // valid ref remains (cited). An every() gate dropped a mixed-ref item whole and kept
  // owners verbatim, so a torn file at a shrunk roster showed neither the item nor —
  // for a kept item — its pruned owners.
  const refOk = (r: ViewRef) => ("seq" in r ? headOk !== null && r.seq <= headOk : roster.has(r.member));
  // One pass decides both: the kept refs (or null when every ref already
  // passes, so the caller keeps the item and its refs array untouched) and
  // whether the item cites at all. filter()+length re-walked the list and
  // allocated even for an all-valid item on every torn refresh.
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
  // Absent fileOk decides nothing, exactly as a fresh parse (default () => false): keeping
  // the action here would show a file a fresh parse drops, so the stale verdict would
  // differ from the fresh one for the same inputs. One verdict per target per stale read,
  // as on the fresh/memo paths: a file created or deleted between two consults of the same
  // target must not keep one copy of it and drop the other within a single read.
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
  // Identity-preserving prune, like pruneRefs: when every entry already passes the
  // item (and its array identity) is kept untouched instead of paying a fresh
  // wrapper object plus a copied array per item on every torn refresh; the first
  // drop starts the copy. Same kept entries, same order.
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
    // The join set is built from the pruned workstreams below on first use
    // and hoisted into a local: knownIds() was called per workstream id,
    // paying a function call plus a null check per element on every torn
    // refresh. Loop-built, not `new Set(workstreams.map(...))`, for the
    // same reason as uniqueIds' `taken` above: no pair array per item.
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
    // A single file action is the common case: filter() allocates both arrays per item on
    // every torn refresh; keep the item (and its array identity) untouched when its one
    // action already passes, matching fresh-parse parity exactly.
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
  // Lazy copy like pruneRefs above: the common torn refresh at an unchanged
  // roster prunes no owner, so keep the item (and its owners array) untouched
  // instead of spreading + filtering every workstream on every such refresh.
  // The thread-join id set (pruneThreadWs) is built only from the kept items
  // when a thread actually consults it, and only once.
  const workstreams = pruneStrings(citedRefs(prev.workstreams));
  const filtered = {
    ...prev,
    attention,
    workstreams,
    milestones: citedRefs(prev.milestones),
    risks: citedRefs(prev.risks),
    threads: pruneThreadWs(prev.threads),
    // Same clamp as the fresh parse: a non-safe-integer head (NaN, fractional, negative)
    // must not leak through Math.min — Math.min(n, NaN) is NaN and a negative head mints a
    // negative asOfSeq, both failing the Overview counts downstream.
    asOfSeq: Math.min(countOf(prev.asOfSeq) ?? 0, headOk ?? 0),
    stale: true,
  };
  return cloneView(filtered);
};

// Last successful parse per path with its inputs: inspectAgySwarm re-reads view.json on every
// watcher refresh, so an unchanged file with unchanged roster/head would otherwise pay a full
// JSON.parse + sanitize and a full clone of the result on every refresh. fileOk verdicts are
// recorded per consulted target and re-checked on a hit (inspect mints a fresh fileOk closure
// per refresh, so function identity never repeats): a verdict change falls through to a full
// re-sanitize. Targets past sanitizeView's file-action cap were never consulted and stay
// dropped in the cached parse, exactly as a re-sanitize would drop them. Callers still get a
// fresh clone, so a consumer cannot mutate the cached parse.
interface ViewMemo { readonly text: string; readonly head: number; readonly roster: ReadonlySet<string>; readonly verdicts: ReadonlyMap<string, boolean>; readonly parsed: Overview }
const viewMemo = new Map<string, ViewMemo>();
const VIEW_MEMO_MAX = 32;

/**
 * Parses `text` (the file at `path`, or null when absent). Keeps the last good parse per path
 * for a torn or oversized file, marked stale; a deleted file is forgotten. A kept parse is
 * only reused while the same roster and head still admit its refs and actions: membership
 * or head shrinking since it was kept drops it instead of showing refs to gone members
 * or posts past the board head. Callers get their own copy: the cached parse is never handed
 * out, so a consumer cannot mutate the fallback.
 */
export function readView(
  path: string,
  text: string | null,
  roster: ReadonlySet<string>,
  head: number,
  fileOk?: (target: string) => boolean,
): Overview | null {
  if (text === null) {
    // A reentrant null read during an outer parse of this path must not
    // delete caches the outer call is about to store into (check-then-act
    // across the fileOk callback); the outer parse owns the entry.
    if (readViewActive.has(path)) return null;
    lastGood.delete(path);
    viewMemo.delete(path);
    return null;
  }
  if (readViewActive.has(path)) {
    // Reentrant same-path call from inside the outer fileOk: if it stored
    // its parse, the store would land between the outer call's get and set
    // and then be overwritten by the outer (older) parse. Parse and return
    // without touching either cache; a torn/oversized inner text falls
    // back to the last good parse, marked stale, or null when none exists.
    const prevActive = lastGood.get(path);
    // Prune like the outer fallthrough: this read's roster/head (snapshotted once, its
    // fileOk may reenter and mutate the caller's set mid-filter) decide which refs,
    // owners and actions survive. Serving the cached parse verbatim would show members
    // and posts this read's inputs have already dropped.
    const rosterSnapActive = new Set(roster);
    const staleActive = () => (prevActive ? staleView(prevActive, rosterSnapActive, head, fileOk) : null);
    // Byte cap, not char count: multibyte text (e.g. 22k "€" = 66KB bytes in 22k chars)
    // fits the char test but exceeds VIEW_MAX_BYTES, so an oversized inner parse must
    // fall back stale exactly as the outer path's byte-length gate below does. The
    // quarter-cap shortcut mirrors that gate: a quarter-cap text fits in any encoding.
    const activeBytes = text.length * 4 > VIEW_MAX_BYTES ? byteLengthOf(text) : null;
    if (text.length > VIEW_MAX_BYTES || (activeBytes !== null && activeBytes > VIEW_MAX_BYTES)) {
      warnFallbackDecidesNothing(path, "exceeds the byte cap");
      return staleActive();
    }
    if (text.length <= VIEW_MAX_BYTES && text.length * 4 > VIEW_MAX_BYTES && activeBytes === null)
      warnByteCapDecidesNothing(path);
    try {
      const p = sanitizeView(JSON.parse(text), new Set(roster), head, (t) => safeFileOk(fileOk, t));
      return p ? cloneView(p) : staleActive();
    } catch {
      warnFallbackDecidesNothing(path, "could not be parsed");
      return staleActive();
    }
  }
  readViewActive.add(path);
  try {
  // Set equality against the snapshot, not a sorted-joined key: sorting + joining the roster
  // cost O(n log n) with two fresh arrays on every refresh (twice on a memo hit), while
  // size+subset is O(n) hash lookups and allocates nothing. Equal size plus every snapshot
  // member present proves the sets identical.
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
    // The verdict callbacks above may have mutated the caller's roster: only
    // serve the hit if the roster is still the one the key matched. With no
    // verdicts consulted no callback ran, so nothing could have mutated it
    // since the key check above and the recheck would only repeat it.
    if (same && (memo.verdicts.size === 0 || sameRoster(memo.roster))) return cloneView(memo.parsed);
  }
  // Snapshot the roster once for the parse / stale-filter below: sanitizeView consults
  // it and fileOk (a caller callback) runs mid-parse, so a caller mutating its set in
  // between (or a reentrant readView) must not let the parse, the memo key, and the
  // stale-filter re-read three different rosters — the memo would then serve refs to
  // members the stored key says are gone. Deferred past a memo hit, which reads the
  // caller's set live via sameRoster, so an unchanged file pays no snapshot copy.
  const rosterSnap = new Set(roster);
  let parsed: Overview | null = null;
  // Byte length >= char length, so a text longer than the byte cap can never fit; skip the
  // whole-string byte scan for the oversized case and fall through to the last good parse.
  const verdicts = new Map<string, boolean>();
  // A text at most a quarter of the cap fits whatever its encoding, so its scan is skipped too.
  // Buffer is Node/Bun-only: a runtime without it must still parse (fall through to the
  // scan) instead of throwing past the try — the kill landed before sanitizeView ran.
  // One byte scan per miss: the warn gate and the parse gate below both need the
  // verdict, and a 16K-64K text paid the whole-string scan twice per parse.
  const bytes = text.length * 4 > VIEW_MAX_BYTES ? byteLengthOf(text) : null;
  if (text.length > VIEW_MAX_BYTES || (bytes !== null && bytes > VIEW_MAX_BYTES))
    warnFallbackDecidesNothing(path, "exceeds the byte cap");
  else if (text.length <= VIEW_MAX_BYTES && text.length * 4 > VIEW_MAX_BYTES && bytes === null)
    warnByteCapDecidesNothing(path);
  if (
    text.length <= VIEW_MAX_BYTES &&
    (text.length * 4 <= VIEW_MAX_BYTES || bytes === null || bytes <= VIEW_MAX_BYTES)
  ) {
    try {
      parsed = sanitizeView(JSON.parse(text), rosterSnap, head, (target) => {
        // One verdict per target per parse: the memo recheck below compares a
        // single recorded verdict, so a repeat target (or a file appearing
        // between two consults of it) must not record a second, different
        // verdict whose last-wins entry lets a hit serve a mix no fresh
        // parse would produce. It also spares a repeat brainFile syscall.
        const recorded = verdicts.get(target);
        if (recorded !== undefined) return recorded;
        const okTarget = safeFileOk(fileOk, target);
        verdicts.set(target, okTarget);
        return okTarget;
      });
    } catch {
      warnFallbackDecidesNothing(path, "could not be parsed");
      parsed = null; // half-written; fall back to the last good parse below
    }
  }
  if (parsed) {
    // One clone serves both caches: neither consumer mutates a cached parse in
    // place (memo hits clone on the way out; the stale fallback below rebuilds
    // via spread/filter/map), so aliasing them drops a full deep clone per parse.
    // Hand the caller the clone and cache `parsed` itself: identical aliasing,
    // one clone instead of two (cache-copy + caller-copy) per successful parse.
    // The caller owns the clone, so it may mutate it freely; the cached parse is
    // never handed out (memo hits and the stale path clone/prune on the way out).
    const cached = parsed;
    const handedOut = cloneView(parsed);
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
  } finally {
    readViewActive.delete(path);
  }
}
