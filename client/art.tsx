import { useRpc } from "@getpaseo/plugin/client";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createContext, memo, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { AccessibilityInfo, Animated, Easing, Image, Platform, View } from "react-native";
import { BUBBLE, CHARACTERS, ROW, characterFor } from "../shared/cast";
import { type Member, type Sheet, assetsRpc, bedsRpc } from "../shared/swarm";
import { Avatar, type Colors } from "./bits";

export const TICK_MS = 170;
/** Largest setInterval delay: past a signed 32-bit int it fires every ~1 ms. */
const MAX_TICK_MS = 2_147_483_647;
/** Width of a step in the interpolation range: Animated requires strictly increasing inputs. */
const STEP_EPS = 1e-5;
/** More columns than this is a corrupt sheet (real ones have at most 6) and draws as a still frame. */
const MAX_STEP_COLS = 1024;
/** A laid-out size or offset past this is corrupt (callers pass heights up to about 64) and reads as 0. */
const MAX_LAYOUT_PX = 4096;
const MAX_STRIP_PX = 16384;

/** True while the screen is on top and the app is in the foreground; otherwise sprites hold their frame and their step timer stops. */
export const OnScreen = createContext(true);

/**
 * The column (or row) count every reader of a sheet uses: floored, and 0 when it is not a positive safe
 * integer, so the loop period and the interpolation range cannot disagree.
 */
export function normalizedCols(cols: number): number {
  const floored = Number.isFinite(cols) ? Math.floor(cols) : 0;
  return floored > 0 && floored <= Number.MAX_SAFE_INTEGER ? floored : 0;
}

/** The transform that shows `frame` of the row at `rowOffset`, in whole pixels; corrupt offsets read as 0. */
export function frameTransform(frame: number, frameWidth: number, rowOffset: number): string {
  // Two finite factors can still overflow, so the product is checked.
  const product = Number.isFinite(frame) && Number.isFinite(frameWidth) ? frame * frameWidth : 0;
  const x = Number.isFinite(product) && Math.abs(product) <= MAX_LAYOUT_PX ? Math.round(product) : 0;
  const y = Number.isFinite(rowOffset) && Math.abs(rowOffset) <= MAX_LAYOUT_PX ? Math.round(rowOffset) : 0;
  return `translate3d(${x ? -x : 0}px, ${y ? -y : 0}px, 0)`;
}

/**
 * Stepwise `translateX` over `[0, cols]` for React Native's native Animated driver, so sprite loops run
 * on the UI thread without JS timers or React commits.
 */
export function stepInterpolation(colsIn: number, frameWidthIn: number, phaseIn: number): { inputRange: number[]; outputRange: number[] } {
  const cols = normalizedCols(colsIn);
  if (cols <= 1 || cols > MAX_STEP_COLS) return { inputRange: [0, 1], outputRange: [0, 0] };
  const frameWidth = Number.isFinite(frameWidthIn) && frameWidthIn >= 0 && frameWidthIn <= MAX_LAYOUT_PX ? frameWidthIn : 0;
  const phase = Number.isFinite(phaseIn) ? Math.trunc(phaseIn) : 0;
  const inputRange = new Array<number>(cols * 2);
  const outputRange = new Array<number>(cols * 2);
  let at = 0;
  const offset = ((phase % cols) + cols) % cols;
  let frame = offset;
  for (let i = 0; i < cols; i++) {
    const product = frame * frameWidth;
    const px = product <= MAX_LAYOUT_PX ? Math.round(product) : 0;
    const x = px ? -px : 0;
    inputRange[at] = i;
    outputRange[at] = x;
    at++;
    inputRange[at] = i === cols - 1 ? cols : i + 1 - STEP_EPS;
    outputRange[at] = x;
    at++;
    frame++;
    if (frame >= cols) frame -= cols;
  }
  return { inputRange, outputRange };
}

interface SpriteTarget {
  readonly style: { transform: string; willChange?: string };
  readonly cols: number;
  readonly w: number;
  readonly phase: number;
  readonly rowOffset: number;
}

/**
 * One clock for all visible animated sprites on web. A tick writes each sprite's own DOM transform, with
 * no React render; the interval stops when nothing is registered.
 */
