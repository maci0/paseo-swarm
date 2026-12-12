// Paseo swarms: a root agent plus its Paseo subagents (any provider) and the native subagents
// each of them started. Prompts an agent receives become posts from its parent ("you" for the
// root); each turn's last reply becomes a post back to the parent.
import type { Member, Post, Swarm } from "../shared/swarm";
import { isRecord } from "../shared/swarm";
import { STUCK_MS } from "./agy";
import { QUOTA_ERROR, type TimelineEntryLike, activityOf, nativeSubagents } from "./native";
import { DEADLINE_PAD_MS, saneNow } from "./timers";

/** Paseo's own label for the parent link (protocol agent-labels PARENT_AGENT_ID_LABEL). */
export const PARENT_LABEL = "paseo.parent-agent-id";
const HUMAN = "you";
/** Shared empty `via` for every Paseo post (Paseo has no channel mentions): one frozen
 *  array instead of a fresh [] per post on a 98k-post rebuild. Frozen so no reader can
 *  mutate one post's via into every other post's; readers only iterate it. The cast
 *  admits it to Post's mutable string[] (readers iterate; a mutating push would throw
 *  on the frozen array instead of silently corrupting every Paseo post). */
const EMPTY_VIA: string[] = Object.freeze([]) as unknown as string[];

/** Frozen one-element `to` array for a native start post: the [name] literal was
 *  a fresh allocation per native post, and a native end post shares `toMe` with
 *  every other post to its agent instead. Frozen like EMPTY_VIA: no reader
 *  mutates `to` (a push would throw instead of corrupting every post to that
 *  target). The cast admits it to Post's mutable string[]. */
const frozenTo = (name: string): string[] => Object.freeze([name]) as unknown as string[];

/** Shared empty timeline for agents with no entry: the `?? []` literal was a fresh
 *  array per agent per rebuild over the same empty array. */
const EMPTY_ENTRIES: readonly TimelineEntryLike[] = Object.freeze([]) as unknown as readonly TimelineEntryLike[];

export interface AgentLike {
  readonly id: string;
  readonly provider: string;
  readonly model: string | null;
  readonly title: string | null;
  readonly status: string;
  readonly labels: Readonly<Record<string, string>>;
  readonly archivedAt?: string | null | undefined;
  readonly attentionReason?: string | null | undefined;
  readonly lastError?: string | undefined;
  readonly updatedAt?: string | undefined;
  /** Project and workspace label, from the agent list entry. */
  readonly workspace?: string | undefined;
}

/** First 6 code units of the id, dropping a trailing lone high surrogate: an astral
 *  char straddling the cut (id "abcde😀…") would otherwise leave half a pair in the
 *  member name — the join key persisted to JSON, where the lone half renders as a
 *  replacement or fails a strict parser. ASCII ids (every real provider) are untouched. */
const idHead6 = (id: string): string => {
  let end = Math.min(6, id.length);
  while (end > 0) {
    const unit = id.charCodeAt(end - 1);
    if (unit < 0xd800 || unit >= 0xdc00) break;
    end--;
  }
  // A lone low surrogate at the cut (id "abcde\uDC00…" from a malformed provider escape)
  // is the other half-pair the high-surrogate walk above cannot see: drop it too, unless
  // the unit before it is a high surrogate, in which case both halves are inside the cut.
  while (end > 0) {
    const unit = id.charCodeAt(end - 1);
    if (unit < 0xdc00 || unit > 0xdfff) break;
    const prev = end > 1 ? id.charCodeAt(end - 2) : -1;
    if (prev >= 0xd800 && prev <= 0xdbff) break;
    end--;
  }
  return id.slice(0, end);
};
export const handleOf = (a: AgentLike) => `${a.provider}-${idHead6(a.id)}`;
/** Trimmed parent label or null. `parentOf` runs per agent per rebuild and per watch
 *  update, and real labels arrive already trimmed: when both end code units lie in
 *  (0x20, 0xa0) neither is a JS trim char (the trim set there is only 0x09-0x0d, 0x20,
 *  0xa0), so `trim()` is the identity and the string returns verbatim, saving its scan
 *  and copy. Every other spelling — padded, blank, NBSP/BOM/em-space edges, empty,
 *  missing — falls through to the same `trim() || null` verdict as before. No speed
 *  figure is claimed (none was recorded beside an interleaved base); what is pinned is
 *  byte-equal verdicts (tests/sources.test.ts parentOf cases). */
