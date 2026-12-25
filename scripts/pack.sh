#!/usr/bin/env bash
# Build the release tarball (`bun run pack`) so that the same source gives the same
# bytes. bun normalizes entry times, order and gzip headers but copies file modes, so
# any shipped file that is not mode 0644 refuses. Extra arguments go to `bun pm pack`.
set -euo pipefail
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
# The tarball's own mode.
umask 022
script_dir="$(cd -- "$(dirname -- "$0")" && pwd)"
root="$(cd -- "$script_dir/.." && pwd)"
cd -- "$root"
if ! command -v bun >/dev/null 2>&1; then
  echo 'pack: bun not found on PATH; install the version in .tool-versions' >&2
  exit 127
fi
command -v awk >/dev/null 2>&1 || { echo "pack: 'awk' not found on PATH" >&2; exit 127; }
command -v find >/dev/null 2>&1 || { echo "pack: 'find' not found on PATH" >&2; exit 127; }
expected_bun=$(awk '$1 == "bun" { print $2; exit }' "$root/.tool-versions" 2>/dev/null || true)
case "$expected_bun" in
  *[!0-9.]*|'') echo "pack: no bun version in .tool-versions (read '$expected_bun')" >&2; exit 127 ;;
esac
actual_bun=$(bun --version 2>/dev/null || echo missing)
if [ "$actual_bun" != "$expected_bun" ]; then
  echo "pack: bun $actual_bun on PATH, need $expected_bun (.tool-versions)" >&2
  exit 127
fi
command -v stat >/dev/null 2>&1 || { echo "pack: 'stat' not found on PATH" >&2; exit 127; }
# `bun pm pack` skips symlinks and missing files and still exits 0. The lists here
# mirror "files" in package.json.
missing=$({
  for d in client server shared assets; do
    [ -d "$d" ] || printf '%s (shipped directory missing)\n' "$d"
    [ -L "$d" ] && printf '%s (symlink, not a shipped regular file)\n' "$d"
  done
  for f in package.json paseo-plugin.json LICENSE README.md OVERVIEW.md index.client.tsx index.server.ts \
    assets/icon.png assets/screenshot-board.png assets/screenshot-graph.png assets/screenshot-members.png assets/screenshot-overview.png; do
    [ -f "$f" ] || printf '%s (shipped file missing)\n' "$f"
    [ -L "$f" ] && printf '%s (symlink, not a shipped regular file)\n' "$f"
  done
  shopt -s nullglob
  for f in OVERVIEW.*.md; do
    [ -L "$f" ] && printf '%s (symlink, not a shipped regular file)\n' "$f"
  done
  shopt -u nullglob
  for d in client server shared assets; do
    # Already named above; find would fail the assignment under pipefail.
    [ -d "$d" ] || continue
    find "$d" -type l -print 2>/dev/null | while IFS= read -r f; do
      printf '%s (symlink, not a shipped regular file)\n' "$f"
    done
  done
})
if [ -n "$missing" ]; then
  echo 'pack: these files would be left out of the tarball:' >&2
  printf '%s\n' "$missing" >&2
  exit 1
fi
# stat, not `find -perm`: BSD and GNU find read a bare mode differently.
offenders=$({
  while IFS= read -r f; do
    mode=$(stat -c '%a' -- "$f" 2>/dev/null || stat -f '%Lp' -- "$f" 2>/dev/null || echo unreadable)
    [ "$mode" = "644" ] || printf '%s (mode %s)\n' "$f" "$mode"
  done < <(find client server shared assets -type f -print 2>/dev/null; \
    for f in package.json paseo-plugin.json LICENSE README.md OVERVIEW.md index.client.tsx index.server.ts; do
      printf '%s\n' "$f"
    done; \
    shopt -s nullglob; for f in OVERVIEW.*.md; do printf '%s\n' "$f"; done; shopt -u nullglob)
})
if [ -n "$offenders" ]; then
  echo 'pack: these files need mode 0644 (chmod 0644 <file>):' >&2
  printf '%s\n' "$offenders" >&2
  exit 1
fi
exec bun pm pack --ignore-scripts --gzip-level 9 "$@"
