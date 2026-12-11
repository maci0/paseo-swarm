// The viewer's read cursor per swarm, kept in a JSON file so the Board's "New" divider survives a
// daemon or plugin restart. The file is ours but still read as untrusted: anything that is not
// a swarm id mapped to a non-negative integer is dropped.
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/** $XDG_STATE_HOME/paseo-swarm, defaulting to ~/.local/state/paseo-swarm. */
export function stateDir(): string {
  return join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "paseo-swarm");
}

function defaultSeenPath(): string {
  return join(stateDir(), "seen.json");
}

/** Identity of the file as last read or written by this instance; any rewrite (rename included) changes it. */
function fileToken(path: string): string | null {
  try {
    const st = statSync(path);
    return `${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
  } catch {
    return null; // missing or unstatable
  }
}

function load(path: string): { seen: Map<string, number>; token: string | null } {
  const token = fileToken(path);
  if (token === null) return { seen: new Map(), token };
  try {
    const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return { seen: new Map(), token };
    // Empty swarm id and unsafe integers (beyond 2**53-1, where +1 is a no-op) are
    // dropped: one poisoned cursor would otherwise pin "New" forever. JSON round-trips
    // round (9007199254740993 -> ...992), so an unsafe value must not survive a restart.
    return {
      seen: new Map(
        Object.entries(raw).filter((e): e is [string, number] => e[0] !== "" && Number.isSafeInteger(e[1]) && e[1] >= 0),
      ),
      token,
    };
  } catch {
    return { seen: new Map(), token }; // unreadable or torn: start over rather than fail every swarm open
  }
}

// Cross-process exclusion for the check-then-rename sequence in mark(): the file token only
// proves the file changed at stat time, not that it cannot change before our rename lands
// (two processes can both merge, then the later rename silently drops the earlier advance).
// mkdir is atomic on POSIX and Windows, so a lock directory serializes the merge+write
// across processes; in-process mark() is synchronous and needs no lock. A crashed holder
// leaves the directory behind, so a waiter steals it once its mtime is stale instead of
// deadlocking every later mark.
const LOCK_STALE_MS = 10_000;
const LOCK_WAIT_MS = 2_000;
const sleepBuf = new Int32Array(new SharedArrayBuffer(4));

function waitMs(ms: number): void {
  // Blocking sleep is correct here: mark() is synchronous, so nothing can interleave
  // anyway; Atomics.wait is the standard main-thread blocking sleep.
  try {
    Atomics.wait(sleepBuf, 0, 0, ms);
  } catch {
    // Unavailable on some runtimes: bounded busy-wait fallback.
    const end = Date.now() + ms;
    while (Date.now() < end) { /* spin */ }
  }
}

/** Acquires the lock directory, returning an idempotent release fn, or null if not acquired in time. */
function acquireLock(lockDir: string): (() => void) | null {
  try {
    mkdirSync(dirname(lockDir), { recursive: true });
  } catch {
    return null;
  }
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      mkdirSync(lockDir);
    } catch {
      // Held by another process (or this path is unwritable): steal it when stale.
      try {
        if (Date.now() - statSync(lockDir).mtimeMs > LOCK_STALE_MS) {
          try { unlinkSync(join(lockDir, "owner")); } catch { /* owner may be absent */ }
          rmdirSync(lockDir);
        }
      } catch {
        // Lock dir vanished (holder released) or is unstatable: retry next loop.
      }
      if (Date.now() >= deadline) return null;
      waitMs(5);
      continue;
    }
    // Stamp ownership so a crashed holder can be seen as stale if it dies; best-effort.
    try {
      const fd = openSync(join(lockDir, "owner"), "w");
      try { writeSync(fd, `${process.pid}:${Date.now()}`); } finally { closeSync(fd); }
    } catch { /* lock still held via the directory itself */ }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      try { unlinkSync(join(lockDir, "owner")); } catch { /* already gone/stolen */ }
      try { rmdirSync(lockDir); } catch { /* stolen and recreated by a waiter: not ours to remove */ }
    };
  }
}

export interface SeenStore {
  /** Moves the cursor to `seq` (never back) and returns where it was; null on a first view. */
  mark(id: string, seq: number): number | null;
}

export function seenStore(path = defaultSeenPath()): SeenStore {
  const loaded = load(path);
  const seen = loaded.seen;
  let lastToken = loaded.token;
  // Per-instance temp name: two stores on one path (re-registered plugin, second
  // subscriber) must not write/rename the same `${path}.tmp` over each other.
  const tmpPath = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  return {
    mark(id, seq) {
      // Same invariant load() enforces on read, applied on write: a non-integer,
      // negative or unsafe seq (NaN poisons Math.max forever and serializes as null;
      // 2**53+ would make every later increment a no-op) or an empty id must not
      // enter the map, or it persists as a junk cursor.
      if (!id || !Number.isSafeInteger(seq) || seq < 0) return seen.get(id) ?? null;
      // Serialize the merge+rename below across processes (see acquireLock): the token
      // check alone cannot stop two processes merging the same snapshot and the later
      // rename dropping the earlier advance. Best-effort like persistence itself: if the
      // lock cannot be taken (timeout, unwritable dir), fall through unlocked.
      const release = acquireLock(`${path}.lock`);
      try {
        // Merge on-disk state when another SeenStore instance (or process) rewrote the
        // file since this one last read or wrote it: another SeenStore instance may
        // have advanced (or created) cursors since this one loaded. Without this merge, a stale
        // instance overwrites the file with its old map and loses those cursors.
        // The stat token says whether that happened, so the common case (only this
        // instance writes) costs one stat instead of a full read + parse per mark.
        // mark() is fully synchronous, so no interleaving within one process; across
        // processes the lock above serializes this, and the merge closes the sequential
        // lost-update between instances and across restarts.
        const token = fileToken(path);
        if (token !== lastToken) {
          for (const [k, v] of load(path).seen) {
            const cur = seen.get(k);
            if (cur === undefined || v > cur) seen.set(k, v);
          }
          lastToken = token;
        }
        const previous = seen.get(id) ?? null;
        // seq already passed the isSafeInteger check above, so NaN, non-integers,
        // negatives and unsafe values never reach here and cannot poison the
        // cursor (Math.max would store NaN, which then wins every later merge and
        // serializes to null on disk, freezing the divider at "new" forever); a
        // zero seq adds nothing past the cursor.
        if (!Number.isSafeInteger(seq) || seq <= 0) return previous;
        // No-op/backward mark (callers re-mark the head on every subscription
        // update): return before the mkdir/write/fsync/rename below. The merge
        // above already ran, so `previous` reflects any other instance's advance.
        if (previous !== null && seq <= previous) return previous;
        const next = Math.max(previous ?? 0, seq);
        seen.set(id, next);
        // Persist best-effort: an unwritable state dir (or a path that is a directory) must not
        // fail the viewer's RPC, the same way load() starts over on a torn file. The in-memory
        // cursor still moved, so only the restart survival is lost.
        // A failed write/rename removes the temp file so retries cannot accumulate orphans.
        try {
          mkdirSync(dirname(path), { recursive: true });
          // Write, fsync, then rename (the scripts/embed-art.ts pattern): a crash
          // mid-write leaves the old file whole, and fsync before the rename keeps a
          // power loss from renaming in a torn/empty file over the last good cursor.
          writeFileSync(tmpPath, JSON.stringify(Object.fromEntries(seen)));
          const fd = openSync(tmpPath, "r");
          try {
            fsyncSync(fd);
          } finally {
          closeSync(fd);
        }
        renameSync(tmpPath, path);
        lastToken = fileToken(path);
      } catch {
        try {
          unlinkSync(tmpPath);
        } catch {
          // temp never created or already renamed
        }
        // Keep serving from memory; the next mark retries the write.
      }
      return previous;
      } finally {
        release?.();
      }
    },
  };
}
