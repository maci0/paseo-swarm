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
 * Delete `.scratch/` dirs left by a killed run; sweepScratch only removes those this process
 * created. Only dirs older than an hour go, so a parallel worker's live dir stays. An
 * unreadable entry is left alone.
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
      // The dir must also predate this process by the window: a forward clock step would
      // otherwise make a live worker's dir look old. `processStartBoundMs` is taken once, so a
      // later step does not move it.
      if (st.isDirectory() && stMtimeMs < cutoff && stMtimeMs < processStartBoundMs - STALE_SCRATCH_MS) {
        // Rename, then check that it is still the dir statted above: its owner may have
        // written to it or recreated the name since. Otherwise put it back if the name is free.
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
  // A separator would put the dir outside .scratch/, where nothing sweeps it.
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

/**
 * Capture console.error lines until `restore()` (call in finally): the
 * warn-once lanes pin counts on the captured lines, so a test that only
 * swaps without restoring would eat sibling files' warnings. If `extra`
 * is given, call it too (a test that also needs its own side effect).
 */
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
    // Captures can be restored in any order, and restoring twice does nothing. The last one
    // puts the original back, unless a test has replaced console.error itself.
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
 * Active captureTimerDelays captures, oldest first. One dispatcher records each delay in all of
 * them, so they can be restored in any order.
 */
interface TimerCapture { readonly delays: unknown[]; readonly fireMs: number }
const timerCaptures: TimerCapture[] = [];
let preCaptureSetTimeout: typeof setTimeout | null = null;

const dispatchCapturedTimeout = ((fn: unknown, delay?: unknown, ...args: unknown[]) => {
  for (const c of timerCaptures) c.delays.push(delay);
  // Fire at the innermost active capture's fireMs: the newest capture owns
  // the acceleration while it lives; restoring it hands the rate back to
  // the next capture out. The dispatcher reads the live stack each call,
  // so no capture's restore can strand another's rate.
  const fireMs = timerCaptures.length > 0 ? timerCaptures[timerCaptures.length - 1]!.fireMs : 5;
  const real = preCaptureSetTimeout ?? globalThis.setTimeout;
  return real(fn as never, fireMs, ...(args as never[]));
}) as typeof setTimeout;

/**
 * Capture every setTimeout delay requested until restore() (call in
 * finally), firing each timer after fireMs instead of its requested
 * delay: a deadline test judges the captured delay, not wall-clock arrival,
 * so a loaded runner stalling real timers past the bound false-fails and a
 * flattened debounce timer passes. Timers still fire through the real
 * refresh loop, just promptly.
 */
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
  // The deadline uses performance.now: a wall clock stepped backwards would postpone it. A
  // bound past the timer range is refused, because no clock would reach it.
  const name = what ?? "waitFor";
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > MAX_TIMER_MS) throw new Error(`${name}: timeoutMs must be finite, a safe non-negative integer within the timer range, got ${timeoutMs}`);
  if (!Number.isSafeInteger(sleepMs) || sleepMs < 0 || sleepMs > MAX_TIMER_MS) {
    throw new Error(`${name}: sleepMs must be finite, a safe non-negative integer within the timer range, got ${sleepMs}`);
  }
  const first = cond();
  if (isThenable(first)) throw new Error(`${name}: cond must be synchronous (got a thenable); await the condition before polling`);
  // An async or non-boolean condition would read as true at once.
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
    // At least 1 ms, so 0 does not spin; at most the time left, so the bound holds.
    await Bun.sleep(Math.min(Math.max(1, sleepMs), Math.max(1, Math.ceil(remaining))));
  }
}
