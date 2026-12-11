import { expect, test } from "bun:test";
import { lineCount, parseMarkdown, spansOf } from "../client/markdown";

test("inline code, bold and mentions; emails are not mentions", () => {
  expect(spansOf("run `cargo test` **now** @v35-verifier, mail a@b.c")).toEqual([
    { kind: "text", text: "run " },
    { kind: "code", text: "cargo test" },
    { kind: "text", text: " " },
    { kind: "bold", text: "now" },
    { kind: "text", text: " " },
    { kind: "mention", text: "@v35-verifier" },
    { kind: "text", text: ", mail a@b.c" },
  ]);
  expect(spansOf("")).toEqual([]);
});

test("blocks: heading, joined paragraph, bullets with depth, numbered, fenced code", () => {
  const blocks = parseMarkdown("## Plan\nfirst line\nsecond line\n\n- a\n  - b\n1. one\n```\nx = 1\n```\ntail");
  expect(blocks.map((b) => b.kind)).toEqual(["heading", "para", "bullet", "bullet", "bullet", "code", "para"]);
  expect(blocks[1]).toEqual({ kind: "para", spans: [{ kind: "text", text: "first line second line" }] });
  expect(blocks[3]).toMatchObject({ kind: "bullet", depth: 1, marker: "•" });
  expect(blocks[4]).toMatchObject({ marker: "1." });
  expect(blocks[5]).toEqual({ kind: "code", text: "x = 1" });
});

test("unterminated fence takes the rest; empty text is no blocks", () => {
  expect(parseMarkdown("```\na\nb")).toEqual([{ kind: "code", text: "a\nb" }]);
  expect(parseMarkdown("")).toEqual([]);
});

test("non-breaking-space indents and fences parse like plain spaces", () => {
  // trim/trimStart treat U+00A0/U+2003/U+3000 as whitespace; the no-alloc scans must too.
  expect(parseMarkdown("\u00a0# head")).toEqual([{ kind: "para", spans: [{ kind: "text", text: "# head" }] }]);
  expect(parseMarkdown("\u2003- item")).toMatchObject([{ kind: "bullet", depth: 0 }]);
  expect(parseMarkdown("\u3000")).toEqual([]);
  expect(parseMarkdown("\u00a0x\u00a0")).toEqual([{ kind: "para", spans: [{ kind: "text", text: "x" }] }]);
  expect(parseMarkdown("\u00a0```\ncode\n\u00a0```")).toEqual([{ kind: "code", text: "code" }]);
  // U+200B zero-width space is not JS whitespace, so the line stays a paragraph.
  expect(parseMarkdown("\u200bx")).toEqual([{ kind: "para", spans: [{ kind: "text", text: "\u200bx" }] }]);
});

test("line estimate grows with wrapping and code", () => {
  expect(lineCount(parseMarkdown("x".repeat(250)), 100)).toBe(3);
  expect(lineCount(parseMarkdown("```\n1\n2\n```"), 100)).toBe(3);
  // Exact multiples wrap to whole lines; one char past a multiple adds a line.
  expect(lineCount(parseMarkdown("x".repeat(200)), 100)).toBe(2);
  expect(lineCount(parseMarkdown("x".repeat(201)), 100)).toBe(3);
});

test("#seq references cap at nine digits, so ids stay exact integers", () => {
  // 999,999,999 is the largest ref; a tenth digit stays text rather than matching a
  // truncated prefix (the lookahead rejects it) whose number would name another post.
  expect(spansOf("see #999999999 end")).toEqual([
    { kind: "text", text: "see " },
    { kind: "ref", text: "#999999999" },
    { kind: "text", text: " end" },
  ]);
  expect(spansOf("see #1000000000 end")).toEqual([{ kind: "text", text: "see #1000000000 end" }]);
});

