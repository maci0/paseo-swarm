import { mock } from "bun:test";
mock.module("react-native", () => ({
  AccessibilityInfo: { isReduceMotionEnabled: async () => false, addEventListener: () => ({ remove() {} }) },
  Animated: { Value: class {}, View: () => null, loop: () => ({ start() {}, stop() {} }), timing: () => ({}) },
  Easing: { linear: (v: number) => v }, Image: () => null, Keyboard: { addListener: () => ({ remove() {} }) },
  Linking: { openURL: async () => {} }, Platform: { OS: "ios", select: (o: Record<string, string>) => o.ios ?? o.default },
  Pressable: () => null, Text: (p: unknown) => p, TextInput: () => null, AppState: { currentState: "active", addEventListener: () => ({ remove() {} }) }, View: (p: unknown) => p,
}));
// graph.tsx imports ScrollView from the ui package; without this stub its import
// fails when this file runs alone (`bun test tests/hermes.test.ts`).
mock.module("@getpaseo/plugin/client/ui", () => pluginUiStub)
mock.module("@getpaseo/plugin/client", () => pluginClientStub)
import { afterAll, expect, test } from "bun:test";
import { createRequire } from "node:module";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pluginClientStub, pluginUiStub, scratchRoot, sweepScratch, waitFor } from "./scratch";

afterAll(() => sweepScratch());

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
// On blanked code the quoted name is spaces between its delimiters (`a["  "]`); this matches
// that shape and phoneMissingHits lifts the name from the raw text at the same offset.
const BRACKET_RE = new RegExp(`\\[\\s*["'` + "`" + `]\\s*["'` + "`" + `]\\s*\\]`, "g");
const BRACKET_STICKY = /\[\s*["'`]\s*(toSorted|toReversed|toSpliced|findLast|findLastIndex|with)\s*["'`]\s*\]/y;
// Destructuring an array method (`const { toSorted } = arr`) binds the method itself, so
// MEMBER_RE (member access only) misses it. `with` is excluded: `const { with } = obj` is a syntax error
// (reserved word) and `{ with: w }` renames an ordinary property, never an Array#with call.
// The prefix is `{` or `,` so a later property (`const { x, toSorted } = arr`, a parameter or
// `for-of` pattern) is caught too; a comma alone is not enough (a call argument `f(a, toSorted)`
// is a bare variable, and its `)` is outside the follow class, so it stays clean). Nested
// patterns (`const { a: { toSorted } }`) re-enter through their own `{`.
const DESTRUCTURE_RE = /(?:\{\s*|,\s*)(toSorted|toReversed|toSpliced|findLast|findLastIndex)\s*([,}:=])/g;
// Identifier escapes: `a.to\u0053orted()` and `a["to\u0053orted"]()` are valid JS
// naming the gated method, so the literal lanes above missed them whole (and
// `couldBePhoneHit` short-circuited before the folder ran). The escape lane runs
// on `clean` for member spellings (codeOnly keeps identifier text, blanks string
// bodies) and on raw `src` for brackets (the clean lane's blanks hide the escape);
// both decode `\uXXXX`/`\u{...}` and re-test the decoded name, so spelling, line
// and method stay exact. The sticky forms match at an offset without slicing;
// every use sets lastIndex first.
const IDENT_ESCAPE_STICKY = /(?:\.|\?\.)\s*((?:[A-Za-z_$][A-Za-z0-9_$]*|\\u(?:[0-9a-fA-F]{4}|\{[0-9a-fA-F]+\}))+)(\s*(?:\(|\[|\.|;|,|\)|\]))/y;
const BRACKET_ESCAPE_STICKY = /\[\s*["'`]([^"'`\]\n]*?)["'`]\s*\]/y;

/** Decode `\uXXXX`/`\u{...}` escapes in an identifier or quoted name; null on a malformed escape. */
function decodeIdentEscapes(raw: string): string | null {
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] !== "\\") { out += raw[i]; continue; }
    if (raw[i + 1] !== "u") return null;
    if (raw[i + 2] === "{") {
      const close = raw.indexOf("}", i + 3);
      if (close === -1) return null;
      const cp = Number.parseInt(raw.slice(i + 3, close), 16);
      if (!Number.isFinite(cp)) return null;
      try { out += String.fromCodePoint(cp); } catch { return null; }
      i = close;
    } else {
      const h = raw.slice(i + 2, i + 6);
      if (!/^[0-9a-fA-F]{4}$/.test(h)) return null;
      out += String.fromCharCode(Number.parseInt(h, 16));
      i += 5;
    }
  }
  return out;
}
// phoneFiles tests every directory entry against this; hoisted so the literal is not
// recompiled per entry in the walk.
const PHONE_FILE_RE = /\.tsx?$/;
// codeOnly's per-scan regexes: tested per `/` and `<` over every phone file, so compiled
// once here instead of per codeOnly call (a fresh literal per call was the same shape the
// MEMBER_RE/PHONE_FILE_RE hoists above already removed). None carries `g`/`y`, so sharing
// one instance across calls has no lastIndex cursor to poison.
const IDENT_CHAR = /[A-Za-z0-9_$]/;
const IDENT_OR_CLOSE = /[A-Za-z0-9_$)\]]/;
const STATEMENT_KEYWORD = /^(return|typeof|instanceof|in|of|new|delete|void|yield|await|case)$/;
const ID_START = /^[A-Za-z_$]$/;
const NAME_PREFIX = /^[A-Za-z0-9_$.-]*/;
const GENERIC_PARAM = /^[A-Za-z0-9_$.-]*\s*[,=]/;
const GENERIC_EXTENDS = /^[A-Za-z0-9_$.-]*\s+extends\b/;
const GENERIC_CALL = /^[A-Za-z0-9_$.-]*\s*>\s*[(]/;
const NAME_GAP = /^[A-Za-z0-9_$.-]*[\s/{]/;
const UPPER_START = /^[A-Z_$]$/;
const LOWER_START = /^[a-z_$]$/;
const VALUE_END = /[A-Za-z0-9_$)\]]/;
const AFTER_VALUE_KEYWORD = /^(return|typeof|instanceof|in|of|new|delete|void|yield|await|case|throw|else|do)$/;
const ALPHA_CHAR = /[A-Za-z]/;
// phoneBracketExprHits/foldKey lane: sticky forms match at an offset without
// slicing the suffix (per char in the old loop, ~file-size bytes copied per
// probe) and without recompiling the keyword/id literals per iteration.
// Every use sets lastIndex first, so sharing one instance is safe.
const WS_ANY = /\s/;
const FOLD_ID_STICKY = /[A-Za-z_$][A-Za-z0-9_$]*/y;
const FOLD_DIGITS_STICKY = /\d+/y;
const KW_STICKY = /(?:const|let|var)\s+/y;
const ID_STICKY = /([A-Za-z_$][A-Za-z0-9_$]*)/y;

/** Blanks comments and string/template text (newlines kept), leaving code, including ${} holes. */
function codeOnly(src: string): string {
  // Paired-closer memo per tag name: the lowercase-`<` test below searched
  // indexOf for the closer (or EOF) at EVERY `<`, rescanning the suffix per
  // hit (quadratic in unmatched lowercase angles). Memo value is the first
  // closer index at/after the last searched position; a probe at `pos` hits
  // iff that closer is >= pos - exact, as indexOf returns the earliest match.
  const closerMemo = new Map<string, number>();
  const hasCloser = (name: string, pos: number): boolean => {
    const hit = closerMemo.get(name);
    if (hit !== undefined && hit >= pos) return true;
    const found = src.indexOf("</" + name + ">", Math.max(pos, hit === undefined ? pos : hit + 1));
    closerMemo.set(name, found);
    return found >= pos;
  };
  // A mode stack, not one mode: a ${} hole is code inside a template, and inside it a
  // string, comment, regex or nested template must not end the hole early (a `}` in the
  // string `"}"` used to close the hole and hide the rest of the expression), and a
  // regex literal body must not start a string/comment/template either. `/` is a regex
  // only where a value cannot precede it (the usual heuristic on the last code token);
  // otherwise it is division and its operand stays code.
  type Frame =
    | { kind: "code"; tplBrace: boolean; braces: number }
    | { kind: "line" | "block" }
    | { kind: "str"; q: string }
    | { kind: "tpl" }
    | { kind: "jsxText" }
    | { kind: "jsxTag"; closing: boolean };
  const stack: Frame[] = [{ kind: "code", tplBrace: false, braces: 0 }];
  let out = "";
  let i = 0;
  const srcLen = src.length;
  const top = (): Frame => stack[stack.length - 1]!;
  /**
   * JSX mode, tracked off the last significant code char in `out`: a `<` that opens a tag or
   * fragment (`<Name`, `</Name`, `<>`) pushes jsxTag, and a `>` that closed it pushes jsxText,
   * where `'`/`"`/backtick are literal text ("narrator's", "don't") and `{` re-enters code as a
   * tplBrace hole. Closer `</` pops back to the parent text (or code at the root); a self-close
   * `/>` pops to the parent text without a closer. A `<` after a value (comparison, shift,
   * generic arguments) never opens a tag, so ordinary code keeps the string handling above.
   * `out` blanks string/comment bodies to spaces but keeps delimiters, so a `<`/`>` inside a
   * string, comment or template text is already blank and cannot mint a tag here.
   */
  const lastCodeChar = (): string => {
    for (let j = out.length - 1; j >= 0; j--) {
      const ch = out[j]!;
      if (ch !== " " && ch !== "\n" && ch !== "\t" && ch !== "\r") return ch;
    }
    return "";
  };
  const lastCodeWord = (): string => {
    let k = out.length - 1;
    while (k >= 0 && (out[k] === " " || out[k] === "\n" || out[k] === "\t" || out[k] === "\r")) k--;
    let s = k;
    while (s >= 0 && IDENT_CHAR.test(out[s]!)) s--;
    return out.slice(s + 1, k + 1);
  };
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
      if (IDENT_OR_CLOSE.test(ch)) {
        // Identifier/number/`)`/`]` just ended: division. `return`-style keywords end a
        // statement, so a regex may follow them; read the word back.
        let k = j;
        while (k >= 0 && IDENT_CHAR.test(out[k]!)) k--;
        const word = out.slice(k + 1, j + 1);
        return STATEMENT_KEYWORD.test(word);
      }
      return true;
    }
    return true;
  };
  while (i < srcLen) {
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
    if (frame.kind === "jsxText") {
      // Text is literal: quotes/backticks start no string, and a `.toSorted` spelling in prose
      // is blanked with the rest. `{` is an expression hole (code, so member access counts);
      // `</` closes this element, `<` opens a child. The tag name itself stays code so a
      // member spelling there still reads honestly.
      if (c === "{") { out += c; i++; stack.push({ kind: "code", tplBrace: true, braces: 0 }); continue; }
      if (c === "<" && d === "/") { out += "</"; i += 2; stack.push({ kind: "jsxTag", closing: true }); continue; }
      if (c === "<") { out += c; i++; stack.push({ kind: "jsxTag", closing: false }); continue; }
      out += c === "\n" ? "\n" : " "; i++; continue;
    }
    if (frame.kind === "jsxTag") {
      // Inside `<...>`: attribute strings/comments behave as code (`title=".toSorted"` stays
      // blank), `{...}` holes are code, and `>` ends the tag — into text for an opener (whose
      // element now has children), back to the parent for a closer. A `/>` self-close pops to
      // the parent text without opening children.
      if (c === "/" && d === ">") {
        // Self-close: pop only the tag; the parent text (or code, at the root) resumes.
        out += "/>"; i += 2; stack.pop();
        continue;
      }
      if (c === ">") {
        out += c; i++; stack.pop();
        if (frame.closing) {
          // The closed element's own text frame sits below its closer: pop it too, resuming
          // the parent text (or code when the outermost element closed).
          if (top()?.kind === "jsxText") stack.pop();
        } else {
          stack.push({ kind: "jsxText" });
        }
        continue;
      }
      if (c === "{") { out += c; i++; stack.push({ kind: "code", tplBrace: true, braces: 0 }); continue; }
      if (c === "/" && d === "/") { out += "  "; i += 2; stack.push({ kind: "line" }); continue; }
      if (c === "/" && d === "*") { out += "  "; i += 2; stack.push({ kind: "block" }); continue; }
      if (c === '"' || c === "'") { out += c; i++; stack.push({ kind: "str", q: c }); continue; }
      if (c === "`") { out += "`"; i++; stack.push({ kind: "tpl" }); continue; }
      out += c; i++; continue;
    }
    // code frame
    if (c === "/" && d === "/") { out += "  "; i += 2; stack.push({ kind: "line" }); continue; }
    if (c === "/" && d === "*") { out += "  "; i += 2; stack.push({ kind: "block" }); continue; }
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
      while (j < srcLen) {
        const b = src[j]!;
        if (b === "\\") { j += 2; continue; }
        if (b === "[") inClass = true;
        else if (b === "]") inClass = false;
        else if (b === "/" && !inClass) break;
        else if (b === "\n") break;
        j++;
      }
      if (j < srcLen && src[j] === "/") {
        out += "/" + " ".repeat(j - i - 1) + "/";
        i = j + 1;
        // Flags are identifiers: copy them verbatim so regexAllowed sees a value ending.
        while (i < srcLen && ALPHA_CHAR.test(src[i]!)) { out += src[i]; i++; }
      } else {
        // No closing slash on this line: not a regex (division). Emit `/` and stay in code.
        out += "/"; i++;
      }
      continue;
    }
    if (c === '"' || c === "'") { out += c; i++; stack.push({ kind: "str", q: c }); continue; }
    if (c === "`") { out += "`"; i++; stack.push({ kind: "tpl" }); continue; }
    if (c === "<") {
      // A tag/fragment open (`<Name`, `</Name`, `<>`) enters JSX mode; a `<` after a value
      // (comparison, shift, generic arguments) stays an operator. The name after `<`/`</`
      // may be a member (`<Foo.Bar`), which the tag scan leaves as code. `<=` is never a tag.
      // Lowercase: a dot/hyphen in the name, an attribute-like gap, a `/`/`{` before `>`, or a
      // paired closer later in the file (`<div>...</div>`); a bare word with none of these
      // (`<number>`, generic `<T>`) is a TS type angle, not a tag — its `>` must not open text.
      // Only `/`, `>` or an identifier start can open a tag/fragment: `< `, `<=`, `<1`, `<<`
      // are operators. Skip the slice+match+4 regexes entirely for those (the common case
      // in comparisons/generics code), instead of running them to a guaranteed false.
      if (d !== "/" && d !== ">" && !ID_START.test(d)) { out += c; i++; continue; }
      const after = src.slice(i + 1, i + 40);
      const name = after.match(NAME_PREFIX)?.[0] ?? "";
      const open =
        d === "/"
          ? ID_START.test(src[i + 2] ?? "")
          : d === ">"
            ? true
            : // A generic parameter list (`<T>`, `<T,>`, `<T extends U>`) is not a tag: after its
              // `>` comes `(` (params), an operator, or a value — never text/`{` children and
              // never a closer naming it. A paired uppercase element keeps its closer check below.
              !GENERIC_PARAM.test(after) &&
              !GENERIC_EXTENDS.test(after) &&
              !(UPPER_START.test(d) && GENERIC_CALL.test(after)) &&
              (UPPER_START.test(d) ||
              (LOWER_START.test(d) &&
                (name.includes(".") ||
                  name.includes("-") ||
                  NAME_GAP.test(after) ||
                  hasCloser(name, i + 1 + name.length))));
      if (open) {
        const prev = lastCodeChar();
        const word = lastCodeWord();
        const afterValue =
          VALUE_END.test(prev) &&
          !AFTER_VALUE_KEYWORD.test(word);
        if (!afterValue) {
          out += "<"; i++;
          if (d === "/") {
            out += "/"; i++;
            stack.push({ kind: "jsxTag", closing: true });
          } else {
            stack.push({ kind: "jsxTag", closing: false });
          }
          continue;
        }
      }
    }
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
  for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) starts.push(i + 1);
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

/** Reveal bound for a bug-planted NaN counter: positive shown capped at len, else 0 (NaN reads as 0, never as NaN). */
function revealBound(shown: number, len: number): number {
  return shown > 0 ? Math.min(shown, len) : 0;
}

type ConstStr = { kind: "str"; v: string } | { kind: "arr"; v: (string | null)[] };

/** Decode one quoted literal at `i` in `src` (single/double/template without `${}`); null when it is not a plain literal or carries an interpolation. */
function decodeLitAt(src: string, i: number): { v: string; end: number; tmpl: boolean } | null {
  const q = src[i];
  if (q !== '"' && q !== "'" && q !== "`") return null;
  let v = "";
  for (let j = i + 1; j < src.length; j++) {
    const c = src[j]!;
    if (c === q) return { v, end: j + 1, tmpl: q === "`" };
    if (c === "\\") {
      const n = src[j + 1];
      if (n === undefined) return null;
      if (n === "n") v += "\n";
      else if (n === "t") v += "\t";
      else if (n === "r") v += "\r";
      else if (n === "b") v += "\b";
      else if (n === "f") v += "\f";
      else if (n === "v") v += "\v";
      else if (n === "0") v += "\0";
      else if (n === "x") {
        const h = src.slice(j + 2, j + 4);
        if (!/^[0-9a-fA-F]{2}$/.test(h)) return null;
        v += String.fromCharCode(parseInt(h, 16)); j += 2;
      } else if (n === "u") {
        if (src[j + 2] === "{") {
          const close = src.indexOf("}", j + 3);
          if (close === -1) return null;
          const cp = parseInt(src.slice(j + 3, close), 16);
          if (!Number.isFinite(cp)) return null;
          try { v += String.fromCodePoint(cp); } catch { return null; }
          j = close;
        } else {
          const h = src.slice(j + 2, j + 6);
          if (!/^[0-9a-fA-F]{4}$/.test(h)) return null;
          v += String.fromCharCode(parseInt(h, 16)); j += 4;
        }
      } else if (n === "\n") { /* line continuation */ }
      else v += n;
      j++;
    } else if (c === "$" && src[j + 1] === "{" && q === "`") return null;
    else if (c === "\n" && q !== "`") return null;
    else v += c;
  }
  return null;
}

function skipWs(src: string, i: number): number {
  while (i < src.length && WS_ANY.test(src[i]!)) i++;
  return i;
}

/** Constant-foldable bracket key at `src[i]` (a `+` chain of literals, identifiers bound to literals/arrays, and `arr[idx]` reads); null when not foldable. */
function foldKey(src: string, i: number, env: Map<string, ConstStr>, depth: number): { v: string; end: number } | null {
  if (depth > 6) return null;
  let pos = skipWs(src, i);
  let acc: string | null = null;
  for (;;) {
    pos = skipWs(src, pos);
    const lit = decodeLitAt(src, pos);
    if (lit) { acc = (acc ?? "") + lit.v; pos = lit.end; }
    else {
      FOLD_ID_STICKY.lastIndex = pos;
      const idm = FOLD_ID_STICKY.exec(src);
      if (!idm) return null;
      const name = idm[0];
      let p = pos + name.length;
      const qq = skipWs(src, p);
      if (src[qq] === "[") {
        const arr = env.get(name);
        if (!arr || arr.kind !== "arr") return null;
        let r = skipWs(src, qq + 1);
        let idx: number | null = null;
        if (src.charCodeAt(r) >= 48 && src.charCodeAt(r) <= 57) { FOLD_DIGITS_STICKY.lastIndex = r; const nm = FOLD_DIGITS_STICKY.exec(src)!; idx = Number(nm[0]); r += nm[0].length; }
        else {
          const il = decodeLitAt(src, r);
          if (il && il.v.trim() !== "" && String(Number(il.v)) === il.v) { idx = Number(il.v); r = il.end; }
          else return null;
        }
        r = skipWs(src, r);
        if (src[r] !== "]") return null;
        const el = arr.v[idx as number];
        if (typeof el !== "string") return null;
        acc = (acc ?? "") + el; pos = r + 1;
      } else {
        const bound = env.get(name);
        if (!bound || bound.kind !== "str") return null;
        acc = (acc ?? "") + bound.v; pos = p;
      }
    }
    pos = skipWs(src, pos);
    if (src[pos] === "+") { pos++; continue; }
    break;
  }
  return acc === null ? null : { v: acc, end: pos };
}

