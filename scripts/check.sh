#!/usr/bin/env bash
# The pre-push gate: shellcheck discovery, then the shellcheck,
# line-length cap, YAML and JSON validity, regen:art, then typecheck and tests side by side
# (the shellcheck run is concurrent with the steps after it: it reads
# only shell scripts; nothing it needs is produced by those steps and
# nothing reads its output but the verdict below; neither of the pair
# reads the other's output), each printing its own time
# on exit so a growing step is visible in output the gate already produces.
# Per-test times are kept in
# .gate/ (gitignored): junit.xml (per-test `time`) and timings.json (per-file
# ms; the previous run's file is fed back via --timings so bun starts the
# slowest files first). Exits nonzero if either step does, or if a
# step left no log or no non-empty junit/timings artifact, or if a test file on
# disk is absent from junit/timings (a file whose worker crashed before writing
# its suite vanishes from junit while the run still reports 100+ tests), or if
# a suite reports zero tests, the junit counts disagree, or an artifact names
# a file not on disk.
# Usage: bun run check
# Runs only from the repository root: the test-file check below keys junit/timings
# entries by root-relative paths (`tests/...`), and `bun run typecheck` /
# `bun run regen:art` resolve package.json relative to the caller's directory.
# Refuse elsewhere instead of deciding from paths that cannot match.
if [ ! -f package.json ] || [ ! -d tests ] || [ ! -f server/art.ts ]; then
  echo "check: must run from the repository root (package.json, tests/ and server/art.ts not found here) — refusing" >&2
  exit 1
fi
set -euo pipefail
# Pin locale/timezone so sort/grep/date output cannot vary with host env (reproducible gate verdicts).
# NODE_ENV=test is the same kind of pin: react/react-query switch their
# development/production builds on it at import (proved on the pinned Bun:
# `NODE_ENV=production bun -e 'require("react").act'` is undefined, while
# development/test expose it — production drops React's dev-only `act`),
# so an ambient production value ran the client tests against the shipped-mode
# libraries while the timing lines below still printed a hardcoded -dev mode.
# CI pins it job-wide; the fast loops pin it in-process (scripts/preflight.ts).
# SOURCE_DATE_EPOCH=0 matches CI (.github/workflows/check.yml): without it a
# local `bun run check` runs regen:art under the ambient SDE (unset/garbage)
# while CI pins 0, so a tool that honors SDE can embed differently locally.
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
# The gate decides on awk/cksum/find/sort/grep/wc output below (skip totals, art
# freshness, test-file completeness) and on head/sed/tr output in the junit
# and dropped-key lanes (a missing head reads as an unreadable junit root
# total, a missing sed/tr silently empties the dropped-keys report; a missing
# wc left the <skipped> element count empty, which the lane below read only
# via a fabricated sentinel rather than refusing by name). A
# missing one must refuse loudly, not degrade: `cksum ... || echo missing`
# compared "missing" == "missing" and passed stale art as fresh; awk absent
# left skip_n="" read as a nonzero skip total in CI. Name every deciding
# tool up front (CONTRIBUTING names the same list; date/now_s
# already falls back and only prices wall times, so it decides nothing and
# is not required here; sleep only paces the kill-reap polls and falls back
# to `sleep 1`, so it is not required either).
for tool in awk cksum find sort grep head sed tr wc; do
  command -v "$tool" >/dev/null 2>&1 || { echo "check: required gate tool '$tool' not found on PATH — refusing to gate without it" >&2; exit 1; }
done
# Timing helpers, defined here (not beside the parallel pair below) so the
# serial steps that precede the pair — shellcheck and regen:art — are timed
# too, and gate_start below prices the whole gate instead of starting after
# shellcheck had already run untimed.
# A missing/garbage timestamp decides nothing: awk coerced "" to 0 and printed
# a confident "0.00s"/huge duration. Print "unknown" instead; wall figures
# never gate. secs() returns the bare duration or "unknown"; wall_suffix
# below supplies the unit word each caller used to append as "s wall", so
# a refused stamp reads "unknown wall (decides nothing)", never the
# "unknowns wall" a bare-duration format minted from the bare word.
# The loud refusal for a refused clock lives in now_s below.
secs() {
  case "$1" in *[!0-9.]*|'') printf 'unknown'; return ;; esac
  case "$2" in *[!0-9.]*|'') printf 'unknown'; return ;; esac
  case "$1" in *.*.*) printf 'unknown'; return ;; esac
  case "$2" in *.*.*) printf 'unknown'; return ;; esac
  # Shape, not just charset: "." / ".5" / "5." pass the checks above (awk reads
  # them as 0 / 0.5 / 5) but no clock here emits them — EPOCHREALTIME and
  # `date +%s.%N` always carry digits on both sides of the dot. A bare dot
  # minted a confident "1.50s" from garbage instead of "unknown". Length too:
  # a legit stamp is at most 20 chars (10-digit epoch + 9-digit nanos); a
  # longer digit string overflows awk's double and prints a bogus 0.00.
  case "$1" in '.'|.*|*.) printf 'unknown'; return ;; esac
  case "$2" in '.'|.*|*.) printf 'unknown'; return ;; esac
  if [ "${#1}" -gt 20 ] || [ "${#2}" -gt 20 ]; then printf 'unknown'; return; fi
  # Subtract in exact bash integers, never awk doubles: a 10-digit epoch in
  # microseconds is ~1e16, past 2^53 (~9.0e15), where awk spacing is 2us — a
  # 0.004999s gap at 9999999999 printed 0.01s (5001us) and a 20-digit integer
  # part printed 120259.08s for a 100000s gap. bash int64 holds a 12-digit
  # epoch in us (~1e18) exactly; longer integer parts read "unknown" like
  # every other undecidable stamp, as does a backwards clock step.
  # Round the DIFFERENCE to centiseconds, not each endpoint: rounding endpoints
  # first invents or erases a centisecond on sub-centisecond gaps (0.0049->0.0051
  # is 0.0002s but printed 0.01s; 0.005->0.014 is 0.009s but printed 0.00s).
  # Fractions keep nanosecond precision (9 digits, truncated past that), then
  # round half-up once: truncating to microseconds first flipped the half-up
  # lane at the boundary (0.0000009->0.0050004 is a true 4999.5us gap, but
  # truncated endpoints differ by exactly 5000us and printed 0.01s). The
  # difference is split as sec_diff*100 centiseconds plus a floored
  # fraction term so no product overflows int64 at a 12-digit epoch
  # (sec_diff*100 <= 1e14; the fraction term stays within one centisecond):
  # bash division truncates toward zero, so a negative fraction numerator
  # is floored by hand.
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
  if [ "$num" -lt 0 ] && [ $((num % 10000000)) -ne 0 ]; then q=$((q - 1)); fi
  cs=$((sec_diff * 100 + q))
  printf '%d.%02d' $((cs / 100)) $((cs % 100))
}

# Unit word for a secs() figure: a measured figure takes "s wall"; a refused
# stamp ("unknown") takes "wall (decides nothing)" so the kept record never
# reads "unknowns wall" and never prints an empty duration as "s wall".
wall_suffix() {
  case "$1" in unknown|'') printf 'wall (decides nothing)' ;; *) printf 's wall' ;; esac
}
# "<figure> <unit>" for a stamp pair, in one read: measured "1.50s wall",
# refused "unknown wall (decides nothing)".
secs_wall() {
  local fig
  fig=$(secs "$1" "$2")
  printf '%s %s' "$fig" "$(wall_suffix "$fig")"
}

# Echo a raw rc file value only when it is a plain unsigned integer; anything
# else prints as "?" so the wall-time lines below never format a missing or
# garbage rc as a confident "exit 0" (printf %d maps "" to 0 and errors on "x").
rc_or_q() {
  case "$1" in *[!0-9]*|'') printf '?' ;; *) printf '%s' "$1" ;; esac
}

# EPOCHREALTIME is bash >=5.0; stock macOS bash 3.2 leaves it empty, which
# made every duration 0.00. Fall back to `date +%s.%N` there — a refused
# counter (no readable clock at all) must say it decides nothing instead
# of minting a bogus stamp secs() would print as a duration: stderr
# names the refusal once per call site read (wall figures never gate,
# so the loud print is the refusal) and no stamp is minted at all, so
# secs() prints "unknown" for every figure priced from it. A coarser
# `date +%s` stamp would still read as a measured duration (1.00s for a
# 1.1s gap, 0.00s inside one second): a refused counter falling back
# silently to a wall figure that then decides nothing on paper but
# reads as measured — never mint it.
now_s() {
  if [ -n "${EPOCHREALTIME:-}" ]; then printf '%s' "$EPOCHREALTIME"; return; fi
  # Fallback stamp is validated, not trusted: a `date` without %N (BSD/macOS)
  # prints the literal "%N" and exits 0, and a shadowed date can print any
  # digits. secs() would refuse "%N" as "unknown" but silently, and a
  # digit-shaped garbage stamp would price as measured. Accept only the
  # `date +%s.%N` shape — digits, one dot, digits — anything else (bare
  # epoch seconds included) mints nothing and names the refusal, like a
  # failed date.
  local stamp
  stamp=$(date +%s.%N 2>/dev/null) || stamp=""
  case "$stamp" in
    *[!0-9.]*|''|*.*.*|'.'|.*|*.) printf 'now_s: no readable clock (EPOCHREALTIME empty, date failed) — wall figure decides nothing\n' >&2 ;;
    *.*) printf '%s' "$stamp" ;;
    *) printf 'now_s: no readable clock (EPOCHREALTIME empty, date failed) — wall figure decides nothing\n' >&2 ;;
  esac
}
gate_start=$(now_s)
# The toolchain is pinned in .tool-versions / packageManager / CI (bun 1.4.5),
# but bun enforces none of them on `bun run`: a local gate on any other bun
# can pass while typing/test semantics differ from CI. Refuse a mismatch
# loudly (with the pin named) instead of silently gating on the ambient bun.
# Read the pin from .tool-versions (the asdf/mise source) instead of duplicating
# the literal here: a second copy drifts silently when the pin bumps in
# .tool-versions/packageManager/CI but not in this script, and the gate then
# refuses the correctly pinned bun (or waves through the wrong one). Fail
# closed when the pin is unreadable rather than gating on an empty compare.
expected_bun=$(awk '$1 == "bun" { print $2; exit }' .tool-versions 2>/dev/null || true)
case "$expected_bun" in
  *[!0-9.]*|'') echo "check: could not read bun pin from .tool-versions ('$expected_bun') — refusing to gate without a named pin" >&2; exit 1 ;;
esac
actual_bun=$(bun --version 2>/dev/null || echo missing)
# Timing label derives from the pinned NODE_ENV (mode=bun-<ver>-test), not a hardcoded
# suffix: unpinning NODE_ENV later must not keep printing -dev beside other-mode figures.
mode_label="bun-$actual_bun-$NODE_ENV"
if [ "$actual_bun" != "$expected_bun" ]; then
  echo "check: bun $actual_bun on PATH, gate is pinned to bun $expected_bun (.tool-versions, packageManager, CI) — refusing to gate on the ambient toolchain" >&2
  exit 1
fi
# A fresh clone before `bun install --frozen-lockfile --ignore-scripts` otherwise fails deep in
# the gate with `tsc: command not found` (exit 127) and a pile of
# "Cannot find package 'zod'/'react'" test errors that read as code defects.
# Name the missing step up front instead.
if [ ! -x node_modules/.bin/tsc ]; then
  echo 'check: dependencies not installed (node_modules/.bin/tsc missing) — run: bun install --frozen-lockfile --ignore-scripts' >&2
  exit 1
