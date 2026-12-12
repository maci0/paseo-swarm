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

// spansOf over text[lo, hi) in place: identical tokens to spansOf(slice(lo, hi))
// (same INLINE matches at the same offsets, every text slice bounded by hi) with
// no whole-capture copy for spansOf to re-slice per span. INLINE's ^-anchoring
// is none (lookbehinds read only back from a match start >= lo, exactly as a
// sliced copy reads from its own start), so bounding hi cannot add or drop a
// match; matches are scanned from lo, so lastIndex starts there.
function spansOfRange(text: string, lo: number, hi: number): Span[] {
  const out: Span[] = [];
  let at = lo;
  INLINE.lastIndex = lo;
  try {
    let m: RegExpExecArray | null;
    while ((m = INLINE.exec(text)) !== null) {
      if (m.index >= hi) break;
      const cur = INLINE.lastIndex;
      const tok = m[0]!;
      const i = m.index;
      const tokLen = tok.length;
      if (i > at) out.push({ kind: "text", text: text.slice(at, i) });
      const c = tok.charCodeAt(0);
      if (c === 96) out.push({ kind: "code", text: text.slice(i + 1, i + tokLen - 1) });
      else if (c === 64) out.push({ kind: "mention", text: tok });
      else if (c === 35) out.push({ kind: "ref", text: tok });
      else if (c === 42) out.push(text.charCodeAt(i + 1) === 42 ? { kind: "bold", text: text.slice(i + 2, i + tokLen - 2) } : { kind: "italic", text: text.slice(i + 1, i + tokLen - 1) });
      else out.push(text.charCodeAt(i + 1) === 95 ? { kind: "bold", text: text.slice(i + 2, i + tokLen - 2) } : { kind: "italic", text: text.slice(i + 1, i + tokLen - 1) });
      at = i + tokLen;
      INLINE.lastIndex = cur;
    }
    if (at < hi) out.push({ kind: "text", text: text.slice(at, hi) });
  } finally {
    // A throw from text.slice/push (hostile String object) must not leave the
    // shared cursor mid-string for the next caller's first exec; every caller
    // resets lastIndex before exec, so this only keeps the post-throw state
    // clean (same outcome as spansOfImpl's exhaustion reset).
    INLINE.lastIndex = 0;
  }
  return out;
}

function spansOfImpl(line: string): Span[] {
  const out: Span[] = [];
  let at = 0;
  // Reuse the module-global INLINE via exec: Regexp construction per call was
  // paid even on token-free lines. No speed-up is claimed for the reuse: the
  // figure once quoted for it was never recorded with host, harness, base or
  // noise floor, so it decides nothing (section 7: an unrecorded figure is
  // no record) and is not repeated here; spansOf output is pinned against
  // the startsWith reference in tests/markdown.test.ts, not by a figure.
  // A fresh copy per call was
  // only needed against a half-consumed matchAll iterator leaving lastIndex
  // mid-string, which exec has no equivalent of: the loop below runs to
  // exhaustion or a throw in push/slice, and the next call resets to 0.
  // INLINE has no empty alternative, so exec always advances; no zero-width guard.
  // Coerce once, up front: exec(line) runs ToString(line) on every call, and a
  // String-object line whose toString re-enters spansOf exhausts the shared
  // INLINE mid-exec (the nested call ends at lastIndex 0), so the outer exec —
  // which searched from the cursor it read before coercion — leaves lastIndex
  // at each match end and the loop re-matches the same token forever
  // (reproduced: non-termination/OOM on "`outer` mid **bold**"). The body guard
  // below covers only re-entry from line.slice inside the loop body; coercing
  // to a primitive here removes every callback from exec itself, so no
  // re-entry can interleave with the cursor. Primitive strings pass through
  // unchanged (no copy).
  const text = typeof line === "string" ? line : String(line);
  INLINE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = INLINE.exec(text)) !== null) {
    // The body calls text.slice(...): a String-object line overriding slice (or
    // any future callback in the body) that re-enters spansOf resets the shared
    // INLINE.lastIndex (to 0, then exhausts it). Restore the cursor this match
    // left before the body ran, or the outer loop re-matches from 0 and
    // duplicates tokens (reproduced: `code` emitted twice).
    const cur = INLINE.lastIndex;
    const tok = m[0]!;
    const i = m.index;
    const tokLen = tok.length;
    if (i > at) out.push({ kind: "text", text: text.slice(at, i) });
    // One char decides the kind: every INLINE alternative starts with a distinct
    // first char (` @ #) except the two-char / one-char emphasis forms, which the
    // second char splits. Same outcomes as the startsWith chain, one read per token.
    const c = tok.charCodeAt(0);
    if (c === 96) out.push({ kind: "code", text: text.slice(i + 1, i + tokLen - 1) }); // `
    else if (c === 64) out.push({ kind: "mention", text: tok }); // @
    else if (c === 35) out.push({ kind: "ref", text: tok }); // #
    else if (c === 42) out.push(text.charCodeAt(i + 1) === 42 ? { kind: "bold", text: text.slice(i + 2, i + tokLen - 2) } : { kind: "italic", text: text.slice(i + 1, i + tokLen - 1) }); // * vs **
    else out.push(text.charCodeAt(i + 1) === 95 ? { kind: "bold", text: text.slice(i + 2, i + tokLen - 2) } : { kind: "italic", text: text.slice(i + 1, i + tokLen - 1) }); // _ vs __
    at = i + tokLen;
    // Plain restore, not try/finally: the body above cannot throw in a way that
    // needs unwinding past this loop (exec/slice on a primitive string, push),
    // and a re-entrant spansOf from a hostile slice finds the cursor restored
    // here either way (pinned in tests/markdown.test.ts).
    INLINE.lastIndex = cur;
  }
  line = text;
  if (at < line.length) out.push({ kind: "text", text: line.slice(at) });
  return out;
}