/** Bracket keys built from pieces (`a["to" + "Sorted"]`, `a[key]` where `key` is bound to a literal, `a[parts[0] + parts[1]]`): fold constant string expressions in `src` and flag any gated method name. Runs on raw src so string contents are visible; the `clean` bracket lane above already covers the plain quoted spelling. */
function phoneBracketExprHits(src: string): string[] {
  const hits: string[] = [];
  // Track simple bindings in source order: `const k = "toSorted"`, `let p = ["to","Sorted"]`,
  // `q = k` (alias). Deliberately no flow analysis: a re-bound name keeps its latest literal,
  // so a reassignment to a non-literal drops the binding instead of guessing.
  const env = new Map<string, ConstStr>();
  // Line starts built lazily on the first bracket hit: a hit paid
  // slice(0, i).split("\n") (copy + one array per line) per hit before.
  let starts: number[] | null = null;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!;
    if (ch === '"' || ch === "'" || ch === "`") {
      const lit = decodeLitAt(src, i);
      if (lit) { i = lit.end - 1; continue; }
    }
    if (ch === "/" && src[i + 1] === "/") { const e = src.indexOf("\n", i); i = e === -1 ? src.length : e; continue; }
    if (ch === "/" && src[i + 1] === "*") { const e = src.indexOf("*/", i + 2); i = e === -1 ? src.length : e + 1; continue; }
    if (ch === "[") {
      const folded = foldKey(src, i + 1, env, 0);
      if (folded) {
        const close = skipWs(src, folded.end);
        if (src[close] === "]") {
          for (const name of MISSING_ON_PHONE) {
            if (folded.v === name) {
              starts ??= lineStarts(src);
              hits.push(`${lineOf(starts, i)}:${name}`);
            }
          }
        }
      }
      continue;
    }
    let p = i;
    KW_STICKY.lastIndex = p;
    const kw = KW_STICKY.exec(src);
    if (kw) p += kw[0].length;
    ID_STICKY.lastIndex = p;
    const idm = ID_STICKY.exec(src);
    if (!idm) continue;
    const name = idm[1]!;
    if (i > 0 && src[i - 1] === ".") continue;
    let q = skipWs(src, p + name.length);
    if (src[q] !== "=" || src[q + 1] === "=" || src[q + 1] === ">") continue;
    q = skipWs(src, q + 1);
    // Fold first: a joined RHS (`"to" + "Sorted"`) must carry the joined key, not
    // stop at its first literal and bind the fragment.
    if (src[q] !== "[") {
      const foldedRhs = foldKey(src, q, env, 0);
      if (foldedRhs) { env.set(name, { kind: "str", v: foldedRhs.v }); i = foldedRhs.end - 1; continue; }
    }
    const lit = decodeLitAt(src, q);
    if (lit) { env.set(name, { kind: "str", v: lit.v }); i = lit.end - 1; continue; }
    if (src[q] === "[") {
      const elems: (string | null)[] = [];
      let r = q + 1;
      let ok = true;
      for (;;) {
        r = skipWs(src, r);
        if (src[r] === "]") { r++; break; }
        const e = decodeLitAt(src, r);
        if (e) { elems.push(e.v); r = skipWs(src, e.end); }
        else { elems.push(null); while (r < src.length && src[r] !== "," && src[r] !== "]") r++; }
        r = skipWs(src, r);
        if (src[r] === ",") { r++; continue; }
        if (src[r] === "]") { r++; break; }
        ok = false; break;
      }
      if (ok) env.set(name, { kind: "arr", v: elems });
      else env.delete(name);
      i = r - 1;
      continue;
    }
    env.delete(name);
  }
  return hits;
}

/**
 * Decoded form of every gated name's identifier-escape spellings (`a.to\u0053orted()`, `a["to\u0053orted"]()`):
 * valid JS naming the same method, so the gate must see through it. One entry per
 * `\uXXXX`/`\u{...}` escape position in each name. `with` (4 chars) needs every
 * len>=2 prefix as a fragment too, or a one-escape spelling (`\u0077ith`, `w\u0069th`)
 * still slices below any fragment threshold.
 */
const ESCAPED_FRAGMENTS: readonly string[] = (() => {
  const out = new Set<string>();
  for (const name of MISSING_ON_PHONE) {
    for (let i = 0; i < name.length; i++) {
      for (let j = 2; j <= name.length - i; j++) out.add(name.slice(i, i + j));
    }
  }
  return [...out];
})();

/** Cheap reject for every member spelling: each needs a `.name`, a `[` or a `{` name. A source with none of the gated names at all cannot hit, so the full codeOnly scan is skipped. */
function couldBePhoneHit(src: string): boolean {
  for (const name of MISSING_ON_PHONE) if (src.includes(name)) return true;
  // Identifier escapes (`a.to\u0053orted()`, `a["to\u0053orted"]()`) name no gated
  // method literally either, so the substring reject cannot decide them: only a
  // `\u` escape beside a gated-name fragment can spell one. Every len>=2 fragment
  // is listed, so a single-escape spelling of `with` is caught too.
  if (src.includes("\\u")) {
    for (const frag of ESCAPED_FRAGMENTS) if (src.includes(frag)) return true;
  }
  // A split key (`"to" + "Sorted"`, `p[0] + p[1]`) names no gated method literally,
  // so the substring reject cannot decide it: only run the folder when a bracket
  // with a `+` follows, which is cheap on ordinary sources without one.
  if (src.includes("[") && src.includes("+")) return true;
  return false;
}

function phoneMissingHits(src: string): string[] {
  if (!couldBePhoneHit(src)) return [];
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
  // Bracket access (`a["toSorted"]`): the quoted name lives inside brackets, so only its
  // delimiters remain in `clean` — match the name there (member spelling blanked by codeOnly,
  // JSX text blanked by the jsxText frame) and lift the method name from `src` at the same
  // offset. Matching on `clean` keeps a quoted spelling in a string/comment/template from
  // counting. Index is the `[` position in both texts.
  for (const m of clean.matchAll(BRACKET_RE)) {
    BRACKET_STICKY.lastIndex = m.index;
    const raw = BRACKET_STICKY.exec(src);
    if (raw) hits.push(`${lineOf(cleanStarts, m.index)}:${raw[1]}`);
  }
  // Identifier-escape spellings (see IDENT_ESCAPE_STICKY): the member lane scans
  // `clean` (identifier text survives blanking), the bracket lane scans raw `src`
  // at each clean bracket (its blanks hide the escape). A decoded gated name is
  // the same fault as its literal spelling, reported at the same offset.
  if (src.includes("\\u")) {
    for (let i = 0; i < clean.length; i++) {
      if (clean[i] !== ".") continue;
      IDENT_ESCAPE_STICKY.lastIndex = i;
      const raw = IDENT_ESCAPE_STICKY.exec(clean);
      if (!raw) continue;
      const decoded = decodeIdentEscapes(raw[1]!);
      if (decoded !== null && (MISSING_ON_PHONE as readonly string[]).includes(decoded)) hits.push(`${lineOf(cleanStarts, i)}:${decoded}`);
    }
    for (const m of clean.matchAll(BRACKET_RE)) {
      BRACKET_ESCAPE_STICKY.lastIndex = m.index;
      const raw = BRACKET_ESCAPE_STICKY.exec(src);
      if (!raw) continue;
      const decoded = decodeIdentEscapes(raw[1]!);
      if (decoded !== null && (MISSING_ON_PHONE as readonly string[]).includes(decoded)) hits.push(`${lineOf(cleanStarts, m.index)}:${decoded}`);
    }
  }
  hits.push(...phoneBracketExprHits(src));
  // The plain quoted lane and the folded lane both reach `a["toSorted"]`: one verdict per spelling.
  // Set dedupe, first-seen order: filter+indexOf rescanned hits per element (O(n^2) in hits).
  return [...new Set(hits)];
}

function phoneFiles(root: string, dir: string): string[] {
  const out: string[] = [];
  const walk = (abs: string, rel: string): void => {
    for (const entry of readdirSync(abs, { withFileTypes: true })) {
      const childRel = `${rel}/${entry.name}`;
      // A symlink is neither isFile() nor isDirectory(): without this refusal a
      // linked .ts (or a linked dir shadowing scanned sources) was skipped
      // whole while the gate still reported its file count as checked — a
      // phone-missing spelling reachable only through the link passed
      // unchecked. Fail closed and name it; a non-regular entry (socket,
      // fifo) named like source decides nothing either.
      if (entry.isSymbolicLink()) {
        throw new Error(`phone gate: ${childRel} is a symlink — deciding nothing for what it points at, refusing (replace it with a regular file/dir or drop it from the phone tree)`);
      }
      if (entry.isDirectory()) walk(join(abs, entry.name), childRel);
      else if (entry.isFile() && PHONE_FILE_RE.test(entry.name)) out.push(childRel);
      else if (!entry.isFile() && PHONE_FILE_RE.test(entry.name)) {
        throw new Error(`phone gate: ${childRel} is not a regular file — deciding nothing for it, refusing`);
      }
    }
  };
  walk(join(root, dir), dir);
  return out.sort();
}

test("code that runs on phones avoids array methods the Android app lacks", () => {
  const root = join(import.meta.dir, "..");
  const files = [
    ...["client", "shared"].flatMap((dir) => phoneFiles(root, dir)),
    "index.client.tsx",
  ];
  // Non-vacuity with reach pinned: client/ and shared/ phone files plus the root entry.
  // Exact for the tree as shipped: a loose floor passed dropping most phone
  // files from the listing while one per root kept the checks above green.
  expect(files).toContain("index.client.tsx");
  expect(files.some((f) => f.startsWith("client/"))).toBe(true);
  expect(files.some((f) => f.startsWith("shared/"))).toBe(true);
  expect(files.length).toBe(20);
  const hits = files.flatMap((f) =>
    phoneMissingHits(readFileSync(join(root, f), "utf8")).map((h) => `${f}:${h}`),
  );
  expect(hits).toEqual([]);
});

