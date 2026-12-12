// The narrator's own Overview page (agy view.html). It runs in Paseo's sandboxed HtmlFrame with
// the page API agy's narrators write against: `window.narrator` with `data` (the checked
// view.json, in view.json's field names), `meta` ({head, narrator, members}), `onData(fn)`,
// `navigate({type, target})` and `feedback(id)`. The page is untrusted: every NAVIGATE it posts
// is re-checked against the swarm before anything opens, and FEEDBACK_INTENT ids pass
// `feedbackTarget` before the composer is prefilled.
import type { Swarm, ViewAction, ViewRef } from "./swarm";

/** The data a narrator page reads, in view.json's own field names. */
export interface FramePayload {
  readonly view: {
    readonly version: 1;
    readonly as_of_seq: number;
    readonly updated_at: string;
    readonly headline: string;
    readonly phase: { readonly label: string; readonly index: number; readonly total: number } | null;
    readonly attention: readonly FrameItem[];
    readonly workstreams: readonly FrameItem[];
    readonly milestones: readonly FrameItem[];
    readonly risks: readonly FrameItem[];
    readonly feedback_ack: { readonly through_seq: number; readonly text: string } | null;
  };
  readonly meta: {
    readonly head: number;
    readonly narrator: string;
    readonly members: readonly { readonly name: string; readonly role: string; readonly status: string }[];
  };
}

type FrameItem = Readonly<Record<string, unknown>> & { readonly id: string; readonly refs: readonly ViewRef[] };

/** The order agy hands a page attention items in: by kind, then severity (the Summary ranks by severity alone).
 *  Null-prototype maps: a plain object's inherited keys ("toString", "constructor", …) read back as
 *  functions, not undefined, so the `?? 99` fallback at the sort never fires and `fn * 3` ranks NaN,
 *  leaving the item's place to the engine instead of last. */
const PAGE_KIND_RANK: Readonly<Record<string, number>> = Object.assign(Object.create(null), { decision: 0, failure: 1, review: 2, stuck: 3, quota: 4, error: 5, fyi: 6 });
const PAGE_SEVERITY_RANK: Readonly<Record<string, number>> = Object.assign(Object.create(null), { high: 0, med: 1, low: 2 });
/** agy's member status names, from ours. */
function statusOf(m: Swarm["members"][number]): string {
  if (m.state === "killed") return "killed";
  return m.needsYou ? "needs_you" : m.state;
}

const NARRATOR_RE = /narrator/i;
const DIGITS_RE = /^[1-9][0-9]*$/;

/** Largest `seq` that is still an exact, valid board position: integer, positive, safe. */
const validSeq = (v: unknown): number | null =>
  typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : null;

/**
 * A count safe to hand to JSON, which cannot represent Infinity or NaN (they become null):
 * a finite 1e21 passes Number.isFinite but no longer names an exact board position, and
 * flooring a fractional 2.9 minted 2 silently off a corrupt upstream, so anything not
 * already a non-negative safe integer reads as 0.
 */
const countOf = (v: number): number => (Number.isSafeInteger(v) && v >= 0 ? v + 0 : 0);

const NO_ACTIONS: readonly ViewAction[] = [];

/** Largest valid seq in one board series, or 0 — the reference scan for every order.
 *  Producers append ascending (agy bumps non-increasing to prev+1; paseo by index), but
 *  nothing in the Swarm type enforces it, and the tail shortcut reported head=2 for
 *  [99, 2], refusing real #50/#99 navigations. Same result on producer boards, O(board). */
export const seriesHead = (xs: readonly { seq: number }[]): number => {
  let head = 0;
  // Indexed loop: per-frame whole-list scan. No speed-up figure is claimed
  // for it (none was recorded beside an interleaved base in this repo; an
  // isolated iterator micro-benchmark would not measure the per-frame scan).
  // Length captured once: re-reading per iteration let a torn shrink end the
  // scan before the tail, silently under-reporting the head (the sibling
  // builds' one-length-read rule).
  const n = xs.length;
  for (let i = 0; i < n; i++) {
    const x = xs[i];
    // A torn (shrunk/sparse) series reads `undefined` mid-scan: skip the hole
    // like the sibling list builds end at the torn slot — never throw on it.
    if (!x) continue;
    const s = x.seq;
    // Same verdict as validSeq(s) for head's purposes, inlined so the per-element
    // call clears: a seq past head cannot raise it, so skipping the Math.max there
    // changes nothing. `typeof` first keeps strings/BigInt/big doubles out exactly
    // as validSeq does (`v > 0` alone would coerce a numeric string in).
    if (typeof s === "number" && s > head && Number.isSafeInteger(s)) head = s;
  }
  return head;
};

