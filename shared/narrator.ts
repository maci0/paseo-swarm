// The narrator's own Overview page (agy view.html). It runs in Paseo's sandboxed HtmlFrame with
// the page API agy's narrators write against: `window.narrator` with `data` (the checked
// view.json, in view.json's field names), `meta` ({head, narrator, members}), `onData(fn)` and
// `navigate({type, target})`. The page is untrusted: every NAVIGATE it posts is re-checked
// against the swarm before anything opens.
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

type Attention = NonNullable<Swarm["overview"]>["attention"][number];
/** The order agy hands a page attention items in: by kind, then severity (the Summary ranks by severity alone). */
const PAGE_KIND_RANK: Record<Attention["kind"], number> = { decision: 0, failure: 1, review: 2, stuck: 3, quota: 4, error: 5, fyi: 6 };
const PAGE_SEVERITY_RANK: Record<Attention["severity"], number> = { high: 0, med: 1, low: 2 };
/** agy's member status names, from ours. */
function statusOf(m: Swarm["members"][number]): string {
  if (m.state === "killed") return "killed";
  return m.needsYou ? "needs_you" : m.state;
}

const NARRATOR_RE = /narrator/i;

/** Largest `seq` that is still an exact, valid board position: integer, positive, safe. */
const validSeq = (v: unknown): number | null =>
  typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : null;

/**
 * A count safe to hand to JSON, which cannot represent Infinity or NaN (they become null).
 * Must also be a safe integer: a finite 1e21 passes Number.isFinite but JSON consumers read
 * it back as a double that no longer names an exact board position, so unsafe counts read as 0
 * (the floor keeps fractional counts from upstream sanitizers truncating silently past 2^53).
 */
const countOf = (v: number): number => (Number.isFinite(v) && v > 0 && Math.floor(v) <= Number.MAX_SAFE_INTEGER ? Math.floor(v) : 0);

/** Largest valid seq in one board series, or 0. Both producers append in ascending seq
 *  order (agy bumps a non-increasing seq to prev+1; paseo numbers posts by index), so the
 *  tail's valid seq is the largest and the old full scan was O(board) per payload. Only an
 *  invalid tail — which the producers never emit, but a hand-built Swarm may carry — falls
 *  back to scanning for the largest valid seq. */
const seriesHead = (xs: readonly { seq: number }[]): number => {
  const tail = xs[xs.length - 1];
  const tailSeq = tail ? validSeq(tail.seq) : null;
  if (tail && tailSeq === null) {
    let head = 0;
    for (const x of xs) head = Math.max(head, validSeq(x.seq) ?? 0);
    return head;
  }
  return tailSeq ?? 0;
};

/** Board head: the largest valid post or control seq, 0 when neither series has one. */
const headOf = (s: Swarm): number => Math.max(seriesHead(s.posts), seriesHead(s.controls));

