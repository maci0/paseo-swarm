import type { PluginAgentSnapshot, PluginTheme } from "@getpaseo/plugin";
import {
  type PluginHostNavigationActions,
  useAgent,
  useAgents,
  usePaseo,
  useWorkspace,
} from "@getpaseo/plugin/client";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import { useEffect, useRef, useState } from "react";
import { Animated, Pressable, Text, View } from "react-native";
import { type NativeStatus, type NativeSubagent, nativeSubagents } from "./native";

const TIMELINE_TAIL = 300;
const REFETCH_DEBOUNCE_MS = 1000;
const PULSE_MS = 700;
const INDENT = 18;

type Colors = PluginTheme["colors"];
type AgentStatus = PluginAgentSnapshot["status"];
type Navigation = PluginHostNavigationActions | undefined;

interface Ctx {
  readonly colors: Colors;
  readonly navigation: Navigation;
}

function agentColor(c: Colors, status: AgentStatus, attention: PluginAgentSnapshot["attentionReason"]): string {
  if (attention === "permission") return c.statusWarning;
  if (status === "error") return c.statusDanger;
  if (status === "running") return c.accent;
  if (status === "initializing") return c.statusWarning;
  if (status === "idle") return c.statusSuccess;
  return c.foregroundMuted;
}

function nativeColor(c: Colors, status: NativeStatus): string {
  if (status === "running") return c.accent;
  if (status === "completed") return c.statusSuccess;
  if (status === "failed") return c.statusDanger;
  return c.foregroundMuted;
}

function Dot({ color, live }: { color: string; live: boolean }) {
  const opacity = useRef(new Animated.Value(1)).current;
  useEffect(() => {
    if (!live) {
      opacity.setValue(1);
      return;
    }
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(opacity, { toValue: 0.25, duration: PULSE_MS, useNativeDriver: true }),
        Animated.timing(opacity, { toValue: 1, duration: PULSE_MS, useNativeDriver: true }),
      ]),
    );
    loop.start();
    return () => loop.stop();
  }, [live, opacity]);
  return (
    <Animated.View
      style={{ width: 10, height: 10, borderRadius: 5, backgroundColor: color, opacity, marginRight: 8 }}
    />
  );
}

function Card({
  ctx,
  color,
  live,
  title,
  subtitle,
  onPress,
  label,
}: {
  ctx: Ctx;
  color: string;
  live: boolean;
  title: string;
  subtitle: string;
  onPress?: () => void;
  label: string;
}) {
  const { colors } = ctx;
  return (
    <Pressable
      accessibilityRole={onPress ? "button" : "text"}
      accessibilityLabel={label}
      disabled={!onPress}
      onPress={onPress}
      style={{
        flexDirection: "row",
        alignItems: "center",
        paddingVertical: 8,
        paddingHorizontal: 10,
        marginVertical: 3,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: live ? color : colors.border,
        backgroundColor: colors.surface1,
      }}
    >
      <Dot color={color} live={live} />
      <View style={{ flex: 1 }}>
        <Text numberOfLines={1} style={{ color: colors.foreground, fontWeight: "600" }}>
          {title}
        </Text>
        <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: 12 }}>
          {subtitle}
        </Text>
      </View>
    </Pressable>
  );
}

function Branch({ ctx, children }: { ctx: Ctx; children: React.ReactNode }) {
  return (
    <View
      style={{ marginLeft: INDENT / 2, paddingLeft: INDENT / 2, borderLeftWidth: 1, borderLeftColor: ctx.colors.border }}
    >
      {children}
    </View>
  );
}

