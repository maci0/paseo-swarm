import { useRpc } from "@getpaseo/plugin/client";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import { useMutation } from "@tanstack/react-query";
import { memo, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Image, type LayoutChangeEvent, Platform, Pressable, Text, View } from "react-native";
import { type Member, type Post, errorText, exportGifRpc } from "../shared/swarm";
import { CHARACTERS, characterFor } from "../shared/cast";
import { Character, OnScreen, Sprite, useArt, useBeds, useSheet } from "./art";
import { type Art, Avatar, Chip, type Colors, Segmented, flagsLabel, fmtSpan, parseTime, performanceNow } from "./bits";
import { type Edge, type Phase, livePhase, phasesOf, stepDelay } from "../shared/replay";
import type { BoardModel } from "../shared/tasks";
import { keysLikely, useKeys } from "./keys";

const STEP_MS = 800;
/** With the text selector: iOS draws a bare ▶ as a blue emoji. */
const PLAY = "▶\uFE0E";
const SPEEDS = [0.5, 1, 2, 4, 8] as const;

let replayMonoWarned = false;
/** Milliseconds on the monotonic clock, or null (reported once) where there is none; replay then does not play. */
export function replayMonoNow(): number | null {
  const v = performanceNow();
  if (Number.isFinite(v)) return v;
  if (!replayMonoWarned) {
    replayMonoWarned = true;
    console.error("graph: performance.now unavailable, so the replay does not play");
  }
  return null;
}

/** Largest setTimeout delay (int32 ms, ~24.8 days); waits past it can never be armed in one shot. */
export const REPLAY_TIMEOUT_MAX_MS = 2_147_483_647;

/**
 * Clamps a replay wait for setTimeout, which fires a non-finite or over-int32 delay after 1 ms. The timer
 * callback re-checks the deadline, so a clamped wait re-arms instead of stepping early.
 */
export function replayTimeoutDelay(timeoutMs: number): number {
  return Number.isFinite(timeoutMs) ? Math.min(Math.max(Math.floor(timeoutMs), 0), REPLAY_TIMEOUT_MAX_MS) : REPLAY_TIMEOUT_MAX_MS;
}

/** The listed speed, or 1 for any other value. */
export function saneReplaySpeed(speed: number): (typeof SPEEDS)[number] {
  return SPEEDS.includes(speed as (typeof SPEEDS)[number]) ? (speed as (typeof SPEEDS)[number]) : 1;
}

/** The next listed speed in the cycle; an unlisted speed counts as 1. */
export function nextReplaySpeed(speed: number): (typeof SPEEDS)[number] {
  const at = SPEEDS.indexOf(speed as (typeof SPEEDS)[number]);
  const saneAt = at === -1 ? SPEEDS.indexOf(1) : at;
  return SPEEDS[(saneAt + 1) % SPEEDS.length] ?? 1;
}

/**
 * Fill percent of the replay bar, 0 to 100. The cursor can sit past the end for one render after the posts
 * shrink. An empty timeline reads empty.
 */
export function replayProgressPct(at: number, total: number): number {
  if (!Number.isFinite(total) || total <= 0) return at > 0 ? 100 : 0;
  if (!Number.isFinite(at)) return at > 0 ? 100 : 0;
  return Math.min(100, Math.max(0, (at / total) * 100));
}

/**
 * Milliseconds to wait before stepping to post `at`: STEP_MS / speed, or with `realGaps` the clamped real gap
 * before that post.
 */
export function replayStepDelay(
  times: readonly string[] | readonly Post[],
  at: number,
  speed: number,
  realGaps: boolean,
): number {
  const saneSpeed = saneReplaySpeed(speed);
  const stepMs = STEP_MS / saneSpeed;
  if (!realGaps || !Number.isInteger(at) || at <= 0 || at >= times.length) return stepMs;
  const prev = times[at - 1];
  const next = times[at];
  return stepDelay(typeof prev === "string" ? prev : prev?.time, typeof next === "string" ? next : next?.time, saneSpeed);
}

/**
 * Whether the step scheduled for `scheduledAt + delayMs` is due at `now`, and if not, how long to wait (ms).
 * The same delay resumes the original deadline, so live updates that only change `posts` do not restart the
 * clock; a changed delay (speed, pacing, times) starts in full.
 */
