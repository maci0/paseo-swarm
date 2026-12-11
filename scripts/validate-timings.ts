// Scheduler-input validator for a previous run's .gate/timings.json
// (scripts/check.sh): print "OK" then one key per line when the file reads
// as {"version":1,"files":{...positive ints...}}, else exit 1 printing
// nothing. Decides reuse-vs-drop only — never a gate verdict (the verdict
// requires this run to rewrite every entry; see check.sh). Extracted from
// check.sh's inline `bun -e` so that line stays under the 400-byte cap
// without a continuation bun cannot parse (a backslash-newline inside
// single quotes reaches bun literally).
// Pin locale/timezone/SDE like every other entry point (preflight.ts,
// lint-tree.ts, embed-art.ts): this runs under the gate's export today,
// but a standalone invocation inherits the ambient env, so the triple
// keeps local and CI verdicts on one environment if that ever changes.
process.env.LC_ALL = "C";
process.env.TZ = "UTC";
process.env.NODE_ENV = "test";
// Honor a caller's SOURCE_DATE_EPOCH (reproducible-builds.org: the caller
// owns the epoch); default 0 when unset or not a plain integer, so local
// and CI share one epoch either way.
if (!process.env.SOURCE_DATE_EPOCH || !/^[0-9]+$/.test(process.env.SOURCE_DATE_EPOCH)) {
  process.env.SOURCE_DATE_EPOCH = "0";
}
import { readFileSync } from "node:fs";

// Same bun pin as scripts/lint-tree.ts / scripts/preflight.ts (read from
// .tool-versions, fail closed): a standalone run on an ambient Bun must
// not bless scheduler input the gate would refuse. Exit 1 naming the pin
// (stdout stays empty, so check.sh's shape-invalid drop still holds).
let pinText = "";
try {
  pinText = readFileSync(".tool-versions", "utf8");
} catch {
  pinText = "";
}
const expectedBun = /^bun[ \t]+(\S+)[ \t]*$/m.exec(pinText)?.[1];
if (!expectedBun || !/^[0-9.]+$/.test(expectedBun) || Bun.version !== expectedBun) {
  console.error(
    `validate-timings: bun ${Bun.version} running, pinned to bun ${expectedBun ?? ""} (.tool-versions, packageManager, CI) — refusing on the ambient toolchain; install bun ${expectedBun ?? ""} first`,
  );
  process.exit(1);
}

// A missing/unreadable/unparseable file is shape-invalid scheduler input like
// any other bad shape: exit 1 printing nothing on stdout (stderr names the
// refusal) instead of an uncaught stack trace. check.sh drops it whole on a
// non-zero exit either way; the clean refusal keeps that verdict readable
// instead of posing as a crash.
let d: { version: unknown; files: Record<string, unknown> };
try {
  d = JSON.parse(readFileSync(process.argv[2] ?? "", "utf8"));
} catch {
  console.error(`validate-timings: cannot read/parse ${process.argv[2] ?? ""} as scheduler input — dropping (decides nothing)`);
  process.exit(1);
}
if (
  !d ||
  d.version !== 1 ||
  typeof d.files !== "object" ||
  d.files === null ||
  Array.isArray(d.files)
) {
  process.exit(1);
}
const keys = Object.keys(d.files);
for (const k of keys) {
  // A key is one line of the stdout protocol check.sh reads (one key per
  // line): a key carrying a line break (or an empty key) fans out into
  // phantom keys there — "tests/a\n.test.ts" reads as two keys, either of
  // which check.sh then refuses as not on disk — so such a file is not
  // shape-valid scheduler input and drops whole, like any bad shape.
  if (k === "" || k.includes("\n") || k.includes("\r")) process.exit(1);
  const v = d.files[k];
  if (!Number.isSafeInteger(v) || (v as number) <= 0 || Object.is(v, -0)) {
    process.exit(1);
  }
}
console.log("OK");
// Code-unit sort (never locale-aware): check.sh consumes the key list
// for its stale-key lane, and a JSON object's insertion order is the
// previous writer's, not a contract — sorted keys make this validator's
// output a pure function of the key set on any host.
console.log(keys.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).join("\n"));
