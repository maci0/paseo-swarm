#!/usr/bin/env bash
# Run shellcheck over every shell script in the tree (`bun run lint:shell`). Unlike the
# gate, which skips a missing shellcheck locally, this refuses. Scripts are found by
# shebang, with the same rules as scripts/check.sh; keep the two in step.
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
  echo 'lint:shell: must run from the repository root' >&2
  exit 1
fi
for tool in find sort grep awk mktemp stat sleep; do
  command -v "$tool" >/dev/null 2>&1 || { echo "lint:shell: '$tool' not found on PATH" >&2; exit 1; }
done
if ! command -v bun >/dev/null 2>&1; then
  echo 'lint:shell: bun not found on PATH; install the version in .tool-versions' >&2
  exit 1
fi
expected_bun=$(awk '$1 == "bun" { print $2; exit }' .tool-versions 2>/dev/null || true)
case "$expected_bun" in
  *[!0-9.]*|'') echo "lint:shell: no bun version in .tool-versions (read '$expected_bun')" >&2; exit 1 ;;
esac
actual_bun=$(bun --version 2>/dev/null || echo missing)
if [ "$actual_bun" != "$expected_bun" ]; then
  echo "lint:shell: bun $actual_bun on PATH, need $expected_bun (.tool-versions)" >&2
  exit 1
