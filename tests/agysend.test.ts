import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { coordinatorConversation, lastExchange, sendToAgy } from "../server/agysend";
import { scratchRoot, sweepScratch } from "./scratch";

const IDLE = "11111111-1111-4111-8111-111111111111";
const BUSY = "22222222-2222-4222-8222-222222222222";
const GONE = "33333333-3333-4333-8333-333333333333";
const BAD = "bad44444-4444-4444-8444-444444444444";
const id = (conv: string) => `agy:antigravity-cli:${conv}`;

const root = scratchRoot("agysend-");
const workspace = join(root, "work");
const logs = join(root, "logs");

beforeAll(() => {
  mkdirSync(workspace);
  mkdirSync(join(root, "antigravity-cli"));
  const db = new DatabaseSync(join(root, "antigravity-cli", "conversation_summaries.db"));
  db.exec("create table conversation_summaries (conversation_id text primary key, workspace_uris text, status text, not_fully_idle numeric)");
  const add = db.prepare("insert into conversation_summaries values (?, ?, ?, ?)");
  const uris = (dir: string) => JSON.stringify([pathToFileURL(dir).href]);
  add.run(IDLE, uris(workspace), "CASCADE_RUN_STATUS_IDLE", 0);
  add.run(BUSY, uris(workspace), "CASCADE_RUN_STATUS_RUNNING", 1);
  add.run(GONE, uris(join(root, "deleted")), "CASCADE_RUN_STATUS_IDLE", 0);
  add.run(BAD, uris(workspace), "CASCADE_RUN_STATUS_IDLE", 0);
  // A text-stored idle flag must read idle, not busy by string truthiness.
  add.run("55555555-5555-4555-8555-555555555555", uris(workspace), "CASCADE_RUN_STATUS_IDLE", "0");
  db.close();
  originalPath = process.env.PATH;
  process.env.PATH = `${join(import.meta.dir, "bin")}${delimiter}${process.env.PATH ?? ""}`;
});

let originalPath: string | undefined;
afterAll(() => {
  // The stand-in must not leak onto PATH for test files sharing this process.
  if (originalPath === undefined) delete process.env.PATH;
  else process.env.PATH = originalPath;
  // `root` above is a bare scratchRoot: delete it instead of leaking a copy per run.
  sweepScratch();
});

test("only agy CLI swarm ids name a coordinator conversation", () => {
  expect(coordinatorConversation(id(IDLE))).toBe(IDLE);
  expect(coordinatorConversation(`agy:antigravity:${IDLE}`)).toBeNull();
  expect(coordinatorConversation("agy:antigravity-cli:../../etc")).toBeNull();
  expect(coordinatorConversation(`paseo:${IDLE}`)).toBeNull();
  expect(coordinatorConversation(`${id(IDLE)}:extra`)).toBeNull();
});

test("a message resumes the coordinator in its workspace and goes in on stdin, not argv", async () => {
  const text = 'ship it, "quoted"\nsecond line';
  await sendToAgy(id(IDLE), text, logs, root);
  expect(readFileSync(join(workspace, "args.txt"), "utf8").split("\n")).toEqual(["-r", IDLE, "--input-format", "stream-json", "--output-format", "stream-json", "-p=", ""]);
  expect(JSON.parse(readFileSync(join(workspace, "stdin.jsonl"), "utf8"))).toEqual({ event: "user", message: { role: "user", content: text } });
  expect(lastExchange(id(IDLE), logs)).toMatchObject({ text, reply: "ok", error: null, working: false });
});

test("agy's own error, a busy or unknown coordinator, and a lost workspace are refused", async () => {
  await expect(sendToAgy(id(BAD), "hi", logs, root)).rejects.toThrow("conversation not found");
  expect(lastExchange(id(BAD), logs)).toMatchObject({ text: "hi", reply: null, error: "conversation not found" });
  expect(lastExchange(id(BUSY), logs)).toBeNull();
  await expect(sendToAgy(id(BUSY), "hi", logs, root)).rejects.toThrow("mid-turn");
  await expect(sendToAgy(id("44444444-4444-4444-8444-444444444444"), "hi", logs, root)).rejects.toThrow("no record");
  await expect(sendToAgy(id(GONE), "hi", logs, root)).rejects.toThrow("workspace folder is gone");
  await expect(sendToAgy(`agy:antigravity:${IDLE}`, "hi", logs, root)).rejects.toThrow("Only Antigravity CLI");
  await expect(sendToAgy(id(IDLE), "hi", logs, join(root, "no-agy-here"))).rejects.toThrow("no record");
});

