import { HtmlFrame, type HtmlFrameHandle } from "@getpaseo/plugin/client/ui";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { Platform } from "react-native";
import { type FramePayload, feedbackTarget, framePayload, narratorDocument, navigateAction } from "../shared/narrator";
import { isRecord, type Swarm, type ViewAction } from "../shared/swarm";
import { type Colors, performanceNow } from "./bits";

/** One page click opens one thing; a page posting NAVIGATE or FEEDBACK_INTENT faster than this is ignored.
 *  A repeat READY within the same gap is likewise ignored: each one forces a full payload re-post.
 *  Judged on the monotonic clock (performance.now()), never Date.now(): a wall-clock step
 *  forward expires the gap at once (a reload/click storm passes unseen) and a step
 *  backward stretches it by the whole step — both verdicts then follow the clock
 *  step, not the work. performance.now() advances in real time through either step. */
const NAVIGATE_GAP_MS = 1000;
/** Next frame epoch after `e`: past MAX_SAFE_INTEGER `++` freezes at 2^53 (2^53+1 rounds back), so a reentrant READY during a post would no longer bump the generation and a post to a dead frame could mark itself sent. Wrap to 0 instead; equality still distinguishes every live capture (an in-flight post holds a pre-wrap value, never 0 after the wrap lands). */
const nextEpoch = (e: number): number => (Number.isFinite(e) && e < Number.MAX_SAFE_INTEGER ? e + 1 : 0);
/** Monotonic stamp for the gap verdicts. A missing/unusable `performance.now`
 *  (no counter on this runtime) must not throw out of the frame handler nor
 *  silently pass as a confident verdict: refuse the throttled action and say
 *  once that it decides nothing. A finite stamp is used verbatim. */
let monoWarned = false;
function monoNow(): number | null {
  const v = performanceNow();
  if (Number.isFinite(v)) return v;
  if (!monoWarned) {
    monoWarned = true;
    console.error("narrator: performance.now unavailable — NAVIGATE/READY gap decides nothing, refusing the action");
  }
  return null;
}
const FRAME_MIN_H = 160;
const FRAME_MAX_H = 4000;
/** Frame-constant: hoisted so every commit reuses one object instead of allocating a fresh prop per render.
 *  The HtmlFrame reads these two fields only when sizing, so one shared
 *  frozen record serves every page; freezing keeps a consumer that mutates
 *  its prop from rewriting the bounds the next page reads. */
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

/** Layout effects do not run flushed before paint on native; an ordinary effect matches on both. */
const useCommitEffect = Platform.OS === "web" ? useLayoutEffect : useEffect;

/**
 * Stable frame handlers, hoisted out of `NarratorPage`'s render so they are not rebuilt as
 * fresh closures on every commit. They read the component's refs via a handler object updated
 * after commit (below), so identity stays constant across renders. `ready`/`sent`/`sentTheme`
 * live on the handler object, not in render scope.
 */
interface FrameHandlers {
  readonly ready: { current: boolean };
  readonly sent: { current: FramePayload | null };
  readonly sentTheme: { current: Colors | null };
  readonly lastNavigate: { current: number };
  /** Last accepted READY; a reload storm faster than NAVIGATE_GAP_MS must not re-post the payload. */
  readonly lastReady: { current: number };
  readonly payloadRef: { current: FramePayload | null };
  readonly swarmRef: { current: Swarm };
  readonly callbacks: { current: { onAction: NarratorPageProps["onAction"]; onFeedback?: NarratorPageProps["onFeedback"]; onFail: NarratorPageProps["onFail"] } };
  /** Frame generation: bumped on every READY invalidation and page change. A `send`/`sendTheme`
   *  that started under generation N must not mark its post sent if a reentrant READY
   *  (reloaded frame) bumped the generation mid-post: the post went to the dead frame,
   *  and the reloaded frame still needs it. */
  readonly epoch: { current: number };
  readonly send: (p: FramePayload | null) => void;
  /** True while `send`'s DATA_UPDATE post is in flight: a READY now must not re-post
   *  synchronously (READY -> send -> DATA_UPDATE -> READY recursion); `send` defers
   *  one retry until its outermost post settles. */
  readonly posting: { current: boolean };
  /** A READY was deferred by `posting`; cleared by `send` when it replays the re-post. */
  readonly deferringReady: { current: boolean };
  /** The deferred replay's own post is in flight: a READY echoing on it must not
   *  re-arm a further replay (that loop never unwinds). */
  readonly replaying: { current: boolean };
}

