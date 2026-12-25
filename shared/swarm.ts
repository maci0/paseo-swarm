import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";
import { seriesHead } from "./narrator";

/** Past 2^53-1 distinct seqs collapse and `+ 1` does nothing. Stated here because not every zod version's `.int()` refuses larger values. */
const MAX_COUNT = Number.MAX_SAFE_INTEGER;
const pos = () => z.number().int().positive().max(MAX_COUNT).transform((v) => v + 0);
/** A non-negative safe integer. `-0` becomes `0`: JSON would change it and break equality with the stored value. */
const count = () => z.number().int().nonnegative().max(MAX_COUNT).transform((v) => v + 0);

/** Non-null, non-array object: the one parse-boundary shape test both sides share. */
export const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** `\s` as a char-code check, for walks that test nearly every char of a post or field. */
export function isWsCode(c: number): boolean {
  return (
    c === 9 || c === 10 || c === 11 || c === 12 || c === 13 || c === 32 || c === 0xa0 || c === 0x1680 ||
    (c >= 0x2000 && c <= 0x200a) || c === 0x2028 || c === 0x2029 || c === 0x202f || c === 0x205f || c === 0x3000 || c === 0xfeff
  );
}

/** `s[0:end)` without trailing lone high surrogates, which must not reach JSON. */
export function dropTrailingHighs(s: string, end: number): string {
  let last = s.charCodeAt(end - 1);
  while (last >= 0xd800 && last <= 0xdbff) {
    end--;
    last = s.charCodeAt(end - 1);
  }
  return end === s.length ? s : s.slice(0, end);
}

const DATE_HEAD = /^(\d{4})-(\d\d)-(\d\d)/;
const WS_RUN = /\s+/;

/**
 * Epoch ms of an agy stamp (local "YYYY-MM-DD HH:MM:SS") or a Paseo one (ISO); NaN when it is neither.
 * Only the "T" form of a local stamp is standard Date.parse input. Date.parse also rolls a day that
 * does not exist over ("2023-02-29" to Mar 1), so those are refused here.
 */
export function parseTime(t: string): number {
  const s = t.trim();
  const d = DATE_HEAD.exec(s);
  if (d) {
    const [year, month, day] = [Number(d[1]), Number(d[2]), Number(d[3])];
    const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    const days = month === 2 ? (leap ? 29 : 28) : [4, 6, 9, 11].includes(month) ? 30 : 31;
    if (month < 1 || month > 12 || day < 1 || day > days) return NaN;
  }
  return Date.parse(s.includes("T") ? s : s.replace(WS_RUN, "T"));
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
  /** What a waiting agy coordinator asked in its last chat reply, which is not on the board. Set only with needsYou. */
  question: z.string().optional(),
  /** A narrator or monitor: a support role left out of member counts and the graph. */
  support: z.boolean(),
  /** System trouble: newest step failed (error, quota) or no progress for STUCK_MS while working. */
  alert: z.enum(["error", "quota", "stuck"]).nullable(),
  /** Set when a killed member's newest transcript step failed: its task counts as stopped. Killed members carry no alert. */
  stepFailed: z.boolean().optional(),
  /** What a member is doing now, from its newest tool call or thinking heading (agy); "" when unknown. */
  activity: z.string(),
  /** Board posts it can see past its read cursor (agy's last_read_seq); null when not tracked. */
  unread: count().nullable(),
  /** agy channels it sees now ("*" for all, [] main only); null when the board has no channel lines. */
  channels: z.array(z.string()).nullable(),
});

