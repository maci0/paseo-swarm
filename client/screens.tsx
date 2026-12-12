import type { PluginSubscriptionContract } from "@getpaseo/plugin";
import type { PluginPopoverProps, PluginScreenProps } from "@getpaseo/plugin/client";
import { useActionScope, useRpc, useSubscription } from "@getpaseo/plugin/client";
import { FlatList, ScrollView } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { memo, type ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { AppState, Image, Pressable, Text, View } from "react-native";
import { PARTY_SIZE, type Swarm, type SwarmSummary, assetsRpc, byUrgency, errorText, getSwarmRpc, restoreNarratorPage, seenRpc, watchSwarmSub, watchSwarmsSub } from "../shared/swarm";
import { boardHead, feedbackDraft } from "../shared/narrator";
import { boardModel } from "../shared/tasks";
import { Character, OnScreen, Sprite, characterSheets, prefetchArt, useArt, useBeds } from "./art";
import { Board } from "./board";
import { type Art, type Colors, LiveDot, fmtTime } from "./bits";
import { Graph } from "./graph";
import { Members } from "./members";
import { Overview } from "./overview";
import { FileCard, Raw } from "./raw";
import { keep, recall } from "./stash";
import type { ZodType, input as ZodInput } from "zod";

const SWARM_PREFETCH_MS = 2000;
const RESUBSCRIBE_MS = 3000;
/** Hover dwell before a row warms: a pointer sweep crosses rows in <0.1s each, and each
 * enter fired a full swarm.get plus party sheets (8–14 KB base64 each) for rows never
 * opened. Leaving cancels; a press fires at once (see WarmScheduler). */
export const WARM_DWELL_MS = 250;

/** One pending warm per row id: enter (re)arms the dwell, leave cancels, press fires now. */
export class WarmScheduler {
  readonly #timers = new Map<string, ReturnType<typeof setTimeout>>();
  readonly #fire: (id: string) => void;
  constructor(fire: (id: string) => void) {
    this.#fire = fire;
  }
  enter(id: string): void {
    this.#cancel(id);
    const timer = setTimeout(() => {
      // Generation guard: a callback already queued when a later enter/leave/clear
      // cancelled it can still run (clearTimeout cannot recall a posted task in
      // every runtime). Only the still-tracked arm for this id may delete+fire;
      // a stale arm must neither fire a cancelled warm nor delete the live arm
      // that replaced it (which would strand it untracked past leave/unmount).
      if (this.#timers.get(id) !== timer) return;
      this.#timers.delete(id);
      this.#fire(id);
    }, WARM_DWELL_MS);
    this.#timers.set(id, timer);
  }
  leave(id: string): void {
    this.#cancel(id);
  }
  press(id: string): void {
    this.#cancel(id);
    this.#fire(id);
  }
  /** Cancel every pending warm (unmount): a dwell must not fire the warm for a list that is gone. */
  clear(): void {
    for (const timer of this.#timers.values()) clearTimeout(timer);
    this.#timers.clear();
  }
  #cancel(id: string): void {
    const timer = this.#timers.get(id);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.#timers.delete(id);
    }
  }
}

type Tab = "overview" | "board" | "members" | "graph" | "raw";
/** Widest character frame (ninja) is 1.31 wide per unit of height. */
const MAX_ASPECT = 1.35;
const LEAD_H = 44;
const PARTY_H = 28;
const PARTY_OVERLAP = 12;
/** Commander plus PARTY_SIZE overlapping small sprites. */
const PARTY_W = Math.ceil(LEAD_H * MAX_ASPECT + PARTY_SIZE * (PARTY_H * MAX_ASPECT - PARTY_OVERLAP));

const SOURCE_LABEL: Record<SwarmSummary["source"], string> = { antigravity: "Antigravity", paseo: "Paseo" };
const EMPTY_CLOSED: ReadonlySet<string> = new Set();

type SwarmRowProps = {
  colors: Colors;
  art: Art;
  s: SwarmSummary;
  compact: boolean;
  onOpen: (id: string) => void;
  /** Hover enter counts as intent only after a dwell; a press is intent now (`immediate`). */
  onWarm: (id: string, immediate: boolean) => void;
  onCool: (id: string) => void;
};

/**
 * Field compare for list rows: `s` is rebuilt per subscription reply, so identity alone
 * re-renders every row on every tick; a default shallow compare would skip a
 * needsYou/alerts/working flip under a reused object. `onOpen`/`onWarm`/`onCool` are the list's
 * stable callbacks, so identity is exact for them. `providers` and party compare by
 * content per slot: both are rebuilt as fresh arrays/objects per reply, so identity
 * compare would never skip a rebuilt-but-equal summary.
 */
export function swarmRowPropsEqual(prev: SwarmRowProps, next: SwarmRowProps): boolean {
  const partyLen = prev.s.party.length;
  // Provider lengths captured once: the guard compares them, then the loop below
  // re-read them — a torn shrink between the two reads truncated the element
  // compare and reported equal over a changed provider (stale row kept).
  const prevProvLen = prev.s.providers.length;
  const nextProvLen = next.s.providers.length;
  if (
    prev.colors !== next.colors ||
    prev.art !== next.art ||
    prev.compact !== next.compact ||
    prev.onOpen !== next.onOpen ||
    prev.onWarm !== next.onWarm ||
    prev.onCool !== next.onCool ||
    prev.s.id !== next.s.id ||
    prev.s.workspace !== next.s.workspace ||
    prev.s.title !== next.s.title ||
    prev.s.source !== next.s.source ||
    prevProvLen !== nextProvLen ||
    prev.s.members !== next.s.members ||
    prev.s.working !== next.s.working ||
    prev.s.needsYou !== next.s.needsYou ||
    prev.s.alerts !== next.s.alerts ||
    prev.s.posts !== next.s.posts ||
    prev.s.updated !== next.s.updated ||
    prev.s.coordinator !== next.s.coordinator ||
    partyLen !== next.s.party.length
  )
    return false;
  for (let i = 0; i < prevProvLen; i++) {
    if (prev.s.providers[i] !== next.s.providers[i]) return false;
  }
  for (let i = 0; i < partyLen; i++) {
    const a = prev.s.party[i]!;
    const b = next.s.party[i]!;
    if (a.name !== b.name || a.state !== b.state) return false;
  }
  return true;
}

/**
 * A status line with the campfire, for loading, empty and error states.
 * Memoized: the list header/footer below read it on every list tick, and its
 * props are all identity-stable scalars (`colors`/`art` objects, `text`
 * string, `error` boolean), so the default shallow compare is exact — a
 * tick that changed none of them renders the same line again.
 */
const Message = memo(function Message({ colors, art, text, error = false }: { colors: Colors; art: Art; text: string; error?: boolean }) {
  return (
    <View style={{ alignItems: "center", padding: 24 }}>
      {art?.campfire && !error && <Sprite sheet={art.campfire} height={64} label="Campfire" />}
      <Text selectable style={{ color: error ? colors.statusDanger : colors.foregroundMuted, marginTop: 8, textAlign: "center", maxWidth: 420 }}>
        {text}
      </Text>
    </View>
  );
});

const SwarmRow = memo(function SwarmRow({
  colors,
  art,
  s,
  compact,
  onOpen,
  onWarm,
  onCool,
}: {
  colors: Colors;
  art: Art;
  s: SwarmSummary;
  compact: boolean;
  onOpen: (id: string) => void;
  /** Hover dwell (or a press, `immediate`): fetch the swarm so it is there when the screen opens. */
  onWarm: (id: string, immediate: boolean) => void;
  /** Pointer left before the dwell elapsed: cancel the pending warm. */
  onCool: (id: string) => void;
}) {
  const live = s.working > 0;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${s.title}, ${s.members} members, ${s.working} working${s.needsYou ? `, ${s.needsYou} need you` : ""}${s.alerts ? `, ${s.alerts} alerts` : ""}`}
      onPress={() => onOpen(s.id)}
      onHoverIn={() => onWarm(s.id, false)}
      onHoverOut={() => onCool(s.id)}
      onPressIn={() => onWarm(s.id, true)}
      style={{ flexDirection: "row", alignItems: "center", padding: 12, borderBottomWidth: 1, borderBottomColor: colors.border }}
    >
      <View style={{ width: compact ? LEAD_H * MAX_ASPECT : PARTY_W, flexDirection: "row", alignItems: "flex-end" }}>
        <Character
          art={art}
          colors={colors}
          name={s.coordinator}
          coordinator={s.coordinator}
          state={live ? "working" : "waiting"}
          needsYou={s.needsYou > 0}
          height={LEAD_H}
        />
        {!compact && s.party.map((m, i) => (
          <View key={m.name} style={{ marginLeft: i === 0 ? -6 : -PARTY_OVERLAP }}>
            <Character art={art} colors={colors} name={m.name} coordinator={s.coordinator} state={m.state} height={PARTY_H} />
          </View>
        ))}
      </View>
      <View style={{ flex: 1, marginLeft: 16, marginRight: 12 }}>
        <Text numberOfLines={1} style={{ color: colors.foreground, fontWeight: "700" }}>
          {s.title}
        </Text>
        <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: 12, marginTop: 2 }}>
          {SOURCE_LABEL[s.source]}
          {s.providers.length ? ` · ${s.providers.join(", ")}` : ""} · {s.members} members · {s.posts} posts
          {s.updated ? ` · ${fmtTime(s.updated)}` : ""}
        </Text>
      </View>
      {s.needsYou > 0 && (
        <Text style={{ color: colors.statusDanger, borderColor: colors.statusDanger, borderWidth: 1, borderRadius: 4, paddingHorizontal: 6, fontSize: 12, marginRight: 10 }}>
          {s.needsYou} need{s.needsYou === 1 ? "s" : ""} you
        </Text>
      )}
      {s.alerts > 0 && (
        <Text style={{ color: colors.statusWarning, borderColor: colors.statusWarning, borderWidth: 1, borderRadius: 4, paddingHorizontal: 6, fontSize: 12, marginRight: 10 }}>
          {s.alerts} alert{s.alerts === 1 ? "" : "s"}
        </Text>
      )}
      <LiveDot colors={colors} live={live} />
    </Pressable>
  );
}, swarmRowPropsEqual);

/** Groups in server order, so the workspace holding the most urgent swarm comes first. */
function byWorkspace(swarms: readonly SwarmSummary[]): [string, SwarmSummary[]][] {
  const groups = new Map<string, SwarmSummary[]>();
  for (const s of swarms) {
    const key = s.workspace || "Other";
    const group = groups.get(key);
    if (group) group.push(s);
    else groups.set(key, [s]);
  }
  return [...groups];
}

export function sortedSwarms(a: readonly SwarmSummary[] | undefined, b: readonly SwarmSummary[] | undefined): SwarmSummary[] {
  const la = a?.length ?? 0;
  const lb = b?.length ?? 0;
  const out: SwarmSummary[] = new Array(la + lb);
  if (a) for (let i = 0; i < la; i++) out[i] = a[i]!;
  if (b) for (let i = 0; i < lb; i++) out[la + i] = b[i]!;
  return out.sort(byUrgency);
}

export function crewCounts(members: readonly { support: boolean; state: string }[]): { live: number; alive: number; count: number } {
  let live = 0;
  let alive = 0;
  let count = 0;
  const memberCount = members.length;
  for (let i = 0; i < memberCount; i++) {
    const m = members[i]!;
    if (m.support) continue;
    count++;
    if (m.state !== "killed") alive++;
    if (m.state === "working") live++;
  }
  return { live, alive, count };
}

interface WorkspaceHeaderProps {
  readonly colors: Colors;
  readonly name: string;
  readonly swarms: readonly SwarmSummary[];
  readonly open: boolean;
  readonly onToggle: () => void;
}

/**
 * `SwarmList` re-renders on sprite/art ticks; its groups keep their array identity across those
 * ticks, so the header's live/needsYou scan need not rerun. The toggle closure is recreated per
 * render and only ever names this group, so its identity is not compared (same pattern as the
 * other tab comparators, proved in tests/replay.test.ts).
 */
export function workspaceHeaderPropsEqual(prev: WorkspaceHeaderProps, next: WorkspaceHeaderProps): boolean {
  return prev.colors === next.colors && prev.name === next.name && prev.swarms === next.swarms && prev.open === next.open;
}

/**
 * Total `needsYou` a workspace header badges. Only exact counts add: a corrupt
 * NaN made the unguarded sum NaN (badge vanished despite real needs), and an
 * Infinity rendered literally as "Infinity need you".
 */
export function headerNeedsYou(swarms: readonly { needsYou: number }[]): number {
  let total = 0;
  const max = Number.MAX_SAFE_INTEGER;
  for (const s of swarms) {
    const n = s.needsYou;
    if (!Number.isSafeInteger(n) || n < 0) continue;
    // Saturate at MAX_SAFE_INTEGER instead of summing past it: MAX + 1 rounds to
    // 2^53 (unsafe), and the old fallback returned 0 — two genuinely needy
    // swarms badged nothing. Clamp per add so the running total stays safe.
    total = total >= max - n ? max : total + n;
  }
  return total;
}

const WorkspaceHeader = memo(function WorkspaceHeader({ colors, name, swarms, open, onToggle }: WorkspaceHeaderProps) {
  // One pass for both counts: the header is re-rendered per list tick, and two
  // scans of the group (live here, needsYou via headerNeedsYou) re-read every
  // summary twice for one badge line. The saturating needsYou arithmetic is
  // headerNeedsYou's verbatim, gates included (exact counts only, saturate at
  // MAX_SAFE_INTEGER) — headerNeedsYou stays exported for its test pins.
  let live = 0;
  let needsYou = 0;
  const maxSafe = Number.MAX_SAFE_INTEGER;
  for (const s of swarms) {
    if (s.working > 0) live++;
    const n = s.needsYou;
    if (Number.isSafeInteger(n) && n >= 0) needsYou = needsYou >= maxSafe - n ? maxSafe : needsYou + n;
  }
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ expanded: open }}
      accessibilityLabel={`${name}, ${swarms.length} swarms`}
      onPress={onToggle}
      style={{ flexDirection: "row", alignItems: "center", paddingHorizontal: 12, paddingTop: 16, paddingBottom: 6, borderBottomWidth: 1, borderBottomColor: colors.border }}
    >
      <Text style={{ color: colors.foregroundMuted, width: 16 }}>{open ? "▾" : "▸"}</Text>
      <Text numberOfLines={1} style={{ color: colors.foreground, fontWeight: "700", fontSize: 13, flexShrink: 1 }}>
        {name}
      </Text>
      <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: 12, marginLeft: 8, flexShrink: 0 }}>
        {swarms.length} swarm{swarms.length === 1 ? "" : "s"}
        {live ? ` · ${live} live` : ""}
      </Text>
      {needsYou > 0 && <Text style={{ color: colors.statusDanger, fontSize: 12, marginLeft: 8 }}>{needsYou} need{needsYou === 1 ? "s" : ""} you</Text>}
    </Pressable>
  );
}, workspaceHeaderPropsEqual);

/**
 * Sheet classes the list rows draw: per coordinator, the de-duplicated coordinator+party names.
 * `closed` workspaces (folded by the viewer) draw no rows, so their sheets stay off the
 * daemon socket until the group opens, when the usual letter-avatar-then-sprite fill
 * covers the fetch. (Each character sheet is 8–14 KB of base64; the exact
 * per-sheet sizes are pinned in tests/assets.test.ts.)
 */
export function listSheetNames(swarms: readonly SwarmSummary[], closed: ReadonlySet<string> = EMPTY_CLOSED): string[] {
  const byCoordinator = new Map<string, string[]>();
  for (const s of swarms) {
    if (closed.has(s.workspace || "Other")) continue;
    let names = byCoordinator.get(s.coordinator);
    if (!names) byCoordinator.set(s.coordinator, (names = []));
    names.push(s.coordinator);
    for (const m of s.party) names.push(m.name);
  }
  // One pass pushing each coordinator's classes straight into `out`: the spread +
  // flatMap form allocated a pair array, a names array, and a sheets array per
  // coordinator to concatenate into the same result. `characterSheets` returns a
  // fresh deduped array (it de-duplicates names itself), so its elements are
  // copied in order here; the names array passes straight through, no Set+spread.
  const out: string[] = [];
  for (const [coordinator, names] of byCoordinator) {
    for (const sheet of characterSheets(names, coordinator)) out.push(sheet);
  }
  return out;
}

/**
 * Sheet classes the default tabs draw at open: the coordinator and the roster only.
 * Poster-only classes (a departed member, "you", a narrator name) draw only on the
 * Graph tab's mention ring, so they stay off the open-time fetch, and Graph fetches
 * its own sheets on mount (see `graphSheetNames`). No byte total is claimed for the
 * deferred set: it varies with which classes the posts span, and the per-sheet
 * sizes it is summed from are pinned in tests/assets.test.ts.
 */
export function swarmSheetNames(s: Pick<Swarm, "coordinator" | "members">): string[] {
  // `characterSheets` dedupes; no Set+spread copy needed.
  const names: string[] = [s.coordinator];
  for (const m of s.members) names.push(m.name);
  return characterSheets(names, s.coordinator);
}

interface SubscriptionProps<I extends ZodType, T> {
  contract: PluginSubscriptionContract<I, ZodType<T>>;
  input: ZodInput<I>;
  onEvent: (event: T) => void;
  onError: (error: Error | null) => void;
}

/**
 * Mounts only while on screen so `useSubscription` releases the server watcher when hidden or covered.
 * A stream that errors or closes (a plugin reload, a dropped socket) is opened again after RESUBSCRIBE_MS.
 */
function SubscriptionMount<I extends ZodType, T>(props: SubscriptionProps<I, T>) {
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt((n) => n + 1), []);
  return <Subscribed key={attempt} {...props} onEnd={retry} />;
}

function Subscribed<I extends ZodType, T>({ contract, input, onEvent, onError, onEnd }: SubscriptionProps<I, T> & { onEnd: () => void }) {
  const state = useSubscription(contract, input as Parameters<typeof useSubscription<I, ZodType<T>>>[1], onEvent);
  const error = state.status === "error" ? state.error : null;
  const ended = state.status === "error" || state.status === "closed";
  useEffect(() => {
    onError(error);
  }, [error, onError]);
  useEffect(() => {
    if (!ended) return;
    const timer = setTimeout(onEnd, RESUBSCRIBE_MS);
    return () => clearTimeout(timer);
  }, [ended, onEnd]);
  return null;
}

/**
 * Feeds a query-cache entry from a daemon subscription instead of polling:
 * until the first live event (or a hover prefetch), shows the copy kept from the last visit
 * (`saved`), and stores each live update back to storage.
 */
function useKeptSubscription<I extends ZodType, T>(
  key: readonly string[],
  contract: PluginSubscriptionContract<I, ZodType<T>>,
  input: ZodInput<I>,
  enabled: boolean,
  // Restores a field the server blanks on unchanged repeats (the narrator page) from the
  // cached event, before the merged value reaches the cache and the saved-copy store.
  merge?: ((prev: T | undefined, event: T) => T) | undefined,
) {
  const client = useQueryClient();
  // Callers pass a fresh key array per render; memoize on its text so the saved-copy read and
  // the effects keyed by `keptKey` below do not re-fire when only the array is recreated.
  // Join once per render: the memo factory and its dependency both need the text,
  // and joining in both places doubled the work on every render for a 2-part key.
  const keyText = key.join(":");
  const keptKey = useMemo(() => keyText, [keyText]);
  // One array per keptKey: callers pass a fresh literal per render, and callbacks keyed by
  // keptKey below must capture the array their generation names, not a later render's instance.
  const stableKey = useMemo(() => key, [keptKey]);
  // Only a cold cache reads storage; the dependency is the key's text, not the array instance.
  const saved = useMemo(() => (client.getQueryData(stableKey) === undefined ? recall(keptKey, contract.event) : undefined), [client, keptKey, stableKey]);
  const [error, setError] = useState<Error | null>(null);
  // Holds cached/prefetched/saved data without polling; live events write via setQueryData.
  const q = useQuery<T>({
    queryKey: stableKey,
    queryFn: () => new Promise<T>(() => {}),
    enabled: false,
    ...(saved === undefined ? {} : { initialData: saved, initialDataUpdatedAt: 0 }),
  });
  // Capture this subscription's key: a late event from a previous key's stream must not land under the new one.
  const onEvent = useCallback(
    (event: T) => {
      setError(null);
      // A live event supersedes any in-flight prefetch for this key (hover warm in
      // SwarmList, or this query's own never-settling fetch): cancel it first, or
      // its older reply resolves last and overwrites this newer event in the cache
      // (last-writer-wins by resolution time, not by data time). cancelQueries
      // rejects that fetch with CancelledError, which prefetchQuery swallows; a
      // live event arriving after data landed needs no cancel (nothing in flight).
      void client.cancelQueries({ queryKey: stableKey });
      client.setQueryData<T>(stableKey, (prev) => (merge ? merge(prev, event) : event));
    },
    [client, merge, stableKey],
  );
  const onError = useCallback((err: Error | null) => setError(err), []);
  // Only a live event or prefetch moves dataUpdatedAt off the saved copy's 0.
  const isSaved = q.data !== undefined && q.dataUpdatedAt === 0;
  useEffect(() => {
    if (q.data !== undefined && !isSaved) keep(keptKey, q.data);
  }, [q.data, isSaved, keptKey]);
  const sub = enabled ? (
    <SubscriptionMount key={keptKey} contract={contract} input={input} onEvent={onEvent} onError={onError} />
  ) : null;
  return { data: q.data, error, saved: isSaved, sub };
}

/** Over data on screen: the copy kept from the last visit, or a refresh that failed (the data shown is older). Memoized like `Message`: scalar props, exact shallow compare. */
const Freshness = memo(function Freshness({ colors, saved, error }: { colors: Colors; saved: boolean; error: unknown }) {
  if (!saved && !error) return null;
  const text = error ? `${saved ? "Saved copy; c" : "C"}ould not refresh: ${errorText(error)}` : "Saved copy, updating…";
  return <Text style={{ color: error ? colors.statusDanger : colors.foregroundMuted, fontSize: 12 }}>{text}</Text>;
});

/**
 * List header (error line / empty inn) as one memoized component instead of
 * JSX built fresh in `SwarmList` per render: a sprite/art tick re-renders
 * the list with the same header inputs, and FlatList compares header/footer
 * elements by identity — a fresh element remounts the header subtree every
 * tick. Props are the scalars the block reads (`error` object identity is
 * the subscription's error state, stable across ticks), so the default
 * shallow compare is exact. `pending`/`swarmCount`/`saved` collapse the
 * caller's booleans without a new object per render.
 */
const ListHeader = memo(function ListHeader({
  colors,
  art,
  error,
  pending,
  swarmCount,
  saved,
  innUri,
  innFrameW,
  innFrameH,
}: {
  colors: Colors;
  art: Art;
  error: unknown;
  pending: boolean;
  swarmCount: number;
  saved: boolean;
  innUri: string | undefined;
  innFrameW: number;
  innFrameH: number;
}) {
  return (
    <>
      {error && swarmCount > 0 ? (
        <View style={{ paddingHorizontal: 12, paddingTop: 8 }}>
          <Freshness colors={colors} saved={saved} error={error} />
        </View>
      ) : null}
      {error && swarmCount === 0 ? <Message colors={colors} art={art} error text={`Could not load swarms: ${errorText(error)}`} /> : null}
      {!pending && !error && swarmCount === 0 ? (
        <View style={{ alignItems: "center" }}>
          {innUri && (
            <Image
              accessibilityIgnoresInvertColors
              source={{ uri: innUri }}
              resizeMode="cover"
              style={{ width: "100%", maxWidth: 640, aspectRatio: innAspect(innFrameW, innFrameH), marginTop: 16, borderRadius: 12 }}
            />
          )}
          <Message
            colors={colors}
            art={undefined}
            text="The inn is quiet. Run /swarm in Antigravity, or have an agent start Paseo agents or native subagents (Claude, Codex, Grok, agy), and the party shows up here."
          />
        </View>
      ) : null}
    </>
  );
});

/**
 * List footer (loading line / saved-copy line), memoized like `ListHeader`:
 * built fresh per `SwarmList` render it remounted with the header on every
 * tick. `loadingText` is the exact string the block chose, so a tick that
 * changed nothing but the swarm count keeps the same footer element.
 */
const ListFooter = memo(function ListFooter({
  colors,
  art,
  pending,
  loadingText,
  saved,
  error,
}: {
  colors: Colors;
  art: Art;
  pending: boolean;
  loadingText: string;
  saved: boolean;
  error: unknown;
}) {
  return (
    <>
      {pending ? <Message colors={colors} art={art} text={loadingText} /> : null}
      {/* Below the rows: it clears within a reply, and a line above them would move the row under a tap. */}
      {saved && !error ? (
        <View style={{ padding: 12 }}>
          <Freshness colors={colors} saved error={null} />
        </View>
      ) : null}
    </>
  );
});

const LIST_INPUT = { antigravity: { source: "antigravity" }, paseo: { source: "paseo" } } as const;

type ListRow = { readonly kind: "header"; readonly name: string; readonly group: SwarmSummary[] } | { readonly kind: "swarm"; readonly s: SwarmSummary };

/** Inn backdrop aspect ratio, verbatim from the empty-list style: valid frame dims only, else 16/9. */
function innAspect(frameW: number, frameH: number): number {
  if (!Number.isFinite(frameW) || !Number.isFinite(frameH) || frameW <= 0 || frameH <= 0) return 16 / 9;
  const ratio = frameW / frameH;
  // A finite ratio can still be degenerate: extreme-but-finite dims underflow it to 0,
  // which as a style `aspectRatio` collapses the backdrop to nothing instead of falling
  // back. Require a positive finite ratio.
  return Number.isFinite(ratio) && ratio > 0 ? ratio : 16 / 9;
}

function listRowKey(item: ListRow): string {
  return item.kind === "header" ? `header:${item.name}` : item.s.id;
}

/** Flattened groups for the virtualized full-screen list: a header per workspace, its rows omitted while folded. */
export function listRows(groups: readonly (readonly [string, SwarmSummary[]])[], closed: ReadonlySet<string>): ListRow[] {
  const out: ListRow[] = [];
  for (const [name, group] of groups) {
    out.push({ kind: "header", name, group });
    if (!closed.has(name)) for (const s of group) out.push({ kind: "swarm", s });
  }
  return out;
}

function SwarmList({
  theme,
  layout,
  openScreen,
  virtualized = false,
}: Pick<PluginScreenProps, "theme" | "layout" | "openScreen"> & { readonly virtualized?: boolean }) {
  const onScreen = useContext(OnScreen);
  const colors = theme.colors;
  const agy = useKeptSubscription(["swarm.list", "antigravity"], watchSwarmsSub, LIST_INPUT.antigravity, onScreen, undefined);
  const paseo = useKeptSubscription(["swarm.list", "paseo"], watchSwarmsSub, LIST_INPUT.paseo, onScreen, undefined);
  // Memoized: this component re-renders on sprite/art ticks; sorting+grouping per render is wasted work.
  const swarms = useMemo(() => sortedSwarms(agy.data?.swarms, paseo.data?.swarms), [agy.data, paseo.data]);
  // id -> summary map for the hover warm lookup: the warm callback fires on
  // hover/press-in per row and used to linear-scan the whole list per fire.
  const swarmsById = useMemo(() => {
    const map = new Map<string, SwarmSummary>();
    for (const s of swarms) map.set(s.id, s);
    return map;
  }, [swarms]);
  const swarmsByIdRef = useRef(swarmsById);
  swarmsByIdRef.current = swarmsById;
  const groups = useMemo(() => byWorkspace(swarms), [swarms]);
  const error = agy.error ?? paseo.error;
  const pending = agy.data === undefined || paseo.data === undefined;
  const saved = agy.saved || paseo.saved;
  const [closed, setClosed] = useState<ReadonlySet<string>>(new Set());
  // Only the classes the visible rows draw (coordinators and their party), not every sheet:
  // rows draw text first, sprites fill in behind them. Names are de-duplicated per coordinator
  // first: `characterSheets` hashes and regex-tests every name it is handed, and the same
  // members recur across swarms, so the flatMap form re-derived classes already computed.
  // Folded workspaces draw no rows, so their sheets wait until the group opens.
  const listSheets = useMemo(() => listSheetNames(swarms, closed), [swarms, closed]);
  // Art draws only on rows (swarms present): the loading line is text-only, like the
  // swarm detail's, so the always sheets (bubbles+campfire, 4,472 chars) never ride
  // the daemon socket ahead of the first swarm data they would only decorate. The
  // empty list already passes art=undefined and the error line suppresses its
  // campfire. The per-sheet cache keeps a later swarm free.
  const art = useArt(swarms.length > 0, listSheets);
  // The inn backdrop (56,518 chars as embedded; its ~120 KB source PNG is halved at embed time) draws only on the empty list, so it loads only there, after its text can paint.
  const beds = useBeds(!pending && !error && swarms.length === 0, ["inn"]);
  // useRpc returns a new function each render; the ref lets the prefetch use the latest.
  const get = useRpc(getSwarmRpc);
  const getRef = useRef(get);
  getRef.current = get;
  const assets = useRpc(assetsRpc);
  const assetsRef = useRef(assets);
  assetsRef.current = assets;
  const client = useQueryClient();
  // Hover enters sweep across rows: warm only after a dwell (WarmScheduler), so a pass
  // over the list costs no daemon-socket bytes. A press is intent now and fires at once.
  const warmNow = useCallback(
    (id: string) => {
      // Fire-and-forget hover warm: a daemon-socket failure here must not escape
      // as an unhandled rejection (the opened screen's own fetch reports it).
      void client.prefetchQuery({ queryKey: ["swarm.get", id], queryFn: () => getRef.current({ id }), staleTime: SWARM_PREFETCH_MS }).catch(() => {});
      // Warm the row's own sheets in parallel: the swarm screen otherwise starts its art
      // fetch only after its data lands, a waterfall on the daemon socket.
      const s = swarmsByIdRef.current.get(id);
      if (s) {
        const names: string[] = [s.coordinator];
        for (const m of s.party) names.push(m.name);
        void prefetchArt(client, (input) => assetsRef.current(input), characterSheets(names, s.coordinator)).catch(() => {});
      }
    },
    [client],
  );
  const warmScheduler = useRef<WarmScheduler | null>(null);
  warmScheduler.current ??= new WarmScheduler(warmNow);
  // A pending dwell must not fire for a list that unmounted (or a peek closed)mid-sweep.
  useEffect(() => () => warmScheduler.current?.clear(), []);
  const warm = useCallback((id: string, immediate: boolean) => {
    if (immediate) warmScheduler.current?.press(id);
    else warmScheduler.current?.enter(id);
  }, []);
  const cool = useCallback((id: string) => warmScheduler.current?.leave(id), []);
  const openRef = useRef(openScreen);
  openRef.current = openScreen;
  const openSwarm = useCallback((id: string) => openRef.current({ screenId: "swarm", params: { id } }), []);
  const toggle = useCallback(
    (name: string) =>
      setClosed((prev) => {
        const next = new Set(prev);
        if (!next.delete(name)) next.add(name);
        return next;
      }),
    [],
  );
  const rows = useMemo(() => listRows(groups, closed), [groups, closed]);
  const renderRow = useCallback(
    ({ item }: { item: ListRow }) =>
      item.kind === "header" ? (
        <WorkspaceHeader colors={colors} name={item.name} swarms={item.group} open={!closed.has(item.name)} onToggle={() => toggle(item.name)} />
      ) : (
        <SwarmRow colors={colors} art={art} s={item.s} compact={layout.compact} onOpen={openSwarm} onWarm={warm} onCool={cool} />
      ),
    [colors, art, closed, layout.compact, openSwarm, toggle, warm],
  );
  const loadingText = agy.data === undefined && paseo.data === undefined ? "Loading swarms…" : agy.data === undefined ? "Loading Antigravity swarms…" : "Loading Paseo swarms…";
  const headerProps = {
    colors,
    art,
    error,
    pending,
    swarmCount: swarms.length,
    saved,
    innUri: beds?.inn?.uri,
    innFrameW: beds?.inn?.frameW ?? 0,
    innFrameH: beds?.inn?.frameH ?? 0,
  };
  const topBlock = <ListHeader {...headerProps} />;
  const bottomBlock = <ListFooter colors={colors} art={art} pending={pending} loadingText={loadingText} saved={saved} error={error} />;
  // The full-screen list virtualizes (a long list mounts every animated row at once); the popover
  // peek keeps the host ScrollView, whose sheet gestures the plugin FlatList does not promise.
  if (virtualized)
    return (
      <View style={{ flex: 1, backgroundColor: colors.surface0 }}>
        {agy.sub}
        {paseo.sub}
        <FlatList
          style={{ flex: 1 }}
          data={rows}
          keyExtractor={listRowKey}
          renderItem={renderRow}
          ListHeaderComponent={topBlock}
          ListFooterComponent={bottomBlock}
          // Same caps as Members/Board: rows carry animated sprites, and the default
          // windowSize (21 screens) mounts them all before first paint settles.
          initialNumToRender={12}
          maxToRenderPerBatch={12}
          windowSize={7}
          removeClippedSubviews={true}
        />
      </View>
    );
  return (
    <ScrollView style={{ flex: 1, backgroundColor: colors.surface0 }}>
      {agy.sub}
      {paseo.sub}
      {topBlock}
      {groups.map(([name, group]) => (
        <View key={name}>
          <WorkspaceHeader colors={colors} name={name} swarms={group} open={!closed.has(name)} onToggle={() => toggle(name)} />
          {!closed.has(name) &&
            group.map((s) => (
              <SwarmRow key={s.id} colors={colors} art={art} s={s} compact={layout.compact} onOpen={openSwarm} onWarm={warm} onCool={cool} />
            ))}
        </View>
      ))}
      {bottomBlock}
    </ScrollView>
  );
}

/** `standIn` draws the cached copy for the frame before the route change: no subscription, no read-cursor move. */
function Swarm({ theme, layout, params, navigation, host, standIn = false }: PluginScreenProps & { standIn?: boolean }) {
  const onScreen = useContext(OnScreen);
  const colors = theme.colors;
  const id = params.id ?? "";
  const [tab, setTab] = useState<Tab>("overview");
  const [focus, setFocus] = useState<string | null>(null);
  const [peek, setPeek] = useState<number | null>(null);
  const subInput = useMemo(() => ({ id }), [id]);
  const q = useKeptSubscription(["swarm.get", id], watchSwarmSub, subInput, !standIn && onScreen && id !== "", restoreNarratorPage);
  const s = q.data?.swarm;
  // A saved copy draws without art: its sheets would queue ahead of the fresh reply. Only the
  // classes this swarm's roster draws as are fetched, not every sheet.
  const swarmSheets = useMemo(() => (s ? swarmSheetNames(s) : []), [s]);
  // No idle warm here: useArt below fetches the same roster sheets as soon as
  // fresh (non-saved) data lands, and both paths share fetchSheets' in-flight
  // join, so a separate warm could only duplicate work.
  const art = useArt(q.data !== undefined && !q.saved, swarmSheets);
  // boardModel is a full board pass (indexing, briefs, waiting) that only
  // Overview, Members and Graph render. Computing it on Board and Raw (the
  // default after a mention jump is Board) is pure waste on every reply, so
  // it is derived only once one of those tabs is shown; the tabs that need it
  // mount under the same condition, so they never see the null placeholder.
  const model = useMemo(
    () => (s && (tab === "overview" || tab === "members" || tab === "graph") ? boardModel(s) : null),
    [s, tab],
  );
  const [file, setFile] = useState<string | null>(null);
  // Text the composer opens with (feedback on a narrator item); `at` remounts it on each request.
  const [draft, setDraft] = useState<{ text: string; at: number } | null>(null);
  // Monotonic draft stamp, not Date.now(): two feedback presses in one ms (or a backwards
  // clock jump) would reuse the Composer's remount key and keep the previous text/state.
  const draftSeq = useRef(0);
  // The viewer's read cursor: posts past where it stood when this swarm was opened are "New".
  // useRpc returns a new function each render; a ref keeps it out of the effect's dependencies.
  const seen = useRpc(seenRpc);
  const markSeen = useRef(seen);
  markSeen.current = seen;
  const [newAfter, setNewAfter] = useState<{ id: string; seq: number | null } | null>(null);
  // Memoized on the swarm snapshot: this screen re-renders on art/subscription ticks with the
  // same `s`, and `head` is only read by the mark-seen effect below (keyed by swarmId).
  const head = useMemo(() => (s ? boardHead(s) : 0), [s]);
  const crew = useMemo(() => (s ? crewCounts(s.members) : { live: 0, alive: 0, count: 0 }), [s]);
  const swarmId = s?.id;
  // One screen instance can be retargeted to another swarm (params.id changes in place;
  // newAfter below already guards by id for the same reason). Per-swarm view state must not
  // leak across: a peek/focus/file from the old board, or a draft naming its card, would
  // otherwise act on the new swarm. Reset during render (React re-renders before commit).
  const [prevSwarmId, setPrevSwarmId] = useState(id);
  if (prevSwarmId !== id) {
    setPrevSwarmId(id);
    setTab("overview");
    setFocus(null);
    setPeek(null);
    setFile(null);
    setDraft(null);
  }
  useEffect(() => {
    if (swarmId === undefined || standIn) return;
    // One mark per swarm visit: only the first snapshot's reply sets the divider, and
    // re-marking on every head bump would let a stale reply (resolved out of order)
    // overwrite it after the cursor already moved. The server cursor still advances
    // via the saved copy's next visit. A reply landing after unmount or a swarm
    // change must not write state for a visit that is gone.
    let live = true;
    // A rejected mark (daemon down, plugin reload) must not escape as an unhandled
    // rejection: the divider simply never lands, and the cursor still advances on
    // the next visit. The swallow is local to this fire-and-forget call.
    void markSeen
      .current({ id: swarmId, seq: head })
      .then(({ previous }) => {
        if (live) setNewAfter((cur) => (cur?.id === swarmId ? cur : { id: swarmId, seq: previous }));
      })
      .catch(() => {});
    return () => {
      live = false;
    };
    // Deps omit `head` by design: head advances must not re-mark (see above).
  }, [swarmId, standIn]);
  // `model` is null by design on Board/Raw (deferred above), so it must not
  // gate the screen: only a missing swarm is still loading / not found.
  if (!s) {
    return (
      <View style={{ flex: 1, backgroundColor: colors.surface0 }}>
        {q.sub}
        <Message
          colors={colors}
          art={art}
          error={Boolean(q.error)}
          text={q.error ? `Could not load swarm: ${errorText(q.error)}` : q.data === undefined ? "Loading…" : "Swarm not found."}
        />
      </View>
    );
  }
  const showPosts = (name: string | null) => {
    setFocus(name);
    setTab("board");
  };
  const openAgent = (name: string) => {
    const agentId = s.members.find((m) => m.name === name)?.agentId;
    if (agentId && navigation) navigation.openAgent({ agentId, serverId: host.id });
    else showPosts(name);
  };
  // Memoized so the memoized Overview keeps its identity across sprite/art-tick
  // re-renders of this screen: a fresh object per render would re-render Overview
  // (and chain into its callbacks) on every tick even when nothing it reads changed.
  // `openAgent` reads the current swarm's members, so it keys on `s` as well.
  const links = useMemo(
    () => ({
      onRef: (seq: number) => {
        setPeek(seq);
        setTab("board");
      },
      onMember: showPosts,
      onOpenConv: openAgent,
      onFile: setFile,
      onFeedback: s.canSend
        ? (item?: string) => {
            setDraft({ text: item ? feedbackDraft(item) : "", at: ++draftSeq.current });
            setTab("board");
          }
        : null,
    }),
    // showPosts/openAgent close over this render's `s`/`navigation`/`host`; keying on
    // `s` (new identity per subscription reply) rebuilds them exactly when they change.
    // Setters are stable; `s` covers the closures.
    [s, navigation, host.id],
  );
  const { live: crewLive, alive: crewAlive, count: crewCount } = crew;
  const tabs: { id: Tab; label: string; count?: string }[] = [
    { id: "overview", label: "Overview" },
    { id: "board", label: "Board", count: String(s.posts.length + s.controls.length) },
    { id: "members", label: "Members", count: `${crewAlive} / ${crewCount}` },
    { id: "graph", label: "Graph" },
    { id: "raw", label: "Raw" },
  ];
  return (
    <View style={{ flex: 1, backgroundColor: colors.surface0 }}>
      {q.sub}
      <View style={{ paddingHorizontal: layout.compact ? 12 : 16, paddingTop: 12 }}>
        <View style={{ flexDirection: "row", alignItems: "center" }}>
          <Text numberOfLines={2} style={{ color: colors.foreground, fontWeight: "700", fontSize: 16, flex: 1 }}>
            {s.title}
          </Text>
          {/* In the dot's place, not a line of its own, so the tabs do not move when the reply lands. */}
          {q.saved && !q.error ? <Freshness colors={colors} saved error={null} /> : <LiveDot colors={colors} live={crewLive > 0} />}
        </View>
        {q.error ? <Freshness colors={colors} saved={q.saved} error={q.error} /> : null}
        <View accessibilityRole="tablist" style={{ flexDirection: "row", flexWrap: "wrap", marginTop: 8, borderBottomWidth: 1, borderBottomColor: colors.border }}>
          {tabs.map((t) => {
            const on = t.id === tab;
            return (
              <Pressable
                key={t.id}
                accessibilityRole="tab"
                accessibilityState={{ selected: on }}
                onPress={() => setTab(t.id)}
                style={{ paddingVertical: 8, marginRight: layout.compact ? 14 : 20, borderBottomWidth: 2, borderBottomColor: on ? colors.foreground : "transparent" }}
              >
                <Text style={{ color: on ? colors.foreground : colors.foregroundMuted, fontWeight: on ? "700" : "400" }}>
                  {t.label}
                  {t.count !== undefined ? <Text style={{ color: colors.foregroundMuted, fontWeight: "400" }}> {t.count}</Text> : null}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>
      {tab === "overview" && file !== null && <FileCard colors={colors} swarmId={s.id} path={file} onClose={() => setFile(null)} />}
      {tab === "overview" && model !== null && <Overview colors={colors} art={art} swarm={s} model={model} links={links} />}
      {tab === "board" && (
        <Board
          // Remount per swarm: Board owns query/filter/width state that must not
          // leak across a retarget (same as Swarm's own tab/focus reset above).
          key={s.id}
          colors={colors}
          art={art}
          swarmId={s.id}
          coordinator={s.coordinator}
          members={s.members}
          posts={s.posts}
          controls={s.controls}
          canSend={s.canSend}
          draft={draft}
          exchange={q.data?.exchange ?? null}
          focus={focus}
          setFocus={setFocus}
          peek={peek}
          setPeek={setPeek}
          newAfter={newAfter?.id === s.id ? newAfter.seq : null}
        />
      )}
      {tab === "members" && model !== null && (
        <Members
          colors={colors}
          art={art}
          coordinator={s.coordinator}
          members={s.members}
          posts={s.posts}
          navigation={navigation}
          hostId={host.id}
          onPosts={showPosts}
          onRef={links.onRef}
          model={model}
        />
      )}
      {tab === "graph" && model !== null && (
        <Graph
          swarmId={s.id}
          colors={colors}
          art={art}
          coordinator={s.coordinator}
          members={s.members}
          posts={s.posts}
          model={model}
          onFocus={showPosts}
        />
      )}
      {tab === "raw" && <Raw colors={colors} swarmId={s.id} />}
    </View>
  );
}

const onAppState = (listener: () => void) => {
  const sub = AppState.addEventListener("change", listener);
  return () => sub.remove();
};

/**
 * The host marks a plugin screen's action scope inactive while another screen covers it; AppState
 * covers the app in the background (on web, a hidden tab). Subscriptions and sprite clocks run only when both hold.
 */
function ScreenGate({ children }: { children: ReactNode }) {
  const focused = useActionScope("paseo-swarm.screen") !== null;
  const active = useSyncExternalStore(onAppState, () => AppState.currentState) === "active";
  return <OnScreen.Provider value={focused && active}>{children}</OnScreen.Provider>;
}

/**
 * The list in the sidebar row's popover. A popover opens without the app's route change (whose
 * full-page restyle is the slower path this avoids; no millisecond figure is claimed — none was
 * recorded beside a measured base); rows are compact to fit the popover. Opening a swarm or the full list closes it.
 */
export function SwarmPeek({ theme, layout, openScreen, close }: PluginPopoverProps) {
  const open: PluginScreenProps["openScreen"] = (input) => {
    close();
    openScreen(input);
  };
  return (
    <ScreenGate>
      <View style={{ flex: 1, minHeight: 0, backgroundColor: theme.colors.surface0 }}>
        <SwarmList theme={theme} layout={{ ...layout, compact: true }} openScreen={open} />
        <Pressable
          accessibilityRole="link"
          onPress={() => open({ screenId: "swarms" })}
          style={{ padding: 12, borderTopWidth: 1, borderTopColor: theme.colors.border }}
        >
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>All swarms</Text>
        </Pressable>
      </View>
    </ScreenGate>
  );
}

/**
 * A row press draws the swarm in place over the hidden list first and changes the route after
 * that frame, rather than paying the route change's paint delay up front (no millisecond figure
 * is claimed for that delay — none was recorded beside a measured base). The list stays mounted
 * under the stand-in so returning needs no remount. Back still returns to the list, and the swarm keeps its own URL.
 */
export function SwarmListScreen(props: PluginScreenProps) {
  const { openScreen } = props;
  const [shown, setShown] = useState<string | null>(null);
  useEffect(() => {
    if (shown === null) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let fired = false;
    const frame = requestAnimationFrame(() => {
      timer = setTimeout(() => {
        // openScreen may synchronously re-render with a new `shown` (returning
        // via Back, or a second press before this timer settled): only the
        // generation this effect captured may clear/navigate, else a stale
        // timer fires a second openScreen for a swarm already left.
        if (fired) return;
        fired = true;
        openScreen({ screenId: "swarm", params: { id: shown } });
        setShown((cur) => (cur === shown ? null : cur));
      }, 0);
    });
    return () => {
      fired = true;
      cancelAnimationFrame(frame);
      clearTimeout(timer);
    };
  }, [shown, openScreen]);
  const open: PluginScreenProps["openScreen"] = (input) => {
    const id = input.screenId === "swarm" ? input.params?.id : undefined;
    if (typeof id === "string") setShown(id);
    else openScreen(input);
  };
  return (
    <ScreenGate>
      <View style={{ flex: 1, display: shown === null ? "flex" : "none" }}>
        <SwarmList {...props} openScreen={open} virtualized />
      </View>
      {shown !== null && <Swarm {...props} params={{ id: shown }} standIn />}
    </ScreenGate>
  );
}
export const SwarmScreen = (props: PluginScreenProps) => (
  <ScreenGate>
    <Swarm {...props} />
  </ScreenGate>
);
