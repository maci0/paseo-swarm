#!/usr/bin/env bash
# The merge gate (`bun run check`, also what CI runs). In order: biome lint, line
# cap, YAML and JSON syntax, art freshness, then typecheck and tests side by side,
# with shellcheck running beside everything after its discovery. Each step prints
# its wall time. Artifacts go to $GATE_DIR (default .gate/): the step logs,
# junit.xml, timings.json (per-file ms) and step-timings.txt.
# Exits nonzero when a step fails, and also when an artifact is missing, empty,
# disagrees with itself, or does not match the test files and declarations on disk.
# Root only: junit and timings name files by root-relative path.
if [ ! -f package.json ] || [ ! -d tests ] || [ ! -f server/art.ts ]; then
  echo "check: must run from the repository root" >&2
  exit 1
fi
set -euo pipefail
# CI's environment. React and react-query pick their build from NODE_ENV at import.
export LC_ALL=C TZ=UTC NODE_ENV=test
# Keep a caller's SOURCE_DATE_EPOCH; use 0 when it is unset, not digits, or past
# 2^53-1, where int64 and double parsers disagree. Leading zeros are stripped for
# the compare only.
case "${SOURCE_DATE_EPOCH:-}" in ""|*[!0-9]*) export SOURCE_DATE_EPOCH=0 ;; *) export SOURCE_DATE_EPOCH ;; esac
if [ "$SOURCE_DATE_EPOCH" != "0" ]; then
  sde_norm="${SOURCE_DATE_EPOCH#"${SOURCE_DATE_EPOCH%%[^0]*}"}"
  [ -n "$sde_norm" ] || sde_norm=0
  if [ "${#sde_norm}" -gt 16 ] || { [ "${#sde_norm}" -eq 16 ] && [ "$sde_norm" -gt 9007199254740991 ]; }; then export SOURCE_DATE_EPOCH=0; fi
  unset sde_norm
fi
# Every tool a verdict depends on. `date` and `sleep` are not listed: they only
# price and pace, and have fallbacks.
for tool in awk cksum find sort grep head sed tr wc; do
  command -v "$tool" >/dev/null 2>&1 || { echo "check: '$tool' not found on PATH" >&2; exit 1; }
done
# Seconds from stamp $1 to stamp $2 as "S.CC", or "unknown" for a stamp no clock
# here emits (not digits.digits, over 20 characters, over 12 integer digits) or a
# clock that went backwards. Wall figures never decide the verdict.
secs() {
  case "$1" in *[!0-9.]*|'') printf 'unknown'; return ;; esac
  case "$2" in *[!0-9.]*|'') printf 'unknown'; return ;; esac
  case "$1" in *.*.*) printf 'unknown'; return ;; esac
  case "$2" in *.*.*) printf 'unknown'; return ;; esac
  case "$1" in '.'|.*|*.) printf 'unknown'; return ;; esac
  case "$2" in '.'|.*|*.) printf 'unknown'; return ;; esac
  if [ "${#1}" -gt 20 ] || [ "${#2}" -gt 20 ]; then printf 'unknown'; return; fi
  # Bash integers, not awk: epoch microseconds pass 2^53. The difference is rounded
  # half up once, and seconds and nanoseconds stay apart so nothing overflows int64.
  local a_int a_frac b_int b_frac sec_diff frac_diff cs q num
  case "$1" in *.*) a_int=${1%%.*}; a_frac=${1#*.} ;; *) a_int=$1; a_frac="" ;; esac
  case "$2" in *.*) b_int=${2%%.*}; b_frac=${2#*.} ;; *) b_int=$2; b_frac="" ;; esac
  while [ "${#a_int}" -gt 1 ] && [ "${a_int#0}" != "$a_int" ]; do a_int=${a_int#0}; done
  while [ "${#b_int}" -gt 1 ] && [ "${b_int#0}" != "$b_int" ]; do b_int=${b_int#0}; done
  if [ "${#a_int}" -gt 12 ] || [ "${#b_int}" -gt 12 ]; then printf 'unknown'; return; fi
  a_frac="${a_frac}000000000"; a_frac="${a_frac:0:9}"
  b_frac="${b_frac}000000000"; b_frac="${b_frac:0:9}"
  sec_diff=$((10#$b_int - 10#$a_int))
  frac_diff=$((10#$b_frac - 10#$a_frac))
  if [ "$sec_diff" -lt 0 ] || { [ "$sec_diff" -eq 0 ] && [ "$frac_diff" -lt 0 ]; }; then printf 'unknown'; return; fi
  num=$((frac_diff + 5000000))
  q=$((num / 10000000))
  # Floor: bash division truncates toward zero.
  if [ "$num" -lt 0 ] && [ $((num % 10000000)) -ne 0 ]; then q=$((q - 1)); fi
  cs=$((sec_diff * 100 + q))
  printf '%d.%02d' $((cs / 100)) $((cs % 100))
}

# One timing line: label, start stamp, end stamp, note. The mode is on every line
# because figures from different build modes do not compare.
wall_line() {
  local fig
  fig=$(secs "$2" "$3")
  [ "$fig" = unknown ] || fig="${fig}s"
  printf '%s: %s wall mode=%s%s' "$1" "$fig" "$mode_label" "${4:+ ($4)}"
}
# Prints a timing line and keeps it for step-timings.txt.
step_lines=()
keep_line() {
  printf '%s\n' "$1"
  step_lines+=("$1")
}
# Runs a serial lint: label, then the command. A failure ends the gate.
lint_step() {
  local label="$1" start
  shift
  start=$(now_s)
  if ! "$@"; then
    echo "$label: FAILED" >&2
    exit 1
  fi
  keep_line "$(wall_line "$label" "$start" "$(now_s)")"
}

# An exit code as recorded, or "?" when it is not an unsigned integer.
rc_or_q() {
  case "$1" in *[!0-9]*|'') printf '?' ;; *) printf '%s' "$1" ;; esac
}

# A clock stamp, or nothing plus a note on stderr. EPOCHREALTIME needs bash 5; BSD
# date prints a literal "%N", so the fallback's shape is checked. Whole seconds are
# not accepted: they would read as a measured duration.
now_s() {
  if [ -n "${EPOCHREALTIME:-}" ]; then printf '%s' "$EPOCHREALTIME"; return; fi
  local stamp
  stamp=$(date +%s.%N 2>/dev/null) || stamp=""
  case "$stamp" in
    *[!0-9.]*|''|*.*.*|'.'|.*|*.) printf 'now_s: no readable clock, so no wall time\n' >&2 ;;
    *.*) printf '%s' "$stamp" ;;
    *) printf 'now_s: no readable clock, so no wall time\n' >&2 ;;
  esac
}
gate_start=$(now_s)
# bun does not enforce the version pins itself.
expected_bun=$(awk '$1 == "bun" { print $2; exit }' .tool-versions 2>/dev/null || true)
case "$expected_bun" in
  *[!0-9.]*|'') echo "check: no bun version in .tool-versions (read '$expected_bun')" >&2; exit 1 ;;
