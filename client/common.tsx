import type { PluginTheme } from "@getpaseo/plugin";
import { memo } from "react";
import { Pressable, Text, View } from "react-native";

export type Colors = PluginTheme["colors"];

/** agy writes local "YYYY-MM-DD HH:MM:SS"; Paseo writes ISO. */
export function parseTime(t: string): number {
  return Date.parse(t.includes("T") ? t : t.replace(" ", "T"));
}

export function fmtTime(t: string): string {
  const ms = parseTime(t);
  if (Number.isNaN(ms)) return t;
  return new Date(ms).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

export function fmtSpan(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "";
  if (ms < 60000) return `${Math.max(1, Math.round(ms / 1000))}s`;
  const m = Math.round(ms / 60000);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 48 ? `${h}h ${m % 60}m` : `${Math.floor(h / 24)}d ${h % 24}h`;
}

export function hueOf(c: Colors, name: string): string {
  const palette = [c.accent, c.statusSuccess, c.statusWarning, c.statusDanger, c.foregroundMuted];
  let h = 0;
  for (const ch of name) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return palette[h % palette.length] ?? c.accent;
}

export const Avatar = memo(function Avatar({ colors, name, size = 32, dim = false }: { colors: Colors; name: string; size?: number; dim?: boolean }) {
  const hue = hueOf(colors, name);
  return (
    <View
      style={{
        width: size,
        height: size,
        borderRadius: size / 4,
        backgroundColor: colors.surface2,
        borderWidth: 2,
        borderColor: hue,
        alignItems: "center",
        justifyContent: "center",
        opacity: dim ? 0.45 : 1,
      }}
    >
      <Text style={{ color: hue, fontWeight: "700", fontSize: size * 0.42 }}>{name.slice(0, 1).toUpperCase()}</Text>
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

export function Segmented<T extends string>({
  colors,
  options,
  value,
  onChange,
}: {
  colors: Colors;
  options: readonly { value: T; label: string }[];
  value: T;
  onChange: (value: T) => void;
}) {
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

export function Chip({ colors, label, onPress, on }: { colors: Colors; label: string; onPress: () => void; on?: boolean }) {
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
}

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
