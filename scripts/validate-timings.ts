// Checks a previous run's timings.json before check.sh passes it to bun's scheduler. Valid
// ({"version":1,"files":{<path>: <positive integer>}}): prints "OK", then one key per line.
// Otherwise prints nothing on stdout, a reason on stderr, and exits 1. This decides only
// whether the file is reused, never the gate's verdict.
process.env.LC_ALL = "C";
process.env.TZ = "UTC";
process.env.NODE_ENV = "test";
// Same rule as check.sh: 0 when unset, not digits, or past 2^53-1.
if (!process.env.SOURCE_DATE_EPOCH || !/^[0-9]+$/.test(process.env.SOURCE_DATE_EPOCH) || BigInt(process.env.SOURCE_DATE_EPOCH) > BigInt(Number.MAX_SAFE_INTEGER)) {
  process.env.SOURCE_DATE_EPOCH = "0";
}
import { readFileSync } from "node:fs";

let pinText = "";
try {
  pinText = readFileSync(".tool-versions", "utf8");
} catch {
  pinText = "";
}
// The version on the "bun" line, read as awk's `$1 == "bun"` does in check.sh.
const expectedBun = /^[ \t]*bun\b[ \t]+(\S+)/m.exec(pinText)?.[1];
const refuse = (why: string): never => {
  console.error(`validate-timings: ${why}`);
  process.exit(1);
};
if (!expectedBun || !/^[0-9.]+$/.test(expectedBun)) {
  console.error(
    `validate-timings: no bun version in .tool-versions (read '${expectedBun ?? ""}')`,
  );
  process.exit(1);
}
if (Bun.version !== expectedBun) {
  console.error(
    `validate-timings: running on bun ${Bun.version}, need ${expectedBun} (.tool-versions)`,
  );
  process.exit(1);
}

let rawText = "";
try {
  rawText = readFileSync(process.argv[2] ?? "", "utf8");
} catch {
  refuse(`cannot read/parse ${process.argv[2] ?? ""}`);
}
/**
 * Whether the root object or its "files" object repeats a key; JSON.parse would silently keep
 * the last. Keys compare decoded. False for malformed text, which is refused later.
 */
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
    // Number, true, false or null: run to the next delimiter.
    const start = i;
    while (i < text.length) {
      const c = text[i]!;
      if (c === " " || c === "\t" || c === "\n" || c === "\r" || c === "," || c === "}" || c === "]") break;
      i++;
    }
    return i > start;
  };
  // Reports each key of the object at `i`; false when it is malformed.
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
  skipWs();
  if (text[i] !== "{") return false; // refused by the shape check below
  return checkLevels();
  function checkLevels(): boolean {
    i++;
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
    i = filesStart;
    const fileKeys = new Set<string>();
    let dup = false;
    scanObjectKeys((k) => { if (fileKeys.has(k)) dup = true; else fileKeys.add(k); });
    return dup;
  }
}
if (hasDuplicateKeys(rawText)) refuse("duplicate keys");
const d = ((): { version: unknown; files: Record<string, unknown> } => {
  try {
    return JSON.parse(rawText) as { version: unknown; files: Record<string, unknown> };
  } catch {
    return refuse(`cannot read/parse ${process.argv[2] ?? ""}`);
  }
})();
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
  // A line break would split the key in the output.
  if (k === "" || k.includes("\n") || k.includes("\r")) refuse(`key ${JSON.stringify(k)} is empty or carries a line break`);
  const v = d.files[k];
  if (!Number.isSafeInteger(v) || (v as number) <= 0 || Object.is(v, -0)) {
    refuse(`value for ${JSON.stringify(k)} is not a positive safe integer`);
  }
}
// One write, so a cut-off stream cannot pass as a shorter list after "OK".
const sortedKeys = keys.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).join("\n");
process.stdout.write(`OK\n${sortedKeys}\n`);
