import { useRpc } from "@getpaseo/plugin/client";
import { FlatList, ScrollView } from "@getpaseo/plugin/client/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { type RefObject, memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Keyboard, type FlatList as NativeFlatList, type LayoutChangeEvent, type NativeScrollEvent, type NativeSyntheticEvent, Platform, Pressable, Text, TextInput, View } from "react-native";
import { calls } from "../shared/replay";
import { type ControlLine, type Exchange, type Member, type Post, errorText, sendRpc } from "../shared/swarm";
import { Character, Sprite } from "./art";
import { type Art, Avatar, Chip, type Colors, Tag, fmtTime } from "./bits";
import { lineCount, parseMarkdown } from "./markdown";
import { Rich } from "./rich";

const COLLAPSED_LINES = 8;
const LINE_H = 20;
const AVATAR_H = 40;
/** Average glyph width at 14 px, to estimate wrapped lines from the list width. */
const CHAR_W = 7.4;
/** Scrolled this far from the newest post, the board offers a jump back. */
const AWAY_PX = 400;

type Row = { readonly kind: "post"; readonly post: Post } | { readonly kind: "control"; readonly line: ControlLine };

/** To-filter values that are not member names ("*" cannot start a name). */
const TO_ALL = "*all";
const TO_NONE = "*none";
/** Null-prototype: a recipient named "toString"/"constructor" must miss and fall back to `@name`,
 *  not inherit Object.prototype members as its label. */
const TO_LABEL: Readonly<Record<string, string>> = Object.assign(Object.create(null), { [TO_ALL]: "@all", [TO_NONE]: "no one" });

const LEADING_MENTIONS = /^(\s*@[\w.-]+[,:]?)+\s*/;
const VIA_MENTIONS = /@#[\w-]+/g;
const rowSeq = (r: Row) => (r.kind === "post" ? r.post.seq : r.line.seq);

/**
 * Rows newest-first. Producers append each series in strictly ascending seq order, so
 * the merged rows are usually strictly ascending too and a reverse is the whole sort —
 * no O(n log n) comparator calls behind every filter keystroke. The fast path is gated
 * on the strict check itself (an equal adjacent pair, let alone a descent, falls
 * through), so a reversed strictly-ascending run is exactly what the stable descending
 * sort would emit, ties and disorder included; anything else sorts as before.
 */
function newestFirst(rows: Row[], ascending: boolean): Row[] {
  // `ascending` is the strict-ascent verdict `boardShownRows` folded into its
  // filter pass (it already visits each kept row's seq in order), so this no
  // longer rescans every kept row to re-derive the same verdict. The test it
  // folds is verbatim (`!(prev < curr)`, there): do not change the meaning here.
  // Three-way compare, not subtraction (as `byUrgency` in shared/swarm): `b - a`
  // on seqs near 2^53 loses the low bits, and on a NaN seq it returns NaN, which
  // sort treats as 0 — either way the order no longer names the newest first.
  return ascending
    ? rows.reverse()
    : rows.sort((a, b) => {
        const sa = rowSeq(a);
        const sb = rowSeq(b);
        // NaN compares equal to everything under `>`/`<`, so without this it
        // floats wherever the engine's sort leaves it; a corrupt seq sorts last.
        if (Number.isNaN(sa)) return Number.isNaN(sb) ? 0 : 1;
        if (Number.isNaN(sb)) return -1;
        if (sb > sa) return 1;
        if (sb < sa) return -1;
        return 0;
      });
}

/** The header names the recipients, so leading "@a @b" is dropped from the body, as agy does. */
function withoutLeadingMentions(text: string): string {
  return text.replace(LEADING_MENTIONS, "") || text;
}

/**
 * searchText memoized per post object, so repeated filtering skips the rebuild + lowercase.
 * Keyed by identity plus a fingerprint of every field the text reads: the fingerprint
 * holds a snapshot of the `to` elements, not the array reference or their join (joining
 * allocated per post per keystroke on hits), so an in-place `to` edit (push,
 * index write) misses and recomputes instead of serving the first text forever. A post
 * object mutated in place — or recycled by a test/fixture — likewise misses. Identity-only
 * memoization kept `viaText` stale on mutation behind a test that documented the staleness
 * as intended; the verdict (search hit, header mention) then depended on object reuse,
 * not on the post's content.
 */
