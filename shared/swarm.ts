import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

/** Largest integer a double carries exactly (2^53-1); past it `+1` no-ops (`2**53 + 1 === 2**53`) and
 * distinct seqs collapse, so no count/seq may exceed it. The installed zod's `.int()` already refuses
 * past it, but that is a library-version detail (zod 3 `.int()` admitted `2**53`); the explicit bound
 * makes "safe integer" hold by construction here, matching `Number.isSafeInteger` in countOf/seqOf. */
const MAX_COUNT = Number.MAX_SAFE_INTEGER;
const pos = () => z.number().int().positive().max(MAX_COUNT).transform((v) => v + 0);
/** A non-negative safe integer with `-0` normalised to `0`, as `countOf` in server/native does:
 * `-0` passes `.int().nonnegative()`, but `JSON.stringify(-0)` is `"0"`, so a stored `-0` would
 * round-trip to a different value (`Object.is` flips) and strict-equality snapshots would fail. */
const count = () => z.number().int().nonnegative().max(MAX_COUNT).transform((v) => v + 0);

/** Non-null, non-array object: the one parse-boundary shape test both sides share. */
export const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * `\s` as a char-code check, shared by the walks that test nearly every char
 * of a post or field and cannot pay a regex call per unit: the exact JS `\s`
 * set over all 65536 code units (pinned against `\s` in tests).
 */
export function isWsCode(c: number): boolean {
  return (
    c === 9 || c === 10 || c === 11 || c === 12 || c === 13 || c === 32 || c === 0xa0 || c === 0x1680 ||
    (c >= 0x2000 && c <= 0x200a) || c === 0x2028 || c === 0x2029 || c === 0x202f || c === 0x205f || c === 0x3000 || c === 0xfeff
  );
}

/** `s[0:end)` without trailing lone high surrogates: a cut between a pair, or right
 *  after a lone high already in the text, leaves a half that must not reach JSON. */
export function dropTrailingHighs(s: string, end: number): string {
  let last = s.charCodeAt(end - 1);
  while (last >= 0xd800 && last <= 0xdbff) {
    end--;
    last = s.charCodeAt(end - 1);
  }
  return end === s.length ? s : s.slice(0, end);
}

const memberState = z.enum(["working", "waiting", "killed"]);

export const member = z.object({
  name: z.string(),
  role: z.string(),
  model: z.string(),
  state: memberState,
  last: z.string(),
  /** Paseo agent to open on press (the parent, for native subagents); null for agy members. */
  agentId: z.string().nullable(),
  /** Provider that runs it: claude, codex, grok, antigravity, ... */
  provider: z.string(),
  /** Started by its provider's own subagent tool rather than as a Paseo or agy member. */
  native: z.boolean(),
  /** Blocked on a person: a pending permission, or a waiting coordinator that asked a question. */
  needsYou: z.boolean(),
  /** A narrator or monitor: a support role left out of member counts and the graph. */
  support: z.boolean(),
  /** System trouble: newest step failed (error, quota) or no progress for STUCK_MS while working. */
  alert: z.enum(["error", "quota", "stuck"]).nullable(),
  /** What a member is doing now, from its newest tool call or thinking heading (agy); "" when unknown. */
  activity: z.string(),
  /** Board posts it can see past its read cursor (agy's last_read_seq); null when not tracked. */
  unread: count().nullable(),
  /** agy channels it sees now ("*" for all, [] main only); null when the board has no channel lines. */
  channels: z.array(z.string()).nullable(),
});

export const post = z.object({
  /** Safe-integer identity (agy seqOf/seen/headOf agree): fractional, negative or >2^53-1 corrupt identity and +1 no-ops. */
  seq: pos(),
  from: z.string(),
  /** Members named in the text; @all is the separate `all` flag. */
  to: z.array(z.string()),
  /** Addressed @all: calls on every member but the sender. */
  all: z.boolean(),
  /** Members an agy "@#channel" mention calls on without naming them. */
  via: z.array(z.string()),
  text: z.string(),
  /** A coordinator's or parent's assignment to a member, as opposed to conversation. */
  brief: z.boolean(),
  /** agy board channel; "" is the main channel, and Paseo swarms have only that. */
  channel: z.string(),
  /** ISO time, or agy's local "YYYY-MM-DD HH:MM:SS". */
  time: z.string(),
});

/** A citation: board post `seq`, or a roster member. */
export const viewRef = z.union([z.object({ seq: pos() }), z.object({ member: z.string() })]);

