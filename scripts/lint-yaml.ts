// YAML validity entry point (`bun run lint:yaml`, also run by the gate in
// scripts/check.sh): parse every .yml/.yaml file in the tree with the
// pinned Bun's YAML parser and refuse on any trouble, naming each file —
// unparseable syntax, an empty/comment-only document (GitHub rejects an
// empty workflow the same way), an unreadable file, or a dangling
// YAML-named symlink (a link to nothing decides nothing and must not pass
// as if checked). Discovery mirrors scripts/lint-lines.sh (whole tree,
// pruning .git/, node_modules/, .scratch/ and .gate/ plus a valid
// single-name $GATE_DIR), so a YAML file added anywhere is checked
// wherever it lands. Ceiling: Bun.YAML is a syntax parser, not a schema
// checker — duplicate keys last-win silently and unknown workflow keys
// pass here for GitHub to warn about; this only stops YAML that cannot
// parse at all from reaching CI as a surprise.
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";

function refuse(message: string): never {
  console.error(`lint:yaml: ${message}`);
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
const yamlFiles: string[] = [];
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
    const isYaml = name.endsWith(".yml") || name.endsWith(".yaml");
    let isDir = false;
    try {
      isDir = statSync(path).isDirectory();
    } catch {
      // stat follows links: a YAML-named entry stat cannot type (dangling
      // link, or a race) decides nothing here and must refuse by name,
      // like lint-lines' dangling-link refusal.
      if (isYaml) refuse(`${path} cannot be stat'ed (dangling symlink?) — deciding nothing for it, refusing`);
      continue;
    }
    if (isDir) {
      if (!pruned.has(name)) walk(path);
      continue;
    }
    if (isYaml) yamlFiles.push(path);
  }
}

walk(".");

if (yamlFiles.length === 0) {
  refuse("no YAML files found to check — refusing (this tree's CI workflow is one)");
}

const failures: string[] = [];
for (const file of yamlFiles) {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    refuse(`${file} is not readable — deciding nothing for it, refusing`);
  }
  try {
    if (Bun.YAML.parse(text) === null) failures.push(`${file}: empty YAML document`);
  } catch (err) {
    const firstLine = err instanceof Error ? err.message.split("\n")[0] : String(err);
    failures.push(`${file}: ${firstLine}`);
  }
}

if (failures.length > 0) {
  for (const failure of failures) console.error(failure);
  refuse(`${failures.length} YAML file(s) do not parse — fix the YAML (see above)`);
}

console.log(`lint:yaml: ${yamlFiles.length} file(s) checked, all parse: ${yamlFiles.join(", ")}`);