/** Board head: the largest valid post or control seq, 0 when neither series has one.
 *  The tail shortcut reported head=2 for [99, 2] (hiding 49 newer posts behind a
 *  negative `behind`); producers append ascending but nothing in the Swarm type
 *  enforces it, so both series scan in full. */
export const boardHead = (shown: { readonly posts: readonly { readonly seq: number }[]; readonly controls: readonly { readonly seq: number }[] }): number =>
  Math.max(seriesHead(shown.posts), seriesHead(shown.controls));

// Copy every mutable container: the payload crosses to the page (and may be retained
// there) while `s` is rebuilt for the next update, so sharing refs/actions/owners/phase
// would let page-side mutation corrupt the swarm the host re-checks NAVIGATE against.
// Copy each ref/action (one level) so page-side mutation cannot corrupt the swarm's.
// A `seq` ref/action target is the only numeric field: keep only an exact one, else drop it.
// Push into one array per list instead of flatMapping a singleton per entry.
// NO_ACTIONS is read-only here (copied into a fresh outActions per item, never
// mutated or returned), so lists built without actions skip a per-item
// empty-array allocation on every payload build.
// Module-level: it captures only module state (validSeq, NO_ACTIONS), so hoisting
// it verbatim drops the per-framePayload-call closure allocation (framePayload
// runs per swarm update builds the narrator page from).
const copyBase = (id: string, refs: readonly ViewRef[], actions: readonly ViewAction[] = NO_ACTIONS) => {
  // Pre-sized from the source lengths: the common entries (valid seq refs,
  // every action) are copied, so this skips the push-growth path per item.
  // Length captured once and elements read by index with an undefined break,
  // as the workstreams/milestones/risks builds do: a torn (shrunk/sparse)
  // refs/actions array — length 2, second slot undefined — used to yield
  // undefined into `"seq" in r` / `a.type` and throw, failing the whole
  // payload build where the sibling lists truncate at the torn slot. An
  // undefined element ends the copy (the torn tail is not a ref/action).
  const outRefs: ViewRef[] = new Array(refs.length);
  let refLen = 0;
  const refCount = refs.length;
  for (let i = 0; i < refCount; i++) {
    const r = refs[i];
    if (!r) break;
    if ("seq" in r) {
      const seq = r.seq;
      if (validSeq(seq)) outRefs[refLen++] = { seq };
    } else outRefs[refLen++] = { ...r };
  }
  outRefs.length = refLen;
  const outActions: ViewAction[] = new Array(actions.length);
  let actLen = 0;
  const actCount = actions.length;
  for (let i = 0; i < actCount; i++) {
    const a = actions[i];
    if (!a) break;
    if (a.type === "board_post") {
      const target = a.target;
      if (validSeq(target)) outActions[actLen++] = { ...a, target };
    } else outActions[actLen++] = { ...a };
  }
  outActions.length = actLen;
  return { id, refs: outRefs, uncited: false, actions: outActions };
};

type OverviewOf = NonNullable<Swarm["overview"]>;

