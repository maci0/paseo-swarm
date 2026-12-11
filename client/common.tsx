import type { PluginTheme } from "@getpaseo/plugin";
import { memo, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";

export type Colors = PluginTheme["colors"];

/** agy writes local "YYYY-MM-DD HH:MM:SS"; Paseo writes ISO. */
export function parseTime(t: string): number {
  // Trim and collapse the one date/time separator: a single-space replace turned
  // leading-space or double-space stamps ("2026-12-10  10:00:00") into NaN, which
  // fmtTime then passed through unformatted and fmtSpan read as an empty span.
  const s = t.trim();
  // Fast path: agy writes "YYYY-MM-DD HH:MM:SS" and every engine read above parses
  // that space form directly to the same instant as the "T" rewrite, so the regex
  // pass is skipped for that one shape. The gate is exact: a 4-2-2 digit date, one
  // ASCII-whitespace run, nothing else exotic — any other shape (exotic whitespace,
  // a "T" already present, non-date text) takes the legacy rewrite below unchanged.
  // Years 0000-0099 are excluded: the space form is parsed as a legacy date (two-
  // digit years read as 1900s) while the rewritten "T" form is ISO-exact, so the
  // direct parse would land ~1900 years off. Those shapes take the rewrite.
  if (s.length > 10 && s.charCodeAt(4) === 45 && s.charCodeAt(7) === 45) {
    const d0 = s.charCodeAt(0), d1 = s.charCodeAt(1), d2 = s.charCodeAt(2), d3 = s.charCodeAt(3);
    const d5 = s.charCodeAt(5), d6 = s.charCodeAt(6), d8 = s.charCodeAt(8), d9 = s.charCodeAt(9);
    // Years 0000-0099 excluded: the space form reads them as 2-digit years (0099 ->
    // 1999) on this engine, where the T rewrite below reads the ISO year 0099.
    if (!(d0 === 48 && d1 === 48) && d0 >= 48 && d0 <= 57 && d1 >= 48 && d1 <= 57 && d2 >= 48 && d2 <= 57 && d3 >= 48 && d3 <= 57 && d5 >= 48 && d5 <= 57 && d6 >= 48 && d6 <= 57 && d8 >= 48 && d8 <= 57 && d9 >= 48 && d9 <= 57) {
      const c10 = s.charCodeAt(10);
      if (c10 === 32 || (c10 >= 9 && c10 <= 13)) return Date.parse(s);
    }
  }
  return Date.parse(s.includes("T") ? s : s.replace(/\s+/, "T"));
}

// Hoisted: constructing a DateTimeFormat per call dominated fmtTime;
// locale is fixed by the device, so one formatter serves every call.
const TIME_FMT = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

export function fmtTime(t: string): string {
  const ms = parseTime(t);
  // Date.parse hands back NaN past ECMAScript's ±8.64e15 range (e.g. "+275760-09-14…") and
  // also for garbage; TIME_FMT.format(NaN) throws rather than rendering, so both pass through.
  if (!Number.isFinite(ms)) return t;
  return TIME_FMT.format(ms);
}

export function fmtSpan(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "";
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
  // Hash code points, matching the pre-hoist for..of loop (charCodeAt(0) of each whole
  // code point): a valid surrogate pair contributes its high surrogate once, not both
  // UTF-16 units, so an astral name keeps its bucket.
  for (let i = 0; i < name.length; i++) {
    const cp = name.charCodeAt(i);
    h = (h * 31 + cp) >>> 0;
    if (cp >= 0xd800 && cp < 0xdc00 && i + 1 < name.length) {
      const next = name.charCodeAt(i + 1);
      if (next >= 0xdc00 && next < 0xe000) i++;
    }
  }
  switch (h % 5) {
    case 0: return c.accent;
    case 1: return c.statusSuccess;
    case 2: return c.statusWarning;
    case 3: return c.statusDanger;
    default: return c.foregroundMuted;
  }
}

export const Avatar = memo(function Avatar({ colors, name, size = 32, dim = false }: { colors: Colors; name: string; size?: number; dim?: boolean }) {
  const hue = hueOf(colors, name);
  // A non-finite or non-positive size would put NaN/Infinity into width/height/fontSize; fall back to the default.
  const box = Number.isFinite(size) && size > 0 ? size : 32;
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
  for (let i = 0; i < prev.options.length; i++) {
    const a = prev.options[i]!;
    const b = next.options[i]!;
    if (a === b) continue;
    if (a.value !== b.value || a.label !== b.label) return false;
  }
  return true;
}

export interface SegmentedProps<T extends string> {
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
  return (
    <View style={{ flexDirection: "row", backgroundColor: colors.surface1, borderRadius: 8, padding: 2 }}>
      {options.map((o) => {
        const on = o.value === value;
        return (
          <Pressable
            key={o.value}
            accessibilityRole="button"
            accessibilityState={{ selected: on }}
            onPress={() => onChange(o.value)}
            style={{ paddingHorizontal: 10, paddingVertical: 4, borderRadius: 6, backgroundColor: on ? colors.surface2 : "transparent" }}
          >
            <Text style={{ color: on ? colors.foreground : colors.foregroundMuted, fontSize: 13 }}>{o.label}</Text>
          </Pressable>
        );
      })}
    </View>
  );
}

export const Segmented = memo(SegmentedInner, segmentedPropsEqual) as <T extends string>(props: SegmentedProps<T>) => ReactNode;

export interface ChipProps {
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
