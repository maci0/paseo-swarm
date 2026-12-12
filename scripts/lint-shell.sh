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
export LC_ALL=C TZ=UTC NODE_ENV=test
# Honor a caller's SOURCE_DATE_EPOCH; default 0 when unset/non-integer or past
# the safe-integer ceiling (9007199254740991, see typecheck.sh): exported
# verbatim a past-ceiling epoch diverges across int64/double parsers.
# Leading zeros are stripped only for the compare; a valid value is exported
# untouched.
case "${SOURCE_DATE_EPOCH:-}" in ""|*[!0-9]*) export SOURCE_DATE_EPOCH=0 ;; *) export SOURCE_DATE_EPOCH ;; esac
if [ "$SOURCE_DATE_EPOCH" != "0" ]; then
  sde_norm="${SOURCE_DATE_EPOCH#0}"
  while [ -n "$sde_norm" ] && [ "${sde_norm#0}" != "$sde_norm" ]; do sde_norm="${sde_norm#0}"; done
  [ -n "$sde_norm" ] || sde_norm=0
  if [ "${#sde_norm}" -gt 16 ] || { [ "${#sde_norm}" -eq 16 ] && [ "$sde_norm" \> "9007199254740991" ]; }; then export SOURCE_DATE_EPOCH=0; fi
  unset sde_norm
fi
if [ ! -f package.json ] || [ ! -d tests ]; then
  echo 'lint:shell: must run from the repository root (package.json and tests/ not found here) — refusing' >&2
  exit 1
fi
# awk (shellcheck --version parse below) and mktemp (discovery error files)
# decide the verdict too: unguarded, a missing awk reads as "shellcheck
# printed no version" and a missing mktemp dies mid-script, both naming the
# wrong cause. Name every deciding tool up front, as scripts/check.sh does.
for tool in find sort grep awk mktemp stat sleep; do
  command -v "$tool" >/dev/null 2>&1 || { echo "lint:shell: required tool '$tool' not found on PATH — refusing" >&2; exit 1; }
done
# Same bun pin as scripts/check.sh / scripts/typecheck.sh (read from
# .tool-versions, fail closed): this script runs standalone beside the
# gate, so an ambient Bun must not produce a verdict the gate refuses.
if ! command -v bun >/dev/null 2>&1; then
  echo 'lint:shell: bun not found on PATH — install the pinned bun 1.4.5 (.tool-versions) first' >&2
  exit 1
fi
expected_bun=$(awk '$1 == "bun" { print $2; exit }' .tool-versions 2>/dev/null || true)
case "$expected_bun" in
  *[!0-9.]*|'') echo "lint:shell: could not read bun pin from .tool-versions ('$expected_bun') — refusing to lint without a named pin" >&2; exit 1 ;;
esac
actual_bun=$(bun --version 2>/dev/null || echo missing)
if [ "$actual_bun" != "$expected_bun" ]; then
  echo "lint:shell: bun $actual_bun on PATH, lint is pinned to bun $expected_bun (.tool-versions, packageManager, CI) — refusing to lint on the ambient toolchain" >&2
  exit 1
