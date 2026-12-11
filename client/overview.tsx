import { ScrollView } from "@getpaseo/plugin/client/ui";
import type { ReactNode } from "react";
import { Linking, Pressable, Text, View } from "react-native";
import { DONE } from "../shared/replay";
import type { Member, Overview as NarratorView, Sheet, Swarm, ViewAction, ViewRef } from "../shared/swarm";
import { Character } from "./art";
import { Chip, type Colors, Tag, fmtTime } from "./common";

type Art = Readonly<Record<string, Sheet>> | undefined;
type Workstream = NarratorView["workstreams"][number];
type Attention = NarratorView["attention"][number];

const OWNER_H = 24;
/** Board milestones shown when no narrator writes an Overview. */
const BOARD_MILESTONES = 8;

/** Taps from the Overview into the rest of the swarm screen. */
export interface OverviewLinks {
  readonly onRef: (seq: number) => void;
  readonly onMember: (name: string) => void;
  readonly onOpenConv: (name: string) => void;
}

function Section({ colors, title, count, children }: { colors: Colors; title: string; count?: number; children: ReactNode }) {
  return (
    <View style={{ marginTop: 20 }}>
      <Text accessibilityRole="header" style={{ color: colors.foregroundMuted, fontWeight: "700", fontSize: 12, marginBottom: 8 }}>
        {title.toUpperCase()}
        {count !== undefined ? ` ${count}` : ""}
      </Text>
      {children}
    </View>
  );
}

function Card({ colors, edge, children }: { colors: Colors; edge?: string; children: ReactNode }) {
  return (
    <View
      style={{
        padding: 12,
        marginBottom: 8,
        borderRadius: 8,
        backgroundColor: colors.surface1,
        borderLeftWidth: edge ? 3 : 0,
        borderLeftColor: edge,
      }}
    >
      {children}
    </View>
  );
}

function Refs({ colors, refs, links }: { colors: Colors; refs: readonly ViewRef[]; links: OverviewLinks }) {
  if (refs.length === 0) return null;
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, marginTop: 6 }}>
      {refs.map((r) =>
        "seq" in r ? (
          <Chip key={`s${r.seq}`} colors={colors} label={`#${r.seq}`} onPress={() => links.onRef(r.seq)} />
        ) : (
          <Chip key={`m${r.member}`} colors={colors} label={`@${r.member}`} onPress={() => links.onMember(r.member)} />
        ),
      )}
    </View>
  );
}

function Actions({ colors, actions, links }: { colors: Colors; actions: readonly ViewAction[]; links: OverviewLinks }) {
  if (actions.length === 0) return null;
  const run = (a: ViewAction) => {
    if (a.type === "open_conv") links.onOpenConv(a.target);
    else if (a.type === "board_post") links.onRef(a.target);
    else void Linking.openURL(a.target);
  };
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, marginTop: 8 }}>
      {actions.map((a) => (
        <Pressable
          key={`${a.type}:${a.target}`}
          accessibilityRole={a.type === "url" ? "link" : "button"}
          onPress={() => run(a)}
          style={{ paddingHorizontal: 10, paddingVertical: 5, borderRadius: 6, backgroundColor: colors.accent }}
        >
          <Text style={{ color: colors.accentForeground, fontSize: 13, fontWeight: "600" }}>
            {a.label}
            {a.type === "url" ? " ↗" : ""}
          </Text>
        </Pressable>
      ))}
    </View>
  );
}

function severityColor(c: Colors, s: Attention["severity"]): string {
  return s === "high" ? c.statusDanger : s === "med" ? c.statusWarning : c.foregroundMuted;
}

function stateColor(c: Colors, s: Workstream["state"]): string {
  if (s === "active") return c.statusSuccess;
  if (s === "blocked" || s === "failed") return c.statusDanger;
  if (s === "review") return c.statusWarning;
  return c.foregroundMuted;
}

