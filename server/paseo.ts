// Paseo swarms: a root agent plus its Paseo subagents (any provider) and the native subagents
// each of them started. Prompts an agent receives become posts from its parent ("you" for the
// root); each turn's last reply becomes a post back to the parent.
import type { Member, Post, Swarm } from "../shared/swarm";
import { isRecord } from "../shared/swarm";
import { type TimelineEntryLike, activityOf, errorAlertOf, isSubagentTool, nativeSubagents } from "./native";
import { STUCK_MS, saneNow, spanMs } from "./timers";

/** Paseo's own label for the parent link (protocol agent-labels PARENT_AGENT_ID_LABEL). */
export const PARENT_LABEL = "paseo.parent-agent-id";
/** Sender of the prompts a root agent receives. */
const HUMAN = "you";
// Shared by many posts and frozen: a stray write throws instead of changing them all.
const EMPTY_VIA: string[] = Object.freeze([]) as unknown as string[];

const frozenTo = (name: string): string[] => Object.freeze([name]) as unknown as string[];

const EMPTY_ENTRIES: readonly TimelineEntryLike[] = Object.freeze([]) as unknown as readonly TimelineEntryLike[];

export interface AgentLike {
  readonly id: string;
  readonly provider: string;
  readonly model: string | null;
  readonly title: string | null;
  readonly status: string;
  readonly labels: Readonly<Record<string, string>>;
  readonly archivedAt?: string | null | undefined;
  /** Has a permission request nobody has answered. */
  readonly awaitsPermission?: boolean | undefined;
  readonly lastError?: string | undefined;
  readonly updatedAt?: string | undefined;
  /** Project and workspace label, from the agent list entry. */
  readonly workspace?: string | undefined;
}

