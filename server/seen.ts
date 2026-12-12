// The viewer's read cursor per swarm, kept in a JSON file so the Board's "New" divider survives a
// daemon or plugin restart. The file is ours but still read as untrusted: anything that is not
// a swarm id mapped to a non-negative integer is dropped.
import { closeSync, fchmodSync, fstatSync, fsyncSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync, writeSync, linkSync } from "node:fs";
import { homedir } from "node:os";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";

/** $XDG_STATE_HOME/paseo-swarm, defaulting to ~/.local/state/paseo-swarm. */
export function stateDir(): string {
  return join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "paseo-swarm");
}

function defaultSeenPath(): string {
  return join(stateDir(), "seen.json");
}

/** Fixed-width uniqueness tag for lock/temp names: 8 random bytes as hex (always 16 chars). The float idiom it replaces, a base-36 fractional string sliced past the point, truncates to "" at 0 and to one char at 0.5, so two stores could claim the same name. */
function uniqTag(): string {
  return randomBytes(8).toString("hex");
}

/**
 * Monotonic stamp with the raw-counter hazards refused: a missing, throwing or
 * non-finite `performance.now()` (the broken-host lane client/bits.tsx
 * `performanceNow` guards on the client) read verbatim makes the lock deadline
 * below NaN/Infinity — `now >= deadline` then never fires and `acquireLock`
 * spins forever inside a synchronous `mark()` — and stamps a NaN flush wait
 * that `setTimeout` fires at ~1 ms, spinning `persist`. Fall back to the wall
 * clock instead: degraded (a wall step moves the span) but bounded and finite,
 * and spans here only ever decide waits, never persisted values. A finite but
 * frozen counter is caught at the deadline sites, which also bound by wall.
 */
function monoNowMs(): number {
  try {
    const v = performance.now();
    return Number.isFinite(v) ? v : Date.now();
  } catch {
    return Date.now();
  }
}

/** Writes every byte of `s` to `fd`: one writeSync can return short (RLIMIT_FSIZE/quota), which would leave a truncated owner stamp that never verifies as ours. Throws on zero progress; the stamp lane already treats a failed stamp as unstamped. */
function writeAll(fd: number, s: string): void {
  const buf = Buffer.from(s, "utf8");
  let off = 0;
  while (off < buf.length) {
    const n = writeSync(fd, buf, off, buf.length - off, null);
    if (n <= 0) throw new Error("short write");
    off += n;
  }
}

/**
 * Renames `from` aside and returns the trash path when the rename landed, else null.
 * The rename itself is the existence proof (it fails when `from` is gone or a rival
 * took it first), so callers skip the separate existsSync probe after it: one less
 * stat per steal/claim-release on the lock path.
 */
function claimAside(from: string, trash: string): string | null {
  try {
    renameSync(from, trash);
    return trash;
  } catch {
    return null;
  }
}

/**
 * Identity of the file as last read or written by this instance; any rewrite
 * (rename included) changes it. Nanosecond timestamps (bigint stat): the
 * float mtimeMs truncates below the ~4 ms tick quantum filesystems stamp,
 * and rival stores rename same-size cursors into recycled inodes, so an
 * ino:size:mtimeMs token collided for distinct contents (rapid same-size
 * rewrites inside one ~4 ms tick share a float mtimeMs) and persist()'s
 * final token gate renamed over a
 * rival advance it believed unchanged. dev is included so a swapped-in file
 * from another mount with a recycled ino/name pair still differs.
 */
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

/**
 * One-line stderr notice for a fallback that decides nothing: seen.json is
 * best-effort persistence, so a torn file, a missed lock, or a failed write
 * must never fail the viewer's RPC — but the fallback must not pass silently
 * either, or a lost cursor looks like a first view forever. Rate-limited per
 * kind in seenStore so a torn file re-read on every mark warns once, not per
 * RPC. Tests may capture it via console.error too.
 */
function warnOnce(kind: string, msg: string, warned: Set<string>): void {
  if (warned.has(kind)) return;
  warned.add(kind);
  console.error(`seen: ${msg} (decides nothing; serving from memory/file copy)`);
}

/** seen.json is one cursor per opened swarm; past this it is not our file's shape. */
const SEEN_MAX_BYTES = 1024 * 1024;
/** Legitimate cursors are bounded by swarms ever opened; cap entries so a planted file cannot pin memory. */
const SEEN_MAX_ENTRIES = 4096;
/** Swarm ids are `agy:<product>:<conv>` / `paseo:<root>`; a longer key is not one. */
const SEEN_MAX_ID_CHARS = 512;

