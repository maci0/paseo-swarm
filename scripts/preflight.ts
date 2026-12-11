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
// Pin locale/timezone/SDE/NODE_ENV like check.sh/typecheck.sh/CI: the gate
// exports LC_ALL=C TZ=UTC NODE_ENV=test SOURCE_DATE_EPOCH=0, but the fast
// loops inherit the ambient env. An ambient TZ renders a different hour
// locally than the gate/CI verdict (fmtTime's Intl output, any codegen
// reading TZ) — a test that passes outside UTC here and fails in CI (or
// the reverse). NODE_ENV picks react/react-query's dev/production build
// at import: proved on the pinned Bun, `NODE_ENV=production bun -e
// 'require("react").act'` is undefined while development/test expose it
// (production drops React's dev-only `act`), so an ambient production
// value silently gated the fast loops and the gate's client tests
// against a different library build than CI while check.sh printed
// `mode=bun-<ver>-dev` beside them, and a later failure reads as a code
// defect in CI that local never reproduced. Setting process.env here,
// before any test file loads, makes the fast loops share the gate's
// environment; Bun picks up a TZ assignment in-process. The NODE_ENV
// assignment runs after the runtime has read the ambient value once,
// but the libraries read it at their own import, which this preload
// precedes — verified on the pinned Bun (probe in tests/preload.test.ts).
// Pin it to the same value check.sh exports (test, the value `bun test`
// itself assigns when unset).
process.env.LC_ALL = "C";
process.env.TZ = "UTC";
process.env.NODE_ENV = "test";
// Honor a caller's SOURCE_DATE_EPOCH (reproducible-builds.org: the caller
// owns the epoch); default 0 when unset or not a plain integer, so local
// and CI share one epoch either way. A digit string past the safe-integer
// range (e.g. 99999999999999999999) also defaults, matching
// scripts/embed-art.ts / scripts/lint-tree.ts:
// exported verbatim it would be parsed by downstream tools into int64/double
// with clamp/wrap/rounding divergence (9007199254740993 reads back as ...992),
// while BigInt keeps the comparison exact and the honored string itself untouched.
if (!process.env.SOURCE_DATE_EPOCH || !/^[0-9]+$/.test(process.env.SOURCE_DATE_EPOCH) || BigInt(process.env.SOURCE_DATE_EPOCH) > BigInt(Number.MAX_SAFE_INTEGER)) {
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
// Same reading as check.sh/typecheck.sh's `awk '$1 == "bun" { print $2; exit }'`,
// so the fast loops and the gate refuse on exactly the same pin files: leading
// blanks and trailing tokens (a comment) on the bun line are ignored there,
// and a line-initial anchored match here refused files the gate accepted.
// The word boundary after `bun` keeps a longer tool name (`bunx 9.9.9` ahead
// of the real `bun` line) from being read as the pin — awk's `$1 == "bun"`
// rejects it the same way.
const pinMatch = /^[ \t]*bun\b[ \t]+(\S+)/m.exec(pinText);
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