export const parentOf = (a: AgentLike): string | null => {
  const v = a.labels[PARENT_LABEL];
  if (!v) return null;
  const first = v.charCodeAt(0);
  if (first > 0x20 && first < 0xa0) {
    const last = v.charCodeAt(v.length - 1);
    if (last > 0x20 && last < 0xa0) return v;
  }
  return v.trim() || null;
};

/** Hoisted out of the per-entry loop in buildPaseoSwarm; non-global, so sharing is stateless. */
const NON_WS = /\S/;
/** Global, used only via String.replace (which resets lastIndex first); sharing safe on that. */
const UNSAFE_NAME_CHARS = /[^\w-]/g;
/** Non-global (no lastIndex state), so hoisting the per-entry literal is stateless like NON_WS.
 *  The per-entry gate spells out native.ts `isSubagentTool`'s name side; identical pattern and
 *  identical fast path: lowercase exact hits return without the regex, and the regex runs only
 *  for names whose first char folds (|32) to 's'/'i' — the regex decides; the fold gate only
 *  skips it when no anchored alternative can match (odd-cased spellings still take the full
 *  test). The existing casing/lookalike gate test pins equivalence with nativeSubagents. */
const SPAWN_TOOL = /^(spawn_subagent|invoke_subagent|spawn_agent)$/i;
// Empty name: charCodeAt(0) is NaN, whose |32 fold (NaN -> 0, then 0|32 = 32) fails
// every lane below and reads as "not a spawn tool"; make the empty case explicit
// instead of depending on NaN conversion semantics (the keys.ts typing() precedent).
const isSpawnTool = (name: string) => {
  // One first-unit read: the fold below read charCodeAt(0) twice per entry
  // reaching this gate (per tool_call row in buildPaseoSwarm). Same fold,
  // same regex gate; pinned by the spawn-gate tests in tests/agysend.test.ts.
  // Length gate first (verbatim): the three exact spellings are 11/14/15 units,
  // so any other length can match only through the regex's case-insensitive
  // arm — same lengths, same regex. (Length is read before any char, and a
  // 0-length name fails every lane in both forms.)
  const len = name.length;
  if (len === 11) { if (name === "spawn_agent") return true; }
  else if (len === 14) { if (name === "spawn_subagent") return true; }
  else if (len === 15) { if (name === "invoke_subagent") return true; }
  else return false;
  const c = name.charCodeAt(0) | 32;
  return (c === 115 || c === 105) && SPAWN_TOOL.test(name);
};

/**
 * A non-finite, negative, or absurd threshold (bad plugin option) would silently disable stuck
 * detection (`age > NaN` is always false, `1e308` never crosses), flag every running agent at
 * once, or overflow `updated + stuckMs + DEADLINE_PAD_MS` past 2^53 into a nonsense deadline — a
 * threshold of exactly `Number.MAX_SAFE_INTEGER` passed the old bound yet produced the unsafe
 * deadline `9008996158741042` for a 2026 `updatedAt`. Date.parse spans ±8.64e15 ms, so cap the
 * threshold where `updated + stuckMs + DEADLINE_PAD_MS` stays a safe integer for every datable
 * `updated` (still ~11,600 years); the default threshold is the fallback beyond that, matching
 * `spanMs` in timers.ts and the `= STUCK_MS` defaults at call sites.
 */
