import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { uptime } from "node:os";
import { delimiter, join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { coordinatorConversation, lastExchange, sendToAgy } from "../server/agysend";
import { captureErrors, scratchRoot, sweepScratch, waitFor } from "./scratch";

const IDLE = "11111111-1111-4111-8111-111111111111";
const BUSY = "22222222-2222-4222-8222-222222222222";
const GONE = "33333333-3333-4333-8333-333333333333";
const NO_DIR = "33333333-3333-4333-8333-333333333334";
const BAD = "bad44444-4444-4444-8444-444444444444";
const id = (conv: string) => `agy:antigravity-cli:${conv}`;

const root = scratchRoot("agysend-");
const workspace = join(root, "work");
const logs = join(root, "logs");

beforeAll(() => {
  mkdirSync(workspace);
  mkdirSync(join(root, "antigravity-cli"));
  const db = new DatabaseSync(join(root, "antigravity-cli", "conversation_summaries.db"));
  db.exec("create table conversation_summaries (conversation_id text primary key, workspace_uris text, status text, not_fully_idle numeric, last_modified_time text not null default '')");
  const add = db.prepare("insert into conversation_summaries (conversation_id, workspace_uris, status, not_fully_idle) values (?, ?, ?, ?)");
  const uris = (dir: string) => JSON.stringify([pathToFileURL(dir).href]);
  add.run(IDLE, uris(workspace), "CASCADE_RUN_STATUS_IDLE", 0);
  add.run(BUSY, uris(workspace), "CASCADE_RUN_STATUS_RUNNING", 1);
  add.run(GONE, uris(join(root, "deleted")), "CASCADE_RUN_STATUS_IDLE", 0);
  add.run(NO_DIR, "[]", "CASCADE_RUN_STATUS_IDLE", 0);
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

test.serial("a message resumes the coordinator in its workspace and goes in on stdin, not argv", async () => {
  const text = 'ship it, "quoted"\nsecond line';
  await sendToAgy(id(IDLE), text, logs, root);
  expect(readFileSync(join(workspace, "args.txt"), "utf8").split("\n")).toEqual(["-r", IDLE, "--input-format", "stream-json", "--output-format", "stream-json", "-p=", ""]);
  expect(JSON.parse(readFileSync(join(workspace, "stdin.jsonl"), "utf8"))).toEqual({ event: "user", message: { role: "user", content: text } });
  expect(lastExchange(id(IDLE), logs)).toMatchObject({ text, reply: "ok", error: null, working: false });
});

test.serial("an empty agy status is a stopped conversation once it has been quiet, and busy before that", async () => {
  // agy leaves status '' on conversations it never loaded again; it stores times as "YYYY-MM-DD HH:MM:SS.nnnnnnnnn+00:00".
  const stamp = (msAgo: number) => new Date(Date.now() - msAgo).toISOString().replace("T", " ").replace("Z", "308818+00:00");
  const rowAt = (conv: string, time: string, notIdle: number) => {
    const db = new DatabaseSync(join(root, "antigravity-cli", "conversation_summaries.db"));
    try {
      db.prepare("insert or replace into conversation_summaries (conversation_id, workspace_uris, status, not_fully_idle, last_modified_time) values (?, ?, '', ?, ?)")
        .run(conv, JSON.stringify([pathToFileURL(workspace).href]), notIdle, time);
    } finally {
      db.close();
    }
  };
  const conv = "66666666-6666-4666-8666-666666666666";
  for (const [time, notIdle] of [[stamp(60_000), 0], [stamp(3_600_000), 1], ["0001-01-01 00:00:00+00:00", 0], ["", 0]] as const) {
    rowAt(conv, time, notIdle);
    await expect(sendToAgy(id(conv), "hi", logs, root)).rejects.toThrow("mid-turn");
  }
  rowAt(conv, stamp(3_600_000), 0);
  await sendToAgy(id(conv), "hi", logs, root);
  expect(lastExchange(id(conv), logs)).toMatchObject({ text: "hi", reply: "ok", error: null });
});

test("a reply longer than 64 KB is still the reply", () => {
  const conv = "77777777-7777-4777-8777-777777777778";
  mkdirSync(logs, { recursive: true });
  const line = (v: unknown) => `${JSON.stringify(v)}\n`;
  writeFileSync(
    join(logs, `${conv}.jsonl`),
    line({ event: "sent", text: "report", at: Date.now() }) + line({ event: "result", result: { status: "SUCCESS", response: `start ${"x".repeat(200_000)}` } }),
  );
  const got = lastExchange(id(conv), logs);
  expect(got?.error).toBeNull();
  expect(got?.reply?.startsWith("start xxx")).toBe(true);
});

test.serial("agy's own error, a busy or unknown coordinator, and a lost workspace are refused", async () => {
  await expect(sendToAgy(id(BAD), "hi", logs, root)).rejects.toThrow("conversation not found");
  expect(lastExchange(id(BAD), logs)).toMatchObject({ text: "hi", reply: null, error: "conversation not found" });
  expect(lastExchange(id(BUSY), logs)).toBeNull();
  await expect(sendToAgy(id(BUSY), "hi", logs, root)).rejects.toThrow("mid-turn");
  await expect(sendToAgy(id("44444444-4444-4444-8444-444444444444"), "hi", logs, root)).rejects.toThrow("no record");
  await expect(sendToAgy(id(GONE), "hi", logs, root)).rejects.toThrow("workspace folder is gone");
  await expect(sendToAgy(id(NO_DIR), "hi", logs, root)).rejects.toThrow("recorded no local workspace");
  await expect(sendToAgy(`agy:antigravity:${IDLE}`, "hi", logs, root)).rejects.toThrow("Only Antigravity CLI");
  await expect(sendToAgy(id(IDLE), "hi", logs, join(root, "no-agy-here"))).rejects.toThrow("no record");
});

// Serial: sends into the shared `logs` dir and stand-in `workspace` every
// other serial send test reads; left non-serial it ran concurrently with
// those siblings, whose in-flight send held the same conversation claim —
// this test's first send was then refused "still being handled" (or a
// sibling read this turn's log) instead of deciding the claim race alone.
test.serial("two sends at once start one turn: the second is refused and the log keeps the first", async () => {
  // The claim must land before the first await: if an await slips in ahead of running.set,
  // both calls pass the check, spawn twice, and the second truncates the first's log.
  const settled = await Promise.allSettled([sendToAgy(id(IDLE), "first", logs, root), sendToAgy(id(IDLE), "second", logs, root)]);
  expect(settled.map((s) => s.status)).toEqual(["fulfilled", "rejected"]);
  expect((settled[1] as PromiseRejectedResult).reason.message).toContain("still being handled");
  expect(lastExchange(id(IDLE), logs)).toMatchObject({ text: "first", reply: "ok", error: null, working: false });
});

test.serial("a send creates the send-log directory owner-only (claim before the log stage)", async () => {
  // claimLock creates the log dir before sendClaimed's 0700 mkdir: the claim
  // path must already be 0700, since mkdir mode applies only on create and
  // the log tail (sent text, replies) lands in this directory.
  const modeLogs = join(root, "mode-logs");
  await sendToAgy(id(IDLE), "mode ok", modeLogs, root);
  expect(statSync(modeLogs).mode & 0o777).toBe(0o700);
});

test.serial("a text-stored idle flag still sends", async () => {
  await sendToAgy(id("55555555-5555-4555-8555-555555555555"), "hi", logs, root);
  // A bare await passing is no verdict: the turn must have reached the stand-in.
  expect(lastExchange(id("55555555-5555-4555-8555-555555555555"), logs)).toMatchObject({ text: "hi", reply: "ok", error: null });
});

test.serial("a lock left by a holder that crashed before naming its pid does not wedge sends", async () => {
  // claimLock creates the lock O_EXCL, then writeSyncs the pid. A crash in
  // between leaves an empty file (a torn write, garbage): neither names a
  // live holder, so the entry is stale and must be reclaimed — previously
  // a non-pid stamp refused forever, wedging every send to that coordinator.
  // A live holder's lock still refuses and survives untouched.
  const lockLogs = join(root, "lock-logs");
  mkdirSync(lockLogs, { recursive: true });
  const lockPath = join(lockLogs, `${IDLE}.lock`);
  writeFileSync(lockPath, "");
  await sendToAgy(id(IDLE), "after empty lock", lockLogs, root);
  expect(lastExchange(id(IDLE), lockLogs)).toMatchObject({ text: "after empty lock", reply: "ok", error: null });
  expect(existsSync(lockPath)).toBe(false);
  writeFileSync(lockPath, "garbage\n");
  await sendToAgy(id(IDLE), "after garbage lock", lockLogs, root);
  expect(lastExchange(id(IDLE), lockLogs)).toMatchObject({ text: "after garbage lock", reply: "ok", error: null });
  expect(existsSync(lockPath)).toBe(false);
  writeFileSync(lockPath, `${process.pid}\n`);
  await expect(sendToAgy(id(IDLE), "hi", lockLogs, root)).rejects.toThrow("still being handled");
  expect(readFileSync(lockPath, "utf8")).toBe(`${process.pid}\n`);
  writeFileSync(lockPath, "999999999\n");
  await sendToAgy(id(IDLE), "after dead lock", lockLogs, root);
  expect(lastExchange(id(IDLE), lockLogs)).toMatchObject({ text: "after dead lock", reply: "ok", error: null });
});

test.serial("a send refused before the log stage never truncates the previous turn's log", async () => {
  // The log is replaced by rename, never truncated in place, and a refusal in
  // workspaceOf precedes the stage entirely: the previous turn's record must
  // survive a refused send intact instead of reading as no exchange.
  await sendToAgy(id(IDLE), "keep me", logs, root);
  expect(lastExchange(id(IDLE), logs)).toMatchObject({ text: "keep me", reply: "ok", error: null });
  await expect(sendToAgy(id("44444444-4444-4444-8444-444444444444"), "hi", logs, root)).rejects.toThrow("no record");
  await expect(sendToAgy(id(BUSY), "hi", logs, root)).rejects.toThrow("mid-turn");
  expect(lastExchange(id(IDLE), logs)).toMatchObject({ text: "keep me", reply: "ok", error: null });
  expect(readFileSync(join(logs, `${IDLE}.jsonl`), "utf8").split("\n")[0]).toContain('"keep me"');
});

// Serial: writes into the shared `logs` dir other send tests read; under
// --concurrent a sibling's send creates that dir, and this write raced it
// (ENOENT before the dir existed) when randomized ahead of every send.
test.serial("a send log that is not ours reads as no exchange", () => {
  mkdirSync(logs, { recursive: true });
  writeFileSync(join(logs, `${GONE}.jsonl`), '{"event":"result","result":{"status":"SUCCESS","response":"x"}}\n');
  expect(lastExchange(id(GONE), logs)).toBeNull();
});

test("embed-art chunks carry a valid zlib CRC32 (independent reference)", async () => {
  // scripts/embed-art.ts replaced a byte-at-a-time CRC with a table lookup
  // ("measured ~20x ... output bytes identical") — §6 owes a rerun proof.
  // The shipped PNG chunks are that proof surface: every emitted chunk's
  // stored CRC must equal node:zlib's crc32 over type+data, an independent
  // implementation. A table typo would corrupt every halved backdrop's CRC
  // while raster/PLTE checks still passed.
  const { crc32: zlibCrc32 } = await import("node:zlib");
  const { BEDS, ART } = await import("../server/art");
  const check = (bytes: Buffer, name: string) => {
    expect(bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), name).toBe(true);
    let chunks = 0;
    // Name the break: a walk that ends by running out of bytes (truncated
    // artifact, or a garbage length jumping past the end) without ever
    // seeing IEND must fail, not pass on the chunk count alone — a valid
    // 3-chunk prefix with no IEND cleared the old count-only verdict.
    let sawIend = false;
    for (let i = 8; i + 12 <= bytes.length; ) {
      const start = i;
      const len = bytes.readUInt32BE(i);
      // A declared length that overruns the buffer is a truncated/corrupt
      // artifact, not a chunk: readUInt32BE past the end would throw a raw
      // RangeError, and subarray would clamp the CRC range silently.
      expect(i + 12 + len <= bytes.length, `${name} chunk@${start} len ${len} overruns ${bytes.length}`).toBe(true);
      const stored = bytes.readUInt32BE(i + 8 + len);
      const computed = zlibCrc32(bytes.subarray(i + 4, i + 8 + len)) >>> 0;
      expect(stored, `${name} chunk@${start}`).toBe(computed);
      chunks++;
      i += 12 + len;
      if (bytes.toString("ascii", start + 4, start + 8) === "IEND") {
        sawIend = true;
        break;
      }
    }
    expect(sawIend, name).toBe(true);
    expect(chunks, name).toBeGreaterThan(2);
  };
  for (const name of ["camp", "inn"] as const) {
    check(Buffer.from(BEDS[name]!.uri.slice("data:image/png;base64,".length), "base64"), name);
  }
  // Sheets halve like the backdrops; volatile chunks (halvePalettedPng:
  // tIME + tEXt/iTXt/zTXt) still never survive, so the same pixels embed
  // identically whatever wall-clock/host a tool stamped. Pin every sheet so the
  // check proves byte-identity of the concurrent Promise.all read path too,
  // not just the backdrop path or one sheet. Every sheet now rides the same
  // halving as the backdrops (frameH 96 -> 48; odd frame widths drop their
  // transparent trailing column first — the exact-raster proof is the
  // all-sheets test in tests/art.test.ts), so here pin the shipped geometry
  // against the source and let that proof pin the pixels.
  const { readdirSync } = await import("node:fs");
  const grids = JSON.parse(readFileSync(join(import.meta.dir, "..", "assets", "art", "sheets.json"), "utf8")) as Record<string, [number, number]>;
  for (const file of readdirSync(join(import.meta.dir, "..", "assets", "art")).filter((f) => f.endsWith(".png")).sort()) {
    const name = file.slice(0, -4);
    if (name === "camp" || name === "inn") continue;
    const bytes = Buffer.from(ART[name]!.uri.slice("data:image/png;base64,".length), "base64");
    const source = readFileSync(join(import.meta.dir, "..", "assets", "art", file));
    // A source volatile chunk (none today) must not survive into the artifact.
    expect(bytes.includes(Buffer.from("tIME")), `${name} shipped without tIME`).toBe(false);
    expect(bytes.includes(Buffer.from("tEXt")), `${name} shipped without tEXt`).toBe(false);
    const [rows, cols] = grids[name] ?? [1, 1];
    const srcW = source.readUInt32BE(16);
    const srcH = source.readUInt32BE(20);
    // Mirror embed-art's odd-frame guard exactly (width % cols === 0, frameW odd,
    // frameW > 1): a bare (srcW/cols)%2 oracle mints a fractional or zero width for
    // frameW 1 (4x4: oracle 0, halved 2) and non-divisible grids, failing a correct
    // artifact instead of a corrupt one.
    const frameW0 = cols > 0 ? srcW / cols : 0;
    const oddFrameW = cols > 0 && srcW % cols === 0 && frameW0 % 2 === 1 && frameW0 > 1;
    const embeddedW = oddFrameW ? (srcW - cols) / 2 : srcW / 2;
    expect([bytes.readUInt32BE(16), bytes.readUInt32BE(20)], name).toEqual([embeddedW, srcH / 2]);
    expect([ART[name]!.rows, ART[name]!.cols, ART[name]!.frameW, ART[name]!.frameH], name).toEqual([
      rows,
      cols,
      embeddedW / cols,
      srcH / 2 / rows,
    ]);
    check(bytes, name);
  }
  // Known-answer vector for the reference itself (CRC-32/ISO-HDLC):
  // "123456789" -> 0xCBF43926. A reference that cannot reproduce itself
  // decides nothing.
  expect(zlibCrc32(Buffer.from("123456789")) >>> 0).toBe(0xcbf43926);
});

test("paseo-watch: an oversized finite stuckMs falls back instead of disabling stuck detection", async () => {
  // The refused threshold must name itself: a silent
  // fallback read as a stuck verdict against STUCK_MS. Probe in a fresh
  // process so the one-time warning is observable; the verdict itself
  // (fallback STUCK_MS) is pinned by the lanes below.
  {
    const script = join(import.meta.dir, "..", "server", "paseo.ts");
    const probeSrc = `const m = await import(${JSON.stringify(script)}); const a = { id: "a", provider: "p", status: "running", labels: {}, updatedAt: new Date().toISOString() }; for (const bad of [Number.NaN, -5, Number.MAX_SAFE_INTEGER]) m.buildPaseoSwarm(a, [a], new Map(), Date.now(), bad);`;
    const proc = Bun.spawn(["bun", "-e", probeSrc], { stdout: "pipe", stderr: "pipe" });
    const [code, err] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
    expect(code).toBe(0);
    expect(err.trim()).toBe("timers: unusable span (NaN) falls back (serving fallback verdict)");
  }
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
  // 2**40 (~12.7 days) is finite and safe, so honoring it left an 11-minute-idle
  // agent never reading stuck; past the setTimeout horizon the span is unarmable config.
  for (const stuckMs of [2 ** 40, Number.MAX_SAFE_INTEGER]) {
    const r = await buildPaseoSwarmsFromAgents(paseo, createPaseoCache(), stale as never, undefined, { now, stuckMs });
    expect(r.swarms[0]?.members.find((m) => m.name.includes("kid001"))?.alert).toBe("stuck");
  }
});

test("paseo-watch: fractional/unsafe now and stuckMs fall back instead of corrupting recency/stuck", async () => {
  const { buildPaseoSwarmsFromAgents, createPaseoCache } = await import("../server/paseo-watch");
  const { PARENT_LABEL } = await import("../server/paseo");
  const realNow = Date.parse("2026-12-10T10:00:00Z");
  const mk = (id: string, parent?: string, at = Date.now()) => ({
    id, provider: "claude", model: null, title: id, status: parent ? "running" : "idle",
    labels: parent ? { [PARENT_LABEL]: parent } : {}, archivedAt: null, attentionReason: null,
    lastError: undefined, updatedAt: new Date(at).toISOString(), workspace: "p",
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
  // now=1e308 passed the old isFinite guard: recentFrom=1e308-RECENT_MS excluded every
  // real updatedAt, so a childless recent root vanished. It must fall back to the
  // wall clock: a root updated just now (real clock) stays a root.
  const wallRoot = { ...mk("wall01"), updatedAt: new Date().toISOString() };
  const wallKid = { ...mk("kid001", "wall01"), updatedAt: new Date(Date.now() - 11 * 60 * 1000).toISOString() };
  for (const badNow of [1e308, realNow + 0.5, 2 ** 53]) {
    const r = await buildPaseoSwarmsFromAgents(paseo, createPaseoCache(), [wallRoot, wallKid] as never, undefined, { now: badNow });
    expect(r.swarms.map((s) => s.id), `now=${badNow}`).toContain("paseo:wall01");
  }
  // 1e308 is finite, so the old isFinite guard honored it: recentFrom = 1e308 - 7d stays
  // ~1e308, every real updatedAt compares <= it, and a just-updated lone root (no children,
  // so recency is its only way in) drops out of watchedAgents - while isStuck inside already
  // fell back via saneNow, so the two clocks disagreed. Unsafe/fractional now loses the same
  // way. All must fall back to the wall clock.
  for (const badNow of [1e308, Number.MAX_SAFE_INTEGER + 1, 1.5]) {
    const lone = [mk("root01")];
    const r = await buildPaseoSwarmsFromAgents(paseo, createPaseoCache(), lone as never, undefined, { now: badNow });
    expect(r.watchedAgents.map((a) => a.id), `now=${badNow}`).toEqual(["root01"]);
  }
  // Fractional stuckMs (0.5) fell back rather than arming a sub-ms threshold: a
  // just-touched agent is not stuck.
  const fresh = [mk("root01", undefined, realNow), mk("kid001", "root01", realNow)];
  const r2 = await buildPaseoSwarmsFromAgents(paseo, createPaseoCache(), fresh as never, undefined, { now: realNow, stuckMs: 0.5 });
  expect(r2.swarms[0]?.members.find((m) => m.name.includes("kid001"))?.alert).not.toBe("stuck");
  // Exactly the timer horizon stays armable (honored as the huge span it is):
  // an 11-minute-stale agent is not stuck under a ~24.8-day threshold.
  const stale = [mk("root01", undefined, realNow - 1000), mk("kid001", "root01", realNow - 11 * 60 * 1000)];
  const r3 = await buildPaseoSwarmsFromAgents(paseo, createPaseoCache(), stale as never, undefined, { now: realNow, stuckMs: 2_147_483_647 });
  expect(r3.swarms[0]?.members.find((m) => m.name.includes("kid001"))?.alert).not.toBe("stuck");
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
  // All four fetch starts are the synchronization point, not a wall-clock sleep:
  // under load Bun.sleep(20) could expire before the last root's mapper started
  // its fetch, failing an unchanged build.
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
  // Wait for the event (all four started), not the clock: a sleep can expire
  // early under load and fail an unchanged build. Bounded by the shared waitFor
  // deadline (validated, monotonic) so a sequential regression (kids fetched
  // one root at a time) fails here, not hangs; counts.size is the verdict.
  await waitFor(() => counts.size === 4, 2000, "all four concurrent fetches started");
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
  const { buildPaseoSwarmsFromAgents, createPaseoCache, timelineCached } = await import("../server/paseo-watch");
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
  // timelineCached: the throw must settle the timeline claim (no leaked outstanding entry)
  // and clear the in-flight registration, so the retry refetches instead of joining a
  // dead fetch or leaking GuardedMap bookkeeping for the watch's lifetime.
  await expect(timelineCached(paseo, cache, { id: "a1", updatedAt: "v1" })).rejects.toThrow("boom");
  expect(cache.inflight.size).toBe(0);
  expect((await timelineCached(paseo, cache, { id: "a1", updatedAt: "v1" })).entries).toHaveLength(1);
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

test("paseo-watch: a caller after a full cache clear never joins a fetch started before it", async () => {
  const { clearPaseoCache, createPaseoCache, timelineCached } = await import("../server/paseo-watch");
  // Gate the first fetch so the clear lands mid-flight, exactly as server
  // teardown (cache clear in index.server.ts) lands during a build: the
  // generation guard drops the late write, but a surviving inflight
  // registration would still serve the pre-clear fetch's entries to a
  // post-clear caller as if they were current. The post-clear caller must
  // start its own fetch and be served by it.
  let calls = 0;
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
  const paseo = {
    agents: {
      ref: () => ({
        timeline: {
          refetch: async () => {
            calls++;
            const n = calls;
            if (n === 1) await firstGate;
            return {
              epoch: `e${n}`, hasOlder: false, startCursor: null,
              entries: [{ item: { type: "assistant_message", text: `fetch-${n}` }, timestamp: "2026-12-10T09:00:00Z", seqStart: 1, seqEnd: 1 }],
            };
          },
        },
      }),
    },
  } as never;
  const cache = createPaseoCache();
  const agent = { id: "a1", updatedAt: "2026-12-10T09:00:00Z" };
  const before = timelineCached(paseo, cache, agent);
  await waitFor(() => calls === 1, 2000, "pre-clear fetch started");
  clearPaseoCache(cache);
  const after = timelineCached(paseo, cache, agent);
  await waitFor(() => calls === 2, 2000, "post-clear caller started a fresh fetch instead of joining the pre-clear one");
  releaseFirst();
  const [{ entries: beforeEntries }, { entries: afterEntries }] = await Promise.all([before, after]);
  expect(beforeEntries[0]).toMatchObject({ item: { text: "fetch-1" } });
  expect(afterEntries[0]).toMatchObject({ item: { text: "fetch-2" } });
  expect(cache.timelines.get("a1")?.entries[0]).toMatchObject({ item: { text: "fetch-2" } });
  expect(cache.inflight.size).toBe(0);
});

test.serial("a missing summaries file is silent no-record and is never minted empty", async () => {
  // node:sqlite reports a missing file as SQLITE_CANTOPEN (14), never
  // ENOENT, so the absent-file lane keyed on ENOENT warned "unreadable"
  // for ordinary absence and the writable index upgrade could mint a
  // zero-byte conversation_summaries.db agy never created. Absent file
  // (and absent parent dir) must refuse no record with no warning and
  // leave no file behind; the unreadable-existing-file warn stays in
  // seen.test.ts.
  const absentRoot = join(root, "absent-root");
  mkdirSync(join(absentRoot, "antigravity-cli"), { recursive: true });
  const absentDb = join(absentRoot, "antigravity-cli", "conversation_summaries.db");
  const { errors, restore } = captureErrors();
  try {
    await expect(sendToAgy(id(IDLE), "hi", join(root, "absent-logs"), absentRoot)).rejects.toThrow("no record");
    await expect(sendToAgy(id(IDLE), "hi", join(root, "absent-logs"), join(root, "absent-no-dir"))).rejects.toThrow("no record");
    expect(errors.filter((m) => m.includes("summaries"))).toEqual([]);
    expect(existsSync(absentDb)).toBe(false);
    expect(existsSync(join(root, "absent-no-dir", "antigravity-cli", "conversation_summaries.db"))).toBe(false);
  } finally {
    restore();
  }
});

test.serial("a corrupt summaries file reads as no record, not a raw sqlite error", async () => {
  const badRoot = join(root, "corrupt-root");
  mkdirSync(join(badRoot, "antigravity-cli"), { recursive: true });
  writeFileSync(join(badRoot, "antigravity-cli", "conversation_summaries.db"), "");
  await expect(sendToAgy(id(IDLE), "hi", logs, badRoot)).rejects.toThrow("no record");
});

test.serial("a truncated summaries file refuses as busy, not as no record", async () => {
  // A header-valid file cut mid-page reads SQLITE_CORRUPT (11) / NOTADB (26),
  // not SQLITE_BUSY: racing agy's write can surface either, and neither is
  // evidence the coordinator is absent. Exhaustion refuses busy (retry
  // again), never the confident "no record" a missing file earns.
  const truncRoot = join(root, "trunc-root");
  mkdirSync(join(truncRoot, "antigravity-cli"), { recursive: true });
  const dbPath = join(truncRoot, "antigravity-cli", "conversation_summaries.db");
  const setup = new DatabaseSync(dbPath);
  setup.exec("create table conversation_summaries (conversation_id text primary key, workspace_uris text, status text, not_fully_idle numeric, last_modified_time text not null default '')");
  const ins = setup.prepare("insert into conversation_summaries (conversation_id, workspace_uris, status, not_fully_idle) values (?, ?, ?, ?)");
  // One transaction: 201 autocommit inserts are 201 fsyncs (~2 s on btrfs,
  // more under load), which pushed this test past its timeout.
  setup.exec("BEGIN");
  for (let i = 0; i < 200; i++) ins.run(`c${i}`, "x".repeat(4000), "CASCADE_RUN_STATUS_IDLE", 0);
  ins.run(IDLE, JSON.stringify([pathToFileURL(workspace).href]), "CASCADE_RUN_STATUS_IDLE", 0);
  setup.exec("COMMIT");
  setup.close();
  // Keep the header page only: the row page is gone, so the read hits SQLITE_CORRUPT.
  writeFileSync(dbPath, readFileSync(dbPath).subarray(0, 4096));
  await expect(sendToAgy(id(IDLE), "hi", join(root, "trunc-logs"), truncRoot)).rejects.toThrow("cannot be read right now");
});

test.serial("an over-cap workspace_uris refuses as no record instead of resuming in a truncated prefix", async () => {
  // The fetched value is a substr() prefix past SUMMARY_URI_MAX_CHARS: parsing
  // it could name a workspace the row never held. Over-cap refuses no record,
  // and a row just under the cap with a valid first URI still sends.
  const hugeRoot = join(root, "huge-root");
  mkdirSync(join(hugeRoot, "antigravity-cli"), { recursive: true });
  const dbPath = join(hugeRoot, "antigravity-cli", "conversation_summaries.db");
  const db = new DatabaseSync(dbPath);
  db.exec("create table conversation_summaries (conversation_id text primary key, workspace_uris text, status text, not_fully_idle numeric, last_modified_time text not null default '')");
  const add = db.prepare("insert into conversation_summaries (conversation_id, workspace_uris, status, not_fully_idle) values (?, ?, ?, ?)");
  // Valid JSON whose first URI is real, padded past the 64 KiB cap inside a
  // second array element: a prefix-parsing reader would send; the cap refuses.
  add.run(IDLE, JSON.stringify([pathToFileURL(workspace).href, "x".repeat(70_000)]), "CASCADE_RUN_STATUS_IDLE", 0);
  db.close();
  await expect(sendToAgy(id(IDLE), "hi", join(root, "huge-logs"), hugeRoot)).rejects.toThrow("no record");
});

test.serial("a summaries file locked by agy's write still sends once the write lands", async () => {
  const lockRoot = join(root, "locked-root");
  mkdirSync(join(lockRoot, "antigravity-cli"), { recursive: true });
  const dbPath = join(lockRoot, "antigravity-cli", "conversation_summaries.db");
  const setup = new DatabaseSync(dbPath);
  setup.exec("create table conversation_summaries (conversation_id text primary key, workspace_uris text, status text, not_fully_idle numeric, last_modified_time text not null default '')");
  setup.prepare("insert into conversation_summaries (conversation_id, workspace_uris, status, not_fully_idle) values (?, ?, ?, ?)").run(IDLE, JSON.stringify([pathToFileURL(workspace).href]), "CASCADE_RUN_STATUS_IDLE", 0);
  setup.close();
  const writer = new DatabaseSync(dbPath);
  writer.exec("BEGIN EXCLUSIVE");
  writer.prepare("update conversation_summaries set status = status where conversation_id = ?").run(IDLE);
  const send = sendToAgy(id(IDLE), "after lock", join(root, "locked-logs"), lockRoot);
  // Commit once the send is observably blocked on the lock, not after a fixed
  // 300 ms: on a loaded runner the send may not have reached its first busy
  // retry in 300 ms (committing early would pass without proving the retry),
  // and if it had not started at all the commit would make the test vacuous.
  // Poll with a short busy_timeout probe (5 ms) so probing cannot itself wait
  // out the lock. The probe is bounded by the send settling, not by a wall-clock
  // budget guessed beside its 10x(100 ms busy + 100 ms sleep) retries: under
  // load the send's first attempt can start late enough that a 1.5 s probe
  // expires before the lock is ever seen, failing an unchanged build for
  // scheduling, not behavior. A send that settles without ever being seen
  // blocked refuses below instead of passing.
  // try/finally closes the probe on every path.
  const probe = new DatabaseSync(dbPath);
  try {
    probe.exec("PRAGMA busy_timeout=5");
    // Refuse a run that never reaches the retry: if the probe never sees the
    // lock, the send either exhausted its retries (it would reject as busy) or
    // slipped past without waiting — either way this test would pass without
    // proving the retry landed. Surface the send's own verdict first so a real
    // error names itself, then fail loud instead of draining to a pass.
    let settled = false;
    void send.then(() => { settled = true; }, () => { settled = true; });
    let blocked = false;
    // Bound the probe: a send that neither blocks on the lock nor settles
    // (wedged before its first read) spun this loop forever, deciding
    // nothing while burning the runner. Refuse by name past a deadline
    // sized past the send's own retry budget (10x100ms busy + 100ms sleep,
    // ~2s), monotonic like waitFor's, so scheduling alone cannot trip it
    // and a wedged send hangs no gate.
    const probeDeadline = performance.now() + 10_000;
    while (!settled) {
      if (performance.now() > probeDeadline) {
        writer.exec("ROLLBACK");
        writer.close();
        throw new Error("locked-send probe exceeded bound: send neither blocked on the lock nor settled (refusing)");
      }
      let sawLocked = false;
      try {
        probe.prepare("select status from conversation_summaries where conversation_id = ?").get(IDLE);
      } catch (e) {
        if (String((e as { message?: string }).message ?? e).includes("locked")) sawLocked = true;
        else throw e;
      }
      if (sawLocked) { blocked = true; break; }
      await Bun.sleep(5);
    }
    if (!blocked) {
      writer.exec("COMMIT");
      writer.close();
      await expect(send).resolves.toBeUndefined();
      throw new Error("locked-send test never observed the lock: the retry path was not reached (refusing)");
    }
  } finally {
    probe.close();
  }
  writer.exec("COMMIT");
  writer.close();
  await expect(send).resolves.toBeUndefined();
  expect(lastExchange(id(IDLE), join(root, "locked-logs"))).toMatchObject({ text: "after lock", reply: "ok", error: null });
});

test.serial("a summaries file still locked after the wait refuses as busy, not as no record", async () => {
  const stuckRoot = join(root, "stuck-root");
  mkdirSync(join(stuckRoot, "antigravity-cli"), { recursive: true });
  const dbPath = join(stuckRoot, "antigravity-cli", "conversation_summaries.db");
  const setup = new DatabaseSync(dbPath);
  setup.exec("create table conversation_summaries (conversation_id text primary key, workspace_uris text, status text, not_fully_idle numeric, last_modified_time text not null default '')");
  setup.prepare("insert into conversation_summaries (conversation_id, workspace_uris, status, not_fully_idle) values (?, ?, ?, ?)").run(IDLE, JSON.stringify([pathToFileURL(workspace).href]), "CASCADE_RUN_STATUS_IDLE", 0);
  setup.close();
  const writer = new DatabaseSync(dbPath);
  writer.exec("BEGIN EXCLUSIVE");
  writer.prepare("update conversation_summaries set status = status where conversation_id = ?").run(IDLE);
  try {
    await expect(sendToAgy(id(IDLE), "hi", join(root, "stuck-logs"), stuckRoot)).rejects.toThrow("cannot be read right now");
  } finally {
    writer.exec("ROLLBACK");
    writer.close();
  }
});

test.serial("duplicate summary rows cannot let an idle row hide a running one", async () => {
  const dupRoot = join(root, "dup-root");
  mkdirSync(join(dupRoot, "antigravity-cli"), { recursive: true });
  const dbPath = join(dupRoot, "antigravity-cli", "conversation_summaries.db");
  const mk = (rows: Array<[string, number]>) => {
    const db = new DatabaseSync(dbPath);
    db.exec("drop table if exists conversation_summaries");
    db.exec("create table conversation_summaries (conversation_id text, workspace_uris text, status text, not_fully_idle numeric, last_modified_time text not null default '')");
    const ins = db.prepare("insert into conversation_summaries (conversation_id, workspace_uris, status, not_fully_idle) values (?, ?, ?, ?)");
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
  const ins = db.prepare("insert into conversation_summaries (conversation_id, workspace_uris, status, not_fully_idle) values (?, ?, ?, ?)");
  ins.run(IDLE, JSON.stringify([pathToFileURL(workspace).href]), "CASCADE_RUN_STATUS_IDLE", 0);
  ins.run(IDLE, JSON.stringify([pathToFileURL(join(root, "other-work")).href]), "CASCADE_RUN_STATUS_IDLE", 0);
  db.close();
  await expect(sendToAgy(id(IDLE), "hi", join(root, "dup-logs"), dupRoot)).rejects.toThrow("mid-turn");
});

test.serial("a summary row stored in another UUID case still decides the send", async () => {
  // CONV_ID is case-insensitive, so an uppercase swarm id names the same
  // conversation, but SQLite text equality is case-sensitive: exact-match
  // lookup read a differently-cased stored row as confidently absent ("no
  // record" for a live coordinator), and on a constraint-less file an idle
  // duplicate in the caller's case hid a running one in another case (a send
  // into a live turn). The lookup must judge every case spelling of the id.
  const caseRoot = join(root, "case-root");
  mkdirSync(join(caseRoot, "antigravity-cli"), { recursive: true });
  const dbPath = join(caseRoot, "antigravity-cli", "conversation_summaries.db");
  const lower = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const upper = lower.toUpperCase();
  const mixed = "AaAaAaAa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const mk = (rows: Array<[string, string, number]>) => {
    const db = new DatabaseSync(dbPath);
    db.exec("drop table if exists conversation_summaries");
    db.exec("create table conversation_summaries (conversation_id text, workspace_uris text, status text, not_fully_idle numeric, last_modified_time text not null default '')");
    const ins = db.prepare("insert into conversation_summaries (conversation_id, workspace_uris, status, not_fully_idle) values (?, ?, ?, ?)");
    for (const [convId, status, idle] of rows) ins.run(convId, JSON.stringify([pathToFileURL(workspace).href]), status, idle);
    db.close();
  };
  const caseLogs = join(root, "case-logs");
  mk([[lower, "CASCADE_RUN_STATUS_IDLE", 0]]);
  await sendToAgy(id(upper), "upper caller", caseLogs, caseRoot);
  expect(lastExchange(id(upper), caseLogs)).toMatchObject({ text: "upper caller", reply: "ok", error: null });
  mk([[upper, "CASCADE_RUN_STATUS_IDLE", 0], [lower, "CASCADE_RUN_STATUS_RUNNING", 1]]);
  await expect(sendToAgy(id(upper), "hi", caseLogs, caseRoot)).rejects.toThrow("mid-turn");
  mk([[mixed, "CASCADE_RUN_STATUS_IDLE", 0]]);
  await sendToAgy(id(lower), "mixed stored", caseLogs, caseRoot);
  expect(lastExchange(id(lower), caseLogs)).toMatchObject({ text: "mixed stored", reply: "ok", error: null });
  mk([[mixed, "CASCADE_RUN_STATUS_RUNNING", 1]]);
  await expect(sendToAgy(id(lower), "hi", caseLogs, caseRoot)).rejects.toThrow("mid-turn");
  // A canonical idle row must not hide a mixed-case running duplicate: the zero-hit-only
  // NOCASE fallback never ran on a hit, so the send read sendable into a live turn.
  mk([[lower, "CASCADE_RUN_STATUS_IDLE", 0], [mixed, "CASCADE_RUN_STATUS_RUNNING", 1]]);
  await expect(sendToAgy(id(lower), "hi", caseLogs, caseRoot)).rejects.toThrow("mid-turn");
  mk([[upper, "CASCADE_RUN_STATUS_IDLE", 0], [mixed, "CASCADE_RUN_STATUS_RUNNING", 1]]);
  await expect(sendToAgy(id(lower), "hi", caseLogs, caseRoot)).rejects.toThrow("mid-turn");
  // A mixed-case idle duplicate agreeing on workspace still sends (sweep changes no verdict).
  mk([[lower, "CASCADE_RUN_STATUS_IDLE", 0], [mixed, "CASCADE_RUN_STATUS_IDLE", 0]]);
  await sendToAgy(id(lower), "mixed dup ok", caseLogs, caseRoot);
  expect(lastExchange(id(lower), caseLogs)).toMatchObject({ text: "mixed dup ok", reply: "ok", error: null });
  mk([[lower, "CASCADE_RUN_STATUS_IDLE", 0]]);
  await expect(sendToAgy(id("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"), "hi", caseLogs, caseRoot)).rejects.toThrow("no record");
});

test.serial("many duplicate summary rows are judged as a bounded distinct set, and an over-cap set refuses busy", async () => {
  // Exact duplicates collapse under DISTINCT (the intact case is one row);
  // a running duplicate still refuses. More distinct rows than the cap hit
  // the truncation sentinel and refuse busy rather than trusting a sample.
  const dupRoot = join(root, "many-dup-root");
  mkdirSync(join(dupRoot, "antigravity-cli"), { recursive: true });
  const dbPath = join(dupRoot, "antigravity-cli", "conversation_summaries.db");
  const mk = (rows: Array<[string, string, unknown]>) => {
    const db = new DatabaseSync(dbPath);
    db.exec("drop table if exists conversation_summaries");
    db.exec("create table conversation_summaries (conversation_id text, workspace_uris text, status text, not_fully_idle numeric, last_modified_time text not null default '')");
    const ins = db.prepare("insert into conversation_summaries (conversation_id, workspace_uris, status, not_fully_idle) values (?, ?, ?, ?)");
    // One transaction, not one fsync per row (see the truncated-file test).
    db.exec("BEGIN");
    for (const [uris, status, idle] of rows) ins.run(IDLE, uris, status, idle as never);
    db.exec("COMMIT");
    db.close();
  };
  const here = JSON.stringify([pathToFileURL(workspace).href]);
  const idle50 = Array.from({ length: 50 }, () => [here, "CASCADE_RUN_STATUS_IDLE", 0] as [string, string, unknown]);
  mk([...idle50, [here, "CASCADE_RUN_STATUS_RUNNING", 1]]);
  await expect(sendToAgy(id(IDLE), "hi", join(root, "many-dup-logs"), dupRoot)).rejects.toThrow("several differing records");
  mk(idle50);
  await sendToAgy(id(IDLE), "many dup ok", join(root, "many-dup-logs"), dupRoot);
  expect(lastExchange(id(IDLE), join(root, "many-dup-logs"))).toMatchObject({ text: "many dup ok", reply: "ok", error: null });
  // Idle spellings (0/"0"/""/"false") are distinct in SQL, all idle in JS.
  mk(([0, "0", "", "false"] as unknown[]).map((v) => [here, "CASCADE_RUN_STATUS_IDLE", v] as [string, string, unknown]));
  await sendToAgy(id(IDLE), "spellings ok", join(root, "many-dup-logs"), dupRoot);
  // NULL is not an idle spelling: only an explicit false-ish flag is evidence
  // of idleness, so a row with no flag value refuses busy (single or dup set).
  mk([[here, "CASCADE_RUN_STATUS_IDLE", null]]);
  await expect(sendToAgy(id(IDLE), "hi", join(root, "many-dup-logs"), dupRoot)).rejects.toThrow("mid-turn");
  mk([[here, "CASCADE_RUN_STATUS_IDLE", 0], [here, "CASCADE_RUN_STATUS_IDLE", null]]);
  await expect(sendToAgy(id(IDLE), "hi", join(root, "many-dup-logs"), dupRoot)).rejects.toThrow("several differing records");
  // Eight distinct idle workspaces pass the sentinel: refuse busy, never pick one.
  const others = Array.from({ length: 8 }, (_, i) => {
    mkdirSync(join(root, `ws-${i}`), { recursive: true });
    return [JSON.stringify([pathToFileURL(join(root, `ws-${i}`)).href]), "CASCADE_RUN_STATUS_IDLE", 0] as [string, string, unknown];
  });
  mk(others);
  await expect(sendToAgy(id(IDLE), "hi", join(root, "many-dup-logs"), dupRoot)).rejects.toThrow("several differing records");
});

test.serial("a claim reclaimed while workspaceOf stalls is refused before the log is staged", async () => {
  // claimLock publishes the claim, then sendClaimed awaits workspaceOf
  // (DB busy-retries up to ~1s under a writer). A rival reclaiming the claim
  // in that window renamed our inode aside and published its own; without
  // re-validation this send staged its log (rename over the previous turn)
  // and spawned while believing it still held the turn. The claim inode
  // identity must be re-checked after the await, before the log is touched.
  const reclaimLogs = join(root, "reclaim-logs");
  mkdirSync(reclaimLogs, { recursive: true });
  await sendToAgy(id(IDLE), "previous turn", reclaimLogs, root);
  expect(lastExchange(id(IDLE), reclaimLogs)).toMatchObject({ text: "previous turn", reply: "ok" });
  // Stall workspaceOf: an exclusive write lock makes summaryRows busy-retry.
  const stallRoot = join(root, "reclaim-stall-root");
  mkdirSync(join(stallRoot, "antigravity-cli"), { recursive: true });
  const stallDb = new DatabaseSync(join(stallRoot, "antigravity-cli", "conversation_summaries.db"));
  stallDb.exec("create table conversation_summaries (conversation_id text primary key, workspace_uris text, status text, not_fully_idle numeric, last_modified_time text not null default '')");
  stallDb.prepare("insert into conversation_summaries (conversation_id, workspace_uris, status, not_fully_idle) values (?, ?, ?, ?)").run(IDLE, JSON.stringify([pathToFileURL(workspace).href]), "CASCADE_RUN_STATUS_IDLE", 0);
  stallDb.exec("BEGIN EXCLUSIVE");
  const lockPath = join(reclaimLogs, `${IDLE}.lock`);
  const send = sendToAgy(id(IDLE), "victim text", reclaimLogs, stallRoot);
  try {
    // Wait until our claim is published, then reclaim it exactly as a rival
    // would (rename aside, publish a fresh claim inode) mid-stall.
    await waitFor(() => existsSync(lockPath), 5000, "send published its claim");
    const { renameSync, linkSync, unlinkSync: rmLock } = await import("node:fs");
    renameSync(lockPath, `${lockPath}.stale.rival`);
    const rivalTmp = `${lockPath}.tmp.rival`;
    writeFileSync(rivalTmp, "999999\n");
    linkSync(rivalTmp, lockPath);
    rmLock(rivalTmp);
  } finally {
    stallDb.exec("ROLLBACK");
    stallDb.close();
  }
  await expect(send).rejects.toThrow("still being handled");
  // The previous turn's record survived and nothing was spawned for the
  // refused send: staging never happened, so the stand-in's stdin still
  // holds the previous send's payload, not "victim text".
  expect(lastExchange(id(IDLE), reclaimLogs)).toMatchObject({ text: "previous turn", reply: "ok" });
  expect(readFileSync(join(workspace, "stdin.jsonl"), "utf8")).not.toContain("victim text");
  // The rival's claim inode was not released by our refused send's finally.
  expect(readFileSync(lockPath, "utf8")).toBe("999999\n");
});

test.serial("a send never writes agy's summaries file", async () => {
  // agy owns the schema; an index or any other object added here would be ours in its database.
  const ownRoot = join(root, "readonly-root");
  mkdirSync(join(ownRoot, "antigravity-cli"), { recursive: true });
  const dbPath = join(ownRoot, "antigravity-cli", "conversation_summaries.db");
  const db = new DatabaseSync(dbPath);
  db.exec("create table conversation_summaries (conversation_id text primary key, workspace_uris text, status text, not_fully_idle numeric, last_modified_time text not null default '')");
  db.prepare("insert into conversation_summaries (conversation_id, workspace_uris, status, not_fully_idle) values (?, ?, ?, ?)").run(IDLE, JSON.stringify([pathToFileURL(workspace).href]), "CASCADE_RUN_STATUS_IDLE", 0);
  db.close();
  const before = readFileSync(dbPath);
  await sendToAgy(id(IDLE), "read only", join(root, "readonly-logs"), ownRoot);
  expect(readFileSync(dbPath).equals(before)).toBe(true);
});

test.serial("a lock left by a dead daemon is reclaimed when its pid is in use again", async () => {
  const dir = join(root, "reused-pid-logs");
  mkdirSync(dir);
  const lock = join(dir, `${IDLE}.lock`);
  // Our own pid stamped before this process started (a restarted container), and another live
  // pid stamped before the host booted.
  for (const [pid, at] of [[process.pid, performance.timeOrigin - 5000], [1, Date.now() - uptime() * 1000 - 5000]] as const) {
    writeFileSync(lock, `${pid}\n`);
    utimesSync(lock, at / 1000, at / 1000);
    await sendToAgy(id(IDLE), `after ${pid}`, dir, root);
    expect(lastExchange(id(IDLE), dir)).toMatchObject({ text: `after ${pid}`, reply: "ok" });
    expect(existsSync(lock)).toBe(false);
  }
});

test.serial("an unwritable log folder names the failure, not a message still being handled", async () => {
  const dir = join(root, "unwritable-logs");
  mkdirSync(dir, { mode: 0o500 });
  try {
    await expect(sendToAgy(id(IDLE), "hi", dir, root)).rejects.toThrow("EACCES");
  } finally {
    chmodSync(dir, 0o700);
  }
});

test.serial("agy found through a relative PATH entry still runs from the coordinator's workspace", async () => {
  const saved = process.env.PATH;
  process.env.PATH = `${relative(process.cwd(), join(import.meta.dir, "bin"))}${delimiter}/usr/bin${delimiter}/bin`;
  try {
    await sendToAgy(id(IDLE), "relative", join(root, "relative-logs"), root);
    expect(lastExchange(id(IDLE), join(root, "relative-logs"))).toMatchObject({ text: "relative", reply: "ok" });
  } finally {
    process.env.PATH = saved;
  }
});

// Native posts share one frozen to-array per target (allocation cut, no speed
// figure claimed — none was recorded beside an interleaved base): the end post
// target is the agent itself, so it shares the frozen singleton of every
// other post to that agent; to stays unmutatable so sharing cannot corrupt
// every post to the target. A fresh literal or an unfrozen array fails here.
// The identity checks below are the proof: they fail on a per-post fresh
// array (the old form) regardless of wall time on a shared runner.
test("buildPaseoSwarm: native posts share the frozen per-agent to singleton", async () => {
  const { buildPaseoSwarm } = await import("../server/paseo");
  const kid = {
    id: "kid0001", provider: "claude", model: null, title: "kid", status: "running",
    labels: { "paseo.parent-agent-id": "root001" }, archivedAt: null, attentionReason: null,
    lastError: undefined, updatedAt: "2026-12-10T09:00:00Z", workspace: "p",
  };
  const rootAgent = { ...kid, id: "root001", status: "idle", labels: {} };
  const mkRow = (callId: string, description: string) => ({
    item: {
      type: "tool_call", callId, name: "Task", status: "completed",
      detail: { type: "sub_agent", subAgentType: "Explore", description, result: "done", actions: [{}] },
    },
    timestamp: "2026-12-10T09:00:00Z",
  });
  // Two subagents: with one, the `toMe` share loop below runs over a single
  // post and passes even if every post minted a fresh array (no pair to
  // compare). Two ends to the same agent make the singleton check nontrivial.
  const swarm = buildPaseoSwarm(rootAgent as never, [rootAgent, kid] as never, new Map([["kid0001", [mkRow("call-12345678", "find x"), mkRow("call-87654321", "find y")]]]) as never);
  const start = swarm.posts.find((p) => p.brief && p.to[0] !== "claude-kid000");
  const end = swarm.posts.find((p) => p.to[0] === "claude-kid000");
  // Exact shape, not mere definedness: the brief start is the kid handing
  // work to the subagent label (singleton `to` of length 1, frozen below)
  // and the end post names the kid. A build that minted a start post to
  // the kid (or none) would pass toBeDefined yet fail the singleton
  // assertions that follow only by accident — pin the targets here so the
  // intent is the assertion.
  expect(start?.brief, "native start post is brief").toBe(true);
  expect(start?.from).toBe("claude-kid000");
  expect(start?.text).toBe("find x");
  expect(start?.to).toEqual(["Explore-5678"]);
  expect(end?.to).toEqual(["claude-kid000"]);
  expect(start!.to).toHaveLength(1);
  expect(Object.isFrozen(start!.to)).toBe(true);
  expect(Object.isFrozen(end!.to)).toBe(true);
  const toMePosts = swarm.posts.filter((p) => p.to[0] === "claude-kid000");
  expect(toMePosts.length).toBe(2);
  for (const p of toMePosts) expect(p.to).toBe(toMePosts[0]!.to);
  expect(end!.to).toBe(toMePosts[0]!.to);
});

// Rerun proof for the one-pass stuckInstants form (server/paseo.ts): its
// verdicts must equal the re-parsing isStuck path and an independent per-agent
// reference over a sparse roster — candidate only at index 3, a pre-epoch
// (negative-instant) candidate at index 4, idle/archived/unparseable fillers
// before them, and an all-idle roster. A form that filled slots by push order
// or dropped negative instants decided the deadline from the wrong agent (or
// none) while the dense single-candidate tests still passed.
test("buildPaseoSwarm stuck instants: sparse roster agrees with isStuck and the independent reference", async () => {
  const { buildPaseoSwarm } = await import("../server/paseo");
  const { isStuck, nextStuckAt } = await import("./refs");
  const T0 = Date.parse("2026-12-10T10:00:00Z");
  const mk = (id: string, over: object = {}) => ({
    id, provider: "p", model: null, title: id, status: "running", labels: {}, archivedAt: null,
    attentionReason: null, lastError: undefined, updatedAt: new Date(T0).toISOString(), ...over,
  });
  const now = T0 + 120_000;
  const lim = 600_000;
  const agents = [
    mk("a0", { status: "idle" }),
    mk("a1", { archivedAt: "2026-12-10T09:00:00Z" }),
    mk("a2", { updatedAt: "not-a-date" }),
    mk("cand"),
    mk("pre", { updatedAt: "1969-12-31T23:59:59.999Z" }),
  ];
  // Independent reference, re-parsed per agent (the form stuckInstants replaced):
  // the pad is timers.ts DEADLINE_PAD_MS imported, never a literal — a literal
  // copy (the old `+ 50`) silently drifts if the pad changes, and the reference
  // then "proves" the wrong deadline instead of failing.
  const { DEADLINE_PAD_MS } = await import("../server/timers");
  const refStuck = (a: (typeof agents)[number]) =>
    a.status === "running" && !a.archivedAt && now - Date.parse(a.updatedAt as string) > lim;
  const refNext = Math.min(
    ...agents.filter((a) => a.status === "running" && !a.archivedAt && Number.isFinite(Date.parse(a.updatedAt as string)) && !refStuck(a))
      .map((a) => Date.parse(a.updatedAt as string) + lim + DEADLINE_PAD_MS),
    Number.POSITIVE_INFINITY,
  );
  const swarm = buildPaseoSwarm(agents[0]! as never, agents as never, new Map(), now, lim);
  expect(swarm.members.map((m) => m.alert)).toEqual(agents.map((a) => (refStuck(a) ? "stuck" : null)));
  expect(agents.map((a) => isStuck(a as never, now, lim))).toEqual(agents.map(refStuck));
  expect(await nextStuckAt(agents as never, now, lim)).toBe(refNext === Number.POSITIVE_INFINITY ? null : refNext);
  // The pre-epoch candidate is already past the limit at `now`; the sparse
  // candidate's deadline is its own slot's, not index 0's.
  expect(await nextStuckAt(agents as never, now, lim)).toBe(T0 + lim + DEADLINE_PAD_MS);
  // A pre-epoch stamp that is NOT yet past the limit at its clock must still
  // win nextStuckAt: the roster above only proves a pre-epoch agent can
  // read stuck (already past), never that a negative instant can be the
  // earliest live deadline — a `-1` sentinel in the scan excluded exactly
  // those forever while every assertion above stayed green.
  const preClock = Date.parse("1969-12-31T23:59:59.999Z") + 1000;
  const preOnly = [mk("pre", { updatedAt: "1969-12-31T23:59:59.999Z" })];
  expect(await nextStuckAt(preOnly as never, preClock, lim)).toBe(Date.parse("1969-12-31T23:59:59.999Z") + lim + DEADLINE_PAD_MS);
  expect(isStuck(preOnly[0] as never, preClock, lim)).toBe(false);
  const idle = [mk("i0", { status: "idle" }), mk("i1", { status: "idle" })];
  expect(await nextStuckAt(idle as never, now, lim)).toBeNull();
  expect(buildPaseoSwarm(idle[0]! as never, idle as never, new Map(), now, lim).members.map((m) => m.alert)).toEqual([null, null]);
});

// Stash identity lane (allocation cut, no speed figure claimed — none was
// recorded beside an interleaved base): a same-reference keep after another tab demoted
// the key (last in order is no longer this key) must still restore the value
// as most-recent, and a same-reference value mutated under the reference must
// store the mutation, never the stale last-kept text. The demotion lane reuses
// the order just read (and, when the last-kept text still names this value,
// that text), so the re-keep shuffles only the order.
// Serial: installs a fake `globalThis.localStorage` across awaits, exactly
// like the keep() test in tests/tasks.test.ts — under --concurrent a sibling
// stash test would inherit the fake (and its finally-delete could remove a
// sibling's install mid-assertion), deciding nothing.
test.serial("stash identity lane: a demoted same-reference keep re-keeps the value as most-recent", async () => {
  const { keep, recall } = await import("../client/stash");
  const { z } = await import("zod");
  const schema = z.object({ n: z.number() });
  const data = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      get length() { return data.size; },
      key: (i: number) => [...data.keys()][i] ?? null,
      getItem: (k: string) => data.get(k) ?? null,
      setItem: (k: string, v: string) => data.set(k, v),
      removeItem: (k: string) => void data.delete(k),
    },
  });
  try {
    const value = { n: 41 };
    keep("a", value);
    expect(recall("a", schema)).toEqual({ n: 41 });
    // Another tab keeps "b" after "a": "a" is demoted from last. Same reference
    // re-kept under "a" must move "a" back to last with its value intact.
    keep("b", { n: 2 });
    keep("a", value);
    expect(recall("a", schema)).toEqual({ n: 41 });
    expect(JSON.parse(data.get("paseo-swarm:last:order") ?? "[]")).toEqual(["b", "a"]);
    // Mutated under the same reference: the demotion lane must not serve the
    // stale last-kept text as the stored copy; the full path re-serializes.
    const mut = { n: 1 };
    keep("m", mut);
    keep("b", { n: 3 });
    mut.n = 7;
    keep("m", mut);
    expect(recall("m", schema)).toEqual({ n: 7 });
  } finally {
    Reflect.deleteProperty(globalThis, "localStorage");
  }
});

/** Rerun proof for the summarizeSwarms provider scan (index.server.ts): the
 * linear-includes form claims no speed figure (none recorded beside an
 * interleaved base), so what it owes is the kept reference's exact output —
 * distinct providers in first-seen order over EVERY member (support members
 * included: the scan runs before the support skip), never sorted, never
 * last-seen. No test asserted providers on a real summary before this: a
 * sorted form, or a form skipping support members, passed the suite while
 * changing the wire list clients render and memo-compare. */
test.serial("summarizeSwarms providers are distinct in first-seen order over all members", async () => {
  const { handlerServer } = await import("./scratch");
  const { registerSwarmServer } = await import("../index.server");
  const { listSwarmsRpc } = await import("../shared/swarm");
  const { server: rawServer, handlers } = handlerServer();
  registerSwarmServer(rawServer as never);
  const list = handlers.get(listSwarmsRpc.name);
  if (!list) throw new Error("swarm.list not registered");
  const now = "2026-12-10T10:00:00Z";
  const mk = (id: string, provider: string, parent?: string) => ({
    id, provider, model: null, title: id, status: "idle",
    labels: parent ? { "paseo.parent-agent-id": parent } : {}, archivedAt: null,
    attentionReason: null, lastError: undefined, updatedAt: now,
  });
  const paseo = {
    agents: {
      list: async () => ({
        entries: [
          { agent: mk("root01", "claude"), project: { projectName: "p" } },
          { agent: mk("kid001", "codex", "root01"), project: { projectName: "p" } },
          { agent: mk("kid002", "claude", "root01"), project: { projectName: "p" } },
          { agent: mk("kid003", "agy", "root01"), project: { projectName: "p" } },
          { agent: mk("kid004", "codex", "root01"), project: { projectName: "p" } },
        ],
        pageInfo: { hasMore: false, nextCursor: null },
      }),
      ref: () => ({
        timeline: {
          refetch: async () => ({
            epoch: "e", hasOlder: false, startCursor: null,
            entries: [{ item: { type: "user_message", text: "hi" }, timestamp: now, seqStart: 1, seqEnd: 1 }],
          }),
        },
      }),
    },
  } as never;
  const out = (await list({ source: "paseo" }, { paseo })) as { swarms: { providers: string[] }[] };
  expect(out.swarms).toHaveLength(1);
  const ref: string[] = [];
  for (const p of ["claude", "codex", "claude", "agy", "codex"]) if (!ref.includes(p)) ref.push(p);
  expect(out.swarms[0]!.providers).toEqual(ref);
  expect(out.swarms[0]!.providers).toEqual(["claude", "codex", "agy"]);
});

/** Rerun proof for boundedSwarmJson's byte budget (index.server.ts): the
 * 256 KiB cap counts UTF-8 bytes and the tail cut lands on a lead byte. The
 * server.test.ts pin is ASCII-only and asserts char length, so a char-count
 * cap (multibyte text at up to about 4x budget) and a mid-character or
 * mid-pair cut (lone surrogate, or a replacement char minted from a byte
 * cut) both pass it. Drive the real raw RPC with multibyte + astral text
 * past budget and pin bytes. */
test.serial("swarm.raw paseo tail stays within the byte budget on a lead byte", async () => {
  const { handlerServer } = await import("./scratch");
  const { registerSwarmServer } = await import("../index.server");
  const { rawRpc } = await import("../shared/swarm");
  const { server: rawServer, handlers } = handlerServer();
  registerSwarmServer(rawServer as never);
  const raw = handlers.get(rawRpc.name);
  if (!raw) throw new Error("swarm.raw not registered");
  const now = "2026-12-10T10:00:00Z";
  const mk = (id: string, parent?: string) => ({
    id, provider: "claude", model: null, title: id, status: "idle",
    labels: parent ? { "paseo.parent-agent-id": parent } : {}, archivedAt: null,
    attentionReason: null, lastError: undefined, updatedAt: now,
  });
  // 3-byte euro sign (U+20AC) and 4-byte astral (a surrogate pair in UTF-16)
  // sentinels: any cut inside either breaks the byteLength bound, the
  // lone-surrogate scan, or the lead-byte assertions below.
  const bigText = "€\uD83D\uDE00".repeat(90 * 1024);
  const paseo = {
    agents: {
      list: async () => ({
        entries: [
          { agent: mk("root01"), project: { projectName: "p" } },
          { agent: mk("kid001", "root01"), project: { projectName: "p" } },
        ],
        pageInfo: { hasMore: false, nextCursor: null },
      }),
      ref: () => ({
        timeline: {
          refetch: async () => ({
            epoch: "e", hasOlder: false, startCursor: null,
            entries: [{ item: { type: "user_message", text: bigText }, timestamp: now, seqStart: 1, seqEnd: 1 }],
          }),
        },
      }),
    },
  } as never;
  const out = (await raw({ id: "paseo:root01" }, { paseo })) as { files: { text: string; truncated: boolean }[] };
  const file = out.files[0]!;
  expect(file.truncated).toBe(true);
  const bytes = Buffer.from(file.text, "utf8");
  // The budget itself, in bytes — never a char count.
  expect(bytes.length).toBeLessThanOrEqual(256 * 1024 + 3);
  expect(Buffer.byteLength(file.text, "utf8")).toBe(bytes.length);
  // No lone surrogate and no minted replacement char from a mid-char cut.
  for (let i = 0; i < file.text.length; i++) {
    const c = file.text.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const n = file.text.charCodeAt(i + 1);
      expect(n >= 0xdc00 && n <= 0xdfff, `high surrogate at ${i} paired`).toBe(true);
      i++;
    } else {
      expect(c < 0xdc00 || c > 0xdfff, `lone low surrogate at ${i}`).toBe(true);
    }
  }
  expect(file.text).not.toContain("�");
  // The cut is at most 3 bytes past the budget (one lead-byte walk): the tail
  // is nearly the full budget, never a short char-count tail.
  expect(bytes.length).toBeGreaterThan(256 * 1024 - 4);
  expect(file.text.endsWith("}")).toBe(true);
});

/** Numerics pin for the extreme lanes the dense stuck/sort tests never reach:
 *  a safe-integer clock at
 *  either extreme, and post stamps 1 ms apart at the Date-range extremes
 *  (where a difference-of-stamps comparator could collapse to 0 if spacing
 *  ever exceeded 1). Also pins the empty spawn-tool name lane: no NaN-fold
 *  verdict change is allowed to reclassify "" as a spawn tool. */
test("paseo numerics: extreme clocks, extreme stamp order, empty spawn name", async () => {
  const { buildPaseoSwarm } = await import("../server/paseo");
  const { nextStuckAt } = await import("./refs");
  const { DEADLINE_PAD_MS } = await import("../server/timers");
  const mk = (u: string) => ({ id: "r1", provider: "p", model: null, title: "r", status: "running", labels: {}, archivedAt: null, updatedAt: u });
  const maxDate = new Date(8640000000000000).toISOString();
  const minDate = new Date(-8640000000000000).toISOString();
  // Safe-integer clocks at either extreme decide by sign, never by overflow: the clock is clamped
  // to the Date range, and a min-datable stamp at the minimum datable clock is not yet stuck.
  expect(await nextStuckAt([mk(maxDate) as never], 8640000000000000, 1000)).toBe(8640000000000000 + 1000 + DEADLINE_PAD_MS);
  expect(await nextStuckAt([mk(minDate) as never], -8640000000000000, 1000)).toBe(-8640000000000000 + 1000 + DEADLINE_PAD_MS);
  // Post order at the Date extremes: min, then the 1 ms-apart pair at the max
  // in ascending order — a comparator collapsing the 1 ms gap to 0 (or the
  // extreme gap overflowing) would reorder or mis-sequence them.
  const agent = { id: "r000001", provider: "p", model: null, title: "r", status: "idle", labels: {} };
  const entries = [8640000000000000, 8639999999999999, -8640000000000000].map((t, i) => ({
    item: { type: "user_message", text: "p" + i },
    timestamp: new Date(t).toISOString(),
  }));
  const swarm = buildPaseoSwarm(agent as never, [agent] as never, new Map([["r000001", entries]]) as never, 0, 1000);
  expect(swarm.posts.map((p) => [p.seq, p.text])).toEqual([[1, "p2"], [2, "p1"], [3, "p0"]]);
  // Empty spawn-tool name: never a native member, whatever the fold lane does.
  const emptyRow = {
    item: { type: "tool_call", callId: "c1", name: "", status: "completed", detail: { type: "unknown", input: { description: "d", agent_type: "exp" }, output: { summary: "res" } } },
    timestamp: "2026-12-11T10:00:00Z",
  };
  const emptySwarm = buildPaseoSwarm(agent as never, [agent] as never, new Map([["r000001", [emptyRow]]]) as never);
  expect(
    emptySwarm.members.some((m) => m.native),
  ).toBe(false);
});

/** parentOf fast-lane edges (server/paseo.ts): both end units inside (0x20, 0xa0)
 *  return verbatim; every JS trim char at an end — NBSP (the 0xa0 bound itself),
 *  em-space, BOM, line/paragraph separators, ideographic space — must fall through
 *  to `trim() || null`, and a non-trim char inside the range (U+0085 NEL) stays.
 *  Reference is the scalar `trim() || null` on every case; dropping the <0xa0
 *  bound or the fall-through passes the ASCII pins while mis-rooting these. */
test("parentOf trim edges match the scalar trim reference beyond ASCII whitespace", async () => {
  const { parentOf, PARENT_LABEL } = await import("../server/paseo");
  const base = { provider: "claude", model: null, title: "t", status: "idle" };
  const cases = [
    " r0 ", " r0 ", "﻿r0", " r0 ", "　r0",
    "r0", " ", " ", "  r0  ", "r0 ", "\t r0 \n",
  ];
  for (const v of cases) {
    expect(parentOf({ ...base, id: "k1", labels: { [PARENT_LABEL]: v } }), JSON.stringify(v)).toBe(v.trim() || null);
  }
});

/** Spawn-name fold lane (server/paseo.ts isSpawnTool): the first-unit |32 gate
 *  must never widen the anchored case-insensitive alternation — lookalikes whose
 *  first letter folds to s/i but whose body matches no alternative stay refused,
 *  ſ/ı (whose uppercases are S/I) stay refused, and odd-case spellings of the
 *  real names stay taken. Pinned through buildPaseoSwarm, its only caller here;
 *  the native-side twin is pinned in tests/native.test.ts. */
test("buildPaseoSwarm spawn gate refuses first-letter fold lookalikes only", async () => {
  const { buildPaseoSwarm } = await import("../server/paseo");
  const agent = { id: "r000001", provider: "p", model: null, title: "r", status: "idle", labels: {} };
  const row = (name: string) => ({
    item: { type: "tool_call", callId: "c1", name, status: "completed", detail: { type: "unknown", input: { description: "d", agent_type: "exp" }, output: { summary: "res" } } },
    timestamp: "2026-12-11T10:00:00Z",
  });
  for (const name of ["Ipawn_subagent", "Snvoke_subagent", "ipawn_agent", "snvoke_agent", "ſpawn_subagent", "ınvoke_subagent"]) {
    const s = buildPaseoSwarm(agent as never, [agent] as never, new Map([["r000001", [row(name)]]]) as never);
    expect(s.members.some((m) => m.native), name).toBe(false);
  }
  for (const name of ["Spawn_Agent", "INVOKE_SUBAGENT", "sPaWn_sUbAgEnT"]) {
    const s = buildPaseoSwarm(agent as never, [agent] as never, new Map([["r000001", [row(name)]]]) as never);
    expect(s.members.some((m) => m.native), name).toBe(true);
  }
});

/** Stuck-gate boundary lanes (server/paseo.ts earliestStuckDeadline): the
 *  already-stuck gate is strict (`clock - updated > limit`), so a stamp
 *  exactly at its deadline is still a candidate whose deadline is that
 *  instant plus the pad; one ms past it is skipped whole. The sparse-roster
 *  test above pins a non-candidate winner, never the equality lane or
 *  roster-order independence: a `>=` gate, a first-candidate-wins scan, or
 *  an unparseable-stamp block passed it while arming no timer (or the wrong
 *  one). Reference below spells the stated contract per agent. */
test("nextStuckAt gate lanes: exact deadline is a candidate, past it is skipped, order cannot matter", async () => {
  const { isStuck, nextStuckAt } = await import("./refs");
  const { DEADLINE_PAD_MS } = await import("../server/timers");
  const T0 = Date.parse("2026-12-10T10:00:00Z");
  const lim = 600_000;
  const mk = (id: string, over: object = {}) => ({
    id, provider: "p", model: null, title: id, status: "running", labels: {}, archivedAt: null,
    attentionReason: null, lastError: undefined, updatedAt: new Date(T0).toISOString(), ...over,
  });
  const refNext = (agents: readonly (ReturnType<typeof mk>)[], clock: number, limit: number): number | null => {
    let best: number | null = null;
    for (const a of agents) {
      if (a.status !== "running" || a.archivedAt || !a.updatedAt) continue;
      const updated = Date.parse(a.updatedAt as string);
      if (!Number.isFinite(updated) || clock - updated > limit) continue;
      const at = updated + limit + DEADLINE_PAD_MS;
      if (best === null || at < best) best = at;
    }
    return best;
  };
  // Equality lane: age == limit is not stuck yet, and its deadline is now+pad.
  const atDeadline = mk("eq");
  expect(isStuck(atDeadline as never, T0 + lim, lim)).toBe(false);
  expect(await nextStuckAt([atDeadline] as never, T0 + lim, lim)).toBe(T0 + lim + DEADLINE_PAD_MS);
  // One ms past: stuck, so no deadline is armed.
  expect(isStuck(atDeadline as never, T0 + lim + 1, lim)).toBe(true);
  expect(await nextStuckAt([atDeadline] as never, T0 + lim + 1, lim)).toBeNull();
  // Zero limit at the stamp instant: still a candidate (0 > 0 is false).
  expect(await nextStuckAt([atDeadline] as never, T0, 0)).toBe(T0 + DEADLINE_PAD_MS);
  // Sparse roster lanes against the reference: idle/archived with earlier
  // stamps never win, unparseable/missing stamps never block the winner,
  // a future stamp's deadline is its own, and ties keep the same instant.
  const rosters: [readonly ReturnType<typeof mk>[], number][] = [
    [[], T0],
    [[mk("unparseable", { updatedAt: "not-a-date" })], T0],
    [[mk("nostamp", { updatedAt: "" }), mk("missing", { updatedAt: undefined })], T0],
    [
      [
        mk("idle-early", { status: "idle", updatedAt: new Date(T0 - 1000).toISOString() }),
        mk("arch-early", { archivedAt: "2026-12-10T09:00:00Z", updatedAt: new Date(T0 - 1000).toISOString() }),
        mk("junk", { updatedAt: "junk" }),
        mk("later", { updatedAt: new Date(T0 + 5000).toISOString() }),
        mk("earlier", { updatedAt: new Date(T0 + 1000).toISOString() }),
      ],
      T0,
    ],
    [[mk("future", { updatedAt: new Date(T0 + 60_000).toISOString() })], T0],
    [[mk("tie-a"), mk("tie-b")], T0 + lim - 1],
  ];
  let checked = 0;
  for (const [roster, clock] of rosters) {
    expect(await nextStuckAt(roster as never, clock, lim), `roster ${roster.map((a) => a.id).join(",")}`).toBe(refNext(roster, clock, lim));
    checked++;
  }
  expect(checked).toBe(rosters.length);
  // Order independence over the sparse roster (reversed + rotated).
  const sparse = rosters[3]![0];
  expect(await nextStuckAt([...sparse].reverse() as never, T0, lim)).toBe(T0 + 1000 + lim + DEADLINE_PAD_MS);
  expect(await nextStuckAt([sparse[3]!, sparse[0]!, sparse[4]!, sparse[1]!, sparse[2]!] as never, T0, lim)).toBe(T0 + 1000 + lim + DEADLINE_PAD_MS);
});

/** parentOf landing lanes over the full BMP (server/paseo.ts): the trim
 *  fast lane returns the label verbatim only when BOTH end units sit in
 *  (0x20, 0xa0); every JS trim char landing at either end must fall through
 *  to `trim() || null`. The ASCII/whitespace cases above pin named trim
 *  chars, but a widened bound (e.g. `<= 0xa0` admitting NBSP, or a first-end
 *  only check) re-rooted only the landing char it widened past. Sweep every
 *  BMP code as a single-char label (both ends at once) against the scalar
 *  reference, plus both-end placements for every trim char and the bound
 *  neighbours, so a widened lane fails on its own code unit. */
test("parentOf matches the scalar trim reference at every BMP landing code", async () => {
  const { parentOf, PARENT_LABEL } = await import("../server/paseo");
  const base = { provider: "claude", model: null, title: "t", status: "idle" };
  const ref = (v: string) => v.trim() || null;
  const run = (v: string) => parentOf({ ...base, id: "k1", labels: { [PARENT_LABEL]: v } });
  let checked = 0;
  for (let cp = 0; cp <= 0xffff; cp++) {
    const ch = String.fromCharCode(cp);
    expect(run(ch), `cp ${cp.toString(16)}`).toBe(ref(ch));
    checked++;
    if (ch.trim() === "" || cp === 0x1f || cp === 0x21 || cp === 0x9f || cp === 0xa1 || cp === 0xd7ff || cp === 0xe000) {
      for (const v of [ch + "r0", "r0" + ch, ch + "r0" + ch]) {
        expect(run(v), `cp ${cp.toString(16)} ${JSON.stringify(v)}`).toBe(ref(v));
        checked++;
      }
    }
  }
  expect(checked).toBeGreaterThan(0xffff);
});

/** handleOf surrogate cascade (server/paseo.ts idHead6): dropping a lone high
 *  half at the 6-unit cut can expose a lone low half (or another high half) as
 *  the new end; the drop must repeat until the head is clean, never leaving the
 *  exposed half in the handle. Reference is the stated contract (no lone
 *  surrogate in the handle, valid pair ending at the cut kept whole). */
test("handleOf drops cascaded lone surrogate halves exposed at the cut", async () => {
  const { handleOf } = await import("../server/paseo");
  const mk = (id: string) => ({ id, provider: "p", model: null, title: "t", status: "idle", labels: {} }) as never;
  const lone = (s: string) => /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);
  for (const id of ["abcd\uDC00\uD83D", "abcd\uD83D\uD83D", "\uDC00\uDC00\uDC00\uDC00\uDC00\uD83D"]) {
    expect(lone(handleOf(mk(id))), JSON.stringify(id)).toBe(false);
  }
  expect(handleOf(mk("abcd\uDC00\uD83D"))).toBe("p-abcd");
  expect(handleOf(mk("abcd\uD83D\uD83D"))).toBe("p-abcd");
  expect(handleOf(mk("\uDC00\uDC00\uDC00\uDC00\uDC00\uD83D"))).toBe("p-");
});

/** SIMD-review lane equivalence (auto-fix, test-only): idHead6's second walk
 *  (server/paseo.ts) must keep a valid surrogate pair ending exactly at the
 *  6-unit cut whole: the low-at-end drop stops when the preceding unit is a
 *  high half. Existing cascade pins lane only lone-half ends: dropping that
 *  preceding-high break (or the second walk) strips a valid astral char's low
 *  — or keeps a lone low — while those pins still pass. Pin every pair lane
 *  against the scalar first-6-units reference. */
test("handleOf keeps a valid surrogate pair ending at the 6-unit cut whole", async () => {
  const { handleOf } = await import("../server/paseo");
  const mk = (id: string) => ({ id, provider: "p", model: null, title: "t", status: "idle", labels: {} }) as never;
  // Scalar reference: first 6 code units, then drop a trailing lone high half
  // (straddled pair) and, repeatedly, a trailing lone low half whose preceding
  // unit is not a high half (a valid pair ending at the cut survives whole).
  const refHead6 = (id: string): string => {
    let end = Math.min(6, id.length);
    while (end > 0) {
      const u = id.charCodeAt(end - 1);
      if (u < 0xd800 || u >= 0xdc00) break;
      end--;
    }
    while (end > 0) {
      const u = id.charCodeAt(end - 1);
      if (u < 0xdc00 || u > 0xdfff) break;
      const prev = end > 1 ? id.charCodeAt(end - 2) : -1;
      if (prev >= 0xd800 && prev <= 0xdbff) break;
      end--;
    }
    return id.slice(0, end);
  };
  const lone = (s: string) => /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s.slice(2));
  const cases: [string, string][] = [
    ["abcd\uD83D\uDE00", "p-abcd\uD83D\uDE00"],
    ["abc\uD83D\uDE00", "p-abc\uD83D\uDE00"],
    ["\uD83D\uDE00\uD83D\uDE00", "p-\uD83D\uDE00\uD83D\uDE00"],
    ["ab\uD83D\uDE00cd", "p-ab\uD83D\uDE00cd"],
    ["abcde\uD83D\uDE00x", "p-abcde"],
    ["xxxxx\uDC00", "p-xxxxx"],
    ["abcd\uDC00\uDE00", "p-abcd"],
  ];
  let checked = 0;
  for (const [id, want] of cases) {
    const got = handleOf(mk(id));
    expect(got, JSON.stringify(id)).toBe(want);
    expect(got, JSON.stringify(id)).toBe("p-" + refHead6(id));
    expect(lone(got), JSON.stringify(id)).toBe(false);
    checked++;
  }
  expect(checked).toBe(cases.length);
});

