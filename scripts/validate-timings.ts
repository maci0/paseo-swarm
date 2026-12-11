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
// and CI share one epoch either way. A digit string past the safe-integer
// range also defaults, matching scripts/embed-art.ts / scripts/lint-tree.ts.
if (!process.env.SOURCE_DATE_EPOCH || !/^[0-9]+$/.test(process.env.SOURCE_DATE_EPOCH) || BigInt(process.env.SOURCE_DATE_EPOCH) > BigInt(Number.MAX_SAFE_INTEGER)) {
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
// Same reading as scripts/preflight.ts (`/^[ \t]*bun\b[ \t]+(\S+)/m`, the
// awk `$1 == "bun"` shape): leading blanks and trailing tokens (a
// comment) on the bun line are ignored, and the word boundary keeps a
// longer tool name (`bunx 9.9.9`) from being read as the pin. The
// line-anchored `$` form refused pin files the gate accepted.
const expectedBun = /^[ \t]*bun\b[ \t]+(\S+)/m.exec(pinText)?.[1];
// Every refusal below names itself on stderr (stdout stays empty, so
// check.sh's shape-invalid drop still holds): a silent exit 1 reads as an
// unnamed verdict and the gate cannot say why the file was dropped.
const refuse = (why: string): never => {
  console.error(`validate-timings: refusal — ${why}; dropping (decides nothing)`);
  process.exit(1);
};
if (!expectedBun || !/^[0-9.]+$/.test(expectedBun)) {
  console.error(
    `validate-timings: could not read bun pin from .tool-versions ('${expectedBun ?? ""}') — refusing without a named pin`,
  );
  process.exit(1);
}
if (Bun.version !== expectedBun) {
  console.error(
    `validate-timings: bun ${Bun.version} running, pinned to bun ${expectedBun} (.tool-versions, packageManager, CI) — refusing on the ambient toolchain; install bun ${expectedBun} first`,
  );
  process.exit(1);
}

// A missing/unreadable/unparseable file is shape-invalid scheduler input like
// any other bad shape: exit 1 printing nothing on stdout (stderr names the
// refusal) instead of an uncaught stack trace. check.sh drops it whole on a
// non-zero exit either way; the clean refusal keeps that verdict readable
// instead of posing as a crash.
let rawText = "";
try {
  rawText = readFileSync(process.argv[2] ?? "", "utf8");
} catch {
  refuse(`cannot read/parse ${process.argv[2] ?? ""} as scheduler input`);
}
// Duplicate keys are not shape-valid scheduler input: JSON.parse keeps only
// the last value per key, so {"a":5,"a":0} and {"a":0,"a":5} would bless the
// same collapsed object the second spelling's writer never wrote — the
// first reaches the scheduler as a 0-ms entry the file never plainly
// stated, the second hides a refused 0 behind a later good value. The
// writer (bun --timings) never emits a duplicate, so refusing them costs
// nothing: scan the raw text for a repeated key at the same object level
// (top level and inside "files") before parsing collapses them away.
// Keys are compared after JSON string decoding, so "a" and "a" spelled
// with an escape still collide.
function hasDuplicateKeys(text: string): boolean {
  let i = 0;
  const skipWs = () => { while (i < text.length && (text[i] === " " || text[i] === "\t" || text[i] === "\n" || text[i] === "\r")) i++; };
  const readString = (): string | null => {
    if (text[i] !== '"') return null;
    i++;
    let out = "";
    while (i < text.length) {
      const c = text[i]!;
      if (c === '"') { i++; return out; }
      if (c === "\\") {
        const e = text[i + 1];
        if (e === undefined) return null;
        if (e === "u") {
          const hex = text.slice(i + 2, i + 6);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) return null;
          out += String.fromCharCode(parseInt(hex, 16));
          i += 6;
        } else {
          const map: Record<string, string> = { '"': '"', "\\": "\\", "/": "/", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };
          const rep = map[e];
          if (rep === undefined) return null;
          out += rep;
          i += 2;
        }
        continue;
      }
      out += c;
      i++;
    }
    return null;
  };
  const skipValue = (): boolean => {
    skipWs();
    const c = text[i];
    if (c === '"') return readString() !== null;
    if (c === "{" || c === "[") {
      const open = c;
      const close = open === "{" ? "}" : "]";
      i++;
      skipWs();
      if (text[i] === close) { i++; return true; }
      for (;;) {
        if (open === "{") {
          skipWs();
          if (readString() === null) return false;
          skipWs();
          if (text[i] !== ":") return false;
          i++;
        }
        if (!skipValue()) return false;
        skipWs();
        if (text[i] === ",") { i++; continue; }
        if (text[i] === close) { i++; return true; }
        return false;
      }
    }
    // Number / true / false / null: run to the next structural delimiter.
    // Direct compares, not an array literal + includes per char: the literal
    // was allocated per call and includes scanned it per char. No speed figure
    // is quoted for the choice: none was kept with host, harness, base or noise
    // floor, so the figure would decide nothing.
    const start = i;
    while (i < text.length) {
      const c = text[i]!;
      if (c === " " || c === "\t" || c === "\n" || c === "\r" || c === "," || c === "}" || c === "]") break;
      i++;
    }
    return i > start;
  };
  // Walk one object level at a time, tracking keys seen at that level.
  // Nested objects get their own level via skipValue recursion above only
  // for values, so duplicate detection runs on the two levels this
  // contract keeps (root and "files"): scan the root object, and when its
  // "files" value is an object, scan that object the same way.
  const scanObjectKeys = (collect: (k: string) => void): boolean => {
    skipWs();
    if (text[i] !== "{") return false;
    i++;
    skipWs();
    if (text[i] === "}") { i++; return true; }
    for (;;) {
      skipWs();
      const k = readString();
      if (k === null) return false;
      collect(k);
      skipWs();
      if (text[i] !== ":") return false;
      i++;
      if (!skipValue()) return false;
      skipWs();
      if (text[i] === ",") { i++; continue; }
      if (text[i] === "}") { i++; return true; }
      return false;
    }
  };
  const rootKeys = new Set<string>();
  // Position at the root object, then scan it while remembering where the
  // "files" value object starts, so its keys can be scanned at their level.
  skipWs();
  if (text[i] !== "{") return true; // not an object: shape lane below refuses
  return checkLevels();
  function checkLevels(): boolean {
    // Root level.
    i++; // consume {
    skipWs();
    if (text[i] === "}") { i++; return false; }
    let filesStart = -1;
    for (;;) {
      skipWs();
      const k = readString();
      if (k === null) return false;
      if (rootKeys.has(k)) return true;
      rootKeys.add(k);
      skipWs();
      if (text[i] !== ":") return false;
      i++;
      skipWs();
      const valueStart = i;
      if (k === "files" && text[i] === "{") filesStart = valueStart;
      if (!skipValue()) return false;
      skipWs();
      if (text[i] === ",") { i++; continue; }
      if (text[i] === "}") { i++; break; }
      return false;
    }
    if (filesStart < 0) return false;
    // Files level: re-scan from its opening brace.
    i = filesStart;
    const fileKeys = new Set<string>();
    let dup = false;
    scanObjectKeys((k) => { if (fileKeys.has(k)) dup = true; else fileKeys.add(k); });
    return dup;
  }
}
if (hasDuplicateKeys(rawText)) refuse("duplicate keys (JSON.parse keeps only the last value per key)");
let d: { version: unknown; files: Record<string, unknown> };
try {
  d = JSON.parse(rawText);
} catch {
  // refuse() exits, but TS does not narrow through it here (TS2454 on the
  // reads below): spell the never inline so `d` is assigned on every path
  // that reaches them, with the same refusal check.sh drops on.
  console.error(`validate-timings: refusal — cannot read/parse ${process.argv[2] ?? ""} as scheduler input; dropping (decides nothing)`);
  process.exit(1);
}
if (
  !d ||
  d.version !== 1 ||
  typeof d.files !== "object" ||
  d.files === null ||
  Array.isArray(d.files)
) {
  refuse("shape is not {version:1, files:object}");
}
const keys = Object.keys(d.files);
for (const k of keys) {
  // A key is one line of the stdout protocol check.sh reads (one key per
  // line): a key carrying a line break (or an empty key) fans out into
  // phantom keys there — "tests/a\n.test.ts" reads as two keys, either of
  // which check.sh then refuses as not on disk — so such a file is not
  // shape-valid scheduler input and drops whole, like any bad shape.
  if (k === "" || k.includes("\n") || k.includes("\r")) refuse(`key ${JSON.stringify(k)} is empty or carries a line break`);
  const v = d.files[k];
  if (!Number.isSafeInteger(v) || (v as number) <= 0 || Object.is(v, -0)) {
    refuse(`value for ${JSON.stringify(k)} is not a positive safe integer`);
  }
}
// Code-unit sort (never locale-aware): check.sh consumes the key list
// for its stale-key lane, and a JSON object's insertion order is the
// previous writer's, not a contract — sorted keys make this validator's
// output a pure function of the key set on any host. Emit the whole
// stdout in ONE write at the end: check.sh accepts on the first line
// ("OK") alone plus exit 0, so two writes let a stream truncated after
// the sentinel (or mid-key-list) pass as a shorter key set — a partial
// key then reads as a stale phantom (or a vanished key as never stale)
// while the verdict claims the shape was validated whole. One buffered
// write carries the sentinel and every key or none.
const sortedKeys = keys.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).join("\n");
process.stdout.write(`OK\n${sortedKeys}\n`);
