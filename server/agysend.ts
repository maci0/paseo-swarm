// Messages an Antigravity CLI swarm's coordinator: resumes its conversation with `agy -r <id>` in
// print mode, in the workspace agy recorded for it, and hands the text over on stdin as one
// stream-json user message, as typing in its chat would. agy has no in-process API for this, so
// it runs as a child process; the text never goes on the command line.
import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { accessSync, closeSync, constants, existsSync, fchmodSync, fstatSync, fsyncSync, linkSync, mkdirSync, openSync, readSync, renameSync, statSync, unlinkSync } from "node:fs";
import { homedir, uptime } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import type { Exchange } from "../shared/swarm";
import { CONV_ID } from "./native";
import { writeAll } from "./seen";
import { STUCK_MS, timerDelay } from "./timers";

/** The agy CLI's data dir under ~/.gemini; conversations of other products are not its to resume. */
const CLI_PRODUCT = "antigravity-cli";
const IDLE = "CASCADE_RUN_STATUS_IDLE";
/** A resume that fails (unknown conversation, signed out, bad workspace) exits within this; one still running has begun its turn. */
const START_MS = 5000;
/** How much of a send log's head is read: covers sendRpc's 20,000-unit cap even when every char JSON-escapes to 6 bytes. */
const LOG_HEAD_BYTES = 128 * 1024;
/** How much of its tail is read: agy's result line, which holds the whole reply. */
const LOG_TAIL_BYTES = 1024 * 1024;
const REPLY_MAX = 4000;

/**
 * Sends still running, by conversation: one turn at a time per coordinator. Null is sendToAgy's
 * hold on a conversation while it has no live child.
 */
const running = new Map<string, ChildProcess | null>();

/**
 * Cross-process claim beside the send log: `running` covers one plugin process, and a second one
 * (plugin reload, another daemon) would replace a live turn's log. It holds our pid, then the turn's
 * agy pid once that runs, since agy outlives a reload and this process does not. Published by link()
 * from a written temp, so rivals never see it half written. Held until the turn's child exits, or
 * until the send is refused.
 */
function lockPath(logDir: string, conv: string): string {
  return join(logDir, `${conv}.lock`);
}

/** A pid as the claim writes it: plain decimal, no padding. Anything else is not our stamp. */
const PID_RE = /^[1-9][0-9]*$/;

function readLock(path: string): string {
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(64);
    return buf.toString("utf8", 0, readSync(fd, buf, 0, buf.length, 0)).trim();
  } finally {
    closeSync(fd);
  }
}

/**
 * How long an empty claim is left alone. Only the fallback in publishClaim (no hard links) shows
 * one, between its create and its pid write; a claim still empty after this is a crashed holder's.
 */
const CLAIM_GRACE_MS = 1000;
const CLAIM_POLL_MS = 2;
const PID_STR = `${process.pid}`;
/** Slack for coarse file timestamps when a claim's mtime is compared with a start time. */
const START_SLACK_MS = 100;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** The stamp at `path`, waiting out an empty one for CLAIM_GRACE_MS; null when the claim is gone. */
async function settledStamp(path: string): Promise<string | null> {
  const deadline = performance.now() + CLAIM_GRACE_MS;
  for (;;) {
    let stamp: string;
    try {
      stamp = readLock(path);
    } catch {
      return null;
    }
    if (stamp !== "" || performance.now() >= deadline) return stamp;
    await sleep(CLAIM_POLL_MS);
  }
}

/**
 * Whether `pidText`, from the claim at `path`, names a running process. A live pid is not
 * enough: a claim left by a crash outlives its pid, which another process (or, in a restarted
 * container, this one) can get. So a claim older than the host's boot, or one with our pid older
 * than this process, is stale.
 */
function isLiveHolder(path: string, pidText: string): boolean {
  const pid = PID_RE.test(pidText) ? Number(pidText) : Number.NaN;
  if (!(pid <= 2_147_483_647)) return false; // past pid_t, process.kill throws a TypeError
  const since = pid === process.pid ? performance.timeOrigin : Date.now() - uptime() * 1000;
  const st = statSync(path, { throwIfNoEntry: false });
  if (st && st.mtimeMs < since - START_SLACK_MS) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as { code?: unknown }).code === "EPERM";
  }
}

