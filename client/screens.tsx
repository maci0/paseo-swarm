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
import { type Art, type Colors, LiveDot, fmtTime, pressKey } from "./bits";
import { Graph } from "./graph";
import { Members } from "./members";
import { startMessage } from "./messages";
import { Overview } from "./overview";
import { FileCard, Raw } from "./raw";
import { keep, recall } from "./stash";
import type { ZodType, input as ZodInput } from "zod";

const SWARM_PREFETCH_MS = 2000;
const RESUBSCRIBE_MS = 3000;
/** Hover time before a row warms, so a pointer sweeping over the list fetches nothing. A press warms at once. */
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
      // A callback already queued when its timer was cleared can still run; only the tracked one may fire.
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
  /** Cancels every pending warm, when the list closes or leaves the screen. */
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
const plural = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;
const needYou = (n: number) => `${n} need${n === 1 ? "s" : ""} you`;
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
 * Compares rendered fields: every reply builds new summaries, so identity would re-render each row each time.
 * The callbacks are the list's stable ones.
 */
export function swarmRowPropsEqual(prev: SwarmRowProps, next: SwarmRowProps): boolean {
  const partyLen = prev.s.party.length;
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

/** A status line with the campfire, for loading, empty and error states. */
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
}: SwarmRowProps) {
  const live = s.working > 0;
  // The label replaces the row's text for a screen reader, so it carries what the row shows.
  const label = [
    s.title,
    `${s.working} working`,
    s.needsYou > 0 && needYou(s.needsYou),
    s.alerts > 0 && plural(s.alerts, "alert"),
    SOURCE_LABEL[s.source],
    ...s.providers,
    plural(s.members, "member"),
    plural(s.posts, "post"),
    s.updated && fmtTime(s.updated),
  ]
    .filter(Boolean)
    .join(", ");
  const badges = (
    <>
      {s.needsYou > 0 && (
        <Text style={{ color: colors.statusDanger, borderColor: colors.statusDanger, borderWidth: 1, borderRadius: 4, paddingHorizontal: 6, fontSize: 12, marginRight: 10 }}>
          {needYou(s.needsYou)}
        </Text>
      )}
      {s.alerts > 0 && (
        <Text style={{ color: colors.statusWarning, borderColor: colors.statusWarning, borderWidth: 1, borderRadius: 4, paddingHorizontal: 6, fontSize: 12, marginRight: 10 }}>
          {plural(s.alerts, "alert")}
        </Text>
      )}
    </>
  );
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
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
          {s.providers.length ? ` · ${s.providers.join(", ")}` : ""} · {plural(s.members, "member")} · {plural(s.posts, "post")}
          {s.updated ? ` · ${fmtTime(s.updated)}` : ""}
        </Text>
        {/* On a phone, beside the title they would leave it room for one word. */}
        {compact && (s.needsYou > 0 || s.alerts > 0) && <View style={{ flexDirection: "row", marginTop: 4 }}>{badges}</View>}
      </View>
      {!compact && badges}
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

/** `onToggle` is not compared: it is built per render and only names this group. */
export function workspaceHeaderPropsEqual(prev: WorkspaceHeaderProps, next: WorkspaceHeaderProps): boolean {
  return prev.colors === next.colors && prev.name === next.name && prev.swarms === next.swarms && prev.open === next.open;
}

const WorkspaceHeader = memo(function WorkspaceHeader({ colors, name, swarms, open, onToggle }: WorkspaceHeaderProps) {
  let live = 0;
  for (const s of swarms) if (s.working > 0) live++;
  let needsYou = 0;
  for (const s of swarms) needsYou += s.needsYou;
  return (
    <Pressable
      accessibilityRole="button"
      aria-expanded={open}
      accessibilityLabel={`${name}, ${plural(swarms.length, "swarm")}${live ? `, ${live} live` : ""}${needsYou ? `, ${needYou(needsYou)}` : ""}`}
      onPress={onToggle}
      style={{ flexDirection: "row", alignItems: "center", paddingHorizontal: 12, paddingTop: 16, paddingBottom: 6, borderBottomWidth: 1, borderBottomColor: colors.border }}
    >
      <Text style={{ color: colors.foregroundMuted, width: 16, flexShrink: 0 }}>{open ? "▾" : "▸"}</Text>
      <Text numberOfLines={1} style={{ color: colors.foreground, fontWeight: "700", fontSize: 13, flexShrink: 1 }}>
        {name}
      </Text>
      <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: 12, marginLeft: 8, flexShrink: 0 }}>
        {plural(swarms.length, "swarm")}
        {live ? ` · ${live} live` : ""}
      </Text>
      {needsYou > 0 && <Text style={{ color: colors.statusDanger, fontSize: 12, marginLeft: 8, flexShrink: 0 }}>{needYou(needsYou)}</Text>}
    </Pressable>
  );
}, workspaceHeaderPropsEqual);

