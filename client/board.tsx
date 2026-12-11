import { useRpc } from "@getpaseo/plugin/client";
import { FlatList } from "@getpaseo/plugin/client/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { type LayoutChangeEvent, Pressable, Text, TextInput, View } from "react-native";
import { type Member, type Post, type Sheet, sendRpc } from "../shared/swarm";
import { Character, Sprite } from "./art";
import { Avatar, type Colors, fmtTime } from "./common";
import { lineCount, parseMarkdown } from "./markdown";
import { Rich } from "./rich";

const COLLAPSED_LINES = 8;
const LINE_H = 20;
const AVATAR_H = 40;
/** Average glyph width at 14 px, to estimate wrapped lines from the list width. */
const CHAR_W = 7.4;

type Art = Readonly<Record<string, Sheet>> | undefined;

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
      height={AVATAR_H}
      dim={member?.state === "killed"}
      typing={false}
    />
  );
}

function PostRow({
  colors,
  art,
  post,
  coordinator,
  member,
  charsPerLine,
  onFocus,
}: {
  colors: Colors;
  art: Art;
  post: Post;
  coordinator: string;
  member: Member | undefined;
  charsPerLine: number;
  onFocus: (name: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const blocks = useMemo(() => parseMarkdown(post.text), [post.text]);
  const long = lineCount(blocks, charsPerLine) > COLLAPSED_LINES;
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
          {post.to.length > 0 && (
            <Text style={{ color: colors.foregroundMuted, fontSize: 12, flexShrink: 1 }}>
              →{" "}
              {post.to.map((t, i) => (
                <Text key={t}>
                  {i > 0 ? " " : ""}
                  {name(t, false)}
                </Text>
              ))}
            </Text>
          )}
          <Text style={{ color: colors.foregroundMuted, fontSize: 12, marginLeft: "auto" }}>
            #{post.seq} · {fmtTime(post.time)}
          </Text>
        </View>
        <View style={{ marginTop: 4, maxHeight: long && !open ? COLLAPSED_LINES * LINE_H : undefined, overflow: "hidden" }}>
          <Rich colors={colors} blocks={blocks} onMention={(m) => onFocus(m.slice(1))} />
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
}

function Composer({ colors, swarmId, coordinator }: { colors: Colors; swarmId: string; coordinator: string }) {
  const [text, setText] = useState("");
  const client = useQueryClient();
  const send = useMutation({
    mutationFn: useRpc(sendRpc),
    onSuccess: () => {
      setText("");
      return client.invalidateQueries({ queryKey: ["swarm.get", swarmId] });
    },
  });
  const ready = text.trim() !== "" && !send.isPending;
  return (
    <View style={{ borderTopWidth: 1, borderTopColor: colors.border, padding: 8 }}>
      {send.error ? (
        <Text selectable style={{ color: colors.statusDanger, fontSize: 12, marginBottom: 6 }}>
          Send failed: {String(send.error)}
        </Text>
      ) : null}
      <View style={{ flexDirection: "row", alignItems: "flex-end" }}>
        <TextInput
          value={text}
          onChangeText={setText}
          multiline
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
          onPress={() => send.mutate({ id: swarmId, text })}
          style={{ marginLeft: 8, paddingHorizontal: 14, paddingVertical: 8, borderRadius: 8, backgroundColor: colors.accent, opacity: ready ? 1 : 0.45 }}
        >
          <Text style={{ color: colors.accentForeground, fontWeight: "700" }}>{send.isPending ? "Sending…" : "Send"}</Text>
        </Pressable>
      </View>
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

export function Board({
  colors,
  art,
  swarmId,
  coordinator,
  members,
  posts,
  canSend,
  focus,
  setFocus,
}: {
  colors: Colors;
  art: Art;
  swarmId: string;
  coordinator: string;
  members: readonly Member[];
  posts: readonly Post[];
  canSend: boolean;
  focus: string | null;
  setFocus: (name: string | null) => void;
}) {
  const [query, setQuery] = useState("");
  const [width, setWidth] = useState(0);
  const byName = useMemo(() => new Map(members.map((m) => [m.name, m])), [members]);
  // Inverted list: newest at the bottom, opened scrolled to it.
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    const hits = posts.filter(
      (p) =>
        (!focus || p.from === focus || p.to.includes(focus)) &&
        (!q || `${p.from} ${p.to.join(" ")} ${p.text}`.toLowerCase().includes(q)),
    );
    return hits.reverse();
  }, [posts, query, focus]);
  const charsPerLine = Math.max(20, Math.floor((width - AVATAR_H - 40) / CHAR_W));
  return (
    <View style={{ flex: 1 }} onLayout={(e: LayoutChangeEvent) => setWidth(e.nativeEvent.layout.width)}>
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
      </View>
      <FlatList
        inverted
        style={{ flex: 1 }}
        data={shown}
        keyExtractor={(p: Post) => String(p.seq)}
        renderItem={({ item }: { item: Post }) => (
          <PostRow
            colors={colors}
            art={art}
            post={item}
            coordinator={coordinator}
            member={byName.get(item.from)}
            charsPerLine={charsPerLine}
            onFocus={setFocus}
          />
        )}
        ListEmptyComponent={
          <Empty colors={colors} art={art} text={query || focus ? "No matching posts." : "No posts yet. The party is gathering around the fire."} />
        }
      />
      {canSend && <Composer colors={colors} swarmId={swarmId} coordinator={coordinator} />}
    </View>
  );
}
