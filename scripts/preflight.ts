// Bun test preload (bunfig.toml): name the missing install step before test
// files import their first package. Without this a fresh clone fails with
// "Cannot find module 'react/jsx-runtime'" (or `zod`) deep inside a test
// import, which reads as a code defect; `bun run check` already refuses
// loudly, but the documented single-file loop (`bun test tests/x.test.ts`)
// did not. Fail closed on the same sentinels check.sh/typecheck.sh use:
// the tsc bin first (the gate's own guard, so the wording matches), then
// react (the first package a test import resolves). Loaded once per
// process: checking the same install state again per worker would catch
// a partial-install state one `bun install` never leaves behind without
// also missing the tsc sentinel.
// The gate (check.sh) also refuses a Bun other than the pinned one, but the
// documented fast loops (`bun test <file>`, `bun run test*`) did not: they
// passed on an ambient Bun and only failed after push at `bun run check`.
// Refuse here too, reading the pin from .tool-versions (fail closed when it
// cannot be read, as check.sh does) — Bun.version is the running binary, so
// no PATH shim or second `bun --version` spawn can disagree with it.
// Pin locale/timezone/SDE like check.sh/typecheck.sh/CI below too: the gate
// exports LC_ALL=C TZ=UTC SOURCE_DATE_EPOCH=0, but the fast loops inherit
// the ambient env, so fmtTime's Intl output (and any codegen reading TZ)
// can render a different hour locally than the gate/CI verdict — a test
// that passes outside UTC here and fails in CI (or the reverse). Setting
// process.env here, before any test file loads, makes the test loops
// share the gate's environment; Bun picks up a TZ assignment in-process.
process.env.LC_ALL = "C";
process.env.TZ = "UTC";
// Honor a caller's SOURCE_DATE_EPOCH (reproducible-builds.org: the caller
// owns the epoch); default 0 when unset or not a plain integer, so local
// and CI share one epoch either way.
if (!process.env.SOURCE_DATE_EPOCH || !/^[0-9]+$/.test(process.env.SOURCE_DATE_EPOCH)) {
  process.env.SOURCE_DATE_EPOCH = "0";
}
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
let pinText = "";
try {
  pinText = readFileSync(join(root, ".tool-versions"), "utf8");
} catch {
  pinText = "";
}
const pinMatch = /^bun[ \t]+(\S+)[ \t]*$/m.exec(pinText);
const expectedBun = pinMatch?.[1];
if (!expectedBun || !/^[0-9.]+$/.test(expectedBun)) {
  console.error(
    `preflight: could not read bun pin from .tool-versions ('${expectedBun ?? ""}') — refusing to test without a named pin (see scripts/check.sh)`,
  );
  process.exit(1);
}
if (Bun.version !== expectedBun) {
  console.error(
    `preflight: bun ${Bun.version} running, tests are pinned to bun ${expectedBun} (.tool-versions, packageManager, CI) — refusing to test on the ambient toolchain; install bun ${expectedBun} first`,
  );
  process.exit(1);
}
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