const MAX_SANE_STUCK_MS = Number.MAX_SAFE_INTEGER - 8_640_000_000_000_000 - DEADLINE_PAD_MS;
// Safe-integer, as in timers.ts `spanMs`: a fractional threshold (0.5 ms) flagged a just-touched
// agent stuck and made `nextPaseoStuckAt` return a fractional epoch-ms deadline. `+ 0` normalises
// a `-0` threshold to `0`, as `saneNow`/`spanMs` do, so no deadline arithmetic sees a signed zero.
const warnedStuckMsKinds = new Set<string>();
// A refused threshold names itself once (like saneNow in timers.ts): falling
// back silently made a bad plugin option read as a stuck verdict against
// STUCK_MS, with nothing saying the configured threshold decided nothing.
// Once per refusal kind per process, so a per-agent/per-frame call
// cannot spam the log, and a test spawning a fresh process still
// observes every kind.
const saneStuckMs = (stuckMs: number): number => {
  if (Number.isSafeInteger(stuckMs) && stuckMs >= 0 && stuckMs <= MAX_SANE_STUCK_MS) return stuckMs + 0;
  const kind = !Number.isSafeInteger(stuckMs) ? "not-a-safe-integer" : stuckMs < 0 ? "negative" : "past-horizon";
  if (!warnedStuckMsKinds.has(kind)) {
    warnedStuckMsKinds.add(kind);
    console.error(`paseo: refusing stuckMs ${String(stuckMs)} (not an in-range safe integer); falling back to ${STUCK_MS}ms (the refused value decides nothing)`);
  }
  return STUCK_MS;
};

/** Quota verdict for an error text, the DONE pattern: reset the shared cursor before and
 *  after so the test depends only on this text, whatever any earlier caller left behind.
 *  Coerce before the reset window (the spansOf/DONE capture idiom): a String-object text
 *  whose toString re-enters this module or throws runs during test()'s own coercion if
 *  left uncoerced, poisoning the cursor mid-test; the finally homes it on every exit, so
 *  a throwing coercion cannot strand a poisoned cursor for the next caller either. */
function quotaOf(text: string): "quota" | "error" {
  try {
    const coerced = String(text);
    QUOTA_ERROR.lastIndex = 0;
    return QUOTA_ERROR.test(coerced) ? "quota" : "error";
  } finally {
    QUOTA_ERROR.lastIndex = 0;
  }
}

/**
 * Stuck test against an already-sanitized clock/limit: `buildPaseoSwarm` sanitizes `now`/`stuckMs`
 * once for the whole per-agent loop instead of per agent (the values are frame-constant there).
 * Status first: idle/error agents pay no Date.parse. Archived running agents are never stuck
 * either — nextPaseoStuckAt already skips them, and a killed-state member carrying a "stuck"
 * alert contradicted both the deadline scan (which would never fire its rebuild) and its own state.
 */
function stuckAtClock(a: AgentLike, clock: number, limit: number): boolean {
  if (a.status !== "running" || a.archivedAt) return false;
  const updated = a.updatedAt ? parseStamp(a.updatedAt) : Number.NaN;
  return clock - updated > limit;
}
/** `Date.parse` memoised by the stamp string itself, shared by the
 *  `updatedAt` callers in this module: a rebuild parses each agent's
 *  `updatedAt` once for the stuck verdicts and `nextPaseoStuckAt` parses the
 *  same stamps again, so those repeats across rebuilds hit here. The post
 *  sort does not use this memo — its pass reads each post stamp once and
 *  mostly distinct at scale, where the FIFO below only thrashes (see the
 *  sort-prep pass in `buildPaseoSwarm`). Keyed by string, never
 *  by id, so two agents sharing an id with different stamps keep their own
 *  instants; the value is the parse itself (`NaN` for unparseable/`""`, never
 *  cached — `""` is not a stamp and callers handle it before asking).
 *  `Date.parse` is pure in its argument, so a hit returns the identical
 *  number bit for bit (the sort's all-finite gate included). One entry per
 *  distinct stamp, evicting the oldest entry when full instead of clearing
 *  the whole store: clearing discarded every hot stamp (the current
 *  rebuild's agent/post stamps) on the first insert past the cap, so the
 *  rebuild that crossed it re-parsed each of them. Oldest-first eviction
 *  keeps those recent stamps; an evicted stamp simply re-parses once.
 *  No speed figure is claimed, only the parse count (a 200-post one-stamp
 *  rebuild drops from 200 parses to 1). The watch fold keeps its own memo
 *  (`instantOfStamp` in paseo-watch.ts); sharing one memo would couple two
 *  caches' eviction policies, so this module keeps its own. */
const INSTANT_CAP = 4096;
const instantMemo = new Map<string, number>();
function parseStamp(stamp: string): number {
  const hit = instantMemo.get(stamp);
  if (hit !== undefined) return hit;
  const ms = Date.parse(stamp);
  if (instantMemo.size >= INSTANT_CAP) {
    const oldest = instantMemo.keys().next().value;
    if (oldest !== undefined) instantMemo.delete(oldest);
  }
  instantMemo.set(stamp, ms);
  return ms;
}

