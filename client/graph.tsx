import { useRpc } from "@getpaseo/plugin/client";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import { useMutation } from "@tanstack/react-query";
import { memo, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Image, type LayoutChangeEvent, Platform, Pressable, Text, View } from "react-native";
import { type Member, type Post, errorText, exportGifRpc } from "../shared/swarm";
import { CHARACTERS, characterFor } from "../shared/cast";
import { Character, OnScreen, Sprite, useArt, useBeds, useSheet } from "./art";
import { type Art, Avatar, Chip, type Colors, Segmented, fmtSpan, parseTime } from "./bits";
import { DONE, type Edge, type Phase, livePhase, stepDelay } from "../shared/replay";
import type { BoardModel } from "../shared/tasks";
import { keysLikely, useKeys } from "./keys";

const STEP_MS = 800;
const SPEEDS = [0.5, 1, 2, 4, 8] as const;

/** Monotonic stamp for replay deadlines. A missing/unusable/throwing `performance.now`
 *  (no counter on this runtime) must not throw out of the layout effect or timer callback
 *  nor silently step on a substituted clock: return null (deadline decides nothing, effect
 *  refuses to arm/step) and say once that it decides nothing — the narrator.tsx guard. */
let replayMonoWarned = false;
export function replayMonoNow(): number | null {
  const p: { now?: unknown } | undefined = (globalThis as { performance?: { now?: unknown } }).performance;
  let v: unknown = NaN;
  try {
    v = typeof p?.now === "function" ? (p.now as () => unknown).call(p) : NaN;
  } catch {
    v = NaN;
  }
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (!replayMonoWarned) {
    replayMonoWarned = true;
    console.error("graph: performance.now unavailable — replay deadline decides nothing, refusing to arm/step");
  }
  return null;
}

/** Largest setTimeout delay (int32 ms, ~24.8 days); waits past it can never be armed in one shot. */
export const REPLAY_TIMEOUT_MAX_MS = 2_147_483_647;

/**
 * Clamp a replay wait handed to setTimeout so NaN/Infinity/huge spans cannot fire at 1 ms:
 * hosts clamp an over-int32 (or non-finite) delay to 1 ms with a TimeoutOverflowWarning,
 * which would step the cursor instantly where the deadline math says pending (a corrupt
 * +Infinity delay, or a finite delay past ~24.8 days). Fractional waits floor, matching
 * the host timer's own truncation. Pure mirror of the clamp ReplayBar arms with, so the
 * lanes pin without a renderer; the callback re-checks the deadline before stepping (see
 * ReplayBar), so a clamped early fire re-arms the remainder instead of advancing.
 */
export function replayTimeoutDelay(timeoutMs: number): number {
  return Number.isFinite(timeoutMs) ? Math.min(Math.max(Math.floor(timeoutMs), 0), REPLAY_TIMEOUT_MAX_MS) : REPLAY_TIMEOUT_MAX_MS;
}

/** The listed speed, or 1x for any corrupt value (0, negative, NaN, Infinity, finite-but-unlisted): the one lane the chip label, both pacing lanes and the speed cycle all read, so a corrupt speed can never label 1x while pacing or cycling as another speed. */
export function saneReplaySpeed(speed: number): (typeof SPEEDS)[number] {
  return SPEEDS.includes(speed as (typeof SPEEDS)[number]) ? (speed as (typeof SPEEDS)[number]) : 1;
}

/** Next listed speed in the cycle, from the sane lane: a corrupt speed reads as 1x, so it cycles to 2x like the labelled 1x (the raw indexOf form cycled it to 0.5x via (-1 + 1) % length). */
export function nextReplaySpeed(speed: number): (typeof SPEEDS)[number] {
  return SPEEDS[(SPEEDS.indexOf(saneReplaySpeed(speed)) + 1) % SPEEDS.length] ?? 1;
}

/** Replay-bar fill percent in [0, 100]: a stale cursor past a shrunken timeline
 *  (posts replaced under a cursor the layout effect has not yet cleared to live)
 *  painted over 100% (at=9, total=5 is 180%), and a corrupt position painted NaN%;
 *  clamp both. A degenerate total keeps the full-track reading only past the
 *  start (at > 0); an empty timeline (0 of 0) reads empty, never a full bar.
 *  Pure so the clamp pins without a renderer. */
export function replayProgressPct(at: number, total: number): number {
  if (!Number.isFinite(total) || total <= 0) return at > 0 ? 100 : 0;
  if (!Number.isFinite(at)) return at > 0 ? 100 : 0;
  return Math.min(100, Math.max(0, (at / total) * 100));
}

/** Pure replay-timer arithmetic: the step delay for the step *to* `at`, and the
 *  absolute deadline that step is due at. Extracted so the deadline math can be
 *  pinned without a renderer (the timer interleavings themselves are in
 *  `replayStepDue`). `stepDelay` is shared/replay's clamp; even pacing is STEP_MS/speed. */
export function replayStepDelay(
  times: readonly string[] | readonly Post[],
  at: number,
  speed: number,
  realGaps: boolean,
): number {
  // STEP_MS/speed for a listed speed; any other speed (0, negative, NaN, Infinity, or a
  // corrupt value outside the cycle) reads as 1x on both lanes: STEP_MS/0 is Infinity
  // (a timer that never fires) and STEP_MS/NaN is NaN, and the real-gaps lane must not
  // divide by a finite-but-unlisted speed (3, 0.25) the even lane already rejects.
  const saneSpeed = saneReplaySpeed(speed);
  const stepMs = STEP_MS / saneSpeed;
  // Times are indexed by integer step; a fractional/negative/NaN index would
  // read undefined/wrong slots and pace off a gap for a different step.
  // Callers pass `posts` directly (see ReplayBar): only the two stamps this
  // step reads are touched, so no per-tick `posts.map(p => p.time)` array
  // (O(posts) alloc + copy) is built just to index two slots — the reads
  // per step are pinned by work count in tests/markdown.test.ts, not by
  // wall time (no speed-up figure is claimed; none was recorded beside an
  // interleaved base). A string element is its own stamp; a Post unwraps `.time`.
  if (!realGaps || !Number.isInteger(at) || at <= 0 || at >= times.length) return stepMs;
  const prev = times[at - 1];
  const next = times[at];
  return stepDelay(typeof prev === "string" ? prev : prev?.time, typeof next === "string" ? next : next?.time, saneSpeed);
}

/**
 * Whether the step scheduled for `deadline` is due at `now`, and — when not —
 * the timeout to arm for the remainder. Pure so the resume-vs-reset decision
 * is testable without a renderer: a live subscription delivers fresh `times`/
 * `posts` identities on every update, so the effect must NOT restart the
 * clock on identity alone (that starved playback under a steady stream).
 * Only a change of the step itself starts a new step; identity-only updates
 * resume the in-flight timer on the original deadline.
 */
export function replayStepDue(
  scheduledAt: number,
  delayMs: number,
  now: number,
  nextDelayMs: number,
): { readonly due: boolean; readonly remainingMs: number } {
  // A changed delay (speed/gaps/times for this step) is a new step: arm it
  // in full rather than resuming the old delay's deadline.
  if (Number.isNaN(nextDelayMs)) return { due: true, remainingMs: 0 };
  if (nextDelayMs !== delayMs) {
    // A non-positive next delay (0, a negative finite delay, -Infinity) is
    // already past due: a timer armed with it fires on the next tick anyway,
    // so report due now instead of a negative remainingMs armed verbatim.
    // NaN is covered by the check above (and by `!(NaN > 0)`); +Infinity
    // stays pending (no finite deadline passes it), matching the resume path.
    if (!(nextDelayMs > 0)) return { due: true, remainingMs: 0 };
    return { due: false, remainingMs: nextDelayMs };
  }
  const remainingMs = scheduledAt + delayMs - now;
  // NaN (a corrupt clock/delay) is due now, never a NaN timeout: `remainingMs <= 0`
  // is false for NaN, so it slipped through as `{due:false, remainingMs:NaN}` and
  // `setTimeout(fn, NaN)` fires next tick anyway — due in effect, lying in the record.
  // Infinity (a delay that overflowed) correctly stays not-due: no finite deadline passes it.
  // -Infinity (a corrupt negative delay, or an overflowed clock subtraction) is the
  // same past-due case, and `remainingMs <= 0` already covers it.
  return Number.isNaN(remainingMs) || remainingMs <= 0 ? { due: true, remainingMs: 0 } : { due: false, remainingMs };
}

/** One in-flight replay step's deadline record, as held across effect re-runs. */
interface ReplayStepRecord {
  readonly at: number;
  readonly scheduledAt: number;
  readonly delayMs: number;
}

/**
 * Arm (or resume) the timer for the step at `at`. Pure mirror of ReplayBar's
 * effect. A resume keeps the in-flight deadline; a changed delay adopts a
 * fresh `(now, stepDelayMs)` deadline (leaving the stale record made every
 * identity-only re-run re-arm a full delay, starving playback under a steady
 * stream). Already-due fires at 0. Each arming returns a fresh record: the
 * caller publishes it as the resume deadline and mints a separate per-arming
 * generation token, so cleanup cannot erase the deadline the next setup
 * resumes, and a dequeued superseded callback cannot advance the cursor.
 */
