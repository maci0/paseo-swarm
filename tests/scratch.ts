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
  if (cond()) return;
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for condition");
    await Bun.sleep(5);
  }
}