export function replayStepDue(
  scheduledAt: number,
  delayMs: number,
  now: number,
  nextDelayMs: number,
): { readonly due: boolean; readonly remainingMs: number } {
  // NaN is due now: setTimeout would fire it on the next tick anyway.
  if (Number.isNaN(nextDelayMs)) return { due: true, remainingMs: 0 };
  if (nextDelayMs !== delayMs) {
    if (!(nextDelayMs > 0)) return { due: true, remainingMs: 0 };
    return { due: false, remainingMs: nextDelayMs };
  }
  const remainingMs = scheduledAt + delayMs - now;
  return Number.isNaN(remainingMs) || remainingMs <= 0 ? { due: true, remainingMs: 0 } : { due: false, remainingMs };
}

/** The deadline of the step in flight, kept across effect re-runs. */
interface ReplayStepRecord {
  readonly at: number;
  readonly scheduledAt: number;
  readonly delayMs: number;
}

/**
 * Arms or resumes the timer for the step to `at`. The caller stores `record` and passes it back on the next
 * run.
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
  const freshDelayMs = stepDelayMs > 0 ? stepDelayMs : 0;
  return { record: { at, scheduledAt: now, delayMs: freshDelayMs }, timeoutMs: freshDelayMs };
}

/**
 * The post index under a press at `locationX` on a track `trackW` wide, or NaN when no index can be worked out
 * (unmeasured track, no position, no posts).
 */
export function replayScrubTarget(locationX: number, trackW: number, total: number): number {
  // The result check catches a quotient that overflows from finite inputs.
  if (!Number.isFinite(locationX) || !Number.isFinite(trackW) || trackW <= 0 || !Number.isSafeInteger(total) || total <= 0) return Number.NaN;
  const target = Math.round((locationX / trackW) * total);
  return Number.isFinite(target) ? target : Number.NaN;
}

/**
 * A replay position as a whole cursor in `[0, total)`, or null (live) for NaN, at or past the end, or when
 * there is nothing to replay.
 */
export function replayCursor(n: number, total: number): number | null {
  if (!Number.isFinite(total) || total <= 0 || !Number.isSafeInteger(total)) return null;
  const v = Math.round(n);
  return Number.isNaN(v) || v >= total ? null : Math.max(0, v) + 0;
}

/** Phases after posts[0..limit). */
export function replayPhasesOf(names: readonly string[], posts: readonly Post[], limit: number): Map<string, Phase> {
  return phasesOf(names, posts, limit);
}

/**
 * Mention edges and @all counts over posts[0..limit) in one pass, edges in the order their pairs first appear.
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
  const bound = Math.min(posts.length, Math.max(0, Math.trunc(limit) || 0)); // clamped as slice clamps
  // A pair's via-@all count is the sender's @all posts minus those naming the member, so senders are tallied
  // once instead of adding every member per post. When some @all post names over half the roster, the plain
  // per-member pass runs instead.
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
    const from = p.from;
    if (p.all) counts.set(from, (counts.get(from) ?? 0) + 1);
    const trackNamed = expandAll && p.all;
    if (trackNamed) named!.clear();
    for (const t of p.to) {
      add(from, t, false);
      if (trackNamed) named!.add(t);
    }
    for (const t of p.via) {
      add(from, t, false);
      if (trackNamed) named!.add(t);
    }
    if (!trackNamed) continue;
    if (!aggregateAll) {
      for (const n of expanded) if (n !== from && !named!.has(n)) add(from, n, true);
      continue;
    }
    if (named!.size > 0) {
      let ov = overlaps!.get(from);
      if (ov === undefined) overlaps!.set(from, (ov = new Map()));
      for (const t of named!) ov.set(t, (ov.get(t) ?? 0) + 1);
    }
    let rem = remaining!.get(from);
    if (rem === undefined) {
      rem = new Set(expanded);
      rem.delete(from);
      remaining!.set(from, rem);
    }
    if (rem.size === 0) continue;
    // New records go in roster order after this post's named ones, the order the plain pass gives.
    for (const n of rem) {
      if (named!.has(n)) continue;
      rem.delete(n);
      let inner = byPair.get(from);
      if (inner === undefined) byPair.set(from, (inner = new Map()));
      let pair = inner.get(n);
      if (pair === undefined) inner.set(n, (pair = []));
      let rec = pair[1];
      if (rec === undefined) {
        rec = { from, to: n, viaAll: true, count: 0 };
        pair[1] = rec;
        records.push(rec);
      }
      let vm = viaRec!.get(from);
      if (vm === undefined) viaRec!.set(p.from, (vm = new Map()));
      vm.set(n, rec);
    }
  }
  if (aggregateAll) {
    // A member with no record here was named by every @all post, so has no via-@all edge.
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

const EMPTY_WAITS: readonly { from: string; to: string }[] = Object.freeze([]);
/** Shared empties keep the memoized view's props equal when it has nothing to show. */
const EMPTY_EDGES: readonly Edge[] = Object.freeze([]);
const EMPTY_COUNTS: ReadonlyMap<string, number> = new Map();
const EMPTY_THREADS: readonly HiveThread[] = Object.freeze([]) as readonly HiveThread[];
const EMPTY_FLAGS: ReadonlySet<string> = new Set();
/** Shared by every replay step. Freezing a Map does not stop `set`, so the mutators throw. */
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

