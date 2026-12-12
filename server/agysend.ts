// Messages an Antigravity CLI swarm's coordinator: resumes its conversation with `agy -r <id>` in
// print mode, in the workspace agy recorded for it, and hands the text over on stdin as one
// stream-json user message, as typing in its chat would. agy has no in-process API for this, so
// it runs as a child process; the text never goes on the command line.
import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { accessSync, closeSync, constants, existsSync, fchmodSync, fstatSync, fsyncSync, linkSync, mkdirSync, openSync, readSync, renameSync, statSync, unlinkSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import type { Exchange } from "../shared/swarm";
import { CONV_ID } from "./native";
import { timerDelay } from "./timers";

/** The agy CLI's data dir under ~/.gemini; conversations of other products are not its to resume. */
const CLI_PRODUCT = "antigravity-cli";
const IDLE = "CASCADE_RUN_STATUS_IDLE";
/** A resume that fails (unknown conversation, signed out, bad workspace) exits within this; one still running has begun its turn. */
const START_MS = 5000;
/** How much of a send log's head (our own "sent" line) and tail (agy's result line) is read. */
const LOG_EDGE_BYTES = 64 * 1024;
const REPLY_MAX = 4000;

/**
 * Sends still running, by conversation: one turn at a time per coordinator.
 * shortcut: held in memory, so after a plugin reload a turn still running reads as stopped; persist the pid if that shows up in use.
 */
/** Null is sendToAgy's pre-spawn claim for the conversation (see there). */
const running = new Map<string, ChildProcess | null>();

/**
 * Cross-process claim beside the send log: the in-memory `running` map scopes one
 * turn per process only, so a second instance (plugin reload, another daemon)
 * passes its own has() check and truncates the live turn's log with
 * openSync(log,"w"), silently losing that turn. The claim is published by
 * linkSync(temp, lock) — atomic test-and-set across processes, and the inode
 * rivals see is already fully written. (The old O_EXCL-create-then-write left
 * an empty lock visible between create and pid write; a rival judged it a
 * crashed holder's stale entry and renamed it aside, the creator then wrote
 * its pid into the orphaned inode, and both held the turn.) A stale entry
 * (dead pid, or garbage — only a pre-fix crash can leave an empty one now) is
 * renamed aside and retaken. Held from the claim until the turn's child
 * exits (released on exit even after this send accepted, when the turn outlives
 * it), never past a refused send.
 */
function lockPath(logDir: string, conv: string): string {
  return join(logDir, `${conv}.lock`);
}

/** Owner-life scratch for lock-stamp reads (64B pid stamp): refilled and decoded synchronously per read, like logHeadTail's scratches, so settledStamp's 2ms poll across the grace allocates no buffer per read. */
const lockScratch = Buffer.alloc(64);
/** Hoisted: the literal recompiled per claim attempt. No leading zero: the writer
 *  below (`${process.pid}`) never pads, so "0001" is a foreign/corrupt spelling,
 *  not a holder — reading it as pid 1 wedged the send on a pid that never exits. */
const PID_RE = /^[1-9][0-9]*$/;
/** Plain-decimal length cell: hoisted like PID_RE (the literal recompiled per workspaceOf call). */
const URI_LEN_RE = /^[0-9]+$/;

/** Writes every byte of `s` to `fd`: one writeSync can return short (RLIMIT_FSIZE/quota; reproduced 512/5027 bytes), and a short pid stamp or sent line published/renamed whole would read as a corrupt holder/record instead of failing the write. Throws on zero progress so callers' existing fall-through/refusal lanes decide. */
function writeAll(fd: number, s: string): void {
  const buf = Buffer.from(s, "utf8");
  let off = 0;
  while (off < buf.length) {
    const n = writeSync(fd, buf, off, buf.length - off, null);
    if (n <= 0) throw new Error("short write");
    off += n;
  }
}

function readLock(path: string): string {
  const fd = openSync(path, "r");
  try {
    // Per-read buffer, not the shared lockScratch: readLock is called from
    // settledStamp's await poll and from reclaimLock, and a synchronous
    // caller that holds the returned string across an await is safe, but
    // the shared scratch made every read aliasable by the next read in the
    // same turn (a reentrant listener/notify between fill and decode would
    // tear the stamp). The stamp is 64B; decoding a fresh buffer per read
    // keeps the value owned by this call. releaseLock still reads the
    // shared scratch directly (no await between fill and compare).
    const buf = Buffer.alloc(64);
    const n = readSync(fd, buf, 0, buf.length, 0);
    return buf.toString("utf8", 0, Math.max(0, n));
  } finally {
    closeSync(fd);
  }
}

/**
 * Grace for an empty claim stamp before it reads as a crashed publisher's
 * stale entry. The link publish never shows an empty stamp, but the EPERM
 * fallback below creates the claim empty and writes the pid next: a rival
 * reading in that gap must not reclaim a live holder (rename-aside orphans
 * the holder's pid write, and both processes then hold the turn). A holder
 * stalled in the gap fills its pid within the grace; a crashed publisher's
 * empty lock stays empty and is reclaimed as before. The grace is awaited
 * on a real timer (claimLockAsync): claimLock runs inside sendToAgy before
 * its first await, so a synchronous Atomics.wait spin here froze the whole
 * daemon's event loop (watchers, timers, every other RPC) for up to the
 * grace on one contested send. The deadline stays monotonic
 * (performance.now()): a wall-clock step backward would stretch a
 * Date.now() deadline by the whole step.
 */
const CLAIM_GRACE_MS = 1000;
/** Poll interval inside the grace: an empty stamp is re-read at most every CLAIM_POLL_MS, not a busy loop of open/read/close syscalls. */
const CLAIM_POLL_MS = 2;
/** Hoisted: process.pid never changes in this process; its two spellings (bare, newline-terminated lock stamp) are frame-constants rebuilt by template on every claim/verify/read lane (settledStamp polls readLock every CLAIM_POLL_MS). One shared sleep serves the claim poll and the busy-retry wait below: identical timer arm, no state. */
const PID_STR = `${process.pid}`;
const PID_STAMP = `${process.pid}\n`;
// Armed through timerDelay (Benchmark-review §1/§5): a substituted bound
// (NaN/huge) must park at MAX_TIMER_MS with a named warning, never reach
// setTimeout raw where NaN/overflow fires at ~1 ms and the poll/retry
// decides on a bound it never named.
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, timerDelay(ms)));

/**
 * The stamp at `path`, awaiting out an empty stamp's grace on a timer so
 * the event loop stays live. Null when the holder vanished mid-read (retry
 * the publish); "" when still empty past the grace (crashed publisher).
 */
async function settledStamp(path: string, deadline: number): Promise<string | null> {
  let stamp: string | null = null;
  try {
    stamp = readLock(path).trim();
  } catch { /* holder vanished mid-read: retry the publish */ }
  if (stamp !== "") return stamp;
  let now = performance.now();
  while (now < deadline) {
    // One clock read per poll: the old loop read performance.now() twice per
    // iteration (loop test + sleep bound), two reads agreeing within the same
    // poll is the same verdict, and the sleep still clamps to the 2 ms poll.
    await sleep(Math.min(CLAIM_POLL_MS, Math.max(0, deadline - now)));
    now = performance.now();
    try {
      const again = readLock(path).trim();
      if (again !== "") return again;
    } catch {
      return null; // holder vanished mid-read: retry the publish
    }
  }
  return "";
}

/** Whether `stamp` names a live pid (the settledStamp verdict claimLock refuses on). */
function stampNamesLiveHolder(stamp: string): boolean {
  // Plain decimal only, as written below (process.pid): Number() alone reads 1e3/0x10/+5/5.0 as a live pid, wedging the send until that pid exits.
  // PID_RE also refuses zero-padded spellings ("0001"), which Number() reads as the padded pid too.
  // Bounded by the pid_t range process.kill accepts: a safe-integer stamp past it (e.g.
  // "4294967296" from a foreign/corrupt lock) throws TypeError there, which read as a dead
  // holder and reclaimed a lock this process cannot even address — treat it as garbage
  // (no live holder can be named by it), falling through to the reclaim below.
  const pid = PID_RE.test(stamp) ? Number(stamp) : Number.NaN;
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 2_147_483_647) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as { code?: unknown }).code === "EPERM";
  }
}

/** Renames `path` aside and unlinks it only if its content still reads `expected`; a successor recreated meanwhile is put back. */
function reclaimLock(path: string, expected: string): void {
  const trash = `${path}.stale.${PID_STR}.${randomUUID()}`;
  try {
    renameSync(path, trash);
  } catch {
    return; // rival reclaimed or released first: the next exclusive create decides
  }
  let stamp: string | null = null;
  try {
    stamp = readLock(trash).trim();
  } catch { /* unreadable claim is still the stale entry we renamed */ }
  if (stamp === expected) {
    try {
      unlinkSync(trash);
    } catch { /* leftover trash is harmless */ }
  } else {
    // Renamed a successor's live lock: put it back only if the name is still
    // free. link(), never rename(): rename would overwrite a third holder's
    // lock published into the gap, destroying a claim we never meant to touch.
    try {
      linkSync(trash, path);
      unlinkSync(trash);
    } catch {
      try {
        unlinkSync(trash);
      } catch { /* absent */ }
    }
  }
}

/** Identity (dev, ino) of this process's claim inode at publish; null when stat fails. */
type ClaimId = { dev: number; ino: number } | null;

