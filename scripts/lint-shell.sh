#!/usr/bin/env bash
# Local shellcheck entry point (`bun run lint:shell`): the fail-closed form of
# the gate's shell step. `bun run check` SKIPS shellcheck loudly when it is
# absent locally (CI installs it pinned and blocks), so a green local gate
# could turn red only after push with no documented command to reproduce the
# CI verdict before pushing. This entry point instead refuses when shellcheck
# is missing, naming the CI pin, so asking for the check means getting it.
# Discovery mirrors scripts/check.sh (whole tree by shebang, pruning .git/,
# node_modules/, .scratch/ and .gate/; keep the two in step) — find, not a
# hand-kept roster, so a new script anywhere is checked wherever it lands.
set -euo pipefail
export LC_ALL=C TZ=UTC SOURCE_DATE_EPOCH=0
if [ ! -f package.json ] || [ ! -d tests ]; then
  echo 'lint:shell: must run from the repository root (package.json and tests/ not found here) — refusing' >&2
  exit 1
fi
for tool in find sort grep; do
  command -v "$tool" >/dev/null 2>&1 || { echo "lint:shell: required tool '$tool' not found on PATH — refusing" >&2; exit 1; }
done
if ! command -v shellcheck >/dev/null 2>&1; then
  echo 'lint:shell: shellcheck not found on PATH — refusing (CI installs shellcheck 0.10.0-2 pinned, see .github/workflows/check.yml; install shellcheck 0.10.x, then rerun: bun run lint:shell)' >&2
  exit 1
fi
shell_find_err=$(mktemp "${TMPDIR:-/tmp}/lint-shell-find.XXXXXX")
trap 'rm -f "$shell_find_err"' EXIT
shell_files=$(find . \( -path './.git' -o -path './node_modules' -o -path './.scratch' -o -path './.gate' \) -prune -o -type f -print 2>"$shell_find_err" | LC_ALL=C sort -u | while IFS= read -r f; do
  [ -n "$f" ] || continue
  if [ ! -r "$f" ]; then
    printf 'lint:shell: %s is not readable — shell discovery decides nothing for it, refusing\n' "${f#./}" >&2
    printf '%s\n' "${f#./}"
    continue
  fi
  IFS= read -r first < "$f" 2>/dev/null || continue
  case "$first" in
    '#!/bin/sh'*|'#!/bin/bash'*|'#!/usr/bin/env sh'*|'#!/usr/bin/env bash'*|'#!/bin/zsh'*|'#!/usr/bin/env zsh'*)
      printf '%s\n' "${f#./}" ;;
  esac
done | LC_ALL=C sort -u || true)
if [ -s "$shell_find_err" ]; then
  echo 'lint:shell: shell discovery (find) reported unreadable paths — deciding nothing for scripts under them, refusing:' >&2
  cat "$shell_find_err" >&2
  exit 1
fi
if printf '%s\n' "$shell_files" | while IFS= read -r f; do [ -n "$f" ] || continue; [ -r "$f" ] || exit 1; done; then :; else
  echo 'lint:shell: an unreadable file was found during shell discovery — refusing (see above)' >&2
  exit 1
fi
if [ -z "$shell_files" ]; then
  echo 'lint:shell: no shell scripts found to check — refusing (this script itself is one)' >&2
  exit 1
fi
shell_argv=()
while IFS= read -r f; do
  if [ -n "$f" ]; then shell_argv+=("$f"); fi
done <<< "$shell_files"
shellcheck "${shell_argv[@]}"
printf 'lint:shell: %s scripts checked\n' "$(printf '%s\n' "$shell_files" | grep -c .)"
