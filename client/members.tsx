import type { PluginHostNavigationActions } from "@getpaseo/plugin/client";
import { FlatList } from "@getpaseo/plugin/client/ui";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Platform, Pressable, Text, TextInput, View } from "react-native";
import type { Member, Post, Sheet } from "../shared/swarm";
import type { BoardModel, Waiting } from "../shared/tasks";
import { Character } from "./art";
import { type Colors, STATE_LABEL, Tag, saysLine } from "./bits";

const SPRITE_H = 48;
/** Fits the widest character (1.31 of its height) and the bubble past its edge. */
const SPRITE_W = 64;

/**
 * On web a layout effect, so no press lands between a commit and the refs it publishes. Native uses an ordinary
 * effect.
 */
const useCommitEffect = Platform.OS === "web" ? useLayoutEffect : useEffect;

function stateColor(c: Colors, state: Member["state"]): string {
  return state === "working" ? c.statusSuccess : state === "waiting" ? c.statusWarning : c.foregroundMuted;
}

/** Section headings in render order. */
const SECTION_LABELS = ["Needs attention", "Active", "Standing by", "Narrators and monitors"] as const;
const ALERT_LABEL: Record<NonNullable<Member["alert"]>, string> = { error: "error", quota: "quota", stuck: "stuck" };
const MONITOR_RE = /monitor/i;
const SECTION_HEADINGS = SECTION_LABELS.map((label) => label.toUpperCase());
const HEADING_LOOKUP: ReadonlyMap<string, string> = new Map(SECTION_LABELS.map((label, i) => [label, SECTION_HEADINGS[i]!] as const));

/** Whether `field` contains `q`, ignoring case. `q` is already lowercase. */
export function fieldHits(field: string, q: string): boolean {
  if (q === "") return true;
  return field.includes(q) || field.toLowerCase().includes(q);
}