export function replayStepArm(
  inFlight: ReplayStepRecord | null,
  at: number,
  now: number,
  stepDelayMs: number,
): { readonly record: ReplayStepRecord; readonly timeoutMs: number } {
  const resume = inFlight !== null && inFlight.at === at ? replayStepDue(inFlight.scheduledAt, inFlight.delayMs, now, stepDelayMs) : null;
  if (resume !== null && !resume.due) {
    return stepDelayMs !== inFlight!.delayMs
      ? { record: { at, scheduledAt: now, delayMs: stepDelayMs }, timeoutMs: resume.remainingMs }
      : { record: { at, scheduledAt: inFlight!.scheduledAt, delayMs: inFlight!.delayMs }, timeoutMs: resume.remainingMs };
  }
  if (resume !== null) return { record: { at, scheduledAt: inFlight!.scheduledAt, delayMs: inFlight!.delayMs }, timeoutMs: 0 };
  // A corrupt fresh delay (NaN, negative, -Infinity) is due now, like the
  // changed-delay rule in replayStepDue: arm 0 and record that 0, never the
  // corrupt value, so the next identity re-run compares against the delay
  // actually armed. +Infinity stays pending, as in replayStepDue.
  const freshDelayMs = stepDelayMs > 0 ? stepDelayMs : 0;
  return { record: { at, scheduledAt: now, delayMs: freshDelayMs }, timeoutMs: freshDelayMs };
}

// Scrub target for a track press at locationX on a trackW-wide track: the rounded
// post index, or NaN when either measure is non-finite or the track has no width,
// so replayCursor reads it live (null). A corrupt NaN/Infinity location used to
// become cursor 0 / live-end through Math.round, jumping the replay on a bad press.
export function replayScrubTarget(locationX: number, trackW: number, total: number): number {
  // Total joins the measure guard: replayCursor refuses every degenerate total as
  // live (null) anyway, so a press against one must read live here too rather
  // than minting a negative/NaN/Infinity target for a caller that skips the
  // cursor clamp (e.g. scrub(50, 100, -5) was -2, scrub(50, 100, NaN) NaN —
  // raw index arithmetic on those walks off the timeline instead of to live).
  if (!Number.isFinite(locationX) || !Number.isFinite(trackW) || trackW <= 0 || !Number.isFinite(total) || total <= 0) return Number.NaN;
  return Math.round((locationX / trackW) * total);
}

/** Clamp a replay position to a whole cursor in `[0, total)`, or null (live) at/past the end:
 * a NaN position (a layout location the host could not measure) must not become the cursor
 * (`slice(0, NaN)` is empty and every step from there stays NaN), a fractional one would
 * truncate in `slice` while the label and progress bar show the fraction, and `-Infinity`
 * is the far-left end of the track, not live. `Math.round(-Infinity)` clamped by
 * `Math.max(0, ...)` is 0; `+Infinity` and integers `>= total` read as live. */
export function replayCursor(n: number, total: number): number | null {
  // A degenerate total (0/negative/NaN/Infinity — no measurable track or timeline)
  // has no cursor in [0, total): `v >= NaN` is false and `v >= 0` is false at total 0
  // only for v < 0, so a negative press returned 0 for an empty timeline. Live (null).
  // A fractional total is degenerate the same way: a length is always a whole count,
  // and `5 >= 5.5` is false, so replayCursor(5.4, 5.5) used to return cursor 5 —
  // past the last whole post of a 5-post timeline the label read as total 5.5.
  // Beyond MAX_SAFE_INTEGER adjacent integers collapse to one double, so a
  // cursor at/near total cannot be told apart — live, never a bogus index.
  if (!Number.isFinite(total) || total <= 0 || !Number.isSafeInteger(total)) return null;
  const v = Math.round(n);
  return Number.isNaN(v) || v >= total ? null : Math.max(0, v) + 0;
}

/** Bounded prefix phase settle: phasesOf's backward pass over posts[0..limit)
 *  without materializing the slice. First event scanning back settles a name
 *  (own post -> done/waiting by the DONE tag, a call -> working, an @all post
 *  settles every unresolved name but its sender); emitted in `names` order,
 *  de-duplicated. Identical verdicts to phasesOf(names, posts.slice(0, limit)). */
export function replayPhasesOf(names: readonly string[], posts: readonly Post[], limit: number): Map<string, Phase> {
  // Slice-count clamp: a fractional/infinite/over-length limit read posts[i]
  // undefined (threw); a negative bound reads empty, never end-relative.
  const bound = Math.min(posts.length, Math.max(0, Math.trunc(limit) || 0));
  const unresolved = new Set(names);
  const settled = new Map<string, Phase>();
  for (let i = bound - 1; i >= 0 && unresolved.size > 0; i--) {
    const p = posts[i]!;
    if (unresolved.has(p.from)) {
      // Capture before reset; finally homes the shared cursor (donePosts idiom).
      let done = false;
      try {
        const text = p.text;
        DONE.lastIndex = 0;
        done = DONE.test(text ?? "");
      } finally {
        DONE.lastIndex = 0;
      }
      settled.set(p.from, done ? "done" : "waiting");
      unresolved.delete(p.from);
    }
    for (const t of p.to) {
      if (unresolved.has(t)) {
        settled.set(t, "working");
        unresolved.delete(t);
      }
    }
    for (const t of p.via) {
      if (unresolved.has(t)) {
        settled.set(t, "working");
        unresolved.delete(t);
      }
    }
    if (p.all) {
      for (const n of unresolved) {
        if (n !== p.from) {
          settled.set(n, "working");
          unresolved.delete(n);
        }
      }
    }
  }
  const out = new Map<string, Phase>();
  for (const n of names) {
    if (out.has(n)) continue;
    const phase = settled.get(n);
    if (phase !== undefined) out.set(n, phase);
  }
  return out;
}

/**
 * Bounded prefix mention edges and @all counts in one pass over posts[0..limit):
 * the Mentions lane needs both per step, so counting in the edge pass drops the
 * second full prefix scan (`replayAllCounts`) from every replay step and live
 * tick in Mentions. Identical outputs to calling `replayEdgesOf` and
 * `replayAllCounts` separately on the same prefix (pinned in tests).
 */
export function replayEdgesAndCounts(
  posts: readonly Post[],
  limit: number,
  expandAll = false,
  names: readonly string[] = [],
): { readonly edges: Edge[]; readonly counts: Map<string, number> } {
  interface Rec {
    from: string;
    to: string;
    viaAll: boolean;
    count: number;
    folded?: boolean;
  }
  const byPair = new Map<string, Map<string, Rec[]>>();
  const records: Rec[] = [];
  const add = (from: string, to: string, viaAll: boolean) => {
    let inner = byPair.get(from);
    if (inner === undefined) byPair.set(from, (inner = new Map()));
    let pair = inner.get(to);
    if (pair === undefined) inner.set(to, (pair = []));
    let rec = pair[viaAll ? 1 : 0];
    if (rec === undefined) {
      rec = { from, to, viaAll, count: 0 };
      pair[viaAll ? 1 : 0] = rec;
      records.push(rec);
    }
    rec.count++;
  };
  const expanded = expandAll ? [...new Set(names)] : [];
  const named = expandAll ? new Set<string>() : null;
  const counts = new Map<string, number>();
  const bound = Math.min(posts.length, Math.max(0, Math.trunc(limit) || 0)); // slice-count clamp, as replayPhasesOf
  // Expand-@all aggregate, as in shared/replay edgesOf: a pair's via-@all count is
  // (sender's @all posts) minus (those naming the member), so the per-post per-member
  // add() scans collapse to per-sender totals plus one overlap bump per named member
  // per @all post. First-touch order is kept by minting each viaAll record at the first
  // @all post that does not name the member (interleaved with named adds in post order,
  // exactly as the plain pass did). Tracked posts are bounded: posts[0..bound), and the
  // half-roster gate reads only that prefix's to/via lengths, never beyond it.
  const aggregateAll =
    expandAll &&
    expanded.length > 0 &&
    !(() => {
      for (let i = 0; i < bound; i++) {
        const p = posts[i]!;
        if (p.all && p.to.length + p.via.length > expanded.length / 2) return true;
      }
      return false;
    })();
  const overlaps = aggregateAll ? new Map<string, Map<string, number>>() : null;
  const remaining = aggregateAll ? new Map<string, Set<string>>() : null;
  const viaRec = aggregateAll ? new Map<string, Map<string, Rec>>() : null;
  for (let i = 0; i < bound; i++) {
    const p = posts[i]!;
    // @all tally in the same pass (see replayEdgesAndCounts): kept off the
    // expandAll gate so it matches replayAllCounts on every post, expanded or not.
    if (p.all) counts.set(p.from, (counts.get(p.from) ?? 0) + 1);
    // One walk over to+via (in order): the named adds for an @all-expandable
    // post ride the same walk instead of re-walking both lists a second time.
    // Order is unchanged (to entries then via entries, as two loops did).
    const trackNamed = expandAll && p.all;
    if (trackNamed) named!.clear();
    for (const t of p.to) {
      add(p.from, t, false);
      if (trackNamed) named!.add(t);
    }
    for (const t of p.via) {
      add(p.from, t, false);
      if (trackNamed) named!.add(t);
    }
    if (!trackNamed) continue;
    if (!aggregateAll) {
      for (const n of expanded) if (n !== p.from && !named!.has(n)) add(p.from, n, true);
      continue;
    }
    if (named!.size > 0) {
      let ov = overlaps!.get(p.from);
      if (ov === undefined) overlaps!.set(p.from, (ov = new Map()));
      for (const t of named!) ov.set(t, (ov.get(t) ?? 0) + 1);
    }
    let rem = remaining!.get(p.from);
    if (rem === undefined) {
      rem = new Set(expanded);
      rem.delete(p.from);
      remaining!.set(p.from, rem);
    }
    if (rem.size === 0) continue;
    // Mint first-touch records in roster order, after this post's named adds
    // (as the plain pass interleaved them). Deleting the current entry during
    // Set iteration is safe; named keep theirs for a later post.
    for (const n of rem) {
      if (named!.has(n)) continue;
      rem.delete(n);
      let inner = byPair.get(p.from);
      if (inner === undefined) byPair.set(p.from, (inner = new Map()));
      let pair = inner.get(n);
      if (pair === undefined) inner.set(n, (pair = []));
      let rec = pair[1];
      if (rec === undefined) {
        rec = { from: p.from, to: n, viaAll: true, count: 0 };
        pair[1] = rec;
        records.push(rec);
      }
      let vm = viaRec!.get(p.from);
      if (vm === undefined) viaRec!.set(p.from, (vm = new Map()));
      vm.set(n, rec);
    }
  }
  if (aggregateAll) {
    // Settle viaAll counts: sender's @all total (counts) minus @all posts naming the
    // member. Untouched members were named by every @all post, so their plain-pass
    // count would be 0 and no record exists for them, exactly as here.
    for (const [sender, total] of counts) {
      const vm = viaRec!.get(sender);
      if (!vm) continue;
      const ov = overlaps!.get(sender);
      for (const [member, rec] of vm) rec.count = total - (ov?.get(member) ?? 0);
    }
  }
  const last = bound > 0 ? posts[bound - 1] : undefined;
  for (const rec of records) {
    if (!rec.viaAll) continue;
    const namedRec = byPair.get(rec.from)?.get(rec.to)?.[0];
    if (namedRec !== undefined) {
      namedRec.count += rec.count;
      rec.folded = true;
    }
  }
  const out: Edge[] = [];
  const lastFrom = last?.from;
  const lastNamed = last === undefined ? null : new Set(last.to);
  if (lastNamed !== null) for (const t of last!.via) lastNamed.add(t);
  for (const rec of records) {
    if (rec.folded) continue;
    const fresh = last !== undefined && rec.from === lastFrom && (lastNamed!.has(rec.to) || (last!.all && rec.to !== lastFrom));
    out.push({ from: rec.from, to: rec.to, count: rec.count, viaAll: rec.viaAll, fresh });
  }
  return { edges: out, counts };
}