export function spansOf(line: string): Span[] {
  return spansOfImpl(line);
}

// BULLET/HEADING regexes are no longer run: the char-code forms below are the
// exact equivalents (gates + separator/capture runs), pinned byte-for-byte
// against the regex reference in tests/markdown.test.ts.
/** `#{1,6}` followed by \s at [lo, hi): exact heading-gate precondition (regex `^#{1,6}\s`),
 *  proved by char code so a `#`-starting line that is no heading (`#12` ref, `##x`,
 *  7+ hashes) pays no slice+regex. Greedy-class subtlety: `####### ` (7 hashes + space)
 *  must FAIL — backtracking to 6 hashes leaves the 7th `#`, not \s — the run-length
 *  check (ws must land at run end, run <= 6) encodes exactly that. */
function isHeadingAt(s: string, lo: number, hi: number): number {
  // Stop at the 7th `#`: run > 6 fails whatever follows, so scanning a
  // 1M-hash line to count it paid unbounded work for a decided verdict.
  // Returns the index just past the hash run (the separator start) on a
  // heading gate, or -1: the caller resumes its separator scan there
  // instead of recounting the same run a second time.
  let i = lo;
  while (i < hi && i - lo < 7 && s.charCodeAt(i) === 35) i++;
  const nHash = i - lo;
  return nHash >= 1 && nHash <= 6 && i < hi && isSpace(s.charCodeAt(i)) ? i : -1;
}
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
/** True when the first non-\s chars of text[lo, hi) are ``` — same test as trimStart().startsWith("```") on that slice. */
const isFence = (s: string, lo: number, hi: number) => isFenceAt(s, skipSpace(s, lo, hi));
/** Bullet-marker shape at `i` in [i, hi): dash/star/bullet char or digits+[.)], then ws — the exact
 *  precondition of BULLET past its leading ws run (caller passes the first non-ws index
 *  headAt, so the leading run is already consumed). Digit-start lines that are no
 *  bullet (a year "2026 report", "1.5") fail here by char code, no slice+regex. */