const searchTextCache = new WeakMap<Post, { from: string; to: readonly string[]; channel: string; text: string; value: string }>();
function searchText(p: Post): string {
  // Coerce once, up front (the spansOf guard in markdown.ts): a String-object field
  // whose toString mutates what it returns serves the identity-compare hit path the
  // first value forever, and a re-entrant toString during the value computation
  // leaves the outer stamp claiming a state the value never saw. Primitive strings
  // pass through unchanged (no copy), so snapshots below are the computed snapshot.
  const from = typeof p.from === "string" ? p.from : String(p.from);
  const channel = typeof p.channel === "string" ? p.channel : String(p.channel);
  const text = typeof p.text === "string" ? p.text : String(p.text);
  const hit = searchTextCache.get(p);
  // Fingerprint by the `to` elements themselves (a snapshot slice taken on miss), not by
  // their join: joining allocated a string per post per keystroke on the hit path, the
  // common case. Elementwise equality implies joined equality, so a hit serves the same
  // value; a joined-equal-but-repartitioned `to` (["a b"] vs ["a","b"]) now misses and
  // recomputes the identical value, since the value depends only on the join. The stored
  // snapshot holds coerced primitives, so a String-object element misses by identity.
  const toLen = p.to.length;
  if (hit !== undefined && hit.from === from && hit.channel === channel && hit.text === text && hit.to.length === toLen) {
    let same = true;
    for (let i = 0; i < toLen; i++) {
      if (hit.to[i] !== p.to[i]) {
        same = false;
        break;
      }
    }
    // Re-verify the scalars: reading p.to[i] above is a callback point for a
    // getter/String object, and its callback may rewrite a scalar field after
    // the values compared here were read — serving hit.value then decides
    // this call on the pre-callback scalars (fingerprint mismatch). A second
    // read of a plain string is a field load; a String-object field whose
    // toString flips another field on every read keeps missing to the miss
    // path below, which stamps the post-loop re-coercion.
    if (
      same &&
      (typeof p.from === "string" ? p.from : String(p.from)) === from &&
      (typeof p.channel === "string" ? p.channel : String(p.channel)) === channel &&
      (typeof p.text === "string" ? p.text : String(p.text)) === text
    )
      return hit.value;
  }
  // Miss: coerce the elements once for the snapshot and join, and stamp the coerced
  // snapshot the value was computed from, never a re-read of p, and no spread copy:
  // postSearchText reads only the four coerced scalars passed to it — the old
  // `{ ...p, ... }` spread bought a full post copy per miss for fields the join never reads.
  const to = new Array<string>(toLen);
  // Guard `i < p.to.length` (not just `i < toLen`) and leave holes unwritten instead of
  // String(p.to[i]): the pre-cut `.map` skipped holes (join reads them empty) and stopped
  // at the array's live length when a String() coercion callback above shrank `to` mid-loop,
  // while the presized lane read the missing slot as `undefined` and joined the literal
  // "undefined" a query could match. `toLen` only sizes the lane; the live length decides.
  for (let i = 0; i < toLen && i < p.to.length; i++) {
    if (!(i in p.to)) continue;
    const t = p.to[i]!;
    to[i] = typeof t === "string" ? t : String(t);
  }
  // The loop's String() coercions are callback points: a toString mutating a
  // scalar field mid-loop would stamp pre-loop scalars beside post-loop `to`.
  // Re-coerce the scalars after the loop so value+stamp share one snapshot.
  const f = typeof p.from === "string" ? p.from : String(p.from);
  const c = typeof p.channel === "string" ? p.channel : String(p.channel);
  const t2 = typeof p.text === "string" ? p.text : String(p.text);
  // Re-verify `to` after the scalar re-coercion: a callback above may rewrite
  // an element already coerced into the snapshot (or shrink/grow the array),
  // leaving the value computed from a `to` the post no longer has. Compare
  // elementwise against the snapshot (holes read undefined on both sides; a
  // live String object re-coerces equal). On mismatch do not stamp: serve the
  // value built from the snapshot taken here, and let the next call's
  // fingerprint miss re-derive — the same posture as the scalar re-coercion
  // above for a field no snapshot can pin. Stamping a hybrid snapshot would
  // serve that stale verdict on every later call. delete() also drops any
  // entry a re-entrant searchText(p) during the coercions just stored.
  let toUnchanged = p.to.length === toLen;
  for (let i = 0; toUnchanged && i < toLen; i++) {
    const t = p.to[i];
    const coerced = t === undefined ? undefined : typeof t === "string" ? t : String(t);
    if (coerced !== to[i]) toUnchanged = false;
  }
  // The verify loop's own coercions are callback points too: a rewrite there
  // lands after its slot was compared. Re-reading the scalars catches a
  // scalar rewrite; a `to` rewrite in a slot already passed still escapes
  // this call, but without a stamp the next call re-derives, so at most one
  // verdict is stale — never a permanently wrong cached value.
  let s = postSearchText(f, to.length === 0 ? "" : to.join(" "), c, t2);
  let scalarsUnchanged =
    (typeof p.from === "string" ? p.from : String(p.from)) === f &&
    (typeof p.channel === "string" ? p.channel : String(p.channel)) === c &&
    (typeof p.text === "string" ? p.text : String(p.text)) === t2;
  if (!toUnchanged || !scalarsUnchanged || p.to.length !== toLen) {
    // A coercion callback mutated the post mid-snapshot: `s` answers for the
    // pre-callback fields. Re-derive once from the live fields (the callbacks
    // that fired are spent — see the module pins); a post whose coercions
    // mutate on every read still serves this second derivation unstamped on
    // the next mismatch — delete() below — never a hybrid stamp.
    const len2 = p.to.length;
    const to2 = new Array<string>(len2);
    for (let i = 0; i < len2 && i < p.to.length; i++) {
      if (!(i in p.to)) continue;
      const t = p.to[i]!;
      to2[i] = typeof t === "string" ? t : String(t);
    }
    const f3 = typeof p.from === "string" ? p.from : String(p.from);
    const c3 = typeof p.channel === "string" ? p.channel : String(p.channel);
    const t4 = typeof p.text === "string" ? p.text : String(p.text);
    s = postSearchText(f3, to2.length === 0 ? "" : to2.join(" "), c3, t4);
    let clean = p.to.length === len2;
    for (let i = 0; clean && i < len2; i++) {
      const t = p.to[i];
      const coerced = t === undefined ? undefined : typeof t === "string" ? t : String(t);
      if (coerced !== to2[i]) clean = false;
    }
    clean =
      clean &&
      (typeof p.from === "string" ? p.from : String(p.from)) === f3 &&
      (typeof p.channel === "string" ? p.channel : String(p.channel)) === c3 &&
      (typeof p.text === "string" ? p.text : String(p.text)) === t4;
    if (clean) {
      searchTextCache.set(p, { from: f3, to: to2, channel: c3, text: t4, value: s });
    } else {
      searchTextCache.delete(p);
    }
    return s;
  }
  searchTextCache.set(p, { from: f, to, channel: c, text: t2, value: s });
  return s;
}

/** Lowercased control text memoized per line object, validated against its current `text` (see `searchText`). */
const controlTextCache = new WeakMap<ControlLine, { text: string; value: string }>();
function controlSearchText(line: ControlLine): string {
  const read = (): string => (typeof line.text === "string" ? line.text : String(line.text));
  const raw = line.text;
  const first = typeof raw === "string" ? raw : String(raw);
  // Settle read only when the field itself changed under the first coercion:
  // a callback flip replaced it, so `first` decides on the pre-flip text.
  // A stable field (plain string, or the same object whose second String()
  // would repeat the first) needs no second coercion — same verdict, one
  // coercion per line per filter pass on the common lane.
  const settled = line.text === raw ? first : read();
  const hit = controlTextCache.get(line);
  if (hit !== undefined && hit.text === settled) return hit.value;
  const value = settled.toLowerCase();
  controlTextCache.set(line, { text: settled, value });
  return value;
}

/** The `post.via` display derived from coerced `text`: every `@#channel` mention, in order, or `#channel`. */
function viaTextUncached(text: string): string {
  return text.match(VIA_MENTIONS)?.join(" ") ?? "#channel";
}

