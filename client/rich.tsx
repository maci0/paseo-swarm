import { memo } from "react";
import { Platform, Text, View } from "react-native";
import type { Colors } from "./common";
import type { Block, Span } from "./markdown";

export const MONO = Platform.select({ ios: "Menlo", android: "monospace", default: "ui-monospace, SFMono-Regular, Menlo, monospace" });

/** Taps on @mentions and #seq references; either may be absent. */
export interface Links {
  readonly onMention?: (mention: string) => void;
  readonly onRef?: (seq: number) => void;
}

function Spans({ colors, spans, links }: { colors: Colors; spans: readonly Span[]; links: Links }) {
  return (
    <>
      {spans.map((s, i) => {
        if (s.kind === "code") {
          return (
            <Text key={i} style={{ fontFamily: MONO, fontSize: 12.5, color: colors.foreground, backgroundColor: colors.surface2 }}>
              {` ${s.text} `}
            </Text>
          );
        }
        if (s.kind === "bold") return <Text key={i} style={{ fontWeight: "700" }}>{s.text}</Text>;
        if (s.kind === "mention") {
          return (
            <Text key={i} onPress={links.onMention && (() => links.onMention?.(s.text))} style={{ color: colors.accent, fontWeight: "600" }}>
              {s.text}
            </Text>
          );
        }
        if (s.kind === "italic") return <Text key={i} style={{ fontStyle: "italic" }}>{s.text}</Text>;
        if (s.kind === "ref") {
          return (
            <Text
              key={i}
              accessibilityRole={links.onRef ? "link" : undefined}
              onPress={links.onRef && (() => links.onRef?.(Number(s.text.slice(1))))}
              style={{ color: colors.accent, textDecorationLine: links.onRef ? "underline" : "none" }}
            >
              {s.text}
            </Text>
          );
        }
        return <Text key={i}>{s.text}</Text>;
      })}
    </>
  );
}

const EMPTY_LINKS: Links = {};

export type RichProps = { colors: Colors; blocks: readonly Block[]; links?: Links };

// Callers recreate `links` and its callbacks on renders that change nothing, so compare
// callback presence, not identity: a mention/ref gains or loses its press handler and
// underline when presence flips, which must re-render; a fresh closure must not.
export function richPropsEqual(prev: RichProps, next: RichProps): boolean {
  return (
    prev.colors === next.colors &&
    prev.blocks === next.blocks &&
    Boolean(prev.links?.onMention) === Boolean(next.links?.onMention) &&
    Boolean(prev.links?.onRef) === Boolean(next.links?.onRef)
  );
}

export const Rich = memo(function Rich({ colors, blocks, links = EMPTY_LINKS }: RichProps) {
  const body = { color: colors.foreground, lineHeight: 20, fontSize: 14 };
  return (
    <View>
      {blocks.map((b, i) => {
        const gap = i === 0 ? 0 : 6;
        if (b.kind === "code") {
          return (
            <Text
              key={i}
              selectable
              style={{ marginTop: gap, padding: 8, borderRadius: 6, backgroundColor: colors.surface2, color: colors.foreground, fontFamily: MONO, fontSize: 12.5, lineHeight: 18 }}
            >
              {b.text}
            </Text>
          );
        }
        if (b.kind === "heading") {
          return (
            <Text key={i} selectable style={{ ...body, marginTop: gap, fontWeight: "700", fontSize: 15 }}>
              <Spans colors={colors} spans={b.spans} links={links} />
            </Text>
          );
        }
        if (b.kind === "bullet") {
          return (
            <View key={i} style={{ flexDirection: "row", marginTop: 2, paddingLeft: b.depth * 14 }}>
              <Text style={{ ...body, width: b.marker === "•" ? 14 : 22, color: colors.foregroundMuted }}>{b.marker}</Text>
              <Text selectable style={{ ...body, flex: 1 }}>
                <Spans colors={colors} spans={b.spans} links={links} />
              </Text>
            </View>
          );
        }
        return (
          <Text key={i} selectable style={{ ...body, marginTop: gap }}>
            <Spans colors={colors} spans={b.spans} links={links} />
          </Text>
        );
      })}
    </View>
  );
}, richPropsEqual);