function isBulletAt(s: string, i: number, hi: number): number {
  const c = s.charCodeAt(i);
  // Returns the marker-end index (the punct char for digit markers, the
  // marker char itself otherwise) on a bullet gate, or -1: the caller
  // resumes its separator scan at that index + 1 instead of rescanning
  // the digit run a second time.
  if (c === 45 || c === 42 || c === 8226) return i + 1 < hi && isSpace(s.charCodeAt(i + 1)) ? i : -1;
  if (c < 48 || c > 57) return -1;
  let j = i;
  while (j < hi && s.charCodeAt(j) >= 48 && s.charCodeAt(j) <= 57) j++;
  const p = s.charCodeAt(j);
  return (p === 46 || p === 41) && j + 1 < hi && isSpace(s.charCodeAt(j + 1)) ? j : -1;
}
/** End index of a regex `.` run in [from, hi): first line terminator (CR, U+2028, U+2029) or hi.
 *  Both callers pass hi at or before the line's first LF (hi is that LF's index,
 *  minus a trailing CR), so no LF can occur in [from, hi): testing CR/U+2028/
 *  U+2029 only is exact on every caller input, pinned byte-for-byte against the
 *  HEADING/BULLET regex reference in tests/markdown.test.ts and the long-capture
 *  lanes in tests/timeline.test.ts. Long ranges scan the slice with native
 *  indexOf (three memchr passes over a copy the caller slices anyway for
 *  spansOf) instead of a per-char loop paid on every heading/bullet capture;
 *  short ranges keep the in-place loop since slicing a few chars costs more
 *  than scanning them. The slice bounds each pass to [from, hi): an unbounded
 *  indexOf(from) with an absent terminator scans to end of text per line (no
 *  interleaved figure is kept for this bound, so none is quoted; the bound is
 *  what keeps the scan per-line). */
function dotEnd(s: string, from: number, hi: number): number {
  if (hi - from > 32) {
    const seg = s.slice(from, hi);
    let r = seg.indexOf("\r");
    if (r !== -1) return from + r;
    r = seg.indexOf("\u2028");
    if (r !== -1) return from + r;
    r = seg.indexOf("\u2029");
    if (r !== -1) return from + r;
    return hi;
  }
  for (let i = from; i < hi; i++) {
    const c = s.charCodeAt(i);
    if (c === 13 || c === 8232 || c === 8233) return i;
  }
  return hi;
}
/**
 * Fenced-code body for text[from, to): the body lines joined with "\n", exactly
 * `body.join("\n")` over the old CR(/LF)-normalised split. `from` is just past the
 * opening fence's newline; `to` excludes the joining "\n" before a closing fence
 * (its start minus one), or is end of text for an unclosed fence — whose final ""
 * split line after a trailing "\n" joins as a trailing "\n", so the segment keeps
 * it. One slice when no CR precedes a newline inside; otherwise only those CRs are
 * stripped per line — a lone CR (not before LF) survives, matching the old
 * replace(/\r\n/g, "\n") pass. `closed` says a closing fence followed, so a
 * trailing CR in the segment preceded its joining line-feed and is stripped; an
 * unclosed fence at EOF keeps a trailing lone CR as literal body text.
 */
function codeBody(text: string, from: number, to: number, closed: boolean): string {
  if (from >= to) return "";
  const seg = text.slice(from, to);
  const last = seg.length - 1;
  // Fast path: no CRLF inside (a CR not followed by LF is literal body text).
  // indexOf scans for the pair natively; a match starts at i < last exactly as the
  // per-char scan required (the LF must exist inside seg).
  let hasCrlf = seg.indexOf("\r\n") !== -1;
  // The trailing CR of the last body line precedes the newline before the closing
  // fence: it was part of a CRLF and is stripped too.
  if (!hasCrlf && closed && seg.charCodeAt(last) === 13) hasCrlf = true;
  if (!hasCrlf) return seg;
  let out = "";
  let start = 0;
  for (let i = seg.indexOf("\n"); i !== -1; i = seg.indexOf("\n", i + 1)) {
    out += seg.slice(start, i > start && seg.charCodeAt(i - 1) === 13 ? i - 1 : i) + "\n";
    start = i + 1;
  }
  out += closed && start <= last && seg.charCodeAt(last) === 13 ? seg.slice(start, last) : seg.slice(start);
  return out;
}

