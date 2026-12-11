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
const BRACKET_RE = new RegExp(`\\[\\s*["'` + "`" + `](${MISSING_ON_PHONE.join("|")})["'` + "`" + `]\\s*\\]`, "g");
// Destructuring an array method (`const { toSorted } = arr`) is a bare reference, not a member
// access, so MEMBER_RE misses it. `with` is excluded: `const { with } = obj` is a syntax error
// (reserved word) and `{ with: w }` renames an ordinary property, never an Array#with call.
const DESTRUCTURE_RE = /\{\s*(toSorted|toReversed|toSpliced|findLast|findLastIndex)\s*([,}:=])/g;

/** Blanks comments and string/template text (newlines kept), leaving code, including ${} holes. */
function codeOnly(src: string): string {
  // A mode stack, not one mode: a ${} hole is code inside a template, and inside it a
  // string, comment, regex or nested template must not end the hole early (a `}` in the
  // string `"}"` used to close the hole and hide the rest of the expression), and a
  // regex literal body must not start a string/comment/template either. `/` is a regex
  // only where a value cannot precede it (the usual heuristic on the last code token);
  // otherwise it is division and its operand stays code.
  type Frame =
    | { kind: "code"; tplBrace: boolean; braces: number }
    | { kind: "line" | "block" | "regex"; inClass: boolean }
    | { kind: "str"; q: string }
    | { kind: "tpl" };
  const stack: Frame[] = [{ kind: "code", tplBrace: false, braces: 0 }];
  let out = "";
  let i = 0;
  const top = (): Frame => stack[stack.length - 1]!;
  /** Whether a `/` here opens a regex: true at start or after an operator/open punctuation. */
  const regexAllowed = (): boolean => {
    for (let j = out.length - 1; j >= 0; j--) {
      const ch = out[j]!;
      if (ch === " " || ch === "\n" || ch === "\t" || ch === "\r") continue;
      if (ch === "+" || ch === "-") {
        // Postfix `++`/`--` end a value (division follows); a lone `+`/`-` is a binary or
        // unary operator (a regex may follow). ++a / b and a - -b read the same way.
        let k = j - 1;
        while (k >= 0 && (out[k] === " " || out[k] === "\n" || out[k] === "\t" || out[k] === "\r")) k--;
        return out[k] !== ch;
      }
      if (ch === "\"" || ch === "'") {
        // A closing quote ends a string/template value, so `/` is division. The quotes codeOnly
        // leaves in `out` for strings are only their delimiters, so this also covers template
        // ends (backtick) and strings whose last char was blanked.
        return false;
      }
      if (ch === "`") return false; // template end: a value, so `/` is division
      if (ch === ">") {
        // `>` is an operator (`a > /re/` is not valid JS, and a JSX tag end `</View>` is
        // punctuation), so a regex may follow either. But a `/` right after `<` is JSX
        // (`</View>`), never a regex open; see the `<` guard at the call site.
        return true;
      }
      if (ch === "/") return false; // just emitted a regex close: a value, so `/` is division
      if (/[A-Za-z0-9_$)\]]/.test(ch)) {
        // Identifier/number/`)`/`]` just ended: division. `return`-style keywords end a
        // statement, so a regex may follow them; read the word back.
        let k = j;
        while (k >= 0 && /[A-Za-z0-9_$]/.test(out[k]!)) k--;
        const word = out.slice(k + 1, j + 1);
        return /^(return|typeof|instanceof|in|of|new|delete|void|yield|await|case)$/.test(word);
      }
      return true;
    }
    return true;
  };
  while (i < src.length) {
    const c = src[i] ?? "";
    const d = src[i + 1] ?? "";
    const frame = top();
    if (frame.kind === "line") {
      out += c === "\n" ? "\n" : " ";
      i++;
      if (c === "\n") stack.pop();
      continue;
    }
    if (frame.kind === "block") {
      if (c === "*" && d === "/") { out += "  "; i += 2; stack.pop(); continue; }
      out += c === "\n" ? "\n" : " "; i++; continue;
    }
    if (frame.kind === "regex") {
      if (c === "\\") { out += "  "; i += 2; continue; }
      if (c === "[") frame.inClass = true;
      else if (c === "]") frame.inClass = false;
      else if (c === "/" && !frame.inClass) { out += "/"; i++; stack.pop(); continue; }
      if (c === "\n") { out += "\n"; i++; stack.pop(); continue; }
      out += " "; i++; continue;
    }
    if (frame.kind === "str") {
      if (c === "\\") { out += "  "; i += 2; continue; }
      if (c === frame.q) { out += c; i++; stack.pop(); continue; }
      if (c === "\n") { out += "\n"; i++; stack.pop(); continue; }
      out += " "; i++; continue;
    }
    if (frame.kind === "tpl") {
      if (c === "\\") { out += "  "; i += 2; continue; }
      if (c === "$" && d === "{") { out += "${"; i += 2; stack.push({ kind: "code", tplBrace: true, braces: 0 }); continue; }
      if (c === "`") { out += "`"; i++; stack.pop(); continue; }
      out += c === "\n" ? "\n" : " "; i++; continue;
    }
    // code frame
    if (c === "/" && d === "/") { out += "  "; i += 2; stack.push({ kind: "line", inClass: false }); continue; }
    if (c === "/" && d === "*") { out += "  "; i += 2; stack.push({ kind: "block", inClass: false }); continue; }
    // A `/` right after `<` (blanks aside) is a JSX closing tag, never a regex open:
    // regexAllowed sees `<` as an operator, so without this guard `</View>` blanks the
    // rest of the line as a regex body and hides every spelling after it.
    let jsxClose = false;
    if (c === "/") {
      let k = out.length - 1;
      while (k >= 0 && (out[k] === " " || out[k] === "\n" || out[k] === "\t" || out[k] === "\r")) k--;
      jsxClose = out[k] === "<";
    }
    if (c === "/" && !jsxClose && regexAllowed()) {
      // A regex/division ambiguity: emit the `/` itself, blank the body to the closing `/`
      // (flags stay), and only then check. `</View>` is JSX, not a regex open: a `/` right
      // after `<` (with only blanks between) never opens one. Regex bodies in this gate's
      // inputs never contain a newline outside a class, so one pass suffices; an unterminated
      // regex blanks to end-of-line, as the frame version did.
      let j = i + 1;
      let inClass = false;
      while (j < src.length) {
        const b = src[j]!;
        if (b === "\\") { j += 2; continue; }
        if (b === "[") inClass = true;
        else if (b === "]") inClass = false;
        else if (b === "/" && !inClass) break;
        else if (b === "\n") break;
        j++;
      }
      if (j < src.length && src[j] === "/") {
        out += "/" + " ".repeat(j - i - 1) + "/";
        i = j + 1;
        // Flags are identifiers: copy them verbatim so regexAllowed sees a value ending.
        while (i < src.length && /[A-Za-z]/.test(src[i]!)) { out += src[i]; i++; }
      } else {
        // No closing slash on this line: not a regex (division). Emit `/` and stay in code.
        out += "/"; i++;
      }
      continue;
    }
    if (c === '"' || c === "'") { out += c; i++; stack.push({ kind: "str", q: c }); continue; }
    if (c === "`") { out += "`"; i++; stack.push({ kind: "tpl" }); continue; }
    if (frame.kind === "code" && frame.tplBrace) {
      if (c === "{") frame.braces++;
      else if (c === "}") {
        if (frame.braces === 0) { out += c; i++; stack.pop(); continue; }
        frame.braces--;
      }
    }
    out += c; i++;
  }
  return out;
}