export function createSpriteClock(tickMsIn = TICK_MS) {
  // setInterval runs an out-of-range delay at ~1 ms, so a bad tick falls back to the normal one.
  const flooredTickMs = Number.isFinite(tickMsIn) ? Math.floor(tickMsIn) : TICK_MS;
  const tickMs = flooredTickMs >= 1 && flooredTickMs <= MAX_TICK_MS ? flooredTickMs : TICK_MS;
  // Warned once per clock.
  let warnedPaintThrow = false;
  const notePaintThrow = () => {
    if (warnedPaintThrow) return;
    warnedPaintThrow = true;
    console.error("art: sprite paint refused by a style setter; that sprite holds its last frame until a later paint lands");
  };
  let tick = 0;
  let timer: ReturnType<typeof setInterval> | null = null;
  // Refcounted: two overlapping effects (a StrictMode remount) can register the same style object.
  const targets = new Map<SpriteTarget, { refcount: number; frame: number; cols: number; frames: string[] }>();
  interface SnapshotSlot { target: SpriteTarget; entry: { refcount: number; frame: number; cols: number; frames: string[] } }
  // Reused between ticks. step() works on a snapshot because a style write can add or release a target.
  const snapshot: SnapshotSlot[] = [];

  // cols, phase and the frame strings are fixed at registration; WebAnimatedSprite registers again when they change.
  const normalize = (t: SpriteTarget) => {
    const rawCols = normalizedCols(t.cols);
    const cols = rawCols > MAX_STEP_COLS ? 0 : rawCols;
    const phase = Number.isFinite(t.phase) ? Math.trunc(t.phase) : 0;
    // Reduced separately: tick + phase can pass 2^53 and lose the low bits.
    const start = cols > 0 ? (((tick % cols) + (phase % cols) + cols) % cols) % cols : 0;
    const frames: string[] = [];
    const count = cols > 0 ? cols : 1;
    for (let f = 0; f < count; f++) frames.push(frameTransform(f, t.w, t.rowOffset));
    return { cols, frame: start, frames };
  };
  const paint = (t: SpriteTarget, frame: number) => {
    t.style.transform = frameTransform(frame, t.w, t.rowOffset);
  };

  // A style write that dispatches a nested tick would refill the shared snapshot under this one.
  let stepping = false;
  const step = () => {
    if (stepping) return;
    stepping = true;
    try {
      stepInner();
    } finally {
      stepping = false;
    }
  };
  const stepInner = () => {
    // Wraps before ++ stops changing the number at 2^53.
    tick = tick >= 4_503_599_627_370_496 - 1 ? 0 : tick + 1;
    let slot = 0;
    targets.forEach((s, t) => {
      const live = snapshot[slot];
      if (live) { live.target = t; live.entry = s; }
      else snapshot.push({ target: t, entry: s });
      slot++;
    });
    snapshot.length = slot;
    for (let k = 0; k < slot; k++) {
      const { target: t, entry: s } = snapshot[k]!;
      if (targets.get(t) !== s) continue;
      if (s.cols > 0) {
        s.frame++;
        if (s.frame >= s.cols) s.frame -= s.cols;
      }
      // One throwing setter must not stop the targets after it.
      try {
        t.style.transform = s.frames[s.frame]!;
      } catch {
        notePaintThrow();
        continue;
      }
      // The setter released this target: put the released sprite back on frame 0.
      if (!targets.has(t)) {
        try {
          paint(t, 0);
        } catch {
          notePaintThrow();
          // The node is gone.
        }
      }
    }
  };

  return {
    add(target: SpriteTarget): () => void {
      let entry = targets.get(target);
      if (entry) {
        entry.refcount++;
      } else {
        entry = { refcount: 1, ...normalize(target) };
        targets.set(target, entry);
      }
      // Rollback and release act on this entry only, not on one a nested call registered for the same target.
      const claimed = entry;
      timer ??= setInterval(step, tickMs);
      try {
        target.style.willChange = "transform";
        target.style.transform = claimed.frames[claimed.frame]!;
      } catch (err) {
        if (targets.get(target) === claimed) {
          claimed.refcount--;
          if (claimed.refcount <= 0) targets.delete(target);
        }
        if (targets.size === 0 && timer !== null) {
          clearInterval(timer);
          timer = null;
        }
        throw err;
      }
      let released = false;
      return () => {
        if (released) return;
        released = true;
        if (targets.get(target) !== claimed) return;
        claimed.refcount--;
        if (claimed.refcount > 0) return;
        // Unregistered before the reset write, which can throw or register again.
        targets.delete(target);
        try {
          target.style.willChange = "";
          target.style.transform = frameTransform(0, target.w, target.rowOffset);
        } catch {
          // The node is gone.
        }
        if (targets.size === 0 && timer !== null) {
          clearInterval(timer);
          timer = null;
        }
      };
    },
    size: () => targets.size,
    running: () => timer !== null,
  };
}

const webClock = createSpriteClock(TICK_MS);

// Reduce-motion preference: watched only while an animated sprite is mounted.