/** Board filter as one pass, in the scalar form the Board memo feeds. */
export function boardShownRows(
  posts: readonly Post[],
  controls: readonly ControlLine[],
  query: string,
  focus: string | null,
  from: string | null,
  to: string | null,
  hidden: ReadonlySet<string>,
  channel: string | null,
): Row[] {
  const q = query.trim().toLowerCase();
  // Only `called` is shared.
  const sameTarget = focus !== null && focus === to;
  // An empty `hidden` set answers `has` false for every post, so the per-post
  // hash lookup is skipped on the common (nothing hidden) path; the predicate
  // is unchanged either way.
  const anyHidden = hidden.size > 0;
  const rows: Row[] = [];
  // Strict-ascent folded into this pass, as `newestFirst` used to rescan the
  // kept rows for: every kept seq is already in hand here, in producer order.
  // `!(prev < curr)`, not `prev >= curr` (NaN satisfies neither) — see
  // `newestFirst`. `havePrev` separates "no row yet" from a first seq of 0/NaN.
  let ascending = true;
  let havePrev = false;
  let prevSeq = 0;
  for (const post of posts) {
    if ((!from || post.from === from) && (!anyHidden || !hidden.has(post.from)) && (channel === null || post.channel === channel)) {
      const called = focus ? calls(post, focus) : false;
      const focused = !focus || post.from === focus || called;
      if (
        focused &&
        (!to ||
          (to === TO_ALL
            ? post.all
            : to === TO_NONE
              ? !post.all && post.to.length === 0 && post.via.length === 0
              : sameTarget
                ? called
                : calls(post, to))) &&
        (!q || searchText(post).includes(q))
      ) {
        // `keep` folded inline (verbatim): a closure per filter pass bought nothing at 1-2 kept sites.
        if (ascending) {
          if (havePrev && !(prevSeq < post.seq)) ascending = false;
          prevSeq = post.seq;
          havePrev = true;
        }
        rows.push({ kind: "post", post });
      }
    }
  }
  // Channel changes concern no member, so any member filter hides them.
  if (!focus && !from && !to && !hidden.size) {
    for (const line of controls) {
      if ((channel === null || line.channel === channel) && (!q || controlSearchText(line).includes(q))) {
        if (ascending) {
          if (havePrev && !(prevSeq < line.seq)) ascending = false;
          prevSeq = line.seq;
          havePrev = true;
        }
        rows.push({ kind: "control", line });
      }
    }
  }
  return newestFirst(rows, ascending);
}

/** Board filter in object form, delegating to `boardShownRows` so the two spellings cannot drift. */
export function boardShown(
  posts: readonly Post[],
  controls: readonly ControlLine[],
  f: { query: string; focus: string | null; from: string | null; to: string | null; hidden: ReadonlySet<string>; channel: string | null },
): Row[] {
  return boardShownRows(posts, controls, f.query, f.focus, f.from, f.to, f.hidden, f.channel);
}

export function boardChannels(posts: readonly Post[], controls: readonly ControlLine[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const p of posts)
    if (!seen.has(p.channel)) {
      seen.add(p.channel);
      out.push(p.channel);
    }
  for (const c of controls)
    if (!seen.has(c.channel)) {
      seen.add(c.channel);
      out.push(c.channel);
    }
  return out;
}

export function boardSenders(posts: readonly Post[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const p of posts)
    if (!seen.has(p.from)) {
      seen.add(p.from);
      out.push(p.from);
    }
  return out;
}

