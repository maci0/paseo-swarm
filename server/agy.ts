// Antigravity (`agy` / the app) native swarms, read from the files its own Swarm pane reads:
// <appData>/brain/<coordinatorConv>/.system_generated/swarm/{members.json,board.jsonl}
// with appData = each ~/.gemini/<product> that has a brain/ dir.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Member, Post, Swarm } from "../shared/swarm";

const CONV_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NAME_CHAR = /[\w-]/;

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

export function parseAgySwarm(id: string, membersJson: string, boardJsonl: string): Swarm | null {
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
    });
  }

  const members: Member[] = entries.map(([name, m]) => ({
    name,
    role: m.role ?? "",
    model: m.model ?? "",
    // Without the transcript, agy's own pane also falls back to wake_mode.
    state: m.killed ? "killed" : m.wake_mode === "mentions" || m.wake_mode === "anything" ? "waiting" : "working",
    last: posts.findLast((p) => p.from === name)?.text ?? "",
    agentId: null,
  }));
  const coordinator =
    entries.find(([, m]) => /coord/i.test(m.role ?? ""))?.[0] ??
    entries.find(([, m]) => m.conversation_id === id.split(":").pop())?.[0] ??
    names[0] ??
    "coordinator";
  const title = typeof roster.title === "string" && roster.title ? roster.title : "Antigravity swarm";
  return { id, source: "antigravity", title, coordinator, members, posts };
}

function readOrEmpty(path: string): string {
  return existsSync(path) ? readFileSync(path, "utf8") : "";
}

// shortcut: only flat brain/<uuid> conversations; remote brain/v1/<realm>/<actor>/<id> dirs are skipped.
export function listAgySwarmDirs(root = join(homedir(), ".gemini")): { id: string; dir: string }[] {
  if (!existsSync(root)) return [];
  const out: { id: string; dir: string }[] = [];
  for (const product of readdirSync(root)) {
    const brain = join(root, product, "brain");
    if (!existsSync(brain) || !statSync(brain).isDirectory()) continue;
    for (const conv of readdirSync(brain)) {
      if (!CONV_ID.test(conv)) continue;
      const dir = join(brain, conv, ".system_generated", "swarm");
      if (existsSync(join(dir, "members.json"))) out.push({ id: `agy:${product}:${conv}`, dir });
    }
  }
  return out;
}

export function readAgySwarms(root?: string): Swarm[] {
  return listAgySwarmDirs(root).flatMap(({ id, dir }) => {
    const parsed = parseAgySwarm(id, readOrEmpty(join(dir, "members.json")), readOrEmpty(join(dir, "board.jsonl")));
    return parsed ? [parsed] : [];
  });
}