/** Blank-text lane bounds (server/paseo.ts buildPaseoSwarm): the
 *  (0x20, 0xa0) first-unit shortcut at the user_message gate is the same
 *  bound parentOf's BMP sweep pins for trim, but that sweep never reaches
 *  this gate: a widened bound (<= 0xa0, >= 0x20) admitted NBSP/space
 *  blanks as posts, and a narrowed one dropped NEL/astral first units,
 *  while the whitespace-only render pin ("  " text) still passed. Sweep
 *  every BMP first unit as a single-char user_message against the scalar
 *  trim reference; a blank emits no post, a non-blank emits itself. */
test("buildPaseoSwarm blank gate matches the scalar trim reference at every BMP first code", async () => {
  const { buildPaseoSwarm } = await import("../server/paseo");
  const agent = { id: "r000001", provider: "p", model: null, title: "r", status: "idle", labels: {} };
  const postsFor = (text: string) =>
    buildPaseoSwarm(agent as never, [agent] as never, new Map([["r000001", [{ item: { type: "user_message", text }, timestamp: "2026-12-11T10:00:00Z" }]]]) as never).posts;
  let checked = 0;
  for (let cp = 0; cp <= 0xffff; cp++) {
    const ch = String.fromCharCode(cp);
    const posts = postsFor(ch);
    if (ch.trim() === "") {
      expect(posts.length, `cp ${cp.toString(16)}`).toBe(0);
    } else {
      expect(posts.length, `cp ${cp.toString(16)}`).toBe(1);
      expect(posts[0]!.text, `cp ${cp.toString(16)}`).toBe(ch);
    }
    checked++;
  }
  expect(checked).toBe(0x10000);
});