/** Bounded prefix mention edges over posts[0..limit): `replayEdgesAndCounts` without the counts. */
export function replayEdgesOf(posts: readonly Post[], limit: number, expandAll = false, names: readonly string[] = []): Edge[] {
  return replayEdgesAndCounts(posts, limit, expandAll, names).edges;
}

/** Bounded prefix @all counts: allCounts over posts[0..limit) without the slice. Standalone lean loop: Mentions reads counts through `replayEdgesAndCounts` instead. */
export function replayAllCounts(posts: readonly Post[], limit: number): Map<string, number> {
  const out = new Map<string, number>();
  const bound = Math.min(posts.length, Math.max(0, Math.trunc(limit) || 0)); // slice-count clamp, as replayPhasesOf
  for (let i = 0; i < bound; i++) {
    const p = posts[i]!;
    if (p.all) out.set(p.from, (out.get(p.from) ?? 0) + 1);
  }
  return out;
}

const EMPTY_WAITS: readonly { from: string; to: string }[] = Object.freeze([]);
/** Shared discarded aggregates: Mentions-only `edges`/`allSent` (and Hive-only `threads`) are never read in the other mode, so the discarded lane hands back these singletons instead of scanning `shown` to build a value nobody paints. */
const EMPTY_EDGES: readonly Edge[] = Object.freeze([]);
const EMPTY_COUNTS: ReadonlyMap<string, number> = Object.freeze(new Map<string, number>());
const EMPTY_THREADS: readonly HiveThread[] = Object.freeze([]) as readonly HiveThread[];
/** Shared replay flag sets: a replay step hands Hive/Mentions empty needsYou/alerts, so one guarded pair (mutators throw, like EMPTY_WAITING_ON) keeps their memo identity across steps instead of two fresh Sets per step; frozen Sets still allow `.add`, so block it at the guarded lane. */
function emptyFlagSet(): ReadonlySet<string> {
  return Object.freeze(
    Object.assign(new Set<string>(), {
      add(): never {
        throw new TypeError("EMPTY_FLAG_SET is shared and read-only");
      },
      delete(): never {
        throw new TypeError("EMPTY_FLAG_SET is shared and read-only");
      },
      clear(): never {
        throw new TypeError("EMPTY_FLAG_SET is shared and read-only");
      },
    }),
  );
}
const EMPTY_NEEDS_YOU: ReadonlySet<string> = emptyFlagSet();
const EMPTY_ALERTS: ReadonlySet<string> = emptyFlagSet();
/** Shared empty waiting map for replay steps. A frozen Map is still mutable via
 *  `.set`, so freeze alone would not stop a stray write from corrupting every
 *  later replay step's Hive labels; block the mutators instead (throw in strict
 *  mode, like the frozen arrays) so a write fails loudly at its call site. */
const EMPTY_WAITING_ON: ReadonlyMap<string, string> = Object.freeze(
  Object.assign(new Map<string, string>(), {
    set(): never {
      throw new TypeError("EMPTY_WAITING_ON is shared and read-only");
    },
    delete(): never {
      throw new TypeError("EMPTY_WAITING_ON is shared and read-only");
    },
    clear(): never {
      throw new TypeError("EMPTY_WAITING_ON is shared and read-only");
    },
  }),
);

/** Legend rows for the frame's colors: same triples, same order, built once per call. */
export function legendItems(colors: Colors): readonly (readonly [string, string])[] {
  return [
    [colors.statusSuccess, "Working"],
    [colors.statusWarning, "Waiting"],
    [colors.accent, "Message just sent"],
  ];
}

const NODE_W = 132;
const NODE_H = 32;
const ROW_GAP = 84;
const TOP = 24;
const GROUP_PREVIEW = 8;
const HIVE_CARD_W = 264;
/** Column and label width in Hive cards: room for "→ @coordinator" at 9 px, three to a row. */
const HIVE_LABEL_W = 76;
/** Up to this many nodes sit on a ring (coordinator on top), so edges are chords that miss other nodes; more fall back to rows. */
const RING_MAX = 14;
const RING_H = 300;
const RING_PAD = 8;

/** Layout effects do not run flushed before paint on native; an ordinary effect matches on both (as in narrator.tsx and keys.ts). */
const useCommitEffect = Platform.OS === "web" ? useLayoutEffect : useEffect;

type Mode = "hive" | "mentions";

const MODE_OPTIONS = [
  { value: "hive", label: "Hive" },
  { value: "mentions", label: "Mentions" },
] as const;

