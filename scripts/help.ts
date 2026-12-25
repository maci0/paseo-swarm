// `bun run help`: list the package scripts, then setup and gate notes.
process.env.LC_ALL = "C";
process.env.TZ = "UTC";
process.env.NODE_ENV = "test";
// Same rule as check.sh: 0 when unset, not digits, or past 2^53-1.
if (!process.env.SOURCE_DATE_EPOCH || !/^[0-9]+$/.test(process.env.SOURCE_DATE_EPOCH) || BigInt(process.env.SOURCE_DATE_EPOCH) > BigInt(Number.MAX_SAFE_INTEGER)) {
  process.env.SOURCE_DATE_EPOCH = "0";
}
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
let pinText = "";
try {
  pinText = readFileSync(join(root, ".tool-versions"), "utf8");
} catch {
  pinText = "";
}
// The version on the "bun" line, read as awk's `$1 == "bun"` does in check.sh.
const expectedBun = /^[ \t]*bun\b[ \t]+(\S+)/m.exec(pinText)?.[1];
if (!expectedBun || !/^[0-9.]+$/.test(expectedBun) || Bun.version !== expectedBun) {
  console.error(
    `help: running on bun ${Bun.version}, need ${expectedBun ?? "the version"} (.tool-versions)`,
  );
  process.exit(1);
}

let pkg: { scripts?: Record<string, string> };
try {
  pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { scripts?: Record<string, string> };
} catch {
  console.error("help: could not read package.json");
  process.exit(1);
}
const NOTES: Record<string, string> = {
  help: "list these scripts",
  "slice-art": "bash scripts/slice-art.sh <in.png> <out.png> <rows> <cols> <height>  (needs ImageMagick 7)",
  pack: "bash scripts/pack.sh [bun pm pack args]  (reproducible release tarball)",
};
for (const [name, command] of Object.entries(pkg.scripts ?? {})) console.log(`  ${name.padEnd(14)}${NOTES[name] ?? command}`);
console.log(`
Setup:      bun install --frozen-lockfile --ignore-scripts
Full gate:  bun run check  (what CI runs; without shellcheck, shell scripts are not checked)
One file:   bun test tests/replay.test.ts
One test:   bun test tests/replay.test.ts -t <pattern>

bun run works from any subdirectory; give paths from the repository root.
lint:lines, lint:yaml, lint:json and regen:art also work before bun install.`);
