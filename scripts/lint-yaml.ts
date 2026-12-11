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

/** Document markers at column 0, hoisted: the line scan tests both on every line of every file. */
const DOC_START = /^---(?:[ \t]|$)/;
const DOC_END = /^\.\.\.(?:[ \t]|$)/;

lintTree({
  label: "lint:yaml",
  kind: "YAML",
  noneHint: "(this tree's CI workflow is one)",
  isTarget: (name) => name.endsWith(".yml") || name.endsWith(".yaml"),
  parse: (text) => {
    const parsed = Bun.YAML.parse(text) as unknown;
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
    // `docs` counts documents STARTED: a `---` opens a new one unless it
    // is the very first thing in the stream, where it opens document 1
    // (content before it already opened an implicit document 1, so the
    // marker then opens document 2). A leading `...` likewise opens an
    // empty document 1 before the bare document that follows it.
    for (const line of text.split("\n")) {
      if (DOC_START.test(line)) {
        // Content before the first marker already opened document 1
        // implicitly, so this marker opens document 2, not document 1.
        docs = docs === 0 ? (seenContent ? 2 : 1) : docs + 1;
        afterEnd = false;
        continue;
      }
      if (DOC_END.test(line)) {
        if (docs === 0 && !seenContent) docs = 1;
        afterEnd = true;
        continue;
      }
      if (line.trim() === "" || line.startsWith("#") || line.startsWith("%")) continue;
      if (afterEnd) {
        docs++;
        afterEnd = false;
      }
      seenContent = true;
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
  },
});