/**
 * The sheets the list's rows draw: each coordinator and its party. Folded workspaces (`closed`) draw no
 * rows, so their sheets wait until the group opens.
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
  const out: string[] = [];
  for (const [coordinator, names] of byCoordinator) {
    for (const sheet of characterSheets(names, coordinator)) out.push(sheet);
  }
  return out;
}

/**
 * The sheets a swarm's default tabs draw: the coordinator and the roster. Senders outside the roster draw
 * only in Graph, which fetches its own (`graphSheetNames`).
 */
export function swarmSheetNames(s: Pick<Swarm, "coordinator" | "members">): string[] {
  const names: string[] = [s.coordinator];
  for (const m of s.members) names.push(m.name);
  return characterSheets(names, s.coordinator);
}

interface SubscriptionProps<I extends ZodType, T> {
  contract: PluginSubscriptionContract<I, ZodType<T>>;
  input: ZodInput<I>;
  onEvent: (event: T) => void;
  /** A failure stands until the next event: clearing it on each retry would flash the error line during an outage. */
  onError: (error: Error) => void;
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
    if (error) onError(error);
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
  // Restores a field the server blanks on unchanged repeats (the narrator page) from the cached event.
  merge?: ((prev: T | undefined, event: T) => T) | undefined,
) {
  const client = useQueryClient();
  // Callers pass a fresh array per render; the text is the stable identity.
  const keptKey = key.join(":");
  const stableKey = useMemo(() => key, [keptKey]);
  // Only a cold cache reads storage.
  const saved = useMemo(() => (client.getQueryData(stableKey) === undefined ? recall(keptKey, contract.event) : undefined), [client, keptKey, stableKey]);
  const [error, setError] = useState<Error | null>(null);
  // Never fetches: live events and prefetches write the cache entry.
  const q = useQuery<T>({
    queryKey: stableKey,
    queryFn: () => new Promise<T>(() => {}),
    enabled: false,
    ...(saved === undefined ? {} : { initialData: saved, initialDataUpdatedAt: 0 }),
  });
  const onEvent = useCallback(
    (event: T) => {
      setError(null);
      // An older prefetch still in flight would land after this event and overwrite it.
      void client.cancelQueries({ queryKey: stableKey });
      client.setQueryData<T>(stableKey, (prev) => (merge ? merge(prev, event) : event));
    },
    [client, merge, stableKey],
  );
  // One screen can be retargeted to another key in place; the old key's failure is not the new one's.
  const [errorKey, setErrorKey] = useState(keptKey);
  if (errorKey !== keptKey) {
    setErrorKey(keptKey);
    setError(null);
  }
  // Only a live event or prefetch moves dataUpdatedAt off the saved copy's 0.
  const isSaved = q.data !== undefined && q.dataUpdatedAt === 0;
  useEffect(() => {
    if (q.data !== undefined && !isSaved) keep(keptKey, q.data);
  }, [q.data, isSaved, keptKey]);
  const sub = enabled ? (
    <SubscriptionMount key={keptKey} contract={contract} input={input} onEvent={onEvent} onError={setError} />
  ) : null;
  return { data: q.data, error, saved: isSaved, sub };
}