/** Navigation only, as agy allows: open a member, show a post, open an https URL, or show a file under brain/. */
export const viewAction = z.discriminatedUnion("type", [
  z.object({ type: z.literal("open_conv"), target: z.string(), label: z.string() }),
  z.object({ type: z.literal("board_post"), target: pos(), label: z.string() }),
  z.object({ type: z.literal("url"), target: z.url({ protocol: /^https$/ }), label: z.string() }),
  /** An absolute path that resolved to a regular file under the swarm's brain/ dir when the view was read. */
  z.object({ type: z.literal("file"), target: z.string(), label: z.string() }),
]);

/** agy's narrator view.json, after server-side sanitizing (closed enums, cited items only). */
export const overview = z.object({
  asOfSeq: count(),
  updatedAt: z.string(),
  headline: z.string(),
  goal: z.object({ title: z.string(), line: z.string() }).nullable(),
  runningSummary: z.string(),
  phase: z.object({ label: z.string(), index: count(), total: count() }).nullable(),
  attention: z.array(
    z.object({
      id: z.string(),
      kind: z.enum(["decision", "failure", "review", "stuck", "quota", "error", "fyi"]),
      severity: z.enum(["high", "med", "low"]),
      title: z.string(),
      why: z.string(),
      refs: z.array(viewRef),
      actions: z.array(viewAction),
    }),
  ),
  workstreams: z.array(
    z.object({
      id: z.string(),
      title: z.string(),
      owners: z.array(z.string()),
      state: z.enum(["queued", "active", "blocked", "review", "done", "failed"]),
      note: z.string(),
      refs: z.array(viewRef),
      /** The narrator's short copy for compact lists; null when it wrote none. */
      short: z.object({ title: z.string(), line: z.string() }).nullable(),
      /** From `progress` ({done, total} or a percent), else an "N/M" or "N of M" in the note. */
      progress: z.object({ done: count(), total: pos() }).nullable(),
    }),
  ),
  /** Outcome groups the Overview leads with; `workstreams` lists workstream ids. */
  threads: z.array(z.object({ id: z.string(), title: z.string(), goal: z.string(), now: z.string(), workstreams: z.array(z.string()) })),
  milestones: z.array(z.object({ id: z.string(), text: z.string(), refs: z.array(viewRef) })),
  risks: z.array(z.object({ id: z.string(), text: z.string(), refs: z.array(viewRef) })),
  feedbackAck: z.string(),
  /** The last good parse is shown because the current file is unreadable or too large. */
  stale: z.boolean(),
});

/** agy coordinator's plan.json: the Overview's goal, threads and task names when no narrator writes one. */
export const plan = z.object({
  goal: z.object({ title: z.string(), line: z.string() }).nullable(),
  /** `tasks` lists member names. */
  threads: z.array(z.object({ id: z.string(), title: z.string(), goal: z.string(), tasks: z.array(z.string()) })),
  /** Member name to task name. */
  tasks: z.record(z.string(), z.string()),
});

/** An agy channel change (create, archive, subscribe, unsubscribe): a board system line, not a post. */
export const controlLine = z.object({ seq: pos(), from: z.string(), text: z.string(), time: z.string(), channel: z.string() });

export const swarm = z.object({
  id: z.string(),
  source: z.enum(["antigravity", "paseo"]),
  title: z.string(),
  /** Paseo project and workspace the root runs in, or "Antigravity"; the list groups by it. */
  workspace: z.string(),
  coordinator: z.string(),
  members: z.array(member),
  posts: z.array(post),
  controls: z.array(controlLine),
  /** The narrator's Overview (agy view.json), sanitized; null without a narrator. */
  overview: overview.nullable(),
  /** The coordinator's plan.json (agy), sanitized; null when absent. */
  plan: plan.nullable(),
  /** The narrator's view.html (agy), run only in a sandboxed frame; null when absent or over 64 KB. */
  narratorPage: z.string().nullable(),
  /** Messages typed on the board go to the coordinator: a Paseo agent, or an agy CLI conversation resumed with `agy -r`. */
  canSend: z.boolean(),
});

export const PARTY_SIZE = 3;

export const swarmSummary = swarm
  .pick({ id: true, source: true, title: true, workspace: true, coordinator: true })
  .extend({
    members: count(),
    working: count(),
    needsYou: count(),
    /** Members with an error, quota or stuck alert. */
    alerts: count(),
    posts: count(),
    updated: z.string(),
    providers: z.array(z.string()),
    /** Up to PARTY_SIZE non-coordinator members, working first and retired last, for the list row. */
    party: z.array(member.pick({ name: true, state: true })).max(PARTY_SIZE),
  });