const MemberRow = memo(function MemberRow({
  colors,
  art,
  coordinator,
  member,
  postCount,
  title,
  lastSeq,
  waiting,
  onOpenAgent,
  onPosts,
  onRef,
}: {
  colors: Colors;
  art: Readonly<Record<string, Sheet>> | undefined;
  coordinator: string;
  member: Member;
  postCount: number;
  /** Task name from plan.json or the member's brief. */
  title: string;
  lastSeq: number | null;
  waiting: Waiting | undefined;
  onOpenAgent?: ((agentId: string) => void) | undefined;
  onPosts: (name: string) => void;
  onRef: (seq: number) => void;
}) {
  const retired = member.state === "killed";
  const canOpen = Boolean(member.agentId && onOpenAgent);
  const about = title || member.role;
  const unread = !retired && member.unread !== null && member.unread > 0 ? `${member.unread} unread` : "";
  const roleTag = member.support ? (MONITOR_RE.test(member.role) || MONITOR_RE.test(member.name) ? "monitor" : "narrator") : "";
  const providerTag = member.native ? `${member.provider} subagent` : member.provider;
  const channelLabels = member.channels?.includes("*") ? ["all channels"] : (member.channels ?? []).map((c) => `#${c}`);
  // The label replaces the row's text for a screen reader, so it carries what the row shows.
  const label = [
    member.name,
    STATE_LABEL[member.state],
    member.needsYou && "needs you",
    member.alert,
    roleTag,
    member.name === coordinator && "coordinator",
    providerTag,
    waiting && `waiting on ${waiting.on}`,
    unread,
    ...channelLabels,
    about,
    member.model,
    member.activity ? `now: ${member.activity}` : saysLine(member),
    canOpen && "open agent",
  ]
    .filter(Boolean)
    .join(", ");
  return (
    <View style={{ flexDirection: "row", alignItems: "center", paddingVertical: 8, paddingHorizontal: 12, borderBottomWidth: 1, borderBottomColor: colors.border }}>
      <Pressable
        accessibilityRole={canOpen ? "button" : "text"}
        accessibilityLabel={label}
        disabled={!canOpen}
        onPress={canOpen ? () => onOpenAgent?.(member.agentId ?? "") : undefined}
        style={{ flex: 1, flexDirection: "row", alignItems: "center" }}
      >
        <View style={{ width: SPRITE_W, alignItems: "center" }}>
          <Character
            art={art}
            colors={colors}
            name={member.name}
            coordinator={coordinator}
            state={member.state}
            needsYou={member.needsYou}
            alert={member.alert !== null}
            height={SPRITE_H}
            dim={retired}
          />
        </View>
        <View style={{ flex: 1, marginLeft: 8 }}>
          <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", rowGap: 2 }}>
            <Text style={{ color: colors.foreground, fontWeight: "700", marginRight: 6 }}>@{member.name}</Text>
            {member.needsYou && <Tag colors={colors} text="needs you" color={colors.statusDanger} />}
            {member.alert && (
              <Tag colors={colors} text={ALERT_LABEL[member.alert]} color={member.alert === "stuck" ? colors.statusWarning : colors.statusDanger} />
            )}
            {roleTag !== "" && <Tag colors={colors} text={roleTag} color={colors.accent} />}
            {member.name === coordinator && <Tag colors={colors} text="coordinator" color={colors.accent} />}
            <Tag colors={colors} text={providerTag} />
            {waiting && <Tag colors={colors} text={`waiting on @${waiting.on}`} color={colors.statusWarning} />}
            {unread !== "" && <Tag colors={colors} text={unread} />}
            {channelLabels.map((c) => (
              <Tag key={c} colors={colors} text={c} />
            ))}
            <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: 12, flexShrink: 1 }}>
              {about}
              {member.model ? ` · ${member.model}` : ""}
            </Text>
          </View>
          <View style={{ flexDirection: "row", alignItems: "center", marginTop: 2 }}>
            <Text style={{ color: stateColor(colors, member.state), fontSize: 12, marginRight: 6 }}>{STATE_LABEL[member.state]}</Text>
            {member.activity !== "" ? (
              <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: 13, flex: 1 }}>
                ▸ {member.activity}
              </Text>
            ) : (
              <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: 13, flex: 1 }}>
                {saysLine(member)}
              </Text>
            )}
          </View>
        </View>
      </Pressable>
      {lastSeq !== null && (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Show last post of ${member.name}, #${lastSeq}`}
          onPress={() => onRef(lastSeq)}
          style={{ marginLeft: 8, paddingHorizontal: 6, paddingVertical: 4 }}
        >
          <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>#{lastSeq}</Text>
        </Pressable>
      )}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Show ${postCount} ${postCount === 1 ? "post" : "posts"} of ${member.name}`}
        disabled={postCount === 0}
        onPress={() => onPosts(member.name)}
        style={{ marginLeft: 8, paddingHorizontal: 8, paddingVertical: 4, borderRadius: 6, borderWidth: 1, borderColor: colors.border, opacity: postCount ? 1 : 0.4 }}
      >
        <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>{postCount === 1 ? "1 post" : `${postCount} posts`}</Text>
      </Pressable>
    </View>
  );
});

type MemberListRow =
  | { readonly kind: "heading"; readonly label: string; readonly count: number }
  | { readonly kind: "member"; readonly member: Member }
  | { readonly kind: "retired-toggle"; readonly count: number };

export function memberListRowKey(row: MemberListRow): string {
  return row.kind === "heading" ? `h:${row.label}` : row.kind === "retired-toggle" ? "retired-toggle" : `m:${row.member.name}`;
}

/** One frozen heading row per label and count. */
const headingRowCache = new Map<string, MemberListRow>();
const HEADING_ROW_CACHE_MAX = 64;

function headingRow(label: string, count: number): MemberListRow {
  const key = `${count}\0${label}`;
  const hit = headingRowCache.get(key);
  if (hit !== undefined) return hit;
  const row: MemberListRow = Object.freeze({ kind: "heading", label, count } as const);
  headingRowCache.set(key, row);
  while (headingRowCache.size > HEADING_ROW_CACHE_MAX) {
    const oldest = headingRowCache.keys().next().value;
    if (oldest === undefined) break;
    headingRowCache.delete(oldest);
  }
  return row;
}

export function memberListRows(
  sections: readonly (readonly [string, readonly Member[]])[],
  retired: readonly Member[],
  showRetired: boolean,
): MemberListRow[] {
  const out: MemberListRow[] = [];
  for (const pair of sections) {
    const label = pair[0];
    const list = pair[1];
    if (list.length === 0) continue;
    out.push(headingRow(label, list.length));
    for (const member of list) out.push({ kind: "member", member });
  }
  if (retired.length > 0) {
    out.push({ kind: "retired-toggle", count: retired.length });
    if (showRetired) for (const member of retired) out.push({ kind: "member", member });
  }
  return out;
}

interface MembersProps {
  readonly colors: Colors;
  readonly art: Readonly<Record<string, Sheet>> | undefined;
  readonly coordinator: string;
  readonly members: readonly Member[];
  readonly posts: readonly Post[];
  readonly navigation: PluginHostNavigationActions | undefined;
  readonly hostId: string;
  readonly onPosts: (name: string) => void;
  readonly onRef: (seq: number) => void;
  readonly model: BoardModel;
}

/**
 * Ignores `onPosts` and `onRef`, which `Swarm` recreates on every update. A skipped render keeps the earlier
 * closures, so both must act only through stable setters.
 */
export function membersPropsEqual(prev: MembersProps, next: MembersProps): boolean {
  return (
    prev.colors === next.colors &&
    prev.art === next.art &&
    prev.coordinator === next.coordinator &&
    prev.members === next.members &&
    prev.posts === next.posts &&
    prev.navigation === next.navigation &&
    prev.hostId === next.hostId &&
    prev.model === next.model
  );
}

/** Whether a member matches the trimmed, lowercase query. A query with a space may span two fields. */
export function memberSearchMatches(m: Member, title: string, q: string): boolean {
  if (!q) return true;
  if (q.includes(" "))
    return `${m.name} ${m.role} ${m.model} ${m.provider} ${m.activity} ${title}`.toLowerCase().includes(q);
  return fieldHits(m.name, q) || fieldHits(m.role, q) || fieldHits(m.model, q) || fieldHits(m.provider, q) || fieldHits(m.activity, q) || fieldHits(title, q);
}

/**
 * Posts per member (sent, named in, reached through a channel or by @all, each counted once) and the highest
 * seq per sender.
 */
export function postStats(
  members: readonly Member[],
  posts: readonly Post[],
): { counts: Map<string, number>; lastSeq: Map<string, number> } {
  const last = new Map<string, number>();
  // Counts by slot, one slot per distinct name.
  const slotOf = new Map<string, number>();
  const nameList: string[] = [];
  const countsArr: number[] = [];
  for (const m of members) {
    if (slotOf.get(m.name) === undefined) {
      slotOf.set(m.name, nameList.length);
      nameList.push(m.name);
      countsArr.push(0);
    }
  }
  let all = 0;
  for (const p of posts) {
    const seq = p.seq;
    if (Number.isSafeInteger(seq) && seq > 0) {
      const curSeq = last.get(p.from);
      if (curSeq === undefined || seq > curSeq) last.set(p.from, seq);
    }
    // Added to every member at the end.
    if (p.all) {
      all++;
      continue;
    }
    // Each member counts once per post. The first four hits stay in variables, so most posts allocate nothing.
    let ia = -1;
    let ib = -1;
    let ic = -1;
    let id = -2;
    let rest: number[] | undefined;
    const fromSlot = slotOf.get(p.from);
    if (fromSlot !== undefined) ia = fromSlot;
    for (let ti = 0; ti < p.to.length; ti++) {
      const s = slotOf.get(p.to[ti]!);
      if (s === undefined || s === ia || s === ib || s === ic || s === id || (rest !== undefined && rest.includes(s))) continue;
      if (ia === -1) ia = s;
      else if (ib === -1) ib = s;
      else if (ic === -1) ic = s;
      else if (id === -2) id = s;
      else (rest ??= []).push(s);
    }
    for (let vi = 0; vi < p.via.length; vi++) {
      const s = slotOf.get(p.via[vi]!);
      if (s === undefined || s === ia || s === ib || s === ic || s === id || (rest !== undefined && rest.includes(s))) continue;
      if (ia === -1) ia = s;
      else if (ib === -1) ib = s;
      else if (ic === -1) ic = s;
      else if (id === -2) id = s;
      else (rest ??= []).push(s);
    }
    if (ia !== -1) countsArr[ia] = countsArr[ia]! + 1;
    if (ib !== -1) countsArr[ib] = countsArr[ib]! + 1;
    if (ic !== -1) countsArr[ic] = countsArr[ic]! + 1;
    if (id !== -2) countsArr[id] = countsArr[id]! + 1;
    if (rest) for (const s of rest) countsArr[s] = countsArr[s]! + 1;
  }
  const out = new Map<string, number>();
  for (let i = 0; i < nameList.length; i++) out.set(nameList[i]!, countsArr[i]! + all);
  return { counts: out, lastSeq: last };
}

export const Members = memo(function Members({
  colors,
  art,
  coordinator,
  members,
  posts,
  navigation,
  hostId,
  onPosts,
  onRef,
  model,
}: MembersProps) {
  const [query, setQuery] = useState("");
  const [showRetired, setShowRetired] = useState(true);
  const { counts, lastSeq } = useMemo(() => postStats(members, posts), [members, posts]);
  const openAgent = useMemo(
    () => (navigation ? (agentId: string) => navigation.openAgent({ agentId, serverId: hostId }) : undefined),
    [navigation, hostId],
  );
  // Handlers behind refs keep their identity, so `MemberRow`'s memo can skip unchanged rows. Written after
  // commit, not in render, since React may discard a render.
  const postsRef = useRef(onPosts);
  const refRef = useRef(onRef);
  useCommitEffect(() => {
    postsRef.current = onPosts;
    refRef.current = onRef;
  }, [onPosts, onRef]);
  const handlePosts = useCallback((name: string) => postsRef.current(name), []);
  const handleRef = useCallback((seq: number) => refRef.current(seq), []);
  const q = useMemo(() => query.trim().toLowerCase(), [query]);
  const { hasHits, sections, retired } = useMemo(() => {
    const bySection = (a: Member, b: Member): number =>
      Number(b.needsYou) - Number(a.needsYou) ||
      Number(b.alert !== null) - Number(a.alert !== null) ||
      Number(b.name === coordinator) - Number(a.name === coordinator) ||
      Number(a.support) - Number(b.support);
    const urgent: Member[] = [];
    const active: Member[] = [];
    const standingBy: Member[] = [];
    const support: Member[] = [];
    const retired: Member[] = [];
    let hasHits = false;
    const titles = model.titles;
    for (const m of members) {
      if (q && !memberSearchMatches(m, titles.get(m.name) ?? "", q)) continue;
      hasHits = true;
      if (m.state === "killed") retired.push(m);
      else if (m.needsYou || m.alert !== null) urgent.push(m);
      else if (m.support) support.push(m);
      else if (m.state === "working") active.push(m);
      else standingBy.push(m);
    }
    // Needs-you, then alerts, then the coordinator, then everyone in board order; support roles last.
    urgent.sort(bySection);
    active.sort(bySection);
    standingBy.sort(bySection);
    support.sort(bySection);
    retired.sort(bySection);
    const groups: [string, Member[]][] = [
      [SECTION_LABELS[0]!, urgent],
      [SECTION_LABELS[1]!, active],
      [SECTION_LABELS[2]!, standingBy],
      [SECTION_LABELS[3]!, support],
    ];
    return { hasHits, sections: groups, retired };
  }, [members, coordinator, model.titles, q]);
  const rows = useMemo(() => memberListRows(sections, retired, showRetired), [sections, retired, showRetired]);
  const renderRow = useCallback(
    ({ item }: { item: MemberListRow }) => {
      if (item.kind === "heading") {
        return (
          <Text accessibilityRole="header" style={{ color: colors.foregroundMuted, fontWeight: "700", fontSize: 12, paddingHorizontal: 12, paddingTop: 12, paddingBottom: 4 }}>
            {HEADING_LOOKUP.get(item.label) ?? item.label.toUpperCase()} {item.count}
          </Text>
        );
      }
      if (item.kind === "retired-toggle") {
        return (
          <Pressable
            accessibilityRole="button"
            aria-expanded={showRetired}
            onPress={() => setShowRetired((v) => !v)}
            style={{ flexDirection: "row", padding: 12, marginTop: 8 }}
          >
            <Text style={{ color: colors.foregroundMuted, fontWeight: "700", fontSize: 12, flex: 1 }}>RETIRED {item.count}</Text>
            <Text style={{ color: colors.foregroundMuted }}>{showRetired ? "▴" : "▾"}</Text>
          </Pressable>
        );
      }
      const m = item.member;
      return (
        <MemberRow
          colors={colors}
          art={art}
          coordinator={coordinator}
          member={m}
          postCount={counts.get(m.name) ?? 0}
          title={model.titles.get(m.name) ?? ""}
          lastSeq={lastSeq.get(m.name) ?? null}
          waiting={model.waiting.get(m.name)}
          onRef={handleRef}
          onOpenAgent={openAgent}
          onPosts={handlePosts}
        />
      );
    },
    [colors, art, coordinator, counts, lastSeq, model, handleRef, openAgent, handlePosts, showRetired],
  );
  return (
    <View style={{ flex: 1 }}>
      <TextInput
        value={query}
        onChangeText={setQuery}
        placeholder="Search members"
        placeholderTextColor={colors.foregroundMuted}
        accessibilityLabel="Search members"
        style={{ margin: 12, paddingHorizontal: 12, paddingVertical: 8, borderRadius: 8, backgroundColor: colors.surface1, color: colors.foreground }}
      />
      {!hasHits ? (
        <Text style={{ color: colors.foregroundMuted, padding: 16 }}>No matching members.</Text>
      ) : (
        <FlatList
          style={{ flex: 1 }}
          data={rows}
          keyExtractor={memberListRowKey}
          renderItem={renderRow}
          initialNumToRender={12}
          maxToRenderPerBatch={12}
          windowSize={7}
          removeClippedSubviews={true}
        />
      )}
    </View>
  );
}, membersPropsEqual);