/** Module-level list builders hoisted verbatim from framePayload's IIFEs: the same bodies, captures, and read order, with the four per-call closures dropped (framePayload runs per swarm update). */
const buildAttention = (attention: OverviewOf["attention"]): FramePayload["view"]["attention"] => {
  const n = attention.length;
  // Pre-sized to n, indexed writes, truncated at the torn slot below: a torn
  // break leaves len < n and the length reset drops the unwritten tail, the
  // same shape buildWorkstreams/copyBase already use in this file.
  const items = new Array<typeof attention[number]>(n);
  const rank = new Array<number>(n);
  let len = 0;
  for (let i = 0; i < n; i++) {
    const a = attention[i];
    if (!a) break;
    const kind = a.kind;
    const severity = a.severity;
    items[len] = { id: a.id, kind, severity, title: a.title, why: a.why, refs: a.refs, actions: a.actions };
    // Unknown severity ranks strictly after the last known severity (3, not
    // the clamp-to-2 form it replaced): `?? 99` let the *3+99 spill past the
    // kind multiplier, so a decision with an unknown severity (0*3+99=99)
    // sorted behind every later kind instead of last within decision — the
    // order is kind first, then severity. Clamping to 2 instead tied an
    // unknown severity with low, so input order alone could rank it above a
    // low item of the same kind; 3 keeps it last-within-kind without
    // spilling into the next kind (max known-kind rank is 6*3+2=20, and
    // kind*4+sev with sev in 0..3 keeps every kind's block disjoint).
    // Unknown kind stays 99 (its whole group sorts last, severity order kept
    // inside it by the same *4 packing).
    rank[len] = (PAGE_KIND_RANK[kind] ?? 99) * 4 + (PAGE_SEVERITY_RANK[severity] ?? 3);
    len++;
  }
  items.length = len;
  rank.length = len;
  // itemCount is len, read once for sizing, init and emit, so the sized out
  // array and the emit bound agree by construction.
  const itemCount = len;
  const order = new Array<number>(itemCount);
  for (let i = 0; i < itemCount; i++) order[i] = i;
  if (itemCount > 1) order.sort((x, y) => rank[x]! - rank[y]! || x - y);
  const out = new Array<FramePayload["view"]["attention"][number]>(itemCount);
  for (let k = 0; k < itemCount; k++) {
    const a = items[order[k]!]!;
    out[k] = { ...copyBase(a.id, a.refs, a.actions), kind: a.kind, severity: a.severity, title: a.title, why: a.why };
  }
  return out;
};

const buildWorkstreams = (xs: OverviewOf["workstreams"]): FramePayload["view"]["workstreams"] => {
  const n = xs.length;
  const out = new Array<FramePayload["view"]["workstreams"][number]>(n);
  let len = 0;
  for (let i = 0; i < n; i++) {
    const w = xs[i];
    if (!w) break;
    // Owners copy truncates at the torn slot like copyBase's refs/actions:
    // a spread kept an undefined/hole element past the tear (JSON null in
    // the page payload), where the sibling lists end the copy there.
    const srcOwners = w.owners;
    // Length captured once: the sizing read and the scan bound agreed by
    // construction before; one read keeps a torn shrink from ending the
    // sized allocation short of the scan (same torn-slot rule as refs).
    const ownerCount = srcOwners.length;
    const owners = new Array<string>(ownerCount);
    let ownerLen = 0;
    for (let j = 0; j < ownerCount; j++) {
      const owner = srcOwners[j];
      if (owner === undefined) break;
      owners[ownerLen++] = owner;
    }
    owners.length = ownerLen;
    out[len++] = { ...copyBase(w.id, w.refs), title: w.title, owners, state: w.state, note: w.note };
  }
  out.length = len;
  return out;
};

const buildMilestones = (xs: OverviewOf["milestones"]): FramePayload["view"]["milestones"] => {
  const n = xs.length;
  const out = new Array<FramePayload["view"]["milestones"][number]>(n);
  let len = 0;
  for (let i = 0; i < n; i++) {
    const m = xs[i];
    if (!m) break;
    out[len++] = { ...copyBase(m.id, m.refs), text: m.text };
  }
  out.length = len;
  return out;
};

const buildRisks = (xs: OverviewOf["risks"]): FramePayload["view"]["risks"] => {
  const n = xs.length;
  const out = new Array<FramePayload["view"]["risks"][number]>(n);
  let len = 0;
  for (let i = 0; i < n; i++) {
    const r = xs[i];
    if (!r) break;
    out[len++] = { ...copyBase(r.id, r.refs), text: r.text };
  }
  out.length = len;
  return out;
};