function claimId(path: string): ClaimId {
  try {
    const st = statSync(path);
    return { dev: st.dev, ino: st.ino };
  } catch {
    return null;
  }
}

/** Whether the claim path still names the inode `claimLock` published for this send. */
function stillHoldsClaim(path: string, id: ClaimId): boolean {
  if (!id) return false;
  const cur = claimId(path);
  return !!cur && cur.dev === id.dev && cur.ino === id.ino;
}

/** Whether `path` names inode `id` and the pid stamped in it is ours — both halves of "we published this claim" (the inode alone can be a rival's, adopted by a stat after a mid-publish reclaim). */
function hasPid(path: string, id: NonNullable<ClaimId>): boolean {
  if (!stillHoldsClaim(path, id)) return false;
  try {
    return readLock(path).trim() === PID_STR;
  } catch {
    return false;
  }
}

/**
 * Synchronous half of claimLock: every publish/reclaim decision except
 * awaiting out an empty stamp. Returns CLAIM_LOCK_WAIT (the symbol, never a
 * ClaimId) when the claim exists with an empty stamp whose grace has not
 * been awaited yet; claimLockAsync awaits the grace and re-enters here.
 */
const CLAIM_LOCK_WAIT = Symbol("claim-lock-wait");

function claimLock(logDir: string, conv: string): ClaimId | typeof CLAIM_LOCK_WAIT {
  // 0700 from the first create: this claim runs before sendClaimed's own
  // 0700 mkdir, and the log tail (sent text, agy replies) lands here —
  // creating at the umask default left it world-readable until that later
  // hardening, which (mode applying only on create) never tightened an
  // already-created dir at all.
  mkdirSync(logDir, { recursive: true, mode: 0o700 });
  const path = lockPath(logDir, conv);
  for (let attempt = 0; attempt < 3; attempt++) {
    // Publish-by-link (see lockPath note): write the pid into a private temp
    // in the same directory, then linkSync it onto the claim path. link() is
    // atomic test-and-set and exposes only the completed file, so no rival
    // can observe (and reclaim) this claim mid-publish.
    const tmp = `${path}.tmp.${PID_STR}`;
    try {
      const tfd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC, 0o644);
      try {
        writeAll(tfd, PID_STAMP);
      } finally {
        closeSync(tfd);
      }
      try {
        linkSync(tmp, path);
        // Identity of the inode we linked, not whatever the path names now:
        // claimId(path) adopting a rival's inode (a claim reclaimed or
        // released-and-republished between the link and the stat) makes
        // stillHoldsClaim read true for a turn this process no longer holds.
        // The temp and the claim path name one inode after link(), so stat
        // the temp (same inode) before the finally unlinks its name.
        return claimId(tmp);
      } catch (e) {
        if ((e as { code?: unknown }).code !== "EEXIST") {
          // This filesystem will not hard-link (EPERM/EXDEV/...): legacy
          // create-then-write, best effort where link() cannot serve. The
          // entry is visible empty between create and write, so a rival's
          // settledStamp grace (above) must out-wait this gap before that
          // pid counts as a crashed publisher's stale entry.
          try {
            const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o644);
            try {
              writeAll(fd, PID_STAMP);
            } finally {
              closeSync(fd);
            }
            // Same adoption hazard as the link path, and live here: a
            // publisher stalled past the grace in the empty window above
            // has its entry renamed aside by a rival, so claimId(path)
            // names the rival's inode while this pid lands in the orphan.
            const id = claimId(path);
            if (id && hasPid(path, id)) return id;
            // Not ours (reclaimed mid-publish): refuse rather than report
            // the rival's claim as this send's.
            try {
              unlinkSync(tmp);
            } catch { /* temp already gone */ }
            return null;
          } catch { /* raced a publish: the stale check below decides */ }
        }
      } finally {
        try {
          unlinkSync(tmp);
        } catch { /* leftover temp is harmless */ }
      }
    } catch {
      // Temp write failed (full disk, denied): fall through to the held/stale
      // read below, which still decides this attempt.
    }
    // Held by someone: a dead or garbage holder's stale lock is reclaimed,
    // a live one's is not. An empty stamp is not decided here: it may be a
    // fallback publisher in its create-then-write gap, so defer to
    // claimLockAsync's awaited grace rather than spinning on it now.
    let stamp: string | null = null;
    try {
      stamp = readLock(path).trim();
    } catch { /* holder vanished mid-read: the next attempt retries the publish */ }
    if (stamp === "") return CLAIM_LOCK_WAIT;
    if (stamp !== null) {
      if (stampNamesLiveHolder(stamp)) return null;
      // Dead pid, or no pid at all: an empty/garbage entry names no live
      // holder (a live claim never stays empty past the awaited grace —
      // see the publish and fallback above; only a crash leaves one), so
      // it is stale. Reclaim by rename-aside (never read-check-then-unlink):
      // a successor recreated between the read and the rename keeps its
      // lock via the stamp check in reclaimLock.
      reclaimLock(path, stamp);
    }
  }
  return null;
}

/**
 * Async claim: the synchronous decisions of claimLock, awaiting out only an
 * empty stamp's grace (see CLAIM_GRACE_MS) so a contested send never blocks
 * the daemon's event loop. Awaiting changes no check-then-act order: no
 * in-process state is set between sendToAgy's running.has() check and the
 * claim's publication, and the null entry is set immediately on return —
 * a concurrent same-process send still sees the claim set before any of
 * its own synchronous work runs, and the cross-process link/reclaim still
 * decides the turn exactly as before.
 */
async function claimLockAsync(logDir: string, conv: string): Promise<ClaimId> {
  const first = claimLock(logDir, conv);
  if (first !== CLAIM_LOCK_WAIT) return first;
  const path = lockPath(logDir, conv);
  const stamp = await settledStamp(path, performance.now() + CLAIM_GRACE_MS);
  if (stamp === null) {
    // Holder vanished mid-read: retry the publish at once.
    const again = claimLock(logDir, conv);
    return again === CLAIM_LOCK_WAIT ? null : again;
  }
  if (stamp !== "") {
    // Settled to a pid/garbage while we waited: live refuses, stale reclaims.
    if (stampNamesLiveHolder(stamp)) return null;
    reclaimLock(path, stamp);
  } else {
    // Still empty past the grace: a crashed publisher.
    reclaimLock(path, "");
  }
  const retry = claimLock(logDir, conv);
  return retry === CLAIM_LOCK_WAIT ? null : retry;
}

function releaseLock(logDir: string, conv: string): void {
  const path = lockPath(logDir, conv);
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch {
    return; // already released or reclaimed
  }
  try {
    const n = readSync(fd, lockScratch, 0, lockScratch.length, 0);
    if (lockScratch.toString("utf8", 0, Math.max(0, n)).trim() !== PID_STR) return;
    const st = fstatSync(fd);
    // Unlink only if the directory still names the fd we just verified: a
    // rival that reclaimed a stale entry and recreated it between our read
    // and this unlink must keep its lock. The check and the unlink are
    // synchronous (no await between), so no in-process rival runs in the
    // gap; a cross-process rival can still republish into that gap after
    // the check. unlinkat(dirfd, name) cannot name an inode either, so
    // rename the verified inode aside first and unlink only the renamed
    // name after re-checking — a successor published into the gap keeps
    // its lock at `path`, and the renamed-away inode is unlinked only
    // while it still carries our pid stamp.
    const cur = statSync(path, { throwIfNoEntry: false });
    if (!cur || cur.dev !== st.dev || cur.ino !== st.ino) return;
    const trash = `${path}.stale.${PID_STR}.${randomUUID()}`;
    try {
      renameSync(path, trash);
    } catch {
      return; // rival released/reclaimed first: nothing of ours remains to release
    }
    let stillOurs = false;
    try {
      stillOurs = readLock(trash).trim() === PID_STR;
    } catch { /* unreadable renamed inode: put the name back below if still free */ }
    if (stillOurs) {
      try {
        unlinkSync(trash);
      } catch { /* leftover trash is harmless */ }
      return;
    }
    // The renamed inode is not (provably) ours — a rival republished into
    // the gap and this rename took its claim. Restore it only if the name
    // is still free (link, never rename, as in reclaimLock, so a third
    // holder's lock published meanwhile is never overwritten).
    try {
      linkSync(trash, path);
    } catch { /* name taken again: the newest holder keeps the turn */ }
    try {
      unlinkSync(trash);
    } catch { /* absent */ }
  } catch { /* released or reclaimed concurrently */ } finally {
    closeSync(fd);
  }
}

const listeners = new Map<string, Set<() => void>>();