const ReplayBar = memo(function ReplayBar({
  colors,
  times,
  cursor,
  setCursor,
}: {
  colors: Colors;
  /** Posts in step order (their `.time` is the stamp), passed unmapped: ReplayBar reads only the current step's two stamps via replayStepDelay. */
  times: readonly Post[];
  cursor: number | null;
  setCursor: (n: number | null) => void;
}) {
  const onScreen = useContext(OnScreen);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState<(typeof SPEEDS)[number]>(1);
  const [realGaps, setRealGaps] = useState(false);
  // `times` is the posts array itself when called from GraphInner (see
  // replayStepDelay): length is the step count either way.
  const total = times.length;
  const [trackW, setTrackW] = useState(0);
  const at = cursor ?? total;
  // In-flight step's absolute deadline, held across effect re-runs. A live
  // subscription hands this component a fresh `posts` (its `times`) identity on every
  // update, and
  // the effect below re-runs on each identity change — restarting the step
  // clock every time would defer the step indefinitely while updates stream
  // in faster than the step delay (playback starves, never advancing). The
  // deadline survives identity-only updates: they resume the timer for the
  // remainder instead of re-arming it (see `replayStepDue`). It resets when
  // the step itself changes: pause/hide (the effect returns early), scrub
  // (`at` moves), speed/gaps change, or the step's delay resolves differently
  // because the underlying times changed (`replayStepDue`'s nextDelayMs).
  const stepTimer = useRef<{ at: number; scheduledAt: number; delayMs: number } | null>(null);
  // Live timer generation, published separately from the deadline record
  // above: cleanup invalidates only this token, so a dequeued callback is
  // rejected while the record survives for the next setup to resume.
  const stepGeneration = useRef<object | null>(null);

  const saneSpeed = saneReplaySpeed(speed); // listed speed or 1x; chip label reads this lane
  const stepDelayMs = replayStepDelay(times, at, speed, realGaps);
  // Layout effect on every platform, not the passive `useCommitEffect`:
  // the generation guard below only rejects a dequeued callback *after*
  // cleanup publishes a newer record. With a passive effect, cleanup and
  // re-arm lag the commit, so a timer task already queued can run in that
  // window, still see its own generation current, and advance from the
  // superseded `at`/`total` — undoing a scrub or pause committed in the
  // same turn. A layout effect runs cleanup+arm synchronously inside the
  // commit, before any timer task can interleave. This effect only arms a
  // timeout and publishes a ref — no paint, style or layout reads — so the
  // flush-before-paint cost that keeps native on the passive form elsewhere
  // (the `Graph` forwarder below, narrator.tsx) does not apply here.
  useLayoutEffect(() => {
    if (!playing || !onScreen) {
      stepTimer.current = null;
      stepGeneration.current = null;
      return;
    }
    if (total === 0 || at >= total) {
      stepTimer.current = null;
      stepGeneration.current = null;
      setPlaying(false);
      if (at >= total && cursor !== null) setCursor(null);
      return;
    }
    // Monotonic clock, not Date.now(): a wall-clock step (NTP/manual) recedes
    // or jumps a Date.now() deadline by the whole step — backward froze
    // playback for the step (a ~1h timer), forward fired it instantly —
    // while performance.now() advances in real time through either. setTimeout
    // itself runs on the same monotonic timeline, so the resume arithmetic
    // (scheduledAt + delayMs - now) stays exact.
    const now = replayMonoNow();
    if (now === null) return; // no counter: deadline decides nothing, refuse rather than arm on a substituted clock
    // Resume (same step, same delay) fires on the original deadline; only a
    // new step or a changed delay arms a fresh full-length timer. The
    // adopted record is published before arming so identity re-runs resume
    // the *new* deadline (see `replayStepArm`).
    const armed = replayStepArm(stepTimer.current, at, now, stepDelayMs);
    stepTimer.current = armed.record;
    // Generation of this arming: only the newest armed timer may advance the
    // cursor or clear the record. A timer cleared by effect cleanup cannot
    // fire, but a callback already dequeued when cleanup ran can still run
    // (host timers do not recall a dequeued callback); without the guard it
    // would step from a superseded `at`/`total` and wipe a newer step's
    // deadline record, re-arming that step in full on its next re-run.
    // Generation is minted apart from the deadline record: cleanup
    // invalidates only the generation, leaving the record for the next
    // setup to resume on its original deadline.
    const generation: object = {};
    stepGeneration.current = generation;
    // Arm through the int32 clamp and re-check the deadline when the timer
    // fires: a wait past the clamp (a corrupt +Infinity delay stays pending
    // in the record above) arms at the clamp, and an unclamped host arming
    // would fire it at 1 ms instead — either early fire must re-arm the
    // remainder, never step before the deadline the record published.
    let timer: ReturnType<typeof setTimeout>;
    const armTimer = (waitMs: number): void => {
      timer = setTimeout(() => {
        if (stepGeneration.current !== generation) return;
        const mono = replayMonoNow();
        if (mono === null) return; // no counter: deadline decides nothing, refuse rather than step on a substituted clock
        const verdict = replayStepDue(armed.record.scheduledAt, armed.record.delayMs, mono, armed.record.delayMs);
        if (!verdict.due) {
          armTimer(verdict.remainingMs);
          return;
        }
        stepGeneration.current = null;
        stepTimer.current = null;
        const next = at + 1;
        if (next >= total) {
          setPlaying(false);
          setCursor(null);
        } else setCursor(next);
      }, replayTimeoutDelay(waitMs));
    };
    armTimer(armed.timeoutMs);
    return () => {
      clearTimeout(timer);
      // Invalidate this arming's generation: a callback the host had
      // already dequeued when cleanup ran still executes after this point,
      // and clearTimeout cannot recall it. Unpublishing only our own
      // generation (identity-checked) makes the guard reject it; the
      // deadline record stays published so the next setup resumes it, and
      // on the early-return paths above both are already cleared, so no
      // newer step's deadline or generation is wiped here.
      if (stepGeneration.current === generation) stepGeneration.current = null;
    };
  }, [playing, onScreen, speed, realGaps, at, total, stepDelayMs, setCursor]);

  const btn = (label: string, a11y: string, onPress: () => void, disabled = false) => (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={a11y}
      disabled={disabled}
      onPress={onPress}
      style={{ paddingHorizontal: 8, paddingVertical: 4, opacity: disabled ? 0.4 : 1 }}
    >
      <Text style={{ color: colors.foreground, fontSize: 15 }}>{label}</Text>
    </Pressable>
  );
  const step = (n: number) => setCursor(replayCursor(n, total));
  const toggle = () => {
    if (!playing && cursor === null) setCursor(0);
    setPlaying((v) => !v);
  };
  useKeys((key) => {
    if (key === " ") toggle();
    else if (key === "ArrowLeft") step(at - 1);
    else if (key === "ArrowRight" && cursor !== null) step(at + 1);
    else if (key === "Home") step(0);
    else if (key === "End") {
      setPlaying(false);
      setCursor(null);
    } else return false;
    return true;
  }, onScreen);
  return (
    <View style={{ flexDirection: "row", alignItems: "center", paddingHorizontal: 8 }}>
      {btn("⏮", "First post", () => step(0), at === 0)}
      {btn("‹", "Previous post", () => step(at - 1), at === 0)}
      {btn(playing ? "⏸" : "▶", playing ? "Pause" : "Play", toggle)}
      {btn("›", "Next post", () => step(at + 1), cursor === null)}
      <Pressable
        accessibilityRole="adjustable"
        accessibilityLabel={`Replay position ${at} of ${total}`}
        onLayout={(e: LayoutChangeEvent) => {
          const w = e.nativeEvent.layout.width;
          setTrackW((prev) => (prev === w ? prev : w));
        }}
        onPress={(e) => step(replayScrubTarget(e.nativeEvent.locationX, trackW, total))}
        style={{ flex: 1, height: 24, justifyContent: "center", marginHorizontal: 8 }}
      >
        <View style={{ height: 3, borderRadius: 2, backgroundColor: colors.border }}>
          <View
            style={{ width: `${replayProgressPct(at, total)}%`, height: 3, borderRadius: 2, backgroundColor: colors.foreground }}
          />
        </View>
      </Pressable>
      <Chip colors={colors} label={realGaps ? "Real-time gaps" : "Even pacing"} on={realGaps} onPress={() => setRealGaps((v) => !v)} />
      <Chip colors={colors} label={`${saneSpeed}×`} onPress={() => setSpeed(nextReplaySpeed(speed))} />
      <Chip colors={colors} label="Live" on={cursor === null} onPress={() => { setPlaying(false); setCursor(null); }} />
    </View>
  );
});

const Hive = memo(function Hive({
  colors,
  art,
  beds,
  coordinator,
  phases,
  needsYou,
  alerts,
  threads,
  waiting,
  tasks,
  onFocus,
}: {
  colors: Colors;
  art: Art;
  coordinator: string;
  phases: ReadonlyMap<string, Phase>;
  needsYou: ReadonlySet<string>;
  alerts: ReadonlySet<string>;
  /** Live: who each member waits on. */
  waiting: ReadonlyMap<string, string>;
  /** Live task progress for the coordinator's card; null while replaying. */
  tasks: { readonly done: number; readonly total: number } | null;
  /** The narrator's or plan's threads with their members; members in none fall into phase groups. */
  threads: readonly HiveThread[];
  onFocus: (name: string) => void;
  /** Scene backdrops (camp), loaded apart from `art` so first paint never waits on them. */
  beds: Art;
}) {
  const groups = useMemo(
    () => [
      { phase: "working", title: "Working", color: colors.statusSuccess },
      { phase: "waiting", title: "Waiting", color: colors.statusWarning },
      { phase: "done", title: "Done", color: colors.foregroundMuted },
    ] as { phase: Phase; title: string; color: string }[],
    [colors.statusSuccess, colors.statusWarning, colors.foregroundMuted],
  );
  // One pass buckets loose workers by phase (the old filter-per-group scanned the roster
  // three times plus a fourth for the done count) and counts done in the same pass.
  const looseByPhase = useMemo(() => hiveBuckets(phases, coordinator, threads), [phases, coordinator, threads]);
  // The chest sheet (6,155 JSON chars on the wire) draws only on a completed thread card or
  // the Done group, so fetch it only when one of those is on screen; until it lands the card
  // paints without it, as the camp backdrop already does.
  // Loop form (no per-render closure scan); same short-circuit and same predicate.
  // The loose done length alone is not enough (threaded done draws no Done card).
  // Memoized verbatim on its inputs: this scan ran per Hive render (every tick).
  const needsChest = useMemo(() => {
    if (looseByPhase.byPhase.done.length > 0) return true;
    for (const t of threads) if (t.total > 0 && t.done === t.total) return true;
    return false;
  }, [looseByPhase, threads]);
  const chest = useSheet("chest", needsChest);
  const { byPhase: looseByPhaseMap, workers, doneCount } = looseByPhase;
  const done = tasks?.done ?? doneCount;
  const total = tasks?.total ?? workers;
  const label = (n: string) => {
    // One lookup: for a Map<string,string> a present entry is never undefined, so
    // `on !== undefined` is the old `has` + `get` pair with identical output.
    const on = waiting.get(n);
    return (
      <>
        <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: 10, marginTop: 2, maxWidth: HIVE_LABEL_W }}>
          {n}
        </Text>
        {on !== undefined && (
          <Text numberOfLines={1} style={{ color: colors.statusWarning, fontSize: 9, maxWidth: HIVE_LABEL_W }}>
            → @{on}
          </Text>
        )}
      </>
    );
  };
  const card = useMemo(
    () => ({ margin: 6, padding: 12, borderRadius: 16, borderWidth: 2, backgroundColor: colors.surface1, alignItems: "center" } as const),
    [colors.surface1],
  );
  const hero = (n: string, phase: Phase | undefined, height: number) => (
    <Pressable key={n} accessibilityRole="button" accessibilityLabel={`${n}, ${phase ?? "not yet active"}, show posts`} onPress={() => onFocus(n)}>
      <Character
        art={art}
        colors={colors}
        name={n}
        coordinator={coordinator}
        state={phase ?? null}
        needsYou={needsYou.has(n)}
        alert={alerts.has(n)}
        height={height}
        dim={phase === "done"}
      />
    </Pressable>
  );
  return (
    <View style={{ padding: 16, alignItems: "center", overflow: "hidden" }}>
      {beds?.camp && (
        <Image
          accessibilityIgnoresInvertColors
          source={{ uri: beds.camp.uri }}
          resizeMode="cover"
          style={{ position: "absolute", left: 0, right: 0, top: 0, bottom: 0, opacity: 0.35 }}
        />
      )}
      <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "center" }}>
        {threads.map((t) => {
          // An empty thread (total 0) is not done: 0 === 0 would celebrate it with a chest.
          const complete = t.total > 0 && t.done === t.total;
          return (
          <View key={t.id} style={{ ...card, width: HIVE_CARD_W, borderColor: complete ? colors.foregroundMuted : colors.statusSuccess }}>
            <View style={{ flexDirection: "row", alignItems: "center" }}>
              {complete && chest && <Sprite sheet={chest} height={22} label="Treasure chest" />}
              <Text numberOfLines={1} style={{ color: colors.foreground, fontWeight: "700", marginLeft: complete ? 6 : 0, flexShrink: 1 }}>
                {t.title}
              </Text>
              <Text style={{ color: colors.foregroundMuted, fontSize: 12, marginLeft: 6 }}>
                {t.done}/{t.total}
              </Text>
            </View>
            <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "center", marginTop: 8 }}>
              {(() => {
                const shown = t.names.length <= GROUP_PREVIEW ? t.names.length : GROUP_PREVIEW;
                const rows: React.ReactNode[] = [];
                for (let k = 0; k < shown; k++) {
                  const n = t.names[k]!;
                  rows.push(
                    <View key={n} style={{ width: HIVE_LABEL_W, alignItems: "center", marginBottom: 6 }}>
                      {hero(n, phases.get(n), 40)}
                      {label(n)}
                    </View>,
                  );
                }
                return rows;
              })()}
              {t.names.length > GROUP_PREVIEW && <Text style={{ color: colors.foregroundMuted, alignSelf: "center" }}>+{t.names.length - GROUP_PREVIEW}</Text>}
            </View>
          </View>
          );
        })}
        {groups.map((g) => {
          const names = looseByPhaseMap[g.phase];
          if (names.length === 0) return null;
          return (
            <View key={g.phase} style={{ ...card, width: HIVE_CARD_W, borderColor: g.color }}>
              <View style={{ flexDirection: "row", alignItems: "center" }}>
                {g.phase === "done" && chest && <Sprite sheet={chest} height={22} label="Treasure chest" />}
                <Text style={{ color: colors.foreground, fontWeight: "700", marginLeft: g.phase === "done" ? 6 : 0 }}>{g.title}</Text>
                <Text style={{ color: colors.foregroundMuted, fontSize: 12, marginLeft: 6 }}>{names.length}</Text>
              </View>
              <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "center", marginTop: 8 }}>
                {(() => {
                  const shown = names.length <= GROUP_PREVIEW ? names.length : GROUP_PREVIEW;
                  const rows: React.ReactNode[] = [];
                  for (let k = 0; k < shown; k++) {
                    const n = names[k]!;
                    rows.push(
                      <View key={n} style={{ width: HIVE_LABEL_W, alignItems: "center", marginBottom: 6 }}>
                        {hero(n, g.phase, 40)}
                        {label(n)}
                      </View>,
                    );
                  }
                  return rows;
                })()}
                {names.length > GROUP_PREVIEW && (
                  <Text style={{ color: colors.foregroundMuted, alignSelf: "center" }}>+{names.length - GROUP_PREVIEW}</Text>
                )}
              </View>
            </View>
          );
        })}
      </View>
      <View style={{ ...card, width: HIVE_CARD_W, padding: 16, borderColor: colors.accent }}>
        {art?.campfire && (
          <View style={{ position: "absolute", left: 16, bottom: 14 }}>
            <Sprite sheet={art.campfire} height={36} label="Campfire" />
          </View>
        )}
        {hero(coordinator, phases.get(coordinator), 64)}
        <Text style={{ color: colors.foreground, fontWeight: "700", marginTop: 8 }}>@{coordinator}</Text>
        <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
          {done} of {total} {tasks ? "tasks " : ""}done
        </Text>
      </View>
    </View>
  );
});