export function framePayload(s: Swarm): FramePayload | null {
  const v = s.overview;
  if (!v) return null;
  let narrator = "";
  const metaMembers: FramePayload["meta"]["members"][number][] = [];
  const members = s.members;
  const memberCount = members.length;
  for (let i = 0; i < memberCount; i++) {
    const m = members[i];
    if (!m) break;
    if (!m.support) metaMembers.push({ name: m.name, role: m.role, status: statusOf(m) });
    else if (!narrator && (NARRATOR_RE.test(m.role) || NARRATOR_RE.test(m.name))) narrator = m.name;
  }

  // One read of `phase`/`attention`: the workstreams/milestones/risks builds below already
  // capture their list once (`const xs`), but the phase ternary re-read v.phase per field and
  // the attention build re-read v.attention per element, so a getter-backed overview whose
  // answer changes between reads (the backing-swarm doubles in tests/watch count reads) tore
  // the snapshot — phase null after the truthy check crashed on `.label`, and a shrunk
  // attention array made the rank loop read past the new end (`a.kind` on undefined).
  const phase = v.phase;
  const attention = v.attention;
  const feedbackAck = v.feedbackAck;
  return {
    view: {
      version: 1,
      as_of_seq: countOf(v.asOfSeq),
      updated_at: v.updatedAt,
      headline: v.headline,
      phase: phase ? { label: phase.label, index: countOf(phase.index), total: countOf(phase.total) } : null,
      // `??` fallback, not a bare lookup: a kind/severity outside the closed
      // enums (a narrator version ahead of this host) ranked NaN, and NaN in
      // the sort comparator leaves that item's place to the engine instead
      // of sorting it last. Unknown sorts after every known kind/severity.
      // Decorate into parallel arrays instead of a wrapper object per item:
      // rank per index, and a stable rank sort over the indices (index breaks
      // ties, so the result is the old (rank, i) order verbatim).
      attention: buildAttention(attention),
      // Length captured once per list; undefined element ends the build.
      workstreams: buildWorkstreams(v.workstreams),
      milestones: buildMilestones(v.milestones),
      risks: buildRisks(v.risks),
      feedback_ack: feedbackAck ? { through_seq: 0, text: feedbackAck } : null,
    },
    meta: {
      head: boardHead(s),
      narrator,
      members: metaMembers,
    },
  };
}

/**
 * A NAVIGATE the page posted, if it names something the swarm has: a member, a post on the board,
 * an https URL, or a file one of the view's own actions links to. Null otherwise.
 */
export function navigateAction(raw: unknown, s: Swarm): ViewAction | null {
  if (typeof raw !== "object" || raw === null) return null;
  const { type, target } = raw as { type?: unknown; target?: unknown };
  if (type === "open_conv" && typeof target === "string") {
    // Manual scan: a per-click closure allocation for a miss (the common
    // case for a stray page post) bought nothing over the indexed loop.
    // One read of `members`: a getter-backed swarm counts it (tests/watch).
    const members = s.members;
    // Captured length + local: torn shrink ends scan, never past-end.
    const memberCount = members.length;
    for (let i = 0; i < memberCount; i++) {
      const m = members[i];
      if (!m) break;
      if (m.name === target) return { type, target, label: `Open ${target}` };
    }
    return null;
  }
  if (type === "board_post") {
    // A string target must be plain decimal digits: Number() would also accept "0x2",
    // " 2\n", "2e0" and, above 2^53, silently round "9007199254740993" to ...992.
    const seq =
      typeof target === "number"
        ? validSeq(target)
        : typeof target === "string" && DIGITS_RE.test(target)
          ? validSeq(Number(target))
          : null;
    // Only a seq that is an actual post opens: boardHead alone would also admit control-only
    // seqs and gaps, which Peek renders as "#seq is not on this board".
    if (seq !== null) {
      // One read of `posts`: a getter-backed swarm counts it (tests/watch), and
      // the length/index pair re-reads it per element otherwise.
      const posts = s.posts;
      const postCount = posts.length;
      for (let i = 0; i < postCount; i++) {
        const p = posts[i];
        if (!p) break;
        if (p.seq === seq) return { type, target: seq, label: `#${seq}` };
      }
    }
    return null;
  }
  if (type === "url" && typeof target === "string") {
    try {
      const url = new URL(target);
      return url.protocol === "https:" ? { type, target: url.href, label: url.host } : null;
    } catch {
      return null; // not a URL
    }
  }
  if (type === "file" && typeof target === "string") {
    // Manual scan: two nested closures per NAVIGATE for the miss (the common
    // case) bought nothing over the indexed loops.
    const att = s.overview?.attention;
    if (att) {
      const attCount = att.length;
      for (let i = 0; i < attCount; i++) {
        const item = att[i];
        if (!item) break;
        const acts = item.actions;
        const actCount = acts.length;
        for (let j = 0; j < actCount; j++) {
          const x = acts[j];
          if (!x) break;
          // Basename by lastIndexOf, not split("/").pop(): the latter allocates
          // one string per path segment (plus the array) on every hit for a
          // label the caller only displays; identical result ("" tail => target).
          if (x.type === "file" && x.target === target) return { type, target, label: target.slice(target.lastIndexOf("/") + 1) || target };
        }
      }
    }
    return null;
  }
  return null;
}

