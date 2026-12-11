#!/usr/bin/env bash
# Typecheck entry point (`bun run typecheck`). A fresh clone before
# `bun install` otherwise fails with a bare `tsc: command not found`
# (exit 127) that does not name the missing install step, unlike the gate
# in scripts/check.sh. Refuse with the documented install command named.
set -euo pipefail
# Same pin as scripts/check.sh / CI: tsc diagnostics must not vary with host locale.
export LC_ALL=C TZ=UTC SOURCE_DATE_EPOCH=0
# tsc's bin stub is `#!/usr/bin/env node`, but Node is not a declared
# toolchain here (no .tool-versions entry, engines pin, or CI setup-node):
# the gate passed only because `bun run` puts a Bun-managed node on PATH.
# Run tsc under the pinned Bun instead, so this entry point needs no
# ambient Node — proved by typecheck exit 127 without node before this.
if ! command -v bun >/dev/null 2>&1; then
  echo 'typecheck: bun not found on PATH — install the pinned bun 1.4.5 (.tool-versions) first' >&2
  exit 1
fi
# awk reads the pin below: unguarded, a missing awk reads as an unreadable
# pin ("could not read bun pin from .tool-versions ('')") and names the
# wrong cause. Name it up front, as scripts/check.sh does.
command -v awk >/dev/null 2>&1 || { echo "typecheck: required tool 'awk' not found on PATH — refusing to typecheck without it" >&2; exit 1; }
# Runs only from the repository root, like scripts/check.sh: both sentinels
# below are cwd-relative, so elsewhere the guard reads a foreign
# node_modules/.bin/tsc (a clean exit that typechecked nothing here) or
# refuses a root that has its dependencies. Refuse instead of deciding
# from paths that cannot match this tree.
if [ ! -f package.json ] || [ ! -f tsconfig.json ]; then
  echo 'typecheck: must run from the repository root (package.json and tsconfig.json not found here) — refusing' >&2
  exit 1
fi
# Same pin as scripts/check.sh (read from .tool-versions, fail closed): the
# gate refuses an ambient Bun, so the documented typecheck loop must refuse
# it too instead of passing locally and failing only at `bun run check` in CI.
expected_bun=$(awk '$1 == "bun" { print $2; exit }' .tool-versions 2>/dev/null || true)
case "$expected_bun" in
  *[!0-9.]*|'') echo "typecheck: could not read bun pin from .tool-versions ('$expected_bun') — refusing to typecheck without a named pin" >&2; exit 1 ;;
esac
actual_bun=$(bun --version 2>/dev/null || echo missing)
if [ "$actual_bun" != "$expected_bun" ]; then
  echo "typecheck: bun $actual_bun on PATH, typecheck is pinned to bun $expected_bun (.tool-versions, packageManager, CI) — refusing to typecheck on the ambient toolchain" >&2
  exit 1
fi
if [ ! -x node_modules/.bin/tsc ]; then
  echo 'typecheck: dependencies not installed (node_modules/.bin/tsc missing) — run: bun install --frozen-lockfile --ignore-scripts' >&2
  exit 1
fi
# tsconfig.json's incremental build info defaults to one shared file
# (.scratch/tsconfig.tsbuildinfo), and this entry point is routinely run
# concurrently (the gate runs it beside the test suite; a second
# `bun run typecheck` overlaps freely). Two tsc processes writing that
# file in place can tear it: the loser reads a prefix of the winner's
# write as truncated JSON. tsc tolerates a torn file by rechecking
# everything, so today's exit-code verdict survives — but that tolerance
# was observed on one tsc version, not guaranteed by the pin: a future
# tsc that hard-fails on torn build-info would turn a concurrent run
# into a spurious refusal of an unchanged tree, and even today a reader
# mid-write can keep a stale-but-valid snapshot while the other run's
# edits land, so the shared write still races. Give this invocation a
# private build-info file: correctness never depends on the shared
# cache, and concurrent runs cannot interleave writes to one path. The
# trap removes it on exit; exec would skip the trap, so run tsc in the
# foreground and propagate its status verbatim. Wall time decides
# nothing here — the private-file cost is not measured against any
# shared-cache baseline, and no speed figure is claimed for it.
build_info=$(mktemp "${TMPDIR:-/tmp}/paseo-tsbuildinfo.XXXXXX.tsbuildinfo") || {
  echo 'typecheck: could not create a private build-info file — refusing to typecheck on the shared incremental cache' >&2
  exit 1
}
trap 'rm -f "$build_info"' EXIT
bun node_modules/typescript/bin/tsc --noEmit --tsBuildInfoFile "$build_info"
