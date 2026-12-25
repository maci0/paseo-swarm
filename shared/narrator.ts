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
 *  Null prototypes, so an unknown kind like "constructor" reads undefined. */
const PAGE_KIND_RANK: Readonly<Record<string, number>> = Object.assign(Object.create(null), { decision: 0, failure: 1, review: 2, stuck: 3, quota: 4, error: 5, fyi: 6 });
const PAGE_SEVERITY_RANK: Readonly<Record<string, number>> = Object.assign(Object.create(null), { high: 0, med: 1, low: 2 });
/** agy's member status names, from ours. */
function statusOf(m: Swarm["members"][number]): string {
  if (m.state === "killed") return "killed";
  return m.needsYou ? "needs_you" : m.state;
}

const NARRATOR_RE = /narrator/i;
const NARRATOR_SUFFIX_RE = /^narrator(?:-(\d+))?$/;
const TRAILING_NUM_RE = /-(\d+)$/;

/** agy's narrator rank: "narrator" is 1, "narrator-<N>" (or trailing -<N>) is N. */
export function narratorRank(name: string): number {
  const match = NARRATOR_SUFFIX_RE.exec(name) ?? TRAILING_NUM_RE.exec(name);
  return match?.[1] ? Number(match[1]) : 1;
}

/** The member whose view is shown, as server/agy.ts picks it: highest-ranked live narrator, else highest-ranked stopped one. */
export function narratorOf(members: Swarm["members"]): Swarm["members"][number] | undefined {
  let dead: { member: Swarm["members"][number]; rank: number } | undefined;
  let live: { member: Swarm["members"][number]; rank: number } | undefined;
  for (const m of members) {
    if (!m.support || !(NARRATOR_RE.test(m.role) || NARRATOR_SUFFIX_RE.test(m.name))) continue;
    const rank = narratorRank(m.name);
    if (m.state === "killed") {
      if (!dead || rank > dead.rank) dead = { member: m, rank };
    } else if (!live || rank > live.rank) {
      live = { member: m, rank };
    }
  }
  return (live ?? dead)?.member;
}
const DIGITS_RE = /^[1-9][0-9]*$/;

/** `v` as a board position: a positive safe integer, else null. */
const validSeq = (v: unknown): number | null =>
  typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : null;

/** `v` if it is a non-negative safe integer, else 0. JSON would turn NaN and Infinity into null. */
const countOf = (v: number): number => (Number.isSafeInteger(v) && v >= 0 ? v + 0 : 0);

const NO_ACTIONS: readonly ViewAction[] = [];

/** Largest valid seq in one board series, or 0. Scans in full: nothing in the Swarm type orders the series. */
export const seriesHead = (xs: readonly { seq: number }[]): number => {
  let head = 0;
  const n = xs.length;
  for (let i = 0; i < n; i++) {
    const x = xs[i];
    if (!x) continue;
    const s = x.seq;
    if (typeof s === "number" && s > head && Number.isSafeInteger(s)) head = s;
  }
  return head;
};

/** Board head: the largest valid post or control seq, 0 when neither series has one. */
export const boardHead = (shown: { readonly posts: readonly { readonly seq: number }[]; readonly controls: readonly { readonly seq: number }[] }): number =>
  Math.max(seriesHead(shown.posts), seriesHead(shown.controls));

