// Who does what, read off a swarm the way agy's Overview does (hive.js in its swarm_board sidecar):
// tasks from the narrator's workstreams, else one per member named by plan.json or its brief;
// "waiting on" from a member's last post asking someone who has not answered since; and a
// closed swarm once the coordinator posts [done] while nobody works and nothing alerts.
import type { Member, Overview, Post, Swarm, ViewRef } from "./swarm";

export type TaskState = Overview["workstreams"][number]["state"];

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

/** Char-code check for the `\s` set in `isWsCode`; `[done]` literal below. */
const lowerCode = (c: number): number => c | 32;
/**
 * Whether `text` opens with `[done]` after leading whitespace, `@name` mentions
 * and one emphasis run (`**`, `*`, backtick or `_`) — agy's closed-swarm test,
 * rewritten as a bounded prefix walk. The anchored regex scanned a huge last
 * post (`includes("[")` gate first, then `CLOSED.test` over the whole text on
 * any `[`): past `[done]` nothing is read, and a miss exits at the first
 * non-pushable char, so a 200k-char last post costs headline chars, not
 * whole-text. Same verdicts as `/^\s*(@[\w-]+[\s,:-]*)*(\*\*|\*|`|_)?\[done\]/i`
 * (pinned against it in tests/tasks.test.ts and the boardModel @all [done] case).
 */