/** agy's card id pattern for feedback targets. */
const FEEDBACK_ID = /^[a-z0-9-]{1,40}$/;

/** The view item a page's FEEDBACK_INTENT names, if the current view has it. Null otherwise. */
export function feedbackTarget(raw: unknown, s: Swarm): string | null {
  const v = s.overview;
  if (typeof raw !== "string" || !FEEDBACK_ID.test(raw) || !v) return null;
  // Unrolled instead of iterating a fresh [attention, workstreams, ...] container:
  // the literal allocated on every miss of this per-FEEDBACK_INTENT scan.
  // Indexed, one length read each (sibling-scan shape): torn holes skip via `?.`.
  {
    const list = v.attention;
    const count = list.length;
    for (let i = 0; i < count; i++) if (list[i]?.id === raw) return raw;
  }
  {
    const list = v.workstreams;
    const count = list.length;
    for (let i = 0; i < count; i++) if (list[i]?.id === raw) return raw;
  }
  {
    const list = v.milestones;
    const count = list.length;
    for (let i = 0; i < count; i++) if (list[i]?.id === raw) return raw;
  }
  {
    const list = v.risks;
    const count = list.length;
    for (let i = 0; i < count; i++) if (list[i]?.id === raw) return raw;
  }
  return null;
}

/** The composer text agy starts feedback on a narrator card with. */
export const feedbackDraft = (id: string) => `user feedback on card ${id}: `;

