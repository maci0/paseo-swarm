// Shared tree walk for the two syntax linters (`bun run lint:yaml`,
// `bun run lint:json`, both also run by the gate in scripts/check.sh):
// collect every target file in the tree, refusing on any trouble by name —
// an unreadable file or directory, or a dangling target-named symlink (a
// link to nothing decides nothing and must not pass as if checked).
// Discovery is the whole tree, pruning .git/, node_modules/, .scratch/
// and .gate/ plus a valid single-name $GATE_DIR, so a target file added
// anywhere is checked wherever it lands, mirroring scripts/lint-lines.sh.
// Ceiling: the per-linter parse callback is a syntax parser, not a schema
// checker — only text that cannot parse at all is refused here.
// Pin locale/timezone/SDE in-process like scripts/preflight.ts and
// scripts/embed-art.ts: the gate exports LC_ALL=C TZ=UTC SOURCE_DATE_EPOCH=0,
// but the standalone `bun scripts/lint-yaml.ts` / `lint-json.ts` loops inherit
// the ambient env. The parse verdicts here are env-insensitive today, but the
// triple is the same pin the other entry points carry (tests/preload.test.ts
// asserts it per entry point: here and in scripts/preflight.ts, not in
// scripts/embed-art.ts), so a future locale/TZ-sensitive parse cannot
// drift local from CI unnoticed.
process.env.LC_ALL = "C";
process.env.TZ = "UTC";
process.env.NODE_ENV = "test";
// Honor a caller's SOURCE_DATE_EPOCH (reproducible-builds.org: the caller
// owns the epoch); default 0 when unset or not a plain integer, so local
// and CI share one epoch either way. A digit string past the safe-integer
// range (e.g. 99999999999999999999) also defaults, matching
// scripts/embed-art.ts: exported verbatim it would be parsed by downstream
// tools into int64/double with clamp/wrap/rounding divergence, while
// BigInt keeps the comparison exact and the honored string untouched.
const sdeRaw = process.env.SOURCE_DATE_EPOCH;
if (sdeRaw && /^[0-9]+$/.test(sdeRaw) && BigInt(sdeRaw) > BigInt(Number.MAX_SAFE_INTEGER)) {
  process.env.SOURCE_DATE_EPOCH = "0";
}
if (!process.env.SOURCE_DATE_EPOCH || !/^[0-9]+$/.test(process.env.SOURCE_DATE_EPOCH)) {
  process.env.SOURCE_DATE_EPOCH = "0";
}
import { constants, closeSync, existsSync, fstatSync, openSync, readFileSync, readdirSync, readSync, realpathSync, statSync } from "node:fs";

/** Open flags reused across the walk's per-entry opens: hoisted verbatim (one sum, per lintTree call). */
const OPEN_RDONLY_NONBLOCK = constants.O_RDONLY | constants.O_NONBLOCK;

interface LintTreeOptions {
  /** Message prefix, e.g. "lint:yaml". */
  readonly label: string;
  /** Kind noun for the refusal/summary lines, e.g. "YAML". */
  readonly kind: string;
  /** Parenthetical in the no-files-found refusal. */
  readonly noneHint: string;
  readonly isTarget: (name: string) => boolean;
  /** Failure detail for one file's text, or null when it parses; a throw reports its first line. */
  readonly parse: (text: string) => string | null;
}

function refuse(label: string, message: string): never {
  console.error(`${label}: ${message}`);
  process.exit(1);
}

