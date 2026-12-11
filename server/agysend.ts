// Messages an Antigravity CLI swarm's coordinator: resumes its conversation with `agy -r <id>` in
// print mode, in the workspace agy recorded for it, and hands the text over on stdin as one
// stream-json user message, as typing in its chat would. agy has no in-process API for this, so
// it runs as a child process; the text never goes on the command line.
import { type ChildProcess, spawn } from "node:child_process";
import { accessSync, closeSync, constants, existsSync, fstatSync, mkdirSync, openSync, readSync, statSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import type { Exchange } from "../shared/swarm";

/** The agy CLI's data dir under ~/.gemini; conversations of other products are not its to resume. */
export const CLI_PRODUCT = "antigravity-cli";
const IDLE = "CASCADE_RUN_STATUS_IDLE";
/** A resume that fails (unknown conversation, signed out, bad workspace) exits within this; one still running has begun its turn. */
const START_MS = 5000;
/** How much of a send log's head (our own "sent" line) and tail (agy's result line) is read. */
const LOG_EDGE_BYTES = 64 * 1024;
const REPLY_MAX = 4000;
const CONV_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Sends still running, by conversation: one turn at a time per coordinator.
 * shortcut: held in memory, so after a plugin reload a turn still running reads as stopped; persist the pid if that shows up in use.
 */
/** Null is sendToAgy's pre-spawn claim for the conversation (see there). */
const running = new Map<string, ChildProcess | null>();
const listeners = new Map<string, Set<() => void>>();

function notifySend(conv: string) {
  // Snapshot: a listener may unsubscribe (or subscribe) reentrantly from inside its callback,
  // mutating the set being iterated.
  for (const fn of [...(listeners.get(conv) ?? [])]) fn();
}

/** Notifies when a send to `conv` starts or its child process exits. Returns an unsubscribe fn. */
export function onAgySendChange(conv: string, listener: () => void): () => void {
  let set = listeners.get(conv);
  if (!set) listeners.set(conv, (set = new Set()));
  set.add(listener);
  let done = false;
  return () => {
    if (done) return;
    done = true;
    set.delete(listener);
    // Only drop the map entry if it still holds this exact set: a stale unsubscribe must not
    // orphan a newer subscriber's set created after this one emptied.
    if (set.size === 0 && listeners.get(conv) === set) listeners.delete(conv);
  };
}

/** The coordinator conversation of an `agy:antigravity-cli:<uuid>` swarm id, else null. */
export function coordinatorConversation(id: string): string | null {
  // Index scans instead of split(): this runs on every watcher refresh and RPC for the id,
  // and the prefix is rebuilt by join() below either way. Exactly two separators, at the
  // prefix, or the conv names a file under the send log dir, never a caller's path segment.
  const prefix = `agy:${CLI_PRODUCT}:`;
  if (!id.startsWith(prefix)) return null;
  const conv = id.slice(prefix.length);
  return conv !== "" && !conv.includes(":") && CONV_ID.test(conv) ? conv : null;
}

/** The workspace agy ran the conversation in, refusing one that is mid-turn or unknown to agy. */
function workspaceOf(root: string, conv: string): string {
  const path = join(root, CLI_PRODUCT, "conversation_summaries.db");
  if (!existsSync(path)) throw new Error("Antigravity has no record of this coordinator's conversation.");
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(path, { readOnly: true });
  } catch {
    throw new Error("Antigravity has no record of this coordinator's conversation.");
  }
  try {
    // LIMIT 1: conversation_id is agy's primary key, but a file without that constraint
    // (torn backup, downgrade) must not fan out to every matching row.
    let row: ReturnType<ReturnType<typeof db.prepare>["get"]>;
    try {
      row = db.prepare("select workspace_uris, status, not_fully_idle from conversation_summaries where conversation_id = ? limit 1").get(conv) as typeof row;
    } catch {
      // Zero-byte/corrupt file, missing table or column: same verdict as no row.
      throw new Error("Antigravity has no record of this coordinator's conversation.");
    }
    if (!row || typeof row.workspace_uris !== "string") throw new Error("Antigravity has no record of this coordinator's conversation.");
    // not_fully_idle is agy's flag, stored numeric in its schema; only an explicit
    // false-ish value (0 / "0" / "false" / "") reads idle, so a text "0" is not busy
    // by string truthiness and any other non-empty value (a flipped column type)
    // reads busy instead of silently allowing a send into a running turn.
    const busy = row.not_fully_idle !== null && row.not_fully_idle !== undefined && row.not_fully_idle !== 0 && row.not_fully_idle !== "0" && row.not_fully_idle !== "" && row.not_fully_idle !== "false";
    if (row.status !== IDLE || busy) throw new Error("The coordinator is mid-turn; send again when it stops.");
    let uris: unknown;
    try {
      uris = JSON.parse(row.workspace_uris);
    } catch {
      throw new Error("Antigravity has no record of this coordinator's conversation.");
    }
    const first = Array.isArray(uris) ? uris.find((u): u is string => typeof u === "string" && u.startsWith("file://")) : undefined;
    const dir = first ? fileURLToPath(first) : "";
    // One stat: existsSync + statSync was a second syscall per send, and the throw path is
    // already the "folder is gone" error, so a missing dir and a non-directory agree.
    let isDir = false;
    if (dir) {
      try {
        isDir = statSync(dir).isDirectory();
      } catch {
        isDir = false;
      }
    }
    if (!isDir) throw new Error("The coordinator's workspace folder is gone.");
    return dir;
  } finally {
    db.close();
  }
}