export type Overview = z.infer<typeof overview>;
export type ControlLine = z.infer<typeof controlLine>;
export type Plan = z.infer<typeof plan>;
export type ViewRef = z.infer<typeof viewRef>;
export type ViewAction = z.infer<typeof viewAction>;
export type Member = z.infer<typeof member>;
export type Post = z.infer<typeof post>;
export type Swarm = z.infer<typeof swarm>;
export type SwarmSummary = z.infer<typeof swarmSummary>;

/** Key sets `pick` in server/native reads a timeline row's input/output with, shared so each set
 *  keeps its own last-bad-string slot: one slot shared across sets would re-throw on every
 *  alternation between sets (kind, then description, each on another torn string). */
export const TYPE_KEYS = ["subagent_type", "agent_type", "agentType", "AgentType", "agent", "persona", "name"];
export const BRIEF_KEYS = ["description", "prompt", "Prompt", "task", "Task", "message", "title"];
export const RESULT_KEYS = ["summary", "result", "output", "content", "text", "Summary", "Result"];
/** Input keys that say what an unmapped tool call does (Grok and agy raw calls). */
export const UNKNOWN_INPUT_KEYS = ["description", "command", "file_path", "path", "pattern", "query", "url"];

/** Most urgent first: needs you, then working members, then most recently updated.
 * Three-way compares, not subtraction: counts near 2^53 overflow the difference to
 * ±Infinity, and a NaN count's difference is NaN (falsy, so it silently fell through
 * to the next key). Signs are identical for every finite pair, so ordering is unchanged. */
export function byUrgency(a: SwarmSummary, b: SwarmSummary): number {
  // Inline the three-way compare: this is the list-sort comparator, called O(n log n)
  // times per sort, so no per-call closure is allocated. Equality
  // (including NaN vs NaN, both > and < false) falls through to the next key, as dir did.
  if (a.needsYou > b.needsYou) return -1;
  if (a.needsYou < b.needsYou) return 1;
  if (a.working > b.working) return -1;
  if (a.working < b.working) return 1;
  // Identical stamps compare 0 without a collation; NaN counts fall through
  // here exactly as before (both compares above are false for them).
  // Code-unit order, not localeCompare: `updated` is a post's time stamp
  // (ISO or agy's local spelling, both fixed-width), and the comparator runs
  // O(n log n) per list sort on the server and per client poll. localeCompare
  // disagrees with code-unit order on case/punctuation folds (e.g. "T" vs "t",
  // "+" vs ".500Z" offsets) that cannot occur between two stamps of one
  // spelling family; within one family the two orders agree sign-for-sign.
  // Three-way, not `===` then `<`: an unorderable stamp (NaN, the stamp-lane
  // twin of a NaN count) satisfies neither `<` nor `>` either way, so the
  // ternary-form's -1 fired in both directions and broke comparator
  // antisymmetry (sort order then depends on the engine's compare sequence).
  // Both-false reads 0 here exactly as it fell through above. Signs are
  // identical for every string pair.
  if (a.updated > b.updated) return -1;
  if (a.updated < b.updated) return 1;
  return 0;
}

/** One source per call, so Antigravity's file-backed swarms show before Paseo's timelines are read. */
export const listSwarmsRpc = defineRpc({
  name: "swarm.list",
  input: z.object({ source: swarm.shape.source }),
  output: z.object({ swarms: z.array(swarmSummary) }),
});

/** Live stream of one source's swarm list, pushed only when a swarm changes or crosses a deadline. */
export const watchSwarmsSub = defineSubscription({
  name: "swarm.list.watch",
  input: z.object({ source: swarm.shape.source }),
  event: z.object({ swarms: z.array(swarmSummary) }),
});

/** Your last message to an agy coordinator from the board and its chat reply, which agy keeps off the board. */
export const exchange = z.object({
  text: z.string(),
  /** Epoch milliseconds (Date.now() at write): a fractional/negative/unsafe stamp is not a send time. */
  at: count(),
  reply: z.string().nullable(),
  error: z.string().nullable(),
  working: z.boolean(),
});
export type Exchange = z.infer<typeof exchange>;

export const getSwarmRpc = defineRpc({
  name: "swarm.get",
  input: z.object({ id: z.string() }),
  output: z.object({ swarm: swarm.nullable(), exchange: exchange.nullable() }),
});

