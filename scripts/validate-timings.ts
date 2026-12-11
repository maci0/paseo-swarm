// Scheduler-input validator for a previous run's .gate/timings.json
// (scripts/check.sh): print "OK" then one key per line when the file reads
// as {"version":1,"files":{...positive ints...}}, else exit 1 printing
// nothing. Decides reuse-vs-drop only — never a gate verdict (the verdict
// requires this run to rewrite every entry; see check.sh). Extracted from
// check.sh's inline `bun -e` so that line stays under the 400-byte cap
// without a continuation bun cannot parse (a backslash-newline inside
// single quotes reaches bun literally).
import { readFileSync } from "node:fs";

const d = JSON.parse(readFileSync(process.argv[2] ?? "", "utf8"));
if (
  !d ||
  d.version !== 1 ||
  typeof d.files !== "object" ||
  d.files === null ||
  Array.isArray(d.files)
) {
  process.exit(1);
}
for (const v of Object.values(d.files)) {
  if (!Number.isSafeInteger(v) || (v as number) <= 0 || Object.is(v, -0)) {
    process.exit(1);
  }
}
console.log("OK");
console.log(Object.keys(d.files).join("\n"));
