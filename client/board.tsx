import { useRpc } from "@getpaseo/plugin/client";
import { FlatList, ScrollView } from "@getpaseo/plugin/client/ui";
import { type RefObject, memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Keyboard, type FlatList as NativeFlatList, type LayoutChangeEvent, type NativeScrollEvent, type NativeSyntheticEvent, Platform, Pressable, Text, TextInput, View } from "react-native";
import { calls } from "../shared/replay";
import { type ControlLine, type Exchange, type Member, type Post, sendRpc } from "../shared/swarm";
import { bodyText } from "../shared/tasks";
import { Character, Sprite } from "./art";
import { type Art, Avatar, Chip, type Colors, Tag, fmtTime, pressKey } from "./bits";
import { lineCount, parseMarkdown } from "./markdown";
import { sendMessage, typeMessage, useMessage } from "./messages";
import { Rich } from "./rich";

const COLLAPSED_LINES = 8;
const LINE_H = 20;
const AVATAR_H = 40;
/** Fits the widest character (1.31 of its height); its bubble reaches into the margin beside it. */
const AVATAR_W = 52;
/** Average glyph width at 14 px, to estimate wrapped lines from the list width. */
const CHAR_W = 7.4;
/** Scrolled this far from the newest post, the board offers a jump back. */
const AWAY_PX = 400;

type Row = { readonly kind: "post"; readonly post: Post } | { readonly kind: "control"; readonly line: ControlLine };

/** To-filter values that are not member names ("*" cannot start a name). */
const TO_ALL = "*all";
const TO_NONE = "*none";
/** No prototype, so a recipient named "constructor" misses and reads as `@constructor`. */
const TO_LABEL: Readonly<Record<string, string>> = Object.assign(Object.create(null), { [TO_ALL]: "@all", [TO_NONE]: "no one" });

const VIA_MENTIONS = /@#[\w-]+/g;
const rowSeq = (r: Row) => (r.kind === "post" ? r.post.seq : r.line.seq);

/**
 * Rows newest first. `ascending` says the rows are already in strictly ascending seq order (the usual case),
 * where a reverse is the whole sort.
 */
function newestFirst(rows: Row[], ascending: boolean): Row[] {
  return ascending
    ? rows.reverse()
    : rows.sort((a, b) => {
        const sa = rowSeq(a);
        const sb = rowSeq(b);
        // NaN sorts last.
        if (Number.isNaN(sa)) return Number.isNaN(sb) ? 0 : 1;
        if (Number.isNaN(sb)) return -1;
        // Compared, not subtracted: subtraction loses low bits near 2^53.
        if (sb > sa) return 1;
        if (sb < sa) return -1;
        return 0;
      });
}

/**
 * `searchText` per post, checked against the fields it was built from, so a post changed in place recomputes.
 * Fields are coerced to strings, and coercing can run code that changes the post: a value is kept only when the
 * post still matches it afterwards.
 */