/** First 6 code units of the id, without a surrogate half at the cut. */
const idHead6 = (id: string): string => {
  let end = Math.min(6, id.length);
  while (end > 0) {
    const unit = id.charCodeAt(end - 1);
    if (unit < 0xd800 || unit >= 0xdc00) break;
    end--;
  }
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

/** Trimmed parent id, or null. Skips the trim when neither end can be whitespace. */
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

const NON_WS = /\S/;
const UNSAFE_NAME_CHARS = /[^\w-]/g;

/** Whether a running, unarchived agent has not updated for `limit` ms: the only part of a built swarm that changes with the clock alone. */
function isStuck(a: AgentLike, clock: number, limit: number): boolean {
  return a.status === "running" && !a.archivedAt && clock - Date.parse(a.updatedAt ?? "") > limit;
}
/** "closed" is waiting: Paseo unloads an idle agent after an hour, and all of them on a restart, and the next message resumes it. */
function stateOf(status: string, archived: boolean): Member["state"] {
  if (archived) return "killed";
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

/** `root` and everything under it, breadth first, each id once, so a parent cycle ends. */
export function descendants(root: AgentLike, children: Map<string, AgentLike[]>): AgentLike[] {
  const seen = new Set<string>([root.id]);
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

/** Fills each member's `last` with its newest post. */
function membersFromLast(members: readonly Member[], posts: readonly Post[]): Member[] {
  const want = new Set<string>();
  for (const m of members) want.add(m.name);
  const lastByFrom = new Map<string, string>();
  for (let i = posts.length - 1; i >= 0; i--) {
    const p = posts[i]!;
    if (!want.delete(p.from)) continue;
    lastByFrom.set(p.from, p.text);
    // Every member has its newest post.
    if (want.size === 0) break;
  }
  let out: Member[] | null = null;
  for (let i = 0; i < members.length; i++) {
    const m = members[i]!;
    const last = lastByFrom.get(m.name) ?? "";
    if (m.last === last) continue;
    out ??= members.slice();
    out[i] = { ...m, last };
  }
  return out ?? (members as Member[]);
}

/** Builds one swarm from a root agent, its tree (`agents`, root included) and their timelines by agent id. */
export function buildPaseoSwarm(
  root: AgentLike,
  agents: readonly AgentLike[],
  timelines: ReadonlyMap<string, readonly TimelineEntryLike[]>,
  now = Date.now(),
  stuckMs = STUCK_MS,
): Swarm {
  const clock = saneNow(now);
  const limit = spanMs(stuckMs, STUCK_MS);
  // Handle per agent id.
  const byId = new Map<string, string>();
  for (const a of agents) byId.set(a.id, handleOf(a));
  const raw: Omit<Post, "seq">[] = [];
  const members: Member[] = [];
  const takenNativeNames = new Set<string>();
  let namesSeeded = false;
  // Names join posts to members, so a native one must be unique in the swarm: its kind and the end of
  // its callId, taking more of the callId and then a number while that is taken.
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
    let toMe: string[] | undefined;
    let toParent: string[] | undefined;
    // nativeSubagents' own row tests, applied here so its merge scans candidates only.
    let nativeRows: TimelineEntryLike[] | null = null;
    let lastToolCall: TimelineEntryLike | null = null;
    // Only a turn's last assistant row becomes a post.
    let lastReplyOfTurn: Map<string, { text: string; time: string }> | undefined;
    const hasParent = parentHandle !== undefined;
    let briefed = false;
    for (let ei = 0; ei < entries.length; ei++) {
      const entry = entries[ei]!;
      const { item, timestamp = "", turnId } = entry;
      if (!isRecord(item)) continue;
      const itemType = item.type;
      if (itemType === "tool_call") {
        const itemName = item.name;
        const itemCallId = item.callId;
        const itemDetail = item.detail;
        if (typeof itemName === "string") lastToolCall = entry;
        if (
          typeof itemCallId === "string" &&
          isRecord(itemDetail) &&
          itemName !== "SendMessage" &&
          (itemDetail.type === "sub_agent" || (typeof itemName === "string" && isSubagentTool(itemName)))
        ) {
          (nativeRows ??= []).push(entry);
        }
      }
      if (itemType !== "user_message" && itemType !== "assistant_message") continue;
      const itemText = item.text;
      if (typeof itemText !== "string") continue;
      const c0 = itemText.charCodeAt(0);
      // Skip blank text; a first unit in (0x20, 0xa0) is never whitespace.
      if (!(c0 > 0x20 && c0 < 0xa0) && !NON_WS.test(itemText)) continue;
      if (itemType === "user_message") {
        // Calls before a prompt are an earlier turn's, not what the agent does now.
        lastToolCall = null;
        // A child's first prompt is its assignment.
        raw.push({ from: parent, to: (toMe ??= frozenTo(me)), text: itemText, time: timestamp, brief: hasParent && !briefed, channel: "", all: false, via: EMPTY_VIA });
        briefed = true;
      }
      if (itemType === "assistant_message") {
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
    // An agent closed after an error keeps it as its last error; its next run clears it.
    const failed = a.status === "error" || (a.status === "closed" && Boolean(a.lastError));
    members.push({
      name: me,
      role: a.title ?? "",
      model,
      state,
      last: "",
      agentId: a.id,
      provider: a.provider,
      native: false,
      // As with agy, a retired member raises nothing: nobody can answer or fix it.
      needsYou: state !== "killed" && a.awaitsPermission === true,
      support: false,
      alert: state === "killed" ? null : failed ? errorAlertOf(a.lastError) : isStuck(a, clock, limit) ? "stuck" : null,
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
          text: `[${n.status}]${n.result ? ` ${n.result}` : n.actions === null ? "" : ` ${n.actions} ${n.actions === 1 ? "action" : "actions"}`}`,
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
        // A closed or archived agent's session is gone, and its subagents with it, even when the
        // last row still says running (the daemon stopped mid-call).
        state: n.status === "running" && state !== "killed" && a.status !== "closed" ? "working" : "killed",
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

  // Order by instant, not text, which misorders mixed UTC offsets. Unparseable stamps sort first,
  // among themselves by text. Ties keep array order, so a native's start stays before its end.
  const count = raw.length;
  const stamps = new Array<number>(count);
  const order = new Array<number>(count);
  let anyUnparsed = false;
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
