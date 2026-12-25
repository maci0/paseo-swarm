// Test preload (bunfig.toml). Gives a plain `bun test <file>` the gate's environment, and
// refuses an unpinned bun or a clone without `bun install`, which would otherwise fail deep
// inside a test import. Runs before any test file, so React picks its build from this
// NODE_ENV and dates use this TZ.
process.env.LC_ALL = "C";
process.env.TZ = "UTC";
process.env.NODE_ENV = "test";
// Same rule as check.sh: 0 when unset, not digits, or past 2^53-1.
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
// The version on the "bun" line, read as awk's `$1 == "bun"` does in check.sh.
const pinMatch = /^[ \t]*bun\b[ \t]+(\S+)/m.exec(pinText);
const expectedBun = pinMatch?.[1];
if (!expectedBun || !/^[0-9.]+$/.test(expectedBun)) {
  console.error(
    `preflight: no bun version in .tool-versions (read '${expectedBun ?? ""}')`,
  );
  process.exit(1);
}
if (Bun.version !== expectedBun) {
  console.error(
    `preflight: running on bun ${Bun.version}, need ${expectedBun} (.tool-versions)`,
  );
  process.exit(1);
}
// Both, because an interrupted install can leave one of them out.
if (!["node_modules/.bin/tsc", "node_modules/react/package.json"].every((f) => existsSync(join(root, f)))) {
  console.error("preflight: dependencies not installed; run: bun install --frozen-lockfile --ignore-scripts");
  process.exit(1);
}
