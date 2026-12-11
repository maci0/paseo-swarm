import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Swarm } from "../shared/swarm";
import { type AgySwarmUpdate, watchAgyList, watchAgySwarm } from "../server/agy-watch";

const scratchRoots: string[] = [];

function makeRoot(): string {
  // .scratch/ is gitignored, so a clean checkout has no parent dir for mkdtempSync.
  mkdirSync(join(import.meta.dir, "../.scratch"), { recursive: true });
  const dir = mkdtempSync(join(import.meta.dir, "../.scratch/watch-"));
  scratchRoots.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of scratchRoots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const COORD = "11111111-1111-4111-8111-111111111111";
const WORKER = "22222222-2222-4222-8222-222222222222";
const SWARM_ID = `agy:antigravity-cli:${COORD}`;

function writeSwarmFixture(root: string, conv: string, title: string, workerConv = WORKER) {
  const brain = join(root, "antigravity-cli", "brain");
  const dir = join(brain, conv, ".system_generated", "swarm");
  const logs = join(brain, workerConv, ".system_generated", "logs");
  mkdirSync(dir, { recursive: true });
  mkdirSync(logs, { recursive: true });
  writeFileSync(
    join(dir, "members.json"),
    JSON.stringify({
      title,
      members: {
        coordinator: { conversation_id: conv, model: "m1", role: "Coordinator", wake_mode: "mentions" },
        worker: { conversation_id: workerConv, model: "m1", wake_mode: "working" },
      },
    }),
  );
  writeFileSync(
    join(dir, "board.jsonl"),
    `${JSON.stringify({ seq: 1, agent: "coordinator", text: "@worker start", time: "2026-12-10 10:00:00", kind: "brief" })}\n`,
  );
  // Idle transcript for worker by default (finished turn, no tool calls).
  writeFileSync(join(logs, "transcript.jsonl"), `${JSON.stringify({ type: "PLANNER_RESPONSE", tool_calls: [] })}\n`);
  return { brain, dir, logs };
}

async function waitFor(cond: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for condition");
    await Bun.sleep(15);
  }
}

test("watchAgySwarm pushes on file change, does zero reads when unchanged, and stops watching on cleanup", async () => {
  const root = makeRoot();
  const { dir, logs } = writeSwarmFixture(root, COORD, "alpha");
  const updates: AgySwarmUpdate[] = [];
  let reads = 0;

  const stop = watchAgySwarm(SWARM_ID, (u) => updates.push(u), {
    root,
    debounceMs: 20,
    onRead: () => {
      reads++;
    },
  });

  try {
    expect(updates).toHaveLength(1);
    expect(updates[0]?.swarm?.posts).toHaveLength(1);
    expect(reads).toBe(1);

    // Unchanged swarm: no reads and no pushes over a quiet window.
    await Bun.sleep(250);
    expect(reads).toBe(1);
    expect(updates).toHaveLength(1);

    // Append a board post: change reaches the subscriber.
    writeFileSync(
      join(dir, "board.jsonl"),
      [
        { seq: 1, agent: "coordinator", text: "@worker start", time: "2026-12-10 10:00:00", kind: "brief" },
        { seq: 2, agent: "worker", text: "[done] @coordinator ready", time: "2026-12-10 10:01:00" },
      ]
        .map((l) => JSON.stringify(l))
        .join("\n") + "\n",
    );
    await waitFor(() => updates.length >= 2);
    expect(updates.at(-1)?.swarm?.posts).toHaveLength(2);
    const readsAfterBoard = reads;

    // Update worker transcript to working: reaches the subscriber too.
    writeFileSync(
      join(logs, "transcript.jsonl"),
      `${JSON.stringify({ type: "PLANNER_RESPONSE", tool_calls: [{ name: "read_file", args: { Path: "/a/b.ts" } }] })}\n`,
    );
    await waitFor(() => updates.at(-1)?.swarm?.members.find((m) => m.name === "worker")?.state === "working");
    expect(updates.at(-1)?.swarm?.members.find((m) => m.name === "worker")?.activity).toBe("Read b.ts");
    expect(reads).toBeGreaterThan(readsAfterBoard);
  } finally {
    stop();
  }

  // After stop(), further file changes cause zero reads.
  const readsAtStop = reads;
  const countAtStop = updates.length;
  writeFileSync(join(dir, "board.jsonl"), "");
  await Bun.sleep(150);
  expect(reads).toBe(readsAtStop);
  expect(updates.length).toBe(countAtStop);
});