export function boardRecipients(posts: readonly Post[], members: readonly Member[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  // Crew names an @all post still reaches that nobody has added yet: each settles
  // once, so @all posts stop rescanning the whole crew after the first one or two.
  // An @all post reaches every pending name except its sender, so `pending` minus
  // {sender} is exactly what the old full-crew scan added, in crew order. Built
  // straight into the set (insertion order is crew order), no crew array between.
  const pending = new Set<string>();
  for (const m of members) if (!m.support) pending.add(m.name);
  const add = (n: string) => {
    // seen
    if (!seen.has(n)) { pending.delete(n); seen.add(n); out.push(n); }
  };
  for (const p of posts) {
    for (const t of p.to) add(t);
    for (const t of p.via) add(t);
    if (p.all && pending.size > 0) {
      // Set iteration tolerates deleting the current entry (specified-safe, skips
      // nothing), so `add` pending during this walk needs no snapshot copy.
      for (const n of pending) if (n !== p.from) add(n);
    }
  }
  return out;
}

export function newDividerOf(shown: readonly Row[], newAfter: number | null): { firstNew: number | null; newCount: number } {
  // A corrupt cursor (NaN/fractional/negative/unsafe, e.g. a seenRpc reply that
  // bypassed schema) must not masquerade as "nothing new": NaN comparisons are
  // all false so every post looked read, and -3 marked the whole board new.
  // Only a safe non-negative integer cursor can divide seen from new.
  if (newAfter === null || !Number.isSafeInteger(newAfter) || newAfter < 0) return { firstNew: null, newCount: 0 };
  let min: number | null = null;
  let count = 0;
  for (const r of shown) {
    if (r.kind !== "post") continue;
    const seq = r.post.seq;
    // Same exact-seq rule as boardHead/the cursor above: a corrupt seq (fractional, NaN,
    // unsafe like 2^53, which zod int still admits) is not a board identity, so it must
    // not count as new or become the divider.
    // Cheap greater-than first: it is false for every already-read post, so the safe-integer test
    // runs only on candidates (pure predicates; the conjunction is unchanged).
    if (seq > newAfter && Number.isSafeInteger(seq)) {
      count++;
      if (min === null || seq < min) min = seq;
    }
  }
  return { firstNew: min, newCount: count };
}

/** The three filter lists, collected in one pass over `posts` (plus `controls` for channels). */
export function boardFilterLists(
  posts: readonly Post[],
  controls: readonly ControlLine[],
  members: readonly Member[],
): { channels: string[]; senders: string[]; recipients: string[] } {
  const channels: string[] = [];
  const channelSeen = new Set<string>();
  const senders: string[] = [];
  const senderSeen = new Set<string>();
  const recipients: string[] = [];
  const recipientSeen = new Set<string>();
  // @all reaches every still-pending crew name except its sender, settling each once.
  const pending = new Set<string>();
  for (const m of members) if (!m.support) pending.add(m.name);
  const addRecipient = (n: string) => {
    if (!recipientSeen.has(n)) { pending.delete(n); recipientSeen.add(n); recipients.push(n); }
  };
  for (const p of posts) {
    if (!channelSeen.has(p.channel)) {
      channelSeen.add(p.channel);
      channels.push(p.channel);
    }
    if (!senderSeen.has(p.from)) {
      senderSeen.add(p.from);
      senders.push(p.from);
    }
    for (const t of p.to) addRecipient(t);
    for (const t of p.via) addRecipient(t);
    if (p.all && pending.size > 0) {
      // Set iteration tolerates deleting the current entry (specified-safe, skips
      // nothing), so `addRecipient` pending during this walk needs no snapshot copy.
      for (const n of pending) if (n !== p.from) addRecipient(n);
    }
  }
  for (const c of controls)
    if (!channelSeen.has(c.channel)) {
      channelSeen.add(c.channel);
      channels.push(c.channel);
    }
  return { channels, senders, recipients };
}

/** post.via joined for the header line, memoized per post and validated against its current `text` (see `searchText`). */
const VIA_TEXT_CACHE = new WeakMap<Post, { text: string; value: string }>();
export function viaText(p: Post): string {
  // Coerce once (see `searchText`): the stamp is the coerced snapshot the value was
  // computed from, never a re-read of p.text after match may have re-entered.
  const text = typeof p.text === "string" ? p.text : String(p.text);
  const hit = VIA_TEXT_CACHE.get(p);
  if (hit !== undefined && hit.text === text) return hit.value;
  const v = viaTextUncached(text);
  VIA_TEXT_CACHE.set(p, { text, value: v });
  return v;
}

function postSearchText(from: string, joinedTo: string, channel: string, text: string): string {
  return `${from} ${joinedTo} ${channel ? `#${channel}` : ""} ${text}`.toLowerCase();
}

function Sender({
  colors,
  art,
  name,
  coordinator,
  member,
}: {
  colors: Colors;
  art: Art;
  name: string;
  coordinator: string;
  member: Member | undefined;
}) {
  // "you" and other non-members keep the letter avatar; members get their character.
  if (!member && name !== coordinator) return <Avatar colors={colors} name={name} size={AVATAR_H * 0.8} />;
  return (
    <Character
      art={art}
      colors={colors}
      name={name}
      coordinator={coordinator}
      state={member?.state ?? "waiting"}
      needsYou={member?.needsYou}
      alert={Boolean(member?.alert)}
      height={AVATAR_H}
      dim={member?.state === "killed"}
      listed
    />
  );
}

const LIST_CONTENT_STYLE = { flexGrow: 1, justifyContent: "flex-end" } as const;
/** FlatList key per row. A safe-integer seq keys stably by the seq alone. A corrupt seq (NaN,
 *  Infinity, fractional, beyond 2^53-1, or -0 vs 0) stringifies identically for distinct rows
 *  (`String(NaN)` for every NaN post, `"0"` for both -0 and 0), so duplicate keys would make
 *  React reuse one row's state (open/collapsed) for another post; those rows take their list
 *  index instead. The `#i` suffix keeps corrupt keys disjoint from every safe-seq key. */
export const rowKey = (r: Row, i: number): string => {
  const seq = rowSeq(r);
  const base = r.kind === "post" ? String(seq) : `c${seq}`;
  return Number.isSafeInteger(seq) && !Object.is(seq, -0) ? base : `${base}#${i}`;
};

type PostRowProps = {
  colors: Colors;
  art: Art;
  post: Post;
  coordinator: string;
  member: Member | undefined;
  charsPerLine: number;
  onFocus: (name: string) => void;
  onRef: (seq: number) => void;
};

// Compare handler identity: Board passes the stable useState setters, so identity is
// unchanged on ordinary re-renders and changes only when the target is retargeted
// (another screen's setters), which must re-render or the old press targets stay wired.
export function postRowPropsEqual(prev: PostRowProps, next: PostRowProps): boolean {
  return (
    prev.colors === next.colors &&
    prev.art === next.art &&
    prev.post === next.post &&
    prev.coordinator === next.coordinator &&
    prev.member === next.member &&
    prev.onFocus === next.onFocus &&
    prev.onRef === next.onRef &&
    prev.charsPerLine === next.charsPerLine
  );
}

const PostRow = memo(function PostRow({ colors, art, post, coordinator, member, charsPerLine, onFocus, onRef }: PostRowProps) {
  const [open, setOpen] = useState(false);
  const blocks = useMemo(() => parseMarkdown(withoutLeadingMentions(post.text)), [post.text]);
  const richLinks = useMemo(() => ({ onMention: (m: string) => onFocus(m.slice(1)), onRef }), [onFocus, onRef]);
  const long = useMemo(() => lineCount(blocks, charsPerLine) > COLLAPSED_LINES, [blocks, charsPerLine]);
  const name = (n: string, strong: boolean) => (
    <Text
      key={n}
      accessibilityRole="button"
      accessibilityLabel={`Show posts of ${n}`}
      onPress={() => onFocus(n)}
      style={strong ? { color: colors.foreground, fontWeight: "700", marginRight: 6 } : { color: colors.accent }}
    >
      @{n}
    </Text>
  );
  return (
    <View style={{ flexDirection: "row", paddingVertical: 10, paddingHorizontal: 12 }}>
      <Pressable accessibilityLabel={`Show posts of ${post.from}`} onPress={() => onFocus(post.from)} style={{ width: AVATAR_H + 4, alignItems: "center" }}>
        <Sender colors={colors} art={art} name={post.from} coordinator={coordinator} member={member} />
      </Pressable>
      <View style={{ flex: 1, marginLeft: 8 }}>
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "baseline" }}>
          {name(post.from, true)}
          {(post.to.length > 0 || post.all || post.via.length > 0) && (
            <Text style={{ color: colors.foregroundMuted, fontSize: 12, flexShrink: 1 }}>
              →{" "}
              {post.all && <Text style={{ color: colors.accent }}>@all</Text>}
              {post.to.map((t, i) => (
                <Text key={t}>
                  {i > 0 || post.all ? " " : ""}
                  {name(t, false)}
                </Text>
              ))}
              {post.via.length > 0 && (
                <Text accessibilityLabel={`through a channel mention: ${post.via.join(", ")}`}>
                  {post.to.length || post.all ? " " : ""}
                  <Text style={{ fontStyle: "italic" }}>via {viaText(post)} </Text>
                  {post.via.map((t, i) => (
                    <Text key={t}>
                      {i > 0 ? " " : ""}
                      {name(t, false)}
                    </Text>
                  ))}
                </Text>
              )}
            </Text>
          )}
          {post.brief && <Tag colors={colors} text="brief" />}
          {post.channel !== "" && <Tag colors={colors} text={`#${post.channel}`} />}
          <Text style={{ color: colors.foregroundMuted, fontSize: 12, marginLeft: "auto" }}>
            #{post.seq} · {fmtTime(post.time)}
          </Text>
        </View>
        <View style={{ marginTop: 4, maxHeight: long && !open ? COLLAPSED_LINES * LINE_H : undefined, overflow: "hidden" }}>
          <Rich colors={colors} blocks={blocks} links={richLinks} />
        </View>
        {long && (
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: open }}
            onPress={() => setOpen((v) => !v)}
            style={{ alignSelf: "flex-start", marginTop: 4, paddingVertical: 2 }}
          >
            <Text style={{ color: colors.accent, fontSize: 13, fontWeight: "600" }}>{open ? "Show less" : "Show more"}</Text>
          </Pressable>
        )}
      </View>
    </View>
  );
}, postRowPropsEqual);

