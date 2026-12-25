import { mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { inspectAgySwarm, parseAgySwarm } from "../server/agy";
import { scratchRoot } from "./scratch";

/** Whom one board post by `from` calls, in a roster of `names`. */
export function postMentions(text: string, names: readonly string[], from: string): { to: string[]; all: boolean } {
  const roster = JSON.stringify({ members: Object.fromEntries(names.map((n) => [n, { role: "worker" }])) });
  const post = parseAgySwarm("x", roster, JSON.stringify({ seq: 1, agent: from, text }))!.posts[0]!;
  return { to: post.to, all: post.all };
}

/** The alert of a worker per transcript, last written `age` ms before the read; one swarm read serves all. */
export function transcriptAlerts(cases: readonly { tail: string; age?: number }[]): (string | null)[] {
  const root = scratchRoot("alerts-");
  try {
    const dir = join(root, "swarm");
    const brain = join(root, "brain");
    mkdirSync(dir);
    const now = 1_700_000_100_000;
    const members = cases.map(({ tail, age = 0 }, i) => {
      const conv = `${String(i).padStart(8, "0")}-1111-4111-8111-111111111111`;
      const logs = join(brain, conv, ".system_generated", "logs");
      mkdirSync(logs, { recursive: true });
      writeFileSync(join(logs, "transcript.jsonl"), tail);
      const at = new Date(now - age);
      utimesSync(join(logs, "transcript.jsonl"), at, at);
      return [`m${i}`, { role: "worker", conversation_id: conv }] as const;
    });
    writeFileSync(join(dir, "members.json"), JSON.stringify({ members: Object.fromEntries(members) }));
    return inspectAgySwarm({ id: "agy:antigravity:x", dir, brain }, now).swarm!.members.map((m) => m.alert);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