interface MediaQueryLike {
  readonly matches: boolean;
  addEventListener?(type: "change", listener: (e: { readonly matches: boolean }) => void): void;
  removeEventListener?(type: "change", listener: (e: { readonly matches: boolean }) => void): void;
}
interface MatchMediaGlobal {
  matchMedia(query: string): MediaQueryLike;
}
function hasMatchMedia(g: object): g is MatchMediaGlobal {
  return "matchMedia" in g && typeof g.matchMedia === "function";
}

let reduceMotion = false;
let warnedReduceMotionRead = false;
/** Shortfalls already warned about; the oldest is dropped at the cap. */
const MAX_WARNED_SHEETS = 128;
const warnedFetchSheetsShort = new Set<string>();
function noteWarnedFetchSheetsShort(key: string): boolean {
  if (warnedFetchSheetsShort.has(key)) return false;
  if (warnedFetchSheetsShort.size >= MAX_WARNED_SHEETS) {
    const drop = warnedFetchSheetsShort.size - MAX_WARNED_SHEETS + 1;
    let n = 0;
    for (const k of warnedFetchSheetsShort) {
      if (n++ >= drop) break;
      warnedFetchSheetsShort.delete(k);
    }
  }
  warnedFetchSheetsShort.add(key);
  return true;
}
const reduceMotionListeners = new Set<() => void>();
let teardownReduceMotion: (() => void) | null = null;
function setReduceMotion(next: boolean) {
  if (reduceMotion === next) return;
  reduceMotion = next;
  // A copy, since a listener can unsubscribe or flip the preference again; one that throws must not stop the rest.
  for (const l of [...reduceMotionListeners]) {
    try {
      l();
    } catch {
      // contained
    }
  }
}

function startReduceMotionWatch(): () => void {
  const cleanups: (() => void)[] = [];
  const g: object = globalThis;
  if (Platform.OS === "web" && hasMatchMedia(g)) {
    const mq = reducedMotionQuery(g);
    reduceMotion = mq.matches;
    if (mq.addEventListener && mq.removeEventListener) {
      const onChange = (e: { readonly matches: boolean }) => setReduceMotion(e.matches);
      mq.addEventListener("change", onChange);
      cleanups.push(() => mq.removeEventListener?.("change", onChange));
    }
  } else {
    let alive = true;
    // The initial read can resolve after a change event; the event is newer.
    let sawEvent = false;
    void AccessibilityInfo.isReduceMotionEnabled()
      .then((enabled) => {
        if (alive && !sawEvent) setReduceMotion(Boolean(enabled));
      })
      .catch(() => {
        if (!warnedReduceMotionRead) {
          warnedReduceMotionRead = true;
          console.error("art: isReduceMotionEnabled refused; keeping the default until a change event arrives");
        }
      });
    const sub = AccessibilityInfo.addEventListener("reduceMotionChanged", (enabled) => {
      sawEvent = true;
      setReduceMotion(Boolean(enabled));
    });
    cleanups.push(() => {
      alive = false;
      sub.remove();
    });
  }
  return () => {
    for (const fn of cleanups) fn();
  };
}

function subscribeReduceMotion(listener: () => void): () => void {
  // Added before the watch starts: the host code it calls can subscribe or unsubscribe, and must see this
  // listener. Only the first subscriber starts a watch.
  const first = reduceMotionListeners.size === 0;
  reduceMotionListeners.add(listener);
  let mine: (() => void) | null = null;
  if (first) {
    try {
      mine = startReduceMotionWatch();
    } catch (err) {
      reduceMotionListeners.delete(listener);
      throw err;
    }
    teardownReduceMotion = mine;
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    reduceMotionListeners.delete(listener);
    if (reduceMotionListeners.size === 0 && teardownReduceMotion !== null && (mine === null || teardownReduceMotion === mine)) {
      const stop = teardownReduceMotion;
      teardownReduceMotion = null;
      stop();
    }
  };
}

let reducedMotionQueryCache: MediaQueryLike | null = null;
function reducedMotionQuery(g: MatchMediaGlobal): MediaQueryLike {
  // Cached: the list stays live.
  reducedMotionQueryCache ??= g.matchMedia("(prefers-reduced-motion: reduce)");
  return reducedMotionQueryCache;
}

function getReduceMotion(): boolean {
  const g: object = globalThis;
  if (reduceMotionListeners.size === 0 && Platform.OS === "web" && hasMatchMedia(g)) {
    return reducedMotionQuery(g).matches;
  }
  return reduceMotion;
}

function useReduceMotion(): boolean {
  return useSyncExternalStore(subscribeReduceMotion, getReduceMotion, () => false);
}

// Web viewport visibility: one shared IntersectionObserver, dropped when no sprite watches.