test("watchAgySwarm raises stuck alert at its deadline with no file change", async () => {
  const root = makeRoot();
  const { logs } = writeSwarmFixture(root, COORD, "stuck-check");
  // Active tool call so idle === false (working).
  writeFileSync(
    join(logs, "transcript.jsonl"),
    `${JSON.stringify({ type: "PLANNER_RESPONSE", tool_calls: [{ name: "read_file", args: { Path: "/x.ts" } }] })}\n`,
  );

  const updates: AgySwarmUpdate[] = [];
  let reads = 0;
  const stop = watchAgySwarm(SWARM_ID, (u) => updates.push(u), {
    root,
    debounceMs: 20,
    stuckMs: 120,
    onRead: () => {
      reads++;
    },
  });

  try {
    expect(updates).toHaveLength(1);
    expect(updates[0]?.swarm?.members.find((m) => m.name === "worker")?.alert).toBeNull();
    // No file write happens; the single deadline timer fires and marks the worker stuck.
    await waitFor(() => updates.at(-1)?.swarm?.members.find((m) => m.name === "worker")?.alert === "stuck", 1500);
    const readsAtStuck = reads;
    // Once stuck, no further timers run.
    await Bun.sleep(250);
    expect(reads).toBe(readsAtStuck);
  } finally {
    stop();
  }
});

test("watchAgySwarm raises settled tool-error alert at its deadline with no file change", async () => {
  const root = makeRoot();
  const { logs } = writeSwarmFixture(root, COORD, "settle-check");
  writeFileSync(
    join(logs, "transcript.jsonl"),
    [
      { type: "PLANNER_RESPONSE", tool_calls: [{ name: "run_command" }] },
      { type: "TOOL_RESULT", status: "ERROR", error: "429 quota exceeded" },
    ]
      .map((l) => JSON.stringify(l))
      .join("\n") + "\n",
  );

  const updates: AgySwarmUpdate[] = [];
  const stop = watchAgySwarm(SWARM_ID, (u) => updates.push(u), {
    root,
    debounceMs: 20,
    settleMs: 120,
    stuckMs: 5000,
  });

  try {
    expect(updates[0]?.swarm?.members.find((m) => m.name === "worker")?.alert).toBeNull();
    await waitFor(() => updates.at(-1)?.swarm?.members.find((m) => m.name === "worker")?.alert === "quota", 1500);
  } finally {
    stop();
  }
});

test("watchAgyList scans once, does zero reads while idle, and discovers new swarms", async () => {
  const root = makeRoot();
  writeSwarmFixture(root, COORD, "first");
  // Unrelated non-swarm conversation folders that must never be re-scanned.
  for (let i = 0; i < 10; i++) {
    mkdirSync(join(root, "antigravity-cli", "brain", `00000000-0000-4000-8000-00000000000${i}`), { recursive: true });
  }

  let scans = 0;
  const readIds: string[] = [];
  const snapshots: Swarm[][] = [];

  const stop = watchAgyList((list) => snapshots.push(list), {
    root,
    debounceMs: 20,
    onScan: () => {
      scans++;
    },
    onRead: (id) => readIds.push(id),
  });

  try {
    expect(scans).toBe(1);
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]?.map((s) => s.title)).toEqual(["first"]);

    // Quiet window: zero scans and zero reads.
    const readsBefore = readIds.length;
    await Bun.sleep(250);
    expect(scans).toBe(1);
    expect(readIds.length).toBe(readsBefore);

    // Create a brand new swarm conversation under brain/.
    const secondConv = "33333333-3333-4333-8333-333333333333";
    const secondWorker = "44444444-4444-4444-8444-444444444444";
    writeSwarmFixture(root, secondConv, "second", secondWorker);

    await waitFor(() => (snapshots.at(-1)?.length ?? 0) === 2);
    expect(snapshots.at(-1)?.map((s) => s.title).sort()).toEqual(["first", "second"]);
    // Discovery did not trigger another full brain scan.
    expect(scans).toBe(1);
  } finally {
    stop();
  }
});