/** Whether the claim stamped `stamp` belongs to a running process: the plugin that took it, or its agy. */
const heldByLiveProcess = (path: string, stamp: string): boolean => stamp.split(" ").some((pid) => isLiveHolder(path, pid));

/** Whether the claim at `path` names a running agy. One without an agy pid is for a send not in the log yet. */
function claimedTurnRuns(path: string): boolean {
  try {
    return isLiveHolder(path, readLock(path).split(" ")[1] ?? "");
  } catch {
    return false; // no claim
  }
}

/** Adds the turn's agy pid to our claim, in place so its inode stays. A failure costs only what a reload would know of the turn. */
function nameTurn(path: string, pid: number): void {
  try {
    const fd = openSync(path, "r+");
    try {
      writeAll(fd, `${PID_STR} ${pid}\n`);
    } finally {
      closeSync(fd);
    }
  } catch {
    if (!sendWarned.has("claimpid")) warnOnce("claimpid", `claim ${path} could not name the running agy; after a plugin reload its turn reads as stopped`);
  }
}

/** Removes the claim at `path` if it still reads `expected`. It is renamed aside before the check, so a claim published meanwhile is put back, never deleted. */
function removeClaim(path: string, expected: string): void {
  const trash = `${path}.stale.${PID_STR}.${randomUUID()}`;
  try {
    renameSync(path, trash);
  } catch {
    return; // already released or reclaimed
  }
  let stamp: string | null = null;
  try {
    stamp = readLock(trash);
  } catch { /* unreadable: put it back below */ }
  try {
    // link(), not rename(): it cannot overwrite a third holder's claim.
    if (stamp !== expected) linkSync(trash, path);
  } catch { /* the name is taken again: that holder keeps the turn */ }
  try {
    unlinkSync(trash);
  } catch { /* leftover trash is harmless */ }
}

/** Identity of a published claim's inode. */
type Claim = { dev: number; ino: number };

/** Whether `path` still names the claim this process published (inode and pid stamp). */
function holdsClaim(path: string, claim: Claim): boolean {
  try {
    const st = statSync(path);
    return st.dev === claim.dev && st.ino === claim.ino && readLock(path) === PID_STR;
  } catch {
    return false;
  }
}

/** Creates the claim at `path`; null when one exists. Throws when the folder cannot be written. */
function publishClaim(path: string): Claim | null {
  const tmp = `${path}.tmp.${PID_STR}`;
  const write = (file: string, flags: "w" | "wx"): Claim => {
    const fd = openSync(file, flags, 0o644);
    try {
      writeAll(fd, `${PID_STR}\n`);
      const { dev, ino } = fstatSync(fd);
      return { dev, ino };
    } finally {
      closeSync(fd);
    }
  };
  try {
    const claim = write(tmp, "w");
    try {
      linkSync(tmp, path);
      return claim;
    } catch (e) {
      if ((e as { code?: unknown }).code === "EEXIST") return null;
    }
    // No hard links on this filesystem: create, then write. If this stalls past CLAIM_GRACE_MS in
    // between, a rival may have taken the turn.
    const direct = write(path, "wx");
    return holdsClaim(path, direct) ? direct : null;
  } catch (e) {
    if ((e as { code?: unknown }).code === "EEXIST") return null;
    throw e;
  } finally {
    try {
      unlinkSync(tmp);
    } catch { /* never created, or a harmless leftover */ }
  }
}

/** Takes the conversation's cross-process claim; null when a running process holds it. */
async function claimLock(logDir: string, conv: string): Promise<Claim | null> {
  // Owner-only: the logs beside the claim hold message text and replies.
  mkdirSync(logDir, { recursive: true, mode: 0o700 });
  const path = lockPath(logDir, conv);
  for (let attempt = 0; attempt < 3; attempt++) {
    const claim = publishClaim(path);
    if (claim) return claim;
    const stamp = await settledStamp(path);
    if (stamp === null) continue;
    if (heldByLiveProcess(path, stamp)) return null;
    removeClaim(path, stamp);
  }
  return null;
}