function notifySend(conv: string) {
  // Snapshot: a listener may unsubscribe (or subscribe) reentrantly from inside its callback,
  // mutating the set being iterated. Isolate each listener: a throwing one (e.g. a watcher
  // refresh that fails) must not skip the remaining listeners, the stdin close / exit wiring
  // that follows this notify in sendClaimed, or the running-map cleanup on the exit path —
  // otherwise the child is orphaned and the conversation wedges as "still being handled".
  const set = listeners.get(conv);
  if (!set || set.size === 0) return;
  if (set.size === 1) {
    // Fast lane: the common case is one watcher. No snapshot copy — but a
    // mid-callback unsubscribe still deletes from this set, so read the sole
    // listener before calling (deleting it mid-call cannot skip anyone else).
    const [only] = set;
    try {
      only!();
    } catch (e) {
      // Listener failure is contained (the send lifecycle continues), but a
      // swallowed throw made "watcher never refreshed" indistinguishable from
      // "nothing changed" — print that this notify decided nothing, like the
      // warnOnce lanes below, never let a listener kill the send. Bounded
      // once per kind: an unbounded lane printed per throw, so a
      // perpetually throwing listener flooded the log and its own cost
      // (string build + console write) became the per-refresh verdict.
      if (!sendWarned.has("listener")) warnOnce("listener", `send-change listener for ${conv} threw (${(e as { message?: unknown }).message ?? "unknown"}); that refresh decides nothing`);
    }
    return;
  }
  for (const fn of [...set]) {
    // An earlier listener in this same notify may have unsubscribed this one
    // reentrantly: an unsubscribe that already returned must not be followed
    // by a call. The snapshot still guards the iteration itself.
    if (!set.has(fn)) continue;
    try {
      fn();
    } catch (e) {
      if (!sendWarned.has("listener")) warnOnce("listener", `send-change listener for ${conv} threw (${(e as { message?: unknown }).message ?? "unknown"}); that refresh decides nothing`);
    }
  }
}

/** Notifies when a send to `conv` starts or its child process exits. Returns an unsubscribe fn. */
export function onAgySendChange(conv: string, listener: () => void): () => void {
  // Canonical key, like lastExchange/sendToAgy: CONV_ID is case-insensitive and
  // ids keep the caller's spelling, but notifySend fires under the lowercased
  // conv sendToAgy claims — a verbatim key here split one coordinator's
  // watchers across spellings and an uppercase-spelled swarm's watcher was
  // never notified of spawn/exit (proven: 0 of 2), refreshing only on the
  // next unrelated fs event.
  const key = conv.toLowerCase();
  let set = listeners.get(key);
  if (!set) listeners.set(key, (set = new Set()));
  set.add(listener);
  let done = false;
  return () => {
    if (done) return;
    done = true;
    set.delete(listener);
    // Only drop the map entry if it still holds this exact set: a stale unsubscribe must not
    // orphan a newer subscriber's set created after this one emptied.
    if (set.size === 0 && listeners.get(key) === set) listeners.delete(key);
  };
}

/** Hoisted: the prefix is a frame-constant rebuilt by template on every coordinatorConversation call (every watcher refresh). */
const CONV_PREFIX = `agy:${CLI_PRODUCT}:`;

/** The coordinator conversation of an `agy:antigravity-cli:<uuid>` swarm id, else null. */
export function coordinatorConversation(id: string): string | null {
  // Index scans instead of split(): this runs on every watcher refresh and RPC for the id,
  // and the prefix is rebuilt by join() below either way. Exactly two separators, at the
  // prefix, or the conv names a file under the send log dir, never a caller's path segment.
  const prefix = CONV_PREFIX;
  if (!id.startsWith(prefix)) return null;
  const conv = id.slice(prefix.length);
  // No includes(":") scan: CONV_ID already refuses every ':' (its class is hex + dashes),
  // so the explicit check only re-scanned the string this regex test scans anyway.
  return conv !== "" && CONV_ID.test(conv) ? conv : null;
}

const NO_RECORD = "Antigravity has no record of this coordinator's conversation.";
const BUSY_MSG = "The coordinator is mid-turn; send again when it stops.";
/**
 * agy owns this file and writes it while a turn runs; a read landing exactly then gets
 * SQLITE_BUSY (errcode 5, message "database is locked") instead of a row. Without a wait
 * that read failed at once as "no record" — a false verdict for a coordinator that exists
 * and is idle — and without a bound a stuck writer would hang the send. The wait is
 * per-attempt (busy_timeout), retried on a fresh read-only connection because a locked
 * open/prepare can poison the attempt, and capped well under START_MS so a refused send
 * still fails fast. Exhaustion reads busy, not absent: locked is no evidence about the row.
 */
const DB_BUSY_TIMEOUT_MS = 100;
const DB_BUSY_ATTEMPTS = 10;
const DB_BUSY_RETRY_MS = 100;
// SQL text hoisted once: prepare() re-parses it on every summaryRows call
// (one call per send). Same rows either way - only the parse is shared.
/** Distinct summary rows judged per send; one extra row is fetched as a truncation sentinel (see workspaceOf). */
const SUMMARY_MAX_ROWS = 6;
/**
 * Cap on one fetched workspace_uris value (chars): a real row holds a JSON
 * array of file URIs (a path per workspace, well under a KiB), so 64 KiB is
 * generous headroom that still stops one corrupt/huge blob (a torn backup's
 * row, a flipped column type) materializing unbounded into the daemon on
 * every send. Past the cap the value reads as no record (the row cannot
 * name a workspace this plugin could resume in), never as a truncated
 * workspace that might still parse and send. NULL reads NULL (length NULL):
 * the app-side typeof check refuses it exactly as before.
 */
const SUMMARY_URI_MAX_CHARS = 64 * 1024;
/**
 * Case-insensitive coordinator lookup. CONV_ID is case-insensitive and swarm
 * ids keep the caller's spelling (server/agy.ts mints them from brain-dir
 * names verbatim), but SQLite text equality is case-sensitive: an uppercase
 * swarm id missed a lowercase-stored row ("no record", refusing a valid
 * send), and on a constraint-less file an uppercase idle duplicate hid a
 * lowercase running one (a send into a live turn). UUIDs are minted in one
 * canonical case, so the primary query binds both canonical spellings
 * (lower, upper): conversation_id IN (?, ?) still SEARCHes the primary-key
 * index. A stored mixed-case spelling matches neither; when the indexed
 * query finds nothing, SUMMARY_SQL_ANY_CASE re-reads with COLLATE NOCASE
 * equality (a scan) so no spelling of the same conversation is ever judged
 * absent unseen, and on a hit the same sweep runs at the hit-lane LIMIT so a
 * mixed-case duplicate cannot hide behind a canonical row either. Both queries keep the
 * duplicate rows (DISTINCT + capped LIMIT) the workspaceOf verdict needs.
 */
const SUMMARY_SELECT = `select distinct substr(workspace_uris, 1, ${SUMMARY_URI_MAX_CHARS + 1}) as workspace_uris, status, not_fully_idle, length(workspace_uris) as workspace_uris_len from conversation_summaries where `;
const SUMMARY_SQL = `${SUMMARY_SELECT}conversation_id in (?, ?) limit ${SUMMARY_MAX_ROWS + 1}`;
const SUMMARY_SQL_ANY_CASE = `${SUMMARY_SELECT}conversation_id = ? collate nocase limit ${SUMMARY_MAX_ROWS + 1}`;
/** NOCASE sweep on the hit lane fetches both lanes' caps: the truncation sentinel must engage when either lane alone saw SUMMARY_MAX_ROWS+1 distinct rows, so judging the merged set needs up to twice the primary cap before refusing as over-cap. */
const SUMMARY_SQL_ANY_CASE_HIT = `${SUMMARY_SELECT}conversation_id = ? collate nocase limit ${2 * (SUMMARY_MAX_ROWS + 1)}`;
/**
 * Index name for the read-model's nocase covering index (see ensureSummaryIndex):
 * a module constant so every open names the same index and the CREATE IF NOT
 * EXISTS below is a no-op once agy (or an earlier open of ours) built it.
 */
const SUMMARY_NOCASE_INDEX = "paseo_swarm_summaries_nocase_idx";
/** Schema of the index ensureSummaryIndex creates, verbatim apart from IF NOT EXISTS: the probes read sqlite_master.sql back and compare, so a same-named but different index (foreign writer, downgrade) is dropped and rebuilt rather than trusted to serve the query. */
const SUMMARY_NOCASE_INDEX_SQL = `CREATE INDEX ${SUMMARY_NOCASE_INDEX} ON conversation_summaries(conversation_id COLLATE NOCASE, status, not_fully_idle, workspace_uris)`;
/**
 * BINARY-collation twin serving the primary IN lane on a constraint-less
 * file. The primary query (`conversation_id IN (?, ?)`, BINARY equality)
 * SEARCHes the PK autoindex only when conversation_id is the PK; on a
 * torn/downgraded file with no PK it SCANs, and the NOCASE index cannot
 * serve it (COLLATE NOCASE keys never satisfy a BINARY `=`/`IN` probe —
 * EXPLAIN QUERY PLAN verified: NOPK IN stays SCAN with only the NOCASE
 * index, SEARCH with this twin added). ensureSummaryIndex builds this
 * twin only when PRAGMA table_info shows conversation_id is not the sole
 * PK, so an intact agy file never pays its write-maintenance cost.
 */
const SUMMARY_BIN_INDEX = "paseo_swarm_summaries_bin_idx";
const SUMMARY_BIN_INDEX_SQL = `CREATE INDEX ${SUMMARY_BIN_INDEX} ON conversation_summaries(conversation_id, status, not_fully_idle, workspace_uris)`;
/**
 * Probe for the NOCASE covering index this read model needs. The primary
 * (`IN (?, ?)`) lane SEARCHes conversation_id's primary-key index and never
 * scans; both NOCASE sweeps (`= ? COLLATE NOCASE` on the zero-hit and hit
 * lanes) must also SEARCH, or every send full-scans agy's
 * conversation_summaries table (measured: ~10x the indexed lane at 5k
 * rows, worse as agy history grows — a send is the hot path here). A
 * COLLATE NOCASE index on (conversation_id, status, not_fully_idle,
 * workspace_uris) serves both sweeps as a covering SEARCH (EXPLAIN QUERY
 * PLAN verified locally) and subsumes the PK-only plan otherwise. On a
 * file whose conversation_id has no PK (a torn/downgraded copy) the
 * NOCASE index is the sole SEARCH path for both lanes, so it is kept
 * either way.
 */
