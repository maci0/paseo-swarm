import { existsSync } from "node:fs";
import { join } from "node:path";

// Fresh-clone preflight, loaded by bunfig.toml's [test] preload before any
// test file (main process and each --parallel worker). On a clone that has
// not run `bun install` yet, test imports fail one by one with
// "Cannot find module 'react/jsx-runtime'" — a pile that reads as code
// defects. Name the missing step instead and stop: one message, exit 1.
// Silent when dependencies are installed (the gate's normal path), so it
// costs one stat per worker and no output.
const root = join(import.meta.dir, "..");
if (!existsSync(join(root, "node_modules", "react", "package.json"))) {
  console.error(
    "test: dependencies not installed (node_modules/react missing) — run: bun install --frozen-lockfile --ignore-scripts",
  );
  process.exit(1);
}