export const post = z.object({
  /** Identity of the post on its board. */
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
  /** The board post the acknowledgement covers feedback up to; 0 or absent (replies kept by older versions) when unknown. */
  feedbackAckSeq: count().optional(),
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
    /** Board lines, channel control lines included, as the Board tab counts them. */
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

/** Key sets `pick` in server/native reads a timeline row's input or output with. `pick` caches per set, so share these arrays. */
export const TYPE_KEYS = ["subagent_type", "agent_type", "agentType", "AgentType", "agent", "persona", "name"];
export const BRIEF_KEYS = ["description", "prompt", "Prompt", "task", "Task", "message", "title"];
export const RESULT_KEYS = ["summary", "result", "output", "content", "text", "Summary", "Result"];
/** Input keys that say what an unmapped tool call does (Grok and agy raw calls). */
export const UNKNOWN_INPUT_KEYS = ["description", "command", "file_path", "path", "pattern", "query", "url"];

/** Most urgent first: needs you, then working members, then most recently updated. Compared, not subtracted: a NaN
 *  count falls through to the next key. */
export function byUrgency(a: SwarmSummary, b: SwarmSummary): number {
  if (a.needsYou > b.needsYou) return -1;
  if (a.needsYou < b.needsYou) return 1;
  if (a.working > b.working) return -1;
  if (a.working < b.working) return 1;
  let x: string | number = a.updated;
  let y: string | number = b.updated;
  // agy stamps are local "YYYY-MM-DD HH:MM:SS" and Paseo's ISO: only instants order one against the other.
  if ((x[10] === " " && y[10] === "T") || (x[10] === "T" && y[10] === " ")) {
    x = parseTime(x);
    y = parseTime(y);
  }
  if (x > y) return -1;
  if (x < y) return 1;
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
  /** Epoch milliseconds at send. */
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
 * The narrator page (up to 64 KB of HTML) rides every watch push but rarely changes.
 * `dedupeNarratorPage` (server, per subscription) blanks an unchanged page to "" and
 * `restoreNarratorPage` (client) puts the last full page back. "" only ever means unchanged:
 * an empty or absent page travels as null.
 */
export function dedupeNarratorPage(prevSent: string | null, event: SwarmEvent): { event: SwarmEvent; sent: string | null } {
  const page = event.swarm?.narratorPage || null;
  if (page === null) {
    const normalized = event.swarm && event.swarm.narratorPage !== null ? { ...event, swarm: { ...event.swarm, narratorPage: null } } : event;
    return { event: normalized, sent: null };
  }
  if (page === prevSent) return { event: { ...event, swarm: { ...event.swarm!, narratorPage: "" } }, sent: page };
  return { event, sent: page };
}

/**
 * Client half of the pair: a "" page means "unchanged since the last full page in `prev`".
 *
 * A full page from a snapshot older than `prev`'s loses. Accepting it would strand the client,
 * since later "" repeats refer to the newer page.
 */
export function restoreNarratorPage(prev: SwarmEvent | undefined, event: SwarmEvent): SwarmEvent {
  const swarm = event.swarm;
  if (swarm && swarm.narratorPage !== "") {
    const page = swarm.narratorPage;
    const keptSwarm = prev?.swarm ?? null;
    const kept = keptSwarm?.narratorPage ?? null;
    if (page && kept && isOlderPage(swarm, keptSwarm)) {
      // The kept page stays with the posts it was delivered with, so the next comparison sees its real head,
      // and with the exchange the older snapshot predates.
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

/** True only when `incoming` provably predates `prevSwarm`; ties and unusable stamps read false. */
function isOlderPage(incoming: Swarm, prevSwarm: Swarm | null): boolean {
  if (!prevSwarm) return false;
  if (incoming.posts !== prevSwarm.posts) {
    const incomingHead = seriesHead(incoming.posts);
    const prevHead = seriesHead(prevSwarm.posts);
    // The head decides first: it never moves backwards for one swarm, while the stamp is the narrator's own
    // clock and can be newer on an older snapshot.
    if (incomingHead !== prevHead) return incomingHead < prevHead;
  }
  const incomingOverview = incoming.overview;
  const prevOverview = prevSwarm.overview;
  if (incomingOverview && prevOverview) {
    // Equal heads: the narrator's stamp decides, then asOfSeq. A value of the wrong type is skipped, not coerced.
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
 * True only when `incoming` supersedes `kept`: a later send, or the same send no longer working.
 * The send log only moves forward, so anything else is older. Invalid stamps never supersede.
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

/** The sheets named in `sheets` that exist in `art`; all of `art` when `sheets` is absent or empty. Unknown names are dropped. */
export function pickSheets<T>(art: Readonly<Record<string, T>>, sheets: readonly string[] | undefined): Record<string, T> {
  if (!sheets?.length) return { ...art };
  const out: Record<string, T> = {};
  const seen = new Set<string>();
  for (const name of sheets) {
    if (seen.has(name)) continue;
    seen.add(name);
    // Assigning "__proto__" would run the Object.prototype setter, so it is defined instead.
    if (Object.hasOwn(art, name)) {
      if (name === "__proto__") Object.defineProperty(out, name, { value: art[name]!, enumerable: true, writable: true, configurable: true });
      else out[name] = art[name]!;
    }
  }
  return out;
}

/**
 * The two full-scene backdrops (camp, inn), drawn only by the Graph tab and the empty list, about
 * 57 KB of base64 each. `beds` names the ones to send; omitted or empty means both.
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
