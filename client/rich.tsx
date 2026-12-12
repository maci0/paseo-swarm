import { memo } from "react";
import { Platform, Text, View } from "react-native";
import type { Colors } from "./bits";
import type { Block, Span } from "./markdown";

export const MONO = Platform.select({ ios: "Menlo", android: "monospace", default: "ui-monospace, SFMono-Regular, Menlo, monospace" });

/** Taps on @mentions and #seq references; either may be absent. */
interface Links {
  readonly onMention?: (mention: string) => void;
  readonly onRef?: (seq: number) => void;
}

const BOLD_STYLE = { fontWeight: "700" } as const;
const ITALIC_STYLE = { fontStyle: "italic" } as const;
/** Hoisted: the literal was recompiled on every ref press closure invocation. */
const DIGITS_RE = /^[0-9]+$/;

/** Style objects are built once per colors object, not per span per render. */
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
    // Gap is 0|6, bullet depth 0..3, marker width 14|22: prebuild the handful of per-colors
    // styles once instead of allocating a fresh object per block per render.
    const byGap = (make: (gap: number) => object) => ({ 0: make(0), 6: make(6) });
    s = {
      code, mention, refLink, refPlain, body,
      bulletBody: { ...body, flex: 1 },
      codeBlock: byGap((gap) => ({ marginTop: gap, padding: 8, borderRadius: 6, backgroundColor: colors.surface2, color: colors.foreground, fontFamily: MONO, fontSize: 12.5, lineHeight: 18 })),
      heading: byGap((gap) => ({ ...body, marginTop: gap, fontWeight: "700", fontSize: 15 })),
      para: byGap((gap) => ({ ...body, marginTop: gap })),
      bulletMarker: { 14: { ...body, width: 14, color: colors.foregroundMuted }, 22: { ...body, width: 22, color: colors.foregroundMuted } },
      bulletRow: Object.fromEntries([0, 1, 2, 3].map((d) => [d, { flexDirection: "row" as const, marginTop: 2, paddingLeft: d * 14 }])),
    };
    spanStyles.set(colors, s);
  }
  return s;
}

function Spans({ colors, spans, links, styles }: { colors: Colors; spans: readonly Span[]; links: Links; styles?: ReturnType<typeof getSpanStyles> }) {
  const st = styles ?? getSpanStyles(colors);
  // Hoisted out of the per-span map: links is fixed for the render, and branches
  // below read the same handler values verbatim (closures capture them, not links).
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
          return (
            <Text key={i} accessibilityRole={onMention ? "link" : undefined} onPress={onMention && (() => onMention(s.text.slice(1)))} style={st.mention}>
              {s.text}
            </Text>
          );
        }
        if (s.kind === "italic") return <Text key={i} style={ITALIC_STYLE}>{s.text}</Text>;
        if (s.kind === "ref") {
          return (
            <Text
              key={i}
              accessibilityRole={onRef ? "link" : undefined}
              onPress={onRef && (() => {
                // Only refs parseMarkdown can mint ("#"+1..9 digits) reach here finite,
                // but a hand-built block could carry "#9007199254740993" or "#1.5", and
                // Number() alone would accept "# 12", "#1e3", "#0x10", "#+12" and "#12.0"
                // as a different post's seq. Require plain decimal digits, then a safe int.
                const digits = typeof s.text === "string" && s.text.startsWith("#") ? s.text.slice(1) : "";
                const seq = DIGITS_RE.test(digits) ? Number(digits) : Number.NaN;
                if (Number.isSafeInteger(seq) && seq > 0) onRef(seq);
              })}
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

// Compare handler identity, not presence: a presence-only test cannot tell a fresh
// closure over the same handler (safe to skip) from one bound to a different target
// (a mention for another member, a ref to another post), and skipping the latter
// leaves the old press target wired in. Callers that hold a stable handler reuse it.
export function richPropsEqual(prev: RichProps, next: RichProps): boolean {
  return (
    prev.colors === next.colors &&
    prev.blocks === next.blocks &&
    prev.links?.onMention === next.links?.onMention &&
    prev.links?.onRef === next.links?.onRef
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
            <Text key={i} selectable style={st.heading[gap]}>
              <Spans colors={colors} spans={b.spans} links={links} styles={st} />
            </Text>
          );
        }
        if (b.kind === "bullet") {
          // Depth is clamped to the prebuilt 0..3 rows: an out-of-range depth would read
          // undefined style instead of the bullet's indent. The clamp matches the scalar
          // producer: parseMarkdown caps depth at 3, so a hand-built depth above 3 keeps
          // the deepest indent instead of collapsing to the top level; a negative or
          // non-integer depth (no producer emits one) falls back to 0.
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