/** Stem-numbering lane (server/paseo.ts nativeName): the widen-by-4 loop
 *  can exhaust the whole callId while its stripped candidate is still
 *  taken (distinct callIds differing only in stripped chars); only then
 *  does the stem numbering run. The pins in tests/art.test.ts stop at a
 *  free widened name, so dropping the numbering merged the third call
 *  into the second member while those pins passed. Reference is the
 *  stated contract: short name, widened name, then numbered stems. */
test("buildPaseoSwarm numbers a native stem still taken at full callId width", async () => {
  const { buildPaseoSwarm } = await import("../server/paseo");
  const agent = { id: "r000001", provider: "p", model: null, title: "r", status: "idle", labels: {} };
  const call = (callId: string, desc: string, ts: string) => ({
    item: { type: "tool_call", callId, name: "Task", status: "completed", detail: { type: "sub_agent", subAgentType: "AB", description: desc, log: `r-${desc}` } },
    timestamp: ts,
  });
  const rows = [
    call("x 1234", "first", "2026-12-10T10:00:00Z"),
    call("x1234", "second", "2026-12-10T10:01:00Z"),
    call("x  1234", "third", "2026-12-10T10:02:00Z"),
    call("x   1234", "fourth", "2026-12-10T10:03:00Z"),
  ];
  const s = buildPaseoSwarm(agent as never, [agent] as never, new Map([["r000001", rows]]) as never);
  expect(s.members.map((m) => m.name)).toEqual(["p-r00000", "AB-1234", "AB-x1234", "AB-x1234-2", "AB-x1234-3"]);
  expect(s.posts.map((p) => `${p.from}>${p.to.join(",")} ${p.text}`)).toEqual([
    "p-r00000>AB-1234 first",
    "AB-1234>p-r00000 [completed] r-first",
    "p-r00000>AB-x1234 second",
    "AB-x1234>p-r00000 [completed] r-second",
    "p-r00000>AB-x1234-2 third",
    "AB-x1234-2>p-r00000 [completed] r-third",
    "p-r00000>AB-x1234-3 fourth",
    "AB-x1234-3>p-r00000 [completed] r-fourth",
  ]);
});