/** Live stream of one swarm and its latest agy send exchange, pushed only on change or stuck deadline. */
export const watchSwarmSub = defineSubscription({
  name: "swarm.get.watch",
  input: z.object({ id: z.string() }),
  event: z.object({ swarm: swarm.nullable(), exchange: exchange.nullable() }),
});

export type SwarmEvent = z.infer<typeof watchSwarmSub.event>;

/**
 * The narrator page (up to 64 KB of HTML) rides every watch push, but it changes far rarer than
 * the board does: a busy swarm re-sends the identical page on every push for as long as its
 * screen is open. `dedupeNarratorPage` (server, per subscription) blanks an unchanged page to
 * "" and `restoreNarratorPage` (client) puts the last full page back, so the wire carries it
 * once per change. "" is the unchanged sentinel only: a genuinely empty or absent page travels
 * as null, never "", so the two never alias. Both are pure so tests pin the pair together.
 */
export function dedupeNarratorPage(prevSent: string | null, event: SwarmEvent): { event: SwarmEvent; sent: string | null } {
  const page = event.swarm?.narratorPage || null;
  if (page === null) {
    // Absent already travels as null (keep identity); a genuinely empty server page is "" and
    // must normalize to null so it never aliases the unchanged sentinel.
    const normalized = event.swarm && event.swarm.narratorPage !== null ? { ...event, swarm: { ...event.swarm, narratorPage: null } } : event;
    return { event: normalized, sent: null };
  }
  if (page === prevSent) return { event: { ...event, swarm: { ...event.swarm!, narratorPage: "" } }, sent: page };
  return { event, sent: page };
}

/**
 * Client half of the pair: a "" page means "unchanged since the last full page in `prev`".
 *
 * A full page already in `prev` can itself be stale: hover-prefetch and watch replies race,
 * and a `swarm.get` snapshot taken before the narrator published a new page can resolve
 * after the watch delivered that page (the caller cancels the fetch at watch time, but a
 * reply already in flight still lands). Accepting it would strand the client: the next
 * watch repeat carries "" for the newer page, and this restore would resurrect the stale
 * one forever. The overview stamp (updatedAt, then asOfSeq) is the narrator's own version
 * for the page in the same snapshot, so a full page provably older than `prev`'s loses;
 * equal or unstamped pages keep the incoming value, as before.
 */
export function restoreNarratorPage(prev: SwarmEvent | undefined, event: SwarmEvent): SwarmEvent {
  const swarm = event.swarm;
  if (swarm && swarm.narratorPage !== "") {
    const page = swarm.narratorPage;
    const keptSwarm = prev?.swarm ?? null;
    const kept = keptSwarm?.narratorPage ?? null;
    // Even a verbatim kept page must not ride an older snapshot's posts.
    if (page && kept && isOlderPage(swarm, keptSwarm)) {
      // Keep prev's posts with its page: the kept page was delivered at
      // prev's head, and writing it onto the older snapshot's posts would
      // re-stamp it with the older head, letting a later snapshot between
      // the two heads overwrite it. Prev's exchange travels with it for the
      // same reason: the stale snapshot was read before the live send it
      // predates (null or still-working), and accepting its exchange would
      // wipe the delivered reply — the send log only moves forward, so only
      // an exchange that supersedes prev's may replace it.
      const keptExchange = prev?.exchange ?? null;
      return {
        ...event,
        exchange: isNewerExchange(event.exchange, keptExchange) ? event.exchange : keptExchange,
        swarm: { ...swarm, posts: keptSwarm!.posts, narratorPage: kept },
      };
    }
    return event;
  }
  if (event.swarm?.narratorPage !== "") return event;
  const page = prev?.swarm?.narratorPage;
  if (!page) return { ...event, swarm: { ...event.swarm, narratorPage: null } };
  return { ...event, swarm: { ...event.swarm, narratorPage: page } };
}

/**
 * True only when `incoming` provably predates `prev`. The overview stamp
 * (updatedAt, then asOfSeq) decides when both carry one and they differ.
 * A snapshot can carry a page with no overview (view.html present, view.json
 * absent/unreadable), so a missing stamp falls back to the board heads,
 * which never move backwards for one swarm: a page snapshot taken at a
 * strictly earlier head predates the kept one. The refused result keeps
 * prev's posts (see restoreNarratorPage) so the kept page stays stamped
 * with the head it was delivered at. Only a strict fall-behind refuses;
 * equal heads (page republished alone, or an unstamped repeat) keep the
 * incoming value, as before.
 */
