// YAML validity entry point (`bun run lint:yaml`, also run by the gate in
// scripts/check.sh): parse every .yml/.yaml file in the tree with the
// pinned Bun's YAML parser and refuse on any trouble, naming each file —
// unparseable syntax, a duplicate mapping key (Bun.YAML silently
// last-wins it, so a repeated workflow key would hide the first value
// from every consumer, exactly like lint-json's duplicate-key refusal),
// an empty/comment-only document (GitHub rejects an empty workflow the
// same way), an unreadable file, or a dangling YAML-named symlink.
// Discovery and refusal follow scripts/lint-tree.ts.
// Ceiling: Bun.YAML plus the duplicate scan below are syntax checkers,
// not schema checkers — unknown workflow keys pass here for GitHub to
// warn about; this only stops YAML that cannot parse at all, or that
// parses to a different value than written, from reaching CI as a
// surprise. The duplicate scan is deliberately conservative (see
// firstDuplicateYamlKey): it refuses only repeats it can prove are
// keys of one block or flow mapping, never block-scalar content,
// comments, or quoted text.
import { lintTree } from "./lint-tree";

/**
 * True when `c` is a char `String.prototype.trim` would cut (the scan's
 * blank-line test). The marker scan below works on line spans in place, so
 * it needs the trim set as char codes instead of a trimmed copy per line.
 * JS whitespace: TAB..CR, SPACE, NBSP, OGHAM SPACE MARK, EN..HAIR spaces,
 * LINE/PARA SEPARATOR, NARROW NBSP, MEDIUM MATH SPACE, IDEOGRAPHIC SPACE,
 * and BOM — every code point `\s` matches.
 */
const isTrimChar = (c: number): boolean =>
  c === 0x20 ||
  (c >= 0x09 && c <= 0x0d) ||
  c === 0xa0 ||
  c === 0x1680 ||
  (c >= 0x2000 && c <= 0x200a) ||
  c === 0x2028 ||
  c === 0x2029 ||
  c === 0x202f ||
  c === 0x205f ||
  c === 0x3000 ||
  c === 0xfeff;

