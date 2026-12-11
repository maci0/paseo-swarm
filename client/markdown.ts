// The Markdown subset agents write on boards: headings, bullets, numbered items, fenced code,
// paragraphs, and inline `code`, **bold**, *italics*, @mentions and #12 post references.

export type Span =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "code"; readonly text: string }
  | { readonly kind: "bold"; readonly text: string }
  | { readonly kind: "mention"; readonly text: string }
  | { readonly kind: "italic"; readonly text: string }
  /** "#12": a reference to board post 12. */
  | { readonly kind: "ref"; readonly text: string };

export type Block =
  | { readonly kind: "para"; readonly spans: readonly Span[] }
  | { readonly kind: "heading"; readonly spans: readonly Span[] }
  | { readonly kind: "bullet"; readonly marker: string; readonly depth: number; readonly spans: readonly Span[] }
  | { readonly kind: "code"; readonly text: string };

const INLINE =
  /(`[^`\n]+`|\*\*[^*\n]+\*\*|__[^_\n]+__|\*(?!\s)[^*\n]+?(?<!\s)\*|(?<!\w)_(?!\s)[^_\n]+?(?<!\s)_(?!\w)|(?<![\w@])@[\w-]+|(?<![\w&#/-])#[1-9]\d{0,8}(?![\w-]))/g;

export function spansOf(line: string): Span[] {
  const out: Span[] = [];
  let at = 0;
  for (const m of line.matchAll(INLINE)) {
    const tok = m[0];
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
}

const BULLET = /^(\s*)([-*•]|\d+[.)])\s+(.*)$/;
const HEADING = /^#{1,6}\s+(.*)$/;
const CRLF = /\r\n/g;
const DIGIT = /\d/;

export function parseMarkdown(text: string): Block[] {
  const blocks: Block[] = [];
  const lines = text.replace(CRLF, "\n").split("\n");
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
    const h = HEADING.exec(line);
    const b = BULLET.exec(line);
    if (h) {
      flush();
      blocks.push({ kind: "heading", spans: spansOf(h[1] ?? "") });
    } else if (b) {
      flush();
      const marker = DIGIT.test(b[2] ?? "") ? (b[2] ?? "") : "•";
      blocks.push({ kind: "bullet", marker, depth: Math.min(Math.floor((b[1] ?? "").length / 2), 3), spans: spansOf(b[3] ?? "") });
    } else {
      const trimmed = line.trim();
      if (trimmed) para.push(trimmed);
      else flush();
    }
  }
  flush();
  return blocks;
}

/** Rough rendered height in lines, to decide whether a post needs "Show more". */
export function lineCount(blocks: readonly Block[], charsPerLine: number): number {
  let total = 0;
  for (const b of blocks) {
    if (b.kind === "code") {
      // Count newlines in place; split("\n") allocated an array of every code line on each render.
      let lines = 1;
      for (let i = 0; i < b.text.length; i++) if (b.text.charCodeAt(i) === 10) lines++;
      total += lines + 1;
    } else {
      let len = 0;
      for (const s of b.spans) len += s.text.length;
      total += Math.max(1, Math.ceil(len / charsPerLine));
    }
  }
  return total;
}