// The bundle includes nested files, so the listing must recurse: a flat readdir passed a
// nested phone file carrying a missing method unscanned. Planted fault proves reach.
test("the phone gate reaches nested phone files (planted nested fault)", () => {
  const root = scratchRoot("phone-gate-");
  try {
    mkdirSync(join(root, "client", "nested", "deep"), { recursive: true });
    writeFileSync(join(root, "client", "nested", "deep", "planted.tsx"), "a.toSorted(c)\n");
    writeFileSync(join(root, "client", "top.ts"), "a.at(0)\n");
    const found = phoneFiles(root, "client");
    expect(found).toEqual(["client/nested/deep/planted.tsx", "client/top.ts"]);
    const hits = found.flatMap((f) =>
      phoneMissingHits(readFileSync(join(root, f), "utf8")).map((h) => `${f}:${h}`),
    );
    expect(hits).toEqual(["client/nested/deep/planted.tsx:1:toSorted"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("overview reveal bounds read a NaN counter as 0, never as a NaN array length", async () => {
  // overview.tsx pages Tasks/threads/narrator lists with useState counters and
  // feeds Math.min(counter, length) to Array.from({length}). A NaN counter there
  // (a corrupted setter lane) made visibleCount NaN: Array.from({length: NaN})
  // rendered zero rows AND the "Show more" guard (NaN < length) stayed false, so
  // the section was permanently dead with no recovery short of a remount. The
  // bounds now test `shown > 0` first (false for NaN), reading a non-positive or
  // poisoned counter as 0. Pin the bound shape itself here, since the counters
  // are component state this test cannot drive directly.
  for (const [shown, len] of [[Number.NaN, 12], [Number.POSITIVE_INFINITY, 12], [-4, 12], [0, 12], [3, 12], [99, 12], [8, 0]] as const) {
    const bound = revealBound(shown, len);
    expect(Number.isNaN(bound), `revealBound(${shown}, ${len})`).toBe(false);
    expect(bound, `revealBound(${shown}, ${len})`).toBe(shown > 0 ? Math.min(shown, len) : 0);
  }
  // The guards in overview.tsx share this exact shape (`counter > 0 ? min : 0`);
  // pin the source spellings so a refactor back to Math.max/Math.min clamping
  // (which propagates NaN) fails here instead of silently re-poisoning the lists.
  // pctOf's guard ships as the negated dual `!(d > 0) || !(t > 0)` (also reads
  // NaN as 0); the positive dual `d > 0 && t > 0` is its De Morgan equivalent
  // on every input (`!(x>0)` is `x<=0` plus NaN), so accept either spelling
  // and reject only the NaN-propagating `d <= 0` form. shownCount outputs are
  // >= 0 safe integers, so the lanes agree there by construction.
  const src = readFileSync(join(import.meta.dir, "..", "client", "overview.tsx"), "utf8");
  expect(src).toContain("shown > 0 ? Math.min(shown, tasks.length) : 0");
  expect(src).toContain("threadsShown > 0 ? Math.min(threadsShown, threads.length) : 0");
  expect(src).toContain("viewShown > 0 ? viewShown : 0");
  expect(
    src.includes("d > 0 && t > 0 ? Math.min(100, (d / t) * 100) : 0") ||
      src.includes("!(d > 0) || !(t > 0) ? 0 : Math.min(100, (d / t) * 100)"),
    "pctOf must keep a NaN-as-0 guard (positive or negated dual)",
  ).toBe(true);
  expect(src).not.toContain("d <= 0 || t <= 0");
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
    // JSX text is literal: an apostrophe in it (client/overview.tsx: narrator's) must not open
    // a string that blanks the rest of the line — the hole after the text still holds code,
    // and a member after the element on the same line still counts.
    ["<Text>don't {a.toSorted()}</Text>", "1:toSorted"],
    ["const el = <Text>don't</Text>; a.toSorted()", "1:toSorted"],
    ["const el = <Text>don`t {a.toSorted()}</Text>;", "1:toSorted"],
    ["const el = <div>don't {a.toSorted()}</div>;", "1:toSorted"],
    // A `<` after a value is a comparison, not a tag: the member after it still counts.
    ["x = a < b ? c.toSorted() : d;", "1:toSorted"],
    ["x = a < b / c; d.toSorted()", "1:toSorted"],
    // A missing method pulled off an array by destructuring is a bare reference, like `a.findLast`.
    ["const { toSorted } = arr;", "1:toSorted"],
    ["const { toSorted: t } = arr;", "1:toSorted"], // rename still binds the method; see DESTRUCTURE_RE note
    ["const { x, toSorted } = arr;", "1:toSorted"], // after a comma: a `{`-only prefix missed every later property
    ["const { x, toSorted: t } = arr;", "1:toSorted"],
    ["function f({ a, findLast }: P) {}", "1:findLast"], // parameter pattern after a comma
    // Split/aliased bracket spellings: no single literal names the method, but the
    // folded key does — each must fail the gate by name (planted faults).
    [`a["to" + "Sorted"]()`, "1:toSorted"],
    [`a["to" + "Sorted" + ""]()`, "1:toSorted"],
    [`a[\`to\` + "Spliced"]()`, "1:toSpliced"],
    [`const k = "toReversed"; a[k]()`, "1:toReversed"],
    [`const k = "to" + "Sorted"; a[k]()`, "1:toSorted"],
    [`const p = ["to", "Sorted"]; a[p[0] + p[1]]()`, "1:toSorted"],
    [`const p = ["to", "Sorted"]; const q = p[0] + p[1]; a[q]()`, "1:toSorted"],
    // Identifier escapes spell the same gated method (`a.to\u0053orted()` evaluates
    // on this engine): member and bracket lanes must decode and flag them by name.
    ["a.to\\u0053orted()", "1:toSorted"],
    ["a.to\\u{53}orted()", "1:toSorted"],
    ["a?.to\\u0053orted()", "1:toSorted"],
    ["const f = a.to\\u0053orted;", "1:toSorted"],
    ['a["to\\u0053orted"]()', "1:toSorted"],
    ['a["to\\u{53}orted"]()', "1:toSorted"],
    ["a[\"\\u0077ith\"](0)", "1:with"],
    ["a.\\u0077ith(0)", "1:with"],
    ["a.w\\u0069th(0)", "1:with"]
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
    "// a['toSorted']()",
    "<Text>.toSorted</Text>",
    "f(a, toSorted);", // bare variable argument: the comma prefix alone cannot flag it (the follow class excludes `)`)
    // Division/regex neighbours that stay division-or-regex, not a missed member:
    "x = (a + b) / 2; c.at(0)",
    "x = arr[0] / 2; c.at(0)",
    "x = ++a / 2; c.at(0)",
    "x = a - -b; c.at(0)",
    "x = /a\\/b/.test(s) ? q.at(0) : q.at(1)",
    "<View>{/toSorted/.test(s) ? <Text>{s}</Text> : null}</View>",
    "const o = { toSortedness: 1 }; a.at(0)",
    "const o = { with: 1 }; a.at(0)",
    "const { with: w } = obj; w()",
    `let k = "findLast"; k = "x"; a[k]()`, // re-bound away: latest literal is not gated
    `const k = "toSorted";`, // a bound literal never indexed decides nothing
    // Escapes that decode to a different name decide nothing, like their literal twins.
    "a.to\\u0054orted()", // decodes to toTorted
    'a["to\\u0054orted"]()',
    "a\\u002etoSorted()", // escaped dot: not a member access (invalid JS, and no lane flags it)
    'const s = "a.to\\u0053orted()";', // quoted text: blanked by codeOnly
    "// a.to\\u0053orted()",
  ];
  for (const s of innocuous) expect(phoneMissingHits(s)).toEqual([]);
});

test("hits on later lines report their exact line, not a wrapped int32 index", () => {
  // A hit past many lines exercises the binary search bounds; the wrong mid formula
  // would eventually search below 0 and report a line near the top of the file.
  const manyLines = "// filler\n".repeat(5_000) + "a.toSorted(c)\n";
  expect(phoneMissingHits(manyLines)).toEqual(["5001:toSorted"]);
});

// Serial: the mock.module react stub below is process-wide and this test
// awaits a dynamic import under it, so a concurrent sibling re-mocking react
// (narrator NAVIGATE test) mid-import swaps the module registry under the
// import and corrupts the harness (proven under --concurrent --randomize:
// frameProps stayed null in the narrator test).
test.serial("rich #ref press fires only for plain decimal safe seqs (Number() spellings refused)", async () => {
  // mock.module is process-wide; re-import rich under the ios stub shape used here.
  const { Rich } = await import("../client/rich");
  const React = await import("react");
  const collectPress = (node: unknown, depth: number, out: Array<() => void>): void => {
    if (depth > 9 || node === null || typeof node !== "object") return;
    if (Array.isArray(node)) { node.forEach((n) => collectPress(n, depth + 1, out)); return; }
    const el = node as { props?: { onPress?: unknown; children?: unknown }; type?: unknown };
    if (typeof el.props?.onPress === "function") out.push(el.props.onPress as () => void);
    if (el.props?.children !== undefined) collectPress(el.props.children, depth + 1, out);
    const t = el.type as { type?: unknown } | ((p: never) => unknown) | undefined;
    if (typeof t === "function") collectPress((t as (p: never) => unknown)(el.props as never), depth + 1, out);
    else if (t !== null && typeof t === "object" && typeof t.type === "function") collectPress((t.type as (p: never) => unknown)(el.props as never), depth + 1, out);
  };
  const firedFor = (text: string): number[] => {
    const fired: number[] = [];
    const el = React.createElement(Rich, {
      colors: {} as never,
      blocks: [{ kind: "para", spans: [{ kind: "ref", text }] }],
      links: { onRef: (n: number) => fired.push(n) },
    });
    const presses: Array<() => void> = [];
    collectPress(el, 0, presses);
    for (const p of presses) p();
    return fired;
  };
  expect(firedFor("#12")).toEqual([12]);
  expect(firedFor("#0012")).toEqual([12]);
  // Number() alone accepts these spellings as a different post: "#1e3"->1000, "#0x10"->16,
  // "# 12"/"#+12"/"#12.0"->12. Only plain decimal digits naming a safe seq may fire.
  for (const bad of ["# 12", "#12 ", "#1e3", "#0x10", "#+12", "#12.0", "#1.5", "#-3", "#0", "#", "#9007199254740993", "#1_2"]) {
    expect(firedFor(bad), bad).toEqual([]);
  }
});

test("Character phases match the for..of hash reference over astral and lone-surrogate names", async () => {
  // phaseOf in client/art.tsx claims the per-unit index walk hashes "the same code-point
  // sequence for..of + codePointAt did" (the perf commit that dropped per-char allocation).
  // Pin it against that reference for every name shape the claim covers — paired astral,
  // lone high, lone low, high+high+low, empty — so a refactor splitting a pair or hashing
  // UTF-16 units again fails here instead of silently dealing different phases (and the
  // wrong visual phase) to those members. Character is a memo component: unwrap it and
  // read the Sprite child's phase prop, the only place phaseOf's result is observable.
  const { Character } = await import("../client/art");
  const { characterFor } = await import("../shared/cast");
  const React = await import("react");
  // The reference the optimized walk replaces (kept here, not in production code).
  const referencePhase = (s: string): number => {
    let h = 0;
    for (const ch of s) h = (h * 31 + (ch.codePointAt(0) ?? 0)) >>> 0;
    return h % 4;
  };
  const sheet = { uri: "x", rows: 3, cols: 4, frameW: 16, frameH: 16 };
  const phaseOfName = (name: string): number => {
    const cls = characterFor(name, "zzz-coord");
    const el = React.createElement(Character as never, {
      art: { [cls]: sheet, bubbles: sheet }, colors: {}, name, coordinator: "zzz-coord", state: "working", height: 32,
    } as never) as unknown as { type: { type: (p: never) => unknown }; props: never };
    const tree = el.type.type(el.props) as unknown as { props: { children: Array<{ props: { phase?: number } }> } };
    const phase = tree.props.children[0]?.props.phase;
    if (typeof phase !== "number") throw new Error(`no Sprite phase for ${JSON.stringify(name)}`);
    return phase;
  };
  for (const name of ["bot\u{1F600}", "bot\uD83D", "bot\uDE00", "\u{1F600}", "\uD83D\uDE00", "a\u{1F600}b", "\uD83Dx", "x\uDE00", "\u{10FFFF}", "plain-name-1", "\u00E9clair", "\uD83D\uD83D\uDE00", ""]) {
    expect(phaseOfName(name), JSON.stringify(name)).toBe(referencePhase(name));
  }
  // Generated sweep over the same unit shapes: a fixed list can pass a walk that rejoins only
  // the listed pairs. Fixed seed (reruns identical); `checked` guards against a vacuous loop.
  const pieces = ["a", "z", "0", "_", "-", "\u{1F600}", "\uD83D", "\uDE00", "\u00E9", "x", "\uD83D\uDE00"];
  // Kind census: the sweep must pair astral pieces and lone surrogates, not
  // merely run 500 times over whatever the generator happens to emit.
  let astralSeen = 0;
  let loneSeen = 0;
  let seed = 11;
  // Math.imul, not the float product: seed*1103515245 exceeds 2^53 and rounds in
  // double arithmetic, collapsing the sequence onto multiples of 16 — over the
  // 500 generated names below only 4 of the 12 pieces (indices 0,4,8,9, never an
  // astral piece) and 6 of the 10 lengths ever occurred, so the sweep compared
  // nothing against the reference for paired astral names. imul keeps the low
  // 32 bits exact (same fix as the art.test.ts generator).
  const rnd = () => { seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff; return seed; };
  let checked = 0;
  for (let t = 0; t < 500; t++) {
    let s = "";
    const n = rnd() % 10;
    for (let i = 0; i < n; i++) {
      const piece = pieces[rnd() % pieces.length]!;
      if (piece === "\u{1F600}" || piece === "\uD83D\uDE00") astralSeen++;
      if (piece === "\uD83D" || piece === "\uDE00") loneSeen++;
      s += piece;
    }
    expect(phaseOfName(s), JSON.stringify(s)).toBe(referencePhase(s));
    checked++;
  }
  expect(checked).toBe(500);
  // Non-vacuity, exact for this seed: both surrogate kinds were paired and
  // stranded. A generator emitting only BMP pieces passed the loop above.
  expect(astralSeen).toBe(479);
  expect(loneSeen).toBe(446);
});

// phaseOf's 512-entry FIFO cache (client/art.tsx): the sweep above checks
// each distinct name once, on its miss. A fault that only appears after
// eviction — a stale phase served for the wrong name once the oldest entry
// drops, or a re-hash that disagrees with the first — passes that sweep
// while dealing wrong phases to evicted members every render after. Fill
// past the cap with distinct names, then re-check the first name (evicted
// oldest) and the newest (resident) against the reference: both must
// reproduce their first phase exactly. Count verdict only, no wall time.
test("Character phases reproduce after phaseCache eviction past its cap", async () => {
  const { Character } = await import("../client/art");
  const { characterFor } = await import("../shared/cast");
  const React = await import("react");
  const referencePhase = (s: string): number => {
    let h = 0;
    for (const ch of s) h = (h * 31 + (ch.codePointAt(0) ?? 0)) >>> 0;
    return h % 4;
  };
  const sheet = { uri: "x", rows: 3, cols: 4, frameW: 16, frameH: 16 };
  const phaseOfName = (name: string): number => {
    const cls = characterFor(name, "zzz-coord");
    const el = React.createElement(Character as never, {
      art: { [cls]: sheet, bubbles: sheet }, colors: {}, name, coordinator: "zzz-coord", state: "working", height: 32,
    } as never) as unknown as { type: { type: (p: never) => unknown }; props: never };
    const tree = el.type.type(el.props) as unknown as { props: { children: Array<{ props: { phase?: number } }> } };
    const phase = tree.props.children[0]?.props.phase;
    if (typeof phase !== "number") throw new Error(`no Sprite phase for ${JSON.stringify(name)}`);
    return phase;
  };
  const first = "evict-probe-first";
  const firstPhase = phaseOfName(first);
  expect(firstPhase).toBe(referencePhase(first));
  // 600 distinct names: past the 512 cap even if the cache already held
  // entries from earlier tests in this process (those only hasten eviction).
  let checked = 0;
  for (let i = 0; i < 600; i++) {
    const name = `evict-probe-${i}`;
    expect(phaseOfName(name), name).toBe(referencePhase(name));
    checked++;
  }
  expect(checked).toBe(600);
  // First name was evicted oldest-first during the fill: re-hash must
  // reproduce its first phase, and the newest name still must too.
  expect(phaseOfName(first)).toBe(firstPhase);
  expect(phaseOfName("evict-probe-599")).toBe(referencePhase("evict-probe-599"));
});

// Status-bubble lanes (client/art.tsx Character): needsYou > alert >
// working-typing, none for listed/idle rows. BUBBLE indexes the 1x6
// bubbles strip (tests/replay.test.ts pins that grid), so a wrong index
// swaps e.g. the fail glyph for the typing one with no other signal.
test("Character bubble col follows needsYou > alert > typing, absent when listed", async () => {
  const { Character } = await import("../client/art");
  const { characterFor, BUBBLE } = await import("../shared/cast");
  const React = await import("react");
  const sheet = { uri: "x", rows: 3, cols: 4, frameW: 16, frameH: 16 };
  const bubbleSheet = { uri: "b", rows: 1, cols: 6, frameW: 16, frameH: 16 };
  const bubbleCol = (over: Record<string, unknown>): number | null => {
    const cls = characterFor("bubble-probe", "zzz-coord");
    const el = React.createElement(Character as never, {
      art: { [cls]: sheet, bubbles: bubbleSheet }, colors: {}, name: "bubble-probe", coordinator: "zzz-coord", state: "working", height: 32, ...over,
    } as never) as unknown as { type: { type: (p: never) => unknown }; props: never };
    const tree = el.type.type(el.props) as unknown as { props: { children: unknown[] } };
    const bubbleView = tree.props.children[1] as { props?: { children?: unknown } } | undefined;
    if (!bubbleView) return null;
    const sprite = (bubbleView.props?.children ?? bubbleView) as { props?: { col?: number } };
    return sprite.props?.col ?? null;
  };
  expect(BUBBLE).toEqual({ alert: 0, question: 1, typing: 2, sleep: 3, ok: 4, fail: 5 });
  expect(bubbleCol({ needsYou: true, alert: true }), "needsYou beats alert").toBe(BUBBLE.alert);
  expect(bubbleCol({ alert: true }), "alert without needsYou").toBe(BUBBLE.fail);
  expect(bubbleCol({}), "working unlisted shows typing").toBe(BUBBLE.typing);
  expect(bubbleCol({ listed: true }), "listed working row shows no bubble").toBeNull();
  expect(bubbleCol({ state: "idle" }), "idle shows no bubble").toBeNull();
});

test("characterFor commander case bypasses the name cache in both orders", async () => {
  // The cache key is name alone (coordinator excluded by design): the commander
  // branch must win before the cache on a warm name, and a later member lookup
  // must not come back commander from a coordinator visit.
  const { characterFor } = await import("../shared/cast");
  const name = "plain-name-1";
  const member = characterFor(name, "zzz-coord");
  expect(member).not.toBe("commander");
  expect(characterFor(name, name)).toBe("commander");
  expect(characterFor(name, "another-coord")).toBe(member);
  expect(characterFor(name, "zzz-coord")).toBe(member);
  const astral = "bot\u{1F600}";
  const astralMember = characterFor(astral, "zzz-coord");
  expect(astralMember).not.toBe("commander");
  expect(characterFor(astral, astral)).toBe("commander");
  expect(characterFor(astral, "another-coord")).toBe(astralMember);
  expect(characterFor("", "")).toBe("commander");
  expect(characterFor("", "zzz-coord")).toBe("knight");
});

test("Sprite pinned col clamps to the sheet and strip sizes stay finite", async () => {
  const { Sprite } = await import("../client/art");
  const React = await import("react");
  const sheet = { uri: "x", rows: 3, cols: 4, frameW: 16, frameH: 16 };
  // Sprite is memo(): unwrap via the element props, read the pinned Image style directly.
  const imageStyle = (props: Record<string, unknown>) => {
    const outer = React.createElement(Sprite as never, { sheet, height: 32, ...props } as never) as unknown as { type: { type: (p: never) => unknown }; props: never };
    const tree = outer.type.type(outer.props) as unknown as { props: { children: { props: { style: unknown } } } };
    return tree.props.children.props.style as { width: number; height: number; transform: Array<{ translateX: number; translateY: number }> };
  };
  expect(imageStyle({ col: -1 }).transform[0]?.translateX).toBe(0);
  expect(imageStyle({ col: 99 }).transform[0]?.translateX).toBe(-96);
  expect(imageStyle({ col: 2 }).transform[0]?.translateX).toBe(-64);
  expect(imageStyle({ col: Number.NaN }).transform[0]?.translateX).toBe(0);
  const huge = { uri: "x", rows: 4, cols: 4, frameW: 1e308, frameH: 1 };
  const hugeStyle = (height: number) => {
    const outer = React.createElement(Sprite as never, { sheet: huge, height, col: 0 } as never) as unknown as { type: { type: (p: never) => unknown }; props: never };
    const tree = outer.type.type(outer.props) as unknown as { props: { children: { props: { style: { width: number; height: number } } } } };
    return tree.props.children.props.style;
  };
  // 1e308*4 and (1e308*1e308) overflow to Infinity before the fix; sizes must stay finite.
  expect(Number.isFinite(hugeStyle(32).width)).toBe(true);
  expect(Number.isFinite(hugeStyle(1e308).height)).toBe(true);
  expect(Number.isFinite(hugeStyle(Number.NaN).width)).toBe(true);
  // Pinned translateY was the unguarded product: row 3 * height 1e308 serialized as -Infinity.
  const tall = { uri: "x", rows: 4, cols: 4, frameW: 16, frameH: 16 };
  const tallEl = React.createElement(Sprite as never, { sheet: tall, height: 1e308, col: 1, row: 3 } as never) as unknown as { type: { type: (p: never) => unknown }; props: never };
  const tallTree = tallEl.type.type(tallEl.props) as unknown as { props: { children: { props: { style: { transform: Array<{ translateX: number; translateY: number }> } } } } };
  const tallTransform = tallTree.props.children.props.style.transform;
  expect(Number.isFinite(tallTransform[0]?.translateX)).toBe(true);
  expect(Number.isFinite(tallTransform[1]?.translateY)).toBe(true);
  expect(tallTransform[1]?.translateY).toBe(0);
});

test("stepInterpolation stays a still frame for an unbounded cols instead of looping per col", async () => {
  const { stepInterpolation } = await import("../client/art");
  // Real sheets have at most 6 cols; a corrupt cols of 2,000,000 looped and allocated 4M range entries per render.
  expect(stepInterpolation(2_000_000, 40, 0)).toEqual({ inputRange: [0, 1], outputRange: [0, 0] });
  expect(stepInterpolation(1e308, 40, 0)).toEqual({ inputRange: [0, 1], outputRange: [0, 0] });
});

// Serial: globalThis.setInterval/clearInterval are process-wide and the
// capture spans this test's awaits, so a concurrent sibling's sprite clocks
// would land in `delays`/`armed` (same proven pollution as the setTimeout
// capture in tests/server.test.ts, already serial there).
test.serial("a corrupt tickMs falls back to the normal tick instead of spinning at 1ms", async () => {
  // Assert the delay handed to setInterval directly, not a paint count over a
  // fixed 30 ms wall sleep: under load a throttled 1 ms interval may not fire
  // within 30 ms (passes a spinning-clock regression) and a correct 170 ms
  // fallback is judged by timer scheduling, not by the normalized value.
  // Capturing the delay is load-independent (same capture as
  // tests/art.test.ts "createSpriteClock falls back…", extended to 0/Infinity).
  const { createSpriteClock, TICK_MS } = await import("../client/art");
  const realSetInterval = globalThis.setInterval;
  const realClearInterval = globalThis.clearInterval;
  const delays: unknown[] = [];
  const armed: ReturnType<typeof setInterval>[] = [];
  globalThis.setInterval = ((fn: unknown, delay?: unknown, ...args: unknown[]) => {
    delays.push(delay);
    const id = realSetInterval(fn as never, 3_600_000, ...(args as never[]));
    armed.push(id);
    return id;
  }) as typeof setInterval;
  // No-op clearInterval: the clock's release() must not fire the real 3.6M-ms
  // arm below mid-test through a module-captured clear. The handles are
  // cleared with the real clear in `finally`, else release() leaves each
  // captured interval live for the process lifetime (a leaked timer per
  // corrupt-tick case plus the control clock).
  globalThis.clearInterval = (() => {}) as typeof clearInterval;
  try {
    for (const bad of [Number.NaN, -5, 0, Number.POSITIVE_INFINITY]) {
      delays.length = 0;
      const clock = createSpriteClock(bad);
      // phase 1 paints frame 1 at add, independent of the interval delay.
      const t = { style: { transform: "", willChange: "" }, cols: 4, w: 10, phase: 1, rowOffset: 0 };
      const release = clock.add(t);
      expect(delays, `tickMs=${bad}`).toEqual([TICK_MS]);
      expect(t.style.transform).toBe("translate3d(-10px, 0px, 0)");
      release();
      expect(clock.running()).toBe(false);
    }
    // Control: a valid tick passes through untouched, so the capture cannot
    // manufacture the fallback verdict above.
    delays.length = 0;
    const ok = createSpriteClock(42);
    const okRelease = ok.add({ style: { transform: "", willChange: "" }, cols: 4, w: 10, phase: 1, rowOffset: 0 });
    expect(delays, "tickMs=42 passthrough").toEqual([42]);
    okRelease();
  } finally {
    globalThis.setInterval = realSetInterval;
    globalThis.clearInterval = realClearInterval;
    for (const id of armed) realClearInterval(id);
  }
});

test("stepInterpolation caps at 1024 columns", async () => {
  const { stepInterpolation } = await import("../client/art");
  expect(stepInterpolation(1024, 40, 0).inputRange).toHaveLength(2048);
});

test("a fractional cols animates at its floored count, at the web-clock period", async () => {
  const { normalizedCols, stepInterpolation } = await import("../client/art");
  // One normalisation everywhere: a fractional cols of 2.5 is 2 frames. The web clock
  // always floored; the native loop used the raw value for toValue/duration, running
  // 2.5 steps in 425 ms (extrapolating past frame 2) while web showed 2 frames per
  // 340 ms — the same sheet animated differently per platform.
  expect(normalizedCols(2.5)).toBe(2);
  expect(normalizedCols(1.9)).toBe(1);
  expect(normalizedCols(-3)).toBe(0);
  expect(normalizedCols(Number.NaN)).toBe(0);
  expect(normalizedCols(4)).toBe(4);
  expect(stepInterpolation(2.5, 40, 0)).toEqual({ inputRange: [0, 0.99999, 1, 2], outputRange: [0, 0, -40, -40] });
});

test("Sprite collapses a negative frameW to width 0 instead of a negative width", async () => {
  const { Sprite } = await import("../client/art");
  const React = await import("react");
  // frameW finite alone passed the guard: -16 at scale 2 gave width -32 and a +32
  // translateX (rightward, off-sheet), where every other corrupt dimension collapses to 0.
  const sheet = { uri: "x", rows: 3, cols: 4, frameW: -16, frameH: 16 };
  const outer = React.createElement(Sprite as never, { sheet, height: 32, col: 1 } as never) as unknown as { type: { type: (p: never) => unknown }; props: never };
  const tree = outer.type.type(outer.props) as unknown as { props: { style: { width: number }; children: { props: { style: { transform: Array<{ translateX: number }> } } } } };
  expect(tree.props.style.width).toBe(0);
  expect(tree.props.children.props.style.transform[0]?.translateX).toBe(0);
});

test("createSpriteClock: a release+re-add inside the tick setter is not clobbered back to frame 0", async () => {
  const { createSpriteClock } = await import("../client/art");
  // Proven interleaving: the tick paints frame 1; the style setter reentrantly
  // releases (reset to frame 0) and re-adds the same target (add paint already
  // used the new tick, frame 1). The tick's trailing "repaint the released
  // frame" then ran because the entry identity changed, overwriting the live
  // re-added sprite with frame 0 — and the next tick advanced it from there,
  // so the sequence jumped 1 -> 0 -> 2 instead of 1 -> 2.
  const clock = createSpriteClock(5);
  const seen: string[] = [];
  let current = "";
  let sets = 0;
  let triggered = false;
  let stop: () => void = () => {};
  let stop2: () => void = () => {};
  const style = { willChange: "" } as { transform: string; willChange: string };
  Object.defineProperty(style, "transform", {
    get: () => current,
    set: (v: string) => {
      current = v;
      sets++;
      seen.push(v);
      if (sets === 2 && !triggered) {
        triggered = true;
        stop();
        stop2 = clock.add(target);
      }
    },
    enumerable: true,
  });
  const target = { style, cols: 4, w: 10, phase: 0, rowOffset: 0 };
  stop = clock.add(target);
  await waitFor(() => seen.length >= 5, 2000, "re-entrant clock paints", 2);
  expect(seen.length).toBeGreaterThanOrEqual(5);
  expect(seen[0]).toBe("translate3d(0px, 0px, 0)"); // add paint
  expect(seen[1]).toBe("translate3d(-10px, 0px, 0)"); // tick paint (setter re-enters here)
  expect(seen[2]).toBe("translate3d(0px, 0px, 0)"); // nested release reset
  expect(seen[3]).toBe("translate3d(-10px, 0px, 0)"); // nested re-add paint
  expect(seen[4]).toBe("translate3d(-20px, 0px, 0)"); // next tick advances the NEW entry 1 -> 2 (not 0 -> 1)
  expect(clock.size()).toBe(1);
  stop2();
  expect(clock.size()).toBe(0);
  expect(clock.running()).toBe(false);
});

test("stepInterpolation matches the modulo reference bit-for-bit on fractional and non-finite inputs", async () => {
  // stepInterpolation states its stepped index (add-and-maybe-subtract) is the same
  // modulo form the scalar `((i + offset) % cols)` gives. The overview reference
  // pins only integer cols/width/phase; here the exact-output contract is checked
  // lane-by-lane (Object.is, so -0 counts) over the rest of the stated domain:
  // fractional cols/phase/width, negative and huge widths whose product overflows,
  // and non-finite cols/width/phase. A round/floor drift or a -0 spare lane fails.
  const { stepInterpolation } = await import("../client/art");
  const ref = (colsIn: number, frameWidthIn: number, phaseIn: number) => {
    const cols = Number.isFinite(colsIn) ? Math.floor(colsIn) : 0;
    if (cols <= 1 || cols > 1024) return { inputRange: [0, 1], outputRange: [0, 0] };
    // Numerics caps (merged): negative/absurd widths collapse to 0 and products
    // past MAX_LAYOUT_PX (4096) read as still, matching frameTransform/Sprite.
    const frameWidth = Number.isFinite(frameWidthIn) && frameWidthIn >= 0 && frameWidthIn <= 4096 ? frameWidthIn : 0;
    const phase = Number.isFinite(phaseIn) ? Math.trunc(phaseIn) : 0;
    const offset = ((phase % cols) + cols) % cols;
    const inputRange: number[] = [];
    const outputRange: number[] = [];
    for (let i = 0; i < cols; i++) {
      const product = ((i + offset) % cols) * frameWidth;
      const px = Number.isFinite(product) && Math.abs(product) <= 4096 ? Math.round(product) : 0;
      const x = px ? -px : 0;
      inputRange.push(i, i === cols - 1 ? cols : i + 1 - 1e-5);
      outputRange.push(x, x);
    }
    return { inputRange, outputRange };
  };
  const colsCases = [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -3, -0.5, 0, 0.9, 1, 1.9, 2, 2.5, 3.99, 4, 7.2, 1024, 1024.9, 1025];
  const widthCases = [0, -0, 7.5, 40.25, -16, Number.NaN, Number.POSITIVE_INFINITY, 1e308];
  const phaseCases = [0, -0, 1, -1, 1.5, -1.5, 2.9, -2.9, Number.NaN, Number.POSITIVE_INFINITY, 1e15];
  let checked = 0;
  for (const cols of colsCases) {
    for (const w of widthCases) {
      for (const phase of phaseCases) {
        const got = stepInterpolation(cols, w, phase);
        const exp = ref(cols, w, phase);
        const label = `cols=${cols} w=${w} phase=${phase}`;
        expect(got.inputRange.length, label).toBe(exp.inputRange.length);
        expect(got.outputRange.length, label).toBe(exp.outputRange.length);
        for (let i = 0; i < exp.inputRange.length; i++) {
          expect(Object.is(got.inputRange[i], exp.inputRange[i]), `${label} inputRange[${i}]`).toBe(true);
          expect(Object.is(got.outputRange[i], exp.outputRange[i]), `${label} outputRange[${i}]`).toBe(true);
        }
        checked++;
      }
    }
  }
  expect(checked).toBe(colsCases.length * widthCases.length * phaseCases.length);
});

test("sprite clock paints bit-identical to the scalar tick-plus-phase reference over many wraps", async () => {
  // createSpriteClock states stepping (+1 mod cols) is "bit-identical" to recomputing
  // (((tick + phase) % cols) + cols) % cols per tick, with frames precomputed once.
  // The overview test pins only integer cols/w/phase and the first cols paints.
  // Here every paint is compared, byte-for-byte, against the scalar formula over
  // more than one full wrap (tick advancing past cols), including fractional
  // cols/phase/w and non-finite w/rowOffset: a step that drifts, wraps early, or
  // paints a stale precomputed frame (mutated w) fails here. Recorder counts
  // paints so a clock that never ticks cannot pass vacuously.
  const { createSpriteClock, frameTransform } = await import("../client/art");
  const floored = (v: number) => (Number.isFinite(v) ? Math.floor(v) : 0);
  const truncd = (v: number) => (Number.isFinite(v) ? Math.trunc(v) : 0);
  const cases: Array<{ cols: number; w: number; phase: number; rowOffset: number }> = [
    { cols: 4, w: 10, phase: 0, rowOffset: 0 },
    { cols: 4, w: 10, phase: 2, rowOffset: 48 },
    { cols: 3, w: 16, phase: 5, rowOffset: -32 },
    { cols: 2.7, w: 10.5, phase: 1.9, rowOffset: 7.5 },
    { cols: 5, w: 0, phase: -3, rowOffset: 0 },
    { cols: 1, w: 10, phase: 0, rowOffset: 32 },
    { cols: 4, w: Number.NaN, phase: 1, rowOffset: Number.NaN },
    { cols: 4, w: 1e308, phase: 1e15, rowOffset: 1e308 },
  ];
  for (const t of cases) {
    const label = `cols=${t.cols} w=${t.w} phase=${t.phase} row=${t.rowOffset}`;
    const clock = createSpriteClock(2);
    const seen: string[] = [];
    let current = "";
    const style = { willChange: "" } as { transform: string; willChange: string };
    Object.defineProperty(style, "transform", {
      get: () => current,
      set: (v: string) => { current = v; seen.push(v); },
      enumerable: true,
    });
    const target = { style, cols: t.cols, w: t.w, phase: t.phase, rowOffset: t.rowOffset };
    const stop = clock.add(target);
    // Mutating w after registration must not change the precomputed frames
    // (registration is the fix point); the scalar reference uses registered w.
    target.w = 999;
    const cols = floored(t.cols);
    const need = cols > 1 ? 2 * cols + 2 : 2;
    await waitFor(() => seen.length >= need, 4000, label, 2);
    stop();
    expect(seen.length, label).toBeGreaterThanOrEqual(need);
    const phase = truncd(t.phase);
    for (let k = 0; k < need; k++) {
      // k=0 is the add() paint at tick 0; paint k is the reference at tick k.
      const refFrame = cols > 0 ? (((k + phase) % cols) + cols) % cols : 0;
      expect(seen[k], `${label} paint ${k}`).toBe(frameTransform(refFrame, t.w, t.rowOffset));
    }
    expect(clock.size(), label).toBe(0);
  }
});

// Serial: mock.module registrations are process-wide and a concurrent
// sibling's re-mock between this test's register and its dynamic import
// replaces the registry entry it then imports under (proven for the
// narrator test under --concurrent --randomize).
test.serial("resolvedLines matches the inline Mentions resolution, keys and wait edges included", async () => {
  // Proof for the resolved-lines cut: Mentions used to resolve every edge and wait inline
  // per render (two pos.get lookups, a fresh key string and a fresh wait-edge object each),
  // which defeated the memo'd Line for waits. resolvedLines must reproduce that output
  // exactly: kept entries in order (edges, then waits), dropped when either endpoint is
  // absent, verbatim keys, the caller's edge objects by identity, and waits on the shared
  // frozen WAIT_EDGE (Line never reads edge.from/to, so the per-wait from/to literal the
  // inline form built was unobservable; the shared dummy is what ships).
  // graph.tsx imports the plugin client/UI eagerly; register superset stubs before the
  // import (same shape as native.test.ts's mentionsLayout test) so resolving the pure
  // helper never loads the real Flow entry. Extra exports only: registering a module
  // must not clobber shapes other tests in this file already rely on.
  const { mock } = await import("bun:test");
  mock.module("@getpaseo/plugin/client/ui", () => pluginUiStub)
  mock.module("@getpaseo/plugin/client", () => pluginClientStub)
  const { resolvedLines } = await import("../client/graph");
  const GOT_WAIT_EDGE = Object.freeze({ from: "", to: "", count: 1, viaAll: true, fresh: false });
  const reference = (
    edges: readonly { from: string; to: string; count: number; viaAll: boolean; fresh: boolean }[],
    waits: readonly { from: string; to: string }[],
    pos: ReadonlyMap<string, { x: number; y: number }>,
  ) => {
    const out: unknown[] = [];
    for (const e of edges) {
      const a = pos.get(e.from);
      const b = pos.get(e.to);
      if (a && b) out.push({ key: `${e.from}>${e.to}${e.viaAll ? "*" : ""}`, a, b, edge: e, wait: false });
    }
    for (const w of waits) {
      const a = pos.get(w.from);
      const b = pos.get(w.to);
      // Shared dummy edge (from/to blanked): Line never reads them, and the memo
      // bailout needs one frozen object across renders, not a fresh literal.
      const edge = GOT_WAIT_EDGE;
      if (a && b) out.push({ key: `wait:${w.from}>${w.to}`, a, b, edge, wait: true });
    }
    return out;
  };
  const pos = new Map([
    ["a", { x: 1, y: 2 }],
    ["b", { x: 3, y: 4 }],
  ]);
  const edges = [
    { from: "a", to: "b", count: 2, viaAll: false, fresh: true },
    { from: "a", to: "a", count: 1, viaAll: true, fresh: false },
    { from: "a", to: "zz", count: 1, viaAll: true, fresh: false },
    { from: "zz", to: "b", count: 3, viaAll: false, fresh: false },
  ];
  const waits = [
    { from: "b", to: "a" },
    { from: "b", to: "zz" },
    { from: "zz", to: "a" },
  ];
  const got = resolvedLines(edges, waits, pos);
  expect(got).toEqual(reference(edges, waits, pos) as never);
  // Non-vacuity: both paths really ran — a via-all edge, a plain edge, a wait line, and
  // one dropped entry of each kind (absent `to` on an edge and on a wait).
  expect(got.map((l) => l.key)).toEqual(["a>b", "a>a*", "wait:b>a"]);
  expect(got[0]!.wait).toBe(false);
  expect(got[2]!.wait).toBe(true);
  expect(got[2]!.edge).toEqual({ from: "", to: "", count: 1, viaAll: true, fresh: false });
  // Edge objects pass through by identity (the memo'd Line compares them); points too.
  // Wait edges are the one shipped shared dummy: identical within a call and across
  // rebuilds, frozen, so Line's memo bailout survives a lines rebuild.
  const twoWaits = resolvedLines([], [{ from: "b", to: "a" }, { from: "a", to: "b" }], pos);
  expect(twoWaits.map((l) => l.key)).toEqual(["wait:b>a", "wait:a>b"]);
  expect(twoWaits[1]!.edge).toBe(twoWaits[0]!.edge);
  expect(twoWaits[0]!.edge).toBe(got[2]!.edge);
  expect(Object.isFrozen(twoWaits[0]!.edge)).toBe(true);
  expect(got[0]!.edge).toBe(edges[0]!);
  expect(got[0]!.a).toBe(pos.get("a")!);
  expect(got[0]!.b).toBe(pos.get("b")!);
  // Empty inputs stay empty; a second call rebuilds fresh entries (no shared mutation).
  expect(resolvedLines([], [], pos)).toEqual([]);
  expect(resolvedLines(edges, waits, pos)).toEqual(got);
  expect(resolvedLines(edges, waits, pos)[0]).not.toBe(got[0]);
});

// Numeric edges the phone gate's neighbours never pinned: replayCursor's fractional
// total and replayStepDue's changed-delay infinities. A length is always a whole
// count; replayCursor(5.4, 5.5) returned cursor 5 because 5 >= 5.5 is false, and a
// changed -Infinity delay armed a negative remainingMs verbatim.
test("replayCursor fractional totals are live; replayStepDue -Infinity changed delay is due", async () => {
  const { replayCursor, replayStepDue, replayScrubTarget } = await import("../client/graph");
  expect(replayCursor(5.4, 5.5)).toBeNull();
  expect(replayCursor(0.4, 0.5)).toBeNull();
  expect(replayCursor(0, 2.5)).toBeNull();
  // The scrub target mirrors replayCursor's total gate, so a press against a
  // fractional or unsafe total mints the NaN sentinel instead of a finite
  // cursor (scrub(50, 100, 2.5) was 1; scrub past 2**53 collapsed totals):
  // a caller that skips replayCursor's clamp would walk that bogus index.
  for (const total of [0.5, 2.5, 5.5, 2 ** 53, 2 ** 53 + 2] as const) {
    expect(replayScrubTarget(50, 100, total), `scrub total ${String(total)}`).toBeNaN();
    expect(replayCursor(replayScrubTarget(50, 100, total), total)).toBeNull();
  }
  // An overflowed quotient from finite inputs (huge press over a subnormal
  // width) refuses as NaN rather than returning Infinity as a position.
  expect(replayScrubTarget(1e308, 1e-300, 10)).toBeNaN();
  expect(replayScrubTarget(50, Number.MIN_VALUE, 10)).toBeNaN();
  expect(replayCursor(replayScrubTarget(1e308, 1e-300, 10), 10)).toBeNull();
  // Whole totals keep the pinned rounding: a press past the end is live.
  expect(replayCursor(2.6, 10)).toBe(3);
  expect(replayCursor(9.6, 10)).toBeNull();
  // Changed delay to -Infinity is past-due now, not a negative timeout; a changed
  // +Infinity stays pending (no finite deadline passes it), as on the resume path.
  expect(replayStepDue(1000, 800, 1300, Number.NEGATIVE_INFINITY)).toEqual({ due: true, remainingMs: 0 });
  expect(replayStepDue(1000, 800, 1300, Number.POSITIVE_INFINITY)).toEqual({ due: false, remainingMs: Number.POSITIVE_INFINITY });
});

// A changed *finite* non-positive delay is the same past-due case as -Infinity: it used to
// return {due:false, remainingMs:-100} and the caller armed that verbatim, while replayStepArm's
// fresh path recorded an armed NaN/-100/-Infinity delay verbatim (timeoutMs NaN/-Infinity),
// so the next identity re-run compared against a delay that was never sane. Corrupt fresh
// delays arm 0 and record 0; +Infinity still stays pending on both paths.
test("replayStepDue/Arm: finite non-positive delays are due now, fresh corrupt delays arm 0", async () => {
  const { replayStepArm, replayStepDue } = await import("../client/graph");
  expect(replayStepDue(1000, 800, 1300, -100)).toEqual({ due: true, remainingMs: 0 });
  expect(replayStepDue(1000, 800, 1300, 0)).toEqual({ due: true, remainingMs: 0 });
  expect(replayStepArm(null, 0, 1000, -100)).toEqual({ record: { at: 0, scheduledAt: 1000, delayMs: 0 }, timeoutMs: 0 });
  expect(replayStepArm(null, 0, 1000, Number.NaN)).toEqual({ record: { at: 0, scheduledAt: 1000, delayMs: 0 }, timeoutMs: 0 });
  expect(replayStepArm(null, 0, 1000, Number.NEGATIVE_INFINITY)).toEqual({ record: { at: 0, scheduledAt: 1000, delayMs: 0 }, timeoutMs: 0 });
  expect(replayStepArm(null, 0, 1000, Number.POSITIVE_INFINITY)).toEqual({
    record: { at: 0, scheduledAt: 1000, delayMs: Number.POSITIVE_INFINITY },
    timeoutMs: Number.POSITIVE_INFINITY,
  });
  // A resume whose delay changed to a negative finite value is due: the in-flight
  // deadline is kept and the timeout is 0, not the negative remainingMs.
  expect(replayStepArm({ at: 0, scheduledAt: 1000, delayMs: 800 }, 0, 1300, -100)).toEqual({
    record: { at: 0, scheduledAt: 1000, delayMs: 800 },
    timeoutMs: 0,
  });
});

// ReplayBar timer interleaving: the step effect arms a setTimeout whose callback
// advances only while its record is still the published generation. Two windows
// must drop a superseded callback instead of stepping from the stale `at`:
// (1) a callback *already dequeued* when effect cleanup runs — clearTimeout
// cannot recall it, so cleanup must unpublish its own generation (identity-
// checked, never wiping a newer step's record); (2) a commit (scrub/pause)
// whose passive-effect cleanup has not flushed yet — the effect is a layout
// effect on every platform, so cleanup+re-arm publish synchronously inside
// the commit and the generation guard rejects the dequeued callback.
// Modelled here with the real replayStepArm records (identity is the guard).
// Planted-fault check: re-adding a verbatim timeoutMs pass-through arm, or
// resuming across a changed delay without adopting its remainingMs, breaks a
// due/not-due row in the replayStepDue suite above, and a cleanup that wipes
// the newest generation (unconditional `published = null`) fails below the
// `published === rearmed.record` assert; a cleanup missing its identity check
// lets `fire(2)` advance the stale step and fails the first drop assert.
test("replay timer: a dequeued callback dropped by cleanup invalidation never advances a stale step", async () => {
  const { replayStepArm } = await import("../client/graph");
  // Arm the step at=2, publish, capture the generation the timer closes over.
  const armed = replayStepArm(null, 2, 1000, 800);
  let published: typeof armed.record | null = armed.record;
  const generation = armed.record;
  const fire = (at: number): number | null => {
    if (published !== generation) return null; // dropped
    published = null;
    return at + 1;
  };
  // Cleanup (fixed): clearTimeout + identity-checked unpublish of own generation.
  const cleanup = () => {
    if (published === generation) published = null;
  };
  // Scrub to at=5 commits; the dequeued timer task runs after cleanup.
  cleanup();
  expect(fire(2)).toBeNull();
  // A newer arming published after cleanup is never wiped by the old cleanup.
  const rearmed = replayStepArm(null, 5, 2000, 800);
  published = rearmed.record;
  cleanup();
  expect(published).toBe(rearmed.record);
  expect(fire(2)).toBeNull();
  // The live generation still advances exactly once, then is spent.
  const liveFire = (at: number): number | null => {
    if (published !== rearmed.record) return null;
    published = null;
    return at + 1;
  };
  expect(liveFire(5)).toBe(6);
  expect(liveFire(5)).toBeNull();
});

// Line geometry: `(a.x + b.x) / 2` overflows to Infinity for two finite points past MAX/2
// (mentionsLayout accepts any finite positive width, e.g. a corrupt 1e308 layout), and a
// NaN/Infinity point made `len < 1` false so the bar rendered with non-finite style values.
// The midpoint is now a + d/2 and a non-finite length draws nothing.
// Per-frame loop cuts in graph.tsx, pinned against the forms they replace: the Hive
// wait label (one Map lookup, not has+get), the chest gate (same predicate, loop form),
// the live phases roster scan (last duplicate wins, as the byName Map did), the replay
// member set (inline fill, same membership), Line's zero-length reject before hypot,
// and the legend rows (same triples in order).
test("graph per-frame cuts match the forms they replace (exact)", async () => {
  const { legendItems, Line } = await import("../client/graph");
  const { livePhase } = await import("../shared/replay");
  const colors = { statusSuccess: "S", statusWarning: "W", accent: "A" } as never;
  expect(legendItems(colors, "hive")).toEqual([
    ["S", "Working"],
    ["W", "Waiting"],
  ]);
  expect(legendItems(colors, "mentions")).toEqual([
    ["S", "Working"],
    ["A", "Message just sent"],
  ]);
  const waiting = new Map<string, string>([
    ["a", "lead"],
    ["b", ""],
  ]);
  for (const n of ["a", "b", "zz"]) {
    const old = waiting.has(n) ? `@${waiting.get(n)}` : "";
    const on = waiting.get(n);
    const got = on !== undefined ? `@${on}` : "";
    expect(got).toBe(old);
  }
  const members = [
    { name: "dup", state: "working" },
    { name: "dup", state: "killed" },
    { name: "solo", state: "waiting" },
  ] as { name: string; state: "working" | "waiting" | "killed" }[];
  const byName = new Map(members.map((m) => [m.name, m]));
  for (const n of ["dup", "solo", "ghost"]) {
    let found: (typeof members)[number] | undefined;
    for (const m of members) if (m.name === n) found = m;
    expect(found).toBe(byName.get(n));
  }
  // Exact phases, not livePhase(found)===livePhase(byName.get(n)): after the
  // identity assert above both sides are the same object, so a livePhase that
  // returned "waiting" for every state passed, and "ghost" (found undefined)
  // skipped the lane altogether. Last duplicate wins: dup is killed -> done.
  expect(livePhase(members[0]! as never)).toBe("working");
  expect(livePhase(members[1]! as never)).toBe("done");
  expect(livePhase(members[2]! as never)).toBe("waiting");
  expect(livePhase(byName.get("dup")! as never)).toBe("done");
  expect(livePhase(byName.get("solo")! as never)).toBe("waiting");
  expect(byName.get("ghost")).toBeUndefined();
  const replayRef = new Set(members.map((m) => m.name));
  const replayGot = new Set<string>();
  for (const m of members) replayGot.add(m.name);
  expect([...replayGot].sort()).toEqual([...replayRef].sort());
  const threads = [
    { total: 0, done: 0 },
    { total: 3, done: 2 },
    { total: 2, done: 2 },
  ];
  for (const doneLen of [0, 2]) {
    const want = doneLen > 0 || threads.some((t) => t.total > 0 && t.done === t.total);
    let got = doneLen > 0;
    if (!got) for (const t of threads) if (t.total > 0 && t.done === t.total) { got = true; break; }
    expect(got).toBe(want);
  }
  const React = await import("react");
  const lineColors = { accent: "#a", foregroundMuted: "#b", foreground: "#c" } as never;
  const edge = { from: "a", to: "b", count: 2, viaAll: false, fresh: false } as never;
  const renderLine = (a: { x: number; y: number }, b: { x: number; y: number }) => {
    const el = React.createElement(Line as never, { colors: lineColors, a, b, edge } as never) as unknown as {
      type: { type: (p: never) => unknown };
      props: never;
    };
    return el.type.type(el.props);
  };
  expect(renderLine({ x: 5, y: 5 }, { x: 5, y: 5 })).toBeNull();
  expect(renderLine({ x: 0, y: 0 }, { x: -0, y: -0 })).toBeNull();
  expect(renderLine({ x: 0, y: 0 }, { x: 0.5, y: 0 })).toBeNull();
  expect(renderLine({ x: Number.NaN, y: 0 }, { x: 10, y: 10 })).toBeNull();
  expect(renderLine({ x: 0, y: 0 }, { x: 100, y: 0 })).not.toBeNull();
});

test("Line: huge finite points keep finite geometry, non-finite points draw nothing", async () => {
  const React = await import("react");
  const { Line, mentionsLayout } = await import("../client/graph");
  const colors = { accent: "#a", foregroundMuted: "#b", foreground: "#c" } as never;
  const edge = { from: "a", to: "b", count: 2, viaAll: false, fresh: false } as never;
  type Pt = { readonly x: number; readonly y: number };
  const render = (a: Pt, b: Pt) => {
    const el = React.createElement(Line as never, { colors, a, b, edge } as never) as unknown as {
      type: { type: (p: never) => unknown };
      props: never;
    };
    return el.type.type(el.props) as unknown as {
      props: {
        children: Array<{
          props: {
            style: {
              readonly position: string;
              readonly left: number;
              readonly top: number;
              readonly width: number;
              readonly height: number;
              readonly backgroundColor: string;
              readonly opacity: number;
              readonly transform: ReadonlyArray<{ readonly rotate: string }>;
            };
          };
        }>;
      };
    } | null;
  };
  const styleOf = (a: Pt, b: Pt) => render(a, b)?.props.children[0]!.props.style;
  expect(styleOf({ x: 0, y: 0 }, { x: 100, y: 0 })).toEqual({
    position: "absolute",
    left: 0,
    top: -1,
    width: 100,
    height: 2,
    backgroundColor: "#b",
    opacity: 0.45,
    transform: [{ rotate: "0rad" }],
  });
  expect(render({ x: 5, y: 5 }, { x: 5, y: 5 })).toBeNull();
  expect(render({ x: Number.NaN, y: 0 }, { x: 10, y: 10 })).toBeNull();
  expect(render({ x: Number.POSITIVE_INFINITY, y: 0 }, { x: 10, y: 10 })).toBeNull();
  // The regression input: the last row pair of a 20-node layout at width 1e308.
  const order = Array.from({ length: 20 }, (_, i) => `m${i}`);
  const { pos } = mentionsLayout(order, false, new Map(), 1e308);
  const pts = [...pos.values()];
  const a = pts.at(-1)!;
  const b = pts.at(-2)!;
  expect((a.x + b.x) / 2).toBe(Number.POSITIVE_INFINITY); // the old midpoint
  const style = styleOf(a, b)!;
  const len = Math.hypot(b.x - a.x, b.y - a.y);
  expect(style.left).toBe(a.x + (b.x - a.x) / 2 - len / 2);
  expect(style.top).toBe(a.y + (b.y - a.y) / 2 - 1);
  expect(Number.isFinite(style.left)).toBe(true);
  expect(Number.isFinite(style.top)).toBe(true);
  expect(Number.isFinite(style.width)).toBe(true);
});

// Numeric edges: a fractional/out-of-bounds replay index must not pace off a
// real-gap delay for the wrong step; a total past MAX_SAFE_INTEGER has no
// distinguishable cursor; a fractional count in (0, 1) must not make the
// edge bar height <= 0 (log2 negative, 0.5 -> height 0).
test("numeric: replayStepDelay/replayCursor/Line clamp unsafe indices, totals, counts", async () => {
  const { replayStepDelay, replayCursor, Line } = await import("../client/graph");
  const times = ["2026-01-01T00:00:00Z", "2026-01-01T00:00:04Z"];
  expect(replayStepDelay(times, 1, 2, true)).toBe(2000);
  expect(replayStepDelay(times, 1.5, 2, true)).toBe(400);
  expect(replayStepDelay(times, 99, 2, true)).toBe(400);
  expect(replayStepDelay(times, -1, 2, true)).toBe(400);
  expect(replayCursor(Number.MAX_SAFE_INTEGER - 1, Number.MAX_SAFE_INTEGER)).toBe(Number.MAX_SAFE_INTEGER - 1);
  expect(replayCursor(0, 2 ** 53 + 2)).toBeNull();
  expect(replayCursor(2 ** 53, 2 ** 53 + 2)).toBeNull();
  const React = await import("react");
  const colors = { accent: "#a", foregroundMuted: "#b", foreground: "#c" } as never;
  for (const count of [0.5, 0.1, 0.999]) {
    const edge = { from: "a", to: "b", count, viaAll: false, fresh: false } as never;
    const el = React.createElement(Line as never, { colors, a: { x: 0, y: 0 }, b: { x: 100, y: 0 }, edge } as never) as unknown as {
      type: { type: (p: never) => unknown };
      props: never;
    };
    const tree = el.type.type(el.props) as unknown as {
      props: { children: Array<{ props: { style: { height: number } } }> };
    };
    expect(tree.props.children[0]!.props.style.height).toBe(1);
  }
});

// Regression: child-exit handler released cross-process lock before verdict read,
// letting a rival claim+truncate the log mid-judgment. Exit notify must still hold it.
// Serial: process.env.PATH is process-wide and this test awaits with
// the rewritten PATH live, so a concurrent sibling spawning processes
// would resolve executables through this test's bin dir (and vice
// versa, its restore would clobber theirs).
test.serial("send exit notify still holds the cross-process lock until the verdict is read", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const { pathToFileURL } = await import("node:url");
  const { sendToAgy, onAgySendChange } = await import("../server/agysend");
  const root = scratchRoot("send-lock-");
  const workspace = join(root, "work");
  const logs = join(root, "logs");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(join(root, "antigravity-cli"), { recursive: true });
  const conv = "77777777-7777-4777-8777-777777777777";
  const db = new DatabaseSync(join(root, "antigravity-cli", "conversation_summaries.db"));
  db.exec("create table conversation_summaries (conversation_id text primary key, workspace_uris text, status text, not_fully_idle numeric, last_modified_time text not null default '')");
  db.prepare("insert into conversation_summaries (conversation_id, workspace_uris, status, not_fully_idle) values (?, ?, ?, ?)").run(conv, JSON.stringify([pathToFileURL(workspace).href]), "CASCADE_RUN_STATUS_IDLE", 0);
  db.close();
  const prevPath = globalThis.process.env.PATH;
  globalThis.process.env.PATH = join(import.meta.dir, "bin") + ":" + (prevPath ?? "");
  const lockPath = join(logs, conv + ".lock");
  const held: boolean[] = [];
  const heldNow = () => { try { readFileSync(lockPath); return true; } catch { return false; } };
  const off = onAgySendChange(conv, () => held.push(heldNow()));
  try {
    await sendToAgy("agy:antigravity-cli:" + conv, "hi", logs, root);
    expect(held).toEqual([true, true]);
    expect(heldNow()).toBe(false);
  } finally {
    off();
    if (prevPath === undefined) Reflect.deleteProperty(globalThis.process.env, "PATH");
    else globalThis.process.env.PATH = prevPath;
    rmSync(root, { recursive: true, force: true });
  }
});

// A host that fires cleanup without awaiting its promise must not turn a
// cleanup failure into an unhandled rejection, while an awaiting caller
// still observes that same rejection. Bun exits nonzero on an unhandled
// rejection, so reaching the awaited assertion after the ignored call (and
// the runner surviving the file) is the proof.
// Serial: mock.module registrations are process-wide and a concurrent
// sibling's re-mock between this test's register and its dynamic import
// replaces the registry entry it then imports under (proven for the
// narrator test under --concurrent --randomize).
test.serial("client teardown: an ignored rejection stays handled, awaiters still see it", async () => {
  mock.module("@getpaseo/plugin/client/ui", () => pluginUiStub);
  mock.module("@getpaseo/plugin/client", () => pluginClientStub);
  const { default: contribute } = await import(`../index.client?teardown=${Date.now()}${Math.random()}`);
  const boom = new Error("teardown boom");
  const client = {
    addScreen: () => async () => { throw boom; },
    addSidebarHeaderItem: () => async () => {},
    addCommandCenterItem: () => async () => {},
  };
  const cleanup = contribute(client as never) as () => Promise<void>;
  cleanup(); // deliberately unawaited, as a fire-and-forget host may invoke it
  // Settle on the shared promise itself, not a fixed 20 ms sleep a stalled
  // runner can beat before the rejection lands (which would let an
  // unhandled rejection through as a pass). Awaiting the same cleanup()
  // promise proves the rejection landed; the ignored branch already ran
  // attached to it, so the runner surviving is the handled proof.
  await expect(cleanup()).rejects.toBe(boom);
});

// claimGifExport (client/graph.tsx): a stale finally must not release a
// newer claim on the same flag box. Interleaving: claim A in flight, the
// box is cleared externally (remount/manual reset), claim B takes it, then
// A's promise finally runs a microtask turn later. The old unconditional
// `flag.current = false` in finally released B mid-flight, admitting a
// duplicate export on the next press. Release is identity-checked against
// the claiming generation (ReplayBar's guard shape).
test("claimGifExport: a stale finally cannot release a newer claim on the same box", async () => {
  const { claimGifExport } = await import("../client/graph");
  const flag = { current: false };
  let resolveA!: (v: unknown) => void;
  const pA = new Promise((r) => {
    resolveA = r;
  });
  expect(claimGifExport(flag, () => pA)).toBe(true);
  expect(flag.current).toBe(true);
  // External clear (remount handling / manual reset), then a newer claim.
  flag.current = false;
  let resolveB!: (v: unknown) => void;
  const pB = new Promise((r) => {
    resolveB = r;
  });
  expect(claimGifExport(flag, () => pB)).toBe(true);
  expect(flag.current).toBe(true);
  // The stale finally lands now.
  resolveA(undefined);
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  expect(flag.current).toBe(true);
  // B still owns the box: a third press is refused, no duplicate export.
  let launched = 0;
  expect(
    claimGifExport(flag, () => {
      launched++;
      return Promise.resolve();
    }),
  ).toBe(false);
  expect(launched).toBe(0);
  // B's own settle releases normally.
  resolveB(undefined);
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  expect(flag.current).toBe(false);
});

// lineCount's in-place newline walk (client/markdown.ts) must stay bit-identical
// to the split("\n") scalar reference it replaced, on every width lane: the
// documented degenerate guard (non-finite / <1 / subnormal-overflow widths fall
// back to 1 char/line) is pinned today only for 5e-324 (tests/seen.test.ts) at a
// 50-char post. A drift in the guard (e.g. `>= 1` becoming `> 0`, or the fallback
// becoming 0/NaN) or in the code-block +1 lane passes there yet flips the
// collapse verdict (`> COLLAPSED_LINES`): -0 height reads "long" forever via
// Infinity/width, NaN via a silent false. Pin every lane against the reference,
// with the result compared as integer bits (Object.is: -0 !== +0).
test("lineCount matches the split reference bit-for-bit on degenerate widths and code/para lanes", async () => {
  const { lineCount, parseMarkdown } = await import("../client/markdown");
  const refLineCount = (blocks: ReturnType<typeof parseMarkdown>, w: number): number => {
    const per = Number.isFinite(w) && w >= 1 ? w : 1;
    let total = 0;
    for (const b of blocks) {
      if (b.kind === "code") {
        for (const ln of b.text.split("\n")) total += Math.max(1, Math.ceil(ln.length / per));
        total += 1;
      }
      else {
        let len = 0;
        for (const s of b.spans) len += s.text.length;
        total += Math.max(1, Math.ceil(len / per));
      }
    }
    return total;
  };
  const widths = [0, -0, -1, 0.5, 0.999999, 1, 1.000001, 1.5, 2, 2.5, 3, 100, 1e6, 1e308, Number.MAX_VALUE, Number.MIN_VALUE, 5e-324, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY];
  const texts = ["", "x", "xy", "x".repeat(49), "x".repeat(50), "x".repeat(51), "x\n\ny", "```\n```", "```\na\n```", "```\na\n\n```", "```\na\r\nb\r\n```", "```\ncode\r\n```", "```\nx\r```", "a\n\n- b\n\n```\nc\nd\n```\n\ntail", "**a** `bb` @x", "\u{1F600}".repeat(7)];
  let checked = 0;
  for (const t of texts) {
    const blocks = parseMarkdown(t);
    for (const w of widths) {
      expect(lineCount(blocks, w), `width ${String(w)} text ${JSON.stringify(t).slice(0, 24)}`).toBe(refLineCount(blocks, w));
      expect(Object.is(lineCount(blocks, w), refLineCount(blocks, w))).toBe(true);
      checked++;
    }
  }
  expect(checked).toBe(texts.length * widths.length);
  expect(lineCount(parseMarkdown("```\n```"), 100)).toBe(2);
  expect(lineCount([{ kind: "para", spans: [{ kind: "text", text: "" }] }], 100)).toBe(1);
  expect(lineCount([{ kind: "code", text: "" }], 100)).toBe(2);
  expect(lineCount(parseMarkdown("x".repeat(1000)), Number.MAX_VALUE)).toBe(1);
});

// isSpace in client/markdown.ts is a hand-enumerated JS \s lane set (char-code
// form of the trim/regex scalar reference it replaced, stated exact there and
// pinned only on named code points in tests/markdown.test.ts: U+2002 and
// U+2004..U+2009 appeared nowhere, so dropping one constant — or widening the
// 8192..8202 range by one — passed every test while U+2004-indented bullets
// and trailing U+2004 trims silently changed shape). Pin every \s code point
// positive on both lanes it feeds (leading indent before a bullet, trailing
// para trim) and the code point just outside each range/singleton negative,
// against the /\s/ reference itself.
test("parseMarkdown isSpace lanes match JS \\s on every code point and its edges", async () => {
  const { parseMarkdown } = await import("../client/markdown");
  // The exact JS \s set, built by probing /\s/ so the pin cannot drift from it.
  const whitespace: number[] = [];
  for (let cp = 0; cp < 0x10000; cp++) if (/\s/.test(String.fromCharCode(cp))) whitespace.push(cp);
  expect(whitespace.length).toBe(25);
  let checked = 0;
  for (const cp of whitespace) {
    const ch = String.fromCharCode(cp);
    if (cp !== 0x0a) {
      // LF splits lines, so it cannot indent: every other \s char must let
      // the bullet gate see past it (skipSpace + isBulletAt lanes).
      expect(parseMarkdown(ch + "- item"), `lead U+${cp.toString(16)}`).toEqual([
        { kind: "bullet", marker: "•", depth: 0, spans: [{ kind: "text", text: "item" }] },
      ]);
      checked++;
    }
    // Trailing lane (thi walk): a \s char after text is trimmed away.
    expect(parseMarkdown("x" + ch), `trail U+${cp.toString(16)}`).toEqual([{ kind: "para", spans: [{ kind: "text", text: "x" }] }]);
    checked++;
  }
  // One past each edge of every range/singleton in the set, plus the usual
  // impostors (NEL, ZWSP, word joiner): none may act as whitespace.
  const edges = [0x08, 0x0e, 0x85, 0xa1, 0x167f, 0x1681, 0x200b, 0x2027, 0x2030, 0x205e, 0x2060, 0x2fff, 0x3001, 0xfefe];
  for (const cp of edges) {
    expect(/\s/.test(String.fromCharCode(cp))).toBe(false);
    const ch = String.fromCharCode(cp);
    expect(parseMarkdown(ch + "- item")[0]?.kind, `lead-neg U+${cp.toString(16)}`).toBe("para");
    expect(parseMarkdown("x" + ch), `trail-neg U+${cp.toString(16)}`).toEqual([{ kind: "para", spans: [{ kind: "text", text: "x" + ch }] }]);
    checked += 2;
  }
  expect(checked).toBe(24 + 25 + 2 * edges.length);
});

// The NAVIGATE/FEEDBACK gap stamps started at 0, but performance.now() counts
// from the time origin: a first click posted within NAVIGATE_GAP_MS of load
// computed now - 0 < 1000 and was throttled though no click preceded it (READY
// survived via its `ready` guard; NAVIGATE has none). Pin with the clock
// mocked near the origin: the first NAVIGATE fires, an in-gap repeat does not,
// and one past the gap fires again. Non-vacuity: the in-gap repeat proves the
// throttle itself still works, so "always fire" cannot pass this.
// Serial: mock.module("react")/mock.module("react/jsx-runtime") and the
// globalThis.performance stub below are process-wide, and this test awaits
// a dynamic import under them, so a concurrent sibling re-mocking react or
// installing its own performance between this test's register and import
// swaps the registry under the import (proven under --concurrent
// --randomize: frameProps stayed null, 8 seeds failed).
test.serial("narrator: first NAVIGATE inside the first gap since the time origin is not throttled", async () => {
  const effects: (() => void)[] = [];
  const layouts: (() => void)[] = [];
  const slots: unknown[] = [];
  let slot = 0;
  const noopHook = () => undefined;
  // Spread the real react and override only the hooks this harness drives:
  // an identity memo here would poison every later first-import in this
  // process (graph.tsx's memo'd Line loses its wrapper and stays poisoned
  // even after re-mocking react with the real module). Real memo keeps
  // later imports correct in any test order.
  const RealReact = createRequire(import.meta.url)("../node_modules/react/index.js") as Record<string, unknown>;
  mock.module("react", () => ({
    ...RealReact,
    useContext: () => null,
    useState: (v: unknown) => [typeof v === "function" ? (v as () => unknown)() : v, () => {}],
    useReducer: (_r: unknown, v: unknown) => [v, () => {}],
    useSyncExternalStore: () => undefined,
    useId: () => ":r0:",
    useTransition: () => [false, (fn: () => void) => fn()],
    useDeferredValue: (v: unknown) => v,
    useImperativeHandle: noopHook,
    useDebugValue: noopHook,
    startTransition: (fn: () => void) => fn(),
    lazy: () => () => null,
    forwardRef: (fn: unknown) => fn,
    Fragment: Symbol.for("react.fragment"),
    StrictMode: Symbol.for("react.strict_mode"),
    Suspense: Symbol.for("react.suspense"),
    useRef: (init: unknown) => {
      const i = slot++;
      if (slots[i] === undefined) slots[i] = { current: init };
      return slots[i];
    },
    useMemo: (fn: () => unknown, deps: unknown[]) => {
      const i = slot++;
      const cur = slots[i] as { deps: unknown[]; val: unknown } | undefined;
      if (cur && cur.deps.length === deps.length && cur.deps.every((d, j) => Object.is(d, deps[j]))) return cur.val;
      const v = fn();
      slots[i] = { deps: [...deps], val: v };
      return v;
    },
    useCallback: (fn: () => unknown) => fn,
    useEffect: (fn: () => void) => { effects.push(fn); },
    useLayoutEffect: (fn: () => void) => { layouts.push(fn); },
  }));
  mock.module("react/jsx-runtime", () => ({ jsx: (t: unknown, p: unknown) => ({ type: t, props: p }), jsxs: (t: unknown, p: unknown) => ({ type: t, props: p }), Fragment: Symbol.for("react.fragment") }));
  let frameProps: { onMessage?: (m: unknown) => void; ref?: { current: unknown } } | null = null;
  const handle = { postMessage: () => {} };
  mock.module("@getpaseo/plugin/client/ui", () => ({
    // Include every name other hermes-imported modules need from this package:
    // mock.module is process-wide, a later first-import under this shape
    // (index.client's SidebarRow) resolves its named imports against it.
    ...pluginUiStub,
    HtmlFrame: (props: NonNullable<typeof frameProps> & { ref: { current: unknown } }) => { frameProps = props; if (props.ref) props.ref.current = handle; return null; },
  }));
  const { NarratorPage } = await import(`../client/narrator?navgap=${Date.now()}${Math.random()}`);
  const { parseAgySwarm } = await import("../server/agy");
  const colors = { surface0: "s0", foreground: "fg", surface1: "s1", border: "b", accent: "a1", accentForeground: "af", surface2: "s2", foregroundMuted: "fm", statusDanger: "d" } as never;
  const VIEW = JSON.stringify({
    as_of_seq: 3, headline: "on track", running_summary: "writing",
    attention: [{ id: "a1", kind: "review", severity: "med", title: "Review", refs: [{ seq: 2 }], actions: [{ type: "board_post", target: 2 }] }],
    workstreams: [], milestones: [], feedback_ack: { text: "ok" },
  });
  const ROSTER = JSON.stringify({ members: { coordinator: { role: "coordinator" }, writer: { role: "worker" }, narrator: { role: "narrator" } } });
  const BOARD = [1, 2, 3].map((seq) => JSON.stringify({ seq, agent: "writer", text: `post ${seq}` })).join("\n");
  const swarm = parseAgySwarm("x", ROSTER, BOARD, undefined, () => ({ path: "mem:navgap", text: VIEW, html: "<p>hi</p>", fileOk: () => false }))!;
  const actions: unknown[] = [];
  const render = (props: Record<string, unknown>) => {
    slot = 0;
    // Real memo wraps NarratorPage: unwrap to the inner component function.
    const NarratorInner = ((NarratorPage as unknown as { type?: unknown }).type ?? NarratorPage) as (p: Record<string, unknown>) => { type: (p: never) => unknown; props: never } | null;
    const el = NarratorInner(props);
    if (el && typeof el.type === "function") el.type(el.props);
  };
  render({ colors, swarm, onAction: (a: unknown) => actions.push(a), onFail: () => {} });
  for (const fn of layouts.splice(0)) fn();
  for (const fn of effects.splice(0)) fn();
  const realDescriptor = Object.getOwnPropertyDescriptor(globalThis, "performance");
  let now = 400; // inside the first 1000 ms since the time origin
  Object.defineProperty(globalThis, "performance", { value: { now: () => now }, configurable: true });
  try {
    const nav = { type: "NAVIGATE", action: { type: "board_post", target: 2 } };
    frameProps!.onMessage!(nav);
    expect(actions).toHaveLength(1); // first click: no stamp precedes it
    now = 900; // 500 ms later: inside the gap from the accepted click
    frameProps!.onMessage!(nav);
    expect(actions).toHaveLength(1); // throttled repeat
    now = 1400; // exactly the gap after the accepted click: passes
    frameProps!.onMessage!(nav);
    expect(actions).toHaveLength(2);
  } finally {
    if (realDescriptor) Object.defineProperty(globalThis, "performance", realDescriptor);
    else delete (globalThis as { performance?: unknown }).performance;
  }
});

// lint:json's duplicate scan recursed once per nesting level, refusing valid
// JSON deeper than the call stack (~50k in Bun: "Maximum call stack size
// exceeded") though JSON.parse accepts it. The scan is iterative now; pin a
// 100k-deep valid file passing and a duplicate buried at 50k still refused by
// key, so neither a stack cap nor a shallow-only scan can pass.
test("lint:json accepts deeply nested valid JSON and still finds a buried duplicate", async () => {
  const root0 = join(import.meta.dir, "..");
  const dir = scratchRoot("lint-json-deep-");
  try {
    mkdirSync(join(dir, "scripts"), { recursive: true });
    mkdirSync(join(dir, "tests"), { recursive: true });
    writeFileSync(join(dir, "package.json"), "{}\n");
    writeFileSync(join(dir, ".tool-versions"), `bun ${Bun.version}\n`);
    writeFileSync(join(dir, "scripts", "lint-json.ts"), readFileSync(join(root0, "scripts", "lint-json.ts"), "utf8"));
    writeFileSync(join(dir, "scripts", "lint-tree.ts"), readFileSync(join(root0, "scripts", "lint-tree.ts"), "utf8"));
    const run = async () => {
      const proc = Bun.spawn(["bun", "scripts/lint-json.ts"], { cwd: dir, stdout: "pipe", stderr: "pipe" });
      const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
      return { code, out, err };
    };
    writeFileSync(join(dir, "deep.json"), "[".repeat(100_000) + "]".repeat(100_000) + "\n");
    writeFileSync(join(dir, "deepobj.json"), '{"a":'.repeat(50_000) + "1" + "}".repeat(50_000) + "\n");
    const clean = await run();
    expect(clean.code, clean.err).toBe(0);
    expect(clean.out).toContain("all parse");
    rmSync(join(dir, "deep.json"));
    rmSync(join(dir, "deepobj.json"));
    writeFileSync(join(dir, "deepdup.json"), "[".repeat(50_000) + '{"k":1,"k":2}' + "]".repeat(50_000) + "\n");
    const dup = await run();
    expect(dup.code).toBe(1);
    expect(dup.err).toContain('deepdup.json: duplicate object key "k"');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// The duplicate scan may miss a repeat but must never invent one: lines inside
// a multi-line quoted scalar are text, and a brace inside a plain scalar opens
// no mapping.
test("lint:yaml duplicate scan reads quoted and plain scalar text as text", async () => {
  const { yamlLintVerdict } = await import("../scripts/lint-yaml");
  for (const text of [
    'a: "first\n  b: 1\n  b: 2"\n',
    "a:\n  - 'x\n    b: 1\n    b: ''2'\n",
    'a:\n  "x\n  b: 1\n  b: 2"\n',
    '--- "x\nb: 1\nb: 2"\n',
    'a: !!str "x\n  b: 1\n  b: 2"\n',
    "run: jq {a:1, a:2}\n",
    "x: {a:1, a:2}\n",
    // Explicit keys: each entry's value is its own mapping, and a key may span lines.
    "? a\n: b: 1\n  c: 2\n? d\n: b: 1\n  c: 2\n",
    "? |\n  a: 1\n  a: 2\n: x\n",
    "?\n  a\n: b: 1\n  c: 2\n?\n  d\n: b: 1\n  c: 2\n",
    // An apostrophe inside a plain flow scalar opens no quote.
    "x: {a: don't, b: 1}\ny: {c: won't, a: 3}\n",
    "x: [rock 'n roll, {a: don't, b: 1}]\ny: {c: won't, a: 3}\n",
    "x: {a: !!str 'b, a: 1', c: \"d, a: 2\"}\n",
    // Block scalars behind an anchor or tag, with the chomping sign first, or on their own line.
    "run: &s |\n  a: 1\n  a: 2\n",
    "- !!str >-\n  a: 1\n  a: 2\n",
    "--- !!str |\na: 1\na: 2\n",
    "a: |-2\n    b: 1\n    b: 2\n",
    "a:\n  |\n  b: 1\n  b: 2\n",
    // A plain value continued on a line that looks like a flow mapping.
    'a: text\n  {"b":1,"b":2}\n',
  ]) {
    expect(() => Bun.YAML.parse(text), text).not.toThrow();
    expect(yamlLintVerdict(text), text).toBeNull();
  }
  // The scan resumes after the scalar, and an unclosed bracket in plain text hides nothing.
  expect(yamlLintVerdict('a: "x\n  y"\nb: 1\nb: 2\n')).toBe('duplicate mapping key "b"');
  expect(yamlLintVerdict("a: use [x\nb: 1\nb: 2\n")).toBe('duplicate mapping key "b"');
  expect(yamlLintVerdict("x: &n {a: 1, a: 2}\n")).toBe('duplicate mapping key "a"');
  expect(yamlLintVerdict("x: {a: don't, a: 2}\n")).toBe('duplicate mapping key "a"');
  expect(yamlLintVerdict("x: &n\n  a: 1\n  a: 2\n")).toBe('duplicate mapping key "a"');
  expect(yamlLintVerdict("run: &s |\n  a: 1\nb: 1\nb: 2\n")).toBe('duplicate mapping key "b"');
});

// lint-yaml duplicate scan decoded its own double-quoted escapes and missed
// every YAML escape except \n \t \r \0 \\ \" \xXX \uXXXX: a \U0001F600 key never
// matched the same key spelled literally, and \a/\e/\N/\_/\L/\P keys never
// matched their literal control characters, so the duplicate passed (Bun last-win).
test("lint:yaml duplicate scan decodes backslash-U and named escapes", async () => {
  const { yamlLintVerdict } = await import("../scripts/lint-yaml");
  const e = String.fromCharCode(92);
  const dupOf = (k: string) => "duplicate mapping key " + JSON.stringify(k);
  const pairs: [string, string][] = [
    [e + "U0001F600", "\u{1F600}"],
    [e + "U00000041", "A"],
    [e + "a", "\u0007"],
    [e + "b", "\b"],
    [e + "f", "\f"],
    [e + "v", "\v"],
    [e + "e", "\u001b"],
    [e + "N", "\u0085"],
    [e + "_", "\u00a0"],
    [e + "L", "\u2028"],
    [e + "P", "\u2029"],
  ];
  for (const [spell, lit] of pairs) {
    expect(yamlLintVerdict("\"" + spell + "\": 1\n\"" + lit + "\": 2\n"), spell).toBe(dupOf(lit));
    expect(yamlLintVerdict("{\"" + spell + "\": 1, \"" + lit + "\": 2}"), "flow " + spell).toBe(dupOf(lit));
  }
  expect(yamlLintVerdict("\"" + e + "U0001F600\": 1\n\"" + e + "U0001F601\": 2\n")).toBeNull();
  expect(yamlLintVerdict("\"" + e + "a\": 1\n\"" + e + "b\": 2\n")).toBeNull();
  for (const bad of [e + "U0000D800", e + "U00110000"]) {
    expect(() => yamlLintVerdict("\"" + bad + "\": 1\n\"x\": 2\n"), bad).toThrow(/YAML Parse error/);
  }
});

// A linked phone source is neither isFile() nor isDirectory(): the old listing
// skipped it whole, so a `.ts` symlink carrying a missing method (or a linked
// dir shadowing scanned sources) passed the gate unchecked while the count
// still printed as decided. Planted faults pin both shapes refused by name.
test("the phone gate refuses symlink entries instead of skipping them unscanned", () => {
  const root = scratchRoot("phone-gate-symlink-");
  try {
    writeFileSync(join(root, "target.ts"), "a.toSorted(c)\n");
    mkdirSync(join(root, "client"), { recursive: true });
    const { symlinkSync } = require("node:fs") as typeof import("node:fs");
    symlinkSync(join(root, "target.ts"), join(root, "client", "linked.ts"));
    expect(() => phoneFiles(root, "client")).toThrow(/client\/linked\.ts is a symlink/);
    rmSync(join(root, "client", "linked.ts"));
    mkdirSync(join(root, "elsewhere"), { recursive: true });
    writeFileSync(join(root, "elsewhere", "hidden.ts"), "a.toSorted(c)\n");
    symlinkSync(join(root, "elsewhere"), join(root, "client", "linkeddir"));
    expect(() => phoneFiles(root, "client")).toThrow(/client\/linkeddir is a symlink/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// SIMD-review lane equivalence (auto-fix, test-only): fetchSheets in
// client/art.tsx runs overlapping callers concurrently and joins the ones
// already in flight instead of refetching, then reports each sheet it
// landed in the cache back to the caller that joined (the joined lane,
// after the Promise.all join): a caller that only joined another caller's
// fetch took part in the work but returned nothing for it, so the joined
// sheets are copied from the cache into its result. The existing pin
// (tests/art.test.ts) checks the wire sends and the cache contents, never
// the joined lane's return value: a joiner returning {} would pass there
// while its caller treats the sheets as not-ready and refetches. Pin the
// return lanes exactly: the fetcher returns the fetched images, a pure
// joiner returns the joined sheets under their own names (nothing
// unasked), every name is fetched exactly once across the concurrent
// batch, and the cache holds each sheet. A short batch (a name nobody
// returns) below delivers nothing extra and sends the name once.
test("fetchSheets joined lane returns the joined sheets to a pure joiner, every name once", async () => {
  const { fetchSheets } = await import("../client/art");
  const cache = new Map<string, unknown>();
  const client = {
    getQueryData: (k: readonly string[]) => cache.get(k[1]!),
    setQueryData: (k: readonly string[], v: unknown) => { cache.set(k[1]!, v); },
    setQueryDefaults: () => {},
  } as never;
  const sheetFor = (n: string) => ({ uri: "x:" + n, rows: 1, cols: 1, frameW: 1, frameH: 1 });
  const sent: string[][] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const assets = async (input: { sheets?: string[] }) => {
    sent.push([...(input.sheets ?? [])]);
    await gate;
    const images: Record<string, unknown> = {};
    for (const n of input.sheets ?? []) images[n] = sheetFor(n);
    return { images } as never;
  };
  // Fetcher starts the in-flight fetch; the joiner asks for the same sheet
  // plus one it does not join, so the joiner both joins and fetches.
  const fetching = fetchSheets(client, assets as never, ["mage", "rogue"]);
  const joining = fetchSheets(client, assets as never, ["mage", "healer"]);
  // Settle on the wire-send count, not a wall sleep: `sent` lands in
  // fetchSheets' synchronous prefix (register-before-await), so the join
  // is already decided once both sends are on the wire. A Bun.sleep(0)
  // judged only by scheduling could expire before a throttled runner
  // reached the join, releasing early and refetching mage — but the
  // verdict must be the work count (`sent`), never wall time. Poll through
  // waitFor (its monotonic deadline), not a fixed 500-microtask budget: a
  // budget counted in turns expires before work that needs a macrotask turn
  // (a throttled runner, an extra await hop) ever lands, failing a healthy
  // build on scheduling alone; the count, not the turn budget, decides.
  await waitFor(() => sent.length >= 2, 2000, "fetchSheets both sends on the wire", 1);
  expect(sent).toEqual([["mage", "rogue"], ["healer"]]);
  release();
  const [fetched, joinedRet] = await Promise.all([fetching, joining]);
  // Every name on the wire exactly once: the joiner never refetches mage.
  expect(sent.flat().sort()).toEqual(["healer", "mage", "rogue"]);
  expect(sent).toEqual([["mage", "rogue"], ["healer"]]);
  // Fetcher lane: its own fetched images.
  expect(fetched).toEqual({ mage: sheetFor("mage"), rogue: sheetFor("rogue") });
  // Joined lane: the joined sheet lands in the joiner's result under its
  // own name, beside the sheet it fetched itself; the cache holds all three.
  expect(joinedRet).toEqual({ mage: sheetFor("mage"), healer: sheetFor("healer") });
  expect(cache.get("mage")).toEqual(sheetFor("mage"));
  expect(cache.get("healer")).toEqual(sheetFor("healer"));
  expect(cache.get("rogue")).toEqual(sheetFor("rogue"));
  // Pure joiner (every name already in flight): returns the joined sheets
  // and sends nothing of its own.
  let release2!: () => void;
  const gate2 = new Promise<void>((resolve) => { release2 = resolve; });
  const sent2: string[][] = [];
  const assets2 = async (input: { sheets?: string[] }) => {
    sent2.push([...(input.sheets ?? [])]);
    await gate2;
    const images: Record<string, unknown> = {};
    for (const n of input.sheets ?? []) images[n] = sheetFor(n);
    return { images } as never;
  };
  const fetching2 = fetchSheets(client, assets2 as never, ["ninja"]);
  const pureJoin = fetchSheets(client, assets2 as never, ["ninja"]);
  // Same work-count settle as above: the single send is on the wire in
  // the synchronous prefix, so polling `sent` decides load-independently
  // where a sleep(0) could release before the join registered. waitFor's
  // monotonic deadline, not a 500-turn budget that can expire first.
  await waitFor(() => sent2.length >= 1, 2000, "fetchSheets single send on the wire", 1);
  expect(sent2).toEqual([["ninja"]]);
  release2();
  const [fetched2, pureRet] = await Promise.all([fetching2, pureJoin]);
  expect(sent2).toEqual([["ninja"]]);
  expect(fetched2).toEqual({ ninja: sheetFor("ninja") });
  expect(pureRet).toEqual({ ninja: sheetFor("ninja") });
  // Short batch: a name nobody returns fetches once, returns nothing for
  // it (only names this caller asked for; unasked joins stay out) and the
  // cache stays untouched for it.
  const shortSent: string[][] = [];
  const shortAssets = async (input: { sheets?: string[] }) => {
    shortSent.push([...(input.sheets ?? [])]);
    return { images: {} } as never;
  };
  const shortRet = await fetchSheets(client, shortAssets as never, ["ghost"]);
  expect(shortSent).toEqual([["ghost"]]);
  expect(shortRet).toEqual({});
  expect(cache.has("ghost")).toBe(false);
});

// SIMD-review lane equivalence (auto-fix, test-only): lint-yaml flow lanes
// (flowDup value lane, valueFlowDupFrom sequence lane) must reach a dup
// as the value itself, as a later sequence element, and inside a sequence
// nested in a flow mapping value. Clean groups and quoted braces decide
// nothing. A lane that stops at the first clean group, or skips a bracket
// group whole in a flow value, must fail here.
test("lint:yaml flow lanes reach dups in later and nested sequence elements", async () => {
  const { yamlLintVerdict } = await import("../scripts/lint-yaml");
  const dup = (k: string) => "duplicate mapping key " + JSON.stringify(k);
  const hits: [string, string][] = [
    ["a: [{b: 1}, {b: 1, b: 2}]\n", dup("b")],
    ["a: [{b: 1}, {c: 1, c: 2}]\n", dup("c")],
    ["a: [{b: 1}, 42, {b: 1, b: 2}]\n", dup("b")],
    ["a: [{b: 1}, [{b: 1, b: 2}]]\n", dup("b")],
    ["a: {x: [{b: 1, b: 2}]}\n", dup("b")],
    ["a: {x: [{b: 1}, {b: 1, b: 2}]}\n", dup("b")],
    ["a: {x: [[{b: 1, b: 2}]]}\n", dup("b")],
    ["a: {x: [{b: 1}], x: 2}\n", dup("x")],
    ["a: {x: [{b: 1}, {b: 2}], x: 3}\n", dup("x")],
    ["a: {x: {y: 1}, x: 2}\n", dup("x")],
  ];
  for (let i = 0; i < hits.length; i++) expect(yamlLintVerdict(hits[i]![0]), hits[i]![0].trim()).toBe(hits[i]![1]);
  const clean = [
    "a: [{b: 1}, {b: 2}]\n",
    "a: {x: [{b: 1}, {b: 2}]}\n",
    "a: [\"{b: 1, b: 2}\", {c: 1}]\n",
    "a: {x: [\"{b: 1, b: 2}\"]}\n",
  ];
  for (let i = 0; i < clean.length; i++) expect(yamlLintVerdict(clean[i]!), clean[i]!.trim()).toBeNull();
});

// Deep flow nesting decides by dup, not by depth: the single-pass resume
// past a scanned group (see flowDup in scripts/lint-yaml.ts) replaced a
// char-by-char re-walk per level. A stack cap, a depth cap, or a lane that
// stops at the first clean group must fail one of these verdicts. No
// millisecond figure is asserted: the verdicts are load-independent.
test("lint:yaml deep flow nesting still finds dups and passes clean groups", async () => {
  const { yamlLintVerdict } = await import("../scripts/lint-yaml");
  const dupB = "duplicate mapping key " + JSON.stringify("b");
  const nest = (inner: string, n: number) => "a: " + "{x: ".repeat(n) + inner + "}".repeat(n) + "\n";
  for (const n of [400, 2000]) {
    expect(yamlLintVerdict(nest("{b: 1}", n)), `clean depth ${n}`).toBeNull();
    expect(yamlLintVerdict(nest("{b: 1, b: 2}", n)), `dup depth ${n}`).toBe(dupB);
  }
  expect(yamlLintVerdict("a: " + "[".repeat(400) + "1" + "]".repeat(400) + "\n")).toBeNull();
});

// Hot-loop cut pins (auto-fix): lanes the hoisted/reused forms must keep
// byte-identical. parseTime reuses the fast-lane digit codes in its
// rewrite-lane validity check; swarmRowPropsEqual hoists the party length;
// the marker lane in lint-yaml reads one trim for both its gates. Each lane
// below flips if the reused value is wired to the wrong gate.

// parseTime: nonexistent days read NaN on both lanes (fast space form and
// the length>=10 rewrite lane: T-form and date-only), real leap days parse.
test("parseTime reused-digit lane keeps calendar verdicts on both paths", async () => {
  const { parseTime } = await import("../client/bits");
  for (const t of [
    "2023-02-29 10:00:00",
    "2023-02-29T10:00:00Z",
    "2023-02-29",
    "2026-04-31 10:00:00",
    "2100-02-29 10:00:00",
    "2026-13-01 10:00:00",
    "2026-12-00 10:00:00",
  ]) {
    expect(Number.isNaN(parseTime(t)), t).toBe(true);
  }
  for (const t of ["2024-02-29 10:00:00", "2024-02-29T10:00:00Z", "2000-02-29 10:00:00", "2026-01-31 10:00:00"]) {
    expect(Number.isFinite(parseTime(t)), t).toBe(true);
  }
  expect(parseTime("2026-12-10 10:00:00")).toBe(Date.parse("2026-12-10 10:00:00"));
  expect(parseTime("2026-12-10T10:00:00Z")).toBe(Date.parse("2026-12-10T10:00:00Z"));
});

// swarmRowPropsEqual: the hoisted party length must still gate length,
// name and state per slot, plus the provider lane and identity lanes.
test("swarmRowPropsEqual hoisted party length keeps every field lane", async () => {
  const { swarmRowPropsEqual } = await import("../client/screens");
  const s = (patch: Record<string, unknown> = {}) =>
    ({
      id: "1", title: "t", source: "paseo", providers: ["a", "b"], members: 1, working: 1, needsYou: 0, alerts: 0,
      posts: 1, updated: "u", coordinator: "c",
      party: [{ name: "m1", state: "working" }, { name: "m2", state: "waiting" }],
      ...patch,
    }) as never;
  const onOpen = () => {};
  const onWarm = () => {};
  const colors = {} as never;
  const row = (sum: unknown, patch: Record<string, unknown> = {}) =>
    ({ colors, art: undefined, s: sum, compact: false, onOpen, onWarm, ...patch }) as never;
  const base = row(s());
  expect(swarmRowPropsEqual(base, row(s()))).toBe(true);
  expect(swarmRowPropsEqual(base, row(s({ party: [{ name: "m1", state: "working" }] })))).toBe(false);
  expect(swarmRowPropsEqual(base, row(s({ party: [{ name: "m1", state: "working" }, { name: "m2", state: "working" }] })))).toBe(false);
  expect(swarmRowPropsEqual(base, row(s({ party: [{ name: "m1", state: "working" }, { name: "zz", state: "waiting" }] })))).toBe(false);
  expect(swarmRowPropsEqual(base, row(s({ providers: ["a", "c"] })))).toBe(false);
  expect(swarmRowPropsEqual(base, row(s({ providers: ["a"] })))).toBe(false);
  expect(swarmRowPropsEqual(base, row(s(), { compact: true }))).toBe(false);
  expect(swarmRowPropsEqual(base, row(s(), { onOpen: () => {} }))).toBe(false);
});

// lint-yaml marker lane: one trim serves the empty gate and the scalar
// header test; marker scalars own their bodies, later docs still scan.
test("lint:yaml marker lane: marker scalars and empty-marker gates keep verdicts", async () => {
  const { yamlLintVerdict } = await import("../scripts/lint-yaml");
  const dup = (k: string) => "duplicate mapping key " + JSON.stringify(k);
  const cases: [string, string | null][] = [
    ["k: |\n  a: 1\n  a: 2\n", null],
    ["k: |  \n  a: 1\n  a: 2\nj: 1\n", null],
    ["k:\t|\n  a: 1\n  a: 2\n", null],
    ["k: |\nx: 1\nx: 2\n", dup("x")],
    ["- |\n  a: 1\n  a: 2\n- b: 1\n", null],
    ["|\n  a: 1\n  a: 2\n", null],
    ["| \n a: 1\n---\nb: 1\nb: 2\n", dup("b")],
    ["--- |\n  a: 1\n  a: 2\n---\nb: 1\nb: 2\n", dup("b")],
    ["---\na: 1\na: 2\n", dup("a")],
    ["---   \na: 1\na: 1\n", dup("a")],
    ["a: 1\n...\n", null],
    ["k:    v\nk: 2\n", dup("k")],
  ];
  for (let i = 0; i < cases.length; i++) expect(yamlLintVerdict(cases[i]![0]), cases[i]![0].trim()).toBe(cases[i]![1]);
});

// SIMD-review lane equivalence (auto-fix, bug+test): lint-yaml's duplicate
// scan split lines on LF only while Bun.YAML (and the document-count scan)
// split on LF, CR, and CRLF. A CR-only stream read as one line and missed
// every block dup; a CRLF line kept its trailing CR, so a block-scalar
// header value never matched and scalar body lines leaked back in as keys
// (a false dup inside block-scalar bodies, a second-doc dup missed). Every
// spelling of every line below must give the LF verdict exactly.
test("lint:yaml dup scan splits CRLF and CR like the parser, not LF only", async () => {
  const { yamlLintVerdict } = await import("../scripts/lint-yaml");
  const dup = (k: string) => "duplicate mapping key " + JSON.stringify(k);
  const battery: [string, string | null][] = [
    ["a: 1\nb: 2\na: 3\n", dup("a")],
    ["- a: 1\n  a: 2\n", dup("a")],
    ["a: 1\n---\na: 2\n", null],
    ["a: 1\n---\nb: 2\nb: 3\n", dup("b")],
    ["a: 1\n...\nb: 1\nb: 2\n", dup("b")],
    ["a: |\n  b: 1\n  b: 2\nc: 3\nc: 4\n", dup("c")],
    ["a: |\n  b: 1\n  b: 2\n", null],
    ["a: >\n  x: 1\n  x: 2\nb: 1\nb: 2\n", dup("b")],
    ["k:\n  |\n    a: 1\n    a: 2\nj: 1\nj: 2\n", dup("j")],
    ["--- |\n  a: 1\n  a: 2\n", null],
    ["a: {b: 1, b: 2}\n", dup("b")],
  ];
  for (const [text, want] of battery) {
    for (const ending of ["\n", "\r\n", "\r"]) {
      const spelled = text.replaceAll("\n", ending);
      expect(yamlLintVerdict(spelled), JSON.stringify(spelled.slice(0, 24)) + " ending " + JSON.stringify(ending)).toBe(want);
    }
  }
});

// SIMD-review lane equivalence (auto-fix, bug+test): lint-yaml's flow
// sequence lane only ran in value position after a `key:`/`---`. A flow
// sequence as the whole node — document root, a nested value on its own
// line, or a `- [...]` sequence entry — fell to the plain-scalar path
// with value === "", so a dup inside it passed silently ([{b: 1, b: 2}],
// - [{...}], a:\n  [{...}]) while the `a: [{...}]` twin refused. Every
// node-position spelling below must give the value-position verdict
// exactly; clean twins, quoted bracket text, and block-scalar bodies
// decide nothing, and deep nesting decides by dup, not by depth. A lane
// that scans only after `key:` (or scans quoted/scalar `[` text as flow)
// fails one lane here.
test("lint:yaml flow-sequence node lanes reach dups at root, nested, and seq-entry positions", async () => {
  const { yamlLintVerdict } = await import("../scripts/lint-yaml");
  const dup = (k: string) => "duplicate mapping key " + JSON.stringify(k);
  const hits = [
    "[{b: 1, b: 2}]\n",
    "[[{b: 1, b: 2}]]\n",
    "[[[{b: 1, b: 2}]]]\n",
    "[a, {b: 1, b: 2}]\n",
    "- [{b: 1, b: 2}]\n",
    "- [[{b: 1, b: 2}]]\n",
    "- - [{b: 1, b: 2}]\n",
    "- [a, {b: 1, b: 2}]\n",
    "a:\n  [{b: 1, b: 2}]\n",
    "a:\n  - [{b: 1, b: 2}]\n",
    "a:\n  - - [{b: 1, b: 2}]\n",
    "a:\n  [a, {b: 1, b: 2}]\n",
    "---\n[{b: 1, b: 2}]\n",
    "---\n- [{b: 1, b: 2}]\n",
    "a: [{b: 1, b: 2}]\n",
    "- a: [{b: 1, b: 2}]\n",
  ];
  for (const t of hits) expect(yamlLintVerdict(t), JSON.stringify(t)).toBe(dup("b"));
  const clean = [
    "[{b: 1, c: 2}]\n",
    "- [{b: 1, c: 2}]\n",
    "a:\n  [{b: 1, c: 2}]\n",
    "[1, 2, 3]\n",
    "- [1, 2]\n",
    "a: \"[{b: 1, b: 2}]\"\n",
    "a: '[{b: 1, b: 2}]'\n",
    "a: [\"{b: 1, b: 2}\"]\n",
    "- \"[{b: 1, b: 2}]\"\n",
    "[\"{b: 1, b: 2}\"]\n",
    "a: |\n  [{b: 1, b: 2}]\n",
    "- |\n  [{b: 1, b: 2}]\n",
  ];
  for (const t of clean) expect(yamlLintVerdict(t), JSON.stringify(t)).toBeNull();
  const deep = (inner: string) => "[".repeat(50) + inner + "]".repeat(50) + "\n";
  expect(yamlLintVerdict(deep("{b: 1, b: 2}"))).toBe(dup("b"));
  expect(yamlLintVerdict(deep("{b: 1, c: 2}"))).toBeNull();
});

// Numerics lane: the keyboard-overlap clamp capped at screenY, undercounting every
// keyboard taller than half the screen (a 360dp landscape screen with a 220dp keyboard
// at screenY 140 read an overlap of 140, leaving the composer 80dp under the keyboard).
// The cap is now the keyboard height (a docked keyboard covers at most its own height),
// with the screenY cap kept only as the fallback for an unusable height, so an absurd
// frame (h of 1e308 behind screenY 1 with a corrupt height) still reads 1, never 1e308.
// SIMD-review lane equivalence (auto-fix, bug+test): boardShownRows shared
// the focus `calls` scan with the `to` lane when focus===to, but served the
// `to` lane from `focused` (own-or-called) instead of the scan itself, so an
// own post (writer's own, @all to others) passed a `to: writer` filter it
// never calls on. Only the scan is shared; the own lane stays focus-only.
// Every lane below must match the unshared reference exactly.
test("boardShownRows same-target lane shares only the calls scan, never the own lane", async () => {
  const { boardShownRows } = await import("../client/board");
  const { calls } = await import("../shared/replay");
  const post = (seq: number, over: Record<string, unknown> = {}) =>
    ({ seq, from: "lead", to: [], all: false, via: [], text: "hello " + seq, brief: false, channel: "", time: "t", ...over }) as never;
  const posts = [
    post(1, { from: "lead" }),
    post(2, { from: "writer", to: ["lead"] }),
    post(3, { from: "writer", all: true }),
    post(4, { from: "ghost", via: ["writer"] }),
    post(5, { from: "writer", via: ["lead"] }),
  ];
  const reference = (focus: string | null, to: string | null): number[] =>
    (posts as never[])
      .filter((p: never) => {
        const pp = p as { from: string; all: boolean; to: string[]; via: string[] };
        return (
          (!focus || pp.from === focus || calls(p as never, focus)) &&
          (!to || (to === "*all" ? pp.all : to === "*none" ? !pp.all && pp.to.length === 0 && pp.via.length === 0 : calls(p as never, to)))
        );
      })
      .map((p: never) => (p as { seq: number }).seq)
      .sort((x: number, y: number) => y - x);
  let sameTargetHits = 0;
  let ownOnly = 0;
  for (const [focus, to] of [
    ["writer", "writer"],
    ["lead", "lead"],
    ["writer", "lead"],
    ["lead", "writer"],
    ["ghost", "ghost"],
    ["ghost", "writer"],
    ["writer", "ghost"],
    [null, "writer"],
    ["writer", null],
    [null, null],
  ] as [string | null, string | null][]) {
    const got = boardShownRows(posts as never, [], "", focus, null, to, new Set(), null).map((r) => (r.kind === "post" ? r.post.seq : -1));
    const want = reference(focus, to);
    expect(got, `focus ${focus} to ${to}`).toEqual(want);
    if (focus !== null && focus === to) sameTargetHits++;
    if (focus !== null && focus === to && want.length < Number(boardShownRows(posts as never, [], "", focus, null, null, new Set(), null).length)) ownOnly++;
  }
  expect(sameTargetHits).toBe(3);
  // Exact, not >0: all three same-target cases (writer/lead/ghost) exercise
  // the own-lane-excluded verdict, so a regression serving `focused` on
  // two of them still passed a >0 floor while the lane was broken.
  expect(ownOnly).toBe(3);
  const seqs = (focus: string | null, to: string | null) => boardShownRows(posts as never, [], "", focus, null, to, new Set(), null).map((r) => (r.kind === "post" ? r.post.seq : -1));
  expect(seqs("writer", "writer")).toEqual([4]);
  expect(seqs("writer", null)).toEqual([5, 4, 3, 2]);
  expect(seqs(null, "writer")).toEqual([4]);
  expect(seqs("ghost", "ghost")).toEqual([3]);
  expect(seqs("lead", "lead")).toEqual([5, 3, 2]);
});

// SIMD-review lane equivalence (auto-fix, bug+test): the controlSearchText
// memoized lane (client/board.tsx) fingerprinted the coerced text
// once and served it even when that coercion's callback rewrote the line on
// the same call — the stale-first-call fault searchText's hit/miss lanes
// already settle (tests/markdown.test.ts). Both paths of each lane must
// answer for the line as the callback left it, on the first call.
test("controlSearchText lanes settle coercion flips on the first call", async () => {
  const { boardShownRows } = await import("../client/board");
  const shown = (lines: never[], q: string) => boardShownRows([], lines, q, null, null, null, new Set(), null).length;
  // Hit path: prime the cache, then a flip during the hit fingerprint.
  {
    const line: { seq: number; from: string; text: unknown; time: string; channel: string } = { seq: 1, from: "x", text: "body", time: "t", channel: "" };
    expect(shown([line] as never, "body")).toBe(1);
    let fired = false;
    line.text = {
      toString(): string {
        if (!fired) {
          fired = true;
          line.text = "needle-flipped";
        }
        return "body";
      },
    };
    expect(shown([line] as never, "needle")).toBe(1);
    expect(shown([line] as never, "body")).toBe(0);
    expect(shown([line] as never, "needle")).toBe(1);
    line.text = "changed needle2";
    expect(shown([line] as never, "needle2")).toBe(1);
  }
  // Miss path: a flip during the first coercion.
  {
    const line: { seq: number; from: string; text: unknown; time: string; channel: string } = { seq: 2, from: "x", text: "", time: "t", channel: "" };
    let fired = false;
    line.text = {
      toString(): string {
        if (!fired) {
          fired = true;
          line.text = "needle-miss";
        }
        return "body";
      },
    };
    expect(shown([line] as never, "needle")).toBe(1);
    expect(shown([line] as never, "body")).toBe(0);
  }
});

test("keyboardOverlapOf caps by keyboard height, not screenY", async () => {
  const { keyboardOverlapOf } = await import("../client/board");
  expect(keyboardOverlapOf(0, 360, 140, 220)).toBe(220);
  expect(keyboardOverlapOf(0, 844, 544, 300)).toBe(300);
  expect(keyboardOverlapOf(100, 500, 200, 400)).toBe(400);
  expect(keyboardOverlapOf(0, 300, 800, 200)).toBe(0);
  expect(keyboardOverlapOf(900, 100, 800, 200)).toBe(200);
  expect(keyboardOverlapOf(0, 800, 0, 800)).toBe(800);
  expect(keyboardOverlapOf(0, 1e308, 1, Number.POSITIVE_INFINITY)).toBe(1);
  expect(keyboardOverlapOf(0, 1e308, 1, 50)).toBe(50);
  expect(keyboardOverlapOf(1e308, 1e308, 1e308, 1e308)).toBe(1e308);
  expect(keyboardOverlapOf(Number.NaN, 100, 800, 300)).toBe(0);
  expect(keyboardOverlapOf(0, 800, Number.NaN, 300)).toBe(0);
  expect(keyboardOverlapOf(0, 800, 400, Number.NaN)).toBe(400);
  expect(keyboardOverlapOf(0, 800, 400, 0)).toBe(400);
  expect(keyboardOverlapOf(0, 800, 400, -0)).toBe(400);
  expect(keyboardOverlapOf(0, 800, 0, Number.NaN)).toBe(0);
  // Overflow lanes: `y + (h - screenY)` reached ±Infinity for these frames although
  // the true capped overlap is small, and read as 0 (composer left under the keyboard).
  expect(keyboardOverlapOf(1e308, 1e308, 0, 5)).toBe(5);
  expect(keyboardOverlapOf(0, 1e308, -1e308, 50)).toBe(50);
});

// Per-frame exact cut: controlSearchText read line.text twice on every query
// (a throwaway settle read plus the verdict read), so a stable line paid two
// coercions per board filter pass. The cut keeps the settle read only when
// the first read disagreed with itself under a callback flip: a stable first
// read is already settled. Pin both: stable text coerces once per call on
// hit and miss lanes, and a first-call flip still settles on the second read.
test("controlSearchText stable text coerces once per filter pass", async () => {
  const { boardShownRows } = await import("../client/board");
  const shown = (lines: never[], q: string) => boardShownRows([], lines, q, null, null, null, new Set(), null).length;
  let calls = 0;
  const line: { seq: number; from: string; text: unknown; time: string; channel: string } = {
    seq: 31,
    from: "x",
    text: {
      toString(): string {
        calls++;
        return "Body NEEDLE";
      },
    },
    time: "t",
    channel: "",
  };
  // Miss lane: prime the memo with one coercion, then hit lane also one.
  calls = 0;
  expect(shown([line] as never, "needle")).toBe(1);
  expect(calls).toBe(1);
  calls = 0;
  expect(shown([line] as never, "body")).toBe(1);
  expect(calls).toBe(1);
  expect(shown([line] as never, "absent")).toBe(0);
});

// Per-frame exact cut: boardFilterLists settles a recipient by deleting it
// from the pending crew when first seen, so a repeat recipient's delete is a
// no-op and is skipped (seen-first membership). Pin the settling verdicts the
// skip must preserve: a name settles on its first mention (named or via an
// @all post reaching every pending name but its sender), repeats never
// re-settle or resurrect, and support members never enter pending.
test("board recipient settling: repeated mentions settle once, @all reaches only pending", async () => {
  const { boardFilterLists } = await import("../client/board");
  const post = (from: string, to: string[] = [], via: string[] = [], all = false) =>
    ({ seq: 1, from, to, via, all, text: "", channel: "", brief: false, time: "" }) as never;
  const member = (name: string, support = false) => ({ name, support }) as never;
  const crew = [member("lead"), member("writer"), member("ghost", true), member("scribe")];
  // Repeat named mentions: settle on first, repeats are no-ops (the skipped delete).
  const named = [post("lead", ["writer", "writer"]), post("scribe", ["writer", "lead"])];
  expect(boardFilterLists(named, [], crew).recipients).toEqual(["writer", "lead"]);
  // @all reaches every pending name but its sender, in crew order; support
  // members are never pending; a later @all settles nobody new.
  const both = [post("lead", [], [], true), post("writer", [], [], true)];
  expect(boardFilterLists(both, [], crew).recipients).toEqual(["writer", "scribe", "lead"]);
  // A name settled by mention stays settled through a later @all from another sender.
  const mixed = [post("lead", ["scribe"]), post("writer", [], [], true), post("scribe", ["scribe"])];
  expect(boardFilterLists(mixed, [], crew).recipients).toEqual(["scribe", "lead"]);
  // Only support crew: @all reaches nobody.
  const supportOnly = [member("ghost", true), member("bot", true)];
  expect(boardFilterLists([post("lead", [], [], true)], [], supportOnly).recipients).toEqual([]);
});

// Per-frame exact cut: fmtExchangeAt memoizes the formatted stamp per `at`
// (bounded FIFO), so a board re-render's repeats skip the Date+ISO+parse
// chain. Pin byte-identical output vs the uncached reference on both lanes:
// valid stamps repeat verbatim (including across eviction pressure past the
// cap), -0/+0 share one verdict, and corrupt stamps never enter the cache.
test("fmtExchangeAt memoized lane matches the uncached reference byte for byte", async () => {
  const { fmtExchangeAt } = await import("../client/board");
  const { fmtTime } = await import("../client/bits");
  const ref = (at: number): string => {
    if (!Number.isSafeInteger(at) || at < 0) return "";
    const d = new Date(at);
    return Number.isNaN(d.getTime()) ? "" : fmtTime(d.toISOString());
  };
  const stamps = [0, -0, 1, Date.parse("2026-12-10T10:00:00Z"), 8.64e15, 8.64e15 + 1, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY];
  for (const at of stamps) {
    expect(fmtExchangeAt(at), String(at)).toBe(ref(at));
    expect(fmtExchangeAt(at), `${String(at)} repeat`).toBe(ref(at));
  }
  // Eviction pressure: more distinct stamps than the cap, then the first
  // stamp again — a FIFO miss recomputes the same bytes, never a stale one.
  const first = Date.parse("2026-12-10T10:00:00Z");
  const firstOut = fmtExchangeAt(first);
  for (let i = 0; i < 2100; i++) fmtExchangeAt(first + i * 1000);
  expect(fmtExchangeAt(first)).toBe(firstOut);
  expect(fmtExchangeAt(first)).toBe(ref(first));
  // Planted fault: a corrupt stamp repeated must never enter or poison the
  // cache (an `Invalid Date` string served as a hit would fail below).
  for (const bad of [-1, 1.5, Number.NaN, 8.64e15 + 1]) {
    expect(fmtExchangeAt(bad), `corrupt ${String(bad)}`).toBe("");
    expect(fmtExchangeAt(bad), `corrupt repeat ${String(bad)}`).toBe(ref(bad));
  }
  // A valid stamp after the corrupt repeats still matches its reference.
  expect(fmtExchangeAt(first)).toBe(ref(first));
});

// Numerics-review repro: extreme-frame lanes of keyboardOverlapOf.
test("keyboardOverlapOf extreme lanes stay exact at the cap boundary", async () => {
  const { keyboardOverlapOf } = await import("../client/board");
  expect(keyboardOverlapOf(0, 1e308, 1e308, 50)).toBe(0);
  expect(keyboardOverlapOf(1e308, 1e308, 1.5e308, 1e308)).toBe(5e307);
});

// Numerics-review fix pin: a non-positive frame height is an empty/corrupt
// box, so it covers no keyboard — the gap form alone fabricated overlap from
// it (h=-50 at y=800 against screenY 0 read the full 300 cap, and h=0 at
// y=100 against screenY 0 read 50), padding the composer for nothing.
test("keyboardOverlapOf reads a non-positive height as no overlap", async () => {
  const { keyboardOverlapOf } = await import("../client/board");
  expect(keyboardOverlapOf(800, -50, 0, 300)).toBe(0);
  expect(keyboardOverlapOf(0, -5, -100, 50)).toBe(0);
  expect(keyboardOverlapOf(10, -0, 0, 300)).toBe(0);
  expect(keyboardOverlapOf(0, 0, -100, 50)).toBe(0);
  expect(keyboardOverlapOf(100, 0, 0, 50)).toBe(0);
  // A positive height on the same frames still overlaps as before.
  expect(keyboardOverlapOf(0, 360, 140, 220)).toBe(220);
});

// SIMD-review lane equivalence (auto-fix, test-only): stash keepOnce's
// identity lane (client/stash.ts) skips re-stringifying when the same value
// reference repeats for the last-kept key, and reuses the last-kept text when
// another tab demoted that key from most-recent. Neither verdict had a pin
// here: dropping the demotion fall-through (returning on identity alone)
// would leave a demoted key demoted forever. The contract is exact stored
// bytes (golden localStorage text), compared here lane-for-lane against the
// full-path result of an equal fresh value.
test("stash identity lane: repeat no-ops, demotion re-promotes with the same bytes", async () => {
  const { keep, recall } = await import("../client/stash");
  const { z } = await import("zod");
  const schema = z.object({ n: z.number() });
  const data = new Map<string, string>();
  const store = {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    removeItem: (k: string) => void data.delete(k),
  };
  const g = globalThis as unknown as { localStorage?: unknown };
  const prev = g.localStorage;
  g.localStorage = store;
  try {
    const reply = { n: 7 };
    keep("a", reply);
    expect(recall("a", schema)).toEqual({ n: 7 });
    expect(data.get("paseo-swarm:last:order")).toBe('["a"]');
    // Identity repeat while still most-recent: byte-identical no-op.
    keep("a", reply);
    expect(data.get("paseo-swarm:last:a")).toBe('{"n":7}');
    expect(data.get("paseo-swarm:last:order")).toBe('["a"]');
    // Another tab demotes "a" from most-recent by reordering the stored
    // order behind this tab's back (this tab's last-kept slot still names
    // "a", so the identity lane is the one that must notice). An identity
    // repeat of "a" must fall through and re-promote it.
    data.set("paseo-swarm:last:order", '["a","b"]');
    data.set("paseo-swarm:last:b", '{"n":8}');
    keep("a", reply);
    expect(data.get("paseo-swarm:last:a")).toBe('{"n":7}');
    expect(data.get("paseo-swarm:last:order")).toBe('["b","a"]');
    expect(recall("a", schema)).toEqual({ n: 7 });
    // Plain-text lane agrees: same text, different reference, most-recent no-op.
    keep("a", { n: 7 });
    expect(data.get("paseo-swarm:last:order")).toBe('["b","a"]');
  } finally {
    if (prev === undefined) delete g.localStorage;
    else g.localStorage = prev;
  }
});

// Benchmark-verdict lanes (auto-fix): two stash fallbacks named the wrong
// verdict or none at all (client/stash.ts). A value with no JSON text
// (undefined/function) hit a bare `return` in keepOnce — silently not kept,
// so the next cold open read "nothing kept" with no trace, unlike every
// sibling drop (quota, cycle, non-finite) which warnOnce-names itself. And
// recall's oversized branch warned "stored order list exceeds…" for a stored
// REPLY, sending whoever reads the trace to the wrong key. Pin both: the
// undefined keep names itself once and stores nothing (and a later real keep
// still lands), and the oversized recall names the reply key it refused.
test("stash unnamed/no-JSON and mislabeled oversized-recall drops name their verdict", async () => {
  // Fresh module instance: warnOnce kinds are process-wide, and
  // tests/stash.test.ts spends "oversized-recall" in its own process lane —
  // a shared import here would see the warning already spent and decide
  // nothing. Cache-busting, as the teardown/navgap lanes above do.
  const { keep, recall } = await import(`../client/stash?verdictlane=${Date.now()}${Math.random()}`);
  const { z } = await import("zod");
  const schema = z.object({ n: z.number() });
  const data = new Map<string, string>();
  const store = {
    length: 0,
    key: (_i: number) => null,
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    removeItem: (k: string) => void data.delete(k),
  };
  const g = globalThis as unknown as { localStorage?: unknown };
  const prev = g.localStorage;
  const realError = console.error;
  const errors: string[] = [];
  console.error = (...args: unknown[]) => errors.push(args.join(" "));
  g.localStorage = store;
  try {
    keep("undeflane", undefined);
    expect(data.has("paseo-swarm:last:undeflane")).toBe(false);
    expect(errors.some((e) => e.includes("stash:") && e.includes("no JSON text"))).toBe(true);
    // The named drop decides nothing and poisons nothing: a real keep after it lands.
    keep("undeflane", { n: 3 });
    expect(recall("undeflane", schema)).toEqual({ n: 3 });
    // Oversized planted reply: refused, and the trace names the reply, not the order list.
    errors.length = 0;
    data.set("paseo-swarm:last:biglane", "x".repeat(256 * 1024 + 1));
    expect(recall("biglane", schema)).toBeUndefined();
    expect(errors.some((e) => e.includes("stored reply exceeds"))).toBe(true);
    expect(errors.some((e) => e.includes("stored order list exceeds"))).toBe(false);
  } finally {
    console.error = realError;
    if (prev === undefined) delete g.localStorage;
    else g.localStorage = prev;
  }
});

// SIMD-review lane equivalence (auto-fix, test-only): boardShownRows order lane.
// newestFirst (client/board.tsx) reverses a strictly-ascending run and sorts
// everything else with the NaN-last three-way comparator. tests/render.test.ts
// pins that equivalence broadly, but not the zero-sign lanes: -0 and +0
// compare equal, so [0,-0] / [-0,0] are ties that must NOT take the reverse
// fast path (reverse would swap their producer order; the stable sort keeps
// it), and a short 2-row batch must not be judged only by a final count.
// Pin every lane (producer index) against the comparator reference so a
// `prev <= curr` gate or a `>=` NaN-blind gate fails here too.
test("boardShownRows order lane keeps zero-sign ties in producer order", async () => {
  const { boardShownRows } = await import("../client/board");
  const post = (seq: number) => ({ seq, from: "a", to: [] as string[], all: false, via: [] as string[], text: "t", brief: false, channel: "", time: "" }) as never;
  const orderOf = (seqs: number[]): number[] => {
    const posts = seqs.map(post);
    const rows = boardShownRows(posts, [], "", null, null, null, new Set(), null);
    return rows.map((r) => posts.indexOf(r.kind === "post" ? (r.post as never) : ({} as never)));
  };
  const reference = (seqs: number[]): number[] =>
    seqs
      .map((seq, i) => ({ seq, i }))
      .sort((a, b) => {
        if (Number.isNaN(a.seq)) return Number.isNaN(b.seq) ? 0 : 1;
        if (Number.isNaN(b.seq)) return -1;
        if (b.seq > a.seq) return 1;
        if (b.seq < a.seq) return -1;
        return 0;
      })
      .map((r) => r.i);
  const cases: number[][] = [[0, -0], [-0, 0], [0, -0, 1], [-0, 0, 1], [1, 2, 3], [2, 2, 3], [3, 1, 2], [Number.NaN, 1], [1, Number.NaN], [0], [], [2, 1]];
  for (const seqs of cases) {
    expect(orderOf(seqs), "seqs " + seqs.map(String).join(",")).toEqual(reference(seqs));
  }
  // Non-vacuity, exact: the zero-sign batches really are ties the fast path
  // must refuse, so a reverse there would print [1,0] against [0,1] above.
  expect(reference([0, -0])).toEqual([0, 1]);
  expect(reference([-0, 0])).toEqual([0, 1]);
});

// SIMD-review lane equivalence (auto-fix, test-only): newDividerOf's
// safe-integer gate (client/board.tsx) is the scalar gate every seq passes.
// The cheap `seq > newAfter` first test must not skip the gate on the -0
// lane: -0 is not > 0, so a -0 post at cursor 0 counts as nothing new, and
// +0 is not > -0 either; a -0 cursor is still a safe integer >= 0, so a 1
// post at it counts, resolving to its own +1. Pin every lane bit-for-bit
// against the scalar reference (strict >, safe-integer, min/count fold) so
// a gate loosened to `>=`, dropped, or reordered past the cheap probe
// fails here: >= would count the -0 lane, dropping the gate would count
// 2^53 / fractional seqs, and a -0 firstNew would flip Object.is.
test("newDividerOf -0 and corrupt-seq lanes match the scalar gate bit-for-bit", async () => {
  const { newDividerOf } = await import("../client/board");
  const row = (seq: number) => ({ kind: "post" as const, post: { seq } }) as never;
  const ctrl = (seq: number) => ({ kind: "control" as const, line: { seq } }) as never;
  const reference = (seqs: number[], newAfter: number | null) => {
    if (newAfter === null || !Number.isSafeInteger(newAfter) || newAfter < 0) return { firstNew: null, newCount: 0 };
    let min: number | null = null;
    let count = 0;
    for (const seq of seqs) {
      if (seq > newAfter && Number.isSafeInteger(seq)) {
        count++;
        if (min === null || seq < min) min = seq;
      }
    }
    return { firstNew: min, newCount: count };
  };
  const cases: [number[], number | null][] = [
    [[-0], 0],
    [[0], -0],
    [[-0, 0], -0],
    [[0, -0], 0],
    [[5, -0, 3], 2],
    [[2.5, 5, Number.MAX_SAFE_INTEGER + 1, 3], 2],
    [[Number.NaN, 4], 2],
    [[-1], -0],
    [[5], 2.5],
    [[5], Number.NaN],
    [[1, 2, 3], 2],
    [[], 0],
    [[], -0],
  ];
  let zeroSignLanes = 0;
  for (const [seqs, cursor] of cases) {
    const got = newDividerOf(seqs.map(row), cursor);
    const want = reference(seqs, cursor);
    expect(got.firstNew, `seqs ${seqs.map(String).join(",")} cursor ${String(cursor)}`).toBe(want.firstNew);
    expect(got.newCount, `seqs ${seqs.map(String).join(",")} cursor ${String(cursor)}`).toBe(want.newCount);
    if (got.firstNew !== null) expect(Object.is(got.firstNew, -0)).toBe(false);
    if (seqs.some((s) => Object.is(s, -0))) zeroSignLanes++;
    // Control rows never count, even with a fresh seq.
    expect(newDividerOf([ctrl(99), ...seqs.map(row)], cursor).newCount).toBe(want.newCount);
  }
  // Exact for this fixed list: the -0 lanes above really ran (4 batches carry -0).
  expect(zeroSignLanes).toBe(4);
  expect(newDividerOf([row(-0)], 0)).toEqual({ firstNew: null, newCount: 0 });
  // +0 is not > -0 either (0 > -0 is false), so a +0 post at a -0 cursor is
  // likewise not new — the gate lane above already pinned it via reference;
  // a 1 post at cursor -0 is the +0-sign lane that counts, as +0.
  expect(newDividerOf([row(0)], -0)).toEqual({ firstNew: null, newCount: 0 });
  const plusZero = newDividerOf([row(1)], -0);
  expect(plusZero.newCount).toBe(1);
  expect(Object.is(plusZero.firstNew, -0)).toBe(false);
  expect(plusZero.firstNew).toBe(1);
});
