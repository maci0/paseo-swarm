# Contributing

## Setup

Requires [Bun](https://bun.com) 1.4.5, pinned identically in `.tool-versions`
(asdf/mise), `engines` and `packageManager` in `package.json` (`engines` pins
1.4.5 exactly), and CI (the gate in `scripts/check.sh`, the test preload in
`scripts/preflight.ts`, and `scripts/typecheck.sh` refuse any other Bun), and, for the plugin itself, Paseo 0.20.2 or later
(`requirements` in `paseo-plugin.json`). No other services or system
packages are needed for the typecheck and test suite.

```sh
bun install --frozen-lockfile --ignore-scripts
bun run check   # typecheck + all tests (plus shellcheck where installed — see Static analysis)
```

The `--ignore-scripts` flag matches CI (`.github/workflows/check.yml`): no
dependency lifecycle script needs to run at install time, so local and CI
install the same way. `bunfig.toml` also sets `frozenLockfile = true` and
`ignoreScripts = true`, so a bare `bun install` honors the lockfile and
skips lifecycle scripts instead of drifting from either.
Reproducible-build pins (matching CI): `LC_ALL=C`, `TZ=UTC` and
`NODE_ENV=test` (react/react-query pick their dev/production build on it
at import, so an ambient value would gate a different library build than
CI) are exported by `scripts/check.sh`, `scripts/typecheck.sh`, the lint
scripts, `scripts/slice-art.sh` and `scripts/pack.sh`, and set in-process by
`scripts/preflight.ts` for the `bun test` fast loops, by
`scripts/lint-tree.ts` for the standalone `lint:yaml`/`lint:json` loops,
and by `scripts/embed-art.ts` for `bun run regen:art`. `SOURCE_DATE_EPOCH` defaults to `0` at every
entry point when unset, not a plain integer, or past the safe-integer ceiling
(`9007199254740991`; exported verbatim it diverges across int64/double parsers),
and a caller's valid value is honored (reproducible-builds.org: the caller owns
the epoch); CI pins `0` explicitly; two `bun pm pack` runs under different
SDE/TZ/locale must produce byte-identical tarballs (pinned in `tests/assets.test.ts`).
The canonical artifact build is `bun run pack` (`scripts/pack.sh`, args forward to
`bun pm pack`): it pins the same env plus umask 022 and refuses any shipped file
whose mode is not the tracked 0644, because `bun pm pack` copies on-disk modes
verbatim into the tarball (a 0600/0777 shipped file otherwise ships host state);
`scripts/embed-art.ts` and `scripts/slice-art.sh` pin 0644 on publish for the
same reason, and `tests/assets.test.ts` pins every shipped mode at 0644;
generated PNG bytes drop volatile chunks
(`tIME`/`tEXt`/`iTXt`/`zTXt`) in both `scripts/embed-art.ts` and `slice-art.sh`,
and shipped PNGs under `assets/` carry none (pinned in `tests/assets.test.ts`).

Optional: `scripts/slice-art.sh` cuts a generated sprite sheet into
`assets/art/` frames and needs ImageMagick 7.x (`magick` on PATH; the script
refuses any other line, since PNG bytes are version-dependent) and bash
(invoked as `bash scripts/slice-art.sh <in.png> <out.png> <rows> <cols> <height>`).
It is only needed when cutting new art, not for building or testing.
The gate (`bun run check`) also needs bash plus `awk`, `cksum`, `find`,
`sort`, `grep`, `head`, `sed`, and `tr` on PATH (it refuses loudly if any is missing); `date`
only prices wall times and falls back where bash 3.2 lacks
`EPOCHREALTIME`. `bun run lint:lines` needs `find`, `sort`, `awk`,
`mktemp`, `grep`, `stat`, `xargs`, `sed`, and `sleep`; `bun run typecheck` needs `awk` (each refuses
loudly, naming the missing tool, instead of a bare 127); `bun run pack` needs
`awk` and `find` (same refusal). `bun run help` lists every script.

Pre-flight if install or check fails oddly: `bun --version` (want 1.4.5),
`bash --version`, and that `node_modules/` matches the lockfile — fix with
`rm -rf node_modules && bun install --frozen-lockfile --ignore-scripts`.
On a fresh clone before that first install, `bun test …`, `bun run test`,
`bun run test:one`, `bun run test:watch` and `bun run typecheck` stop with
this same install command named (`scripts/preflight.ts`, wired as the
`[test]` preload in `bunfig.toml`, plus `scripts/typecheck.sh` behind
`bun run typecheck`) instead of per-test `Cannot find module` failures.
`bun run lint:lines`, `bun run lint:yaml`, `bun run lint:json` and
`bun run regen:art` need no `node_modules` and run on a fresh clone as-is
(still gated on the pinned Bun where they run under Bun).

