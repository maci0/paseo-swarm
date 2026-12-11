import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { useActionScope, useRpc } from "@getpaseo/plugin/client";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { AppState, Image, Pressable, Text, View } from "react-native";
import { PARTY_SIZE, type Sheet, type SwarmSummary, byUrgency, errorText, getSwarmRpc, listSwarmsRpc, seenRpc } from "../shared/swarm";
import { feedbackDraft } from "../shared/narrator";
import { boardModel } from "../shared/tasks";
import { Character, OnScreen, Sprite, useArt } from "./art";
import { Board } from "./board";
import { type Colors, LiveDot, fmtTime } from "./common";
import { Graph } from "./graph";
import { Members } from "./members";
import { Overview } from "./overview";
import { FileCard, Raw } from "./raw";

const LIST_POLL_MS = 5000;
const SWARM_POLL_MS = 2000;

type Tab = "overview" | "board" | "members" | "graph" | "raw";
type Art = Readonly<Record<string, Sheet>> | undefined;
/** Widest character frame (ninja) is 1.31 wide per unit of height. */
const MAX_ASPECT = 1.35;
const LEAD_H = 44;
const PARTY_H = 28;
const PARTY_OVERLAP = 12;
/** Commander plus PARTY_SIZE overlapping small sprites. */
const PARTY_W = Math.ceil(LEAD_H * MAX_ASPECT + PARTY_SIZE * (PARTY_H * MAX_ASPECT - PARTY_OVERLAP));

const SOURCE_LABEL: Record<SwarmSummary["source"], string> = { antigravity: "Antigravity", paseo: "Paseo" };

/** A status line with the campfire, for loading, empty and error states. */
function Message({ colors, art, text, error = false }: { colors: Colors; art: Art; text: string; error?: boolean }) {
  return (
    <View style={{ alignItems: "center", padding: 24 }}>
      {art?.campfire && !error && <Sprite sheet={art.campfire} height={64} label="Campfire" />}
      <Text selectable style={{ color: error ? colors.statusDanger : colors.foregroundMuted, marginTop: 8, textAlign: "center", maxWidth: 420 }}>
        {text}
      </Text>
    </View>
  );
}