function releaseLock(logDir: string, conv: string): void {
  const path = lockPath(logDir, conv);
  try {
    const stamp = readLock(path);
    if (stamp.split(" ")[0] === PID_STR) removeClaim(path, stamp);
  } catch { /* already released or reclaimed */ }
}

const listeners = new Map<string, Set<() => void>>();

function notifySend(conv: string) {
  // A throwing listener must not stop the others or the send lifecycle around this call. The set is
  // copied because a listener may unsubscribe itself or another while it runs.
  const set = listeners.get(conv);
  if (!set) return;
  for (const fn of [...set]) {
    // Unsubscribed by an earlier listener in this round.
    if (!set.has(fn)) continue;
    try {
      fn();
    } catch (e) {
      if (!sendWarned.has("listener")) warnOnce("listener", `send-change listener for ${conv} threw (${(e as { message?: unknown }).message ?? "unknown"}); that listener missed a refresh`);
    }
  }
}

/** Whether this process runs the conversation's turn, and so notifies when it ends. */
export const runsTurn = (conv: string): boolean => running.has(conv.toLowerCase());

/** Notifies when a send to `conv` starts or its child process exits. Returns an unsubscribe fn. */
export function onAgySendChange(conv: string, listener: () => void): () => void {
  // Ids keep the caller's spelling; sends notify under the lowercased id.
  const key = conv.toLowerCase();
  let set = listeners.get(key);
  if (!set) listeners.set(key, (set = new Set()));
  set.add(listener);
  let done = false;
  return () => {
    if (done) return;
    done = true;
    set.delete(listener);
    // Keep a newer subscriber's set, created after this one emptied.
    if (set.size === 0 && listeners.get(key) === set) listeners.delete(key);
  };
}

const CONV_PREFIX = `agy:${CLI_PRODUCT}:`;

/** The coordinator conversation of an `agy:antigravity-cli:<uuid>` swarm id, else null. */
export function coordinatorConversation(id: string): string | null {
  if (!id.startsWith(CONV_PREFIX)) return null;
  const conv = id.slice(CONV_PREFIX.length);
  // The result names files in the log folder: only a bare UUID passes.
  return CONV_ID.test(conv) ? conv : null;
}

const NO_RECORD = "Antigravity has no record of this coordinator's conversation.";
const BUSY_MSG = "The coordinator is mid-turn; send again when it stops.";
const UNREAD_MSG = "Antigravity's conversation records cannot be read right now, so the coordinator may be mid-turn; try again shortly.";
const AMBIGUOUS_MSG = "Antigravity has several differing records of this conversation, so the coordinator may be mid-turn.";
/**
 * agy locks its file while it writes. A locked read is retried on a new connection, for about 2 s in
 * all, then refused as unread: a lock says nothing about whether the conversation exists.
 */
const DB_BUSY_TIMEOUT_MS = 100;
const DB_BUSY_ATTEMPTS = 10;
const DB_BUSY_RETRY_MS = 100;
/** Distinct summary rows judged per send; one more is fetched to detect a larger set (see workspaceOf). */
const SUMMARY_MAX_ROWS = 6;
/** Cap on one workspace_uris value; agy stores a short JSON array of file URIs. One character more is fetched to detect a longer value. */
const SUMMARY_URI_MAX_CHARS = 64 * 1024;
/**
 * Every row of one conversation, whatever case its id is spelled in: swarm ids keep the brain
 * folder's spelling. The table is agy's and is only read, so a send scans it (a few
 * thousand rows) rather than adding an index. conversation_id is its primary key, but a damaged copy without the
 * constraint can hold an idle and a running duplicate, so all rows are returned.
 */
