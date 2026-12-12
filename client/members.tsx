import type { PluginHostNavigationActions } from "@getpaseo/plugin/client";
import { FlatList } from "@getpaseo/plugin/client/ui";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Platform, Pressable, Text, TextInput, View } from "react-native";
import type { Member, Post, Sheet } from "../shared/swarm";
import type { BoardModel, Waiting } from "../shared/tasks";
import { Character } from "./art";
import { type Colors, Tag } from "./bits";

const SPRITE_H = 48;

/** Layout effects do not run flushed before paint on native; an ordinary effect matches on both. */
const useCommitEffect = Platform.OS === "web" ? useLayoutEffect : useEffect;

function stateColor(c: Colors, state: Member["state"]): string {
  return state === "working" ? c.statusSuccess : state === "waiting" ? c.statusWarning : c.foregroundMuted;
}

const STATE_LABEL: Record<Member["state"], string> = { working: "working", waiting: "waiting", killed: "retired" };
/** Section headings in render order; frame constants shared by every Members memo. */
const SECTION_LABELS = ["Needs attention", "Active", "Standing by", "Narrators and monitors"] as const;
const ALERT_LABEL: Record<NonNullable<Member["alert"]>, string> = { error: "error", quota: "quota", stuck: "stuck" };
const MONITOR_RE = /monitor/i;
/** Upper heading text a section label renders, hoisted verbatim: `label.toUpperCase()` ran per section per render, and the labels are frame constants. */
const SECTION_HEADINGS = SECTION_LABELS.map((label) => label.toUpperCase());
const HEADING_LOOKUP: ReadonlyMap<string, string> = new Map(SECTION_LABELS.map((label, i) => [label, SECTION_HEADINGS[i]!] as const));

/**
 * Exact search hit without lowercasing the field: the caller lowercases the query once,
 * so a field that already carries the lowercase query verbatim (the common shape — model and
 * provider ids, role words) hits with no lowercase copy at all. A raw hit is a real lowercased
 * hit: `q` is a `toLowerCase()` fixed point, so it carries no capital sigma (U+03A3), the only
 * context-sensitive lowercase input, and every code point in `q` maps to itself under
 * lowercasing in any context (dotted I, long s, ligatures and digraph titlecase included —
 * their expansions cannot appear in a fixed point), so the matched verbatim segment survives
 * the field's own lowercasing unchanged. A double-sigma query still misses a double-sigma
 * field (the raw scan misses, the lowercased scan sees two medial sigmas) and a word-final-
 * sigma query still hits it, exactly as the old per-field lowercased test did. No speed-up is
 * claimed from skipping the copy (none was recorded beside an interleaved base); exactness is
 * what is pinned by the fieldHits reference test in tests/tasks.test.ts.
 */
export function fieldHits(field: string, q: string): boolean {
  // Empty q matches every field; return before either scan walks/lowers it.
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
  // Channel tags, read once: `member.channels?.includes("*")` ran the optional
  // chain and the membership scan, then the `?.map` re-read the same array and
  // re-ran its chain. One read, verbatim branching: null/undefined channels
  // render nothing (the `?` lane), a "*" renders the one tag, otherwise one
  // tag per channel — same elements, same order, same keys.
  const channels = member.channels;
  const channelTags =
    channels === null || channels === undefined ? undefined : channels.includes("*") ? (
      <Tag colors={colors} text="all channels" />
    ) : (
      channels.map((c) => <Tag key={c} colors={colors} text={`#${c}`} />)
    );
  return (
    <View style={{ flexDirection: "row", alignItems: "center", paddingVertical: 8, paddingHorizontal: 12, borderBottomWidth: 1, borderBottomColor: colors.border }}>
      <Pressable
        accessibilityRole={canOpen ? "button" : "text"}
        accessibilityLabel={`${member.name}, ${STATE_LABEL[member.state]}${member.needsYou ? ", needs you" : ""}${member.alert ? `, ${member.alert}` : ""}${canOpen ? ", open agent" : ""}`}
        disabled={!canOpen}
        onPress={canOpen ? () => onOpenAgent?.(member.agentId ?? "") : undefined}
        style={{ flex: 1, flexDirection: "row", alignItems: "center" }}
      >
        <View style={{ width: SPRITE_H + 8, alignItems: "center" }}>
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
          <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap" }}>
            <Text style={{ color: colors.foreground, fontWeight: "700", marginRight: 6 }}>@{member.name}</Text>
            {member.needsYou && <Tag colors={colors} text="needs you" color={colors.statusDanger} />}
            {member.alert && (
              <Tag colors={colors} text={ALERT_LABEL[member.alert]} color={member.alert === "stuck" ? colors.statusWarning : colors.statusDanger} />
            )}
            {member.support && <Tag colors={colors} text={MONITOR_RE.test(member.role) || MONITOR_RE.test(member.name) ? "monitor" : "narrator"} color={colors.accent} />}
            {member.name === coordinator && <Tag colors={colors} text="coordinator" color={colors.accent} />}
            <Tag colors={colors} text={member.native ? `${member.provider} subagent` : member.provider} />
            {waiting && <Tag colors={colors} text={`waiting on @${waiting.on}`} color={colors.statusWarning} />}
            {member.unread !== null && member.unread > 0 && !retired && <Tag colors={colors} text={`${member.unread} unread`} />}
            {channelTags}
            <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: 12, flexShrink: 1 }}>
              {title || member.role}
              {member.model ? ` · ${member.model}` : ""}
            </Text>
          </View>
          <View style={{ flexDirection: "row", alignItems: "center", marginTop: 2 }}>
            <Text style={{ color: stateColor(colors, member.state), fontSize: 12, marginRight: 6 }}>{STATE_LABEL[member.state]}</Text>
            {member.activity !== "" ? (
              <Text numberOfLines={1} accessibilityLabel={`Now: ${member.activity}`} style={{ color: colors.foreground, fontSize: 13, flex: 1 }}>
                ▸ {member.activity}
              </Text>
            ) : (
              <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: 13, flex: 1 }}>
                {member.last}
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
        accessibilityLabel={`Show ${postCount} posts of ${member.name}`}
        disabled={postCount === 0}
        onPress={() => onPosts(member.name)}
        style={{ marginLeft: 8, paddingHorizontal: 8, paddingVertical: 4, borderRadius: 6, borderWidth: 1, borderColor: colors.border, opacity: postCount ? 1 : 0.4 }}
      >
        <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>{postCount} posts</Text>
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