/** Start offset of every line in `text` (ascending, first is 0). Built once per text, shared across hits. */
function lineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === "\n") starts.push(i + 1);
  return starts;
}

/** 1-based line containing offset `idx`, by binary search over `starts` (never rescans the prefix per hit). */
function lineOf(starts: number[], idx: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    // lo + (hi-lo+1)/2, not (lo+hi+1)>>1: >> truncates to int32 and goes negative once lo+hi passes 2^31.
    const mid = lo + Math.floor((hi - lo + 1) / 2);
    if ((starts[mid] ?? 0) <= idx) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}

function phoneMissingHits(src: string): string[] {
  const clean = codeOnly(src);
  const hits: string[] = [];
  const cleanStarts = lineStarts(clean);
  for (const m of clean.matchAll(MEMBER_RE)) hits.push(`${lineOf(cleanStarts, m.index)}:${m[1]}`);
  for (const m of clean.matchAll(DESTRUCTURE_RE)) {
    // `{ toSorted }`, `{ toSorted, x }`, `{ toSorted = f }` and `{ toSorted: t }` (rename) all
    // bind the method itself. An object literal key `{ toSorted: 1 }` binds nothing, but the
    // gate cannot tell a literal from a pattern here, so it flags the rename form too: a
    // false positive on a literal is visible and fixable, a missed bind is a phone crash.
    void m[2];
    hits.push(`${lineOf(cleanStarts, m.index)}:${m[1]}`);
  }
  // Bracket access on the raw text: a string literal that merely quotes the spelling is the
  // one false positive left; no such literal exists on the phone today. codeOnly blanks
  // comments/strings but keeps every newline, so clean's line starts are src's too.
  for (const m of src.matchAll(BRACKET_RE)) hits.push(`${lineOf(cleanStarts, m.index)}:${m[1]}`);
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
  // Pin the exact hit (line:method), not just >0: a gate matching the wrong
  // method or the wrong line (e.g. reporting the bracket string's line for a
  // member access) passed the loose check while mislocating the fault.
  const expected: [string, string][] = [
    ["a.toSorted(c)", "1:toSorted"],
    ["a?.toReversed()", "1:toReversed"],
    ['a["toSpliced"](0, 1)', "1:toSpliced"],
    ["const f = a.findLast;", "1:findLast"],
    ["a.\nwith(0, 1)", "1:with"],
    ["a.findLastIndex(p)", "1:findLastIndex"],
    ["a[`toSorted`]()", "1:toSorted"],
    ['const r = /"/; a.toSorted()', "1:toSorted"],
    ["const r = /'/; a.toSorted()", "1:toSorted"],
    ["const r = /`/; a.toSorted()", "1:toSorted"],
    ['const s = `${"}" + a.toSorted()}`;', "1:toSorted"],
    ["const s = `${'}' + a.toSorted()}`;", "1:toSorted"],
    ["const s = `${a /* } */ + b.toSorted()}`;", "1:toSorted"],
    ["const s = `${a // }\n + b.toSorted()}`;", "2:toSorted"],
    // Division after a value must not open a regex and blank the rest of the line: post-inc/dec,
    // a string/template and a regex all end a value. A gate blanking from there on passed every
    // spelling after such a division on the same line (the escapes this pins).
    [`i++ / total; a.toSorted()`, "1:toSorted"],
    [`a-- / total; b.findLast()`, "1:findLast"],
    [`x = "str" / 2; a.toSorted()`, "1:toSorted"],
    [`x = 'str' / 2; a.toSorted()`, "1:toSorted"],
    [`x = \`tpl\` / 2; a.toSorted()`, "1:toSorted"],
    [`x = /re/ / 2; a.toSorted()`, "1:toSorted"],
    [`x = /re/g / 2; a.toSorted()`, "1:toSorted"],
    // JSX close: `</View>` ends the tag, not a regex that blanks the code after it.
    ["const row = <View>{items}</View>; const s = a.toSorted();", "1:toSorted"],
    ["<View>{/re/.test(s) ? a.toSorted() : null}</View>", "1:toSorted"],
    // A missing method pulled off an array by destructuring is a bare reference, like `a.findLast`.
    ["const { toSorted } = arr;", "1:toSorted"],
    ["const { toSorted: t } = arr;", "1:toSorted"], // rename still binds the method; see DESTRUCTURE_RE note
  ];
  for (const [s, hit] of expected) expect(phoneMissingHits(s), s).toEqual([hit]);
  const innocuous = [
    "// a.toSorted(c)",
    'const s = ".findLast("',
    "a.at(-1)",
    "obj.toSortedness()",
    "mywith(",
    "const r = /toSorted/; a.at(0)",
    "const r = /\"/; a.at(0)",
    "const x = a / b; c.at(0)",
    "const s = `.toSorted(`;",
    // Division/regex neighbours that stay division-or-regex, not a missed member:
    "const x = a / b; c.at(0)",
    "x = (a + b) / 2; c.at(0)",
    "x = arr[0] / 2; c.at(0)",
    "x = ++a / 2; c.at(0)",
    "x = a - -b; c.at(0)",
    "const r = /toSorted/; a.at(0)",
    "x = /a\\/b/.test(s) ? q.at(0) : q.at(1)",
    "<View>{/toSorted/.test(s) ? <Text>{s}</Text> : null}</View>",
    "const o = { toSortedness: 1 }; a.at(0)",
    "const o = { with: 1 }; a.at(0)",
    "const { with: w } = obj; w()",
  ];
  for (const s of innocuous) expect(phoneMissingHits(s)).toEqual([]);
});

test("hits on later lines report their exact line, not a wrapped int32 index", () => {
  // A hit past many lines exercises the binary search bounds; the wrong mid formula
  // would eventually search below 0 and report a line near the top of the file.
  const manyLines = "// filler\n".repeat(5_000) + "a.toSorted(c)\n";
  expect(phoneMissingHits(manyLines)).toEqual(["5001:toSorted"]);
});
