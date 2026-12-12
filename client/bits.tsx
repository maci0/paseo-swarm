import type { PluginTheme } from "@getpaseo/plugin";
import { memo, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import type { Sheet } from "../shared/swarm";

export type Colors = PluginTheme["colors"];
export type Art = Readonly<Record<string, Sheet>> | undefined;

/**
 * performance.now() guarded: a throwing or non-function counter reads
 * NaN (the no-counter verdict), never throws. Shared by the replay and
 * narrator monotonic stamps.
 */
export function performanceNow(): number {
  const perf: { now?: unknown } | undefined = (globalThis as { performance?: { now?: unknown } }).performance;
  let v: unknown = NaN;
  try {
    v = typeof perf?.now === "function" ? (perf.now as () => unknown).call(perf) : NaN;
  } catch {
    v = NaN;
  }
  return typeof v === "number" && Number.isFinite(v) ? v : NaN;
}

/**
 * Whether the ten chars of `s` starting at `at` are a real calendar date
 * `YYYY-MM-DD` (digits and dashes already gated by the caller): month 01-12
 * and a day that exists in that month of that year. Date.parse rolls a
 * nonexistent day over ("2023-02-29" -> Mar 1, "2026-02-30" -> Mar 2,
 * "2026-04-31" -> May 1) instead of returning NaN, so an input-validity check
 * built on Date.parse alone admits dates that never occurred — the rollover
 * then renders and spans as a different day than the stamp names. Leap years
 * follow the proleptic Gregorian rule ISO uses (divisible by 4, except
 * centuries not divisible by 400; year 0 is divisible by 400).
 */

/** Hoisted: `parseTime` runs per rendered stamp, so the separator rewrite must not compile a fresh regex per fallback call. */
const WS_RUN_ONCE = /\s+/;

function realCalendarDate(s: string, at: number): boolean {
  // Inline reads: parseTime runs per rendered stamp, and the `dig` closure
  // captured s/at on every call purely to re-read charCodeAt (same pattern
  // canonicalTimeTail already follows). Arithmetic verbatim, so verdicts
  // are bit-identical (tests/replay.test.ts parseTime lanes).
  const year = (s.charCodeAt(at) - 48) * 1000 + (s.charCodeAt(at + 1) - 48) * 100 + (s.charCodeAt(at + 2) - 48) * 10 + (s.charCodeAt(at + 3) - 48);
  const month = (s.charCodeAt(at + 5) - 48) * 10 + (s.charCodeAt(at + 6) - 48);
  const day = (s.charCodeAt(at + 8) - 48) * 10 + (s.charCodeAt(at + 9) - 48);
  if (month < 1 || month > 12 || day < 1) return false;
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const dim = month === 2 ? (leap ? 29 : 28) : month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31;
  return day <= dim;
}

/** agy writes local "YYYY-MM-DD HH:MM:SS"; Paseo writes ISO. */
export function parseTime(t: string): number {
  // Trim and collapse the one date/time separator: a single-space replace turned
  // leading-space or double-space stamps ("2026-12-10  10:00:00") into NaN, which
  // fmtTime then passed through unformatted and fmtSpan read as an empty span.
  const s = t.trim();
  // Fast path: agy writes "YYYY-MM-DD HH:MM:SS" and every engine read above parses
  // that space form directly to the same instant as the "T" rewrite, so the regex
  // pass is skipped for that one shape. The gate is exact: a 4-2-2 digit date, one
  // whitespace-run separator (any run the legacy parser also accepts as the one
  // separator — every JS whitespace code point except U+2028/U+2029, which the
  // legacy parser rejects while the rewrite accepts), then a canonical two-digit
  // HH:MM[:SS[.frac]] time with an optional "Z" or ±HH:MM offset (offset HH <= 23,
  // MM <= 59) — any other shape (a "T" already present, a one-digit hour, an
  // offset the ISO parser rejects but the legacy parser accepts like +24:00,
  // non-date text) takes the legacy rewrite below unchanged. The time tail must
  // be gated too: Date.parse("2026-12-10 1:00:00") and "... +24:00" return finite
  // legacy instants the "T" rewrite reads as NaN, so an ungated direct parse
  // would resurrect invalid stamps the rewrite dropped (pinned in tests).
  // Years 0000-0099 are excluded: the space form is parsed as a legacy date (two-
  // digit years read as 1900s) while the rewritten "T" form is ISO-exact, so the
  // direct parse would land ~1900 years off. Those shapes take the rewrite.
  const len = s.length;
  // Digit codes already read by the fast-lane gate, reused by the validity
  // check below instead of a second charCodeAt sweep over the same ten
  // positions. Undefined when the fast lane never ran (short or dashless).
  let d0: number | undefined, d1: number | undefined, d2: number | undefined, d3: number | undefined;
  let d5: number | undefined, d6: number | undefined, d8: number | undefined, d9: number | undefined;
  if (len > 10 && s.charCodeAt(4) === 45 && s.charCodeAt(7) === 45) {
    d0 = s.charCodeAt(0); d1 = s.charCodeAt(1); d2 = s.charCodeAt(2); d3 = s.charCodeAt(3);
    d5 = s.charCodeAt(5); d6 = s.charCodeAt(6); d8 = s.charCodeAt(8); d9 = s.charCodeAt(9);
    // Years 0000-0099 excluded: the space form reads them as 2-digit years (0099 ->
    // 1999) on this engine, where the T rewrite below reads the ISO year 0099.
    if (!(d0 === 48 && d1 === 48) && d0 >= 48 && d0 <= 57 && d1 >= 48 && d1 <= 57 && d2 >= 48 && d2 <= 57 && d3 >= 48 && d3 <= 57 && d5 >= 48 && d5 <= 57 && d6 >= 48 && d6 <= 57 && d8 >= 48 && d8 <= 57 && d9 >= 48 && d9 <= 57) {
      const sepEnd = separatorEnd(s, 10);
      if (sepEnd > 10 && canonicalTimeTail(s, sepEnd)) return realCalendarDate(s, 0) ? Date.parse(s) : NaN;
    }
  }
  // The rewrite lane parses ISO dates too, and Date.parse rolls a nonexistent
  // day there as well ("2023-02-29T10:00:00" -> Mar 1; a date-only stamp too).
  // A leading YYYY-MM-DD shape whose day does not exist reads as NaN on this
  // lane too, exactly as the fast lane above now does — while month 13 and
  // day 00 already read NaN from Date.parse itself, so this only closes the
  // rollover a validity reader would otherwise accept as a real instant.
  // Shapes without that leading ten (slash dates, signed/extended years,
  // month names) keep the rewrite verdict unchanged.
  if (
    len >= 10 &&
    s.charCodeAt(4) === 45 &&
    s.charCodeAt(7) === 45 &&
    (d0 !== undefined
      ? d0 >= 48 && d0 <= 57 && d1! >= 48 && d1! <= 57 && d2! >= 48 && d2! <= 57 && d3! >= 48 && d3! <= 57 && d5! >= 48 && d5! <= 57 && d6! >= 48 && d6! <= 57 && d8! >= 48 && d8! <= 57 && d9! >= 48 && d9! <= 57
      : s.charCodeAt(0) >= 48 && s.charCodeAt(0) <= 57 &&
        s.charCodeAt(1) >= 48 && s.charCodeAt(1) <= 57 &&
        s.charCodeAt(2) >= 48 && s.charCodeAt(2) <= 57 &&
        s.charCodeAt(3) >= 48 && s.charCodeAt(3) <= 57 &&
        s.charCodeAt(5) >= 48 && s.charCodeAt(5) <= 57 &&
        s.charCodeAt(6) >= 48 && s.charCodeAt(6) <= 57 &&
        s.charCodeAt(8) >= 48 && s.charCodeAt(8) <= 57 &&
        s.charCodeAt(9) >= 48 && s.charCodeAt(9) <= 57) &&
    !realCalendarDate(s, 0)
  )
    return NaN;
  return Date.parse(s.includes("T") ? s : s.replace(WS_RUN_ONCE, "T"));
}

/**
 * End of the whitespace run starting at `from`, or `from` itself when the code
 * unit there is no separator the legacy space parser accepts. The accepted set
 * is every JS whitespace code point (the same set /\s/ matches) except
 * U+2028/U+2029 line/paragraph separators, which the legacy parser rejects
 * while the "T" rewrite reads them as the separator — a run containing either
 * takes the rewrite. Any non-whitespace ends the run, so acceptance here is
 * exactly "the legacy parser saw one separator at this spot".
 */
function separatorEnd(s: string, from: number): number {
  let i = from;
  while (i < s.length) {
    const c = s.charCodeAt(i);
    if (c === 0x2028 || c === 0x2029) return from;
    if (c === 32 || (c >= 9 && c <= 13) || c === 0xa0 || c === 0x1680 || (c >= 0x2000 && c <= 0x200a) || c === 0x202f || c === 0x205f || c === 0x3000 || c === 0xfeff) i++;
    else break;
  }
  return i;
}

/**
 * Whether `s` (already gated to a 4-2-2 digit date plus one accepted whitespace
 * separator ending at `start`) ends with a canonical time the legacy space parser and
 * the "T"-rewrite ISO parser read identically: two-digit HH:MM, optional :SS
 * with an optional .frac, then end, "Z", or ±HH:MM with HH <= 23 and MM <= 59.
 * Anything else falls through to the rewrite in parseTime.
 */
function canonicalTimeTail(s: string, start: number): boolean {
  // Inline digit tests instead of a `digit` closure allocated per call: parseTime
  // runs per rendered stamp, and the closure captured `s` on every call purely to
  // re-read charCodeAt. No speed-up figure is claimed for the inline form (none
  // was recorded beside an interleaved base in this repo; an isolated tail-check
  // micro-benchmark would not measure the per-stamp verdict); what is pinned is
  // that the verdicts are the digit ranges the closure tested, unchanged
  // (tests/replay.test.ts parseTime fast-path lanes).
  let i = start;
  let c = s.charCodeAt(i);
  if (!(c >= 48 && c <= 57)) return false;
  c = s.charCodeAt(i + 1);
  if (!(c >= 48 && c <= 57)) return false;
  i += 2;
  if (s.charCodeAt(i) !== 58) return false;
  i++;
  c = s.charCodeAt(i);
  if (!(c >= 48 && c <= 57)) return false;
  c = s.charCodeAt(i + 1);
  if (!(c >= 48 && c <= 57)) return false;
  i += 2;
  if (s.charCodeAt(i) === 58) {
    i++;
    c = s.charCodeAt(i);
    if (!(c >= 48 && c <= 57)) return false;
    c = s.charCodeAt(i + 1);
    if (!(c >= 48 && c <= 57)) return false;
    i += 2;
    if (s.charCodeAt(i) === 46) {
      i++;
      if (!((c = s.charCodeAt(i)) >= 48 && c <= 57)) return false;
      while ((c = s.charCodeAt(i)) >= 48 && c <= 57) i++;
    }
  } else if (s.charCodeAt(i) === 46) {
    return false; // "HH:MM.frac" is not the canonical agy shape; the rewrite decides it
  }
  if (i >= s.length) return true;
  const t = s.charCodeAt(i);
  if (t === 90) return i + 1 === s.length;
  if (t !== 43 && t !== 45) return false;
  i++;
  c = s.charCodeAt(i);
  if (!(c >= 48 && c <= 57)) return false;
  c = s.charCodeAt(i + 1);
  if (!(c >= 48 && c <= 57)) return false;
  const oh = (c - 48) + (s.charCodeAt(i) - 48) * 10;
  i += 2;
  if (s.charCodeAt(i) !== 58) return false;
  i++;
  c = s.charCodeAt(i);
  if (!(c >= 48 && c <= 57)) return false;
  c = s.charCodeAt(i + 1);
  if (!(c >= 48 && c <= 57)) return false;
  const om = (c - 48) + (s.charCodeAt(i) - 48) * 10;
  i += 2;
  return oh <= 23 && om <= 59 && i === s.length;
}

// Hoisted once: constructing a DateTimeFormat per call would repeat that setup
// on every fmtTime call; locale is fixed by the device, so one formatter serves
// every call. No speed-up figure is claimed for the hoist (none was recorded
// beside an interleaved base in this repo); what is pinned is that formatting
// through the one formatter is the same output every call (tests/render.test.ts).
const TIME_FMT = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

// Formatted stamp per input, bounded: a board re-render reformats every visible
// post's stamp (fresh post objects per emit defeat PostRow's identity memo), and
// the format is pure in the stamp text — same input, same output, byte for byte.
// Keyed by the input string itself, so no field read through a pointer can alias
// a stale result. FIFO-evicted, not cleared whole: a board with more distinct
// stamps than the cap (a long swarm's history scrolling through FlatList's
// window) would otherwise thrash — every render of the visible window missed,
// reformatted, and the fill past the cap cleared the window's own entries
// again. Evicting the oldest entry on insert keeps the recently rendered window
// resident by construction (the visible window is the newest era, so its
// entries survive); memory stays bounded by the same cap, one era's entries
// churn instead of the whole map. No board-size speed figure is claimed for
// either policy (no interleaved base or saved result is kept in this repo);
// the bound and the reuse are pinned by the cache-size test in
// tests/assets.test.ts, not by a timing verdict.
const FMT_CACHE_MAX = 4096;
const fmtCache = new Map<string, string>();

export function fmtTime(t: string): string {
  const hit = fmtCache.get(t);
  if (hit !== undefined) return hit;
  const ms = parseTime(t);
  // Date.parse hands back NaN past ECMAScript's ±8.64e15 range (e.g. "+275760-09-14…") and
  // also for garbage; TIME_FMT.format(NaN) throws rather than rendering, so both pass through.
  const out = Number.isFinite(ms) ? TIME_FMT.format(ms) : t;
  // Pass-throughs (out === t) cache as themselves too: pure in the stamp
  // text, so a re-render reuses them instead of re-running parseTime.
  if (fmtCache.size >= FMT_CACHE_MAX) {
    // Map iteration is insertion order: the first key is the oldest entry.
    fmtCache.delete(fmtCache.keys().next().value!);
  }
  fmtCache.set(t, out);
  return out;
}

export function fmtSpan(ms: number): string {
  // Past ECMAScript's ±8.64e15 Date range the span is not a real elapsed time (parseTime diffs
  // are bounded near twice that); a merely finite 1e21/1e308 rendered exponent-form days
  // ("11574074074074d 1h"), so huge spans read as no span like the non-finite ones above.
  if (!Number.isFinite(ms) || ms <= 0 || ms > 2 * 8_640_000_000_000_000) return "";
  if (ms < 60000) {
    const s = Math.round(ms / 1000);
    return s >= 60 ? "1m" : `${Math.max(1, s)}s`;
  }
  const m = Math.round(ms / 60000);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 48 ? `${h}h ${m % 60}m` : `${Math.floor(h / 24)}d ${h % 24}h`;
}

export function hueOf(c: Colors, name: string): string {
  let h = 0;
  // Same walk forEachCodePoint made, inlined: a valid surrogate pair contributes
  // its high surrogate once, not both UTF-16 units — hashing charCodeAt directly
  // is that unit, with no callback allocated per Avatar render.
  const len = name.length;
  for (let i = 0; i < len; i++) {
    const unit = name.charCodeAt(i);
    if (unit >= 0xd800 && unit < 0xdc00 && i + 1 < len) {
      const next = name.charCodeAt(i + 1);
      if (next >= 0xdc00 && next < 0xe000) i++;
    }
    h = (h * 31 + unit) >>> 0;
  }
  return [c.accent, c.statusSuccess, c.statusWarning, c.statusDanger, c.foregroundMuted][h % 5]!;
}

export const Avatar = memo(function Avatar({ colors, name, size = 32, dim = false }: { colors: Colors; name: string; size?: number; dim?: boolean }) {
  const hue = hueOf(colors, name);
  // A non-finite or non-positive size would put NaN/Infinity into width/height/fontSize; fall back to the default.
  // Merely finite is not enough: 1e308 passed and put 1e308-pt boxes/fonts into layout (the
  // Character sprite path already guards this with stripSize); cap at a sane avatar size.
  const box = Number.isFinite(size) && size > 0 && size <= 512 ? size : 32;
  return (
    <View
      style={{
        width: box,
        height: box,
        borderRadius: box / 4,
        backgroundColor: colors.surface2,
        borderWidth: 2,
        borderColor: hue,
        alignItems: "center",
        justifyContent: "center",
        opacity: dim ? 0.45 : 1,
      }}
    >
      <Text style={{ color: hue, fontWeight: "700", fontSize: box * 0.42 }}>{name === "" ? "" : String.fromCodePoint(name.codePointAt(0)!).toUpperCase()}</Text>
    </View>
  );
});

export const LiveDot = memo(function LiveDot({ colors, live }: { colors: Colors; live: boolean }) {
  return (
    <View style={{ flexDirection: "row", alignItems: "center" }}>
      <View
        style={{
          width: 8,
          height: 8,
          borderRadius: 4,
          marginRight: 6,
          backgroundColor: live ? colors.statusSuccess : colors.foregroundMuted,
        }}
      />
      <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>{live ? "Live" : "Idle"}</Text>
    </View>
  );
});

/** Shallow-equal the options list by element so a reused array identity skips the row.
 * Exported for tests: a memo comparator that skips a rendered-field change (label,
 * value, handler, colors) would freeze the row on stale output. */
export function segmentedPropsEqual(prev: SegmentedProps<string>, next: SegmentedProps<string>): boolean {
  if (prev.colors !== next.colors || prev.value !== next.value || prev.onChange !== next.onChange) return false;
  if (prev.options === next.options) return true;
  if (prev.options.length !== next.options.length) return false;
  const count = prev.options.length;
  for (let i = 0; i < count; i++) {
    const a = prev.options[i]!;
    const b = next.options[i]!;
    if (a === b) continue;
    if (a.value !== b.value || a.label !== b.label) return false;
  }
  return true;
}

interface SegmentedProps<T extends string> {
  colors: Colors;
  options: readonly { value: T; label: string }[];
  value: T;
  onChange: (value: T) => void;
}

function SegmentedInner<T extends string>({
  colors,
  options,
  value,
  onChange,
}: SegmentedProps<T>) {
  // Loop-built, not .map closures: same elements, same key order, no pair
  // array or callback allocation per render of this control.
  const kids: ReactNode[] = [];
  for (const o of options) {
    const on = o.value === value;
    kids.push(
      <Pressable
        key={o.value}
        accessibilityRole="button"
        accessibilityState={{ selected: on }}
        onPress={() => onChange(o.value)}
        style={{ paddingHorizontal: 10, paddingVertical: 4, borderRadius: 6, backgroundColor: on ? colors.surface2 : "transparent" }}
      >
        <Text style={{ color: on ? colors.foreground : colors.foregroundMuted, fontSize: 13 }}>{o.label}</Text>
      </Pressable>,
    );
  }
  return (
    <View style={{ flexDirection: "row", backgroundColor: colors.surface1, borderRadius: 8, padding: 2 }}>
      {kids}
    </View>
  );
}

export const Segmented = memo(SegmentedInner, segmentedPropsEqual) as <T extends string>(props: SegmentedProps<T>) => ReactNode;

interface ChipProps {
  readonly colors: Colors;
  readonly label: string;
  readonly onPress: () => void;
  readonly on?: boolean;
}

/** Skip a re-render only when the press target is the same function: a recreated closure per
 * render (the board's chips) never matches, so those still re-render exactly as before. */
export function chipPropsEqual(prev: ChipProps, next: ChipProps): boolean {
  return prev.colors === next.colors && prev.label === next.label && prev.onPress === next.onPress && prev.on === next.on;
}

export const Chip = memo(function Chip({ colors, label, onPress, on }: ChipProps) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={on === undefined ? undefined : { checked: on }}
      onPress={onPress}
      style={{
        paddingHorizontal: 8,
        paddingVertical: 4,
        borderRadius: 6,
        borderWidth: 1,
        borderColor: on ? colors.accent : colors.border,
        marginRight: 6,
      }}
    >
      <Text style={{ color: on ? colors.foreground : colors.foregroundMuted, fontSize: 13 }}>{label}</Text>
    </Pressable>
  );
}, chipPropsEqual);

/** A small outlined label beside a name. */
export const Tag = memo(function Tag({ colors, text, color }: { colors: Colors; text: string; color?: string }) {
  return (
    <Text
      style={{
        color: color ?? colors.foregroundMuted,
        borderColor: color ?? colors.border,
        borderWidth: 1,
        borderRadius: 4,
        paddingHorizontal: 4,
        fontSize: 11,
        marginHorizontal: 3,
      }}
    >
      {text}
    </Text>
  );
});
