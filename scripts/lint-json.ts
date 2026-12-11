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
// forward scan: keys are consumed whole (escapes decoded, so "\u0061"
// collides with "a" exactly as JSON.parse would last-win it), value strings
// are skipped without decoding (their contents decide nothing here), and
// literals/numbers are skipped to their delimiter. Sibling objects keep
// independent key sets; only a repeat within one object is a duplicate, and
// the scan stops at the first one found. The walk is iterative (explicit
// frame stack) because JSON.parse accepts nesting far past the call stack:
// a recursive scan refused valid 50k-deep input with "Maximum call stack
// size exceeded" (depth is a plain counter here, bounded only by input size).
const ESCAPE_MAP: Record<string, string> = { '"': '"', "\\": "\\", "/": "/", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };
/** Four hex digits at `off` as a code unit, or -1 on a non-hex digit (valid JSON: never fires; replaces slice+parseInt per escape). */
function hex4(text: string, off: number): number {
  let v = 0;
  for (let k = 0; k < 4; k++) {
    const c = text.charCodeAt(off + k);
    const d = c >= 48 && c <= 57 ? c - 48 : c >= 65 && c <= 70 ? c - 55 : c >= 97 && c <= 102 ? c - 87 : -1;
    if (d < 0) return -1;
    v = (v << 4) | d;
  }
  return v;
}
function firstDuplicateKey(text: string): string | null {
  let i = 0;
  const n = text.length;
  // Char-code tests, not one-char string slices: skipWs runs at every
  // token of every file the gate lints, and `text[i] === " "` allocated a
  // fresh 1-unit string per unit scanned (the literal-run loop below
  // already takes this form). No speed-up figure is claimed for the
  // char-code form (none was recorded beside an interleaved base). Same
  // four JSON whitespace units (32/9/10/13), same stop set.
  const skipWs = (): void => {
    while (i < n) {
      const u = text.charCodeAt(i);
      if (u === 32 || u === 9 || u === 10 || u === 13) i++;
      else break;
    }
  };
  const skipString = (): void => {
    i++; // opening quote
    while (i < n) {
      const u = text.charCodeAt(i);
      if (u === 34) {
        i++;
        return;
      }
      // Skip the escaped char too, so \" never ends the string; \uXXXX
      // needs no special case (valid hex digits are ordinary chars here).
      i += u === 92 ? 2 : 1;
    }
  };
  const parseString = (): string => {
    let out: string | null = null;
    let chunkStart = i + 1;
    i++; // opening quote
    while (i < n) {
      const u = text.charCodeAt(i);
      if (u === 34) {
        const tail = text.slice(chunkStart, i);
        i++;
        return out === null ? tail : out + tail;
      }
      if (u !== 92) {
        i++;
        continue;
      }
      // Append the plain chunk before this escape (first escape keeps the
      // decoded prefix; later escapes must keep the raw chunk since the
      // previous escape too — dropping it decoded "a\nb\tc" as "a\n\tc",
      // missing a duplicate JSON.parse last-wins and colliding distinct
      // keys) instead of one char-at-a-time concatenation per key character.
      out = (out === null ? "" : out) + text.slice(chunkStart, i);
      const e = text.charCodeAt(i + 1);
      if (e !== 117) {
        out += ESCAPE_MAP[String.fromCharCode(e)] ?? String.fromCharCode(e);
        i += 2;
        chunkStart = i;
        continue;
      }
      let cp = hex4(text, i + 2);
      i += 6;
      if (cp >= 0xd800 && cp <= 0xdbff && text.charCodeAt(i) === 92 && text.charCodeAt(i + 1) === 117) {
        const lo = hex4(text, i + 2);
        if (lo >= 0xdc00 && lo <= 0xdfff) {
          cp = 0x10000 + ((cp - 0xd800) << 10) + (lo - 0xdc00);
          i += 6;
        }
      }
      out += String.fromCodePoint(cp);
      chunkStart = i;
    }
    return out === null ? text.slice(chunkStart, i) : out + text.slice(chunkStart, i);
  };
  // Iterative walk: one frame per open container (null set = array). The
  // frame stack replaces the call stack, so depth is bounded by the input,
  // not the stack; walk order and the first-duplicate verdict are unchanged.
  const stack: (Set<string> | null)[] = [];
  // After a value completes, consume separators/closers up the stack:
  // "value" when the next member/element should be parsed (a duplicate key
  // short-circuits into `dup`), "done" when the top-level value completed.
  let dup: string | null = null;
  const afterValue = (): "value" | "done" => {
    for (;;) {
      if (stack.length === 0) return "done";
      const top = stack[stack.length - 1];
      skipWs();
      const c = text.charCodeAt(i);
      if (top) {
        if (c === 44) {
          i++;
          skipWs();
          const key = parseString();
          // First duplicate wins and ends the scan: nothing past it can
          // change the verdict, so no sibling value is scanned for nothing.
          if (top.has(key)) {
            dup = key;
            return "done";
          }
          top.add(key);
          skipWs();
          if (text.charCodeAt(i) === 58) i++;
          return "value";
        }
        i++; // "}" closes this object (valid JSON: the only other case)
        stack.pop();
        continue;
      }
      if (c === 44) {
        i++;
        return "value";
      }
      i++; // "]" closes this array
      stack.pop();
    }
  };
  for (;;) {
    skipWs();
    const c = text.charCodeAt(i);
    if (c === 123) {
      const seen = new Set<string>();
      stack.push(seen);
      i++;
      skipWs(); // already at the first key (or "}"): a second skipWs here re-read the same units
      if (text.charCodeAt(i) === 125) {
        i++;
        stack.pop();
        if (afterValue() === "done") return dup;
        continue;
      }
      seen.add(parseString()); // fresh frame: the first key cannot duplicate
      skipWs();
      if (text.charCodeAt(i) === 58) i++;
      continue;
    }
    if (c === 91) {
      stack.push(null);
      i++;
      skipWs();
      if (text.charCodeAt(i) === 93) {
        i++;
        stack.pop();
        if (afterValue() === "done") return dup;
        continue;
      }
      continue;
    }
    if (c === 34) skipString();
    else {
      // Literal/number run to its delimiter: char-code delimiter test, not
      // a substring scan — this inner loop steps one unit at a time over
      // every number/literal in the file, and
      // `",}] \t\n\r".includes(ch)` re-scanned the 7-char constant per unit.
      // No speed-up figure is claimed for the char-code form (none was
      // recorded beside an interleaved base). Same set, same order of
      // checks: comma, closers, JSON whitespace.
      while (i < n) {
        const u = text.charCodeAt(i);
        if (u === 44 || u === 125 || u === 93 || u === 32 || u === 9 || u === 10 || u === 13) break;
        i++;
      }
    }
    if (afterValue() === "done") return dup;
  }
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