fi
gate_dir="${GATE_DIR:-.gate}"
# find -path takes a glob and matches exactly, so any other shape prunes nothing or
# too much. Tab and newline would split the name list.
case "$gate_dir" in
  ""|"."|".."|./*|*/|*/*|*"\\"*|*" "*|*"*"*|*"?"*|*"["*|*$'\t'*|*$'\n'*)
    echo "lint:shell: GATE_DIR '$gate_dir' is not a single directory name" >&2
    exit 1 ;;
esac
if ! command -v shellcheck >/dev/null 2>&1; then
  echo 'lint:shell: shellcheck not found on PATH; install shellcheck 0.10.0' >&2
  exit 1
fi
# Another release line has other rules than CI's 0.10.0.
shellcheck_version=$(shellcheck --version 2>/dev/null | awk '$1 == "version:" { print $2; exit }' || true)
if [ -z "$shellcheck_version" ]; then
  echo 'lint:shell: shellcheck --version printed no version; need 0.10.x' >&2
  exit 1
fi
case "$shellcheck_version" in
  0.10.*) ;;
  *)
    echo "lint:shell: shellcheck $shellcheck_version on PATH, need 0.10.x (CI has 0.10.0)" >&2
    exit 1 ;;
esac
shell_find_err=$(mktemp "${TMPDIR:-/tmp}/lint-shell-find.XXXXXX")
trap 'rm -f "$shell_find_err"' EXIT
# True when the interpreter after /bin/, or after env and its options, is sh, bash or
# zsh. Keep in step with scripts/check.sh.
is_shell_shebang() {
  local s_first="$1" s_rest="" s_tok="" s_i=0
  local -a s_toks=()
  case "$s_first" in
    '#!/bin/'*)
      s_rest="${s_first#'#!/bin/'}"
      s_tok="${s_rest%%[[:space:]]*}"
      case "$s_tok" in sh|bash|zsh) return 0 ;; *) return 1 ;; esac ;;
    '#!/usr/bin/env'*)
      s_rest="${s_first#'#!/usr/bin/env'}"
      case "$s_rest" in ''|[![:space:]]*) return 1 ;; esac
      read -ra s_toks <<< "$s_rest" || return 1
      while [ "$s_i" -lt "${#s_toks[@]}" ]; do
        s_tok="${s_toks[$s_i]}"
        case "$s_tok" in
          -S|--split-string) s_i=$((s_i + 1)) ;;
          -*)
            if [ "$s_tok" = "-" ]; then break; fi
            s_i=$((s_i + 1)) ;;
          *=*) s_i=$((s_i + 1)) ;;
          *) break ;;
        esac
      done
      [ "$s_i" -lt "${#s_toks[@]}" ] || return 1
      case "${s_toks[$s_i]}" in sh|bash|zsh) return 0 ;; *) return 1 ;; esac ;;
    *) return 1 ;;
  esac
}
# $1: file for find's errors. $2: "warn" prints a line per unusable file. $3:
# "unsorted" skips sort. An unusable file is still listed, so the caller refuses it.
discover_shell_files() {
  local err_file="$1" warn="$2" sorted="${3:-sorted}"
  if [ "$sorted" = unsorted ]; then
    find . \( -path './.git' -o -path './node_modules' -o -path './.scratch' -o -path './.gate' -o -path "./$gate_dir" \) -prune -o -type f -print 2>"$err_file"
  else
    find . \( -path './.git' -o -path './node_modules' -o -path './.scratch' -o -path './.gate' -o -path "./$gate_dir" \) -prune -o -type f -print 2>"$err_file" | LC_ALL=C sort -u
  fi | while IFS= read -r f; do
    [ -n "$f" ] || continue
    # The path may have changed type since find listed it; opening a fifo blocks.
    if [ ! -f "$f" ] || [ -L "$f" ]; then
      if [ "$warn" = warn ]; then
        printf 'lint:shell: %s is not a regular file\n' "${f#./}" >&2
      fi
      printf '%s\n' "${f#./}"
      continue
    fi
    if [ ! -r "$f" ]; then
      if [ "$warn" = warn ]; then
        printf 'lint:shell: %s is not readable\n' "${f#./}" >&2
      fi
      printf '%s\n' "${f#./}"
      continue
    fi
    # read fails on a last line without a newline but still fills the variable.
    first=""
    IFS= read -r first < "$f" 2>/dev/null || [ -n "$first" ] || continue
    if is_shell_shebang "$first"; then
      printf '%s\n' "${f#./}"
    fi
  done
}
shell_files=$(discover_shell_files "$shell_find_err" warn) || {
  echo 'lint:shell: could not list the shell scripts:' >&2
  cat "$shell_find_err" >&2
  exit 1
}
if printf '%s\n' "$shell_files" | while IFS= read -r f; do [ -n "$f" ] || continue; [ -r "$f" ] || exit 1; done; then :; else
  exit 1
fi
if [ -z "$shell_files" ]; then
  echo 'lint:shell: no shell scripts found' >&2
  exit 1
fi
shell_argv=()
while IFS= read -r f; do
  if [ -n "$f" ]; then shell_argv+=("$f"); fi
done <<< "$shell_files"
# A path swapped to a fifo during the pass blocks shellcheck forever, so the pass has a
# deadline. LINT_SHELL_TIMEOUT overrides it, in seconds.
shellcheck_timeout="${LINT_SHELL_TIMEOUT:-120}"
# A leading 0 would read as octal, and a longer number could overflow.
if [[ ! $shellcheck_timeout =~ ^[1-9][0-9]{0,8}$ ]]; then
  echo "lint:shell: LINT_SHELL_TIMEOUT '$shellcheck_timeout' must be whole seconds from 1 to 999999999, without a leading zero" >&2
  exit 1
fi
# Fingerprint every script before and after the pass, so an edit during it refuses.
# ctime is included because mtime can be set back.
if stat -c '%d' -- . >/dev/null 2>&1; then
  fingerprint_shell() {
    local -a fp_files=()
    local fp_f
    while IFS= read -r fp_f; do
      [ -n "$fp_f" ] || continue
      fp_files+=("$fp_f")
    done <<< "$1"
    [ "${#fp_files[@]}" -gt 0 ] || return 1
    stat -c '%d %i %s %y %z' -- "${fp_files[@]}" 2>/dev/null
  }
elif stat -f '%d' . >/dev/null 2>&1; then
  fingerprint_shell() {
    while IFS= read -r f; do
      [ -n "$f" ] || continue
      stat -f '%d %i %z %m %c' -- "$f" 2>/dev/null || return 1
    done <<< "$1"
  }
else
  echo "lint:shell: stat takes neither -c (GNU) nor -f (BSD)" >&2
  exit 1
fi
fp_expected=$(printf '%s\n' "$shell_files" | grep -c .)
fingerprints_before=$(fingerprint_shell "$shell_files") || {
  echo 'lint:shell: a script changed before the check' >&2
  exit 1
}
[ "$(printf '%s\n' "$fingerprints_before" | grep -c .)" = "$fp_expected" ] || {
  echo 'lint:shell: a script changed before the check' >&2
  exit 1
}
while IFS= read -r f; do
  [ -n "$f" ] || continue
  if [ ! -f "$f" ] || [ -L "$f" ]; then
    echo "lint:shell: $f is not a regular file" >&2
    exit 1
  fi
done <<< "$shell_files"
# The checker runs in its own process group. Stopping only the leader could leave a
# child holding stdout, and the caller would hang on the pipe.
shellcheck_pid=""
# TERM, KILL after about 2 s, give up after about 4 s, as stop_group in check.sh.
stop_shellcheck_group() {
  local tries=0 alive
  # A second signal must not interrupt the stop.
  trap '' INT TERM HUP QUIT
  if [ -n "${shellcheck_pid:-}" ]; then
    if kill -0 -- "-$shellcheck_pid" 2>/dev/null; then
      kill -TERM -- "-$shellcheck_pid" 2>/dev/null || kill -TERM "$shellcheck_pid" 2>/dev/null || true
      while [ "$tries" -lt 40 ]; do
        alive=0
        if kill -0 -- "-$shellcheck_pid" 2>/dev/null; then alive=1; fi
        [ "$alive" = 0 ] && break
        tries=$((tries + 1))
        if [ "$tries" = 20 ]; then
          kill -KILL -- "-$shellcheck_pid" 2>/dev/null || kill -KILL "$shellcheck_pid" 2>/dev/null || true
        fi
        sleep 0.1 2>/dev/null || sleep 1
      done
    fi
    shellcheck_pid=""
  fi
}
pending_signal=""
# Hold signals until shellcheck_pid is set.
trap 'pending_signal=130' INT
trap 'pending_signal=143' TERM
trap 'pending_signal=129' HUP
trap 'pending_signal=131' QUIT
trap 'stop_shellcheck_group; rm -f "$shell_find_err"' EXIT
set -m
shellcheck --severity=style "${shell_argv[@]}" &
shellcheck_pid=$!
set +m
if [ -n "$pending_signal" ]; then
  trap - INT TERM HUP QUIT
  stop_shellcheck_group
  exit "$pending_signal"
fi
trap 'stop_shellcheck_group; exit 130' INT
trap 'stop_shellcheck_group; exit 143' TERM
trap 'stop_shellcheck_group; exit 129' HUP
trap 'stop_shellcheck_group; exit 131' QUIT
# A signal between the check above and the new traps was only recorded.
if [ -n "$pending_signal" ]; then
  stop_shellcheck_group
  exit "$pending_signal"
fi
shellcheck_deadline=$((SECONDS + shellcheck_timeout))
# The sum wraps negative on int64 overflow. Judged from the stored value: SECONDS can
# tick between two reads.
if [ "$shellcheck_deadline" -lt "$shellcheck_timeout" ]; then
  stop_shellcheck_group
  echo "lint:shell: LINT_SHELL_TIMEOUT '$shellcheck_timeout' overflows from SECONDS=$SECONDS" >&2
  exit 1
fi
while kill -0 "$shellcheck_pid" 2>/dev/null; do
  if [ "$SECONDS" -ge "$shellcheck_deadline" ]; then
    stop_shellcheck_group
    echo "lint:shell: shellcheck did not finish within ${shellcheck_timeout}s" >&2
    exit 1
  fi
  sleep 1
done
shellcheck_status=0
wait "$shellcheck_pid" || shellcheck_status=$?
# Children can outlive the leader.
stop_shellcheck_group
if [ "$shellcheck_status" -ne 0 ]; then
  exit "$shellcheck_status"
fi
fingerprints_after=$(fingerprint_shell "$shell_files") || {
  echo 'lint:shell: a script changed during the check' >&2
  exit 1
}
if [ "$fingerprints_after" != "$fingerprints_before" ]; then
  echo 'lint:shell: a script changed during the check' >&2
  exit 1
fi
# Walk again, for a script added or removed meanwhile. Sorting after the filter this time
# also catches a sort that drops the same line on every run.
shell_rewalk_err=$(mktemp "${TMPDIR:-/tmp}/lint-shell-rewalk.XXXXXX")
trap 'rm -f "$shell_find_err" "$shell_rewalk_err"' EXIT
shell_rewalk=$(discover_shell_files "$shell_rewalk_err" quiet unsorted | LC_ALL=C sort -u) || {
  echo 'lint:shell: could not list the shell scripts again:' >&2
  cat "$shell_rewalk_err" >&2
  exit 1
}
rm -f "$shell_rewalk_err"
if [ "$shell_rewalk" != "$shell_files" ]; then
  echo 'lint:shell: the list of shell scripts changed between walks' >&2
  exit 1
fi
# The second walk takes time too, so an edit during it must also refuse.
fingerprints_final=$(fingerprint_shell "$shell_files") || {
  echo 'lint:shell: a script changed during the check' >&2
  exit 1
}
if [ "$fingerprints_final" != "$fingerprints_before" ]; then
  echo 'lint:shell: a script changed during the check' >&2
  exit 1
fi
printf 'lint:shell: %s scripts checked\n' "$(printf '%s\n' "$shell_files" | grep -c .)"