/** `cmd` as found on PATH, the way a shell finds it; null when absent. */
function onPath(cmd: string): string | null {
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    const file = join(dir, cmd);
    try {
      accessSync(file, constants.X_OK);
      return file;
    } catch {
      continue; // not in this PATH entry
    }
  }
  return null;
}

/**
 * The send log's first line as text and its last LOG_EDGE_BYTES as bytes (either may be cut
 * mid-line), from one open. Null when the log cannot be opened. Only the first line is read
 * from the head: chunked reads stop at its newline instead of decoding a 64KB head edge and
 * splitting it into lines every refresh read discards past the first. The first line stays
 * capped at LOG_EDGE_BYTES, so one longer than that still reads as a cut partial line, as the
 * old head edge did. The tail stays undecoded: `lastExchange` runs on every watcher refresh,
 * so decoding 64KB to text on each one (while a turn runs and resultOf discards it line by
 * line) is the polled path's main cost; resultOf scans the bytes and decodes only the one
 * candidate result line.
 */
function logHeadTail(log: string): { first: string; tail: Buffer } | null {
  let fd: number;
  try {
    fd = openSync(log, "r");
  } catch {
    return null;
  }
  try {
    const size = fstatSync(fd).size;
    const chunks: Buffer[] = [];
    let total = 0;
    while (total < LOG_EDGE_BYTES) {
      const buf = Buffer.alloc(Math.min(8192, LOG_EDGE_BYTES - total));
      const n = readSync(fd, buf, 0, buf.length, total);
      if (n <= 0) break;
      const piece = buf.subarray(0, n);
      const nl = piece.indexOf(0x0a);
      chunks.push(nl >= 0 ? piece.subarray(0, nl) : piece);
      total += n;
      if (nl >= 0) break;
    }
    const first = Buffer.concat(chunks).toString("utf8");
    const m = Math.min(size, LOG_EDGE_BYTES);
    const buf = Buffer.alloc(m);
    const tail = buf.subarray(0, readSync(fd, buf, 0, m, size - m));
    return { first, tail };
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

// Cap at max UTF-16 units without splitting a surrogate pair at the cut: a lone high
// surrogate would be emitted by JSON.stringify and replaced or rejected downstream.
function capped(s: string, max: number): string {
  if (s.length <= max) return s;
  let end = max;
  const c = s.charCodeAt(end - 1);
  if (c >= 0xd800 && c <= 0xdbff) end--;
  return s.slice(0, end);
}
/** The outcome in a run's last result line: the reply, or agy's error. Null while none is written. */

function resultOf(tail: Buffer): { reply: string; error: null } | { reply: null; error: string } | null {
  // Newest line first, slicing each line on demand from the end: no split copy of every tail
  // line on every refresh read, and parsing stops at the result line instead of after all lines
  // were materialized. The scan yields exactly split("\n") reversed, trailing empty line included.
  // Byte-level gates first: a result line's JSON must contain the word, so a tail with no
  // result line at all (every refresh while a turn is still running — the polled case) returns
  // after one native scan instead of decoding 64KB and slicing every line. Lines mentioning
  // "result" in other fields still decode and parse, and are rejected by eventOf; decoding
  // starts after a 0x0a byte (an ASCII char boundary), so a candidate line decodes exactly as
  // it did inside the whole-tail text.
  if (!tail.includes("result")) return null;
  let end = tail.length;
  while (end > 0) {
    const nl = tail.lastIndexOf(0x0a, end - 1);
    const segEnd = end;
    end = nl;
    if (!tail.subarray(nl + 1, segEnd).includes("result")) continue;
    const ev = eventOf(tail.subarray(nl + 1, segEnd).toString("utf8"));
    if (ev?.event !== "result") continue;
    const r = ev.result as { status?: unknown; response?: unknown; error?: unknown } | undefined;
    if (r?.status === "SUCCESS") return { reply: typeof r.response === "string" ? capped(r.response.trim(), REPLY_MAX) : "", error: null };
    return { reply: null, error: typeof r?.error === "string" && r.error ? capped(r.error, 300) : "agy reported an error" };
  }
  return null;
}

/** Your last message to an agy coordinator from here and how it went, from its send log. */
export function lastExchange(id: string, logDir: string): Exchange | null {
  const conv = coordinatorConversation(id);
  if (!conv) return null;
  // One open serves both reads; a vanished log fails the open, so no separate existsSync stat per refresh.
  const edges = logHeadTail(join(logDir, `${conv}.jsonl`));
  if (!edges) return null;
  const sent = eventOf(edges.first);
  // `at` is our own Date.now() epoch ms below: a fractional, negative or past-safe-integer
  // value is a corrupt/foreign log line, not a send time (1e308 would render as no date).
  if (sent?.event !== "sent" || typeof sent.text !== "string" || typeof sent.at !== "number" || !Number.isSafeInteger(sent.at) || sent.at < 0) return null;
  const result = resultOf(edges.tail);
  const child = running.get(conv);
  // `working` must mean the child is still alive, not merely still registered: `running` is
  // cleared on "exit", but a process that exited between the last read and this lookup (or was
  // killed without an exit handler firing in this process) would otherwise read as working
  // forever. A child whose exit is still pending reports exitCode/signalCode null, which is
  // exactly "has begun its turn and has not finished" — the same fact the START_MS race below
  // judges acceptance by, so all three readers (this verdict, the startup race, the log tail)
  // agree on one witnessed event rather than on wall time alone.
  const working = !result && !!child && child.exitCode === null && child.signalCode === null;
  const error = result ? result.error : working ? null : "agy stopped before replying";
  return { text: sent.text, at: sent.at, reply: result?.reply ?? null, error, working };
}

/**
 * Starts the coordinator's next turn with `text`. Resolves once agy has taken the message (the
 * turn then runs on, posting to the board as usual); rejects with agy's own error otherwise.
 * `logDir` keeps each conversation's last run output.
 */
export async function sendToAgy(id: string, text: string, logDir: string, root = join(homedir(), ".gemini")): Promise<void> {
  const conv = coordinatorConversation(id);
  if (!conv) throw new Error("Only Antigravity CLI swarms can be messaged from here.");
  if (running.has(conv)) throw new Error("Your last message is still being handled; send again when the coordinator stops.");
  // Claim (null entry) before any work that can re-enter (notify listeners, a second send):
  // the claim stays until this send's verdict is read, not merely until the child exits, so a
  // reentrant send from the exit notify cannot truncate the log this send is about to judge.
  running.set(conv, null);
  try {
    return await sendClaimed(conv, text, logDir, root);
  } finally {
    if (running.get(conv) === null) running.delete(conv);
  }
}

async function sendClaimed(conv: string, text: string, logDir: string, root: string): Promise<void> {
  const cwd = workspaceOf(root, conv);
  const agy = onPath("agy");
  if (!agy) throw new Error("The agy command is not on the Paseo daemon's PATH.");
  mkdirSync(logDir, { recursive: true });
  const log = join(logDir, `${conv}.jsonl`);
  const out = openSync(log, "w");
  // Our own first line, so the Board can show what was sent beside agy's reply.
  writeSync(out, `${JSON.stringify({ event: "sent", text, at: Date.now() })}\n`);
  let child: ChildProcess;
  try {
    child = spawn(agy, ["-r", conv, "--input-format", "stream-json", "--output-format", "stream-json", "-p="], {
      cwd,
      stdio: ["pipe", out, out],
    });
  } finally {
    closeSync(out);
  }
  running.set(conv, child);
  notifySend(conv);
  // Set once the verdict below is being read: the exit handler then only leaves the null
  // claim for sendToAgy's finally to release (a reentrant send at the exit notify still sees
  // the claim), and clears it outright when the turn outlived an already-accepted send.
  let settled = false;
  const exited = new Promise<number>((resolve) => {
    child.once("error", () => resolve(-1));
    child.once("exit", (code) => resolve(code ?? -1));
  });
  void exited.then(() => {
    if (running.get(conv) !== child) return;
    if (settled) running.delete(conv);
    else running.set(conv, null);
    notifySend(conv);
  });
  // agy may exit before reading stdin; without this, the write raises an unhandled EPIPE that
  // crashes the daemon instead of surfacing as the fast-failure error below.
  child.stdin?.on("error", () => {});
  child.stdin?.end(`${JSON.stringify({ event: "user", message: { role: "user", content: text } })}\n`);
  // Acceptance is witnessed, not merely timed: resolve when the child is still running after
  // START_MS *and* has produced no failure result line. A slow startup (loaded daemon, cold
  // binary) then still extends the wait only by re-checking a live child, never by declaring a
  // live slow process dead; a fast failure exits inside the window and is reported as before.
  // The 5 s bound itself is unchanged — it only caps how long a refused resume may hide behind
  // a hung child, and past it the send reads as accepted-with-turn-running (the log tail and
  // lastExchange judge the outcome thereafter, from the result line and the live child).
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<null>((r) => {
    timer = setTimeout(() => r(null), START_MS);
  });
  const code = await Promise.race([exited, timedOut]);
  clearTimeout(timer);
  // Mark before judging: a child that already exited keeps the null claim through the read
  // below, and one still running when this send settles is left registered for lastExchange
  // and the exit handler (which deletes it once settled).
  settled = true;
  if (code === null) {
    if (child.exitCode !== null || child.signalCode !== null) {
      // Exited in the same tick the timer fired: judge it as an exit, not as acceptance.
      const tail = logHeadTail(log)?.tail ?? Buffer.alloc(0);
      const failure = resultOf(tail)?.error ?? (child.exitCode === 0 ? null : `agy exited with code ${child.exitCode ?? -1}`);
      if (failure) throw new Error(`Antigravity refused the message: ${failure}`);
    }
    return;
  }
  const tail = logHeadTail(log)?.tail ?? Buffer.alloc(0);
  const failure = resultOf(tail)?.error ?? (code === 0 ? null : `agy exited with code ${code}`);
  if (failure) throw new Error(`Antigravity refused the message: ${failure}`);
}