esac
actual_bun=$(bun --version 2>/dev/null || echo missing)
mode_label="bun-$actual_bun-$NODE_ENV"
if [ "$actual_bun" != "$expected_bun" ]; then
  echo "check: bun $actual_bun on PATH, need $expected_bun (.tool-versions)" >&2
  exit 1
fi
# Before anything that needs a dependency, so a fresh clone is told to install.
if [ ! -x node_modules/.bin/tsc ]; then
  echo 'check: dependencies not installed; run: bun install --frozen-lockfile --ignore-scripts' >&2
  exit 1
fi
if ! bun run lint; then
  echo 'check: biome lint failed' >&2
  exit 1
fi
# Shell discovery: every file in the tree whose first line is a shell shebang.
# find, not git ls-files, so uncommitted scripts and non-git checkouts are covered.
gate_dir="${GATE_DIR:-.gate}"
# find -path takes a glob and matches exactly: any other shape would prune nothing,
# or prune source directories. The lint scripts refuse the same shapes.
case "$gate_dir" in
  ""|"."|".."|./*|*/|*/*|*"\\"*|*" "*|*"*"*|*"?"*|*"["*)
    echo "check: GATE_DIR '$gate_dir' is not a single directory name" >&2
    exit 1 ;;
esac
shell_start=$(now_s)
# Unreadable paths must refuse, not drop out of the list, so find's errors are kept.
shell_find_err="$gate_dir/.shell-find.err.$$"
mkdir -p "$gate_dir" 2>/dev/null || { echo "check: cannot create $gate_dir" >&2; exit 1; }
trap 'rm -f "$shell_find_err"' EXIT
: >"$shell_find_err" || { echo "check: cannot write $shell_find_err" >&2; exit 1; }
# True when the interpreter (after env's options and assignments) is exactly sh,
# bash or zsh. Keep identical to the copy in scripts/lint-shell.sh.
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
shell_files=$(find . \( -path './.git' -o -path './node_modules' -o -path './.scratch' -o -path './.gate' -o -path "./$gate_dir" \) -prune -o -type f -print 2>"$shell_find_err" | while IFS= read -r f; do
  [ -n "$f" ] || continue
  if [ ! -r "$f" ]; then
    printf 'check: %s is not readable\n' "${f#./}" >&2
    printf '%s\n' "${f#./}"
    continue
  fi
  # `read` fails on a last line without a newline but still fills `first`.
  first=""
  IFS= read -r first < "$f" 2>/dev/null || [ -n "$first" ] || continue
  if is_shell_shebang "$first"; then
    printf '%s\n' "${f#./}"
  fi
done | LC_ALL=C sort -u) || {
  echo 'check: could not list the shell scripts:' >&2
  cat "$shell_find_err" >&2
  exit 1
}
# The pipeline above ran in a subshell: turn its unreadable-file notes into a refusal.
if printf '%s\n' "$shell_files" | while IFS= read -r f; do [ -n "$f" ] || continue; [ -r "$f" ] || exit 1; done; then :; else
  exit 1
fi
rm -f "$shell_find_err" 2>/dev/null || true
if [ -z "$shell_files" ]; then
  echo 'check: no shell scripts found' >&2
  exit 1
fi
shell_argv=()
while IFS= read -r f; do
  if [ -n "$f" ]; then shell_argv+=("$f"); fi
done <<< "$shell_files"
shell_files_n="${#shell_argv[@]}"
# The run starts before the gate lock is held, so it writes names private to this
# process; publish_shell_verdict moves them to the fixed names under the lock.
shell_log_priv="$gate_dir/.shellcheck.log.$$"
shell_rc_priv="$gate_dir/.shellcheck.rc.$$"
shell_end_priv="$gate_dir/.shellcheck.end.$$"
shell_log="$shell_log_priv"
shell_rc_file="$shell_rc_priv"
shell_end_file="$shell_end_priv"
shell_pid=""
shell_state=""
if command -v shellcheck >/dev/null 2>&1; then
  # CI's version: another one has a different rule set.
  shellcheck_version=$(shellcheck --version 2>/dev/null | awk '$1 == "version:" { print $2; exit }' || true)
  case "$shellcheck_version" in
    0.10.*) ;;
    '')
      echo "check: could not read the shellcheck version; need 0.10.x" >&2
      exit 1 ;;
    *)
      echo "check: shellcheck $shellcheck_version on PATH, need 0.10.x" >&2
      exit 1 ;;
  esac
  shell_state=run
  : >"$shell_log" || { echo "check: cannot write $shell_log" >&2; exit 1; }
  rm -f "$shell_rc_file" "$shell_end_file"
  # Until shell_pid is set a signal could not stop the run: record it, and act on it
  # where the real traps are armed below.
  pending_signal=""
  trap 'pending_signal=130' INT
  trap 'pending_signal=143' TERM
  trap 'pending_signal=129' HUP
  trap 'pending_signal=131' QUIT
  # The EXIT stop while the lock is not held. Same loop as stop_group below.
  stop_early_shellcheck() {
    local tries=0 alive
    # A second signal must not interrupt the stop.
    trap '' INT TERM HUP QUIT
    if [ -n "${shell_pid:-}" ]; then
      kill -TERM -- "-$shell_pid" 2>/dev/null || kill -TERM "$shell_pid" 2>/dev/null || true
      while [ "$tries" -lt 40 ]; do
        alive=0
        if kill -0 -- "-$shell_pid" 2>/dev/null; then alive=1; fi
        [ "$alive" = 0 ] && break
        tries=$((tries + 1))
        if [ "$tries" = 20 ]; then
          kill -KILL -- "-$shell_pid" 2>/dev/null || kill -KILL "$shell_pid" 2>/dev/null || true
        fi
        sleep 0.1 2>/dev/null || sleep 1
      done
      shell_pid=""
    fi
    # Left when the gate refuses before publishing. The names carry this pid, so
    # nothing would reuse or remove them.
    rm -f "$shell_log_priv" "$shell_rc_priv" "$shell_end_priv" 2>/dev/null || true
  }
  trap 'stop_early_shellcheck' EXIT
  # Own process group, so the stop reaches shellcheck and not only the wrapper.
  set -m
  # `|| step_rc=$?`: under set -e a bare failure would exit before the rc is written.
  { step_rc=0; shellcheck --severity=style "${shell_argv[@]}" >"$shell_log" 2>&1 || step_rc=$?; echo "$step_rc" >"$shell_rc_file" || true; now_s >"$shell_end_file" || true; } &
  shell_pid=$!
  set +m
elif [ -n "${CI:-}" ]; then
  shell_state=missing_ci
else
  shell_state=skipped
fi

lint_step lint:lines bash scripts/lint-lines.sh
lint_step lint:yaml bun scripts/lint-yaml.ts
lint_step lint:json bun scripts/lint-json.ts

mkdir -p "$gate_dir"
# One gate per $gate_dir: the artifacts and server/art.ts are shared paths. mkdir is
# the atomic claim (macOS has no flock). A killed gate leaves its lock behind, and
# the next run reclaims it when the recorded pid is no longer a gate.
gate_lock="$gate_dir/.lock"
# Reclaiming takes several steps, so it has its own mutex. A gate killed while
# holding that mutex leaves it for a person to remove.
gate_reclaim_lock="$gate_dir/.lock.reclaim"
# True when pid $1 is another running gate. A killed gate's pid can belong to any
# process by now, so its command line is checked; without a usable ps a live pid counts.
gate_is_running() {
  local args
  if [ "$1" = "$$" ] || ! kill -0 "$1" 2>/dev/null; then return 1; fi
  args=$(ps -p "$1" -o args= 2>/dev/null) || return 0
  case "$args" in ''|*check.sh*) return 0 ;; *) return 1 ;; esac
}
if ! mkdir "$gate_lock" 2>/dev/null; then
  lock_pid=$(cat "$gate_lock/pid" 2>/dev/null || echo "")
  case "$lock_pid" in *[!0-9]*|'')
    echo "check: $gate_lock has no pid; remove it if no gate is running" >&2
    exit 1 ;;
  esac
  if gate_is_running "$lock_pid"; then
    echo "check: another gate (pid $lock_pid) is already running in $gate_dir" >&2
    exit 1
  fi
  mkdir "$gate_reclaim_lock" 2>/dev/null || { echo "check: $gate_reclaim_lock is held; remove it if no gate is running" >&2; exit 1; }
  # Re-read under the mutex: the lock may have changed hands since.
  reclaim_pid=$(cat "$gate_lock/pid" 2>/dev/null || echo "")
  case "$reclaim_pid" in *[!0-9]*|'')
    rmdir "$gate_reclaim_lock" 2>/dev/null || true
    echo "check: $gate_lock has no pid; remove it if no gate is running" >&2
    exit 1 ;;
  esac
  if gate_is_running "$reclaim_pid"; then
    rmdir "$gate_reclaim_lock" 2>/dev/null || true
    echo "check: another gate (pid $reclaim_pid) is already running in $gate_dir" >&2
    exit 1
  fi
  # Move it aside, then check it is still the dead gate's. If it was a live gate's,
  # put it back.
  if mv "$gate_lock" "$gate_lock.stale.$$" 2>/dev/null; then
    claimed_pid=$(cat "$gate_lock.stale.$$/pid" 2>/dev/null || echo "")
    if [ "$claimed_pid" = "$reclaim_pid" ]; then
      rm -rf "$gate_lock.stale.$$"
      rm -f "$gate_dir"/.shellcheck.*."$reclaim_pid"
      if mkdir "$gate_lock" 2>/dev/null; then
        rmdir "$gate_reclaim_lock" 2>/dev/null || true
      else
        rmdir "$gate_reclaim_lock" 2>/dev/null || true
        echo "check: another gate took $gate_lock" >&2
        exit 1
      fi
    elif mkdir "$gate_lock" 2>/dev/null; then
      # Restored through mkdir: mv onto an existing directory would nest inside it.
      cat "$gate_lock.stale.$$/pid" >"$gate_lock/pid" 2>/dev/null || true
      rm -rf "$gate_lock.stale.$$" 2>/dev/null || true
      rmdir "$gate_reclaim_lock" 2>/dev/null || true
      echo "check: another gate took $gate_lock" >&2
      exit 1
    else
      rm -rf "$gate_lock.stale.$$" 2>/dev/null || true
      rmdir "$gate_reclaim_lock" 2>/dev/null || true
      echo "check: another gate took $gate_lock" >&2
      exit 1
    fi
  else
    rmdir "$gate_reclaim_lock" 2>/dev/null || true
    echo "check: another gate took $gate_lock" >&2
    exit 1
  fi
fi
# link() publishes the pid complete, so no other gate can read an empty pid file.
# The plain write is for filesystems without hard links.
publish_lock_pid() {
  local tmp_pid="$gate_lock/.pid.tmp.$$"
  printf '%s\n' "$$" >"$tmp_pid" 2>/dev/null || return 1
  ln "$tmp_pid" "$gate_lock/pid" 2>/dev/null || printf '%s\n' "$$" >"$gate_lock/pid" 2>/dev/null || { rm -f "$tmp_pid" 2>/dev/null || true; return 1; }
  rm -f "$tmp_pid" 2>/dev/null || true
}
# Release by moving the lock aside and checking the pid: a check followed by rm
# could delete the lock of a gate that took over in between.
release_lock() {
  local trash="$gate_lock.stale.$$" held=""
  if mv "$gate_lock" "$trash" 2>/dev/null; then
    held=$(cat "$trash/pid" 2>/dev/null || true)
    # An empty pid is ours too: publishing failed, and nobody reclaims an empty lock.
    if [ "$held" = "$$" ] || [ -z "$held" ]; then
      rm -rf "$trash"
    elif mkdir "$gate_lock" 2>/dev/null; then
      cat "$trash/pid" >"$gate_lock/pid" 2>/dev/null || true
      rm -rf "$trash" 2>/dev/null || true
    else
      rm -rf "$trash" 2>/dev/null || true
    fi
  fi
  return 0
}
# stop_early_shellcheck exists only when shellcheck was started.
stop_shellcheck() {
  declare -F stop_early_shellcheck >/dev/null 2>&1 && stop_early_shellcheck
  return 0
}
# Before publishing the pid, so a failed publish releases the lock.
trap 'stop_shellcheck; release_lock' EXIT
publish_lock_pid || { echo "check: could not write the pid into $gate_lock" >&2; exit 1; }
# Call after the run is reaped. A failed move refuses: the fixed names may hold an
# earlier run's passing rc.
publish_shell_verdict() {
  if ! mv -f "$shell_log_priv" "$gate_dir/shellcheck.log" 2>/dev/null; then
    printf 'check: could not publish the shellcheck log\n' >&2
    return 1
  fi
  if ! mv -f "$shell_rc_priv" "$gate_dir/shellcheck.rc" 2>/dev/null; then
    printf 'check: could not publish the shellcheck exit code\n' >&2
    return 1
  fi
  if ! mv -f "$shell_end_priv" "$gate_dir/shellcheck.end" 2>/dev/null; then
    printf 'check: could not publish the shellcheck end stamp\n' >&2
    return 1
  fi
  shell_log="$gate_dir/shellcheck.log"
  shell_rc_file="$gate_dir/shellcheck.rc"
  shell_end_file="$gate_dir/shellcheck.end"
}
# The lock is held: drop the previous run's shellcheck files when there is no run
# to replace them.
if [ "$shell_state" = run ]; then
  :
else
  rm -f "$gate_dir/shellcheck.rc" "$gate_dir/shellcheck.end" "$gate_dir/shellcheck.log"
fi
tsc_pid=""
test_pid=""
regen_pid=""
# Stop a step's whole process group: TERM, KILL after about 2 s, give up after about
# 4 s (a process in uninterruptible sleep cannot be killed). The group is polled
# because bun children can outlive the wrapper, and would keep writing artifacts
# after the lock is released. Not a wait, which could block; bash reaps the wrapper itself.
stop_group() {
  local p="$1" tries=0 alive
  [ -n "$p" ] || return 0
  [ -n "${stop_group_active:-}" ] && return 0
  # A second signal must not interrupt the stop.
  trap '' INT TERM HUP QUIT
  stop_group_active=1
  kill -TERM -- "-$p" 2>/dev/null || kill -TERM "$p" 2>/dev/null || true
  while [ "$tries" -lt 40 ]; do
    alive=0
    if kill -0 -- "-$p" 2>/dev/null; then alive=1; fi
    [ "$alive" = 0 ] && break
    tries=$((tries + 1))
    if [ "$tries" = 20 ]; then
      kill -KILL -- "-$p" 2>/dev/null || kill -KILL "$p" 2>/dev/null || true
    fi
    sleep 0.1 2>/dev/null || sleep 1
  done
  stop_group_active=""
}
stop_steps() {
  stop_group "$regen_pid"
  stop_group "$tsc_pid"
  stop_group "$test_pid"
  stop_group "$shell_pid"
}
trap 'stop_steps; exit 130' INT
trap 'stop_steps; exit 143' TERM
trap 'stop_steps; exit 129' HUP
trap 'stop_steps; exit 131' QUIT
# A signal recorded while shellcheck was starting.
if [ -n "${pending_signal:-}" ]; then stop_steps; exit "$pending_signal"; fi
tsc_log="$gate_dir/typecheck.log"
test_log="$gate_dir/test.log"
junit="$gate_dir/junit.xml"
timings="$gate_dir/timings.json"
: >"$tsc_log"; : >"$test_log"
# The previous timings.json lets bun start the slowest files first. It is input to
# the scheduler, never evidence: the checks below need fresh entries. bun fails on a
# malformed file and carries over keys of deleted tests, so either drops the file.
if [ -s "$timings" ]; then
  timings_err_file="$gate_dir/timings.err"
  if timings_checked=$(bun scripts/validate-timings.ts "$timings" 2>"$timings_err_file") && [ "${timings_checked%%$'\n'*}" = "OK" ]; then
    stale_keys=""
    # Drop the leading "OK" line.
    timing_keys="${timings_checked#*$'\n'}"
    [ "$timing_keys" != "$timings_checked" ] || timing_keys=""
    while IFS= read -r k || [ -n "$k" ]; do
      [ -n "$k" ] || continue
      case "$k" in tests/*) ;; *) stale_keys="$stale_keys $k"; continue ;; esac
      if [ ! -f "$k" ]; then stale_keys="$stale_keys $k"; fi
    done <<< "$timing_keys"
    if [ -n "$stale_keys" ]; then
      rm -f "$timings"
      printf 'timings: dropped %s, which names missing files:%s\n' "$timings" "$stale_keys" >&2
    else
      printf 'timings: starting the slowest files first, from %s\n' "$timings"
    fi
  else
    timings_reason=$(head -n 1 "$timings_err_file" 2>/dev/null || true)
    rm -f "$timings"
    printf 'timings: dropped %s: %s\n' "$timings" "${timings_reason:-not valid}" >&2
  fi
else
  printf 'timings: no %s yet\n' "$timings"
fi
rm -f "$junit" \
  "$gate_dir/typecheck.rc" "$gate_dir/typecheck.end" \
  "$gate_dir/test.rc" "$gate_dir/test.end" "$gate_dir/regen-art.rc"

# Regenerating server/art.ts from assets/art/ must change nothing. Compared by
# checksum, so uncommitted but correct art passes and git is not needed.
regen_start=$(now_s)
art_before=$(cksum server/art.ts) || { echo 'check: could not checksum server/art.ts' >&2; exit 1; }
# Own process group, so a signal to the gate also stops bun.
set -m
# The exit code goes through a file, because the group is polled and never waited for.
regen_rc_file="$gate_dir/regen-art.rc"
# Hold signals until regen_pid is set, as for shellcheck.
regen_saved_traps=$(trap)
regen_pending_signal=""
trap 'regen_pending_signal=130' INT
trap 'regen_pending_signal=143' TERM
trap 'regen_pending_signal=129' HUP
trap 'regen_pending_signal=131' QUIT
{ step_rc=0; bun run regen:art >"$gate_dir/regen-art.log" 2>&1 || step_rc=$?; echo "$step_rc" >"$regen_rc_file" || true; } &
regen_pid=$!
eval "$regen_saved_traps"
if [ -n "$regen_pending_signal" ]; then stop_steps; exit "$regen_pending_signal"; fi
regen_rc=0
regen_tries=0
# Wait for the group, not only the wrapper. When the wrapper is dead and children
# remain, stop them on stop_group's schedule.
while kill -0 -- "-$regen_pid" 2>/dev/null; do
  if ! kill -0 "$regen_pid" 2>/dev/null; then
    if [ "$regen_tries" -eq 0 ]; then
      kill -TERM -- "-$regen_pid" 2>/dev/null || true
    fi
    regen_tries=$((regen_tries + 1))
    if [ "$regen_tries" -eq 20 ]; then
      kill -KILL -- "-$regen_pid" 2>/dev/null || kill -KILL "$regen_pid" 2>/dev/null || true
    fi
    if [ "$regen_tries" -ge 40 ]; then break; fi
  fi
  sleep 0.1 2>/dev/null || sleep 1
done
if [ -f "$regen_rc_file" ]; then
  regen_rc=$(cat "$regen_rc_file" 2>/dev/null || echo 1)
  case "$regen_rc" in *[!0-9]*|'') regen_rc=1 ;; esac
else
  # The wrapper was killed before it recorded an exit code.
  regen_rc=1
fi
regen_pid=""
set +m
if [ "$regen_rc" -ne 0 ]; then
  echo "check: regen:art failed" >&2
  cat "$gate_dir/regen-art.log" >&2
  exit 1
fi
art_after=$(cksum server/art.ts) || { echo 'check: could not checksum server/art.ts' >&2; exit 1; }
if [ "$art_before" != "$art_after" ]; then
  echo 'check: server/art.ts does not match assets/art/; run bun run regen:art and commit it' >&2
  exit 1
fi
keep_line "$(wall_line 'art regen' "$regen_start" "$(now_s)")"

# Typecheck and tests, each in its own process group; signals are held until both
# pids are set.
set -m
pending_signal=""
trap 'pending_signal=130' INT
trap 'pending_signal=143' TERM
trap 'pending_signal=129' HUP
trap 'pending_signal=131' QUIT
tsc_start=$(now_s)
{ step_rc=0; bun run typecheck >"$tsc_log" 2>&1 || step_rc=$?; echo "$step_rc" >"$gate_dir/typecheck.rc" || true; now_s >"$gate_dir/typecheck.end" || true; } &
tsc_pid=$!

test_start=$(now_s)
# 30 s per test: on a busy host the 5 s default kills tests that only wait for a CPU.
{ step_rc=0; bun test --parallel --isolate --timeout 30000 \
    --reporter=junit --reporter-outfile="$junit" \
    --timings="$timings" --update-timings \
    >"$test_log" 2>&1 || step_rc=$?; echo "$step_rc" >"$gate_dir/test.rc" || true; now_s >"$gate_dir/test.end" || true; } &
test_pid=$!
trap 'stop_steps; exit 130' INT
trap 'stop_steps; exit 143' TERM
trap 'stop_steps; exit 129' HUP
trap 'stop_steps; exit 131' QUIT
if [ -n "$pending_signal" ]; then stop_steps; exit "$pending_signal"; fi

# A failed wait fails the step even when its rc file says 0.
wait "$tsc_pid" || { printf 'check: typecheck did not finish cleanly\n' >&2; printf '1\n' >"$gate_dir/typecheck.rc"; }
wait "$test_pid" || { printf 'check: tests did not finish cleanly\n' >&2; printf '1\n' >"$gate_dir/test.rc"; }
shell_rc=1
shell_end=""
if [ "$shell_state" = run ]; then
  wait "$shell_pid" || { printf 'check: shellcheck did not finish cleanly\n' >&2; printf '1\n' >"$shell_rc_file"; }
  shell_pid=""
  publish_shell_verdict || exit 1
  shell_rc=$(cat "$shell_rc_file" 2>/dev/null || echo 1)
  shell_end=$(cat "$shell_end_file" 2>/dev/null || echo "")
  case "$shell_rc" in *[!0-9]*|'') shell_rc=1 ;; esac
  [ "${#shell_rc}" -le 3 ] || shell_rc=1
fi
tsc_rc=$(cat "$gate_dir/typecheck.rc" 2>/dev/null || echo 1)
# A missing end stamp stays empty and prints as "unknown".
tsc_end=$(cat "$gate_dir/typecheck.end" 2>/dev/null || echo "")
test_rc=$(cat "$gate_dir/test.rc" 2>/dev/null || echo 1)
test_end=$(cat "$gate_dir/test.end" 2>/dev/null || echo "")

# The steps overlap: these figures show growth and never decide the verdict.
keep_line "$(wall_line typecheck "$tsc_start" "$tsc_end" "concurrent, exit $(rc_or_q "$tsc_rc")")"
keep_line "$(wall_line tests "$test_start" "$test_end" "concurrent, exit $(rc_or_q "$test_rc")")"
if [ "$shell_state" = run ]; then
  keep_line "$(wall_line shellcheck "$shell_start" "$shell_end" "concurrent, exit $(rc_or_q "$shell_rc"), $shell_files_n scripts")"
elif [ "$shell_state" = missing_ci ]; then
  keep_line "shellcheck: SKIPPED ($shell_files_n scripts)"
  echo 'check: shellcheck is missing in CI' >&2
  shell_rc=1
else
  # A skip passes locally and says so. CI refuses it.
  keep_line "shellcheck: SKIPPED (not installed; CI checks these $shell_files_n scripts)"
  shell_rc=0
fi

# Before the logs are printed: printing them is gate time too.
verdict_start=$(now_s)
echo '--- typecheck output ---'
cat "$tsc_log"
echo '--- test output ---'
cat "$test_log"
if [ "$shell_state" = run ] && [ -s "$shell_log" ]; then
  echo '--- shellcheck output ---'
  cat "$shell_log"
fi
# No log, no pass: everything below fails the gate on missing or inconsistent
# artifacts. tests/render.test.ts runs the script from this line on over planted
# faults.
#
# Exact sum of the counts on stdin. "overflow" for a count or total no real run has;
# it equals no digit string, so callers refuse it. awk would round past 2^53.
sum_counts() {
  local s=0 n=""
  # The || keeps a last line without a newline.
  while IFS= read -r n || [ -n "$n" ]; do
    if [ -n "$n" ]; then
      case "$n" in *[!0-9]*) printf 'overflow'; return ;; esac
      if [ "${#n}" -gt 18 ]; then printf 'overflow'; return; fi
      s=$((s + 10#$n))
      if [ "$s" -lt 0 ]; then printf 'overflow'; return; fi
    fi
    n=""
  done
  printf '%s' "$s"
}
[ -s "$tsc_log" ] || { printf 'check: the typecheck log is empty\n' >&2; tsc_rc=1; }
[ -s "$test_log" ] || { printf 'check: the test log is empty\n' >&2; test_rc=1; }
# One grep for the four checks that follow. Failures and skips decide even when the
# test step's exit code was lost.
junit_lanes=""
if [ -s "$junit" ]; then
  junit_lanes=$(grep -E '<testsuites[^>]*tests="[1-9][0-9]*"|(failures|errors)="[1-9][0-9]*"|skipped="[1-9][0-9]*"|<skipped[[:space:]/>]' "$junit" 2>/dev/null || true)
fi
lane_root=0
lane_fail=0
lane_skip_attr=0
lane_skip_elem=0
while IFS= read -r jl_line || [ -n "$jl_line" ]; do
  [ -n "$jl_line" ] || continue
  case "$jl_line" in
    *"<testsuites"*tests=\"[1-9]*) lane_root=1 ;;
  esac
  case "$jl_line" in
    *failures=\"[1-9]*|*errors=\"[1-9]*) lane_fail=1 ;;
  esac
  case "$jl_line" in
    *skipped=\"[1-9]*) lane_skip_attr=1 ;;
  esac
  case "$jl_line" in
    *"<skipped "*|*"<skipped/"*|*"<skipped>"*) lane_skip_elem=1 ;;
    *"<skipped	"*) lane_skip_elem=1 ;;
  esac
done <<< "$junit_lanes"
if [ ! -s "$junit" ]; then
  printf 'check: junit.xml is empty\n' >&2
  test_rc=1
elif [ "$lane_root" = 0 ]; then
  # Only the root total counts: a suite's own count can hide an empty run.
  printf 'check: junit reports zero tests\n' >&2
  test_rc=1
elif [ "$lane_fail" = 1 ]; then
  printf 'check: tests failed\n' >&2
  test_rc=1
elif [ "$lane_skip_attr" = 1 ]; then
  printf 'check: tests were skipped\n' >&2
  test_rc=1
elif [ "$lane_skip_elem" = 1 ]; then
  # bun writes this element together with a skipped= count; alone it is inconsistent.
  printf 'check: junit has <skipped> elements but no skipped count\n' >&2
  test_rc=1
fi
unset jl_line lane_root lane_fail lane_skip_attr lane_skip_elem
# The root total, the per-suite counts and the testcase rows must agree.
junit_suite_names=""
if [ -s "$junit" ]; then
  junit_counts=$(grep -o '<testsuite [^>]*>' "$junit" 2>/dev/null || true)
  # The space ends the element name, so "<testcaseX" is not a case.
  junit_cases=$(grep -o '<testcase [^>]*>' "$junit" 2>/dev/null || true)
  junit_case_spaced_n=$(printf '%s\n' "$junit_cases" | grep -c '^<testcase ' || true)
  junit_suite_names=$(printf '%s\n' "$junit_counts" | grep -o 'testsuite name="[^"]*"' || true)
  zero_suites=$(printf '%s\n' "$junit_counts" | grep -E 'tests="0"' || true)
  if [ -n "$zero_suites" ]; then
    printf 'check: zero tests ran in:\n%s\n' "$zero_suites" >&2
    test_rc=1
  fi
  root_tests=$(grep -o '<testsuites[^>]*>' "$junit" 2>/dev/null | head -n 1 | grep -o 'tests="[0-9]*"' | grep -o '[0-9]*' || true)
  case_n=$junit_case_spaced_n
  case "$root_tests" in *[!0-9]*|'') root_tests=unreadable ;; esac
  case "$case_n" in *[!0-9]*|'') case_n=unreadable ;; esac
  if [ "$root_tests" = unreadable ] || [ "$case_n" = unreadable ] || [ "$root_tests" != "$case_n" ]; then
    printf 'check: junit tests=%s disagrees with its %s testcase elements\n' "$root_tests" "$case_n" >&2
    test_rc=1
  fi
  suite_tests=$(printf '%s\n' "$junit_counts" | grep -o 'tests="[0-9]*"' | grep -o '[0-9]*' || true)
  if [ -z "$suite_tests" ]; then
    printf 'check: junit suites have no tests= counts\n' >&2
    test_rc=1
  else
    suite_sum=$(printf '%s\n' "$suite_tests" | sum_counts)
    if [ "$root_tests" != unreadable ] && [ "$suite_sum" != "$root_tests" ]; then
      printf 'check: junit suite counts add up to %s, which disagrees with tests=%s\n' "$suite_sum" "$root_tests" >&2
      test_rc=1
    fi
  fi
fi
# Every test file on disk must be in junit and timings, and neither may name another
# file. A worker that crashes, or a file whose import fails, leaves no suite while
# the other files still report a passing run.
test_find_err="$gate_dir/.test-find.err.$$"
: >"$test_find_err" || test_find_err=""
# The names `bun test` discovers. grep's status 1 is "no match", handled below.
test_files=$(find tests -type f 2>"${test_find_err:-/dev/null}" \
  | { grep -E '[._](test|spec)\.([cm]?[jt]s|[jt]sx)$' || [ "$?" -eq 1 ]; } | LC_ALL=C sort) || {
  printf 'check: could not list the test files\n' >&2
  test_rc=1
}
if [ -n "$test_find_err" ] && [ -s "$test_find_err" ]; then
  printf 'check: find could not read:\n' >&2
  cat "$test_find_err" >&2
  test_rc=1
fi
if [ -n "$test_find_err" ]; then rm -f "$test_find_err" 2>/dev/null || true; fi
if [ -z "$test_files" ]; then
  printf 'check: no test files found under tests/\n' >&2
  test_rc=1
fi
# Files with a positive time. bun rounds under 0.5 ms to 0, which is refused below.
timed_files=$(grep -o '"tests/[^"]*"[[:space:]]*:[[:space:]]*[1-9][0-9]*' "$timings" 2>/dev/null | sed 's/^"//; s/"[[:space:]]*:[[:space:]]*[1-9][0-9]*$//' || true)
all_timing_keys=$(grep -o '"tests/[^"]*"[[:space:]]*:' "$timings" 2>/dev/null | sed 's/^"//; s/"[[:space:]]*:$//' || true)
# awk reads each list after a sentinel line. The names go to stdout because a
# variable set inside a pipeline does not reach this shell.
missing_files=$({
  printf '%s\n' "suite-sentinel"
  printf '%s\n' "$junit_suite_names"
  printf '%s\n' "timing-sentinel"
  printf '%s\n' "$timed_files"
  printf '%s\n' "disk-sentinel"
  printf '%s\n' "$test_files"
} | awk '
  $0 == "suite-sentinel" { phase = 1; next }
  $0 == "timing-sentinel" { phase = 2; next }
  $0 == "disk-sentinel" { phase = 3; next }
  phase == 1 && $0 != "" { suite[$0] = 1; next }
  phase == 2 && $0 != "" { timed[$0] = 1; next }
  phase == 3 && $0 != "" {
    hs = ("testsuite name=\"" $0 "\"" in suite)
    ht = ($0 in timed)
    if (!hs && !ht) { printf "check: %s absent from junit and timings: its tests did not run\n", $0 > "/dev/stderr"; print $0 }
    else if (!hs) { printf "check: %s absent from junit: its tests did not run\n", $0 > "/dev/stderr"; print $0 }
    else if (!ht) { printf "check: %s absent from timings: its tests did not run\n", $0 > "/dev/stderr"; print $0 }
  }' ) || { missing_files=failed; echo "check: awk failed on the missing-files check" >&2; }
[ -z "$missing_files" ] || test_rc=1
# The reverse: names in the artifacts that are not test files on disk.
phantom_files=$({
  printf '%s\n' "disk-sentinel"
  printf '%s\n' "$test_files"
  printf '%s\n' "cand-sentinel"
  {
    printf '%s\n' "$junit_suite_names" | sed 's/^testsuite name="//; s/"$//' || true
    printf '%s\n' "$all_timing_keys"
  } | LC_ALL=C sort -u
} | awk '
  $0 == "disk-sentinel" { phase = 1; next }
  $0 == "cand-sentinel" { phase = 2; next }
  phase == 1 && $0 != "" { disk[$0] = 1; next }
  phase == 2 && $0 != "" {
    if (!($0 in disk)) { printf "check: artifact names %s, which is not a test file on disk\n", $0 > "/dev/stderr"; print $0 }
  }' ) || { phantom_files=failed; echo "check: awk failed on the phantom check" >&2; }
[ -z "$phantom_files" ] || test_rc=1
dup_suites=$(printf '%s\n' "$junit_suite_names" | sort | uniq -d)
[ -z "$dup_suites" ] || { printf 'check: junit reports a suite more than once:\n%s\n' "$dup_suites" >&2; test_rc=1; }
# Fewer rows than declared tests means a worker died or the file was cut short.
suite_declared=$(printf '%s\n' "${junit_counts:-}" | grep -o 'tests="[0-9]*"' | grep -o '[0-9]*' | sum_counts)
case_rows=${junit_case_spaced_n:-0}
case "$case_rows" in *[!0-9]*|'') case_rows=0 ;; esac
if [ "$suite_declared" = "0" ] || [ "$case_rows" != "$suite_declared" ]; then
  printf 'check: junit counts %s tests but has %s testcase rows\n' "$suite_declared" "$case_rows" >&2
  test_rc=1
fi
# Name, file and line identify a case; a repeated row can hide a missing one. The
# leading space in " name=" keeps classname= from matching.
dup_case_pairs=$({
  printf '%s\n' "$junit_cases" | awk '
    {
      if ($0 !~ /^<testcase /) next
      pn = index($0, " name=\""); pf = index($0, " file=\""); pl = index($0, " line=\"")
      rn = pn ? substr($0, pn + 7) : ""; rf = pf ? substr($0, pf + 7) : ""; rl = pl ? substr($0, pl + 7) : ""
      n = index(rn, "\"") > 1 ? substr(rn, 1, index(rn, "\"") - 1) : ""
      f = index(rf, "\"") > 1 ? substr(rf, 1, index(rf, "\"") - 1) : ""
      l = index(rl, "\"") > 1 ? substr(rl, 1, index(rl, "\"") - 1) : ""
      if (!pn || !pf || !pl || n == "" || f == "" || l == "") {
        printf "check: testcase row without name, file or line: %s\n", $0 > "/dev/stderr"
        print "unkeyed:" $0
      } else print "name=\"" n "\"|file=\"" f "\"|line=\"" l "\""
    }'
} | sort | uniq -d)
[ -z "$dup_case_pairs" ] || { printf 'check: junit reports a testcase more than once:\n%s\n' "$dup_case_pairs" >&2; test_rc=1; }
# Compare the tests declared in source with the cases junit lists, both ways, so a
# test that never registered is caught. Only test("...") and test.serial("...") at
# the start of a line are understood; any other shape is refused.
if [ -s "$junit" ] && [ -n "$test_files" ]; then
  # "file<TAB>name" per case, with XML entities decoded.
  collected_cases=$(printf '%s\n' "$junit_cases" | awk '
    {
      if ($0 !~ /^<testcase /) next
      pn = index($0, " name=\""); pf = index($0, " file=\"")
      if (!pn || !pf) next
      rn = substr($0, pn + 7); rf = substr($0, pf + 7)
      e1 = index(rn, "\""); e2 = index(rf, "\"")
      if (e1 == 0 || e2 == 0) next
      f = substr(rf, 1, e2 - 1); cname = substr(rn, 1, e1 - 1)
      if (f == "" || cname == "") next
      gsub(/&quot;/, "\"", cname); gsub(/&apos;/, "\047", cname)
      gsub(/&lt;/, "<", cname); gsub(/&gt;/, ">", cname)
      # &amp; last and in one pass, so "&amp;quot;" stays "&quot;". Not gsub: awk
      # reads & in the replacement as the match.
      amp_out = ""; rest = cname
      while ((ai = index(rest, "&" "amp;")) > 0) { amp_out = amp_out substr(rest, 1, ai - 1) "&"; rest = substr(rest, ai + 5) }
      cname = amp_out rest
      print f "\t" cname
    }' ) || collected_cases="check: collected-cases lane failed"
  # One awk pass decodes every declared name as a JavaScript string literal, then
  # spells control characters as bun's junit writer does: TAB, LF and CR as &#9; &#10;
  # &#13;, other C0 controls dropped.
  declared_cases=$(printf '%s\n' "$test_files" | awk '
    function u8(cp) {
      if (cp >= 55296 && cp <= 57343) cp = 65533
      if (cp < 128) return sprintf("%c", cp)
      if (cp < 2048) return sprintf("%c%c", 192 + int(cp / 64), 128 + cp % 64)
      if (cp < 65536) return sprintf("%c%c%c", 224 + int(cp / 4096), 128 + int(cp / 64) % 64, 128 + cp % 64)
      return sprintf("%c%c%c%c", 240 + int(cp / 262144), 128 + int(cp / 4096) % 64, 128 + int(cp / 64) % 64, 128 + cp % 64)
    }
    function hexval(hx,   cp, k, d) {
      cp = 0
      for (k = 1; k <= length(hx); k++) { d = index("0123456789abcdef", tolower(substr(hx, k, 1))); if (!d) d = 10 + index("ABCDEF", substr(hx, k, 1)); cp = cp * 16 + d - 1 }
      return cp
    }
    {
      cur = $0
      while ((getline line < cur) > 0) {
        sub(/^[ \t]+/, "", line)
        if (line ~ /^test\.serial\("/) rest = substr(line, 14)
        else if (line ~ /^test\("/) rest = substr(line, 7)
        else if (line ~ /^test(\.serial|\.each|\.todo|\.skip)?[ \t]*\(/) {
          printf "check: %s declares a test in a shape the gate cannot read; start the line with test(\": %s\n", cur, line > "/dev/stderr"
          print cur
          continue
        }
        else continue
        e = index(rest, "\"")
        if (e == 0) continue
        raw = substr(rest, 1, e - 1)
        out = ""; i = 1
        while (i <= length(raw)) {
          ch = substr(raw, i, 1)
          if (ch == "\\" && i < length(raw)) {
            nx = substr(raw, i + 1, 1)
            if (nx == "n") { out = out "\n"; i += 2; continue }
            if (nx == "r") { out = out "\r"; i += 2; continue }
            if (nx == "t") { out = out "\t"; i += 2; continue }
            if (nx == "b") { out = out "\010"; i += 2; continue }
            if (nx == "f") { out = out "\014"; i += 2; continue }
            if (nx == "v") { out = out "\013"; i += 2; continue }
            if (nx == "0" && substr(raw, i + 2, 1) !~ /[0-9]/) { out = out "\000"; i += 2; continue }
            if (nx == "x" && substr(raw, i + 2, 2) ~ /^[0-9a-fA-F][0-9a-fA-F]$/) { out = out u8(hexval(substr(raw, i + 2, 2))); i += 4; continue }
            if (nx == "u" && substr(raw, i + 2, 1) == "{") {
              j = i + 3; hx = ""
              while (j <= length(raw) && substr(raw, j, 1) != "}") { hx = hx substr(raw, j, 1); j++ }
              if (j <= length(raw) && hx ~ /^[0-9a-fA-F]+$/) {
                cp = hexval(hx)
                if (cp <= 1114111) { out = out u8(cp); i = j + 1; continue }
              }
              out = out nx; i += 2; continue
            }
            if (nx == "u" && substr(raw, i + 2, 4) ~ /^[0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F]$/) {
              cp = hexval(substr(raw, i + 2, 4)); adv = 6
              if (cp >= 55296 && cp <= 56319 && substr(raw, i + 6, 2) == "\\u" && substr(raw, i + 8, 4) ~ /^[0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F]$/) {
                lo = hexval(substr(raw, i + 8, 4))
                if (lo >= 56320 && lo <= 57343) { cp = 65536 + (cp - 55296) * 1024 + lo - 56320; adv = 12 }
              }
              out = out u8(cp); i += adv; continue
            }
            out = out nx; i += 2; continue
          }
          out = out ch; i += 1
        }
        if (out == "") continue
        canon = ""; i = 1
        while (i <= length(out)) {
          ch = substr(out, i, 1)
          if (ch == "\t") canon = canon "&#9;"
          else if (ch == "\n") canon = canon "&#10;"
          else if (ch == "\r") canon = canon "&#13;"
          else if (ch < " ") ;
          else canon = canon ch
          i++
        }
        if (canon == "") continue
        print cur "\t" canon
      }
    }' ) || declared_cases="check: declared-cases lane failed"
  # Multiset difference both ways: a name declared twice needs two rows.
  uncollected=$({
    printf '%s\n' "decl-sentinel"
    printf '%s\n' "$declared_cases"
    printf '%s\n' "coll-sentinel"
    printf '%s\n' "$collected_cases"
  } | awk '
    $0 == "decl-sentinel" { phase = 1; next }
    $0 == "coll-sentinel" { phase = 2; next }
    phase == 1 { decl[$0]++; next }
    phase == 2 { seen[$0]++; if (!(($0 in coll_order_seen))) { coll_order[++ncoll] = $0; coll_order_seen[$0] = 1 } }
    END {
      for (k in decl) if (decl[k] > seen[k]) {
        tab = index(k, "\t")
        if (tab > 0) { printf "check: %s declares test \"%s\" but junit collected no such case\n", substr(k, 1, tab - 1), substr(k, tab + 1) > "/dev/stderr"; print substr(k, 1, tab - 1) }
        else { print k > "/dev/stderr"; print k }
      }
      for (i = 1; i <= ncoll; i++) {
        k = coll_order[i]
        if (seen[k] > decl[k]) {
          tab = index(k, "\t")
          if (tab > 0) { printf "check: %s junit collected test \"%s\" with no matching declaration in source\n", substr(k, 1, tab - 1), substr(k, tab + 1) > "/dev/stderr"; print substr(k, 1, tab - 1) }
          else { print k > "/dev/stderr"; print k }
        }
      }
    }' ) || { uncollected=failed; echo "check: awk failed comparing declared and collected tests" >&2; }
  [ -z "$uncollected" ] || test_rc=1
fi
# Suites only: the root element repeats their sum.
skip_attrs=$(printf '%s\n' "${junit_counts:-}" | grep -o '<testsuite [^>]*skipped="[0-9]*"' | grep -o 'skipped="[0-9]*"' || true)
skip_elem_n=$(grep -o '<skipped[[:space:]/>]' "$junit" 2>/dev/null | wc -l | tr -d ' ' || true)
case "$skip_elem_n" in
  *[!0-9]*|'')
    printf 'check: could not count the <skipped> elements\n' >&2
    test_rc=1
    skip_elem_n=unknown
    ;;
esac
if [ -z "$skip_attrs" ]; then
  printf 'check: junit has no skipped= counts\n' >&2
  test_rc=1
elif [ "$skip_elem_n" != unknown ]; then
  # A sum that cannot be formed counts as a skip.
  skip_n=$(printf '%s\n' "$skip_attrs" | grep -o '[0-9]*' | sum_counts) || skip_n=1
  [ -n "$skip_n" ] || skip_n=1
  if [ "$skip_elem_n" != "$skip_n" ]; then
    printf 'check: junit skipped=%s disagrees with %s <skipped> elements\n' "$skip_n" "$skip_elem_n" >&2
    test_rc=1
  fi
  printf 'tests: %s skipped\n' "$skip_n"
  # Name the skipped cases.
  if [ "$skip_elem_n" != "0" ]; then
    awk '
      /<testcase / {
        s = $0
        i = index(s, " name=\"")
        if (i > 0) {
          s = substr(s, i + 7)
          j = index(s, "\"")
          last_name = (j > 0) ? substr(s, 1, j - 1) : ""
        }
        i = index($0, " file=\"")
        if (i > 0) {
          s = substr($0, i + 7)
          j = index(s, "\"")
          last_file = (j > 0) ? substr(s, 1, j - 1) : ""
        }
      }
      /<skipped[ \t\/>]/ {
        if (last_name != "") printf "check: skipped case %s: %s\n", last_file, last_name > "/dev/stderr"
      }
    ' "$junit" || true
  fi
fi
if [ ! -s "$timings" ]; then
  printf 'check: timings.json is empty\n' >&2
  test_rc=1
elif ! grep -Eq '"tests/[^"]+"[[:space:]]*:[[:space:]]*[1-9][0-9]*' "$timings"; then
  printf 'check: timings.json lists no test file\n' >&2
  test_rc=1
fi
if [ -n "$test_files" ] && [ -s "$timings" ]; then
  # A 0 entry means the file did no timed work.
  zero_timing_keys=$(grep -oE '"tests/[^"]*"[[:space:]]*:[[:space:]]*0([.,}]|$)' "$timings" 2>/dev/null | sed 's/^"//; s/"[[:space:]]*:[[:space:]]*0[.,}]$//; s/"[[:space:]]*:[[:space:]]*0$//' || true)
  zero_timings=$({
    printf '%s\n' "zero-sentinel"
    printf '%s\n' "$zero_timing_keys"
    printf '%s\n' "disk-sentinel"
    printf '%s\n' "$test_files"
  } | awk '
    $0 == "zero-sentinel" { phase = 1; next }
    $0 == "disk-sentinel" { phase = 2; next }
    phase == 1 && $0 != "" { zero[$0] = 1; next }
    phase == 2 && $0 != "" && ($0 in zero) {
      printf "check: %s timings entry is 0\n", $0 > "/dev/stderr"; print $0
    }' ) || { zero_timings=failed; echo "check: awk failed on the zero-timings check" >&2; }
  [ -z "$zero_timings" ] || test_rc=1
fi

# An rc that is empty, not digits, or longer than an exit code counts as a failure:
# in `[ x -ne 0 ]` it would error and read as false. 10# keeps "010" decimal.
case "$tsc_rc" in *[!0-9]*|'') tsc_rc=1 ;; esac
case "$test_rc" in *[!0-9]*|'') test_rc=1 ;; esac
case "${shell_rc:-1}" in *[!0-9]*|'') shell_rc=1 ;; esac
[ "${#tsc_rc}" -le 3 ] || tsc_rc=1
[ "${#test_rc}" -le 3 ] || test_rc=1
[ "${#shell_rc}" -le 3 ] || shell_rc=1
tsc_rc=$((10#$tsc_rc))
test_rc=$((10#$test_rc))
shell_rc=$((10#$shell_rc))
if [ "$shell_state" = run ] && [ "$shell_rc" -ne 0 ]; then
  printf 'shellcheck: FAILED\n' >&2
fi
# "skipped", not 0: a skipped shellcheck did not pass.
shell_disp=$(rc_or_q "${shell_rc:-1}")
if [ "$shell_state" = skipped ]; then shell_disp=skipped; fi
printf '%s\n' "$(wall_line 'check total' "$gate_start" "$(now_s)" "exit tsc=$tsc_rc tests=$test_rc shell=$shell_disp")"
# Keep the figures printed above for the CI upload.
step_timings_tmp="$gate_dir/.step-timings.tmp.$$"
if ! {
  printf '%s\n' "${step_lines[@]}"
  printf '%s\n' "$(wall_line 'verdict tail' "$verdict_start" "$(now_s)")"
} >"$step_timings_tmp" || ! mv -f "$step_timings_tmp" "$gate_dir/step-timings.txt"; then
  rm -f "$step_timings_tmp" 2>/dev/null || true
  printf 'check: could not write step-timings.txt\n' >&2
  exit 1
fi
if [ "$tsc_rc" -ne 0 ] || [ "$test_rc" -ne 0 ] || [ "$shell_rc" -ne 0 ]; then exit 1; fi