function WorkstreamRow({
  colors,
  art,
  coordinator,
  byName,
  ws,
  links,
}: {
  colors: Colors;
  art: Art;
  coordinator: string;
  byName: ReadonlyMap<string, Member>;
  ws: Workstream;
  links: OverviewLinks;
}) {
  return (
    <View style={{ paddingVertical: 8, borderTopWidth: 1, borderTopColor: colors.border }}>
      <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap" }}>
        <Tag colors={colors} text={ws.state} color={stateColor(colors, ws.state)} />
        <Text style={{ color: colors.foreground, fontWeight: "600", marginLeft: 4, flexShrink: 1 }}>{ws.title}</Text>
        <View style={{ flexDirection: "row", marginLeft: "auto" }}>
          {ws.owners.map((o) => (
            <Pressable key={o} accessibilityRole="button" accessibilityLabel={`Show posts of ${o}`} onPress={() => links.onMember(o)} style={{ marginLeft: 4 }}>
              <Character
                art={art}
                colors={colors}
                name={o}
                coordinator={coordinator}
                state={byName.get(o)?.state ?? null}
                alert={Boolean(byName.get(o)?.alert)}
                height={OWNER_H}
                typing={false}
              />
            </Pressable>
          ))}
        </View>
      </View>
      {ws.note !== "" && <Text style={{ color: colors.foregroundMuted, fontSize: 13, marginTop: 4 }}>{ws.note}</Text>}
      <Refs colors={colors} refs={ws.refs} links={links} />
    </View>
  );
}

/** Members needing the user or raising an alert: agy's system alerts, shown with or without a narrator. */
function Alerts({ colors, art, swarm, links }: { colors: Colors; art: Art; swarm: Swarm; links: OverviewLinks }) {
  const hits = swarm.members.filter((m) => m.state !== "killed" && (m.needsYou || m.alert));
  if (hits.length === 0) return null;
  return (
    <Section colors={colors} title="Alerts" count={hits.length}>
      {hits.map((m) => (
        <Pressable key={m.name} accessibilityRole="button" onPress={() => links.onMember(m.name)}>
          <Card colors={colors} edge={m.needsYou || m.alert !== "stuck" ? colors.statusDanger : colors.statusWarning}>
            <View style={{ flexDirection: "row", alignItems: "center" }}>
              <Character
                art={art}
                colors={colors}
                name={m.name}
                coordinator={swarm.coordinator}
                state={m.state}
                needsYou={m.needsYou}
                alert={m.alert !== null}
                height={32}
                typing={false}
              />
              <View style={{ flex: 1, marginLeft: 10 }}>
                <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap" }}>
                  <Text style={{ color: colors.foreground, fontWeight: "700", marginRight: 4 }}>@{m.name}</Text>
                  {m.needsYou && <Tag colors={colors} text="needs you" color={colors.statusDanger} />}
                  {m.alert && <Tag colors={colors} text={m.alert} color={m.alert === "stuck" ? colors.statusWarning : colors.statusDanger} />}
                </View>
                {m.last !== "" && (
                  <Text numberOfLines={2} style={{ color: colors.foregroundMuted, fontSize: 13, marginTop: 2 }}>
                    {m.last}
                  </Text>
                )}
              </View>
            </View>
          </Card>
        </Pressable>
      ))}
    </Section>
  );
}