interface HiveThread {
  readonly id: string;
  readonly title: string;
  readonly done: number;
  readonly total: number;
  readonly names: readonly string[];
}

/** One-pass loose-worker buckets for Hive: workers excludes the coordinator, doneCount
 * counts done among workers, and threaded members land in no bucket. Pure so the
 * optimization's output proof can rerun against the old filter-per-group form. */
export function hiveBuckets(
  phases: ReadonlyMap<string, Phase>,
  coordinator: string,
  threads: readonly { readonly names: readonly string[] }[],
): { byPhase: Record<Phase, string[]>; workers: number; doneCount: number } {
  // Same membership as `new Set(threads.flatMap((t) => t.names))`, filled in one pass
  // instead of two arrays (the flatMap result plus the Set copy) per call.
  // No speed-up figure is claimed (call-count only; no interleaved base kept).
  const threaded = new Set<string>();
  for (const t of threads) for (const n of t.names) threaded.add(n);
  const byPhase: Record<Phase, string[]> = { working: [], waiting: [], done: [] };
  let workers = 0;
  let doneCount = 0;
  for (const [n, p] of phases) {
    if (n === coordinator) continue;
    workers++;
    if (p === "done") doneCount++;
    if (!threaded.has(n)) byPhase[p].push(n);
  }
  return { byPhase, workers, doneCount };
}

interface Point {
  readonly x: number;
  readonly y: number;
}

/** Shared dummy edge for waits: Mentions draws them through Line (count 1, viaAll, same tone),
 *  so one frozen object keeps Line's memo bailout across renders instead of a fresh literal per wait. */
const WAIT_EDGE: Edge = Object.freeze({ from: "", to: "", count: 1, viaAll: true, fresh: false });

export const Line = memo(function Line({ colors, a, b, edge, tone }: { colors: Colors; a: Point; b: Point; edge: Edge; tone?: string | undefined }) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  // Exact zero-skip before the root: dx/dy both 0 (incl. -0) means len 0 < 1, so no
  // drawable bar; NaN/Infinity dx/dy still fall through to the hypot guard below.
  if (dx === 0 && dy === 0) return null;
  const len = Math.hypot(dx, dy);
  // Non-finite len (a NaN point, or dx/dy overflowed to Infinity) has no
  // drawable bar, and `len < 1` is false for both, so guard explicitly.
  if (!Number.isFinite(len) || len < 1) return null;
  const angle = Math.atan2(dy, dx);
  // count <= 0 or NaN would make log2 -Infinity/NaN and the bar height negative/NaN; counts are >= 1 from edgesOf.
  // A fractional count in (0, 1) (corrupt input) would make log2 negative and the
  // height <= 0 (0.5 -> 0, invisible); clamp the log argument to >= 1 so height >= 1.
  const thick = edge.viaAll ? 1 : Math.min(1 + Math.log2(edge.count >= 1 ? edge.count : 1), 5);
  // The label renders the count verbatim, so it takes the same sane lane as thick:
  // counts are whole numbers >= 1 from edgesOf, and a corrupt count (Infinity, 1e308,
  // 2.5) rendered literally ("Infinity", "1e+308") while thick was already clamped.
  // A finite count floors; a non-finite count shows no label. Past MAX_SAFE_INTEGER
  // the floored double is not an exact count (1e21 shows as "1e+21" and adjacent
  // counts collapse), so those take the no-label lane too, like shownCount.
  const labelCount = Number.isSafeInteger(edge.count) ? edge.count : Number.isFinite(edge.count) && Math.floor(edge.count) <= Number.MAX_SAFE_INTEGER ? Math.floor(edge.count) : 0;
  const color = tone ?? (edge.fresh ? colors.accent : colors.foregroundMuted);
  // Arrowhead and count sit at 75% so the two directions of a pair stay apart.
  // Affine form a*(1-t)+b*t, not a+dx*t: opposite-sign extremes (-1e308 -> 1e308)
  // make dx overflow to Infinity and the head -Infinity, while each weighted
  // endpoint stays finite and the sum lands between them (len above already
  // guards a truly non-finite span).
  const head = { x: a.x * 0.25 + b.x * 0.75, y: a.y * 0.25 + b.y * 0.75 };
  return (
    <>
      <View
        pointerEvents="none"
        style={{
          position: "absolute",
          // Midpoint as a + d/2, not (a + b) / 2: two finite points past
          // MAX/2 (a corrupt huge layout width) sum to Infinity pre-halving.
          left: a.x + dx / 2 - len / 2,
          top: a.y + dy / 2 - thick / 2,
          width: len,
          height: thick,
          // Via-@all edges are a dashed border; named mentions a solid bar.
          ...(edge.viaAll ? { borderTopWidth: 1, borderStyle: "dashed", borderColor: color } : { backgroundColor: color }),
          opacity: tone || edge.fresh ? 1 : edge.viaAll ? 0.35 : 0.45,
          transform: [{ rotate: `${angle}rad` }],
        }}
      />
      <Text
        pointerEvents="none"
        style={{ position: "absolute", left: head.x - 5, top: head.y - 8, color, fontSize: 10, transform: [{ rotate: `${angle}rad` }] }}
      >
        ▶
      </Text>
      {labelCount > 1 && !edge.viaAll && (
        <Text pointerEvents="none" style={{ position: "absolute", left: head.x + 6, top: head.y - 6, color: colors.foreground, fontSize: 10 }}>
          {labelCount}
        </Text>
      )}
    </>
  );
});

/**
 * Mentions node layout, pure so the hoisted-constants cut can be proved against the
 * pre-hoist per-node expressions (see tests/native.test.ts): ring positions, row
 * positions and the container height all derive from `visible` and the layout width.
 */