/** CSS custom property names a page may style with, and values that cannot break out of a rule. */
const TOKEN_NAME = /^--[a-z0-9-]{1,40}$/;
const TOKEN_VALUE_MAX = 200;
const UNSAFE_VALUE = /[;{}<>\\]|url\(|expression/i;

/** Original page API matching what agy's narrator pages call; READY starts the data flow. */
const SHIM = `(() => {
  const send = (m) => { try { window.parent.postMessage(m, "*"); } catch (e) { /* frame torn down */ } };
  let data = null, meta = null;
  try {
    const p = JSON.parse(document.getElementById("narrator-data").textContent);
    data = p && p.view || null; meta = p && p.meta || null;
  } catch (e) { /* the host sends DATA_UPDATE after READY */ }
  const subs = [];
  let failed = false;
  const fail = (e) => { if (failed) return; failed = true; const raw = String(e && (e.message || e) || "error"); let msg = raw.slice(0, 500); const last = msg.charCodeAt(msg.length - 1); if (msg.length === 500 && raw.length > 500 && last >= 0xd800 && last < 0xdc00 && raw.charCodeAt(500) >= 0xdc00 && raw.charCodeAt(500) < 0xe000) msg = msg.slice(0, -1); send({ type: "ERROR", message: msg }); };
  // Each dispatch captures one (data, meta) generation and iterates a snapshot of subs:
  // a subscriber that synchronously re-enters via a nested DATA_UPDATE (or subscribes
  // mid-dispatch) must not change what the remaining subscribers of this generation see,
  // nor receive this generation twice. Updates are queued and drained in order: a queue,
  // not a single slot, so two nested updates during one dispatch both land (the slot
  // would silently drop the first).
  const pending = []; let pendingHead = 0;
  const dispatching = { on: false };
  const tokenRe = /^--[a-z0-9-]{1,40}$/;
  const run = (fn, d, m) => { try { fn(d, m); } catch (e) { fail(e); } };
  const drain = () => {
    if (dispatching.on) return;
    dispatching.on = true;
    try {
      while (pendingHead < pending.length) {
        const cur = pending[pendingHead++]; data = cur.view; meta = cur.meta;
        for (const fn of [...subs]) run(fn, cur.view, cur.meta);
        // Compact the consumed prefix periodically, not only at full drain:
        // nested pushes only append past the cursor, so splicing the consumed
        // prefix mid-drain never disturbs queued order, and without it a
        // subscriber that re-posts DATA_UPDATE on every generation (a page
        // echoing each update) retained every consumed view — the whole
        // flood — until the drain finally ended. Threshold keeps compaction
        // amortized: at most ~1024 consumed entries are ever retained.
        if (pendingHead >= 1024) { pending.splice(0, pendingHead); pendingHead = 0; }
      }
      pending.length = 0; pendingHead = 0;
    } finally { dispatching.on = false; }
  };
  window.narrator = Object.freeze({
    get data() { return data; },
    get meta() { return meta; },
    onData(fn) { if (typeof fn !== "function") return; subs.push(fn); if (data) run(fn, data, meta); },
    navigate(a) { if (a && typeof a === "object") send({ type: "NAVIGATE", action: { type: String(a.type || ""), target: a.target } }); },
    feedback(id) { send({ type: "FEEDBACK_INTENT", target_id: String(id || "") }); },
  });
  window.addEventListener("message", (e) => {
    const m = e.data;
    if (!m || typeof m !== "object") return;
    if (m.type === "DATA_UPDATE") { pending.push({ view: m.view || null, meta: m.meta || null }); drain(); }
    else if (m.type === "THEME") {
      // Compiled once at shim load, not per token on every THEME message.
      for (const [k, v] of Object.entries(m.tokens || {})) if (tokenRe.test(k) && typeof v === "string") document.documentElement.style.setProperty(k, v);
    }
  });
  window.addEventListener("error", (e) => fail(e.error || e.message));
  window.addEventListener("unhandledrejection", (e) => fail(e.reason));
  send({ type: "READY" });
})();`;

/** JSON safe inside a <script> block: no "</script", no line separators. */
const SCRIPT_ESCAPES: Record<string, string> = { "<": "\\u003c", "\u2028": "\\u2028", "\u2029": "\\u2029" };
// Compiled once at module load: scriptJson runs per frame build, not per regex compile.
const SCRIPT_UNSAFE = /<|\u2028|\u2029/g;
function scriptJson(value: unknown): string {
  return JSON.stringify(value).replace(SCRIPT_UNSAFE, (c) => SCRIPT_ESCAPES[c]!);
}

/** The frame's document: theme tokens, the data block, the page API, then the narrator's view.html. */
export function narratorDocument(html: string, payload: FramePayload, tokens: Readonly<Record<string, string>>): string {
  // One pass over the token keys: filter+map+join allocated an entries array,
  // a filtered array and a mapped array per page build for a ~15-entry record.
  // Same order, same gate (name, length, unsafe), same `k:v` join.
  let css = "";
  for (const k of Object.keys(tokens)) {
    const v = tokens[k]!;
    // Length gates first: an over-long value drops before the unsafe scan
    // touches it (the scan cost is O(len) over a dropped value), and an
    // over-long name drops before the name regex scans it. TOKEN_NAME is
    // ^--[a-z0-9-]{1,40}$: 2 + 40 = 42 chars at most. A non-string value (an
    // untyped caller) has no length gate at all — `42 > 200` is false and
    // UNSAFE_VALUE.test coerces — so it would land in the CSS as "--a:42"
    // instead of dropping like every other bad token; require a string.
    if (typeof v !== "string" || v.length > TOKEN_VALUE_MAX || k.length > 42 || !TOKEN_NAME.test(k) || UNSAFE_VALUE.test(v)) continue;
    if (css) css += ";";
    css += `${k}:${v}`;
  }
  return (
    `<style>:root{${css}}html,body{margin:0;background:var(--background);color:var(--foreground);font-family:system-ui,sans-serif}</style>` +
    `<script type="application/json" id="narrator-data">${scriptJson(payload)}</script>` +
    `<script>${SHIM}</script>\n${html}`
  );
}
