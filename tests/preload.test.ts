import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { scratchRoot, sweepScratch } from "./scratch";

afterAll(() => sweepScratch());

// The fresh-clone preflight in scripts/preflight.ts (wired by bunfig.toml's
// [test] preload) is what stops `bun test <file>` on a clone that has not
// run `bun install` yet from failing per-test with
// "Cannot find module 'react/jsx-runtime'" piles. Pin both halves: the
// wiring (bunfig names the preload; every entry point names the same
// documented install command, not a bare `bun install` that would run
// the lifecycle scripts CI skips) and the behavior (the guard exits 1
// naming that command with no node_modules, and is silent with them).
// The guard resolves the repo root as its parent dir (scripts/..), so the
// behavior case replays it at scripts/preflight.ts in a scratch tree.
const root = join(import.meta.dir, "..");
const INSTALL = "bun install --frozen-lockfile --ignore-scripts";

// Toolchain truth is declared in four places (.tool-versions, package.json
// engines+packageManager, CI setup-bun) with no cross-check: bumping one
// drifts the others silently, and local gates refuse a Bun CI itself would
// run (or wave through one CI rejects). Pin agreement: every source names
// the one version, CI pins its runner + actions by SHA, and the local
// entry points pin the same LC_ALL/TZ/SDE triple CI exports (preflight
// sets it in-process for the fast loops the gate's export cannot reach).
test("toolchain pins agree across .tool-versions, package.json, and CI", () => {
  const toolVersions = /^[ \t]*bun\b[ \t]+(\S+)/m.exec(readFileSync(join(root, ".tool-versions"), "utf8"))?.[1];
  expect(toolVersions, ".tool-versions bun pin present").toBeDefined();
  expect(toolVersions).toMatch(/^\d+\.\d+\.\d+$/);
  expect(toolVersions).toBe(Bun.version);
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
    engines?: Record<string, string>;
    packageManager?: string;
  };
  expect(pkg.engines?.bun).toBe(toolVersions);
  expect(pkg.packageManager).toBe(`bun@${toolVersions}`);
  const ci = readFileSync(join(root, ".github", "workflows", "check.yml"), "utf8");
  expect(ci).toContain(`bun-version: ${toolVersions}`);
  expect(ci).toContain("runs-on: ubuntu-24.04");
  // Anchored: "ubuntu-latest"/"latest" appear in comments naming the drift;
  // the value lines are what must not float.
  expect(ci).not.toMatch(/^\s*runs-on:\s*ubuntu-latest/m);
  expect(ci).not.toMatch(/bun-version:\s*latest/);
  // Every action pinned by full commit SHA, not a floating major tag. A
  // workflow rename/reformat leaving zero `uses:` lines would pass the loop
  // vacuously, so the count itself decides beside the suffix check: exact
  // today (checkout, setup-bun, upload-artifact), so a dropped action
  // refuses here instead of passing on the survivors' pins alone.
  const uses = [...ci.matchAll(/uses:\s*(\S+)/g)];
  expect(uses.length, "CI workflow action count").toBe(3);
  for (const m of uses) {
    expect(m[1], `action ${m[1]}`).toMatch(/@[0-9a-f]{40}$/);
  }
  expect(ci).toContain("SOURCE_DATE_EPOCH: '0'");
  expect(ci).toContain("LC_ALL: C");
  expect(ci).toContain("TZ: UTC");
  // NODE_ENV is a build-mode variable on the same pin list: react and
  // react-query pick their dev/production build on it at import, so an
  // ambient production value gated the client tests in the shipped mode
  // while check.sh printed a hardcoded `-dev` mode suffix beside the figures. CI
  // exports test job-wide; check.sh re-exports it; preflight pins it
  // in-process for the fast loops (behavior pinned in the guard test).
  expect(ci).toContain("NODE_ENV: test");
  // One pin, five scripts + preflight: the triple must not drift apart.
  for (const s of ["scripts/check.sh", "scripts/typecheck.sh", "scripts/lint-shell.sh", "scripts/lint-lines.sh", "scripts/slice-art.sh", "scripts/pack.sh"]) {
    const text = readFileSync(join(root, s), "utf8");
    expect(text, s).toContain("LC_ALL=C TZ=UTC");
    expect(text, s).toContain("SOURCE_DATE_EPOCH");
    // Past-ceiling epochs default to 0 everywhere (embed-art/lint-tree BigInt
    // guard): dropping it exports a value int64/double parsers read apart.
    expect(text, s).toContain("9007199254740991");
    expect(text, s).toContain("sde_norm");
  }
  const preflight = readFileSync(join(root, "scripts", "preflight.ts"), "utf8");
  expect(preflight).toContain('process.env.LC_ALL = "C"');
  expect(preflight).toContain('process.env.TZ = "UTC"');
  expect(preflight).toContain('process.env.NODE_ENV = "test"');
  expect(preflight).toContain('process.env.SOURCE_DATE_EPOCH = "0"');
  expect(preflight).toContain('process.env.SOURCE_DATE_EPOCH) ||')
  expect(preflight).toContain("Number.MAX_SAFE_INTEGER");
  expect(preflight).toContain('process.env.NODE_ENV = "test"');
  // The standalone lint loops share lint-tree.ts, so its in-process pin is
  // what keeps `bun run lint:yaml` / `lint:json` on the CI triple.
  const lintTree = readFileSync(join(root, "scripts", "lint-tree.ts"), "utf8");
  expect(lintTree).toContain('process.env.LC_ALL = "C"');
  expect(lintTree).toContain('process.env.TZ = "UTC"');
  expect(lintTree).toContain('process.env.NODE_ENV = "test"');
  expect(lintTree).toContain('process.env.SOURCE_DATE_EPOCH = "0"');
  expect(lintTree).toContain('process.env.SOURCE_DATE_EPOCH))')
  const validateTimings = readFileSync(join(root, "scripts", "validate-timings.ts"), "utf8");
  expect(validateTimings).toContain('process.env.LC_ALL = "C"');
  expect(validateTimings).toContain('process.env.TZ = "UTC"');
  expect(validateTimings).toContain('process.env.SOURCE_DATE_EPOCH = "0"');
  expect(validateTimings).toContain('process.env.SOURCE_DATE_EPOCH) ||')
  expect(validateTimings).toContain("Number.MAX_SAFE_INTEGER");
  // slice-art cuts with an unpinned ImageMagick would re-cut sheets
  // differently per host; the 7.x line pin must stay named in its refusal.
  const sliceArt = readFileSync(join(root, "scripts", "slice-art.sh"), "utf8");
  expect(sliceArt).toContain('"Version: ImageMagick 7."');
  // Every entry point that prunes by $GATE_DIR must refuse the glob shapes
  // find -path cannot pin ("s*" pruned ./scripts+./server in check.sh's
  // discovery: 89 of 117 files) and name every deciding tool up front:
  // a missing grep/mktemp died mid-script as 127, a missing awk read as
  // an unreadable pin — both misnamed the cause the refusal exists for.
  const check = readFileSync(join(root, "scripts", "check.sh"), "utf8");
  expect(check).toContain("export LC_ALL=C TZ=UTC NODE_ENV=test");
  expect(check).toContain('mode_label="bun-$actual_bun-$NODE_ENV"');
  expect(check).not.toContain("mode=bun-%s-dev");
  expect(check).toContain('*"*"*|*"?"*|*"["*');
  expect(check).toContain("for tool in awk cksum find sort grep head sed tr");
  expect(readFileSync(join(root, "scripts", "lint-lines.sh"), "utf8")).toContain("for tool in find sort awk mktemp grep");
  expect(readFileSync(join(root, "scripts", "lint-shell.sh"), "utf8")).toContain("for tool in find sort grep awk mktemp");
  expect(readFileSync(join(root, "scripts", "typecheck.sh"), "utf8")).toContain("required tool 'awk' not found");
  expect(lintTree).toContain('gateDir.includes("*")');
  expect(lintTree).toContain('gateDir.includes("?")');
  expect(lintTree).toContain('gateDir.includes("[")');
  // The bun pin itself, read from .tool-versions and fail closed, in the
  // entry points that run standalone beside the gate (slice-art also
  // resolves the pin beside the script, so a cwd elsewhere still reads
  // this tree's pin): an ambient Bun must not cut sheets, bless timings
  // or lint lines/shell on a toolchain the gate already refuses.
  for (const s of ["scripts/lint-lines.sh", "scripts/lint-shell.sh"]) {
    const text = readFileSync(join(root, s), "utf8");
    // lint-lines reads the pin with sed, not awk: its tests splice a fake
    // awk at the script's close($0) hook, and a second awk program before
    // it would take the BEGIN lane and never pause (the GATE lane).
    expect(text, s).toContain(s === "scripts/lint-lines.sh" ? "sed -n 's/^[[:space:]]*bun[[:space:]]" : 'awk \'$1 == "bun" { print $2; exit }\' .tool-versions');
    expect(text, s).toContain("refusing to lint on the ambient toolchain");
  }
  expect(sliceArt).toContain('awk \'$1 == "bun" { print $2; exit }\' "$script_dir/../.tool-versions"');
  expect(sliceArt).toContain("refusing on the ambient toolchain");
  expect(validateTimings).toContain('readFileSync(".tool-versions", "utf8")');
  expect(validateTimings).toContain("Bun.version !== expectedBun");
  expect(validateTimings).toContain("refusing on the ambient toolchain");
  // One pin reading everywhere: preflight's /^\\s*bun\\b/ shape (the awk
  // `$1 == "bun"` shape) in every TS reader, never the line-anchored `$`
  // form that refused indented/commented pin files the gate accepted.
  const pinShape = "/^[ \\t]*bun\\b[ \\t]+(\\S+)/m";
  for (const [label, text] of [
    ["scripts/preflight.ts", preflight],
    ["scripts/lint-tree.ts", lintTree],
    ["scripts/validate-timings.ts", validateTimings],
    ["scripts/embed-art.ts", readFileSync(join(root, "scripts", "embed-art.ts"), "utf8")],
    ["scripts/help.ts", readFileSync(join(root, "scripts", "help.ts"), "utf8")],
  ] as const) {
    expect(text, label).toContain(pinShape);
    expect(text, label).not.toContain("[ \\t]*$/m");
  }
  // help is a checked-in entry point now (not package.json's inline
  // `bun -e`): it carries the same locale/TZ/SDE + pin guards, and the
  // package script just runs it.
  const helpText = readFileSync(join(root, "scripts", "help.ts"), "utf8");
  expect(helpText).toContain('process.env.LC_ALL = "C"');
  expect(helpText).toContain('process.env.TZ = "UTC"');
  expect(helpText).toContain('process.env.SOURCE_DATE_EPOCH = "0"');
  expect(helpText).toContain("Number.MAX_SAFE_INTEGER");
  expect(helpText).toContain("refusing on the ambient toolchain");
  const helpPkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { scripts: Record<string, string> };
  expect(helpPkg.scripts["help"]).toBe("bun scripts/help.ts");
});