interface IntersectionEntryLike {
  readonly target: object;
  readonly isIntersecting: boolean;
}
interface IntersectionObserverLike {
  observe(target: object): void;
  unobserve(target: object): void;
  disconnect(): void;
}
interface IntersectionObserverCtor {
  new (callback: (entries: readonly IntersectionEntryLike[]) => void, options?: { threshold?: number }): IntersectionObserverLike;
}
interface WebGlobals {
  IntersectionObserver?: IntersectionObserverCtor;
}
interface StyledElement {
  style?: { transform: string; willChange?: string; contain?: string; imageRendering?: string };
}

function webGlobals(): WebGlobals {
  return globalThis as WebGlobals;
}

/**
 * Scales the sprite with nearest-neighbour on web, where RN's ImageStyle has no imageRendering. Set on the
 * sprite's own box, which every image below inherits: react-native-web paints a background-image div and
 * hides its <img>, so styling that <img> would change nothing.
 */
const pixelatedRef = (node: unknown): void => {
  const style = (node as StyledElement | null)?.style;
  if (style) style.imageRendering = "pixelated";
};

let observer: IntersectionObserverLike | null = null;
// A set per element: two sprites can watch one node while a remount overlaps.
const observed = new Map<object, Set<(visible: boolean) => void>>();

function canObserveViewport(): boolean {
  return Platform.OS === "web" && typeof webGlobals().IntersectionObserver === "function";
}

function observeViewport(target: object, onChange: (visible: boolean) => void): () => void {
  const Ctor = webGlobals().IntersectionObserver;
  if (!Ctor) {
    onChange(true);
    return () => {};
  }
  if (!observer) {
    observer = new Ctor(
      (entries) => {
        for (const e of entries) {
          // A copy: a watcher can unwatch, or trigger a nested notification, while it is called.
          const watchers = observed.get(e.target);
          if (!watchers) continue;
          for (const fn of [...watchers]) fn(e.isIntersecting);
        }
      },
      { threshold: 0 },
    );
  }
  // Wrapped so the same callback can watch twice.
  const watcher = (visible: boolean) => onChange(visible);
  const watchers = observed.get(target) ?? new Set<(visible: boolean) => void>();
  watchers.add(watcher);
  observed.set(target, watchers);
  // Release must act on the observer this call joined, not on a later one.
  const mine = observer;
  try {
    mine.observe(target);
  } catch (err) {
    watchers.delete(watcher);
    if (watchers.size === 0) observed.delete(target);
    throw err;
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const cur = observed.get(target);
    if (!cur) return;
    cur.delete(watcher);
    if (cur.size > 0) return;
    observed.delete(target);
    mine.unobserve(target);
    if (observed.size === 0 && observer === mine) {
      mine.disconnect();
      observer = null;
    }
  };
}

/** Small sheets every screen may draw before its data names a character. */
const ALWAYS_SHEETS = ["bubbles", "campfire"] as const;

/** The sheets the named members draw as under `coordinator`, each once; stops when every class is found. */
export function characterSheets(names: readonly string[], coordinator: string): string[] {
  const seen = new Set<string>();
  const seenNames = new Set<string>();
  const out: string[] = [];
  const saturated = CHARACTERS.length + 1;
  for (const n of names) {
    if (out.length >= saturated) break;
    if (seenNames.has(n)) continue;
    seenNames.add(n);
    const c = characterFor(n, coordinator);
    if (!seen.has(c)) {
      seen.add(c);
      out.push(c);
    }
  }
  return out;
}

/**
 * The named sprite sheets plus the always sheets, as far as they have arrived. Sheets share the daemon
 * socket with the swarm data, so callers pass `after` = their data has arrived: text shows first.
 * Cached for good, since sheets never change. Backdrops come from `useBeds`.
 */
export function useArt(after: boolean, sheets: readonly string[] = []): Readonly<Record<string, Sheet>> | undefined {
  const assets = useRpc(assetsRpc);
  const client = useQueryClient();
  const { wanted, wantedKey } = useMemo(() => {
    const wanted = [...new Set([...ALWAYS_SHEETS, ...sheets])].sort();
    return { wanted, wantedKey: wanted.join("\0") };
  }, [sheets.join("\0")]);
  // Cached per sheet, so screens share sheets and only the missing ones are fetched, in one RPC.
  const { missing, missingKey } = useMemo(() => {
    const missing = wanted.filter((name) => client.getQueryData<Sheet>(["swarm.sheet", name]) === undefined);
    return { missing, missingKey: missing.join("\0") };
  }, [client, wantedKey]);
  useQuery({
    queryKey: ["swarm.sheets", missingKey],
    queryFn: () => fetchSheets(client, assets, missing),
    staleTime: Infinity,
    gcTime: Infinity,
    enabled: after && missing.length > 0,
  });
  const cached = wanted.map((name) => client.getQueryData<Sheet>(["swarm.sheet", name]));
  // A string, since a dependency list must keep its length. Sheets never change once loaded.
  const loaded = wanted.filter((_, i) => cached[i]).join("\0");
  // Keeps its identity until a sheet lands. A class that is still loading draws its letter avatar without
  // taking the loaded sprites off the screen.
  return useMemo(() => {
    if (!after) return undefined;
    const out: Record<string, Sheet> = {};
    wanted.forEach((name, i) => {
      const sheet = cached[i];
      if (sheet) out[name] = sheet;
    });
    return Object.keys(out).length ? out : undefined;
  }, [after, wantedKey, loaded]);
}