/** Hoisted to module scope: `firstDuplicateYamlKey` runs per file, so these must not be rebuilt (table + regexes) on every scan. */
const SIMPLE_ESCAPES: Record<string, string> = {
  n: "\n",
  t: "\t",
  r: "\r",
  "0": "\0",
  "\\": "\\",
  '"': '"',
  a: "\u0007",
  b: "\b",
  f: "\f",
  v: "\v",
  e: "\u001b",
  N: "\u0085",
  _: "\u00a0",
  L: "\u2028",
  P: "\u2029",
  " ": " ",
  "/": "/",
};
const HEX8_RE = /^[0-9a-fA-F]{8}$/;
const HEX4_RE = /^[0-9a-fA-F]{4}$/;
const HEX2_RE = /^[0-9a-fA-F]{2}$/;
const ANCHOR_TOK_RE = /^([&!][^\s]+)\s+/;
const MARKER_RE = /^(?:---|\.\.\.)(?:$|[ \t])/;
const SCALAR_HDR_RE = /^([|>])([0-9]?)([+-]?)([ \t]*(#.*)?)$/;
const LEAD_WS_RE = /^[ \t]+/;
// Flow-continuation terminators (was two inline literals compiled per
// continuation line inside firstDuplicateYamlKey's join loop).
const DOC_START_RE = /^---(?:$|[ \t])/;
const DOC_END_RE = /^\.\.\.(?:$|[ \t])/;
// `--- <text>` normalisation for the non-UTF8 entry below.
const DOC_START_INLINE_RE = /^---[ \t]+\S/;
const DOC_START_LEAD_RE = /^[ \t]+/;
// foldPlainKey shapes, hoisted with the rest: two literals compiled per
// plain key otherwise.
const HEX_OCT_RE = /^([+-]?)(0x[0-9a-fA-F]+|0o[0-7]+)$/;
const LEADING_ZEROS_RE = /^0+/;
const DECIMAL_KEY_RE = /^[+-]?(\d[0-9]*(\.[0-9]*)?|\.[0-9]+)([eE][+-]?[0-9]+)?$/;
const LINE_BREAK_RE = /\r\n|\r|\n/;
// A span owes both flow scans below (duplicate scan + open-depth scan)
// only when it carries a flow opener anywhere: with neither `{` nor `[`
// in the text the duplicate scan can find no mapping and the depth can
// never rise, quotes/comments notwithstanding. Two native indexOf probes
// replace two char-by-char JS walks over every plain-scalar value.
function hasFlowOpener(s: string): boolean {
  return s.indexOf("{") >= 0 || s.indexOf("[") >= 0;
}

/** Trim-empty without allocating a trimmed copy per line (the file walk below already does this in place). */
function isBlankLine(s: string): boolean {
  for (let i = 0; i < s.length; i++) if (!isTrimChar(s.charCodeAt(i))) return false;
  return true;
}

/**
 * First duplicate mapping key in already-valid YAML, or null. Only called
 * after Bun.YAML.parse succeeds, so the scanner may assume well-formed
 * input and stay a plain forward scan — like lint-json's twin, it may
 * under-report a repeat it cannot prove, never invent one. Three shapes
 * are proved here, and nothing else:
 *
 * - Block mappings: at each mapping indent (the column of a block key),
 *   sibling `key:` lines share one key set, popped when a shallower
 *   indent (or a document marker) ends the mapping. A `- ` sequence
 *   entry opens a fresh mapping at its content column, so `- a: 1`
 *   followed by `  a: 2` duplicates while `- a: 1` / `- a: 2` do not.
 *   Block-scalar content (`|`/`>` bodies, tracked by indent), comment
 *   lines, blank lines, tabs in indentation, and `?` explicit-key lines
 *   carry no proved key and are skipped.
 * - Flow mappings in value position (`a: {b: 1, b: 2}`, a document flow
 *   mapping, a sequence-entry flow mapping): `{...}` at the top level
 *   of a value is scanned with its own key set, quoted keys decoded
 *   (`"a"`, `'a'` and `a` collide exactly as JSON.parse last-wins them).
 *   A `{` starting a plain scalar (mid-word, or after `key:` with no
 *   space — `{a:1}` is a plain scalar in YAML, not a mapping) is never
 *   treated as flow. A flow group spanning lines (`a: {b: 1,` then
 *   `  b: 2}`) is joined and scanned as one span (see the continuation
 *   lane in the loop); a `#` comment line inside the span still stops
 *   that span unproved, exactly as a comment stops a one-line scan.
 * - Plain keys are compared as written, trimmed, with one leading
 *   anchor/tag token stripped (`&x a:` / `!!str a:` still key as `a`).
 *   A key containing `: ` or ` #` (plain scalars cannot carry either
 *   unquoted) is left unproved: never guessed at.
 *
 * Explicit `? key` duplicates pass — the ceiling above. A `-` line
 * that is no mapping entry (bare `-`, continuation) ends deeper
 * mappings without deciding a key.
 */
function firstDuplicateYamlKey(text: string): string | null {
  // Hoisted per-scan shapes live at module scope (SIMPLE_ESCAPES, HEX*_RE,
  // MARKER_RE, SCALAR_HDR_RE, LEAD_WS_RE): rebuilding the escape table and
  // five regexes per file was pure allocation before the first line was read.
  // YAML line breaks are LF, CR, and CRLF (the parser splits on all three,
  // and the document-count scan in yamlLintVerdict already walks them):
  // split on the set, not LF alone, or a CR-only stream reads as one line
  // (every dup missed) and a CRLF line keeps its trailing CR (a block
  // scalar's `key:` value gains the CR and its body leaks back in as keys).
  const lines = text.split(LINE_BREAK_RE);
  // Block-mapping key sets by indent; one entry per live mapping level.
  const levels: { indent: number; keys: Set<string> }[] = [];
  let dup: string | null = null;

  const keyWith = (indent: number, key: string): void => {
    while (levels.length > 0 && levels[levels.length - 1]!.indent > indent) levels.pop();
    let top = levels[levels.length - 1];
    if (top === undefined || top.indent !== indent) {
      top = { indent, keys: new Set<string>() };
      levels.push(top);
    }
    if (top.keys.has(key)) dup ??= key;
    else top.keys.add(key);
  };

  // Index just past the quoted scalar starting at `i`, or -1 when it never
  // closes on this span. Same close/escape rules as readQuoted's walk, but
  // builds no decoded string: the skip-only lanes (flow values, sequence
  // tails, depth scans) paid a per-char string concat + escape-table/regex
  // work per quoted value just to jump past it. A backslash skips the next
  // code unit whatever it is (\" and \\ cannot close; \uXXXX's hex digits
  // hold no quote), and '' inside single quotes is an escaped quote — the
  // same span readQuoted ends on, pinned by tests/hermes.test.ts.
  const skipQuoted = (s: string, i: number): number => {
    const q = s[i]!;
    let j = i + 1;
    while (j < s.length) {
      const c = s[j]!;
      if (q === "'") {
        if (c === "'") {
          if (s[j + 1] === "'") {
            j += 2;
            continue;
          }
          return j + 1;
        }
        j++;
        continue;
      }
      if (c === "\\") {
        if (s[j + 1] === undefined) return -1;
        j += 2;
        continue;
      }
      if (c === '"') return j + 1;
      j++;
    }
    return -1;
  };

  // Decode a quoted scalar starting at `i` (single or double quotes, the
  // latter with backslash escapes) and return [value, index past it], or
  // null when the quote never closes on this span (valid YAML: quoted
  // scalars may span lines, but a key that does is left unproved).
  const readQuoted = (s: string, i: number): [string, number] | null => {
    const q = s[i]!;
    let out = "";
    let j = i + 1;
    while (j < s.length) {
      const c = s[j]!;
      if (q === "'") {
        if (c === "'") {
          if (s[j + 1] === "'") {
            out += "'";
            j += 2;
            continue;
          }
          return [out, j + 1];
        }
        out += c;
        j++;
        continue;
      }
      if (c === "\\") {
        const e = s[j + 1];
        if (e === undefined) return null;
        const simple = SIMPLE_ESCAPES;
        if (e === "U" && HEX8_RE.test(s.slice(j + 2, j + 10))) {
          // Eight-digit code point (astral planes included): fromCodePoint, not
          // fromCharCode — `String.fromCharCode(0x1F600)` truncates to U+D83D.
          const cp = parseInt(s.slice(j + 2, j + 10), 16);
          // Surrogates and values past U+10FFFF are not valid YAML scalars; decode
          // as replacement rather than letting fromCodePoint throw (lint never crashes).
          out += cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff) ? String.fromCodePoint(cp) : "�";
          j += 10;
          continue;
        }
        if (e === "u" && HEX4_RE.test(s.slice(j + 2, j + 6))) {
          out += String.fromCharCode(parseInt(s.slice(j + 2, j + 6), 16));
          j += 6;
          continue;
        }
        if (e === "x" && HEX2_RE.test(s.slice(j + 2, j + 4))) {
          out += String.fromCharCode(parseInt(s.slice(j + 2, j + 4), 16));
          j += 4;
          continue;
        }
        out += simple[e] ?? e;
        j += 2;
        continue;
      }
      if (c === '"') return [out, j + 1];
      out += c;
      j++;
    }
    return null;
  };

  // Bun.YAML folds an unquoted scalar key to its parsed value's string
  // form before it becomes a JS object key: 01, 1.0, 1e0, 0x1 and 0o1 all
  // land on "1" (and 9007199254740993 lands on "9007199254740992", 1e999 on
  // "Infinity"), so comparing raw spellings misses those duplicates and
  // the later value silently overwrites the earlier in the parsed object.
  // Fold a plain token through the same resolution Bun applies; tokens
  // Bun leaves as strings (0b101, 0X10, 1_000) keep their raw spelling.
  // Signed hex/octal take the sign in the fold (-0x10/-16, -0o20/-16,
  // -0x0/0 all collapse in Bun): Number("-0x10") is NaN, so the fold must
  // re-apply the sign to the parsed magnitude, and a signed zero folds to
  // "0" exactly as String(-0) does. Hex/octal integers past u64 magnitude
  // stay strings in Bun, judged by the significant-digit count (leading
  // zeros do not count).
  const foldPlainKey = (raw: string): string => {
    if (raw === "true" || raw === "True" || raw === "TRUE") return "true";
    if (raw === "false" || raw === "False" || raw === "FALSE") return "false";
    if (raw === "null" || raw === "Null" || raw === "NULL" || raw === "~") return "null";
    if (raw === ".inf" || raw === ".Inf" || raw === ".INF" || raw === "+.inf" || raw === "+.Inf" || raw === "+.INF") return "Infinity";
    if (raw === "-.inf" || raw === "-.Inf" || raw === "-.INF") return "-Infinity";
    if (raw === ".nan" || raw === ".NaN" || raw === ".NAN") return "NaN";
    const hexOct = HEX_OCT_RE.exec(raw);
    if (hexOct !== null) {
      const body = hexOct[2]!;
      const digits = body.slice(2).replace(LEADING_ZEROS_RE, "");
      const radix = body.charCodeAt(1) === 120 ? 16 : 8;
      const maxDigits = radix === 16 ? 16 : 22;
      if (digits.length > maxDigits) return raw;
      if (radix === 8 && digits.length === maxDigits && digits[0]! > "1") return raw;
      const magnitude = Number(body);
      return String(hexOct[1] === "-" ? -magnitude : magnitude);
    }
    if (DECIMAL_KEY_RE.test(raw)) return String(Number(raw));
    return raw;
  };

  // A plain key candidate from text `s` at `start` up to its `:`
  // delimiter at `colon`; unproved (null) when it carries what a plain
  // scalar never can (`: `, ` #`), is empty, or opens with a flow or
  // indicator character that would make it a different node entirely.
  const plainKeyAt = (s: string, start: number, colon: number): string | null => {
    let raw = s.slice(start, colon).trim();
    if (raw === "") return null;
    // Strip one leading anchor/tag token (`&x `, `!!str `, `!tag `).
    // An explicit !!str tag pins the token to its raw spelling (Bun keys
    // !!str 01 and 1 side by side), so only the untagged remainder folds.
    const tok = ANCHOR_TOK_RE.exec(raw);
    let forcedStr = false;
    if (tok !== null) {
      forcedStr = tok[1] === "!!str";
      raw = raw.slice(tok[0].length).trim();
    }
    if (raw === "" || raw.includes(": ") || raw.includes(" #")) return null;
    const head = raw[0]!;
    if (head === "{" || head === "[" || head === "|" || head === ">" || head === "%") return null;
    return forcedStr ? raw : foldPlainKey(raw);
  };

  // Scan a flow mapping's body (the text just after its `{`, within one
  // span `s[start..]` - one line, or the joined multi-line span the
  // continuation lane builds) for a repeated key at its top level; nested
  // `{}`/`[]` groups are skipped whole, including quoted spans inside
  // them, so sibling objects keep independent key sets. Returns the
  // duplicate key or null; an unterminated group (multi-line flow) is
  // left unproved — the block scan still owns its outer keys.
  // Returns [dupKey, stop] where stop is the index just past the matching
  // `}` when this mapping closed on the span, else s.length (an
  // unterminated group on the span: unproved). Callers skip a
  // nested group with this stop instead of re-walking it (the old flowDup +
  // skip-walk double pass made one deeply nested line quadratic).
  const flowDup = (s: string, start: number): [string | null, number] => {
    const seen = new Set<string>();
    let i = start;
    let expectKey = true;
    while (i < s.length) {
      const c = s[i]!;
      if (c === "#") return [null, s.length]; // comment to line end: rest is unproved
      if (expectKey) {
        if (c === " " || c === "\t" || c === "," || c === "\n") {
          i++;
          continue;
        }
        if (c === "}") return [null, i + 1];
        if (c === "{" || c === "[") {
          // A nested group as key: skip it whole, still expecting a key's `:`
          const closer = c === "{" ? "}" : "]";
          let depth = 0;
          while (i < s.length) {
            const d = s[i]!;
            if (d === '"' || d === "'") {
              const q = skipQuoted(s, i);
              if (q < 0) return [null, s.length];
              i = q;
              continue;
            }
            if (d === c) depth++;
            else if (d === closer) {
              depth--;
              if (depth === 0) {
                i++;
                break;
              }
            }
            i++;
          }
          continue;
        }
        let key: string | null;
        let colon = -1;
        if (c === '"' || c === "'") {
          const q = readQuoted(s, i);
          if (q === null) return [null, s.length];
          key = q[0];
          let j = q[1];
          while (j < s.length && (s[j] === " " || s[j] === "\t")) j++;
          if (s[j] === ":") colon = j;
          i = q[1];
        } else {
          let j = i;
          while (j < s.length && s[j] !== ":" && s[j] !== "," && s[j] !== "}" && s[j] !== "{") {
            if (s[j] === "#" && j > i && (s[j - 1] === " " || s[j - 1] === "\t")) return [null, s.length];
            j++;
          }
          if (s[j] === ":") {
            colon = j;
            key = plainKeyAt(s, i, j);
          } else key = null;
          i = j;
        }
        if (colon === -1) return [null, s.length]; // no delimiter on this span: unproved
        if (key !== null) {
          if (seen.has(key)) return [key, i];
          seen.add(key);
        }
        i = colon + 1;
        expectKey = false;
        continue;
      }
      // In a value: skip nested groups whole, quoted spans whole.
      if (c === '"' || c === "'") {
        const q = skipQuoted(s, i);
        if (q < 0) return [null, s.length];
        i = q;
        continue;
      }
      if (c === "{" || c === "[") {
        if (c === "{") {
          const [inner, stop] = flowDup(s, i + 1);
          if (inner !== null) return [inner, stop];
          // flowDup already walked this group to its matching closer (or to
          // span end when unproved): resume just past it. The old code
          // re-walked the whole group char by char after recursing, so a
          // line nested depth-n cost O(n^2). No millisecond figure is
          // claimed for the single pass (none was recorded beside an
          // interleaved base); what is pinned is that deep nesting still
          // decides dups and clean groups alike (tests/hermes.test.ts).
          i = stop;
          continue;
        }
        // `[`: a sequence can hold flow mappings whose dups count too
        // (`{x: [{b: 1, b: 2}]}`): scan each element in one pass, then
        // resume just past the matching `]`. Quoted spans skip whole.
        let depth = 0;
        while (i < s.length) {
          const d = s[i]!;
          if (d === '"' || d === "'") {
            const q = skipQuoted(s, i);
            if (q < 0) return [null, s.length];
            i = q;
            continue;
          }
          if (d === "[") depth++;
          else if (d === "]") {
            depth--;
            if (depth === 0) {
              i++;
              break;
            }
          } else if (d === "{" && (i === 0 || s[i - 1] === " " || s[i - 1] === "\t" || s[i - 1] === "[" || s[i - 1] === ",")) {
            const [inner, stop] = flowDup(s, i + 1);
            if (inner !== null) return [inner, stop];
            i = stop;
            continue;
          }
          i++;
        }
        continue;
      }
      if (c === ",") {
        expectKey = true;
        i++;
        continue;
      }
      if (c === "}") return [null, i + 1];
      i++;
    }
    return [null, s.length]; // unterminated on this span: unproved
  };

  // Find a flow mapping opened at a value position in `rest` (the text
  // after a `key:`/`- `/`---`, one line or a joined multi-line span): a
  // `{` preceded by start, space or tab, outside any quoted span.
  // Returns its duplicate or null.
  const valueFlowDupFrom = (rest: string, from: number): string | null => {
    for (let i = from; i < rest.length; i++) {
      const c = rest[i]!;
      if (c === "#") return null; // comment before any flow group
      if (c === '"' || c === "'") {
        const q = skipQuoted(rest, i);
        if (q < 0) return null;
        i = q - 1;
        continue;
      }
      if (c === "{") {
        if (i === from || rest[i - 1] === " " || rest[i - 1] === "\t" || rest[i - 1] === "[" || rest[i - 1] === ",") {
          const [dup, stop] = flowDup(rest, i + 1);
          if (dup !== null) return dup;
          // Clean group: resume just past it, so a dup in a following
          // element (`[{b: 1}, {b: 1, b: 2}]`) is still reached.
          i = stop - 1;
        }
        continue; // mid-scalar `{`: plain text, not flow
      }
      if (c === "[") {
        if (i === from || rest[i - 1] === " " || rest[i - 1] === "\t") {
          // One pass over the sequence: recurse into each flow mapping at a
          // value position, resume past every scanned group, and stop at the
          // matching `]` (or span end when unproved). The recursive
          // valueFlowDupFrom + skip-walk double pass walked each nested `[`
          // tail twice, so `[[[...]]]` cost O(depth^2) before the first line
          // was decided; this walk visits each char once.
          let j = i + 1;
          let depth = 1;
          while (j < rest.length && depth > 0) {
            const d = rest[j]!;
            if (d === "#") return null;
            if (d === '"' || d === "'") {
              const q2 = skipQuoted(rest, j);
              if (q2 < 0) return null;
              j = q2;
              continue;
            }
            if (d === "[") {
              depth++;
              j++;
              continue;
            }
            if (d === "]") {
              depth--;
              j++;
              continue;
            }
            if (d === "{" && (j === i + 1 || rest[j - 1] === " " || rest[j - 1] === "\t" || rest[j - 1] === "[" || rest[j - 1] === ",")) {
              const [dup, stop] = flowDup(rest, j + 1);
              if (dup !== null) return dup;
              j = stop;
              continue;
            }
            j++;
          }
          if (depth > 0) return null;
          i = j - 1;
        }
        continue;
      }
    }
    return null;
  };

  const valueFlowDup = (rest: string): string | null => valueFlowDupFrom(rest, 0);

  // Balance of `{`/`[` opened on a span and not yet closed before a
  // comment or span end, outside quoted spans: > 0 means the flow group
  // is unterminated on this span (a multi-line flow node, since this
  // scan runs only on text Bun.YAML already accepted). Closers floor at
  // zero. An unterminated quote on the span returns the depth so far
  // (the rest is quoted text, whose brackets decide nothing).
  // Scan `s` from `from` at `depth0`; returns [depth, resume] where resume
  // is where a scan of a longer string must restart to reach the same
  // depth: past the end when the walk finished, the quote's start when a
  // quote runs off the end (the depth returned is the depth at that
  // quote, untouched inside it), or Infinity when a comment ended the
  // walk (appending lines never re-opens it: the break is whole-span).
  const flowOpenDepthScan = (s: string, from: number, depth0: number): [number, number] => {
    let depth = depth0;
    for (let i = from; i < s.length; i++) {
      const c = s[i]!;
      if (c === '"' || c === "'") {
        const q = skipQuoted(s, i);
        // Unterminated on this span, depth still zero: no flow group was
        // opened before the quote (a multi-line quoted scalar), so its
        // brackets decide nothing - same unproved rule as the value
        // lane's quoted skip. With depth > 0 the quote sits inside a
        // flow node and the span is genuinely unterminated there.
        if (q < 0) return [depth, i];
        i = q - 1;
        continue;
      }
      if (c === "#" && (i === 0 || s[i - 1] === " " || s[i - 1] === "\t" || s[i - 1] === "\n" || s[i - 1] === "\r")) return [depth, Infinity];
      if (c === "{" || c === "[") depth++;
      else if ((c === "}" || c === "]") && depth > 0) depth--;
    }
    return [depth, s.length];
  };

  const flowOpenDepth = (s: string): number => flowOpenDepthScan(s, 0, 0)[0];

  // Index of the first flow opener (`{`/`[`) in `s` outside quoted spans,
  // or -1. Used only to slice the joined continuation span at the node
  // that actually opened, so a quote before it (a quoted key) cannot
  // mis-slice into quoted text.
  const flowOpenerIndex = (s: string): number => {
    for (let i = 0; i < s.length; i++) {
      const c = s[i]!;
      if (c === '"' || c === "'") {
        const q = skipQuoted(s, i);
        if (q < 0) return -1;
        i = q - 1;
        continue;
      }
      if (c === "{" || c === "[") return i;
    }
    return -1;
  };

  // Block-scalar bodies: content lines more indented than the `|`/`>`
  // header's key indent (or blank) are scalar text, never keys.
  let scalarIndent = -1;
  // Index into `lines` of the first line of a flow node spanning lines, or
  // -1. Set only from a line that itself opened the group (value-lane or
  // whole-node flow starts below); continuation lines never start one.
  let flowStartLine = -1;
  let flowStartCol = 0; // column (index into the line) where the flow opener sits

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const line = lines[lineIdx]!;
    if (dup !== null) return dup;
    let indent = 0;
    while (indent < line.length && line[indent] === " ") indent++;
    const body = line.slice(indent);
    // Blank test without `body.trim()`'s per-line copy: `isBlankLine`
    // checks `isTrimChar` in place (exactly String#trim's set, checked
    // over every BMP code unit), and the slice already dropped the
    // leading spaces, so a non-trim char anywhere in `body` means
    // not blank.
    const blank = isBlankLine(body);
    // Flow continuation: lines after a line whose flow group never closed
    // on its span are that node's continuation, never block keys or scalar
    // bodies — but only while Bun has accepted the whole text (this scan
    // runs only after a successful parse), so a continuation here is
    // genuinely inside the flow node. Join from the opener line through
    // the first line that closes the balance (or EOF), scan the joined
    // span with the same value lane, and resume after it: lines inside
    // the span decide no block keys, exactly as one-line flow lines do
    // not. A marker at column 0 ends a continuation unproved (its span
    // cannot be scanned whole), matching the scalar lanes below; blank
    // and comment lines inside the span are part of it (the flow scan
    // already stops unproved at a comment).
    if (flowStartLine >= 0) {
      const marker = indent === 0 && MARKER_RE.test(body);
      if (marker) {
        flowStartLine = -1; // unproved at a document boundary: fall through and scan the marker
      } else {
        // Rebuild the joined span from the opener line. The opener column
        // is the first flow opener on that line at/after the value lane's
        // start, so slicing there gives the flow node itself; lines join
        // with "\n" (one break per YAML line, whatever its original form).
        let joined = lines[flowStartLine]!.slice(flowStartCol);
        const op0 = flowOpenerIndex(joined);
        if (op0 > 0) joined = joined.slice(op0);
        let endLine = flowStartLine;
        // One scan per appended line instead of re-walking the joined
        // span whole: `flowOpenDepthScan` from the previous scan's
        // returned state over only this line gives the same depth the
        // whole-span walk would (its floor, comment break, and
        // quote termination all carry in the returned state).
        let [depth, resume] = flowOpenDepthScan(joined, 0, 0);
        while (endLine + 1 < lines.length && depth > 0) {
          const next = lines[endLine + 1]!;
          if (DOC_START_RE.test(next)) break;
          if (DOC_END_RE.test(next)) break;
          joined += "\n" + next;
          endLine++;
          if (resume === Infinity) continue; // a comment ended the walk: depth verdict final, lines still consumed
          [depth, resume] = flowOpenDepthScan(joined, resume, depth);
        }
        if (depth === 0) {
          const d = joined.startsWith("{") ? flowDup(joined, 1)[0] ?? valueFlowDup(joined) : valueFlowDup(joined);
          if (d !== null) return d;
        }
        // Resume after the span (or at the marker line when unclosed).
        flowStartLine = -1;
        lineIdx = endLine;
        continue;
      }
    }
    // Inside a block scalar: blank lines decide nothing; a line at or
    // beyond the header indent ends the scalar and is scanned below.
    // A document marker at column 0 ends even a root scalar (whose
    // content lines may sit at column 0), so it is tested first.
    if (scalarIndent >= 0) {
      const marker = indent === 0 && MARKER_RE.test(body);
      if (!marker && (blank || indent > scalarIndent)) continue;
      scalarIndent = -1;
    } else if (scalarIndent === -2) {
      const marker = indent === 0 && MARKER_RE.test(body);
      // A marker that opens the next document on this line ends the
      // scalar; any other column-0 line is scalar content. Bun parses
      // a `---` after root-scalar content as that next document.
      if (!marker) continue;
      scalarIndent = -1;
    }
    if (blank) continue;
    // Document markers end every live mapping.
    if (indent === 0 && MARKER_RE.test(body)) {
      levels.length = 0;
      scalarIndent = -1;
      flowStartLine = -1;
      const rest = body.slice(3);
      // One trim serves both the non-empty gate and the header test below
      // (the same trimmed value the header regex read before).
      const restTrim = rest.trim();
      if (restTrim !== "") {
        // A block scalar right after the marker (`--- |`) owns the
        // following indented lines as text, like any header; the
        // document node indent is column 0.
        if (SCALAR_HDR_RE.test(restTrim)) {
          scalarIndent = -2; // document-root scalar: column 0 is already content
          continue;
        }
        const restVal = rest.replace(LEAD_WS_RE, "");
        const flowRest = hasFlowOpener(restVal);
        if (flowRest) {
          const d = valueFlowDup(restVal);
          if (d !== null) return d;
        }
        // Multiline flow on the marker line: arm the continuation lane.
        if (flowRest && flowOpenDepth(restVal) > 0) {
          flowStartLine = lineIdx;
          const base = line.indexOf(restVal);
          const op = flowOpenerIndex(restVal);
          flowStartCol = base >= 0 && op >= 0 ? base + op : base;
        }
      }
      continue;
    }
    if (body.startsWith("#")) continue;
    if (line[indent] === "\t") continue; // tab-indented: unproved shape

    // Resolve the key column: sequence dashes (`- `) open a fresh
    // mapping at the content column (also `- - ` nested entries, with
    // each dash's extra spaces counted: `-  - x` keys at column 5).
    let col = indent;
    let rest = body;
    let freshMap = false;
    for (;;) {
      if (rest.startsWith("- ")) {
        freshMap = true;
        col += 2;
        rest = rest.slice(2);
        let extra = 0;
        while (rest[extra] === " ") extra++;
        if (extra > 0) {
          col += extra;
          rest = rest.slice(extra);
        }
        continue;
      }
      break;
    }
    if (freshMap) {
      while (levels.length > 0 && levels[levels.length - 1]!.indent > col) levels.pop();
      if (levels[levels.length - 1]?.indent === col) levels.pop();
    }

    if (rest.startsWith("? ")) continue; // explicit key: unproved here
    if (rest.startsWith("{")) {
      const d = flowDup(rest, 1)[0];
      if (d !== null) return d;
      if (flowOpenDepth(rest) > 0) {
        flowStartLine = lineIdx;
        flowStartCol = indent + (body.length - rest.length);
      }
      continue;
    }
    if (rest.startsWith("[")) {
      // A flow sequence as the whole node (`[{b: 1, b: 2}]`, a nested value
      // `a:\n  [{...}]`, a `- [{...}]` entry): its elements are value
      // position, so the value lane owns them — the same lane the `key:`
      // value below uses. Without it the line fell to the plain-scalar
      // path (colon === -1, value === "") and a dup inside the sequence
      // passed silently. Quoted nodes never start with `[` here (they
      // start with their quote), and a `[` mid-scalar is not at rest[0],
      // so no scalar text is scanned as flow.
      const d = valueFlowDup(rest);
      if (d !== null) return d;
      if (flowOpenDepth(rest) > 0) {
        flowStartLine = lineIdx;
        flowStartCol = indent + (body.length - rest.length);
      }
      continue;
    }
    if (rest.startsWith("-")) {
      // Bare sequence entry (`-` alone, `-x`): no mapping key here, but
      // a shallower dash still ends deeper mappings. A dash-led plain
      // key (`-1:`, `-x:`, `-0x10:`, `-0:`, `-.5:`) is a key, not an
      // entry: Bun parses `-1: a` as the mapping {"-1": ...}, so a
      // delimiter colon on this line falls through to the key lane
      // below. Without it every negative block key was skipped whole
      // (the flow lane already folded them) and `-1: a\n-1: b` passed
      // the gate while the parser silently last-wins. The peek is
      // colon-only (no key is claimed here): a colonless dash-led line
      // (`-x`, a `  -notakey` plain-scalar continuation) keeps the bare
      // lane, so no scalar text becomes a key and no mapping ends early.
      let dashColon = false;
      for (let j = 0; j < rest.length; j++) {
        const ch = rest[j]!;
        if (ch === "#" && j > 0 && (rest[j - 1] === " " || rest[j - 1] === "\t")) break;
        if (ch === ":" && (j + 1 >= rest.length || rest[j + 1] === " " || rest[j + 1] === "\t")) { dashColon = true; break; }
        if (ch === "{" || ch === "[") break;
      }
      if (!dashColon) {
        while (levels.length > 0 && levels[levels.length - 1]!.indent > indent) levels.pop();
        continue;
      }
    }

    // Find the key delimiter: the first `:` followed by space/tab/EOL,
    // outside a quoted key (a quoted key's colon is never the delimiter).
    let key: string | null = null;
    let colon = -1;
    if (rest[0] === '"' || rest[0] === "'") {
      const q = readQuoted(rest, 0);
      if (q !== null) {
        let j = q[1];
        while (rest[j] === " " || rest[j] === "\t") j++;
        if (rest[j] === ":" && (j + 1 >= rest.length || rest[j + 1] === " " || rest[j + 1] === "\t")) {
          key = q[0];
          colon = j;
        }
      }
    } else {
      for (let j = 0; j < rest.length; j++) {
        const ch = rest[j]!;
        if (ch === "#" && j > 0 && (rest[j - 1] === " " || rest[j - 1] === "\t")) break;
        if (ch === ":" && (j + 1 >= rest.length || rest[j + 1] === " " || rest[j + 1] === "\t")) {
          colon = j;
          break;
        }
        if (ch === "{" || ch === "[") break; // flow node, not a plain key
      }
      if (colon >= 0) key = plainKeyAt(rest, 0, colon);
    }

    const value = colon >= 0 ? rest.slice(colon + 1) : "";
    if (key !== null) {
      keyWith(col, key);
      if (dup !== null) return dup;
    } else if (colon === -1 && !freshMap) {
      // A plain scalar line (continuation) decides nothing about keys,
      // but a shallower such line still ends deeper mappings.
      while (levels.length > 0 && levels[levels.length - 1]!.indent > indent) levels.pop();
    }

    // A flow sequence as the whole node on a sequence-entry line
    // (`- [{b: 1, b: 2}]`): `rest` is the text after the dashes, so a
    // leading `[` there is value position the `key:` lane below never
    // sees (colon === -1 leaves value === ""). Same lane/guard as the
    // bare-node case above; `[` never matches the scalar-header regex,
    // so deciding it here changes no other verdict.
    if (colon === -1 && rest.startsWith("[")) {
      const d = valueFlowDup(rest);
      if (d !== null) return d;
      if (flowOpenDepth(rest) > 0) {
        flowStartLine = lineIdx;
        flowStartCol = indent + (body.length - rest.length);
      }
      continue;
    }
    // Block scalar header as a value (`key: |`, `- >2-`, `key: |+`…):
    // its indented body is scalar text from the next line on. The body
    // ends at the header's own node indent, not its key indent: a
    // sequence-entry scalar (`- |`) has no key, so the dash column is
    // the node indent and body lines indented past it (even by one
    // space) are text, never keys. A header alone on its line (`|` as
    // a nested value, or after `---`) is the same node at its line
    // indent, one below its parent.
    // Scalar-header test without the per-line `replace(LEAD_WS_RE, "")`
    // copy: LEAD_WS_RE strips only leading space/tab, so the header's
    // first char is the first non-space/tab char of `value` (the regex
    // then runs on the slice from there, byte-identical input). It is
    // anchored on `|`/`>` as its first char: any other opener can never
    // match, so only those two pay the regex exec. The lone-header lane
    // (`colon === -1`) reads `rest.trim()` whole, so its first char is
    // likewise the first non-trim char; a `|`/`>` there pays the same
    // exec on the same trimmed text, and any other first char (or an
    // all-trim rest) can never match the anchored regex.
    let vhead = 0;
    while (value[vhead] === " " || value[vhead] === "\t") vhead++;
    const hdr = value[vhead] === "|" || value[vhead] === ">" ? SCALAR_HDR_RE.exec(value.slice(vhead)) : null;
    let loneHdr: RegExpExecArray | null = null;
    if (colon === -1) {
      let rhead = 0;
      while (rhead < rest.length && isTrimChar(rest.charCodeAt(rhead))) rhead++;
      if (rest[rhead] === "|" || rest[rhead] === ">") loneHdr = SCALAR_HDR_RE.exec(rest.trim());
    }
    if (hdr !== null || loneHdr !== null) {
      // A lone header at column 0 before any content is the document
      // root scalar, whose body may itself sit at column 0.
      scalarIndent = key !== null ? col : indent === 0 && levels.length === 0 && !freshMap ? -2 : indent;
      continue;
    }
    // A flow mapping in value position on this line. A value with no flow
    // opener anywhere owes neither scan (see hasFlowOpener).
    const flowVal = hasFlowOpener(value);
    if (flowVal) {
      const d = valueFlowDup(value);
      if (d !== null) return d;
    }
    // Multiline flow: the value opened a group this line never closed.
    // Arm the continuation lane from the opener column; the next line(s)
    // are scanned as one joined span there, never as block keys.
    if (flowVal && flowOpenDepth(value) > 0) {
      flowStartLine = lineIdx;
      const col0 = line.indexOf(value, indent);
      const base = col0 >= 0 ? col0 : indent + (body.length - rest.length);
      const op = flowOpenerIndex(value);
      flowStartCol = op >= 0 ? base + op : base;
    }
  }
  return dup;
}