/** A channel change: one quiet system line, as agy shows it. */
const ControlRow = memo(function ControlRow({ colors, line }: { colors: Colors; line: ControlLine }) {
  return (
    <View accessibilityRole="text" style={{ flexDirection: "row", justifyContent: "center", paddingVertical: 6, paddingHorizontal: 12 }}>
      <Text style={{ color: colors.foregroundMuted, fontSize: 12, fontStyle: "italic" }}>
        {line.text} · #{line.seq} @{line.from} · {fmtTime(line.time)}
      </Text>
    </View>
  );
}, controlRowPropsEqual);

const PEEK_MAX_H = 220;

// Field comparators for the default-shallow memo rows above (ControlRow) and below
// (ExchangeCard, Composer): line/exchange objects are rebuilt per reply, so identity alone
// re-renders on every reply, while a default shallow compare would skip a rendered-field
// flip under a reused object. Each comparator names every field its row renders.
export function controlRowPropsEqual(
  prev: { colors: Colors; line: ControlLine },
  next: { colors: Colors; line: ControlLine },
): boolean {
  return (
    prev.colors === next.colors &&
    prev.line.seq === next.line.seq &&
    prev.line.text === next.line.text &&
    prev.line.from === next.line.from &&
    prev.line.time === next.line.time
  );
}

export function exchangeCardPropsEqual(
  prev: { colors: Colors; coordinator: string; exchange: Exchange },
  next: { colors: Colors; coordinator: string; exchange: Exchange },
): boolean {
  return (
    prev.colors === next.colors &&
    prev.coordinator === next.coordinator &&
    prev.exchange.at === next.exchange.at &&
    prev.exchange.text === next.exchange.text &&
    prev.exchange.reply === next.exchange.reply &&
    prev.exchange.error === next.exchange.error &&
    prev.exchange.working === next.exchange.working
  );
}

export function composerPropsEqual(
  prev: { colors: Colors; swarmId: string; coordinator: string; initial: string; focus: boolean },
  next: { colors: Colors; swarmId: string; coordinator: string; initial: string; focus: boolean },
): boolean {
  return (
    prev.colors === next.colors &&
    prev.swarmId === next.swarmId &&
    prev.coordinator === next.coordinator &&
    prev.initial === next.initial &&
    prev.focus === next.focus
  );
}

/** The post a #seq reference points at, shown above the board until closed. */
type PeekProps = {
  colors: Colors;
  seq: number;
  post: Post | undefined;
  onRef: (seq: number) => void;
  onClose: () => void;
};

// onRef/onClose are Board's stable setter and a useCallback over it, so identity is
// unchanged on ordinary re-renders and changes only on retarget, which must re-render.
export function peekPropsEqual(prev: PeekProps, next: PeekProps): boolean {
  return prev.colors === next.colors && prev.seq === next.seq && prev.post === next.post && prev.onRef === next.onRef && prev.onClose === next.onClose;
}

const Peek = memo(function Peek({ colors, seq, post, onRef, onClose }: PeekProps) {
  const blocks = useMemo(() => parseMarkdown(post?.text ?? ""), [post?.text]);
  const richLinks = useMemo(() => ({ onRef }), [onRef]);
  return (
    <View style={{ marginHorizontal: 12, marginBottom: 8, padding: 10, borderRadius: 8, borderWidth: 1, borderColor: colors.accent, backgroundColor: colors.surface1 }}>
      <View style={{ flexDirection: "row", alignItems: "center", marginBottom: 4 }}>
        <Text style={{ color: colors.foregroundMuted, fontSize: 12, flex: 1 }}>
          {post ? `#${seq} @${post.from} · ${fmtTime(post.time)}` : `#${seq} is not on this board`}
        </Text>
        <Pressable accessibilityRole="button" accessibilityLabel={`Close post ${seq}`} onPress={onClose} style={{ paddingHorizontal: 6 }}>
          <Text style={{ color: colors.foregroundMuted }}>✕</Text>
        </Pressable>
      </View>
      {post && (
        <ScrollView style={{ maxHeight: PEEK_MAX_H }}>
          <Rich colors={colors} blocks={blocks} links={richLinks} />
        </ScrollView>
      )}
    </View>
  );
}, peekPropsEqual);

/**
 * How far the on-screen keyboard covers the bottom of `box`, so the composer can sit above it.
 * The Paseo app does not resize plugin screens for the keyboard on Android; where a window does
 * resize, the overlap measures 0.
 */
export function keyboardOverlapOf(y: number, h: number, screenY: number, kbHeight: number): number {
  // Subtract first so a huge-but-finite frame (y=h=screenY=1e308) does not overflow
  // `y + h` to Infinity although the true overlap (1e308) fits. Cap by the keyboard
  // height, never `screenY`: a docked keyboard covers at most its own height of the
  // box, while clamping to `screenY` undercounted every keyboard taller than half
  // the screen (360dp landscape screen, 220dp keyboard at screenY 140: the overlap
  // read 140, leaving the composer 80dp under the keyboard). An unusable height
  // (NaN/Infinity from a corrupt frame) falls back to the `screenY` cap, which still
  // refuses absurd-frame padding (h of 1e308 behind screenY 1 reads 1, never 1e308).
  const cap = Number.isFinite(kbHeight) && kbHeight > 0 ? kbHeight : Number.isFinite(screenY) && screenY > 0 ? screenY : 0;
  if (cap === 0 || !Number.isFinite(y) || !Number.isFinite(h) || !Number.isFinite(screenY)) return 0;
  // `y + (h - screenY)` overflowed to ±Infinity for huge-but-finite frames whose true
  // capped overlap is small (y=h=1e308, screenY=0 overflows the addition; h=1e308,
  // screenY=-1e308 overflows the subtraction), and the old non-finite check read those
  // as no overlap. Compare before subtracting instead: `y + h >= screenY + cap` is
  // the capped verdict, and an overflowing side saturates in the correct direction
  // (same-sign sums overflow toward the verdict the true sum gives). Any finite
  // remainder cannot overflow: `y + h` is ±Infinity only for same-sign addends, and
  // then the comparison above already fired or `d` is -Infinity, which reads as 0.
  const boxBottom = y + h;
  if (boxBottom >= screenY + cap) return cap;
  const overlap = boxBottom - screenY;
  if (!(overlap > 0)) return 0;
  return Math.min(overlap, cap);
}

