// The viewer's read cursor per swarm, kept in a JSON file so the Board's "New" divider survives a
// daemon or plugin restart. The file is read as untrusted: anything that is not a swarm id mapped
// to a non-negative integer is dropped.
import { closeSync, fchmodSync, fstatSync, fsyncSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync, writeSync, linkSync } from "node:fs";
import { homedir } from "node:os";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { monoNowMs } from "./timers";

/** $XDG_STATE_HOME/paseo-swarm, defaulting to ~/.local/state/paseo-swarm. */
export function stateDir(): string {
  return join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "paseo-swarm");
}

function defaultSeenPath(): string {
  return join(stateDir(), "seen.json");
}

/** Uniqueness tag for lock and temp names. */
function uniqTag(): string {
  return randomBytes(8).toString("hex");
}

/** Writes all of `s`: one writeSync can stop short (file size limit, quota). Throws when nothing more can be written. */
export function writeAll(fd: number, s: string): void {
  const buf = Buffer.from(s, "utf8");
  let off = 0;
  while (off < buf.length) {
    const n = writeSync(fd, buf, off, buf.length - off, null);
    if (n <= 0) throw new Error("short write");
    off += n;
  }
}

/** Renames `from` to `trash`; null when `from` is gone or a rival took it first. */
function claimAside(from: string, trash: string): string | null {
  try {
    renameSync(from, trash);
    return trash;
  } catch {
    return null;
  }
}

