import { useRpc } from "@getpaseo/plugin/client";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createContext, memo, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { AccessibilityInfo, Animated, Easing, Image, Platform, View } from "react-native";
import { BUBBLE, CHARACTERS, ROW, characterFor } from "../shared/cast";
import { type Member, type Sheet, assetsRpc, bedsRpc } from "../shared/swarm";
import { Avatar, type Colors } from "./bits";

export const TICK_MS = 170;
/** Largest delay setInterval accepts before it overflows a signed 32-bit int and fires every ~1 ms. */
const MAX_TICK_MS = 2_147_483_647;
/** Narrow step transition for React Native Animated.interpolate (strictly increasing inputRange). */
const STEP_EPS = 1e-5;
/** Above this a sheet's cols is corrupt (real sheets have at most 6): stepInterpolation loops per col and allocates two range entries per col, so an unbounded cols freezes the render path. */
const MAX_STEP_COLS = 1024;
/**
 * Cap for a laid-out pixel size/offset: beyond it the value is corrupt, not a bigger
 * sprite (no caller passes more than ~64 high; a 4-col strip is ~256 wide). Finite-but-absurd
 * sizes (1e308 from a hand-built sheet/height) pass a mere isFinite check and poison layout
 * with a 1e308-pt box or a "1e+308px" transform downstream.
 */
const MAX_LAYOUT_PX = 4096;
const MAX_STRIP_PX = 16384;

/** True while the screen is on top and the app is in the foreground; otherwise sprites hold their frame and their step timer stops. */
export const OnScreen = createContext(true);

/**
 * Whole column count a sheet actually animates: floor, with non-finite/negative nonsense at 0.
 * The one normalisation every cols reader (web clock, native loop, still-frame guards) shares,
 * so the loop period can never disagree with the interpolation range it drives.
 * Counts past the safe-integer range floor to a value whose `+1`/products no longer represent
 * the count (`2**53 + 1 === 2**53`, `phase % cols` loses the low bits a frame index needs),
 * so they read as 0 (still) rather than an unrepresentable loop length.
 */
export function normalizedCols(cols: number): number {
  const floored = Number.isFinite(cols) ? Math.floor(cols) : 0;
  return floored > 0 && floored <= Number.MAX_SAFE_INTEGER ? floored : 0;
}

/** Pure decision for whether a sprite should run its frame animation. */
export function shouldAnimateSprite(opts: {
  readonly col: number | undefined;
  readonly cols: number;
  readonly onScreen: boolean;
  readonly inView: boolean;
  readonly reducedMotion: boolean;
}): boolean {
  return opts.col === undefined && normalizedCols(opts.cols) > 1 && opts.onScreen && opts.inView && !opts.reducedMotion;
}

/**
 * GPU-friendly transform placing the sprite sheet at `(frame, rowOffset)`.
 * Non-finite inputs fall back to 0 and fractional pixel offsets round to whole
 * pixels, so a bad sheet dimension can never serialize NaN/Infinity into a transform.
 */
export function frameTransform(frame: number, frameWidth: number, rowOffset: number): string {
  // Check the product, not just the factors: 1e308 * 10 is finite-valued input with an
  // Infinity product, which would serialize as "-Infinitypx".
  const product = Number.isFinite(frame) && Number.isFinite(frameWidth) ? frame * frameWidth : 0;
  // Cap the rounded offset too: frame 2 * w 1e15 is finite, but serializes as
  // "-2000000000000000px" (and 1e308 as "1e+308px"), a corrupt-sheet offset no
  // layout can use. Offsets past the layout cap read as still frame 0.
  const x = Number.isFinite(product) && Math.abs(product) <= MAX_LAYOUT_PX ? Math.round(product) : 0;
  const y = Number.isFinite(rowOffset) && Math.abs(rowOffset) <= MAX_LAYOUT_PX ? Math.round(rowOffset) : 0;
  return `translate3d(${x ? -x : 0}px, ${y ? -y : 0}px, 0)`;
}

/**
 * Stepwise `translateX` interpolation over `[0, cols]` for React Native's native Animated driver,
 * so native sprite loops run on the UI thread without JS timers or React commits.
 */
