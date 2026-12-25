// Shared timer/clock guards for the watchers and swarm builders.

/** Largest setTimeout delay (int32 ms, ~24.8 days); deadlines past it can never be armed. */
export const MAX_TIMER_MS = 2_147_483_647;

/** agy's rule: a member neither parked nor moving for this long is stuck. */
export const STUCK_MS = 10 * 60 * 1000;

/** Extra margin past a deadline so a timer firing 1 ms early still sees the alert crossed. */
export const DEADLINE_PAD_MS = 50;

const timerWarned = new Set<string>();
/** Prints once per kind; callers check `timerWarned` first so a repeat builds no message. */
function warnTimerOnce(kind: string, msg: string): void {
  timerWarned.add(kind);
  console.error(`timers: ${msg} (serving fallback verdict)`);
}

/** A wait safe to hand to setTimeout: whole ms in [0, MAX_TIMER_MS]. A non-finite wait, which setTimeout would fire at 1 ms, parks at MAX_TIMER_MS. */
export function timerDelay(ms: number): number {
  if (!Number.isFinite(ms)) {
    if (!timerWarned.has("delay")) warnTimerOnce("delay", `unusable timer delay (${String(ms)}) parks at MAX_TIMER_MS`);
    return MAX_TIMER_MS;
  }
  return Math.min(Math.max(Math.floor(ms), 0), MAX_TIMER_MS);
}

/** `now` when it is a whole safe number of epoch ms, else the wall clock; undefined is the ordinary way to ask for that. */
export const saneNow = (now: number | undefined): number => {
  if (now !== undefined && Number.isSafeInteger(now)) return now + 0;
  if (now !== undefined && !timerWarned.has("now")) warnTimerOnce("now", `unusable now (${String(now)}) falls back to the wall clock`);
  return Date.now();
};

/**
 * A millisecond span for deadline math: `v` when it is a whole number in [0, MAX_TIMER_MS], else
 * `fallback`, else 0. An unusable span would make an age comparison always or never fire.
 */
export function spanMs(v: number | undefined, fallback: number): number {
  // `+ 0` turns -0 into 0.
  if (v !== undefined && Number.isSafeInteger(v) && v >= 0 && v <= MAX_TIMER_MS) return v + 0;
  if (v !== undefined && !timerWarned.has("span")) warnTimerOnce("span", `unusable span (${String(v)}) falls back`);
  const fb = fallback !== undefined && Number.isSafeInteger(fallback) && fallback >= 0 && fallback <= MAX_TIMER_MS ? fallback + 0 : null;
  if (fb === null && !timerWarned.has("span-fallback")) warnTimerOnce("span-fallback", `unusable fallback span (${String(fallback)}) falls back to 0`);
  return fb ?? 0;
}

/** Monotonic ms, or the wall clock where `performance.now()` is missing or not finite: a NaN deadline would never pass. */
export function monoNowMs(): number {
  try {
    const v = performance.now();
    return Number.isFinite(v) ? v : Date.now();
  } catch {
    return Date.now();
  }
}
