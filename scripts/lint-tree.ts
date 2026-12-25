// The tree walk shared by lint-yaml.ts and lint-json.ts. Visits the whole tree except .git/,
// node_modules/, .scratch/, .gate/ and $GATE_DIR, and refuses by name anything it cannot
// decide: an unreadable file or directory, a dangling link, a file that changed meanwhile.

// The gate's environment, for runs outside the gate.
process.env.LC_ALL = "C";
process.env.TZ = "UTC";
process.env.NODE_ENV = "test";
// Same rule as check.sh: 0 when unset, not digits, or past 2^53-1.
const sdeRaw = process.env.SOURCE_DATE_EPOCH;
if (sdeRaw && /^[0-9]+$/.test(sdeRaw) && BigInt(sdeRaw) > BigInt(Number.MAX_SAFE_INTEGER)) {
  process.env.SOURCE_DATE_EPOCH = "0";
}
if (!process.env.SOURCE_DATE_EPOCH || !/^[0-9]+$/.test(process.env.SOURCE_DATE_EPOCH)) {
  process.env.SOURCE_DATE_EPOCH = "0";
}
import { constants, closeSync, existsSync, fstatSync, openSync, readFileSync, readdirSync, readSync, realpathSync, statSync } from "node:fs";

/** Nonblocking, so opening a fifo does not hang. */
const OPEN_RDONLY_NONBLOCK = constants.O_RDONLY | constants.O_NONBLOCK;

interface LintTreeOptions {
  /** Message prefix, e.g. "lint:yaml". */
  readonly label: string;
  /** What the messages call a file, e.g. "YAML". */
  readonly kind: string;
  readonly isTarget: (name: string) => boolean;
  /** What is wrong with a file's text, or null. A throw reports its first line. */
  readonly parse: (text: string) => string | null;
}

function refuse(label: string, message: string): never {
  console.error(`${label}: ${message}`);
  process.exit(1);
}