function SwarmRow({ colors, art, s, compact, onPress }: { colors: Colors; art: Art; s: SwarmSummary; compact: boolean; onPress: () => void }) {
  const live = s.working > 0;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${s.title}, ${s.members} members, ${s.working} working${s.needsYou ? `, ${s.needsYou} need you` : ""}${s.alerts ? `, ${s.alerts} alerts` : ""}`}
      onPress={onPress}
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
}

/** Groups in server order, so the workspace holding the most urgent swarm comes first. */
function byWorkspace(swarms: readonly SwarmSummary[]): [string, SwarmSummary[]][] {
  const groups = new Map<string, SwarmSummary[]>();
  for (const s of swarms) {
    const key = s.workspace || "Other";
    groups.set(key, [...(groups.get(key) ?? []), s]);
  }
  return [...groups];
}

function WorkspaceHeader({
  colors,
  name,
  swarms,
  open,
  onToggle,
}: {
  colors: Colors;
  name: string;
  swarms: readonly SwarmSummary[];
  open: boolean;
  onToggle: () => void;
}) {
  const live = swarms.filter((s) => s.working > 0).length;
  const needsYou = swarms.reduce((n, s) => n + s.needsYou, 0);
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
}

function SwarmList({ theme, layout, openScreen }: PluginScreenProps) {
  const onScreen = useContext(OnScreen);
  const colors = theme.colors;
  const list = useRpc(listSwarmsRpc);
  const agy = useQuery({ queryKey: ["swarm.list", "antigravity"], queryFn: () => list({ source: "antigravity" }), refetchInterval: LIST_POLL_MS, enabled: onScreen });
  const paseo = useQuery({ queryKey: ["swarm.list", "paseo"], queryFn: () => list({ source: "paseo" }), refetchInterval: LIST_POLL_MS, enabled: onScreen });
  const swarms = [...(agy.data?.swarms ?? []), ...(paseo.data?.swarms ?? [])].sort(byUrgency);
  const error = agy.error ?? paseo.error;
  const pending = agy.isPending || paseo.isPending;
  const art = useArt(swarms.length > 0 || !pending);
  const [closed, setClosed] = useState<ReadonlySet<string>>(new Set());
  const toggle = (name: string) =>
    setClosed((prev) => {
      const next = new Set(prev);
      if (!next.delete(name)) next.add(name);
      return next;
    });
  return (
    <ScrollView style={{ flex: 1, backgroundColor: colors.surface0 }}>
      {error ? <Message colors={colors} art={art} error text={`Could not load swarms: ${String(error)}`} /> : null}
      {!pending && !error && swarms.length === 0 ? (
        <View style={{ alignItems: "center" }}>
          {art?.inn && (
            <Image
              accessibilityIgnoresInvertColors
              source={{ uri: art.inn.uri }}
              resizeMode="cover"
              style={{ width: "100%", maxWidth: 640, aspectRatio: art.inn.frameW / art.inn.frameH, marginTop: 16, borderRadius: 12 }}
            />
          )}
          <Message
            colors={colors}
            art={undefined}
            text="The inn is quiet. Run /swarm in Antigravity, or have an agent start Paseo agents or native subagents (Claude, Codex, Grok, agy), and the party shows up here."
          />
        </View>
      ) : null}
      {byWorkspace(swarms).map(([name, group]) => (
        <View key={name}>
          <WorkspaceHeader colors={colors} name={name} swarms={group} open={!closed.has(name)} onToggle={() => toggle(name)} />
          {!closed.has(name) &&
            group.map((s) => (
              <SwarmRow key={s.id} colors={colors} art={art} s={s} compact={layout.compact} onPress={() => openScreen({ screenId: "swarm", params: { id: s.id } })} />
            ))}
        </View>
      ))}
      {pending ? (
        <Message colors={colors} art={art} text={agy.isPending && paseo.isPending ? "Loading swarms…" : agy.isPending ? "Loading Antigravity swarms…" : "Loading Paseo swarms…"} />
      ) : null}
    </ScrollView>
  );
}

function Swarm({ theme, layout, params, navigation, host }: PluginScreenProps) {
  const onScreen = useContext(OnScreen);
  const colors = theme.colors;
  const id = params.id ?? "";
  const [tab, setTab] = useState<Tab>("overview");
  const [focus, setFocus] = useState<string | null>(null);
  const [peek, setPeek] = useState<number | null>(null);
  const get = useRpc(getSwarmRpc);
  const q = useQuery({ queryKey: ["swarm.get", id], queryFn: () => get({ id }), refetchInterval: SWARM_POLL_MS, enabled: onScreen && id !== "" });
  const s = q.data?.swarm;
  const art = useArt(q.data !== undefined);
  const model = useMemo(() => (s ? boardModel(s) : null), [s]);
  const [file, setFile] = useState<string | null>(null);
  // Text the composer opens with (feedback on a narrator item); `at` remounts it on each request.
  const [draft, setDraft] = useState<{ text: string; at: number } | null>(null);
  // The viewer's read cursor: posts past where it stood when this swarm was opened are "New".
  // useRpc returns a new function each render; a ref keeps it out of the effect's dependencies.
  const seen = useRpc(seenRpc);
  const markSeen = useRef(seen);
  markSeen.current = seen;
  const [newAfter, setNewAfter] = useState<{ id: string; seq: number | null } | null>(null);
  const head = s ? Math.max(s.posts.at(-1)?.seq ?? 0, s.controls.at(-1)?.seq ?? 0) : 0;
  const swarmId = s?.id;
  useEffect(() => {
    if (swarmId === undefined) return;
    // The first reply per swarm holds where the cursor stood before this visit; later ones only move it.
    void markSeen.current({ id: swarmId, seq: head }).then(({ previous }) =>
      setNewAfter((cur) => (cur?.id === swarmId ? cur : { id: swarmId, seq: previous })),
    );
  }, [swarmId, head]);
  if (!s || !model) {
    return (
      <View style={{ flex: 1, backgroundColor: colors.surface0 }}>
        <Message
          colors={colors}
          art={art}
          error={Boolean(q.error)}
          text={q.error ? `Could not load swarm: ${errorText(q.error)}` : q.isPending ? "Loading…" : "Swarm not found."}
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
  const links = {
    onRef: (seq: number) => {
      setPeek(seq);
      setTab("board");
    },
    onMember: showPosts,
    onOpenConv: openAgent,
    onFile: setFile,
    onFeedback: s.canSend
      ? (item?: string) => {
          setDraft({ text: item ? feedbackDraft(item) : "", at: Date.now() });
          setTab("board");
        }
      : null,
  };
  const crew = s.members.filter((m) => !m.support);
  const tabs: { id: Tab; label: string; count?: string }[] = [
    { id: "overview", label: "Overview" },
    { id: "board", label: "Board", count: String(s.posts.length + s.controls.length) },
    { id: "members", label: "Members", count: `${crew.filter((m) => m.state !== "killed").length} / ${crew.length}` },
    { id: "graph", label: "Graph" },
    { id: "raw", label: "Raw" },
  ];
  return (
    <View style={{ flex: 1, backgroundColor: colors.surface0 }}>
      <View style={{ paddingHorizontal: layout.compact ? 12 : 16, paddingTop: 12 }}>
        <View style={{ flexDirection: "row", alignItems: "center" }}>
          <Text numberOfLines={2} style={{ color: colors.foreground, fontWeight: "700", fontSize: 16, flex: 1 }}>
            {s.title}
          </Text>
          <LiveDot colors={colors} live={crew.some((m) => m.state === "working")} />
        </View>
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
      {tab === "overview" && <Overview colors={colors} art={art} swarm={s} model={model} links={links} />}
      {tab === "board" && (
        <Board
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
      {tab === "members" && (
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
      {tab === "graph" && (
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
 * covers the app in the background (on web, a hidden tab). Polls and sprite clocks run only when both hold.
 */
function ScreenGate({ children }: { children: ReactNode }) {
  const focused = useActionScope("paseo-swarm.screen") !== null;
  const active = useSyncExternalStore(onAppState, () => AppState.currentState) === "active";
  return <OnScreen.Provider value={focused && active}>{children}</OnScreen.Provider>;
}

export const SwarmListScreen = (props: PluginScreenProps) => (
  <ScreenGate>
    <SwarmList {...props} />
  </ScreenGate>
);
export const SwarmScreen = (props: PluginScreenProps) => (
  <ScreenGate>
    <Swarm {...props} />
  </ScreenGate>
);
