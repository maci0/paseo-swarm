// JSON validity entry point (`bun run lint:json`, also run by the gate in
// scripts/check.sh): parse every .json file in the tree with JSON.parse
// and refuse on any trouble, naming each file — unparseable syntax, a
// duplicate object key (JSON.parse silently last-wins, so a repeated
// "scripts" or "version" key would hide the first value from every
// consumer), an empty file, an unreadable file, or a dangling
// JSON-named symlink (a link to nothing decides nothing and must not
// pass as if checked). Discovery and refusal follow scripts/lint-tree.ts.
// Ceiling: JSON.parse plus the duplicate scan below are syntax checkers,
// not schema checkers — unknown keys and wrong value types pass here for
// their consumers to refuse; this only stops JSON that cannot parse
// (today paseo-plugin.json, which nothing else in the gate parses:
// tsc's include names no .json and resolveJsonModule is off, and
// regen:art reads only assets/art/sheets.json) or that parses to a
// different value than written from merging green and failing only at
// `paseo plugin install`.
import { lintTree } from "./lint-tree";

// First duplicate object key in already-valid JSON, or null. Only called
// after JSON.parse succeeds, so the scanner may assume well-formed input
// (balanced braces, string keys, colons/commas in place) and stays a plain
// forward scan: string contents are consumed whole (escapes decoded, so
// "\u0061" collides with "a" exactly as JSON.parse would last-win it) and
// literals/numbers are skipped to their delimiter. Sibling objects keep
// independent key sets; only a repeat within one object is a duplicate.
function firstDuplicateKey(text: string): string | null {
  let i = 0;
  const n = text.length;
  const skipWs = (): void => {
    while (i < n && (text[i] === " " || text[i] === "\t" || text[i] === "\n" || text[i] === "\r")) i++;
  };
  const parseString = (): string => {
    let out = "";
    i++; // opening quote
    while (i < n) {
      const c = text[i]!;
      if (c === '"') {
        i++;
        return out;
      }
      if (c !== "\\") {
        out += c;
        i++;
        continue;
      }
      const e = text[i + 1]!;
      if (e !== "u") {
        const map: Record<string, string> = { '"': '"', "\\": "\\", "/": "/", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };
        out += map[e] ?? e;
        i += 2;
        continue;
      }
      let cp = parseInt(text.slice(i + 2, i + 6), 16);
      i += 6;
      if (cp >= 0xd800 && cp <= 0xdbff && text.slice(i, i + 2) === "\\u") {
        const lo = parseInt(text.slice(i + 2, i + 6), 16);
        if (lo >= 0xdc00 && lo <= 0xdfff) {
          cp = 0x10000 + ((cp - 0xd800) << 10) + (lo - 0xdc00);
          i += 6;
        }
      }
      out += String.fromCodePoint(cp);
    }
    return out;
  };
  const parseValue = (): string | null => {
    skipWs();
    const c = text[i];
    if (c === "{") {
      const seen = new Set<string>();
      let dup: string | null = null;
      i++;
      skipWs();
      if (text[i] === "}") {
        i++;
        return null;
      }
      for (;;) {
        skipWs();
        const key = parseString();
        if (seen.has(key) && dup === null) dup = key;
        seen.add(key);
        skipWs();
        if (text[i] === ":") i++;
        const inner = parseValue();
        if (dup === null) dup = inner;
        skipWs();
        if (text[i] === ",") {
          i++;
          continue;
        }
        if (text[i] === "}") i++;
        return dup;
      }
    }
    if (c === "[") {
      i++;
      skipWs();
      if (text[i] === "]") {
        i++;
        return null;
      }
      for (;;) {
        const inner = parseValue();
        if (inner !== null) return inner;
        skipWs();
        if (text[i] === ",") {
          i++;
          continue;
        }
        if (text[i] === "]") i++;
        return null;
      }
    }
    if (c === '"') {
      parseString();
      return null;
    }
    while (i < n && !",}] \t\n\r".includes(text[i]!)) i++;
    return null;
  };
  return parseValue();
}

lintTree({
  label: "lint:json",
  kind: "JSON",
  noneHint: "(this tree's package.json is one)",
  isTarget: (name) => name.endsWith(".json"),
  parse: (text) => {
    JSON.parse(text);
    const dup = firstDuplicateKey(text);
    return dup === null ? null : `duplicate object key ${JSON.stringify(dup)}`;
  },
});