/** Index-loop pin for buildPaseoSwarm's entry scan (server/paseo.ts): the
 * for-of-to-index conversion must keep the same verdicts on a sparse
 * timeline — a hole reads undefined into the entry destructure and throws,
 * exactly as the iterator form did, instead of silently skipping the row
 * (which a skip-on-undefined rewrite would do and renumber posts). */
test("buildPaseoSwarm entry scan throws on a sparse timeline hole like the for-of form", async () => {
  const { buildPaseoSwarm } = await import("../server/paseo");
  const agent = { id: "r000001", provider: "p", model: null, title: "r", status: "idle", labels: {} };
  const holey: unknown[] = [{ item: { type: "user_message", text: "before" }, timestamp: "2026-12-11T10:00:00Z" }, , { item: { type: "user_message", text: "after" }, timestamp: "2026-12-11T10:01:00Z" }];
  expect(holey.length).toBe(3);
  expect(() => buildPaseoSwarm(agent as never, [agent] as never, new Map([["r000001", holey]]) as never, 0, 1000)).toThrow(TypeError);
});

/** SIMD-review lane equivalence (auto-fix, test-only): spanMs sanitizer lane
 *  in server/timers.ts (safe-integer, >= 0, <= MAX_TIMER_MS, +0 for -0, else STUCK_MS) decides
 *  exact deadlines through isStuck/nextStuckAt. Existing pins lane the cap
 *  boundary, a fractional threshold, and absurd finites, but never -0, negative,
 *  NaN, non-finite, subnormal, or unsafe thresholds on their own bits: a loosened
 *  guard or dropped +0 would arm a signed/fractional deadline while those pins pass.
 *  Pin every lane bit-exact (sign of zero included) against the scalar reference. */
