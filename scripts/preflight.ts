// Bun test preload (bunfig.toml): name the missing install step before test
// files import their first package. Without this a fresh clone fails with
// "Cannot find module 'react/jsx-runtime'" (or `zod`) deep inside a test
// import, which reads as a code defect; `bun run check` already refuses
// loudly, but the documented single-file loop (`bun test tests/x.test.ts`)
// did not. Fail closed on the same sentinels check.sh/typecheck.sh use:
// the tsc bin first (the gate's own guard, so the wording matches), then
// react (the first package a test import resolves). One file, loaded once
// per worker: the former tests/preload.ts checked the same install state
// a second time per worker for a partial-install state one `bun install`
// never leaves behind without also missing the tsc sentinel.
import { existsSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
if (!existsSync(join(root, "node_modules/.bin/tsc"))) {
  console.error(
    "preflight: dependencies not installed (node_modules/.bin/tsc missing) — run: bun install --frozen-lockfile --ignore-scripts",
  );
  process.exit(1);
}
if (!existsSync(join(root, "node_modules", "react", "package.json"))) {
  console.error(
    "preflight: dependencies not installed (node_modules/react missing) — run: bun install --frozen-lockfile --ignore-scripts",
  );
  process.exit(1);
}