export function mentionsLayout(
  order: readonly string[],
  hideInactive: boolean,
  phases: ReadonlyMap<string, Phase>,
  width: number,
): { names: string[]; pos: Map<string, Point>; height: number } {
  // One indexed pass builds `visible` and places nodes: the old filter allocated
  // a second array and forEach paid a closure call per node. Index expressions
  // are verbatim (o.length is the pre-filter count the ring divides by).
  const visible: string[] = [];
  for (let i = 0; i < order.length; i++) {
    const n = order[i]!;
    if (i === 0 || !hideInactive || phases.get(n) !== "done") visible.push(n);
  }
  const w = Number.isFinite(width) && width > 0 ? width : 0;
  const cols = Math.max(2, Math.min(visible.length - 1, Math.floor(w / (NODE_W + 12))));
  const map = new Map<string, Point>();
  const ring = visible.length <= RING_MAX;
  const rx = Math.max(NODE_W / 2, w / 2 - NODE_W / 2 - RING_PAD);
  const cx = w / 2;
  const cy = TOP + RING_H / 2;
  const ry = RING_H / 2;
  const cell = ring ? 0 : w / cols;
  let maxY = TOP;
  if (ring) {
    // Ring lane: per-node expressions verbatim, only the loop-invariant branch
    // and constants (`-PI/2`, `2*PI`, `TOP + RING_H/2`, `RING_H/2`, `w/2`) hoisted
    // outside; `a` is still `-Math.PI / 2 + (2 * Math.PI * i) / visible.length`
    // per node, so cos/sin arguments and bits are unchanged.
    const base = -Math.PI / 2;
    const twoPi = 2 * Math.PI;
    for (let i = 0; i < visible.length; i++) {
      const a = base + (twoPi * i) / visible.length;
      const y = cy + ry * Math.sin(a);
      map.set(visible[i]!, { x: cx + rx * Math.cos(a), y });
      if (y > maxY) maxY = y;
    }
  } else if (visible.length > 0) {
    // Row lane: the coordinator cell is placed once; every later node steps
    // `col`/`row` incrementally instead of `%`/`floor` per node. The y
    // expression `TOP + ROW_GAP * (row + 1) + (col % 2) * (ROW_GAP / 4)` and
    // the x expression `cell * col + cell / 2` are kept verbatim, so bits match.
    map.set(visible[0]!, { x: cx, y: TOP });
    maxY = TOP;
    // Row-lane constants hoisted once: same divisions, same x/y bits.
    const halfCell = cell / 2;
    const quarterGap = ROW_GAP / 4;
    let col = 0;
    let row = 0;
    for (let i = 1; i < visible.length; i++) {
      const y = TOP + ROW_GAP * (row + 1) + (col % 2) * quarterGap;
      map.set(visible[i]!, { x: cell * col + halfCell, y });
      if (y > maxY) maxY = y;
      col++;
      if (col === cols) {
        col = 0;
        row++;
      }
    }
  }
  const h = maxY + NODE_H + TOP;
  return { names: visible, pos: map, height: h };
}

/**
 * Resolved Mentions lines: each kept edge carries its endpoint points and its React key,
 * built once per layout/edge change instead of re-looked-up (two `pos.get`s, a fresh key
 * string and, for waits, a fresh edge object) on every render. Waits carry the shared
 * frozen WAIT_EDGE, not a per-wait literal: `Line` never reads edge.from/to, so the dummy
 * keeps its memo bailout across renders. Pure so the cut can be
 * proved against the old inline forms; entries whose endpoints are absent are dropped
 * exactly as before (`a && b ? ... : null`), order preserved.
 */
export function resolvedLines(
  edges: readonly Edge[],
  waits: readonly { readonly from: string; readonly to: string }[],
  pos: ReadonlyMap<string, Point>,
): readonly { readonly key: string; readonly a: Point; readonly b: Point; readonly edge: Edge; readonly wait: boolean }[] {
  const out: { key: string; a: Point; b: Point; edge: Edge; wait: boolean }[] = [];
  for (const e of edges) {
    const a = pos.get(e.from);
    const b = pos.get(e.to);
    if (a && b) out.push({ key: `${e.from}>${e.to}${e.viaAll ? "*" : ""}`, a, b, edge: e, wait: false });
  }
  for (const w of waits) {
    const a = pos.get(w.from);
    const b = pos.get(w.to);
    if (a && b)
      out.push({
        key: `wait:${w.from}>${w.to}`,
        a,
        b,
        // Shipped dummy edge (HEAD): Line never reads edge.from/to, so one frozen
        // shared object keeps its memo bailout across renders and rebuilds.
        edge: WAIT_EDGE,
        wait: true,
      });
  }
  return out;
}

const Mentions = memo(function Mentions({
  colors,
  order,
  edges,
  phases,
  hideInactive,
  allSent,
  alerts,
  waits,
  art,
  coordinator,
  onFocus,
}: {
  colors: Colors;
  order: readonly string[];
  edges: readonly Edge[];
  /** Live "waiting on" pairs, drawn as amber dashed arrows. */
  waits: readonly { readonly from: string; readonly to: string }[];
  phases: ReadonlyMap<string, Phase>;
  hideInactive: boolean;
  allSent: ReadonlyMap<string, number>;
  alerts: ReadonlySet<string>;
  art: Art;
  coordinator: string;
  onFocus: (name: string) => void;
}) {
  const [width, setWidth] = useState(0);
  const { names, pos, height } = useMemo(() => mentionsLayout(order, hideInactive, phases, width), [order, hideInactive, phases, width]);
  // Resolved once per layout/edge change: the lines keep stable endpoint points, keys and
  // (for waits) the shared WAIT_EDGE across renders, so memo'd `Line`s skip unchanged edges
  // instead of re-rendering on a fresh wait-edge object every frame.
  const lines = useMemo(() => resolvedLines(edges, waits, pos), [edges, waits, pos]);
  return (
    <View
      onLayout={(e: LayoutChangeEvent) => {
        const w = e.nativeEvent.layout.width;
        setWidth((prev) => (prev === w ? prev : w));
      }}
      style={{ height, margin: 8 }}
    >
      {width > 0 &&
        lines.map((l) => (
          <Line
            key={l.key}
            colors={colors}
            a={l.a}
            b={l.b}
            // resolvedLines already stores WAIT_EDGE on waits (edge.from/to unread by
            // Line), so l.edge is already the shared memo-stable object for waits.
            edge={l.edge}
            tone={l.wait ? colors.statusWarning : undefined}
          />
        ))}
      {width > 0 &&
        names.map((n) => {
          const p = pos.get(n);
          if (!p) return null;
          const phase = phases.get(n);
          const broadcasts = allSent.get(n) ?? 0;
          return (
            <Pressable
              key={n}
              accessibilityRole="button"
              accessibilityLabel={`${n}, ${phase ?? "not yet active"}${broadcasts ? `, ${broadcasts} @all posts` : ""}, show posts`}
              onPress={() => onFocus(n)}
              style={{
                position: "absolute",
                left: p.x - NODE_W / 2,
                top: p.y - NODE_H / 2,
                width: NODE_W,
                height: NODE_H,
                borderRadius: NODE_H / 2,
                borderWidth: 1,
                borderStyle: phase === "working" ? "solid" : "dashed",
                borderColor: phase === "working" ? colors.statusSuccess : colors.border,
                backgroundColor: colors.surface1,
                flexDirection: "row",
                alignItems: "center",
                paddingHorizontal: 6,
                opacity: phase === "done" || phase === undefined ? 0.5 : 1,
              }}
            >
              {phase || n === coordinator ? (
                <Character art={art} colors={colors} name={n} coordinator={coordinator} state={phase ?? null} alert={alerts.has(n)} height={26} />
              ) : (
                <Avatar colors={colors} name={n} size={20} />
              )}
              <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: 12, marginLeft: 6, flex: 1 }}>
                {n}
              </Text>
              {broadcasts > 0 && (
                <Text
                  style={{
                    position: "absolute",
                    right: 10,
                    top: -9,
                    paddingHorizontal: 4,
                    borderRadius: 4,
                    backgroundColor: colors.surface0,
                    color: colors.accent,
                    fontSize: 10,
                    fontWeight: "700",
                  }}
                >
                  @all {broadcasts}
                </Text>
              )}
            </Pressable>
          );
        })}
    </View>
  );
});

interface GraphProps {
  readonly swarmId: string;
  readonly colors: Colors;
  readonly coordinator: string;
  readonly members: readonly Member[];
  readonly posts: readonly Post[];
  readonly model: BoardModel;
  readonly art: Art;
  readonly onFocus: (name: string) => void;
}

/**
 * `Swarm` passes a fresh `onFocus` closure on every subscription update; skip re-rendering `Graph` when
 * its data, theme and art did not change. The callback reaches presses through the non-memo wrapper
 * below: a memo bailout never runs `Graph`'s body or effects, so an in-`Graph` ref would stay frozen
 * at the first closure for any caller whose closure captures render state.
 */
export function graphPropsEqual(prev: GraphProps, next: GraphProps): boolean {
  return (
    prev.swarmId === next.swarmId &&
    prev.colors === next.colors &&
    prev.art === next.art &&
    prev.coordinator === next.coordinator &&
    prev.members === next.members &&
    prev.posts === next.posts &&
    prev.model === next.model
  );
}

/** Internal props: the wrapper swaps the caller's `onFocus` for its stable ref forwarder. */
type GraphInnerProps = Omit<GraphProps, "onFocus"> & { readonly onFocus: (name: string) => void };

/**
 * Sheet classes the default Hive view draws beyond the roster the swarm screen
 * already fetched: thread owners (Hive hero-draws each thread's owners, who may be
 * non-roster, e.g. a narrator workstream owner), plus coordinator and members.
 * Poster-only classes, senders who are neither roster nor owners, draw only in
 * Mentions, so they stay off the Hive paint: up to every remaining class
 * (19 classes, ~199 KB of base64 data-URI text in all, by construction from
 * server/art.ts) on a swarm whose posters span them.
 * Same walk as `characterSheets([coordinator, ...members, ...owners], coordinator)`.
 */
export function hiveSheetNames(
  coordinator: string,
  members: readonly Member[],
  threads: readonly { readonly tasks: readonly { readonly owners: readonly string[] }[] }[],
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const saturated = CHARACTERS.length + 1;
  // No seenNames gate: characterFor is already memoized in shared/cast.ts, so a
  // repeat name costs one existing Map lookup there; a second per-name Set here
  // duplicated that lookup on every occurrence (and held every distinct ghost
  // name the board can name). Saturation still stops the walk below.
  const visit = (n: string) => {
    const c = characterFor(n, coordinator);
    if (!seen.has(c)) {
      seen.add(c);
      out.push(c);
    }
  };
  visit(coordinator);
  for (const m of members) {
    if (out.length >= saturated) return out;
    visit(m.name);
  }
  for (const t of threads) {
    for (const task of t.tasks) {
      if (out.length >= saturated) return out;
      for (const o of task.owners) {
        if (out.length >= saturated) return out;
        visit(o);
      }
    }
  }
  return out;
}