test("two sends at once start one turn: the second is refused and the log keeps the first", async () => {
  // The claim must land before the first await: if an await slips in ahead of running.set,
  // both calls pass the check, spawn twice, and the second truncates the first's log.
  const settled = await Promise.allSettled([sendToAgy(id(IDLE), "first", logs, root), sendToAgy(id(IDLE), "second", logs, root)]);
  expect(settled.map((s) => s.status)).toEqual(["fulfilled", "rejected"]);
  expect((settled[1] as PromiseRejectedResult).reason.message).toContain("still being handled");
  expect(lastExchange(id(IDLE), logs)).toMatchObject({ text: "first", reply: "ok", error: null, working: false });
});

test("a text-stored idle flag still sends", async () => {
  await sendToAgy(id("55555555-5555-4555-8555-555555555555"), "hi", logs, root);
  // A bare await passing is no verdict: the turn must have reached the stand-in.
  expect(lastExchange(id("55555555-5555-4555-8555-555555555555"), logs)).toMatchObject({ text: "hi", reply: "ok", error: null });
});

test("a send log that is not ours reads as no exchange", () => {
  writeFileSync(join(logs, `${GONE}.jsonl`), '{"event":"result","result":{"status":"SUCCESS","response":"x"}}\n');
  expect(lastExchange(id(GONE), logs)).toBeNull();
});

test("paseo-watch: an oversized finite stuckMs falls back instead of disabling stuck detection", async () => {
  const { buildPaseoSwarmsFromAgents, createPaseoCache } = await import("../server/paseo-watch");
  const { PARENT_LABEL } = await import("../server/paseo");
  const now = Date.parse("2026-12-10T10:00:00Z");
  const mk = (id: string, parent?: string, delta = 1000) => ({
    id, provider: "claude", model: null, title: id, status: parent ? "running" : "idle",
    labels: parent ? { [PARENT_LABEL]: parent } : {}, archivedAt: null, attentionReason: null,
    lastError: undefined, updatedAt: new Date(now - delta).toISOString(), workspace: "p",
  });
  const paseo = {
    agents: {
      ref: (id: string) => ({
        timeline: {
          refetch: async () => ({
            epoch: "e", hasOlder: false, startCursor: null,
            entries: [{ item: { type: "user_message", text: `hi ${id}` }, timestamp: "2026-12-10T09:00:00Z", seqStart: 1, seqEnd: 1 }],
          }),
        },
      }),
    },
  } as never;
  const stale = [mk("root01"), mk("kid001", "root01", 11 * 60 * 1000)];
  // 2**40 (~12.7 days) is finite and safe, so the old durationMs honored it and an 11-minute-idle
  // agent never read stuck; past the setTimeout horizon the span is unarmable config, like spanMs.
  for (const stuckMs of [2 ** 40, Number.MAX_SAFE_INTEGER]) {
    const r = await buildPaseoSwarmsFromAgents(paseo, createPaseoCache(), stale as never, undefined, { now, stuckMs });
    expect(r.swarms[0]?.members.find((m) => m.name.includes("kid001"))?.alert).toBe("stuck");
  }
});

test("paseo-watch: concurrent root builds keep root order and fetch each timeline once", async () => {
  const { buildPaseoSwarmsFromAgents, createPaseoCache } = await import("../server/paseo-watch");
  const { PARENT_LABEL } = await import("../server/paseo");
  const now = Date.parse("2026-12-10T10:00:00Z");
  const mk = (id: string, parent?: string) => ({
    id, provider: "claude", model: null, title: id, status: "idle",
    labels: parent ? { [PARENT_LABEL]: parent } : {}, archivedAt: null, attentionReason: null,
    lastError: undefined, updatedAt: new Date(now - 1000).toISOString(), workspace: "p",
  });
  // Every-job-once counts and a completion gate: the first root's kid settles last,
  // so collecting by completion (push on settle) instead of by index would emit
  // rootB before rootA. One-thread/reference order is the roots array order.
  const counts = new Map<string, number>();
  const inFlight = new Set<string>();
  let maxInFlight = 0;
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
  const paseo = {
    agents: {
      ref: (id: string) => ({
        timeline: {
          refetch: async () => {
            counts.set(id, (counts.get(id) ?? 0) + 1);
            inFlight.add(id);
            maxInFlight = Math.max(maxInFlight, inFlight.size);
            try {
              if (id === "kidA1") await firstGate;
              return {
                epoch: "e", hasOlder: false, startCursor: null,
                entries: [{ item: { type: "user_message", text: `hi ${id}` }, timestamp: "2026-12-10T09:00:00Z", seqStart: 1, seqEnd: 1 }],
              };
            } finally {
              inFlight.delete(id);
            }
          },
        },
      }),
    },
  } as never;
  const agents = [mk("rootA1"), mk("kidA1", "rootA1"), mk("rootB1"), mk("kidB1", "rootB1")];
  const pending = buildPaseoSwarmsFromAgents(paseo, createPaseoCache(), agents as never, undefined, { now });
  await Bun.sleep(20);
  // The gate only proves the concurrent path ran: rootB fetches finished while
  // rootA's kid was still held, and all four fetches were started.
  expect(maxInFlight).toBeGreaterThan(1);
  expect([...counts.keys()].sort()).toEqual(["kidA1", "kidB1", "rootA1", "rootB1"]);
  releaseFirst();
  const r = await pending;
  expect(r.swarms.map((s) => s.id)).toEqual(["paseo:rootA1", "paseo:rootB1"]);
  for (const a of agents) expect(counts.get(a.id), a.id).toBe(1);
  expect(r.swarms.flatMap((s) => s.posts.map((p) => p.text))).toContain("hi kidB1");
});

