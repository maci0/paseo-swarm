import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";

// .scratch is gitignored, so a fresh checkout has no parent dir for mkdtemp to create under.
const parent = join(import.meta.dir, "../.scratch");
let parentReady = false;

/** Dirs this process created via scratchRoot, for sweepScratch. */
const createdDirs: string[] = [];

export function scratchRoot(prefix: string): string {
  if (!parentReady) {
    mkdirSync(parent, { recursive: true });
    parentReady = true;
  }
  const dir = mkdtempSync(join(parent, prefix));
  createdDirs.push(dir);
  return dir;
}

export function trackedRoot(roots: string[], prefix: string): string {
  const dir = scratchRoot(prefix);
  roots.push(dir);
  return dir;
}

export function clearRoots(roots: string[]): void {
  for (const dir of roots.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
    const i = createdDirs.indexOf(dir);
    if (i >= 0) createdDirs.splice(i, 1);
  }
}

/**
 * Delete scratch dirs created by this process that tests did not track
 * (seen, agysend, gif use bare `scratchRoot`). Left in place they accumulate
 * one dir per test per run inside the gitignored .scratch/ (226 dirs after
 * a few runs here) and bury the tsconfig.tsbuildinfo the gate also keeps
 * there. Call from `afterAll`; tracked roots delete themselves first.
 * Only dirs this process created are removed: under `--parallel` each test
 * file runs in its own worker with its own scratch dirs, and a sweep that
 * deleted every entry would delete a sibling worker's live root mid-test.
 */
export function sweepScratch(): void {
  for (const dir of createdDirs) rmSync(dir, { recursive: true, force: true });
  createdDirs.length = 0;
}

/** Largest armable timer span (int32 ms, ~24.8 days), as in agy.ts spanMs; past it setTimeout wraps. */
const MAX_TIMER_MS = 2_147_483_647;

export async function waitFor(cond: () => boolean, timeoutMs = 2000): Promise<void> {
  // A bound past the safe-integer/timer range makes `now + timeoutMs` a deadline no clock
  // reaches (1e308 hangs the gate forever, as Infinity did); refuse it up front instead.
  // The deadline itself is monotonic (performance.now), not Date.now: a backwards wall-clock
  // step (NTP/manual, or a runner clock stepped mid-suite) recedes a Date.now() deadline by
  // the whole step, so a false condition would poll ~forever instead of timing out and
  // failing the gate — the same rule server/seen.ts uses for its lock deadline. Bun.sleep
  // still advances in real time, so a stepped-back Date.now cannot stretch the wait either.
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0 || timeoutMs > MAX_TIMER_MS) throw new Error(`waitFor: timeoutMs must be finite and non-negative, got ${timeoutMs}`);
  if (cond()) return;
  const deadline = performance.now() + timeoutMs;
  while (!cond()) {
    if (performance.now() > deadline) throw new Error("Timed out waiting for condition");
    await Bun.sleep(5);
  }
}
