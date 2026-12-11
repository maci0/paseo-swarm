import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { scratchRoot, sweepScratch } from "./scratch";

afterAll(() => sweepScratch());

// The fresh-clone preflight in scripts/preflight.ts (wired by bunfig.toml's
// [test] preload) is what stops `bun test <file>` on a clone that has not
// run `bun install` yet from failing per-test with
// "Cannot find module 'react/jsx-runtime'" piles. Pin both halves: the
// wiring (bunfig names the preload; every entry point names the same
// documented install command, not a bare `bun install` that would run
// the lifecycle scripts CI skips) and the behavior (the guard exits 1
// naming that command with no node_modules, and is silent with them).
// The guard resolves the repo root as its parent dir (scripts/..), so the
// behavior case replays it at scripts/preflight.ts in a scratch tree.
const root = join(import.meta.dir, "..");
const INSTALL = "bun install --frozen-lockfile --ignore-scripts";

test("the fresh-clone preflight names the documented install command", () => {
  expect(existsSync(join(root, "bunfig.toml"))).toBe(true);
  const bunfig = readFileSync(join(root, "bunfig.toml"), "utf8");
  expect(bunfig).toContain("[test]");
  expect(bunfig).toContain('"./scripts/preflight.ts"');
  expect(bunfig).not.toContain("tests/preload");
  // A bare `bun install` must honor the lockfile like CI's --frozen-lockfile.
  expect(bunfig).toContain("frozenLockfile = true");
  for (const script of ["scripts/preflight.ts", "scripts/check.sh", "scripts/typecheck.sh"]) {
    expect(readFileSync(join(root, script), "utf8"), script).toContain(INSTALL);
  }
});

test("the preload guard exits 1 naming the install command, and is silent once installed", async () => {
  const dir = scratchRoot("preload-guard-");
  try {
    const scriptsDir = join(dir, "scripts");
    mkdirSync(scriptsDir, { recursive: true });
    // The guard resolves the repo root as its parent dir, so replay it at
    // the same relative spot in a scratch tree with no node_modules.
    const guardPath = join(scriptsDir, "preflight.ts");
    const { writeFileSync } = await import("node:fs");
    writeFileSync(guardPath, readFileSync(join(root, "scripts", "preflight.ts"), "utf8"));
    const run = async () => {
      const proc = Bun.spawn(["bun", guardPath], { stdout: "pipe", stderr: "pipe" });
      const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
      return { code, stderr };
    };
    const missing = await run();
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain(INSTALL);
    // Partial install (tsc sentinel only): the react sentinel still refuses
    // naming the same command — the former second preload's case, now the
    // one guard's second check.
    mkdirSync(join(dir, "node_modules", ".bin"), { recursive: true });
    writeFileSync(join(dir, "node_modules", ".bin", "tsc"), "#!/bin/sh\n");
    const partial = await run();
    expect(partial.code).toBe(1);
    expect(partial.stderr).toContain(INSTALL);
    mkdirSync(join(dir, "node_modules", "react"), { recursive: true });
    writeFileSync(join(dir, "node_modules", "react", "package.json"), "{}\n");
    const installed = await run();
    expect(installed.code).toBe(0);
    expect(installed.stderr).toBe("");
    rmSync(join(dir, "node_modules"), { recursive: true, force: true });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
