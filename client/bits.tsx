import type { PluginTheme } from "@getpaseo/plugin";
import { memo, type ReactNode } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import { type Member, type Sheet, parseTime } from "../shared/swarm";

export { parseTime };

export type Colors = PluginTheme["colors"];
export type Art = Readonly<Record<string, Sheet>> | undefined;

/** performance.now(), or NaN where it is missing or throws. */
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

// Built once: constructing a DateTimeFormat is slow.
const TIME_FMT = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

// Formatted text per stamp: a board re-render formats every visible post again. The oldest entry goes at the
// cap, so a long board does not evict the rows on screen.
const FMT_CACHE_MAX = 4096;
const fmtCache = new Map<string, string>();

export function fmtTime(t: string): string {
  const hit = fmtCache.get(t);
  if (hit !== undefined) return hit;
  const ms = parseTime(t);
  // Garbage passes through: format(NaN) throws.
  const out = Number.isFinite(ms) ? TIME_FMT.format(ms) : t;
  if (fmtCache.size >= FMT_CACHE_MAX) {
    // Maps iterate in insertion order: the first key is the oldest.
    fmtCache.delete(fmtCache.keys().next().value!);
  }
  fmtCache.set(t, out);
  return out;
}

export function fmtSpan(ms: number): string {
  // Longer than the whole Date range (±8.64e15 ms) is not an elapsed time.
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
  // A surrogate pair counts once, as its high half.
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
  // Out-of-range sizes fall back to the default.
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

/**
 * Props that say a toggle button is on. react-native-web ignores accessibilityState and reads aria-*; React
 * Native has no aria-pressed and speaks `selected`.
 */
export const pressedState = (on: boolean) => ({ "aria-pressed": on, accessibilityState: { selected: on } });

/**
 * Props that press on `key`, or on Enter and Space for "both". On the web, react-native-web focuses links, tabs
 * and Text buttons but leaves Enter on a link, Space on a tab and both on a Text button without effect.
 */
export const pressKey = (key: "Enter" | " " | "both", press: () => void) =>
  Platform.OS === "web"
    ? {
        onKeyDown: (e: { readonly key: string; readonly repeat: boolean; preventDefault(): void }) => {
          if (key === "both" ? e.key !== "Enter" && e.key !== " " : e.key !== key) return;
          e.preventDefault();
          // A held key presses once, as on a native link.
          if (!e.repeat) press();
        },
      }
    : {};

/** A member's state as shown and spoken. */
export const STATE_LABEL: Record<Member["state"], string> = { working: "working", waiting: "waiting", killed: "retired" };

/** The line under a member's name: what it asked you in its chat, else its last post. */
export const saysLine = (m: Pick<Member, "question" | "last">) => (m.question ? `asks: ${m.question}` : m.last);

/** What a character's status bubble says, for a label that replaces it. */
export const flagsLabel = (needsYou: boolean, alert: boolean) => `${needsYou ? ", needs you" : ""}${alert ? ", alert" : ""}`;

/** Compares options by content: callers build the array per render. */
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
  const kids: ReactNode[] = [];
  for (const o of options) {
    const on = o.value === value;
    kids.push(
      <Pressable
        key={o.value}
        accessibilityRole="button"
        {...pressedState(on)}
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
  readonly accessibilityLabel?: string;
  readonly onPress: () => void;
  /** Drawn highlighted. Spoken as pressed, or as selected for a `tab`. */
  readonly on?: boolean;
  /** One choice of a parent with the tablist role. */
  readonly tab?: boolean;
  /** Set on a button that opens a panel: whether it is open, spoken instead of `on`. */
  readonly expanded?: boolean;
}

/** `onPress` is compared by identity, so only callers with a stable handler skip the re-render. */
export function chipPropsEqual(prev: ChipProps, next: ChipProps): boolean {
  return prev.colors === next.colors && prev.label === next.label && prev.accessibilityLabel === next.accessibilityLabel && prev.onPress === next.onPress && prev.on === next.on && prev.tab === next.tab && prev.expanded === next.expanded;
}

export const Chip = memo(function Chip({ colors, label, accessibilityLabel, onPress, on, tab, expanded }: ChipProps) {
  return (
    <Pressable
      accessibilityRole={tab ? "tab" : "button"}
      accessibilityLabel={accessibilityLabel}
      {...(tab ? { "aria-selected": on === true } : expanded !== undefined ? { "aria-expanded": expanded } : on !== undefined ? pressedState(on) : {})}
      {...(tab ? pressKey(" ", onPress) : {})}
      onPress={onPress}
      style={{
        paddingHorizontal: 8,
        paddingVertical: 4,
        borderRadius: 6,
        borderWidth: 1,
        borderColor: on ? colors.accent : colors.border,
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
