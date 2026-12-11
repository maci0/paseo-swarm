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
  parse: (text) => (Bun.YAML.parse(text) === null ? "empty YAML document" : null),
});