/** Reads sub_agent tool calls from the agent's timeline, again whenever the agent shows activity. */
function useNativeSubagents(agentId: string, lastActivityAt: string | undefined): NativeSubagent[] {
  const paseo = usePaseo();
  const [items, setItems] = useState<NativeSubagent[]>([]);
  useEffect(() => {
    let cancelled = false;
    const timer = setTimeout(() => {
      paseo.agents
        .ref(agentId)
        .timeline.refetch({ direction: "tail", limit: TIMELINE_TAIL })
        .then((page) => {
          if (!cancelled) setItems(nativeSubagents(page.entries));
        })
        .catch((error: unknown) => console.error("[swarm] timeline refetch failed", agentId, error));
    }, REFETCH_DEBOUNCE_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [paseo, agentId, lastActivityAt]);
  return items;
}

function NativeNode({ ctx, sub, onPress }: { ctx: Ctx; sub: NativeSubagent; onPress?: () => void }) {
  const color = nativeColor(ctx.colors, sub.status);
  const actions = sub.actions > 0 ? ` · ${sub.actions} actions` : "";
  return (
    <Card
      ctx={ctx}
      color={color}
      live={sub.status === "running"}
      title={sub.description || sub.kind}
      subtitle={`native ${sub.kind} · ${sub.status}${actions}`}
      onPress={onPress}
      label={`Native subagent ${sub.kind}, ${sub.status}`}
    />
  );
}

export function AgentNode({ ctx, agentId }: { ctx: Ctx; agentId: string }) {
  const agent = useAgent(agentId, (a) => a);
  const children = useAgents({ where: (a) => a.parentAgentId === agentId, orderBy: "createdAt" });
  const native = useNativeSubagents(agentId, agent?.lastActivityAt);
  if (!agent) return null;
  const color = agentColor(ctx.colors, agent.status, agent.attentionReason);
  const open = ctx.navigation
    ? () => ctx.navigation?.openAgent({ agentId, serverId: agent.hostId })
    : undefined;
  const meta = [agent.provider, agent.model, agent.status, agent.background ? "background" : null]
    .filter(Boolean)
    .join(" · ");
  return (
    <View>
      <Card
        ctx={ctx}
        color={color}
        live={agent.status === "running" || agent.status === "initializing"}
        title={agent.title ?? agent.id.slice(0, 8)}
        subtitle={meta}
        onPress={open}
        label={`Agent ${agent.title ?? agent.id}, ${agent.provider}, ${agent.status}`}
      />
      {children.length + native.length > 0 && (
        <Branch ctx={ctx}>
          {native.map((sub) => (
            <NativeNode key={sub.callId} ctx={ctx} sub={sub} onPress={open} />
          ))}
          {children.map((ref) => (
            <AgentNode key={ref.id} ctx={ctx} agentId={ref.id} />
          ))}
        </Branch>
      )}
    </View>
  );
}

function Summary({ ctx, workspaceId }: { ctx: Ctx; workspaceId?: string }) {
  const inScope = (a: PluginAgentSnapshot) => workspaceId === undefined || a.workspaceId === workspaceId;
  const running = useAgents({ where: (a) => inScope(a) && a.status === "running" }).length;
  const waiting = useAgents({ where: (a) => inScope(a) && a.attentionReason === "permission" }).length;
  const failed = useAgents({ where: (a) => inScope(a) && a.status === "error" }).length;
  const total = useAgents({ where: inScope }).length;
  const { colors } = ctx;
  const stat = (n: number, label: string, color: string) => (
    <Text style={{ color, marginRight: 16, fontWeight: "600" }}>
      {n} {label}
    </Text>
  );
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", marginBottom: 12 }}>
      {stat(total, "agents", colors.foreground)}
      {stat(running, "running", colors.accent)}
      {stat(waiting, "waiting", colors.statusWarning)}
      {stat(failed, "failed", colors.statusDanger)}
    </View>
  );
}

function WorkspaceHeading({ ctx, workspaceId }: { ctx: Ctx; workspaceId: string }) {
  const name = useWorkspace(workspaceId, (w) => w.name);
  return (
    <Text style={{ color: ctx.colors.foregroundMuted, marginTop: 12, marginBottom: 4, fontSize: 12 }}>
      {(name ?? workspaceId).toUpperCase()}
    </Text>
  );
}

/** Agents whose parent is null are roots; Paseo, Claude, Codex and Antigravity children hang off them. */
export function Swarm({
  colors,
  navigation,
  compact,
  workspaceId,
}: {
  colors: Colors;
  navigation: Navigation;
  compact: boolean;
  workspaceId?: string;
}) {
  const ctx: Ctx = { colors, navigation };
  const groups = useAgents({
    where: (a) =>
      a.parentAgentId === null &&
      a.status !== "closed" &&
      (workspaceId === undefined || a.workspaceId === workspaceId),
    orderBy: ["lastActivityAt", "desc"],
    groupBy: (a) => a.workspaceId,
  });
  return (
    <ScrollView style={{ flex: 1, backgroundColor: colors.surface0 }}>
      <View style={{ padding: compact ? 12 : 20 }}>
        <Summary ctx={ctx} workspaceId={workspaceId} />
        {groups.length === 0 && (
          <Text style={{ color: colors.foregroundMuted }}>No active agents.</Text>
        )}
        {groups.map((group) => (
          <View key={group.key}>
            {workspaceId === undefined && <WorkspaceHeading ctx={ctx} workspaceId={group.key} />}
            {group.items.map((ref) => (
              <AgentNode key={ref.id} ctx={ctx} agentId={ref.id} />
            ))}
          </View>
        ))}
      </View>
    </ScrollView>
  );
}
