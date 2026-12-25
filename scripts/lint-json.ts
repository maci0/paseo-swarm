// Refuse any .json file that does not parse or repeats a key within one object
// (`bun run lint:json`, also a gate step). Syntax only: unknown keys and wrong types pass.
// File discovery is in lint-tree.ts.
import { lintTree } from "./lint-tree";

const ESCAPE_MAP: Record<string, string> = { '"': '"', "\\": "\\", "/": "/", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };
/** Four hex digits at `off` as a code unit, or -1. */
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
/**
 * The first key repeated within one object, or null; JSON.parse silently keeps the last. Call
 * only on text JSON.parse accepted: the scan assumes valid input. Keys compare decoded, so
 * "\u0061" repeats "a". Uses its own stack because JSON.parse accepts nesting deeper than
 * the call stack.
 */
function firstDuplicateKey(text: string): string | null {
  let i = 0;
  const n = text.length;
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
  // One entry per open container: its keys, or null for an array.
  const stack: (Set<string> | null)[] = [];
  let dup: string | null = null;
  // Consume separators and closers after a value. "value": another one follows. "done": the
  // text ended or `dup` is set.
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
      skipWs();
      if (text.charCodeAt(i) === 125) {
        i++;
        stack.pop();
        if (afterValue() === "done") return dup;
        continue;
      }
      seen.add(parseString());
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
      // Number or literal: run to its delimiter.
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
  isTarget: (name) => name.endsWith(".json"),
  parse: (text) => {
    JSON.parse(text);
    const dup = firstDuplicateKey(text);
    return dup === null ? null : `duplicate object key ${JSON.stringify(dup)}`;
  },
});
