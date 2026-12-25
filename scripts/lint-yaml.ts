// Refuse any .yml or .yaml file that does not parse, repeats a mapping key, or holds an empty
// document (`bun run lint:yaml`, also a gate step). Syntax only: GitHub checks workflow keys.
// File discovery is in lint-tree.ts.
import { lintTree } from "./lint-tree";

/** True for the characters String.prototype.trim cuts, so lines are tested without a copy. */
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
const SCALAR_HDR_RE = /^[|>](?:[0-9]?[+-]?|[+-][0-9])[ \t]*(?:#.*)?$/;
const LEAD_WS_RE = /^[ \t]+/;
const DOC_START_RE = /^---(?:$|[ \t])/;
const DOC_END_RE = /^\.\.\.(?:$|[ \t])/;
const DOC_START_INLINE_RE = /^---[ \t]+\S/;
const DOC_START_LEAD_RE = /^[ \t]+/;
const HEX_OCT_RE = /^([+-]?)(0x[0-9a-fA-F]+|0o[0-7]+)$/;
const LEADING_ZEROS_RE = /^0+/;
const DECIMAL_KEY_RE = /^[+-]?(\d[0-9]*(\.[0-9]*)?|\.[0-9]+)([eE][+-]?[0-9]+)?$/;
const NODE_PREFIX_RE = /^[ \t]*(?:[&!][^ \t]*[ \t]+)*/;
const EXPLICIT_KEY_RE = /^\?(?:$|[ \t])/;
const LINE_BREAK_RE = /\r\n|\r|\n/;
/** Index of the node's first char: past leading blanks and any `&anchor` / `!tag` tokens. */
function nodeStart(s: string): number {
  return NODE_PREFIX_RE.exec(s)![0].length;
}

/** True when the node in `s` is a flow collection. A `{` or `[` later in the text belongs to a plain or quoted scalar. */
function isFlowNode(s: string): boolean {
  const c = s[nodeStart(s)];
  return c === "{" || c === "[";
}

/** Whether the node in `s` is a block scalar header, whose body follows on the next lines. */
function isBlockScalarHeader(s: string): boolean {
  return SCALAR_HDR_RE.test(s.slice(nodeStart(s)));
}

/**
 * Whether the character at `i` of flow text is a quote that opens a quoted scalar. One inside a
 * plain scalar, as in `{a: don't}`, does not.
 */
function opensQuote(s: string, i: number): boolean {
  if (s[i] !== '"' && s[i] !== "'") return false;
  for (let j = i; ; ) {
    let k = j;
    while (k > 0 && " \t\n".includes(s[k - 1]!)) k--;
    if (k === 0 || ",[{".includes(s[k - 1]!)) return true;
    // A key's colon needs a blank after it, unless the key is quoted or a collection.
    if (s[k - 1] === ":") return k < j || (k > 1 && "\"'}]".includes(s[k - 2]!));
    if (k === j) return false;
    // Step back over an anchor or tag; any other word is the start of a plain scalar.
    let word = k;
    while (word > 0 && !" \t\n,[]{}".includes(s[word - 1]!)) word--;
    if (s[word] !== "&" && s[word] !== "!") return false;
    j = word;
  }
}

/** True when `s[j]` is the `:` that ends an unquoted flow key: `{a:1}` holds the plain scalar `a:1`, not a key. */
function isFlowKeyColon(s: string, j: number): boolean {
  if (s[j] !== ":") return false;
  const next = s[j + 1];
  return next === undefined || " \t\n,[]{}".includes(next);
}

function isBlankLine(s: string): boolean {
  for (let i = 0; i < s.length; i++) if (!isTrimChar(s.charCodeAt(i))) return false;
  return true;
}

/**
 * The first repeated mapping key, or null; Bun.YAML silently keeps the last value. Call only
 * on text Bun.YAML accepted. It may miss a repeat but never invents one. Checked:
 *
 * - Block mappings: `key:` lines at one indent share a key set until a shallower line or a
 *   document marker. Each `- ` entry starts a new mapping at its content column. Block
 *   scalar bodies, quoted text and comments hold no keys.
 * - Flow mappings in value position, also inside sequences and across lines. Quoted keys
 *   compare decoded.
 *
 * Not checked: everything from the first explicit `? key` entry on, tab-indented lines, keys
 * spanning lines, and whatever follows a comment inside a flow node.
 */
function firstDuplicateYamlKey(text: string): string | null {
  const lines = text.split(LINE_BREAK_RE);
  // One entry per open block mapping.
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

  // Index past the quoted scalar at `i`, or -1 when it does not close within `s`.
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

  // The quoted scalar at `i` as [decoded value, index past it], or null when it does not
  // close within `s`.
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
          const cp = parseInt(s.slice(j + 2, j + 10), 16);
          // fromCodePoint throws past U+10FFFF; surrogates are not valid either.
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

  // Bun turns an unquoted key into a value and back into a string, so 01, 1.0, 0x1 and 0o1
  // are all "1". Do the same here. Hex and octal past 64 bits, and forms like 0b101 or 1_000,
  // stay as written.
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

  // The key in s[start, colon), folded, or null when it is empty or not a plain scalar.
  const plainKeyAt = (s: string, start: number, colon: number): string | null => {
    let raw = s.slice(start, colon).trim();
    if (raw === "") return null;
    // Drop one leading anchor or tag. `!!str` keeps the key as written.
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

  // Scans one flow mapping, starting just past its `{`. Returns [repeated key or null, index
  // past the matching `}`]; the index is s.length when the mapping does not close within `s`.
  const flowDup = (s: string, start: number): [string | null, number] => {
    const seen = new Set<string>();
    let i = start;
    let expectKey = true;
    while (i < s.length) {
      const c = s[i]!;
      if (c === "#") return [null, s.length]; // the rest is not checked
      if (expectKey) {
        if (c === " " || c === "\t" || c === "," || c === "\n") {
          i++;
          continue;
        }
        if (c === "}") return [null, i + 1];
        // A collection as key: skip it whole.
        if (c === "{" || c === "[") {
          const closer = c === "{" ? "}" : "]";
          let depth = 0;
          while (i < s.length) {
            const d = s[i]!;
            if (opensQuote(s, i)) {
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
          while (j < s.length && s[j] !== "," && s[j] !== "}" && s[j] !== "{" && !isFlowKeyColon(s, j)) {
            if (s[j] === "#" && j > i && (s[j - 1] === " " || s[j - 1] === "\t")) return [null, s.length];
            j++;
          }
          if (s[j] === ":") {
            colon = j;
            key = plainKeyAt(s, i, j);
          } else key = null;
          i = j;
        }
        if (colon === -1) return [null, s.length];
        if (key !== null) {
          if (seen.has(key)) return [key, i];
          seen.add(key);
        }
        i = colon + 1;
        expectKey = false;
        continue;
      }
      // In a value from here on.
      if (opensQuote(s, i)) {
        const q = skipQuoted(s, i);
        if (q < 0) return [null, s.length];
        i = q;
        continue;
      }
      if (c === "{" || c === "[") {
        if (c === "{") {
          const [inner, stop] = flowDup(s, i + 1);
          if (inner !== null) return [inner, stop];
          i = stop;
          continue;
        }
        // A sequence: scan the mappings in it.
        let depth = 0;
        while (i < s.length) {
          const d = s[i]!;
          if (opensQuote(s, i)) {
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
    return [null, s.length];
  };

  // The first repeated key in the flow mappings of `rest`, the text after a `key:`, `- ` or
  // `---`, starting at `from`. Only a `{` after a blank, `[` or `,` opens a mapping.
  const valueFlowDupFrom = (rest: string, from: number): string | null => {
    for (let i = from; i < rest.length; i++) {
      const c = rest[i]!;
      if (c === "#") return null; // comment before any flow group
      if (opensQuote(rest, i)) {
        const q = skipQuoted(rest, i);
        if (q < 0) return null;
        i = q - 1;
        continue;
      }
      if (c === "{") {
        if (i === from || rest[i - 1] === " " || rest[i - 1] === "\t" || rest[i - 1] === "[" || rest[i - 1] === ",") {
          const [dup, stop] = flowDup(rest, i + 1);
          if (dup !== null) return dup;
          i = stop - 1;
        }
        continue; // mid-scalar `{`: plain text, not flow
      }
      if (c === "[") {
        if (i === from || rest[i - 1] === " " || rest[i - 1] === "\t") {
          let j = i + 1;
          let depth = 1;
          while (j < rest.length && depth > 0) {
            const d = rest[j]!;
            if (d === "#") return null;
            if (opensQuote(rest, j)) {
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

  // Counts the `{` and `[` still open at the end of `s`, from index `from` and depth `depth0`,
  // outside quotes and comments. Returns [depth, index to resume from once more lines are
  // appended]: the start of an unclosed quote, or Infinity after a comment.
  const flowOpenDepthScan = (s: string, from: number, depth0: number): [number, number] => {
    let depth = depth0;
    for (let i = from; i < s.length; i++) {
      const c = s[i]!;
      if (opensQuote(s, i)) {
        const q = skipQuoted(s, i);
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

  // Index of the first `{` or `[` outside quotes, or -1.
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

  // Inside a block scalar: the indent its body must exceed. -1: not in one. -2: a scalar at
  // the document root, whose body may start at column 0.
  let scalarIndent = -1;
  // The line and column where a flow node that spans lines opened, or -1.
  let flowStartLine = -1;
  let flowStartCol = 0; // column (index into the line) where the flow opener sits

  let lineIdx = 0;
  // A quoted scalar left open on line `lineIdx`: advance to the line that
  // closes it, so its text is never read as keys. False when `node` is not one.
  const skipOpenQuote = (node: string): boolean => {
    const at = nodeStart(node);
    const quote = node[at];
    if ((quote !== '"' && quote !== "'") || skipQuoted(node, at) >= 0) return false;
    do lineIdx++;
    while (lineIdx < lines.length && skipQuoted(quote + lines[lineIdx]!, 0) < 0);
    return true;
  };

  for (; lineIdx < lines.length; lineIdx++) {
    const line = lines[lineIdx]!;
    if (dup !== null) return dup;
    let indent = 0;
    while (indent < line.length && line[indent] === " ") indent++;
    const body = line.slice(indent);
    const blank = isBlankLine(body);
    // Continuation of a flow node: join its lines, scan them as one, and resume after them.
    if (flowStartLine >= 0) {
      const marker = indent === 0 && MARKER_RE.test(body);
      if (marker) {
        flowStartLine = -1; // cut off by a document marker, which is handled below
      } else {
        let joined = lines[flowStartLine]!.slice(flowStartCol);
        const op0 = flowOpenerIndex(joined);
        if (op0 > 0) joined = joined.slice(op0);
        let endLine = flowStartLine;
        let [depth, resume] = flowOpenDepthScan(joined, 0, 0);
        while (endLine + 1 < lines.length && depth > 0) {
          const next = lines[endLine + 1]!;
          if (DOC_START_RE.test(next)) break;
          if (DOC_END_RE.test(next)) break;
          joined += "\n" + next;
          endLine++;
          if (resume === Infinity) continue; // a comment ended the walk: the depth is final, but its lines still belong to the node
          [depth, resume] = flowOpenDepthScan(joined, resume, depth);
        }
        if (depth === 0) {
          const d = joined.startsWith("{") ? flowDup(joined, 1)[0] ?? valueFlowDup(joined) : valueFlowDup(joined);
          if (d !== null) return d;
        }
        flowStartLine = -1;
        lineIdx = endLine;
        continue;
      }
    }
    // A document marker ends every block scalar.
    if (scalarIndent >= 0) {
      const marker = indent === 0 && MARKER_RE.test(body);
      if (!marker && (blank || indent > scalarIndent)) continue;
      scalarIndent = -1;
    } else if (scalarIndent === -2) {
      const marker = indent === 0 && MARKER_RE.test(body);
      if (!marker) continue;
      scalarIndent = -1;
    }
    if (blank) continue;
    // A new document. Its content may start on the marker line.
    if (indent === 0 && MARKER_RE.test(body)) {
      levels.length = 0;
      scalarIndent = -1;
      flowStartLine = -1;
      const rest = body.slice(3);
      const restTrim = rest.trim();
      if (restTrim !== "") {
        if (isBlockScalarHeader(restTrim)) {
          scalarIndent = -2; // document-root scalar: column 0 is already content
          continue;
        }
        const restVal = rest.replace(LEAD_WS_RE, "");
        if (skipOpenQuote(restVal)) continue;
        const flowRest = isFlowNode(restVal);
        if (flowRest) {
          const d = valueFlowDup(restVal);
          if (d !== null) return d;
        }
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
    if (line[indent] === "\t") continue;

    // The key's column: each `- ` moves it right, past any extra spaces.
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

    // An explicit key may span lines and nests its value: the rest is not checked.
    if (EXPLICIT_KEY_RE.test(rest)) return null;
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
      const d = valueFlowDup(rest);
      if (d !== null) return d;
      if (flowOpenDepth(rest) > 0) {
        flowStartLine = lineIdx;
        flowStartCol = indent + (body.length - rest.length);
      }
      continue;
    }
    // `-` or `-x` holds no key, but `-1: a` does.
    if (rest.startsWith("-")) {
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

    // The key ends at the first `:` followed by a blank or the line end, outside quotes.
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
      // A continued plain scalar: a shallower line still ends deeper mappings.
      while (levels.length > 0 && levels[levels.length - 1]!.indent > indent) levels.pop();
    }

    if (skipOpenQuote(colon === -1 ? rest : value)) continue;

    // A block scalar header, as this key's value or alone on the line.
    if (isBlockScalarHeader(colon === -1 ? rest : value)) {
      // A header alone on its line is indented itself, so its body is measured from the mapping around it.
      scalarIndent = key !== null ? col : freshMap ? indent : (levels[levels.length - 1]?.indent ?? (indent === 0 ? -2 : indent));
      continue;
    }
    const flowVal = isFlowNode(value);
    const first = value[nodeStart(value)];
    // Every deeper line continues a plain value, even one that starts with a bracket.
    if (key !== null && !flowVal && first !== undefined && !"&!#".includes(first)) {
      scalarIndent = col;
      continue;
    }
    if (flowVal) {
      const d = valueFlowDup(value);
      if (d !== null) return d;
    }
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

/** What is wrong with one file's text, or null. Throws when it does not parse. */
export function yamlLintVerdict(text: string): string | null {
  // Bun.YAML refuses block content on the marker line ("--- a: 1"), which is valid YAML. On a
  // parse error, move such content to the next line and retry. Block scalar bodies are
  // indented, so they are not touched.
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
  // Count the documents. Bun returns an array for a stream and also for one document that is a
  // sequence; only in a stream does a null element mean an empty document. `---` starts a
  // document, except that content before the first one already did. A leading `...` leaves an
  // empty first document; a trailing one starts nothing.
  let docs = 0;
  let seenContent = false;
  let afterEnd = false;
  const len = scanText.length;
  let start = 0;
  // The parser drops one leading BOM.
  const bom0 = scanText.charCodeAt(0) === 0xfeff ? 1 : 0;
  // Positions of the next LF and CR, so files with one kind are not searched again per line.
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
    // The line is [start, end). It ends at LF, CR or CRLF, as in the parser.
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
    // A marker is "---" or "..." at column 0, then a blank or the line end.
    const mStart = start === 0 ? bom0 : start;
    if (end - mStart >= 3) {
      const c0 = scanText.charCodeAt(mStart);
      const c1 = scanText.charCodeAt(mStart + 1);
      const c2 = scanText.charCodeAt(mStart + 2);
      const after = mStart + 3;
      if ((c0 === 0x2d && c1 === 0x2d && c2 === 0x2d) || (c0 === 0x2e && c1 === 0x2e && c2 === 0x2e)) {
        if (after === end || scanText.charCodeAt(after) === 0x20 || scanText.charCodeAt(after) === 0x09) {
          if (c0 === 0x2d) {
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
    // Blank lines, comments and directives start no document.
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
    const documents = Array.isArray(parsed) ? parsed : [parsed];
    if (documents.some((doc) => doc === null)) return "empty YAML document";
  } else {
    if (parsed === null) return "empty YAML document";
  }
  const dupKey = firstDuplicateYamlKey(scanText);
  return dupKey === null ? null : `duplicate mapping key ${JSON.stringify(dupKey)}`;
}

// Tests import this module.
if (import.meta.main) {
  lintTree({
    label: "lint:yaml",
    kind: "YAML",
    isTarget: (name) => name.endsWith(".yml") || name.endsWith(".yaml"),
    parse: yamlLintVerdict,
  });
}
