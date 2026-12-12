// `bun run help`: list the package scripts and the setup/gate contract.
// Extracted from package.json's inline `bun -e "..."` (a 3k-char one-liner
// that no linter, typechecker, or pin guard could reach: it ran on an
// ambient Bun with no .tool-versions check and no LC_ALL/TZ/SDE pin, so
// the one command a fresh clone reads first was the one command the
// toolchain pin never gated). Same pins as scripts/preflight.ts /
// scripts/lint-tree.ts: in-process locale/timezone/SDE/NODE_ENV, and the
// Bun pin read from .tool-versions fail-closed, so help refuses on an
// ambient toolchain exactly like every other entry point instead of
// cheerfully documenting a gate that toolchain cannot run.
process.env.LC_ALL = "C";
process.env.TZ = "UTC";
process.env.NODE_ENV = "test";
// Honor a caller's SOURCE_DATE_EPOCH (reproducible-builds.org: the caller
// owns the epoch); default 0 when unset or not a plain integer, so local
// and CI share one epoch either way. A digit string past the safe-integer
// range also defaults, matching scripts/embed-art.ts / scripts/lint-tree.ts.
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
// Same reading as scripts/preflight.ts (`/^[ \t]*bun\b[ \t]+(\S+)/m`, the
// awk `$1 == "bun"` shape): leading blanks and trailing tokens (a
// comment) on the bun line are ignored, and the word boundary keeps a
// longer tool name (`bunx 9.9.9`) from being read as the pin.
const expectedBun = /^[ \t]*bun\b[ \t]+(\S+)/m.exec(pinText)?.[1];
if (!expectedBun || !/^[0-9.]+$/.test(expectedBun) || Bun.version !== expectedBun) {
  console.error(
    `help: bun ${Bun.version} running, pinned to bun ${expectedBun ?? ""} (.tool-versions, packageManager, CI) — refusing on the ambient toolchain; install bun ${expectedBun ?? ""} first`,
  );
  process.exit(1);
}

let pkg: { scripts?: Record<string, string> };
try {
  pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { scripts?: Record<string, string> };
} catch {
  console.error("help: could not read package.json beside this script — refusing to list scripts from a foreign tree");
  process.exit(1);
}
const scripts = pkg.scripts ?? {};
for (const [k, v] of Object.entries(scripts)) {
  console.log(
    "  " +
      k.padEnd(14) +
      (k === "help"
        ? "list these scripts (this command)"
        : k === "slice-art"
          ? "bash scripts/slice-art.sh <in.png> <out.png> <rows> <cols> <height>  (needs ImageMagick magick; optional, art only)"
          : k === "pack"
            ? "bash scripts/pack.sh [bun pm pack args]  (reproducible tarball: pinned env/umask, refuses non-0644 shipped files)"
            : v),
  );
}
console.log("");
console.log(
  "Setup: bun install --frozen-lockfile --ignore-scripts   Full gate (CI parity): bun run check (shellcheck step runs only where shellcheck is installed; CI always runs it — bun run lint:shell reproduces that step)",
);
console.log("One file: bun test tests/replay.test.ts   One test: bun test tests/replay.test.ts -t <pattern>");
console.log(
  "From a subdirectory use bun run <script> with the root-relative spelling (runs at the package root, args forward verbatim), e.g. bun run test tests/replay.test.ts; bun run test ../tests/replay.test.ts matches no files there, and bare bun test tests/... resolves under the current directory and matches none.",
);
console.log(
  "Fresh clone before bun install: bun test / bun run test* / bun run typecheck / bun run check refuse naming the install command above; bun run lint:lines, lint:yaml, lint:json and regen:art need no node_modules and run as-is.",
);
console.log(
  "Gate details: bun run check must run from the repository root (direct bash scripts/check.sh elsewhere refuses naming the root); without shellcheck it prints SKIPPED for shell scripts and still exits 0 — green here is not shell-checked (CI always runs it). bun run slice-art with no args prints usage on stderr and exits 2; --help exits 0.",
);