// The payload crosses to an untrusted page while the host re-checks NAVIGATE against the swarm, so refs and
// actions are copied. Entries whose seq is not a valid board position are dropped.
const copyBase = (id: string, refs: readonly ViewRef[], actions: readonly ViewAction[] = NO_ACTIONS) => {
  // In every list here an undefined element ends the copy.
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

const buildAttention = (attention: OverviewOf["attention"]): FramePayload["view"]["attention"] => {
  const n = attention.length;
  const items = new Array<typeof attention[number]>(n);
  const rank = new Array<number>(n);
  let len = 0;
  for (let i = 0; i < n; i++) {
    const a = attention[i];
    if (!a) break;
    const kind = a.kind;
    const severity = a.severity;
    items[len] = { id: a.id, kind, severity, title: a.title, why: a.why, refs: a.refs, actions: a.actions };
    // Unknown severities rank last within their kind, unknown kinds last of all. The factor keeps kinds disjoint.
    rank[len] = (PAGE_KIND_RANK[kind] ?? 99) * 4 + (PAGE_SEVERITY_RANK[severity] ?? 3);
    len++;
  }
  items.length = len;
  rank.length = len;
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
    const srcOwners = w.owners;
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

const buildTextCards = (xs: readonly { id: string; refs: readonly ViewRef[]; text: string }[]) => {
  const n = xs.length;
  const out = new Array<ReturnType<typeof copyBase> & { text: string }>(n);
  let len = 0;
  for (let i = 0; i < n; i++) {
    const m = xs[i];
    if (!m) break;
    out[len++] = { ...copyBase(m.id, m.refs), text: m.text };
  }
  out.length = len;
  return out;
};

export function framePayload(s: Swarm): FramePayload | null {
  const v = s.overview;
  if (!v) return null;
  const metaMembers: FramePayload["meta"]["members"][number][] = [];
  const members = s.members;
  const memberCount = members.length;
  for (let i = 0; i < memberCount; i++) {
    const m = members[i];
    if (!m) break;
    if (!m.support) metaMembers.push({ name: m.name, role: m.role, status: statusOf(m) });
  }

  // Read once: a getter-backed overview may answer differently on a second read.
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
      attention: buildAttention(attention),
      workstreams: buildWorkstreams(v.workstreams),
      milestones: buildTextCards(v.milestones),
      risks: buildTextCards(v.risks),
      feedback_ack: feedbackAck ? { through_seq: countOf(v.feedbackAckSeq ?? 0), text: feedbackAck } : null,
    },
    meta: {
      head: boardHead(s),
      narrator: narratorOf(members)?.name ?? "",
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
    const members = s.members;
    const memberCount = members.length;
    for (let i = 0; i < memberCount; i++) {
      const m = members[i];
      if (!m) break;
      if (m.name === target) return { type, target, label: `Open ${target}` };
    }
    return null;
  }
  if (type === "board_post") {
    // A string target must be plain decimal digits: Number() also accepts "0x2", " 2\n" and "2e0", and rounds past 2^53.
    const seq =
      typeof target === "number"
        ? validSeq(target)
        : typeof target === "string" && DIGITS_RE.test(target)
          ? validSeq(Number(target))
          : null;
    // The board head would also admit control lines and gaps, which are not posts.
    if (seq !== null) {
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
      return url.protocol === "https:" && !url.username && !url.password ? { type, target: url.href, label: url.host } : null;
    } catch {
      return null; // not a URL
    }
  }
  if (type === "file" && typeof target === "string") {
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
  for (const list of [v.attention, v.workstreams, v.milestones, v.risks]) if (list.some((x) => x?.id === raw)) return raw;
  return null;
}

/** The composer text agy starts feedback on a narrator card with. */
export const feedbackDraft = (id: string) => `user feedback on card ${id}: `;

/** CSS custom property names a page may style with, and values that cannot break out of a rule: agy's checks. */
const TOKEN_NAME = /^--[a-z0-9-]{1,40}$/;
const TOKEN_VALUE_MAX = 200;
const UNSAFE_VALUE = /[;{}<>\\]|url\(|expression/i;

/** The page API agy's narrator pages call. READY starts the data flow. */
const SHIM = `(() => {
  const send = (m) => { try { window.parent.postMessage(m, "*"); } catch (e) { /* frame torn down */ } };
  let data = null, meta = null;
  try {
    const p = JSON.parse(document.getElementById("narrator-data").textContent);
    data = p && p.view || null; meta = p && p.meta || null;
  } catch (e) { /* the host sends DATA_UPDATE after READY */ }
  const subs = [];
  let started = false;
  let failed = false;
  const fail = (e) => { if (failed) return; failed = true; const raw = String(e && (e.message || e) || "error"); let msg = raw.slice(0, 500); const last = msg.charCodeAt(msg.length - 1); if (msg.length === 500 && raw.length > 500 && last >= 0xd800 && last < 0xdc00 && raw.charCodeAt(500) >= 0xdc00 && raw.charCodeAt(500) < 0xe000) msg = msg.slice(0, -1); send({ type: "ERROR", message: msg }); };
  // Updates queue: one that arrives during a dispatch must not change what the remaining
  // subscribers of this generation see.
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
        // A page that echoes every update never drains the queue; drop the consumed part.
        if (pendingHead >= 1024) { pending.splice(0, pendingHead); pendingHead = 0; }
      }
      pending.length = 0; pendingHead = 0;
    } finally { dispatching.on = false; }
  };
  window.narrator = Object.freeze({
    get data() { return data; },
    get meta() { return meta; },
    onData(fn) { if (typeof fn !== "function") return; subs.push(fn); if (started && data) run(fn, data, meta); },
    navigate(a) { if (a && typeof a === "object") send({ type: "NAVIGATE", action: { type: String(a.type || ""), target: a.target } }); },
    feedback(id) { send({ type: "FEEDBACK_INTENT", target_id: String(id || "") }); },
  });
  window.addEventListener("message", (e) => {
    const m = e.data;
    if (!m || typeof m !== "object") return;
    if (m.type === "DATA_UPDATE") { pending.push({ view: m.view || null, meta: m.meta || null }); drain(); }
    else if (m.type === "THEME") {
      for (const [k, v] of Object.entries(m.tokens || {})) if (tokenRe.test(k) && typeof v === "string") document.documentElement.style.setProperty(k, v);
    }
  });
  window.addEventListener("error", (e) => fail(e.error || e.message));
  window.addEventListener("unhandledrejection", (e) => fail(e.reason));
  // As agy: a page script in the head subscribes before the body it draws into exists,
  // so nothing is delivered until the document is parsed.
  const start = () => { started = true; send({ type: "READY" }); if (data) for (const fn of [...subs]) run(fn, data, meta); };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start, { once: true });
  else start();
})();`;

/** JSON safe inside a <script> block: no "</script", no line separators. */
const SCRIPT_ESCAPES: Record<string, string> = { "<": "\\u003c", "\u2028": "\\u2028", "\u2029": "\\u2029" };
const SCRIPT_UNSAFE = /<|\u2028|\u2029/g;
function scriptJson(value: unknown): string {
  return JSON.stringify(value).replace(SCRIPT_UNSAFE, (c) => SCRIPT_ESCAPES[c]!);
}

/** The frame's document: theme tokens, the data block, the page API, then the narrator's view.html. */
export function narratorDocument(html: string, payload: FramePayload, tokens: Readonly<Record<string, string>>): string {
  let css = "";
  for (const k of Object.keys(tokens)) {
    const v = tokens[k]!;
    // The typeof check covers untyped callers.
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