export function parseMarkdown(text: string): Block[] {
  const blocks: Block[] = [];
  // Walk lines in place via indexOf("\n") instead of replace(CRLF)+split("\n"): the old
  // pass copied the whole post and allocated one string per line before any token ran.
  // A line's [lo, hi) is text up to its "\n" (or end of text), minus the CR of a CRLF
  // pair; a CR at end of text (no LF) stays, as the old pass kept it. The final empty
  // line after a trailing "\n" is still visited, as split("\n") produced it.
  let para: string[] = [];
  const flush = () => {
    // One line: para.join(" ") is the line verbatim (no separator to insert).
    if (para.length) blocks.push({ kind: "para", spans: spansOf(para.length === 1 ? para[0]! : para.join(" ")) });
    para = [];
  };
  const n = text.length;
  // Paragraph fallback shared by the three failed heading/bullet lanes below.
  const paraFallback = (headAt: number, hi: number, head: number) => {
    let thi = hi;
    while (thi > headAt && isSpace(text.charCodeAt(thi - 1))) thi--;
    if (thi === headAt) flush();
    else para.push(lo === 0 && hi === n && head === 0 && thi === hi ? text : text.slice(headAt, thi));
  };
  let lo = 0;
  while (true) {
    const nl = text.indexOf("\n", lo);
    const rawHi = nl === -1 ? n : nl;
    const hi = nl !== -1 && rawHi > lo && text.charCodeAt(rawHi - 1) === 13 ? rawHi - 1 : rawHi;
    // One leading-space scan per line, reused by the fence test, heading/bullet
    // gates and the paragraph trim below (previously scanned up to twice).
    const headAt = skipSpace(text, lo, hi);
    const head = headAt - lo;
    if (isFenceAt(text, headAt)) {
      flush();
      const bodyFrom = nl === -1 ? n : nl + 1;
      let bodyTo = n;
      let closeNl = -1;
      let scan = bodyFrom;
      while (true) {
        const cnl = text.indexOf("\n", scan);
        const craw = cnl === -1 ? n : cnl;
        const chi = cnl !== -1 && craw > scan && text.charCodeAt(craw - 1) === 13 ? craw - 1 : craw;
        if (isFence(text, scan, chi)) { bodyTo = scan; closeNl = cnl === -1 ? n : cnl; break; }
        if (cnl === -1) break;
        scan = cnl + 1;
        if (scan >= n) break;
      }
      // Closed fence (closeNl set, bodyTo = closing line's start): the body ends
      // one char earlier, dropping the joining "\n" (codeBody strips a CR before it
      // as part of the CRLF). Unclosed: body runs to end of text.
      blocks.push({ kind: "code", text: codeBody(text, bodyFrom, closeNl !== -1 ? (bodyTo > bodyFrom ? bodyTo - 1 : bodyTo) : n, closeNl !== -1) });
      if (closeNl === -1) { lo = n; break; }
      lo = closeNl + 1;
      if (lo >= n) {
        // Trailing empty line after the closing fence's newline: flush() below is a
        // no-op (para is empty), kept only so the loop shape matches split("\n").
        break;
      }
      continue;
    }
    // Heading/bullet forms read the line by char code at [lo, hi) only: the
    // gates are the exact preconditions of HEADING/BULLET, and the captures
    // below reuse the runs those gates already scanned (hash run, leading-ws
    // run, marker) instead of slicing the line for a regex. The regexes end
    // `\s+(.*)$`: `\s+` at its longest leaves the capture at the first non-ws
    // index, and `.`/`$` then reach hi only when no line terminator (LF, CR,
    // U+2028, U+2029) lies in [captureStart, hi) — a terminator inside the
    // separator run is absorbed by `\s+`, one in the capture fails the match
    // outright (it does not truncate). dotEnd === hi is that exact test.
    let capStart = -1;
    let headingFailed = false;
    let bulletEnd = -1;
    // isHeadingAt returns its hash-run end, so the separator scan resumes
    // there instead of recounting the same hashes.
    const hashEnd = head === 0 && text.charCodeAt(lo) === 35 ? isHeadingAt(text, lo, hi) : -1;
    if (hashEnd !== -1) {
      const hs = skipSpace(text, hashEnd, hi);
      if (dotEnd(text, hs, hi) === hi) capStart = hs;
      else headingFailed = true;
    }
    if (capStart !== -1) {
      flush();
      // spansOf over [capStart, hi) in place: the whole-line slice copies the
      // capture only for spansOf to copy it again per span.
      blocks.push({ kind: "heading", spans: spansOfRange(text, capStart, hi) });
    } else if (headingFailed) {
      // HEADING failed at `$` (terminator in capture): the old `h ? null : b`
      // gave bullets no chance on a heading-gated line either, so this is the
      // paragraph body verbatim. A `#`-gated line cannot be a bullet, so
      // skipping isBulletAt here changes no verdict.
      paraFallback(headAt, hi, head);
    } else if ((bulletEnd = isBulletAt(text, headAt, hi)) !== -1) {
      const bc = text.charCodeAt(headAt);
      const isDigit = bc >= 48 && bc <= 57;
      // isBulletAt already scanned the digit run: marker end is its punct
      // index (digit) or the marker char itself; separator starts past it.
      const sep = bulletEnd + 1;
      const cs = skipSpace(text, sep, hi);
      if (dotEnd(text, cs, hi) === hi) {
        flush();
        const marker = isDigit ? text.slice(headAt, sep) : "•";
        const depth = Math.min(Math.floor(head / 2), 3);
        blocks.push({ kind: "bullet", marker, depth, spans: spansOfRange(text, cs, hi) });
      } else {
        // Terminator in the capture: the BULLET regex fails outright.
        paraFallback(headAt, hi, head);
      }
    } else {
      // Reuse the leading-space scan `head` already did: trimSpan's lo is
      // skipSpace(line,0,line.length)'s result whenever the line is not blank
      // (for a blank line lo === line.length === hi, so lo === hi flushes).
      paraFallback(headAt, hi, head);
    }
    if (nl === -1) break;
    lo = nl + 1;
    if (lo >= n) break;
  }
  flush();
  return blocks;
}