/**
 * Board head of one snapshot: the max valid seq over the posts (0 when none).
 * The typeof gate keeps non-numbers out before `>` could coerce them (or
 * throw on BigInt). No tail shortcut: a last element above its predecessor
 * does not prove it is the max — [50, 10, 30] ascends at the tail yet heads
 * at 50 — so trusting it refused fresh pages and landed stale ones.
 */
function boardHeadOf(posts: readonly { seq?: number }[] | null | undefined): number {
  if (!posts || posts.length === 0) return 0;
  let head = 0;
  for (const post of posts) {
    const s = post.seq;
    if (typeof s === "number" && s > head && Number.isSafeInteger(s)) head = s;
  }
  return head;
}

function isOlderPage(incoming: Swarm, prevSwarm: Swarm | null): boolean {
  if (!prevSwarm) return false;
  // The same posts array on both sides heads at the same max by definition,
  // so both full scans would only re-prove equality and fall through to the
  // stamp lane below exactly as the equal-head path does. Skipping them is
  // byte-identical; a different array still takes both scans (no tail or
  // prefix shortcut: [50, 10, 30] heads at 50, as boardHeadOf pins).
  if (incoming.posts !== prevSwarm.posts) {
    const incomingHead = boardHeadOf(incoming.posts);
    const prevHead = boardHeadOf(prevSwarm.posts);
  // The board head is ground truth: heads never move backwards for one swarm,
  // so an incoming snapshot read at a strictly earlier head predates the kept
  // page whatever its overview stamp claims. The stamp is narrator-written
  // (updated_at is the narrator's own clock string, asOfSeq its declared board
  // position, clamped to the read's head): a stale snapshot can carry a NEWER
  // stamp than the fresh page — same-second republication with a lagging
  // asOfSeq, a skewed narrator clock, or a clamp tie at a shared head — and
  // deciding on the stamp first accepted it, then strand the client: the
  // refused branch never ran, so the stale page was stamped with the older
  // head and every later "" repeat restored it over the fresh page. The head
  // check therefore runs before the stamp and decides alone: only an equal
  // head (page republished alone, or an unstamped repeat) falls through to
  // the stamp, which orders two same-head snapshots.
    if (incomingHead !== prevHead) return incomingHead < prevHead;
  }
  const incomingOverview = incoming.overview;
  const prevOverview = prevSwarm.overview;
  if (incomingOverview && prevOverview) {
    // Both stamp lanes are gated on usable values, as isNewerExchange gates
    // `at` and boardHeadOf gates seq: through the schema updatedAt is always
    // a string and asOfSeq a `count()` (safe non-negative int), but an
    // unparsed value must not decide by coercion. Ungated, `"3" < 5` and
    // `null < 5` refused a fresh page (relational coercion), `2**53` was
    // compared as if exact past the safe range, and a non-string updatedAt
    // that merely differed short-circuited to `undefined < str` = false —
    // landing a provably older snapshot whose asOfSeq lane would have
    // refused it. A lane whose either side is unusable is skipped (the
    // corrupt-head precedent above: land the incoming value), never raced.
    if (
      typeof incomingOverview.updatedAt === "string" &&
      typeof prevOverview.updatedAt === "string" &&
      incomingOverview.updatedAt !== prevOverview.updatedAt
    )
      return incomingOverview.updatedAt < prevOverview.updatedAt;
    const incomingSeq = incomingOverview.asOfSeq;
    const prevSeq = prevOverview.asOfSeq;
    if (
      typeof incomingSeq === "number" &&
      typeof prevSeq === "number" &&
      Number.isSafeInteger(incomingSeq) &&
      Number.isSafeInteger(prevSeq) &&
      incomingSeq !== prevSeq
    )
      return incomingSeq < prevSeq;
  }
  return false;
}

/**
 * True only when `incoming` supersedes `kept`: a newer send (`at` strictly
 * greater) is a different exchange by construction, and a same-send settle
 * (equal `at`, `working` clearing) is the reply landing. The send log only
 * moves forward, so anything else — null, an older send, a still-working
 * read of the same send — predates the kept exchange. `at` is the wire's
 * `count()`: a safe non-negative integer whenever it arrived through the
 * schema, but the typeof/safe-integer gate keeps an unparsed value from
 * coercing into a verdict.
 */