/**
 * Earliest stuck deadline over `agents`, or null, in one parse-and-scan pass. The
 * deadline alone is the result (equal instants give equal deadlines), so an Infinity
 * sentinel replaces the old index tie-break and no per-agent instants are retained:
 * the previous two-step form filled a roster-sized NaN array (allocated on the first
 * candidate) and then rescanned it, retaining stamps its only reader — the minimum
 * below — never indexed back. Same verdicts: candidates are running, non-archived
 * agents with a stamp (others pay no parse, as before); a stamp parsing to a
 * non-finite value or already past the limit is skipped, and a valid pre-epoch
 * stamp parses to a negative ms that stays a candidate (a -1 sentinel once excluded
 * every pre-epoch agent forever). No speed figure is claimed for this form; what is
 * pinned is its verdicts against the re-parsing `isStuck` path and an independent
 * per-agent reference (tests/agysend.test.ts sparse stuck test).
 */
function earliestStuckDeadline(agents: readonly AgentLike[], clock: number, limit: number): number | null {
  let bestAt = Number.POSITIVE_INFINITY;
  for (let i = 0; i < agents.length; i++) {
    const a = agents[i]!;
    if (a.status !== "running" || a.archivedAt || !a.updatedAt) continue;
    const updated = parseStamp(a.updatedAt);
    if (!Number.isFinite(updated) || clock - updated > limit) continue;
    const at = updated + limit + DEADLINE_PAD_MS;
    if (at < bestAt) bestAt = at;
  }
  return bestAt === Number.POSITIVE_INFINITY ? null : bestAt;
}

/** The only part of a built swarm that changes with the clock alone. */
export function isStuck(a: AgentLike, now: number, stuckMs = STUCK_MS): boolean {
  return stuckAtClock(a, saneNow(now), saneStuckMs(stuckMs));
}
/** Earliest epoch ms when any running, non-archived agent in `agents` crosses the stuck mark; null when none can. */
export function nextPaseoStuckAt(agents: readonly AgentLike[], now: number, stuckMs = STUCK_MS): number | null {
  return earliestStuckDeadline(agents, saneNow(now), saneStuckMs(stuckMs));
}
function stateOf(status: string, archived: boolean): Member["state"] {
  if (archived || status === "closed") return "killed";
  return status === "running" || status === "initializing" ? "working" : "waiting";
}

export function childrenByParent(agents: readonly AgentLike[]): Map<string, AgentLike[]> {
  const map = new Map<string, AgentLike[]>();
  for (const a of agents) {
    const parent = parentOf(a);
    if (parent) {
      const kids = map.get(parent);
      if (kids) kids.push(a);
      else map.set(parent, [a]);
    }
  }
  return map;
}

export function descendants(root: AgentLike, children: Map<string, AgentLike[]>): AgentLike[] {
  const seen = new Set<string>([root.id]);
  // `out` doubles as the BFS queue: an index cursor instead of shift() is O(1) dequeue,
  // and appending children to it directly avoids a second array and its per-node copy.
  const out: AgentLike[] = [root];
  for (let head = 0; head < out.length; head++) {
    const a = out[head]!;
    const kids = children.get(a.id);
    if (!kids) continue;
    for (const c of kids) {
      if (!seen.has(c.id)) {
        seen.add(c.id);
        out.push(c);
      }
    }
  }
  return out;
}