const searchTextCache = new WeakMap<Post, { from: string; to: readonly string[]; channel: string; text: string; value: string }>();
function searchText(p: Post): string {
  const from = typeof p.from === "string" ? p.from : String(p.from);
  const channel = typeof p.channel === "string" ? p.channel : String(p.channel);
  const text = typeof p.text === "string" ? p.text : String(p.text);
  const hit = searchTextCache.get(p);
  const toLen = p.to.length;
  if (hit !== undefined && hit.from === from && hit.channel === channel && hit.text === text && hit.to.length === toLen) {
    let same = true;
    for (let i = 0; i < toLen; i++) {
      if (hit.to[i] !== p.to[i]) {
        same = false;
        break;
      }
    }
    // Reading `to` may have changed the other fields.
    if (
      same &&
      (typeof p.from === "string" ? p.from : String(p.from)) === from &&
      (typeof p.channel === "string" ? p.channel : String(p.channel)) === channel &&
      (typeof p.text === "string" ? p.text : String(p.text)) === text
    )
      return hit.value;
  }
  const to = new Array<string>(toLen);
  // Holes stay holes (join reads them as empty), and `to` may shrink while its elements are coerced.
  for (let i = 0; i < toLen && i < p.to.length; i++) {
    if (!(i in p.to)) continue;
    const t = p.to[i]!;
    to[i] = typeof t === "string" ? t : String(t);
  }
  const f = typeof p.from === "string" ? p.from : String(p.from);
  const c = typeof p.channel === "string" ? p.channel : String(p.channel);
  const t2 = typeof p.text === "string" ? p.text : String(p.text);
  let toUnchanged = p.to.length === toLen;
  for (let i = 0; toUnchanged && i < toLen; i++) {
    const t = p.to[i];
    const coerced = t === undefined ? undefined : typeof t === "string" ? t : String(t);
    if (coerced !== to[i]) toUnchanged = false;
  }
  let s = postSearchText(f, to.length === 0 ? "" : to.join(" "), c, t2);
  let scalarsUnchanged =
    (typeof p.from === "string" ? p.from : String(p.from)) === f &&
    (typeof p.channel === "string" ? p.channel : String(p.channel)) === c &&
    (typeof p.text === "string" ? p.text : String(p.text)) === t2;
  if (!toUnchanged || !scalarsUnchanged || p.to.length !== toLen) {
    // The post changed while it was read: build the text again, and keep it only if the post now holds still.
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

/** Lowercased control text per line, checked against the line's current text. */
const controlTextCache = new WeakMap<ControlLine, { text: string; value: string }>();
function controlSearchText(line: ControlLine): string {
  const read = (): string => (typeof line.text === "string" ? line.text : String(line.text));
  const raw = line.text;
  const first = typeof raw === "string" ? raw : String(raw);
  // Read again only when coercing the text replaced it.
  const settled = line.text === raw ? first : read();
  const hit = controlTextCache.get(line);
  if (hit !== undefined && hit.text === settled) return hit.value;
  const value = settled.toLowerCase();
  controlTextCache.set(line, { text: settled, value });
  return value;
}

/** Every `@#channel` mention in the text once, in order, or "#channel" when there is none. */
function viaTextUncached(text: string): string {
  return [...new Set(text.match(VIA_MENTIONS))].join(" ") || "#channel";
}

/**
 * The board's rows under the current filters, newest first. `focus` keeps posts the member sent or was called
 * on in.
 */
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
  const sameTarget = focus !== null && focus === to;
  const anyHidden = hidden.size > 0;
  const rows: Row[] = [];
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

export function newDividerOf(shown: readonly Row[], newAfter: number | null): { firstNew: number | null; newCount: number } {
  // A corrupt cursor marks nothing as new.
  if (newAfter === null || !Number.isSafeInteger(newAfter) || newAfter < 0) return { firstNew: null, newCount: 0 };
  let min: number | null = null;
  let count = 0;
  for (const r of shown) {
    if (r.kind !== "post") continue;
    const seq = r.post.seq;
    // A corrupt seq is not a board position, so it is never new.
    if (seq > newAfter && Number.isSafeInteger(seq)) {
      count++;
      if (min === null || seq < min) min = seq;
    }
  }
  return { firstNew: min, newCount: count };
}

/** What the channel tabs and the filter panel offer, in order of appearance. */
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
  // Crew not yet listed as recipients; the first @all post adds them all but its sender.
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

/** `viaTextUncached` per post, checked against the post's current text. */
const VIA_TEXT_CACHE = new WeakMap<Post, { text: string; value: string }>();
export function viaText(p: Post): string {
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
/**
 * The seq, which is unique. A corrupt seq can repeat, so those rows add their index; a shared key would hand
 * one row's open state to another post.
 */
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
  /** Everyone the board can be filtered to, also by lowercase name: only their mentions are links. */
  names: ReadonlyMap<string, string>;
};

// Handlers count: a different one means another target.
export function postRowPropsEqual(prev: PostRowProps, next: PostRowProps): boolean {
  return (
    prev.colors === next.colors &&
    prev.art === next.art &&
    prev.post === next.post &&
    prev.coordinator === next.coordinator &&
    prev.member === next.member &&
    prev.onFocus === next.onFocus &&
    prev.onRef === next.onRef &&
    prev.names === next.names &&
    prev.charsPerLine === next.charsPerLine
  );
}

const PostRow = memo(function PostRow({ colors, art, post, coordinator, member, charsPerLine, onFocus, onRef, names }: PostRowProps) {
  const [open, setOpen] = useState(false);
  const blocks = useMemo(() => parseMarkdown(bodyText(post)), [post]);
  const richLinks = useMemo(() => ({ onMention: onFocus, onRef, names }), [onFocus, onRef, names]);
  const long = useMemo(() => lineCount(blocks, charsPerLine) > COLLAPSED_LINES, [blocks, charsPerLine]);
  const name = (n: string, strong: boolean) => (
    <Text
      key={n}
      accessibilityRole="button"
      accessibilityLabel={`Show posts of ${n}`}
      onPress={() => onFocus(n)}
      {...pressKey("both", () => onFocus(n))}
      style={strong ? { color: colors.foreground, fontWeight: "700", marginRight: 6 } : { color: colors.accent }}
    >
      @{n}
    </Text>
  );
  return (
    <View style={{ flexDirection: "row", paddingVertical: 10, paddingHorizontal: 12 }}>
      <Pressable accessibilityRole="button" accessibilityLabel={`Show posts of ${post.from}`} onPress={() => onFocus(post.from)} style={{ width: AVATAR_W, alignItems: "center" }}>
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
            aria-expanded={open}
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
/** The filter panel scrolls past this: three chips per member would push the board off a phone. */
const FILTERS_MAX_H = 260;

// Line and exchange objects are new on every reply, so these compare each field the row shows.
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

type ComposerProps = { colors: Colors; swarmId: string; coordinator: string; focus: boolean };

export function composerPropsEqual(prev: ComposerProps, next: ComposerProps): boolean {
  return (
    prev.colors === next.colors &&
    prev.swarmId === next.swarmId &&
    prev.coordinator === next.coordinator &&
    prev.focus === next.focus
  );
}

type PeekProps = {
  colors: Colors;
  seq: number;
  /** The board line numbered `seq`: a post or a channel change. */
  post: Post | ControlLine | undefined;
  /** `seq` comes before the first line read; a long board is read from its end. */
  older: boolean;
  onRef: (seq: number) => void;
  onMention: (name: string) => void;
  names: ReadonlyMap<string, string>;
  onClose: () => void;
};

export function peekPropsEqual(prev: PeekProps, next: PeekProps): boolean {
  return prev.colors === next.colors && prev.seq === next.seq && prev.post === next.post && prev.older === next.older && prev.onRef === next.onRef && prev.onMention === next.onMention && prev.names === next.names && prev.onClose === next.onClose;
}

/** The line a #seq reference points at, shown above the board until closed. */
const Peek = memo(function Peek({ colors, seq, post, older, onRef, onMention, names, onClose }: PeekProps) {
  const blocks = useMemo(() => parseMarkdown(post?.text ?? ""), [post?.text]);
  const richLinks = useMemo(() => ({ onMention, onRef, names }), [onMention, onRef, names]);
  return (
    <View style={{ flexShrink: 1, marginHorizontal: 12, marginBottom: 8, padding: 10, borderRadius: 8, borderWidth: 1, borderColor: colors.accent, backgroundColor: colors.surface1 }}>
      <View style={{ flexDirection: "row", alignItems: "center", marginBottom: 4 }}>
        <Text style={{ color: colors.foregroundMuted, fontSize: 12, flex: 1 }}>
          {post ? `#${seq} @${post.from} · ${fmtTime(post.time)}` : older ? `#${seq} is older than the posts shown here` : `#${seq} is not on this board`}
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
 * How far the on-screen keyboard covers the bottom of `box`, so the composer can sit above it. The Paseo app
 * does not resize plugin screens for the keyboard on Android; where a window does resize, the overlap measures
 * 0.
 * Window coordinates: `y` and `h` are the box, `screenY` and `kbHeight` the keyboard.
 */
export function keyboardOverlapOf(y: number, h: number, screenY: number, kbHeight: number): number {
  // A docked keyboard covers at most its own height.
  const cap = Number.isFinite(kbHeight) && kbHeight > 0 ? kbHeight : Number.isFinite(screenY) && screenY > 0 ? screenY : 0;
  // measureInWindow can report an empty frame mid-layout.
  if (cap === 0 || !(h > 0) || !Number.isFinite(y) || !Number.isFinite(h) || !Number.isFinite(screenY)) return 0;
  // Compared as a gap, since y + h can overflow.
  const gap = screenY - y;
  if (!(h > gap)) return 0;
  return Math.min(h - gap, cap);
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

/** Lines of a coordinator reply shown until it is opened. */
const REPLY_LINES = 6;
/** An opened reply scrolls past this: a long one would push the composer off the screen. */
const REPLY_MAX_H = 220;

/** Formatted stamps, oldest dropped first. */
const exchangeAtCache = new Map<number, string>();
const EXCHANGE_AT_CACHE_MAX = 1024;

/** A send log stamp (epoch ms) as display text, or "" when it is not a valid one. */
export function fmtExchangeAt(at: number): string {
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
          No reply: {x.error}
        </Text>
      ) : (
        // No label: it would replace the reply for a screen reader.
        <ScrollView style={{ maxHeight: REPLY_MAX_H }}>
          <Pressable accessibilityRole="button" aria-expanded={open} onPress={() => setOpen(!open)}>
            <Text selectable numberOfLines={open ? undefined : REPLY_LINES} style={{ color: colors.foreground, fontSize: 13, marginTop: 4 }}>
              <Text style={{ fontWeight: "700" }}>@{coordinator} in chat: </Text>
              {x.reply || "(no text)"}
            </Text>
          </Pressable>
        </ScrollView>
      )}
    </View>
  );
}, exchangeCardPropsEqual);

const Composer = memo(function Composer({ colors, swarmId, coordinator, focus }: ComposerProps) {
  const { text, sending, error } = useMessage(swarmId);
  // Browsers focus a filled field with the caret before its text. Web only: on native the prop would pin the caret.
  const [caret] = useState(() => (Platform.OS === "web" && focus ? { selection: { start: text.length, end: text.length } } : {}));
  const send = useRpc(sendRpc);
  const ready = text.trim() !== "" && sending === null;
  return (
    <View style={{ borderTopWidth: 1, borderTopColor: colors.border, padding: 8 }}>
      {error ? (
        <Text selectable style={{ color: colors.statusDanger, fontSize: 12, marginBottom: 6 }}>
          {error}
        </Text>
      ) : null}
      <View style={{ flexDirection: "row", alignItems: "flex-end" }}>
        <TextInput
          value={text}
          onChangeText={(value) => typeMessage(swarmId, value)}
          {...caret}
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
          accessibilityLabel={sending !== null ? "Sending" : "Send"}
          disabled={!ready}
          onPress={() => void sendMessage(swarmId, send)}
          style={{ marginLeft: 8, paddingHorizontal: 14, paddingVertical: 8, borderRadius: 8, backgroundColor: colors.accent, opacity: ready ? 1 : 0.45 }}
        >
          <Text style={{ color: colors.accentForeground, fontWeight: "700" }}>{sending !== null ? "Sending…" : "Send"}</Text>
        </Pressable>
      </View>
    </View>
  );
}, composerPropsEqual);

/** One row of member chips in the filter panel. */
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
      {names.map((n) => {
        const text = labelOf(n);
        return <Chip key={n} colors={colors} label={text} accessibilityLabel={`${label} ${text}`} on={on(n)} onPress={() => onPress(n)} />;
      })}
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
  /** Set, the composer opens focused; a new number focuses it again. */
  compose: number | null;
  /** Your last message to an agy coordinator and its chat reply (agy keeps both off the board). */
  exchange: Exchange | null;
  focus: string | null;
  setFocus: (name: string | null) => void;
  peek: number | null;
  setPeek: (seq: number | null) => void;
  /** The viewer's read cursor when the swarm was opened: later posts sit under a "New" divider. Null on a first view. */
  newAfter: number | null;
};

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
    prev.compose === next.compose &&
    prev.exchange === next.exchange &&
    prev.focus === next.focus &&
    prev.setFocus === next.setFocus &&
    prev.peek === next.peek &&
    prev.setPeek === next.setPeek &&
    prev.newAfter === next.newAfter
  );
}

export const Board = memo(function Board({ colors, art, swarmId, coordinator, members, posts, controls, canSend, compose, exchange, focus, setFocus, peek, setPeek, newAfter }: BoardProps) {
  const [query, setQuery] = useState("");
  const box = useRef<View>(null);
  const keyboard = useKeyboardOverlap(box);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [from, setFrom] = useState<string | null>(null);
  const [to, setTo] = useState<string | null>(null);
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());
  const [channel, setChannel] = useState<string | null>(null);
  const { channels, senders, recipients } = useMemo(() => boardFilterLists(posts, controls, members), [posts, controls, members]);
  const withPicked = (list: readonly string[], value: string | null) => (value !== null && !list.includes(value) ? [...list, value] : list);
  const channelTabs = useMemo(() => withPicked(channels, channel), [channels, channel]);
  const fromNames = useMemo(() => withPicked(senders, from), [senders, from]);
  const hideNames = useMemo(() => {
    const extra = [...hidden].filter((n) => !senders.includes(n));
    return extra.length > 0 ? [...senders, ...extra] : senders;
  }, [senders, hidden]);
  const recipientNames = useMemo(() => withPicked([TO_ALL, TO_NONE, ...recipients], to), [recipients, to]);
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
  const peeked = useMemo(() => {
    if (peek === null) return undefined;
    for (let i = posts.length - 1; i >= 0; i--) {
      const p = posts[i]!;
      if (p.seq === peek) return p;
    }
    return controls.find((c) => c.seq === peek);
  }, [peek, posts, controls]);
  // Both series are in ascending order.
  const firstSeq = Math.min(posts[0]?.seq ?? Infinity, controls[0]?.seq ?? Infinity);
  const byName = useMemo(() => {
    const map = new Map<string, Member>();
    for (const m of members) map.set(m.name, m);
    return map;
  }, [members]);
  // Rebuilt only when a name comes or goes: a new map re-renders every row.
  const nameKey = useMemo(() => [...new Set([coordinator, ...byName.keys(), ...senders, ...recipients])].join("\n"), [coordinator, byName, senders, recipients]);
  // Agents write "@Parser" for "parser", and the server counts it. Exact names go last, so they win.
  const names = useMemo((): ReadonlyMap<string, string> => {
    const all = nameKey.split("\n");
    return new Map([...all.map((n) => [n.toLowerCase(), n] as const), ...all.map((n) => [n, n] as const)]);
  }, [nameKey]);
  // Inverted list: newest at the bottom, opened scrolled to it.
  const shown = useMemo((): Row[] => boardShownRows(posts, controls, query, focus, from, to, hidden, channel), [posts, controls, query, focus, from, to, hidden, channel]);
  const filtered = Boolean(query || focus || filterCount || channel !== null);
  const { firstNew, newCount } = useMemo(() => newDividerOf(shown, newAfter), [shown, newAfter]);
  // Bounded both ways: a degenerate layout width would keep long posts from collapsing.
  const charsPerLine = Number.isFinite(width) ? Math.min(2 ** 31 - 1, Math.max(20, Math.floor((width - AVATAR_W - 32) / CHAR_W))) : 20;
  const onLayout = useCallback((e: LayoutChangeEvent) => setWidth(e.nativeEvent.layout.width), []);
  const onScroll = useCallback((e: NativeSyntheticEvent<NativeScrollEvent>) => setAway(e.nativeEvent.contentOffset.y > AWAY_PX), []);
  const empty = shown.length === 0;
  // An empty result unmounts the list; the next one mounts at the newest post without a scroll event.
  useEffect(() => {
    if (empty) setAway(false);
  }, [empty]);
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
            names={names}
          />
        </View>
      ),
    [colors, art, coordinator, byName, charsPerLine, setFocus, setPeek, names, firstNew, newCount],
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
            expanded={filtersOpen}
            onPress={() => setFiltersOpen((v) => !v)}
          />
        </View>
      </View>
      {/* A chosen channel can leave a long board; its chips stay, or the filter could not be undone. */}
      {(channels.length > 1 || channel !== null) && (
        <View accessibilityRole="tablist" style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, marginHorizontal: 12, marginBottom: 8 }}>
          <Chip colors={colors} label="All channels" tab on={channel === null} onPress={() => setChannel(null)} />
          {channelTabs.map((c) => (
            <Chip key={c} colors={colors} label={c ? `#${c}` : "no channel"} tab on={channel === c} onPress={() => setChannel(channel === c ? null : c)} />
          ))}
        </View>
      )}
      {filtersOpen && (
        // Shrinks, as the peek card does, so that both open on a phone leave the composer on screen.
        <View style={{ flexShrink: 1, marginHorizontal: 12, marginBottom: 8, padding: 8, borderRadius: 8, backgroundColor: colors.surface1 }}>
          <ScrollView style={{ maxHeight: FILTERS_MAX_H }}>
            <NameRow colors={colors} label="From" names={fromNames} on={(n) => from === n} onPress={pick(from, setFrom)} />
            <NameRow
              colors={colors}
              label="To"
              names={recipientNames}
              on={(n) => to === n}
              onPress={pick(to, setTo)}
              labelOf={(n) => TO_LABEL[n] ?? `@${n}`}
            />
            <NameRow colors={colors} label="Hide" names={hideNames} on={(n) => hidden.has(n)} onPress={toggleHidden} />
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
          </ScrollView>
        </View>
      )}
      {peek !== null && (
        <Peek colors={colors} seq={peek} post={peeked} older={Number.isFinite(firstSeq) && peek < firstSeq} onRef={setPeek} onMention={setFocus} names={names} onClose={closePeek} />
      )}
      {empty ? (
        // Outside the inverted list, which would draw it upside down.
        <View style={{ flex: 1, justifyContent: "center" }}>
          <Empty colors={colors} art={art} text={filtered ? "No matching posts." : "No posts yet. The party is gathering around the fire."} />
        </View>
      ) : (
        // The button sits in the list's own box, above the reply card, composer and keyboard.
        <View style={{ flex: 1 }}>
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
            // The default windowSize (21 screens) would mount hundreds of rich-text rows at once.
            initialNumToRender={12}
            maxToRenderPerBatch={12}
            windowSize={7}
            removeClippedSubviews={true}
          />
          {away && (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Jump to latest post"
              onPress={() => list.current?.scrollToOffset({ offset: 0, animated: true })}
              style={{ position: "absolute", right: 16, bottom: 16, paddingHorizontal: 12, paddingVertical: 6, borderRadius: 16, backgroundColor: colors.accent }}
            >
              <Text style={{ color: colors.accentForeground, fontWeight: "700", fontSize: 13 }}>↓ Latest</Text>
            </Pressable>
          )}
        </View>
      )}
      {canSend && exchange && <ExchangeCard colors={colors} coordinator={coordinator} exchange={exchange} />}
      {canSend && <Composer key={compose ?? 0} colors={colors} swarmId={swarmId} coordinator={coordinator} focus={compose !== null} />}
    </View>
  );
}, boardPropsEqual);