function Narrated({ colors, art, swarm, view, links }: { colors: Colors; art: Art; swarm: Swarm; view: NarratorView; links: OverviewLinks }) {
  const byName = new Map(swarm.members.map((m) => [m.name, m]));
  const wsById = new Map(view.workstreams.map((w) => [w.id, w]));
  const threaded = new Set(view.threads.flatMap((t) => t.workstreams));
  const loose = view.workstreams.filter((w) => !threaded.has(w.id));
  const row = (w: Workstream) => (
    <WorkstreamRow key={w.id} colors={colors} art={art} coordinator={swarm.coordinator} byName={byName} ws={w} links={links} />
  );
  const behind = (swarm.posts.at(-1)?.seq ?? 0) - view.asOfSeq;
  return (
    <>
      {view.stale && (
        <Card colors={colors} edge={colors.statusWarning}>
          <Text style={{ color: colors.foreground, fontSize: 13 }}>The narrator's latest view could not be read; showing its last good version.</Text>
        </Card>
      )}
      {view.phase && (
        <View style={{ flexDirection: "row", alignItems: "center", marginBottom: 8 }}>
          <Tag colors={colors} text={view.phase.total ? `${view.phase.label} ${view.phase.index}/${view.phase.total}` : view.phase.label} color={colors.accent} />
          {view.phase.total > 0 && (
            <View style={{ flex: 1, height: 4, borderRadius: 2, marginLeft: 8, backgroundColor: colors.border }}>
              <View
                style={{
                  width: `${Math.min(100, (view.phase.index / view.phase.total) * 100)}%`,
                  height: 4,
                  borderRadius: 2,
                  backgroundColor: colors.accent,
                }}
              />
            </View>
          )}
        </View>
      )}
      {view.goal && (
        <>
          <Text style={{ color: colors.foreground, fontWeight: "700", fontSize: 17 }}>{view.goal.title}</Text>
          {view.goal.line !== "" && <Text style={{ color: colors.foregroundMuted, marginTop: 2 }}>{view.goal.line}</Text>}
        </>
      )}
      {view.headline !== "" && <Text style={{ color: colors.foreground, marginTop: 10, fontSize: 15 }}>{view.headline}</Text>}
      {view.runningSummary !== "" && <Text style={{ color: colors.foregroundMuted, marginTop: 6 }}>{view.runningSummary}</Text>}
      <Text style={{ color: colors.foregroundMuted, fontSize: 12, marginTop: 6 }}>
        Narrated as of #{view.asOfSeq}
        {view.updatedAt ? ` · ${fmtTime(view.updatedAt)}` : ""}
        {behind > 0 ? ` · ${behind} newer post${behind === 1 ? "" : "s"} on the board` : ""}
      </Text>
      {view.feedbackAck !== "" && (
        <Card colors={colors} edge={colors.accent}>
          <Text style={{ color: colors.foreground, fontSize: 13 }}>{view.feedbackAck}</Text>
        </Card>
      )}
      <Alerts colors={colors} art={art} swarm={swarm} links={links} />
      {view.attention.length > 0 && (
        <Section colors={colors} title="Needs attention" count={view.attention.length}>
          {view.attention.map((a) => (
            <Card key={a.id} colors={colors} edge={severityColor(colors, a.severity)}>
              <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap" }}>
                <Tag colors={colors} text={a.kind} color={severityColor(colors, a.severity)} />
                <Text style={{ color: colors.foreground, fontWeight: "700", marginLeft: 4, flexShrink: 1 }}>{a.title}</Text>
              </View>
              {a.why !== "" && <Text style={{ color: colors.foregroundMuted, fontSize: 13, marginTop: 4 }}>{a.why}</Text>}
              <Refs colors={colors} refs={a.refs} links={links} />
              <Actions colors={colors} actions={a.actions} links={links} />
            </Card>
          ))}
        </Section>
      )}
      {view.threads.length > 0 && (
        <Section colors={colors} title="Threads" count={view.threads.length}>
          {view.threads.map((t) => (
            <Card key={t.id} colors={colors}>
              <Text style={{ color: colors.foreground, fontWeight: "700" }}>{t.title}</Text>
              {t.goal !== "" && <Text style={{ color: colors.foregroundMuted, fontSize: 13, marginTop: 2 }}>{t.goal}</Text>}
              {t.now !== "" && (
                <Text style={{ color: colors.foreground, fontSize: 13, marginTop: 4, marginBottom: 6 }}>
                  <Text style={{ color: colors.foregroundMuted }}>Now: </Text>
                  {t.now}
                </Text>
              )}
              {t.workstreams.flatMap((id) => {
                const w = wsById.get(id);
                return w ? [row(w)] : [];
              })}
            </Card>
          ))}
        </Section>
      )}
      {loose.length > 0 && (
        <Section colors={colors} title="Workstreams" count={loose.length}>
          <Card colors={colors}>{loose.map(row)}</Card>
        </Section>
      )}
      {view.milestones.length > 0 && (
        <Section colors={colors} title="Milestones" count={view.milestones.length}>
          {view.milestones.map((m) => (
            <Card key={m.id} colors={colors} edge={colors.statusSuccess}>
              <Text style={{ color: colors.foreground }}>{m.text}</Text>
              <Refs colors={colors} refs={m.refs} links={links} />
            </Card>
          ))}
        </Section>
      )}
      {view.risks.length > 0 && (
        <Section colors={colors} title="Risks" count={view.risks.length}>
          {view.risks.map((r) => (
            <Card key={r.id} colors={colors} edge={colors.statusWarning}>
              <Text style={{ color: colors.foreground }}>{r.text}</Text>
              <Refs colors={colors} refs={r.refs} links={links} />
            </Card>
          ))}
        </Section>
      )}
    </>
  );
}

