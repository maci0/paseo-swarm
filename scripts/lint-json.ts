// JSON validity entry point (`bun run lint:json`, also run by the gate in
// scripts/check.sh): parse every .json file in the tree with JSON.parse and
// refuse on any trouble, naming each file — unparseable syntax, an empty
// file, an unreadable file, or a dangling JSON-named symlink (a link to
// nothing decides nothing and must not pass as if checked). Discovery
// mirrors scripts/lint-yaml.ts (whole tree, pruning .git/, node_modules/,
// .scratch/ and .gate/ plus a valid single-name $GATE_DIR), so a JSON file
// added anywhere is checked wherever it lands. Ceiling: JSON.parse is a
// syntax parser, not a schema checker — unknown keys and wrong value types
// pass here for their consumers to refuse; this only stops JSON that cannot
// parse at all (today paseo-plugin.json, which nothing else in the gate
// parses: tsc's include names no .json and resolveJsonModule is off, and
// regen:art reads only assets/art/sheets.json) from merging green and
// failing only at `paseo plugin install`.
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";

function refuse(message: string): never {
  console.error(`lint:json: ${message}`);
  process.exit(1);
}

if (!existsSync("package.json") || !existsSync("tests")) {
  refuse("must run from the repository root (package.json and tests/ not found here) — refusing");
}

const gateDir = process.env.GATE_DIR ?? ".gate";
if (
  gateDir === "" ||
  gateDir === "." ||
  gateDir === ".." ||
  gateDir.startsWith("./") ||
  gateDir.endsWith("/") ||
  gateDir.includes("/") ||
  gateDir.includes("\\") ||
  gateDir.includes(" ")
) {
  refuse(`GATE_DIR '${gateDir}' is not a single directory name — refusing (the prune would decide nothing for it)`);
}

const pruned = new Set([".git", "node_modules", ".scratch", ".gate", gateDir]);
const jsonFiles: string[] = [];
// Realpaths of directories already walked: a symlink cycle (or two links
// to one tree) would otherwise recurse until stack exhaustion — a repeat
// visit decides nothing new, so walk each real directory once.
const walkedDirs = new Set<string>();

function walk(dir: string): void {
  let realDir = dir;
  try {
    realDir = realpathSync(dir);
  } catch {
    refuse(`${dir} cannot be resolved — deciding nothing for files under it, refusing`);
  }
  if (walkedDirs.has(realDir)) return;
  walkedDirs.add(realDir);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    refuse(`${dir} is not readable — deciding nothing for files under it, refusing`);
  }
  for (const name of names.sort()) {
    const path = dir === "." ? name : `${dir}/${name}`;
    const isJson = name.endsWith(".json");
    let isDir = false;
    try {
      isDir = statSync(path).isDirectory();
    } catch {
      // stat follows links: a JSON-named entry stat cannot type (dangling
      // link, or a race) decides nothing here and must refuse by name,
      // like lint-lines' dangling-link refusal.
      if (isJson) refuse(`${path} cannot be stat'ed (dangling symlink?) — deciding nothing for it, refusing`);
      continue;
    }
    if (isDir) {
      if (!pruned.has(name)) walk(path);
      continue;
    }
    if (isJson) jsonFiles.push(path);
  }
}

walk(".");

if (jsonFiles.length === 0) {
  refuse("no JSON files found to check — refusing (this tree's package.json is one)");
}

const failures: string[] = [];
for (const file of jsonFiles) {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    refuse(`${file} is not readable — deciding nothing for it, refusing`);
  }
  try {
    JSON.parse(text);
  } catch (err) {
    const firstLine = err instanceof Error ? err.message.split("\n")[0] : String(err);
    failures.push(`${file}: ${firstLine}`);
  }
}

if (failures.length > 0) {
  for (const failure of failures) console.error(failure);
  refuse(`${failures.length} JSON file(s) do not parse — fix the JSON (see above)`);
}

console.log(`lint:json: ${jsonFiles.length} file(s) checked, all parse: ${jsonFiles.join(", ")}`);