const SUMMARY_SQL = `select distinct substr(workspace_uris, 1, ${SUMMARY_URI_MAX_CHARS + 1}) as workspace_uris, status, not_fully_idle, last_modified_time from conversation_summaries where conversation_id = ? collate nocase limit ${SUMMARY_MAX_ROWS + 1}`;
const BUSY_RE = /database is locked|database table is locked|busy/i;
const isBusy = (e: unknown): boolean =>
  typeof e === "object" && e !== null &&
  ((e as { errcode?: unknown }).errcode === 5 || BUSY_RE.test(String((e as { message?: unknown }).message ?? "")));

/**
 * Read errors that can come from racing agy's own write: SQLITE_IOERR 10, SQLITE_CORRUPT 11 and
 * SQLITE_NOTADB 26. Treated like a lock. SQLITE_ERROR 1 (no such table, empty file) is an answer.
 */
const TRANSIENT_RE = /disk I\/O error|database disk image is malformed|file is not a database/i;
const isTransientRead = (e: unknown): boolean =>
  typeof e === "object" && e !== null &&
  (((e as { errcode?: unknown }).errcode === 10 || (e as { errcode?: unknown }).errcode === 11 || (e as { errcode?: unknown }).errcode === 26) ||
    TRANSIENT_RE.test(String((e as { message?: unknown }).message ?? "")));

/** The conversation's summary rows. Throws UNREAD_MSG when agy's file stays locked or torn, NO_RECORD when it is missing or has no such table. */
async function summaryRows(path: string, conv: string): Promise<unknown[]> {
  for (let attempt = 0; attempt < DB_BUSY_ATTEMPTS; attempt++) {
    if (attempt > 0) await sleep(DB_BUSY_RETRY_MS);
    let db: DatabaseSync | null = null;
    try {
      db = new DatabaseSync(path, { readOnly: true, timeout: DB_BUSY_TIMEOUT_MS });
      return db.prepare(SUMMARY_SQL).all(conv);
    } catch (e) {
      if (isBusy(e) || isTransientRead(e)) continue;
      // sqlite reports a missing and an unreadable file alike (SQLITE_CANTOPEN); only the second is worth a warning.
      if (!db && existsSync(path) && !sendWarned.has("summaryopen")) warnOnce("summaryopen", `conversation summaries ${path} unreadable; send verdict reads as no record`);
      throw new Error(NO_RECORD);
    } finally {
      db?.close();
    }
  }
  throw new Error(UNREAD_MSG);
}

// Only an explicit false-like value is idle; NULL or anything unknown counts as running.
const notFullyIdle = (v: unknown): boolean =>
  v !== 0 && v !== false && v !== "0" && v !== "0.0" && v !== "" && v !== "false";

/**
 * Whether the conversation has no turn running. agy leaves `status` empty on conversations it never
 * loaded again, so an empty one counts as stopped once its last change is older than STUCK_MS.
 */
function isIdleRow(row: Record<string, unknown>): boolean {
  if (notFullyIdle(row.not_fully_idle)) return false;
  if (row.status === IDLE) return true;
  if (row.status !== "") return false;
  const changed = Date.parse(String(row.last_modified_time).replace(" ", "T"));
  // agy's zero time (year 1) means the change was never recorded.
  return changed > 0 && Date.now() - changed > STUCK_MS;
}

