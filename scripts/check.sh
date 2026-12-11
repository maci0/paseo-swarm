#!/usr/bin/env bash
# The pre-push gate: typecheck and tests run side by side (neither reads the
# other's output), each printing its own time on exit so a growing step is
# visible in output the gate already produces. Per-test times are kept in
# .gate/ (gitignored): junit.xml (per-test `time`) and timings.json (per-file
# ms, for balanced sharding later). Exits nonzero if either step does, or if a
# step left no log. Usage: bun run check
set -u
# Shell scripts are not covered by tsc; when shellcheck is available locally, run it
# here so the same gate catches shell defects. Absent shellcheck never blocks the
# typecheck/test gate (CI has no shellcheck step; see .github/workflows/check.yml).
if command -v shellcheck >/dev/null 2>&1; then
  shellcheck "$0" "$(dirname "$0")/slice-art.sh" || exit 1
fi

gate_dir="${GATE_DIR:-.gate}"
mkdir -p "$gate_dir"
tsc_log="$gate_dir/typecheck.log"
test_log="$gate_dir/test.log"
junit="$gate_dir/junit.xml"
timings="$gate_dir/timings.json"
: >"$tsc_log"; : >"$test_log"

secs() { awk -v a="$1" -v b="$2" 'BEGIN { printf "%.2f", b - a }'; }

total_start=$EPOCHREALTIME
tsc_start=$total_start
{ bun run typecheck >"$tsc_log" 2>&1; echo $? >"$gate_dir/typecheck.rc"; echo "$EPOCHREALTIME" >"$gate_dir/typecheck.end"; } &
tsc_pid=$!

test_start=$EPOCHREALTIME
{ bun test --parallel --isolate \
    --reporter=junit --reporter-outfile="$junit" \
    --timings="$timings" --update-timings \
    >"$test_log" 2>&1; echo $? >"$gate_dir/test.rc"; echo "$EPOCHREALTIME" >"$gate_dir/test.end"; } &
test_pid=$!

wait "$tsc_pid"
wait "$test_pid"
total_end=$EPOCHREALTIME
tsc_rc=$(cat "$gate_dir/typecheck.rc" 2>/dev/null || echo 1)
tsc_end=$(cat "$gate_dir/typecheck.end" 2>/dev/null || echo "$total_end")
test_rc=$(cat "$gate_dir/test.rc" 2>/dev/null || echo 1)
test_end=$(cat "$gate_dir/test.end" 2>/dev/null || echo "$total_end")

printf 'typecheck: %ss (exit %d)\n' "$(secs "$tsc_start" "$tsc_end")" "$tsc_rc"
printf 'tests: %ss (exit %d)\n' "$(secs "$test_start" "$test_end")" "$test_rc"
printf 'check total: %ss junit=%s timings=%s\n' "$(secs "$total_start" "$total_end")" "$junit" "$timings"

echo '--- typecheck output ---'
cat "$tsc_log"
echo '--- test output ---'
cat "$test_log"

# No log, no pass: a step that died before writing output never passed.
[ -s "$tsc_log" ] || tsc_rc=1
[ -f "$junit" ] || test_rc=1

if [ "$tsc_rc" -ne 0 ] || [ "$test_rc" -ne 0 ]; then exit 1; fi