// Proof for the no-alloc scans (38a6c1e): parseMarkdown/spansOf must reproduce the trim/regex
// forms they replaced on every input below, including the ones no shipped case named: CRLF
// joining, U+FEFF indents/fences, bullet-depth cap, VT/FF and U+2028 whitespace, lone CR,
// verbatim fence bodies, astral text, and the marker/digit dispatch edges. The reference is the
// pre-cut implementation rebuilt from trimStart/trim/regexes, kept independent of the char-code
// scans so a scan edit that drifts fails here instead of in the UI.
test("parseMarkdown matches the trim/regex reference on CRLF, FEFF, depth-cap and whitespace edges", () => {
  const reference = (text: string) => {
    const lines = text.replace(/\r\n/g, "\n").split("\n");
    const blocks: ReturnType<typeof parseMarkdown> = [];
    let para: string[] = [];
    const flush = () => {
      if (para.length) blocks.push({ kind: "para", spans: spansOf(para.join(" ")) });
      para = [];
    };
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i] ?? "";
      if (line.trimStart().startsWith("```")) {
        flush();
        const body: string[] = [];
        for (i++; i < lines.length && !(lines[i] ?? "").trimStart().startsWith("```"); i++) body.push(lines[i] ?? "");
        blocks.push({ kind: "code", text: body.join("\n") });
        continue;
      }
      const h = /^#{1,6}\s+(.*)$/.exec(line);
      const b = h ? null : /^(\s*)([-*•]|\d+[.)])\s+(.*)$/.exec(line);
      if (h) {
        flush();
        blocks.push({ kind: "heading", spans: spansOf(h[1] ?? "") });
      } else if (b) {
        flush();
        const m2 = b[2] ?? "";
        blocks.push({ kind: "bullet", marker: /\d/.test(m2) ? m2 : "•", depth: Math.min(Math.floor((b[1] ?? "").length / 2), 3), spans: spansOf(b[3] ?? "") });
      } else {
        const trimmed = line.trim();
        if (trimmed) para.push(trimmed);
        else flush();
      }
    }
    flush();
    return blocks;
  };
  const inputs = [
    "first\r\nsecond",
    "# head\r\n- item\r\ntail",
    "\uFEFF- item",
    "\uFEFF```\ncode\n\uFEFF```",
    "        - deep",
    "      - deep",
    "     - deep",
    "\v- item",
    "\f# head",
    "para\r",
    "a\n\r\nb",
    "```\n  indented\n\ttabbed\n```",
    "```\ncode\n  keep",
    "bot\u{1F600} says hi",
    "- bot\u{1F600}",
    "\u2028- item",
    "\u0085x\u0085",
    "\u200B- item",
    "\u00A0```\ncode\n\u00A0```",
    "\t# head",
    "3) three",
    "** item",
    "***",
    "__bold__ and _ital_",
    "a\n\n\n\nb",
    "- one\n  continuation",
    "##Plan (no space)",
    "####### seven",
    "1.one",
    "* ",
    "`` not fence",
  ];
  for (const input of inputs) expect(parseMarkdown(input)).toEqual(reference(input));
  const pieces = [" ", "\t", "\u00a0", "\u2003", "\uFEFF", "#", "-", "*", "•", "1", ".", "a", "`", "\n", "é", "\u2028", "\u0085", "\v", "\f"];
  let seed = 42;
  const rnd = () => {
    // Math.imul: seed * 1103515245 exceeds 2^53, so plain * rounds the low bits away
    // and every draw comes out even (99.6% of 3000 draws; piece index `rnd() % 19`
    // survived only because the +12345 of the previous step perturbed the next draw).
    seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
    return seed;
  };
  for (let t = 0; t < 3000; t++) {
    let s = "";
    const n = rnd() % 30;
    for (let i = 0; i < n; i++) s += pieces[rnd() % pieces.length];
    expect(parseMarkdown(s)).toEqual(reference(s));
  }
});

test("spansOf matches the startsWith dispatch reference on emphasis and astral edges", () => {
  const referenceSpans = (line: string) => {
    const INLINE =
      /(`[^`\n]+`|\*\*[^*\n]+\*\*|__[^_\n]+__|\*(?!\s)[^*\n]+?(?<!\s)\*|(?<!\w)_(?!\s)[^_\n]+?(?<!\s)_(?!\w)|(?<![\w@])@[\w-]+|(?<![\w&#/-])#[1-9]\d{0,8}(?![\w-]))/g;
    const out: ReturnType<typeof spansOf> = [];
    let at = 0;
    for (const m of line.matchAll(INLINE)) {
      const tok = m[0]!;
      const i = m.index ?? 0;
      if (i > at) out.push({ kind: "text", text: line.slice(at, i) });
      if (tok.startsWith("`")) out.push({ kind: "code", text: tok.slice(1, -1) });
      else if (tok.startsWith("@")) out.push({ kind: "mention", text: tok });
      else if (tok.startsWith("#")) out.push({ kind: "ref", text: tok });
      else if (!tok.startsWith("**") && !tok.startsWith("__")) out.push({ kind: "italic", text: tok.slice(1, -1) });
      else out.push({ kind: "bold", text: tok.slice(2, -2) });
      at = i + tok.length;
    }
    if (at < line.length) out.push({ kind: "text", text: line.slice(at) });
    return out;
  };
  const inputs = [
    "__bold__ _ital_ __x",
    "a \u{1F600} `code` #12",
    "** item *star* _under_",
    "see #9999999999 and #0",
    "`unclosed and *open",
    "x\u{1F600}y @mention-1 #42",
  ];
  for (const input of inputs) expect(spansOf(input)).toEqual(referenceSpans(input));
  for (const input of ["\u1680- item", "\u2000- a", "\u2001- b", "\u200A- c", "\u202F- d", "\u205F- e", "\u3000- f", "\uFEFF- g"]) {
    expect(parseMarkdown(input)[0]).toMatchObject({ kind: "bullet" });
  }
});

test("italics and #seq references; snake_case, bare asterisks and HTML entities stay text", () => {
  expect(spansOf("see #12 and *really* _now_")).toEqual([
    { kind: "text", text: "see " },
    { kind: "ref", text: "#12" },
    { kind: "text", text: " and " },
    { kind: "italic", text: "really" },
    { kind: "text", text: " " },
    { kind: "italic", text: "now" },
  ]);
  expect(spansOf("a_b_c, 2 * 3 * 4, issue#5, &#39;, #0, #12a")).toEqual([{ kind: "text", text: "a_b_c, 2 * 3 * 4, issue#5, &#39;, #0, #12a" }]);
  expect(spansOf("**bold** stays bold")[0]).toEqual({ kind: "bold", text: "bold" });
});