function isClosedPost(text: string): boolean {
  let i = 0;
  while (i < text.length && isWsAt(text, i)) i++;
  for (;;) {
    if (text[i] !== "@") break;
    let j = i + 1;
    while (j < text.length) {
      const c = text.charCodeAt(j);
      const word = (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 45;
      if (!word) break;
      j++;
    }
    if (j === i + 1) break;
    while (j < text.length && (isWsAt(text, j) || text[j] === "," || text[j] === ":" || text[j] === "-")) j++;
    i = j;
  }
  if (text[i] === "*" && text[i + 1] === "*") i += 2;
  else if (text[i] === "*" || text[i] === "`" || text[i] === "_") i += 1;
  return (
    text.charCodeAt(i) === 91 &&
    lowerCode(text.charCodeAt(i + 1)) === 100 &&
    lowerCode(text.charCodeAt(i + 2)) === 111 &&
    lowerCode(text.charCodeAt(i + 3)) === 110 &&
    lowerCode(text.charCodeAt(i + 4)) === 101 &&
    text.charCodeAt(i + 5) === 93
  );
}
/** A post that asks its first recipient for something. */
const ASKS = /\?|could you|can you|please|ping me|waiting on/i;
/** A board seq that can be compared and copied exactly: a positive safe integer, else null. */
const seqOf = (v: number): number | null => (Number.isSafeInteger(v) && v > 0 ? v : null);
/** Progress as the swarm schema states it: non-negative safe-integer counts, positive total (`-0` normalised). */
const progressOf = (p: { readonly done: number; readonly total: number } | null): { readonly done: number; readonly total: number } | null =>
  p && Number.isSafeInteger(p.done) && p.done >= 0 && Number.isSafeInteger(p.total) && p.total > 0 ? { done: p.done + 0, total: p.total } : null;
/** Workstream refs copied like owners (the model outlives its reply): a seq ref survives only as a positive safe integer, else it is dropped — copying 2.5/2^53 verbatim would mint a wrong post link downstream (shownCount floors 2.5 to post #2). Member refs pass through. */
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
/**
 * Words past TITLE_WORDS the brief strips may still consume before clipWords
 * sees the title: the anchored strips (`you are…`, the worker's name, the
 * article) and the `(you …)` paren strip can each delete a span, so cutting
 * the first sentence at exactly TITLE_WORDS words could drop words that
 * survive those strips (or keep a span straddling the cut). 64 words of
 * headroom covers any realistic strip span; ceiling: a strip span wider than
 * the headroom (e.g. a 60-word `(you …)` aside with the title after it) finds
 * no tail words past the head to pull in, so the title stops short of the old
 * whole-sentence result — increase this only with a test pinning the wider span.
 */
const TITLE_HEADROOM_WORDS = 64;
/**
 * Char ceiling on the brief head above: the word count bounds the head only
 * when words are short — one 200k-char token (or a `**…**` span / star run
 * inside it) is a single word, so it walked and regex-scanned the whole
 * brief and produced a 200k-char title per worker per reply. 4096 chars is
 * ~5x the 80-word headroom at typical word lengths. Ceiling: a title whose
 * first 80 words span more than this (very long words) cuts at the ceiling,
 * so a bold unwrap or sentence end past it is not seen — raise only with a
 * test pinning the wider span.
 */
const TITLE_HEAD_MAX_CHARS = 4096;
/** Narrator attention kinds agy routes to the coordinator; failures, stuck and errors are issues, fyi nothing. */
const ASKS_COORDINATOR: ReadonlySet<string> = new Set(["decision", "review", "quota"]);

/**
 * `\s` as a char-code check: the walks below test nearly every char of a brief or post,
 * and a per-char `WS_CHAR.test(s[i])` pays a regex call plus a one-char string alloc per
 * unit. Same set as `/\s/` over all 65536 code units (pinned by check): ASCII whitespace,
 * NBSP, OGHAM SPACE MARK, U+2000..U+200A, LINE/PARAGRAPH SEPARATOR, NNBSP, MMSP, IDEOGRAPHIC
 * SPACE and ZWNBSP (BOM).
 */
function isWsCode(c: number): boolean {
  return (
    c === 9 || c === 10 || c === 11 || c === 12 || c === 13 || c === 32 || c === 0xa0 || c === 0x1680 ||
    (c >= 0x2000 && c <= 0x200a) || c === 0x2028 || c === 0x2029 || c === 0x202f || c === 0x205f || c === 0x3000 || c === 0xfeff
  );
}
const isWsAt = (s: string, i: number): boolean => isWsCode(s.charCodeAt(i));
function clipWords(s: string, max: number): string {
  // Walk only the words that can reach the output: the old fold+split+filter
  // materialised every word of an unbounded brief to keep `max` (16), and the
  // full-string trim copied it again. Output-identical: whitespace runs fold
  // to one space, edges trim, and past `max` words only decide the ellipsis —
  // so keep `max` words, then one non-space char past them settles `over`.
  // `isWsAt` is the same `\s` set the regex fold used, as a char-code check.
  // Ceiling: briefTitle's first-sentence replaces above run on the kept first
  // sentence only; the global `(you ...)` strip there is the remaining whole-brief scan.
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
  return over ? `${joined.replace(/[,;:.]+$/, "")}…` : joined.replace(/[.:]+$/, "");
}

/** A post's display line: leading @mentions stripped, whitespace folded, clipped without splitting a surrogate pair.
 *  Bounded: the regex fold materialised the whole post to keep 180 units; walk mentions
 *  and folded output instead and stop at the cap. Output-identical (pinned against the
 *  regex form in tests): `\s` runs fold to one space (a run reaching end-of-text, with
 *  room left, still emits its one space), and once the cap is full nothing later counts. The
 *  leading-mention walk is bounded too: a post opening with 100k `@x ` mentions stopped the
 *  cap 180 chars in, so bound the walk to the first 256 chars and keep the rest as written
 *  (past the cap the folded output is identical either way; the strip only matters inside
 *  the kept window). */
function clipLine(text: string): string {
  let i = 0;
  // Bound the mention walk (see the doc comment): past the first 256 chars the strip
  // cannot reach the 180-char folded output, so stop there whatever follows.
  for (;;) {
    if (text[i] !== "@" || i >= 256) break;
    let j = i + 1;
    while (j < text.length) {
      const c = text.charCodeAt(j);
      const word = (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 45;
      if (!word) break;
      j++;
    }
    if (j === i + 1) break;
    while (j < text.length && (isWsAt(text, j) || text[j] === "," || text[j] === ":" || text[j] === "-")) j++;
    i = j;
  }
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
  // Loop, as in oneLine: a lone high already in the text can sit right before the pair the
  // cut straddles, so one strip would leave that earlier lone half at the end.
  // Count trailing highs first, then slice once: each slice(0, -1) here copied the
  // whole (<=180) prefix again per lone high (host, harness and noise floor
  // unrecorded, so it decides nothing — no speed-up claimed).
  let end = out.length;
  let last = out.charCodeAt(end - 1);
  while (last >= 0xd800 && last <= 0xdbff) {
    end--;
    last = out.charCodeAt(end - 1);
  }
  return end === out.length ? out : out.slice(0, end);
}

/** Escaped member name -> anchored strip-name pattern. `briefTitle` runs once per worker per swarm reply,
 *  so the pattern is compiled once per name and reused (no speed-up figure
 *  is claimed for the cache; none was recorded beside an interleaved base);
 *  the roster is small and stable.
 *  Bounded: a cache past the cap evicts its oldest entry rather than growing with distinct names forever. */
const NAME_PATTERNS = new Map<string, RegExp>();
const NAME_PATTERNS_MAX = 128;
function namePattern(name: string): RegExp {
  let re = NAME_PATTERNS.get(name);
  if (re) return re;
  const nm = name.replace(/[.*+?^${}()|[\]\\-]/g, "\\$&");
  re = new RegExp(`^[\`'"*]*@?${nm}(?![\\w-])[\`'"*]*\\s*(?:[,:-]|\\bis\\b)?\\s*`, "i");
  // Evict the oldest entry, not the whole cache: the roster is stable across
  // replies, so clearing re-compiled every live name pattern at the cap while
  // one deletion keeps them resident (same bound, same patterns).
  if (NAME_PATTERNS.size >= NAME_PATTERNS_MAX) NAME_PATTERNS.delete(NAME_PATTERNS.keys().next().value!);
  NAME_PATTERNS.set(name, re);
  return re;
}

/** End index of the `keep`-th whitespace-delimited word in `s` (s.length when fewer): the head clipWords can ever read, plus the strip headroom above. Stops at `maxChars` even mid-word (one huge token is one word), so a 200k-char token never walks whole just to be cut at the ceiling. */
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

/** A task name from a brief, as agy shortens it: first sentence, without "You are", the name or an article.
 *  The first sentence is cut by scanning for its boundary (a terminator followed by
 *  whitespace, or a newline) instead of `split` materialising every sentence of an
 *  unbounded brief; output-identical to the split form (pinned in tests). The
 *  strips after the cut then run on a head of TITLE_WORDS + TITLE_HEADROOM_WORDS words:
 *  clipWords kept only the first TITLE_WORDS words, so words past the head
 *  never reached the title — except a strip span that deletes words inside
 *  the head would pull later words in. Cutting at the head keeps that
 *  pull-in within the headroom (see TITLE_HEADROOM_WORDS); a first sentence
 *  longer than the head is otherwise not scanned whole per worker per reply. */
export function briefTitle(text: string, name: string): string {
  // Pure in (text, name): boardModel re-derives titles on every reply for
  // workers whose brief text is unchanged, so memoize by that exact pair.
  // Bounded FIFO like the other per-reply caches here (namePattern, fmtCache):
  // a hit returns the stored string verbatim, so output is byte-identical.
  // Nested by text, not `text + "\0" + name`: a concat key copies the whole
  // brief per lookup. A hit returns verbatim; zz.
  // Same exact-pair verdicts (a text containing "\0" can no longer alias
  // another pair's key) and the same FIFO bound, counted in pairs.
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
function titleUncached(text: string, name: string): string {
  let s = text;
  if (s[0] === "@") {
    let j = 1;
    while (j < s.length && !isWsAt(s, j)) j++;
    // The old /^@\S+[\s,:]*/ took the whole \S+ run, then the trailing ws/,/: run.
    while (j < s.length && (isWsAt(s, j) || s[j] === "," || s[j] === ":")) j++;
    s = s.slice(j);
  }
  {
    // Scan for the sentence boundary and the word head in one pass capped at
    // the head: past the head no boundary can change the title, so a brief
    // whose first sentence runs past the head is no longer walked whole.
    // The `**` unwrap ran here, on this head only, not on the whole brief:
    // `/\*\*([^*]+)\*\*/g` over an unbounded brief paid a whole-string scan
    // (and a whole-string copy) per worker per reply for markers past the
    // head that clipWords never reads (no timing figure is recorded for
    // this cut; the bound is pinned by output length in tests). Strips delete only chars, so cutting
    // at the head first keeps the same words (pinned in tests/overview.test.ts
    // against the whole-string form: bold spans crossing the head cut,
    // unclosed `**`, sentence boundaries inside emphasis). Ceiling: a strip
    // span wider than the head (TITLE_HEADROOM_WORDS / TITLE_HEAD_MAX_CHARS)
    // diverges from the whole-string form — pinned in overview.test.ts.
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
        // `**. Next` is a boundary once the unwrap deletes the markers, so
        // the terminator check skips a `**` run after it (the old
        // pre-unwrap order saw the boundary there too).
        let k = i + 1;
        while (s[k] === "*" && s[k + 1] === "*") k += 2;
        if (k < s.length && isWsAt(s, k)) {
          end = i + 1;
          break;
        }
      }
    }
    s = s.slice(0, Math.min(end, headEnd)).replace(/\*\*([^*]+)\*\*/g, "$1");
  }
  // Cheap gates first: each replace below is pure only when its mark is present
  // (the paren strip needs "("; the anchored strips need a leading letter that
  // can start their prefix; the name strip needs a quote/@/letter at index 0).
  // A miss leaves `s` byte-identical, so the gated form is exact — pinned
  // against this ungated form in tests/overview.test.ts.
  if (s.includes("(")) s = s.replace(/\s*\((?:you\b|your\b)[^)]*\)?/gi, "");
  { const c0 = s.charCodeAt(0); if ((c0 >= 65 && c0 <= 90) || (c0 >= 97 && c0 <= 122)) s = s.replace(/^(?:you\s+(?:are|own|handle|drive|run|lead|manage)|your\s+(?:role|job|task|assignment|goal|focus)\s+is(?:\s+to)?|assignment\s*:|role\s*:|task\s*:)\s*/i, ""); }
  s = s.replace(namePattern(name), "");
  if (s.includes("*") || s.includes("_") || s.includes("`")) s = s.replace(/\*\*|__|`/g, "");
  { const c0 = s.charCodeAt(0); if (c0 === 84 || c0 === 116 || c0 === 65 || c0 === 97) s = s.replace(/^(?:the|a|an|this\s+swarm's)\s+/i, ""); }
  s = clipWords(s, TITLE_WORDS);
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : "";
}

// First-brief indexing lives in boardModel's one board pass below: the
// coordinator's first post opening with exactly @name (agy's rule;
// "@parser" also calls "parser-2", so naming alone is not enough), else a
// brief to it alone (Paseo). A coordinator opening wins over a lone brief
// regardless of order, so both firsts are kept. Indexing by the maximal
// [\w-] run after "@" matches the old per-name regex only for names made
// of [\w-]: "a.b"/"a😀b" would be indexed under "a" and never found, so
// those workers keep the linear `opensWith` find below.
/**
 * The per-name opening test `^@name` not followed by [\w-], as a literal prefix check:
 * a test that is exactly `startsWith("@"+name)` plus one boundary char, so
 * no RegExp is compiled per worker per reply (no speed-up figure is
 * claimed for the literal form; none was recorded beside an interleaved
 * base). `\w` is `[A-Za-z0-9_]`, so the boundary is three char-code ranges and `-`.
 */
function opensWith(text: string, atName: string): boolean {
  // `atName` is "@"+name built once per worker, not per opening post tested.
  if (!text.startsWith(atName)) return false;
  const c = text.charCodeAt(atName.length);
  return !(c >= 48 && c <= 57) && !(c >= 65 && c <= 90) && !(c >= 97 && c <= 122) && c !== 95 && c !== 45;
}
/** A member name made only of [\w-]: its "@"+name opening run is its exact index key below. */
const WORD_NAME = /^[\w-]+$/;

export function boardModel(s: Swarm): BoardModel {
  // One member pass derives workers and the two `closed` flags together; the two
  // `some()` scans and the second `filter` each retraversed the roster per reply.
  // No crew array: only `closed` read it, and the flags below carry the same answer.
  const workers: typeof s.members = [];
  let anyWorking = false;
  let anyAlert = false;
  let anyWaitingWorker = false;
  for (const m of s.members) {
    if (m.support) continue;
    if (m.state === "working") anyWorking = true;
    if (m.alert !== null) anyAlert = true;
    if (m.name === s.coordinator) continue;
    if (m.state === "waiting") anyWaitingWorker = true;
    workers.push(m);
  }
  const lastPost = s.posts[s.posts.length - 1];
  const closed =
    !anyWorking &&
    !anyAlert &&
    lastPost !== undefined &&
    lastPost.from === s.coordinator &&
    isClosedPost(lastPost.text);

  // One board pass collects every whole-board index this reply reads, instead
  // of each reader rescanning the posts: `last` (per-worker last post, for
  // the waiting pass while open and the no-workstreams fallback's line/refs),
  // the first-brief indexes (opened/lone, below), and — only when an ask or
  // an attention ref actually needs it — the reply/bySeq maps (built lazily
  // further down, still one pass each). `last` is restricted to worker
  // authors: the coordinator and support authors were indexed and never
  // read (the old unrestricted map held one entry per distinct author).
  // A closed swarm carrying narrator workstreams reads neither `last` nor
  // the briefs, so both stay empty there without a pass.
  const viewHasWorkstreams = (s.overview?.workstreams.length ?? 0) > 0;
  const planEarly = s.overview ? null : s.plan;
  // `last` is read by the waiting pass only for waiting workers, and by the
  // no-workstreams fallback for every worker (line/refs/state). Indexing
  // just the authors those readers reach keeps the map worker-sized.
  const needLast = !viewHasWorkstreams || (!closed && anyWaitingWorker);
  const needBriefs = !planEarly;
  const last = new Map<string, Post>();
  const opened: Post[] = [];
  const lone = new Map<string, Post>();
  if (needLast || needBriefs) {
    // Loop-built, not `new Set(workers.map(...))`: no pair array or closure
    // per worker on the common reply. `last` authors are just the readers'
    // authors: every worker for the no-workstreams fallback, only waiting
    // workers while the narrator view is open.
    let lastAuthors: Set<string> | null = null;
    if (needLast) {
      lastAuthors = new Set<string>();
      for (const m of workers) if (!viewHasWorkstreams || m.state === "waiting") lastAuthors.add(m.name);
    }
    for (const p of s.posts) {
      if (lastAuthors?.has(p.from)) last.set(p.from, p);
      if (needBriefs) {
        if (p.brief && p.to.length === 1 && !lone.has(p.to[0]!)) lone.set(p.to[0]!, p);
        if (p.from === s.coordinator && p.text[0] === "@") opened.push(p);
      }
    }
  }
  const briefs = needBriefs ? { opened, lone } : null;

  const waiting = new Map<string, Waiting>();
  if (!closed) {
    // Only a waiting worker whose last post asks its first recipient can wait on them.
    // Collect those pairs first: most replies have none, and indexing every post's
    // (from -> to/via) pairs for them was a full-board map on every live update.
    // An ask is answered iff a later post from `to` addresses the asker (in `to` or `via`).
    const asks: { name: string; to: string; seq: number }[] = [];
    for (const m of workers) {
      // Cheap tests first: only a waiting worker can ask, so the seq check and
      // the ASKS regex run only for those — same verdicts, less work per worker.
      if (m.state !== "waiting") continue;
      const lp = last.get(m.name);
      const to = lp?.to[0];
      if (!lp || !to || lp.all || !ASKS.test(lp.text)) continue;
      // A seq that is not a positive safe integer cannot be ordered against replies
      // (NaN compares false both ways and vanished the ask; Infinity never answers), so it asks nothing.
      const seq = seqOf(lp.seq);
      if (seq === null) continue;
      asks.push({ name: m.name, to, seq });
    }
    if (asks.length) {
      // Latest seq per needed (replier -> asker) pair, in one forward pass over the
      // board. The old per-worker `some()` rescanned every post per waiting worker
      // (O(workers x posts)); the full pair index also served pairs nobody waits on.
      const want = new Map<string, number>();
      const askers = new Set<string>();
      for (const a of asks) {
        // Earliest ask seq per replier: a post from this replier at or below
        // it cannot flip any verdict (`latest > a.seq` needs latest above
        // every ask by this replier, and a lone such post still reads
        // waiting), so the recipient loops below skip it entirely.
        const cur = want.get(a.to);
        if (cur === undefined || a.seq < cur) want.set(a.to, a.seq);
        askers.add(a.name);
      }
      // Only (replier -> asker) pairs are read below, so recipients nobody
      // waits on never enter the index (and a post addressing none of them
      // allocates no inner map). Entries for askers are max-seq over to+via
      // exactly as the unfiltered index held them.
      const latestReply = new Map<string, Map<string, number>>();
      for (const p of s.posts) {
        const minSeq = want.get(p.from);
        if (minSeq === undefined) continue;
        const seq = seqOf(p.seq);
        if (seq === null || seq <= minSeq) continue;
        // One inner-map lookup per post, not per recipient, inlined: the old
        // byToOf closure was allocated per qualifying post on every live
        // update. Lazy-create on the first asker recipient so a post
        // addressing none allocates no inner map.
        let byTo: Map<string, number> | null = null;
        for (const r of p.to) {
          if (!askers.has(r)) continue;
          if (!byTo) {
            byTo = latestReply.get(p.from) ?? new Map();
            latestReply.set(p.from, byTo);
          }
          const cur = byTo.get(r);
          if (cur === undefined || seq > cur) byTo.set(r, seq);
        }
        for (const r of p.via) {
          if (!askers.has(r)) continue;
          if (!byTo) {
            byTo = latestReply.get(p.from) ?? new Map();
            latestReply.set(p.from, byTo);
          }
          const cur = byTo.get(r);
          if (cur === undefined || seq > cur) byTo.set(r, seq);
        }
      }
      for (const a of asks) {
        const latest = latestReply.get(a.to)?.get(a.name);
        if (latest === undefined || latest <= a.seq) waiting.set(a.name, { on: a.to, seq: a.seq });
      }
    }
    // agy: a worker's decision, review or quota item in the narrator's view waits on the coordinator.
    // `bySeq` and `workerState` are built lazily on the first attention item actually
    // resolved: most replies carry no attention refs at all, and maps over the whole
    // board/roster were pure allocation on every live update.
    let bySeq: ReadonlyMap<number, Post> | null = null;
    let workerState: ReadonlyMap<string, Member["state"]> | null = null;
    for (const a of s.overview?.attention ?? []) {
      if (!ASKS_COORDINATOR.has(a.kind)) continue;
      let post: Post | undefined;
      let from: string | undefined;
      for (const r of a.refs) {
        if (from === undefined && "member" in r) from = r.member;
        if (post === undefined && "seq" in r) {
          // A corrupt ref seq (fractional/NaN/unsafe) can never be a post in
          // bySeq (built only from seqOf-valid posts), so skip the lookup —
          // and, on the first corrupt ref, the whole-board map build it used
          // to trigger before the seqOf check rejected it anyway.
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
        if (from !== undefined && post !== undefined) break;
      }
      from ??= post?.from;
      if (!from || from === s.coordinator || waiting.has(from)) continue;
      if (!workerState) {
        // Loop-built, not `new Map(workers.map(...))`: the pair-array map
        // allocated one [name, state] pair per worker plus a closure,
        // on the first resolved attention item of every such reply.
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
  // First coordinator opening per exact "@name" boundary, indexed once: the old
  // per-worker `opened.find(opensWith)` rescanned every opening post per worker
  // (O(workers x openings)), and a map miss for a worker with no opening falls
  // through to its lone brief exactly as the find's `?? lone.get` did. The index
  // key is the maximal [\w-] run after "@" — exact for a worker whose name is
  // itself only [\w-]: the run equals "@"+name iff the post opens with that
  // name, and the char after the run is a boundary by construction (so
  // "@parser-2 ..." indexes under "@parser-2", never "@parser", and
  // "@a.b ..." indexes under "@a", which is exactly who the old find titled
  // from it). A name outside [\w-] ("a.b", "a😀b") cannot be indexed that way
  // (223e135), so those workers keep the old linear `opensWith` find verbatim.
  // Built lazily on the first non-planned word-name worker: a swarm whose every
  // worker carries a plan title never reads the brief index, so indexing every
  // opening post (run walk + slice per post) was work that cannot reach a title.
  // Same map, same first-wins entries, built once on first read.
  let openedByName: Map<string, string> | null = null;
  const openedIndex = (): Map<string, string> => {
    if (openedByName) return openedByName;
    const idx = new Map<string, string>();
    for (const p of briefs!.opened) {
      let end = 1;
      while (end < p.text.length) {
        const c = p.text.charCodeAt(end);
        const word = (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 45;
        if (!word) break;
        end++;
      }
      const atName = p.text.slice(0, end);
      if (!idx.has(atName)) idx.set(atName, p.text);
    }
    openedByName = idx;
    return idx;
  };
  for (const m of workers) {
    // A plan task name already wins (the `??` below never reads the brief for
    // this worker), so skip its opening-post scan entirely.
    const planned = plan?.tasks[m.name];
    if (planned) {
      titles.set(m.name, planned);
      continue;
    }
    if (!briefs) continue;
    // Build `@name` once per worker, not per opened post the find tests.
    const atName = "@" + m.name;
    const brief = WORD_NAME.test(m.name)
      ? (openedIndex().get(atName) ?? briefs.lone.get(m.name)?.text)
      : (briefs.opened.find((p) => opensWith(p.text, atName))?.text ?? briefs.lone.get(m.name)?.text);
    const title = brief !== undefined ? briefTitle(brief, m.name) : "";
    if (title) titles.set(m.name, title);
  }

  const view = s.overview;
  // Loop-built, not `.map` closures: boardModel runs per live reply (screens.tsx
  // useMemo on every swarm object), so a closure per task plus the map's own
  // callback bookkeeping was pure allocation repeated on every update. Same
  // items, same order — pinned against the scalar references in tests.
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
        // Copy: the model outlives the reply it was read from, and a later reply must not mutate it.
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
          ? "done"
          : w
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
        // Clip without splitting a surrogate pair (a lone half renders as � and breaks JSON-diff consumers).
        line: lp ? clipLine(lp.text) : "No posts yet",
        owners: [m.name],
        state,
        refs: lp && seqOf(lp.seq) !== null ? [{ seq: lp.seq }] : [],
        progress: null,
        waiting: w,
      });
    }
  }

  const threads: Thread[] = [];
  // Read each thread's own id list in place: mapping view threads to `{...t, ids}`
  // wrappers allocated one throwaway object per thread on every reply.
  const threadRows = view ? view.threads : plan?.threads ?? [];
  // The id index is read only when a thread row exists; with no thread rows it
  // was a whole-task map per reply whose result nothing reached, so build it
  // lazily on the first thread row (loop-built, not `new Map(tasks.map(...))`).
  let byId: Map<string, Task> | null = null;
  for (const t of threadRows) {
    if (!byId) {
      byId = new Map<string, Task>();
      for (const task of tasks) byId.set(task.id, task);
    }
    // Push in id order instead of flatMapping a throwaway array per id.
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