test("the fresh-clone preflight names the documented install command", () => {
  expect(existsSync(join(root, "bunfig.toml"))).toBe(true);
  const bunfig = readFileSync(join(root, "bunfig.toml"), "utf8");
  expect(bunfig).toContain("[test]");
  expect(bunfig).toContain('"./scripts/preflight.ts"');
  expect(bunfig).not.toContain("tests/preload");
  // A bare `bun install` must honor the lockfile like CI's --frozen-lockfile.
  expect(bunfig).toContain("frozenLockfile = true");
  // A bare install must also skip lifecycle scripts like CI's
  // --ignore-scripts: without it the ambient command runs dependency/root
  // postinstalls CI never runs (verified: this key alone suppresses one).
  expect(bunfig).toContain("ignoreScripts = true");
  for (const script of ["scripts/preflight.ts", "scripts/check.sh", "scripts/typecheck.sh"]) {
    expect(readFileSync(join(root, script), "utf8"), script).toContain(INSTALL);
  }
});

test("lint:shell is the fail-closed local form of CI's shellcheck step", async () => {
  const { chmodSync } = await import("node:fs");
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { scripts: Record<string, string> };
  expect(pkg.scripts["lint:shell"]).toBe("bash scripts/lint-shell.sh");
  const dir = scratchRoot("lint-shell-");
  try {
    mkdirSync(join(dir, "scripts"), { recursive: true });
    mkdirSync(join(dir, "tests"), { recursive: true });
    writeFileSync(join(dir, "package.json"), "{}\n");
    writeFileSync(join(dir, ".tool-versions"), `bun ${Bun.version}\n`);
    writeFileSync(join(dir, "scripts", "lint-shell.sh"), readFileSync(join(root, "scripts", "lint-shell.sh"), "utf8"));
    writeFileSync(join(dir, "scripts", "ok.sh"), "#!/bin/sh\necho ok\n");
    writeFileSync(join(dir, "scripts", "envflag.sh"), "#!/usr/bin/env -S bash -e\ntrue\n");
    writeFileSync(join(dir, "scripts", "envtab.sh"), "#!/usr/bin/env\tbash\ntrue\n");
    // A non-shell script whose later lines end in sh-like text must not be
    // swept in by a substring shebang match (token match, not fixed strings:
    // env -S/tab variants above must be found, python/bashful must not).
    writeFileSync(join(dir, "notes.txt"), "#!/usr/bin/env python\n# trailing sh\n");
    writeFileSync(join(dir, "scripts", "bashful.sh"), "#!/usr/bin/env bashful\ntrue\n");
    const bin = join(dir, "bin");
    mkdirSync(bin, { recursive: true });
    const run = async (pathEnv: string) => {
      const proc = Bun.spawn(["bash", "scripts/lint-shell.sh"], {
        cwd: dir,
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, PATH: pathEnv },
      });
      const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
      return { code, out, err };
    };
    // Absent shellcheck: refuse naming the CI pin — never a silent local pass
    // that turns red only after push (the gate's loud SKIP is not this).
    const bareBin = join(dir, "bare-bin");
    mkdirSync(bareBin, { recursive: true });
    // Every deciding tool scripts/lint-shell.sh names up front (find sort grep awk mktemp stat sleep)
    // plus bash/bun itself: omitting one (awk/mktemp/stat/sleep) refuses on that tool before the
    // shellcheck check this case exists to pin. (sleep was already named by the script's
    // tool loop but omitted here; bun is named by the pin check after it.)
    writeFileSync(join(dir, ".tool-versions"), `bun ${Bun.version}\n`);
    for (const tool of ["find", "sort", "grep", "awk", "mktemp", "stat", "sleep", "bash", "bun"]) {
      const src = Bun.which(tool);
      expect(src, tool).toBeTruthy();
      symlinkSync(src!, join(bareBin, tool));
    }
    const missing = await run(bareBin);
    expect(missing.code).toBe(1);
    expect(missing.err).toContain("shellcheck 0.10.0-2");
    // Present: every shell script in the tree is checked, the lint script
    // itself included, and the count names them all.
    // The fake lives outside the scratch tree proper (its parent .scratch
    // is pruned by discovery), so it is not itself swept in as a script.
    const fakeBin = join(dir, "..", `lint-shell-fake-bin-${process.pid}`);
    mkdirSync(fakeBin, { recursive: true });
    const fake = join(fakeBin, "shellcheck");
    // The version pin reads `--version` (second line `version: X.Y.Z`, like
    // real shellcheck): a 0.10.x line passes, a 0.11 line refuses naming CI's.
    writeFileSync(fake, "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then printf 'ShellCheck - shell script analysis tool\\nversion: 0.10.0\\n'; exit 0; fi\necho checked:$@\n");
    chmodSync(fake, 0o755);
    const ok = await run(`${fakeBin}:${process.env.PATH ?? ""}`);
    expect(ok.code).toBe(0);
    // Sorted discovery order; `checked:` is followed by the severity pin
    // (--severity=style, the floor both shell lanes pass explicitly) and
    // then every script found.
    expect(ok.out).toContain("checked:--severity=style scripts/envflag.sh scripts/envtab.sh scripts/lint-shell.sh scripts/ok.sh");
    expect(ok.out).toContain("4 scripts checked");
    expect(ok.out).not.toContain("bashful.sh");
    // Wrong checker version: 0.11.x has a different rule set than CI's
    // pinned 0.10.0-2, so refuse naming both instead of linting on it.
    writeFileSync(fake, "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then printf 'ShellCheck - shell script analysis tool\\nversion: 0.11.0\\n'; exit 0; fi\necho checked:$@\n");
    chmodSync(fake, 0o755);
    const wrongVersion = await run(`${fakeBin}:${process.env.PATH ?? ""}`);
    expect(wrongVersion.code).toBe(1);
    expect(wrongVersion.err).toContain("0.11.0");
    expect(wrongVersion.err).toContain("0.10.0-2");
    // Wrong cwd refuses instead of deciding on a foreign tree.
    const foreign = join(dir, "foreign");
    mkdirSync(foreign, { recursive: true });
    const wrongCwd = await Bun.spawn(["bash", join(dir, "scripts", "lint-shell.sh")], {
      cwd: foreign,
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH ?? ""}` },
    });
    const [wrongCode, , wrongErr] = await Promise.all([
      wrongCwd.exited,
      new Response(wrongCwd.stdout).text(),
      new Response(wrongCwd.stderr).text(),
    ]);
    expect(wrongCode).toBe(1);
    expect(wrongErr).toContain("must run from the repository root");
    rmSync(fakeBin, { recursive: true, force: true });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("lint:lines caps line length at 400 bytes and the gate runs it blocking", async () => {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { scripts: Record<string, string> };
  expect(pkg.scripts["lint:lines"]).toBe("bash scripts/lint-lines.sh");
  const gate = readFileSync(join(root, "scripts/check.sh"), "utf8");
  expect(gate).toContain("bash scripts/lint-lines.sh");
  expect(gate).toContain("lint:lines: FAILED");
  const dir = scratchRoot("lint-lines-");
  try {
    mkdirSync(join(dir, "scripts"), { recursive: true });
    mkdirSync(join(dir, "tests"), { recursive: true });
    mkdirSync(join(dir, "server"), { recursive: true });
    writeFileSync(join(dir, "package.json"), "{}\n");
    writeFileSync(join(dir, ".tool-versions"), `bun ${Bun.version}\n`);
    writeFileSync(join(dir, "scripts", "lint-lines.sh"), readFileSync(join(root, "scripts", "lint-lines.sh"), "utf8"));
    const run = async () => {
      const proc = Bun.spawn(["bash", "scripts/lint-lines.sh"], { cwd: dir, stdout: "pipe", stderr: "pipe" });
      const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
      return { code, out, err };
    };
    // Exactly at the cap passes; one byte over refuses by file:line.
    writeFileSync(join(dir, "exact.ts"), `${"y".repeat(400)}\n`);
    const clean = await run();
    expect(clean.code).toBe(0);
    expect(clean.out).toContain("no line over 400 bytes");
    writeFileSync(join(dir, "long.ts"), `${"x".repeat(401)}\nshort\n`);
    const over = await run();
    expect(over.code).toBe(1);
    expect(over.err).toContain("long.ts:1: 401 bytes (cap 400)");
    // Secondary config languages ride the same cap: an over-long CI YAML
    // or bunfig line refuses the same way, not past the gate unchecked.
    rmSync(join(dir, "long.ts"));
    writeFileSync(join(dir, "long.yml"), `${"x".repeat(401)}\n`);
    const overYaml = await run();
    expect(overYaml.code).toBe(1);
    expect(overYaml.err).toContain("long.yml:1: 401 bytes (cap 400)");
    rmSync(join(dir, "long.yml"));
    writeFileSync(join(dir, "long.toml"), `${"x".repeat(401)}\n`);
    const overToml = await run();
    expect(overToml.code).toBe(1);
    expect(overToml.err).toContain("long.toml:1: 401 bytes (cap 400)");
    rmSync(join(dir, "long.toml"));
    // The generated art file is regenerated by the gate, so its lines are
    // the generator's: an over-cap line there decides nothing.
    writeFileSync(join(dir, "server", "art.ts"), `${"z".repeat(401)}\n`);
    const generated = await run();
    expect(generated.code).toBe(0);
    // Wrong cwd refuses instead of deciding on a foreign tree.
    const foreign = join(dir, "foreign");
    mkdirSync(foreign, { recursive: true });
    const wrongCwd = await Bun.spawn(["bash", join(dir, "scripts", "lint-lines.sh")], { cwd: foreign, stdout: "pipe", stderr: "pipe" });
    const [wrongCode, , wrongErr] = await Promise.all([
      wrongCwd.exited,
      new Response(wrongCwd.stdout).text(),
      new Response(wrongCwd.stderr).text(),
    ]);
    expect(wrongCode).toBe(1);
    expect(wrongErr).toContain("must run from the repository root");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("lint:yaml refuses unparseable YAML and the gate runs it blocking", async () => {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { scripts: Record<string, string> };
  expect(pkg.scripts["lint:yaml"]).toBe("bun scripts/lint-yaml.ts");
  const gate = readFileSync(join(root, "scripts/check.sh"), "utf8");
  expect(gate).toContain("bun scripts/lint-yaml.ts");
  expect(gate).toContain("lint:yaml: FAILED");
  const dir = scratchRoot("lint-yaml-");
  try {
    mkdirSync(join(dir, "scripts"), { recursive: true });
    mkdirSync(join(dir, "tests"), { recursive: true });
    mkdirSync(join(dir, ".github", "workflows"), { recursive: true });
    writeFileSync(join(dir, "package.json"), "{}\n");
    writeFileSync(join(dir, ".tool-versions"), `bun ${Bun.version}\n`);
    // lint-tree pin-checks Bun against .tool-versions like the gate does:
    // replay the running Bun's version as the pin, then plant a wrong one.
    writeFileSync(join(dir, ".tool-versions"), `bun ${Bun.version}\n`);
    writeFileSync(join(dir, "scripts", "lint-yaml.ts"), readFileSync(join(root, "scripts", "lint-yaml.ts"), "utf8"));
    writeFileSync(join(dir, "scripts", "lint-tree.ts"), readFileSync(join(root, "scripts", "lint-tree.ts"), "utf8"));
    const run = async () => {
      const proc = Bun.spawn(["bun", "scripts/lint-yaml.ts"], { cwd: dir, stdout: "pipe", stderr: "pipe" });
      const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
      return { code, out, err };
    };
    // No YAML anywhere decides nothing: the real tree's CI workflow is one.
    const none = await run();
    expect(none.code).toBe(1);
    expect(none.err).toContain("no YAML files found");
    // Valid YAML passes by name; unparseable syntax and an empty document
    // refuse by name.
    writeFileSync(join(dir, ".github", "workflows", "check.yml"), "name: check\non: [push]\n");
    const clean = await run();
    expect(clean.code).toBe(0);
    expect(clean.out).toContain("all parse");
    writeFileSync(join(dir, "bad.yml"), "a: [1,\n  b: }\n");
    writeFileSync(join(dir, "empty.yml"), "# only a comment\n");
    writeFileSync(join(dir, "dup.yml"), "a: 1\na: 2\n");
    writeFileSync(join(dir, "flowdup.yml"), "a: {b: 1, b: 2}\n");
    const broken = await run();
    expect(broken.code).toBe(1);
    expect(broken.err).toContain("bad.yml:");
    expect(broken.err).toContain("empty.yml: empty YAML document");
    expect(broken.err).toContain('dup.yml: duplicate mapping key "a"');
    expect(broken.err).toContain('flowdup.yml: duplicate mapping key "b"');
    // Wrong Bun than the .tool-versions pin: refuse naming both versions
    // instead of gating merges on an ambient toolchain (the gate's case).
    writeFileSync(join(dir, ".tool-versions"), "bun 9.9.9\n");
    const wrongBun = await run();
    expect(wrongBun.code).toBe(1);
    expect(wrongBun.err).toContain("9.9.9");
    expect(wrongBun.err).toContain(Bun.version);
    writeFileSync(join(dir, ".tool-versions"), `bun ${Bun.version}\n`);
    // Unreadable pin: fail closed naming .tool-versions, never lint pin-less.
    rmSync(join(dir, ".tool-versions"));
    const noPin = await run();
    expect(noPin.code).toBe(1);
    expect(noPin.err).toContain(".tool-versions");
    writeFileSync(join(dir, ".tool-versions"), `bun ${Bun.version}\n`);
    // Wrong cwd refuses instead of deciding on a foreign tree.
    const foreign = join(dir, "foreign");
    mkdirSync(foreign, { recursive: true });
    const wrongCwd = await Bun.spawn(["bun", join(dir, "scripts", "lint-yaml.ts")], { cwd: foreign, stdout: "pipe", stderr: "pipe" });
    const [wrongCode, , wrongErr] = await Promise.all([
      wrongCwd.exited,
      new Response(wrongCwd.stdout).text(),
      new Response(wrongCwd.stderr).text(),
    ]);
    expect(wrongCode).toBe(1);
    expect(wrongErr).toContain("must run from the repository root");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("lint:json refuses unparseable JSON and the gate runs it blocking", async () => {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { scripts: Record<string, string> };
  expect(pkg.scripts["lint:json"]).toBe("bun scripts/lint-json.ts");
  const gate = readFileSync(join(root, "scripts/check.sh"), "utf8");
  expect(gate).toContain("bun scripts/lint-json.ts");
  expect(gate).toContain("lint:json: FAILED");
  const dir = scratchRoot("lint-json-");
  try {
    mkdirSync(join(dir, "scripts"), { recursive: true });
    mkdirSync(join(dir, "tests"), { recursive: true });
    writeFileSync(join(dir, "package.json"), "{}\n");
    writeFileSync(join(dir, ".tool-versions"), `bun ${Bun.version}\n`);
    // lint-tree pin-checks Bun against .tool-versions like the gate does:
    // replay the running Bun's version as the pin, then plant a wrong one.
    writeFileSync(join(dir, ".tool-versions"), `bun ${Bun.version}\n`);
    writeFileSync(join(dir, "scripts", "lint-json.ts"), readFileSync(join(root, "scripts", "lint-json.ts"), "utf8"));
    writeFileSync(join(dir, "scripts", "lint-tree.ts"), readFileSync(join(root, "scripts", "lint-tree.ts"), "utf8"));
    const run = async () => {
      const proc = Bun.spawn(["bun", "scripts/lint-json.ts"], { cwd: dir, stdout: "pipe", stderr: "pipe" });
      const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
      return { code, out, err };
    };
    // No JSON anywhere decides nothing: the scratch package.json above is
    // itself JSON (and the root sentinel), so remove it for this case and
    // restore it before the parse cases, which need the sentinel present.
    rmSync(join(dir, "package.json"));
    const none = await run();
    // The root sentinel is gone with package.json, so this refuses there,
    // before discovery: name that refusal instead of a JSON count.
    expect(none.code).toBe(1);
    expect(none.err).toContain("must run from the repository root");
    writeFileSync(join(dir, "package.json"), "{}\n");
    writeFileSync(join(dir, ".tool-versions"), `bun ${Bun.version}\n`);
    writeFileSync(join(dir, "paseo-plugin.json"), '{"id": "x"}\n');
    const clean = await run();
    expect(clean.code).toBe(0);
    expect(clean.out).toContain("all parse");
    // The pass line names every unit it decided: exactly the two JSON
    // files present (package.json sentinel + paseo-plugin.json), each
    // listed — a truncated or short count that still said "all parse"
    // passed a case that never reached the work unseen.
    expect(clean.out).toContain("2 file(s) checked, all parse: package.json, paseo-plugin.json");
    writeFileSync(join(dir, "bad.json"), "{ invalid\n");
    writeFileSync(join(dir, "empty.json"), "");
    writeFileSync(join(dir, "dup.json"), '{"a": 1, "a": 2}\n');
    // An escaped spelling of the same key duplicates too (JSON.parse
    // last-wins it), while the same key in sibling objects is no duplicate.
    writeFileSync(join(dir, "dupesc.json"), '{"a": 1, "\\u0061": 2}\n');
    writeFileSync(join(dir, "siblings.json"), '[{"a": 1}, {"a": 2}]\n');
    const broken = await run();
    expect(broken.code).toBe(1);
    expect(broken.err).toContain("bad.json:");
    expect(broken.err).toContain("empty.json:");
    expect(broken.err).toContain('dup.json: duplicate object key "a"');
    expect(broken.err).toContain('dupesc.json: duplicate object key "a"');
    expect(broken.err).not.toContain("siblings.json:");
    // Wrong Bun than the .tool-versions pin: refuse naming both versions
    // instead of gating merges on an ambient toolchain (the gate's case).
    writeFileSync(join(dir, ".tool-versions"), "bun 9.9.9\n");
    const wrongBun = await run();
    expect(wrongBun.code).toBe(1);
    expect(wrongBun.err).toContain("9.9.9");
    expect(wrongBun.err).toContain(Bun.version);
    writeFileSync(join(dir, ".tool-versions"), `bun ${Bun.version}\n`);
    // Unreadable pin: fail closed naming .tool-versions, never lint pin-less.
    rmSync(join(dir, ".tool-versions"));
    const noPin = await run();
    expect(noPin.code).toBe(1);
    expect(noPin.err).toContain(".tool-versions");
    writeFileSync(join(dir, ".tool-versions"), `bun ${Bun.version}\n`);
    // Wrong cwd refuses instead of deciding on a foreign tree.
    const foreign = join(dir, "foreign");
    mkdirSync(foreign, { recursive: true });
    const wrongCwd = await Bun.spawn(["bun", join(dir, "scripts", "lint-json.ts")], { cwd: foreign, stdout: "pipe", stderr: "pipe" });
    const [wrongCode, , wrongErr] = await Promise.all([
      wrongCwd.exited,
      new Response(wrongCwd.stdout).text(),
      new Response(wrongCwd.stderr).text(),
    ]);
    expect(wrongCode).toBe(1);
    expect(wrongErr).toContain("must run from the repository root");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the preload guard exits 1 naming the install command, and is silent once installed", async () => {
  const dir = scratchRoot("preload-guard-");
  try {
    const scriptsDir = join(dir, "scripts");
    mkdirSync(scriptsDir, { recursive: true });
    // The guard resolves the repo root as its parent dir, so replay it at
    // the same relative spot in a scratch tree with no node_modules.
    const guardPath = join(scriptsDir, "preflight.ts");
    const { writeFileSync } = await import("node:fs");
    writeFileSync(guardPath, readFileSync(join(root, "scripts", "preflight.ts"), "utf8"));
    // The guard also refuses a Bun other than the .tool-versions pin (as the
    // gate does), so the scratch tree needs the pin the real tree carries:
    // replay the running Bun's version as the pin, then plant a wrong one.
    writeFileSync(join(dir, ".tool-versions"), `bun ${Bun.version}\n`);
    const run = async () => {
      const proc = Bun.spawn(["bun", guardPath], { stdout: "pipe", stderr: "pipe" });
      const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
      return { code, stderr };
    };
    const missing = await run();
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain(INSTALL);
    // Partial install (tsc sentinel only): the react sentinel still refuses
    // naming the same command — the former second preload's case, now the
    // one guard's second check.
    mkdirSync(join(dir, "node_modules", ".bin"), { recursive: true });
    writeFileSync(join(dir, "node_modules", ".bin", "tsc"), "#!/bin/sh\n");
    const partial = await run();
    expect(partial.code).toBe(1);
    expect(partial.stderr).toContain(INSTALL);
    mkdirSync(join(dir, "node_modules", "react"), { recursive: true });
    writeFileSync(join(dir, "node_modules", "react", "package.json"), "{}\n");
    const installed = await run();
    expect(installed.code).toBe(0);
    expect(installed.stderr).toBe("");
    // Ambient TZ is pinned in-process for the fast loops, like the gate's
    // export: a TZ-sensitive formatter must render the UTC hour even when
    // the parent env says Pacific/Kiritimati (UTC+14: 12 PM vs UTC 10 PM).
    const probePath = join(dir, "scripts", "tz-probe.ts");
    // Import the guard first, the way bunfig's [test] preload loads it, so
    // its env pin is in effect before the formatter runs.
    writeFileSync(probePath, `import "./preflight.ts";\nconsole.log(new Intl.DateTimeFormat(undefined, { hour: "numeric" }).format(new Date(1700000000000)));\n`);
    const probe = async (tz: string) => {
      const child = Bun.spawn(["bun", probePath], { stdout: "pipe", stderr: "pipe", env: { ...process.env, TZ: tz, LC_ALL: "en_US.UTF-8", SOURCE_DATE_EPOCH: "9" } });
      const [code, out] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
      return { code, out: out.trim() };
    };
    expect((await probe("Pacific/Kiritimati")).out).toBe("10 PM");
    expect((await probe("America/New_York")).out).toBe("10 PM");
    // Ambient NODE_ENV is pinned the same way: a production value would
    // load react's production build (dev-only `act` disappears — proved on
    // the pinned Bun) for the fast loops and the gate alike, while
    // check.sh prints a hardcoded `-dev` mode suffix beside the timing figures.
    // Import the guard first (the preload order), then react in a fresh
    // require (the static import may be hoisted), under an ambient
    // production env: the pin must land before react reads it, or this
    // probe prints the production shape (`act=undefined`).
    const modeProbePath = join(dir, "scripts", "mode-probe.ts");
    writeFileSync(
      modeProbePath,
      `import "./preflight.ts";\nimport { createRequire } from "node:module";\nconst req = createRequire(import.meta.url);\nconst fresh = req("react") as Record<string, unknown>;\nconsole.log(String(process.env.NODE_ENV) + " act=" + typeof fresh["act"]);\n`,
    );
    for (const ambient of ["production", "development"]) {
      const child = Bun.spawn(["bun", modeProbePath], {
        cwd: dir,
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, NODE_ENV: ambient },
      });
      const [code, outLine] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
      expect(code, ambient).toBe(0);
      expect(outLine.trim(), ambient).toBe("test act=function");
    }
    // Wrong Bun than the pin: refuse naming both versions (the case check.sh
    // already refused while the fast test loop silently passed on it).
    writeFileSync(join(dir, ".tool-versions"), "bun 9.9.9\n");
    const wrongBun = await run();
    expect(wrongBun.code).toBe(1);
    expect(wrongBun.stderr).toContain("9.9.9");
    expect(wrongBun.stderr).toContain(Bun.version);
    // Unreadable pin: fail closed naming .tool-versions, never test pin-less.
    rmSync(join(dir, ".tool-versions"));
    const noPin = await run();
    expect(noPin.code).toBe(1);
    expect(noPin.stderr).toContain(".tool-versions");
    rmSync(join(dir, "node_modules"), { recursive: true, force: true });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// `bun run help` advertised a `slice-art` row for a script that did not
// exist (`error: Script not found "slice-art"`): register the real entry
// point and pin the no-args refusal, so the advertised command runs.
test("slice-art is a registered script behind the help row that names it", async () => {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { scripts: Record<string, string> };
  expect(pkg.scripts["slice-art"]).toBe("bash scripts/slice-art.sh");
  // help is scripts/help.ts now (not package.json's inline bun -e): the
  // advertised slice-art row lives in the checked-in script it runs.
  expect(pkg.scripts["help"]).toBe("bun scripts/help.ts");
  expect(readFileSync(join(root, "scripts", "help.ts"), "utf8")).toContain("slice-art");
  const proc = Bun.spawn(["bun", "run", "slice-art"], { cwd: root, stdout: "pipe", stderr: "pipe" });
  const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
  expect(code).toBe(2);
  expect(stderr).toContain("Usage:");
  // Explicit help is a read of the invocation, not a usage error: stdout, 0.
  const help = Bun.spawn(["bash", "scripts/slice-art.sh", "--help"], { cwd: root, stdout: "pipe", stderr: "pipe" });
  const [helpCode, helpOut, helpErr] = await Promise.all([
    help.exited,
    new Response(help.stdout).text(),
    new Response(help.stderr).text(),
  ]);
  expect(helpCode).toBe(0);
  expect(helpOut).toContain("Usage:");
  expect(helpErr).toBe("");
});

// slice-art frame-count cap (scripts/slice-art.sh): rows and cols are both
// capped at 9 digits, but their product drives per-frame loops and the
// framefiles array, so 999999999x999999999 frames passed every per-dimension
// check and then spun ~1e18 iterations building the list. The cap refuses
// products past 1e6 frames up front (exit 2), while a product at the cap
// still passes that gate (here: next refusal is the missing input).
test("slice-art refuses an oversized frame count instead of spinning per-frame loops", async () => {
  const { chmodSync } = await import("node:fs");
  const dir = scratchRoot("slice-art-cap-");
  try {
    const script = join(dir, "slice-art.sh");
    writeFileSync(script, readFileSync(join(root, "scripts", "slice-art.sh"), "utf8"));
    writeFileSync(join(dir, "..", ".tool-versions"), `bun ${Bun.version}\n`);
    const bin = join(dir, "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "magick"), "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo \"Version: ImageMagick 7.1.1-47 Q16 x86_64\"; exit 0; fi\nexit 0\n");
    chmodSync(join(bin, "magick"), 0o755);
    const run = async (rows: string, cols: string) => {
      const proc = Bun.spawn(["bash", script, join(dir, "in.png"), join(dir, "out.png"), rows, cols, "10"], {
        cwd: dir,
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` },
      });
      const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
      return { code, stderr };
    };
    for (const [rows, cols] of [["999999999", "999999999"], ["1001", "1000"]] as const) {
      const refused = await run(rows, cols);
      expect(refused.code, `${rows}x${cols}`).toBe(2);
      expect(refused.stderr, `${rows}x${cols}`).toContain("at most 1000000 frames");
    }
    const atCap = await run("1000", "1000");
    expect(atCap.code).toBe(2);
    expect(atCap.stderr).toContain("input not found");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Batched slice-art (scripts/slice-art.sh): the one-process crop tiles in