/** Each member's `last` is the newest post from it; one reverse pass replaces a per-member scan of all posts. */
function membersFromLast(members: readonly Member[], posts: readonly Post[]): Member[] {
  // Member names are the join key, so the stopping count is distinct member names, not
  // members.length: duplicate names (two agents sharing a handle prefix) share one entry,
  // and posts from "you" (a child's assignment, from HUMAN) are not a member at all — either
  // made lastByFrom.size reach the old bound before every member was seen, dropping the
  // oldest-seen member's `last` to "".
  // One membership set serves both passes below: `want` holds the distinct member
  // names still owed their newest post. A hit settles the name (delete), so a later
  // older post from the same sender fails the membership test with the same
  // verdict the old has-check gave — the second set and its per-post has() are gone.
  // Building `want` directly (instead of a memberNames set copied into it) drops
  // one full O(members) set build + copy per rebuild; same contents.
  const want = new Set<string>();
  for (const m of members) want.add(m.name);
  const lastByFrom = new Map<string, string>();
  for (let i = posts.length - 1; i >= 0; i--) {
    const p = posts[i]!;
    if (!want.delete(p.from)) continue;
    lastByFrom.set(p.from, p.text);
    // Every member already has its newest post: older rows cannot change the result.
    if (want.size === 0) break;
  }
  // A member already carrying its newest text keeps its identity: only changed members
  // are copied, so an all-unchanged rebuild shares every member object with the last one.
  let out: Member[] | null = null;
  for (let i = 0; i < members.length; i++) {
    const m = members[i]!;
    // One lookup per member: Map.get yields undefined for a name with no post,
    // and legitimately stored texts are strings (never undefined), so the ?? ""
    // fold happens in the same read instead of a has+get pair. Same verdicts.
    const last = lastByFrom.get(m.name) ?? "";
    if (m.last === last) continue;
    out ??= members.slice();
    out[i] = { ...m, last };
  }
  return out ?? (members as Member[]);
}