test("paseo stuck-threshold lanes match the spanMs scalar reference bit-for-bit", async () => {
  const { isStuck, nextStuckAt } = await import("./refs");
  const { STUCK_MS } = await import("../server/timers");
  const { DEADLINE_PAD_MS } = await import("../server/timers");
  const { MAX_TIMER_MS: CAP } = await import("../server/timers");
  const T0 = Date.parse("2026-12-10T10:00:00Z");
  const mk = (id: string) => ({ id, provider: "p", model: null, title: id, status: "running", labels: {}, archivedAt: null, updatedAt: new Date(T0).toISOString() });
  const refLimit = (v: number): number => Number.isSafeInteger(v) && v >= 0 && v <= CAP ? v + 0 : STUCK_MS;
  const a = mk("lane");
  const lanes: number[] = [-0, 0, 1, 50, 600_000, CAP, CAP + 1, Number.MAX_SAFE_INTEGER, 2 ** 53, 1e21, 1e308, Number.MAX_VALUE, -1, -600_000, 0.5, -0.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.MIN_VALUE];
  let checked = 0;
  for (const v of lanes) {
    const lim = refLimit(v);
    const wantNext = T0 + lim + DEADLINE_PAD_MS;
    const gotNext = await nextStuckAt([a] as never, T0, v);
    expect(gotNext, "stuckMs=" + String(v)).toBe(wantNext);
    expect(Object.is(gotNext, wantNext), "stuckMs sign-of-zero " + String(v)).toBe(true);
    expect(isStuck(a as never, T0, v), "isStuck stuckMs=" + String(v)).toBe(false);
    expect(isStuck(a as never, T0 + lim + 1, v), "isStuck past stuckMs=" + String(v)).toBe(true);
    checked++;
  }
  expect(checked).toBe(lanes.length);
  expect(Object.is(refLimit(-0), -0)).toBe(false);
  expect(refLimit(Number.MAX_SAFE_INTEGER)).toBe(STUCK_MS);
});