function load(path: string, warned?: Set<string>, knownToken?: { token: string | null }): { seen: Map<string, number>; token: string | null } {
  // A caller that just statted the file (mergeFromDisk) hands its token in, so
  // the load costs no second stat; the token still describes this read's file.
  // Without one, the token is derived from the opened fd's fstat below (the
  // same stat partition — one syscall instead of stat-then-fstat on one file),
  // and a missing file surfaces as an open failure in the catch, not a probe.
  let token = knownToken ? knownToken.token : null;
  if (knownToken && token === null) return { seen: new Map(), token };
  try {
    // Bounded read through one open: a planted/corrupt seen.json far past the
    // legitimate shape must not allocate whole-file on every load/merge
    // (mergeFromDisk re-loads), and fstat on the open fd cannot be raced
    // between the size check and the read like a separate statSync can.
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
    // Empty swarm id and unsafe integers (beyond 2**53-1, where +1 is a no-op) are
    // dropped: one poisoned cursor would otherwise pin "New" forever. JSON round-trips
    // round (9007199254740993 -> ...992), so an unsafe value must not survive a restart.
    // `v + 0` normalises a `-0` cursor (safe integer, `>= 0`) to `0`, the
    // same normalisation countOf applies elsewhere: a stored -0 would read
    // back as the previous cursor and fail Object.is(…, 0) checks downstream.
    // Single pass over the parsed keys: Object.entries + filter + map built two
    // throwaway arrays per load. No speed-up figure is claimed for the
    // single-pass form (none was recorded beside an interleaved base in this
    // repo, with host and harness); the kept-cursor behavior is pinned by
    // the seen tests.
    // Past the entry cap keep the LAST valid cursors, not the first: file
    // order is last-advance order (mark() re-inserts on every advance and
    // serializeSeen iterates Map order), so the first entries are the
    // stalest and the tail is the most recently read swarms. Keeping the
    // head dropped exactly the newest cursors on an over-cap file (a
    // foreign/planted file, a merge of two full stores), resurrecting
    // those boards as all-new after restart — the same recency trimSeen
    // applies in memory. The 1 MiB read bound caps this scan/input, so
    // validating every key before trimming costs no unbounded work; the
    // front-trim below deletes the stalest until at cap, matching
    // trimSeen's eviction. Duplicate JSON keys never reach here as
    // duplicates (JSON.parse is last-wins over the text), so a foreign
    // descending duplicate can still read low — serializeSeen never emits
    // duplicates (Map keys are unique), making that a foreign-file shape
    // only, and a low cursor reads as "new" posts, never as corrupt data.
    const seen = new Map<string, number>();
    // One keys array serves both passes: the trim below walks it again to
    // delete the stalest valid entries (file order = insertion order here),
    // instead of minting a fresh Map iterator per trimmed entry.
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
  } catch {
    // Unreadable or torn: start over rather than fail every swarm open. This
    // decides nothing (the in-memory map is empty until load succeeds), so
    // say so once per store instead of discarding cursors silently.
    if (warned) warnOnce("torn", `${path} is unreadable or torn; starting over`, warned);
    return { seen: new Map(), token };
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
/** Once-set for the Atomics.wait-unavailable spin print below: module scope, so the notice fires once per process, not per waitMs call. */
const waitFallbackWarned = new Set<string>();

function waitMs(ms: number): void {
  // Blocking sleep is correct here: mark() is synchronous, so nothing can interleave
  // anyway; Atomics.wait is the standard main-thread blocking sleep.
  // Guard the span first: Atomics.wait coerces NaN/Infinity/huge spans to its
  // internal "wait forever" (measured: NaN and 1e308 never return in Bun), and a
  // fractional or negative span truncates/wraps the same way, so a non-finite
  // wait would wedge the lock loop instead of timing out. Clamp to a safe
  // finite range; the only callers pass 5 ms or a clamped lock wait.
  const span = Number.isFinite(ms) ? Math.min(Math.max(Math.trunc(ms), 0), LOCK_WAIT_MS) : 0;
  if (span === 0) return;
  try {
    Atomics.wait(sleepBuf, 0, 0, span);
  } catch {
    // Unavailable on some runtimes: bounded busy-wait fallback. Monotonic clock:
    // a backwards wall-clock step would stretch a Date.now() spin by the step.
    // Print once that the spin decides nothing about sleep cost or wait
    // count: a busy spin is wall time, not a wait count, and a silent
    // fallback reads as Atomics.wait blocking, so a spin-built verdict
    // passes/fails on load, not on the lock wait it times.
    warnOnce("waitfallback", "Atomics.wait unavailable; lock wait falling back to a bounded busy spin (wall time decides nothing about wait count); busy-spin fallback decides nothing about lock-wait timing (spin count only)", waitFallbackWarned);
    const end = monoNowMs() + span;
    // Wall twin bound too: a frozen counter never reaches `end` and this spin
    // would never exit (see acquireLock's wallDeadline).
    const wallEnd = Date.now() + span;
    while (monoNowMs() < end && Date.now() < wallEnd) { /* spin */ }
  }
}

/** Acquires the lock directory, returning an idempotent release fn, or null if not acquired in time. `waitMs` defaults to LOCK_WAIT_MS; tests inject a short wait so a held-lock case times out in milliseconds instead of pinning the gate for the production 2 s. */
function acquireLock(lockDir: string, waitMsLimit = LOCK_WAIT_MS): (() => void) | null {
  // Frame-constant for this acquire: every owner-stamp probe below names
  // lockDir/owner. Hoisted verbatim so each wait-loop iteration and the
  // release rename-cleanup reuse one string instead of re-joining per probe.
  const ownerPath = join(lockDir, "owner");
  try {
    mkdirSync(dirname(lockDir), { recursive: true });
  } catch {
    return null;
  }
  // Monotonic deadline: a backwards wall-clock step (NTP/manual) recedes a
  // Date.now() deadline by the whole step and wedges the waiter; staleness
  // below keeps the wall clock, which is the clock mtimes live on.
  // Clamp the span like waitMs() does: an unclamped huge/NaN wait makes the
  // deadline Infinity/NaN, which performance.now() never reaches on a held
  // lock. The sole caller passes the clampWaitMs-bounded lockWaitMs, so this
  // only refuses an absurd injected span instead of wedging on it.
  const boundedWait = Number.isFinite(waitMsLimit) ? Math.min(Math.max(Math.trunc(waitMsLimit), 0), LOCK_WAIT_MS) : 0;
  const deadline = monoNowMs() + boundedWait;
  // Wall twin of the monotonic deadline: a finite-but-frozen counter (a stubbed
  // or broken-host `performance.now`) never reaches `deadline` either, and the
  // loop below would spin inside `mark()` forever. Either clock reaching its
  // bound ends the wait; on a healthy host the monotonic one fires first and
  // a wall step alone cannot expire the wait early (the step would have to
  // jump the whole bounded span, the accepted wall-fallback price).
  const wallDeadline = Date.now() + boundedWait;
  for (;;) {
    try {
      mkdirSync(lockDir);
    } catch (mkdirErr) {
      // Unwritable lock parent (EACCES/EPERM on every attempt): no holder will
      // ever appear, so waiting out LOCK_WAIT_MS (2 s of Atomics.wait blocking
      // the event loop) per flush only starves the daemon. Fail fast to the
      // unlocked best-effort persist; a later flush retries once writable.
      const code = (mkdirErr as { code?: unknown })?.code;
      if (code === "EACCES" || code === "EPERM") return null;
      // Held by another process (or this path is unwritable): steal it when stale.
      // Steal by atomic rename, not unlink+rmdir: two waiters both seeing staleness
      // cannot both remove the dir this way (the loser's rename fails), and a rival
      // that recreated the dir between our stale check and the rename is detected by
      // its different owner stamp — we renamed its live lock, so put it back (only if
      // nobody else took the name meanwhile) instead of discarding it.
      try {
        const lockStat = statSync(lockDir);
        // Steal only when the holder is both old and silent: a live holder's
        // critical section (merge + write + fsync + rename) may exceed
        // LOCK_STALE_MS under load or on a slow disk, and stealing from it
        // puts two processes in mark() at once — the later rename drops the
        // earlier advance. The owner stamp's mtime is written at acquire,
        // so a stamp fresher than the dir means the holder stamped (and
        // thus began) recently even when its dir was created long ago by a
        // predecessor. This does not extend a short acquire by itself — a
        // holder silent past LOCK_STALE_MS after stamping is still staleness-
        // stealable, as before; LOCK_WAIT_MS (2s) bounds how long a waiter
        // blocks when the lock merely looks fresh, and the critical section
        // is ~one small file write, so a healthy holder releases well inside
        // the stale window. An unstamped/silent lock keeps the dir-mtime rule.
        let heartbeat = lockStat.mtimeMs;
        try { heartbeat = statSync(ownerPath).mtimeMs; } catch { /* unstamped: dir mtime */ }
        // A holder whose clock ran ahead left a future heartbeat: `now - beat`
        // is then negative and never exceeds the stale window on this clock,
        // so a dead lock stayed "fresh" until this clock caught up — every
        // flush burned the full LOCK_WAIT_MS and persisted unlocked. A beat
        // more than LOCK_STALE_MS ahead is skew, not freshness: steal it.
        // Ceiling: a live holder skewed that far ahead can be stolen from;
        // its late release's stamp check still restores a successor's lock.
        const nowMs = Date.now();
        const beat = Math.max(lockStat.mtimeMs, heartbeat);
        if (nowMs - beat > LOCK_STALE_MS || beat - nowMs > LOCK_STALE_MS) {
          let stamp: string | null = null;
          try { stamp = readFileSync(ownerPath, "utf8"); } catch { /* unstamped lock */ }
          const trash = `${lockDir}.stale.${process.pid}.${uniqTag()}`;
          // Rival stealer won the rename (or holder released): claimAside is null and the loop retries mkdir.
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
        // Lock dir vanished (holder released) or is unstatable: retry next loop.
      }
      if (monoNowMs() >= deadline || Date.now() >= wallDeadline) return null;
      waitMs(5);
      continue;
    }
    // Stamp ownership with a unique token so release/steal can tell our lock from a
    // successor's: without the check, a stolen holder's release unlinked and removed
    // the stealer's fresh lock dir, letting a third process enter alongside the stealer
    // (both merging and renaming over each other). Best-effort stamp; if it fails the
    // token is empty and release falls back to removing the dir as before.
    const token = `${process.pid}:${Date.now()}:${uniqTag()}`;
    // "wx": create-new only. A "w" stamp would truncate a successor's owner
    // file when a stale holder (suspended between mkdir and stamp) wakes and
    // stamps late, making the successor's lock look like the stale holder's.
    // If the dir was stolen and recreated before this stamp, it may already
    // carry the successor's stamp: creating fails and we must not hold.
    let stamped = false;
    try {
      const fd = openSync(ownerPath, "wx");
      try { writeAll(fd, token); } finally { closeSync(fd); }
      stamped = true;
    } catch { /* unstamped (or successor's stamp present): verified below */ }
    if (!stamped) {
      let current: string | null = null;
      try { current = readFileSync(ownerPath, "utf8"); } catch { /* gone */ }
      if (current !== token) {
        // The stamp failed and the owner file does not hold our token, so
        // lockDir is no longer ours to release: a stealer replaced our dir
        // before the stamp landed (the read above saw the successor's
        // stamp, possibly one still being written), or our dir vanished.
        // Do NOT rename lockDir aside: that claims-path would rename the
        // successor's live lock dir off the name and only hope to restore
        // it, racing other waiters that can mkdir in the gap and leaving
        // two holders inside mark() at once. Our own dir was already
        // renamed aside by the stealer; there is nothing of ours to clean:
        // retry (or time out) instead of running the critical section.
        if (monoNowMs() >= deadline || Date.now() >= wallDeadline) return null;
        waitMs(5);
        continue;
      }
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      // Claim-release by atomic rename, never by read-check-then-unlink:
      // checking the stamp and then unlinking/rmdir-ing lets a stealer
      // recreate lockDir in the gap, and the unlink/rmdir then deletes
      // the stealer's live lock. Renaming lockDir aside in one step
      // claims exactly one directory inode; only if its stamp is ours
      // do we delete it, otherwise we put a successor's live lock back
      // (when the name is still free). An unstamped lock (stamp write
      // failed) is claimed the same way and removed — there is no
      // successor stamp to protect, and leaving it would wedge waiters.
      const trash = `${lockDir}.stale.${process.pid}.${uniqTag()}`;
      try { renameSync(lockDir, trash); } catch { return; }
      const trashOwner = join(trash, "owner");
      let trashStamp: string | null = null;
      try { trashStamp = readFileSync(trashOwner, "utf8"); } catch { /* unstamped/gone */ }
      if (token !== "" && trashStamp !== token) {
        // A successor's live lock (or a vanished stamp after a steal):
        // restore it if the name is still free, else clean our claim.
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

/**
 * Serializes the cursor map by pushing one fragment per entry: the previous
 * spread+map built two throwaway arrays (the spread copy and the mapped
 * strings) on every flush even when only one cursor had moved. No speed-up
 * figure is claimed for the fragment form (none was recorded beside an
 * interleaved base in this repo, with host and harness); the persisted
 * bytes are pinned by the seen tests against a fresh store, including
 * keys needing JSON escaping.
 */
function serializeSeen(seen: ReadonlyMap<string, number>): string {
  // Fragments appended straight into the result string instead of a parts
  // array joined at the end: same bytes (fuzz- and test-pinned against the
  // joined form), one fewer array per flush.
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

/**
 * Timing knobs for a store. Production defaults are the module constants; tests
 * inject short values so held-lock and deferred-flush cases prove the same
 * control flow without paying the production waits (2 s lock timeout, 1 s
 * flush window) on every gate run. Values are clamped so a non-finite or
 * absurd injected wait cannot wedge mark() (same guard as the production
 * constants it replaces).
 */
export interface SeenTimings {
  /** Lock-acquire timeout in ms. Default LOCK_WAIT_MS (2000). */
  readonly lockWaitMs?: number;
  /** Shared flush window after a write, in ms. Default SEEN_FLUSH_MS (1000). */
  readonly flushMs?: number;
  /** Per-id quiet period before a deferred flush, in ms. Default SEEN_QUIET_MS (50). */
  readonly quietMs?: number;
}

function clampWaitMs(v: number | undefined, fallback: number): number {
  // Safe integer, as in timers.spanMs/debounceDelay: a fractional 0.9 ms
  // otherwise passes through and setTimeout truncates it to 0 (a flush or
  // lock wait the caller sized at ~1 ms fires at once).
  // `+ 0` normalises -0 to 0 (as load()/timers do): a -0 wait would otherwise
  // reach setTimeout/Atomics.wait as a signed zero.
  return v !== undefined && Number.isSafeInteger(v) && v >= 0 && v <= fallback ? v + 0 : fallback;
}

/**
 * Milliseconds an advancing mark may wait before its cursor reaches disk. Refresh
 * re-marks the head on every subscription update, and each advancing mark used to pay
 * mkdir+write+fsync+rename; one write per swarm open (or per batch of head ticks inside
 * this window) keeps the crash window to one visit's posts, at most a second old.
 */
const SEEN_FLUSH_MS = 1000;
/** Per-id quiet period before its advancing mark reaches disk; a new post re-arms it. */
const SEEN_QUIET_MS = 50;
/** Cap on concurrent per-id quiet timers: a burst of advances for distinct swarms arms one timer per id, so the map grew with distinct ids in the burst. Past the cap the oldest id's timer is cancelled and its advance still flushes via the shared window (flushSoon), only sooner relative to its quiet period. */
const SEEN_QUIET_MAX = 64;

export function seenStore(path = defaultSeenPath(), timings: SeenTimings = {}): SeenStore {
  const lockWaitMs = clampWaitMs(timings.lockWaitMs, LOCK_WAIT_MS);
  const flushMs = clampWaitMs(timings.flushMs, SEEN_FLUSH_MS);
  const quietMs = clampWaitMs(timings.quietMs, SEEN_QUIET_MS);
  const warned = new Set<string>();
  const loaded = load(path, warned);
  const seen = loaded.seen;
  let lastToken = loaded.token;
  let dirty = false;
  // Advance generation, bumped by every dirtying mark: persist clears `dirty`
  // only when the generation is still the one its last write serialized, so a
  // mark reentering from a callback inside persist (the dirsync/no-lock
  // console.error below, a hostile key's toJSON during serializeSeen) cannot
  // have its dirty flag clobbered by the in-flight flush's success.
  let advanceGen = 0;
  // Single-flight guard: persist() is synchronous, but its warnOnce lanes call
  // console.error, which can reenter mark() -> persist() on the same store.
  // Without the guard the reentrant persist blocks LOCK_WAIT_MS acquiring the
  // lock the outer persist already holds, then renames unlocked underneath
  // it (measured: two full lock waits for one mark). The reentrant call
  // returns at once; the outer persist's generation check below sees the
  // bumped advanceGen and retries the advance after it completes.
  let persisting = false;
  // Monotonic stamp of the last successful flush (performance.now()): the flush
  // window is an elapsed span, not a wall instant, so a forward wall step must
  // not expire it early (and a backward step must not stretch it). Null is the
  // never-flushed sentinel shared by flushSoon and mark()'s first-persist lane:
  // a wall-clock `Date.now() === 0` stamp (pre-epoch VM clock, stepped test
  // clock) read as never-flushed and sync-persisted every later mark.
  let lastFlushMono: number | null = null;
  let flushTimer: ReturnType<typeof setTimeout> | null = null;
  // One quiet timer per id for a burst (armed on its first tick, fired once):
  // re-arming per tick paid a clear+arm per head tick and only re-anchored the
  // quiet instant, which flushSoon's window since the last write bounds anyway.
  const quietTimers = new Map<string, ReturnType<typeof setTimeout>>();
  // Per-instance temp name: two stores on one path (re-registered plugin, second
  // subscriber) must not write/rename the same `${path}.tmp` over each other.
  const tmpPath = `${path}.${process.pid}.${uniqTag()}.tmp`;
  // persist() derives the parent dir three times per flush (mkdir, dir-sync
  // open, its warning); hoist the one invariant value to store scope.
  const parentDir = dirname(path);
  // Merge on-disk state when another SeenStore instance (or process) rewrote the
  // file since this one last read or wrote it: another SeenStore instance may
  // have advanced (or created) cursors since this one loaded. Without this merge, a stale
  // instance overwrites the file with its old map and loses those cursors.
  // The stat token says whether that happened, so the common case (only this
  // instance writes) costs one stat instead of a full read + parse per mark.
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
  // Content witness for the unlocked rename gate: stat tokens collide for
  // distinct contents when a rival rewrites same-size cursors inside one
  // timestamp quantum into a recycled inode (even nanosecond tokens repeat
  // over consecutive rival renames on some filesystems), so on the unlocked
  // fall-through the gate
  // also compares the serialized merged map against what is on disk now.
  // A rival advance makes the disk content differ from (be ahead of) the
  // merged map; an equal-or-behind disk is safe to rename over.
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
  // Bound the working set the same way load() bounds the file: per-id length
  // is capped in mark(), but the distinct-id count is not — past the cap the
  // stalest cursors are dropped at persist time. Recency is last-advance
  // order, not insertion order: Map.set on an existing key keeps its slot,
  // so insertion-order trim evicted a just-advanced cursor that happened to
  // be inserted first (restart then showed its whole board as new).
  // mark()/mergeFromDisk() re-insert on every advance, keeping Map order =
  // advance order; loaded-at-boot cursors keep file order, the only
  // recency the file has.
  // Losing one reads as a first view, never as corrupt data.
  const trimSeen = (): void => {
    // One walk over the oldest entries, deleting as we go: the old per-delete
    // `keys().next()` minted a Map iterator per evicted entry. A persist that must
    // trim a large excess (merge of two full stores) paid one iterator allocation
    // per trimmed cursor for a walk the single pass below makes once. Map deletion
    // during iteration is defined (deleted-unvisited entries are skipped), so the
    // count read from `seen.size` before the walk decides how many to drop.
    let excess = seen.size - SEEN_MAX_ENTRIES;
    if (excess <= 0) return;
    for (const oldest of seen.keys()) {
      if (excess <= 0) break;
      seen.delete(oldest);
      excess--;
    }
  };
  const persistInner = (): void => {
    // Merge and rename under the cross-process lock (see acquireLock); if the
    // lock cannot be taken, fall through unlocked — persistence is best-effort.
    const release = acquireLock(`${path}.lock`, lockWaitMs);
    if (release === null && dirty) warnOnce("nolock", `${path}.lock not acquired; merging without cross-process exclusion`, warned);
    try {
      // Merge, then re-stat immediately before the rename: on the unlocked
      // fall-through (lock timed out) a rival process can rename its advance
      // in between, and our rename would silently drop it (the cross-process
      // lost-update this lock exists to prevent). Re-merging when the token
      // moved shrinks the window to the stat→rename gap; under the lock the
      // token cannot move, so this costs one stat and no behavior change.
      mergeFromDisk();
      trimSeen();
      // Best-effort: a failed write must not fail the viewer's RPC; the in-memory
      // cursor still moved, so only restart survival is lost. Remove the temp file
      // on failure so retries cannot accumulate orphans.
      try {
        mkdirSync(parentDir, { recursive: true, mode: 0o700 });
        // Write, fsync, then rename (the scripts/embed-art.ts pattern): a crash
        // mid-write leaves the old file whole, and fsync before the rename keeps a
        // power loss from renaming in a torn/empty file over the last good cursor.
        // Direct serialization: values are safe non-negative integers by the mark/load invariant, so String(v) is exact and no intermediate object copy is built per flush.
        // Mode 0600 (not umask default): seen.json is per-user cursor state.
        // Generation this write serializes, captured before the write: a mark
        // landing after it (reentering from a warn callback) is not in these
        // bytes, so the post-rename clear must keep the store dirty for it.
        let genAtWrite = advanceGen;
        // writeFileSync(mode) applies only on create, so pin a reused tmpPath
        // too; the fd must be writable ("r+") for fsync to guarantee the
        // just-written bytes on Linux (a read-only description is outside the
        // portable contract). Serves the first write and each rewrite below.
        const writeTmp = (): void => {
          writeFileSync(tmpPath, serializeSeen(seen), { mode: 0o600 });
          const fd = openSync(tmpPath, "r+");
          try {
            try { fchmodSync(fd, 0o600); } catch { warnOnce("chmod", `${tmpPath} fchmod 0600 failed; permissions decide nothing beyond the write mode`, warned); }
            fsyncSync(fd);
          } finally {
            closeSync(fd);
          }
        };
        writeTmp();
        // Re-check the token after the tmp write (the long pole): unlocked, a
        // rival's rename during write/fsync moved the file past our merge, so
        // re-merge and rewrite rather than renaming over its advance. Bounded
        // at 3 rounds; a rival still renaming after the last rewrite leaves
        // the file past our merge again, and our rename would then silently
        // drop that advance (the lost update the lock exists to prevent).
        // So the final token check gates the rename: still moved means stay
        // dirty and retry on the next flush instead of overwriting — losing
        // only this flush's durability, never the rival's cursor. Under the
        // lock the token cannot move, so the check costs one stat.
        // The break stat is reused as the gate stat below: when the loop breaks,
        // `nowToken === lastToken` was just proven by that stat, so the gate's
        // own stat of the same path would only re-prove it (under the lock the
        // token cannot move between the two). Exhaustion (3 merges, no break)
        // leaves the token unproven, so the gate re-stats there (`null` below).
        let settledToken: string | null = null;
        for (let attempt = 0; attempt < 3; attempt++) {
          const nowToken = fileToken(path);
          if (nowToken === lastToken) { settledToken = nowToken; break; }
          mergeFromDisk();
          trimSeen();
          genAtWrite = advanceGen;
          writeTmp();
        }
        // One stat decides both gates: the token lane and (unlocked only) the
        // content witness, which loads with that token handed in (no re-stat).
        // Reuse the break stat when the loop settled (`settledToken`); only an
        // exhausted loop (no break) pays this gate's own stat.
        const gateToken = settledToken ?? fileToken(path);
        if (gateToken !== lastToken || (release === null && diskChangedSinceMerge(gateToken))) {
          mergeFromDisk();
          // This persist wrote a tmp it will never rename; unlink it now or it
          // litters the directory for the life of the process (the retry below
          // rewrites the same path, but a settle that never retries leaves it).
          try {
            unlinkSync(tmpPath);
          } catch {
            // Already gone (renamed away or swept) — nothing to clean.
          }
          warnOnce("raced", `${path} changed by another writer during persist; cursor stays unpersisted for the next flush`, warned);
          // The flush timer that brought us here is spent and `dirty` is still
          // set, so without a re-arm nothing flushes again until a future
          // advancing mark — the stranded cursor would sit in memory forever
          // (lost on restart) even after the rival settles. Retry once calm.
          scheduleRetryFlush();
          return;
        }
        if (release === null && gateToken !== null) {
          // Unlocked fall-through: the token/content re-check above still
          // leaves a stat-to-rename gap where a rival rename lands and ours
          // then overwrites it (proven: a tight rival tmp+rename loop drops
          // this cursor in ~half of runs). link(2) is atomic test-and-set
          // like mkdir: claim the exact bytes just merged by hard-linking
          // path aside, re-verify the claim still describes path's inode,
          // and only then rename over it. A rival rename between the link
          // and the re-check changes path's inode, so claim and path
          // diverge and this flush refuses (retry above) instead. A missing
          // path has no bytes to protect, so the rename below creates it.
          const claimTmp = `${tmpPath}.claim`;
          try { unlinkSync(claimTmp); } catch { /* stale claim from a crashed persist */ }
          let linked = false;
          try { linkSync(path, claimTmp); linked = true; } catch { /* vanished/unlinkable: refuse */ }
          if (!linked) {
            try { unlinkSync(tmpPath); } catch { /* already gone */ }
            scheduleRetryFlush();
            return;
          }
          const claimedToken = fileToken(claimTmp);
          // link() bumps ctime, so the claim's token differs from the gate's
          // pre-link stat: compare fresh stats of both names (same inode,
          // both post-link ctimes), never the stale gate token.
          if (claimedToken === null || claimedToken !== fileToken(path)) {
            try { unlinkSync(claimTmp); } catch { /* already gone */ }
            try { unlinkSync(tmpPath); } catch { /* already gone */ }
            scheduleRetryFlush();
            return;
          }
          // Claim still held (not unlinked yet): path must still name the
          // claimed inode at the rename below. If the rival renamed during
          // the verify, path's token diverges and this refuses. (The claim
          // file itself is removed on every exit path below.)
          if (fileToken(path) !== claimedToken) {
            try { unlinkSync(claimTmp); } catch { /* already gone */ }
            try { unlinkSync(tmpPath); } catch { /* already gone */ }
            scheduleRetryFlush();
            return;
          }
          try { unlinkSync(claimTmp); } catch { /* already gone; rename follows immediately */ }
        }
        renameSync(tmpPath, path);
        // fsync the parent directory too: syncing the file alone does not
        // persist its directory entry, so a power loss could still lose the
        // rename and resurrect the previous cursor file. Best-effort: some
        // filesystems/platforms refuse to open/sync a directory.
        try {
          const dfd = openSync(parentDir, "r");
          try { fsyncSync(dfd); } finally { closeSync(dfd); }
        } catch {
          warnOnce("dirsync", `${parentDir} directory sync failed; GIF entry durability rests on the file fsync alone`, warned);
        }
        lastToken = fileToken(path);
        // Clear only the advances this rename published: a mark reentering
        // from the dirsync warn above bumped advanceGen past genAtWrite, so
        // dirty survives and the retry below (or the flushSoon its timer
        // already armed in the flush slot) persists it next.
        dirty = advanceGen !== genAtWrite;
        lastFlushMono = monoNowMs();
        if (dirty) scheduleRetryFlush();
      } catch {
        try {
          unlinkSync(tmpPath);
        } catch {
          // temp never created or already renamed
        }
        // Keep serving from memory; retry once calm (same stranded-dirty
        // shape as the refused-rename return above: the spent flush timer
        // would otherwise leave this until a future advancing mark).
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
  // Timers are deliberately ref'd (no unref): a short-lived process must not exit before a
  // deferred flush lands, or the coalesced advance is lost. The daemon outlives them anyway.
  // Single-flight retry after a refused/failed write: arms its own
  // setTimeout at flushMs (see the since-attempt note below) into the same
  // flushTimer slot flushSoon uses, so a rival still renaming re-refuses
  // and re-arms at flushMs cadence (bounded by `dirty` clearing on the
  // first success).
  const scheduleRetryFlush = (): void => {
    if (!dirty || flushTimer !== null) return;
    // Wait a full window since the last *attempt*, not since the last
    // *success*: routing through flushSoon's since-lastFlush math re-arms
    // at 0 ms forever once flushMs has elapsed since the last success —
    // a failed persist after a success spun persist at macrotask rate on
    // a permanently unwritable path (0-delay timers, unbounded).
    // The retry rides the same flushTimer slot, so flushSoon's
    // single-flight still holds: an armed retry timer is the next flush.
    flushTimer = setTimeout(() => {
      flushTimer = null;
      persist();
    }, flushMs);
  };
  const flushSoon = (): void => {
    if (flushTimer !== null) return;
    // Elapsed since the last successful flush, on the monotonic clock: a
    // backwards wall step (NTP/manual) stretched the raw Date.now()
    // difference past the window and deferred the flush by the whole step
    // (an hour's skew parks the cursor in memory, lost on restart), and a
    // forward step expired the window at once — a wall verdict over a
    // span that decides nothing about the real elapsed flush window.
    // lastFlushMono === null is the never-flushed sentinel: no span exists, so the wait
    // is the full window, never the 0 ms a spin would hand after a failed
    // first persist. Never-flushed also waits the full window: the
    // synchronous first-persist in mark() is the only flush that must not wait.
    const wait = lastFlushMono === null ? flushMs : Math.min(flushMs, Math.max(0, flushMs - (monoNowMs() - lastFlushMono)));
    flushTimer = setTimeout(() => {
      flushTimer = null;
      persist();
    }, wait);
  };
  return {
    mark(id, seq) {
      // Coerce an object id (String object or hostile toString/toJSON carrier) to
      // a primitive before it enters the map: serializeSeen stringifies keys
      // while iterating the live map, so an object key's toJSON could reenter
      // mark() mid-iteration (delete+set revisits the key: duplicate JSON keys
      // in the persisted file) and even recurse into persist(). The coercion's
      // own toString fires here, at entry, before any shared state is touched —
      // the spansOf pattern in client/markdown.ts. Primitives pass through.
      const sid: string = typeof id === "object" && id !== null ? String(id) : id;
      // Same invariant load() enforces on read, applied on write: a non-integer,
      // negative or unsafe seq (NaN poisons Math.max forever and serializes as null;
      // 2**53+ would make every later increment a no-op) or an empty id must not
      // enter the map, or it persists as a junk cursor.
      if (!sid || sid.length > SEEN_MAX_ID_CHARS || !Number.isSafeInteger(seq) || seq < 0) return seen.get(sid) ?? null;
      // Zero or backward vs the in-memory cursor is a no-op before any disk touch.
      // The disk merge below still runs for an advancing seq, so another instance's
      // advance is never lost; only the stat is skipped on this common path.
      const memPrevious = seen.get(sid) ?? null;
      if (seq <= 0 || (memPrevious !== null && seq <= memPrevious)) return memPrevious;
      // No lock or merge here: persist() owns the cross-process merge under
      // acquireLock, and an advancing mark that turns out to be covered by a
      // racing writer is caught when that flush merges (previous may read low
      // by one racing advance until then, never lost). Taking the lock and
      // statting the file on every advancing mark paid mkdir+stat per head
      // tick for a merge the deferred flush repeats anyway.
      // Re-insert so Map order is last-advance order (trimSeen recency):
      // a plain set on an existing key keeps its first-insertion slot.
      seen.delete(sid);
      seen.set(sid, seq);
      dirty = true;
      // Wrap at the safe-integer ceiling like narrator's frame epoch: past
      // 2^53 `++` freezes (2^53+1 rounds back), so a reentrant mark during
      // persist would no longer bump the generation and its advance would be
      // cleared as published. Wrap to a value no in-flight write holds.
      advanceGen = advanceGen >= Number.MAX_SAFE_INTEGER ? 0 : advanceGen + 1;
      // First advancing mark reaches disk at once (a one-post visit still survives a
      // restart); rapid head ticks coalesce behind this id's quiet timer, and the
      // shared flush still honours the window since the last write. One timer
      // serves the whole burst: re-creating it per tick paid a clear+arm per
      // head tick (probe: 5000 ticks -> 5000 arms) and only re-anchored the
      // quiet instant to the latest tick, which flushSoon already bounds by
      // the shared window since the last write, so a burst still flushes once.
      // A failed first persist leaves lastFlushMono null: only the mark that
      // armed no retry yet may persist at once; later marks join the armed
      // retry (the else lane below) instead of re-paying a full lock wait
      // synchronously per head tick on a permanently unwritable path.
      if (lastFlushMono === null && flushTimer === null) persist();
      else {
        const armed = quietTimers.get(sid);
        if (armed !== undefined) { flushSoon(); return memPrevious; }
        // Bound concurrent quiet timers: evict the oldest id's timer once past the cap.
        // Its advance is already dirty and the shared flush below still persists it, so
        // cancelling only drops that id's extra quiet delay, never the cursor.
        // The early return above proves `armed` is undefined here, so the
        // guard reads it instead of re-probing the map for the same sid on
        // every eviction iteration of a burst tick.
        while (quietTimers.size >= SEEN_QUIET_MAX && armed === undefined) {
          const oldest = quietTimers.keys().next().value;
          if (oldest === undefined) break;
          clearTimeout(quietTimers.get(oldest)!);
          quietTimers.delete(oldest);
        }
        const timer = setTimeout(() => {
          quietTimers.delete(sid);
          flushSoon();
        }, quietMs);
        quietTimers.set(sid, timer);
        flushSoon();
      }
      return memPrevious;
    },
  };
}
