// JSON validity entry point (`bun run lint:json`, also run by the gate in
// scripts/check.sh): parse every .json file in the tree with JSON.parse
// and refuse on any trouble, naming each file — unparseable syntax, an
// empty file, an unreadable file, or a dangling JSON-named symlink.
// Discovery and refusal follow scripts/lint-tree.ts. Ceiling:
// JSON.parse is a syntax parser, not a schema checker — unknown keys and
// wrong value types pass here for their consumers to refuse; this only
// stops JSON that cannot parse at all (today paseo-plugin.json, which
// nothing else in the gate parses: tsc's include names no .json and
// resolveJsonModule is off, and regen:art reads only
// assets/art/sheets.json) from merging green and failing only at
// `paseo plugin install`.
import { lintTree } from "./lint-tree";

lintTree({
  label: "lint:json",
  kind: "JSON",
  noneHint: "(this tree's package.json is one)",
  isTarget: (name) => name.endsWith(".json"),
  parse: (text) => {
    JSON.parse(text);
    return null;
  },
});
