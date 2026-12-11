#!/usr/bin/env bash
# Typecheck entry point (`bun run typecheck`). A fresh clone before
# `bun install` otherwise fails with a bare `tsc: command not found`
# (exit 127) that does not name the missing install step, unlike the gate
# in scripts/check.sh. Refuse with the documented install command named.
set -euo pipefail
# Same pin as scripts/check.sh / CI: tsc diagnostics must not vary with host locale.
# Honor a caller's SOURCE_DATE_EPOCH (reproducible-builds.org: the caller
# owns the epoch; forcing 0 discards it) and default to 0 only when it is
# unset, not a plain integer, or past Number.MAX_SAFE_INTEGER, so local and
# CI share one epoch either way. The ceiling matches scripts/embed-art.ts /
# lint-tree.ts: a digit string past 2^53-1 exported verbatim is parsed by
# downstream tools into int64/double with clamp/wrap/rounding divergence.
# In shell this is exact without arithmetic conversion: strip leading
# zeros, then compare digit length, then (same length) lexicographically
# in the C locale pinned above.
export LC_ALL=C TZ=UTC NODE_ENV=test
case "${SOURCE_DATE_EPOCH:-}" in
  ""|*[!0-9]*) export SOURCE_DATE_EPOCH=0 ;;
  *)
    # Compare on a leading-zero-stripped copy; an in-range caller's string
    # is exported verbatim, as in scripts/embed-art.ts.
    sde_digits=${SOURCE_DATE_EPOCH#"${SOURCE_DATE_EPOCH%%[1-9]*}"}
    case "$sde_digits" in
      ""|0) ;;
      *)
        if [ "${#sde_digits}" -gt 16 ] || { [ "${#sde_digits}" -eq 16 ] && [ "$sde_digits" \> "9007199254740991" ]; }; then
          SOURCE_DATE_EPOCH=0
        fi
        ;;
    esac
    unset sde_digits
    export SOURCE_DATE_EPOCH
    ;;
esac
# Past the safe-integer ceiling (9007199254740991) also defaults to 0, matching
# scripts/embed-art.ts: exported verbatim it diverges across int64/double
# parsers. Leading zeros stripped only for the compare; valid value untouched.
if [ "$SOURCE_DATE_EPOCH" != "0" ]; then
  sde_norm="${SOURCE_DATE_EPOCH#0}"
  while [ -n "$sde_norm" ] && [ "${sde_norm#0}" != "$sde_norm" ]; do sde_norm="${sde_norm#0}"; done
  [ -n "$sde_norm" ] || sde_norm=0
  if [ "${#sde_norm}" -gt 16 ] || { [ "${#sde_norm}" -eq 16 ] && [ "$sde_norm" \> "9007199254740991" ]; }; then export SOURCE_DATE_EPOCH=0; fi
  unset sde_norm
fi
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
# tsconfig.json's incremental build info lives in one shared file
# (.scratch/tsconfig.tsbuildinfo), and this entry point is routinely run
# concurrently (the gate runs it beside the test suite; a second
# `bun run typecheck` overlaps freely). Two tsc processes writing that
# file in place could tear it. Seed a private copy instead: tsc records
# paths relative to the build-info file, so a copy in /tmp names foreign
# roots and every file rechecks instead of reusing the warm verdicts.
# No speed figure is claimed for that (single wall runs on this tree
# were not interleaved against a same-session base, so they set no
# noise floor; repeated warm wall times here swung seconds run to
# run); what a rerun pin holds is the mechanism — a private copy
# beside the shared file is seeded from it, and only a passing run
# writes its build info back (tests/tasks.test.ts warm-seed pin;
# tests/render.test.ts concurrent-run pin).
# A private copy beside the shared file keeps those relative
# paths valid, so a warm tree stays warm; a missing/corrupt seed just
# means a full check, never a wrong verdict. On a passing run the
# private file is renamed onto the shared name (an atomic replace, not
# an in-place write), so the next run seeds warm instead of rechecking
# the whole tree: without the write-back the shared file was only ever
# written by a bare `tsc` invocation, and from a clean .scratch every
# `bun run typecheck` stayed cold. A failing run writes nothing back —
# its build info records errors a passing seed must not bless — so the
# next run still rechecks; best-effort where the rename is refused
# (a concurrent rename winning the same instant only replaces the seed
# with an equally valid one; a torn seed just means a full check). The
# trap removes the private file on exit (a no-op after the rename); exec
# would skip the trap, so run tsc in the foreground and propagate its
# status verbatim.
mkdir -p .scratch 2>/dev/null || {
  echo 'typecheck: could not create the build-info directory — refusing to typecheck on the shared incremental cache' >&2
  exit 1
}
build_info=$(mktemp ".scratch/.typecheck-XXXXXX") || {
  echo 'typecheck: could not create a private build-info file — refusing to typecheck on the shared incremental cache' >&2
  exit 1
}
trap 'rm -f "$build_info"' EXIT
if [ -f .scratch/tsconfig.tsbuildinfo ]; then
  cp .scratch/tsconfig.tsbuildinfo "$build_info" 2>/dev/null || : >"$build_info"
fi
status=0
bun node_modules/typescript/bin/tsc --noEmit --tsBuildInfoFile "$build_info" || status=$?
if [ "$status" -eq 0 ]; then
  # A refused write-back decides nothing about the type verdict (status above
  # already passed on this run's full/private-seed check); name it instead of
  # reading as a clean warm-seed write, which would hide a persistently cold
  # seed (and its recurring full-tree recheck cost) behind green runs.
  mv -f "$build_info" .scratch/tsconfig.tsbuildinfo 2>/dev/null || echo 'typecheck: could not write the passing build info back to the shared seed (decides nothing; next run rechecks cold)' >&2
fi
exit "$status"
