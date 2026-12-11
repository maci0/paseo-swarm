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

test("line estimate grows with wrapping and code", () => {
  expect(lineCount(parseMarkdown("x".repeat(250)), 100)).toBe(3);
  expect(lineCount(parseMarkdown("```\n1\n2\n```"), 100)).toBe(3);
});