export function buildPaseoSwarm(
  root: AgentLike,
  agents: readonly AgentLike[],
  timelines: ReadonlyMap<string, readonly TimelineEntryLike[]>,
  now = Date.now(),
  stuckMs = STUCK_MS,
): Swarm {
  // Frame-constant clock/limit for the per-agent loop: `alertOf` re-sanitized both per agent.
  const clock = saneNow(now);
  const limit = saneStuckMs(stuckMs);
  // One handle per agent id, computed once per rebuild: the same agents were re-hashed
  // for `seenNames`, `me`, `parent`, and the root fields below. Only the handle string
  // is kept: the parent agent object itself was read only for presence (`hasParent`).
  const byId = new Map<string, string>();
  for (const a of agents) byId.set(a.id, handleOf(a));
  const raw: Omit<Post, "seq">[] = [];
  const members: Member[] = [];
  // Member names are the join key for posts (`membersFromLast`, post counts, board filters), so a
  // native name must be unique in the swarm: kind + last-4-of-callId after stripping unsafe chars
  // collides for distinct calls ("A B"/aaa-1234 and "AB"/bbb-1234 both become AB-1234), which merged
  // two subagents into one member carrying only the later one's last post.
  // One taken-names set seeded with every handle: membership tests are the only use of
  // the old pair (`usedNativeNames`/`seenNames`), so merging them changes no result.
  const takenNativeNames = new Set<string>();
  // Seeded lazily on first use: the set is only ever membership-tested, and a rebuild with
  // no native rows never needs it, so the per-handle seed scan is work that cannot reach
  // the output. First call seeds every handle exactly as the eager scan did, then takes.
  let namesSeeded = false;
  const nativeName = (kind: string, callId: string): string => {
    if (!namesSeeded) {
      namesSeeded = true;
      for (const h of byId.values()) takenNativeNames.add(h);
    }
    let cand = "";
    for (let take = 4; ; take += 4) {
      cand = `${kind}-${callId.slice(-take)}`.replace(UNSAFE_NAME_CHARS, "");
      if (!takenNativeNames.has(cand)) {
        takenNativeNames.add(cand);
        return cand;
      }
      if (take >= callId.length) break;
    }
    // Distinct callIds can still strip to the same suffix: number the full stem until unique.
    // The last widening step already built it: take >= callId.length makes slice(-take) the whole callId.
    const stem = cand;
    for (let k = 2; takenNativeNames.has(cand); k++) cand = `${stem}-${k}`;
    takenNativeNames.add(cand);
    return cand;
  };

  for (let ai = 0; ai < agents.length; ai++) {
    const a = agents[ai]!;
    const me = byId.get(a.id)!;
    const parentHandle = a.id === root.id ? undefined : byId.get(parentOf(a) ?? "");
    const parent = parentHandle !== undefined ? parentHandle : HUMAN;
    const entries = timelines.get(a.id) ?? EMPTY_ENTRIES;
    // This agent's two constant post targets, frozen once: every post from/to this agent
    // shares these instead of allocating a fresh [me]/[parent] per post. No speed-up figure
    // is claimed for this form (none was recorded beside an interleaved base in this repo);
    // what is pinned is that every post carries frozen, shared to/via arrays, never fresh
    // per post (tests/render.test.ts shared-targets pin for both arrays; tests/agysend.test.ts
    // native-posts pin for `to` only — its `via` sharing is the EMPTY_VIA singleton in
    // render's pin; tests/watch.test.ts native-gate pin).
    // Readers only iterate `to`.
    // Frozen lazily at first post: an agent emitting no post to an address (empty
    // timeline, or replies only) never pays the other address's freeze, and an
    // agent with no posts pays neither — same shared frozen array for every post
    // that does carry it.
    let toMe: string[] | undefined;
    let toParent: string[] | undefined;
    // No native subagents can appear without a tool_call row (nativeSubagents requires
    // type "tool_call"), so skip its whole-entry scan — and its byCall map — when there is none.
    // Its candidate rows are collected in this same pass, so the second scan runs over
    // tool_calls only instead of re-walking the whole timeline (messages included):
    // nativeSubagents accepts only tool_call rows with a string callId, a record detail,
    // and a name that is neither "SendMessage" nor a non-subagent tool — exactly the rows
    // kept here, in array order, which is all its merge reads.
    let nativeRows: TimelineEntryLike[] | null = null;
    // Newest named tool_call, tracked in this same pass: activityOf's backward findLast is a
    // second whole-entry scan per working agent (worst case the full tail when no tool_call
    // exists); the label step then runs on this one entry only.
    let lastToolCall: TimelineEntryLike | null = null;
    // Winners only: a turn streams many chunks under one turnId, each overwriting the last.
    // Materialize the Post objects (fresh to/via arrays included) only for turns that survive,
    // after the scan: on chunk-heavy timelines most of these objects were discarded unobserved.
    // Allocated on the first surviving assistant chunk, not per agent: an agent whose
    // timeline has no assistant_message otherwise pays a Map for an empty drain below.
    // Creation point does not change the map contents or insertion order.
    let lastReplyOfTurn: Map<string, { text: string; time: string }> | undefined;
    const hasParent = parentHandle !== undefined;
    let briefed = false;
    // Index loop, not for-of: entries is a plain array (timelineOf hands back
    // Entry[]), so indexed reads walk the same rows in the same order with the
    // same per-entry field reads below — no iterator allocation/step per row
    // on the up-to-TIMELINE_MAX-entry scan this loop runs per rebuild. A hole
    // reads undefined into the destructure and throws exactly as for-of did.
    for (let ei = 0; ei < entries.length; ei++) {
      const entry = entries[ei]!;
      const { item, timestamp = "", turnId } = entry;
      if (!isRecord(item)) continue;
      // Read each field once per entry: item is plain timeline JSON, and the
      // branches below tested/reused type, name, callId, and text repeatedly
      // (up to 4-5 reads per entry). One read each keeps every verdict while
      // removing the redundant loads; pinned byte-equal in tests/render.test.ts.
      const itemType = item.type;
      if (itemType === "tool_call") {
        const itemName = item.name;
        const itemCallId = item.callId;
        const itemDetail = item.detail;
        if (typeof itemName === "string") lastToolCall = entry;
        // nativeSubagents' own gates, verbatim: the row reaches its merge only past all four.
        // (Its `isSubagentTool` test is exactly `mapped || name is spawn_*`; here the name
        // side must be spelled out because `native.ts` does not export it.)
        if (
          typeof itemCallId === "string" &&
          isRecord(itemDetail) &&
          itemName !== "SendMessage" &&
          (itemDetail.type === "sub_agent" || (typeof itemName === "string" && isSpawnTool(itemName)))
        ) {
          (nativeRows ??= []).push(entry);
        }
      }
      // Only user/assistant rows can emit posts below; other types (tool_call, system, ...)
      // pay no text scan — they reach the same `continue` either way.
      if (itemType !== "user_message" && itemType !== "assistant_message") continue;
      const itemText = item.text;
      // item.text.trim() allocates a copy of every message; a whitespace scan rejects the same blanks.
      // Exact lane: a first code unit in (0x20, 0xa0) is never JS whitespace
      // (the trim set there is only 0x09-0x0d, 0x20, 0xa0 — the same bound
      // parentOf's lane proves against the scalar trim reference over the
      // BMP), so /\S/ finds a non-ws char at index 0; every other first unit
      // (space, tab, NBSP, BOM, astral pair's high half, empty) takes NON_WS
      // exactly as before. Same verdict as `trim() !== ""`.
      if (typeof itemText !== "string") continue;
      const c0 = itemText.charCodeAt(0);
      if (!(c0 > 0x20 && c0 < 0xa0) && !NON_WS.test(itemText)) continue;
      if (itemType === "user_message") {
        // A child's first prompt is its assignment from the parent.
        raw.push({ from: parent, to: (toMe ??= frozenTo(me)), text: itemText, time: timestamp, brief: hasParent && !briefed, channel: "", all: false, via: EMPTY_VIA });
        briefed = true;
      }
      if (itemType === "assistant_message") {
        // Streamed chunks of one turn overwrite each other: reuse the stored
        // wrapper in place (same key, same insertion order, same final fields)
        // instead of allocating a fresh object per chunk that is discarded.
        const turnKey = turnId ?? timestamp;
        const prev = (lastReplyOfTurn ??= new Map()).get(turnKey);
        if (prev) { prev.text = itemText; prev.time = timestamp; }
        else lastReplyOfTurn.set(turnKey, { text: itemText, time: timestamp });
      }
    }
    if (lastReplyOfTurn) {
      toParent ??= frozenTo(parent);
      for (const r of lastReplyOfTurn.values()) {
        raw.push({ from: me, to: toParent, text: r.text, time: r.time, brief: false, channel: "", all: false, via: EMPTY_VIA });
      }
    }
    const state = stateOf(a.status, Boolean(a.archivedAt));
    const model = a.model ?? a.provider;
    members.push({
      name: me,
      role: a.title ?? "",
      model,
      state,
      last: "",
      agentId: a.id,
      provider: a.provider,
      native: false,
      needsYou: a.attentionReason === "permission",
      support: false,
      // The stuckAtClock verdict, parsed once here in the member loop: error status
      // reads lastError (no parse); otherwise running/non-archived only, and a
      // non-finite parse is never stuck. Number.isFinite, not `>= 0`: a valid
      // pre-epoch stamp is negative and must still flag stuck once its age crosses
      // the limit (the -1 sentinel version never did).
      // QUOTA_ERROR is module-shared and exported (agy.ts tests it too): same lastIndex
      // guard as DONE in donePosts/phaseAt — reset around the test so a leftover cursor
      // (or a future /g|/y flag) can never shift the verdict, and none is left poisoned.
      alert: a.status === "error" ? quotaOf(a.lastError ?? "") : stuckAtClock(a, clock, limit) ? "stuck" : null,
      activity: state === "working" && lastToolCall ? activityOf([lastToolCall]) : "",
      unread: null,
      channels: null,
    });
    for (const n of nativeRows ? nativeSubagents(nativeRows) : []) {
      const name = nativeName(n.kind, n.callId);
      raw.push({ from: me, to: frozenTo(name), text: n.description || n.kind, time: n.time, brief: true, channel: "", all: false, via: EMPTY_VIA });
      if (n.status !== "running") {
        raw.push({
          from: name,
          to: (toMe ??= frozenTo(me)),
          text: n.result ? `[${n.status}] ${n.result}` : `[${n.status}] ${n.actions} actions`,
          time: n.endTime || n.time,
          brief: false,
          channel: "",
          all: false,
          via: EMPTY_VIA,
        });
      }
      members.push({
        name,
        role: `native ${n.kind} of @${me}`,
        model,
        state: n.status === "running" ? "working" : "killed",
        last: "",
        agentId: a.id,
        provider: a.provider,
        native: true,
        needsYou: false,
        support: false,
        alert: null,
        activity: "",
        unread: null,
        channels: null,
      });
    }
  }

  // Stable sort keeps a native's start before its end on timestamp ties.
  // Compare parsed instants, not text: ISO stamps compare lexicographically only within one
  // offset spelling ("…T09:00:00Z" < "…T10:00:00+02:00" as text, but 08:00Z is earlier in time),
  // and localeCompare in particular can fold punctuation and case. Unparseable stamps (empty
  // or a provider's local spelling) order among themselves by text and before every parseable
  // instant: mixing the two rules per-pair is intransitive when offset spellings make text
  // order and instant order disagree (01:00Z spelled "…T03:00:00+02:00", 02:00Z spelled
  // "…T01:00:00-01:00", junk "…T02:00:00+00:00junk" sorted input-dependently), so seqs — and
  // every unread/waiting comparison built on them — depended on engine sort internals.
  // Parse each stamp once (decorate-sort-undecorate): the comparator would parse both
  // operands on every comparison (O(n log n) Date.parse calls for n posts), and engine
  // sort stability is made explicit by the index tie-break instead of relying on it.
  // Parallel arrays instead of one {p,i,ms} wrapper object per post — that form is not
  // claimed faster here (no interleaved measurement beside it is kept — the
  // defect earlier best-of-3 wall figures in this file carried): it is the form whose ordering is pinned
  // against the scalar instant/text reference in tests/render.test.ts and
  // tests/seen.test.ts. The index array carries the tie-break, `stamps` the parsed
  // instant; sorting indices reads both by position. Same comparator arms, same
  // tie-break, same result.
  const count = raw.length;
  const stamps = new Array<number>(count);
  const order = new Array<number>(count);
  let anyUnparsed = false;
  // This pass parses plainly, not via the shared `parseStamp` memo: at
  // production scale (up to TIMELINE_MAX=6000 entries/agent x the tree) a
  // rebuild's post stamps are mostly distinct and each is read exactly once
  // here, so the 4096-slot FIFO never hits in this pass — it only pays
  // get+set+delete-first per stamp (measured 283ms vs 36ms plain per 180k
  // distinct stamps) and evicts the `updatedAt` stamps the stuck lanes do
  // reuse across rebuilds. Consecutive repeats (streamed chunks of one
  // turn share a stamp and sit adjacently in `raw`) keep a one-slot repeat
  // hit instead, which costs one string compare per post.
  let lastStamp = "";
  let lastMs = Number.NaN;
  for (let i = 0; i < count; i++) {
    const time = raw[i]!.time;
    let ms: number;
    if (!time) ms = Number.NaN;
    else if (time === lastStamp) ms = lastMs;
    else {
      ms = Date.parse(time);
      lastStamp = time;
      lastMs = ms;
    }
    if (!Number.isFinite(ms)) anyUnparsed = true;
    stamps[i] = ms;
    order[i] = i;
  }
  // All-finite stamps reduce the comparator below to the numeric arm for every pair,
  // so the per-comparison isFinite pair is hoisted into the one pass above.
  if (anyUnparsed) {
    order.sort((x, y) => {
      const xMs = stamps[x]!;
      const yMs = stamps[y]!;
      const xFinite = Number.isFinite(xMs);
      const yFinite = Number.isFinite(yMs);
      if (xFinite && yFinite) return xMs - yMs || x - y;
      if (xFinite !== yFinite) return xFinite ? 1 : -1;
      const xTime = raw[x]!.time;
      const yTime = raw[y]!.time;
      return xTime < yTime ? -1 : xTime > yTime ? 1 : x - y;
    });
  } else {
    order.sort((x, y) => stamps[x]! - stamps[y]! || x - y);
  }
  // Attach `seq` in place: `raw` posts are built in this call and escape only as `posts`,
  // so mutating them avoids the per-post spread copy the final map used to pay. The result
  // array is filled by index: same posts, same order, no map callback per post. No speed
  // figure is claimed for this form either; the pin is the identical post order/seqs.
  const posts = new Array<Post>(count);
  for (let i = 0; i < count; i++) {
    const p = raw[order[i]!] as unknown as Post;
    p.seq = i + 1;
    posts[i] = p;
  }
  const rootHandle = byId.get(root.id) ?? handleOf(root);
  return {
    id: `paseo:${root.id}`,
    source: "paseo",
    title: root.title ?? rootHandle,
    workspace: root.workspace ?? "",
    coordinator: rootHandle,
    members: membersFromLast(members, posts),
    posts,
    controls: [],
    overview: null,
    plan: null,
    narratorPage: null,
    canSend: true,
  };
}
