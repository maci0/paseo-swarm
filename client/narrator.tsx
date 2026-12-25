import { HtmlFrame, type HtmlFrameHandle } from "@getpaseo/plugin/client/ui";
import { memo, useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { Platform } from "react-native";
import { type FramePayload, feedbackTarget, framePayload, narratorDocument, navigateAction } from "../shared/narrator";
import { dropTrailingHighs, isRecord, type Swarm, type ViewAction } from "../shared/swarm";
import { type Colors, performanceNow } from "./bits";

/** Least gap between two accepted NAVIGATE or FEEDBACK_INTENT messages, and between two payload re-posts asked for by READY. */
const GAP_MS = 1000;
let monoWarned = false;
/** performance.now(), so a wall-clock step cannot stretch or expire the gap; null (warned once) where it is unavailable. */
function monoNow(): number | null {
  const v = performanceNow();
  if (Number.isFinite(v)) return v;
  if (!monoWarned) {
    monoWarned = true;
    console.error("narrator: performance.now unavailable; refusing the page's READY and NAVIGATE messages");
  }
  return null;
}
const FRAME_MIN_H = 160;
const FRAME_MAX_H = 4000;
const AUTO_HEIGHT = Object.freeze({ min: FRAME_MIN_H, max: FRAME_MAX_H });

/** agy's page theme variables, from Paseo's theme. */
function tokensOf(c: Colors): Record<string, string> {
  return {
    "--background": c.surface0,
    "--foreground": c.foreground,
    "--card": c.surface1,
    "--card-foreground": c.foreground,
    "--card-border": c.border,
    "--border": c.border,
    "--primary": c.accent,
    "--primary-foreground": c.accentForeground,
    "--secondary": c.surface2,
    "--secondary-foreground": c.foreground,
    "--muted": c.surface2,
    "--muted-foreground": c.foregroundMuted,
    "--accent": c.surface2,
    "--accent-foreground": c.foreground,
    "--error": c.statusDanger,
  };
}

/** Web layout effects run before paint; on native an ordinary effect does. */
const useCommitEffect = Platform.OS === "web" ? useLayoutEffect : useEffect;

/** The first line of `s`, at most 160 UTF-16 units, without splitting a surrogate pair. */
const firstLine160 = (s: string): string => {
  const head = s.slice(0, 160);
  const nl = head.indexOf("\n");
  return dropTrailingHighs(head, nl < 0 ? head.length : nl);
};

/** What the last committed render passed in; the frame's handlers read it when a message arrives. */
interface Committed {
  readonly payload: FramePayload | null;
  readonly swarm: Swarm;
  readonly colors: Colors;
  readonly tokens: Record<string, string>;
  readonly onAction: NarratorPageProps["onAction"];
  readonly onFeedback: NarratorPageProps["onFeedback"];
  readonly onFail: NarratorPageProps["onFail"];
}

/** One frame's message state: what it has been sent, and the handlers for what it posts. */
function createFrame(handle: { readonly current: HtmlFrameHandle | null }, live: { readonly current: Committed }) {
  let ready = false;
  let sent: FramePayload | null = null;
  let sentTheme: Colors | null = null;
  // -Infinity, not 0: performance.now() starts at 0 on load, which would throttle an early first click.
  let lastNavigate = -Infinity;
  let lastReady = -Infinity;
  let repost: ReturnType<typeof setTimeout> | null = null;

  const post = (message: unknown): boolean => {
    try {
      if (!handle.current) return false;
      handle.current.postMessage(message);
      return true;
    } catch {
      return false; // the frame is gone; unmarked, so the next commit retries
    }
  };
  // Both mark a value sent only after its post, and only if a send nested in that post marked nothing newer.
  const sendTheme = () => {
    const { colors, tokens } = live.current;
    if (!ready || colors === sentTheme) return;
    const before = sentTheme;
    if (post({ type: "THEME", tokens }) && sentTheme === before) sentTheme = colors;
  };
  const send = () => {
    const { payload } = live.current;
    if (!payload || !ready) return;
    if (payload !== sent) {
      const before = sent;
      if (post({ type: "DATA_UPDATE", ...payload }) && sent === before) sent = payload;
    }
    sendTheme();
  };
  /** The page (re)loaded and holds only the document's own data: send everything again. */
  const start = (now: number) => {
    lastReady = now;
    ready = true;
    sent = null;
    sentTheme = null;
    send();
  };
  const onReady = (now: number) => {
    const wait = lastReady + GAP_MS - now;
    if (wait <= 0) start(now);
    // A page that answers each DATA_UPDATE with READY would otherwise loop at message speed.
    else
      repost ??= setTimeout(() => {
        repost = null;
        start(monoNow() ?? now + wait);
      }, wait);
  };
  return {
    send,
    dispose() {
      if (repost !== null) clearTimeout(repost);
      repost = null;
    },
    onMessage(m: unknown) {
      if (!isRecord(m)) return;
      if (m.type === "ERROR") {
        live.current.onFail(typeof m.message === "string" ? firstLine160(m.message) || "script error" : "script error");
        return;
      }
      if (m.type !== "READY" && m.type !== "NAVIGATE" && m.type !== "FEEDBACK_INTENT") return;
      const now = monoNow();
      if (now === null) return;
      if (m.type === "READY") {
        onReady(now);
        return;
      }
      if (now - lastNavigate < GAP_MS) return;
      lastNavigate = now;
      const { swarm, onAction, onFeedback } = live.current;
      if (m.type === "NAVIGATE") {
        const action = navigateAction(m.action, swarm);
        if (action) onAction(action);
      } else {
        const id = feedbackTarget(m.target_id, swarm);
        if (id) onFeedback?.(id);
      }
    },
    onError(e: { type: string; message: string }) {
      if (e.type === "script" || e.type === "load") live.current.onFail(firstLine160(e.message) || e.type);
    },
  };
}

interface NarratorPageProps {
  readonly colors: Colors;
  readonly swarm: Swarm;
  readonly onAction: (a: ViewAction) => void;
  /** Starts feedback on a view item; absent when the swarm cannot be messaged. */
  readonly onFeedback?: ((id: string) => void) | undefined;
  readonly onFail: (reason: string) => void;
}

/** Callback identity is ignored: the overview's callbacks change only with `swarm`, or do the same thing. */
export function narratorPagePropsEqual(prev: NarratorPageProps, next: NarratorPageProps): boolean {
  return prev.colors === next.colors && prev.swarm === next.swarm && Boolean(prev.onFeedback) === Boolean(next.onFeedback);
}

/**
 * The narrator's view.html in Paseo's sandboxed frame. Data updates go in as DATA_UPDATE messages
 * without reloading the page; the page's NAVIGATE requests are re-checked against the swarm.
 * The caller keys it by page: one instance serves one view.html.
 */
export const NarratorPage = memo(function NarratorPage({
  colors,
  swarm,
  onAction,
  onFeedback,
  onFail,
}: NarratorPageProps) {
  const ref = useRef<HtmlFrameHandle>(null);
  const payload = useMemo(() => framePayload(swarm), [swarm]);
  const tokens = useMemo(() => tokensOf(colors), [colors]);
  const committed: Committed = { payload, swarm, colors, tokens, onAction, onFeedback, onFail };
  const live = useRef(committed);
  const frameRef = useRef<ReturnType<typeof createFrame> | null>(null);
  frameRef.current ??= createFrame(ref, live);
  const frame = frameRef.current;
  useCommitEffect(() => {
    live.current = committed;
    frame.send();
  }, [payload, swarm, colors, tokens, onAction, onFeedback, onFail]);
  useEffect(() => () => frame.dispose(), [frame]);
  const page = swarm.narratorPage ?? "";
  // Built once, when a payload first exists: a new document reloads the page, so later data and theme go as messages.
  const html = useMemo(() => (payload ? narratorDocument(page, payload, tokens) : ""), [page, Boolean(payload)]);
  if (!payload || !page) return null;
  return (
    <HtmlFrame
      ref={ref}
      html={html}
      autoHeight={AUTO_HEIGHT}
      testID="narrator-page"
      onMessage={frame.onMessage}
      onError={frame.onError}
    />
  );
}, narratorPagePropsEqual);
