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

lintTree({
  label: "lint:yaml",
  kind: "YAML",
  noneHint: "(this tree's CI workflow is one)",
  isTarget: (name) => name.endsWith(".yml") || name.endsWith(".yaml"),
  parse: (text) => {
    const parsed = Bun.YAML.parse(text) as unknown;
    // Bun.YAML folds a multi-document stream into an array and a single
    // document into its value: an empty document in a stream (a trailing
    // `---`, a leading empty doc) then hides as a null element while the
    // stream itself passes — the same empty-workflow verdict a lone empty
    // file refuses. Refuse a null stream, and any stream with a null
    // element, so "no cases" never passes as "all passed".
    const documents = Array.isArray(parsed) ? parsed : [parsed];
    return documents.some((doc) => doc === null) ? "empty YAML document" : null;
  },
});