/** Color and label of the solid lines a view draws: Hive's card borders, or Mentions' node borders and arrows. */
export function legendItems(colors: Colors, mode: "hive" | "mentions"): readonly (readonly [string, string])[] {
  return [
    [colors.statusSuccess, "Working"],
    mode === "hive" ? [colors.statusWarning, "Waiting"] : [colors.accent, "Message just sent"],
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
/**
 * Up to this many nodes sit on a ring (coordinator on top), so edges are chords that miss other
 * nodes. More fall back to rows, as do rings whose nodes would overlap on a narrow screen (below
 * two node widths rows overlap as well, so the ring stays).
 */
const RING_MAX = 14;
const RING_H = 300;
const RING_PAD = 8;

/**
 * On web a layout effect, so no press lands between a commit and the ref it publishes. Native uses an ordinary
 * effect.
 */
const useCommitEffect = Platform.OS === "web" ? useLayoutEffect : useEffect;

const TRACK_ACTIONS = [{ name: "increment" }, { name: "decrement" }] as const;
/** On a phone the pacing chips wrap below rather than squeeze the track to a few points. */
const TRACK_MIN_W = 120;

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
  /** Posts in step order; only their `time` is read. */
  times: readonly Post[];
  cursor: number | null;
  setCursor: (n: number | null) => void;
}) {
  const onScreen = useContext(OnScreen);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState<(typeof SPEEDS)[number]>(1);
  const [realGaps, setRealGaps] = useState(false);
  const total = times.length;
  const [trackW, setTrackW] = useState(0);
  const at = cursor ?? total;
  // The deadline survives effect re-runs: live updates hand over new `posts` faster than a step lasts, and
  // restarting the clock each time would stall playback.
  const stepTimer = useRef<{ at: number; scheduledAt: number; delayMs: number } | null>(null);
  // Identity of the timer that may advance the cursor. Cleanup clears it but keeps the deadline.
  const stepGeneration = useRef<object | null>(null);

  const saneSpeed = saneReplaySpeed(speed);
  const stepDelayMs = replayStepDelay(times, at, speed, realGaps);
  // A layout effect on every platform: with a passive one, a timer firing between the commit and the cleanup
  // would step from the old cursor and undo a scrub or pause.
  useLayoutEffect(() => {
    if (cursor !== null && cursor >= total) {
      stepTimer.current = null;
      stepGeneration.current = null;
      setPlaying(false);
      setCursor(null);
      return;
    }
    if (!playing) {
      stepTimer.current = null;
      stepGeneration.current = null;
      return;
    }
    if (total === 0 || at >= total) {
      stepTimer.current = null;
      stepGeneration.current = null;
      setPlaying(false);
      return;
    }
    if (!onScreen) {
      stepTimer.current = null;
      stepGeneration.current = null;
      return;
    }
    // Monotonic, so a wall-clock change neither freezes nor skips a step.
    const now = replayMonoNow();
    if (now === null) return;
    const armed = replayStepArm(stepTimer.current, at, now, stepDelayMs);
    stepTimer.current = armed.record;
    const generation: object = {};
    stepGeneration.current = generation;
    let timer: ReturnType<typeof setTimeout>;
    const armTimer = (waitMs: number): void => {
      timer = setTimeout(() => {
        if (stepGeneration.current !== generation) return;
        const mono = replayMonoNow();
        if (mono === null) return;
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
      // clearTimeout cannot recall a callback the host has already dequeued; dropping the identity makes it a
      // no-op.
      if (stepGeneration.current === generation) stepGeneration.current = null;
    };
  }, [playing, onScreen, speed, realGaps, cursor, at, total, stepDelayMs, setCursor]);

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
    if (!playing && total === 0) return;
    if (!playing && cursor === null) setCursor(0);
    setPlaying((v) => !v);
  };
  useKeys((key) => {
    if (key === " ") toggle();
    else if (key === "ArrowLeft") step(at - 1);
    else if (key === "ArrowRight" && cursor !== null) step(at + 1);
    else if (key === "Home") step(1);
    else if (key === "End") {
      setPlaying(false);
      setCursor(null);
    } else return false;
    return true;
  }, onScreen);
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6, paddingHorizontal: 8, paddingTop: 8 }}>
      {btn("|‹", "First post", () => step(1), total === 0 || at === 1)}
      {btn("‹", "Previous post", () => step(at - 1), at === 0)}
      {btn(playing ? "❚❚" : PLAY, playing ? "Pause" : "Play", toggle, total === 0 && !playing)}
      {btn("›", "Next post", () => step(at + 1), cursor === null)}
      <Pressable
        accessibilityRole="adjustable"
        accessibilityLabel={`Replay position ${at} of ${total}`}
        aria-valuemin={0}
        aria-valuenow={at}
        aria-valuemax={total}
        accessibilityActions={TRACK_ACTIONS}
        onAccessibilityAction={(e) => step(e.nativeEvent.actionName === "increment" ? at + 1 : at - 1)}
        onLayout={(e: LayoutChangeEvent) => {
          const w = e.nativeEvent.layout.width;
          setTrackW((prev) => (prev === w ? prev : w));
        }}
        onPress={(e) => {
          // On web a press is a DOM click, which has offsetX and no locationX (the bars inside start at
          // the track's left edge). A keyboard press has neither and leaves the replay where it is.
          const press: { locationX?: number; offsetX?: number } = e.nativeEvent;
          const target = replayScrubTarget(press.locationX ?? press.offsetX ?? Number.NaN, trackW, total);
          if (!Number.isNaN(target)) step(target);
        }}
        style={{ flex: 1, minWidth: TRACK_MIN_W, height: 24, justifyContent: "center", marginHorizontal: 8 }}
      >
        <View style={{ height: 3, borderRadius: 2, backgroundColor: colors.border }}>
          <View
            style={{ width: `${replayProgressPct(at, total)}%`, height: 3, borderRadius: 2, backgroundColor: colors.foreground }}
          />
        </View>
      </Pressable>
      <Chip colors={colors} label="Real-time gaps" on={realGaps} onPress={() => setRealGaps((v) => !v)} />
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
  const looseByPhase = useMemo(() => hiveBuckets(phases, coordinator, threads), [phases, coordinator, threads]);
  // The chest sheet is fetched only when a finished thread or the Done group is on screen.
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
    <Pressable key={n} accessibilityRole="button" accessibilityLabel={`${n}, ${phase ?? "not yet active"}${flagsLabel(needsYou.has(n), alerts.has(n))}${waiting.has(n) ? `, waiting on ${waiting.get(n)}` : ""}, show posts`} onPress={() => onFocus(n)}>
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
          // An empty thread is not a finished one.
          const complete = t.total > 0 && t.done === t.total;
          return (
          <View key={t.id} style={{ ...card, width: HIVE_CARD_W, borderColor: groups.find((g) => g.phase === t.phase)!.color }}>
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
  /** Colors the card's border: done once every task is, else its owners' liveliest phase. */
  readonly phase: Phase;
  readonly names: readonly string[];
}

