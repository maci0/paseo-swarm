# Contributing

## Setup

Requires [Bun](https://bun.com) 1.4.5, pinned in `.tool-versions` (asdf/mise)
and `packageManager` in `package.json` (`engines` allows `>=1.1.0 <2.0.0`)
and, for the plugin itself, Paseo 0.20.2 or later
(`requirements` in `paseo-plugin.json`). No other services or system
packages are needed for the typecheck and test suite.

```sh
bun install --frozen-lockfile
bun run check   # typecheck + all tests; the full local verification
```

Optional: `scripts/slice-art.sh` cuts a generated sprite sheet into
`assets/art/` frames and needs ImageMagick (`magick` on PATH). It is
only needed when cutting new art, not for building or testing.

## Run

```sh
paseo plugin install "$PWD"
paseo plugin reload paseo-swarm   # after edits
```

## Edit-test loop

- One file: `bun test tests/replay.test.ts`
- One test by name: `bun test -t <pattern>` (from `bun test --help`)
- All tests: `bun test` (or `bun run test`)
- Watch mode: `bun run test:watch` reruns on file changes
- Typecheck only: `bun run typecheck`

Tests create scratch directories under the gitignored `.scratch/`.
Run a single test file directly — it creates `.scratch/` itself; no
pre-cleaning step is needed.

## Generated files

`server/art.ts` is generated from `assets/art/` by
`scripts/embed-art.ts`. Do not hand-edit it. After changing art under
`assets/art/` (including `sheets.json` frame grids), regenerate:

```sh
bun run regen:art
```

Review-blocking generated file: `server/art.ts`. Commit it together
with the art change that produced it.

## Layout

See the Development section of `README.md` for where each piece of the
code lives.
