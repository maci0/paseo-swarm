// YAML validity entry point (`bun run lint:yaml`, also run by the gate in
// scripts/check.sh): parse every .yml/.yaml file in the tree with the
// pinned Bun's YAML parser and refuse on any trouble, naming each file —
// unparseable syntax, an empty/comment-only document (GitHub rejects an
// empty workflow the same way), an unreadable file, or a dangling
// YAML-named symlink. Discovery and refusal follow scripts/lint-tree.ts.
// Ceiling: Bun.YAML is a syntax parser, not a schema checker — duplicate
// keys last-win silently and unknown workflow keys pass here for GitHub to
// warn about; this only stops YAML that cannot parse at all from reaching
// CI as a surprise.
import { lintTree } from "./lint-tree";

/**
 * True when `c` is a char `String.prototype.trim` would cut (the scan's
 * blank-line test). The marker scan below works on line spans in place, so
 * it needs the trim set as char codes instead of a trimmed copy per line.
 * JS whitespace: TAB..CR, SPACE, NBSP, OGHAM SPACE MARK, EN..HAIR spaces,
 * LINE/PARA SEPARATOR, NARROW NBSP, MEDIUM MATH SPACE, IDEOGRAPHIC SPACE,
 * and BOM — every code point `\s` matches.
 */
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

/**
 * The verdict for one file's text, or null when it parses. Exported so tests
 * pin the cross product directly; the probe-file spawn they replaced raced
 * itself (one fixed path in the tree, so parallel runs overwrote, read, and
 * deleted each other's case). The tree walk itself stays CLI-only below.
 */
export function yamlLintVerdict(text: string): string | null {
  // Bun.YAML refuses block content on the directives-end line itself
  // ("--- a: 1", "---\ta: 1" — valid YAML every other parser accepts),
  // while flow content there ("--- {a: 1}", "--- [null]") parses. Rewrite
  // only a failed parse's `---`-prefixed lines to put that content on the
  // next line and retry: a retry that still fails is a genuine parse
  // error (rethrown), and a retry that parses goes through the same
  // empty-document scan below on the rewritten text, whose documents
  // match the original's. Lines inside block scalars are untouched: the
  // rewrite matches only column-0 `---` lines, and a block scalar's
  // content is indented, so it never matches.
  let parsed: unknown;
  let scanText = text;
  try {
    parsed = Bun.YAML.parse(text) as unknown;
  } catch (err) {
    const rewritten = text
      .split("\n")
      .map((line) => (/^---[ \t]+\S/.test(line) ? `---\n${line.slice(3).replace(/^[ \t]+/, "")}` : line))
      .join("\n");
    if (rewritten === text) throw err;
    scanText = rewritten;
    parsed = Bun.YAML.parse(rewritten) as unknown;
  }
  // Bun.YAML folds a multi-document stream into an array and a single
  // document into its value — but a single document that is itself a
  // sequence (`- null`, `[null]`) is also an array, whose nulls are
  // elements, not documents. Reading every array as a stream refused
  // those files as "empty YAML document" (fail-no-op: well-formed YAML
  // fails the gate), while the stream reading was needed so an empty
  // document in a stream (a trailing `---`, a leading empty doc) does
  // not hide as a null element and pass — "no cases" passing as "all
  // passed". Tell the two arrays apart by counting documents from the
  // column-0 `---`/`...` markers: a marker line indented inside a
  // block scalar never starts a document, and one at column 0 does
  // end it (Bun parses it as the separator), so a plain line scan
  // agrees with the parser on what it already accepted. Content
  // before the first marker is an implicit first document; blanks,
  // comments and `%` directives before it are not.
  let docs = 0;
  let seenContent = false;
  let afterEnd = false;
  // A trailing `...` merely closes the document; it does not open an
  // empty trailing one (Bun parses "a: 1\n...\n" as the single document
  // {a: 1}). Only a leading `...` opens an empty document 1 before the
  // document that follows it — counted below when the marker is met
  // with no document started and no content seen.
  // `docs` counts documents STARTED: a `---` opens a new one unless it
  // is the very first thing in the stream, where it opens document 1
  // (content before it already opened an implicit document 1, so the
  // marker then opens document 2). A leading `...` likewise opens an
  // empty document 1 before the bare document that follows it.
  // The scan walks line spans in place instead of splitting the whole
  // file into a line array and trimming a copy of each to test blankness:
  // at 1.9 MB that was a 14 ms allocation of one string per line before
  // the parse it only annotates (Bun.YAML.parse on the same text is
  // ~67 ms), where the span walk is ~3 ms and allocates nothing. A line
  // is [start, end) up to the next YAML line break — LF, CR, or CRLF,
  // the three breaks the parser itself splits on. Ending spans only at
  // "\n" left a CRLF stream's trailing "\r" inside the line: neither
  // space, tab, nor line end, so "---\r" missed the marker test and a
  // CRLF "a: 1\r\n---\r\n" counted one document, passing a trailing
  // empty document the LF twin refuses. The walk runs
  // on scanText, the rewritten text when the retry fired, so its markers
  // match the text the parser accepted.
  const len = scanText.length;
  let start = 0;
  for (;;) {
    if (start === len) break;
    const lf = scanText.indexOf("\n", start);
    const cr = scanText.indexOf("\r", start);
    let end = len;
    if (lf !== -1 && (cr === -1 || lf < cr)) end = lf;
    else if (cr !== -1) end = cr;
    // Start of the next line: past the break, and past the LF half of a
    // CRLF pair so it does not read as a phantom empty line. `len` when
    // this span is the last line (no break, or a break at EOF).
    let next = end === len ? len : end + 1;
    if (next < len && scanText.charCodeAt(end) === 0x0d && scanText.charCodeAt(next) === 0x0a) next++;
    // Column-0 markers: "---"/"..." followed by space, tab, or line end.
    if (end - start >= 3) {
      const c0 = scanText.charCodeAt(start);
      const c1 = scanText.charCodeAt(start + 1);
      const c2 = scanText.charCodeAt(start + 2);
      const after = start + 3;
      if ((c0 === 0x2d && c1 === 0x2d && c2 === 0x2d) || (c0 === 0x2e && c1 === 0x2e && c2 === 0x2e)) {
        if (after === end || scanText.charCodeAt(after) === 0x20 || scanText.charCodeAt(after) === 0x09) {
          if (c0 === 0x2d) {
            // Content before the first marker already opened document 1
            // implicitly, so this marker opens document 2, not document 1.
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
    // Blank (trim-empty), comment, or directive line: carries no document.
    let blank = true;
    for (let i = start; i < end; i++) {
      if (!isTrimChar(scanText.charCodeAt(i))) {
        blank = false;
        break;
      }
    }
    if (!blank) {
      const first = scanText.charCodeAt(start);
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
    // A stream: Bun returns one element per document, so a null
    // element is exactly an empty (or explicit-null) document.
    const documents = Array.isArray(parsed) ? parsed : [parsed];
    return documents.some((doc) => doc === null) ? "empty YAML document" : null;
  }
  // One document: only the document itself being null (empty,
  // comment-only, or explicit `null`/`~`) is an empty file; a
  // sequence's null elements are data.
  return parsed === null ? "empty YAML document" : null;
}

// CLI only: importing this module (tests pinning yamlLintVerdict) must not
// walk the tree or exit the process.
if (import.meta.main) {
  lintTree({
    label: "lint:yaml",
    kind: "YAML",
    noneHint: "(this tree's CI workflow is one)",
    isTarget: (name) => name.endsWith(".yml") || name.endsWith(".yaml"),
    parse: yamlLintVerdict,
  });
}
