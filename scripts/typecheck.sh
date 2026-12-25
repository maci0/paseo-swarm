#!/usr/bin/env bash
# Typecheck entry point (`bun run typecheck`, also a gate step). Root only.
set -euo pipefail
# tsc's messages follow the locale.
export LC_ALL=C TZ=UTC NODE_ENV=test
# Same rule as check.sh: 0 when unset, not digits, or past 2^53-1.
case "${SOURCE_DATE_EPOCH:-}" in
  ""|*[!0-9]*) export SOURCE_DATE_EPOCH=0 ;;
  *)
    sde_norm=${SOURCE_DATE_EPOCH#"${SOURCE_DATE_EPOCH%%[1-9]*}"}
    case "$sde_norm" in
      ""|0) ;;
      *)
        if [ "${#sde_norm}" -gt 16 ] || { [ "${#sde_norm}" -eq 16 ] && [ "$sde_norm" -gt 9007199254740991 ]; }; then
          SOURCE_DATE_EPOCH=0
        fi
        ;;
    esac
    unset sde_norm
    export SOURCE_DATE_EPOCH
    ;;
esac
if ! command -v bun >/dev/null 2>&1; then
  echo 'typecheck: bun not found on PATH; install the version in .tool-versions' >&2
  exit 1
fi
command -v awk >/dev/null 2>&1 || { echo "typecheck: 'awk' not found on PATH" >&2; exit 1; }
if [ ! -f package.json ] || [ ! -f tsconfig.json ]; then
  echo 'typecheck: must run from the repository root' >&2
  exit 1
fi
expected_bun=$(awk '$1 == "bun" { print $2; exit }' .tool-versions 2>/dev/null || true)
case "$expected_bun" in
  *[!0-9.]*|'') echo "typecheck: no bun version in .tool-versions (read '$expected_bun')" >&2; exit 1 ;;
esac
actual_bun=$(bun --version 2>/dev/null || echo missing)
if [ "$actual_bun" != "$expected_bun" ]; then
  echo "typecheck: bun $actual_bun on PATH, need $expected_bun (.tool-versions)" >&2
  exit 1
fi
if [ ! -x node_modules/.bin/tsc ]; then
  echo 'typecheck: dependencies not installed; run: bun install --frozen-lockfile --ignore-scripts' >&2
  exit 1
fi
# Runs can overlap, and two tsc processes writing one build-info file could tear it.
# So work on a private copy and rename it over the shared one after a pass. It must sit
# in the same directory: the paths inside are relative to it. A bad seed only costs a
# full check.
mkdir -p .scratch 2>/dev/null || {
  echo 'typecheck: could not create .scratch/' >&2
  exit 1
}
build_info=$(mktemp ".scratch/.typecheck-XXXXXX") || {
  echo 'typecheck: could not create a file in .scratch/' >&2
  exit 1
}
trap 'rm -f "$build_info"' EXIT
if [ -f .scratch/tsconfig.tsbuildinfo ]; then
  cp .scratch/tsconfig.tsbuildinfo "$build_info" 2>/dev/null || : >"$build_info"
fi
status=0
# Run under bun: the tsc stub needs node, which this project does not require.
bun node_modules/typescript/bin/tsc --noEmit --tsBuildInfoFile "$build_info" || status=$?
if [ "$status" -eq 0 ]; then
  # Only a passing run is written back.
  mv -f "$build_info" .scratch/tsconfig.tsbuildinfo 2>/dev/null || echo 'typecheck: could not save the build info; the next run will be slower' >&2
fi
exit "$status"