function useKeyboardOverlap(box: RefObject<View | null>): number {
  const [overlap, setOverlap] = useState(0);
  useEffect(() => {
    if (Platform.OS === "web") return;
    // measureInWindow is async: a show/hide/unmount after it starts supersedes its result.
    let seq = 0;
    let live = true;
    const shown = Keyboard.addListener(Platform.OS === "ios" ? "keyboardWillShow" : "keyboardDidShow", (e) => {
      const mine = ++seq;
      box.current?.measureInWindow((_x, y, _w, h) => {
        if (live && mine === seq) setOverlap(keyboardOverlapOf(y, h, e.endCoordinates.screenY, e.endCoordinates.height));
      });
    });
    const hidden = Keyboard.addListener(Platform.OS === "ios" ? "keyboardWillHide" : "keyboardDidHide", () => {
      seq++;
      setOverlap(0);
    });
    return () => {
      live = false;
      seq++;
      shown.remove();
      hidden.remove();
    };
  }, [box]);
  return overlap;
}

/** Lines of a coordinator reply shown before it scrolls. */
const REPLY_LINES = 6;

/**
 * Formatted exchange stamp per `at`, bounded FIFO like fmtTime's cache:
 * ExchangeCard re-renders per board update with the same `at` values, and the
 * format is pure in `at` — same input, same output, byte for byte. Keyed by
 * the number itself, so nothing read through a pointer can alias a stale
 * result. Only the formatted lane is stored; corrupt stamps return "" above
 * the lookup and never enter.
 */
const exchangeAtCache = new Map<number, string>();
const EXCHANGE_AT_CACHE_MAX = 1024;

/** Exchange `at` is epoch ms from the send log; a corrupt value (negative, fractional, past Date range) renders empty, never "Invalid Date". */
export function fmtExchangeAt(at: number): string {
  // Negative is a valid Date (1969…) but never a send stamp, and Date silently truncates
  // fractional ms rather than failing, so both need the explicit safe-integer check.
  // Check before constructing: a corrupt stamp never builds a Date (and a NaN
  // stamp's Date would only be read back as NaN below), same "" either way.
  if (!Number.isSafeInteger(at) || at < 0) return "";
  const hit = exchangeAtCache.get(at);
  if (hit !== undefined) return hit;
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return "";
  const out = fmtTime(d.toISOString());
  if (exchangeAtCache.size >= EXCHANGE_AT_CACHE_MAX) exchangeAtCache.delete(exchangeAtCache.keys().next().value!);
  exchangeAtCache.set(at, out);
  return out;
}

const ExchangeCard = memo(function ExchangeCard({ colors, coordinator, exchange: x }: { colors: Colors; coordinator: string; exchange: Exchange }) {
  const [open, setOpen] = useState(false);
  return (
    <View style={{ borderTopWidth: 1, borderTopColor: colors.border, paddingHorizontal: 12, paddingVertical: 8, backgroundColor: colors.surface1 }}>
      <Text numberOfLines={2} selectable style={{ color: colors.foregroundMuted, fontSize: 12 }}>
        You → @{coordinator} · {fmtExchangeAt(x.at)}: {x.text}
      </Text>
      {x.working ? (
        <Text style={{ color: colors.foregroundMuted, fontSize: 13, marginTop: 4 }}>@{coordinator} is working on it…</Text>
      ) : x.error ? (
        <Text selectable style={{ color: colors.statusDanger, fontSize: 13, marginTop: 4 }}>
          Not delivered: {x.error}
        </Text>
      ) : (
        <Pressable accessibilityRole="button" accessibilityLabel={open ? "Show less of the reply" : "Show all of the reply"} onPress={() => setOpen(!open)}>
          <Text selectable numberOfLines={open ? undefined : REPLY_LINES} style={{ color: colors.foreground, fontSize: 13, marginTop: 4 }}>
            <Text style={{ fontWeight: "700" }}>@{coordinator} in chat: </Text>
            {x.reply || "(no text)"}
          </Text>
        </Pressable>
      )}
    </View>
  );
}, exchangeCardPropsEqual);

const Composer = memo(function Composer({ colors, swarmId, coordinator, initial, focus }: { colors: Colors; swarmId: string; coordinator: string; initial: string; focus: boolean }) {
  const [text, setText] = useState(initial);
  const client = useQueryClient();
  // Synchronous in-flight flag: `disabled` only updates on re-render, so a second
  // tap landing before that render passes the stale `ready` closure and posts the
  // same message twice. The ref flips in the tap handler itself, before any render.
  const sending = useRef(false);
  const send = useMutation({
    mutationFn: useRpc(sendRpc),
    onSuccess: (_data, vars: { id: string; text: string }) => {
      sending.current = false;
      // Text typed while the send was in flight is a new message, not the sent one.
      setText((cur) => (cur === vars.text ? "" : cur));
      return client.invalidateQueries({ queryKey: ["swarm.get", swarmId] });
    },
    onError: () => {
      sending.current = false;
    },
  });
  const pressSend = useCallback(() => {
    if (sending.current) return;
    sending.current = true;
    try {
      send.mutate({ id: swarmId, text });
    } catch (err) {
      // A synchronous throw (e.g. mutate on an unmounted client) never reaches
      // onError, so release the lock here or the composer stays dead until
      // remount. Re-throw so the failure stays visible, not a silent no-op.
      sending.current = false;
      throw err;
    }
  }, [send, swarmId, text]);
  const ready = text.trim() !== "" && !send.isPending;
  return (
    <View style={{ borderTopWidth: 1, borderTopColor: colors.border, padding: 8 }}>
      {send.error ? (
        <Text selectable style={{ color: colors.statusDanger, fontSize: 12, marginBottom: 6 }}>
          Send failed: {errorText(send.error)}
        </Text>
      ) : null}
      <View style={{ flexDirection: "row", alignItems: "flex-end" }}>
        <TextInput
          value={text}
          onChangeText={setText}
          multiline
          autoFocus={focus}
          placeholder={`Message @${coordinator}`}
          placeholderTextColor={colors.foregroundMuted}
          accessibilityLabel={`Message ${coordinator}`}
          style={{
            flex: 1,
            maxHeight: 120,
            paddingHorizontal: 12,
            paddingVertical: 8,
            borderRadius: 8,
            backgroundColor: colors.surface1,
            color: colors.foreground,
          }}
        />
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Send"
          accessibilityState={{ disabled: !ready }}
          disabled={!ready}
          onPress={pressSend}
          style={{ marginLeft: 8, paddingHorizontal: 14, paddingVertical: 8, borderRadius: 8, backgroundColor: colors.accent, opacity: ready ? 1 : 0.45 }}
        >
          <Text style={{ color: colors.accentForeground, fontWeight: "700" }}>{send.isPending ? "Sending…" : "Send"}</Text>
        </Pressable>
      </View>
    </View>
  );
}, composerPropsEqual);