/** `idx` within a sheet of `count` columns or rows; 0 when it is not finite. */
function clampedIndex(idx: number, count: number): number {
  const last = count > 0 ? count - 1 : 0;
  return Number.isFinite(idx) ? Math.min(last, Math.max(0, Math.trunc(idx))) : 0;
}

/** `a * b` as a pixel size: 0 when negative, not finite, or past the cap. */
function stripSize(a: number, b: number): number {
  const product = Number.isFinite(a) && Number.isFinite(b) ? a * b : 0;
  // + 0 turns -0 into 0.
  return Number.isFinite(product) && product >= 0 && product <= MAX_STRIP_PX ? product + 0 : 0;
}

/** Sheets being fetched, per query client and sheet name, so overlapping calls share one request. */
const prefetchInflight = new WeakMap<object, Map<string, Promise<void>>>();

type SheetClient = ReturnType<typeof useQueryClient>;
type SheetAssets = (input: { sheets?: string[] }) => Promise<{ images: Record<string, Sheet> }>;

/**
 * Fetches `names` into the per-sheet cache and returns the sheets that landed, joining a fetch already in
 * flight for the same name. A failure rejects and registers nothing, so the next caller retries.
 */
export async function fetchSheets(client: SheetClient, assets: SheetAssets, names: readonly string[]): Promise<Record<string, Sheet>> {
  const wanted = [...new Set(names)].sort();
  const missing = wanted.filter((name) => client.getQueryData<Sheet>(["swarm.sheet", name]) === undefined);
  if (missing.length === 0) return {};
  let inflight = prefetchInflight.get(client);
  if (!inflight) {
    inflight = new Map<string, Promise<void>>();
    prefetchInflight.set(client, inflight);
    // An entry written with setQueryData has no observer: under the client's default gcTime it is dropped
    // after minutes, and useArt's finished query would never fetch it again.
    client.setQueryDefaults(["swarm.sheet"], { gcTime: Infinity });
  }
  const joins: Promise<void>[] = [];
  const joined: string[] = [];
  const toFetch: string[] = [];
  for (const name of missing) {
    // Read again: a sheet can land, or a nested call register it, during the reads above.
    if (client.getQueryData<Sheet>(["swarm.sheet", name]) !== undefined) continue;
    const pending = inflight.get(name);
    if (pending) {
      joins.push(pending);
      joined.push(name);
    } else toFetch.push(name);
  }
  let images: Record<string, Sheet> = {};
  if (toFetch.length > 0) {
    // assets() runs a microtask later, once the names below are registered: it may re-enter here.
    const fetched = Promise.resolve()
      .then(() => assets({ sheets: toFetch }))
      .then(({ images: got }) => {
        images = got;
        for (const name in got) client.setQueryData(["swarm.sheet", name], got[name]!);
      });
    for (const name of toFetch) inflight.set(name, fetched);
    const registered = inflight;
    const clear = () => {
      for (const name of toFetch) if (registered.get(name) === fetched) registered.delete(name);
    };
    void fetched.then(clear, clear);
    joins.push(fetched);
  }
  await Promise.all(joins);
  for (const name of joined) {
    const sheet = client.getQueryData<Sheet>(["swarm.sheet", name]);
    if (sheet !== undefined) images[name] = sheet;
  }
  // The server drops names it does not know. Those members keep letter avatars; warned once per set.
  const short = missing.filter((name) => client.getQueryData<Sheet>(["swarm.sheet", name]) === undefined);
  if (short.length > 0) {
    const key = short.join("\0");
    if (noteWarnedFetchSheetsShort(key)) {
      console.error(`fetchSheets: ${short.length} sheet(s) not returned for ${short.join(", ")}; those members keep letter avatars`);
    }
  }
  return images;
}