function isNewerExchange(incoming: Exchange | null, kept: Exchange | null): boolean {
  if (!incoming) return false;
  if (!kept) return true;
  const at = incoming.at;
  const keptAt = kept.at;
  if (typeof at !== "number" || typeof keptAt !== "number" || !Number.isSafeInteger(at) || !Number.isSafeInteger(keptAt)) return false;
  if (at !== keptAt) return at > keptAt;
  return kept.working && !incoming.working;
}

export const exportGifRpc = defineRpc({
  name: "swarm.export-gif",
  input: z.object({ id: z.string() }),
  output: z.object({ path: z.string() }),
});

export const sendRpc = defineRpc({
  name: "swarm.send",
  input: z.object({ id: z.string(), text: z.string().trim().min(1).max(20_000) }),
  output: z.object({ ok: z.literal(true) }),
});

/** The files a swarm is read from, for the Raw tab; Paseo swarms return the parsed swarm as JSON. */
export const rawRpc = defineRpc({
  name: "swarm.raw",
  input: z.object({ id: z.string() }),
  output: z.object({ files: z.array(z.object({ name: z.string(), text: z.string(), truncated: z.boolean() })) }),
});

export const sheet = z.object({
  /** data: URI of the PNG. */
  uri: z.string(),
  rows: pos(),
  cols: pos(),
  /** Size of one frame in image pixels. */
  frameW: pos(),
  frameH: pos(),
});
export type Sheet = z.infer<typeof sheet>;

/** Art from assets/art/, keyed by file name without extension. */
export const assetsRpc = defineRpc({
  name: "swarm.assets",
  // Sheets to send; omitted means all. Naming drawn sheets keeps others off the wire.
  // Camp/inn travel separately.
  input: z.object({ sheets: z.array(z.string()).max(64).optional() }),
  output: z.object({ images: z.record(z.string(), sheet) }),
});

/** The sheets named in `sheets` that exist in `art`; all of `art` when none are named. Unknown names are dropped. */
export function pickSheets<T>(art: Readonly<Record<string, T>>, sheets: readonly string[] | undefined): Record<string, T> {
  if (!sheets?.length) return { ...art };
  const out: Record<string, T> = {};
  const seen = new Set<string>();
  for (const name of sheets) {
    // Duplicate names re-assign the identical value (or re-define an own "__proto__"): skip repeats.
    if (seen.has(name)) continue;
    seen.add(name);
    // Own keys only: a named "toString"/"constructor"/"__proto__" sheet must not
    // pick up Object.prototype members. An own "__proto__" sheet is defined, not
    // assigned: assignment runs the Object.prototype setter, dropping the sheet
    // and rewriting out's prototype (spread in the all branch defines it own).
    if (Object.hasOwn(art, name)) {
      if (name === "__proto__") Object.defineProperty(out, name, { value: art[name]!, enumerable: true, writable: true, configurable: true });
      else out[name] = art[name]!;
    }
  }
  return out;
}

/**
 * The two full-scene backdrops (camp, inn): about a sixth of the art data-URI bytes (camp
 * 59,902 chars, inn 56,518; their ~120 KB source PNGs are halved at embed time, see
 * scripts/embed-art.ts), drawn only by the Graph tab and the empty list.
 * `beds` names the backdrops drawn; omitted or empty means both (a client that names none).
 * Sending both to a screen that draws one wastes ~57 KB of base64 on the wire, so callers
 * name the one they draw.
 */
export const bedsRpc = defineRpc({
  name: "swarm.beds",
  input: z.object({ beds: z.array(z.string()).max(2).optional() }),
  output: z.object({ images: z.record(z.string(), sheet) }),
});

/** A file a view.json `file` action names, read only when that action is in the current view. */
export const fileRpc = defineRpc({
  name: "swarm.file",
  input: z.object({ id: z.string(), path: z.string() }),
  output: z.object({ name: z.string(), text: z.string(), truncated: z.boolean() }),
});

/** Moves the viewer's read cursor for a swarm to `seq` and returns where it was (null on first view). */
export const seenRpc = defineRpc({
  name: "swarm.seen",
  input: z.object({ id: z.string(), seq: count() }),
  output: z.object({ previous: count().nullable() }),
});

const REQUEST_FAILED_RE = /Request failed: (.*?)(?: requestType=\S+)?(?: code=\S+)?$/s;

/** The handler's own message out of a failed plugin RPC, without the daemon's wrapper text. */
export function errorText(e: unknown): string {
  const s = e instanceof Error ? e.message : String(e);
  return REQUEST_FAILED_RE.exec(s)?.[1] ?? s;
}
