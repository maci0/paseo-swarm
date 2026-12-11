import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";

// .scratch is gitignored, so a fresh checkout has no parent dir for mkdtemp to create under.
const parent = join(import.meta.dir, "../.scratch");
let parentReady = false;

export function scratchRoot(prefix: string): string {
  if (!parentReady) {
    mkdirSync(parent, { recursive: true });
    parentReady = true;
  }
  return mkdtempSync(join(parent, prefix));
}

export function trackedRoot(roots: string[], prefix: string): string {
  const dir = scratchRoot(prefix);
  roots.push(dir);
  return dir;
}

export function clearRoots(roots: string[]): void {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
}

/** Largest armable timer span (int32 ms, ~24.8 days), as in agy.ts spanMs; past it setTimeout wraps. */
const MAX_TIMER_MS = 2_147_483_647;

export async function waitFor(cond: () => boolean, timeoutMs = 2000): Promise<void> {
  // A bound past the safe-integer/timer range makes `Date.now() + timeoutMs` a deadline no wall
  // clock reaches (1e308 hangs the gate forever, as Infinity did); refuse it up front instead.
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0 || timeoutMs > MAX_TIMER_MS) throw new Error(`waitFor: timeoutMs must be finite and non-negative, got ${timeoutMs}`);
  if (cond()) return;
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for condition");
    await Bun.sleep(5);
  }
}