/** Identity of the file as last read or written here; any rewrite changes it. Nanoseconds, because two same-size rewrites can share a millisecond mtime. */
function tokenOf(st: { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint }): string {
  return `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
}

function fileToken(path: string): string | null {
  try {
    return tokenOf(statSync(path, { bigint: true }));
  } catch {
    return null; // missing or unstatable
  }
}

/** Prints one line per kind and store. The file is best effort: a failure never fails the viewer's RPC, but a lost cursor should leave a trace. */
function warnOnce(kind: string, msg: string, warned: Set<string>): void {
  if (warned.has(kind)) return;
  warned.add(kind);
  console.error(`seen: ${msg} (serving from memory/file copy)`);
}

/** seen.json is one cursor per opened swarm; past this it is not our file's shape. */
const SEEN_MAX_BYTES = 1024 * 1024;
/** Cap on stored cursors, one per swarm ever opened. */
const SEEN_MAX_ENTRIES = 4096;
/** Swarm ids are `agy:<product>:<conv>` / `paseo:<root>`; a longer key is not one. */
const SEEN_MAX_ID_CHARS = 512;

function load(path: string, warned?: Set<string>, knownToken?: { token: string | null }): { seen: Map<string, number>; token: string | null } {
  // `knownToken` is a stat the caller just made; without one the token comes from the opened file.
  let token = knownToken ? knownToken.token : null;
  if (knownToken && token === null) return { seen: new Map(), token };
  try {
    // Size checked on the open file, so it cannot grow in between.
    const fd = openSync(path, "r");
    let text: string;
    try {
      const st = fstatSync(fd, { bigint: true });
      if (!knownToken) token = tokenOf(st);
      const size = Number(st.size);
      if (size > SEEN_MAX_BYTES) {
        if (warned) warnOnce("torn", `${path} exceeds ${SEEN_MAX_BYTES} bytes; starting over`, warned);
        return { seen: new Map(), token };
      }
      const buf = Buffer.alloc(Math.max(0, size));
      let off = 0;
      while (off < buf.length) {
        const n = readSync(fd, buf, off, buf.length - off, off);
        if (n <= 0) break;
        off += n;
      }
      text = buf.toString("utf8", 0, off);
    } finally {
      closeSync(fd);
    }
    const raw: unknown = JSON.parse(text);
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      if (warned) warnOnce("nonobject", `${path} is not a JSON object; starting over`, warned);
      return { seen: new Map(), token };
    }
    // `+ 0` turns -0 into 0. File order is last-advance order, so past the cap the first entries are
    // the stalest and are dropped.
    const seen = new Map<string, number>();
    const rawKeys = Object.keys(raw);
    for (const k of rawKeys) {
      const v = (raw as Record<string, unknown>)[k];
      if (k !== "" && k.length <= SEEN_MAX_ID_CHARS && Number.isSafeInteger(v) && (v as number) >= 0) seen.set(k, (v as number) + 0);
    }
    let excess = seen.size - SEEN_MAX_ENTRIES;
    if (excess > 0) {
      for (const k of rawKeys) {
        if (excess <= 0) break;
        if (seen.delete(k)) excess--;
      }
    }
    return { seen, token };
  } catch (e) {
    // No file yet is a first run, not a lost cursor.
    if ((e as { code?: unknown }).code === "ENOENT") return { seen: new Map(), token };
    // Start over rather than fail every swarm open.
    if (warned) warnOnce("torn", `${path} is unreadable or torn; starting over`, warned);
    return { seen: new Map(), token };
  }
}

// A lock directory (mkdir is atomic) serializes merge and rename across processes: without it two
// processes can both merge, and the later rename drops the earlier advance. A crashed holder leaves
// the directory behind; it is stolen once older than LOCK_STALE_MS.
const LOCK_STALE_MS = 10_000;
const LOCK_WAIT_MS = 2_000;
const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
const waitFallbackWarned = new Set<string>();

function waitMs(ms: number): void {
  // Blocks the event loop, as mark() is synchronous. Atomics.wait never returns on NaN or a huge span.
  const span = Number.isFinite(ms) ? Math.min(Math.max(Math.trunc(ms), 0), LOCK_WAIT_MS) : 0;
  if (span === 0) return;
  try {
    Atomics.wait(sleepBuf, 0, 0, span);
  } catch {
    // Atomics.wait is unavailable on some runtimes.
    warnOnce("waitfallback", "Atomics.wait unavailable; lock wait falling back to a bounded busy spin", waitFallbackWarned);
    const end = monoNowMs() + span;
    // A frozen performance.now() never reaches `end`.
    const wallEnd = Date.now() + span;
    while (monoNowMs() < end && Date.now() < wallEnd) { /* spin */ }
  }
}

/** Takes the lock directory and returns an idempotent release fn, or null if not acquired within `waitMsLimit`. */
function acquireLock(lockDir: string, waitMsLimit = LOCK_WAIT_MS): (() => void) | null {
  const ownerPath = join(lockDir, "owner");
  try {
    mkdirSync(dirname(lockDir), { recursive: true, mode: 0o700 }); // the first create of the state dir
  } catch {
    return null;
  }
  // Monotonic, so a wall-clock step cannot stretch the wait.
  const boundedWait = Number.isFinite(waitMsLimit) ? Math.min(Math.max(Math.trunc(waitMsLimit), 0), LOCK_WAIT_MS) : 0;
  const deadline = monoNowMs() + boundedWait;
  // Second bound, for a frozen performance.now().
  const wallDeadline = Date.now() + boundedWait;
  for (;;) {
    try {
      mkdirSync(lockDir);
    } catch (mkdirErr) {
      // Any other failure (read-only or full disk, denied) has no holder to wait for: persist
      // unlocked at once instead of blocking the event loop for the whole wait on every flush.
      if ((mkdirErr as { code?: unknown }).code !== "EEXIST") return null;
      // Held by another process: steal it when stale, by renaming it aside. Of two waiters only one
      // rename wins, and a lock recreated since the check shows a different stamp and is put back.
      try {
        const lockStat = statSync(lockDir);
        // Age counts from the later of the directory's and the stamp's mtime (wall clock).
        let heartbeat = lockStat.mtimeMs;
        try { heartbeat = statSync(ownerPath).mtimeMs; } catch { /* unstamped: dir mtime */ }
        // A time far in the future is a skewed clock, not a fresh lock.
        const nowMs = Date.now();
        const beat = Math.max(lockStat.mtimeMs, heartbeat);
        if (nowMs - beat > LOCK_STALE_MS || beat - nowMs > LOCK_STALE_MS) {
          let stamp: string | null = null;
          try { stamp = readFileSync(ownerPath, "utf8"); } catch { /* unstamped lock */ }
          const trash = `${lockDir}.stale.${process.pid}.${uniqTag()}`;
          // Null when a rival won the rename or the holder released: retry the mkdir.
          const claimed = claimAside(lockDir, trash);
          if (claimed !== null) {
            let trashStamp: string | null = null;
            const trashOwner = join(trash, "owner");
            try { trashStamp = readFileSync(trashOwner, "utf8"); } catch { /* unstamped */ }
            if (trashStamp === stamp) {
              try { unlinkSync(trashOwner); } catch { /* owner may be absent */ }
              try { rmdirSync(trash); } catch { /* leftover trash is harmless */ }
            } else {
              // Renamed a successor's live lock: restore it if the name is still free.
              try { renameSync(trash, lockDir); } catch {
                try { unlinkSync(trashOwner); } catch { /* absent */ }
                try { rmdirSync(trash); } catch { /* leftover trash is harmless */ }
              }
            }
          }
        }
      } catch {
        // The lock vanished: retry the mkdir.
      }
      if (monoNowMs() >= deadline || Date.now() >= wallDeadline) return null;
      waitMs(5);
      continue;
    }
    // Tells our lock from a successor's on release.
    const token = `${process.pid}:${Date.now()}:${uniqTag()}`;
    // "wx": a holder that stalls here past the stale time must not overwrite its successor's stamp.
    try {
      const fd = openSync(ownerPath, "wx");
      try { writeAll(fd, token); } finally { closeSync(fd); }
    } catch (e) {
      const code = (e as { code?: unknown }).code;
      if (code !== "EEXIST" && code !== "ENOENT") {
        // Our own lock, which cannot be stamped (full disk): drop it rather than wait for it.
        try { unlinkSync(ownerPath); } catch { /* never created */ }
        try { rmdirSync(lockDir); } catch { /* left to go stale */ }
        return null;
      }
      // A waiter stole our unstamped lock and may already hold the name. Nothing there is ours to
      // clean: retry (or time out).
      if (monoNowMs() >= deadline || Date.now() >= wallDeadline) return null;
      waitMs(5);
      continue;
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      // Renamed aside before the stamp check: checking first would let a stealer recreate the lock in
      // between and lose it to this delete.
      const trash = `${lockDir}.stale.${process.pid}.${uniqTag()}`;
      try { renameSync(lockDir, trash); } catch { return; }
      const trashOwner = join(trash, "owner");
      let trashStamp: string | null = null;
      try { trashStamp = readFileSync(trashOwner, "utf8"); } catch { /* unstamped/gone */ }
      if (trashStamp !== token) {
        // A successor's live lock: restore it if the name is still free.
        try {
          renameSync(trash, lockDir);
          return;
        } catch { /* name taken: fall through to clean the claim */ }
      }
      try { unlinkSync(trashOwner); } catch { /* absent */ }
      try { rmdirSync(trash); } catch { /* leftover trash is harmless */ }
    };
  }
}

/** JSON text of the cursors. Values are safe integers, so String(v) is exact. */
function serializeSeen(seen: ReadonlyMap<string, number>): string {
  let out = "{";
  let first = true;
  for (const [k, v] of seen) {
    if (first) first = false;
    else out += ",";
    out += `${JSON.stringify(k)}:${v}`;
  }
  return `${out}}`;
}

interface SeenStore {
  /** Moves the cursor to `seq` (never back) and returns where it was; null on a first view. */
  mark(id: string, seq: number): number | null;
}

/** Waits for a store; tests inject short ones. A value that is not an integer from 0 to the default falls back to the default. */
export interface SeenTimings {
  /** Lock-acquire timeout in ms. Default LOCK_WAIT_MS (2000). */
  readonly lockWaitMs?: number;
  /** Shared flush window after a write, in ms. Default SEEN_FLUSH_MS (1000). */
  readonly flushMs?: number;
}

function clampWaitMs(v: number | undefined, fallback: number): number {
  return v !== undefined && Number.isSafeInteger(v) && v >= 0 && v <= fallback ? v + 0 : fallback;
}

/** Shared flush window: advances within it reach disk in one write, so a crash loses at most this much. */
const SEEN_FLUSH_MS = 1000;

export function seenStore(path = defaultSeenPath(), timings: SeenTimings = {}): SeenStore {
  const lockWaitMs = clampWaitMs(timings.lockWaitMs, LOCK_WAIT_MS);
  const flushMs = clampWaitMs(timings.flushMs, SEEN_FLUSH_MS);
  const warned = new Set<string>();
  const loaded = load(path, warned);
  const seen = loaded.seen;
  let lastToken = loaded.token;
  let dirty = false;
  // Bumped by every advance: persist clears `dirty` only if no advance arrived since its write.
  let advanceGen = 0;
  // persist's warnings call console.error, which can reenter mark(); a nested persist would wait for
  // the lock the outer one holds. The outer one retries the nested advance.
  let persisting = false;
  // Monotonic time of the last successful flush; null before the first.
  let lastFlushMono: number | null = null;
  let flushTimer: ReturnType<typeof setTimeout> | null = null;
  // Two stores can share one path (re-registered plugin): each needs its own temp.
  const tmpPath = `${path}.${process.pid}.${uniqTag()}.tmp`;
  const parentDir = dirname(path);
  // Takes over cursors another store or process wrote since this one last read or wrote the file.
  const mergeFromDisk = (): string | null => {
    const token = fileToken(path);
    if (token === lastToken) return token;
    for (const [k, v] of load(path, warned, { token }).seen) {
      const cur = seen.get(k);
      if (cur === undefined) seen.set(k, v);
      else if (v > cur) {
        seen.delete(k);
        seen.set(k, v);
      }
    }
    lastToken = token;
    return token;
  };
  // Whether the file holds a cursor ahead of ours. Backs up the token without the lock: a rival's
  // same-size rewrite into a recycled inode can repeat a token.
  const diskChangedSinceMerge = (token: string | null): boolean => {
    try {
      const disk = load(path, undefined, { token }).seen;
      for (const [k, v] of disk) {
        const cur = seen.get(k);
        if (cur === undefined || v > cur) return true;
      }
    } catch {
      return true;
    }
    return false;
  };
  // Drops the stalest cursors past the cap. Map order is last-advance order, since every advance
  // re-inserts its key. A dropped cursor reads as a first view.
  const trimSeen = (): void => {
    let excess = seen.size - SEEN_MAX_ENTRIES;
    if (excess <= 0) return;
    for (const oldest of seen.keys()) {
      if (excess <= 0) break;
      seen.delete(oldest);
      excess--;
    }
  };
  const persistInner = (): void => {
    // Without the lock, persist anyway and rely on the checks before the rename.
    const release = acquireLock(`${path}.lock`, lockWaitMs);
    if (release === null && dirty) warnOnce("nolock", `${path}.lock not acquired; merging without cross-process exclusion`, warned);
    try {
      mergeFromDisk();
      trimSeen();
      // A failed write only costs restart survival: the in-memory cursor has moved.
      try {
        mkdirSync(parentDir, { recursive: true, mode: 0o700 });
        // Write, fsync, rename: a crash or power loss leaves the old file whole. An advance made after
        // this point is not in these bytes.
        let genAtWrite = advanceGen;
        // The mode applies only on create. "r+" because fsync needs a writable descriptor to be portable.
        const writeTmp = (): void => {
          writeFileSync(tmpPath, serializeSeen(seen), { mode: 0o600 });
          const fd = openSync(tmpPath, "r+");
          try {
            try { fchmodSync(fd, 0o600); } catch { warnOnce("chmod", `${tmpPath} fchmod 0600 failed; the file keeps its creation mode`, warned); }
            fsyncSync(fd);
          } finally {
            closeSync(fd);
          }
        };
        writeTmp();
        // Without the lock a rival may have renamed during the write: merge and rewrite, up to 3 times.
        // If the file still moves, stay dirty and retry later rather than overwrite its advance.
        let settledToken: string | null = null;
        for (let attempt = 0; attempt < 3; attempt++) {
          const nowToken = fileToken(path);
          if (nowToken === lastToken) { settledToken = nowToken; break; }
          mergeFromDisk();
          trimSeen();
          genAtWrite = advanceGen;
          writeTmp();
        }
        const gateToken = settledToken ?? fileToken(path);
        if (gateToken !== lastToken || (release === null && diskChangedSinceMerge(gateToken))) {
          mergeFromDisk();
          // This temp will not be renamed.
          try {
            unlinkSync(tmpPath);
          } catch {
            // Already gone.
          }
          warnOnce("raced", `${path} changed by another writer during persist; cursor stays unpersisted for the next flush`, warned);
          // The timer that ran this flush is spent.
          scheduleRetryFlush();
          return;
        }
        if (release === null && gateToken !== null) {
          // Without the lock, narrow the gap between the last check and the rename: link the file aside
          // (which pins its inode) and rename only while the path still names it.
          const claimTmp = `${tmpPath}.claim`;
          let unchanged = false;
          try {
            linkSync(path, claimTmp);
            // link() changes ctime, so compare two stats taken after it.
            const claimed = fileToken(claimTmp);
            unchanged = claimed !== null && claimed === fileToken(path);
          } catch { /* vanished or unlinkable: refuse */ }
          try { unlinkSync(claimTmp); } catch { /* never linked */ }
          if (!unchanged) {
            try { unlinkSync(tmpPath); } catch { /* already gone */ }
            scheduleRetryFlush();
            return;
          }
        }
        renameSync(tmpPath, path);
        // The rename itself survives a power loss only once the directory is synced; some filesystems refuse.
        try {
          const dfd = openSync(parentDir, "r");
          try { fsyncSync(dfd); } finally { closeSync(dfd); }
        } catch {
          warnOnce("dirsync", `${parentDir} directory sync failed; cursor durability rests on the file fsync alone`, warned);
        }
        lastToken = fileToken(path);
        dirty = advanceGen !== genAtWrite;
        lastFlushMono = monoNowMs();
        if (dirty) scheduleRetryFlush();
      } catch {
        try {
          unlinkSync(tmpPath);
        } catch {
          // Never created, or already renamed.
        }
        warnOnce("persist", `${path} not persisted; cursor survives only in memory`, warned);
        scheduleRetryFlush();
      }
    } finally {
      release?.();
    }
  };
  const persist = (): void => {
    if (!dirty || persisting) return;
    persisting = true;
    try {
      persistInner();
    } finally {
      persisting = false;
    }
  };
  // Timers stay ref'd, so a short-lived process does not exit before a pending flush. The retry
  // shares flushTimer with flushSoon: one flush is pending at a time.
  const scheduleRetryFlush = (): void => {
    if (!dirty || flushTimer !== null) return;
    // A full window from this attempt: counted from the last success it could be 0 ms, a busy loop on
    // an unwritable path.
    flushTimer = setTimeout(() => {
      flushTimer = null;
      persist();
    }, flushMs);
  };
  const flushSoon = (): void => {
    if (flushTimer !== null) return;
    const wait = lastFlushMono === null ? flushMs : Math.min(flushMs, Math.max(0, flushMs - (monoNowMs() - lastFlushMono)));
    flushTimer = setTimeout(() => {
      flushTimer = null;
      persist();
    }, wait);
  };
  return {
    mark(id, seq) {
      // Coerced here: an object id's toJSON could reenter mark() while the map is being serialized.
      const sid: string = typeof id === "object" && id !== null ? String(id) : id;
      // The same rule load() applies on read.
      if (!sid || sid.length > SEEN_MAX_ID_CHARS || !Number.isSafeInteger(seq) || seq < 0) return seen.get(sid) ?? null;
      const memPrevious = seen.get(sid) ?? null;
      if (seq <= 0 || (memPrevious !== null && seq <= memPrevious)) return memPrevious;
      // Re-inserted to keep last-advance order. persist() does the locking and merging.
      seen.delete(sid);
      seen.set(sid, seq);
      dirty = true;
      advanceGen = advanceGen >= Number.MAX_SAFE_INTEGER ? 0 : advanceGen + 1;
      // The first advance reaches disk at once, so a one-post visit survives a restart; later ones
      // share one flush per window. After a failed first persist its armed retry is that flush.
      if (lastFlushMono === null && flushTimer === null) persist();
      else flushSoon();
      return memPrevious;
    },
  };
}