test("paseo-watch: a throwing timeline fetch settles its claim instead of leaking it", async () => {
  const { buildPaseoSwarmsFromAgents, createPaseoCache, timelineOf } = await import("../server/paseo-watch");
  const { PARENT_LABEL } = await import("../server/paseo");
  const now = Date.parse("2026-12-10T10:00:00Z");
  let calls = 0;
  const paseo = {
    agents: {
      ref: (id: string) => ({
        timeline: {
          refetch: async () => {
            calls++;
            if (calls === 1) throw new Error("boom");
            return {
              epoch: "e", hasOlder: false, startCursor: null,
              entries: [{ item: { type: "user_message", text: `hi ${id}` }, timestamp: "2026-12-10T09:00:00Z", seqStart: 1, seqEnd: 1 }],
            };
          },
        },
      }),
    },
  } as never;
  const cache = createPaseoCache();
  // timelineOf: the throw must settle the timeline claim (no leaked outstanding entry)
  // and clear the in-flight registration, so the retry refetches instead of joining a
  // dead fetch or leaking GuardedMap bookkeeping for the watch's lifetime.
  await expect(timelineOf(paseo, cache, { id: "a1", updatedAt: "v1" })).rejects.toThrow("boom");
  expect(cache.inflight.size).toBe(0);
  expect(await timelineOf(paseo, cache, { id: "a1", updatedAt: "v1" })).toHaveLength(1);
  expect(calls).toBe(2);
  // buildPaseoSwarmsFromAgents: a throwing member fetch must settle the built claim too,
  // or every rebuild of the root leaks one outstanding claim.
  const cache2 = createPaseoCache();
  const mk = (id: string, parent?: string) => ({
    id, provider: "claude", model: null, title: id, status: parent ? "running" : "idle",
    labels: parent ? { [PARENT_LABEL]: parent } : {}, archivedAt: null, attentionReason: null,
    lastError: undefined, updatedAt: new Date(now - 1000).toISOString(), workspace: "p",
  });
  const agents = [mk("root01"), mk("kid001", "root01")];
  let builds = 0;
  const flaky = {
    agents: {
      ref: (id: string) => ({
        timeline: {
          refetch: async () => {
            builds++;
            if (builds === 1) throw new Error("fetch boom");
            return {
              epoch: "e", hasOlder: false, startCursor: null,
              entries: [{ item: { type: "user_message", text: `hi ${id}` }, timestamp: "2026-12-10T09:00:00Z", seqStart: 1, seqEnd: 1 }],
            };
          },
        },
      }),
    },
  } as never;
  await expect(buildPaseoSwarmsFromAgents(flaky, cache2, agents as never, undefined, { now })).rejects.toThrow("fetch boom");
  expect(cache2.inflight.size).toBe(0);
  const rebuilt = await buildPaseoSwarmsFromAgents(flaky, cache2, agents as never, undefined, { now });
  expect(rebuilt.swarms.map((s) => s.id)).toEqual(["paseo:root01"]);
  // The unchanged rebuild hits the cached swarm object (no double-settle breakage).
  const again = await buildPaseoSwarmsFromAgents(flaky, cache2, agents as never, undefined, { now });
  expect(again.swarms[0]).toBe(rebuilt.swarms[0]);
});

test("a corrupt summaries file reads as no record, not a raw sqlite error", async () => {
  const badRoot = join(root, "corrupt-root");
  mkdirSync(join(badRoot, "antigravity-cli"), { recursive: true });
  writeFileSync(join(badRoot, "antigravity-cli", "conversation_summaries.db"), "");
  await expect(sendToAgy(id(IDLE), "hi", logs, badRoot)).rejects.toThrow("no record");
});