/** Warms the sheet cache on row hover, so opening a swarm does not wait for data and then for art. */
export async function prefetchArt(client: SheetClient, assets: SheetAssets, sheets: readonly string[]): Promise<void> {
  await fetchSheets(client, assets, [...ALWAYS_SHEETS, ...sheets]);
}

/** One named sheet, fetched when the view that draws it mounts. Shares `useArt`'s cache. */
export function useSheet(name: string, after: boolean): Sheet | undefined {
  const assets = useRpc(assetsRpc);
  const client = useQueryClient();
  return useQuery({
    queryKey: ["swarm.sheet", name],
    queryFn: async () => {
      await fetchSheets(client, assets, [name]);
      return client.getQueryData<Sheet>(["swarm.sheet", name]);
    },
    staleTime: Infinity,
    gcTime: Infinity,
    enabled: after,
  }).data;
}

/**
 * The camp and inn backdrops, fetched only where they draw (Graph's Hive view, the empty list). Each is
 * about 57 KB of base64, so callers name the one they need.
 */
export function useBeds(after: boolean, beds: readonly string[] = []): Readonly<Record<string, Sheet>> | undefined {
  const rpc = useRpc(bedsRpc);
  const { wanted, wantedKey } = useMemo(() => {
    const wanted = [...new Set(beds)].sort();
    return { wanted, wantedKey: wanted.join("\0") };
  }, [beds.join("\0")]);
  return useQuery({
    queryKey: ["swarm.beds", wantedKey],
    queryFn: () => rpc(wanted.length ? { beds: wanted } : {}),
    staleTime: Infinity,
    gcTime: Infinity,
    enabled: after,
  }).data?.images;
}

interface AnimatedSpriteProps {
  readonly sheet: Sheet;
  readonly row: number;
  readonly height: number;
  readonly w: number;
  readonly phase: number;
  readonly label?: string | undefined;
}

const useWebLayoutEffect = Platform.OS === "web" ? useLayoutEffect : useEffect;

const WebAnimatedSprite = memo(function WebAnimatedSprite({ sheet, row, height, w, phase, label }: AnimatedSpriteProps) {
  const onScreen = useContext(OnScreen);
  const reducedMotion = useReduceMotion();
  const outerRef = useRef<View>(null);
  const stripRef = useRef<View>(null);
  const [inView, setInView] = useState(() => !canObserveViewport());
  const watch = onScreen && !reducedMotion;
  const cols = normalizedCols(sheet.cols);
  const rows = normalizedCols(sheet.rows);
  const rowOffset = stripSize(clampedIndex(row, rows), height);

  // Keeps style recalculation and paint inside the sprite's box.
  useWebLayoutEffect(() => {
    const style = (outerRef.current as unknown as StyledElement | null)?.style;
    if (style) style.contain = "strict";
    pixelatedRef(outerRef.current);
  }, []);

  useEffect(() => {
    if (!watch || !canObserveViewport()) return;
    const el = outerRef.current as unknown as object | null;
    if (!el) return;
    return observeViewport(el, setInView);
  }, [watch]);

  const animating = cols > 1 && onScreen && inView && !reducedMotion;

  useWebLayoutEffect(() => {
    const style = (stripRef.current as unknown as StyledElement | null)?.style;
    if (!style) return;
    if (!animating) {
      style.willChange = "";
      style.transform = frameTransform(0, w, rowOffset);
      return;
    }
    return webClock.add({ style, cols, w, phase, rowOffset });
  }, [animating, sheet.cols, w, phase, rowOffset]);

  const sheetW = stripSize(w, cols);
  const sheetH = stripSize(height, rows);
  return (
    <View
      ref={outerRef}
      accessible={label !== undefined}
      accessibilityRole={label !== undefined ? "image" : undefined}
      accessibilityLabel={label}
      style={{ width: w, height, overflow: "hidden" }}
    >
      <View ref={stripRef} style={{ position: "absolute", width: sheetW, height: sheetH }}>
        <Image source={{ uri: sheet.uri }} fadeDuration={0} style={{ width: sheetW, height: sheetH }} />
      </View>
    </View>
  );
});