/** Over data on screen: it is the copy kept from the last visit, or its refresh failed. */
const Freshness = memo(function Freshness({ colors, saved, error }: { colors: Colors; saved: boolean; error: unknown }) {
  if (!saved && !error) return null;
  const text = error ? `${saved ? "Saved copy; c" : "C"}ould not refresh: ${errorText(error)}` : "Saved copy, updating…";
  return <Text style={{ color: error ? colors.statusDanger : colors.foregroundMuted, fontSize: 12 }}>{text}</Text>;
});

/** List header: the error line, or the empty inn. */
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

/** List footer: the loading line and the saved-copy line. */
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

/** The inn backdrop's aspect ratio, or 16/9 while its size is unknown or corrupt. */
function innAspect(frameW: number, frameH: number): number {
  if (!Number.isFinite(frameW) || !Number.isFinite(frameH) || frameW <= 0 || frameH <= 0) return 16 / 9;
  const ratio = frameW / frameH;
  // Extreme sizes can still divide to 0.
  return Number.isFinite(ratio) && ratio > 0 ? ratio : 16 / 9;
}

function listRowKey(item: ListRow): string {
  return item.kind === "header" ? `header:${item.name}` : item.s.id;
}

/** The virtualized list's rows: a header per workspace, then its swarms unless it is folded. */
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
  host,
  openScreen,
  virtualized = false,
}: Pick<PluginScreenProps, "theme" | "layout" | "host" | "openScreen"> & { readonly virtualized?: boolean }) {
  const onScreen = useContext(OnScreen);
  const colors = theme.colors;
  const agy = useKeptSubscription(["swarm.list", "antigravity", host.id], watchSwarmsSub, LIST_INPUT.antigravity, onScreen, undefined);
  const paseo = useKeptSubscription(["swarm.list", "paseo", host.id], watchSwarmsSub, LIST_INPUT.paseo, onScreen, undefined);
  const swarms = useMemo(() => sortedSwarms(agy.data?.swarms, paseo.data?.swarms), [agy.data, paseo.data]);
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
  const listSheets = useMemo(() => listSheetNames(swarms, closed), [swarms, closed]);
  // Art waits for the first swarm: the loading, empty and error lines need none.
  const art = useArt(swarms.length > 0, listSheets);
  // The inn backdrop draws only on the empty list.
  const beds = useBeds(!pending && !error && swarms.length === 0, ["inn"]);
  // useRpc returns a new function each render; the refs give the prefetch the latest.
  const get = useRpc(getSwarmRpc);
  const getRef = useRef(get);
  getRef.current = get;
  const assets = useRpc(assetsRpc);
  const assetsRef = useRef(assets);
  assetsRef.current = assets;
  const client = useQueryClient();
  const warmNow = useCallback(
    (id: string) => {
      // A failure is reported by the screen that opens, through its own fetch.
      void client.prefetchQuery({ queryKey: ["swarm.get", id, host.id], queryFn: () => getRef.current({ id }), staleTime: SWARM_PREFETCH_MS }).catch(() => {});
      // The sheets go out alongside the data; the screen would ask for them only after it.
      const s = swarmsByIdRef.current.get(id);
      if (s) {
        const names: string[] = [s.coordinator];
        for (const m of s.party) names.push(m.name);
        void prefetchArt(client, (input) => assetsRef.current(input), characterSheets(names, s.coordinator)).catch(() => {});
      }
    },
    [client, host.id],
  );
  const warmRef = useRef(warmNow);
  warmRef.current = warmNow;
  const warmScheduler = useRef<WarmScheduler | null>(null);
  warmScheduler.current ??= new WarmScheduler((id) => warmRef.current(id));
  useEffect(() => () => warmScheduler.current?.clear(), [onScreen]);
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
    [colors, art, closed, layout.compact, openSwarm, toggle, warm, cool],
  );
  const agyLoading = agy.data === undefined && !agy.error;
  const paseoLoading = paseo.data === undefined && !paseo.error;
  const loading = agyLoading || paseoLoading;
  const loadingText = agyLoading && paseoLoading ? "Loading swarms…" : agyLoading ? "Loading Antigravity swarms…" : "Loading Paseo swarms…";
  const topBlock = (
    <ListHeader
      colors={colors}
      art={art}
      error={error}
      pending={pending}
      swarmCount={swarms.length}
      saved={saved}
      innUri={beds?.inn?.uri}
      innFrameW={beds?.inn?.frameW ?? 0}
      innFrameH={beds?.inn?.frameH ?? 0}
    />
  );
  const bottomBlock = <ListFooter colors={colors} art={art} pending={loading} loadingText={loadingText} saved={saved} error={error} />;
  // The full screen virtualizes; the popover keeps the host ScrollView, whose sheet gestures the plugin
  // FlatList does not promise.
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
          // The default windowSize (21 screens) would mount every animated row at once.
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
  const q = useKeptSubscription(["swarm.get", id, host.id], watchSwarmSub, subInput, !standIn && onScreen && id !== "", restoreNarratorPage);
  const s = q.data?.swarm;
  // A saved copy draws without art: its sheets would queue ahead of the fresh reply.
  const swarmSheets = useMemo(() => (s ? swarmSheetNames(s) : []), [s]);
  const art = useArt(q.data !== undefined && !q.saved, swarmSheets);
  // A full pass over the board, needed on these tabs only.
  const model = useMemo(
    () => (s && (tab === "overview" || tab === "members" || tab === "graph") ? boardModel(s) : null),
    [s, tab],
  );
  const [file, setFile] = useState<string | null>(null);
  const closeFile = useCallback(() => setFile(null), []);
  // Counts the requests to write a message; null once the board was left, so it reopens without focus.
  const [compose, setCompose] = useState<number | null>(null);
  const composeSeq = useRef(0);
  // The viewer's read cursor: posts past where it stood when this swarm was opened are "New".
  // useRpc returns a new function each render; the ref keeps it out of the effect's dependencies.
  const seen = useRpc(seenRpc);
  const markSeen = useRef(seen);
  markSeen.current = seen;
  const [newAfter, setNewAfter] = useState<{ id: string; seq: number | null } | null>(null);
  const head = useMemo(() => (s ? boardHead(s) : 0), [s]);
  const crew = useMemo(() => (s ? crewCounts(s.members) : { live: 0, alive: 0, count: 0 }), [s]);
  const swarmId = s?.id;
  // The screen can be retargeted to another swarm in place (params.id changes); reset per-swarm view state
  // during render, before anything acts on the new swarm with it.
  const [prevSwarmId, setPrevSwarmId] = useState(id);
  if (prevSwarmId !== id) {
    setPrevSwarmId(id);
    setTab("overview");
    setFocus(null);
    setPeek(null);
    setFile(null);
    setCompose(null);
    setNewAfter(null);
  }
  // The head on screen, written after the cleanups of a commit: a visit's cleanup still reads its own swarm's.
  const shownHead = useRef(0);
  useEffect(() => {
    shownHead.current = head;
  }, [head, swarmId]);
  useEffect(() => {
    if (swarmId === undefined || standIn) return;
    // The first snapshot's mark sets the divider; the one at the end covers the posts that arrived during the visit.
    let live = true;
    // Without a reply there is no divider; the next visit marks again.
    void markSeen
      .current({ id: swarmId, seq: head })
      .then(({ previous }) => {
        if (live) setNewAfter((cur) => (cur?.id === swarmId ? cur : { id: swarmId, seq: previous }));
      })
      .catch(() => {});
    return () => {
      live = false;
      if (shownHead.current > head) void markSeen.current({ id: swarmId, seq: shownHead.current }).catch(() => {});
    };
    // `head` is left out on purpose: the closure keeps the first snapshot's.
  }, [swarmId, standIn]);
  const showPosts = (name: string | null) => {
    setFocus(name);
    setTab("board");
  };
  const openAgent = (name: string) => {
    const agentId = s?.members.find((m) => m.name === name)?.agentId;
    if (agentId && navigation) navigation.openAgent({ agentId, serverId: host.id });
    else showPosts(name);
  };
  // Memoized so art and state updates do not re-render Overview. Above the loading return: a hook skipped
  // while `s` is null makes React throw (#310) when the swarm arrives.
  const links = useMemo(
    () => s && ({
      onRef: (seq: number) => {
        setPeek(seq);
        setTab("board");
      },
      onMember: showPosts,
      onOpenConv: openAgent,
      onFile: setFile,
      onFeedback: s.canSend
        ? (item?: string) => {
            if (item) startMessage(s.id, feedbackDraft(item));
            setCompose(++composeSeq.current);
            setTab("board");
          }
        : null,
    }),
    // showPosts and openAgent close over these.
    [s, navigation, host.id],
  );
  if (!s || !links) {
    return (
      <View style={{ flex: 1, backgroundColor: colors.surface0 }}>
        {q.sub}
        <Message
          colors={colors}
          art={art}
          error={Boolean(q.error)}
          text={q.error ? `Could not load swarm: ${errorText(q.error)}` : q.data === undefined || q.saved ? "Loading…" : "Swarm not found."}
        />
      </View>
    );
  }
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
            const press = () => {
              setTab(t.id);
              if (t.id !== "board") setCompose(null);
            };
            return (
              <Pressable
                key={t.id}
                accessibilityRole="tab"
                aria-selected={on}
                onPress={press}
                // On the open tab a press does nothing, so Space stays with the replay.
                {...(on ? {} : pressKey(" ", press))}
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
      {tab === "overview" && file !== null && <FileCard colors={colors} hostId={host.id} swarmId={s.id} path={file} onClose={closeFile} />}
      {tab === "overview" && model !== null && <Overview colors={colors} art={art} swarm={s} model={model} links={links} />}
      {tab === "board" && (
        <Board
          // Remounts per swarm: Board holds its own search and filter state.
          key={s.id}
          colors={colors}
          art={art}
          swarmId={s.id}
          coordinator={s.coordinator}
          members={s.members}
          posts={s.posts}
          controls={s.controls}
          canSend={s.canSend}
          compose={compose}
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
      {tab === "raw" && <Raw colors={colors} hostId={host.id} swarmId={s.id} />}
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
 * The list in the sidebar row's popover, which opens without the app's slower route change. Opening a
 * swarm or the full list closes it.
 */
export function SwarmPeek({ theme, layout, host, openScreen, close }: PluginPopoverProps) {
  const open: PluginScreenProps["openScreen"] = (input) => {
    close();
    openScreen(input);
  };
  return (
    <ScreenGate>
      <View style={{ flex: 1, minHeight: 0, backgroundColor: theme.colors.surface0 }}>
        <SwarmList theme={theme} layout={{ ...layout, compact: true }} host={host} openScreen={open} />
        <Pressable
          accessibilityRole="link"
          onPress={() => open({ screenId: "swarms" })}
          {...pressKey("Enter", () => open({ screenId: "swarms" }))}
          style={{ padding: 12, borderTopWidth: 1, borderTopColor: theme.colors.border }}
        >
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>All swarms</Text>
        </Pressable>
      </View>
    </ScreenGate>
  );
}

/**
 * A row press draws the swarm over the hidden list first and changes the route after that frame, so the
 * press shows at once. The list stays mounted, so returning needs no remount.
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
        // Only this effect's own timer may navigate, and once.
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
