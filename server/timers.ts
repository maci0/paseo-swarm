// Shared timer/clock guards for the watchers and swarm builders.

/** Largest setTimeout delay (int32 ms, ~24.8 days); deadlines past it can never be armed. */
export const MAX_TIMER_MS = 2_147_483_647;

/** Extra margin past a deadline so a timer firing 1 ms early still sees the alert crossed. */
export const DEADLINE_PAD_MS = 50;

/**
 * Fall back to the wall clock for a `now` that is not a safe-integer epoch ms, which would
 * poison age and deadline math: merely finite 1e308 / 2^53 flagged a just-touched member
 * stuck at once (age saturates huge, no deadline armed), and a fractional now crossed the
 * integer stuck threshold sub-ms early. Undefined reads as the wall clock too.
 * `-0` (a safe integer >= 0) normalises to `0` via `+ 0`, as countOf/seen do,
 * so Object.is-strict deadline/cursor comparisons never see a signed zero.
 */
const timerWarned = new Set<string>();
/**
 * Warn once per kind, and not forever: an earlier revision recorded the
 * kind and printed, so every later offence on the same kind passed
 * silently — the one line stood in for every later substituted verdict
 * for the life of the process, exactly the silent fallback this file
 * exists to refuse. Evict whole-store on overflow instead (the
 * exchangeMemo policy in server/agysend.ts): a miss only re-warns, so
 * a long-running misconfiguration keeps naming itself at a bounded
 * rate instead of going quiet after its first offence. The cap is
 * sized so normal churn (a handful of kinds) never evicts.
 */
const TIMER_WARN_MAX = 128;
/** Whether kind already warned: callers gate the message build on this, so a repeat unusable value on the per-refresh path pays one Set lookup, no string/closure alloc for a warning already printed. */
function warnTimerOnce(kind: string, msg: string): void {
  if (timerWarned.size >= TIMER_WARN_MAX) timerWarned.clear();
  timerWarned.add(kind);
  console.error(`timers: ${msg} (decides nothing; serving fallback verdict)`);
}

/** Clamps a wait handed to setTimeout so NaN/Infinity/huge spans cannot fire at 1 ms in a loop; fractional waits floor, matching the timer's own truncation.
 *  A non-finite wait decides nothing by the parked horizon: say so once instead of
 *  arming a ~25-day timer silently (a caller passing NaN would never re-arm). */
export function timerDelay(ms: number): number {
  if (!Number.isFinite(ms)) {
    if (!timerWarned.has("delay")) warnTimerOnce("delay", `unusable timer delay (${String(ms)}) parks at MAX_TIMER_MS`);
    return MAX_TIMER_MS;
  }
  // Verbatim clamp: floor first (fractional waits floor, as setTimeout truncates), then bounds. -0 floors to -0, Math.max(-0, 0) is +0 under Math.max, so signed zero never reaches setTimeout.
  return Math.min(Math.max(Math.floor(ms), 0), MAX_TIMER_MS);
}

export const saneNow = (now: number | undefined): number => {
  if (now !== undefined && Number.isSafeInteger(now)) return now + 0;
  // An explicitly supplied unusable `now` decides nothing by wall clock: say
  // so once instead of letting age/deadline math pass on a substituted clock
  // silently. `undefined` is the ordinary "use the wall clock" call, silent.
  // The warned-kind check runs before the template is built, so a repeat
  // unusable `now` pays no string allocation for a warning already printed.
  if (now !== undefined && !timerWarned.has("now")) warnTimerOnce("now", `unusable now (${String(now)}) falls back to the wall clock`);
  return Date.now();
};

/**
 * A millisecond deadline span: non-finite, negative, fractional, unsafe or unarmable config
 * (`mtimeMs + span` past the setTimeout horizon) would make age comparisons always/never fire;
 * such spans fall back instead of silently disabling stuck/settle detection forever.
 */
export function spanMs(v: number | undefined, fallback: number): number {
  // `v + 0` / `fallback + 0` normalise a `-0` span to `0`, as countOf/seen do.
  if (v !== undefined && Number.isSafeInteger(v) && v >= 0 && v <= MAX_TIMER_MS) return v + 0;
  // The fallback is returned verbatim below, so it needs the same guard: a non-finite,
  // negative, fractional or unarmable fallback (bad constant/config) would otherwise arm
  // setTimeout(NaN) (fires at 1 ms) or a deadline past the int32 horizon that never fires.
  // An explicitly supplied unusable span (or fallback) decides nothing by the
  // substituted value: say so once per site instead of letting a stuck/settle
  // verdict pass on a silent substitution. `undefined` v is the ordinary
  // "use the default" call, silent unless the fallback itself is unusable.
  if (v !== undefined && !timerWarned.has("span")) warnTimerOnce("span", `unusable span (${String(v)}) falls back`);
  // Validate the fallback once (safe-integer / range check + -0 normalise) instead of
  // testing it twice: with an unusable `v` the old code tested it, warned on it, and
  // tested it again to return it — spanMs runs per watcher refresh / builder call.
  const fb = fallback !== undefined && Number.isSafeInteger(fallback) && fallback >= 0 && fallback <= MAX_TIMER_MS ? fallback + 0 : null;
  // An unusable fallback decides nothing by `0` even when `v` was also
  // unusable: the "span" warning above names only the first substitution,
  // so without this the second (fallback -> 0) passed silently.
  if (fb === null && !timerWarned.has("span-fallback")) warnTimerOnce("span-fallback", `unusable fallback span (${String(fallback)}) falls back to 0`);
  return fb ?? 0;
}