/**
 * The verdict for one file's text, or null when it parses. Exported so tests
 * pin the cross product directly; the probe-file spawn they replaced raced
 * itself (one fixed path in the tree, so parallel runs overwrote, read, and
 * deleted each other's case). The tree walk itself stays CLI-only below.
 */
export function yamlLintVerdict(text: string): string | null {
  // Bun.YAML refuses block content on the directives-end line itself
  // ("--- a: 1", "---\ta: 1" — valid YAML every other parser accepts),
  // while flow content there ("--- {a: 1}", "--- [null]") parses. Rewrite
  // only a failed parse's `---`-prefixed lines to put that content on the
  // next line and retry: a retry that still fails is a genuine parse
  // error (rethrown), and a retry that parses goes through the same
  // empty-document scan below on the rewritten text, whose documents
  // match the original's. Lines inside block scalars are untouched: the
  // rewrite matches only column-0 `---` lines, and a block scalar's
  // content is indented, so it never matches.
  let parsed: unknown;
  let scanText = text;
  try {
    parsed = Bun.YAML.parse(text) as unknown;
  } catch (err) {
    const rewritten = text
      .split("\n")
      .map((line) => (DOC_START_INLINE_RE.test(line) ? `---\n${line.slice(3).replace(DOC_START_LEAD_RE, "")}` : line))
      .join("\n");
    if (rewritten === text) throw err;
    scanText = rewritten;
    parsed = Bun.YAML.parse(rewritten) as unknown;
  }
  // Bun.YAML folds a multi-document stream into an array and a single
  // document into its value — but a single document that is itself a
  // sequence (`- null`, `[null]`) is also an array, whose nulls are
  // elements, not documents. Reading every array as a stream refused
  // those files as "empty YAML document" (fail-no-op: well-formed YAML
  // fails the gate), while the stream reading was needed so an empty
  // document in a stream (a trailing `---`, a leading empty doc) does
  // not hide as a null element and pass — "no cases" passing as "all
  // passed". Tell the two arrays apart by counting documents from the
  // column-0 `---`/`...` markers: a marker line indented inside a
  // block scalar never starts a document, and one at column 0 does
  // end it (Bun parses it as the separator), so a plain line scan
  // agrees with the parser on what it already accepted. Content
  // before the first marker is an implicit first document; blanks,
  // comments and `%` directives before it are not.
  let docs = 0;
  let seenContent = false;
  let afterEnd = false;
  // A trailing `...` merely closes the document; it does not open an
  // empty trailing one (Bun parses "a: 1\n...\n" as the single document
  // {a: 1}). Only a leading `...` opens an empty document 1 before the
  // document that follows it — counted below when the marker is met
  // with no document started and no content seen.
  // `docs` counts documents STARTED: a `---` opens a new one unless it
  // is the very first thing in the stream, where it opens document 1
  // (content before it already opened an implicit document 1, so the
  // marker then opens document 2). A leading `...` likewise opens an
  // empty document 1 before the bare document that follows it.
  // The scan walks line spans in place instead of splitting the whole
  // file into a line array and trimming a copy of each to test blankness.
  // A line is [start, end) up to the next YAML line break — LF, CR, or
  // CRLF, the three breaks the parser itself splits on. Ending spans only
  // at "\n" left a CRLF stream's trailing "\r" inside the line: neither
  // space, tab, nor line end, so "---\r" missed the marker test and a
  // CRLF "a: 1\r\n---\r\n" counted one document, passing a trailing
  // empty document the LF twin refuses. Break searches keep monotone
  // cursors (lfScan/crScan): re-searching `indexOf("\r", start)` per line
  // scans to EOF on every LF-only line (quadratic in lines), where each
  // cursor only advances — a cache that once returns -1 stays -1. The
  // walk runs on scanText, the rewritten text when the retry fired, so
  // its markers match the text the parser accepted.
  const len = scanText.length;
  let start = 0;
  // One leading BOM is zero-width for the parser (YAML strips it), so the
  // first line's column 0 sits just past it: a BOM-prefixed "---"/"...".
  // on line 1 is still a marker, and a BOM-only/comment first line carries
  // no document. Offsetting only line 1 keeps a later BOM (mid-stream
  // content, e.g. "a: 1\n\ufeff---\n" which Bun refuses) a content char.
  const bom0 = scanText.charCodeAt(0) === 0xfeff ? 1 : 0;
  let lfScan = 0;
  let crScan = 0;
  let lfNone = false;
  let crNone = false;
  for (;;) {
    if (start === len) break;
    let lf = -1;
    let cr = -1;
    if (!lfNone) {
      lf = scanText.indexOf("\n", Math.max(start, lfScan));
      if (lf === -1) lfNone = true;
      else lfScan = lf;
    }
    if (!crNone) {
      cr = scanText.indexOf("\r", Math.max(start, crScan));
      if (cr === -1) crNone = true;
      else crScan = cr;
    }
    // End of this line and start of the next: past the break, and past
    // the LF half of a CRLF pair so it does not read as a phantom empty
    // line. `len` when this span is the last line (no break, or a break
    // at EOF). LF-first with a CR stripped at end-1 covers CRLF; a CR
    // strictly before the next LF is a bare-CR break ending the line.
    let end = len;
    let next = len;
    if (cr !== -1 && (lf === -1 || cr < lf)) {
      end = cr;
      next = cr + 1;
      if (next < len && scanText.charCodeAt(next) === 0x0a) next++;
    } else if (lf !== -1) {
      end = lf;
      next = lf + 1;
      if (end > start && scanText.charCodeAt(end - 1) === 0x0d) end--;
    }
    // Column-0 markers: "---"/"..." followed by space, tab, or line end.
    // On line 1 the marker starts just past a leading BOM (see above).
    const mStart = start === 0 ? bom0 : start;
    if (end - mStart >= 3) {
      const c0 = scanText.charCodeAt(mStart);
      const c1 = scanText.charCodeAt(mStart + 1);
      const c2 = scanText.charCodeAt(mStart + 2);
      const after = mStart + 3;
      if ((c0 === 0x2d && c1 === 0x2d && c2 === 0x2d) || (c0 === 0x2e && c1 === 0x2e && c2 === 0x2e)) {
        if (after === end || scanText.charCodeAt(after) === 0x20 || scanText.charCodeAt(after) === 0x09) {
          if (c0 === 0x2d) {
            // Content before the first marker already opened document 1
            // implicitly, so this marker opens document 2, not document 1.
            docs = docs === 0 ? (seenContent ? 2 : 1) : docs + 1;
            afterEnd = false;
          } else {
            if (docs === 0 && !seenContent) docs = 1;
            afterEnd = true;
          }
          if (next >= len) break;
          start = next;
          continue;
        }
      }
    }
    // Blank (trim-empty), comment, or directive line: carries no document.
    let blank = true;
    for (let i = start; i < end; i++) {
      if (!isTrimChar(scanText.charCodeAt(i))) {
        blank = false;
        break;
      }
    }
    if (!blank) {
      const first = scanText.charCodeAt(start === 0 ? bom0 : start);
      if (first !== 0x23 && first !== 0x25) {
        if (afterEnd) {
          docs++;
          afterEnd = false;
        }
        seenContent = true;
      }
    }
    if (next >= len) break;
    start = next;
  }
  if (docs === 0) docs = 1;
  if (docs > 1) {
    // A stream: Bun returns one element per document, so a null
    // element is exactly an empty (or explicit-null) document.
    const documents = Array.isArray(parsed) ? parsed : [parsed];
    if (documents.some((doc) => doc === null)) return "empty YAML document";
  } else {
    // One document: only the document itself being null (empty,
    // comment-only, or explicit `null`/`~`) is an empty file; a
    // sequence's null elements are data.
    if (parsed === null) return "empty YAML document";
  }
  // The text parsed (on scanText, the `---`-rewritten retry when it
  // fired, whose documents match the original's): a repeated mapping
  // key at one block or flow level is the same silent last-win as a
  // duplicate JSON key, so it refuses by key. The scan proves only the
  // shapes it can; anything else passes to the ceiling above.
  const dupKey = firstDuplicateYamlKey(scanText);
  return dupKey === null ? null : `duplicate mapping key ${JSON.stringify(dupKey)}`;
}

// CLI only: importing this module (tests pinning yamlLintVerdict) must not
// walk the tree or exit the process.
if (import.meta.main) {
  lintTree({
    label: "lint:yaml",
    kind: "YAML",
    noneHint: "(this tree's CI workflow is one)",
    isTarget: (name) => name.endsWith(".yml") || name.endsWith(".yaml"),
    parse: yamlLintVerdict,
  });
}