/** SIMD-review lane equivalence (auto-fix, test-only): isSpawnTool length+fold lane
 *  stack in server/paseo.ts (exact lowercase at 11/14/15 units, else only a |32
 *  first-unit s/i reaches the case-insensitive regex; other lengths refuse). Existing
 *  pins lane fold lookalikes, odd-case names, and empty, but never non-11/14/15
 *  lengths folding to s/i nor padded/truncated real names: a widened length set or
 *  dropped fold gate would admit lookalikes while named pins pass. Pin against regex. */
test("buildPaseoSwarm spawn-tool length and fold lanes match the regex reference", async () => {
  const { buildPaseoSwarm } = await import("../server/paseo");
  const agent = { id: "r000001", provider: "p", model: null, title: "r", status: "idle", labels: {} };
  const row = (name: string) => ({ item: { type: "tool_call", callId: "c1", name, status: "completed", detail: { type: "unknown", input: { description: "d", agent_type: "exp" }, output: { summary: "res" } } }, timestamp: "2026-12-11T10:00:00Z" });
  const ref = (name: string) => /^(spawn_subagent|invoke_subagent|spawn_agent)$/i.test(name);
  const names = ["", "spawn_agent", "spawn_subagent", "invoke_subagent", "Spawn_Agent", "INVOKE_SUBAGENT", "sPaWn_sUbAgEnT", "sPaWn_AgEnT", "spawn_agen", "spawn_agentx", "spawn_agent ", " spawn_agent", "spawn_subagen", "spawn_subagentx", "invoke_subagen", "invoke_subagentt", "Ipawn_subagent", "Snvoke_subagent", "ipawn_agent", "snvoke_agent", "xspawn_agent", "SPAWN_AGENT", "invoke_SUBAGENT"];
  let checked = 0;
  for (const name of names) {
    const s = buildPaseoSwarm(agent as never, [agent] as never, new Map([["r000001", [row(name)]]]) as never);
    expect(s.members.some((m) => m.native), JSON.stringify(name)).toBe(ref(name));
    checked++;
  }
  expect(checked).toBe(names.length);
  expect(ref("sPaWn_AgEnT")).toBe(true);
  expect(ref("Ipawn_subagent")).toBe(false);
});

