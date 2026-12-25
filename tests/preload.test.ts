import { afterAll, expect, test } from "bun:test";
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { scratchRoot, sweepScratch } from "./scratch";

afterAll(() => sweepScratch());

// scripts/preflight.ts, loaded by bunfig.toml's [test] preload, tells someone who runs
// `bun test` before `bun install` what to do, instead of failing per test with "Cannot find
// module 'react/jsx-runtime'".
const root = join(import.meta.dir, "..");
const INSTALL = "bun install --frozen-lockfile --ignore-scripts";

// The Bun version is written in .tool-versions, package.json (twice) and the CI workflow.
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
  expect(ci).toContain("NODE_ENV: test");
});

// Every script can run outside the gate, so each checks the bun version and sets CI's
// environment itself. A fake bun records the environment a shell script runs it with; the
// TypeScript ones run on the real bun, with a preload that prints it at exit.
test("every script sets the CI environment and refuses a bun other than the pinned one", async () => {
  const dir = scratchRoot("script-env-");
  try {
    cpSync(join(root, "scripts"), join(dir, "scripts"), { recursive: true });
    for (const d of ["tests", "server", "bin", "bare", "stub"]) mkdirSync(join(dir, d));
    for (const f of ["package.json", "tsconfig.json", "paseo-plugin.json"]) writeFileSync(join(dir, f), "{}\n");
    writeFileSync(join(dir, "server", "art.ts"), "");
    writeFileSync(join(dir, "bin", "bun"), '#!/bin/sh\necho "env:$LC_ALL $TZ $NODE_ENV $SOURCE_DATE_EPOCH" >>"$ENV_LOG"\necho 9.9.9\n', { mode: 0o755 });
    // Ends lint-shell.sh early once its pin check has passed.
    writeFileSync(join(dir, "stub", "shellcheck"), "#!/bin/sh\n", { mode: 0o755 });
    writeFileSync(join(dir, "probe.ts"), 'process.on("exit", () => { const e = process.env; console.error("env:" + [e.LC_ALL, e.TZ, e.NODE_ENV, e.SOURCE_DATE_EPOCH].join(" ")); });\n');
    const path = process.env.PATH ?? "";
    let runs = 0;
    const run = async (cmd: string[], epoch: string, pathEnv: string) => {
      const envLog = join(dir, `env-${runs++}`);
      writeFileSync(envLog, "");
      const env = { ...process.env, ENV_LOG: envLog, PATH: pathEnv, LC_ALL: "en_US.UTF-8", TZ: "Asia/Tokyo", NODE_ENV: "production", SOURCE_DATE_EPOCH: epoch };
      const proc = Bun.spawn(cmd, { cwd: dir, stdout: "ignore", stderr: "pipe", env });
      const [code, err] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
      return { code, err: err + readFileSync(envLog, "utf8") };
    };
    const bash = Bun.which("bash")!;
    const shell = ["check.sh", "typecheck.sh", "lint-lines.sh", "lint-shell.sh", "slice-art.sh", "pack.sh"]
      .map((s) => [bash, `scripts/${s}`, ...(s === "slice-art.sh" ? ["in.png", "out.png", "1", "1", "1"] : [])]);
    const typescript = ["preflight.ts", "help.ts", "embed-art.ts", "lint-yaml.ts", "lint-json.ts", "validate-timings.ts"]
      .map((s) => [process.execPath, "--preload", "./probe.ts", `scripts/${s}`]);
    const cases = [...shell.map((cmd) => ({ cmd, bin: `${join(dir, "bin")}:${path}` })), ...typescript.map((cmd) => ({ cmd, bin: path }))];
    // Refused: the pinned version differs from the one running.
    writeFileSync(join(dir, ".tool-versions"), "bun 8.8.8\n");
    // Not a number, or past 2^53-1 without its leading zeros: 0. Anything else is kept as given.
    for (const [epoch, kept] of [
      ["abc", "0"], ["9007199254740992", "0"], ["0009007199254740992", "0"], ["99999999999999999999", "0"],
      ["9007199254740991", "9007199254740991"], ["0001700000000", "0001700000000"], ["0000", "0000"],
    ] as const) {
      await Promise.all(cases.map(async ({ cmd, bin }) => {
        const r = await run(cmd, epoch, bin);
        expect(r.code, cmd.join(" ")).not.toBe(0);
        expect(r.err, cmd.join(" ")).toContain("8.8.8 (.tool-versions)");
        expect(r.err, cmd.join(" ")).toContain(`env:C UTC test ${kept}\n`);
      }));
    }
    // Accepted by all: an indented pin with a comment after it.
    writeFileSync(join(dir, ".tool-versions"), `# tools\n \tbun\t${Bun.version} # gate\n`);
    await Promise.all(cases.map(async ({ cmd }) => {
      const r = await run(cmd, "0", `${join(dir, "stub")}:${path}`);
      expect(r.err, cmd.join(" ")).not.toContain(".tool-versions");
    }));
    // A missing tool is named, not reported as an unreadable pin.
    for (const tool of ["bun", "dirname"]) symlinkSync(Bun.which(tool)!, join(dir, "bare", tool));
    await Promise.all(shell.map(async (cmd) => {
      const r = await run(cmd, "0", join(dir, "bare"));
      expect(r.code, cmd.join(" ")).not.toBe(0);
      expect(r.err, cmd.join(" ")).toMatch(/: '(awk|find)' not found on PATH/);
    }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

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
    // Without shellcheck this fails; only the gate skips it.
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
    expect(missing.err).toContain("shellcheck 0.10.0");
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
    // A script with findings exits with shellcheck's status and leaves no temp file.
    writeFileSync(fake, "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo 'version: 0.10.0'; exit 0; fi\nexit 7\n");
    const tmp = join(dir, "tmp");
    mkdirSync(tmp);
    const findings = Bun.spawn(["bash", "scripts/lint-shell.sh"], {
      cwd: dir,
      stdout: "ignore",
      stderr: "ignore",
      env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH ?? ""}`, TMPDIR: tmp },
    });
    expect(await findings.exited).toBe(7);
    expect(readdirSync(tmp)).toEqual([]);
    // A directory find cannot read is named.
    mkdirSync(join(dir, "locked"), { mode: 0 });
    const locked = await run(`${fakeBin}:${process.env.PATH ?? ""}`);
    rmdirSync(join(dir, "locked"));
    expect(locked.code).toBe(1);
    expect(locked.err).toContain("locked");
    // So is one that turns up while shellcheck runs, which only the second walk sees.
    writeFileSync(fake, "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo 'version: 0.10.0'; exit 0; fi\nmkdir -m 0 late\n");
    const late = await run(`${fakeBin}:${process.env.PATH ?? ""}`);
    rmdirSync(join(dir, "late"));
    expect(late.code).toBe(1);
    expect(late.err).toContain("./late");
    // Wrong checker version: 0.11.x has a different rule set than CI's
    // pinned 0.10.0, so refuse naming both instead of linting on it.
    writeFileSync(fake, "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then printf 'ShellCheck - shell script analysis tool\\nversion: 0.11.0\\n'; exit 0; fi\necho checked:$@\n");
    chmodSync(fake, 0o755);
    const wrongVersion = await run(`${fakeBin}:${process.env.PATH ?? ""}`);
    expect(wrongVersion.code).toBe(1);
    expect(wrongVersion.err).toContain("0.11.0");
    expect(wrongVersion.err).toContain("0.10.0");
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

test("lint:lines caps line length at 400 bytes", async () => {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { scripts: Record<string, string> };
  expect(pkg.scripts["lint:lines"]).toBe("bash scripts/lint-lines.sh");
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

test("lint:yaml refuses unparseable YAML", async () => {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { scripts: Record<string, string> };
  expect(pkg.scripts["lint:yaml"]).toBe("bun scripts/lint-yaml.ts");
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

test("lint:json refuses unparseable JSON", async () => {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { scripts: Record<string, string> };
  expect(pkg.scripts["lint:json"]).toBe("bun scripts/lint-json.ts");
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
    // The pass line lists every file checked.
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
    // An interrupted install: tsc is there, react is not.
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
    // NODE_ENV too: a production value would load react's production build, which has no `act`.
    // The guard is imported first, as the preload does, and react through require, because a
    // static import could be hoisted above it.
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
    mkdirSync(join(dir, "scripts"));
    const script = join(dir, "scripts", "slice-art.sh");
    writeFileSync(script, readFileSync(join(root, "scripts", "slice-art.sh"), "utf8"));
    writeFileSync(join(dir, ".tool-versions"), `bun ${Bun.version}\n`);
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
    mkdirSync(join(dir, "scripts"));
    const script = join(dir, "scripts", "slice-art.sh");
    writeFileSync(script, readFileSync(join(root, "scripts", "slice-art.sh"), "utf8"));
    writeFileSync(join(dir, ".tool-versions"), `bun ${Bun.version}\n`);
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

// The stand-in magick above accepts any arguments, so it cannot see a sheet
// assembly ImageMagick would refuse. Record the assembly's argv instead: bare
// parentheses, one group per row, each operator once after the row's frames
// (magick applies an operator to every image read so far in the group).
test("slice-art assembles each row as one ImageMagick group", async () => {
  const { chmodSync } = await import("node:fs");
  const dir = scratchRoot("slice-art-argv-");
  try {
    mkdirSync(join(dir, "scripts"));
    const script = join(dir, "scripts", "slice-art.sh");
    writeFileSync(script, readFileSync(join(root, "scripts", "slice-art.sh"), "utf8"));
    writeFileSync(join(dir, ".tool-versions"), `bun ${Bun.version}\n`);
    const bin = join(dir, "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "magick"), [
      "#!/usr/bin/env bash",
      'case "$1" in --version) echo "Version: ImageMagick 7.1.1-47 Q16 x86_64"; exit 0;; esac',
      'if [[ "$1" == identify ]]; then shift 3; for f in "$@"; do case "$f" in *in.png|*slice-out*) echo "40 40";; *) echo "16 17";; esac; done; exit 0; fi',
      'for a in "$@"; do case "$a" in *%d*) for i in 0 1 2 3; do : > "${a/[%]d/$i}"; done; exit 0;; esac; done',
      `printf '%s\\n' "$@" > ${JSON.stringify(join(dir, "argv"))}`,
      'for a in "$@"; do last="$a"; done; : > "$last"',
      "",
    ].join("\n"));
    chmodSync(join(bin, "magick"), 0o755);
    writeFileSync(join(dir, "in.png"), "PNG");
    const proc = Bun.spawn(["bash", script, join(dir, "in.png"), join(dir, "out.png"), "2", "2", "20"], {
      cwd: dir,
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` },
    });
    const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
    expect(code, stderr).toBe(0);
    const argv = readFileSync(join(dir, "argv"), "utf8").trimEnd().split("\n").map((a) => a.replace(/^.*\//, ""));
    const ops = ["-background", "none", "-gravity", "south", "-extent", "18x18", "-filter", "box", "-resize", "20x20!", "+append", ")"];
    expect(argv.slice(0, argv.indexOf("-append"))).toEqual(["(", "f_0.png", "f_1.png", ...ops, "(", "f_2.png", "f_3.png", ...ops]);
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
    mkdirSync(join(dir, "scripts"));
    const script = join(dir, "scripts", "slice-art.sh");
    writeFileSync(script, readFileSync(join(root, "scripts", "slice-art.sh"), "utf8"));
    writeFileSync(join(dir, ".tool-versions"), `bun ${Bun.version}\n`);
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
    expect(stderr).toContain("overflow the sheet size");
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
  expect(pkg.scripts["test"]).toBe("bun test --parallel --isolate --timeout 30000");
  expect(pkg.scripts["test:one"]).toBe("bun test");
  expect(pkg.scripts["test:watch"]).toBe("bun test --watch");
  const bunfig = readFileSync(join(root, "bunfig.toml"), "utf8");
  expect(bunfig).toContain('"./scripts/preflight.ts"');
  for (const s of ["scripts/lint-lines.sh", "scripts/lint-yaml.ts", "scripts/lint-json.ts", "scripts/embed-art.ts"] as const) {
    expect(readFileSync(join(root, s), "utf8"), s).not.toContain("node_modules/.bin/tsc");
  }
});

// The gate's early refusals, run for real in a scratch tree: a fresh clone is
// told to install (biome is a dependency, so linting first would only say
// "biome: command not found"), a shellcheck whose version cannot be read is
// refused, and a refusal after the shellcheck fork leaves none of that run's
// private files behind.
test("the gate refuses early by name and leaves no private shellcheck files", async () => {
  const { chmodSync } = await import("node:fs");
  const dir = scratchRoot("gate-early-");
  try {
    for (const d of ["scripts", "tests", "server", "bin"]) mkdirSync(join(dir, d));
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { scripts: Record<string, string> };
    const writePkg = (scripts: Record<string, string>) => writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts }));
    writePkg(pkg.scripts);
    writeFileSync(join(dir, "server", "art.ts"), "");
    writeFileSync(join(dir, ".tool-versions"), `bun ${Bun.version}\n`);
    writeFileSync(join(dir, "scripts", "check.sh"), readFileSync(join(root, "scripts", "check.sh"), "utf8"));
    writeFileSync(join(dir, "scripts", "lint-lines.sh"), "#!/usr/bin/env bash\nexit 1\n");
    const shellcheck = (version: string) => {
      writeFileSync(join(dir, "bin", "shellcheck"), `#!/bin/sh\n[ "$1" = --version ] && echo "${version}"\nexit 0\n`);
      chmodSync(join(dir, "bin", "shellcheck"), 0o755);
    };
    const env = { ...process.env, PATH: `${join(dir, "bin")}:${process.env.PATH ?? ""}` };
    const run = async () => {
      const proc = Bun.spawn(["bun", "run", "check"], { cwd: dir, stdout: "pipe", stderr: "pipe", env });
      const [code, err] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
      return { code, err };
    };
    shellcheck("version: 0.10.0");
    const fresh = await run();
    expect(fresh.code).toBe(1);
    expect(fresh.err).toContain(INSTALL);
    mkdirSync(join(dir, "node_modules", ".bin"), { recursive: true });
    writeFileSync(join(dir, "node_modules", ".bin", "tsc"), "", { mode: 0o755 });
    writePkg({ ...pkg.scripts, lint: "exit 3" });
    const lint = await run();
    expect(lint.code).toBe(1);
    expect(lint.err).toContain("biome lint failed");
    writePkg({ ...pkg.scripts, lint: "true" });
    const refused = await run();
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("lint:lines: FAILED");
    expect(readdirSync(join(dir, ".gate")).filter((f) => f.startsWith(".shellcheck"))).toEqual([]);
    shellcheck("no version here");
    const unversioned = await run();
    expect(unversioned.code).toBe(1);
    expect(unversioned.err).toContain("could not read the shellcheck version");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// A killed run can leave an unreadable directory in .scratch/. Lint runs before the tests that
// remove old scratch directories, so failing on one would stop every later gate.
test("biome lint passes with an unreadable directory in .scratch", async () => {
  const dir = scratchRoot("biome-scratch-");
  const locked = join(dir, ".scratch", "locked");
  try {
    for (const f of ["biome.json", ".gitignore"]) cpSync(join(root, f), join(dir, f));
    writeFileSync(join(dir, "ok.ts"), "export const ok = 1;\n");
    mkdirSync(locked, { recursive: true });
    chmodSync(locked, 0);
    const proc = Bun.spawn([process.execPath, join(root, "node_modules", ".bin", "biome"), "lint", "--error-on-warnings", "."], { cwd: dir, stdout: "pipe", stderr: "pipe" });
    const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    expect(code, out + err).toBe(0);
    expect(out + err).toContain("Checked 2 files");
  } finally {
    chmodSync(locked, 0o700);
    rmSync(dir, { recursive: true, force: true });
  }
});

// The whole gate over a tree with one test, stub lints and only the tools it names on PATH.
test("the gate passes a clean tree, fails each broken step by name, and reclaims a dead gate's lock", async () => {
  const dir = scratchRoot("gate-run-");
  try {
    for (const d of ["scripts", "tests", "server", "bin", "checker", "node_modules/.bin"]) mkdirSync(join(dir, d), { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({
      scripts: {
        check: "bash scripts/check.sh",
        lint: "true",
        typecheck: 'echo typed; [ "$FAIL" != typecheck ]',
        "regen:art": '[ "$FAIL" != stale ] || echo changed >> server/art.ts; [ "$FAIL" != signal ] || { kill -TERM "$(cat .gate/.lock/pid)"; sleep 5; }; [ "$FAIL" != regen ]',
      },
    }));
    writeFileSync(join(dir, ".tool-versions"), `bun ${Bun.version}\n`);
    writeFileSync(join(dir, "node_modules", ".bin", "tsc"), "", { mode: 0o755 });
    writeFileSync(join(dir, "server", "art.ts"), "");
    for (const f of ["check.sh", "validate-timings.ts"]) cpSync(join(root, "scripts", f), join(dir, "scripts", f));
    writeFileSync(join(dir, "scripts", "lint-lines.sh"), '#!/usr/bin/env bash\n[ "$FAIL" != lint:lines ]\n');
    for (const kind of ["yaml", "json"]) writeFileSync(join(dir, "scripts", `lint-${kind}.ts`), `process.exit(process.env.FAIL === "lint:${kind}" ? 1 : 0);\n`);
    writeFileSync(join(dir, "tests", "one.test.ts"), 'import { expect, test } from "bun:test";\ntest("one", () => { Bun.sleepSync(2); expect(process.env.FAIL).not.toBe("tests"); });\n');
    writeFileSync(join(dir, "checker", "shellcheck"), '#!/bin/sh\n[ "$1" = --version ] && { echo "version: 0.10.0"; exit 0; }\n[ "$FAIL" != shellcheck ] || { echo SC1234; exit 1; }\n', { mode: 0o755 });
    const tools = ["awk", "bash", "bun", "cat", "cksum", "find", "grep", "head", "ln", "mkdir", "mv", "ps", "rm", "rmdir", "sed", "sh", "sleep", "sort", "tr", "uniq", "wc"];
    for (const tool of tools) symlinkSync(Bun.which(tool)!, join(dir, "bin", tool));
    const run = async (extra: Record<string, string> = {}, checker = true) => {
      const { CI: _ci, GATE_DIR: _gateDir, ...env } = process.env;
      const PATH = checker ? `${join(dir, "bin")}:${join(dir, "checker")}` : join(dir, "bin");
      const proc = Bun.spawn(["bun", "run", "check"], { cwd: dir, stdout: "pipe", stderr: "pipe", env: { ...env, PATH, FAIL: "", ...extra } });
      const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
      return { code, out, err };
    };
    const gate = join(dir, ".gate");
    const privateFiles = () => readdirSync(gate).filter((f) => f.startsWith("."));
    const lines = () => readFileSync(join(gate, "step-timings.txt"), "utf8").trimEnd().split("\n");
    const timing = (label: string, note = "") => new RegExp(`^${label}: \\d+\\.\\d\\ds wall mode=bun-${Bun.version.replaceAll(".", "\\.")}-test${note}$`);

    // Without shellcheck: a local run passes and says what it skipped, a CI run fails.
    const skipped = await run({}, false);
    expect(skipped.code, skipped.err).toBe(0);
    expect(skipped.out).toContain("shellcheck: SKIPPED (not installed; CI checks these 3 scripts)");
    expect(skipped.out).toMatch(/check total: .* tests=0 shell=skipped\)/);
    const ci = await run({ CI: "1" }, false);
    expect(ci.code).toBe(1);
    expect(ci.err).toContain("shellcheck is missing in CI");

    // A killed gate's lock, whose pid now belongs to this test process, its private files, and
    // timings that name a deleted file: all are dropped, and the run passes.
    mkdirSync(join(gate, ".lock"));
    writeFileSync(join(gate, ".lock", "pid"), `${process.pid}\n`);
    writeFileSync(join(gate, `.shellcheck.log.${process.pid}`), "");
    writeFileSync(join(gate, "timings.json"), '{"version":1,"files":{"tests/gone.test.ts":5}}');
    const clean = await run();
    expect(clean.code, clean.err).toBe(0);
    expect(clean.err).toContain("names missing files: tests/gone.test.ts");
    expect(privateFiles()).toEqual([]);
    const kept = lines();
    const expected = [
      timing("lint:lines"), timing("lint:yaml"), timing("lint:json"), timing("art regen"),
      timing("typecheck", " \\(concurrent, exit 0\\)"), timing("tests", " \\(concurrent, exit 0\\)"),
      timing("shellcheck", " \\(concurrent, exit 0, 3 scripts\\)"), timing("verdict tail"),
    ];
    expect(kept.length).toBe(expected.length);
    expected.forEach((re, i) => { expect(kept[i]).toMatch(re); });
    // A lock whose pid is a running gate stops this one.
    const holder = Bun.spawn(["bash", "-c", "read -r _", "check.sh"], { stdin: "pipe" });
    try {
      mkdirSync(join(gate, ".lock"));
      writeFileSync(join(gate, ".lock", "pid"), `${holder.pid}\n`);
      const held = await run();
      expect(held.code).toBe(1);
      expect(held.err).toContain(`another gate (pid ${holder.pid}) is already running in .gate`);
      expect(existsSync(join(gate, ".lock"))).toBe(true);
    } finally {
      holder.stdin.end();
      await holder.exited;
      rmSync(join(gate, ".lock"), { recursive: true, force: true });
    }

    for (const [fail, message] of [
      ["lint:lines", "lint:lines: FAILED"],
      ["lint:yaml", "lint:yaml: FAILED"],
      ["lint:json", "lint:json: FAILED"],
      ["regen", "check: regen:art failed"],
      ["stale", "server/art.ts does not match assets/art/"],
      ["typecheck", "exit tsc=1 tests=0 shell=0"],
      ["tests", "exit tsc=0 tests=1 shell=0"],
      ["shellcheck", "SC1234"],
      ["signal", "exited with code 143"],
    ] as const) {
      const r = await run({ FAIL: fail });
      expect(r.code, fail).toBe(fail === "signal" ? 143 : 1);
      expect(r.out + r.err, fail).toContain(message);
      expect(privateFiles(), fail).toEqual([]);
    }
    mkdirSync(join(dir, "locked"), { mode: 0 });
    const locked = await run();
    rmdirSync(join(dir, "locked"));
    expect(locked.code).toBe(1);
    expect(locked.err).toContain("locked");
    expect(privateFiles()).toEqual([]);
    // find -path would take these as globs, or match nothing.
    for (const bad of ["s*", "a/b", ".", "x?", "[ab]"]) {
      const r = await run({ GATE_DIR: bad });
      expect(r.code, bad).toBe(1);
      expect(r.err, bad).toContain(`GATE_DIR '${bad}' is not a single directory name`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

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
    expect(refErr).toContain("no wall time");
    // No bogus stamp: the probe prints `stamp=[]` then "unknown"; the
    // empty lanes below must also decide nothing, not print 0.00/1.00.
    expect(refOut.trim(), "refused clock mints no stamp").toBe("stamp=[]\nunknown");
    const priced = await run(`${src}; secs 100.0 "$(unset EPOCHREALTIME; PATH="${bin}:$PATH" now_s 2>/dev/null)"`);
    expect(priced.out, "secs over a minted-nothing stamp").toBe("unknown");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