/** Sheet classes Graph draws beyond the roster Swarm already fetched: every post sender (the Mentions ring hero-draws senders even when no roster member matches).
 * Same walk as `characterSheets([coordinator, ...members, ...posts], coordinator)` — coordinator,
 * then members in order, then senders in order, first class per name wins — without building the
 * intermediate name arrays the spread/map form allocated per call. */
export function graphSheetNames(
  coordinator: string,
  members: readonly Member[],
  posts: readonly Post[],
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  // Every class is a CHARACTERS entry or "commander": once all are collected the walk
  // can stop instead of characterFor-ing every remaining post sender on posts+members.
  const saturated = CHARACTERS.length + 1;
  // No seenNames gate: characterFor is already memoized in shared/cast.ts, so a
  // repeat sender costs one existing Map lookup there per post. The useMemo caller
  // re-walks every post on each posts-identity change (every live tick), so on an
  // unsaturated board that Map lookup was already the floor; a second per-name Set
  // here duplicated it on every post (and held every distinct ghost name the board
  // can name — up to the 6,000-post board cap). First-seen order and the saturation
  // stop below are unchanged.
  const visit = (n: string) => {
    const c = characterFor(n, coordinator);
    if (!seen.has(c)) {
      seen.add(c);
      out.push(c);
    }
  };
  visit(coordinator);
  for (const m of members) {
    if (out.length >= saturated) return out;
    visit(m.name);
  }
  for (const p of posts) {
    if (out.length >= saturated) break;
    visit(p.from);
  }
  return out;
}

const GraphInner = memo(function GraphInner({
  swarmId,
  colors,
  coordinator,
  members,
  posts,
  model,
  art: rosterArt,
  onFocus,
}: GraphInnerProps) {
  const [mode, setMode] = useState<Mode>("hive");
  // Poster-only sheets load only in Mentions, the view that draws senders: Hive (the
  // default) hero-draws the roster and thread owners only, so fetching every sender's
  // sheet at Graph mount sent up to ~199 KB of base64 data-URI text (19 classes,
  // by construction from server/art.ts) for heroes Hive never paints.
  // Until a sheet lands its hero keeps the letter avatar (Character's fallback), and
  // roster sheets already in the per-sheet cache are served from memory. Only missing
  // sheets go on the wire, and the merge keeps `art` identity until a new sheet lands.
  const graphSheets = useMemo(
    () =>
      mode === "mentions"
        ? graphSheetNames(coordinator, members, posts)
        : hiveSheetNames(coordinator, members, model.threads),
    [mode, coordinator, members, posts, model.threads],
  );
  const fetched = useArt(true, graphSheets);
  const art: Art = useMemo(() => {
    if (!fetched) return rosterArt;
    let merged: Record<string, (typeof fetched)[string]> | undefined;
    for (const [name, sheet] of Object.entries(fetched)) {
      if (rosterArt?.[name] === sheet) continue;
      merged ??= { ...rosterArt };
      merged[name] = sheet;
    }
    return merged ?? rosterArt;
  }, [fetched, rosterArt]);
  // The camp backdrop draws only behind Hive, so it loads only once Graph mounts (cached after).
  const beds = useBeds(mode === "hive", ["camp"]);
  const exportGif = useMutation({ mutationFn: useRpc(exportGifRpc) });
  // isPending only updates on re-render, so a second tap in the same frame would pass the check
  // below and start a duplicate export; claim the export synchronously instead (claimGifExport:
  // promise-finally release rides unmount, sync throw releases and names itself).
  const exporting = useRef(false);
  // `onFocus` here is the wrapper's stable forwarder, already memo-safe: Hive/Mentions
  // press through it directly, with no ref to publish (a memo bailout would never run one).
  const handleFocus = onFocus;
  const [cursor, setCursor] = useState<number | null>(null);
  const [hideInactive, setHideInactive] = useState(false);
  const [expandAll, setExpandAll] = useState(false);
  // Count of posts in the shown prefix, clamped exactly as slice(0, cursor)
  // clamps (negative/NaN -> 0, fractional -> truncated, past end -> length):
  // every prefix walk below takes this bound over `posts` directly, so a
  // replay step no longer copies the prefix array (`posts.slice(0, cursor)`)
  // only for each pass to re-scan it — O(cursor) copy per step on top of the
  // O(cursor) passes. The library passes (phasesOf/edgesOf/allCounts in
  // shared/replay.ts) take the same prefix as a bounded walk for that reason;
  // their unclipped forms stay the reference the tests pin.
  const shownLimit =
    cursor === null ? posts.length : Math.min(posts.length, Math.max(0, Math.trunc(cursor) || 0));
  // Narrators and monitors report on the swarm; like agy, the graph leaves them out.
  // One pass per members change builds crew/support plus the shared member
  // index for the live/replay phase derivations (support/crewNames were three
  // scans + three arrays; the index was a fourth roster scan): the roster is
  // read once, each output verbatim from its old loop.
  const { support, crewNames, memberByName } = useMemo(() => {
    const support = new Set<string>();
    const crewNames: string[] = [];
    const byName = new Map<string, Member>();
    for (const m of members) {
      byName.set(m.name, m);
      if (m.support) support.add(m.name);
      else crewNames.push(m.name);
    }
    return { support, crewNames, memberByName: byName };
  }, [members]);
  // Live view also lists members who never posted or were never mentioned.
  // Single pass over the appearance order (appearanceOrder inlines its Set): a
  // support name never enters the result, and crew names append in roster order
  // exactly as the old dedupe-then-filter did. appearanceOrder skips `via`
  // recipients, as before; `via` names still draw via edges resolved in Mentions.
  // Live form fuses order + phases into the one pass below: a live phase is
  // `livePhase(memberByName.get(n))` per order name (presence-gated), so the
  // fused push sets it in the same iteration order the separate phases pass
  // used. Replay keeps the two-step form ({ order, phases: phasesOf(...) }).
  const { order, livePhases } = useMemo(() => {
    const seen = new Set<string>([coordinator]);
    const out: string[] = [];
    const phases = cursor === null ? new Map<string, Phase>() : null;
    const pushNew = (n: string) => {
      if (seen.has(n)) return;
      seen.add(n);
      if (support.has(n)) return;
      out.push(n);
      const m = memberByName.get(n);
      if (m) phases?.set(n, livePhase(m));
    };
    if (support.has(coordinator)) seen.delete(coordinator);
    else {
      out.push(coordinator);
      const m = memberByName.get(coordinator);
      if (m) phases?.set(coordinator, livePhase(m));
    }
    // Index walk over the prefix bound: identical from/to sequence to
    // iterating posts.slice(0, cursor), without depending on that array.
    for (let pi = 0; pi < shownLimit; pi++) {
      const p = posts[pi]!;
      pushNew(p.from);
      for (const n of p.to) pushNew(n);
    }
    if (cursor === null) for (const n of crewNames) pushNew(n);
    return { order: out, livePhases: phases };
  }, [coordinator, crewNames, support, shownLimit, posts, cursor, memberByName]);
  const phases = useMemo(() => {
    if (cursor === null) return livePhases!;
    const out = new Map<string, Phase>();
    // Replay: one pass over the prefix for every name, not one scan per member per step
    // (stepping the cursor re-runs this, so members x posts here is O(n^2) scrubbing).
    // Bounded backward walk over posts[0..shownLimit): the same settle rule as
    // shared/replay's phasesOf (first event scanning back settles a name; an
    // @all post settles every still-unresolved name but its sender), so the
    // verdicts match phasesOf(order, posts.slice(0, shownLimit)) exactly.
    const replayed = replayPhasesOf(order, posts, shownLimit);
    // One lookup per name: a settled phase is never undefined, so `get` alone
    // decides membership in `replayed`; `memberByName.has` + `get` was two
    // hash lookups per order name per replay step for the same verdict on
    // roster names (a settled non-roster name still needs the roster test,
    // done once here off the settled hit instead of every name).
    for (const n of order) {
      const p = replayed.get(n);
      if (p && memberByName.get(n) !== undefined) out.set(n, p);
    }
    return out;
  }, [memberByName, order, posts, shownLimit, cursor, livePhases]);
  // Mentions-only aggregates: in Hive they are never read (Hive consumes threads/phases, Mentions consumes edges/allSent), so the Hive lane skips the bounded prefix scans instead of building discarded edge/count structures per posts update. Mode switch recomputes with `mode` in deps.
  // One bounded prefix pass builds both Mentions aggregates (edges + @all counts):
  // two memos over the same prefix scanned posts twice per step/tick in Mentions.
  const mentionsAggregates = useMemo(
    () =>
      mode === "mentions"
        ? replayEdgesAndCounts(posts, shownLimit, expandAll, crewNames)
        : { edges: EMPTY_EDGES, counts: EMPTY_COUNTS },
    [posts, shownLimit, expandAll, crewNames, mode],
  );
  const edges = mentionsAggregates.edges;
  const allSent = mentionsAggregates.counts;
  // Live only: a replayed past has no pending questions or alerts. One pass fills both
  // sets instead of two filter+map scans (same membership, no intermediate arrays).
  const { needsYou, alerts } = useMemo(() => {
    // Replay: shared guarded empties, so steps keep Hive/Mentions memo identity
    // instead of two fresh Sets per cursor move (same empty membership).
    if (cursor !== null) return { needsYou: EMPTY_NEEDS_YOU, alerts: EMPTY_ALERTS };
    const needsYou = new Set<string>();
    const alerts = new Set<string>();
    for (const m of members) {
      if (m.needsYou) needsYou.add(m.name);
      if (m.alert) alerts.add(m.name);
    }
    return { needsYou, alerts };
  }, [members, cursor]);
  // One pass builds both views of the waiting map; the old chain spread the Map
  // into an array, mapped it to objects, then mapped again into the reverse Map.
  // A replay step (cursor !== null) draws no waits, so it shares one empty list.
  const { waits, waitingOn } = useMemo(() => {
    // Frozen shared empties: replay steps change `cursor`, so a fresh []/Map per step only
    // allocated and defeated Mentions/Hive memo identity for no benefit.
    if (cursor !== null) return { waits: EMPTY_WAITS, waitingOn: EMPTY_WAITING_ON };
    const waits: { from: string; to: string }[] = [];
    const waitingOn = new Map<string, string>();
    for (const [from, w] of model.waiting) {
      waits.push({ from, to: w.on });
      waitingOn.set(from, w.on);
    }
    return { waits, waitingOn };
  }, [model, cursor]);
  // Hive-only: Mentions never reads `threads`, so skip the per-task/owner scan there (live) as well as in replay.
  const threads = useMemo(
    () =>
      cursor === null && mode === "hive"
        ? model.threads.map((t) => {
            // One pass per thread: done count and owner dedupe without a filtered
            // temp array and a flatMap array (owners deduped in first-seen order).
            let done = 0;
            const seen = new Set<string>();
            const names: string[] = [];
            for (const x of t.tasks) {
              if (x.state === "done") done++;
              for (const o of x.owners) {
                if (seen.has(o)) continue;
                seen.add(o);
                if (o !== coordinator && !support.has(o)) names.push(o);
              }
            }
            return { id: t.id, title: t.title, done, total: t.tasks.length, names };
          })
        : EMPTY_THREADS,
    [model, cursor, coordinator, support, mode],
  );
  // ReplayBar indexes `posts` directly for the current step's stamps
  // (replayStepDelay): mapping every post's time per posts-identity change
  // allocated an O(posts) string array whose only indexed slots were two.
  const times = posts;
  const taskCounts = useMemo(() => {
    if (cursor !== null || !model.tasks.length) return null;
    let done = 0;
    for (const t of model.tasks) if (t.state === "done") done++;
    return { done, total: model.tasks.length };
  }, [cursor, model.tasks]);
  const last = shownLimit > 0 ? posts[shownLimit - 1] : undefined;
  // Frame-constant for a given shown prefix: parseTime runs only when posts or
  // the replay cursor changes, not on every render that reaches this line.
  const span = useMemo(
    () => (posts[0] && last ? fmtSpan(parseTime(last.time) - parseTime(posts[0]!.time)) : ""),
    [posts, last],
  );
  // Replay caption for the shown prefix's last post: the recipient join and the
  // whitespace collapse run only when the step (or the posts array) changes, not
  // on every render that reaches the caption while replay is paused on a step.
  // Expressions are verbatim from the JSX they replace.
  const caption = useMemo(
    () =>
      cursor !== null && last
        ? {
            head: `#${last.seq} @${last.from}${last.to.length || last.all ? ` → ${[...(last.all ? ["all"] : []), ...last.to].map((t) => `@${t}`).join(" ")}` : ""}: `,
            text: replayCaptionText(last.text),
          }
        : null,
    [cursor, last],
  );
  // Legend triples verbatim (legendItems); memoized on the three color identities
  // so data-only re-renders reuse the array instead of rebuilding it per render.
  const legend = useMemo(() => legendItems(colors), [colors.statusSuccess, colors.statusWarning, colors.accent]);

  return (
    <ScrollView style={{ flex: 1 }}>
      <ReplayBar colors={colors} times={times} cursor={cursor} setCursor={setCursor} />
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", padding: 12 }}>
        <Text style={{ color: colors.foreground, fontWeight: "700", marginRight: 4 }}>{shownLimit} posts</Text>
        {span ? <Text style={{ color: colors.foregroundMuted, marginRight: 12 }}>over {span}</Text> : null}
        <View style={{ flex: 1 }} />
        <Chip
          colors={colors}
          label={exportGif.isPending ? "Exporting…" : "Export GIF"}
          onPress={() => {
            claimGifExport(exporting, () => exportGif.mutateAsync({ id: swarmId }));
          }}
        />
        {mode === "mentions" && (
          <>
            <Chip colors={colors} label="Expand @all" on={expandAll} onPress={() => setExpandAll((v) => !v)} />
            <Chip colors={colors} label="Hide inactive" on={hideInactive} onPress={() => setHideInactive((v) => !v)} />
          </>
        )}
        <Segmented colors={colors} value={mode} onChange={setMode} options={MODE_OPTIONS} />
      </View>
      {mode === "hive" ? (
        <Hive
          colors={colors}
          art={art}
          beds={beds}
          coordinator={coordinator}
          phases={phases}
          needsYou={needsYou}
          alerts={alerts}
          threads={threads}
          waiting={waitingOn}
          tasks={taskCounts}
          onFocus={handleFocus}
        />
      ) : (
        <Mentions
          colors={colors}
          art={art}
          coordinator={coordinator}
          order={order}
          edges={edges}
          phases={phases}
          hideInactive={hideInactive}
          allSent={allSent}
          alerts={alerts}
          waits={waits}
          onFocus={handleFocus}
        />
      )}
      {caption ? (
        <Text accessibilityLiveRegion="polite" numberOfLines={2} style={{ color: colors.foreground, paddingHorizontal: 12, paddingTop: 8 }}>
          <Text style={{ color: colors.foregroundMuted }}>{caption.head}</Text>
          {caption.text}
        </Text>
      ) : null}
      {exportGif.data || exportGif.error ? (
        <Text selectable style={{ color: exportGif.error ? colors.statusDanger : colors.foregroundMuted, paddingHorizontal: 12 }}>
          {exportGif.error ? `GIF export failed: ${errorText(exportGif.error)}` : `Saved ${exportGif.data?.path}`}
        </Text>
      ) : null}
      <View style={{ flexDirection: "row", flexWrap: "wrap", padding: 12 }}>
        {legend.map(([c, label]) => (
          <View key={label} style={{ flexDirection: "row", alignItems: "center", marginRight: 16 }}>
            <View style={{ width: 14, height: 2, backgroundColor: c, marginRight: 6 }} />
            <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>{label}</Text>
          </View>
        ))}
        {mode === "mentions" && waits.length > 0 && (
          <View style={{ flexDirection: "row", alignItems: "center", marginRight: 16 }}>
            <View style={{ width: 14, height: 0, borderTopWidth: 1, borderStyle: "dashed", borderColor: colors.statusWarning, marginRight: 6 }} />
            <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>Waiting on</Text>
          </View>
        )}
        {mode === "mentions" && expandAll && (
          <View style={{ flexDirection: "row", alignItems: "center", marginRight: 16 }}>
            <View style={{ width: 14, height: 0, borderTopWidth: 1, borderStyle: "dashed", borderColor: colors.foregroundMuted, marginRight: 6 }} />
            <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>Via @all</Text>
          </View>
        )}
        {keysLikely() && (
          <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>Space play/pause · ← → step · Home first · End live</Text>
        )}
      </View>
    </ScrollView>
  );
}, graphPropsEqual);

