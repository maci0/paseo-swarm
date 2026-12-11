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
export const saneNow = (now: number | undefined): number =>
  now !== undefined && Number.isSafeInteger(now) ? now + 0 : Date.now();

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
  return fallback !== undefined && Number.isSafeInteger(fallback) && fallback >= 0 && fallback <= MAX_TIMER_MS ? fallback + 0 : 0;
}