const SUMMARY_INDEX_PROBE = `select sql from sqlite_master where type = 'index' and name = '${SUMMARY_NOCASE_INDEX}'`;
/**
 * SQLite SQLITE_CANTOPEN (14): the open-time error for a missing file, a
 * missing parent dir, and an unreadable existing file alike (node:sqlite
 * reports it as ERR_SQLITE_ERROR, never ENOENT). The `mode=rw` URI below
 * makes the writable upgrade refuse a missing file at open instead of
 * minting a zero-byte database agy never created; 14 there is that same
 * absent-file verdict and must stay silent like the read lane's.
 */
const isCantOpen = (e: unknown): boolean =>
  typeof e === "object" && e !== null &&
  ((e as { errcode?: unknown }).errcode === 14 || (e as { code?: unknown }).code === "ENOENT");
/** Writable open of agy's file that cannot mint it: `mode=rw` errors (14) instead of creating when absent. */
const summariesWritableUri = (path: string): string => `file:${path}?mode=rw`;
const SUMMARY_BIN_INDEX_PROBE = `select sql from sqlite_master where type = 'index' and name = '${SUMMARY_BIN_INDEX}'`;
// Hoisted out of isBusy: the regex literal was recompiled on every busy check
// (every locked read attempt). Same test, same verdicts.
const BUSY_RE = /database is locked|database table is locked|busy/i;
const isBusy = (e: unknown): boolean =>
  typeof e === "object" && e !== null &&
  ((e as { errcode?: unknown }).errcode === 5 || BUSY_RE.test(String((e as { message?: unknown }).message ?? "")));

/**
 * Transient read errors (SQLITE_IOERR 10, SQLITE_CORRUPT 11, SQLITE_NOTADB 26)
 * on agy's file: a read racing agy's own write/checkpoint — or a torn backup —
 * can surface these instead of SQLITE_BUSY, and mapping them straight to
 * "no record" answers as confidently absent a coordinator summaryRows never
 * actually read. Retried like busy (fresh connection per attempt) and, on
 * exhaustion, refused as busy: neither verdict is evidence the row is absent.
 * Deterministic absence (SQLITE_ERROR 1: missing file/table/column, zero-byte
 * file) stays NO_RECORD at once — retrying it would only delay the verdict.
 */
const TRANSIENT_RE = /disk I\/O error|database disk image is malformed|file is not a database/i;
const isTransientRead = (e: unknown): boolean =>
  typeof e === "object" && e !== null &&
  (((e as { errcode?: unknown }).errcode === 10 || (e as { errcode?: unknown }).errcode === 11 || (e as { errcode?: unknown }).errcode === 26) ||
    TRANSIENT_RE.test(String((e as { message?: unknown }).message ?? "")));

/**
 * Ensures the NOCASE covering index (SUMMARY_INDEX_PROBE) exists on agy's
 * file, best-effort: the send verdict never depends on it (without it the
 * NOCASE sweeps SCAN, same rows, slower), so a failure warns once and the
 * read lane proceeds. The ordinary read-only open fast-paths when the
 * probe already names our exact index SQL: nothing is written. Only a
 * probe miss (index absent, a same-named different index, or a
 * constraint-less file with no PK to SEARCH) upgrades to a writable open
 * and creates/rebuilds it under the same busy_timeout bound as reads
 * (`timeout` at open), inside one transaction so a racing writer cannot
 * leave a half-built index. A busy/transient failure there retries on
 * the next send (the index is a performance aid, not correctness); a
 * permission failure (agy's file owner-only, a plugin running as another
 * user, a read-only mount) warns once that NOCASE sweeps will scan and
 * leaves the file untouched. The upgrade never runs on the read-only
 * connection: query_only=ON forbids the DDL there, and the read lane's
 * busy/transient handling treats DDL errors as read failures.
 */
function ensureSummaryIndex(path: string): void {
  const probe = (db: DatabaseSync): string | null => {
    const row = db.prepare(SUMMARY_INDEX_PROBE).get() as { sql?: unknown } | undefined;
    return typeof row?.sql === "string" ? row.sql : null;
  };
  const probeBin = (db: DatabaseSync): string | null => {
    const row = db.prepare(SUMMARY_BIN_INDEX_PROBE).get() as { sql?: unknown } | undefined;
    return typeof row?.sql === "string" ? row.sql : null;
  };
  // Sole-PK probe: conversation_id alone is the primary key (the pk column
  // of table_info, exactly one pk entry). On an intact agy file the PK
  // autoindex already serves the IN lane, so the BINARY twin is never
  // built there; on a constraint-less file the IN lane scans without it.
  const hasSolePk = (db: DatabaseSync): boolean => {
    const rows = db.prepare("PRAGMA table_info(conversation_summaries)").all() as Array<{ name?: unknown; pk?: unknown }>;
    let pkCount = 0;
    let sole = false;
    for (const r of rows) {
      if (typeof r.pk === "number" && r.pk > 0) { pkCount++; sole = r.name === "conversation_id"; }
    }
    return pkCount === 1 && sole;
  };
  // Fast path on a read-only open (opened here, not shared with the read
  // lane — the lane's connection is chosen per attempt with its own
  // warn/busy handling, and sharing it would entangle the two): the probe
  // is a plain SELECT, allowed even under query_only, and an exact match
  // means no writable open, no DDL, no write lock taken from agy.
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(path, { readOnly: true, timeout: DB_BUSY_TIMEOUT_MS });
    try { db.exec("PRAGMA query_only=ON"); } catch { /* read-only open still forbids writes */ }
    if (probe(db) === SUMMARY_NOCASE_INDEX_SQL && (probeBin(db) === SUMMARY_BIN_INDEX_SQL || hasSolePk(db))) return;
  } catch (e) {
    // Probe unreadable: the read lane below decides the send verdict and
    // warns on its own lanes; index upkeep retries next send. A locked
    // probe must not read as "index absent, write now", and a missing
    // file (SQLITE_CANTOPEN 14: node:sqlite never reports ENOENT here)
    // must not read as an index failure — the writable open below uses
    // `mode=rw` so it cannot mint the agy file we must never create.
    // Anything else (a deterministic sqlite error past a probeable file)
    // warns once here, with the same "decides nothing" honesty as the
    // read lane, because the probe itself never got an answer. An
    // unreadable EXISTING file also lands on 14, but the read lane below
    // owns its warn (keyed by file existence there), so stay silent here.
    if (isBusy(e) || isTransientRead(e) || isCantOpen(e)) return;
    // Same warn-once keys as the read lane's unreadable verdict below:
    // the probe and the snapshot read the same file in the same send, so
    // they must not double-warn "decides nothing" for one broken file.
    // The read lane's exact phrase is preserved (its test pins one warn
    // per broken file across both sends).
    if (!sendWarned.has("summaryopen")) warnOnce("summaryopen", `conversation summaries ${path} unreadable; send verdict reads as no record`);
    return;
  } finally {
    db?.close();
  }
  // Probe miss: one bounded writable upgrade. timeout (busy_timeout) at
  // open bounds the wait on agy's write lock exactly as reads are bounded;
  // BEGIN IMMEDIATE takes the reserved lock up front so the CREATE runs
  // against a stable snapshot, COMMIT makes it atomic. A fresh writable
  // connection starts with query_only OFF (the read lane's ON is per-
  // connection), so no pragma flip is needed for the DDL. A busy failure
  // here is silent (next send retries); anything else warns once.
  let wdb: DatabaseSync | null = null;
  try {
    // `mode=rw` (see summariesWritableUri): a file that vanished between
    // the probe and here refuses at open instead of being minted empty.
    wdb = new DatabaseSync(summariesWritableUri(path), { timeout: DB_BUSY_TIMEOUT_MS });
    wdb.exec("BEGIN IMMEDIATE");
    try {
      if (probe(wdb) !== SUMMARY_NOCASE_INDEX_SQL) {
        // Same-named but different index (or a stale rebuild): drop it so
        // CREATE binds our exact covering shape instead of inheriting a
        // partial-column index that still scans for workspace_uris.
        wdb.exec(`DROP INDEX IF EXISTS ${SUMMARY_NOCASE_INDEX}`);
        wdb.exec(`CREATE INDEX ${SUMMARY_NOCASE_INDEX} ON conversation_summaries(conversation_id COLLATE NOCASE, status, not_fully_idle, workspace_uris)`);
      }
      // BINARY twin: only when conversation_id is not the sole PK (see
      // SUMMARY_BIN_INDEX). Same probe/drop/rebuild discipline as NOCASE.
      if (!hasSolePk(wdb) && probeBin(wdb) !== SUMMARY_BIN_INDEX_SQL) {
        wdb.exec(`DROP INDEX IF EXISTS ${SUMMARY_BIN_INDEX}`);
        wdb.exec(`CREATE INDEX ${SUMMARY_BIN_INDEX} ON conversation_summaries(conversation_id, status, not_fully_idle, workspace_uris)`);
      }
      wdb.exec("COMMIT");
    } catch (e) {
      try { wdb.exec("ROLLBACK"); } catch { /* no transaction left to roll back */ }
      throw e;
    }
  } catch (e) {
    if (isBusy(e) || isTransientRead(e)) return; // next send retries
    // Deterministic absence (missing file/table on a zero-byte or foreign
    // file) is the read lane's NO_RECORD verdict, not an index failure:
    // stay silent there, exactly as the read lane does. 14 covers the
    // file having vanished between probe and writable open; `mode=rw`
    // already refused to mint it, so this path touches nothing.
    const errcode = (e as { errcode?: unknown })?.errcode;
    if (isCantOpen(e) || errcode === 1) return;
    if (!sendWarned.has("summaryindex")) warnOnce("summaryindex", `conversation summaries ${path} NOCASE index not ensured; case-insensitive sweeps will scan instead of searching (send verdict unchanged)`);
  } finally {
    wdb?.close();
  }
}