/**
 * Stable forwarder to the caller's latest `onFocus`, held in a ref-like box. Pure so the
 * memo-forwarding proof can rerun it without a renderer: swapping `ref.current` must redirect
 * presses either way, and an unchanged ref must keep the same closure identity.
 */
/* Replay caption paints two lines, so fold only the first 4096 raw chars: a huge post otherwise paid a whole-string scan + copy per replay step for text the 2-line clamp never shows. Head-only fold is a prefix of the whole fold (pinned in tests/markdown.test.ts). */
export const REPLAY_CAPTION_FOLD_MAX = 4096;
export function replayCaptionText(text: string): string {
  return text.length > REPLAY_CAPTION_FOLD_MAX ? text.slice(0, REPLAY_CAPTION_FOLD_MAX).replace(/\s+/g, " ") : text.replace(/\s+/g, " ");
}

/**
 * GIF-export claim/release around mutateAsync. Pure (flag box + launcher in)
 * so the sync-throw wedge reruns under test without a renderer. Release rides
 * the returned promise's finally: the mutation observer only fires per-call
 * callbacks while mounted, so unmounting mid-export dropped the callback and
 * left the flag set forever (a remount in the same tree position reuses the
 * ref). A launcher that throws synchronously (hostile thenable, detached
 * observer) never returns a promise to ride, so the claim is released and
 * the failure is named on console.error instead of swallowed silently. The
 * async rejection itself still lands in the mutation error state (rendered
 * as the GIF export failed line); the catch here only marks it handled so
 * claimGifExport owns release timing.
 */
export function claimGifExport(flag: { current: boolean }, launch: () => Promise<unknown>): boolean {
  if (flag.current) return false;
  flag.current = true;
  try {
    launch()
      .catch(() => {})
      .finally(() => {
        flag.current = false;
      });
  } catch (err) {
    flag.current = false;
    console.error(`graph: GIF export launch failed - export claim released, decides nothing: ${err instanceof Error ? err.message : String(err)}`);
  }
  return true;
}

export function latestFocusForwarder(ref: { current: (name: string) => void }): (name: string) => void {
  return (name: string) => ref.current(name);
}

/**
 * Non-memo wrapper: it renders on every parent update, so its effect publishes the latest
 * `onFocus` into the ref before the memoized inner graph bails out on equal data props.
 * The inner graph receives only the stable forwarder, so presses reach the newest closure
 * even on skipped renders. Publication is in an effect (as in keys.ts `useKeys`): a render
 * React discards must not change which closure a press in flight will invoke, and no press
 * can interleave between this commit and its effect.
 */
export function Graph(props: GraphProps) {
  const focusRef = useRef(props.onFocus);
  useCommitEffect(() => {
    focusRef.current = props.onFocus;
  });
  const forwardFocus = useMemo(() => latestFocusForwarder(focusRef), []);
  return <GraphInner {...props} onFocus={forwardFocus} />;
}