test("a turn started before a plugin reload reads as running until its claim goes", async () => {
  const { watchAgySwarm } = await import("../server/agy-watch");
  const conv = "77777777-7777-4777-8777-777777777777";
  const dir = scratchRoot("agyreload-");
  const swarm = join(dir, "antigravity-cli", "brain", conv, ".system_generated", "swarm");
  const sendLogs = join(dir, "logs");
  mkdirSync(swarm, { recursive: true });
  mkdirSync(sendLogs);
  writeFileSync(join(swarm, "members.json"), JSON.stringify({ members: { coordinator: { conversation_id: conv, role: "Coordinator" } } }));
  writeFileSync(join(swarm, "board.jsonl"), "");
  writeFileSync(join(sendLogs, `${conv}.jsonl`), `${JSON.stringify({ event: "sent", text: "go", at: Date.now() })}\n`);
  // The claim is all a reloaded plugin has of the turn: the old plugin's pid, gone, and agy's.
  const lock = join(sendLogs, `${conv}.lock`);
  writeFileSync(lock, `2147483647 ${process.pid}\n`);
  const seen: unknown[] = [];
  const stop = watchAgySwarm(id(conv), (u) => seen.push(u.exchange), { root: dir, debounceMs: 5, sendLogs });
  try {
    expect(seen).toMatchObject([{ working: true, error: null }]);
    rmSync(lock);
    await waitFor(() => seen.length === 2, 3000, "the freed claim to reach the board");
    expect(seen[1]).toMatchObject({ working: false, error: "agy stopped before replying" });
  } finally {
    stop();
  }
  // agy killed: its claim stays, and nothing in the folder changes.
  const agy = Bun.spawn(["sleep", "20"]);
  writeFileSync(lock, `2147483647 ${agy.pid}\n`);
  seen.length = 0;
  const stopSecond = watchAgySwarm(id(conv), (u) => seen.push(u.exchange), { root: dir, debounceMs: 5, sendLogs, claimCheckMs: 20 });
  try {
    expect(seen).toMatchObject([{ working: true, error: null }]);
    agy.kill();
    await agy.exited;
    await waitFor(() => seen.length === 2, 3000, "agy's death to reach the board");
    expect(seen[1]).toMatchObject({ working: false, error: "agy stopped before replying" });
  } finally {
    agy.kill();
    stopSecond();
  }
});

