#!/usr/bin/env bash
# Refuse any source line over 400 bytes (`bun run lint:lines`, also a gate step).
# Walks the whole tree except .git/, node_modules/, .scratch/, .gate/, $GATE_DIR and
# the generated server/art.ts.
set -euo pipefail
export LC_ALL=C TZ=UTC NODE_ENV=test
# Same rule as check.sh: 0 when unset, not digits, or past 2^53-1.
case "${SOURCE_DATE_EPOCH:-}" in ""|*[!0-9]*) export SOURCE_DATE_EPOCH=0 ;; *) export SOURCE_DATE_EPOCH ;; esac
if [ "$SOURCE_DATE_EPOCH" != "0" ]; then
  sde_norm="${SOURCE_DATE_EPOCH#"${SOURCE_DATE_EPOCH%%[^0]*}"}"
  [ -n "$sde_norm" ] || sde_norm=0
  if [ "${#sde_norm}" -gt 16 ] || { [ "${#sde_norm}" -eq 16 ] && [ "$sde_norm" -gt 9007199254740991 ]; }; then export SOURCE_DATE_EPOCH=0; fi
  unset sde_norm
fi
if [ ! -f package.json ] || [ ! -d tests ]; then
  echo 'lint:lines: must run from the repository root' >&2
  exit 1
fi
for tool in find sort awk mktemp grep stat xargs sed sleep; do
  command -v "$tool" >/dev/null 2>&1 || { echo "lint:lines: '$tool' not found on PATH" >&2; exit 1; }
done
if ! command -v bun >/dev/null 2>&1; then
  echo 'lint:lines: bun not found on PATH; install the version in .tool-versions' >&2
  exit 1
fi
# sed, not awk: a test replaces awk on PATH and expects one awk program here.
expected_bun=$(sed -n 's/^[[:space:]]*bun[[:space:]][[:space:]]*\([^[:space:]]*\).*/\1/p' .tool-versions 2>/dev/null | head -n 1)
case "$expected_bun" in
  *[!0-9.]*|'') echo "lint:lines: no bun version in .tool-versions (read '$expected_bun')" >&2; exit 1 ;;
esac
actual_bun=$(bun --version 2>/dev/null || echo missing)
if [ "$actual_bun" != "$expected_bun" ]; then
  echo "lint:lines: bun $actual_bun on PATH, need $expected_bun (.tool-versions)" >&2
  exit 1
fi
cap=400
# A path swapped to a fifo during the pass blocks awk forever, so the pass has a
# deadline. LINT_LINES_AWK_TIMEOUT overrides it, in seconds.
awk_timeout="${LINT_LINES_AWK_TIMEOUT:-120}"
# A leading 0 would read as octal, and a longer number could overflow.
if [[ ! $awk_timeout =~ ^[1-9][0-9]{0,8}$ ]]; then
  echo "lint:lines: LINT_LINES_AWK_TIMEOUT '$awk_timeout' must be whole seconds from 1 to 999999999, without a leading zero" >&2
  exit 1
