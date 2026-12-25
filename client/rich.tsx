import { memo } from "react";
import { Platform, Text, View } from "react-native";
import { type Colors, pressKey } from "./bits";
import type { Block, Span } from "./markdown";

export const MONO = Platform.select({ ios: "Menlo", android: "monospace", default: "ui-monospace, SFMono-Regular, Menlo, monospace" });

/** Taps on @mentions and #seq references; either may be absent. */
interface Links {
  /** Gets the name without its "@". */
  readonly onMention?: (name: string) => void;
  readonly onRef?: (seq: number) => void;
  /** The names whose mentions are links, each under itself and in lowercase; every mention when absent. */
  readonly names?: ReadonlyMap<string, string>;
}

const BOLD_STYLE = { fontWeight: "700" } as const;
const ITALIC_STYLE = { fontStyle: "italic" } as const;
const DIGITS_RE = /^[0-9]+$/;

/** Styles per colors object, built once. */
const spanStyles = new WeakMap<Colors, {
  code: object;
  mention: object;
  refLink: object;
  refPlain: object;
  codeBlock: Record<number, object>;
  heading: Record<number, object>;
  para: Record<number, object>;
  bulletMarker: Record<number, object>;
  bulletRow: Record<number, object>;
  bulletBody: object;
  body: object;
}>();

function getSpanStyles(colors: Colors) {
  let s = spanStyles.get(colors);
  if (!s) {
    const code = { fontFamily: MONO, fontSize: 12.5, color: colors.foreground, backgroundColor: colors.surface2 };
    const mention = { color: colors.accent, fontWeight: "600" };
    const refLink = { color: colors.accent, textDecorationLine: "underline" };
    const refPlain = { color: colors.accent, textDecorationLine: "none" };
    const body = { color: colors.foreground, lineHeight: 20, fontSize: 14 };
    // Block gap is 0 or 6, bullet depth 0 to 3, and the marker column 14 or 22 wide.
    const byGap = (make: (gap: number) => object) => ({ 0: make(0), 6: make(6) });
    s = {
      code, mention, refLink, refPlain, body,
      bulletBody: { ...body, flex: 1 },
      codeBlock: byGap((gap) => ({ marginTop: gap, padding: 8, borderRadius: 6, backgroundColor: colors.surface2, color: colors.foreground, fontFamily: MONO, fontSize: 12.5, lineHeight: 18 })),
      heading: byGap((gap) => ({ ...body, marginTop: gap, fontWeight: "700", fontSize: 15 })),
      para: byGap((gap) => ({ ...body, marginTop: gap })),
      bulletMarker: { 14: { ...body, width: 14, color: colors.foregroundMuted }, 22: { ...body, minWidth: 22, paddingRight: 4, color: colors.foregroundMuted } },
      bulletRow: Object.fromEntries([0, 1, 2, 3].map((d) => [d, { flexDirection: "row" as const, marginTop: 2, paddingLeft: d * 14 }])),
    };
    spanStyles.set(colors, s);
  }
  return s;
}

function Spans({ colors, spans, links, styles }: { colors: Colors; spans: readonly Span[]; links: Links; styles?: ReturnType<typeof getSpanStyles> }) {
  const st = styles ?? getSpanStyles(colors);
  const onMention = links.onMention;
  const onRef = links.onRef;
  return (
    <>
      {spans.map((s, i) => {
        if (s.kind === "code") {
          return (
            <Text key={i} style={st.code}>
              {` ${s.text} `}
            </Text>
          );
        }
        if (s.kind === "bold") return <Text key={i} style={BOLD_STYLE}>{s.text}</Text>;
        if (s.kind === "mention") {
          const written = s.text.slice(1);
          const name = links.names ? (links.names.get(written) ?? links.names.get(written.toLowerCase())) : written;
          const press = onMention && name !== undefined ? () => onMention(name) : undefined;
          return (
            <Text key={i} accessibilityRole={press ? "link" : undefined} onPress={press} {...(press && pressKey("Enter", press))} style={st.mention}>
              {s.text}
            </Text>
          );
        }
        if (s.kind === "italic") return <Text key={i} style={ITALIC_STYLE}>{s.text}</Text>;
        if (s.kind === "ref") {
          const press = onRef && (() => {
            // Only plain digits name a post: Number() would also read "1e3" or "0x10".
            const digits = typeof s.text === "string" && s.text.startsWith("#") ? s.text.slice(1) : "";
            const seq = DIGITS_RE.test(digits) ? Number(digits) : Number.NaN;
            if (Number.isSafeInteger(seq) && seq > 0) onRef(seq);
          });
          return (
            <Text
              key={i}
              accessibilityRole={press ? "link" : undefined}
              onPress={press}
              {...(press && pressKey("Enter", press))}
              style={onRef ? st.refLink : st.refPlain}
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

type RichProps = { colors: Colors; blocks: readonly Block[]; links?: Links | undefined };

// Handlers are compared by identity: two closures can press through to different targets.
export function richPropsEqual(prev: RichProps, next: RichProps): boolean {
  return (
    prev.colors === next.colors &&
    prev.blocks === next.blocks &&
    prev.links?.onMention === next.links?.onMention &&
    prev.links?.onRef === next.links?.onRef &&
    prev.links?.names === next.links?.names
  );
}

export const Rich = memo(function Rich({ colors, blocks, links = EMPTY_LINKS }: RichProps) {
  const st = getSpanStyles(colors);
  return (
    <View>
      {blocks.map((b, i) => {
        const gap = i === 0 ? 0 : 6;
        if (b.kind === "code") {
          return (
            <Text
              key={i}
              selectable
              style={st.codeBlock[gap]}
            >
              {b.text}
            </Text>
          );
        }
        if (b.kind === "heading") {
          return (
            <Text key={i} accessibilityRole="header" selectable style={st.heading[gap]}>
              <Spans colors={colors} spans={b.spans} links={links} styles={st} />
            </Text>
          );
        }
        if (b.kind === "bullet") {
          // Kept within the prebuilt rows.
          const depth = Number.isInteger(b.depth) && b.depth >= 0 ? Math.min(b.depth, 3) + 0 : 0;
          return (
            <View key={i} style={st.bulletRow[depth]}>
              <Text style={st.bulletMarker[b.marker === "•" ? 14 : 22]}>{b.marker}</Text>
              <Text selectable style={st.bulletBody}>
                <Spans colors={colors} spans={b.spans} links={links} styles={st} />
              </Text>
            </View>
          );
        }
        return (
          <Text key={i} selectable style={st.para[gap]}>
            <Spans colors={colors} spans={b.spans} links={links} styles={st} />
          </Text>
        );
      })}
    </View>
  );
}, richPropsEqual);