/** Exact ceil(len/per) for pre-decomposed per = mant*2^(exp-52) (den/shift from lineCount). */
function exactCeilDiv(len: number, den: bigint, shift: number): number {
  let num = BigInt(len);
  if (shift > 0) num <<= BigInt(shift);
  return Number((num + den - 1n) / den);
}
const ceilView = new DataView(new ArrayBuffer(8));

/** Rough rendered height in lines, to decide whether a post needs "Show more". */
export function lineCount(blocks: readonly Block[], charsPerLine: number): number {
  // A degenerate width (0 from a not-yet-laid-out view, NaN, negative, non-finite, or a sub-char
  // fraction like 5e-324 whose len/perLine overflows to Infinity) must not yield
  // Infinity/NaN: Infinity reads as "long" forever, NaN compares false against the
  // collapse threshold (`> COLLAPSED_LINES`, a silent false) so a long post never gets
  // "Show more". Fall back to 1 char/line so the estimate stays finite and over-counts.
  const perLine = Number.isFinite(charsPerLine) && charsPerLine >= 1 ? charsPerLine : 1;
  // Hoisted verbatim: the integer lane below branched on this per block though
  // perLine never changes inside lineCount; same value, same lanes.
  const perLineIsInt = Number.isInteger(perLine);
  // perLine's binary-rational decomposition is frame-constant: compute once, reuse per block.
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
  let total = 0;
  for (const b of blocks) {
    if (b.kind === "code") {
      // Count newlines in place; split("\n") allocated an array of every code line on each render.
      // The old length>32 match lane built an array of one string per newline;
      // this walk allocates nothing per newline. No speed figure is quoted for
      // the choice: none was kept with host, harness, base or noise floor, so
      // the figure would decide nothing. What is pinned is the exact count
      // against the split scalar reference (tests/hermes.test.ts). The walk is
      // exact on every input.
      const text = b.text;
      let lines = 1;
      for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) lines++;
      total += lines + 1;
    } else {
      let len = 0;
      for (const s of b.spans) len += s.text.length;
      // Exact ceil(len/perLine) against the float perLine actually passed:
      // the float quotient alone cannot decide it (113/1.13 =
      // 100.00000000000001 ceils one line high, while the exact rational
      // 113/<float 1.13> is in fact just above 100, so it must ceil to 101).
      // Integer widths (the board's charsPerLine always is): ceil(len/perLine)
      // is bit-identical to floor+remainder-test on every integer lane (len is
      // a string-length sum <= 2^53, perLine a safe integer >= 1; pinned in
      // tests/hermes.test.ts), and drops the modulo. Fractional widths use the exact
      // binary rational of perLine (mantissa * 2^(exp-52)) with BigInt:
      // ceil(len/mant * 2^(52-exp)). A relative-epsilon nudge before ceil
      // was wrong both ways (undershoots a true above-integer quotient when
      // perLine sits just below a short rational, e.g. 8/(8/7 as float)).
      total += perLineIsInt
        ? Math.max(1, len === 0 ? 1 : Math.ceil(len / perLine))
        : Math.max(1, len === 0 ? 1 : exactCeilDiv(len, ceilDen, ceilShift));
    }
  }
  return total;
}
