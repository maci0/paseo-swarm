import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { type SwarmSummary, getSwarmRpc, listSwarmsRpc } from "../shared/swarm";
import { Board } from "./board";
import { Avatar, type Colors, LiveDot, fmtTime } from "./common";
import { Graph } from "./graph";
import { Members } from "./members";

const LIST_POLL_MS = 5000;
const SWARM_POLL_MS = 2000;

type Tab = "board" | "members" | "graph";

function Message({ colors, text }: { colors: Colors; text: string }) {
  return <Text style={{ color: colors.foregroundMuted, padding: 16 }}>{text}</Text>;
}

function SwarmRow({ colors, s, onPress }: { colors: Colors; s: SwarmSummary; onPress: () => void }) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${s.title}, ${s.members} members, ${s.working} working`}
      onPress={onPress}
      style={{ flexDirection: "row", alignItems: "center", padding: 12, borderBottomWidth: 1, borderBottomColor: colors.border }}
    >
      <Avatar colors={colors} name={s.coordinator} size={36} />
      <View style={{ flex: 1, marginHorizontal: 12 }}>
        <Text numberOfLines={1} style={{ color: colors.foreground, fontWeight: "700" }}>
          {s.title}
        </Text>
        <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: 12 }}>
          {s.source === "antigravity" ? "Antigravity" : "Paseo"} · {s.members} members · {s.posts} posts
          {s.updated ? ` · ${fmtTime(s.updated)}` : ""}
        </Text>
      </View>
      <LiveDot colors={colors} live={s.working > 0} />
    </Pressable>
  );
}

export function SwarmListScreen({ theme, openScreen }: PluginScreenProps) {
  const colors = theme.colors;
  const list = useRpc(listSwarmsRpc);
  const q = useQuery({ queryKey: ["swarm.list"], queryFn: () => list({}), refetchInterval: LIST_POLL_MS });
  return (
    <ScrollView style={{ flex: 1, backgroundColor: colors.surface0 }}>
      {q.error ? <Message colors={colors} text={`Could not load swarms: ${String(q.error)}`} /> : null}
      {q.isPending ? <Message colors={colors} text="Loading swarms…" /> : null}
      {q.data?.swarms.length === 0 ? (
        <Message
          colors={colors}
          text="No swarms yet. Run /swarm in Antigravity, or have an agent start Paseo or native subagents."
        />
      ) : null}
      {q.data?.swarms.map((s) => (
        <SwarmRow key={s.id} colors={colors} s={s} onPress={() => openScreen({ screenId: "swarm", params: { id: s.id } })} />
      ))}
    </ScrollView>
  );
}

export function SwarmScreen({ theme, layout, params, navigation, host }: PluginScreenProps) {
  const colors = theme.colors;
  const id = params.id ?? "";
  const [tab, setTab] = useState<Tab>("board");
  const get = useRpc(getSwarmRpc);
  const q = useQuery({ queryKey: ["swarm.get", id], queryFn: () => get({ id }), refetchInterval: SWARM_POLL_MS, enabled: id !== "" });
  const s = q.data?.swarm;
  if (!s) {
    return (
      <View style={{ flex: 1, backgroundColor: colors.surface0 }}>
        <Message colors={colors} text={q.error ? `Could not load swarm: ${String(q.error)}` : q.isPending ? "Loading…" : "Swarm not found."} />
      </View>
    );
  }
  const tabs: { id: Tab; label: string; count?: number }[] = [
    { id: "board", label: "Board", count: s.posts.length },
    { id: "members", label: "Members", count: s.members.filter((m) => m.state !== "killed").length },
    { id: "graph", label: "Graph" },
  ];
  return (
    <View style={{ flex: 1, backgroundColor: colors.surface0 }}>
      <View style={{ paddingHorizontal: layout.compact ? 12 : 16, paddingTop: 12 }}>
        <View style={{ flexDirection: "row", alignItems: "center" }}>
          <Text numberOfLines={2} style={{ color: colors.foreground, fontWeight: "700", fontSize: 16, flex: 1 }}>
            {s.title}
          </Text>
          <LiveDot colors={colors} live={s.members.some((m) => m.state === "working")} />
        </View>
        <View style={{ flexDirection: "row", marginTop: 8, borderBottomWidth: 1, borderBottomColor: colors.border }}>
          {tabs.map((t) => {
            const on = t.id === tab;
            return (
              <Pressable
                key={t.id}
                accessibilityRole="tab"
                accessibilityState={{ selected: on }}
                onPress={() => setTab(t.id)}
                style={{ paddingVertical: 8, marginRight: 20, borderBottomWidth: 2, borderBottomColor: on ? colors.foreground : "transparent" }}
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
      {tab === "board" && <Board colors={colors} posts={s.posts} />}
      {tab === "members" && (
        <Members colors={colors} members={s.members} posts={s.posts} navigation={navigation} hostId={host.id} />
      )}
      {tab === "graph" && <Graph swarmId={s.id} colors={colors} coordinator={s.coordinator} members={s.members} posts={s.posts} />}
    </View>
  );
}
