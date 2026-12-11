import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// client/, shared/ and the client entry run in the Paseo phone apps' JavaScript engine. In the Paseo 0.20.2 Android
// app, Array.prototype.toSorted is missing ("undefined is not a function" on the device);
// toReversed and toSpliced come from the same ES2023 proposal and are kept out with it.
// findLast/findLastIndex and with are also ES2023 array methods, missing from that engine for
// the same reason; they are gated with the rest. at() (ES2022) already runs on the phone (the
// Members screen check on the device passed with it in use), so it stays allowed.
//
// The gate scans whole-file text, not one line at a time, with comments and string/template
// text blanked, and matches every member-access spelling: `.name`, `?.name`, a bare reference
// (`const f = a.toSorted`), and bracket access (`a["toSorted"]`). A call-only, same-line
// pattern passed all but the plain `a.method(` spelling.
const MISSING_ON_PHONE = ["toSorted", "toReversed", "toSpliced", "findLast", "findLastIndex", "with"];
const MEMBER_RE = new RegExp(`(?:\\?\\.\\s*|\\.\\s*)(${MISSING_ON_PHONE.join("|")})\\b`, "g");
const BRACKET_RE = new RegExp(`\\[\\s*["'](${MISSING_ON_PHONE.join("|")})["']\\s*\\]`, "g");

/** Blanks comments and string/template text (newlines kept), leaving code, including ${} holes. */
function codeOnly(src: string): string {
  let out = "";
  let i = 0;
  let mode = "code";
  let tplDepth = 0;
  while (i < src.length) {
    const c = src[i] ?? "";
    const d = src[i + 1] ?? "";
    if (mode === "code") {
      if (c === "/" && d === "/") { out += "  "; i += 2; mode = "line"; continue; }
      if (c === "/" && d === "*") { out += "  "; i += 2; mode = "block"; continue; }
      if (c === '"' || c === "'") { out += c; i++; mode = c; continue; }
      if (c === "`") { out += "`"; i++; mode = "tpl"; continue; }
      out += c; i++; continue;
    }
    if (mode === "line") { out += c === "\n" ? "\n" : " "; if (c === "\n") mode = "code"; i++; continue; }
    if (mode === "block") {
      if (c === "*" && d === "/") { out += "  "; i += 2; mode = "code"; continue; }
      out += c === "\n" ? "\n" : " "; i++; continue;
    }
    if (mode === '"' || mode === "'") {
      const q = mode;
      if (c === "\\") { out += "  "; i += 2; continue; }
      if (c === q) { out += q; mode = "code"; i++; continue; }
      out += c === "\n" ? "\n" : " "; i++; continue;
    }
    if (mode === "tpl") {
      if (c === "\\") { out += "  "; i += 2; continue; }
      if (c === "$" && d === "{") { out += "${"; i += 2; mode = "tplExpr"; tplDepth = 1; continue; }
      if (c === "`") { out += "`"; mode = "code"; i++; continue; }
      out += c === "\n" ? "\n" : " "; i++; continue;
    }
    out += c; i++;
    if (c === "{") tplDepth++;
    else if (c === "}") { tplDepth--; if (tplDepth === 0) mode = "tpl"; }
  }
  return out;
}

function phoneMissingHits(src: string): string[] {
  const clean = codeOnly(src);
  const hits: string[] = [];
  // Line starts, computed once per text: lineOf per hit used to slice+split the whole
  // file prefix, so cost grew with hits x file size. Binary search keeps it O(log lines).
  const lineStarts = (text: string) => {
    const starts = [0];
    for (let i = 0; i < text.length; i++) if (text[i] === "\n") starts.push(i + 1);
    return starts;
  };
  const lineOf = (starts: number[], idx: number) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if ((starts[mid] ?? 0) <= idx) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
  const cleanStarts = lineStarts(clean);
  for (const m of clean.matchAll(MEMBER_RE)) hits.push(`${lineOf(cleanStarts, m.index)}:${m[1]}`);
  // Bracket access on the raw text: a string literal that merely quotes the spelling is the
  // one false positive left; no such literal exists on the phone today.
  const srcStarts = lineStarts(src);
  for (const m of src.matchAll(BRACKET_RE)) hits.push(`${lineOf(srcStarts, m.index)}:${m[1]}`);
  return hits;
}

test("code that runs on phones avoids array methods the Android app lacks", () => {
  const root = join(import.meta.dir, "..");
  const files = [
    ...["client", "shared"].flatMap((dir) =>
      readdirSync(join(root, dir))
        .filter((f) => /\.tsx?$/.test(f))
        .map((f) => `${dir}/${f}`),
    ),
    "index.client.tsx",
  ];
  const hits = files.flatMap((f) =>
    phoneMissingHits(readFileSync(join(root, f), "utf8")).map((h) => `${f}:${h}`),
  );
  expect(hits).toEqual([]);
});

test("the phone gate catches bracket, reference and split-line spellings, not comments or strings", () => {
  const spellings = [
    "a.toSorted(c)",
    "a?.toReversed()",
    'a["toSpliced"](0, 1)',
    "const f = a.findLast;",
    "a.\nwith(0, 1)",
    "a.findLastIndex(p)",
  ];
  for (const s of spellings) expect(phoneMissingHits(s).length).toBeGreaterThan(0);
  const innocuous = ["// a.toSorted(c)", 'const s = ".findLast("', "a.at(-1)", "obj.toSortedness()", "mywith("];
  for (const s of innocuous) expect(phoneMissingHits(s)).toEqual([]);
});