/** The workspace agy ran the conversation in, refusing one that is mid-turn or unknown to agy. */
async function workspaceOf(root: string, conv: string): Promise<string> {
  const path = join(root, CLI_PRODUCT, "conversation_summaries.db");
  const rows = (await summaryRows(path, conv)) as Array<Record<string, unknown>>;
  // More rows than were fetched for judging: an unseen one could be running.
  if (rows.length > SUMMARY_MAX_ROWS) throw new Error(AMBIGUOUS_MSG);
  const row = rows[0];
  // Duplicates must all be idle and agree on the workspace.
  if (rows.length > 1) {
    for (const r of rows) {
      if (!isIdleRow(r) || r.workspace_uris !== row?.workspace_uris) throw new Error(AMBIGUOUS_MSG);
    }
  }
  if (!row || typeof row.workspace_uris !== "string" || row.workspace_uris.length > SUMMARY_URI_MAX_CHARS) throw new Error(NO_RECORD);
  if (!isIdleRow(row)) throw new Error(BUSY_MSG);
  let uris: unknown;
  try {
    uris = JSON.parse(row.workspace_uris as string);
  } catch {
    throw new Error(NO_RECORD);
  }
  const first = Array.isArray(uris) ? uris.find((u: unknown): u is string => typeof u === "string" && u.startsWith("file://")) : undefined;
  if (!first) throw new Error("Antigravity recorded no local workspace for this coordinator.");
  const dir = fileURLToPath(first);
  let isDir = false;
  try {
    isDir = statSync(dir).isDirectory();
  } catch {
    isDir = false;
  }
  if (!isDir) throw new Error("The coordinator's workspace folder is gone.");
  return dir;
}

/** `cmd` as found on PATH; null when absent. Absolute, since the child runs in another cwd; an empty or relative entry is relative to ours. */
function onPath(cmd: string): string | null {
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    const file = resolve(dir, cmd);
    try {
      accessSync(file, constants.X_OK);
      return file;
    } catch {
      continue; // not in this PATH entry
    }
  }
  return null;
}

// Read buffers logHeadTail reuses on every refresh.
let tailScratch: Buffer | null = null;
let headScratch: Buffer | null = null;

/** Warning kinds already printed. Callers check it first, so a repeat on the per-refresh path builds no message. */
const sendWarned = new Set<string>();
/** Past this many kinds the set is cleared, and warnings may print again. */
const SEND_WARN_MAX = 128;
function warnOnce(kind: string, msg: string): void {
  if (sendWarned.size >= SEND_WARN_MAX) sendWarned.clear();
  sendWarned.add(kind);
  console.error(`agysend: ${msg} (serving fallback verdict)`);
}

const EMPTY_TAIL: Buffer = Buffer.alloc(0);

/**
 * The send log's first line as text, its last LOG_TAIL_BYTES as bytes (either may be cut mid-line)
 * and a fingerprint of the file. Null when it cannot be read. With `fpOnly`, only the fingerprint.
 * `tail` is a view of a shared buffer: use it before the next call.
 */