export function stepInterpolation(colsIn: number, frameWidthIn: number, phaseIn: number): { inputRange: number[]; outputRange: number[] } {
  // A sheet's cols is a column count: floor it and default nonsense to a still frame,
  // so inputRange stays integral and strictly increasing (Animated requires both).
  const cols = normalizedCols(colsIn);
  if (cols <= 1 || cols > MAX_STEP_COLS) return { inputRange: [0, 1], outputRange: [0, 0] };
  const frameWidth = Number.isFinite(frameWidthIn) && frameWidthIn >= 0 && frameWidthIn <= MAX_LAYOUT_PX ? frameWidthIn : 0;
  const phase = Number.isFinite(phaseIn) ? Math.trunc(phaseIn) : 0;
  // Pre-sized to the exact 2*cols entries the loop below fills (every index
  // written once, in order): indexed writes replace four push() growth checks
  // per frame; the arrays handed to Animated.interpolate are identical.
  const inputRange = new Array<number>(cols * 2);
  const outputRange = new Array<number>(cols * 2);
  let at = 0;
  const offset = ((phase % cols) + cols) % cols;
  // Stepped frame index: starts at offset and wraps once, so (i + offset) % cols is
  // computed with one add-and-maybe-subtract per step instead of a modulo per frame.
  let frame = offset;
  for (let i = 0; i < cols; i++) {
    // Same product guard as frameTransform: a finite frame * frameWidth can still overflow,
    // and a capped frameWidth * MAX_STEP_COLS frames can still pass the layout cap.
    const product = frame * frameWidth;
    const px = Number.isFinite(product) && Math.abs(product) <= MAX_LAYOUT_PX ? Math.round(product) : 0;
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
 * One shared clock for all visible animated sprites on web. Ticks mutate only each sprite's own
 * DOM transform (zero React renders or commits) and clear the interval as soon as nothing is visible.
 */
export function createSpriteClock(tickMsIn = TICK_MS) {
  // setInterval clamps a NaN/negative delay to 1 ms, and a delay past the signed 32-bit
  // range overflows to 1 ms too: a corrupt tickMs (1e308, 2^31, sub-millisecond 0.5 after
  // the timer's own truncation) would spin painting every millisecond instead of falling
  // back to the normal tick. Fractional delays floor, matching that truncation.
  const flooredTickMs = Number.isFinite(tickMsIn) ? Math.floor(tickMsIn) : TICK_MS;
  const tickMs = flooredTickMs >= 1 && flooredTickMs <= MAX_TICK_MS ? flooredTickMs : TICK_MS;
  // A style setter that throws on every tick froze its sprite at the last
  // painted frame with no line naming it: the tick read as delivered work
  // for a sprite that never moved. Name it once per clock (the warned-once
  // shape reduce-motion/key lanes use) so the freeze decides nothing
  // silently; isolation and frame advance below are unchanged.
  let warnedPaintThrow = false;
  const notePaintThrow = () => {
    if (warnedPaintThrow) return;
    warnedPaintThrow = true;
    console.error("art: sprite paint refused by a style setter; that sprite holds its last frame (paint decides nothing) until a later paint lands");
  };
  let tick = 0;
  let timer: ReturnType<typeof setInterval> | null = null;
  // Refcount per target: the same style object may be registered by two overlapping effects
  // (StrictMode remount, two sprites sharing a node); one cleanup must not kill the other.
  const targets = new Map<SpriteTarget, { refcount: number; frame: number; cols: number; frames: string[] }>();
  // Flat snapshot slots reused per tick: step() must snapshot because add/release can
  // reenter mid-tick, but spreading [...entries()] allocated fresh arrays every tick.
  interface SnapshotSlot { target: SpriteTarget; entry: { refcount: number; frame: number; cols: number; frames: string[] } }
  // Reused buffer: same snapshot values at tick start, same identity re-check; length
  // reset each tick before filling, filled slots beyond length never read.
  const snapshot: SnapshotSlot[] = [];

  // Snapshot cols/phase once at registration and step the frame (+1 mod cols) per tick,
  // instead of re-flooring, re-truncating and twice-modding every target on every 170 ms
  // tick. Callers pass a fresh target object per effect (WebAnimatedSprite), so a field
  // change re-registers rather than mutating under the clock. The painted string is
  // bit-identical by construction (frames[] holds frameTransform verbatim); the sequence
  // is pinned against the scalar (tick+phase)%cols reference (tests/art.test.ts clock pin).
  const normalize = (t: SpriteTarget) => {
    // Floor cols/phase and skip non-finite ones: `x % 0` is NaN, which would paint
    // "translate3d(NaNpx, ...)". Past MAX_STEP_COLS the sheet is corrupt (real sheets
    // have at most 6): precomputing a frame string per column would freeze this
    // registration for cols-sized work, so cap at the same ceiling stepInterpolation
    // uses and treat the sheet as a still frame (cols 0 keeps the single frame-0 string).
    const rawCols = normalizedCols(t.cols);
    const cols = rawCols > MAX_STEP_COLS ? 0 : rawCols;
    const phase = Number.isFinite(t.phase) ? Math.trunc(t.phase) : 0;
    // Reduce tick and phase mod cols separately, then add the residues: tick + phase
    // rounds once their sum passes 2^53 and drops the phase's low bits, so a huge phase
    // must be reduced on its own first.
    const start = cols > 0 ? (((tick % cols) + (phase % cols) + cols) % cols) % cols : 0;
    // Precompute every frame's string once at registration: w/rowOffset are fixed for the
    // target's life, so each tick's paint is the same frameTransform string instead of
    // re-running its finite guards, rounds and template per tick per sprite. Identical
    // strings (frameTransform verbatim, indexed by frame). A frame paints from frames
    // only when 0 <= frame < cols; the cols<=0 entry holds the single frame-0 string.
    const frames: string[] = [];
    const count = cols > 0 ? cols : 1;
    for (let f = 0; f < count; f++) frames.push(frameTransform(f, t.w, t.rowOffset));
    return { cols, frame: start, frames };
  };
  const paint = (t: SpriteTarget, frame: number) => {
    t.style.transform = frameTransform(frame, t.w, t.rowOffset);
  };

  // Reentrancy guard: the reused `snapshot` buffer is filled and consumed over
  // one step() call. A style setter that synchronously re-dispatches the tick
  // (a layout flush / nested timer dispatch from inside a paint — the same
  // nested-dispatch shape the observer/reduce-motion comments guard) would
  // refill the shared buffer under the outer loop: the outer pass then reads
  // the nested pass's slots, double-advancing some sprites and skipping
  // others. Dropping a nested step is safe: the nested tick's frames are
  // painted by the outer pass at the outer tick count, and the interval
  // fires again next tick. JS intervals cannot reenter themselves, so this
  // only fires under a synchronous nested dispatch.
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
    // Wrap at 2^52 instead of growing past 2^53, where ++ is a no-op (2^53+1 rounds back
    // to 2^53) and tick % cols in normalize() would freeze every later sprite's start
    // frame; live entries step their own frame, so only registrations read this counter.
    tick = tick >= 4_503_599_627_370_496 - 1 ? 0 : tick + 1;
    // Snapshot entries: a style setter that mounts/unmounts a sprite mid-tick calls add/release
    // reentrantly. Iterating the live map would visit a target registered during this tick and
    // paint it a second time (its add() paint already used the new tick), and would skip a
    // target deleted and re-added at the map's end. The snapshot plus identity re-check paints
    // each entry live at tick start exactly once (a deleted-and-re-added target is a new entry
    // whose add() paint already used the new tick, so it must not advance again). Each snapshot
    // frame then advances +1 mod cols, instead of recomputing tick + phase mod cols per tick.
    // Reuse slots past the previous tick's high-water mark instead of allocating a fresh
    // {target,entry} wrapper per sprite per tick: the buffer already survived, only its
    // elements did not. Slots at/after targets.size are stale and never read below.
    // Map.forEach fill instead of the entries iterator: the iterator allocates a
    // [key, value] pair per target per tick (~6/s per sprite), where forEach hands
    // both values directly. Same slot reuse, same snapshot order, same identity
    // re-check below; `slot` still counts the live size at tick start. A forEach
    // visit added mid-tick (a style setter registering) is filled past the start
    // count and never read (its add() paint already used the new tick), exactly as
    // the iterator form's tail visit was cut by the length reset below.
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
      // Isolate a throwing style setter: one target's dead node must not skip
      // every later target this tick (and every tick after, in snapshot order),
      // nor escape the interval callback as an unhandled error. Its frame
      // already advanced, so its next successful paint lands on the frame the
      // scalar sequence expects for that tick count.
      try {
        t.style.transform = s.frames[s.frame]!;
      } catch {
        notePaintThrow();
        continue;
      }
      // A style setter releasing this target mid-paint ran the release reset
      // (frame 0, via frameTransform on the target's current w/rowOffset) during paint();
      // this tick's paint already overwrote it, so repaint the released frame instead
      // of leaving the dead target at this tick's frame — but only while the target is
      // still unregistered. A release+re-add in the same setter registered a fresh
      // entry whose add() paint already used the new tick; repainting frame 0 over it
      // would clobber the live sprite (and its next tick advances from the wrong
      // frame, since `s.frame` on the new entry was correctly left at the tick frame).
      // Ceiling: frames[] fixes w/rowOffset at registration; a mid-life mutation of
      // them is not repainted per tick (registration is the fix point;
      // WebAnimatedSprite re-registers on any such change).
      if (!targets.has(t)) {
        try {
          paint(t, 0);
        } catch {
          notePaintThrow();
          // Dead target's reset paint threw too: nothing live reads it again.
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
      // The entry this call claimed, by identity. A style setter that reenters
      // (release+re-add, or releasing a prior handle) may delete or replace it
      // before a paint here throws; rollback and the release handle must act
      // only on this identity, never on a newer entry for the same target.
      const claimed = entry;
      // Start (or keep) the interval before any style write, and roll this
      // call's claim back if a style setter throws: registering first and
      // painting second otherwise left a zombie entry with no release handle.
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
        // Identity-bound: a reentrant release+re-add replaced the entry, and
        // a stale handle must not decrement the live entry's refcount.
        if (targets.get(target) !== claimed) return;
        claimed.refcount--;
        if (claimed.refcount > 0) return;
        // Delete and stop the timer before the reset paint: a throwing reset
        // setter (and any reentrant add that re-populates the map during it)
        // must not strand a cleared-but-never-cleared interval or lose the
        // new registration to this release's bookkeeping. The interval check
        // runs after the paint so a reentrant re-add keeps it running.
        targets.delete(target);
        try {
          target.style.willChange = "";
          target.style.transform = frameTransform(0, target.w, target.rowOffset);
        } catch {
          // Reset paint on a dead node threw: registration is already gone,
          // so only the timer bookkeeping below still matters.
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

// Reduce-motion preference: lazy singleton with zero listeners when no animated sprites are mounted.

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
/**
 * Shortfall keys already warned about, capped like phaseCache below: a daemon
 * refusing ever-new sheet-name sets (corrupt roster) minted one key per fetch
 * forever, growing this module Set without bound for the app's life. Evict
 * oldest (insertion order) past the cap; an evicted shortfall simply re-warns.
 */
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
  // Snapshot + isolate: a listener unsubscribing reentrantly (React cleanup) must not corrupt
  // the live-set iteration, and one throwing (e.g. a render that throws) must not skip the
  // remaining listeners or escape into the OS event / promise callback that drove this.
  // A fresh per-call copy, not a shared reused buffer: a listener reentrantly flipping
  // the preference (nested setReduceMotion) would refill a shared buffer over this
  // pass's tail, so the outer pass would call the nested neighbour with the nested
  // value instead of its own. Flips are rare (an OS setting change), unlike sprite ticks.
  for (const l of [...reduceMotionListeners]) {
    try {
      l();
    } catch {
      // listener failure is contained; remaining listeners still notified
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
    // A change event newer than the initial read must win: the initial
    // promise can resolve after `reduceMotionChanged` already delivered the
    // current value, and applying the stale snapshot would flip sprites back
    // to animating (or freeze them) until the next OS change. Track which
    // source spoke last; the initial read only lands if no event has yet.
    let sawEvent = false;
    void AccessibilityInfo.isReduceMotionEnabled()
      .then((enabled) => {
        if (alive && !sawEvent) setReduceMotion(Boolean(enabled));
      })
      .catch(() => {
        // A refused initial read decides nothing: sprites keep the
        // not-reduced-motion default until an event lands, so say so once
        // instead of passing silently as motion-allowed. The event path
        // below still governs later changes; this catch only names the
        // fallback it fell back to.
        if (!warnedReduceMotionRead) {
          warnedReduceMotionRead = true;
          console.error("art: isReduceMotionEnabled refused — reduce-motion initial read decides nothing; keeping the default until a change event arrives");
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
  // Add first, then start the watch: startReduceMotionWatch runs host code
  // (matchMedia / AccessibilityInfo registration) that may reentrantly
  // subscribe (a nested useReduceMotion mount joins this watch instead of
  // starting a second) or unsubscribe. Starting before the add let a
  // reentrant last-unsubscribe run with teardownReduceMotion still null (the
  // watch never stopped: a leaked OS listener), after which the outer
  // subscribe overwrote the slot and orphaned every nested watch's teardown.
  // With the listener already in the set, no release during the start can
  // see size 0. Only the first subscriber starts and owns the watch; a
  // nested subscribe during that start sees size > 1 and joins it.
  const first = reduceMotionListeners.size === 0;
  reduceMotionListeners.add(listener);
  let mine: (() => void) | null = null;
  if (first) {
    try {
      mine = startReduceMotionWatch();
    } catch (err) {
      // No watch started: unregister, or later subscribes join a dead watch.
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
  // Cache the MediaQueryList once; its `matches` stays live, so repeat reads skip re-parsing the query.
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

// Web viewport visibility: one shared IntersectionObserver, torn down when no animated sprites watch.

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
 * Pixel art must scale with nearest-neighbour, not the browser's bilinear filter:
 * cheaper to paint (no smoothing kernel over the whole strip on every transform
 * repaint) and keeps frames crisp at render sizes. RN ImageStyle has no
 * imageRendering, so set it on the underlying web img, the same direct-DOM path
 * as contain/willChange. No-op off web / when the node is not yet mounted.
 */
function setPixelatedOnImg(root: unknown): void {
  const node = root as { style?: { imageRendering?: string }; querySelector?: (sel: string) => { style?: { imageRendering?: string } } | null } | null;
  if (!node) return;
  const img = node.querySelector?.("img");
  const style = img?.style ?? node.style;
  if (style && style.imageRendering !== "pixelated") style.imageRendering = "pixelated";
}

/** Stable ref callback for pinned sprites: an inline ref is a new function per render, so React calls the old one with null and the new one with the node on every commit (a DOM query per board row per re-render). One identity mounts once. */
const pixelatedRef = (node: unknown): void => setPixelatedOnImg(node);

let observer: IntersectionObserverLike | null = null;
// Every watcher per element: >1 sprite may watch the same node (remount overlap); one cleanup
// must not delete another watcher's callback or disconnect the observer under it.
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
          // Snapshot: a watcher may unwatch (setState -> cleanup) during notification.
          // A fresh per-entry copy, not a shared reused buffer: a watcher whose callback
          // synchronously re-enters this observer callback (setState flush dispatching a
          // nested entry) would refill a shared buffer over this entry's tail, calling
          // the nested entry's watcher with this entry's visibility instead of its own.
          const watchers = observed.get(e.target);
          if (!watchers) continue;
          for (const fn of [...watchers]) fn(e.isIntersecting);
        }
      },
      { threshold: 0 },
    );
  }
  // Per-registration wrapper: the same stable callback (React setState) may watch twice.
  const watcher = (visible: boolean) => onChange(visible);
  const watchers = observed.get(target) ?? new Set<(visible: boolean) => void>();
  watchers.add(watcher);
  observed.set(target, watchers);
  // The observer this registration joined, by identity. observe() is caller
  // code (a nested dispatch / remount may release the last watcher inside it,
  // disconnecting and nulling the global, then create a fresh observer for a
  // reentrant watch): this registration's release must unobserve/disconnect
  // only its own observer, never the successor's — the global-form release
  // disconnected the live observer under its watchers and nulled it, leaking
  // their registrations into a dead observer that never fires again.
  const mine = observer;
  try {
    mine.observe(target);
  } catch (err) {
    // Never went live and no release handle returns: unregister here.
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

/** Cheap sheets every screen may draw before its data names any character: status bubbles and the campfire. */
const ALWAYS_SHEETS = ["bubbles", "campfire"] as const;

/**
 * Sheet names the named members draw as under `coordinator`, de-duplicated.
 * Same walk as graph.tsx's sheet-name helpers: repeated names skip the
 * `characterFor` lookup (pure in the name), and once every class is collected
 * the walk stops — no later name can add a class.
 */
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
 * Only the sprite sheets named in `sheets` (plus bubbles and the campfire), not all of them
 * (`ART` holds about 206 KB of data URIs in all; the camp and inn backdrops, about 116 KB,
 * travel separately on `swarm.beds`). Sheets share the daemon socket with the swarm data,
 * so callers pass `after` = their data has arrived: text shows first and characters fill in
 * behind it. Cached forever: sheets never change. The two scene backdrops stay out of this
 * payload (see `useBeds`).
 */
/**
 * Memo key for a sheets list: the list identity recurs across renders (callers memoize
 * their sheet lists), so one join per identity replaces a fresh join per render. Keyed
 * by identity, contents included — a mutated list under the same identity is the caller's
 * own stale key, same as the useMemo dep it feeds.
 */
const wantedKeyCache = new WeakMap<readonly string[], string>();
function wantedKeyOf(sheets: readonly string[]): string {
  let key = wantedKeyCache.get(sheets);
  if (key === undefined) {
    key = sheets.join("\0");
    wantedKeyCache.set(sheets, key);
  }
  return key;
}

export function useArt(after: boolean, sheets: readonly string[] = []): Readonly<Record<string, Sheet>> | undefined {
  const assets = useRpc(assetsRpc);
  const client = useQueryClient();
  // Hoist the join: deps below re-run per render (and wanted's memo key reads it again),
  // so one join per render replaces three identical joins over the same list.
  const sheetsKey = wantedKeyOf(sheets);
  // The wanted array and its join key are built in the same memo, so a render that
  // reuses `wanted` also reuses `wantedKey` instead of re-joining the same list.
  const { wanted, wantedKey } = useMemo(() => {
    const wanted = [...new Set([...ALWAYS_SHEETS, ...sheets])].sort();
    return { wanted, wantedKey: wanted.join("\0") };
  }, [sheetsKey]);
  // One query per sheet, not per sheet-set: keying by the whole set resent every shared
  // sheet (bubbles+campfire alone 4,472 chars, plus any class both screens draw) on each
  // new screen. Sheets never change, so a cached sheet is served from memory and only the
  // missing ones go on the wire, batched in a single RPC.
  const { missing, missingKey } = useMemo(() => {
    const missing = wanted.filter((name) => client.getQueryData<Sheet>(["swarm.sheet", name]) === undefined);
    // NUL separator, as wantedKey: a "," key collides (["a","b"] vs ["a,b"]) and would
    // serve a stale successful query instead of fetching the missing sheets.
    return { missing, missingKey: missing.join("\0") };
  }, [client, wantedKey]);
  useQuery({
    queryKey: ["swarm.sheets", missingKey],
    queryFn: () => fetchSheets(client, assets, missing),
    staleTime: Infinity,
    gcTime: Infinity,
    enabled: after && missing.length > 0,
  });
  // Assemble from the per-sheet cache so a sheet fetched for the list is reused in the swarm,
  // and return a stable record (same identity until the set or a sheet changes) for memo props.
  const ready = missing.length === 0;
  // Read each wanted sheet once per render and reuse for both assembly and dep tracking:
  // the dep spread previously re-read every sheet, then the memo body re-read them again.
  // Indexed loop, not map(): no per-render closure; same reads, same order.
  const wantedSheets: (Sheet | undefined)[] = new Array(wanted.length);
  for (let i = 0; i < wanted.length; i++) wantedSheets[i] = client.getQueryData<Sheet>(["swarm.sheet", wanted[i]!]);
  return useMemo(() => {
    if (!after) return undefined;
    const out: Record<string, Sheet> = {};
    for (let i = 0; i < wanted.length; i++) {
      const sheet = wantedSheets[i]!;
      if (sheet === undefined) return ready ? out : undefined;
      out[wanted[i]!] = sheet;
    }
    return out;
    // Re-run when any wanted sheet lands in the cache (setQueryData bumps that entry's data).
  }, [client, after, ready, wantedKey, ...wantedSheets]);
}

/** Clamp an index to [0, count-1] with non-finite inputs at 0: an unclamped pinned col/row (e.g. -1 or 99 on a 4-col sheet) shifts the strip outside the sheet. */
function clampedIndex(idx: number, count: number): number {
  // Normalize the count the same way normalizedCols does (floor, 0..MAX_SAFE_INTEGER):
  // every caller already passes a normalized result, where this is the identity, but a
  // hand-passed fractional count (2.5) would otherwise clamp to the fractional index 1.5
  // (a half-frame strip offset), and an unnormalized Infinity / past-safe-integer count
  // would pass idx through unbounded instead of collapsing to the still frame 0. The
  // idx clamp is then always between two whole safe integers, so the result is integral.
  const floored = Number.isFinite(count) ? Math.floor(count) : 0;
  const last = floored > 0 && floored <= Number.MAX_SAFE_INTEGER ? floored - 1 : 0;
  return Number.isFinite(idx) ? Math.min(last, Math.max(0, Math.trunc(idx))) : 0;
}

/**
 * Row/column clamped to an already-normalized count. Every caller passes a
 * normalizedCols result, where re-normalizing is the identity, so the clamp
 * reads the count as handed instead of re-deriving it per render.
 */
const clampedRow = (row: number, rows: number): number => clampedIndex(row, rows);
/** Column clamped like clampedRow. */
const clampedCol = (col: number, cols: number): number => clampedIndex(col, cols);

/** Finite strip size: w*cols / height*rows of two finite values can still overflow to Infinity, which poisons layout styles. */
function stripSize(a: number, b: number): number {
  const product = Number.isFinite(a) && Number.isFinite(b) ? a * b : 0;
  // `+ 0` folds a -0 product (`-0 * 5`, `0 * -5`) to +0, so no style/transform ever
  // carries -0 (JSON.stringify(-0) is "0", so a stored -0 would round-trip differently).
  return Number.isFinite(product) && product >= 0 && product <= MAX_STRIP_PX ? product + 0 : 0;
}

/**
 * Sheets a prefetchArt call is already fetching, shared across calls: the missing-check
 * and the setQueryData straddle an await, so concurrent hovers each saw the sheet missing
 * and refetched it on the wire. A later call
 * joins the in-flight promise for sheets already being fetched instead of asking again;
 * only sheets nobody is fetching go on the wire. Keyed by sheet name because two calls may
 * want overlapping sets fetched under different `assets` closures (latest render's RPC).
 */
const prefetchInflight = new WeakMap<object, Map<string, Promise<void>>>();

type SheetClient = ReturnType<typeof useQueryClient>;
type SheetAssets = (input: { sheets?: string[] }) => Promise<{ images: Record<string, Sheet> }>;

/**
 * Fetch `names` into the per-sheet cache, joining any fetch already in flight
 * for the same name instead of re-sending it (each character sheet is
 * 8–14 KB of base64). Shared by useArt's query, hover prefetch, and useSheet, so the
 * three paths cannot put the same sheet on the wire twice. Register before
 * invoking `assets`: its synchronous prefix may re-enter here. A failure
 * propagates and registers nothing, so the next caller retries.
 */
export async function fetchSheets(client: SheetClient, assets: SheetAssets, names: readonly string[]): Promise<Record<string, Sheet>> {
  const wanted = [...new Set(names)].sort();
  const missing = wanted.filter((name) => client.getQueryData<Sheet>(["swarm.sheet", name]) === undefined);
  if (missing.length === 0) return {};
  let inflight = prefetchInflight.get(client);
  if (!inflight) {
    inflight = new Map<string, Promise<void>>();
    prefetchInflight.set(client, inflight);
  }
  const joins: Promise<void>[] = [];
  const joined: string[] = [];
  for (const name of missing) {
    const pending = inflight!.get(name);
    if (pending) {
      joins.push(pending);
      joined.push(name);
    }
  }
  // Re-read membership now, not the `missing` snapshot: getQueryData above is
  // caller code, and a sheet that landed during it (a reentrant setQueryData,
  // or a fetch a nested call settled synchronously into the cache) is no
  // longer missing — fetching it again duplicates the wire call the join
  // exists to prevent.
  // Join (don't just exclude) a name a nested fetch registered during the
  // re-reads: excluding without joining returned before it landed.
  const toFetch = missing.filter((name) => {
    if (inflight!.has(name)) { joins.push(inflight!.get(name)!); joined.push(name); return false; }
    if (client.getQueryData<Sheet>(["swarm.sheet", name]) !== undefined) return false;
    if (inflight!.has(name)) { joins.push(inflight!.get(name)!); joined.push(name); return false; }
    return true;
  });
  let images: Record<string, Sheet> = {};
  if (toFetch.length > 0) {
    let settle!: (value: { images: Record<string, Sheet> }) => void;
    let fail!: (err: unknown) => void;
    const fetched = new Promise<{ images: Record<string, Sheet> }>((resolve, reject) => {
      settle = resolve;
      fail = reject;
    }).then(({ images: got }) => {
      images = got;
      for (const name in got) client.setQueryData(["swarm.sheet", name], got[name]!);
    });
    for (const name of toFetch) inflight!.set(name, fetched);
    void (async () => {
      try {
        settle(await assets({ sheets: toFetch }));
      } catch (err) {
        fail(err);
      }
    })();
    const clear = () => {
      for (const name of toFetch) if (inflight!.get(name) === fetched) inflight!.delete(name);
    };
    void fetched.then(clear, clear);
    joins.push(fetched);
  }
  await Promise.all(joins);
  // A caller that only joined another caller's fetch (`images` stays {}) took
  // part in the work but returned nothing for it: report the sheets the join
  // landed in the cache, so fewer results than cases cannot pass silently
  // (only names this caller asked for; unasked joins stay out).
  for (const name of joined) {
    const sheet = client.getQueryData<Sheet>(["swarm.sheet", name]);
    if (sheet !== undefined) images[name] = sheet;
  }
  // Fewer results than cases must not pass silently, but must not refuse
  // either: the server drops unknown sheet names (`pickSheets`), and
  // useArt's probe treats an absent wanted sheet as "not ready" (Avatar
  // fallback), re-asking on a later render — throwing here would reject a
  // hover prefetch that only warms the cache. Name the shortfall once per
  // key: this verdict decides nothing until a later fetch lands the sheet,
  // and a fetch that keeps coming up short stays visible instead of reading
  // as a clean partial success.
  const short = missing.filter((name) => client.getQueryData<Sheet>(["swarm.sheet", name]) === undefined);
  if (short.length > 0) {
    const key = short.join("\0");
    if (noteWarnedFetchSheetsShort(key)) {
      console.error(`fetchSheets: ${short.length} sheet(s) not returned for ${short.join(", ")} — fewer results than cases (decides nothing; serving Avatar fallbacks until a later fetch lands them)`);
    }
  }
  return images;
}

/** Warms the per-sheet cache for `sheets` (plus the always sheets) on row hover, so opening a swarm does not wait for data-then-art in series. */
export async function prefetchArt(client: SheetClient, assets: SheetAssets, sheets: readonly string[]): Promise<void> {
  await fetchSheets(client, assets, [...ALWAYS_SHEETS, ...sheets]);
}

/** One named sheet (a backdrop a view draws only sometimes), fetched when that view mounts. Shares `useArt`'s per-sheet cache. */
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
 * The camp/inn backdrops, fetched only where they draw: the Graph tab's Hive background
 * (`beds=["camp"]`) and the empty list's inn (`beds=["inn"]`). Each backdrop is ~57-60 KB of
 * base64, so naming the one drawn keeps the other off the wire. Until it arrives the spot
 * stays plain; the text and sprites above it already loaded with `useArt`.
 */
export function useBeds(after: boolean, beds: readonly string[] = []): Readonly<Record<string, Sheet>> | undefined {
  const rpc = useRpc(bedsRpc);
  const { wanted, wantedKey } = useMemo(() => {
    const wanted = [...new Set(beds)].sort();
    // NUL separator, as wantedKeyOf: a "," key collides (["camp","inn"] vs ["camp,inn"])
    // and would serve the wrong backdrops record from the query cache.
    return { wanted, wantedKey: wanted.join("\0") };
  }, [wantedKeyOf(beds)]);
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
  // Normalize once per render: shouldAnimateSprite and the strip sizing below each
  // re-derived the same floored counts from sheet.cols/rows.
  const cols = normalizedCols(sheet.cols);
  const rows = normalizedCols(sheet.rows);
  // stripSize, not a bare product: clamped row 3 * height 1e308 overflows to Infinity.
  const rowOffset = stripSize(clampedRow(row, rows), height);

  // Scope style recalc and paint strictly to the sprite's fixed box.
  useWebLayoutEffect(() => {
    const style = (outerRef.current as unknown as StyledElement | null)?.style;
    if (style) style.contain = "strict";
    setPixelatedOnImg(outerRef.current);
  }, []);

  useEffect(() => {
    if (!watch || !canObserveViewport()) return;
    const el = outerRef.current as unknown as object | null;
    if (!el) return;
    return observeViewport(el, setInView);
  }, [watch]);

  // Inlined decision on the already-floored cols (col is undefined on this lane):
  // normalizedCols is the identity on a normalizedCols output, so this is
  // shouldAnimateSprite verbatim without re-flooring per sprite per render.
  const animating = cols > 1 && onScreen && inView && !reducedMotion;

  useWebLayoutEffect(() => {
    const style = (stripRef.current as unknown as StyledElement | null)?.style;
    if (!style) return;
    if (!animating) {
      style.willChange = "";
      style.transform = frameTransform(0, w, rowOffset);
      return;
    }
    // Pass the render's floored `cols`, not raw sheet.cols: normalize() floors it
    // again identically, so the precomputed frames are unchanged.
    return webClock.add({ style, cols, w, phase, rowOffset });
  }, [animating, sheet.cols, w, phase, rowOffset]);

  // Floored counts, not the raw fields: a fractional cols (2.5) sized the strip for
  // 2.5 frames while the clock animates the floored 2, and a negative cols gave a
  // negative layout width.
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
  // Normalize once per render (see WebAnimatedSprite): the animating test, the loop
  // domain and the strip sizing all read the same floored counts.
  const cols = normalizedCols(sheet.cols);
  const rows = normalizedCols(sheet.rows);
  // Inlined decision on the already-floored cols (col undefined, inView true on
  // this lane): normalizedCols is the identity here, so verbatim.
  const animating = cols > 1 && onScreen && !reducedMotion;
  // One whole cols for the whole loop: stepInterpolation floors sheet.cols, so the raw
  // value as toValue/duration disagreed with its own range — a fractional 2.5 ran to 2.5
  // over 425 ms while only frames 0..2 exist (extrapolation past the last step, faster
  // than the web clock's floored 2-frame, 340 ms loop for the same sheet).
  // Lazy: useRef(new Animated.Value) constructs (and discards) a fresh value on
  // every render; React keeps only the first. One per sprite lifetime instead.
  const progressRef = useRef<Animated.Value | null>(null);
  const progress = (progressRef.current ??= new Animated.Value(0));
  const translateX = useMemo(() => progress.interpolate(stepInterpolation(cols, w, phase)), [progress, cols, w, phase]);

  useEffect(() => {
    if (!animating) {
      progress.setValue(0);
      return;
    }
    progress.setValue(0);
    // Drive the same floored/capped domain stepInterpolation builds (its inputRange ends
    // at the floored cols, or 1 for a still frame): a raw fractional cols (2.5) timed to
    // 2.5 against a [0,2] range held the last frame 20% too long, and a huge cols handed
    // the driver an effectively unbounded toValue. The product check stays: a finite
    // cols * TICK_MS can still overflow to Infinity. Reuses the render's `cols` (already
    // a dep below) instead of re-normalizing the same field per effect run.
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

  // stripSize, not a bare product: row 3 * height 1e308 overflowed to Infinity, serializing as translateY:-Infinity.
  const rowOffset = stripSize(clampedRow(row, rows), height);
  // Floored counts, as in WebAnimatedSprite: raw cols sized the native strip differently.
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
 * One frame of a sheet. `col` pins a frame; otherwise the row loops without React commits
 * (direct DOM transform inside a contained box on web, native Animated driver on phones),
 * paused off-screen, in hidden tabs and when reduce motion is enabled.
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
  // frameH is positive per the sheet schema, but guard the division anyway: a
  // zero/non-finite frameH or height would make w Infinity/NaN and poison every
  // transform and strip size below. A non-positive height collapses to width 0.
  // Sanitize height itself, not just its use in scale: the raw prop also reaches
  // the outer style (`height` in WebAnimatedSprite/NativeAnimatedSprite and the
  // pinned branch), so a NaN/Infinity/negative height serialized into layout
  // while w collapsed to 0.
  const saneHeight = Number.isFinite(height) && height > 0 && height <= MAX_LAYOUT_PX ? height : 0;
  // Width is frameW * saneHeight / frameH. Forming the scale saneHeight / frameH
  // first overflows to Infinity for a tiny frameH even when the final width fits
  // (frameW/frameH both 1e-320 at height 32: scale Infinity, width 32), and its
  // double rounding misrounds exact halves for ordinary integer sheets
  // (27x12 at height 26: 27 * (26/12) rounds to 58, but 27*26/12 = 58.5 -> 59).
  // Integer sheets take the exact lane below (fw*h < 2^53 fast, else BigInt);
  // fractional/non-finite inputs keep the guarded float product below.
  // A negative frameW (corrupt sheet) must collapse to width 0 like a non-positive
  // height, not a negative style width. A finite-but-absurd width (frameW 1e308
  // at scale 1, or height 1e308 over a tiny frameH) must collapse the same way:
  // isFinite alone let w = 1e308 into every layout prop and strip.
  const fw = Number.isFinite(sheet.frameW) && sheet.frameW > 0 ? sheet.frameW : 0;
  const fh = Number.isFinite(sheet.frameH) && sheet.frameH > 0 ? sheet.frameH : 0;
  let w = 0;
  if (fw > 0 && fh > 0 && saneHeight > 0) {
    if (Number.isInteger(fw) && Number.isInteger(fh) && Number.isInteger(saneHeight)) {
      // fw*h < 2^53: product/remainder exact, so this is the exact half-up
      // quotient (BigInt lane below only past 2^53; no timed figure is claimed
      // for this lane — none was recorded beside an interleaved base in this
      // repo).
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
      // Fractional lane: round fw*h/fh half-up on the exact binary value. The
      // float product/quotient double-rounds: 0.1*43/0.2 is 21.499... in
      // doubles (true 21.5 -> 22 off by one), and fw*h overflows for
      // fw=fh=1e308 even though the width fits. Decompose each finite double
      // into mantissa * 2^exp (repeated doubling is exact, and terminates:
      // every finite double is a dyadic rational) and divide in BigInt, so
      // neither order can overflow or lose the half. Cap after rounding,
      // like the integer lane: 4096.4 rounds in-cap to 4096.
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
  // Normalize once per render: the still branch below sized its strip and clamped its
  // frame/row with fresh calls (up to five per render over the same sheet.fields).
  const cols = normalizedCols(sheet.cols);
  if (col === undefined && cols > 1) {
    return Platform.OS === "web" ? (
      <WebAnimatedSprite sheet={sheet} row={row} height={saneHeight} w={w} phase={phase} label={label} />
    ) : (
      <NativeAnimatedSprite sheet={sheet} row={row} height={saneHeight} w={w} phase={phase} label={label} />
    );
  }
  const frame = clampedCol(Number.isFinite(col) ? (col as number) : 0, cols);
  const rows = normalizedCols(sheet.rows);
  const clampedRowValue = clampedRow(row, rows);
  const stripW = stripSize(w, cols);
  const stripH = stripSize(saneHeight, rows);
  // Each stripSize result read once: the inline ternary called it twice per axis
  // (test + negate), recomputing the guarded product per pinned render. Verbatim values.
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
          // transform, not left/top: a frame change is a composite, not a layout.
          // Floored counts, as the animated branches: raw cols 2.5 sized this strip for
          // 2.5 frames while clampedCol pins within the floored 2.
          position: "absolute",
          width: stripW,
          height: stripH,
          // stripSize guards both products: frame*w and row*height can overflow to Infinity (e.g. row 3 * height 1e308).
          // Fold -0 to +0 like frameTransform/stepInterpolation: frame 0 (or row 0)
          // makes stripSize 0 and `-0` would serialize into the transform.
          transform: [{ translateX: frameOffset ? -frameOffset : 0 }, { translateY: rowOffset ? -rowOffset : 0 }],
        }}
      />
    </View>
  );
});

/** Sprite phases change with a member's name only; memoize the hash so re-renders skip the scan. */
const phaseCache = new Map<string, number>();
function phaseOf(name: string): number {
  const hit = phaseCache.get(name);
  if (hit !== undefined) return hit;
  let h = 0;
  // Inlined forEachCodePoint walk (same code points, same order): no closure is
  // allocated per cache-miss name; phaseCache memoizes by name, so this runs once per
  // distinct name. No speed-up figure is claimed for this form (none was recorded beside
  // an interleaved base in this repo); the equivalence is pinned by a rerun proof against
  // the for..of codePointAt reference (tests/hermes.test.ts Character phases).
  for (let i = 0; i < name.length; i++) {
    let cp = name.charCodeAt(i);
    if (cp >= 0xd800 && cp < 0xdc00 && i + 1 < name.length) {
      const next = name.charCodeAt(i + 1);
      if (next >= 0xdc00 && next < 0xe000) {
        cp = 0x10000 + (cp - 0xd800) * 0x400 + (next - 0xdc00);
        i++;
      }
    }
    h = (h * 31 + cp) >>> 0;
  }
  const phase = h % 4;
  // Bound the cache by member-name cardinality, evicting the oldest entries
  // (insertion order) as cast.ts's characterCache does: clearing all at the
  // cap would force every hot name through the hash again in the same frame.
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
  // Same layout cap as Sprite: height 1e308 is finite, but 0.42 * it (4.2e307)
  // would put a 1e307-pt bubble and -1.89e+307 offsets into layout.
  const saneBubbleH = Number.isFinite(height) && height > 0 && height <= MAX_LAYOUT_PX ? height : 0;
  // The 14px floor applies only to a real height: a corrupt height already
  // collapsed to 0 above (Sprite renders 0-height), so flooring it back to
  // 14 would float a 14px bubble over a collapsed sprite. Math.round(0*0.42)=0.
  const bubbleH = saneBubbleH > 0 ? Math.max(14, Math.round(saneBubbleH * 0.42)) : 0;
  // Bubble offsets as exact hundredths of the integer bubbleH (`bubbleH * 45 / 100`):
  // `bubbleH * 0.45` / `* 0.35` carry binary error (90 * 0.35 is 31.499999999999996 in
  // doubles, not 31.5), which leaked that error verbatim into the layout style. The
  // hundredth form is the correctly rounded quotient of the same decimal factor.
  const bubbleRight = bubbleH * 45 / 100;
  const bubbleTop = bubbleH * 35 / 100;
  return (
    <View style={{ opacity: dim ? 0.55 : 1 }}>
      {/* phase is read only on the animated branch (col undefined); a listed (pinned col 0) sprite never reads it, so hashing the name there was work that cannot reach the output. */}
      <Sprite sheet={sheet} row={row} col={listed ? 0 : undefined} height={saneBubbleH} phase={listed ? 0 : phaseOf(name)} />
      {bubbles && bubble !== undefined && (
        <View pointerEvents="none" style={{ position: "absolute", right: -bubbleRight, top: -bubbleTop }}>
          <Sprite sheet={bubbles} col={bubble} height={bubbleH} />
        </View>
      )}
    </View>
  );
});