/**
 * Shared heading rows by label: a heading row carries only its frame-constant
 * label and the section count, and `sections` already mints one fresh array
 * per search recompute, so allocating a fresh heading object per non-empty
 * section per recompute is work that cannot reach the output (the render reads
 * only kind/label/count). One shared object per label serves every recompute;
 * `count` is the field that varies, so a count mismatch mints a fresh row
 * rather than mutating the shared one (which would rewrite a handed-out row).
 * Member rows stay fresh (they carry the member reference).
 */
const headingRowCache = new Map<string, MemberListRow>();
/** Cap on cached heading labels: shipped labels are the four SECTION_LABELS, so this only bounds a caller passing dynamic labels — the cache must not grow without bound for the life of the process. Eviction is oldest-first (Map order); a re-minted label simply loses sharing until it is cached again, never correctness. */
const HEADING_ROW_CACHE_MAX = 64;

function headingRow(label: string, count: number): MemberListRow {
  // Keyed by label+count: one slot per label re-minted on every count change.
  const key = `${count}\0${label}`;
  const hit = headingRowCache.get(key);
  if (hit !== undefined) return hit;
  // Frozen: a handed-out shared row must not be writable into the cache
  // (a caller mutating `count` would rewrite every later row with this label).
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
 * `Swarm` passes fresh `onPosts`/`onRef` closures on every subscription update; skip re-rendering
 * `Members` when its data and host props did not change. The callbacks are read through
 * `useCallback` wrappers below, so a skipped render still presses through the latest
 * closures from `screens.tsx` (each re-created only per render, never changing behavior).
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

/**
 * Post count per member name: author, named/via mention, or @all, once per member.
 * One pass over posts; the per-member form is the reference its tests pin it against.
 */
export function postCounts(members: readonly Member[], posts: readonly Post[]): Map<string, number> {
  return postStats(members, posts, false).counts;
}

/**
 * Whether one member matches the already-trimmed, lowercased search query `q`:
 * a spaced query tests the joined haystack verbatim (the only form that can
 * match across a field boundary, the join separator being a space); a
 * spaceless one tests each field on its own, short-circuiting at the first
 * hit. The two forms return identical results for every query — the spaced
 * branch is the reference the spaceless fast path is pinned against in
 * tests/tasks.test.ts.
 */
export function memberSearchMatches(m: Member, title: string, q: string): boolean {
  if (!q) return true;
  if (q.includes(" "))
    return `${m.name} ${m.role} ${m.model} ${m.provider} ${m.activity} ${title}`.toLowerCase().includes(q);
  return fieldHits(m.name, q) || fieldHits(m.role, q) || fieldHits(m.model, q) || fieldHits(m.provider, q) || fieldHits(m.activity, q) || fieldHits(title, q);
}

/**
 * `postCounts` plus the highest seq per sender (`lastSeqBySender`), fused into the
 * single posts pass: `Members` needs both on every refresh, and walking `posts`
 * twice (up to the documented 6000-row cap per agent) pays the second traversal,
 * its property loads and its Map probes for exactly the same posts. No speed-up
 * is claimed from it here: no interleaved base-vs-candidate run with host,
 * harness and noise floor recorded decides this; the maps are pinned against
 * `lastSeqBySender` and the per-member
 * reference by the postStats test in tests/native.test.ts, not by a figure.
 * Both maps stay exact: the seq
 * guard (safe positive integer only) and max are `lastSeqBySender`'s verbatim,
 * applied to every post including @all ones, which `postCounts` only aggregates.
 */
export function postStats(
  members: readonly Member[],
  posts: readonly Post[],
  collectLast = true,
): { counts: Map<string, number>; lastSeq: Map<string, number> } {
  // One pass over posts instead of rescanning them per member. A post counts
  // once per member it reaches (own posts, named/via mentions, or "@all"),
  // exactly as `p.from === name || calls(p, name)` did per member.
  const last = new Map<string, number>();
  // Deduped member names in first-seen order, each at a slot: repeated names in
  // `members` must not double-count @all posts nor grow a hit list with
  // duplicates (the incoming linear scan). Counts accumulate in a plain array
  // by slot instead of a Map get/set per hit; the seeded
  // counts Map is built once at the end in the same first-seen order, so the
  // returned map is identical. A hit is a slot index, not a name, so -1 (not
  // "") marks an empty register and an empty member name still counts.
  const slotOf = new Map<string, number>();
  const nameList: string[] = [];
  const countsArr: number[] = [];
  for (const m of members) {
    // One probe: a slot is a non-negative integer, so `undefined` means absent.
    if (slotOf.get(m.name) === undefined) {
      slotOf.set(m.name, nameList.length);
      nameList.push(m.name);
      countsArr.push(0);
    }
  }
  let all = 0;
  for (const p of posts) {
    // Highest-seq mark, exactly as `lastSeqBySender` (kept exported for its own
    // callers/tests): admit only a schema seq identity (safe positive integer),
    // read once, so a corrupt seq never sticks and blocks every later real seq.
    const seq = p.seq;
    if (collectLast && Number.isSafeInteger(seq) && seq > 0) {
      const curSeq = last.get(p.from);
      if (curSeq === undefined || seq > curSeq) last.set(p.from, seq);
    }
    // @all posts count once for every member via the aggregate below, so skip the
    // per-post hit list for them (counting both would double-count sender/named members).
    if (p.all) {
      all++;
      continue;
    }
    // One post counts at most once per member (old semantics); to/via are tiny,
    // so dedupe linearly instead of allocating a Set per post. The common case
    // (sender + at most two mentions) dedupes in four registers, no array per
    // post; a fifth distinct hit falls back to the allocating list (id at -2).
    let ia = -1;
    let ib = -1;
    let ic = -1;
    let id = -2;
    let rest: number[] | undefined;
    const fromSlot = slotOf.get(p.from);
    if (fromSlot !== undefined) ia = fromSlot;
    // Two loops, not `for (const list of [p.to, p.via])`: the array literal allocated
    // per post (up to the 6000-row caps) just to walk the same two lists in the
    // same order. Body, dedupe and registers are verbatim.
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
  // @all folds into the seeded-Map build below: one pass, not two walks.
  const out = new Map<string, number>();
  for (let i = 0; i < nameList.length; i++) out.set(nameList[i]!, countsArr[i]! + all);
  return { counts: out, lastSeq: last };
}

/**
 * Highest seq per sender. `posts` order is a producer detail, so an out-of-order array must
 * not point the row's #seq button at an earlier post than the member actually wrote last.
 * A plain loop is the form read on this path; no speed-up over the
 * `new Map(posts.map(...))` form is claimed from it (none was recorded beside an
 * interleaved base) — the max and the safe-integer guard are what the tests pin.
 */
export function lastSeqBySender(posts: readonly Post[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const p of posts) {
    // A corrupt seq (past the schema) must not stick as the sender's mark:
    // `NaN > cur` is always false, so every later real seq would lose to it and the
    // #seq button would point at NaN forever. Only a safe positive integer can be a
    // seq identity (shared/swarm.ts post seq: int().positive(), as agy seqOf checks):
    // a finite -3, 2.9 or 1e21 (>2^53-1, where +2 no-ops) must not win the max either.
    // Finite-but-invalid seqs poison the same way (3.5 or 2**53 wins the max, then
    // `p.seq === peek` opens nothing), so admit only the schema's identity — positive
    // safe integers, as screens.tsx/rich.tsx do.
    // Read once: the guard and the max/set below all use this same value.
    const seq = p.seq;
    if (!Number.isSafeInteger(seq) || seq <= 0) continue;
    const cur = out.get(p.from);
    if (cur === undefined || seq > cur) out.set(p.from, seq);
  }
  return out;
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
  // One fused memo: a members-only change recomputes counts (its input) while the
  // seq marks stay valid only if fused naively — keying the pair on both inputs
  // recomputes both together, which is exactly the two-pass cost above only when
  // `posts` changed; a members-only refresh re-derives the (unchanged) marks in
  // the same pass it already pays for counts, and a posts-only refresh no longer
  // walks the array twice.
  const { counts, lastSeq } = useMemo(() => postStats(members, posts), [members, posts]);
  const openAgent = useMemo(
    () => (navigation ? (agentId: string) => navigation.openAgent({ agentId, serverId: hostId }) : undefined),
    [navigation, hostId],
  );
  // Latest callbacks behind refs, so the row handlers stay identical across renders and
  // `MemberRow`'s memo can actually skip unchanged rows (for example while typing in the search box).
  // Updated after commit, not in render: a render-phase ref write leaks into a discarded
  // concurrent render, so a press between that render and commit would fire a callback from
  // an update that never landed. A passive effect is still too late for that guarantee: it
  // runs after paint, so a press between commit and the effect fires the previous closure
  // (e.g. onRef bound to swarm A's setPeek after the retarget to swarm B committed).
  // The commit effect (layout on web, passive on native where layout effects are not
  // flushed before paint) closes the web window; native presses cannot interleave there.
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
    // filter() allocates its own result array, so the pre-sort copy is only
    // for the sort: `members` itself is never mutated. Frame-constant
    // comparator hoisted out of the sort: `coordinator` is fixed for this
    // memo, and the key expressions are verbatim (subtraction over the same
    // 0/1 Number() values — identical signs, `||` short-circuit kept).
    const bySection = (a: Member, b: Member): number =>
      Number(b.needsYou) - Number(a.needsYou) ||
      Number(b.alert !== null) - Number(a.alert !== null) ||
      Number(b.name === coordinator) - Number(a.name === coordinator) ||
      Number(a.support) - Number(b.support);
    // Search per keystroke over the roster: the old joined+lowercased haystack
    // rebuilt and re-lowercased every field for every member before any test
    // could short-circuit (no speed-up is claimed from it here: no interleaved
    // base-vs-candidate run with host, harness and noise floor recorded decides
    // this; memberSearchMatches is pinned against the joined-haystack reference
    // by tests).
    // A spaceless query can only match inside one field (the join separator is
    // a space), so per-field includes — short-circuiting at the first hit —
    // is exactly equivalent there; a spaced query falls back to the joined
    // haystack, preserving cross-field matches verbatim (pinned by
    // memberSearchMatches in tests/tasks.test.ts).
    // One pass filters and partitions (`members` is never mutated; each
    // bucket sorts stably below, so board order breaks ties exactly as one
    // whole-list sort would): the sort inside each bucket is the same
    // bySection order on the same members as sorting the whole filtered
    // list then partitioning (a stable sort's restriction to a subset is
    // that subset sorted), so sections and retired match exactly.
    const urgent: Member[] = [];
    const active: Member[] = [];
    const standingBy: Member[] = [];
    const support: Member[] = [];
    const retired: Member[] = [];
    // `hits` is read only for its length (the empty state below): a boolean
    // for "any member matched" replaces a whole-list copy plus its sort —
    // nothing else consumes the sorted whole list.
    let hasHits = false;
    const titles = model.titles;
    for (const m of members) {
      // Empty query matches everyone (memberSearchMatches' first test), so
      // neither the titles lookup nor the call itself runs on that lane.
      // `titles` is hoisted verbatim: the memo's own dep is `model.titles`,
      // so every recompute reads the same Map the loop already gated on.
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
    // The heading labels are frame constants (fixed strings, never derived from
    // the rows): hoisted to module scope so this memo does not rebuild the
    // four-element label table per recompute; the member lists stay per-memo.
    // Each heading row carries its SECTION_HEADINGS text alongside the label
    // (index-aligned with this table), so the render pays no per-section
    // uppercase for a constant.
    const groups: [string, Member[]][] = [
      [SECTION_LABELS[0]!, urgent],
      [SECTION_LABELS[1]!, active],
      [SECTION_LABELS[2]!, standingBy],
      [SECTION_LABELS[3]!, support],
    ];
    return { hasHits, sections: groups, retired };
    // `model.waiting` is deliberately not a dep: this memo never reads it;
    // renderRow does, and it is keyed on the whole `model`, so waiting-only
    // updates re-render rows without recomputing sections.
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
            accessibilityState={{ expanded: showRetired }}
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