/** One row of single-select (or, with `many`, toggle) member chips in the filter panel. */
function NameRow({
  colors,
  label,
  names,
  on,
  onPress,
  labelOf = (n) => `@${n}`,
}: {
  colors: Colors;
  label: string;
  names: readonly string[];
  on: (name: string) => boolean;
  onPress: (name: string) => void;
  labelOf?: (name: string) => string;
}) {
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6, marginTop: 6 }}>
      <Text style={{ color: colors.foregroundMuted, fontSize: 12, width: 40 }}>{label}</Text>
      {names.map((n) => (
        <Chip key={n} colors={colors} label={labelOf(n)} on={on(n)} onPress={() => onPress(n)} />
      ))}
    </View>
  );
}

function Empty({ colors, art, text }: { colors: Colors; art: Art; text: string }) {
  return (
    <View style={{ alignItems: "center", padding: 24 }}>
      {art?.campfire && <Sprite sheet={art.campfire} height={64} label="Campfire" />}
      <Text style={{ color: colors.foregroundMuted, marginTop: 8, textAlign: "center" }}>{text}</Text>
    </View>
  );
}

/** Where the posts the viewer has not seen begin. */
function NewDivider({ colors, count }: { colors: Colors; count: number }) {
  return (
    <View accessibilityRole="header" style={{ flexDirection: "row", alignItems: "center", marginHorizontal: 12, marginVertical: 6 }}>
      <View style={{ flex: 1, height: 1, backgroundColor: colors.statusDanger }} />
      <Text style={{ color: colors.statusDanger, fontSize: 12, fontWeight: "700", marginHorizontal: 8 }}>
        New · {count} since your last visit
      </Text>
      <View style={{ flex: 1, height: 1, backgroundColor: colors.statusDanger }} />
    </View>
  );
}

type BoardProps = {
  colors: Colors;
  art: Art;
  swarmId: string;
  coordinator: string;
  members: readonly Member[];
  posts: readonly Post[];
  controls: readonly ControlLine[];
  canSend: boolean;
  /** Text the composer opens with, focused; a new `at` replaces what was typed. */
  draft: { text: string; at: number } | null;
  /** Your last message to an agy coordinator and its chat reply (agy keeps both off the board). */
  exchange: Exchange | null;
  focus: string | null;
  setFocus: (name: string | null) => void;
  peek: number | null;
  setPeek: (seq: number | null) => void;
  /** The viewer's read cursor when the swarm was opened: later posts sit under a "New" divider. Null on a first view. */
  newAfter: number | null;
};

// setFocus/setPeek are the caller's stable setters; compare them too, so a retargeted
// pair (another screen's setters) re-renders instead of leaving stale press targets.
export function boardPropsEqual(prev: BoardProps, next: BoardProps): boolean {
  return (
    prev.colors === next.colors &&
    prev.art === next.art &&
    prev.swarmId === next.swarmId &&
    prev.coordinator === next.coordinator &&
    prev.members === next.members &&
    prev.posts === next.posts &&
    prev.controls === next.controls &&
    prev.canSend === next.canSend &&
    prev.draft === next.draft &&
    prev.exchange === next.exchange &&
    prev.focus === next.focus &&
    prev.setFocus === next.setFocus &&
    prev.peek === next.peek &&
    prev.setPeek === next.setPeek &&
    prev.newAfter === next.newAfter
  );
}

