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

# EPOCHREALTIME is bash >=5.0; stock macOS bash 3.2 leaves it empty, which
# made every duration 0.00. Fall back to `date +%s.%N` there.
now_s() {
  if [ -n "${EPOCHREALTIME:-}" ]; then printf '%s' "$EPOCHREALTIME";
  else date +%s.%N 2>/dev/null || date +%s; fi
}

# Generated-art freshness: regenerating server/art.ts from assets/art/ must
# be a no-op on the working tree (hash before vs after, so uncommitted but
# correct art changes pass and non-git checkouts work). Runs before the
# parallel steps so a stale embed fails locally with the regen command
# named, not only in CI.
art_before=$(cksum server/art.ts 2>/dev/null || echo missing)
if ! bun run regen:art >"$gate_dir/regen-art.log" 2>&1; then
  echo 'regen:art failed (see .gate/regen-art.log)' >&2
  cat "$gate_dir/regen-art.log" >&2
  exit 1
fi
art_after=$(cksum server/art.ts 2>/dev/null || echo missing)
if [ "$art_before" != "$art_after" ]; then
  echo 'server/art.ts is stale vs assets/art/ — run: bun run regen:art and commit server/art.ts with the art change' >&2
  exit 1
fi
echo 'art: server/art.ts up to date'

total_start=$(now_s)
tsc_start=$total_start
{ bun run typecheck >"$tsc_log" 2>&1; echo $? >"$gate_dir/typecheck.rc"; now_s >"$gate_dir/typecheck.end"; } &
tsc_pid=$!

test_start=$(now_s)
{ bun test --parallel --isolate \
    --reporter=junit --reporter-outfile="$junit" \
    --timings="$timings" --update-timings \
    >"$test_log" 2>&1; echo $? >"$gate_dir/test.rc"; now_s >"$gate_dir/test.end"; } &
test_pid=$!

wait "$tsc_pid"
wait "$test_pid"
total_end=$(now_s)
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