export function lintTree({ label, kind, noneHint, isTarget, parse }: LintTreeOptions): void {
  const fail = (message: string): never => refuse(label, message);

  if (!existsSync("package.json") || !existsSync("tests")) {
    fail("must run from the repository root (package.json and tests/ not found here) — refusing");
  }

  // Pin-checked like the gate/typecheck/preflight/embed-art: the YAML/JSON
  // verdicts (Bun.YAML semantics, JSON.parse edge cases) gate merges, so an
  // ambient Bun must not produce them either. Read the pin from
  // .tool-versions (the asdf/mise source) and fail closed when unreadable
  // instead of duplicating the literal here to drift from it. Resolved
  // relative to the caller's cwd (the sentinel above already requires the
  // repo root), matching lint-lines.sh.
  let pinText = "";
  try {
    pinText = readFileSync(".tool-versions", "utf8");
  } catch {
    pinText = "";
  }
  // Same reading as scripts/preflight.ts (`/^[ \t]*bun\b[ \t]+(\S+)/m`, the
  // awk `$1 == "bun"` shape): leading blanks and trailing tokens (a
  // comment) on the bun line are ignored, and the word boundary keeps a
  // longer tool name (`bunx 9.9.9`) from being read as the pin. The
  // line-anchored `$` form refused pin files the gate accepted.
  const expectedBun = /^[ \t]*bun\b[ \t]+(\S+)/m.exec(pinText)?.[1];
  if (!expectedBun || !/^[0-9.]+$/.test(expectedBun)) {
    fail(
      `could not read bun pin from .tool-versions ('${expectedBun ?? ""}') — refusing to lint without a named pin`,
    );
  }
  if (Bun.version !== expectedBun) {
    fail(
      `bun ${Bun.version} running, lint is pinned to bun ${expectedBun} (.tool-versions, packageManager, CI) — refusing to lint on the ambient toolchain; install bun ${expectedBun} first`,
    );
  }

  const gateDir = process.env.GATE_DIR ?? ".gate";
  // Glob metacharacters refuse here too (* ? [), not only separators,
  // mirroring the shell siblings (lint-shell.sh/lint-lines.sh): this walk
  // prunes by exact name set, so a glob shape would prune nothing (or a
  // literal "s*" directory) and the gate's own state dir would silently
  // enter discovery, while the sibling find -path prunes would prune
  // whole subtrees ("s*" prunes ./scripts) — one shape, one refusal, no
  // silent disagreement with the gate's own discovery on the same env,
  // where "s*" would prune a whole directory while printing "checked".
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
    fail(`GATE_DIR '${gateDir}' is not a single directory name — refusing (the prune would decide nothing for it)`);
  }

  const pruned = new Set([".git", "node_modules", ".scratch", ".gate", gateDir]);
  // Plain files only, by fd: name-only reads follow whatever sits at the
  // path at read time (a swap to a FIFO blocks the linter forever; a swap
  // to a symlink reads outside the walked tree).
  // Bigint stat fields (dev/ino/size/mtimeNs/ctimeNs), as server/seen.ts's
  // fileToken: the float mtimeMs/ctimeMs fields carry only ~0.24 ms of
  // resolution at current epochs (a double ulp at 1.7e12 ms), so a same-size
  // in-place edit stamped inside one float quantum aliases both stamps and
  // passed as the walked file. The nanosecond bigint stamps keep sub-ms
  // edits distinct on filesystems that stamp them.
  type WalkedFile = { path: string; dev: bigint; ino: bigint; size: bigint; sizeNum: number; mtimeNs: bigint; ctimeNs: bigint };
  // `let`: the post-check re-walk below resets both for a second snapshot.
  let files: WalkedFile[] = [];
  // Realpaths of directories already walked: a symlink cycle (or two links
  // to one tree) would otherwise recurse until stack exhaustion — a repeat
  // visit decides nothing new, so walk each real directory once.
  let walkedDirs = new Set<string>();
  // Element-wise identity of two walks: same paths in same order with same
  // dev/ino/size/stamps. Replaces building one joined snapshot string per walk
  // (a full-tree allocation + join comparison on the gate's walk); verdicts
  // are identical, including order (walk sorts names, so order is canonical).
  const sameWalk = (a: readonly WalkedFile[], b: readonly WalkedFile[]): boolean => {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      const x = a[i]!, y = b[i]!;
      if (x.path !== y.path || x.dev !== y.dev || x.ino !== y.ino || x.size !== y.size || x.mtimeNs !== y.mtimeNs || x.ctimeNs !== y.ctimeNs) return false;
    }
    return true;
  };

  // `knownReal` is the caller's already-resolved realpath of `dir` (the
  // prune check below resolved it to decide descent): threaded through so
  // each directory is resolved once per walk instead of twice — once by
  // the caller for the real-name prune, once here for the cycle guard.
  function walk(dir: string, knownReal?: string): void {
    let realDir = dir;
    // A caller-supplied realpath is trusted only as the cycle-guard key
    // (a swap between the caller's resolve and this walk re-keys the
    // guard, never the verdict set, which still walks `dir` by name).
    if (knownReal !== undefined) {
      realDir = knownReal;
    } else {
      try {
        realDir = realpathSync(dir);
      } catch {
        fail(`${dir} cannot be resolved — deciding nothing for files under it, refusing`);
      }
    }
    if (walkedDirs.has(realDir)) return;
    walkedDirs.add(realDir);
    const names = ((): string[] => {
      try {
        return readdirSync(dir);
      } catch {
        return fail(`${dir} is not readable — deciding nothing for files under it, refusing`);
      }
    })();
    for (const name of names.sort()) {
      const path = dir === "." ? name : `${dir}/${name}`;
      const target = isTarget(name);
      // Open by name once, then type and size from that fd alone: statSync(path)
      // types whatever replaced the entry since readdir, and a FIFO at the
      // path would block the later name-based read forever. O_NONBLOCK keeps
      // the open itself from waiting on a FIFO.
      let fd: number;
      try {
        fd = openSync(path, OPEN_RDONLY_NONBLOCK);
      } catch {
        // open follows links: a target-named entry it cannot open (dangling
        // link, or a race) decides nothing here and must refuse by name,
        // like lint-lines' dangling-link refusal. The directory twin: an
        // entry the walk would descend into (not pruned by name) that
        // cannot be opened — e.g. a chmod-000 directory — decides
        // nothing for whatever targets sit under it, so it must refuse
        // by name too instead of silently printing "checked" over a
        // tree it never listed (an unreadable subdir holding a bad
        // target passed the gate whole until each target-named entry
        // alone was guarded). A pruned directory is the one exception:
        // the gate never decides its contents by design.
        if (target) fail(`${path} cannot be stat'ed (dangling symlink?) — deciding nothing for it, refusing`);
        if (!pruned.has(name)) {
          // Classify by the name-based path before refusing: the entry
          // may be a plain non-target file (a dangling non-target link
          // decides nothing here, and refusing it would fail a clean
          // tree on a file this lint never judges) or a directory the
          // walk cannot enter. statSync follows links, so a symlink to
          // a directory classifies as the directory it fronts.
          let entryIsDir = false;
          try {
            entryIsDir = statSync(path).isDirectory();
          } catch {
            entryIsDir = false;
          }
          if (entryIsDir) fail(`${path} is not readable — deciding nothing for files under it, refusing`);
        }
        continue;
      }
      // One bigint fstat serves type + identity: the old float fstat for the
      // directory/plain-file test plus a second bigint fstat for targets paid
      // two syscalls per target file on the gate's walk. Bigint Stats still
      // carries isDirectory()/isFile() (verified), so verdicts are unchanged.
      let st;
      try {
        st = fstatSync(fd, { bigint: true });
      } catch {
        closeSync(fd);
        if (target) fail(`${path} cannot be stat'ed (dangling symlink?) — deciding nothing for it, refusing`);
        continue;
      }
      if (st.isDirectory()) {
        closeSync(fd);
        // A target-named directory decides nothing as a file: lint-lines.sh
        // refuses a *.ts directory by name, and descending instead let a
        // `x.json` symlink to a directory pass unchecked (only its inner
        // files parsed) while the verdict printed "checked" over them.
        if (target) fail(`${path} is not a plain file — deciding nothing for it, refusing`);
        // Prune by the directory's REAL name, not the walked name: a link
        // named zzz-link -> node_modules descended the pruned tree and
        // gated on its files (reproduced: exit 1 on node_modules/pkg/bad.json
        // reached only via the alias, while the same file under its real
        // name is pruned) — a verdict over files outside the walked tree,
        // and a pass/fail the real path's prune says must not exist. Resolve
        // before descending; an unresolvable directory refuses by name in
        // walk() as before, so a failed realpath here only skips the prune.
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
          fail(`${path} is not a plain file — deciding nothing for it, refusing`);
        }
        files.push({ path, dev: st.dev, ino: st.ino, size: st.size, sizeNum: Number(st.size), mtimeNs: st.mtimeNs, ctimeNs: st.ctimeNs });
      }
      closeSync(fd);
    }
  }

  walk(".");
  const firstFiles = files;

  if (files.length === 0) {
    fail(`no ${kind} files found to check — refusing ${noneHint}`);
  }

  const failures: string[] = [];
  for (const entry of firstFiles) {
    const { path: file } = entry;
    const text = ((): string => {
      // Re-open by name and re-verify identity against the walked fd's
      // dev/ino before reading a byte: a path swapped after the walk (a
      // symlink to another tree, a FIFO) must refuse by name, never
      // decide the walk's file from another file's bytes. An in-place edit
      // (same inode, same size) passes dev/ino and the size checks below, so
      // the walked mtime/ctime stamps are re-verified too: an edit between
      // the walk and this read moves both, and deciding the edited bytes as
      // the walked file is the silent pass this refusing gate exists to stop.
      let fd: number;
      try {
        fd = openSync(file, OPEN_RDONLY_NONBLOCK);
      } catch {
        return fail(`${file} is not readable — deciding nothing for it, refusing`);
      }
      try {
        const st = fstatSync(fd, { bigint: true });
        if (!st.isFile() || st.dev !== entry.dev || st.ino !== entry.ino || st.size !== entry.size || st.mtimeNs !== entry.mtimeNs || st.ctimeNs !== entry.ctimeNs) {
          return fail(`${file} changed since the walk (not the file that was walked) — deciding nothing for it, refusing`);
        }
        // Read from the fd (position 0), never the name again. Bound the
        // read to the walked size + 1: growth past the walked size refuses
        // instead of deciding from bytes the walk never typed. One sized
        // buffer replaces the old per-64K-chunk copy plus Buffer.concat
        // copy (two full-file copies per file on the gate's hot path);
        // the size+1 slot is what makes past-the-walk growth observable.
        // Guard the walked bigint size before Number()/alloc: at/past the
        // 4 GiB buffer ceiling (Buffer.alloc accepts at most 4294967296)
        // Number(st.size) rounded (2^53+1 -> 2^53, where sizeNum+1 ===
        // sizeNum) and Buffer.alloc threw a bare RangeError the catch
        // below misreported as "not readable". Refuse by name instead.
        if (entry.size >= 4294967296n) {
          return fail(`${file} is too large to check (${entry.size} bytes) — deciding nothing for it, refusing`);
        }
        const buf = Buffer.alloc(entry.sizeNum + 1);
        let total = 0;
        while (total <= entry.sizeNum) {
          const n = readSync(fd, buf, total, buf.length - total, total);
          if (n === 0) break;
          total += n;
        }
        // total === size+1 means at least one byte arrived past the walked
        // size (the loop stopped only at EOF or at the cap); refuse it
        // rather than deciding from bytes the walk never typed.
        if (total > entry.sizeNum) {
          return fail(`${file} grew since the walk — deciding nothing for it, refusing`);
        }
        if (total !== entry.sizeNum) {
          return fail(`${file} changed since the walk (not the file that was walked) — deciding nothing for it, refusing`);
        }
        // Re-verify stamps after the read: a same-size in-place edit landing
        // between the pre-read fstat and the last readSync would otherwise
        // decide torn bytes (half walked file, half edit) as the walked
        // file — the pre-read check alone leaves that window open.
        const after = fstatSync(fd, { bigint: true });
        if (!after.isFile() || after.dev !== entry.dev || after.ino !== entry.ino || after.mtimeNs !== entry.mtimeNs || after.ctimeNs !== entry.ctimeNs || after.size !== entry.size) {
          return fail(`${file} changed since the walk (not the file that was walked) — deciding nothing for it, refusing`);
        }
        return buf.subarray(0, entry.sizeNum).toString("utf8");
      } catch (err) {
        if (err instanceof Error && err.message.includes("deciding nothing")) throw err;
        return fail(`${file} is not readable — deciding nothing for it, refusing`);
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

  // Re-walk before the verdict (the lint-lines.sh shape): a target added
  // after the first walk passed unchecked while the line below printed
  // "checked" over the old list. A second walk that differs (added,
  // removed, or re-stamped entry) refuses whole — the tree changed under
  // the check, so no verdict on either list is a verdict on the tree as
  // left. The per-file read checks above still pin each listed file's
  // bytes; this closes the add/remove side they cannot see.
  files = [];
  walkedDirs = new Set<string>();
  walk(".");
  if (!sameWalk(files, firstFiles)) {
    fail(`file list changed during the check (a ${kind} file was added, removed or changed between discovery and re-discovery) — deciding nothing on either list, refusing`);
  }

  if (failures.length > 0) {
    for (const failure of failures) console.error(failure);
    fail(`${failures.length} ${kind} file(s) do not parse — fix the ${kind} (see above)`);
  }

  console.log(`${label}: ${firstFiles.length} file(s) checked, all parse: ${firstFiles.map((f) => f.path).join(", ")}`);
}