export function framePayload(s: Swarm): FramePayload | null {
  const v = s.overview;
  if (!v) return null;
  // Copy every mutable container: the payload crosses to the page (and may be retained
  // there) while `s` is rebuilt for the next update, so sharing refs/actions/owners/phase
  // would let page-side mutation corrupt the swarm the host re-checks NAVIGATE against.
  const base = (id: string, refs: readonly ViewRef[], actions: readonly ViewAction[] = []) => ({
    id,
    // Copy each ref/action (one level) so page-side mutation cannot corrupt the swarm's.
    // A `seq` ref/action target is the only numeric field: keep only an exact one, else drop it.
    refs: refs.flatMap(
      (r): ViewRef[] => ("seq" in r ? (validSeq(r.seq) ? [{ seq: r.seq }] : []) : [{ ...r }]),
    ),
    uncited: false,
    actions: actions.flatMap(
      (a): ViewAction[] => (a.type === "board_post" ? (validSeq(a.target) ? [{ ...a }] : []) : [{ ...a }]),
    ),
  });
  const narrator = s.members.find((m) => m.support && (NARRATOR_RE.test(m.role) || NARRATOR_RE.test(m.name)))?.name ?? "";
  return {
    view: {
      version: 1,
      as_of_seq: countOf(v.asOfSeq),
      updated_at: v.updatedAt,
      headline: v.headline,
      phase: v.phase ? { label: v.phase.label, index: countOf(v.phase.index), total: countOf(v.phase.total) } : null,
      attention: v.attention
        .map((a, i) => ({ a, rank: PAGE_KIND_RANK[a.kind] * 3 + PAGE_SEVERITY_RANK[a.severity], i }))
        .sort((x, y) => x.rank - y.rank || x.i - y.i)
        .map(({ a }) => ({ ...base(a.id, a.refs, a.actions), kind: a.kind, severity: a.severity, title: a.title, why: a.why })),
      workstreams: v.workstreams.map((w) => ({ ...base(w.id, w.refs), title: w.title, owners: [...w.owners], state: w.state, note: w.note })),
      milestones: v.milestones.map((m) => ({ ...base(m.id, m.refs), text: m.text })),
      risks: v.risks.map((r) => ({ ...base(r.id, r.refs), text: r.text })),
      feedback_ack: v.feedbackAck ? { through_seq: 0, text: v.feedbackAck } : null,
    },
    meta: {
      head: headOf(s),
      narrator,
      members: s.members.filter((m) => !m.support).map((m) => ({ name: m.name, role: m.role, status: statusOf(m) })),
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
  if (type === "open_conv" && typeof target === "string" && s.members.some((m) => m.name === target)) {
    return { type, target, label: `Open ${target}` };
  }
  if (type === "board_post") {
    // A string target must be plain decimal digits: Number() would also accept "0x2",
    // " 2\n", "2e0" and, above 2^53, silently round "9007199254740993" to ...992.
    const seq =
      typeof target === "number"
        ? validSeq(target)
        : typeof target === "string" && /^[1-9][0-9]*$/.test(target)
          ? validSeq(Number(target))
          : null;
    // headOf scans every post/control; only a valid board_post target needs it.
    return seq !== null && seq <= headOf(s) ? { type, target: seq, label: `#${seq}` } : null;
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
    const listed = s.overview?.attention.some((a) => a.actions.some((x) => x.type === "file" && x.target === target));
    return listed ? { type, target, label: target.split("/").pop() || target } : null;
  }
  return null;
}

/** agy's card id pattern for feedback targets. */
const FEEDBACK_ID = /^[a-z0-9-]{1,40}$/;

/** The view item a page's FEEDBACK_INTENT names, if the current view has it. Null otherwise. */
export function feedbackTarget(raw: unknown, s: Swarm): string | null {
  const v = s.overview;
  if (typeof raw !== "string" || !FEEDBACK_ID.test(raw) || !v) return null;
  for (const items of [v.attention, v.workstreams, v.milestones, v.risks]) {
    for (const i of items) if (i.id === raw) return raw;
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
  const fail = (e) => { if (failed) return; failed = true; send({ type: "ERROR", message: String(e && (e.message || e) || "error").slice(0, 500) }); };
  // Each dispatch captures one (data, meta) generation and iterates a snapshot of subs:
  // a subscriber that synchronously re-enters via a nested DATA_UPDATE (or subscribes
  // mid-dispatch) must not change what the remaining subscribers of this generation see,
  // nor receive this generation twice. Updates are queued and drained in order: a queue,
  // not a single slot, so two nested updates during one dispatch both land (the slot
  // would silently drop the first).
  const pending = [], dispatching = { on: false };
  const run = (fn, d, m) => { try { fn(d, m); } catch (e) { fail(e); } };
  const drain = () => {
    if (dispatching.on) return;
    dispatching.on = true;
    try {
      while (pending.length) {
        const cur = pending.shift(); data = cur.view; meta = cur.meta;
        for (const fn of [...subs]) run(fn, cur.view, cur.meta);
      }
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
      for (const [k, v] of Object.entries(m.tokens || {})) if (/^--[a-z0-9-]{1,40}$/.test(k) && typeof v === "string") document.documentElement.style.setProperty(k, v);
    }
  });
  window.addEventListener("error", (e) => fail(e.error || e.message));
  window.addEventListener("unhandledrejection", (e) => fail(e.reason));
  send({ type: "READY" });
})();`;

/** JSON safe inside a <script> block: no "</script", no line separators. */
function scriptJson(value: unknown): string {
  return JSON.stringify(value).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
}

/** The frame's document: theme tokens, the data block, the page API, then the narrator's view.html. */
export function narratorDocument(html: string, payload: FramePayload, tokens: Readonly<Record<string, string>>): string {
  const css = Object.entries(tokens)
    .filter(([k, v]) => TOKEN_NAME.test(k) && v.length <= TOKEN_VALUE_MAX && !UNSAFE_VALUE.test(v))
    .map(([k, v]) => `${k}:${v}`)
    .join(";");
  return (
    `<style>:root{${css}}html,body{margin:0;background:var(--background);color:var(--foreground);font-family:system-ui,sans-serif}</style>` +
    `<script type="application/json" id="narrator-data">${scriptJson(payload)}</script>` +
    `<script>${SHIM}</script>\n${html}`
  );
}