const NativeAnimatedSprite = memo(function NativeAnimatedSprite({ sheet, row, height, w, phase, label }: AnimatedSpriteProps) {
  const onScreen = useContext(OnScreen);
  const reducedMotion = useReduceMotion();
  const cols = normalizedCols(sheet.cols);
  const rows = normalizedCols(sheet.rows);
  const animating = cols > 1 && onScreen && !reducedMotion;
  // Lazy: `useRef(new Animated.Value(0))` would build one on every render.
  const progressRef = useRef<Animated.Value | null>(null);
  const progress = (progressRef.current ??= new Animated.Value(0));
  const translateX = useMemo(() => progress.interpolate(stepInterpolation(cols, w, phase)), [progress, cols, w, phase]);

  useEffect(() => {
    if (!animating) {
      progress.setValue(0);
      return;
    }
    progress.setValue(0);
    // Ends where stepInterpolation's range ends.
    const driveCols = cols > 1 && cols <= MAX_STEP_COLS ? cols : 1;
    const loop = Animated.loop(
      Animated.timing(progress, {
        toValue: driveCols,
        duration: Number.isFinite(driveCols * TICK_MS) ? driveCols * TICK_MS : TICK_MS,
        easing: Easing.linear,
        useNativeDriver: true,
      }),
    );
    loop.start();
    return () => {
      loop.stop();
      progress.setValue(0);
    };
  }, [animating, cols, progress]);

  const rowOffset = stripSize(clampedIndex(row, rows), height);
  const sheetW = stripSize(w, cols);
  const sheetH = stripSize(height, rows);
  return (
    <View
      accessible={label !== undefined}
      accessibilityRole={label !== undefined ? "image" : undefined}
      accessibilityLabel={label}
      style={{ width: w, height, overflow: "hidden" }}
    >
      <Animated.View style={{ position: "absolute", width: sheetW, height: sheetH, transform: animating ? [{ translateX }] : undefined }}>
        <Image
          source={{ uri: sheet.uri }}
          fadeDuration={0}
          style={{
            width: sheetW,
            height: sheetH,
            transform: rowOffset ? [{ translateY: -rowOffset }] : undefined,
          }}
        />
      </Animated.View>
    </View>
  );
});

/**
 * One frame of a sheet. `col` pins a frame; otherwise the row loops without React commits (a DOM transform
 * on web, the native Animated driver on phones), paused off-screen, in the background and under reduce motion.
 */
export const Sprite = memo(function Sprite({
  sheet,
  row = 0,
  col,
  height,
  phase = 0,
  label,
}: {
  sheet: Sheet;
  row?: number;
  col?: number | undefined;
  height: number;
  phase?: number;
  label?: string | undefined;
}) {
  // Every size below derives from height, so a corrupt one becomes 0 here.
  const saneHeight = Number.isFinite(height) && height > 0 && height <= MAX_LAYOUT_PX ? height : 0;
  // Width is frameW * height / frameH rounded half up, computed exactly: float division misrounds halves and can overflow.
  const fw = Number.isFinite(sheet.frameW) && sheet.frameW > 0 ? sheet.frameW : 0;
  const fh = Number.isFinite(sheet.frameH) && sheet.frameH > 0 ? sheet.frameH : 0;
  let w = 0;
  if (fw > 0 && fh > 0 && saneHeight > 0) {
    if (Number.isInteger(fw) && Number.isInteger(fh) && Number.isInteger(saneHeight)) {
      // Exact below 2^53.
      const prod = fw * saneHeight;
      if (prod < 9007199254740992) {
        const rem = prod % fh;
        const floored = (prod - rem) / fh;
        w = floored < MAX_LAYOUT_PX && rem * 2 >= fh ? floored + 1 : floored <= MAX_LAYOUT_PX && rem * 2 < fh ? floored : 0;
      } else {
        const n = BigInt(fw) * BigInt(saneHeight);
        const d = BigInt(fh);
        let q = n / d;
        if ((n % d) * 2n >= d) q += 1n;
        w = q <= BigInt(MAX_LAYOUT_PX) ? Number(q) : 0;
      }
    } else {
      // Each finite double is mantissa * 2^exp, so the quotient is exact in BigInt.
      const parts = (x: number): [bigint, number] => {
        let e = 0;
        let v = x;
        while (!Number.isInteger(v)) {
          v *= 2;
          e--;
        }
        return [BigInt(v), e];
      };
      const [a, ae] = parts(fw);
      const [b, be] = parts(fh);
      const [c, ce] = parts(saneHeight);
      let n = a * c;
      let d = b;
      const e = ae + ce - be;
      if (e >= 0) n <<= BigInt(e);
      else d <<= BigInt(-e);
      let q = n / d;
      if ((n % d) * 2n >= d) q += 1n;
      w = q <= BigInt(MAX_LAYOUT_PX) ? Number(q) : 0;
    }
  }
  const cols = normalizedCols(sheet.cols);
  if (col === undefined && cols > 1) {
    return Platform.OS === "web" ? (
      <WebAnimatedSprite sheet={sheet} row={row} height={saneHeight} w={w} phase={phase} label={label} />
    ) : (
      <NativeAnimatedSprite sheet={sheet} row={row} height={saneHeight} w={w} phase={phase} label={label} />
    );
  }
  const frame = clampedIndex(Number.isFinite(col) ? (col as number) : 0, cols);
  const rows = normalizedCols(sheet.rows);
  const clampedRowValue = clampedIndex(row, rows);
  const stripW = stripSize(w, cols);
  const stripH = stripSize(saneHeight, rows);
  const frameOffset = stripSize(frame, w);
  const rowOffset = stripSize(clampedRowValue, saneHeight);
  return (
    <View
      ref={pixelatedRef}
      accessible={label !== undefined}
      accessibilityRole={label !== undefined ? "image" : undefined}
      accessibilityLabel={label}
      style={{ width: w, height: saneHeight, overflow: "hidden" }}
    >
      <Image
        source={{ uri: sheet.uri }}
        fadeDuration={0}
        style={{
          // transform, not left/top: a frame change is then a composite, not a layout.
          position: "absolute",
          width: stripW,
          height: stripH,
          // Never -0.
          transform: [{ translateX: frameOffset ? -frameOffset : 0 }, { translateY: rowOffset ? -rowOffset : 0 }],
        }}
      />
    </View>
  );
});

