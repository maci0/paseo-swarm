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

export async function waitFor(cond: () => boolean, timeoutMs = 2000): Promise<void> {
  // A non-finite bound compares false against every deadline: waitFor would poll
  // forever and the gate would hang instead of failing. Refuse it up front.
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) throw new Error(`waitFor: timeoutMs must be finite and non-negative, got ${timeoutMs}`);
  if (cond()) return;
  // Non-finite/negative timeouts: NaN/Infinity make `Date.now() > deadline` always false
  // (hang forever); fall back to the default instead.
  const effectiveMs = Number.isFinite(timeoutMs) && timeoutMs >= 0 ? timeoutMs : 2000;
  const deadline = Date.now() + effectiveMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for condition");
    await Bun.sleep(5);
  }
}
