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

// A letter of any script beside a mention makes it another name, as in agy. The ranges cover the common scripts:
// some Hermes versions lack \p{L}.
const INLINE =
  /(`[^`\n]+`|\*\*[^*\n]+\*\*|(?<!\w)__[^_\n]+__(?!\w)|\*(?!\s)[^*\n]+?(?<!\s)\*|(?<!\w)_(?!\s)[^_\n]+?(?<!\s)_(?!\w)|(?<![\w@\u00c0-\u1fff\u3040-\ud7ff])@[\w-]+(?![\w\u00c0-\u1fff\u3040-\ud7ff-])|(?<![\w&#/-])#[1-9]\d{0,8}(?![\w-]))/g;

/** The inline spans of one line. */
export function spansOf(line: string): Span[] {
  // Coerced before the shared INLINE cursor is touched: a toString that calls back in here would move it.
  const text = String(line);
  const out: Span[] = [];
  let at = 0;
  INLINE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = INLINE.exec(text)) !== null) {
    const tok = m[0]!;
    if (m.index > at) out.push({ kind: "text", text: text.slice(at, m.index) });
    at = m.index + tok.length;
    const c = tok[0];
    if (c === "`") out.push({ kind: "code", text: tok.slice(1, -1) });
    else if (c === "@") out.push({ kind: "mention", text: tok });
    else if (c === "#") out.push({ kind: "ref", text: tok });
    else if (tok[1] === c) out.push({ kind: "bold", text: tok.slice(2, -2) });
    else out.push({ kind: "italic", text: tok.slice(1, -1) });
  }
  if (at < text.length) out.push({ kind: "text", text: text.slice(at) });
  return out;
}

// (?!\s) keeps the separator run from being retried shorter on a line that cannot match.
const HEADING = /^#{1,6}\s+(?!\s)(.*)$/;
const BULLET = /^(\s*)([-*•]|\d+[.)])\s+(?!\s)(.*)$/;
/** No backtick after the opening run: "```ls```" on one line is inline code. */
const FENCE_OPEN = /^\s*(`{3,})[^`]*$/;
const FENCE_CLOSE = /^\s*(`{3,})\s*$/;

export function parseMarkdown(text: string): Block[] {
  const blocks: Block[] = [];
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  let para: string[] = [];
  const flush = () => {
    if (para.length) blocks.push({ kind: "para", spans: spansOf(para.join(" ")) });
    para = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const fence = FENCE_OPEN.exec(line);
    if (fence) {
      flush();
      const openLen = fence[1]!.length;
      const body: string[] = [];
      // An unclosed fence takes the rest of the post.
      for (i++; i < lines.length; i++) {
        const close = FENCE_CLOSE.exec(lines[i]!);
        if (close && close[1]!.length >= openLen) break;
        body.push(lines[i]!);
      }
      blocks.push({ kind: "code", text: body.join("\n") });
      continue;
    }
    const heading = HEADING.exec(line);
    const bullet = heading ? null : BULLET.exec(line);
    if (heading) {
      flush();
      blocks.push({ kind: "heading", spans: spansOf(heading[1]!) });
    } else if (bullet) {
      flush();
      const [, indent, mark, body] = bullet;
      blocks.push({ kind: "bullet", marker: /\d/.test(mark!) ? mark! : "•", depth: Math.min(Math.floor(indent!.length / 2), 3), spans: spansOf(body!) });
    } else if (line.trim()) para.push(line.trim());
    else flush();
  }
  flush();
  return blocks;
}

/** Exact ceil(len / per), where per = den / 2^shift. */
function exactCeilDiv(len: number, den: bigint, shift: number): number {
  let num = BigInt(len);
  if (shift > 0) num <<= BigInt(shift);
  return Number((num + den - 1n) / den);
}
const ceilView = new DataView(new ArrayBuffer(8));

/** Rough rendered height in lines, to decide whether a post needs "Show more". */
export function lineCount(blocks: readonly Block[], charsPerLine: number): number {
  // Widths below 1 or not finite (a view not laid out yet) count as 1: NaN would never compare as too long.
  const perLine = Number.isFinite(charsPerLine) && charsPerLine >= 1 ? charsPerLine : 1;
  const perLineIsInt = Number.isInteger(perLine);
  // The width as an exact fraction: float division can land on the wrong side of a whole line.
  let ceilDen = 0n;
  let ceilShift = 0;
  if (!perLineIsInt) {
    ceilView.setFloat64(0, perLine, false);
    const hi = ceilView.getUint32(0, false);
    const lo = ceilView.getUint32(4, false);
    const exp = ((hi >>> 20) & 0x7ff) - 1023;
    const e = exp - 52;
    ceilDen = (BigInt(hi & 0xfffff) << 32n) + BigInt(lo) + (1n << 52n);
    if (e >= 0) ceilDen <<= BigInt(e);
    else ceilShift = -e;
  }
  const wrap = (len: number) =>
    len === 0 ? 1 : perLineIsInt ? Math.ceil(len / perLine) : exactCeilDiv(len, ceilDen, ceilShift);
  let total = 0;
  for (const b of blocks) {
    if (b.kind === "code") {
      const text = b.text;
      let start = 0;
      let nl = text.indexOf("\n");
      while (nl !== -1) {
        total += wrap(nl - start);
        start = nl + 1;
        nl = text.indexOf("\n", start);
      }
      total += wrap(text.length - start) + 1;
    } else {
      let len = 0;
      for (const s of b.spans) len += s.text.length;
      total += wrap(len);
    }
  }
  return total;
}