/** One read-only snapshot of a coordinator's row(s); throws NO_RECORD/BUSY_MSG errors like workspaceOf's callers expect.
 *  A snapshot that never read the file (unreadable existing db, an unexpected
 *  sqlite error) must not read as confident absence: it warns that it decides
 *  nothing, like the log-read lanes, instead of passing silently as no record.
 *  Deterministic absence (zero-byte file, missing table/column) is a read that
 *  reached sqlite and found no table, so it keeps the silent NO_RECORD verdict. */
async function summaryRows(path: string, conv: string): Promise<unknown[]> {
  // Both case spellings bound once per read, not per retry attempt: `conv` is
  // fixed for the whole loop, so the busy-retry path (up to DB_BUSY_ATTEMPTS
  // locked reads) re-folded the same string twice per attempt for nothing.
  const convLower = conv.toLowerCase();
  const convUpper = conv.toUpperCase();
  // NOCASE-index upkeep before the snapshot reads (see ensureSummaryIndex):
  // best-effort, never decides the verdict, and a no-op fast path once the
  // index exists — so this runs per send without a writable open.
  ensureSummaryIndex(path);
  for (let attempt = 0; attempt < DB_BUSY_ATTEMPTS; attempt++) {
    let db: DatabaseSync | null = null;
    let retry = false;
    try {
      // timeout (busy_timeout) at open: applied with the open, so no later
      // statement can run under a zero/unrelated timeout — the old
      // PRAGMA pair applied busytimeout and query_only in one try, where a
      // query_only failure warned "busy_timeout unbounded" after it had
      // already latched (and a busy_timeout failure left the lane's only
      // bound to the retry loop below). query_only stays best-effort
      // defence-in-depth on top of the read-only open, so this connection
      // must never write agy's file even if a future edit reaches for
      // run()/exec(): its failure warns that write-safety is undecided,
      // with the read-only open (and the open-time timeout) still bounding
      // reads.
      db = new DatabaseSync(path, { readOnly: true, timeout: DB_BUSY_TIMEOUT_MS });
      try { db.exec("PRAGMA query_only=ON"); } catch {
        if (!sendWarned.has("pragma")) warnOnce("pragma", `summary query_only pragma failed; readOnly connection still forbids writes and the open-time timeout still bounds busy_timeout, but this verdict decides nothing about write-safety until sqlite answers`);
      }
      try {
        // Not LIMIT 1: conversation_id is agy's primary key, but a file without that
        // constraint (torn backup, downgrade) can hold duplicate rows, and LIMIT 1
        // returns whichever duplicate the scan finds first — an idle row hiding a
        // running one read as sendable. DISTINCT collapses exact duplicates (the
        // intact case is one row) and the LIMIT bounds what JS materializes; an
        // extra (SUMMARY_MAX_ROWS+1)th row is a truncation sentinel workspaceOf
        // refuses, since a capped sample cannot prove the whole set idle/agreeing.
        // substr() caps the one unbounded column in the database (see
        // SUMMARY_URI_MAX_CHARS); length() keeps the true size so workspaceOf
        // can refuse an over-cap value instead of parsing a truncated prefix.
        // The indexed query binds both canonical case spellings; a zero-hit
        // re-reads case-insensitively and a hit sweeps case-insensitively too
        // (see SUMMARY_SQL) so a stored mixed-case spelling cannot read as
        // confidently absent nor hide behind a canonical row. Both reads
        // run on this same connection/snapshot attempt.
        const stmtPrimary = db.prepare(SUMMARY_SQL);
        const rows = stmtPrimary.all(convLower, convUpper) as unknown[];
        if (rows.length === 0) return db.prepare(SUMMARY_SQL_ANY_CASE).all(conv) as unknown[];
        // A canonical hit does not prove no mixed-case duplicate exists (constraint-less
        // files hold one row per spelling): a mixed-case RUNNING duplicate behind a
        // canonical IDLE row would read sendable. Always sweep the NOCASE lane on a hit
        // and judge the merged set whole; the NOCASE rows supersede the indexed rows
        // (same distinct projection, ⊇ spellings), so return them alone — but at the
        // hit-lane LIMIT, which keeps the truncation sentinel honest if either lane
        // alone overflowed. A NOCASE error other than busy/transient falls through to
        // the indexed rows below (already read), not to a failed send, but prints
        // once that it decides nothing for a mixed-case duplicate unseen.
        try {
          return db.prepare(SUMMARY_SQL_ANY_CASE_HIT).all(conv) as unknown[];
        } catch (e) {
          if (isBusy(e) || isTransientRead(e)) throw e;
          if (!sendWarned.has("nocase")) warnOnce("nocase", "case-insensitive summary sweep failed; send verdict rests on canonical-case rows only, so a mixed-case running duplicate decides nothing");
          return rows;
        }
      } catch (e) {
        if (isBusy(e) || isTransientRead(e)) retry = true;
        else {
          // Reached sqlite: zero-byte file or missing table/column is the
          // deterministic no-row verdict, not an unread snapshot.
          throw new Error(NO_RECORD);
        }
      }
    } catch (e) {
      if (e instanceof Error && e.message === NO_RECORD) throw e;
      if (isBusy(e) || isTransientRead(e)) retry = true;
      // SQLITE_CANTOPEN (14) is also how an unreadable EXISTING file
      // (mode 000, another owner's file) fails to open — indistinguishable
      // from a missing file by error alone. Only a stat proves absence,
      // so 14 with no file at the path is silent NO_RECORD, and 14 with
      // a file present falls through to the warns-once unreadable lane.
      else if ((e as { code?: unknown }).code === "ENOENT" || (isCantOpen(e) && !existsSync(path))) throw new Error(NO_RECORD);
      else {
        // The open itself failed (unreadable existing file, I/O error): no
        // row was read, so confident absence would be a verdict about work
        // that never ran. Say it decides nothing, once, like logHeadTail.
        if (!sendWarned.has("summaryopen")) warnOnce("summaryopen", `conversation summaries ${path} unreadable; send verdict reads as no record`);
        throw new Error(NO_RECORD);
      }
    } finally {
      db?.close();
    }
    if (!retry) throw new Error(NO_RECORD);
    if (attempt + 1 < DB_BUSY_ATTEMPTS) await sleep(DB_BUSY_RETRY_MS);
  }
  throw new Error(BUSY_MSG);
}

// Only an explicit false-ish flag reads idle: NULL/undefined (a torn or
// foreign row with no flag value) is not evidence the turn is idle, so it
// reads busy like any other non-false-ish value instead of silently
// allowing a send into a possibly running turn.
const notFullyIdle = (v: unknown): boolean =>
  v !== 0 && v !== false && v !== "0" && v !== "0.0" && v !== "" && v !== "false";

