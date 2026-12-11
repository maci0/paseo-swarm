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
  // INLINE is only ever used via matchAll, which clones it internally and
  // advances the clone's lastIndex, never the original's — so the shared
  // regex stays at lastIndex 0 and no per-call copy is needed. The reset
  // keeps that true even if a future exec/test use advances it: matchAll
  // copies lastIndex into its clone, so a stale value would skip matches.
  INLINE.lastIndex = 0;
  for (const m of line.matchAll(INLINE)) {
    const tok = m[0]!;
    const i = m.index ?? 0;
    if (i > at) out.push({ kind: "text", text: line.slice(at, i) });
    // One char decides the kind: every INLINE alternative starts with a distinct
    // first char (` @ #) except the two-char / one-char emphasis forms, which the
    // second char splits. Same outcomes as the startsWith chain, one read per token.
    const c = tok.charCodeAt(0);
    if (c === 96) out.push({ kind: "code", text: tok.slice(1, -1) }); // `
    else if (c === 64) out.push({ kind: "mention", text: tok }); // @
    else if (c === 35) out.push({ kind: "ref", text: tok }); // #
    else if (c === 42) out.push(tok.charCodeAt(1) === 42 ? { kind: "bold", text: tok.slice(2, -2) } : { kind: "italic", text: tok.slice(1, -1) }); // * vs **
    else out.push(tok.charCodeAt(1) === 95 ? { kind: "bold", text: tok.slice(2, -2) } : { kind: "italic", text: tok.slice(1, -1) }); // _ vs __
    at = i + tok.length;
  }
  if (at < line.length) out.push({ kind: "text", text: line.slice(at) });
  return out;
}

const BULLET = /^(\s*)([-*•]|\d+[.)])\s+(.*)$/;
const HEADING = /^#{1,6}\s+(.*)$/;
const CRLF = /\r\n/g;
/** JS \s (White_Space + U+FEFF) by char code: the set trim, trimStart and \s regexes skip. */
const isSpace = (c: number) =>
  c === 32 || (c >= 9 && c <= 13) || c === 160 || c === 5760 || c === 65279 || (c >= 8192 && c <= 8202) || c === 8232 || c === 8233 || c === 8239 || c === 8287 || c === 12288;
/** First non-\s index in [lo, hi), or hi when the range is all space. */
function skipSpace(s: string, lo: number, hi: number): number {
  while (lo < hi && isSpace(s.charCodeAt(lo))) lo++;
  return lo;
}
/** True when chars at `i` are ``` — caller passes the first non-\s index it already scanned. */
const isFenceAt = (s: string, i: number) =>
  s.charCodeAt(i) === 96 && s.charCodeAt(i + 1) === 96 && s.charCodeAt(i + 2) === 96;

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
    // One leading-space scan per line, reused by the fence test, heading/bullet
    // gates and the paragraph trim below (previously scanned up to twice).
    const head = skipSpace(line, 0, line.length);
    if (isFenceAt(line, head)) {
      flush();
      const body: string[] = [];
      for (i++; i < lines.length; i++) {
        const bodyLine = lines[i] ?? "";
        if (isFenceAt(bodyLine, skipSpace(bodyLine, 0, bodyLine.length))) break;
        body.push(bodyLine);
      }
      blocks.push({ kind: "code", text: body.join("\n") });
      continue;
    }
    // A heading must start with # and a bullet with a marker or digit after indent;
    // lines starting otherwise (the common paragraph case) skip both regexes.
    const h = head === 0 && line.charCodeAt(0) === 35 ? HEADING.exec(line) : null;
    const hc = line.charCodeAt(head);
    const b = !h && (hc === 45 || hc === 42 || hc === 8226 || (hc >= 48 && hc <= 57)) ? BULLET.exec(line) : null;
    if (h) {
      flush();
      blocks.push({ kind: "heading", spans: spansOf(h[1] ?? "") });
    } else if (b) {
      flush();
      const m2 = b[2] ?? "";
      const first = m2.charCodeAt(0);
      const marker = first >= 48 && first <= 57 ? m2 : "•";
      blocks.push({ kind: "bullet", marker, depth: Math.min(Math.floor((b[1] ?? "").length / 2), 3), spans: spansOf(b[3] ?? "") });
    } else {
      // Reuse the leading-space scan `head` already did: trimSpan's lo is
      // skipSpace(line,0,line.length)'s result whenever the line is not blank
      // (for a blank line lo === line.length === hi, so lo === hi flushes).
      let hi = line.length;
      while (hi > head && isSpace(line.charCodeAt(hi - 1))) hi--;
      if (hi === head) flush();
      else para.push(head === 0 && hi === line.length ? line : line.slice(head, hi));
    }
  }
  flush();
  return blocks;
}

/** Rough rendered height in lines, to decide whether a post needs "Show more". */
export function lineCount(blocks: readonly Block[], charsPerLine: number): number {
  // A degenerate width (0 from a not-yet-laid-out view, NaN, negative, non-finite, or a sub-char
  // fraction like 5e-324 whose len/perLine overflows to Infinity) must not yield
  // Infinity/NaN: Infinity reads as "long" forever, NaN compares false against the
  // collapse threshold (`> COLLAPSED_LINES`, a silent false) so a long post never gets
  // "Show more". Fall back to 1 char/line so the estimate stays finite and over-counts.
  const perLine = Number.isFinite(charsPerLine) && charsPerLine >= 1 ? charsPerLine : 1;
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
      total += Math.max(1, Math.ceil(len / perLine));
    }
  }
  return total;
}
