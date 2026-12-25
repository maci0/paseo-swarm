# Contributing

## Setup

You need [Bun](https://bun.com) 1.4.5 and bash. To run the plugin you also need Paseo
0.20.2 or later (`requirements` in `paseo-plugin.json`).

```sh
bun install --frozen-lockfile --ignore-scripts
bun run check   # everything CI runs
bun run help    # every script, with setup notes
```

The Bun version is pinned in `.tool-versions` (asdf/mise), in `engines` and
`packageManager` in `package.json`, and in CI. Every script except `lint` and `format`
refuses another version, and so does the test preload. The install flags match CI;
`bunfig.toml` sets the same options, so a bare `bun install` behaves the same.

If an install or a check fails oddly, look at `bun --version`, then reinstall:
`rm -rf node_modules && bun install --frozen-lockfile --ignore-scripts`.

Before the first install, the tests, the typecheck and the gate stop and name the install
command. `lint:lines`, `lint:yaml`, `lint:json` and `regen:art` need no `node_modules`.

Command-line tools, checked by each script before it starts:

| Script | Needs |
|---|---|
| `check` | `awk`, `cksum`, `find`, `sort`, `grep`, `head`, `sed`, `tr`, `wc`, and what `lint:lines` needs |
| `lint:lines` | `find`, `sort`, `awk`, `mktemp`, `grep`, `stat`, `xargs`, `sed`, `sleep` |
| `lint:shell` | shellcheck 0.10.x, `find`, `sort`, `grep`, `awk`, `mktemp`, `stat`, `sleep` |
| `typecheck` | `awk` |
| `pack` | `awk`, `find`, `stat` |
| `slice-art` | ImageMagick 7 (`magick`), `awk` |

## Edit and test

Run the plugin from this checkout:

```sh
paseo plugin install "$PWD"
paseo plugin reload paseo-swarm   # after edits
```

Run the tests from the repository root:

| To run | Command |
|---|---|
| One file | `bun test tests/replay.test.ts` |
| One test by name | `bun test tests/replay.test.ts -t <pattern>` |
| All tests, as the gate does | `bun run test` |
| One file again on every change | `bun run test:watch tests/replay.test.ts` |
| Types only | `bun run typecheck` |

- `bun run <script>` works from any subdirectory, because bun runs it at the package root.
  Keep paths root-relative there: `bun run test tests/replay.test.ts`. A direct `bun test`
  looks under the current directory and finds nothing.
- A `-t` pattern that matches nothing exits 1. Do not add `--pass-with-no-tests`.
- `bun run test` uses `--parallel --isolate`. A bare `bun test` (also `bun run test:one`) runs
  all files in one process, so a module mocked by one file stays mocked for the next. A failure
  seen only there is a leaked mock: fix the stub, not the assertion. Files that import client
  code stub `@getpaseo/plugin/client`, including `useActionScope`, at the top, as
  `tests/watch.test.ts` does.
- Tests put scratch directories in `.scratch/` (gitignored). A killed run leaves some behind;
  a later run removes those older than an hour.

## The gate

`bun run check` (`scripts/check.sh`) is the command CI runs. In order: Biome lint, line
lengths, YAML and JSON syntax, freshness of `server/art.ts`, then typecheck and tests side by
side, with shellcheck running next to them. It also fails when a test file or a declared test
did not run, or when a test was skipped. Logs, junit and per-test times are kept in `.gate/`.

Wall times from a loaded machine show growth, not a verdict. The timings in
`docs/agy-comparison.md` are page timings of the Paseo app and have nothing to do with these.

### TypeScript

`tsconfig.json` is `strict` plus further checks, among them `noUncheckedIndexedAccess` and
`exactOptionalPropertyTypes`. An optional property that may hold an explicit `undefined` says
`| undefined`.

- No `@ts-ignore` or `@ts-expect-error`. Fix the narrowing. Where a cast cannot be avoided, put
  it on the smallest expression with the reason beside it.
- `noPropertyAccessFromIndexSignature` is off because the tree does not pass it. Turn it on only
  together with the fixes.
- `skipLibCheck` is on because the declarations of some dependencies conflict.
- Imports use no default-import interop and no `.ts` extension, and JSON files cannot be
  imported.
- JavaScript files are checked too, though there are none today.

### Biome

`bun run lint` runs Biome's recommended correctness rules (`biome.json`) over the whole tree
except the generated `server/art.ts`.

`bun run format` rewrites the whole tree, and most files do not have Biome's format yet. Format
single files with `bunx biome format --write <file>`, and do not mix a reformat with another
change. The gate does not check formatting, but it reads test names from source: keep
`test("name"` on one line where Biome splits it.

### Line length

`bun run lint:lines` refuses a line over 400 bytes (UTF-8 bytes, not characters) in any
TypeScript, JavaScript, shell, YAML or TOML file, and in `tests/bin/agy`. `server/art.ts` is
exempt.

### Shell

shellcheck runs with `--severity=style` over every file with an `sh`, `bash` or `zsh` shebang.
CI pins 0.10.0. Without shellcheck on your machine the gate prints SKIPPED and still exits 0, so
a green local run has not checked shell scripts. `bun run lint:shell` is the strict form: it
refuses when shellcheck is missing or is not 0.10.x.

### YAML and JSON

`bun run lint:yaml` and `bun run lint:json` parse every `.yml`, `.yaml` and `.json` file.
They refuse syntax errors, empty files, unreadable files, dangling links and a key repeated in
one mapping, which the parsers would silently resolve to the last value. They check syntax only:
unknown keys pass. The YAML check looks for no repeats after an explicit `? key` entry. Nothing
else in the gate parses `paseo-plugin.json`.

All of these skip `.git/`, `node_modules/`, `.scratch/` and `.gate/`. Biome skips what
`.gitignore` lists.

## Generated files and pinned figures

**`server/art.ts`** is generated from `assets/art/`. Do not edit it. After changing a sheet or
the frame grids in `sheets.json`, run `bun run regen:art` and commit the result with the art.
The gate regenerates the file and fails if that changes it.

**`CLIENT_BUNDLE_PINNED_MEASURED`** in `tests/bundle.test.ts` is the compressed size of the
client sources. Any edit in `client/`, `shared/` or `index.client.tsx` moves it, comments
included. Run `bun test tests/bundle.test.ts`, set the constant to the `Received` figure and
commit it with the change that moved it. Keep `CLIENT_BUNDLE_GZIP_BUDGET` unless the new size
exceeds it; when you raise it, say why in the comment above it.

### New art

`scripts/slice-art.sh` cuts a generated sprite sheet into even frames:

```sh
bun run slice-art <in.png> <out.png> <rows> <cols> <height>
```

`regen:art` accepts only 8-bit paletted PNGs without interlacing or row filters, with an even
width and height. ImageMagick may write another format for a sheet with few colors. Convert it
with:

```sh
magick <out.png> -interlace none -define png:compression-filter=0 PNG8:assets/art/<name>.png
```

## Reproducible builds

`bun run pack` builds the release tarball; extra arguments go to `bun pm pack`. The same source
must give the same bytes on any machine:

- Every script except `lint` and `format` sets `LC_ALL=C`, `TZ=UTC` and `NODE_ENV=test`. React
  and react-query pick their build from `NODE_ENV`.
- `SOURCE_DATE_EPOCH` is kept when it is a whole number up to 9007199254740991, else set to 0.
- `bun pm pack` copies file modes, so `pack` refuses a shipped file that is not mode 0644.
  Clone with `umask 022` to get those modes.
- Shipped PNGs carry no `tIME`, `tEXt`, `iTXt` or `zTXt` chunks.

`tests/assets.test.ts` checks these.

## Pull requests

CI runs `bun run check` on every pull request and nothing else, so no sign-off or changelog
entry is needed. If you have no shellcheck, CI can still fail on a shell script that your local
run skipped. Commit `server/art.ts` and the bundle pin together with the change that moved
them.

The [README](README.md#development) says where each part of the code lives.