/** The workspace agy ran the conversation in, refusing one that is mid-turn or unknown to agy. */
async function workspaceOf(root: string, conv: string): Promise<string> {
  const path = join(root, CLI_PRODUCT, "conversation_summaries.db");
  // No existsSync gate: the read-only open in summaryRows fails on a missing file and
  // already maps to NO_RECORD there, so a pre-check stat per send was a redundant syscall.
  const rows = (await summaryRows(path, conv)) as Array<Record<string, unknown>>;
  // Truncation sentinel: the query fetched SUMMARY_MAX_ROWS+1 distinct rows, so
  // seeing that many means the real set is larger than judged — the unseen rows
  // could disagree or run, and no scan order proves the sample safe. Refuse busy.
  if (rows.length > SUMMARY_MAX_ROWS) throw new Error(BUSY_MSG);
  const row = rows[0];
  // A duplicate set is judged as a whole: any busy/non-idle row refuses the send, so no
  // scan order can let an idle duplicate speak for a running one. A second, disagreeing
  // workspace_uris is likewise ambiguous — refuse as busy rather than pick one.
  if (rows.length > 1) {
    // One pass over the duplicate set: both old `.some` scans re-walked every
    // row per send, and the first re-tested the idle predicate the verdict
    // below re-tests for row 0 alone. Same refusal set: any non-idle row, or
    // any workspace disagreeing with row 0's, refuses — scan order unchanged.
    for (const r of rows) {
      if (r.status !== IDLE || notFullyIdle(r.not_fully_idle) || r.workspace_uris !== row?.workspace_uris) throw new Error(BUSY_MSG);
    }
  }
  // Over-cap workspace_uris (SUMMARY_URI_MAX_CHARS): the fetched value is a
  // substr() prefix, not the row's value, so parsing it could resume in a
  // workspace the row never named. Refuse as no record, like a non-string.
  // length() is NULL exactly when the value is NULL, which the typeof check
  // below already refuses, so a null length needs no verdict of its own. A
  // flipped storage class is not evidence of size either: Number("abc") is
  // NaN and NaN > cap is false, so the bare Number() comparison passed an
  // over-cap value whose length cell was corrupt text (the fetched prefix
  // then parsed as if it were the row's whole value). Only a safe-integer
  // length at or under the cap proves the fetched string is complete;
  // anything else (NaN, fractional, negative, unsafe, or text that does not
  // spell a safe integer) refuses like a non-string. A numeric string from
  // a flipped cell still reads by its value, as Number() did before.
  // Strict integer read of the length cell: bare Number() completes a flipped
  // non-numeric cell as a small length ("" / null / " " -> 0, true -> 1,
  // "0x10" -> 16, "1e2" -> 100), so an over-cap value whose length cell was
  // flipped to text passed the cap and its substr() prefix parsed as if
  // complete. Accept only a safe-integer number, or a plain decimal string
  // spelling one (SQLite may hand length() back as text under a flipped
  // storage class); every other spelling refuses like a non-string.
  const uriLenRaw: unknown = row?.workspace_uris_len;
  const uriLen = typeof uriLenRaw === "string" && URI_LEN_RE.test(uriLenRaw) ? Number(uriLenRaw) : uriLenRaw;
  if (!row || typeof row.workspace_uris !== "string" || typeof uriLen !== "number" || !Number.isSafeInteger(uriLen) || uriLen < 0 || uriLen > SUMMARY_URI_MAX_CHARS) throw new Error(NO_RECORD);
  // not_fully_idle is agy's flag, stored numeric in its schema; only an explicit
  // false-ish value (0 / "0" / "false" / "") reads idle, so a text "0" is not busy
  // by string truthiness and any other value — NULL included, and a flipped
  // column type — reads busy instead of silently allowing a send into a
  // running turn.
  if (row.status !== IDLE || notFullyIdle(row.not_fully_idle)) throw new Error(BUSY_MSG);
  let uris: unknown;
  try {
    uris = JSON.parse(row.workspace_uris as string);
  } catch {
    throw new Error(NO_RECORD);
  }
  // Indexed scan, not Array.prototype.find with a closure: one closure alloc per send for the same first string file:// element (non-arrays read undefined either way).
  let first: string | undefined;
  if (Array.isArray(uris)) for (let i = 0; i < uris.length; i++) { const u: unknown = uris[i]; if (typeof u === "string" && u.startsWith("file://")) { first = u; break; } }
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
}

/** PATH split memo: the split is redone per send, but the entries only change when PATH itself does (keyed by its exact value). */
let pathCache: { raw: string; dirs: string[] } | null = null;
function pathDirs(): string[] {
  const raw = process.env.PATH ?? "";
  if (pathCache?.raw !== raw) pathCache = { raw, dirs: raw.split(delimiter) };
  return pathCache.dirs;
}