## Static analysis

The gate is `bun run check` (`scripts/check.sh`), the same command CI runs
(`.github/workflows/check.yml`), so a green local run cannot turn red only
in CI for a tool neither side shares:

- TypeScript: `tsc --noEmit` under `tsconfig.json` — `strict` plus
  `noUncheckedIndexedAccess`, `noUnusedLocals`/`noUnusedParameters`,
  `noFallthroughCasesInSwitch`, `noImplicitOverride`,
  `forceConsistentCasingInFileNames`, `noUncheckedSideEffectImports`,
  `verbatimModuleSyntax`, `isolatedModules`, `erasableSyntaxOnly`,
  `noImplicitReturns`, `moduleDetection: "force"`, `alwaysStrict`,
  `noErrorTruncation`, `useDefineForClassFields`,
  `noImplicitThis`, `strictBuiltinIteratorReturn`,
  `strictFunctionTypes`, `strictPropertyInitialization`,
  `useUnknownInCatchVariables`, `strictBindCallApply`,
  `allowUnusedLabels: false`, `allowUnreachableCode: false`,
  `noEmitOnError: true`, `allowImportingTsExtensions: false` (both pass
  as-is, verified 2026-12-11; `.ts`-extension imports stay refused),
  `allowUmdGlobalAccess: false` and
  `preserveSymlinks: false` (the last two are the strict defaults,
  pinned explicitly so a default flip cannot quietly loosen the tree;
  `noImplicitUseStrict` was removed here when TypeScript 5.9 removed
  the option — TS5102 fires if it is named today, so the pin decided
  nothing), `suppressImplicitAnyIndexErrors: false` and
  `suppressExcessPropertyErrors: false` (both are the default-off
  error-suppression switches, pinned off so a default flip cannot
  quietly silence index or excess-property errors; the tree passes
  both as-is, verified 2026-12-11), `resolvePackageJsonExports: true`
  and `resolvePackageJsonImports: true` (the `bundler`-resolution
  defaults, pinned on so a flip cannot quietly resolve a different
  package entry than CI resolves today; both pass as-is, verified
  2026-12-11), and `preserveConstEnums: true` (the derived default
  at emit, pinned so it cannot flip unset; the tree passes it as-is,
  verified 2026-12-11), and the strict-family defaults `noImplicitAny: true`,
  `strictNullChecks: true` (already on under `strict`, pinned so the
  family cannot be split by a default flip), `noStrictGenericChecks:
  false` and `allowArbitraryExtensions: false` (the last two are the
  strict defaults the tree passes as-is, verified 2026-12-11),
  `allowJs` with `checkJs` over `include` covering `.js`/`.jsx`/`.mjs`/`.cjs`/
  `.mts`/`.cts` beside `.ts`/`.tsx` (no JavaScript sources today; `allowJs`
  alone does not pull files no import reaches into the program, so the
  `include` patterns are what type-check a later-added JS file), and
  `skipLibCheck: true` alone (its `false` fails on 158 errors inside
  `node_modules` — `bun-types`, `react-native`, `@types/react` and the
  `zod` locale bundles' global conflicts, counted 2026-12-11, with
  both skips off — none in this tree's
  own declarations, so own `.d.ts` files stay checked while library
  internals are skipped explicitly; `skipDefaultLibCheck: true` is
  pinned beside it (the tree passes it as-is, verified 2026-12-11 —
  `skipLibCheck` already covers the default libs, so the pin only
  stops a default flip from re-checking them under a renamed knob). `esModuleInterop: false` and
  `allowSyntheticDefaultImports: false` are pinned explicitly (both off
  passes, verified 2026-12-11; left unset they default on under
  `moduleResolution: bundler`), so no default-import interop masking is
  in force. No ESLint, Biome or
  Prettier is configured and none is run: do not add one in the same change
  that configures it. `exactOptionalPropertyTypes` is enabled (verified
  2026-12-11: the tree passes it with zero errors; optional properties that
  legitimately carry an explicit `undefined` say `| undefined`). 
  `noPropertyAccessFromIndexSignature` is deliberately not enabled yet —
  the tree does not pass it (441 errors, counted 2026-12-11); enable
  it only with the fixes that make it pass, one at a time. A 400-byte
  line-length cap is enforced (`bun run lint:lines`, also blocking in the
  gate): the longest non-generated line counted 396 bytes on 2026-12-11
  (`shared/narrator.ts:422`),
  so the tree passes as-is and a new line wraps
  instead of growing without bound. The cap counts bytes (UTF-8), covers
  `.ts`/`.tsx`/`.js`/`.jsx`/`.mjs`/`.cjs`/`.mts`/`.cts`/`.sh`/`.yml`/`.yaml`/`.toml` plus the
  extensionless `tests/bin/agy` shell double (found by that exact path,
  like shellcheck's shebang discovery) over the
  whole tree except `.git/`, `node_modules/`, `.scratch/`, `.gate/` and the
  generated `server/art.ts`; no formatter is wired to enforce one either —
  wrap the line by hand.
- Shell: `shellcheck` over every shell script in the tree (found by shebang
  token — `#!/bin/sh|bash|zsh`, or `#!/usr/bin/env` with that token after any
  options such as `-S`, so `env -S bash` and tab/double-space forms count,
  excluding `.git/`, `node_modules/`, `.scratch/` and `.gate/`) when present
  locally, and blocking in CI (pinned apt version) so a machine without it
  cannot merge shell defects unseen. Every run passes `--severity=style`
  inline (both the gate in `scripts/check.sh` and `scripts/lint-shell.sh`):
  shellcheck's default already reports style and below, but the explicit
  flag pins the floor so a future `.shellcheckrc` or default flip cannot
  quietly stop naming style findings. A script added outside `scripts/` was
  previously missed by the narrower `scripts/`+`tests/`+root search. Absent
  locally it skips loudly (CI refuses without it), so a green local run never
  reads as shell-checked. To reproduce CI's verdict before pushing, install
  shellcheck 0.10.x (CI pins `0.10.0-2`) and run `bun run lint:shell` — the
  fail-closed form of the gate's shell step: it refuses when shellcheck is
  missing instead of skipping, and checks the same whole-tree list.
- YAML: every `.yml`/`.yaml` file in the tree (today the CI workflow
  itself) must parse under the pinned Bun's YAML parser
  (`bun run lint:yaml`, also blocking in the gate): unparseable syntax, a
  duplicate mapping key within one block or flow mapping (quoted and
  plain spellings collide; Bun's parser would silently last-win the
  repeat), an empty document, an unreadable file, or a dangling
  YAML-named symlink refuses by name. Discovery mirrors the line cap's
  (whole tree, excluding `.git/`, `node_modules/`, `.scratch/` and
  `.gate/`). This is a syntax check only, not a schema check: the
  duplicate scan proves only the repeats it can attribute to one
  mapping and leaves explicit-key (`?`) forms and multi-line flow
  mappings to the parser.
- JSON: every `.json` file in the tree (today `package.json`,
  `tsconfig.json`, `paseo-plugin.json` and `assets/art/sheets.json`) must
  parse (`bun run lint:json`, also blocking in the gate): unparseable
  syntax, a duplicate object key within one object (including an escaped
  spelling of the same key; `JSON.parse` would silently last-win it), an
  empty or unreadable file, or a dangling JSON-named symlink refuses by
  name. Discovery mirrors the YAML check's; this is a syntax check only,
  not a schema check. `paseo-plugin.json` needs it: no other
  gate step parses it (tsc's `include` names no `.json` and
  `resolveJsonModule: false` is pinned in `tsconfig.json` so a default
  flip cannot quietly pull JSON into the program, and `regen:art` reads
  only `sheets.json`),
  so a malformed manifest merged green and failed only at
  `paseo plugin install`.

There are no `@ts-ignore`/`@ts-expect-error` suppressions in the tree.
Keep it that way: fix the narrowing instead of silencing it, and scope any
unavoidable cast to the smallest expression with the reason beside it.

## Run

```sh
paseo plugin install "$PWD"
paseo plugin reload paseo-swarm   # after edits
```

## Edit-test loop

Run these from the repository root. From a subdirectory (for example
`server/`) a direct `bun test tests/replay.test.ts` resolves the filter
under the current directory and matches no test files, while
`bun run …` scripts work from any subdirectory because bun runs them at
the package root (arguments forward verbatim after that move, so keep
the root-relative spelling: `bun run test tests/replay.test.ts` runs
that one file from anywhere, with the gate's `--parallel --isolate`
flags, but the natural subdirectory spelling
`bun run test ../tests/replay.test.ts` matches no files there).

- One file: `bun test tests/replay.test.ts`
- One test by name: `bun test tests/replay.test.ts -t <pattern>` (from
  `bun test --help`) — name the file, or a bare `bun test -t <pattern>`
  scans every test file (23 today) to find it. Add the file path
  (`bun test tests/replay.test.ts -t <pattern>`) to run it in a single
  file instead of scanning all 23. A pattern matching nothing exits 1
  naming the skip count; do not run this loop with
  `--pass-with-no-tests`, which turns that empty match into a pass.
- All tests: `bun run test` (`bun test --parallel --isolate`, the same
  execution flags the gate runs; the gate also passes junit
  reporter/timings flags that only collect its artifacts); bare
  `bun test` / `bun run test:one` runs the same files serially in one
  shared process without isolation — slower, and module mocks registered
  by an earlier file stay cached for later files (files that import
  client code stub `@getpaseo/plugin/client` with the `useActionScope`
  superset at the top, as `tests/watch.test.ts` does). A serial-only
  failure after a green `bun run test` is mock/module-cache leakage,
  not a product bug — fix the stub, not the assertion
- Watch mode: `bun run test:watch` reruns on file changes (pass a file
  argument to watch one file, for example `bun run test:watch tests/replay.test.ts`)
- Typecheck only: `bun run typecheck`
- Timings figures in `docs/agy-comparison.md` are page timings from the
  shipped Paseo app build, not `bun test`/`tsc` wall times: never quote one
  for the other. Compile/test cost is priced only by `.gate/` (per-step
  wall on the gate host, per-file timings.json) — a figure taken from a
  loaded machine is a growth signal, not a verdict (see `scripts/check.sh`).
- Shell only: `bun run lint:shell` (fail-closed shellcheck; see Static analysis)
- Lines only: `bun run lint:lines` (400-byte cap; see Static analysis)
- YAML only: `bun run lint:yaml` (YAML syntax validity; see Static analysis)
- JSON only: `bun run lint:json` (JSON syntax validity; see Static analysis)

Tests create scratch directories under the gitignored `.scratch/`.
Run a single test file directly — it creates `.scratch/` itself; no
pre-cleaning step is needed. A killed run leaves its in-flight dirs
behind; the next test run reclaims dirs older than an hour (live
parallel workers' dirs are seconds old and never matched) — no manual
cleanup needed. `bun test` (including `bun run test`, `bun run test:one`
and `bun run test:watch`) and `bun run typecheck` before `bun install`
refuse up front naming the install command (via the `bunfig.toml` preload
and the typecheck guard), instead of failing deep in an import — and on any
Bun other than the pinned 1.4.5 they refuse naming both versions, as
`bun run check` does, so the fast loops cannot pass on an ambient toolchain
CI would reject. `bun run lint:lines`, `bun run lint:yaml`,
`bun run lint:json` and `bun run regen:art` carry no such guard: they need
no `node_modules`, so on a fresh clone they run to completion (the Bun
ones still refuse a Bun other than the pin; `bun run lint:shell` and
`bun run slice-art` refuse an ambient Bun the same way).

## Generated files

`server/art.ts` is generated from `assets/art/` by
`scripts/embed-art.ts`. Do not hand-edit it. After changing art under
`assets/art/` (including `sheets.json` frame grids), regenerate:

```sh
bun run regen:art
```

Review-blocking generated file: `server/art.ts`. Commit it together
with the art change that produced it. `bun run check` regenerates it
and fails if regeneration would change the committed file, naming this
command — run `bun run regen:art` and commit the result.

Review-blocking pinned figure: `CLIENT_BUNDLE_PINNED_MEASURED` in
`tests/bundle.test.ts` is the exact one-stream gzip-9 byte count of the
shipped client sources. Any edit under `client/`, `shared/` or
`index.client.tsx` moves it, and the test fails naming both figures
until the constant is re-recorded to the measured bytes. Regenerate
by running `bun test tests/bundle.test.ts`, reading the `Received`
figure, setting the constant to it (keep the `168_000` budget unless
the measured bytes exceed it — a budget bump is recorded in the
comment above the constant), and rerunning the test. Commit the
re-recorded pin with the shipped-source change that moved it.

## Pull requests

CI (`.github/workflows/check.yml`) runs exactly `bun run check` on
every pull request, so a green local `bun run check` from the
repository root is the whole merge gate — no separate CI-only checks,
sign-offs, or changelog entry are required. Two machine states make
a green local run weaker than CI, both printed by the gate itself:
without `shellcheck` on PATH the gate skips the shell step loudly but
still exits 0 (reproduce CI with `bun run lint:shell`, which refuses
without it), and `bun run check` must run from the repository root.
Commit `server/art.ts` and any re-recorded bundle pin (above)
together with the change that produced them, or CI fails on the
stale figure.

## Layout

See the Development section of `README.md` for where each piece of the
code lives.