export function lintTree({ label, kind, isTarget, parse }: LintTreeOptions): void {
  const fail = (message: string): never => refuse(label, message);

  if (!existsSync("package.json") || !existsSync("tests")) {
    fail("must run from the repository root");
  }

  let pinText = "";
  try {
    pinText = readFileSync(".tool-versions", "utf8");
  } catch {
    pinText = "";
  }
  // The version on the "bun" line, read as awk's `$1 == "bun"` does in check.sh.
  const expectedBun = /^[ \t]*bun\b[ \t]+(\S+)/m.exec(pinText)?.[1];
  if (!expectedBun || !/^[0-9.]+$/.test(expectedBun)) {
    fail(`no bun version in .tool-versions (read '${expectedBun ?? ""}')`);
  }
  if (Bun.version !== expectedBun) {
    fail(`running on bun ${Bun.version}, need ${expectedBun} (.tool-versions)`);
  }

  // The shell lints pass this name to find -path, where a glob would prune whole
  // directories. Same refusals in all of them.
  const gateDir = process.env.GATE_DIR ?? ".gate";
  if (
    gateDir === "" ||
    gateDir === "." ||
    gateDir === ".." ||
    gateDir.startsWith("./") ||
    gateDir.endsWith("/") ||
    gateDir.includes("/") ||
    gateDir.includes("\\") ||
    gateDir.includes(" ") ||
    gateDir.includes("*") ||
    gateDir.includes("?") ||
    gateDir.includes("[")
  ) {
    fail(`GATE_DIR '${gateDir}' is not a single directory name`);
  }

  const pruned = new Set([".git", "node_modules", ".scratch", ".gate", gateDir]);
  // bigint stats: as doubles the times lose the resolution that tells two quick edits apart.
  type WalkedFile = { path: string; dev: bigint; ino: bigint; size: bigint; sizeNum: number; mtimeNs: bigint; ctimeNs: bigint };
  let files: WalkedFile[] = [];
  // Real paths, so a symlink cycle ends.
  let walkedDirs = new Set<string>();
  const sameWalk = (a: readonly WalkedFile[], b: readonly WalkedFile[]): boolean => {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      const x = a[i]!, y = b[i]!;
      if (x.path !== y.path || x.dev !== y.dev || x.ino !== y.ino || x.size !== y.size || x.mtimeNs !== y.mtimeNs || x.ctimeNs !== y.ctimeNs) return false;
    }
    return true;
  };

  // `knownReal`: the real path of `dir`, when the caller has it.
  function walk(dir: string, knownReal?: string): void {
    let realDir = dir;
    if (knownReal !== undefined) {
      realDir = knownReal;
    } else {
      try {
        realDir = realpathSync(dir);
      } catch {
        fail(`${dir} cannot be resolved`);
      }
    }
    if (walkedDirs.has(realDir)) return;
    walkedDirs.add(realDir);
    const names = ((): string[] => {
      try {
        return readdirSync(dir);
      } catch {
        return fail(`${dir} is not readable`);
      }
    })();
    for (const name of names.sort()) {
      const path = dir === "." ? name : `${dir}/${name}`;
      const target = isTarget(name);
      // Open once and take type and size from the descriptor: the path can change in between.
      let fd: number;
      try {
        fd = openSync(path, OPEN_RDONLY_NONBLOCK);
      } catch {
        if (target) fail(`${path} cannot be read (dangling symlink?)`);
        // A directory that cannot be opened may hide targets. Any other non-target is ignored.
        if (!pruned.has(name)) {
          let entryIsDir = false;
          try {
            entryIsDir = statSync(path).isDirectory();
          } catch {
            entryIsDir = false;
          }
          if (entryIsDir) fail(`${path} is not readable`);
        }
        continue;
      }
      let st;
      try {
        st = fstatSync(fd, { bigint: true });
      } catch {
        closeSync(fd);
        if (target) fail(`${path} cannot be read (dangling symlink?)`);
        continue;
      }
      if (st.isDirectory()) {
        closeSync(fd);
        if (target) fail(`${path} is not a plain file`);
        // Prune by real name too: a link to node_modules must not bring its files in.
        if (!pruned.has(name)) {
          let realName = name;
          let real: string | undefined;
          try {
            real = realpathSync(path);
            realName = real.slice(real.lastIndexOf("/") + 1);
          } catch { /* walk() refuses the unresolvable directory */ }
          if (!pruned.has(realName)) walk(path, real);
        }
        continue;
      }
      if (target) {
        if (!st.isFile()) {
          closeSync(fd);
          fail(`${path} is not a plain file`);
        }
        files.push({ path, dev: st.dev, ino: st.ino, size: st.size, sizeNum: Number(st.size), mtimeNs: st.mtimeNs, ctimeNs: st.ctimeNs });
      }
      closeSync(fd);
    }
  }

  walk(".");
  const firstFiles = files;

  if (files.length === 0) {
    fail(`no ${kind} files found`);
  }

  const failures: string[] = [];
  for (const entry of firstFiles) {
    const { path: file } = entry;
    const text = ((): string => {
      // The file must still be the one the walk saw.
      let fd: number;
      try {
        fd = openSync(file, OPEN_RDONLY_NONBLOCK);
      } catch {
        return fail(`${file} is not readable`);
      }
      try {
        const st = fstatSync(fd, { bigint: true });
        if (!st.isFile() || st.dev !== entry.dev || st.ino !== entry.ino || st.size !== entry.size || st.mtimeNs !== entry.mtimeNs || st.ctimeNs !== entry.ctimeNs) {
          return fail(`${file} changed since the walk`);
        }
        if (entry.size >= 4294967296n) {
          return fail(`${file} is too large to check (${entry.size} bytes)`);
        }
        // One extra byte shows growth.
        const buf = Buffer.alloc(entry.sizeNum + 1);
        let total = 0;
        while (total <= entry.sizeNum) {
          const n = readSync(fd, buf, total, buf.length - total, total);
          if (n === 0) break;
          total += n;
        }
        if (total > entry.sizeNum) {
          return fail(`${file} grew since the walk`);
        }
        if (total !== entry.sizeNum) {
          return fail(`${file} changed since the walk`);
        }
        // An edit during the read changes the times.
        const after = fstatSync(fd, { bigint: true });
        if (!after.isFile() || after.dev !== entry.dev || after.ino !== entry.ino || after.mtimeNs !== entry.mtimeNs || after.ctimeNs !== entry.ctimeNs || after.size !== entry.size) {
          return fail(`${file} changed since the walk`);
        }
        return buf.subarray(0, entry.sizeNum).toString("utf8");
      } catch {
        return fail(`${file} is not readable`);
      } finally {
        closeSync(fd);
      }
    })();
    try {
      const detail = parse(text);
      if (detail !== null) failures.push(`${file}: ${detail}`);
    } catch (err) {
      const firstLine = err instanceof Error ? err.message.split("\n")[0] : String(err);
      failures.push(`${file}: ${firstLine}`);
    }
  }

  // Walk again: a file added, removed or changed meanwhile refuses.
  files = [];
  walkedDirs = new Set<string>();
  walk(".");
  if (!sameWalk(files, firstFiles)) {
    fail(`a ${kind} file was added, removed or changed during the check`);
  }

  if (failures.length > 0) {
    for (const failure of failures) console.error(failure);
    fail(`${failures.length} ${kind} file(s) are not valid`);
  }

  console.log(`${label}: ${firstFiles.length} file(s) checked, all parse: ${firstFiles.map((f) => f.path).join(", ")}`);
}