/**
 * Members by phase, leaving out the coordinator and anyone in a thread. `workers` and `doneCount` count
 * everyone but the coordinator.
 */
export function hiveBuckets(
  phases: ReadonlyMap<string, Phase>,
  coordinator: string,
  threads: readonly { readonly names: readonly string[] }[],
): { byPhase: Record<Phase, string[]>; workers: number; doneCount: number } {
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

/** One shared edge for every wait arrow, so `Line`'s memo holds. */
const WAIT_EDGE: Edge = Object.freeze({ from: "", to: "", count: 1, viaAll: true, fresh: false });

export const Line = memo(function Line({ colors, a, b, edge, tone }: { colors: Colors; a: Point; b: Point; edge: Edge; tone?: string | undefined }) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  if (dx === 0 && dy === 0) return null;
  const len = Math.hypot(dx, dy);
  // Points can be non-finite, or overflow the length, on an unmeasured layout.
  if (!Number.isFinite(len) || len < 1) return null;
  const angle = Math.atan2(dy, dx);
  const thick = edge.viaAll ? 1 : Math.min(1 + Math.log2(edge.count >= 1 ? edge.count : 1), 5);
  // No label for a count that is not exact.
  const labelCount = Number.isSafeInteger(edge.count) ? edge.count : Number.isFinite(edge.count) && Math.floor(edge.count) <= Number.MAX_SAFE_INTEGER ? Math.floor(edge.count) : 0;
  const color = tone ?? (edge.fresh ? colors.accent : colors.foregroundMuted);
  // The arrowhead and count sit at 75%, so the two directions of a pair stay apart. Weighting each end first
  // keeps huge coordinates finite.
  const head = { x: a.x * 0.25 + b.x * 0.75, y: a.y * 0.25 + b.y * 0.75 };
  return (
    <>
      <View
        pointerEvents="none"
        style={{
          position: "absolute",
          // Not (a + b) / 2, which overflows for huge coordinates.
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
        {PLAY}
      </Text>
      {labelCount > 1 && !edge.viaAll && (
        <Text pointerEvents="none" style={{ position: "absolute", left: head.x + 6, top: head.y - 6, color: colors.foreground, fontSize: 10 }}>
          {labelCount}
        </Text>
      )}
    </>
  );
});

/** Whether any two of `n` nodes on a ring of horizontal radius `rx` cover each other. */
function ringOverlaps(n: number, rx: number): boolean {
  const at = (i: number) => -Math.PI / 2 + (2 * Math.PI * i) / n;
  for (let i = 1; i < n; i++)
    for (let j = 0; j < i; j++)
      if (
        Math.abs(rx * (Math.cos(at(i)) - Math.cos(at(j)))) < NODE_W &&
        Math.abs((RING_H / 2) * (Math.sin(at(i)) - Math.sin(at(j)))) < NODE_H
      )
        return true;
  return false;
}

/**
 * Node centers and the height of the Mentions view. `order[0]` leads and is never hidden; `width` 0 means not
 * measured yet.
 */
export function mentionsLayout(
  order: readonly string[],
  hideInactive: boolean,
  phases: ReadonlyMap<string, Phase>,
  width: number,
): { names: string[]; pos: Map<string, Point>; height: number } {
  const visible: string[] = [];
  for (let i = 0; i < order.length; i++) {
    const n = order[i]!;
    if (i === 0 || !hideInactive || phases.get(n) !== "done") visible.push(n);
  }
  const w = Number.isFinite(width) && width > 0 ? width : 0;
  const cols = Math.max(2, Math.min(visible.length - 1, Math.floor(w / (NODE_W + 12))));
  const map = new Map<string, Point>();
  const rx = Math.max(NODE_W / 2, w / 2 - NODE_W / 2 - RING_PAD);
  const ring = visible.length <= RING_MAX && (w < 2 * NODE_W || !ringOverlaps(visible.length, rx));
  const cx = w / 2;
  const cy = TOP + RING_H / 2;
  const ry = RING_H / 2;
  const cell = ring ? 0 : w / cols;
  let maxY = TOP;
  if (ring) {
    const base = -Math.PI / 2;
    const twoPi = 2 * Math.PI;
    for (let i = 0; i < visible.length; i++) {
      const a = base + (twoPi * i) / visible.length;
      const y = cy + ry * Math.sin(a);
      map.set(visible[i]!, { x: cx + rx * Math.cos(a), y });
      if (y > maxY) maxY = y;
    }
  } else if (visible.length > 0) {
    // Rows: the first node alone on top, the rest in columns, every other column a little lower.
    map.set(visible[0]!, { x: cx, y: TOP });
    maxY = TOP;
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

/** The lines Mentions draws: edges, then waits, skipping any whose end is not on screen. */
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
  needsYou,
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
  needsYou: ReadonlySet<string>;
  alerts: ReadonlySet<string>;
  art: Art;
  coordinator: string;
  onFocus: (name: string) => void;
}) {
  const [width, setWidth] = useState(0);
  const { names, pos, height } = useMemo(() => mentionsLayout(order, hideInactive, phases, width), [order, hideInactive, phases, width]);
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
          const waitsOn = waits.find((w) => w.from === n)?.to;
          // A sender outside the roster, such as "you", has no phase.
          const status = phase ? `, ${phase}` : n === coordinator ? ", not yet active" : "";
          return (
            <Pressable
              key={n}
              accessibilityRole="button"
              accessibilityLabel={`${n}${status}${flagsLabel(needsYou.has(n), alerts.has(n))}${waitsOn ? `, waiting on ${waitsOn}` : ""}${broadcasts ? `, ${broadcasts} @all ${broadcasts === 1 ? "post" : "posts"}` : ""}, show posts`}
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
                <Character art={art} colors={colors} name={n} coordinator={coordinator} state={phase ?? null} needsYou={needsYou.has(n)} alert={alerts.has(n)} height={26} />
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
 * Ignores `onFocus`, which `Swarm` recreates on every update; `Graph` below forwards presses to the latest one.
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

/**
 * Sprite sheets Hive draws: the coordinator, the members and the thread owners, who may be outside the roster.
 * Post senders outside both appear only in Mentions.
 */
export function hiveSheetNames(
  coordinator: string,
  members: readonly Member[],
  threads: readonly { readonly tasks: readonly { readonly owners: readonly string[] }[] }[],
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const saturated = CHARACTERS.length + 1;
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

/** Sprite sheets Mentions draws: the coordinator, the members and every post sender. */
export function graphSheetNames(
  coordinator: string,
  members: readonly Member[],
  posts: readonly Post[],
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  // Every sheet is a CHARACTERS entry or the commander; with all of them collected the walk can stop.
  const saturated = CHARACTERS.length + 1;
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
}: GraphProps) {
  const [mode, setMode] = useState<Mode>("hive");
  // Senders' sheets load only in Mentions, the view that draws them. A character keeps its letter avatar until
  // its sheet lands.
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
  const beds = useBeds(mode === "hive", ["camp"]);
  const exportGif = useMutation({ mutationFn: useRpc(exportGifRpc) });
  // isPending updates only on re-render, so a second tap in the same frame needs a synchronous claim.
  const exporting = useRef(false);
  const [cursor, setCursor] = useState<number | null>(null);
  const [hideInactive, setHideInactive] = useState(false);
  const [expandAll, setExpandAll] = useState(false);
  // Posts shown, clamped as slice(0, cursor) clamps.
  const shownLimit =
    cursor === null ? posts.length : Math.min(posts.length, Math.max(0, Math.trunc(cursor) || 0));
  // Narrators and monitors report on the swarm; like agy, the graph leaves them out.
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
  // Names in order of appearance, the coordinator first. The live view also lists members who never posted.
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
    const replayed = replayPhasesOf(order, posts, shownLimit);
    for (const n of order) {
      const p = replayed.get(n);
      if (p && memberByName.get(n) !== undefined) out.set(n, p);
    }
    return out;
  }, [memberByName, order, posts, shownLimit, cursor, livePhases]);
  const mentionsAggregates = useMemo(
    () =>
      mode === "mentions"
        ? replayEdgesAndCounts(posts, shownLimit, expandAll, crewNames)
        : { edges: EMPTY_EDGES, counts: EMPTY_COUNTS },
    [posts, shownLimit, expandAll, crewNames, mode],
  );
  const edges = mentionsAggregates.edges;
  const allSent = mentionsAggregates.counts;
  // Live only: a replayed past has no pending questions or alerts.
  const { needsYou, alerts } = useMemo(() => {
    if (cursor !== null) return { needsYou: EMPTY_FLAGS, alerts: EMPTY_FLAGS };
    const needsYou = new Set<string>();
    const alerts = new Set<string>();
    for (const m of members) {
      if (m.needsYou) needsYou.add(m.name);
      if (m.alert) alerts.add(m.name);
    }
    return { needsYou, alerts };
  }, [members, cursor]);
  const { waits, waitingOn } = useMemo(() => {
    if (cursor !== null) return { waits: EMPTY_WAITS, waitingOn: EMPTY_WAITING_ON };
    const waits: { from: string; to: string }[] = [];
    const waitingOn = new Map<string, string>();
    for (const [from, w] of model.waiting) {
      waits.push({ from, to: w.on });
      waitingOn.set(from, w.on);
    }
    return { waits, waitingOn };
  }, [model, cursor]);
  const threads = useMemo(
    () =>
      cursor === null && mode === "hive"
        ? model.threads.map((t) => {
            let done = 0;
            const seen = new Set<string>();
            const names: string[] = [];
            let phase: Phase = "done";
            for (const x of t.tasks) {
              if (x.state === "done") done++;
              for (const o of x.owners) {
                if (seen.has(o)) continue;
                seen.add(o);
                if (support.has(o)) continue;
                const state = memberByName.get(o)?.state;
                if (state === "working" || (state === "waiting" && phase === "done")) phase = state;
                if (o !== coordinator) names.push(o);
              }
            }
            if (done === t.tasks.length) phase = "done";
            return { id: t.id, title: t.title, done, total: t.tasks.length, phase, names };
          })
        : EMPTY_THREADS,
    [model, cursor, coordinator, support, memberByName, mode],
  );
  const taskCounts = useMemo(() => {
    if (cursor !== null || !model.tasks.length) return null;
    let done = 0;
    for (const t of model.tasks) if (t.state === "done") done++;
    return { done, total: model.tasks.length };
  }, [cursor, model.tasks]);
  const last = shownLimit > 0 ? posts[shownLimit - 1] : undefined;
  const span = useMemo(
    () => (posts[0] && last ? fmtSpan(parseTime(last.time) - parseTime(posts[0]!.time)) : ""),
    [posts, last],
  );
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
  const legend = useMemo(() => legendItems(colors, mode), [colors.statusSuccess, colors.statusWarning, colors.accent, mode]);

  return (
    <ScrollView style={{ flex: 1 }}>
      <ReplayBar colors={colors} times={posts} cursor={cursor} setCursor={setCursor} />
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6, padding: 12 }}>
        <Text style={{ color: colors.foreground, fontWeight: "700" }}>{shownLimit === 1 ? "1 post" : `${shownLimit} posts`}</Text>
        {span ? <Text style={{ color: colors.foregroundMuted }}>over {span}</Text> : null}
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
          onFocus={onFocus}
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
          needsYou={needsYou}
          alerts={alerts}
          waits={waits}
          onFocus={onFocus}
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

/** The caption shows two lines, so only this many characters are collapsed and drawn. */
export const REPLAY_CAPTION_FOLD_MAX = 4096;
const WS_RUN = /\s+/g;
export function replayCaptionText(text: string): string {
  return text.length > REPLAY_CAPTION_FOLD_MAX ? text.slice(0, REPLAY_CAPTION_FOLD_MAX).replace(WS_RUN, " ") : text.replace(WS_RUN, " ");
}

/**
 * Runs one GIF export at a time; false when one is already running. The claim is released through the promise,
 * not a mutation callback, which would not fire after an unmount. The failure itself shows through the
 * mutation's error state.
 */
export function claimGifExport(flag: { current: boolean }, launch: () => Promise<unknown>): boolean {
  if (flag.current) return false;
  flag.current = true;
  // A late release must not clear a newer claim.
  const c: object = {};
  const box = flag as { claim?: object | undefined };
  const release = (): void => {
    if (box.claim === c) {
      box.claim = undefined;
      flag.current = false;
    }
  };
  box.claim = c;
  try {
    launch()
      .catch(() => {})
      .finally(release);
  } catch (err) {
    release();
    console.error(`graph: GIF export launch failed - export claim released: ${err instanceof Error ? err.message : String(err)}`);
  }
  return true;
}

/** A stable function that calls whatever `ref` holds when it is pressed. */
export function latestFocusForwarder(ref: { current: (name: string) => void }): (name: string) => void {
  return (name: string) => ref.current(name);
}

/**
 * Not memoized, so every parent render publishes its latest `onFocus` for the memoized inner graph, whose own
 * effects do not run when it bails out.
 */
export function Graph(props: GraphProps) {
  const focusRef = useRef(props.onFocus);
  useCommitEffect(() => {
    focusRef.current = props.onFocus;
  });
  const forwardFocus = useMemo(() => latestFocusForwarder(focusRef), []);
  return <GraphInner {...props} onFocus={forwardFocus} />;
}
