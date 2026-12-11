import { FlatList } from "@getpaseo/plugin/client/ui";
import { useMemo, useState } from "react";
import { Pressable, Text, TextInput, View } from "react-native";
import type { Post } from "../shared/swarm";
import { Avatar, type Colors, fmtTime } from "./common";

const COLLAPSED_LINES = 6;

function PostRow({ colors, post }: { colors: Colors; post: Post }) {
  const [open, setOpen] = useState(false);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`Post ${post.seq} from ${post.from}${open ? ", expanded" : ""}`}
      onPress={() => setOpen((v) => !v)}
      style={{ flexDirection: "row", paddingVertical: 10, paddingHorizontal: 12 }}
    >
      <Avatar colors={colors} name={post.from} />
      <View style={{ flex: 1, marginLeft: 10 }}>
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "baseline" }}>
          <Text style={{ color: colors.foreground, fontWeight: "700", marginRight: 6 }}>@{post.from}</Text>
          {post.to.length > 0 && (
            <Text style={{ color: colors.foregroundMuted, fontSize: 12, flexShrink: 1 }}>
              → {post.to.map((t) => `@${t}`).join(" ")}
            </Text>
          )}
          <Text style={{ color: colors.foregroundMuted, fontSize: 12, marginLeft: "auto" }}>
            #{post.seq} · {fmtTime(post.time)}
          </Text>
        </View>
        <Text
          selectable
          numberOfLines={open ? undefined : COLLAPSED_LINES}
          style={{ color: colors.foreground, marginTop: 4, lineHeight: 20 }}
        >
          {post.text}
        </Text>
      </View>
    </Pressable>
  );
}

export function Board({ colors, posts }: { colors: Colors; posts: readonly Post[] }) {
  const [query, setQuery] = useState("");
  // Inverted list: newest at the bottom, opened scrolled to it.
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    const hits = q
      ? posts.filter((p) => `${p.from} ${p.to.join(" ")} ${p.text}`.toLowerCase().includes(q))
      : posts;
    return [...hits].reverse();
  }, [posts, query]);
  return (
    <View style={{ flex: 1 }}>
      <TextInput
        value={query}
        onChangeText={setQuery}
        placeholder="Search"
        placeholderTextColor={colors.foregroundMuted}
        accessibilityLabel="Search posts"
        style={{
          margin: 12,
          paddingHorizontal: 12,
          paddingVertical: 8,
          borderRadius: 8,
          backgroundColor: colors.surface1,
          color: colors.foreground,
        }}
      />
      <FlatList
        inverted
        style={{ flex: 1 }}
        data={shown}
        keyExtractor={(p: Post) => String(p.seq)}
        renderItem={({ item }: { item: Post }) => <PostRow colors={colors} post={item} />}
        ListEmptyComponent={
          <Text style={{ color: colors.foregroundMuted, padding: 16 }}>{query ? "No matching posts." : "No posts yet."}</Text>
        }
      />
    </View>
  );
}
