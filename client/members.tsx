import type { PluginHostNavigationActions } from "@getpaseo/plugin/client";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Pressable, Text, TextInput, View } from "react-native";
import type { Member, Post } from "../shared/swarm";
import { Avatar, type Colors } from "./common";

function stateColor(c: Colors, state: Member["state"]): string {
  return state === "working" ? c.statusSuccess : state === "waiting" ? c.statusWarning : c.foregroundMuted;
}

function MemberRow({
  colors,
  member,
  lastSeq,
  onOpen,
}: {
  colors: Colors;
  member: Member;
  lastSeq: number | undefined;
  onOpen?: () => void;
}) {
  const retired = member.state === "killed";
  return (
    <Pressable
      accessibilityRole={onOpen ? "button" : "text"}
      accessibilityLabel={`${member.name}, ${member.state}`}
      disabled={!onOpen}
      onPress={onOpen}
      style={{
        flexDirection: "row",
        paddingVertical: 10,
        paddingHorizontal: 12,
        borderBottomWidth: 1,
        borderBottomColor: colors.border,
      }}
    >
      <Avatar colors={colors} name={member.name} size={40} dim={retired} />
      <View style={{ flex: 1, marginLeft: 12 }}>
        <View style={{ flexDirection: "row", alignItems: "baseline" }}>
          <Text style={{ color: colors.foreground, fontWeight: "700", marginRight: 6 }}>@{member.name}</Text>
          <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: 12, flex: 1 }}>
            {member.role}
          </Text>
          <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
            {member.model}
            {lastSeq ? ` · #${lastSeq}` : ""}
          </Text>
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", marginTop: 2 }}>
          <Text style={{ color: stateColor(colors, member.state), fontSize: 12, marginRight: 6 }}>{member.state}</Text>
          <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: 13, flex: 1 }}>
            {member.last}
          </Text>
        </View>
      </View>
    </Pressable>
  );
}

export function Members({
  colors,
  members,
  posts,
  navigation,
  hostId,
}: {
  colors: Colors;
  members: readonly Member[];
  posts: readonly Post[];
  navigation: PluginHostNavigationActions | undefined;
  hostId: string;
}) {
  const [query, setQuery] = useState("");
  const [showRetired, setShowRetired] = useState(true);
  const q = query.trim().toLowerCase();
  const hits = members.filter((m) => !q || `${m.name} ${m.role} ${m.model}`.toLowerCase().includes(q));
  const lastSeq = (name: string) => posts.findLast((p) => p.from === name)?.seq;
  const row = (m: Member) => (
    <MemberRow
      key={m.name}
      colors={colors}
      member={m}
      lastSeq={lastSeq(m.name)}
      onOpen={m.agentId && navigation ? () => navigation.openAgent({ agentId: m.agentId ?? "", serverId: hostId }) : undefined}
    />
  );
  const active = hits.filter((m) => m.state !== "killed");
  const retired = hits.filter((m) => m.state === "killed");
  return (
    <View style={{ flex: 1 }}>
      <TextInput
        value={query}
        onChangeText={setQuery}
        placeholder="Search members"
        placeholderTextColor={colors.foregroundMuted}
        accessibilityLabel="Search members"
        style={{
          margin: 12,
          paddingHorizontal: 12,
          paddingVertical: 8,
          borderRadius: 8,
          backgroundColor: colors.surface1,
          color: colors.foreground,
        }}
      />
      <ScrollView style={{ flex: 1 }}>
        {active.map(row)}
        {retired.length > 0 && (
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: showRetired }}
            onPress={() => setShowRetired((v) => !v)}
            style={{ flexDirection: "row", padding: 12, marginTop: 8 }}
          >
            <Text style={{ color: colors.foregroundMuted, fontWeight: "700", fontSize: 12, flex: 1 }}>
              RETIRED {retired.length}
            </Text>
            <Text style={{ color: colors.foregroundMuted }}>{showRetired ? "▴" : "▾"}</Text>
          </Pressable>
        )}
        {showRetired && retired.map(row)}
      </ScrollView>
    </View>
  );
}