test("waiting to check a reloaded turn's claim does not use up the debounce of the next write", async () => {
  const conv = "77777777-7777-4777-8777-777777777774";
  const dir = scratchRoot("agyclaimwait-");
  const swarm = join(dir, "antigravity-cli", "brain", conv, ".system_generated", "swarm");
  const sendLogs = join(dir, "agy-send");
  mkdirSync(swarm, { recursive: true });
  mkdirSync(sendLogs);
  writeFileSync(join(swarm, "members.json"), JSON.stringify({ members: { coordinator: { conversation_id: conv, role: "Coordinator" } } }));
  writeFileSync(join(swarm, "board.jsonl"), "");
  writeFileSync(join(sendLogs, `${conv}.jsonl`), `${JSON.stringify({ event: "sent", text: "go", at: Date.now() })}\n`);
  writeFileSync(join(sendLogs, `${conv}.lock`), `2147483647 ${process.pid}\n`);
  const { watchAgySwarm } = await import("../server/agy-watch");
  const seen: unknown[] = [];
  const delays: unknown[] = [];
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = ((fn: () => void, ms?: number) => {
    delays.push(ms);
    return realSetTimeout(fn, ms);
  }) as typeof setTimeout;
  const stop = watchAgySwarm(id(conv), (u) => seen.push(u), { root: dir, debounceMs: 37, sendLogs, claimCheckMs: 60_123 });
  try {
    expect(delays).toContain(60_123);
    // Longer than DEBOUNCE_MAX_MS, which bounds a run of writes, not this wait.
    await Bun.sleep(350);
    delays.length = 0;
    writeFileSync(join(swarm, "board.jsonl"), `${JSON.stringify({ seq: 1, agent: "coordinator", text: "hi", time: "" })}\n`);
    await waitFor(() => seen.length === 2, 3000, "the post to reach the board");
    expect(delays).toContain(37);
  } finally {
    stop();
    globalThis.setTimeout = realSetTimeout;
  }
});

test("a reply too long to show says that it was cut", () => {
  const conv = "77777777-7777-4777-8777-777777777775";
  const dir = scratchRoot("agylongreply-");
  const replyOf = (response: string) => {
    writeFileSync(join(dir, `${conv}.jsonl`), [{ event: "sent", text: "go", at: 1 }, { event: "result", result: { status: "SUCCESS", response } }].map((l) => `${JSON.stringify(l)}\n`).join(""));
    return lastExchange(id(conv), dir)?.reply;
  };
  expect(replyOf("x".repeat(4000))).toBe("x".repeat(4000));
  expect(replyOf("y".repeat(4001))).toBe(`${"y".repeat(4000)}\n[reply cut here]`);
});

test("a claim for a send not in the log yet does not revive the message before it", () => {
  const conv = "77777777-7777-4777-8777-777777777776";
  const dir = scratchRoot("agypreflight-");
  writeFileSync(join(dir, `${conv}.jsonl`), `${JSON.stringify({ event: "sent", text: "old", at: 1 })}\n`);
  writeFileSync(join(dir, `${conv}.lock`), `${process.pid}\n`);
  expect(lastExchange(id(conv), dir)).toMatchObject({ text: "old", working: false, error: "agy stopped before replying" });
});

test.serial("agy outliving the plugin process that started it still reads as running, and refuses a second send", async () => {
  const dir = scratchRoot("agyorphan-");
  const bin = join(dir, "bin");
  const gate = join(dir, "gate");
  const sendLogs = join(dir, "logs");
  mkdirSync(bin);
  // Ends by itself after 20 s if the test dies before opening the gate.
  writeFileSync(join(bin, "agy"), `#!/bin/sh\ncat > /dev/null\ni=0\nwhile [ ! -e "${gate}" ] && [ $i -lt 400 ]; do sleep 0.05; i=$((i+1)); done\necho '{"event":"result","result":{"status":"SUCCESS","response":"late"}}'\n`, { mode: 0o755 });
  const script = `const { sendToAgy } = await import(${JSON.stringify(join(import.meta.dir, "../server/agysend.ts"))}); await sendToAgy(${JSON.stringify(id(IDLE))}, "go", ${JSON.stringify(sendLogs)}, ${JSON.stringify(root)}); await Bun.sleep(20_000);`;
  const plugin = Bun.spawn([process.execPath, "-e", script], { env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH ?? ""}` }, stdout: "ignore", stderr: "ignore" });
  try {
    const lock = join(sendLogs, `${IDLE}.lock`);
    await waitFor(() => existsSync(lock) && /^\d+ \d+$/.test(readFileSync(lock, "utf8").trim()), 10_000, "the claim to name agy");
    plugin.kill("SIGKILL");
    await plugin.exited;
    expect(lastExchange(id(IDLE), sendLogs)).toMatchObject({ text: "go", working: true, error: null });
    await expect(sendToAgy(id(IDLE), "second", sendLogs, root)).rejects.toThrow("still being handled");
  } finally {
    plugin.kill("SIGKILL");
    writeFileSync(gate, "");
  }
  await waitFor(() => lastExchange(id(IDLE), sendLogs)?.reply === "late", 10_000, "agy's reply after the reload");
});

test("an unread swarm is an error, not an empty list, when no other swarm is left to show", async () => {
  const { PARENT_LABEL } = await import("../server/paseo");
  const { buildPaseoSwarmsFromAgents, createPaseoCache } = await import("../server/paseo-watch");
  const now = Date.parse("2026-12-10T10:00:00Z");
  const mk = (name: string, parent?: string) => ({
    id: name, provider: "claude", model: null, title: name, status: "idle", labels: parent ? { [PARENT_LABEL]: parent } : {},
    archivedAt: null, attentionReason: null, lastError: undefined, updatedAt: new Date(now - 1000).toISOString(), workspace: "p",
  });
  const paseo = {
    agents: {
      ref: (name: string) => ({
        timeline: {
          refetch: async () => {
            if (name.startsWith("bad")) throw new Error("fetch boom");
            return { epoch: "e", hasOlder: false, startCursor: null, entries: [] };
          },
        },
      }),
    },
  } as never;
  const build = (agents: unknown[]) => buildPaseoSwarmsFromAgents(paseo, createPaseoCache(), agents as never, undefined, { now });
  const { restore } = captureErrors();
  try {
    await expect(build([mk("bad1"), mk("kid1", "bad1"), mk("lone")])).rejects.toThrow("fetch boom");
    expect((await build([mk("bad1"), mk("kid1", "bad1"), mk("ok"), mk("kid2", "ok")])).swarms.map((s) => s.id)).toEqual(["paseo:ok"]);
  } finally {
    restore();
  }
});