// row-major order and the one-process extent/append assembly must publish
// exactly the frames the per-frame loop wrote, in that order, every frame
// once. A fake magick writes distinguishable bytes per tile index and
// concatenates its input frame files in argument order, so the published
// sheet must be f_0..f_{n-1} byte-for-byte; dropping, duplicating or
// reordering a tile breaks those bytes. The destination is pre-filled with
// noise, so an unwritten publish cannot read as success.
test("slice-art batched crop+assembly publish every frame once in row-major order", async () => {
  const { chmodSync } = await import("node:fs");
  const dir = scratchRoot("slice-art-order-");
  try {
    const script = join(dir, "slice-art.sh");
    writeFileSync(script, readFileSync(join(root, "scripts", "slice-art.sh"), "utf8"));
    writeFileSync(join(dir, "..", ".tool-versions"), `bun ${Bun.version}\n`);
    const bin = join(dir, "bin");
    mkdirSync(bin, { recursive: true });
    const fake = [
      "#!/usr/bin/env bash",
      'if [[ "$1" == "--version" || "$1" == "-version" ]]; then echo "Version: ImageMagick 7.1.1-47 Q16 x86_64"; exit 0; fi',
      'if [[ "$1" == "identify" ]]; then shift; if [[ "$1" == "-format" ]]; then shift 2; fi;',
      '  for f in "$@"; do case "$f" in *slice-out*) echo "126 96";; *in.png) echo "144 96";; *) echo "20 24";; esac; done; exit 0; fi',
      'out=""; inputs=""; for a in "$@"; do case "$a" in *"%d"*) out="$a";; *f_*.png) inputs="$inputs $a";; esac; done;',
      'if [[ -n "$out" ]]; then for i in 0 1 2 3 4 5; do printf "FRAME%d" "$i" > "${out/[%]d/$i}"; done; exit 0; fi',
      'sheet=""; for a in "$@"; do case "$a" in *sheet.png) sheet="$a";; esac; done;',
      'if [[ -n "$sheet" ]]; then : > "$sheet"; for f in $inputs; do cat -- "$f" >> "$sheet"; done; printf "END" >> "$sheet"; exit 0; fi',
      "exit 0",
      "",
    ].join("\n");
    writeFileSync(join(bin, "magick"), fake);
    chmodSync(join(bin, "magick"), 0o755);
    const input = join(dir, "in.png");
    const outPath = join(dir, "out.png");
    writeFileSync(input, "PNG");
    writeFileSync(outPath, "NOISE-NOISE-NOISE");
    const proc = Bun.spawn(["bash", script, input, outPath, "2", "3", "48"], {
      cwd: dir,
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` },
    });
    const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
    expect(code, stderr).toBe(0);
    expect(readFileSync(outPath, "utf8")).toBe("FRAME0FRAME1FRAME2FRAME3FRAME4FRAME5END");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// slice-art int64 sheet-size cap (scripts/slice-art.sh): fw approaches 1e18 for the widest
// legal 9-digit box scaled to the tallest legal height, so cols*fw in the publish verify
// passed 2^63-1 and wrapped silently in bash int64 arithmetic -- the refusal then compared
// the output width against the wrapped lie and printed it as the expected size. The gate
// refuses (exit 2, division form, no product computed) before any assembly.
test("slice-art refuses a sheet size past the exactly-representable int64 range instead of wrapping the verify product", async () => {
  const { chmodSync } = await import("node:fs");
  const dir = scratchRoot("slice-art-cap-");
  try {
    const script = join(dir, "slice-art.sh");
    writeFileSync(script, readFileSync(join(root, "scripts", "slice-art.sh"), "utf8"));
    writeFileSync(join(dir, "..", ".tool-versions"), `bun ${Bun.version}\n`);
    const iname = "in" + ".png";
    writeFileSync(join(dir, iname), "PNG");
    const bin = join(dir, "bin");
    mkdirSync(bin, { recursive: true });
    // Fake magick: the input sheet identifies as 1000x1 (rows=1, cols=1000 split cleanly),
    // every cropped frame 999999999x1, so bw=999999999, bh=1, and height 999999999 scales
    // fw to about 1e18; cols*fw (about 1e21) wraps int64.
    const fake = [
      "#!/usr/bin/env bash",
      'if [[ "$1" == "--version" || "$1" == "-version" ]]; then echo "Version: ImageMagick 7.1.1-47 Q16 x86_64"; exit 0; fi',
      'if [[ "$1" == "identify" ]]; then shift; if [[ "$1" == "-format" ]]; then shift 2; fi;',
      '  case "$1" in *slice-out*) echo "1 999999999";; *in.png*) echo "1000 1";; *) for f in "$@"; do echo "999999999 1"; done;; esac; exit 0; fi',
      'out=""; for a in "$@"; do case "$a" in *png) out="$a";; esac; done;',
      'if [[ "$out" == *"%d"* ]]; then for i in $(seq 0 999); do printf PNG > "${out/[%]d/$i}"; done; else printf PNG > "$out"; fi; exit 0',
      "",
    ].join("\n");
    writeFileSync(join(bin, "magick"), fake);
    chmodSync(join(bin, "magick"), 0o755);
    const proc = Bun.spawn(["bash", script, join(dir, iname), join(dir, "out.png"), "1", "1000", "999999999"], {
      cwd: dir,
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` },
    });
    const [code, stderr, stdout] = await Promise.all([
      proc.exited,
      new Response(proc.stderr).text(),
      new Response(proc.stdout).text(),
    ]);
    expect(code).toBe(2);
    expect(stderr).toContain("exactly-representable sheet size");
    expect(stdout, "nothing published on refusal").toBe("");
    expect(existsSync(join(dir, "out.png"))).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Fresh-clone contract (CONTRIBUTING/help): the test loops and typecheck
// refuse naming the install command before `bun install`, while
// lint:lines, lint:yaml, lint:json and regen:art need no node_modules and
// run guard-free. Pin the script wiring that makes the contract true:
// test/test:one/test:watch all reach the [test] preload in bunfig.toml,
// and the guard-free four must not gain a node_modules sentinel (else
// their advertised fresh-clone run breaks).
test("fresh-clone guards cover every test loop and spare the guard-free scripts", () => {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { scripts: Record<string, string> };
  expect(pkg.scripts["test"]).toBe("bun test --parallel --isolate");
  expect(pkg.scripts["test:one"]).toBe("bun test");
  expect(pkg.scripts["test:watch"]).toBe("bun test --watch");
  const bunfig = readFileSync(join(root, "bunfig.toml"), "utf8");
  expect(bunfig).toContain('"./scripts/preflight.ts"');
  for (const s of ["scripts/lint-lines.sh", "scripts/lint-yaml.ts", "scripts/lint-json.ts", "scripts/embed-art.ts"] as const) {
    expect(readFileSync(join(root, s), "utf8"), s).not.toContain("node_modules/.bin/tsc");
  }
  // The fresh-clone contract is printed by scripts/help.ts (help's
  // checked-in entry point), not spelled in package.json any more.
  expect(pkg.scripts["help"]).toBe("bun scripts/help.ts");
  const helpText = readFileSync(join(root, "scripts", "help.ts"), "utf8");
  expect(helpText).toContain("Fresh clone before bun install");
  expect(helpText).toContain("need no node_modules");
});

// Planted-fault proof for the gate's wall-clock fallback (scripts/check.sh
// secs()/now_s()): a missing/garbage stamp must print
// "unknown", never a confident "0.00s" a reader trusts as
// measured, and a clock that refuses both EPOCHREALTIME and `date +%s.%N`
// must name that it decides nothing on stderr instead of minting a bogus
// stamp. The verdict block is not extracted here: secs()/now_s() are pure
// functions of their arguments/env, so sourcing them in isolation runs the
// real code the gate prints from.
test("gate wall figures refuse garbage stamps and a refused clock instead of printing 0.00s", async () => {
  const dir = scratchRoot("gate-clock-");
  try {
    const gate = readFileSync(join(root, "scripts", "check.sh"), "utf8");
    const start = gate.indexOf("secs() {");
    const end = gate.indexOf("gate_start=$(now_s)");
    expect(start, "secs() block start").toBeGreaterThanOrEqual(0);
    expect(end, "now_s() block end").toBeGreaterThan(start);
    const helpers = gate.slice(start, end);
    writeFileSync(join(dir, "helpers.sh"), helpers);
    const run = async (body: string) => {
      const proc = Bun.spawn(["bash", "-c", body], { cwd: dir, stdout: "pipe", stderr: "pipe" });
      const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
      return { code, out: out.trim(), err };
    };
    const src = `. "${join(dir, "helpers.sh")}"`;
    // Garbage/missing/backwards stamps decide nothing, by the labelled word.
    for (const args of [`"" "1.5"`, `"1.0" ""`, `"garbage" "1.5"`, `"2.0" "1.0"`]) {
      const r = await run(`${src}; secs ${args}`);
      expect(r.code, args).toBe(0);
      expect(r.out, args).toBe("unknown");
    }
    // A real gap still prints its measured figure (the block is not vacuous).
    const gap = await run(`${src}; secs 100.0 101.5`);
    expect(gap.out).toBe("1.50");
    // Refused clock: EPOCHREALTIME unset and `date +%s.%N` failing must
    // name the refusal on stderr and mint NO stamp: a coarse `date +%s`
    // fallback (d3bed21 dropped it) would still read as a measured
    // whole-second/centisecond figure in secs() (1.00s for a 1.1s gap,
    // 0.00s inside one second), so the stamp is empty and secs() prints
    // "unknown" for every figure priced from it. Plant it by shadowing date.
    const bin = join(dir, "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "date"), "#!/bin/sh\ncase \"$1\" in\n  '+%s.%N') exit 1 ;;\n  *) exec /bin/date \"$@\" ;;\nesac\n");
    const { chmodSync } = await import("node:fs");
    chmodSync(join(bin, "date"), 0o755);
    const refused = await Bun.spawn(["bash", "-c", `${src}; unset EPOCHREALTIME; s=$(now_s); printf 'stamp=[%s]\\n' "$s"; secs 100.0 "$s"`], {
      cwd: dir, stdout: "pipe", stderr: "pipe",
      env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` },
    });
    const [refCode, refOut, refErr] = await Promise.all([refused.exited, new Response(refused.stdout).text(), new Response(refused.stderr).text()]);
    expect(refCode).toBe(0);
    expect(refErr).toContain("decides nothing");
    // No bogus stamp: the probe prints `stamp=[]` then "unknown"; the
    // empty lanes below must also decide nothing, not print 0.00/1.00.
    expect(refOut.trim(), "refused clock mints no stamp").toBe("stamp=[]\nunknown");
    const priced = await run(`${src}; secs 100.0 "$(unset EPOCHREALTIME; PATH="${bin}:$PATH" now_s 2>/dev/null)"`);
    expect(priced.out, "secs over a minted-nothing stamp").toBe("unknown");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
