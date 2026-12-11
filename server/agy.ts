// Antigravity (`agy` / the app) native swarms, read from the files its own Swarm pane reads:
// <appData>/brain/<coordinatorConv>/.system_generated/swarm/{members.json,board.jsonl}
// with appData = each ~/.gemini/<product> that has a brain/ dir.
import { closeSync, existsSync, openSync, readFileSync, readSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Member, Post, Swarm } from "../shared/swarm";

const CONV_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NAME_CHAR = /[\w-]/;
/** agy swarms carry no Paseo project, so they share one group in the list. */
const AGY_WORKSPACE = "Antigravity";
/** agy names its default channel "main"; posts there carry no channel tag. */
const MAIN_CHANNEL = "main";

interface RosterMember {
  conversation_id?: string;
  model?: string;
  role?: string;
  wake_mode?: string;
  killed?: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** `@name` at a word start, not followed by more name characters; `@all` names everyone else. */
export function mentionsOf(text: string, names: readonly string[], from: string): string[] {
  const lower = text.toLowerCase();
  const named = (name: string) => {
    const needle = `@${name.toLowerCase()}`;
    for (let i = lower.indexOf(needle); i >= 0; i = lower.indexOf(needle, i + 1)) {
      const before = lower[i - 1];
      const after = lower[i + needle.length];
      if ((before === undefined || !NAME_CHAR.test(before)) && (after === undefined || !NAME_CHAR.test(after))) {
        return true;
      }
    }
    return false;
  };
  if (named("all")) return names.filter((n) => n !== from);
  return names.filter((n) => n !== from && named(n));
}

const TRANSCRIPT_TAIL_BYTES = 64 * 1024;

/**
 * Whether a member's run has stopped, from its transcript tail (agy's own rule): the last planner
 * step called no tools, or called swarm_wait and that step's results are in. Null without a transcript.
 * shortcut: ignores agy's background-command exception (a member whose shell still runs shows waiting).
 */
export function idleFromTranscript(tail: string): boolean | null {
  const steps = tail.split("\n").flatMap((line) => {
    try {
      const v: unknown = JSON.parse(line);
      return isRecord(v) ? [v] : [];
    } catch {
      return []; // first line of a tail read is usually cut
    }
  });
  const lastPlan = steps.findLastIndex((s) => s.type === "PLANNER_RESPONSE");
  if (lastPlan < 0) return null;
  const calls = steps[lastPlan]?.tool_calls;
  if (!Array.isArray(calls) || calls.length === 0) return true;
  const waits = calls.some((c) => isRecord(c) && c.name === "swarm_wait");
  return waits && steps.slice(lastPlan + 1).some((s) => s.status === "DONE");
}

function readTail(path: string): string {
  if (!existsSync(path)) return "";
  const size = statSync(path).size;
  const len = Math.min(size, TRANSCRIPT_TAIL_BYTES);
  const buf = Buffer.alloc(len);
  const fd = openSync(path, "r");
  try {
    readSync(fd, buf, 0, len, size - len);
  } finally {
    closeSync(fd);
  }
  return buf.toString("utf8");
}

export function parseAgySwarm(
  id: string,
  membersJson: string,
  boardJsonl: string,
  idleOf: (conversationId: string) => boolean | null = () => null,
): Swarm | null {
  let roster: unknown;
  try {
    roster = JSON.parse(membersJson);
  } catch {
    return null; // members.json mid-write; the next poll reads it whole
  }
  if (!isRecord(roster) || !isRecord(roster.members)) return null;
  const entries = Object.entries(roster.members as Record<string, RosterMember>);
  const names = entries.map(([name]) => name);

  const posts: Post[] = [];
  for (const line of boardJsonl.split("\n")) {
    if (!line.trim()) continue;
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      continue; // a torn last line while agy appends
    }
    if (!isRecord(raw) || typeof raw.agent !== "string" || typeof raw.text !== "string") continue;
    posts.push({
      seq: typeof raw.seq === "number" ? raw.seq : posts.length + 1,
      from: raw.agent,
      to: mentionsOf(raw.text, names, raw.agent),
      text: raw.text,
      time: typeof raw.time === "string" ? raw.time : "",
      brief: raw.kind === "brief",
      channel: typeof raw.channel === "string" && raw.channel !== MAIN_CHANNEL ? raw.channel : "",
    });
  }