/** `cmd` as found on PATH, the way a shell finds it; null when absent. Empty PATH entries name the cwd (POSIX), so join("") must not be skipped. */
function onPath(cmd: string): string | null {
  for (const dir of pathDirs()) {
    const file = dir === "" ? cmd : join(dir, cmd);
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
 * line) is the per-refresh path's main cost; resultOf scans the bytes and decodes only the one
 * candidate result line.
 */
// Owner-life scratches: see the head/tail reads in logHeadTail. Filled prefix only read back;
// both are consumed synchronously (decoded / copied out) before the next call can refill them.
let headScratch: Buffer | null = null;
let firstScratch: Buffer | null = null;

/**
 * One-line notice for a fallback that decides nothing (unreadable send log,
 * failed pragmas): the exchange verdict then reads as "no send yet" / a
 * locked-read verdict, which must not pass silently — but must never throw
 * into a watcher refresh either. Warn once per kind, like server/seen.ts.
 */
const sendWarned = new Set<string>();
/**
 * Warn-once kinds are bounded like the exchange memo above: an
 * unbounded set grew one entry per distinct offence kind for the life
 * of a long-lived daemon, and — worse — the first line stood in for
 * every later offence of that kind, so a later unreadable log passed
 * silently behind it. Whole-store evict on overflow re-warns instead
 * of going quiet; a miss only re-prints. Callers still gate the
 * message build on `sendWarned.has(kind)`, so the per-refresh path
 * pays one Set lookup, no string alloc, until an eviction.
 */
const SEND_WARN_MAX = 128;
/** Warn once per kind (bounded, see SEND_WARN_MAX); callers gate the message build on `sendWarned.has(kind)` so a repeat offence on the per-refresh path (logopen/logread/logcorrupt per watcher refresh) pays one Set lookup, no string alloc for a warning already printed. */
function warnOnce(kind: string, msg: string): void {
  if (sendWarned.size >= SEND_WARN_MAX) sendWarned.clear();
  sendWarned.add(kind);
  console.error(`agysend: ${msg} (decides nothing; serving fallback verdict)`);
}

/** Shared empty tail for fp-only probes (see logHeadTail): never read, never filled. */
const EMPTY_TAIL: Buffer = Buffer.alloc(0);

/**
 * `fpOnly` probes just the fingerprint (open+fstat): lastExchange's memo
 * hit reads neither head nor tail, so an unchanged log skips both reads
 * (~72KB read + decode per watcher refresh for a verdict the memo already
 * holds). A probe miss pays a second full open — the changed-log case,
 * rare next to unchanged refreshes; upgrade path if miss traffic grows:
 * thread the probe fd through instead of reopening.
 */
function logHeadTail(log: string, fpOnly = false): { first: string; tail: Buffer; fp: string } | null {
  let fd: number;
  try {
    // O_NONBLOCK: a log swapped to a fifo (or a fifo planted at the log path)
    // blocks a plain blocking open() forever with no writer, freezing every
    // watcher refresh behind it; nonblocking, the open returns at once and
    // the fstat below refuses the non-regular entry by the logread lane.
    // Regular files ignore O_NONBLOCK for reads.
    fd = openSync(log, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch (e) {
    // ENOENT is the normal "no send yet" case and stays silent; any other
    // open failure (permission, I/O) decides nothing for this exchange.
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
    // Fingerprint of the bytes just read: (dev, ino, size, mtimeMs, ctimeMs).
    // ctime cannot be restored by utimens, so a same-size in-place rewrite
    // with its mtime restored still differs here; a rename-replace differs
    // on ino. lastExchange keys its memo on this plus the live-child
    // verdict, so an unchanged log on a watcher refresh skips the tail
    // read, the head decode, the resultOf byte scan and the Exchange rebuild.
    const fp = `${st.dev}:${st.ino}:${size}:${st.mtimeMs}:${st.ctimeMs}`;
    if (fpOnly) return { first: "", tail: EMPTY_TAIL, fp };
    // Owner-life head scratch, capped at the edge: the first line is the only head
    // bytes read (chunked reads stop at its newline), so one scratch of the edge
    // size serves every refresh instead of a fresh 8KiB block per read. A read
    // landing past the newline stops there (`indexOf`), so only the first line's
    // bytes are kept; the decoded prefix is the same string either way.
    firstScratch ??= Buffer.alloc(LOG_EDGE_BYTES);
    let total = 0;
    let firstLen = 0;
    while (total < LOG_EDGE_BYTES) {
      const n = readSync(fd, firstScratch, total, Math.min(8192, LOG_EDGE_BYTES - total), total);
      if (n <= 0) break;
      total += n;
      // Hoisted verbatim: indexOf(0x0a, firstLen) over the filled prefix [0,total) only. Buffer.indexOf with a byte offset never reads past the view end, and firstLen (previous newline-free prefix) is < total, so subarray(0,total) scans exactly the bytes read this chunk plus prior chunks already proven newline-free. No new bytes beyond firstLen..total are introduced by the view bound.
      const nl = firstScratch.subarray(0, total).indexOf(0x0a, firstLen);
      if (nl >= 0) {
        firstLen = nl;
        break;
      }
      firstLen = total;
    }
    const first = firstScratch.toString("utf8", 0, firstLen);
    const m = Math.min(size, LOG_EDGE_BYTES);
    // Owner-life scratch, sized once at the edge cap: every refresh read reallocated up to
    // LOG_EDGE_BYTES and a short read left most of the fresh block unused. Reuse cuts that
    // per-refresh allocation. The filled prefix is returned as a view, not copied out:
    // both callers pass it straight to resultOf in the same synchronous turn (no await
    // between this return and that read, and resultOf only reads), so the next call's
    // refill cannot corrupt a result still being judged. Copying 64KB per refresh
    // dwarfed the byte gate it feeds, so the view ships instead of the copy.
    headScratch ??= Buffer.alloc(LOG_EDGE_BYTES);
    // Loop to a complete tail: one readSync may return short (truncated
    // mid-read, torn write), and a torn prefix judged as the whole tail
    // reads resultOf=null ("still working"/"stopped") over a result line
    // the short read never reached — a verdict on work never read (§4).
    // Refuse (null via the catch below) rather than loop forever: zero
    // progress or still short after filling decides nothing.
    let tailN = 0;
    while (tailN < m) {
      const n = readSync(fd, headScratch, tailN, m - tailN, size - m + tailN);
      if (n <= 0) break;
      tailN += n;
    }
    if (tailN !== m) {
      if (!sendWarned.has("logread")) warnOnce("logread", `send log ${log} short tail read (${tailN} of ${m} bytes); exchange reads as none`);
      return null;
    }
    return { first, tail: headScratch.subarray(0, Math.max(0, tailN)), fp };
  } catch (e) {
    // An opened-but-unreadable log (a directory where the file belongs opens
    // on Linux, then readSync throws EISDIR; an I/O error mid-read likewise)
    // decided nothing for this exchange just as the open failure above does:
    // warn once at this site instead of escaping as a throw the one-shot path
    // (getSwarmRpc) surfaces as a failed read while the watch path serves the
    // same log as null. ENOENT here is a vanished-mid-read log, the same
    // "no send yet" null the open path returns, so it stays silent.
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

// Cap at max UTF-16 units without splitting a surrogate pair at the cut: a lone high
// surrogate would be emitted by JSON.stringify and replaced or rejected downstream.
function capped(s: string, max: number): string {
  // A fractional/negative/non-finite max must not slice at a rounded index or go negative
  // (charCodeAt(-1) is NaN, slice(0, -1) drops the last unit instead of capping).
  // Safe-integer max is already integral: Math.trunc is identity there, so limit is max (and max>0, so max(0,max)=max) verbatim.
  const limit = Number.isSafeInteger(max) && max > 0 ? max : 0;
  if (s.length <= limit) return s;
  let end = limit;
  if (end <= 0) return "";
  const c = s.charCodeAt(end - 1);
  if (c >= 0xd800 && c <= 0xdbff) end--;
  return s.slice(0, end);
}
/** The outcome in a run's last result line: the reply, or agy's error. Null while none is written. */
// resultOf's byte-scan needles, hoisted: the literal forms allocate a fresh needle buffer on every call and every per-segment gate (resultOf runs per watcher refresh), while the needle bytes never change. Same indexOf verdicts, one allocation pair per process instead of per call.
const RESULT_NEEDLE = Buffer.from('"result"');
const U_ESCAPE_NEEDLE = Buffer.from("\\u");

function resultOf(tail: Buffer): { reply: string; error: null } | { reply: null; error: string } | null {
  // Newest line first, slicing each line on demand from the end: no split copy of every tail
  // line on every refresh read, and parsing stops at the result line instead of after all lines
  // were materialized. The scan yields exactly split("\n") reversed, trailing empty line included.
  // Byte-level gates first: a result line's JSON names the event as the quoted token
  // "\"result\"" (the event value and the result key both carry it), so a running tail with
  // no such token returns after one native scan instead of decoding 64KB and slicing every
  // line. The bare word "result" is NOT the gate: a turn announcing tool results puts it in
  // every step note, and gating on it parsed every such line on every watcher refresh
  // (a full decode+parse per refresh, against one native byte scan for the quoted gate). JSON.parse
  // unescapes \uXXXX, so a result event whose keys/values are written as \u escapes carries
  // neither the token nor the literal word yet parses to event "result": only \u escapes
  // can mint a letter, so any line decoding to "result" without the quoted token contains
  // "\u" and still reaches the parse. A "\u" false positive (e.g. a literal backslash-u in
  // a step note) only costs a parse; eventOf still rejects it. Lines mentioning "result"
  // (quoted or not) in other fields still decode and parse, and are rejected by eventOf;
  // decoding starts after a 0x0a byte (an ASCII char boundary), so a candidate line
  // decodes exactly as it did inside the whole-tail text. A reply mentioning "result"
  // rides inside the result line's own JSON string, so it never adds a candidate line
  // (raw newlines inside a JSON string are escaped by the writer, never line breaks).
  // indexOf from a found token skips the second scan when the quoted token is
  // present (a finished turn's tail, judged on every refresh until the next
  // send): a found `"result"` already passes the gate, so nothing before it
  // needs the `\u` search. Absent, the `\u` search starts at 0 exactly as the
  // old second scan did — same verdicts, one native pass saved on the hit path.
  const resultIdx = tail.indexOf(RESULT_NEEDLE);
  if (resultIdx === -1 && tail.indexOf(U_ESCAPE_NEEDLE) === -1) return null;
  let end = tail.length;
  while (end > 0) {
    const nl = tail.lastIndexOf(0x0a, end - 1);
    const segEnd = end;
    end = nl;
    const segStart = nl + 1;
    // Same fused gate per segment, hoisting the whole-tail verdict: the
    // segment holding `resultIdx` already passes, so its rescan is skipped
    // (the common finished-turn case: the result line is the newest line).
    // Every segment before it holds no `"result"` at all — `tail.indexOf`
    // found the first token inside that one segment — so only its `\u`
    // scan can pass it: the token test there was always absent and is
    // dropped, saving one native scan per such segment. Segments after it
    // keep the fused gate (a second token there is theirs to find). The
    // parse set is unchanged: each segment reaches `eventOf` under exactly
    // the old fused verdict, the hoisted token merely proving it early.
    const seg = tail.subarray(segStart, segEnd);
    if (resultIdx >= segStart && resultIdx < segEnd) {
      // passes via the hoisted token: fall through to the parse
    } else if (resultIdx >= segEnd) {
      if (seg.indexOf(U_ESCAPE_NEEDLE) === -1) continue;
    } else if (seg.indexOf(RESULT_NEEDLE) === -1 && seg.indexOf(U_ESCAPE_NEEDLE) === -1) continue;
    const ev = eventOf(seg.toString("utf8"));
    if (ev?.event !== "result") continue;
    const r = ev.result as { status?: unknown; response?: unknown; error?: unknown } | undefined;
    if (r?.status === "SUCCESS") return { reply: typeof r.response === "string" ? capped(r.response.trim(), REPLY_MAX) : "", error: null };
    return { reply: null, error: typeof r?.error === "string" && r.error ? capped(r.error, 300) : "agy reported an error" };
  }
  return null;
}

/** Your last message to an agy coordinator from here and how it went, from its send log. */
// One-slot memo per conversation for lastExchange: agy-watch calls it on
// every watcher refresh, but the log only changes when agy writes. Keyed by
// (logDir, conv, log fingerprint, child identity + exit codes): everything
// the verdict reads. The child object is part of the key by reference, so a
// new turn (new child) or an exit (exitCode/signalCode now set) misses even
// on an unchanged log, and the stored Exchange is handed back verbatim.
const exchangeMemo = new Map<string, { fp: string; child: ChildProcess | null | undefined; ec: number | null | undefined; sc: string | null | undefined; value: Exchange | null }>();
const EXCHANGE_MEMO_MAX = 128;

export function lastExchange(id: string, logDir: string): Exchange | null {
  // Canonical key: CONV_ID is case-insensitive and ids keep the caller's spelling
  // (see SUMMARY_SQL), so lower/UPPER spellings name one coordinator. `running`,
  // the log file, and the cross-process lock must key on that one coordinator:
  // verbatim, each spelling claims its own map entry and lock name (case-sensitive
  // filesystems) and two sends spawn two turns at once into different logs, and
  // lastExchange under one spelling misses the other's live turn. Lower is the
  // spelling agy stores/mints, so the spawned argv below names the row workspaceOf
  // already matched case-insensitively. coordinatorConversation itself stays
  // verbatim for its other callers (agy.ts canSend, agy-watch's send subscription).
  const conv = coordinatorConversation(id)?.toLowerCase();
  if (!conv) return null;
  // One open serves both reads; a vanished log fails the open, so no separate existsSync stat per refresh.
  const logPath = join(logDir, `${conv}.jsonl`);
  const childNow = running.get(conv);
  const ecNow = childNow?.exitCode;
  const scNow = childNow?.signalCode;
  const memoKey = `${logDir}\n${conv}`;
  const memo = exchangeMemo.get(memoKey);
  // Fingerprint-first: with a memo slot present, probe fp only (open+fstat)
  // and serve the hit without the ~72KB head+tail read the verdict then
  // discarded. A miss (changed log, or child/exit state moved) re-reads in
  // full below, so every downstream verdict — corrupt first line, short
  // tail, unreadable log — is judged on the same full read as before.
  let edges = logHeadTail(logPath, memo !== undefined);
  if (!edges) return null;
  if (memo && memo.fp === edges.fp && memo.child === childNow && memo.ec === ecNow && memo.sc === scNow) return memo.value;
  if (memo) {
    edges = logHeadTail(logPath);
    if (!edges) return null;
  }
  const sent = eventOf(edges.first);
  // `at` is our own Date.now() epoch ms below: a fractional, negative or past-safe-integer
  // value is a corrupt/foreign log line, not a send time (1e308 would render as no date).
  // Past ±8.64e15 a safe integer is still not a Date (8640000000000001 ms is Invalid
  // Date), and the exchange schema's count() accepts it, so the Date range is the bound
  // that keeps a foreign stamp from reaching the board as an invalid/no date.
  // A log that opened but whose first line is not a usable "sent" line (corrupt,
  // cut, or foreign — including an empty first line in a zero-byte log past the
  // publisher's rename) reads as no exchange, but that null decides nothing
  // about a send the log may hold: warn once like the unreadable-log lanes above
  // instead of passing silently as "no send yet". A plain warning first line
  // (agy prints those) is likewise not a send, so it warns too — once per kind.
  if (sent?.event !== "sent" || typeof sent.text !== "string" || typeof sent.at !== "number" || !Number.isSafeInteger(sent.at) || sent.at < 0 || sent.at > 8_640_000_000_000_000) {
    if (!sendWarned.has("logcorrupt")) warnOnce("logcorrupt", `send log ${logPath} first line is not a usable sent line; exchange reads as none`);
    return null;
  }
  // `+ 0` normalises a foreign `-0` stamp to `0`: `-0 < 0` is false and `-0` is a
  // safe integer, so it passes the schema above, but agy-watch's Object.is
  // exchange compare reads `-0` vs `0` as a change when a log is rewritten
  // between the two spellings (timers' saneNow/spanMs normalise the same way).
  const at = sent.at + 0;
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
  const value: Exchange = { text: sent.text, at, reply: result?.reply ?? null, error, working };
  // Bound the memo: a conversation is one slot, and a long-lived daemon
  // watching many swarms must not grow it per conversation seen. Evict
  // whole-store on overflow (current policy; a miss only recomputes).
  if (exchangeMemo.size >= EXCHANGE_MEMO_MAX) exchangeMemo.clear();
  exchangeMemo.set(memoKey, { fp: edges.fp, child: childNow, ec: ecNow, sc: scNow, value });
  return value;
}

/**
 * Starts the coordinator's next turn with `text`. Resolves once agy has taken the message (the
 * turn then runs on, posting to the board as usual); rejects with agy's own error otherwise.
 * `logDir` keeps each conversation's last run output.
 */
export async function sendToAgy(id: string, text: string, logDir: string, root = join(homedir(), ".gemini")): Promise<void> {
  // Canonical key as in lastExchange: one coordinator, one `running` entry,
  // one lock path, one log — never two concurrent turns under two spellings.
  const conv = coordinatorConversation(id)?.toLowerCase();
  if (!conv) throw new Error("Only Antigravity CLI swarms can be messaged from here.");
  if (running.has(conv)) throw new Error("Your last message is still being handled; send again when the coordinator stops.");
  // Cross-process claim before the log is touched: without it a second instance
  // (own empty map) truncates this turn's log mid-flight. See claimLock. The
  // claim's inode identity travels with the send: sendClaimed re-validates it
  // after its awaits before staging the log, since a rival reclaiming the
  // claim mid-send (rename-aside + republish) orphans this inode silently.
  // Tentative in-process claim BEFORE the await: claimLockAsync only awaits
  // (the empty-stamp grace), during which a concurrent same-conversation
  // send would pass running.has() above and double-claim/spawn. Setting the
  // null entry synchronously here keeps the one-turn-at-a-time gate atomic
  // in-process exactly as the old synchronous claim did; the finally below
  // clears it only while it is still this send's null (a child replacing it
  // is left registered, as before).
  running.set(conv, null);
  let claim: ClaimId;
  try {
    claim = await claimLockAsync(logDir, conv);
  } catch (e) {
    // A throwing claim (mkdir/open ENOTDIR/EACCES/ENOSPC) must not strand the
    // tentative null: nothing below runs to clear it, so the conversation
    // would read "still being handled" forever with no child or lock behind it.
    // Clear only while the slot is still this send's null, as the finally does.
    if (running.get(conv) === null) running.delete(conv);
    throw e;
  }
  if (claim === null) {
    if (running.get(conv) === null) running.delete(conv);
    throw new Error("Your last message is still being handled; send again when the coordinator stops.");
  }
  // (Null entry already set above, before the await: a second send arriving
  // during the grace sees the claim and refuses instead of double-spawning.
  // It stays until this send's verdict is read, not merely until the child
  // exits, so a reentrant send from the exit notify cannot truncate the log
  // this send is about to judge.)
  try {
    return await sendClaimed(conv, text, logDir, root, claim);
  } finally {
    if (running.get(conv) === null) running.delete(conv);
    // Not released while the turn outlives this send: the exit handler releases
    // the lock then, and a second instance must not truncate the live log.
    const child = running.get(conv);
    if (!child || child.exitCode !== null || child.signalCode !== null) releaseLock(logDir, conv);
  }
}

async function sendClaimed(conv: string, text: string, logDir: string, root: string, claim: ClaimId): Promise<void> {
  const cwd = await workspaceOf(root, conv);
  // Re-validate the cross-process claim after the await: a rival that
  // reclaimed this claim while workspaceOf ran (the claim inode was renamed
  // aside and a successor published — possible only as a false reclaim of a
  // live holder, e.g. a pid stamp a rival could not address) now holds the
  // turn, and staging/spawning here would truncate ITS log while this send
  // believes it owns the turn. Refuse before the log is touched.
  if (!claim || !hasPid(lockPath(logDir, conv), claim)) throw new Error("Your last message is still being handled; send again when the coordinator stops.");
  const agy = onPath("agy");
  if (!agy) throw new Error("The agy command is not on the Paseo daemon's PATH.");
  mkdirSync(logDir, { recursive: true, mode: 0o700 });
  const log = join(logDir, `${conv}.jsonl`);
  // Our own first line, so the Board can show what was sent beside agy's reply.
  // Stage it in a private temp and rename it over the log (the seen.json
  // pattern): an in-place "w" open truncated the previous turn's record
  // before any new byte landed, so a crash or failed write in that window
  // left an empty/"sent"-less log instead of the last good exchange. The
  // temp is fsynced before the rename and the parent dir after it, so a
  // power loss cannot resurrect a torn record either. A leftover temp from
  // a crashed send is truncated by the next send to this conversation.
  const tmpLog = `${log}.tmp.${PID_STR}`;
  // Mode 0600: the log holds the sent text and agy's reply/exchange.
  // openSync(mode) applies only on create, and a leftover tmp from a crashed
  // send may already exist looser — fchmod pins it before any content lands.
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
  // The child inherits the log as both stdout and stderr, appending agy's
  // output after our first line. Open it append-only at the end (never
  // truncate): the record above is already durable, and a failure here
  // leaves that line standing for lastExchange instead of an empty file.
  const childOut = openSync(log, "a", 0o600);
  // An existing log from a pre-0600 send keeps its looser mode on append-open;
  // pin it before agy's output is appended to the same fd.
  try { fchmodSync(childOut, 0o600); } catch { if (!sendWarned.has("fchmod")) warnOnce("fchmod", "existing send log mode could not be pinned to owner-only before appending"); }
  // Encode the stdin line before spawning: a stringify throw after spawn would
  // strand the live child (stdin never ended, exit handler never released) and
  // wedge the conversation under its running entry and lock forever.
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
    // Release the cross-process lock only once this send's verdict has been read
    // (`settled`): before that, sendToAgy's finally releases it, so a rival
    // process cannot claim the conversation and truncate the log while this
    // send is still judging that log's tail below.
    if (settled) {
      releaseLock(logDir, conv);
      running.delete(conv);
    } else running.set(conv, null);
    notifySend(conv);
  });
  // agy may exit before reading stdin; without this, the write raises an unhandled EPIPE that
  // crashes the daemon instead of surfacing as the fast-failure error below. The handler
  // must not swallow silently either: an EPIPE here decides nothing about acceptance —
  // the exited/timedOut race below judges it from the exit code and log tail — so name
  // that once instead of letting a vanished stdin read as a clean hand-off (§1).
  child.stdin?.on("error", (e) => {
    if (!sendWarned.has("stdin")) warnOnce("stdin", `agy stdin error (${(e as { message?: unknown })?.message ?? "unknown"}); acceptance verdict rests on the exit race and log tail below, this error decides nothing alone`);
  });
  child.stdin?.end(stdinLine);
  // Acceptance is witnessed, not merely timed: resolve when the child is still running after
  // START_MS *and* has produced no failure result line. A slow startup (loaded daemon, cold
  // binary) then still extends the wait only by re-checking a live child, never by declaring a
  // live slow process dead; a fast failure exits inside the window and is reported as before.
  // The 5 s bound itself is unchanged — it only caps how long a refused resume may hide behind
  // a hung child, and past it the send reads as accepted-with-turn-running (the log tail and
  // lastExchange judge the outcome thereafter, from the result line and the live child).
  // The wait is re-checked against a monotonic clock, not trusted to
  // arm once: a timer that fires early (a loaded daemon coalescing
  // timers, a clock adjustment) would read a still-starting child as
  // accepted before START_MS of witnessed runtime, and a timer that
  // fires late is harmless. Re-arm for the remainder until
  // performance.now() has actually advanced START_MS — the same
  // elapsed verdict the log tail and lastExchange judge from, so all
  // three readers agree on witnessed time rather than on one timer's
  // word. The deadline stays monotonic: a wall-clock step cannot
  // stretch or shrink it (see CLAIM_GRACE_MS).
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
  // Mark before judging: a child that already exited keeps the null claim through the read
  // below, and one still running when this send settles is left registered for lastExchange
  // and the exit handler (which deletes it once settled).
  settled = true;
  if (code === null) {
    // Acceptance needs a witnessed no-failure too: a child that wrote a
    // failure result line and lingered past START_MS (slow exit, hung
    // teardown) timed out still running, and the old return passed here
    // without reading the tail. Judge the tail in both sub-cases: exited
    // in this tick keeps its exit-code fallback; still running keeps only
    // the result-line failure.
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
