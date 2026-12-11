import { HtmlFrame, type HtmlFrameHandle } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useRef } from "react";
import { type FramePayload, feedbackTarget, framePayload, narratorDocument, navigateAction } from "../shared/narrator";
import type { Swarm, ViewAction } from "../shared/swarm";
import type { Colors } from "./common";

/** One page click opens one thing; a page posting NAVIGATE or FEEDBACK_INTENT faster than this is ignored. */
const NAVIGATE_GAP_MS = 1000;
const FRAME_MIN_H = 160;
const FRAME_MAX_H = 4000;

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

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

/**
 * The narrator's view.html in Paseo's sandboxed frame. Data updates go in as DATA_UPDATE messages
 * without reloading the page; the page's NAVIGATE requests are re-checked against the swarm.
 */
export function NarratorPage({
  colors,
  swarm,
  onAction,
  onFeedback,
  onFail,
}: {
  colors: Colors;
  swarm: Swarm;
  onAction: (a: ViewAction) => void;
  /** Starts feedback on a view item; absent when the swarm cannot be messaged. */
  onFeedback?: (id: string) => void;
  onFail: (reason: string) => void;
}) {
  const ref = useRef<HtmlFrameHandle>(null);
  const ready = useRef(false);
  const lastNavigate = useRef(0);
  const payload = framePayload(swarm);
  const page = swarm.narratorPage ?? "";
  // Built once per view.html: rebuilding on new data or theme would reload the page, so both
  // arrive as messages instead.
  const html = useMemo(() => (payload ? narratorDocument(page, payload, tokensOf(colors)) : ""), [page]);
  const sent = useRef("");
  const send = (p: FramePayload | null) => {
    const json = JSON.stringify(p);
    if (!p || !ready.current || json === sent.current) return;
    sent.current = json;
    ref.current?.postMessage({ type: "DATA_UPDATE", ...p });
  };
  useEffect(() => send(payload));
  useEffect(() => {
    if (ready.current) ref.current?.postMessage({ type: "THEME", tokens: tokensOf(colors) });
  }, [colors]);
  if (!payload || !page) return null;
  return (
    <HtmlFrame
      ref={ref}
      html={html}
      autoHeight={{ min: FRAME_MIN_H, max: FRAME_MAX_H }}
      testID="narrator-page"
      onMessage={(m) => {
        if (!isRecord(m)) return;
        if (m.type === "READY") {
          ready.current = true;
          send(payload);
        } else if (m.type === "ERROR") {
          onFail(typeof m.message === "string" ? m.message.split("\n")[0]?.slice(0, 160) || "script error" : "script error");
        } else if (m.type === "NAVIGATE" || m.type === "FEEDBACK_INTENT") {
          const now = Date.now();
          if (now - lastNavigate.current < NAVIGATE_GAP_MS) return;
          lastNavigate.current = now;
          if (m.type === "NAVIGATE") {
            const action = navigateAction(m.action, swarm);
            if (action) onAction(action);
          } else {
            const id = feedbackTarget(m.target_id, swarm);
            if (id && onFeedback) onFeedback(id);
          }
        }
      }}
      onError={(e) => {
        if (e.type === "script" || e.type === "load") onFail(e.message.split("\n")[0]?.slice(0, 160) || e.type);
      }}
    />
  );
}