/** Start frame per member name, so a party does not step in unison. */
const phaseCache = new Map<string, number>();
function phaseOf(name: string): number {
  const hit = phaseCache.get(name);
  if (hit !== undefined) return hit;
  let h = 0;
  // Hashes code points: a surrogate pair counts once.
  const len = name.length;
  for (let i = 0; i < len; i++) {
    let cp = name.charCodeAt(i);
    if (cp >= 0xd800 && cp < 0xdc00 && i + 1 < len) {
      const next = name.charCodeAt(i + 1);
      if (next >= 0xdc00 && next < 0xe000) {
        cp = 0x10000 + (cp - 0xd800) * 0x400 + (next - 0xdc00);
        i++;
      }
    }
    h = (h * 31 + cp) >>> 0;
  }
  const phase = h % 4;
  // Drops the oldest name at the cap.
  if (phaseCache.size >= 512) {
    const drop = phaseCache.size - 511;
    let n = 0;
    for (const key of phaseCache.keys()) {
      if (n++ >= drop) break;
      phaseCache.delete(key);
    }
  }
  phaseCache.set(name, phase);
  return phase;
}

type CharacterState = Member["state"] | "done";

/** A member's character, animated by state, with a status bubble; the letter avatar until art loads. */
export const Character = memo(function Character({
  art,
  colors,
  name,
  coordinator,
  state,
  needsYou = false,
  alert = false,
  height,
  dim = false,
  listed = false,
}: {
  art: Readonly<Record<string, Sheet>> | undefined;
  colors: Colors;
  name: string;
  coordinator: string;
  state: CharacterState | null;
  needsYou?: boolean | undefined;
  /** An error, quota or stuck alert: the fail bubble. */
  alert?: boolean;
  height: number;
  dim?: boolean;
  /** A row in a list of posts: no typing bubble, and one still frame, so a long board does not animate every avatar. */
  listed?: boolean;
}) {
  const sheet = art?.[characterFor(name, coordinator)];
  if (!sheet) return <Avatar colors={colors} name={name} size={height} dim={dim} />;
  const row = state === "working" ? ROW.working : state === "killed" || state === "done" ? ROW.done : ROW.idle;
  const bubbles = art?.bubbles;
  const bubble = needsYou ? BUBBLE.alert : alert ? BUBBLE.fail : !listed && state === "working" ? BUBBLE.typing : undefined;
  const saneBubbleH = Number.isFinite(height) && height > 0 && height <= MAX_LAYOUT_PX ? height : 0;
  // At least 14 px, but no bubble over a sprite that collapsed to 0.
  const bubbleH = saneBubbleH > 0 ? Math.max(14, Math.round(saneBubbleH * 0.42)) : 0;
  // 0.45 and 0.35 of the bubble, without the float error of multiplying by them.
  const bubbleRight = bubbleH * 45 / 100;
  const bubbleTop = bubbleH * 35 / 100;
  return (
    <View style={{ opacity: dim ? 0.55 : 1 }}>
      {/* A listed sprite is pinned to frame 0, so it needs no phase. */}
      <Sprite sheet={sheet} row={row} col={listed ? 0 : undefined} height={saneBubbleH} phase={listed ? 0 : phaseOf(name)} />
      {bubbles && bubble !== undefined && (
        <View pointerEvents="none" style={{ position: "absolute", right: -bubbleRight, top: -bubbleTop }}>
          <Sprite sheet={bubbles} col={bubble} height={bubbleH} />
        </View>
      )}
    </View>
  );
});
