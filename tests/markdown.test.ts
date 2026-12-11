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