export const Board = memo(function Board({ colors, art, swarmId, coordinator, members, posts, controls, canSend, draft, exchange, focus, setFocus, peek, setPeek, newAfter }: BoardProps) {
  const [query, setQuery] = useState("");
  const box = useRef<View>(null);
  const keyboard = useKeyboardOverlap(box);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [from, setFrom] = useState<string | null>(null);
  const [to, setTo] = useState<string | null>(null);
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());
  const [channel, setChannel] = useState<string | null>(null);
  const { channels, senders, recipients } = useMemo(() => boardFilterLists(posts, controls, members), [posts, controls, members]);
  const filterCount = Number(from !== null) + Number(to !== null) + hidden.size;
  const pick = (cur: string | null, set: (n: string | null) => void) => (n: string) => set(cur === n ? null : n);
  const toggleHidden = (n: string) =>
    setHidden((h) => {
      const next = new Set(h);
      if (!next.delete(n)) next.add(n);
      return next;
    });
  const [width, setWidth] = useState(0);
  const list = useRef<NativeFlatList<Row>>(null);
  const [away, setAway] = useState(false);
  // Backward scan, not `posts.find`: the peeked post is usually near the head (newest), and a
  // forward find scans the whole up-to-TIMELINE_MAX board to reach it; the backward scan stops
  // at the first (newest) match, same first-hit verdict as `find` read newest-first.
  const peeked = useMemo(() => {
    if (peek === null) return undefined;
    for (let i = posts.length - 1; i >= 0; i--) {
      const p = posts[i]!;
      if (p.seq === peek) return p;
    }
    return undefined;
  }, [peek, posts]);
  const byName = useMemo(() => {
    const map = new Map<string, Member>();
    for (const m of members) map.set(m.name, m);
    return map;
  }, [members]);
  // Inverted list: newest at the bottom, opened scrolled to it.
  const shown = useMemo((): Row[] => boardShownRows(posts, controls, query, focus, from, to, hidden, channel), [posts, controls, query, focus, from, to, hidden, channel]);
  const filtered = Boolean(query || focus || filterCount || channel !== null);
  const { firstNew, newCount } = useMemo(() => newDividerOf(shown, newAfter), [shown, newAfter]);
  // A NaN/non-finite layout width must not propagate as charsPerLine: Math.max only clamps the
  // low side, so NaN/Infinity from a degenerate onLayout reached lineCount, where NaN compares
  // false against the collapse threshold and a long post never got "Show more". The high side
  // needs the same clamp: a merely finite huge width (1e308) made charsPerLine ~1e307, so
  // lineCount read every post as one line and no post ever collapsed.
  const charsPerLine = Number.isFinite(width) ? Math.min(2 ** 31 - 1, Math.max(20, Math.floor((width - AVATAR_H - 40) / CHAR_W))) : 20;
  const onLayout = useCallback((e: LayoutChangeEvent) => setWidth(e.nativeEvent.layout.width), []);
  const onScroll = useCallback((e: NativeSyntheticEvent<NativeScrollEvent>) => setAway(e.nativeEvent.contentOffset.y > AWAY_PX), []);
  const closePeek = useCallback(() => setPeek(null), [setPeek]);
  const renderItem = useCallback(
    ({ item }: { item: Row }) =>
      item.kind === "control" ? (
        <ControlRow colors={colors} line={item.line} />
      ) : (
        <View>
          {item.post.seq === firstNew && <NewDivider colors={colors} count={newCount} />}
          <PostRow
            colors={colors}
            art={art}
            post={item.post}
            coordinator={coordinator}
            member={byName.get(item.post.from)}
            charsPerLine={charsPerLine}
            onFocus={setFocus}
            onRef={setPeek}
          />
        </View>
      ),
    [colors, art, coordinator, byName, charsPerLine, setFocus, setPeek, firstNew, newCount],
  );
  return (
    <View ref={box} style={{ flex: 1, paddingBottom: keyboard }} onLayout={onLayout}>
      <View style={{ flexDirection: "row", alignItems: "center", margin: 12 }}>
        <TextInput
          value={query}
          onChangeText={setQuery}
          placeholder="Search"
          placeholderTextColor={colors.foregroundMuted}
          accessibilityLabel="Search posts"
          style={{ flex: 1, paddingHorizontal: 12, paddingVertical: 8, borderRadius: 8, backgroundColor: colors.surface1, color: colors.foreground }}
        />
        {focus && (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Clear filter ${focus}`}
            onPress={() => setFocus(null)}
            style={{ marginLeft: 8, paddingHorizontal: 10, paddingVertical: 6, borderRadius: 8, borderWidth: 1, borderColor: colors.accent }}
          >
            <Text style={{ color: colors.foreground, fontSize: 13 }}>@{focus} ✕</Text>
          </Pressable>
        )}
        <View style={{ marginLeft: 8 }}>
          <Chip
            colors={colors}
            label={filterCount ? `Filters ${filterCount}` : "Filters"}
            on={filtersOpen || filterCount > 0}
            onPress={() => setFiltersOpen((v) => !v)}
          />
        </View>
      </View>
      {channels.length > 1 && (
        <View accessibilityRole="tablist" style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, marginHorizontal: 12, marginBottom: 8 }}>
          <Chip colors={colors} label="All channels" on={channel === null} onPress={() => setChannel(null)} />
          {channels.map((c) => (
            <Chip key={c} colors={colors} label={c ? `#${c}` : "no channel"} on={channel === c} onPress={() => setChannel(channel === c ? null : c)} />
          ))}
        </View>
      )}
      {filtersOpen && (
        <View style={{ marginHorizontal: 12, marginBottom: 8, padding: 8, borderRadius: 8, backgroundColor: colors.surface1 }}>
          <NameRow colors={colors} label="From" names={senders} on={(n) => from === n} onPress={pick(from, setFrom)} />
          <NameRow
            colors={colors}
            label="To"
            names={[TO_ALL, TO_NONE, ...recipients]}
            on={(n) => to === n}
            onPress={pick(to, setTo)}
            labelOf={(n) => TO_LABEL[n] ?? `@${n}`}
          />
          <NameRow colors={colors} label="Hide" names={senders} on={(n) => hidden.has(n)} onPress={toggleHidden} />
          {filterCount > 0 && (
            <Pressable
              accessibilityRole="button"
              onPress={() => {
                setFrom(null);
                setTo(null);
                setHidden(new Set());
              }}
              style={{ alignSelf: "flex-start", marginTop: 8 }}
            >
              <Text style={{ color: colors.accent, fontSize: 13, fontWeight: "600" }}>Clear filters</Text>
            </Pressable>
          )}
        </View>
      )}
      {peek !== null && (
        <Peek colors={colors} seq={peek} post={peeked} onRef={setPeek} onClose={closePeek} />
      )}
      {shown.length === 0 ? (
        // Outside the inverted list, which would draw it upside down.
        <View style={{ flex: 1, justifyContent: "center" }}>
          <Empty colors={colors} art={art} text={filtered ? "No matching posts." : "No posts yet. The party is gathering around the fire."} />
        </View>
      ) : (
        <FlatList
          ref={list}
          inverted
          // A short board starts at the top instead of hanging at the bottom of the pane.
          contentContainerStyle={LIST_CONTENT_STYLE}
          scrollEventThrottle={100}
          onScroll={onScroll}
          style={{ flex: 1 }}
          data={shown}
          keyExtractor={rowKey}
          renderItem={renderItem}
          // Same caps as Members: a board holds up to TIMELINE_MAX posts, and the
          // default windowSize (21 screens) would mount hundreds of rich-text rows
          // and animated sprites before the first paint settles.
          initialNumToRender={12}
          maxToRenderPerBatch={12}
          windowSize={7}
          removeClippedSubviews={true}
        />
      )}
      {away && shown.length > 0 && (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Jump to latest post"
          onPress={() => list.current?.scrollToOffset({ offset: 0, animated: true })}
          style={{ position: "absolute", right: 16, bottom: canSend ? 72 : 16, paddingHorizontal: 12, paddingVertical: 6, borderRadius: 16, backgroundColor: colors.accent }}
        >
          <Text style={{ color: colors.accentForeground, fontWeight: "700", fontSize: 13 }}>↓ Latest</Text>
        </Pressable>
      )}
      {canSend && exchange && <ExchangeCard colors={colors} coordinator={coordinator} exchange={exchange} />}
      {canSend && <Composer key={draft?.at ?? 0} colors={colors} swarmId={swarmId} coordinator={coordinator} initial={draft?.text ?? ""} focus={draft !== null} />}
    </View>
  );
}, boardPropsEqual);