function logHeadTail(log: string, fpOnly = false): { first: string; tail: Buffer; fp: string } | null {
  let fd: number;
  try {
    // O_NONBLOCK: opening a fifo at this path would otherwise block forever; fstat then refuses it.
    fd = openSync(log, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch (e) {
    // ENOENT: nothing sent yet.
    if ((e as { code?: unknown }).code !== "ENOENT" && !sendWarned.has("logopen")) warnOnce("logopen", `send log ${log} unreadable; exchange reads as none`);
    return null;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      if (!sendWarned.has("logread")) warnOnce("logread", `send log ${log} is not a regular file; exchange reads as none`);
      return null;
    }
    const size = st.size;
    // ctime catches a same-size rewrite with its mtime restored, ino a replaced file.
    const fp = `${st.dev}:${st.ino}:${size}:${st.mtimeMs}:${st.ctimeMs}`;
    if (fpOnly) return { first: "", tail: EMPTY_TAIL, fp };
    headScratch ??= Buffer.alloc(LOG_HEAD_BYTES);
    let total = 0;
    let firstLen = 0;
    while (total < LOG_HEAD_BYTES) {
      const n = readSync(fd, headScratch, total, Math.min(8192, LOG_HEAD_BYTES - total), total);
      if (n <= 0) break;
      total += n;
      const nl = headScratch.subarray(0, total).indexOf(0x0a, firstLen);
      if (nl >= 0) {
        firstLen = nl;
        break;
      }
      firstLen = total;
    }
    const first = headScratch.toString("utf8", 0, firstLen);
    const m = Math.min(size, LOG_TAIL_BYTES);
    tailScratch ??= Buffer.alloc(LOG_TAIL_BYTES);
    // A tail read short could miss the result line, so it counts as unreadable.
    let tailN = 0;
    while (tailN < m) {
      const n = readSync(fd, tailScratch, tailN, m - tailN, size - m + tailN);
      if (n <= 0) break;
      tailN += n;
    }
    if (tailN !== m) {
      if (!sendWarned.has("logread")) warnOnce("logread", `send log ${log} short tail read (${tailN} of ${m} bytes); exchange reads as none`);
      return null;
    }
    return { first, tail: tailScratch.subarray(0, tailN), fp };
  } catch (e) {
    // A directory at this path opens but cannot be read.
    if ((e as { code?: unknown }).code !== "ENOENT" && !sendWarned.has("logread")) warnOnce("logread", `send log ${log} unreadable; exchange reads as none`);
    return null;
  } finally {
    closeSync(fd);
  }
}

const eventOf = (line: string): Record<string, unknown> | null => {
  try {
    const ev: unknown = JSON.parse(line);
    return typeof ev === "object" && ev !== null ? (ev as Record<string, unknown>) : null;
  } catch {
    return null; // agy also prints plain warning lines, and a cut edge leaves a partial one
  }
};

// Cuts to at most `max` UTF-16 units without splitting a surrogate pair.
function capped(s: string, max: number): string {
  if (s.length <= max) return s;
  const c = s.charCodeAt(max - 1);
  return s.slice(0, c >= 0xd800 && c <= 0xdbff ? max - 1 : max);
}

/** A reply over REPLY_MAX says that it was cut. */
const shortReply = (s: string): string => (s.length <= REPLY_MAX ? s : `${capped(s, REPLY_MAX)}\n[reply cut here]`);

const RESULT_NEEDLE = Buffer.from('"result"');
const U_ESCAPE_NEEDLE = Buffer.from("\\u");
const mayHoldResult = (b: Buffer): boolean => b.includes(RESULT_NEEDLE) || b.includes(U_ESCAPE_NEEDLE);

/** The outcome in a run's last result line: the reply, or agy's error. Null while none is written. */
function resultOf(tail: Buffer): { reply: string; error: null } | { reply: null; error: string } | null {
  // JSON names the event as the quoted token "result", or spells it with \u escapes: a line with
  // neither cannot be a result, so a running turn's tail is not decoded on every refresh.
  if (!mayHoldResult(tail)) return null;
  let end = tail.length;
  while (end > 0) {
    const start = tail.lastIndexOf(0x0a, end - 1) + 1;
    const line = tail.subarray(start, end);
    end = start - 1;
    if (!mayHoldResult(line)) continue;
    const ev = eventOf(line.toString("utf8"));
    if (ev?.event !== "result") continue;
    const r = ev.result as { status?: unknown; response?: unknown; error?: unknown } | undefined;
    if (r?.status === "SUCCESS") return { reply: typeof r.response === "string" ? shortReply(r.response.trim()) : "", error: null };
    return { reply: null, error: typeof r?.error === "string" && r.error ? capped(r.error, 300) : "agy reported an error" };
  }
  return null;
}

/** lastExchange's last answer per log. Valid while the log's fingerprint, the child, its exit state and the claim are unchanged. */
const exchangeMemo = new Map<string, { fp: string; child: ChildProcess | null | undefined; ec: number | null | undefined; sc: string | null | undefined; held: boolean; value: Exchange | null }>();
const EXCHANGE_MEMO_MAX = 128;

/** Your last message to an agy coordinator from here and how it went, from its send log. */
export function lastExchange(id: string, logDir: string): Exchange | null {
  // One key per coordinator whatever the id's spelling, for `running`, the claim and the log.
  const conv = coordinatorConversation(id)?.toLowerCase();
  if (!conv) return null;
  const logPath = join(logDir, `${conv}.jsonl`);
  const childNow = running.get(conv);
  const ecNow = childNow?.exitCode;
  const scNow = childNow?.signalCode;
  const held = !childNow && claimedTurnRuns(lockPath(logDir, conv));
  const memoKey = `${logDir}\n${conv}`;
  const memo = exchangeMemo.get(memoKey);
  // An unchanged log costs an open and an fstat per refresh, not two reads.
  let edges = logHeadTail(logPath, memo !== undefined);
  if (!edges) return null;
  if (memo && memo.fp === edges.fp && memo.child === childNow && memo.ec === ecNow && memo.sc === scNow && memo.held === held) return memo.value;
  if (memo) {
    edges = logHeadTail(logPath);
    if (!edges) return null;
  }
  const sent = eventOf(edges.first);
  // `at` is epoch ms from sendClaimed; past 8.64e15 it is not a valid Date. An unusable first line
  // may still belong to a send, hence the warning.
  if (sent?.event !== "sent" || typeof sent.text !== "string" || typeof sent.at !== "number" || !Number.isSafeInteger(sent.at) || sent.at < 0 || sent.at > 8_640_000_000_000_000) {
    if (!sendWarned.has("logcorrupt")) warnOnce("logcorrupt", `send log ${logPath} first line is not a usable sent line; exchange reads as none`);
    return null;
  }
  // `+ 0` turns -0 into 0: agy-watch compares exchanges with Object.is.
  const at = sent.at + 0;
  const result = resultOf(edges.tail);
  // A registered child may already have exited: "working" needs one still alive.
  const working = !result && (childNow ? ecNow === null && scNow === null : held);
  const error = result ? result.error : working ? null : "agy stopped before replying";
  const value: Exchange = { text: sent.text, at, reply: result?.reply ?? null, error, working };
  if (exchangeMemo.size >= EXCHANGE_MEMO_MAX) exchangeMemo.clear();
  exchangeMemo.set(memoKey, { fp: edges.fp, child: childNow, ec: ecNow, sc: scNow, held, value });
  return value;
}

/**
 * Starts the coordinator's next turn with `text`. Resolves once agy has taken the message (the
 * turn then runs on, posting to the board as usual); rejects with agy's own error otherwise.
 * `logDir` keeps each conversation's last run output.
 */
export async function sendToAgy(id: string, text: string, logDir: string, root = join(homedir(), ".gemini")): Promise<void> {
  // Lowercased as in lastExchange.
  const conv = coordinatorConversation(id)?.toLowerCase();
  if (!conv) throw new Error("Only Antigravity CLI swarms can be messaged from here.");
  if (running.has(conv)) throw new Error("Your last message is still being handled; send again when the coordinator stops.");
  // Hold the conversation before the first await, so a concurrent send is refused.
  running.set(conv, null);
  let claim: Claim | null;
  try {
    claim = await claimLock(logDir, conv);
  } catch (e) {
    if (running.get(conv) === null) running.delete(conv);
    throw e;
  }
  if (claim === null) {
    if (running.get(conv) === null) running.delete(conv);
    throw new Error("Your last message is still being handled; send again when the coordinator stops.");
  }
  // The hold (or the child that replaces it) stays until this send's verdict is read, so a send
  // started from the exit notification cannot replace the log being judged.
  try {
    return await sendClaimed(conv, text, logDir, root, claim);
  } finally {
    if (running.get(conv) === null) running.delete(conv);
    // A turn that outlives this send keeps the claim; its exit handler releases it.
    const child = running.get(conv);
    if (!child || child.exitCode !== null || child.signalCode !== null) releaseLock(logDir, conv);
  }
}

async function sendClaimed(conv: string, text: string, logDir: string, root: string, claim: Claim): Promise<void> {
  const cwd = await workspaceOf(root, conv);
  // The lookup awaited: if another process took the claim meanwhile, the log is its.
  if (!holdsClaim(lockPath(logDir, conv), claim)) throw new Error("Your last message is still being handled; send again when the coordinator stops.");
  const agy = onPath("agy");
  if (!agy) throw new Error("The agy command is not on the Paseo daemon's PATH.");
  const log = join(logDir, `${conv}.jsonl`);
  // Our first line shows on the Board beside agy's reply. Written to a temp, synced and renamed, so
  // a failure keeps the previous exchange.
  const tmpLog = `${log}.tmp.${PID_STR}`;
  // The mode applies only on create; a leftover temp may be looser.
  const out = openSync(tmpLog, "w", 0o600);
  try {
    try { fchmodSync(out, 0o600); } catch { if (!sendWarned.has("fchmod")) warnOnce("fchmod", "send log mode could not be pinned to owner-only; create mode still bounds new files"); }
    writeAll(out, `${JSON.stringify({ event: "sent", text, at: Date.now() })}\n`);
    fsyncSync(out);
  } finally {
    closeSync(out);
  }
  renameSync(tmpLog, log);
  try {
    const dfd = openSync(logDir, "r");
    try { fsyncSync(dfd); } finally { closeSync(dfd); }
  } catch { if (!sendWarned.has("dirsync")) warnOnce("dirsync", `directory sync for ${logDir} failed; send-log rename durability bound rests on the file fsync alone`); }
  // The child appends its stdout and stderr after our line.
  const childOut = openSync(log, "a", 0o600);
  try { fchmodSync(childOut, 0o600); } catch { if (!sendWarned.has("fchmod")) warnOnce("fchmod", "existing send log mode could not be pinned to owner-only before appending"); }
  // Encoded before the spawn: a throw after it would strand the child and the claim.
  const stdinLine = `${JSON.stringify({ event: "user", message: { role: "user", content: text } })}\n`;
  let child: ChildProcess;
  try {
    child = spawn(agy, ["-r", conv, "--input-format", "stream-json", "--output-format", "stream-json", "-p="], {
      cwd,
      stdio: ["pipe", childOut, childOut],
    });
  } finally {
    closeSync(childOut);
  }
  running.set(conv, child);
  if (child.pid !== undefined) nameTurn(lockPath(logDir, conv), child.pid);
  notifySend(conv);
  /** Set once this send reads its verdict; from then on the exit handler releases the claim. */
  let settled = false;
  const exited = new Promise<number>((resolve) => {
    child.once("error", () => resolve(-1));
    child.once("exit", (code) => resolve(code ?? -1));
  });
  void exited.then(() => {
    if (running.get(conv) !== child) return;
    // Before that, sendToAgy releases it, so no other process can replace the log being judged.
    if (settled) {
      releaseLock(logDir, conv);
      running.delete(conv);
    } else running.set(conv, null);
    notifySend(conv);
  });
  // agy may exit before reading stdin; an unhandled EPIPE would crash the daemon.
  child.stdin?.on("error", (e) => {
    if (!sendWarned.has("stdin")) warnOnce("stdin", `agy stdin error (${(e as { message?: unknown })?.message ?? "unknown"}); the child's exit and log decide whether the send worked`);
  });
  child.stdin?.end(stdinLine);
  // A child still running after START_MS has taken the message. The timer is re-armed until that
  // much monotonic time has passed, since timers can fire early.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const waitStarted = performance.now();
  const timedOut = new Promise<null>((resolve) => {
    const arm = (): void => {
      const remaining = START_MS - (performance.now() - waitStarted);
      if (remaining <= 0) {
        resolve(null);
        return;
      }
      timer = setTimeout(arm, timerDelay(Math.ceil(remaining)));
    };
    arm();
  });
  const code = await Promise.race([exited, timedOut]);
  clearTimeout(timer);
  settled = true;
  if (code === null) {
    // Still running, or exited in this very tick. A failure line counts even if the child lingers.
    const tail = logHeadTail(log)?.tail ?? Buffer.alloc(0);
    const result = resultOf(tail);
    if (result?.error) throw new Error(`Antigravity refused the message: ${result.error}`);
    if ((child.exitCode !== null || child.signalCode !== null) && !result && child.exitCode !== 0)
      throw new Error(`Antigravity refused the message: agy exited with code ${child.exitCode ?? -1}`);
    return;
  }
  const tail = logHeadTail(log)?.tail ?? Buffer.alloc(0);
  const failure = resultOf(tail)?.error ?? (code === 0 ? null : `agy exited with code ${code}`);
  if (failure) throw new Error(`Antigravity refused the message: ${failure}`);
}