test("a summaries file locked by agy's write still sends once the write lands", async () => {
  const lockRoot = join(root, "locked-root");
  mkdirSync(join(lockRoot, "antigravity-cli"), { recursive: true });
  const dbPath = join(lockRoot, "antigravity-cli", "conversation_summaries.db");
  const setup = new DatabaseSync(dbPath);
  setup.exec("create table conversation_summaries (conversation_id text primary key, workspace_uris text, status text, not_fully_idle numeric)");
  setup.prepare("insert into conversation_summaries values (?, ?, ?, ?)").run(IDLE, JSON.stringify([pathToFileURL(workspace).href]), "CASCADE_RUN_STATUS_IDLE", 0);
  setup.close();
  const writer = new DatabaseSync(dbPath);
  writer.exec("BEGIN EXCLUSIVE");
  writer.prepare("update conversation_summaries set status = status where conversation_id = ?").run(IDLE);
  const send = sendToAgy(id(IDLE), "after lock", join(root, "locked-logs"), lockRoot);
  await Bun.sleep(300);
  writer.exec("COMMIT");
  writer.close();
  await expect(send).resolves.toBeUndefined();
  expect(lastExchange(id(IDLE), join(root, "locked-logs"))).toMatchObject({ text: "after lock", reply: "ok", error: null });
});

test("a summaries file still locked after the wait refuses as busy, not as no record", async () => {
  const stuckRoot = join(root, "stuck-root");
  mkdirSync(join(stuckRoot, "antigravity-cli"), { recursive: true });
  const dbPath = join(stuckRoot, "antigravity-cli", "conversation_summaries.db");
  const setup = new DatabaseSync(dbPath);
  setup.exec("create table conversation_summaries (conversation_id text primary key, workspace_uris text, status text, not_fully_idle numeric)");
  setup.prepare("insert into conversation_summaries values (?, ?, ?, ?)").run(IDLE, JSON.stringify([pathToFileURL(workspace).href]), "CASCADE_RUN_STATUS_IDLE", 0);
  setup.close();
  const writer = new DatabaseSync(dbPath);
  writer.exec("BEGIN EXCLUSIVE");
  writer.prepare("update conversation_summaries set status = status where conversation_id = ?").run(IDLE);
  try {
    await expect(sendToAgy(id(IDLE), "hi", join(root, "stuck-logs"), stuckRoot)).rejects.toThrow("mid-turn");
  } finally {
    writer.exec("ROLLBACK");
    writer.close();
  }
});

test("duplicate summary rows cannot let an idle row hide a running one", async () => {
  const dupRoot = join(root, "dup-root");
  mkdirSync(join(dupRoot, "antigravity-cli"), { recursive: true });
  const dbPath = join(dupRoot, "antigravity-cli", "conversation_summaries.db");
  const mk = (rows: Array<[string, number]>) => {
    const db = new DatabaseSync(dbPath);
    db.exec("drop table if exists conversation_summaries");
    db.exec("create table conversation_summaries (conversation_id text, workspace_uris text, status text, not_fully_idle numeric)");
    const ins = db.prepare("insert into conversation_summaries values (?, ?, ?, ?)");
    for (const [status, idle] of rows) ins.run(IDLE, JSON.stringify([pathToFileURL(workspace).href]), status, idle);
    db.close();
  };
  mk([["CASCADE_RUN_STATUS_IDLE", 0], ["CASCADE_RUN_STATUS_RUNNING", 1]]);
  await expect(sendToAgy(id(IDLE), "hi", join(root, "dup-logs"), dupRoot)).rejects.toThrow("mid-turn");
  mk([["CASCADE_RUN_STATUS_RUNNING", 1], ["CASCADE_RUN_STATUS_IDLE", 0]]);
  await expect(sendToAgy(id(IDLE), "hi", join(root, "dup-logs"), dupRoot)).rejects.toThrow("mid-turn");
  mk([["CASCADE_RUN_STATUS_IDLE", 0], ["CASCADE_RUN_STATUS_IDLE", 0]]);
  await sendToAgy(id(IDLE), "dup ok", join(root, "dup-logs"), dupRoot);
  expect(lastExchange(id(IDLE), join(root, "dup-logs"))).toMatchObject({ text: "dup ok", reply: "ok", error: null });
  mkdirSync(join(root, "other-work"), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec("delete from conversation_summaries");
  const ins = db.prepare("insert into conversation_summaries values (?, ?, ?, ?)");
  ins.run(IDLE, JSON.stringify([pathToFileURL(workspace).href]), "CASCADE_RUN_STATUS_IDLE", 0);
  ins.run(IDLE, JSON.stringify([pathToFileURL(join(root, "other-work")).href]), "CASCADE_RUN_STATUS_IDLE", 0);
  db.close();
  await expect(sendToAgy(id(IDLE), "hi", join(root, "dup-logs"), dupRoot)).rejects.toThrow("mid-turn");
});