/** First line clamped to 160 UTF-16 units without splitting a surrogate pair; loop (as in
 *  clipLine) because a lone high right before the straddled pair survives a one-strip.
 *  Cut at the first newline instead of splitting: split materialised every line of a
 *  long script error to keep only the first 160 units.
 *  Hoisted to module scope: it captures nothing, so the per-instance closure
 *  `createFrameHandlers` built on every mount allocated a function for a pure
 *  string walk called only on ERROR/script-error posts. */
const firstLine160 = (s: string): string => {
    // Cap first, then cut at the newline inside the kept window: a newline past
    // unit 160 cannot change the kept prefix, so a long first line is never
    // materialised whole just to keep 160 units. Same output as slicing the
    // first line then capping (pinned in tests/narrator.test.ts).
    const head = s.slice(0, 160);
    const nl = head.indexOf("\n");
    let end = nl < 0 ? head.length : nl;
    while (end > 0) {
      const c = head.charCodeAt(end - 1);
      if (c < 0xd800 || c > 0xdbff) break;
      end--;
    }
    return end === head.length ? head : head.slice(0, end);
};

function createFrameHandlers(h: FrameHandlers): {
  onMessage: (m: unknown) => void;
  onError: (e: { type: string; message: string }) => void;
} {
  return {
    onMessage: (m) => {
      if (!isRecord(m)) return;
      if (m.type === "READY") {
        const now = monoNow();
        if (now === null) return; // no counter: decides nothing, refuse rather than re-post on a substituted clock
        // A repeat READY inside the gap is a
        // reload storm: the stamp must not advance (every further READY in the window is
        // likewise throttled), but the reloaded frame has already lost its data — only the
        // shim's embedded snapshot remains — so clearing `sent` alone would leave it on
        // that stale snapshot until the next poll lands a fresh commit. Re-post here too,
        // like the accepted branch below; the untouched stamp is the throttle. `ready`
        // stays true: DATA_UPDATEs may still flow to the reloaded frame meanwhile.
        // The first READY after a page change (ready=false, stamp reset by that effect)
        // always passes.
        if (h.ready.current && now - h.lastReady.current < NAVIGATE_GAP_MS) {
          h.sent.current = null;
          h.sentTheme.current = null;
          h.epoch.current = nextEpoch(h.epoch.current);
          // Mid-post READY (a frame echoing READY on every DATA_UPDATE): re-posting
          // synchronously recurses READY -> send -> DATA_UPDATE -> READY to a stack
          // overflow. Defer the re-post to the outermost send's settle; the epoch
          // bump above already keeps that post from marking its stale value sent.
          // The replay's own echo re-arms nothing (`replaying`), so the storm
          // costs one replay per READY, never an unbounded recursion.
          if (h.posting.current) {
            if (!h.replaying.current) h.deferringReady.current = true;
            return;
          }
          h.send(h.payloadRef.current);
          return;
        }
        h.lastReady.current = now;
        const fresh = !h.ready.current;
        h.ready.current = true;
        if (!fresh) {
          h.sent.current = null;
          h.sentTheme.current = null;
          h.epoch.current = nextEpoch(h.epoch.current);
        }
        // Same mid-post deferral as the throttled branch: the first READY of a
        // reloading frame can land inside an outer post to the dead frame.
        if (h.posting.current) {
          if (!h.replaying.current) h.deferringReady.current = true;
        } else h.send(h.payloadRef.current);
      } else if (m.type === "ERROR") {
        h.callbacks.current.onFail(typeof m.message === "string" ? firstLine160(m.message) || "script error" : "script error");
      } else if (m.type === "NAVIGATE" || m.type === "FEEDBACK_INTENT") {
        const now = monoNow();
        if (now === null) return; // no counter: decides nothing, refuse rather than let a storm pass on a substituted clock
        if (now - h.lastNavigate.current < NAVIGATE_GAP_MS) return;
        h.lastNavigate.current = now;
        if (m.type === "NAVIGATE") {
          const action = navigateAction(m.action, h.swarmRef.current);
          if (action) h.callbacks.current.onAction(action);
        } else {
          const id = feedbackTarget(m.target_id, h.swarmRef.current);
          if (id && h.callbacks.current.onFeedback) h.callbacks.current.onFeedback(id);
        }
      }
    },
    onError: (e) => {
      if (e.type === "script" || e.type === "load") h.callbacks.current.onFail(firstLine160(e.message) || e.type);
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

export function narratorPagePropsEqual(prev: NarratorPageProps, next: NarratorPageProps): boolean {
  return prev.colors === next.colors && prev.swarm === next.swarm && Boolean(prev.onFeedback) === Boolean(next.onFeedback);
}

/**
 * The narrator's view.html in Paseo's sandboxed frame. Data updates go in as DATA_UPDATE messages
 * without reloading the page; the page's NAVIGATE requests are re-checked against the swarm.
 */
export const NarratorPage = memo(function NarratorPage({
  colors,
  swarm,
  onAction,
  onFeedback,
  onFail,
}: NarratorPageProps) {
  const ref = useRef<HtmlFrameHandle>(null);
  const ready = useRef(false);
  const epoch = useRef(0);
  // Stamps start at -Infinity ("never"), not 0: performance.now() counts from the
  // time origin, so a 0 stamp throttles the first NAVIGATE/FEEDBACK_INTENT posted
  // within NAVIGATE_GAP_MS of load (now - 0 < gap) though no click preceded it.
  // READY was guarded by `ready` and passed anyway; NAVIGATE has no such guard.
  const lastNavigate = useRef(-Infinity);
  const lastReady = useRef(-Infinity);
  const payload = useMemo(() => framePayload(swarm), [swarm]);
  const payloadRef = useRef(payload);
  const callbacks = useRef({ onAction, onFeedback, onFail });
  const swarmRef = useRef(swarm);
  const colorsRef = useRef(colors);
  const tokensRef = useRef<Record<string, string> | null>(null);
  // Theme tokens are a pure function of `colors`: memoize once per theme so the document
  // build below and every THEME post reuse the same object instead of rebuilding (and
  // re-validating in narratorDocument) a 15-entry record on each page build / theme send.
  const tokens = useMemo(() => tokensOf(colors), [colors]);
  // Refs are synced after commit, not during render: a render discarded before commit must not
  // leave the handlers below (which read these refs) validating against a swarm that never landed.
  // Deps-listed: an unchanged commit pays no object allocation or ref writes (the values it
  // would write are the identities already stored).
  useCommitEffect(() => {
    payloadRef.current = payload;
    callbacks.current = { onAction, onFeedback, onFail };
    swarmRef.current = swarm;
    colorsRef.current = colors;
    tokensRef.current = tokens;
  }, [payload, onAction, onFeedback, onFail, swarm, colors, tokens]);
  const page = swarm.narratorPage ?? "";
  // Built once per view.html: rebuilding on new data or theme would reload the page, so both
  // arrive as messages instead.
  // Boolean(payload): built when a payload first exists for this page, not on every data update.
  const html = useMemo(() => (payload ? narratorDocument(page, payload, tokens) : ""), [page, Boolean(payload)]);
  // Last sent payload/theme by reference: `framePayload` is memoized per swarm and `tokensOf`
  // per colors, so an unchanged value keeps its identity and a reference check dedupes without
  // stringifying the whole payload on every commit (postMessage serializes it anyway).
  const sent = useRef<FramePayload | null>(null);
  const sentTheme = useRef<Colors | null>(null);
  // A post is in flight (postMessage is synchronous, so this only reads true while
  // its call stack is live): a frame message arriving now is reentrant. READY
  // during a post must not re-post synchronously — a frame echoing READY on every
  // DATA_UPDATE recursed READY -> send -> DATA_UPDATE -> READY to a stack overflow.
  // The handler sets `deferringReady` instead, and the outermost post replays one
  // re-posted send when it settles (see armPost). No queue: one retry suffices,
  // because the replay re-reads the live payload/theme refs.
  const posting = useRef(false);
  const deferringReady = useRef(false);
  const replaying = useRef(false);
  // Forward-declared so sendTheme can drain a deferred READY at its own settle (below).
  const sendRef = useRef<(p: FramePayload | null) => void>(() => {});
  const sendTheme = useCallback(
    (c: Colors) => {
      if (!ready.current || c === sentTheme.current) return;
      const handle = ref.current;
      if (!handle) return;
      // Post before marking sent: marking first lost the theme forever when postMessage threw
      // (frame gone) or destroyed the frame mid-call — the retry deduped against a theme the
      // live frame never received. On throw nothing is marked, so the next send retries.
      // Post-then-mark re-checks the frame epoch: a reentrant READY during the post
      // (reloaded frame) bumped `epoch`, so this post went to the dead frame — do not
      // mark it sent (the identity re-check is not enough: an inner send may have
      // re-marked a newer theme during the post, and marking this older one over it
      // would strand the reloaded frame on the stale theme until the next change).
      // An inner newer send with NO epoch bump (a commit racing this post) is the same
      // overwrite in miniature: require the mark still be the value captured before
      // the post, so only the innermost post into an untouched slot marks it.
      const atEpoch = epoch.current;
      const beforeMark = sentTheme.current;
      // Same posting guard as send: a READY echoing on this THEME post must defer
      // to the settle replay, not re-enter send synchronously (the echo storm
      // recursed through THEME exactly as through DATA_UPDATE).
      const outerTheme = !posting.current;
      posting.current = true;
      let postedTheme = true;
      try {
        handle.postMessage({ type: "THEME", tokens: c === colorsRef.current ? (tokensRef.current ?? tokensOf(c)) : tokensOf(c) });
      } catch {
        // Frame gone mid-post: contain it so the caller and the settle drain below
        // still run (a reentrant READY during this post set deferringReady, and
        // propagating would skip its replay and crash the READY handler/commit).
        postedTheme = false;
      } finally {
        posting.current = !outerTheme;
      }
      if (postedTheme && epoch.current === atEpoch && sentTheme.current === beforeMark) sentTheme.current = c;
      // Outermost THEME settle drains a deferred READY exactly as `send` does:
      // a passive theme effect posts THEME with no DATA_UPDATE in flight, so
      // without this drain the reloaded frame (sentTheme invalidated above,
      // its post gone to the dead frame) would strand on its stale snapshot
      // until an unrelated payload commit. The replay runs under `replaying`
      // via send's own drain, so its echo re-arms nothing.
      if (outerTheme && !replaying.current && deferringReady.current) {
        deferringReady.current = false;
        replaying.current = true;
        try {
          sendRef.current(payloadRef.current);
        } finally {
          replaying.current = false;
        }
      }
    },
    [],
  );
  const send = useCallback(
    (p: FramePayload | null) => {
      if (!p || !ready.current) return;
      const outer = !posting.current;
      if (p !== sent.current) {
        const handle = ref.current;
        if (!handle) return;
        // Same post-then-mark rule as sendTheme: a throwing postMessage must not strand the
        // payload marked-sent, and a reentrant READY during the post (reloaded frame,
        // `epoch` bump) must not be overwritten by this outer call's stale mark — the
        // reloaded frame never received it, so the next commit must re-post. An inner
        // newer send without an epoch bump gets the same guard: mark only if the slot
        // still holds the value captured before this post.
        const atEpoch = epoch.current;
        const beforeMark = sent.current;
        // Arm the reentrancy guard around the post: a READY arriving now (a frame
        // echoing READY on every DATA_UPDATE) would otherwise re-enter send and
        // recurse READY -> send -> DATA_UPDATE -> READY to a stack overflow. The
        // handler stays synchronous (it invalidates `sent`/`sentTheme` first);
        // the deferred re-post below replays once the outermost post settles.
        // sendTheme posts carry the same guard: a commit (or READY echo) racing
        // a THEME post now defers its re-post to the settle replay below, where
        // the mark-on-untouched-slot rule keeps the overwrite safe.
        posting.current = true;
        let posted = true;
        try {
          handle.postMessage({ type: "DATA_UPDATE", ...p });
        } catch {
          // Frame gone mid-post: contain it so the caller, sendTheme, and the settle
          // drain below still run. Unmarked, so the next commit/drain retries; a
          // deferred READY from the dying post still replays at the drain.
          posted = false;
        } finally {
          posting.current = !outer;
        }
        if (posted && epoch.current === atEpoch && sent.current === beforeMark) sent.current = p;
      }
      sendTheme(colorsRef.current);
      // Replay a deferred READY re-post once, at the outermost settle: the live
      // frame lost its data in the reload the READY announced, and the post above
      // went to the dead frame (its mark was refused by the epoch check). The
      // replay runs under `replaying`, so a READY echoing on the replay's own
      // post invalidates but re-arms nothing: one replay per READY, never an
      // unbounded synchronous recursion.
      if (outer && deferringReady.current) {
        deferringReady.current = false;
        replaying.current = true;
        try {
          send(payloadRef.current);
        } finally {
          replaying.current = false;
        }
      }
    },
    [sendTheme],
  );
  sendRef.current = send;
  // A new page mounts a fresh frame: the old frame's READY and its sent payloads no longer apply,
  // so resending the previous page's json (or letting its NAVIGATEs through) must not happen.
  // Gated on the page itself: a data-only commit must not clear READY, or DATA_UPDATE would stall.
  const prevPage = useRef(page);
  useCommitEffect(() => {
    if (prevPage.current !== page) {
      prevPage.current = page;
      ready.current = false;
      sent.current = null;
      sentTheme.current = null;
      epoch.current = nextEpoch(epoch.current);
      // Reset both stamps to "never" (-Infinity) with the rest: a 0 would re-arm
      // the origin throttle above on a page change inside the first gap.
      lastNavigate.current = -Infinity;
      lastReady.current = -Infinity;
    }
    send(payload);
  }, [page, payload, send]);
  useEffect(() => sendTheme(colors), [colors, sendTheme]);
  // Hoisted stable handlers: created once, reading live refs, so HtmlFrame props keep identity
  // across renders instead of fresh closures per commit.
  const handlersRef = useRef<ReturnType<typeof createFrameHandlers> | null>(null);
  if (!handlersRef.current) {
    handlersRef.current = createFrameHandlers({
      ready,
      sent,
      sentTheme,
      epoch,
      lastNavigate,
      lastReady,
      payloadRef,
      swarmRef,
      callbacks,
      send,
      posting,
      deferringReady,
      replaying,
    });
  }
  const handlers = handlersRef.current;
  if (!payload || !page) return null;
  return (
    <HtmlFrame
      ref={ref}
      html={html}
      autoHeight={AUTO_HEIGHT}
      testID="narrator-page"
      onMessage={handlers.onMessage}
      onError={handlers.onError}
    />
  );
}, narratorPagePropsEqual);
