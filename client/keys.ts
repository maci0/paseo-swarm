import { useEffect, useLayoutEffect, useRef } from "react";
import { Platform } from "react-native";

interface KeyEvent {
  readonly key: string;
  readonly target: unknown;
  readonly altKey: boolean;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  preventDefault(): void;
}
interface KeyTarget {
  addEventListener(type: "keydown", listener: (e: KeyEvent) => void): void;
  removeEventListener(type: "keydown", listener: (e: KeyEvent) => void): void;
}

function isKeyTarget(g: object): g is KeyTarget {
  return "addEventListener" in g && typeof g.addEventListener === "function" && "removeEventListener" in g;
}

/** Typing in a field must not drive the replay. */
function typing(target: unknown): boolean {
  if (typeof target !== "object" || target === null) return false;
  if ("isContentEditable" in target && target.isContentEditable === true) return true;
  // String fast path: real tagNames are strings, so String() on them is identity;
  // non-strings (undefined/null/number in tests and foreign targets) still coerce
  // through the same String() call, so verdicts are unchanged (String(undefined)
  // is "undefined": first char U, not I/T/S, reads as not-a-field, as before).
  const rawTag = "tagName" in target ? target.tagName : "";
  const tag = typeof rawTag === "string" ? rawTag : String(rawTag);
  // Char-code dispatch: this runs per keydown. First letters differ (I/T/S), so one
  // char picks the single literal comparison; other tags skip all three. No speed
  // figure is claimed for it (none was recorded beside an interleaved base); what is
  // pinned is exact equivalence with the literal comparisons on every lane
  // (tests/overview.test.ts useKeys test).
  // Empty tag: charCodeAt(0) is NaN, which fails every === below and reads as
  // "not a text field"; make the empty case explicit instead of depending on
  // NaN comparison semantics.
  const tagLen = tag.length;
  if (tagLen === 0) return false;
  const firstUnit = tag.charCodeAt(0);
  if (firstUnit === 73) return tag === "INPUT"; // I
  if (firstUnit === 84) return tag === "TEXTAREA"; // T
  if (firstUnit === 83) return tag === "SELECT"; // S
  return false;
}

/**
 * Web only: calls `onKey` for unmodified keydowns outside text fields while `enabled`; a handler
 * returning true claims the key (default prevented). Native has no hardware keyboard events here, so it is a no-op.
 */
export function useKeys(onKey: (key: string) => boolean, enabled = true): void {
  // One box for handler + enabled so both publish in the same layout write: the passive
  // effect below only adds/removes the listener at commit, so gating on `enabled` there
  // alone left a window (render + layout done, passive cleanup not yet run) where a
  // keydown still fired the handler after `enabled` flipped false.
  const latest = useRef<{ onKey: (key: string) => boolean; enabled: boolean }>({ onKey, enabled });
  // Publish in a layout effect, never during render: a render React discards (or suspends and
  // retries) must not change which callback a keydown already in flight will invoke.
  // Fields are written in place on the one box: the listener reads the box at
  // keydown time, and the two writes run together with no interleave point, so
  // a keydown sees the old pair or the new pair, never half of each — the same
  // pair-in-one-layout-write guarantee a fresh box gave, without allocating a
  // box per publication (the inline handler changes identity per render).
  useLayoutEffect(() => {
    latest.current.onKey = onKey;
    latest.current.enabled = enabled;
    // Unmount flips the box off in the same synchronous layout commit
    // that removes this component: the passive effect's listener
    // removal lags behind it (deferred commit), so without this cleanup
    // a keydown landing between unmount and passive flush still fires
    // the dead handler. Layout cleanups run synchronously on unmount,
    // closing the window the listener reads.
    return () => {
      latest.current.enabled = false;
    };
  }, [onKey, enabled]);
  useEffect(() => {
    if (!enabled) return;
    const g: object = globalThis;
    if (Platform.OS !== "web" || !isKeyTarget(g)) return;
    const target: KeyTarget = g;
    const listener = (e: KeyEvent) => {
      const cur = latest.current;
      if (!cur.enabled || e.altKey || e.ctrlKey || e.metaKey || typing(e.target)) return;
      if (cur.onKey(e.key)) e.preventDefault();
    };
    target.addEventListener("keydown", listener);
    return () => target.removeEventListener("keydown", listener);
  }, [enabled]);
}

interface MediaQueries {
  matchMedia(query: string): { readonly matches: boolean };
}
function hasMediaQueries(g: object): g is MediaQueries {
  return "matchMedia" in g && typeof g.matchMedia === "function";
}

let pointerFine: { readonly matches: boolean } | null = null;

// Frame-constant: Platform.OS never changes at runtime, so the web check is
// resolved once at module load instead of per render (keysLikely runs per graph render).
const IS_WEB = Platform.OS === "web";

/** Web with a mouse or trackpad, where a keyboard is likely; phone browsers get no key hints. */
export function keysLikely(): boolean {
  if (!IS_WEB) return false;
  // Cache the MediaQueryList once; its `matches` stays live, so re-renders skip re-parsing the query.
  if (pointerFine !== null) return pointerFine.matches;
  const g: object = globalThis;
  // Publish the false sentinel before probing: matchMedia is caller code,
  // and a reentrant keysLikely must read it instead of re-probing.
  pointerFine = { matches: false };
  if (!hasMediaQueries(g)) {
    // No counter to read: a missing matchMedia reads exactly like a coarse
    // pointer (false) but decides nothing about a keyboard. Name it once
    // (cached like the throw lane) instead of silently hiding key hints.
    console.error("keys: matchMedia unavailable; keysLikely reads false (decides nothing; key hints hidden)");
    return false;
  }
  try {
    pointerFine = g.matchMedia("(pointer: fine)");
  } catch (e) {
    // Cache the failure too: a throwing matchMedia in a broken webview must
    // not be re-entered (and re-thrown) on every render. Frame-constant like
    // IS_WEB — the capability does not come back mid-session. Say so once,
    // beside the cache: a silent false reads as "no keyboard likely" while
    // the real verdict (pointer capability unknown) decides nothing.
    console.error(`keys: matchMedia threw (${(e as { message?: unknown })?.message ?? "unknown"}); keysLikely reads false (decides nothing; key hints hidden)`);
    pointerFine = { matches: false };
  }
  return pointerFine.matches;
}
