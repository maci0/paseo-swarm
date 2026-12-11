// Bun test preload (bunfig.toml): name the missing install step before test
// files import their first package. Without this a fresh clone fails with
// "Cannot find module 'react/jsx-runtime'" (or `zod`) deep inside a test
// import, which reads as a code defect; `bun run check` already refuses
// loudly, but the documented single-file loop (`bun test tests/x.test.ts`)
// did not. Fail closed on the same sentinel check.sh uses.
import { existsSync } from "node:fs";
import { join } from "node:path";

if (!existsSync(join(import.meta.dir, "../node_modules/.bin/tsc"))) {
  console.error(
    "preflight: dependencies not installed (node_modules/.bin/tsc missing) — run: bun install --frozen-lockfile --ignore-scripts",
  );
  process.exit(1);
}