fi
gate_dir="${GATE_DIR:-.gate}"
# find -path takes a glob and matches exactly, so any other shape prunes nothing or
# too much. Tab and newline would split the name list.
case "$gate_dir" in
  ""|"."|".."|./*|*/|*/*|*"\\"*|*" "*|*"*"*|*"?"*|*"["*|*$'\t'*|*$'\n'*)
    echo "lint:lines: GATE_DIR '$gate_dir' is not a single directory name" >&2
    exit 1 ;;
esac
line_find_err=$(mktemp "${TMPDIR:-/tmp}/lint-lines-find.XXXXXX")
awk_out_file=$(mktemp "${TMPDIR:-/tmp}/lint-lines-awk.XXXXXX")
awk_err_file=$(mktemp "${TMPDIR:-/tmp}/lint-lines-awkerr.XXXXXX")
trap 'rm -f "$line_find_err" "$awk_out_file" "$awk_err_file"' EXIT
# The prune below is by path, so a link or directory here would hide its contents.
if [ -e server/art.ts ] && { [ -L server/art.ts ] || [ ! -f server/art.ts ]; }; then
  echo 'lint:lines: server/art.ts is not a regular file' >&2
  exit 1
fi
# Lists symlinks too; the loop below refuses dangling ones. tests/bin/agy is the one
# source without a suffix.
discover_sources() {
  find . \( -path './.git' -o -path './node_modules' -o -path './.scratch' -o -path './.gate' -o -path "./$gate_dir" -o -path './server/art.ts' \) -prune -o \
    \( -type f -o -type l \) \
    \( -name '*.ts' -o -name '*.tsx' -o -name '*.js' -o -name '*.jsx' -o -name '*.mjs' -o -name '*.cjs' -o -name '*.mts' -o -name '*.cts' -o -name '*.sh' -o -name '*.yml' -o -name '*.yaml' -o -name '*.toml' -o -path './tests/bin/agy' \) \
    -print 2>"$line_find_err" \
    | LC_ALL=C sort -u
}
discover_status=0
discovered=$(discover_sources) || discover_status=$?
if [ "$discover_status" -ne 0 ]; then
  echo "lint:lines: discovery (find|sort) failed with exit $discover_status" >&2
  cat "$line_find_err" >&2
  exit 1
fi
all_files=""
while IFS= read -r f; do
  [ -n "$f" ] || continue
  if [ -L "$f" ] && [ ! -e "$f" ]; then
    echo "lint:lines: ${f#./} is a dangling symlink" >&2
    exit 1
  fi
  # -f follows links. awk would block on opening a fifo.
  if [ ! -f "$f" ]; then
    echo "lint:lines: ${f#./} is not a regular file" >&2
    exit 1
  fi
  if [ -n "$all_files" ]; then all_files="$all_files
$f"; else all_files="$f"; fi
done <<< "$discovered"
if [ -z "$all_files" ]; then
  echo 'lint:lines: no source files found' >&2
  exit 1
fi
# Under LC_ALL=C awk's length() counts bytes.
printf '%s\n' "$all_files" | while IFS= read -r f; do
  [ -n "$f" ] || continue
  if [ ! -r "$f" ]; then
    echo "lint:lines: ${f#./} is not readable" >&2
    exit 1
  fi
done || exit 1
# Fingerprint every file before and after the pass, so an edit during it refuses.
# ctime is included because mtime can be set back. %y and %z carry nanoseconds; %Y
# would miss a rewrite within the same second.
if stat -c '%d' -- . >/dev/null 2>&1; then
  fingerprint() {
    printf '%s\n' "$1" | xargs -d '\n' -r stat -c '%d %i %s %y %z' -- 2>/dev/null
  }
elif stat -f '%d' . >/dev/null 2>&1; then
  fingerprint() {
    # BSD xargs has no -d or -r.
    while IFS= read -r f; do
      [ -n "$f" ] || continue
      stat -f '%d %i %z %m %c' "$f" 2>/dev/null || return 1
    done <<< "$1"
  }
else
  echo "lint:lines: stat takes neither -c (GNU) nor -f (BSD)" >&2
  exit 1
fi
fp_expected=$(printf '%s\n' "$all_files" | grep -c -e .)
fingerprints_before=$(fingerprint "$all_files") || { echo "lint:lines: a source file changed before the check" >&2; exit 1; }
[ "$(printf '%s\n' "$fingerprints_before" | grep -c -e .)" = "$fp_expected" ] || { echo "lint:lines: a source file changed before the check" >&2; exit 1; }
# awk opens the files itself, so names never go through word splitting.
printf '%s\n' "$all_files" | awk -v cap="$cap" '
  {
    file = $0
    sub(/^\.\//, "", file)
    line_no = 0
    while ((r = (getline line < $0)) > 0) {
      line_no++
      n = length(line)
      if (n > cap) printf "%s:%d: %d bytes (cap %d)\n", file, line_no, n, cap
    }
    if (r < 0) { printf "lint:lines: %s is not readable\n", file > "/dev/stderr"; exit 1 }
    close($0)
  }
' >"$awk_out_file" 2>"$awk_err_file" &
awk_pid=$!
awk_deadline=$((SECONDS + awk_timeout))
# The sum wraps negative on int64 overflow. Judged from the stored value: SECONDS can
# tick between two reads.
if [ "$awk_deadline" -lt "$awk_timeout" ]; then
  kill "$awk_pid" 2>/dev/null || true
  wait "$awk_pid" 2>/dev/null || true
  echo "lint:lines: LINT_LINES_AWK_TIMEOUT '$awk_timeout' overflows from SECONDS=$SECONDS" >&2
  exit 1
fi
# Poll every 50 ms, or every second where sleep takes no fractions.
awk_tick=0.05
sleep "$awk_tick" 2>/dev/null || awk_tick=1
while kill -0 "$awk_pid" 2>/dev/null; do
  if [ "$SECONDS" -ge "$awk_deadline" ]; then
    kill "$awk_pid" 2>/dev/null || true
    wait "$awk_pid" 2>/dev/null || true
    echo "lint:lines: awk did not finish within ${awk_timeout}s" >&2
    exit 1
  fi
  sleep "$awk_tick"
done
awk_status=0
wait "$awk_pid" || awk_status=$?
violations=$(cat "$awk_out_file" "$awk_err_file")
if [ "$awk_status" -ne 0 ]; then
  printf '%s\n' "$violations" >&2
  echo 'lint:lines: awk failed' >&2
  exit 1
fi
if [ -n "$violations" ]; then
  printf '%s\n' "$violations" >&2
  echo "lint:lines: wrap the lines over $cap bytes" >&2
  exit 1
fi
# Walk again: a file added, removed or re-typed during the pass refuses.
: > "$line_find_err"
rediscover_status=0
rediscovered=$(discover_sources) || rediscover_status=$?
if [ "$rediscover_status" -ne 0 ]; then
  echo "lint:lines: discovery (find|sort) failed with exit $rediscover_status" >&2
  cat "$line_find_err" >&2
  exit 1
fi
if [ "$rediscovered" != "$discovered" ]; then
  echo 'lint:lines: the file list changed during the check' >&2
  exit 1
fi
fingerprints_after=$(fingerprint "$all_files") || { echo "lint:lines: a source file changed during the check" >&2; exit 1; }
if [ "$fingerprints_after" != "$fingerprints_before" ]; then
  # stat prints one line per file in list order, so line N is file N. A here-string:
  # awk exits early, and a pipe would then fail with SIGPIPE under pipefail.
  fp_changed=$(awk -v a="$fingerprints_after" 'BEGIN { n = split(a, l, "\n") } { if ($0 != l[NR]) { print NR; exit } }' <<<"$fingerprints_before")
  fp_name=$(printf '%s\n' "$all_files" | sed -n "${fp_changed:-1}p")
  echo "lint:lines: ${fp_name#./} changed during the check" >&2
  exit 1
fi
printf 'lint:lines: %s files checked, no line over %s bytes\n' "$fp_expected" "$cap"