/** Without a narrator: counts, alerts and [done] posts, read straight off the board. */
function FromBoard({ colors, art, swarm, links }: { colors: Colors; art: Art; swarm: Swarm; links: OverviewLinks }) {
  const crew = swarm.members.filter((m) => !m.support);
  const count = (s: Member["state"]) => crew.filter((m) => m.state === s).length;
  const done = swarm.posts.filter((p) => DONE.test(p.text)).slice(-BOARD_MILESTONES).reverse();
  const latest = swarm.posts.findLast((p) => p.from === swarm.coordinator);
  return (
    <>
      <Text style={{ color: colors.foregroundMuted, fontSize: 13 }}>
        No narrator view for this swarm, so this page is built from the board.
        {swarm.source === "antigravity" ? " agy writes a narrated Overview when its swarm runs a narrator." : ""}
      </Text>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, marginTop: 12 }}>
        <Tag colors={colors} text={`${count("working")} working`} color={colors.statusSuccess} />
        <Tag colors={colors} text={`${count("waiting")} waiting`} color={colors.statusWarning} />
        <Tag colors={colors} text={`${count("killed")} retired`} />
        <Tag colors={colors} text={`${swarm.posts.length} posts`} />
      </View>
      {latest && (
        <Pressable accessibilityRole="button" onPress={() => links.onRef(latest.seq)} style={{ marginTop: 12 }}>
          <Card colors={colors} edge={colors.accent}>
            <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
              Latest from @{latest.from} · #{latest.seq} · {fmtTime(latest.time)}
            </Text>
            <Text numberOfLines={4} style={{ color: colors.foreground, marginTop: 4 }}>
              {latest.text}
            </Text>
          </Card>
        </Pressable>
      )}
      <Alerts colors={colors} art={art} swarm={swarm} links={links} />
      {done.length > 0 && (
        <Section colors={colors} title="Done on the board" count={done.length}>
          {done.map((p) => (
            <Pressable key={p.seq} accessibilityRole="button" onPress={() => links.onRef(p.seq)}>
              <Card colors={colors} edge={colors.statusSuccess}>
                <Text numberOfLines={2} style={{ color: colors.foreground }}>
                  <Text style={{ color: colors.foregroundMuted }}>
                    #{p.seq} @{p.from}{" "}
                  </Text>
                  {p.text.replace(/\s+/g, " ")}
                </Text>
              </Card>
            </Pressable>
          ))}
        </Section>
      )}
    </>
  );
}

export function Overview({ colors, art, swarm, links }: { colors: Colors; art: Art; swarm: Swarm; links: OverviewLinks }) {
  return (
    <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 16, paddingBottom: 32 }}>
      {swarm.overview ? (
        <Narrated colors={colors} art={art} swarm={swarm} view={swarm.overview} links={links} />
      ) : (
        <FromBoard colors={colors} art={art} swarm={swarm} links={links} />
      )}
    </ScrollView>
  );
}