fi
# Shell scripts are not covered by tsc.
# Shellcheck is blocking where present, and CI installs it (see .github/workflows/check.yml)
# so local and CI run the same rule set; absent locally it does not block the
# typecheck/test gate, but CI will catch what a shell without it missed. The skip
# prints its reason, so a green local run never looks shell-checked.
# tests/bin/agy is the POSIX test double exercised by tests/agysend.test.ts.
# The file list is every shell script in the tree (shebang #!/bin/…sh or
# #!…/env …sh, matched on the first line, over the whole tree — see the find
# below), not a hand-kept roster: a new script added anywhere ran nowhere
# until someone remembered this list, while CI stayed green on it unchecked.
# find, not git ls-files: the gate must also cover uncommitted new scripts,
# and work in non-git checkouts.
# The shebang is matched by token, not substring: `case "$first" in *sh)`
# also matched `#!/usr/bin/env python` lines ending in sh-like text, while
# the old fixed strings (`#!/usr/bin/env bash`) missed equally real shell
# shebangs (`#!/usr/bin/env -S bash -e`, a tab or double space after env),
# so those scripts ran nowhere in either entry point. is_shell_shebang
# below takes only a first token of sh/bash/zsh (after env's own options
# and VAR=value words), so bashful/bash-x/python stay out.
# The whole tree is searched, not just scripts/ and tests/: a shell script
# added under e.g. docs/, client/, server/, shared/ or assets/ elsewhere ran
# nowhere (the old roots covered only scripts/, tests/ and the root), so a
# defect there passed local and CI alike. Pruned: .git/, node_modules/,
# .scratch/ (test scratch output) and .gate/ (the gate-output dir, $gate_dir
# below — skipped by name here because gate_dir is set below; a non-default
# GATE_DIR under the tree is also pruned via "./$gate_dir" in the find).
# Paths print with any leading ./ stripped.
gate_dir="${GATE_DIR:-.gate}"
# Same single-name shape lint-lines/lint-yaml/lint-json refuse: the find
# prunes below pin "./$gate_dir" by exact path, so a GATE_DIR with ./,
# ../, a trailing slash or a duplicate slash matches nothing and the
# gate's own state files (or a configured dir) silently enter discovery
# while the verdict still prints "checked". A glob char (* ? [) is the
# same shape in find's -path: "s*" prunes ./scripts and ./server wholesale
# (proved: 89 of 117 files), so shell discovery silently drops scripts
# and checks a partial tree — the shell list passes scripts unchecked
# with a clean "checked" line. Refuse every glob metacharacter, not
# only separators (mirrors lint-shell.sh and lint-lines.sh). Refuse
# the shape here too (the lint steps refuse it later, but shell
# discovery runs first and needs the prune to mean something).
case "$gate_dir" in
  ""|"."|".."|./*|*/|*/*|*//*|*"\\"*|*" "*|*"*"*|*"?"*|*"["*)
    echo "check: GATE_DIR '$gate_dir' is not a single directory name — refusing (the prune would decide nothing for it)" >&2
    exit 1 ;;
esac
shell_start=$(now_s)
# An unreadable file or directory decides nothing for the scripts under it:
# `read ... || continue` and `find ... 2>/dev/null` silently omitted such a
# script (or a whole locked folder) from the shellcheck list, so CI passed
# with that script unchecked and nothing said so. Refuse by name instead:
# find's errors ride a stderr file (a pipeline's stderr cannot ride stdout
# beside the file list), and a file whose first line cannot be read because
# it is not readable is refused here — an empty file or one with no trailing
# newline also makes `read` fail, but is readable and simply not a script.
shell_find_err="$gate_dir/.shell-find.err.$$"
mkdir -p "$gate_dir" 2>/dev/null || { echo "check: cannot create $gate_dir for shell discovery — refusing" >&2; exit 1; }
: >"$shell_find_err" || { echo "check: cannot write $shell_find_err — refusing" >&2; exit 1; }
# True only for a shell shebang: the interpreter token (after /bin/, or after
# env's options/assignments) is exactly sh, bash or zsh. Mirrored in
# scripts/lint-shell.sh; keep the two in step.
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
    printf 'check: %s is not readable — shell discovery decides nothing for it, refusing\n' "${f#./}" >&2
    printf '%s\n' "${f#./}"
    continue
  fi
  # `read` fails at EOF without a newline yet still fills `first`: a final
  # line with no trailing newline is still that file's first line, so keep
  # it when non-empty instead of dropping the file from discovery
  # (mirrors scripts/lint-shell.sh; pinned in tests/tasks.test.ts).
  first=""
  IFS= read -r first < "$f" 2>/dev/null || [ -n "$first" ] || continue
  if is_shell_shebang "$first"; then
    printf '%s\n' "${f#./}"
  fi
done | LC_ALL=C sort -u) || {
  echo 'check: shell discovery failed (find/sort/read pipeline) — deciding nothing for scripts it may have dropped, refusing' >&2
  exit 1
}
# pipefail above refuses a stage that exits nonzero, but not one killed
# mid-stream whose buffered prefix still let every stage exit 0 —
# discovery would then decide on a partial tree while printing
# "checked" over it (the lint-shell.sh re-walk shape; mirroring its
# status refusal here closes the nonzero half, the re-walk there the
# killed-mid-stream half — find-stage truncation stays PATH-trust scope).
if [ -s "$shell_find_err" ]; then
  echo 'check: shell discovery (find) reported unreadable paths — deciding nothing for scripts under them, refusing:' >&2
  cat "$shell_find_err" >&2
  exit 1
fi
# An unreadable entry rides the list above (already refused by name on
# stderr); re-test each survivor so it refuses the gate instead of reaching
# shellcheck as one of the scripts checked.
if printf '%s\n' "$shell_files" | while IFS= read -r f; do [ -n "$f" ] || continue; [ -r "$f" ] || exit 1; done; then :; else
  echo 'check: an unreadable file was found during shell discovery — refusing (see above)' >&2
  exit 1
fi
# Discovery is over: drop this run's private find-errors file (a shared name
# let a second gate's truncate erase the first gate's unreadable-path refusal).
rm -f "$shell_find_err" 2>/dev/null || true
# A whole-tree scan that finds nothing decides nothing (this script is one).
if [ -z "$shell_files" ]; then
  echo 'check: no shell scripts found to check — refusing (this script itself is one)' >&2
  exit 1
fi
# Shellcheck runs concurrent with the lock, regen and the pair below: it
# reads only the discovered shell scripts (none produced by regen/tsc/tests)
# and nothing reads its output but the verdict after the pair, so serially
# ordering it ahead of the pair put its whole wall time on the chain that
# ends last for every passing run. The trade is fail-fast: a shell defect
# now refuses after the pair instead of before it (the pair is minutes-scale
# in CI; a shell-only defect is the rare case, a passing run the common one).
# Discovery stays serial and refusal-shaped as above. The background run
# gets its own process group (set -m) and is named in stop_steps below, so
# INT/TERM/HUP/QUIT and every exit path past its fork kill it like the pair;
# exits before that fork (discovery refusals above) have no child to orphan.
# Its verdict is still decided before any other step's output is trusted:
# waited on, rc/log/end kept in $gate_dir like the pair's, and a failed or
# missing shellcheck refuses the gate even if tsc/tests passed.
# Array, not unquoted $shell_files: word splitting would break a path with
# spaces and draws a shellcheck warning of its own. The count is the array
# length (non-empty entries only, as the loop keeps them) — the verdict
# lines below read it instead of three `printf | grep -c .` forks over the
# same list.
shell_argv=()
while IFS= read -r f; do
  if [ -n "$f" ]; then shell_argv+=("$f"); fi
done <<< "$shell_files"
shell_files_n="${#shell_argv[@]}"
# Per-run suffix: this run forks before the gate lock below, so a rival
# gate sharing the fixed log/rc/end names truncates or removes the
# holder's verdict artifacts in the window before its own lock refusal
# (B's `: >shellcheck.log` raced A's run). The lock holder renames its
# private trio onto the fixed names once it holds the lock (see below),
# so the kept artifacts CI uploads keep their names and stay one run's.
shell_log_priv="$gate_dir/.shellcheck.log.$$"
shell_rc_priv="$gate_dir/.shellcheck.rc.$$"
shell_end_priv="$gate_dir/.shellcheck.end.$$"
shell_log="$shell_log_priv"
shell_rc_file="$shell_rc_priv"
shell_end_file="$shell_end_priv"
shell_pid=""
shell_state=""
# Discovery ends here, never at the verdict: the concurrent run and the
# pair start after it, so a later read would price their wall time as
# discovery (the skipped line below once printed the whole pair's time).
shell_discovery_end=$(now_s)
# Pin the checker to CI's line (0.10.0-2, check.yml): an ambient 0.9/0.11
# under `bun run check` has a different rule set than CI's, so a local pass
# can turn red only after push — the same drift lint-shell.sh refuses.
# `shellcheck --version` prints `version: X.Y.Z`; require 0.10.* and refuse
# loudly (with the pin named, like the skipped line) instead of gating on
# an unnamed checker. Absent still reads skipped/missing_ci below.
shellcheck_version=$(shellcheck --version 2>/dev/null | awk '$1 == "version:" { print $2; exit }' || true)
case "$shellcheck_version" in
  0.10.*|'') ;;
  *)
    echo "check: shellcheck $shellcheck_version on PATH, CI is pinned to shellcheck 0.10.0-2 (.github/workflows/check.yml) — refusing to gate on a different rule set; install shellcheck 0.10.x or remove it from PATH to skip loudly" >&2
    exit 1 ;;
esac
if command -v shellcheck >/dev/null 2>&1; then
  shell_state=run
  : >"$shell_log" || { echo "check: cannot write $shell_log for the shellcheck run — refusing" >&2; exit 1; }
  rm -f "$shell_rc_file" "$shell_end_file"
  # Hold INT/TERM/HUP/QUIT across the fork-to-pid-assign window (same shape
  # as the pair launch below): a signal there ran the traps with shell_pid
  # still empty and orphaned the just-forked run. Recording traps stash the
  # code; the real traps are re-armed at stop_steps below, which a stashed
  # signal then honours before any wait.
  pending_signal=""
  trap 'pending_signal=130' INT
  trap 'pending_signal=143' TERM
  trap 'pending_signal=129' HUP
  trap 'pending_signal=131' QUIT
  # Arm the EXIT stop before the fork, not after lock acquisition below: exits
  # between here and that trap (lint-lines refusal, lock refusal) ran with no
  # EXIT trap at all and orphaned this run — its group kept writing
  # shellcheck.log/rc/end into $gate_dir while the next gate reused those
  # paths (reproduced: a lint-lines failure left the group sleeping 16s+
  # after the gate hung/exited unsettled). The private per-run names above
  # also keep a lock-refused rival's run off the holder's artifacts.
  # stop_early_shellcheck is the
  # pre-lock form: no gate_lock is published yet, so there is no lock to
  # release — kill the group only. The full stop_shellcheck/release_lock
  # EXIT trap below replaces this one once the lock is ours; the TERM here
  # reaches the group leader, which exits and takes the run with it.
  stop_early_shellcheck() {
    # Bounded reap, same stakes as stop_group below: TERM to the group kills
    # the leader at once, but a TERM-trapped grandchild (shellcheck's own
    # child) ignores it and lives on writing shellcheck.log/rc/end — a plain
    # wait on the leader would block for it, and TERM alone leaves it
    # orphaned under the next gate. Poll the group like stop_group does:
    # reap the leader in a throwaway subshell, escalate to KILL at ~2s, give
    # up at ~4s (an uninterruptible member cannot be killed; hanging past
    # every signal decides worse than leaving it).
    local tries=0 reaper="" alive
    # Mask the stop signals for the rest of this exit: the INT/TERM/HUP/QUIT
    # traps run stop_steps; exit — a second signal landing here interrupts
    # the poll, the nested stop returns at once via stop_group_active, and
    # the nested exit abandons every group not yet reaped (still writing
    # verdict artifacts under a released lock; reproduced with TERM-trapped
    # fake steps: gate exited, all three steps alive). Ignored here, the
    # second signal decides nothing and the outer trap exits as planned;
    # the bounded KILL escalation below still ends each group.
    trap '' INT TERM HUP QUIT
    if [ -n "${shell_pid:-}" ]; then
      kill -TERM -- "-$shell_pid" 2>/dev/null || kill -TERM "$shell_pid" 2>/dev/null || true
      (wait "$shell_pid" 2>/dev/null) &
      reaper=$!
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
      kill "$reaper" 2>/dev/null || true
      wait "$reaper" 2>/dev/null || true
      shell_pid=""
    fi
  }
  trap 'stop_early_shellcheck' EXIT
  set -m
  # Same set -e condition capture as the parallel pair below: a failing
  # shellcheck must still stamp its rc/end (the missing_ci refusal reads
  # the rc file, and a wrapper killed by set -e left the verdict to a
  # wait failure instead of the step's own exit).
  { step_rc=0; shellcheck --severity=style "${shell_argv[@]}" >"$shell_log" 2>&1 || step_rc=$?; echo "$step_rc" >"$shell_rc_file" || true; now_s >"$shell_end_file" || true; } &
  shell_pid=$!
  set +m
elif [ -n "${CI:-}" ]; then
  shell_state=missing_ci
  # No run this time: the verdict below refuses on missing_ci itself, so
  # clearing fixed names here would only let a lock-refused rival erase
  # the holder's kept artifacts (same race as the run branch). The holder
  # clears them under the lock, where no rival can interleave.
else
  shell_state=skipped
fi

# Line-length cap (scripts/lint-lines.sh, 400 bytes): every hand-written
# source line in the tree passes as-is (longest is 396 bytes,
# shared/narrator.ts:422), so refusal here costs nothing today and stops a new unbounded line
# from landing. Unlike shellcheck this needs no install, so it blocks
# locally and in CI alike; a missing/unreadable file refuses via the script.
lines_start=$(now_s)
if ! bash scripts/lint-lines.sh; then
  fail_fig=$(secs "$lines_start" "$(now_s)"); echo "lint:lines: FAILED after $fail_fig $(wall_suffix "$fail_fig") mode=$mode_label — refusing" >&2
  exit 1
fi
lines_wall=$(secs "$lines_start" "$(now_s)")
if [ "$lines_wall" = unknown ]; then
  printf 'lint:lines: unknown wall (decides nothing) mode=%s\n' "$mode_label"
else
  printf 'lint:lines: %ss wall mode=%s\n' "$lines_wall" "$mode_label"
fi

# YAML validity (scripts/lint-yaml.ts): every .yml/.yaml in the tree —
# today the CI workflow itself — must parse under the pinned Bun before
# anything else decides; a workflow that cannot parse fails at GitHub
# instead of here, so refusing locally costs nothing and names the file.
yaml_start=$(now_s)
if ! bun scripts/lint-yaml.ts; then
  fail_fig=$(secs "$yaml_start" "$(now_s)"); echo "lint:yaml: FAILED after $fail_fig $(wall_suffix "$fail_fig") mode=$mode_label — refusing" >&2
  exit 1
fi
yaml_wall=$(secs "$yaml_start" "$(now_s)")
if [ "$yaml_wall" = unknown ]; then
  printf 'lint:yaml: unknown wall (decides nothing) mode=%s\n' "$mode_label"
else
  printf 'lint:yaml: %ss wall mode=%s\n' "$yaml_wall" "$mode_label"
fi

# JSON validity (scripts/lint-json.ts): every .json in the tree — today
# package.json, tsconfig.json, paseo-plugin.json and assets/art/sheets.json
# — must parse before anything else decides; paseo-plugin.json is parsed by
# no other gate step (tsc's include names no .json, regen:art reads only
# sheets.json), so without this a malformed manifest merges green and fails
# only at `paseo plugin install`.
json_start=$(now_s)
if ! bun scripts/lint-json.ts; then
  fail_fig=$(secs "$json_start" "$(now_s)"); echo "lint:json: FAILED after $fail_fig $(wall_suffix "$fail_fig") mode=$mode_label — refusing" >&2
  exit 1
fi
json_wall=$(secs "$json_start" "$(now_s)")
if [ "$json_wall" = unknown ]; then
  printf 'lint:json: unknown wall (decides nothing) mode=%s\n' "$mode_label"
else
  printf 'lint:json: %ss wall mode=%s\n' "$json_wall" "$mode_label"
fi

mkdir -p "$gate_dir"
# Single gate at a time per gate_dir: the parallel pair and verdict files
# below share fixed paths (typecheck.log/test.log/*.rc/junit/timings, and
# regen:art's server/art.ts checksum), so two overlapping gates interleave
# writes and one can pass on the other's rc/junit. Lock with an atomic
# mkdir (portable; no flock on macOS). A killed gate leaves the lock dir:
# the next run removes it only when the pid inside is dead.
gate_lock="$gate_dir/.lock"
# Reclaiming a stale lock is itself a race: several gates can read the same
# dead pid and mv the same .lock at once. Serialize the mv/pid-check/mkdir
# sequence under its own short-lived mkdir mutex (.lock.reclaim, no pid
# file: a holder killed mid-reclaim leaves it behind, so a contender that
# cannot take it refuses rather than reclaiming unlocked — remove it by
# hand only when no gate is running). Inside the mutex the pid re-check
# and the rename are atomic against other reclaimers: a release/recreate
# between the outer pid read and the mutex is caught by re-reading the
# pid under the mutex, and a stolen live lock is restored by rename —
# which cannot nest (mv onto an existing dir nests the source inside it,
# leaving the live lock's pid file shadowed and two gates believing they
# hold it), so the restore refuses without touching the live lock.
gate_reclaim_lock="$gate_dir/.lock.reclaim"
if ! mkdir "$gate_lock" 2>/dev/null; then
  lock_pid=$(cat "$gate_lock/pid" 2>/dev/null || echo "")
  case "$lock_pid" in *[!0-9]*|'')
    echo "check: $gate_lock held with no live pid (stale or racing) — refusing; remove $gate_lock if no gate is running" >&2
    exit 1 ;;
  esac
  if kill -0 "$lock_pid" 2>/dev/null; then
    echo "check: another gate (pid $lock_pid) is already running for $gate_dir — refusing to overlap verdict artifacts" >&2
    exit 1
  fi
  mkdir "$gate_reclaim_lock" 2>/dev/null || { echo "check: $gate_reclaim_lock held — another gate is reclaiming a stale lock (or a reclaim was killed mid-way); refusing; remove $gate_reclaim_lock only if no gate is running" >&2; exit 1; }
  # Holder is gone: rename the stale lock aside, verify it still carries
  # the dead pid just re-read, then take the freed name with mkdir — all
  # under the reclaim mutex above. The rename alone is not the claim: a
  # contender preempted between the pid check above and its mv can rename
  # whatever now sits at .lock — including a live successor's fresh lock —
  # steal it aside, and mkdir its own, after which two gates interleave
  # verdict artifacts. So verify the renamed dir still carries the dead
  # pid seen above; a mismatch names a stolen live lock: restore it under
  # its name only while .lock is still free (mv onto an existing dir
  # would nest it inside the successor's lock) and refuse.
  reclaim_pid=$(cat "$gate_lock/pid" 2>/dev/null || echo "")
  case "$reclaim_pid" in *[!0-9]*|'')
    rmdir "$gate_reclaim_lock" 2>/dev/null || true
    echo "check: $gate_lock held with no live pid (stale or racing) — refusing; remove $gate_lock if no gate is running" >&2
    exit 1 ;;
  esac
  if kill -0 "$reclaim_pid" 2>/dev/null; then
    rmdir "$gate_reclaim_lock" 2>/dev/null || true
    echo "check: another gate (pid $reclaim_pid) is already running for $gate_dir — refusing to overlap verdict artifacts" >&2
    exit 1
  fi
  if mv "$gate_lock" "$gate_lock.stale.$$" 2>/dev/null; then
    claimed_pid=$(cat "$gate_lock.stale.$$/pid" 2>/dev/null || echo "")
    if [ "$claimed_pid" = "$reclaim_pid" ]; then
      rm -rf "$gate_lock.stale.$$"
      if mkdir "$gate_lock" 2>/dev/null; then
        rmdir "$gate_reclaim_lock" 2>/dev/null || true
      else
        rmdir "$gate_reclaim_lock" 2>/dev/null || true
        echo "check: could not take $gate_lock — another gate is starting, refusing" >&2
        exit 1
      fi
    elif mkdir "$gate_lock" 2>/dev/null; then
      # Restore by mkdir-claim, never mv: mv onto an existing dir NESTS the
      # source inside it (mv(1) semantics, reproduced), shadowing the live
      # lock's pid file while this branch reported the lock restored — and
      # a test-then-mv still nests if a third holder mkdirs in between.
      # mkdir is atomic test-and-set: it either claims the free name (then
      # the stolen lock's pid is copied in) or fails on a third holder
      # without touching it. A contender reading the brief empty pid
      # refuses fail-closed, as with any fresh lock.
      cat "$gate_lock.stale.$$/pid" >"$gate_lock/pid" 2>/dev/null || true
      rm -rf "$gate_lock.stale.$$" 2>/dev/null || true
      rmdir "$gate_reclaim_lock" 2>/dev/null || true
      echo "check: $gate_lock changed underfoot while reclaiming a stale lock (claimed pid $claimed_pid, live lock restored) — refusing" >&2
      exit 1
    else
      # A third holder took the name: never mv the stolen lock onto it (that
      # nests inside the live lock); delete only our aside copy and refuse.
      rm -rf "$gate_lock.stale.$$" 2>/dev/null || true
      rmdir "$gate_reclaim_lock" 2>/dev/null || true
      echo "check: $gate_lock changed underfoot while reclaiming a stale lock — refusing" >&2
      exit 1
    fi
  else
    rmdir "$gate_reclaim_lock" 2>/dev/null || true
    echo "check: $gate_lock changed underfoot while reclaiming a stale lock — refusing" >&2
    exit 1
  fi
fi
publish_lock_pid() {
  # Publish-by-link (scripts/embed-art.ts): write our pid into a private temp
  # inside the lock dir, then link() it onto $gate_lock/pid. link is atomic
  # test-and-set inside an already-claimed dir, so no contender can observe
  # an empty pid file (the old mkdir-then-printf window read as stale and
  # refused a live gate) or read a half-written pid. On a filesystem without
  # hard links the plain write still runs — the dir remains the claim.
  local tmp_pid="$gate_lock/.pid.tmp.$$"
  printf '%s\n' "$$" >"$tmp_pid" 2>/dev/null || return 1
  ln "$tmp_pid" "$gate_lock/pid" 2>/dev/null || printf '%s\n' "$$" >"$gate_lock/pid" 2>/dev/null || { rm -f "$tmp_pid" 2>/dev/null || true; return 1; }
  rm -f "$tmp_pid" 2>/dev/null || true
}
# Arm EXIT trap before pid publish: publish failure must release lock and
# stop concurrent shellcheck group, not leak lock/orphan group. Later
# definitions/trap below re-arm same handlers harmlessly.
release_lock() {
  local trash="$gate_lock.stale.$$" held=""
  if mv "$gate_lock" "$trash" 2>/dev/null; then
    held=$(cat "$trash/pid" 2>/dev/null || true)
    # Empty held = pid publish never landed: this run created the dir and
    # no contender can reclaim an empty-pid lock, so it is still ours.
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
stop_shellcheck() {
  declare -F stop_early_shellcheck >/dev/null 2>&1 && stop_early_shellcheck
  return 0
}
trap 'stop_shellcheck; release_lock' EXIT
publish_lock_pid || { echo "check: could not publish pid into $gate_lock — refusing" >&2; exit 1; }
# A stolen lock may already have been reclaimed from us by then; only ever
# remove the lock that still carries our pid. Rename-aside claims the exact
# directory this run holds (the name stops naming it atomically), then the
# pid re-check names the victim before any rm: the old check-then-rm-by-name
# deleted a successor's fresh lock when a reclaimer renamed ours aside and
# recreated .lock between the check and the rm (reproduced). Publish the
# rename first, verify, only then delete the renamed-aside copy.
release_lock() {
  local trash="$gate_lock.stale.$$" held=""
  if mv "$gate_lock" "$trash" 2>/dev/null; then
    held=$(cat "$trash/pid" 2>/dev/null || true)
    # Empty held = pid publish never landed: this run created the dir and
    # no contender can reclaim an empty-pid lock, so it is still ours.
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
# The lock is ours now: a skipped/missing run clears the fixed verdict
# names here (never pre-lock, above) so a stale rc/log cannot be misread
# as this run's, and a run renames its private trio onto the fixed names
# the verdict and CI artifact upload read. The forked shellcheck writes
# its private log path (opened at fork); rename after it exits is safe
# only once it is reaped, so a still-running run keeps writing privately
# and the verdict-side wait below renames after reaping it.
publish_shell_verdict() {
  # A failed mv must refuse, not fall through to the fixed names: `|| true`
  # left shell_rc_file pointing at a stale fixed shellcheck.rc from a prior
  # run, so a failing shellcheck read as the old 0 and passed the gate
  # (reproduced by blocking the rename). The private trio is the verdict:
  # if it cannot be published, the run decided nothing.
  if ! mv -f "$shell_log_priv" "$gate_dir/shellcheck.log" 2>/dev/null; then
    printf 'check: could not publish shellcheck log — decides nothing, refusing\n' >&2
    return 1
  fi
  if ! mv -f "$shell_rc_priv" "$gate_dir/shellcheck.rc" 2>/dev/null; then
    printf 'check: could not publish shellcheck rc — decides nothing, refusing\n' >&2
    return 1
  fi
  if ! mv -f "$shell_end_priv" "$gate_dir/shellcheck.end" 2>/dev/null; then
    printf 'check: could not publish shellcheck end stamp — decides nothing, refusing\n' >&2
    return 1
  fi
  shell_log="$gate_dir/shellcheck.log"
  shell_rc_file="$gate_dir/shellcheck.rc"
  shell_end_file="$gate_dir/shellcheck.end"
}
if [ "$shell_state" = run ]; then
  # Nothing to publish yet: verdict reads wait for the reap below.
  :
else
  rm -f "$gate_dir/shellcheck.rc" "$gate_dir/shellcheck.end" "$gate_dir/shellcheck.log"
fi
# Exits between acquiring the lock and the stop_steps traps below (publish
# failure, regen failure) must not orphan the concurrent shellcheck run: it
# writes only its own log/rc/end in $gate_dir, and a survivor would race the
# next gate's verdict artifacts there. Kill its group on EXIT until the
# signal traps take over (stop_group is defined just below; the EXIT trap
# fires only after it exists). The pre-lock window is covered by the early
# EXIT trap armed at the fork above, which this trap replaces.
stop_shellcheck() {
  # Reap like stop_early_shellcheck above: TERM alone orphans a
  # TERM-trapping grandchild still writing its private log, and a plain
  # wait blocks on a leader that ignores TERM (never escalating).
  # stop_group cannot run here: it is defined below this EXIT trap, and
  # this trap replaces the early one that already carries the bounded
  # poll — sequence it by identity instead of duplicating the loop:
  # stop_early_shellcheck polls the same group and clears shell_pid.
  # It exists only on the run branch (skipped/missing never forked), so
  # guard the call: an undefined function in the EXIT trap must not
  # error before release_lock runs.
  declare -F stop_early_shellcheck >/dev/null 2>&1 && stop_early_shellcheck
  return 0
}
trap 'stop_shellcheck; release_lock' EXIT
# HUP/QUIT must stop the pair too: a dropped terminal kills the gate with
# HUP, whose default action (terminate at once, EXIT trap still runs)
# releases the lock while the step subshells survive in their own groups,
# still writing rc/junit into this gate dir — the next gate then races
# them. QUIT's default (core dump) likewise orphans the steps; trapping
# it interrupts the pending `wait` below like INT/TERM.
# INT/TERM/HUP/QUIT must also stop the parallel pair below before exiting: bash
# interrupts a pending wait for the signal trap, and a bare `exit` there
# would orphan the step subshells — still writing rc/junit into this gate
# dir under a lock the EXIT trap has just released, so the next gate's
# verdict artifacts race a dead gate's survivors. stop_steps kills each
# step's whole process group (set -m below puts a step subshell in its own
# group; killing only the subshell leaves its bun grandchild alive) and
# waits for it, so no writer outlives the lock. Defined here, before any
# step can start; harmless where the pair has not launched yet.
tsc_pid=""
test_pid=""
regen_pid=""
# Reap one step group to emptiness (bounded): TERM to the group kills the
# step subshell at once, so a plain `wait $p` returns even when a bun
# grandchild ignored TERM and lives on (reparented, still writing
# junit/timings into this gate dir under a lock the EXIT trap is about to
# release) -- and `wait` in the poll loop would block forever on a leader
# that ignores TERM, never reaching any escalation. So the leader is reaped
# by a throwaway subshell `(wait $p) &` while this loop only polls the
# GROUP (kill -0 on the pgid answers while any member lives, zombie leader
# included until the reaper collects it), escalates to KILL after ~2s of
# grace, and gives up after ~4s: an uninterruptible (D-state) member cannot
# be killed, and hanging past every signal decides worse than leaving it.
stop_group() {
  local p="$1" tries=0 reaper="" alive
  [ -n "$p" ] || return 0
  [ -n "${stop_group_active:-}" ] && return 0
  # Mask the stop signals while stopping (see stop_early_shellcheck): a
  # second INT/TERM/HUP/QUIT mid-poll re-ran `stop_steps; exit ...`, the
  # nested stop returned via the guard above, and the nested exit released
  # the gate lock with the unreaped groups — TERM-trapped grandchildren
  # included — still writing verdict artifacts the next gate races
  # (reproduced). Masked, it is discarded; the first signal's trap exits
  # once every group below is reaped or the bounded give-up fires.
  trap '' INT TERM HUP QUIT
  stop_group_active=1
  kill -TERM -- "-$p" 2>/dev/null || kill -TERM "$p" 2>/dev/null || true
  (wait "$p" 2>/dev/null) &
  reaper=$!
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
  kill "$reaper" 2>/dev/null || true
  wait "$reaper" 2>/dev/null || true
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
# A signal stashed across the shellcheck fork window stops its group before
# anything else runs (the pair has not launched; the EXIT trap also covers
# the release, and stop_shellcheck here reaps the group first). The :- form:
# pending_signal is only set on the shellcheck-run path, and set -u must not
# refuse the skipped/missing paths for never naming it.
if [ -n "${pending_signal:-}" ]; then stop_steps; exit "$pending_signal"; fi
tsc_log="$gate_dir/typecheck.log"
test_log="$gate_dir/test.log"
junit="$gate_dir/junit.xml"
timings="$gate_dir/timings.json"
: >"$tsc_log"; : >"$test_log"
# Clear last run's verdict artifacts first: a step killed before rewriting its
# rc/junit would otherwise leave a stale pass behind ([ -f junit ] below).
# timings is kept on purpose, but only as scheduler input: bun reads it via
# --timings to start the slowest files first (balanced sharding), and
# --update-timings rewrites it from this run. It never counts as a verdict —
# the completeness checks below still require this run to have rewritten
# every file's entry with a positive ms, so a stale key alone cannot pass.
# (Deleting it here, as before, silently scheduled every run blind.)
# An unreadable/corrupt prior timings file must mean "no reuse", not a gate
# failure: bun exits 1 on invalid JSON or a wrong version before running any
# test, so validate it as the scheduler shape first and drop it if it does
# not read as {"version":1,"files":{...positive ints...}}. A missing file is
# fine (first run writes it). Validation is bun's own shape check, re-stated
# here only to decide reuse-vs-drop; the verdict never reads this copy.
# A shape-valid file naming a deleted test file is stale input the same way:
# bun merges by carrying unrun keys forward, so the ghost key survived run
# after run and the verdict's phantom-key refusal then failed every later
# local gate on work no step could shed (reproduced: a merged-away
# tests/gifcap2.test.ts key kept .gate/timings.json poisoned across gates).
# Stale keys mean no reuse like any unreadable input: drop the file whole
# (this run rewrites it from the files it actually runs) and say so; the
# verdict's phantom check below still refuses a key for a file deleted
# mid-run, which this pre-check cannot see.
timings_input=""
if [ -s "$timings" ]; then
  # One bun parse for both verdicts: the shape check and the key list read the
  # same file, so a second parse (whatever it printed) could only re-read what
  # the first already validated — and on a racing rewrite, disagree with it.
  # Keys ride stdout prefixed so a shape-valid empty files object stays distinct
  # from the shape-invalid exit-1 path; the while loop below strips the prefix.
  # The validator lives in scripts/validate-timings.ts (cap 400): a
  # backslash-newline inside single quotes reaches bun literally, so an
  # inline `bun -e` cannot wrap.
  timings_err_file="$gate_dir/timings.err"
  if timings_checked=$(bun scripts/validate-timings.ts "$timings" 2>"$timings_err_file") && [ "${timings_checked%%$'\n'*}" = "OK" ]; then
    stale_keys=""
    # Strip the OK sentinel line; the shape check above guarantees it leads.
    timing_keys="${timings_checked#*$'\n'}"
    [ "$timing_keys" != "$timings_checked" ] || timing_keys=""
    while IFS= read -r k || [ -n "$k" ]; do
      [ -n "$k" ] || continue
      case "$k" in tests/*) ;; *) stale_keys="$stale_keys $k"; continue ;; esac
      if [ ! -f "$k" ]; then stale_keys="$stale_keys $k"; fi
    done <<< "$timing_keys"
    if [ -n "$stale_keys" ]; then
      rm -f "$timings"
      printf 'timings: previous %s names files not on disk (stale scheduler keys:%s) — dropped, scheduling without it\n' "$timings" "$stale_keys" >&2
    else
      timings_input="$timings"
      printf 'timings: reusing %s from previous run for longest-first scheduling (scheduler input only, not a verdict)\n' "$timings"
    fi
  else
    # Name why the validator refused (its stderr, kept one line): discarding
    # it posed a pin refusal or a shape refusal as a merely corrupt file,
    # so the drop read as data loss rather than the verdict it was.
    timings_reason=$(head -n 1 "$timings_err_file" 2>/dev/null || true)
    [ -n "$timings_reason" ] || timings_reason="validate-timings refused without naming a reason"
    # Name what the drop discards, like the stale-keys lane above: an
    # unreadable file still carries keys a grep can read, and scheduling
    # blind must say which files lost their recorded durations.
    dropped_keys=$(grep -o '"tests/[^"]*"[[:space:]]*:' "$timings" 2>/dev/null | sed 's/^"//; s/"[[:space:]]*:$//' | tr '\n' ' ' || true)
    rm -f "$timings"
    printf 'timings: previous %s unreadable as scheduler input — dropped (keys discarded:%s; %s), scheduling without it\n' "$timings" "${dropped_keys:+ $dropped_keys}" "$timings_reason" >&2
  fi
else
  printf 'timings: no previous %s — scheduling blind this run (it writes timings for the next)\n' "$timings"
fi
rm -f "$junit" \
  "$gate_dir/typecheck.rc" "$gate_dir/typecheck.end" \
  "$gate_dir/test.rc" "$gate_dir/test.end"
# When timings_input is empty this run starts blind (its --timings path is
# absent or was just dropped): bun creates it via --update-timings. When it
# is set, the same path is both input and output (bun merges: it rewrites
# only files it ran, carrying keys for files it did not — which is why the
# verdict below requires a positive entry for every file on disk and refuses
# any key naming a file not on disk, stale or fresh alike).

# Generated-art freshness: regenerating server/art.ts from assets/art/ must
# be a no-op on the working tree (hash before vs after, so uncommitted but
# correct art changes pass and non-git checkouts work). Runs before the
# parallel steps so a stale embed fails locally with the regen command
# named, not only in CI.
# No `|| echo missing` fallback: a failed checksum compares equal to itself
# below and passes stale art as fresh (the required-tool check above makes
# cksum present, but a file made unreadable mid-gate must still refuse).
regen_start=$(now_s)
art_before=$(cksum server/art.ts) || { echo 'check: could not checksum server/art.ts before regen — refusing' >&2; exit 1; }
# Regen runs in its own process group (set -m here, moved up from the
# parallel pair) and is waited on like a step, so stop_steps can kill its
# whole tree on INT/TERM/HUP/QUIT: as a foreground child, a signal sent
# only to the gate pid (CI cancel, `kill <gate>`) orphaned the bun regen
# grandchild, which kept rewriting server/art.ts (under embed-art's own
# lock, bounded) after this gate released its lock.
set -m
# The step runs through a wrapper subshell (its own group leader) that
# records the bun rc to a private file: stop_group's throwaway reaper
# subshell may collect the wrapper before this wait reads its status, so
# the rc file — written before the wrapper exits — is the only verdict
# that survives either reap path.
regen_rc_file="$gate_dir/.regen.rc.$$"
rm -f "$regen_rc_file" 2>/dev/null || true
# Hold INT/TERM/HUP/QUIT across the fork-to-pid-assign window (same shape
# as the shellcheck run and the parallel pair below): the real stop_steps
# traps are armed here, so a signal landing between the fork and
# `regen_pid=$!` ran stop_steps with regen_pid still empty, exited, and
# orphaned the just-forked regen group — it kept rewriting server/art.ts
# and regen-art.log past the released gate lock, racing the next gate's
# own regen (reproduced with the window widened: gate exited 143 while
# a TERM-trapped grandchild lived on). Recording traps stash the code;
# the traps armed above are restored verbatim right after the assignment
# (captured, not re-typed, so this window cannot drift from the armed
# set), and a stashed signal then runs stop_steps before any wait.
regen_saved_traps=$(trap)
regen_pending_signal=""
trap 'regen_pending_signal=130' INT
trap 'regen_pending_signal=143' TERM
trap 'regen_pending_signal=129' HUP
trap 'regen_pending_signal=131' QUIT
# Same set -e condition capture as the parallel pair: a failing regen
# must still record its rc (a set -e-killed wrapper read as rc=1 with no
# log line naming the step's own exit).
{ step_rc=0; bun run regen:art >"$gate_dir/regen-art.log" 2>&1 || step_rc=$?; echo "$step_rc" >"$regen_rc_file" || true; } &
regen_pid=$!
eval "$regen_saved_traps"
if [ -n "$regen_pending_signal" ]; then stop_steps; exit "$regen_pending_signal"; fi
regen_rc=0
# Reap the whole group, not the leader alone: a plain `wait` returns the
# instant the leader dies on TERM while a TERM-ignoring grandchild (bun
# does not forward the group TERM to its children) lives on rewriting
# server/art.ts. That orphan then outlived the gate lock (reproduced:
# gate TERM, leader dead, grandchild ticking past the released lock,
# racing the next gate's own regen) — on the signal path stop_steps'
# bounded poll already reaped to emptiness before exiting, but the
# failure branch below exited via the EXIT trap (stop_shellcheck;
# release_lock) with this group never reaped. Poll the group to
# emptiness here too (same bounded shape as stop_group: TERM, KILL
# escalation at ~2s, give up at ~4s for an uninterruptible member),
# then read the recorded rc. A signal landing mid-poll still takes the
# stop_steps trap first — bash runs it at the next command boundary —
# so this inline poll only ever runs on the trap-free path. Success
# path: bun exits only when its work is done, so the group is already
# empty and the first poll breaks at once.
regen_tries=0
while kill -0 -- "-$regen_pid" 2>/dev/null; do
  # Happy path: the wrapper leader is alive and regen is simply running
  # (seconds-scale) — poll without any kill: a bare wait would return on
  # the leader alone, but with no signal the leader exits only when bun
  # does, group included. The orphan shape is leader DEAD with the group
  # non-empty (killed leader, TERM-ignoring grandchild): only then
  # escalate — TERM the group at once, KILL at ~2s, give up at ~4s for an
  # uninterruptible member, exactly like stop_group. Polling at 0.1s on
  # the happy path adds no latency to the verdict (regen dominates).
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
# Collect the leader in a throwaway subshell (stop_group's shape), never a
# bare wait: after the 40-try give-up on an uninterruptible leader a plain
# wait would block forever on it and never reach the verdict, while the
# throwaway reaper collects a zombie leader the poll already emptied past
# and is killed-and-reaped when the group is (or timed out) empty. Its rc
# is discarded either way — the rc file above is the verdict.
(wait "$regen_pid" 2>/dev/null) &
regen_reaper=$!
kill "$regen_reaper" 2>/dev/null || true
wait "$regen_reaper" 2>/dev/null || true
if [ -f "$regen_rc_file" ]; then
  regen_rc=$(cat "$regen_rc_file" 2>/dev/null || echo 1)
  case "$regen_rc" in *[!0-9]*|'') regen_rc=1 ;; esac
else
  # No rc recorded: the wrapper was killed before it could write one
  # (group KILL, or a signal reap) — decides nothing, refuse like a
  # failed regen. The signal path never reaches here (exit in trap).
  regen_rc=1
fi
rm -f "$regen_rc_file" 2>/dev/null || true
regen_pid=""
set +m
if [ "$regen_rc" -ne 0 ]; then
  echo "regen:art failed (see $gate_dir/regen-art.log)" >&2
  cat "$gate_dir/regen-art.log" >&2
  exit 1
fi
art_after=$(cksum server/art.ts) || { echo 'check: could not checksum server/art.ts after regen — refusing' >&2; exit 1; }
if [ "$art_before" != "$art_after" ]; then
  echo 'server/art.ts is stale vs assets/art/ — run: bun run regen:art and commit server/art.ts with the art change' >&2
  exit 1
fi
regen_wall=$(secs "$regen_start" "$(now_s)")
if [ "$regen_wall" = unknown ]; then
  printf 'art regen: unknown wall (decides nothing) mode=%s (server/art.ts up to date)\n' "$mode_label"
else
  printf 'art regen: %ss wall mode=%s (server/art.ts up to date)\n' "$regen_wall" "$mode_label"
fi

# gate_start is taken at the top of the script, so 'check total' below prices
# shellcheck, regen and the parallel pair — every step, not only its tail.
# Job control puts each background step subshell in its own process group
# (pgid = its pid), which stop_steps targets; without it a step shares
# this script's group and a group kill would hit the gate itself.
set -m
total_start=$gate_start
# Hold INT/TERM/HUP/QUIT across the fork-to-pid-assign window below: a signal
# delivered between a step's `&` and its `pid=$!` ran stop_steps with that pid
# still empty, exited, and released the gate lock (EXIT trap) while the just-
# forked step — now in its own group — kept writing rc/junit into this gate
# dir for the next gate to race. Recording traps cannot kill yet (no pid named
# to kill); they stash the exit code and the real stop_steps traps are re-armed
# only once BOTH pids are assigned, then a stashed signal stops both groups
# before any wait. The window is two forks and two assignments; a signal in it
# is deferred by those instructions, never dropped.
pending_signal=""
trap 'pending_signal=130' INT
trap 'pending_signal=143' TERM
trap 'pending_signal=129' HUP
trap 'pending_signal=131' QUIT
# rc captured in a condition (`|| step_rc=$?`): the wrappers inherit this
# script's set -e, so a plain sequence after a failing step exits the
# subshell before its rc/end stamps are written (proved: a failing bun
# test left no test.rc/test.end, wait read as failed, and the tests wall
# printed "unknown wall (decides nothing)" on every failing run).
# `|| true` on the stamps keeps a stamp-write failure from deciding
# either (the missing rc/end still refuse below, by their own lanes).
tsc_start=$(now_s)
{ step_rc=0; bun run typecheck >"$tsc_log" 2>&1 || step_rc=$?; echo "$step_rc" >"$gate_dir/typecheck.rc" || true; now_s >"$gate_dir/typecheck.end" || true; } &
tsc_pid=$!

test_start=$(now_s)
{ step_rc=0; bun test --parallel --isolate \
    --reporter=junit --reporter-outfile="$junit" \
    --timings="$timings" --update-timings \
    >"$test_log" 2>&1 || step_rc=$?; echo "$step_rc" >"$gate_dir/test.rc" || true; now_s >"$gate_dir/test.end" || true; } &
test_pid=$!
trap 'stop_steps; exit 130' INT
trap 'stop_steps; exit 143' TERM
trap 'stop_steps; exit 129' HUP
trap 'stop_steps; exit 131' QUIT
if [ -n "$pending_signal" ]; then stop_steps; exit "$pending_signal"; fi

# A wait failure (a step killed before it could write its rc, or a wait
# error) decides nothing from the rc file alone: force that step to fail
# rather than let a missing/garbage rc be the only evidence. The rc files
# below still fail closed on their own; this covers a step that wrote rc=0
# and was then killed before the wait returned.
wait "$tsc_pid" || { printf 'check: typecheck wait failed — refusing\n' >&2; printf '1\n' >"$gate_dir/typecheck.rc"; }
wait "$test_pid" || { printf 'check: test wait failed — refusing\n' >&2; printf '1\n' >"$gate_dir/test.rc"; }
# The concurrent shellcheck run ends the chain that ends last for passing
# runs only if it outlasts the pair; normally it finished long before and
# this wait is instant. Its rc/log/end decide like the pair's: a failed,
# missing or garbage rc refuses below even when tsc/tests passed.
shell_rc=1
shell_end=""
if [ "$shell_state" = run ]; then
  wait "$shell_pid" || { printf 'check: shellcheck wait failed — refusing\n' >&2; printf '1\n' >"$shell_rc_file"; }
  shell_pid=""
  # Reaped: publish the private trio onto the fixed verdict names (the
  # fork wrote private paths; nothing else can rename them under lock).
  # A failed publish refuses here: shell_rc_file still names the private
  # path only until publish retargets it, and the fixed names may hold a
  # stale rc — reading either as this run's verdict would lie.
  if ! publish_shell_verdict; then
    printf 'check: shellcheck verdict could not be published — refusing\n' >&2
    exit 1
  fi
  shell_rc=$(cat "$shell_rc_file" 2>/dev/null || echo 1)
  shell_end=$(cat "$shell_end_file" 2>/dev/null || echo "")
  case "$shell_rc" in *[!0-9]*|'') shell_rc=1 ;; esac
  [ "${#shell_rc}" -le 3 ] || shell_rc=1
fi
total_end=$(now_s)
tsc_rc=$(cat "$gate_dir/typecheck.rc" 2>/dev/null || echo 1)
# A missing .end decides nothing about that step's wall time: substituting
# total_end printed a confident duration the step may never have taken.
# secs() already renders an empty/garbage stamp as "unknown"; keep it empty
# here so the labelled wall figure says so instead of borrowing another
# step's end.
tsc_end=$(cat "$gate_dir/typecheck.end" 2>/dev/null || echo "")
test_rc=$(cat "$gate_dir/test.rc" 2>/dev/null || echo 1)
test_end=$(cat "$gate_dir/test.end" 2>/dev/null || echo "")

# Wall times only: both steps run concurrently on a shared machine, so these
# figures (and the per-test times in junit) name growth, never a regression
# verdict. No interleaved base, budget or A/A floor gates on them. A step with
# no .end stamp prints "unknown" here and decides nothing (see above).
# Build mode beside every figure (build-review §4): these wall figures are
# the gate's timing record (.gate/ uploaded in CI), so each carries the mode
# it was taken in — `bun <ver> dev`, and the serial lints/regen/verdict-tail
# and shellcheck figures carry it too (kept in step-timings.txt), the only mode this repo builds/tests in
# (no `bun build --compile`/`--minify`/production flag anywhere; the shipped
# bundle is built optimized by the Paseo host, never here, and its page
# timings in docs/agy-comparison.md say so). A figure taken later in another
# mode (e.g. a `--compile` bench) must not read against dev figures as growth.
# Capture the exact printed figures: the kept step-timings record below
# re-prices from these strings instead of recomputing secs() (a recompute
# beside the verdict tail would price a later instant than the stdout line).
tsc_fig=$(secs "$tsc_start" "$tsc_end")
test_fig=$(secs "$test_start" "$test_end")
tsc_wall_line=$(printf 'typecheck: %s %s concurrent mode=%s (exit %s)' "$tsc_fig" "$(wall_suffix "$tsc_fig")" "$mode_label" "$(rc_or_q "$tsc_rc")")
test_wall_line=$(printf 'tests: %s %s concurrent mode=%s (exit %s)' "$test_fig" "$(wall_suffix "$test_fig")" "$mode_label" "$(rc_or_q "$test_rc")")
printf '%s\n' "$tsc_wall_line"
printf '%s\n' "$test_wall_line"
if [ "$shell_state" = run ]; then
  shell_fig=$(secs "$shell_start" "$shell_end")
  if [ "$shell_fig" = unknown ]; then
    shell_wall_line=$(printf 'shellcheck: unknown wall (decides nothing) concurrent mode=%s (discovery + check, exit %s, %s scripts)' "$mode_label" "$(rc_or_q "$shell_rc")" "$shell_files_n")
  else
    shell_wall_line=$(printf 'shellcheck: %ss wall concurrent mode=%s (discovery + check, exit %s, %s scripts)' "$shell_fig" "$mode_label" "$(rc_or_q "$shell_rc")" "$shell_files_n")
  fi
  printf '%s\n' "$shell_wall_line"
elif [ "$shell_state" = missing_ci ]; then
  shell_wall_line="shellcheck: SKIPPED (missing in CI — refusing, see above)"
  echo "check: shellcheck missing in CI (see .github/workflows/check.yml install step) — refusing to pass shell unchecked; shell scripts unchecked in this run: $(printf '%s' "$shell_files" | tr '\n' ' ')" >&2
  shell_rc=1
else
  shell_disc_fig=$(secs "$shell_start" "$shell_discovery_end")
  shell_wall_line=$(printf 'shellcheck: SKIPPED (discovery %s %s mode=%s, %s scripts found, none checked)' "$shell_disc_fig" "$(wall_suffix "$shell_disc_fig")" "$mode_label" "$shell_files_n")
  # The skip decides nothing for shell scripts: say so in words a green run
  # cannot be misread as shell-checked, and name the CI rule that does check.
  echo "shellcheck: SKIPPED — decides nothing for shell scripts in this run (not installed locally; CI runs it blocking) — shell scripts unchecked in this run: $(printf '%s' "$shell_files" | tr '\n' ' '); reproduce the CI verdict with: bun run lint:shell (fail-closed form: refuses without shellcheck)" >&2
  printf '%s\n' "$shell_wall_line"
  # Installed-but-unrun is different from absent: a 0.10.x binary on PATH
  # that this run did not execute (its version probe above printed nothing
  # parseable, so the run branch never forked) must not pass as a skip —
  # the fail-closed lint:shell lane refuses on the same shape, and the
  # gate must not wave through what that lane refuses. Absent (no version
  # line because no binary) keeps the loud skip above.
  if command -v shellcheck >/dev/null 2>&1; then
    echo "check: shellcheck is installed but its version could not be read (0.10.x required, CI pins 0.10.0-2) — refusing to pass shell unchecked; run the fail-closed lane: bun run lint:shell" >&2
    shell_rc=1
  else
    shell_rc=0
  fi
fi
# Interim figure only (through the parallel pair): the line printed at the
# verdict below carries the same total through the serial checks that
# follow, so a growing verdict block is not invisible in the headline total.
total_interim_fig=$(secs "$total_start" "$total_end")
printf 'check total (through tests): %s %s mode=%s junit=%s timings=%s%s\n' "$total_interim_fig" "$(wall_suffix "$total_interim_fig")" "$mode_label" "$junit" "$timings" "${timings_input:+ (previous timings reused for scheduling)}"

# The verdict tail starts here, before the step logs are printed: printing
# three full logs is serial gate time on the chain that ends last, so a
# tail figure stamped after the cats priced only the junit scans and a
# growing log (or a slow terminal) stayed invisible in the kept record.
verdict_start=$(now_s)
echo '--- typecheck output ---'
cat "$tsc_log"
echo '--- test output ---'
cat "$test_log"
if [ "$shell_state" = run ] && [ -s "$shell_log" ]; then
  echo '--- shellcheck output ---'
  cat "$shell_log"
fi
# No log, no pass: a step that died before writing output never passed.
# A missing/empty artifact decides nothing, so refuse it loudly instead of
# letting a stale or empty file from an earlier run pass the gate.
#
# Sum a stream of decimal counts exactly. awk sums in doubles: past 2^53 the
# total rounds (9007199254740993 reads back as ...992) and at 1e20 prints in
# exponent form ("1e+20"), neither of which string-compares equal to the
# decimal root total it is checked against - a corrupt junit with huge counts
# could pass or refuse for a reason that is not the counts. Bash 64-bit
# integer arithmetic is exact for any real junit (counts are test totals);
# a count too long to be a real total prints "overflow" instead of silently
# rounding/wrapping, so every caller refuses on it (it never equals a digit
# string, and the skip total reads it as nonzero).
sum_counts() {
  local s=0 n=""
  # The `|| [ -n "$n" ]` keeps a final unterminated line (read fails at EOF
  # after populating n); n is cleared each round so a clean EOF ends the loop.
  while IFS= read -r n || [ -n "$n" ]; do
    if [ -n "$n" ]; then
      case "$n" in *[!0-9]*) printf 'overflow'; return ;; esac
      if [ "${#n}" -gt 18 ]; then printf 'overflow'; return; fi
      # Checked addition: bash wraps int64 silently (ten 999999999999999999
      # counts summed to a negative), which could wrap back onto a plausible
      # root total in a crafted junit and pass for a reason that is not the
      # counts. Refuse as overflow once the next add could pass INT64_MAX.
      if [ "$s" -gt 9223372036854775807 ] || [ "$s" -lt -9223372036854775807 ]; then printf 'overflow'; return; fi
      s=$((s + 10#$n))
      if [ "$s" -lt 0 ]; then printf 'overflow'; return; fi
    fi
    n=""
  done
  printf '%s' "$s"
}
[ -s "$tsc_log" ] || { printf 'check: typecheck log missing/empty — decides nothing, refusing\n' >&2; tsc_rc=1; }
[ -s "$test_log" ] || { printf 'check: test log missing/empty — decides nothing, refusing\n' >&2; test_rc=1; }
# The four lanes below read junit in one grep pass instead of four
# sequential full-file scans: a single -E alternation prints each matching
# line once, and the lane is decided from that line set by the same
# predicates, in the same priority order. A matching line can carry more
# than one lane's pattern (a testsuite line with skipped="[1-9]"), so each
# lane is tested against the collected lines, not against which line
# matched first.
# The per-lane predicates run as one bash case scan over the collected
# lines instead of four printf|grep -Eq forks over the same small set
# (measured: the four forks dominated this lane; the scan is in-process).
# Each arm is the same ERE as the grep it replaces, spelled as a glob:
# the testsuites arm splits at the first tests=" inside the root tag
# (the -E form's [^>]* stays inside the one tag, and a second tests=
# later in the same tag cannot answer - tests="0" followed by tests="5"
# reads zero here exactly as the anchored -E did). failures/errors and
# skipped= read their first value the same way. A skipped element needs
# a space/tab, '/' or '>' right after its name, as before.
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
  printf 'check: junit missing/empty — decides nothing, refusing\n' >&2
  test_rc=1
elif [ "$lane_root" = 0 ]; then
  # The root total alone decides an empty run: a suite's tests="275" must not
  # mask a root tests="0" (or a missing root), which ran nothing.
  printf 'check: junit reports zero tests — decides nothing, refusing\n' >&2
  test_rc=1
elif [ "$lane_fail" = 1 ]; then
  # Recorded failures decide even if the test step's exit code was lost.
  printf 'check: junit records failures/errors — refusing\n' >&2
  test_rc=1
elif [ "$lane_skip_attr" = 1 ]; then
  # A skipped case never reached the compared work; it cannot count as run.
  printf 'check: junit records skipped tests — decides nothing for them, refusing\n' >&2
  test_rc=1
elif [ "$lane_skip_elem" = 1 ]; then
  # bun writes both this element and skipped= together; an element with
  # skipped="0" is a writer disagreeing with itself, not a clean run.
  printf 'check: junit carries <skipped> elements — decides nothing for them, refusing\n' >&2
  test_rc=1
fi
unset jl_line lane_root lane_fail lane_skip_attr lane_skip_elem
# A suite present with tests="0" ran nothing for its file, yet the root
# total and the name-presence check below pass on the other suites: refuse
# it by name. A root/suite/case count mismatch likewise decides nothing —
# cases were dropped or double-counted between the writer and this reader.
# Counts are read only from attributes actually present; an unreadable
# count refuses instead of coercing to 0 (or summing a second "0" line).
junit_suite_names=""
if [ -s "$junit" ]; then
  junit_counts=$(grep -o '<testsuite [^>]*>' "$junit" 2>/dev/null || true)
  # One testcase-tag extraction serves the root/case count below, the
  # declared-vs-rows count and the dup/collected checks: each re-grepped
  # the whole junit for the same tags (3 full re-reads of a 100KB+ file).
  junit_cases=$(grep -o '<testcase [^>]*>' "$junit" 2>/dev/null || true)
  junit_case_spaced_n=$(printf '%s\n' "$junit_cases" | grep -c '^<testcase ' || true)
  # One extraction serves the phantom, dup-suite and skip checks below: each
  # re-grepped the whole junit for the same suite tags (4-6 full re-reads).
  junit_suite_names=$(printf '%s\n' "$junit_counts" | grep -o 'testsuite name="[^"]*"' || true)
  # tests="0" anywhere in the suite tag, not pinned after name=: attribute
  # order is the writer's spelling, so a reordered tag ("<testsuite
  # tests="0" name=...>") read as no zero suite here and its file's tests
  # passed nowhere while the root total from the other suites stayed green
  # (the declared-vs-collected check below caught it only via this tag's
  # collected rows, never naming the zero suite itself).
  zero_suites=$(printf '%s\n' "$junit_counts" | grep -E 'tests="0"' || true)
  if [ -n "$zero_suites" ]; then
    printf 'check: junit suite reports zero tests (its file ran nothing) — decides nothing, refusing:\n%s\n' "$zero_suites" >&2
    test_rc=1
  fi
  # Root total vs the <testcase> elements actually written. The space pins
  # the element name: '<testcaseX' from a mangled writer must not count as
  # a case (grep -c '<testcase' matched it, hiding the dropped case).
  root_tests=$(grep -o '<testsuites[^>]*>' "$junit" 2>/dev/null | head -n 1 | grep -o 'tests="[0-9]*"' | grep -o '[0-9]*' || true)
  case_n=$junit_case_spaced_n
  case "$root_tests" in *[!0-9]*|'') root_tests=unreadable ;; esac
  case "$case_n" in *[!0-9]*|'') case_n=unreadable ;; esac
  if [ "$root_tests" = unreadable ] || [ "$case_n" = unreadable ] || [ "$root_tests" != "$case_n" ]; then
    printf 'check: junit root tests=%s disagrees with %s testcase elements — decides nothing, refusing\n' "$root_tests" "$case_n" >&2
    test_rc=1
  fi
  # Per-suite tests= sum vs the same root total.
  suite_tests=$(printf '%s\n' "$junit_counts" | grep -o 'tests="[0-9]*"' | grep -o '[0-9]*' || true)
  if [ -z "$suite_tests" ]; then
    printf 'check: junit suites carry no tests= counts — decides nothing, refusing\n' >&2
    test_rc=1
  else
    suite_sum=$(printf '%s\n' "$suite_tests" | sum_counts)
    if [ "$root_tests" != unreadable ] && [ "$suite_sum" != "$root_tests" ]; then
      printf 'check: junit suite tests= sum %s disagrees with root tests=%s — decides nothing, refusing\n' "$suite_sum" "$root_tests" >&2
      test_rc=1
    fi
  fi
fi
# Completeness: every test file on disk must be named by junit and timings,
# and neither artifact may name a file not on disk — a timings key carried
# over from a deleted/renamed file (or a suite for a file bun never ran)
# otherwise fills the count while a real file's entry is missing.
# A worker that dies before writing its suite leaves the other suites intact
# (100+ tests; bun's own exit code is handled above), so 'tests="N>0"' alone
# passes a run that silently ran fewer files than exist on disk.
# This also catches a file whose imports fail before any test registers
# (e.g. an unmocked react-native): no suite and no timing entry, so the run
# above still reports 100+ tests from the other files while this file ran nowhere.
# Discovery mirrors `bun test`: *.test.*, *_test_*, *.spec.* and *_spec_* with
# a ts/tsx/js/jsx/mjs/cjs extension, in tests/ at any depth — a flat
# tests/*.test.ts glob missed nested files and every other spelling bun runs,
# so such a file could vanish (crash or import failure) with the gate green.
# LC_ALL=C above keeps sort byte order stable for the comparison.
# find's errors ride a stderr file (a pipeline's stderr cannot ride stdout
# beside the file list), as shell discovery above: `find ... 2>/dev/null`
# silently dropped an unreadable tests/ subtree, so its files left the
# on-disk list and the presence checks below passed over work never run.
test_find_err="$gate_dir/.test-find.err.$$"
: >"$test_find_err" || test_find_err=""
test_files=$(find tests -type f \( \
  -name '*.test.ts' -o -name '*.test.tsx' -o -name '*.test.js' -o -name '*.test.jsx' \
  -o -name '*.test.mjs' -o -name '*.test.cjs' \
  -o -name '*_test_.ts' -o -name '*_test_.tsx' -o -name '*_test_.js' -o -name '*_test_.jsx' \
  -o -name '*_test_.mjs' -o -name '*_test_.cjs' \
  -o -name '*.spec.ts' -o -name '*.spec.tsx' -o -name '*.spec.js' -o -name '*.spec.jsx' \
  -o -name '*.spec.mjs' -o -name '*.spec.cjs' \
  -o -name '*_spec_.ts' -o -name '*_spec_.tsx' -o -name '*_spec_.js' -o -name '*_spec_.jsx' \
  -o -name '*_spec_.mjs' -o -name '*_spec_.cjs' \
  \) 2>"${test_find_err:-/dev/null}" | LC_ALL=C sort) || {
  # Same masking shape as shell discovery above: a sort dying after a
  # prefix left test_files partial and the presence checks below passed
  # over tests never run. A failed pipeline refuses the verdict (test_rc,
  # not an immediate exit: the pair's verdicts are already printed).
  printf 'check: test discovery failed (find/sort pipeline) — deciding nothing for test files it may have dropped, refusing\n' >&2
  test_rc=1
}
if [ -n "$test_find_err" ] && [ -s "$test_find_err" ]; then
  printf 'check: test discovery (find) reported unreadable paths — deciding nothing for files under them, refusing:\n' >&2
  cat "$test_find_err" >&2
  test_rc=1
fi
[ -n "$test_find_err" ] && rm -f "$test_find_err" 2>/dev/null || true
if [ -z "$test_files" ]; then
  printf 'check: no test files found under tests/ — decides nothing, refusing\n' >&2
  test_rc=1
fi
# Presence is whole-line membership in the artifact's own extracted lists, not
# a per-file grep over junit/timings (one full re-read per test file): the
# suite list comes from junit_suite_names above, and timings keys are extracted
# once with their positive-ms pattern. A file whose name merely appears as a
# substring of a testcase name still fails, exactly as the anchored greps did:
# suite membership here is the extracted `testsuite name="..."` line and
# timings membership is the extracted `"path": <positive>` key line.
# Note: bun rounds a sub-0.5 ms file to a 0 entry (observed locally), which
# this gate deliberately refuses below — a planted or stale zero is
# indistinguishable from a fast file's rounded zero, and no current test file
# is near that threshold (smallest recorded entry is 12 ms).
timed_files=$(grep -o '"tests/[^"]*"[[:space:]]*:[[:space:]]*[1-9][0-9]*' "$timings" 2>/dev/null | sed 's/^"//; s/"[[:space:]]*:[[:space:]]*[1-9][0-9]*$//' || true)
# Every timings key (any value, incl. 0): the phantom lane below re-greps
# this same small file for its key list, so read it once here.
all_timing_keys=$(grep -o '"tests/[^"]*"[[:space:]]*:' "$timings" 2>/dev/null | sed 's/^"//; s/"[[:space:]]*:$//' || true)
# One awk set-diff replaces two grep -Fxq forks per test file over the
# whole suite/timing lists (O(files) forks + O(files^2) bytes scanned):
# build both membership sets once, then walk the on-disk list in order.
# Same verdicts and wording; positive-ms-only for timings (a "file": 0
# entry is not a timed file, as before). Sentinels carry phase because
# NR==FNR never flips on one pipe.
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
    if (!hs && !ht) { printf "check: %s absent from junit and timings — its tests did not run, refusing\n", $0 > "/dev/stderr"; print $0 }
    else if (!hs) { printf "check: %s absent from junit — its tests did not run, refusing\n", $0 > "/dev/stderr"; print $0 }
    else if (!ht) { printf "check: %s absent from timings — its tests did not run, refusing\n", $0 > "/dev/stderr"; print $0 }
  }' ) || missing_files="check: missing-files lane failed — deciding nothing, refusing"
# test_rc=1 never reached the parent: collect the missing files on stdout and
# fail here instead. (The messages above already went to stderr.)
[ -z "$missing_files" ] || test_rc=1
# Reverse direction: every suite name and every timings file key must be a
# test file found on disk above. A phantom entry (a deleted file's stale
# timings key, a suite bun wrote for a path no longer present) refuses
# instead of letting the counts pass over work that is not in the tree.
# Same one-pass set shape as the missing check above: disk set built
# once, artifact candidates walked in sorted order (sort -u upstream
# dedupes the two sources before the walk, as before).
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
    if (!($0 in disk)) { printf "check: artifact names %s, which is not a test file on disk — decides nothing, refusing\n", $0 > "/dev/stderr"; print $0 }
  }' ) || phantom_files="check: phantom lane failed — deciding nothing, refusing"
[ -z "$phantom_files" ] || test_rc=1
# A file reported twice (a shard or worker overlap) decides nothing either.
dup_suites=$(printf '%s\n' "$junit_suite_names" | sort | uniq -d)
[ -z "$dup_suites" ] || { printf 'check: junit reports a suite more than once:\n%s\n' "$dup_suites" >&2; test_rc=1; }
# Fewer result lines than cases decides nothing: the greps above read the
# tests="N" attributes, so a suite declaring tests="4" with only one
# <testcase> row (a worker killed mid-suite, or a truncated writer) passed
# with 3 cases never reported. Count rows against the sum of suite
# declarations (the first tests= is the <testsuites> total, which merely
# duplicates that sum), and refuse a duplicated testcase row, which lets a
# dropped case hide behind its twin. A missing/unreadable count refuses.
# Declared counts come from the already-extracted suite tags (junit_counts),
# not a fresh full-junit scan for the same tags. tests= is read from the tag
# as a whole, not pinned after name=: attribute order is the writer's
# incidental spelling, the same fact the suite-sum check above already
# accepts in any order, so a reordered tag ("<testsuite tests=... name=...>")
# declined every suite here, summed to 0 or "overflow", and refused a valid
# run for the writer's spelling instead of for dropped cases. Reading the
# attribute by name keeps the count a verdict on cases, not on spelling.
# sum_counts (not awk doubles) sums it exactly: past 2^53 awk rounds and at
# 1e20 prints exponent form, neither of which string-compares to the root total.
suite_declared=$(printf '%s\n' "${junit_counts:-}" | grep -o 'tests="[0-9]*"' | grep -o '[0-9]*' | sum_counts)
# Row count is the spaced-tag count already extracted above (junit_cases /
# junit_case_spaced_n, one '<testcase ...>' per line): it feeds the root-total
# check and counts occurrences, not lines (a one-line junit still counts every
# row). Re-grepping the whole junit for '<testcase' here counted a mangled
# '<testcaseX' row the spaced count rightly excludes, and cost a second full
# read of the file for the same verdict the root check already refuses on.
case_rows=${junit_case_spaced_n:-0}
case "$case_rows" in *[!0-9]*|'') case_rows=0 ;; esac
if [ "$suite_declared" = "0" ] || [ "$case_rows" != "$suite_declared" ]; then
  printf 'check: junit declares %s suite tests but carries %s testcase rows — fewer results than cases, deciding nothing, refusing\n' "$suite_declared" "$case_rows" >&2
  test_rc=1
fi
# Duplicates key on name+file+line, each read as its own attribute: bun
# writes time between name and file in one tag, so the old prefix key
# (name through file) included that fresh time and a duplicate row for the
# same declaration (same name/file/line, new time) keyed differently and
# passed as two cases — exactly how a worker-overlap duplicate hides a
# dropped case behind its twin. Name+file+line is a case's identity (one
# declaration site per test), so the duplicate refuses whatever its time or
# attribute order. Attributes are extracted by name, not position, so
# writer-order spelling cannot hide a duplicate either. A tag missing any
# of the three decides nothing here and refuses by name instead of passing
# unkeyed. A twin fabricated with an invented line is not claimed caught:
# no junit-internal key distinguishes it from a real declaration.
# One awk pass extracts all three attributes per tag: the old per-tag loop
# forked printf+grep+head three times per testcase row (~9 processes/row;
# no seconds figure is claimed for the old form), for the same keys. The
# " name=\"" needle (leading space) keeps classname= from answering for
# name=, as grep -o did. Keys
# keep the `name="..."` spelling so dup output is unchanged.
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
        printf "check: testcase row carries no name/file/line to key duplicates on — deciding nothing, refusing: %s\n", $0 > "/dev/stderr"
        print "unkeyed:" $0
      } else print "name=\"" n "\"|file=\"" f "\"|line=\"" l "\""
    }'
} | sort | uniq -d)
[ -z "$dup_case_pairs" ] || { printf 'check: junit reports a testcase more than once:\n%s\n' "$dup_case_pairs" >&2; test_rc=1; }
# Collected, not just present: file presence above passes a file whose tests
# were partly collected (a test swallowed by an early return, a duplicate
# name merged by the runner, a junit row carrying a stale name) as long as
# the counts still sum — the dup/row checks above compare junit against
# itself, never against what source declares. Compare declared names with
# the collected rows per file: extract test("NAME" and test.serial("NAME"
# declarations (the only declaration shapes in this tree — no
# describe/test.each/template names)
# and the junit testcase name+file pairs, XML-unescaping the five entities
# bun emits (amp last, so a literal "&amp;quot;" stays "&quot;"), and
# decoding the declared name's \\ escapes the way the string literal does
# (a source `\\s` declares the runtime name `\s`; without this the gate
# refuses a test that ran). A declared name with no collected row, or a
# collected row with no declaration,
# refuses by name. This is a classifier over source text, not a second
# bun --list collection pass (which would re-import every test module).
if [ -s "$junit" ] && [ -n "$test_files" ]; then
  # name= and file= are read as their own attributes, not pinned in
  # name-then-file order: the dup check above already reads them by name
  # because bun's incidental order (time between name and file) must not
  # decide the verdict, and a writer emitting file= before name= matched
  # nothing here — every declared test then read as uncollected (refusing
  # a valid run) while the collected-vs-declared half passed vacuously on
  # an empty list. A tag missing name= or file= is skipped here because
  # the dup check above already refused it by name as unkeyed.
  # One awk pass reads name=/file= by name per tag (same needle discipline as
  # the dup check above: leading-space index keeps classname= from answering
  # for name=) and unescapes the five entities inline (amp last, so a literal
  # "&amp;quot;" stays "&quot;"): the old per-tag loop forked printf+grep+head
  # twice plus two seds per testcase row (~6 processes/row) purely to rebuild
  # this list — no seconds figure is claimed for the old form (none was
  # recorded with host, harness, base or noise floor), and its unanchored
  # `name="[^"]*"` grep read the classname value whenever a writer emitted
  # classname= before name= — a verdict on attribute spelling, not on cases.
  # A tag missing either attribute (or its closing quote, or with an empty
  # value) is skipped here exactly as before: the dup check above already
  # refused it by name as unkeyed. A failed extractor decides nothing:
  # `|| true` emptied the lane, so a dead awk read the declared-vs-collected
  # compare as empty==empty and passed cases that never reached the gate.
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
      # &amp; last (see above) and by index rebuild, not gsub: an awk
      # replacement string reads & as the whole match, so gsub(/&amp;/,"&",s)
      # is a no-op in gawk and mawk alike (proved on mawk 1.3.4 here). Scan
      # once left to right, resuming after each replacement, so a decoded "&"
      # is not decoded again ("&amp;amp;" -> "&amp;", as the bash form did).
      amp_out = ""; rest = cname
      while ((ai = index(rest, "&" "amp;")) > 0) { amp_out = amp_out substr(rest, 1, ai - 1) "&"; rest = substr(rest, ai + 5) }
      cname = amp_out rest
      print f "\t" cname
    }' ) || collected_cases="check: collected-cases lane failed — deciding nothing, refusing"
  # One awk pass decodes every declared name (the old per-file grep+sed plus
  # a bash char loop over each name, then a grep -Fxq fork per name in each
  # direction; no seconds figure is claimed for the old form (none recorded
  # with host, harness, base or noise floor). The decode is the same
  # left-to-right scan below, and the set difference is
  # one awk over the two TSV streams instead of ~1000 here-string greps).
  # Source text carries JS escapes (\\s in a name is one backslash at
  # runtime, and junit reports the runtime string): decode each name the
  # way JS string parsing does, or such a test reads as
  # declared-but-not-collected (and its junit row as undeclared) and
  # refuses a passing run. Left-to-right scan: the simple escapes
  # (\\n \\r \\t \\b \\f \\v \\0-not-before-a-digit) become their control
  # chars; \\xHH, \\uHHHH and \\u{H...H} (<= U+10FFFF) become that code
  # point; any other \\x (\\\\ \\" \\047 \\` \\/ \\s ...) becomes x alone,
  # as JS identity escapes do; a trailing backslash stays. Malformed
  # \\x/\\u forms keep the backslash off: only x/u survives — JS would
  # refuse the literal outright, so no real name reaches them.
  # The print below then canonicalizes the decoded name to the exact
  # spelling bun's junit writer emits (probed on the pinned bun): TAB,
  # LF and CR ride as &#9; / &#10; / &#13; text in the attribute, and
  # every other C0 control (\\b \\f \\v \\0 \\x01 ...) is dropped by the
  # writer. Emitting those back verbatim would mint a raw LF/CR/TAB in
  # the line protocol (a second "row", or a name that never equals the
  # collected &#N; spelling), so TAB/LF/CR print as their &#N; text and
  # the remaining C0 controls print as nothing — both sides then carry
  # byte-identical keys through the collected lane unchanged.
  # The anchored shape is kept: only a line whose first token is test("
  # or test.serial(" counts,
  # and the name ends at the first " (a literal " in a name is the same
  # pre-existing limit the entity test notes). Empty decoded names are
  # skipped, as the old [ -n "$dname" ] guards skipped them.
  # One awk over every test file, not one fork per file: the paths arrive
  # one per line on stdin (the same newline protocol $test_files itself
  # uses) and each is opened by name with getline, so a path with a space
  # or a leading dash reaches the extractor verbatim as `cur`, and the
  # per-file forks collapse to one. An unreadable file yields no rows,
  # exactly as the old per-file `awk ... "$f" 2>/dev/null` did.
  # test.serial( is a declaration too: its junit name is the bare label,
  # so an anchored test(" pattern read serial tests as undeclared (and
  # their rows as undeclared cases) and refused a passing run.
  # Fewer results than cases must refuse, never pass: a test( whose name
  # is not a bare double-quoted literal (single-quoted, template,
  # test.each, a variable/ternary name) is invisible to this extractor —
  # its row reads undeclared and its declaration reads uncollected only
  # if extraction saw it — so an unrecognized shape refuses by name here
  # (stderr) instead of the collected-vs-declared compare below passing
  # over a case it never listed. Every current declaration is the bare
  # double-quoted form; a new shape must extend the extractor, not slip
  # a case past the verdict. The refusal rides stdout as the file path
  # like the other findings, so test_rc fires below.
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
        else if (line ~ /^test(\.serial|\.each|\.todo|\.skip)?[ \t]*\(/ || line ~ /^test\.serial\(/) {
          printf "check: %s declares a test in a shape the gate cannot read (not test(\") — refusing instead of passing over an unlisted case: %s\n", cur, line > "/dev/stderr"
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
    }' 2>/dev/null ) || declared_cases="check: declared-cases lane failed — deciding nothing, refusing"
  # Multiset difference both ways in one pass. Keys are the whole "file<TAB>name"
  # line, counted per occurrence: a declared row with no identical collected row
  # refuses as declares-but-not-collected (naming its file), a collected row with
  # no identical declared row refuses as collected-but-not-declared. Membership
  # (the old per-file tests) let a name declared twice with one collected row
  # match in both directions — two cases were declared, one was collected, and
  # the gate passed over the missing case (verified on bun 1.4.5: duplicate
  # test names collect as separate junit rows at distinct source lines, so the
  # count is real). Counting occurrences refuses that gap instead. Output order
  # differs (awk hash order at END for the declared side); the verdict is the
  # per-key count balance, so order decides nothing. Refusals keep their exact
  # wording and still ride stdout as the file path, so test_rc below fires the
  # same way.
  # One stream, explicit sentinel: NR==FNR never flips on a single pipe,
  # so the boundary is carried in-band. printf adds no trailing TAB when a
  # stream is empty, so an all-empty side still yields exactly its sentinel
  # and the other side's membership test fires for every row there.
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
        if (tab > 0) { printf "check: %s declares test \"%s\" but junit collected no such case — its test ran nowhere, refusing\n", substr(k, 1, tab - 1), substr(k, tab + 1) > "/dev/stderr"; print substr(k, 1, tab - 1) }
        else print k
      }
      for (i = 1; i <= ncoll; i++) {
        k = coll_order[i]
        if (seen[k] > decl[k]) {
          tab = index(k, "\t")
          if (tab > 0) { printf "check: %s junit collected test \"%s\" with no matching declaration in source — deciding nothing, refusing\n", substr(k, 1, tab - 1), substr(k, tab + 1) > "/dev/stderr"; print substr(k, 1, tab - 1) }
          else print k
        }
      }
    }' ) || uncollected="check: declared-vs-collected lane failed — deciding nothing, refusing"
  [ -z "$uncollected" ] || test_rc=1
fi
# Skips are stated, not silent: a suite whose skip condition holds in every
# gate shows up here instead of passing unnoticed. Sum over suites only:
# head -1 read only the first suite's count, so a later suite's skips (CI
# refusal and the printed total) were invisible whenever the first suite
# reported 0; summing every skipped= instead double-counts, because the
# <testsuites> root total merely duplicates the suite sum (a run with one
# skipped case printed "2 skipped"). Suites are pinned by the testsuite
# element, so a root-only count decides nothing and disagrees above.
# An unreadable junit or a junit with no suite skipped= attribute at all
# decides nothing: sum to 0 only from attributes actually read (grep exits 1
# on no match, and the `|| echo 0` fallback then ran awk's "0" a second
# time, printing a two-line "0\n0" that comparisons read as nonzero).
# Read from the suite tags extracted above (junit_counts), not a fresh grep
# of the whole junit: same '<testsuite ...' tags, same skipped= values, one
# less full-file read in the verdict tail.
skip_attrs=$(printf '%s\n' "${junit_counts:-}" | grep -o '<testsuite [^>]*skipped="[0-9]*"' | grep -o 'skipped="[0-9]*"' || true)
# Cross-check the count against the <skipped> elements bun writes beside it:
# attrs alone passed a run whose cases carry <skipped/> under skipped="0"
# (printed "0 skipped", gate green in CI too). Count occurrences (grep -o),
# never lines: a one-line junit is one line however many cases it holds.
skip_elem_n=$(grep -o '<skipped[[:space:]/>]' "$junit" 2>/dev/null | wc -l | tr -d ' ' || true)
# An unreadable element count decides nothing: refuse by name ("unknown")
# instead of minting a fabricated sentinel total the mismatch line below
# would print as a measured <skipped> count. wc is named in the required
# tools above, so this fires only on a wc that dies mid-run.
case "$skip_elem_n" in
  *[!0-9]*|'')
    printf 'check: junit <skipped> element count unreadable — skip total decides nothing, refusing\n' >&2
    test_rc=1
    skip_elem_n=unknown
    ;;
esac
if [ -z "$skip_attrs" ]; then
  printf 'check: junit carries no skipped= counts — skip total unreadable, deciding nothing, refusing\n' >&2
  test_rc=1
  printf 'tests: skipped count unknown (junit skipped= unreadable)\n'
elif [ "$skip_elem_n" = unknown ]; then
  printf 'tests: skipped count unknown (junit <skipped> elements unreadable)\n'
else
  # Fail closed if the sum cannot be formed: an empty sum compares != "0" and
  # would refuse in CI for the wrong reason (or read as a skip total locally).
  # sum_counts prints "overflow" for an unreal count, which also reads nonzero.
  skip_n=$(printf '%s\n' "$skip_attrs" | grep -o '[0-9]*' | sum_counts) || skip_n=1
  [ -n "$skip_n" ] || skip_n=1
  if [ "$skip_elem_n" != "$skip_n" ]; then
    printf 'check: junit skipped=%s disagrees with %s <skipped> elements — decides nothing, refusing\n' "$skip_n" "$skip_elem_n" >&2
    test_rc=1
  fi
  printf 'tests: %s skipped (junit skipped=%s;%s <skipped> elements)\n' "$skip_n" "$skip_n" "$skip_elem_n"
  # Name the skipped cases beside the count: a refusal that says only
  # "skipped" sends the reader spelunking the junit for which cases ran
  # nowhere (a skip condition holding in every gate is invisible until
  # named). Bun writes <skipped/> on the line after its testcase open
  # tag; track that tag's space-pinned name=/file= (the dup check's
  # needle discipline) and print both when the element appears. Runs
  # only on this refuse path — a clean junit (zero elements) prints
  # nothing and costs no extra pass over the file.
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
  if [ "$skip_n" != "0" ] && [ -n "${CI:-}" ]; then
    printf 'check: junit reports %s skipped tests in CI — refusing (a skip that holds in every gate runs nowhere)\n' "$skip_n" >&2
    test_rc=1
  fi
fi
if [ ! -s "$timings" ]; then
  printf 'check: timings missing/empty — decides nothing, refusing\n' >&2
  test_rc=1
elif ! grep -Eq '"tests/[^"]+"[[:space:]]*:[[:space:]]*[1-9][0-9]*' "$timings"; then
  # Any bun-discovered spelling counts (see test_files above), not only .test.ts.
  printf 'check: timings lists no timed test file — decides nothing, refusing\n' >&2
  test_rc=1
fi
# Every on-disk test file must carry a positive timing, not merely appear
# as a key: a 0 (or a stale zero left by an interrupted writer) reads as
# "ran" to the presence check above while the file did no timed work.
if [ -n "$test_files" ] && [ -s "$timings" ]; then
  # Extract zero-valued timing keys once instead of re-grepping timings per
  # file (one full re-read per test file for the same scan). Same predicate:
  # `"path": 0` followed by comma/brace/end.
  zero_timing_keys=$(grep -oE '"tests/[^"]*"[[:space:]]*:[[:space:]]*0([.,}]|$)' "$timings" 2>/dev/null | sed 's/^"//; s/"[[:space:]]*:[[:space:]]*0[.,}]$//; s/"[[:space:]]*:[[:space:]]*0$//' || true)
  # One awk membership walk instead of a grep fork per file (same set-diff shape as above).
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
      printf "check: %s timings entry is 0 — timed work unreadable, deciding nothing, refusing\n", $0 > "/dev/stderr"; print $0
    }' ) || zero_timings="check: zero-timings lane failed — deciding nothing, refusing"
  [ -z "$zero_timings" ] || test_rc=1
fi

# A missing/garbage rc decides nothing (the `|| echo 1` above only covers a missing file):
# `[ "" -ne 0 ]` errors and reads as false, so an empty rc would silently pass the gate.
# Digit-shape alone is not enough: `[ 99999999999999999999999 -ne 0 ]` overflows
# bash's signed arithmetic, errors ("integer expression expected") and also
# reads as false — a huge garbage rc passed. Real exit codes fit in 3 digits
# (0-255), plus this script's own 1/130/143; anything longer decides nothing.
# A leading zero is not octal either: bash arithmetic reads `010` as 8, so a
# corrupt `010` rc (written decimal 10 by a step) would be judged by a
# different value than the step exited with, and `08` errors outright in
# arithmetic contexts. Normalise with 10# (as secs() already does) so the
# verdict reads the decimal the writer wrote.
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
  printf 'shellcheck: FAILED — refusing (see shellcheck output above)\n' >&2
fi
if [ "$shell_state" = run ] && [ ! -s "$shell_end_file" ]; then
  printf 'check: shellcheck end stamp missing — run undecided, refusing\n' >&2
  shell_rc=1
fi
# The headline total, restated through the verdict checks above: the
# serial suffix after the parallel pair (log cat, discovery scans, junit
# and timings verdicts) is gate time too, and off the earlier figure it
# could grow unmeasured. rc_or_q keeps a garbage rc from printing as a
# confident exit 0; the refusal below is unchanged. A skipped shellcheck
# kept shell_rc=0 internal above (the gate still exits 0), but printing
# shell=0 here would read as a passing shellcheck run on a machine CI
# will re-check blocking — name the skip in the same line a contributor
# copies from their terminal, like the SKIPPED line above.
shell_disp=$(rc_or_q "${shell_rc:-1}")
if [ "$shell_state" = skipped ]; then shell_disp=skipped; fi
total_fig=$(secs "$total_start" "$(now_s)")
if [ "$total_fig" = unknown ]; then
  printf 'check total: unknown wall (decides nothing) mode=%s (exit tsc=%s tests=%s shell=%s)\n' "$mode_label" "$(rc_or_q "$tsc_rc")" "$(rc_or_q "$test_rc")" "$shell_disp"
else
  printf 'check total: %ss wall mode=%s (exit tsc=%s tests=%s shell=%s)\n' "$total_fig" "$mode_label" "$(rc_or_q "$tsc_rc")" "$(rc_or_q "$test_rc")" "$shell_disp"
fi
# Keep the full step pricing beside the per-test timings the CI upload
# already keeps: every step priced above (the concurrent pair included)
# must ride this record, or growth on the chain that ends last — the
# pair itself, normally ~all of the wall — is invisible in the uploaded
# record and only the shifting total speaks. A skipped shellcheck rides
# as its SKIPPED line, never as a priced run.
# Staged write + rename (never in place) under the gate lock, before
# the exit below; values are the exact strings the prints above used.
# Diagnostic only: a failed write refuses like any other lost record —
# a gate with no kept pricing decides nothing about its own time. An
# early exit above (a lint refusing before the lock) never reaches
# here; its FAILED line already names its wall on stdout.
step_timings_tmp="$gate_dir/.step-timings.tmp.$$"
{
  case "${lines_wall:-unknown}" in unknown|'') printf 'lint:lines: unknown wall (decides nothing) mode=%s\n' "$mode_label" ;; *) printf 'lint:lines: %ss wall mode=%s\n' "$lines_wall" "$mode_label" ;; esac
  case "${yaml_wall:-unknown}" in unknown|'') printf 'lint:yaml: unknown wall (decides nothing) mode=%s\n' "$mode_label" ;; *) printf 'lint:yaml: %ss wall mode=%s\n' "$yaml_wall" "$mode_label" ;; esac
  case "${json_wall:-unknown}" in unknown|'') printf 'lint:json: unknown wall (decides nothing) mode=%s\n' "$mode_label" ;; *) printf 'lint:json: %ss wall mode=%s\n' "$json_wall" "$mode_label" ;; esac
  case "${regen_wall:-unknown}" in unknown|'') printf 'art regen: unknown wall (decides nothing) mode=%s\n' "$mode_label" ;; *) printf 'art regen: %ss wall mode=%s\n' "$regen_wall" "$mode_label" ;; esac
  printf '%s\n' "${tsc_wall_line:-}"
  printf '%s\n' "${test_wall_line:-}"
  printf '%s\n' "${shell_wall_line:-}"
  verdict_fig=$(secs "${verdict_start:-$total_start}" "$(now_s)")
  case "$verdict_fig" in unknown|'') printf 'verdict tail: unknown wall (decides nothing) mode=%s\n' "$mode_label" ;; *) printf 'verdict tail: %ss wall mode=%s\n' "$verdict_fig" "$mode_label" ;; esac
} >"$step_timings_tmp" && mv -f "$step_timings_tmp" "$gate_dir/step-timings.txt" || {
  rm -f "$step_timings_tmp" 2>/dev/null || true
  printf 'check: could not keep step timings — decides nothing about its own time, refusing\n' >&2
  exit 1
}
if [ "$tsc_rc" -ne 0 ] || [ "$test_rc" -ne 0 ] || [ "$shell_rc" -ne 0 ]; then exit 1; fi