  const members: Member[] = entries.map(([name, m]) => ({
    name,
    role: m.role ?? "",
    model: m.model ?? "",
    state: stateOf(m, m.conversation_id ? idleOf(m.conversation_id) : null),
    last: posts.findLast((p) => p.from === name)?.text ?? "",
    agentId: null,
    provider: "antigravity",
    native: false,
    needsYou: false,
  }));
  const coordinator =
    entries.find(([, m]) => /coord/i.test(m.role ?? ""))?.[0] ??
    entries.find(([, m]) => m.conversation_id === id.split(":").pop())?.[0] ??
    names[0] ??
    "coordinator";
  const title = typeof roster.title === "string" && roster.title ? roster.title : "Antigravity swarm";
  // agy's "Needs you": the coordinator stopped on a reply that asks the user something.
  const asks = (m: Member) => m.name === coordinator && m.state === "waiting" && /\?\s*$/.test(m.last.trim());
  return { id, source: "antigravity", title, workspace: AGY_WORKSPACE, coordinator, members: members.map((m) => ({ ...m, needsYou: asks(m) })), posts, canSend: false };
}

function stateOf(m: RosterMember, idle: boolean | null): Member["state"] {
  if (m.killed) return "killed";
  if (idle !== null) return idle ? "waiting" : "working";
  // Without a transcript, agy's own pane also falls back to wake_mode.
  return m.wake_mode === "mentions" || m.wake_mode === "anything" ? "waiting" : "working";
}

function readOrEmpty(path: string): string {
  return existsSync(path) ? readFileSync(path, "utf8") : "";
}

const SAFE_SEGMENT = /^[\w.-]+$/;

/** Conversation dirs under brain/: flat <uuid>, and remote v1/<realm>/<actor>/<id>. */
function conversationDirs(brain: string): string[] {
  const dirs = readdirSync(brain).filter((c) => CONV_ID.test(c)).map((c) => join(brain, c));
  const v1 = join(brain, "v1");
  const sub = (d: string) => (existsSync(d) && statSync(d).isDirectory() ? readdirSync(d).filter((n) => SAFE_SEGMENT.test(n) && n !== "..") : []);
  for (const realm of sub(v1)) for (const actor of sub(join(v1, realm))) for (const leaf of sub(join(v1, realm, actor))) {
    dirs.push(join(v1, realm, actor, leaf));
  }
  return dirs;
}

// shortcut: multi-machine boards (swarm.json anchors read through agy's CLI) are not read.
export function listAgySwarmDirs(root = join(homedir(), ".gemini")): { id: string; dir: string; brain: string }[] {
  if (!existsSync(root)) return [];
  const out: { id: string; dir: string; brain: string }[] = [];
  for (const product of readdirSync(root)) {
    const brain = join(root, product, "brain");
    if (!existsSync(brain) || !statSync(brain).isDirectory()) continue;
    for (const convDir of conversationDirs(brain)) {
      const dir = join(convDir, ".system_generated", "swarm");
      const conv = convDir.slice(brain.length + 1);
      if (existsSync(join(dir, "members.json"))) out.push({ id: `agy:${product}:${conv}`, dir, brain });
    }
  }
  return out;
}

export function readAgySwarms(root?: string, only?: string): Swarm[] {
  return listAgySwarmDirs(root).flatMap(({ id, dir, brain }) => {
    if (only !== undefined && id !== only) return [];
    // Members' conversations are flat uuids beside the coordinator's.
    const idleOf = (conv: string) =>
      CONV_ID.test(conv) ? idleFromTranscript(readTail(join(brain, conv, ".system_generated", "logs", "transcript.jsonl"))) : null;
    const parsed = parseAgySwarm(id, readOrEmpty(join(dir, "members.json")), readOrEmpty(join(dir, "board.jsonl")), idleOf);
    return parsed ? [parsed] : [];
  });
}
