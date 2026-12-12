#!/usr/bin/env bash
# Canonical artifact build (`bun run pack`): produce the distributable
# tarball with the same reproducibility pins as the gate, instead of a bare
# `bun pm pack` whose bytes silently depend on the packer's host state.
# Bun already normalizes entry mtimes/order/gzip headers, but it copies
# on-disk file modes verbatim (proved: chmod 0777/0600 on shipped files
# changed the tarball sha256), so this script refuses any shipped file
# whose mode is not the tracked 0644 rather than packing host state.
# Extra arguments forward verbatim to `bun pm pack` (e.g. --destination DIR).
set -euo pipefail
# Same pin block as scripts/typecheck.sh, before the first tool call.
export LC_ALL=C TZ=UTC NODE_ENV=test
case "${SOURCE_DATE_EPOCH:-}" in
  ""|*[!0-9]*) export SOURCE_DATE_EPOCH=0 ;;
  *)
    sde_norm=${SOURCE_DATE_EPOCH#"${SOURCE_DATE_EPOCH%%[1-9]*}"}
    case "$sde_norm" in
      ""|0) ;;
      *)
        if [ "${#sde_norm}" -gt 16 ] || { [ "${#sde_norm}" -eq 16 ] && [ "$sde_norm" \> "9007199254740991" ]; }; then
          SOURCE_DATE_EPOCH=0
        fi
        ;;
    esac
    unset sde_norm
    export SOURCE_DATE_EPOCH
    ;;
esac
# The tarball file itself is created under the caller's umask; pin it so two
# packs leave byte-identical artifacts on disk as well as in content.
umask 022
script_dir="$(cd -- "$(dirname -- "$0")" && pwd)"
root="$(cd -- "$script_dir/.." && pwd)"
cd -- "$root"
if ! command -v bun >/dev/null 2>&1; then
  echo 'pack: bun not found on PATH — install the pinned bun 1.4.5 (.tool-versions) first' >&2
  exit 127
fi
command -v awk >/dev/null 2>&1 || { echo "pack: required tool 'awk' not found on PATH — refusing to pack without it" >&2; exit 127; }
command -v find >/dev/null 2>&1 || { echo "pack: required tool 'find' not found on PATH — refusing to pack without it" >&2; exit 127; }
expected_bun=$(awk '$1 == "bun" { print $2; exit }' "$root/.tool-versions" 2>/dev/null || true)
case "$expected_bun" in
  *[!0-9.]*|'') echo "pack: could not read bun pin from .tool-versions ('$expected_bun') — refusing without a named pin" >&2; exit 127 ;;
esac
actual_bun=$(bun --version 2>/dev/null || echo missing)
if [ "$actual_bun" != "$expected_bun" ]; then
  echo "pack: bun $actual_bun on PATH, artifacts are packed with bun $expected_bun (.tool-versions, packageManager, CI) — refusing on the ambient toolchain" >&2
  exit 127
fi
# Shipped set must sit at the tracked mode 0644: `bun pm pack` copies modes
# verbatim, and no shipped file is executable (the 100755 scripts/tests-bin
# tooling is outside package.json "files"). A stray mode (slice-art/mktemp
# 0600, an editor's 0664, umask-077 output) would otherwise ship a tarball
# that differs from a clean-checkout pack for no source reason — refuse and
# name every offender instead of normalizing the tree behind the caller.
# Per-file stat, not `find -perm`: BSD find reads a bare -perm mode as a
# bitmask superset test, so 0664 would pass there while GNU find refuses it.
# The walk also refuses a shipped input that is absent or a symlink: `find
# -type f` skips symlinks and the old `[ -f ]` guard skipped missing named
# files, yet `bun pm pack` still exited 0 (proved: a symlinked
# client/graph.tsx, a missing LICENSE or a missing shared/ each packed a
# silently incomplete tarball). Refuse by name instead. The named list
# covers the `OVERVIEW.*.md` glob in package.json "files" so a locale
# overview ships mode-checked like OVERVIEW.md itself (proved:
# OVERVIEW.fr.md at 0600 packed verbatim unchecked). OVERVIEW.md itself
# matches that glob too; listing it under both names only stats it twice.
command -v stat >/dev/null 2>&1 || { echo "pack: required tool 'stat' not found on PATH — refusing to pack without it" >&2; exit 127; }
missing=$({
  for d in client server shared assets; do
    [ -d "$d" ] || printf '%s (shipped directory missing)\n' "$d"
    [ -L "$d" ] && printf '%s (symlink, not a shipped regular file)\n' "$d"
  done
  for f in package.json paseo-plugin.json LICENSE README.md OVERVIEW.md index.client.tsx index.server.ts; do
    [ -f "$f" ] || printf '%s (shipped file missing)\n' "$f"
    [ -L "$f" ] && printf '%s (symlink, not a shipped regular file)\n' "$f"
  done
  shopt -s nullglob
  for f in OVERVIEW.*.md; do
    [ -L "$f" ] && printf '%s (symlink, not a shipped regular file)\n' "$f"
  done
  shopt -u nullglob
  # `find -type f` below skips symlinks, so a symlinked shipped source
  # vanished from the mode check and from the tarball with no refusal.
  # Only existing dirs reach find: a missing one already named above must
  # not fail this pipeline (pipefail + set -e would exit the assignment
  # silently instead of printing the refusal below).
  for d in client server shared assets; do
    [ -d "$d" ] || continue
    find "$d" -type l -print 2>/dev/null | while IFS= read -r f; do
      printf '%s (symlink, not a shipped regular file)\n' "$f"
    done
  done
})
if [ -n "$missing" ]; then
  echo 'pack: shipped inputs are missing or symlinks — packing them would silently ship an incomplete tarball; restore the tracked regular file and rerun:' >&2
  printf '%s\n' "$missing" >&2
  exit 1
fi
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
  echo 'pack: shipped files with a non-0644 mode — bun pm pack copies modes verbatim, so packing them would make the tarball depend on this host instead of the source; restore mode 0644 (e.g. chmod 0644 <file>) and rerun:' >&2
  printf '%s\n' "$offenders" >&2
  exit 1
fi
exec bun pm pack --ignore-scripts --gzip-level 9 "$@"