fi
# Discovery pruning is by exact path: a GATE_DIR with ./, ../, a trailing
# slash or a duplicate would match nothing and silently check the gate's
# own state files (or miss a configured dir) while printing "checked".
# A glob char (* ? [) is the same shape in find's -path: "s*" prunes
# ./scripts wholesale, so 5 of 6 scripts pass unchecked with a clean
# "checked" line — refuse every glob metacharacter, not only separators.
# Refuse any shape find's -path cannot pin (the default ".gate" is the
# pinned one). The sibling GATE_DIR guards in scripts/lint-lines.sh,
# scripts/check.sh and scripts/lint-tree.ts refuse the same shapes.
# Tab and newline are refused too: a tab in the name rides any
# tab-separated discovery line as a field split (one name reads as two
# paths, one of which decides nothing), and a newline splits the
# one-name-per-line list itself — both printed "checked" over a list
# the prune never pinned. The $'\t'/$'\n' arms spell the bytes without
# a literal tab/newline in this pattern list.
gate_dir="${GATE_DIR:-.gate}"
case "$gate_dir" in
  ""|"."|".."|./*|*/|*/*|*//*|*"\\"*|*" "*|*"*"*|*"?"*|*"["*|*$'\t'*|*$'\n'*)
    echo "lint:shell: GATE_DIR '$gate_dir' is not a single directory name — refusing (the prune would decide nothing for it)" >&2
    exit 1 ;;
esac
if ! command -v shellcheck >/dev/null 2>&1; then
  echo 'lint:shell: shellcheck not found on PATH — refusing (CI installs shellcheck 0.10.0-2 pinned, see .github/workflows/check.yml; install shellcheck 0.10.x, then rerun: bun run lint:shell)' >&2
  exit 1
fi
# Pin the checker like the bun pin: CI runs shellcheck 0.10.0-2, so an
# ambient 0.9/0.11 is a different rule set — a local pass can turn red only
# after push. `--version` prints `version: X.Y.Z`; require the 0.10.x line
# CI installs (docs name "install shellcheck 0.10.x"). Unparseable refuses.
shellcheck_version=$(shellcheck --version 2>/dev/null | awk '$1 == "version:" { print $2; exit }' || true)
if [ -z "$shellcheck_version" ]; then
  echo 'lint:shell: shellcheck --version printed no version on PATH — refusing to lint without a named rule set (CI installs shellcheck 0.10.0-2 pinned, see .github/workflows/check.yml; install shellcheck 0.10.x, then rerun: bun run lint:shell)' >&2
  exit 1
fi
case "$shellcheck_version" in
  0.10.*) ;;
  *)
    echo "lint:shell: shellcheck $shellcheck_version on PATH, CI is pinned to shellcheck 0.10.0-2 (.github/workflows/check.yml) — refusing to lint on a different rule set; install shellcheck 0.10.x, then rerun: bun run lint:shell" >&2
    exit 1 ;;
esac
shell_find_err=$(mktemp "${TMPDIR:-/tmp}/lint-shell-find.XXXXXX")
trap 'rm -f "$shell_find_err"' EXIT
# True only for a shell shebang: the interpreter token (after /bin/, or after
# env's options/assignments) is exactly sh, bash or zsh. Mirrors
# scripts/check.sh; keep the two in step. Token match, not fixed strings,
# so `env -S bash`, a tab or a double space after env are still found.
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
# One discovery walk (find | sort | shebang filter), called twice below:
# the re-walk must re-run the identical pipeline, so a single definition
# keeps the two walks from drifting apart (a drifted re-walk would refuse
# spuriously, or pass a truncated first walk). $1 is find's private error
# file; $2, when "warn", prints the not-readable warning (first walk only:
# the re-walk re-derives the same list silently, its own error file decides).
discover_shell_files() {
  local err_file="$1" warn="$2" sorted="${3:-sorted}"
  # The unsorted walk (cross-check below) runs the identical find/filter
  # with no sort stage: a sort stage that drops a line the same way on both
  # the first walk and the re-walk makes those walks agree on a partial
  # tree, so the re-walk alone cannot catch it — the unsorted enumeration
  # can, because its candidate set never passes through sort. find-stage
  # truncation is shared by both enumerations and stays PATH-trust scope
  # (find and shellcheck are both PATH-resolved by design; the version pin
  # above is the only PATH anchor, as in scripts/check.sh).
  if [ "$sorted" = unsorted ]; then
    find . \( -path './.git' -o -path './node_modules' -o -path './.scratch' -o -path './.gate' -o -path "./$gate_dir" \) -prune -o -type f -print 2>"$err_file"
  else
    find . \( -path './.git' -o -path './node_modules' -o -path './.scratch' -o -path './.gate' -o -path "./$gate_dir" \) -prune -o -type f -print 2>"$err_file" | LC_ALL=C sort -u
  fi | while IFS= read -r f; do
    [ -n "$f" ] || continue
    # Regular-file gate before any open: find's -type f decided at walk
    # time, so a path swapped to a fifo/device between that walk and the
    # read below blocks open() forever with no writer (deadlock, not a
    # verdict) — discovery runs before the watchdog is armed. Refuse a
    # non-regular listed path by the same print-and-refuse shape as the
    # unreadable lane: still emit it so the caller refuses by name, never
    # silently drop it from discovery.
    if [ ! -f "$f" ] || [ -L "$f" ]; then
      if [ "$warn" = warn ]; then
        printf 'lint:shell: %s is not a regular file — shell discovery decides nothing for it, refusing\n' "${f#./}" >&2
      fi
      printf '%s\n' "${f#./}"
      continue
    fi
    if [ ! -r "$f" ]; then
      if [ "$warn" = warn ]; then
        printf 'lint:shell: %s is not readable — shell discovery decides nothing for it, refusing\n' "${f#./}" >&2
      fi
      printf '%s\n' "${f#./}"
      continue
    fi
    # `read` fails at EOF without a newline yet still fills `first`: a final
    # line with no trailing newline is still that file's first line, so keep
    # it when non-empty instead of dropping the file from discovery.
    first=""
    IFS= read -r first < "$f" 2>/dev/null || [ -n "$first" ] || continue
    if is_shell_shebang "$first"; then
      printf '%s\n' "${f#./}"
    fi
  done
}
shell_files=$(discover_shell_files "$shell_find_err" warn) || {
  echo 'lint:shell: shell discovery failed (find/sort/read pipeline) — deciding nothing for scripts it may have dropped, refusing' >&2
  exit 1
}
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
# Bounded shellcheck pass: a listed script swapped to a fifo after
# discovery blocks shellcheck's open() forever with no writer (deadlock,
# not a verdict) — discovery's `< "$f"` read has the same shape between
# find's -type f and the open. The pass runs under a watchdog that kills
# and refuses instead of hanging the gate, the lint-lines.sh shape.
# LINT_SHELL_TIMEOUT overrides the deadline in seconds (tests pin it to
# keep the fifo lane fast); an invalid value refuses up front rather than
# silently unbounded. Bash $((SECONDS + timeout)) parses a leading 0 as
# octal ("08" dies, "012" means 10s), and the sum can overflow int64 even
# when the timeout alone fits: SECONDS grows without bound, so a
# long-lived shell plus a 9-digit timeout wraps the deadline negative —
# the watchdog then fires at once (or the echo below reads a bound the
# pass never had). Refuse both shapes up front and check the armed sum
# below, like lint-lines.sh, so the verdict is decided on the bound
# named or refused by name.
shellcheck_timeout="${LINT_SHELL_TIMEOUT:-120}"
case "$shellcheck_timeout" in
  ""|*[!0-9]*|0)
    echo "lint:shell: LINT_SHELL_TIMEOUT '$shellcheck_timeout' is not a positive whole number of seconds — refusing (an unbounded pass could hang the gate)" >&2
    exit 1 ;;
esac
case "$shellcheck_timeout" in
  0?*)
    echo "lint:shell: LINT_SHELL_TIMEOUT '$shellcheck_timeout' has a leading zero — refusing (bash arithmetic reads it as octal, so the deadline would not be the seconds named)" >&2
    exit 1 ;;
esac
if [ "${#shellcheck_timeout}" -gt 9 ]; then
  echo "lint:shell: LINT_SHELL_TIMEOUT '$shellcheck_timeout' is too large to arm as a bash deadline — refusing (an overflowing deadline fires at once or never)" >&2
  exit 1
fi
# Fingerprint every checked file (device, inode, size, nanosecond
# mtime+ctime) BEFORE shellcheck and re-fingerprint after it, the
# lint-lines shape: the list compare below cannot see an in-place edit
# landing during the shellcheck run (same names, new bytes), which
# passed as "checked" over bytes shellcheck never read. %z/%c (ctime)
# rides along: mtime alone is restorable — a racing writer rewriting in
# place at the same size, then utimens-ing the original mtime back,
# compares equal on (%d %i %s %y) and passes as "checked" over bytes
# shellcheck never saw. utimens cannot restore ctime (the kernel stamps
# it on any metadata change), so any such restore differs. Reads do not
# move ctime (relatime updates atime only), so the check itself cannot
# false-trip the after snapshot. GNU stat (-c %y/%z, nanosecond) or
# BSD/macOS stat (-f %m/%c), probed once, refused up front when neither
# works — never a silent name-only verdict. The BSD %m precision ceiling
# is inherited from lint-lines.sh; upgrade path there applies here.
if stat -c '%d' -- . >/dev/null 2>&1; then
  fingerprint_shell() {
    # One batched stat for the whole list instead of a fork per file per
    # snapshot (3 snapshots). No speed-up figure is claimed for this form:
    # none was recorded beside an interleaved base in this repo (no A/A
    # noise floor, no alternating rounds), so earlier ms figures for it
    # decided nothing and are not kept. GNU stat still exits nonzero when
    # any operand is missing, so the caller's refuse-on-failure verdict is
    # unchanged — pinned by the fingerprint lanes in tests/gif.test.ts,
    # which refuse a missing/edited script whole; the BSD branch below
    # keeps its per-file loop (multi-file -f output shape unverified
    # there).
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
  echo "lint:shell: stat supports neither GNU (-c) nor BSD (-f) format on PATH — refusing (install GNU coreutils or run on Linux/CI)" >&2
  exit 1
fi
fp_expected=$(printf '%s\n' "$shell_files" | grep -c .)
fingerprints_before=$(fingerprint_shell "$shell_files") || {
  echo 'lint:shell: a script changed or vanished before the check — deciding nothing for it, refusing' >&2
  exit 1
}
[ "$(printf '%s\n' "$fingerprints_before" | grep -c .)" = "$fp_expected" ] || {
  echo 'lint:shell: a script changed or vanished before the check — deciding nothing for it, refusing' >&2
  exit 1
}
# Regular-file gate before the check, the lint-lines shape: a listed
# path already re-typed to a fifo/device refuses by name here instead
# of blocking shellcheck's (or discovery's next walk) open forever.
# The watchdog below bounds the residual swap-after-this-gate race.
while IFS= read -r f; do
  [ -n "$f" ] || continue
  if [ ! -f "$f" ] || [ -L "$f" ]; then
    echo "lint:shell: $f is not a regular file — deciding nothing for it, refusing" >&2
    exit 1
  fi
done <<< "$shell_files"
# The check runs in the background under the watchdog above: a path
# swapped to a fifo after the -f gate blocks shellcheck's open()
# forever with no writer — the deadline kills the pass and refuses
# (bounded), never a hang and never a clean verdict. $SECONDS is a
# bash builtin, so the poll needs no date(1). Job control (set -m)
# puts the pass in its own process group so the watchdog kills the
# group: killing only the leader would orphan a child blocked in
# open() holding stdout, and the caller reading that pipe hangs past
# the deadline the watchdog was meant to bound (the check.sh shape).
# The group is reaped boundedly in every exit shape (watchdog, signal,
# fingerprint refusal after the pass): a TERM-ignoring grandchild
# outlives a dead leader, and a bare wait on the leader then hangs past
# the deadline — poll the group to emptiness with TERM->KILL escalation
# (~2s/~4s, the stop_group shape in scripts/check.sh) and collect the
# leader in a throwaway subshell. stop_shellcheck_group masks the stop
# signals so a second signal landing in the poll cannot abandon the
# group half-reaped (the same reason check.sh masks in stop_group).
# Signals are held across the fork-to-pid window and armed before it,
# so a signal there cannot orphan the just-forked group.
shellcheck_pid=""
stop_shellcheck_group() {
  local tries=0 reaper="" alive
  trap '' INT TERM HUP QUIT
  if [ -n "${shellcheck_pid:-}" ]; then
    # Leader already collected: a surviving group is orphan grandchildren
    # only. Group dead: nothing to reap.
    if kill -0 -- "-$shellcheck_pid" 2>/dev/null; then
      kill -TERM -- "-$shellcheck_pid" 2>/dev/null || kill -TERM "$shellcheck_pid" 2>/dev/null || true
      (wait "$shellcheck_pid" 2>/dev/null) &
      reaper=$!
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
      if [ -n "$reaper" ]; then
        kill "$reaper" 2>/dev/null || true
        wait "$reaper" 2>/dev/null || true
      fi
    fi
    shellcheck_pid=""
  fi
}
pending_signal=""
trap 'pending_signal=130' INT
trap 'pending_signal=143' TERM
trap 'pending_signal=129' HUP
trap 'pending_signal=131' QUIT
trap 'stop_shellcheck_group' EXIT
set -m
shellcheck --severity=style "${shell_argv[@]}" &
shellcheck_pid=$!
set +m
# A signal held across the fork honours now the pid is known, before
# any wait that could park on the group.
if [ -n "$pending_signal" ]; then
  trap - INT TERM HUP QUIT
  stop_shellcheck_group
  exit "$pending_signal"
fi
trap 'stop_shellcheck_group; exit 130' INT
trap 'stop_shellcheck_group; exit 143' TERM
trap 'stop_shellcheck_group; exit 129' HUP
trap 'stop_shellcheck_group; exit 131' QUIT
# A signal arriving between the pending check above and these arms sets
# pending_signal under the recording traps; once the real traps replace
# them that stashed code would never fire and the abort would be lost
# (script runs on to a clean verdict). Re-check now that the real traps
# are armed: any later signal fires them directly.
if [ -n "$pending_signal" ]; then
  stop_shellcheck_group
  exit "$pending_signal"
fi
shellcheck_deadline=$((SECONDS + shellcheck_timeout))
# The armed sum must still name the bound handed in: SECONDS in a
# long-lived shell plus a large timeout can wrap int64 negative, which
# fired the watchdog at once on a healthy pass (the 9-digit length
# check above bounds the timeout alone, never this sum). Refuse by
# name instead of deciding on a wrapped deadline. The wrap is judged
# from the armed value alone, never by re-reading $SECONDS: SECONDS
# rolls over between the arm and this test, so a `deadline - SECONDS`
# re-read reads timeout-1 on a healthy pass and refused it
# ("cannot be armed" over a bound that armed fine) — a verdict
# failing an unchanged build on scheduling (§1/§3). An unwrapped arm
# is SECONDS+timeout >= timeout (SECONDS >= 0); a wrapped int64 sum
# is negative, hence < timeout. No clock re-read, no tick race
# (the lint-lines.sh shape).
if [ "$shellcheck_deadline" -lt "$shellcheck_timeout" ]; then
  stop_shellcheck_group
  echo "lint:shell: LINT_SHELL_TIMEOUT '$shellcheck_timeout' cannot be armed as a bash deadline from SECONDS=$SECONDS (the sum wraps) — refusing (an overflowing deadline fires at once or never)" >&2
  exit 1
fi
# Poll at the bound's own 1 s resolution (the lint-lines.sh shape):
# $SECONDS is the bound's granularity, a healthy pass exits in well
# under it, and a wedged pass is still refused at the deadline, never
# left hanging. The old 0.1 s fork loop made the measuring tool's own
# cost grow with the work it measured, so a loaded runner read tool
# load as pass slowness.
while kill -0 "$shellcheck_pid" 2>/dev/null; do
  if [ "$SECONDS" -ge "$shellcheck_deadline" ]; then
    stop_shellcheck_group
    echo "lint:shell: shellcheck pass did not finish within ${shellcheck_timeout}s — refusing (a path may have changed type mid-check)" >&2
    exit 1
  fi
  sleep 1
done
shellcheck_status=0
wait "$shellcheck_pid" || shellcheck_status=$?
# The leader is collected but the group may outlive it (an orphaned
# grandchild still writing): reap to emptiness before any verdict
# reads the tree, or it races the fingerprint/re-walk below.
stop_shellcheck_group
if [ "$shellcheck_status" -ne 0 ]; then
  exit "$shellcheck_status"
fi
fingerprints_after=$(fingerprint_shell "$shell_files") || {
  echo 'lint:shell: a script changed during the check (edited in place, replaced or removed) — deciding nothing on either snapshot, refusing' >&2
  exit 1
}
if [ "$fingerprints_after" != "$fingerprints_before" ]; then
  echo 'lint:shell: a script changed during the check (edited in place or replaced between fingerprint and re-fingerprint) — deciding nothing on either snapshot, refusing' >&2
  exit 1
fi
# Re-walk after the check, before the verdict prints (the lint-lines.sh
# shape): pipefail catches a stage that exits nonzero, but not one killed
# mid-stream whose buffered prefix still let every stage exit 0 —
# discovery then decides on a partial tree. Re-walking here, not before
# shellcheck, because the shellcheck run is the long pole: a script
# created/deleted during it (or a truncated first walk shellcheck passed
# on the prefix) must desync the verdict, not pass unchecked under the
# "checked" line. The re-walk is the unsorted enumeration (no sort stage),
# sorted once by the caller: that makes this one second walk do double
# duty — it catches a tree that moved or a stage killed mid-stream between
# walks, AND a sort stage dropping/duplicating a line identically on
# every sorted walk (the first walk and an identical re-walk would agree
# on that partial tree; the unsorted enumeration's candidate set never
# passes through sort, so the sets part and refuse). find-stage
# truncation is shared by both enumerations and stays PATH-trust scope
# (find and shellcheck are both PATH-resolved by design). find's errors
# on this walk ride their own private file.
shell_rewalk_err=$(mktemp "${TMPDIR:-/tmp}/lint-shell-rewalk.XXXXXX")
trap 'rm -f "$shell_find_err" "$shell_rewalk_err"' EXIT
shell_rewalk=$(discover_shell_files "$shell_rewalk_err" quiet unsorted | LC_ALL=C sort -u) || {
  echo 'lint:shell: shell re-discovery failed (find/filter pipeline) — deciding nothing for scripts it may have dropped, refusing' >&2
  exit 1
}
if [ -s "$shell_rewalk_err" ]; then
  echo 'lint:shell: shell re-discovery (find) reported unreadable paths — deciding nothing for scripts under them, refusing:' >&2
  cat "$shell_rewalk_err" >&2
  exit 1
fi
rm -f "$shell_rewalk_err"
if [ "$shell_rewalk" != "$shell_files" ]; then
  echo 'lint:shell: shell discovery changed between walks (a pipeline stage died mid-stream, a sort stage dropped scripts on every walk, or the tree moved underfoot) — refusing (first walk may have dropped scripts)' >&2
  exit 1
fi
# Re-fingerprint AFTER the re-walk, before the verdict prints: the re-walk
# above takes time (find + sort + shebang filter over the whole tree)
# after fingerprints_after was taken, and a same-name in-place edit
# landing in that window changes no name on either walk, so the name
# compare and the earlier fingerprint compare both pass while the
# "checked" line names bytes shellcheck never read — the pre-check
# edit window the fingerprint-before exists to close, reopened after
# the check. Re-fingerprinting here and comparing against the BEFORE
# snapshot closes it: any edit during the check OR the re-walk moves
# ctime/size/mtime off the snapshot the verdict is taken on.
fingerprints_final=$(fingerprint_shell "$shell_files") || {
  echo 'lint:shell: a script changed during the check (edited in place, replaced or removed) — deciding nothing on either snapshot, refusing' >&2
  exit 1
}
if [ "$fingerprints_final" != "$fingerprints_before" ]; then
  echo 'lint:shell: a script changed during the check (edited in place or replaced between fingerprint and re-fingerprint) — deciding nothing on either snapshot, refusing' >&2
  exit 1
fi
printf 'lint:shell: %s scripts checked\n' "$(printf '%s\n' "$shell_files" | grep -c .)"
