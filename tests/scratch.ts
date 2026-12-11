import { existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { MAX_TIMER_MS } from "../server/timers";

// .scratch is gitignored, so a fresh checkout has no parent dir for mkdtemp to create under.
const parent = join(import.meta.dir, "../.scratch");
/** Compiled once at module load: scratchRoot runs per test setup, not per regex compile. */
const SCRATCH_PREFIX_UNSAFE = /[/\\\0\r\n]/;
let parentReady = false;

/** Age past which a scratch dir no live test owns may be reclaimed (see reclaimStaleScratch). */
const STALE_SCRATCH_MS = 3_600_000;
/** Process-start epoch ms, captured once at load via the boot-relative uptime clock (see reclaimStaleScratch): recomputing it from a stepped Date.now() would inflate the bound by the step. */
const processStartBoundMs = Date.now() - performance.now();

/**
 * Delete `.scratch/` dirs orphaned by a killed/interrupted run: sweepScratch
 * only ever removes dirs the current process created, so a run killed
 * mid-suite (Ctrl-C, timeout, crashed worker) leaks one dir per in-flight
 * test forever — 125 dirs here after a few interrupted runs, no documented
 * way to know they were garbage. Reclaim only entries older than an hour
 * (`Date.now` minus mtime): a parallel sibling worker's live dir is seconds
 * old, and tsconfig.tsbuildinfo is a file, not a dir, so it never matches.
 * Best-effort at first use: unreadable entries are left, never decided on.
 */
function reclaimStaleScratch(): void {
  let names: string[];
  try {
    names = readdirSync(parent);
  } catch {
    return;
  }
  const cutoff = Date.now() - STALE_SCRATCH_MS;
  for (const name of names) {
    const path = join(parent, name);
    try {
      // Bigint stat: the float mtimeMs carries ~0.24 ms of resolution at
      // current epochs, so the rename-claim identity check below compared
      // stamps that alias same-quantum in-place edits; mtimeNs/dev/ino
      // stay exact. The age gates use Number(mtimeNs)/1e6 (ms), same
      // verdicts at the hour window's scale.
      const st = statSync(path, { bigint: true });
      const stMtimeMs = Number(st.mtimeNs) / 1e6;
      // The clock is not evidence: a wall-clock step forward (NTP/manual) made even a
      // seconds-old sibling dir read as older than the cutoff and reclaim deleted a live
      // worker's root mid-test. Require the process to have observed the dir's age too:
      // the dir must predate this process's start by the full window (a live sibling
      // started after this process — or, on a fresh machine, after its own first
      // scratchRoot — so its dir cannot satisfy this). Stale orphans from a killed run
      // predate any later process by the window, so they still reclaim. `processStartBoundMs`
      // uses the boot-relative uptime clock, which no wall-clock step moves.
      if (st.isDirectory() && stMtimeMs < cutoff && stMtimeMs < processStartBoundMs - STALE_SCRATCH_MS) {
        // Claim by rename, then verify the claim: a live sibling whose scratch dir sat idle
        // past the window (long suite) may have started writing (mtime moved, or the name
        // was recreated as a fresh dir) between the stat above and this delete. Deleting by
        // path would then delete the recreated live dir; renaming to a fresh trash name
        // first moves atomically whichever inode the name points at now, and only the inode
        // actually statted (same dev/ino/mtime at the trash name) is deleted. A mismatch
        // means the name was swapped between stat and rename: the moved dir is a stranger's,
        // so it is put back if the name is free again — never deleted on a mismatched claim
        // (a leftover dir leaks until the next reclaim, which stats it fresh under its
        // trash name and re-decides).
        let trash: string | undefined;
        try {
          trash = mkdtempSync(join(parent, ".reclaim-"));
          rmSync(trash, { recursive: true, force: true });
          renameSync(path, trash);
          const claimed = statSync(trash, { bigint: true });
          if (claimed.isDirectory() && claimed.dev === st.dev && claimed.ino === st.ino && claimed.mtimeNs === st.mtimeNs) {
            rmSync(trash, { recursive: true, force: true });
          } else if (!existsSync(path)) {
            renameSync(trash, path);
          }
        } catch {
          // Vanished or swapped mid-claim: leave whatever remains; decides nothing.
        }
      }
    } catch {
      // Vanished or unreadable mid-reclaim: leave it; decides nothing.
    }
  }
}

/**
 * Dirs this process created via scratchRoot, for sweepScratch. A Set, not an
 * array: claimScratch/clearRoots looked each dir up with indexOf + splice
 * (O(n) scan + O(n) tail shift per claim), so claiming the roots of a suite
 * that creates hundreds of scratch dirs paid O(n^2) of pure registry churn
 * before any test ran. Set membership/delete are the same operations in O(1);
 * sweepScratch still iterates insertion order (Set order == push order).
 */
const createdDirs = new Set<string>();

export function scratchRoot(prefix: string): string {
  // A prefix is a file-name stem inside .scratch/, never a path: a separator
  // or traversal segment ("../x-", "a/b-") escapes the parent — mkdtemp then
  // creates the dir outside .scratch/ (unreclaimed by reclaimStaleScratch,
  // which scans only .scratch/ children, and unswept by a sweep that assumes
  // the gitignored parent) or dies with a raw ENOENT naming no cause, so a
  // test's verdict runs on a root its harness never owned. Refuse by name,
  // like waitFor's bounds: every in-tree caller passes a plain stem.
  // NUL/CR/LF likewise cannot name a stem (they split the name the way
  // lint-shell discovery splits on newlines) and decide nothing.
  if (typeof prefix !== "string" || prefix.length === 0 || SCRATCH_PREFIX_UNSAFE.test(prefix) || prefix === "." || prefix === "..") {
    throw new Error(`scratchRoot: prefix must be a non-empty single file-name stem inside .scratch/, got ${JSON.stringify(prefix)}`);
  }
  if (!parentReady) {
    mkdirSync(parent, { recursive: true });
    reclaimStaleScratch();
    parentReady = true;
  }
  const dir = mkdtempSync(join(parent, prefix));
  createdDirs.add(dir);
  return dir;
}

export function trackedRoot(roots: string[], prefix: string): string {
  const dir = scratchRoot(prefix);
  claimScratch(dir);
  roots.push(dir);
  return dir;
}

/**
 * Claim `dir` for one owner: removes it from the shared `createdDirs`
 * registry so a sibling test's whole-registry `sweepScratch` cannot delete
 * it mid-assert. Returns true only when the dir was still registered (this
 * process created it and no sweep has taken it); the caller then owns its
 * cleanup (tracked set / clearRoots). Bare `scratchRoot` dirs stay sweep-
 * owned and keep the afterAll-only contract `sweepScratch` documents.
 */
export function claimScratch(dir: string): boolean {
  return createdDirs.delete(dir);
}

export function clearRoots(roots: string[]): void {
  for (const dir of roots.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
    createdDirs.delete(dir);
  }
}

/**
 * Delete scratch dirs created by this process that tests did not track
 * (seen, agysend, gif use bare `scratchRoot`). Left in place they accumulate
 * one dir per test per run inside the gitignored .scratch/ (226 dirs after
 * a few runs here) and bury the tsconfig.tsbuildinfo the gate also keeps
 * there. Call from `afterAll`; tracked roots delete themselves first and are
 * removed from this registry via `claimScratch`, so a concurrent sibling's
 * sweep cannot delete a live tracked root.
 * Only dirs this process created are removed: under `--parallel` each test
 * file runs in its own worker with its own scratch dirs, and a sweep that
 * deleted every entry would delete a sibling worker's live root mid-test.
 */
export function sweepScratch(): void {
  for (const dir of createdDirs) rmSync(dir, { recursive: true, force: true });
  createdDirs.clear();
}

/**
 * Capture console.error lines until `restore()` (call in finally): the
 * warn-once lanes pin counts on the captured lines, so a test that only
 * swaps without restoring would eat sibling files' warnings. If `extra`
 * is given, call it too (a test that also needs its own side effect).
 */
/** Active console.error captures in install order; one dispatcher fans each line out to all of them. */
interface ErrorCapture { readonly errors: string[]; readonly extra?: ((line: string) => void) | undefined }
const errorCaptures: ErrorCapture[] = [];
/** The console.error replaced by the dispatcher, saved on the 0->1 transition and put back on 1->0. */
let preCaptureError: typeof console.error | null = null;

const dispatchCapturedError = (...args: unknown[]) => {
  const line = args.map(String).join(" ");
  // Snapshot: an `extra` that installs/restores a capture mid-dispatch must not
  // change who records this line (same generation rule as the narrator shim).
  // Record every capture first, then fan extras out under isolation: one
  // capture's `extra` throwing used to skip the later captures' extras
  // entirely, so a later capture never observed a line the logger printed.
  // The first thrown value is rethrown only after every capture has
  // recorded + run, preserving the surfacing without the starvation.
  const active = [...errorCaptures];
  for (const c of active) c.errors.push(line);
  let pendingThrow: unknown;
  let threw = false;
  for (const c of active) {
    try {
      c.extra?.(line);
    } catch (e) {
      if (!threw) { threw = true; pendingThrow = e; }
    }
  }
  if (threw) throw pendingThrow;
};

export function captureErrors(extra?: (line: string) => void): { errors: string[]; restore: () => void } {
  const capture: ErrorCapture = { errors: [] as string[], extra };
  if (errorCaptures.length === 0) {
    preCaptureError = console.error;
    console.error = dispatchCapturedError;
  }
  errorCaptures.push(capture);
  let restored = false;
  return {
    errors: capture.errors,
    // Splice self out in any restore order: the previous blind write-back of
    // the pre-capture function clobbered a still-active inner capture on an
    // out-of-order restore (outer first) and left a stale interceptor
    // installed after every restore ran; a stale second restore likewise
    // overwrote a newer capture. Removing from the stack is idempotent,
    // order-free, and the last restore puts the true original back — only
    // while the dispatcher is still the installed function, never over a
    // console.error test code replaced for itself.
    restore: () => {
      if (restored) return;
      restored = true;
      const at = errorCaptures.indexOf(capture);
      if (at >= 0) errorCaptures.splice(at, 1);
      if (errorCaptures.length === 0 && preCaptureError !== null) {
        if (console.error === dispatchCapturedError) console.error = preCaptureError;
        preCaptureError = null;
      }
    },
  };
}

/**
 * Capture every setTimeout delay requested until restore() (call in
 * finally), firing each timer after fireMs instead of its requested
 * delay: a deadline test judges the captured delay, not wall-clock arrival,
 * so a loaded runner stalling real timers past the bound false-fails and a
 * flattened debounce timer passes. Timers still fire through the real
 * refresh loop, just promptly.
 */
/**
 * Active captureTimerDelays captures in install order; one dispatcher fans
 * each requested delay out to all of them, firing through the real timer.
 * The old per-capture blind write-back of the pre-capture function killed a
 * still-active inner capture when the outer restored first (inner then
 * recorded nothing) and left the outer's stale wrapper installed after every
 * restore ran (later timers mis-recorded into the dead capture) — the same
 * out-of-order-restore race captureErrors above already solved with a stack.
 */
interface TimerCapture { readonly delays: unknown[]; readonly fireMs: number }
const timerCaptures: TimerCapture[] = [];
let preCaptureSetTimeout: typeof setTimeout | null = null;

const dispatchCapturedTimeout = ((fn: unknown, delay?: unknown, ...args: unknown[]) => {
  // Live stack read in place, no snapshot copy per timer: recording a delay
  // runs no caller code (push only), and the fireMs read below happens before
  // the real timer fires anything, so a restore mid-dispatch cannot occur
  // between the push loop and the rate read — the stack the loop pushes to
  // is the stack the rate comes from. Same delays recorded, same innermost
  // rate, as the [...timerCaptures] snapshot gave.
  for (const c of timerCaptures) c.delays.push(delay);
  // Fire at the innermost active capture's fireMs: the newest capture owns
  // the acceleration while it lives; restoring it hands the rate back to
  // the next capture out. The dispatcher reads the live stack each call,
  // so no capture's restore can strand another's rate.
  const fireMs = timerCaptures.length > 0 ? timerCaptures[timerCaptures.length - 1]!.fireMs : 5;
  const real = preCaptureSetTimeout ?? globalThis.setTimeout;
  return real(fn as never, fireMs, ...(args as never[]));
}) as typeof setTimeout;

export function captureTimerDelays(fireMs = 5): { delays: unknown[]; restore: () => void } {
  // Validate like waitFor's bounds: a NaN/Infinity/negative/huge fireMs handed
  // to the real setTimeout coerces to a 1 ms busy-spin (TimeoutOverflowWarning),
  // deciding a deadline test on poll count instead of the requested delay.
  // Fractional values floor, matching the timer's own truncation; 0 is legal
  // here (prompt firing is the point), unlike waitFor's sleep floor.
  if (typeof fireMs !== "number" || !Number.isFinite(fireMs) || fireMs < 0 || fireMs > MAX_TIMER_MS) {
    throw new Error(`captureTimerDelays: fireMs must be finite, non-negative and within the timer range, got ${String(fireMs)}`);
  }
  const capture: TimerCapture = { delays: [], fireMs: Math.floor(fireMs) };
  if (timerCaptures.length === 0) {
    preCaptureSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = dispatchCapturedTimeout;
  }
  timerCaptures.push(capture);
  let restored = false;
  return {
    delays: capture.delays,
    restore: () => {
      if (restored) return;
      restored = true;
      const at = timerCaptures.indexOf(capture);
      if (at >= 0) timerCaptures.splice(at, 1);
      if (timerCaptures.length === 0 && preCaptureSetTimeout !== null) {
        if (globalThis.setTimeout === dispatchCapturedTimeout) globalThis.setTimeout = preCaptureSetTimeout;
        preCaptureSetTimeout = null;
      }
    },
  };
}

/** Whether a condition result is a thenable (see the refuse-by-name check in waitFor). */
function isThenable(v: unknown): boolean {
  return v !== null && (typeof v === "object" || typeof v === "function") && typeof (v as { then?: unknown }).then === "function";
}

/**
 * Deterministic LCG draws for fuzz fixtures: `seed * 1103515245` exceeds 2^53,
 * so Math.imul keeps the low 32 bits exact where a plain double product would
 * round them away and drift from the named recurrence. Returns the raw draw
 * (0..2^31-1); callers scale or take `%` as before. The seed is folded to uint32
 * up front: Math.imul truncates its operands to int32 anyway, so folding here
 * changes no draw, but a negative, fractional or unsafe seed (e.g. -1, 1.5, 2^53)
 * no longer reads as a distinct recurrence start than its folded seed.
 */
export function lcg(seedStart: number): () => number {
  let seed = seedStart >>> 0;
  return () => {
    seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
    return seed;
  };
}

/** The shared react-native stub: a partial mock leaks into sibling files sharing the registry. */
export const reactNativeStub = {
  AccessibilityInfo: { isReduceMotionEnabled: async () => false, addEventListener: () => ({ remove() {} }) },
  Animated: { Value: class {}, View: () => null, loop: () => ({ start() {}, stop() {} }), timing: () => ({}) },
  AppState: { currentState: "active", addEventListener: () => ({ remove() {} }) },
  Easing: { linear: (v: number) => v },
  Image: () => null,
  Keyboard: { addListener: () => ({ remove() {} }) },
  Linking: { openURL: async () => {} },
  Platform: { OS: "web", select: (o: Record<string, string>) => o.default },
  Pressable: () => null,
  ScrollView: () => null,
  Text: () => null,
  TextInput: () => null,
  View: () => null,
};

/** The shared @getpaseo/plugin/client stub (installed build lacks useActionScope, so it must be present). */
export const pluginClientStub = {
  useRpc: () => async () => ({}),
  useActionScope: () => null,
  useSubscription: () => ({ status: "closed" }),
  useQuery: () => ({}),
  useMutation: () => ({}),
  useQueryClient: () => ({}),
};

/** The shared @getpaseo/plugin/client/ui stub. */
export const pluginUiStub = { FlatList: () => null, HtmlFrame: () => null, Markdown: () => null, ScrollView: () => null, SidebarRow: () => null };

export function handlerServer(): { server: unknown; handlers: Map<string, (input: unknown, ctx: unknown) => unknown> } {
  const handlers = new Map<string, (input: unknown, ctx: unknown) => unknown>();
  const server = {
    handle: (contract: { name: string }, fn: (input: unknown, ctx: unknown) => unknown) => handlers.set(contract.name, fn),
  };
  return { server, handlers };
}

export async function waitFor(cond: () => boolean, timeoutMs = 2000, what?: string, sleepMs = 5): Promise<void> {
  // A bound past the safe-integer/timer range makes `now + timeoutMs` a deadline no clock
  // reaches (1e308 hangs the gate forever, as Infinity did); refuse it up front instead.
  // The deadline itself is monotonic (performance.now), not Date.now: a backwards wall-clock
  // step (NTP/manual, or a runner clock stepped mid-suite) recedes a Date.now() deadline by
  // the whole step, so a false condition would poll ~forever instead of timing out and
  // failing the gate — the same rule server/seen.ts uses for its lock deadline. Bun.sleep
  // still advances in real time, so a stepped-back Date.now cannot stretch the wait either.
  const name = what ?? "waitFor";
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > MAX_TIMER_MS) throw new Error(`${name}: timeoutMs must be finite, a safe non-negative integer within the timer range, got ${timeoutMs}`);
  // A thenable condition (an async () => … from a JS/dynamic caller) is never awaited here, so it
  // would read truthy on the first poll and pass a gate whose condition never held: refuse it by
  // name instead of deciding from its mere existence. Boolean conditions are unaffected.
  // sleepMs decides the poll rate, so it owes the same refusal as timeoutMs: an
  // unvalidated NaN/fractional/negative sleep passed to Bun.sleep reads as a busy
  // poll (thousands of condition calls inside one timeout — the exact count
  // varies by host and load and decides nothing, the order of magnitude is
  // what the floor below removes), passing or failing a gate on poll count
  // rather than on the condition holding. Zero is the same busy poll, so
  // the loop floors its sleep at 1 ms below; an immediately-true condition
  // still resolves on the first poll without ever sleeping.
  if (!Number.isSafeInteger(sleepMs) || sleepMs < 0 || sleepMs > MAX_TIMER_MS) {
    throw new Error(`${name}: sleepMs must be finite, a safe non-negative integer within the timer range, got ${sleepMs}`);
  }
  const first = cond();
  if (isThenable(first)) throw new Error(`${name}: cond must be synchronous (got a thenable); await the condition before polling`);
  // A non-boolean first read decides nothing either: a truthy non-boolean (a
  // JS/dynamic caller's count, object or string) resolved the gate on first
  // poll above without the condition ever holding as a boolean verdict —
  // the thenable guard refuses the async form of "not yet a verdict", this
  // refuses every other not-yet-a-verdict shape the same way. Boolean
  // conditions (every in-tree caller) are unaffected.
  if (typeof first !== "boolean") throw new Error(`${name}: cond must return a boolean (got ${first === null ? "null" : typeof first}); return a boolean verdict before polling`);
  if (first) return;
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    const held = cond();
    if (isThenable(held)) throw new Error(`${name}: cond must be synchronous (got a thenable); await the condition before polling`);
    if (typeof held !== "boolean") throw new Error(`${name}: cond must return a boolean (got ${held === null ? "null" : typeof held}); return a boolean verdict before polling`);
    if (held) break;
    const remaining = deadline - performance.now();
    if (remaining <= 0) throw new Error(what === undefined ? "Timed out waiting for condition" : `timed out after ${timeoutMs} ms waiting for ${what}`);
    // Floor at 1 ms: sleepMs=0 would spin the condition unbounded inside one
    // timeout (thousands of polls per short bound, pin in tests/assets.test.ts),
    // deciding the gate on poll count under load instead of on the condition
    // holding. Cap at the remaining bound: a full sleepMs past the deadline
    // would let waitFor resolve long after timeoutMs (a 500 ms sleep on a
    // 20 ms bound resolved at ~505 ms), passing a gate whose bound had
    // already expired — the verdict must be read at the deadline, not a
    // sleep later. The capped final sleep still ends with one more cond()
    // poll above before refusing, so a condition landing exactly at the
    // deadline resolves.
    await Bun.sleep(Math.min(Math.max(1, sleepMs), Math.max(1, Math.ceil(remaining))));
  }
}
