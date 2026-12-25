// agy board channels, as its swarm_board sidecar (channels.mjs, mirroring the Go board package)
// reads them: control lines create, archive, subscribe and unsubscribe; "@#name" calls on every
// member whose channel set, as of that line, holds #name or "*", while #name exists and is not
// archived. Coordinators, narrators and monitors see every channel by default, others only main.
import { isRecord } from "../shared/swarm";

const MAIN = "main";
const ALL = "*";
/** "@#name" not preceded by a name character. */
const MENTION = /(?<![\p{L}\p{Nd}_-])@#([\p{L}\p{Nd}_-]+)/gu;
const CHANNEL_NAME = /^[a-z][a-z0-9-]{0,23}$/;
/** Names agy reserves; "@#main" is allowed and reaches everyone anyway. */
const RESERVED = new Set(["all", "here"]);
const SEES_ALL_ROLES = new Set(["coordinator", "narrator", "monitor"]);
const ROLE_WORKER_NAME = /^(?:narrator|monitor)(?:-\d+)?$/;

export interface Line {
  readonly seq: number;
  readonly control: Control | null;
}

export interface Control {
  readonly op: string;
  readonly channel: string;
  readonly members: readonly string[];
  /** Member name to stored channel set before and after; null is the role default. */
  readonly prev: Readonly<Record<string, readonly string[] | null>>;
  readonly next: Readonly<Record<string, readonly string[] | null>>;
}

interface RosterChannels {
  readonly name: string;
  readonly role: string;
  /** members.json `channels`: a stored set, or null for the role default. */
  readonly stored: readonly string[] | null;
}

/** A member's own entry in a prev/next map, never one inherited from Object.prototype; null when absent. */
const ownSet = (map: Control["prev"] | null | undefined, name: string): readonly string[] | null =>
  map && Object.hasOwn(map, name) ? (map[name] ?? null) : null;

const strings = (v: unknown): string[] | null => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : null);
const sets = (v: unknown): Control["prev"] => {
  // Member names are untrusted: without a prototype, "__proto__" is an ordinary key.
  const out: Record<string, readonly string[] | null> = Object.create(null);
  if (isRecord(v)) for (const k of Object.keys(v)) out[k] = strings(v[k]);
  return out;
};

/** A board line's `control`, or null for an ordinary post. */
export function controlOf(raw: Record<string, unknown>): Control | null {
  const c = raw.control;
  if (!isRecord(c)) return null;
  return {
    op: typeof c.op === "string" ? c.op : "",
    channel: typeof c.channel === "string" ? c.channel : "",
    members: strings(c.members) ?? [],
    prev: sets(c.prev),
    next: sets(c.next),
  };
}

/** The set of a member with no stored one. */
function defaultSet(role: string, name: string): readonly string[] {
  return SEES_ALL_ROLES.has(role) || ((!role || role === "worker") && ROLE_WORKER_NAME.test(name)) ? [ALL] : [];
}

/**
 * Each member's effective channel set at every line ("*" is every channel, [] main only). It starts
 * at the member's first subscribe/unsubscribe `prev` (else members.json's `stored`, which is the set
 * at the end of the log), then follows each such line's `next`.
 */
function setHistory(lines: readonly (Line | undefined)[], roster: readonly RosterChannels[]): Map<string, string[][]> {
  const subscriptions = lines.map((l) => (l?.control?.op === "subscribe" || l?.control?.op === "unsubscribe" ? l.control : null));
  const firstPrev = new Map<string, readonly string[] | null>();
  for (const c of subscriptions) for (const n of c?.members ?? []) if (!firstPrev.has(n)) firstPrev.set(n, ownSet(c?.prev, n));
  const history = new Map<string, string[][]>();
  const members = new Map<string, { base: readonly string[]; set: readonly string[]; at: string[][] }>();
  for (const m of roster) {
    if (!m) continue;
    const base = defaultSet(m.role, m.name);
    const at: string[][] = [];
    members.set(m.name, { base, set: (firstPrev.has(m.name) ? firstPrev.get(m.name) : m.stored) ?? base, at });
    history.set(m.name, at);
  }
  for (const c of subscriptions) {
    for (const n of c?.members ?? []) {
      const m = members.get(n);
      if (m) m.set = ownSet(c?.next, n) ?? m.base;
    }
    // A copy per line: callers own the result.
    for (const m of members.values()) m.at.push([...m.set]);
  }
  return history;
}

/** "@#name" channels a text addresses, lowercased, in order, main included. */
export function channelMentions(text: string): string[] {
  if (!text.includes("@#")) return [];
  const out = new Set<string>();
  for (const m of text.toLowerCase().matchAll(MENTION)) {
    const name = m[1]!;
    if (CHANNEL_NAME.test(name) && !RESERVED.has(name)) out.add(name);
  }
  return [...out];
}

/** Channels in use that the lines do not create first: a board cut to its end lost their create line. */
function createdEarlier(controls: readonly Control[], roster: readonly RosterChannels[]): Set<string> {
  const known = new Set<string>();
  for (const m of roster) for (const n of m.stored ?? []) known.add(n);
  for (const c of controls) for (const map of [c.prev, c.next]) for (const set of Object.values(map)) for (const n of set ?? []) known.add(n);
  known.delete(ALL);
  const first = new Map<string, string>();
  for (const { op, channel } of controls) if ((op === "create" || op === "archive") && !first.has(channel)) first.set(channel, op);
  // An archive line may name a channel nobody subscribed to.
  for (const name of first.keys()) known.add(name);
  return new Set([...known].filter((name) => first.get(name) !== "create"));
}

/**
 * `recipients`: for each line, the members its "@#channel" mentions call on (null for control lines
 * and posts that address no live channel). A channel is live from its create line to its archive
 * line. `sets`: each member's channel set at every line, or null when the board has no control line.
 * `cut`: the lines are the end of a longer board, so stored channel sets also show it has channels.
 */
export function channelBoard(
  lines: readonly Line[],
  texts: readonly string[],
  roster: readonly RosterChannels[],
  cut = false,
): { recipients: (string[] | null)[]; sets: Map<string, readonly (readonly string[])[]> | null } {
  const held: (Line | undefined)[] = Array.from(lines); // one read per slot; holes become undefined
  const controls = held.flatMap((l) => l?.control ?? []);
  if (controls.length === 0 && !(cut && roster.some((m) => m.stored))) return { recipients: held.map(() => null), sets: null };
  const sets = setHistory(held, roster);
  const live = cut ? createdEarlier(controls, roster) : new Set<string>();
  const recipients = held.map((l, i) => {
    const c = l?.control;
    if (c) {
      if (c.op === "create") live.add(c.channel);
      else if (c.op === "archive") live.delete(c.channel);
      return null;
    }
    const chans = channelMentions(texts[i] ?? "").filter((name) => name !== MAIN && live.has(name));
    if (chans.length === 0) return null;
    const called: string[] = [];
    for (const [name, at] of sets) if (at[i]!.some((s) => s === ALL || chans.includes(s))) called.push(name);
    return called;
  });
  return { recipients, sets };
}

/** Whether a member with channel set `set` sees a post on `channel` (agy's seesIn; "" is main). */
export function sees(set: readonly string[], channel: string): boolean {
  return channel === "" || channel === MAIN || set.some((s) => s === ALL || s === channel);
}
