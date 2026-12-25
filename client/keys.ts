import { useEffect, useLayoutEffect, useRef } from "react";
import { Platform } from "react-native";

interface KeyEvent {
  readonly key: string;
  readonly target: unknown;
  readonly altKey: boolean;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly repeat: boolean;
  readonly defaultPrevented: boolean;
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
  const tag = "tagName" in target ? String(target.tagName) : "";
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

/** Space on a focused button presses it; the replay must not act on the same key. */
function pressesButton(e: KeyEvent): boolean {
  if (e.key !== " " || typeof e.target !== "object" || e.target === null) return false;
  if ("tagName" in e.target && e.target.tagName === "BUTTON") return true;
  return "getAttribute" in e.target && typeof e.target.getAttribute === "function" && e.target.getAttribute("role") === "button";
}

/**
 * Web only: calls `onKey` for unmodified keydowns outside text fields while `enabled`; a handler
 * returning true claims the key (default prevented). A held Space calls it once. Native has no hardware keyboard
 * events here, so it is a no-op.
 */
export function useKeys(onKey: (key: string) => boolean, enabled = true): void {
  // Handler and enabled flag together, so a keydown never sees one without the other.
  const latest = useRef<{ onKey: (key: string) => boolean; enabled: boolean }>({ onKey, enabled });
  // In a layout effect, not during render: a discarded render must not change what a keydown calls.
  useLayoutEffect(() => {
    latest.current.onKey = onKey;
    latest.current.enabled = enabled;
    // Layout cleanup runs before the passive cleanup that removes the listener; no key may reach a dead handler between.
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
      // Claimed already: the Space that opened the Graph tab reaches a listener the tab has just added.
      if (!cur.enabled || e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || typing(e.target) || pressesButton(e)) return;
      // Repeats are claimed without a call: they would flip play and pause, and unclaimed they scroll the page.
      if ((e.key === " " && e.repeat) || cur.onKey(e.key)) e.preventDefault();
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

const IS_WEB = Platform.OS === "web";

/** Web with a mouse or trackpad, where a keyboard is likely; phone browsers get no key hints. */
export function keysLikely(): boolean {
  if (!IS_WEB) return false;
  // Cached: the list stays live.
  if (pointerFine !== null) return pointerFine.matches;
  const g: object = globalThis;
  pointerFine = { matches: false };
  if (!hasMediaQueries(g)) {
    console.error("keys: matchMedia unavailable; keysLikely reads false (key hints hidden)");
    return false;
  }
  try {
    pointerFine = g.matchMedia("(pointer: fine)");
  } catch (e) {
    // Cached as false, so a throwing matchMedia is not called again on every render.
    console.error(`keys: matchMedia threw (${(e as { message?: unknown })?.message ?? "unknown"}); keysLikely reads false (key hints hidden)`);
    pointerFine = { matches: false };
  }
  return pointerFine.matches;
}
