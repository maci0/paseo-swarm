// agy board channels, as its swarm_board sidecar (channels.mjs, mirroring the Go board package)
// reads them: control lines create, archive, subscribe and unsubscribe; "@#name" calls on every
// member whose channel set, as of that line, holds #name or "*", while #name exists and is not
// archived. Coordinators, narrators and monitors see every channel by default, others only main.

const MAIN = "main";
const ALL = "*";
const NAME_CHAR = /[\p{L}\p{Nd}_-]/u;
const CHANNEL_NAME = /^[a-z][a-z0-9-]{0,23}$/;
const RESERVED = new Set(["main", "all", "here"]);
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

export interface RosterChannels {
  readonly name: string;
  readonly role: string;
  /** members.json `channels`: a stored set, or null for the role default. */
  readonly stored: readonly string[] | null;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const strings = (v: unknown): string[] | null => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : null);
const sets = (v: unknown): Record<string, readonly string[] | null> =>
  isRecord(v) ? Object.fromEntries(Object.entries(v).map(([k, s]) => [k, strings(s)])) : {};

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

function effectiveChannels(role: string, set: readonly string[] | null, name: string): readonly string[] {
  if (set) return set;
  if (SEES_ALL_ROLES.has(role)) return [ALL];
  return (!role || role === "worker") && ROLE_WORKER_NAME.test(name) ? [ALL] : [];
}

const touches = (c: Control | null, name: string) => c !== null && (c.op === "subscribe" || c.op === "unsubscribe") && c.members.includes(name);

/**
 * Each line's stored set for `name`: the log is the truth, members.json only caches its end.
 * One pass collects the first touch's `prev` and the last touch's `next` (the old find/findLast
 * rescanned the log twice per member on every poll), and the map pass then returns the same
 * per-line sets without rescanning. `findLast` is also not in the phone engines' ES2023 surface
 * this file otherwise avoids.
 */
function channelsAt(name: string, stored: readonly string[] | null, lines: readonly Line[]): (readonly string[] | null)[] {
  let firstPrev: readonly string[] | null = null;
  let firstSeen = false;
  let lastNext: readonly string[] | null = null;
  let lastSeen = false;
  for (const l of lines) {
    if (!touches(l.control, name)) continue;
    if (!firstSeen) {
      firstSeen = true;
      firstPrev = l.control?.prev[name] ?? null;
    }
    lastSeen = true;
    lastNext = l.control?.next[name] ?? null;
  }
  const current = lastSeen ? lastNext : stored;
  let set = firstSeen ? firstPrev : current;
  return lines.map((l) => {
    if (touches(l.control, name)) set = l.control?.next[name] ?? null;
    return set;
  });
}

/** "@#name" channels a text addresses, lowercased, in order, main included. */
export function channelMentions(text: string): string[] {
  const lower = text.toLowerCase();
  const out: string[] = [];
  for (let i = lower.indexOf("@#"); i >= 0; i = lower.indexOf("@#", i + 1)) {
    const before = [...lower.slice(Math.max(0, i - 2), i)].pop();
    if (before !== undefined && NAME_CHAR.test(before)) continue;
    let j = i + 2;
    while (j < lower.length) {
      const r = String.fromCodePoint(lower.codePointAt(j) ?? 0);
      if (!NAME_CHAR.test(r)) break;
      j += r.length;
    }
    const name = lower.slice(i + 2, j);
    if ((name === MAIN || (CHANNEL_NAME.test(name) && !RESERVED.has(name))) && !out.includes(name)) out.push(name);
  }
  return out;
}

/**
 * For each line, the members its "@#channel" mentions call on (null for control lines and posts
 * that address no live channel). Channels exist from their create line; an archived one only
 * before its archive line.
 */
export function channelRecipients(lines: readonly Line[], texts: readonly string[], roster: readonly RosterChannels[]): (string[] | null)[] {
  // Live intervals per channel: a create opens one, an archive closes it, a re-create opens a new
  // one. An archive with no open interval is stray and must not poison a later create.
  const segments = new Map<string, { from: number; to: number }[]>();
  for (const l of lines) {
    const { op, channel } = l.control ?? {};
    if (!op || !channel) continue;
    if (op === "create") {
      const segs = segments.get(channel) ?? [];
      const open = segs.at(-1);
      if (open && open.to === Infinity) open.to = l.seq;
      segs.push({ from: l.seq, to: Infinity });
      segments.set(channel, segs);
    } else if (op === "archive") {
      const open = segments.get(channel)?.at(-1);
      if (open && open.to === Infinity) open.to = l.seq;
    }
  }
  if (segments.size === 0 || !texts.some((t) => t.includes("@#"))) return lines.map(() => null);
  const live = (c: string, seq: number) => segments.get(c)?.some((s) => seq >= s.from && seq < s.to) ?? false;
  const memberSets = roster.map((m) => ({ name: m.name, at: channelsAt(m.name, m.stored, lines).map((s) => effectiveChannels(m.role, s, m.name)) }));
  return lines.map((l, i) => {
    if (l.control) return null;
    const chans = channelMentions(texts[i] ?? "").filter((c) => c !== MAIN && live(c, l.seq));
    if (chans.length === 0) return null;
    return memberSets.filter((m) => m.at[i]?.includes(ALL) || chans.some((c) => m.at[i]?.includes(c))).map((m) => m.name);
  });
}

/**
 * Each member's effective channel set at every line ("*" is every channel, [] main only), or null
 * when the board has no channel lines.
 */
export function memberChannels(lines: readonly Line[], roster: readonly RosterChannels[]): Map<string, readonly (readonly string[])[]> | null {
  if (!lines.some((l) => l.control)) return null;
  return new Map(roster.map((m) => [m.name, channelsAt(m.name, m.stored, lines).map((s) => effectiveChannels(m.role, s, m.name))]));
}

/** Whether a member with channel set `set` sees a post on `channel` (agy's seesIn; "" is main). */
export function sees(set: readonly string[], channel: string): boolean {
  return channel === "" || channel === MAIN || set.includes(ALL) || set.includes(channel);
}
