import { useRpc } from "@getpaseo/plugin/client";
import { Markdown, ScrollView } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { memo, useCallback, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { errorText, fileRpc, rawRpc } from "../shared/swarm";
import { Chip, type Colors } from "./bits";
import { MONO } from "./rich";

/** The files a swarm is read from, as the server read them. Fetched on open and on Refresh, not polled. */
export const Raw = memo(function Raw({ colors, hostId, swarmId }: { colors: Colors; hostId: string; swarmId: string }) {
  const raw = useRpc(rawRpc);
  // No refetch on window focus: that would re-read up to three 256 KiB files.
  const q = useQuery({ queryKey: ["swarm.raw", swarmId, hostId], queryFn: () => raw({ id: swarmId }), refetchOnWindowFocus: false });
  const [pick, setPick] = useState<string | null>(null);
  // The screen can be retargeted to another swarm in place; a pick naming the old one's file must not carry over.
  const [prevSwarmId, setPrevSwarmId] = useState(swarmId);
  // One stable handler per file name, since Chip compares `onPress` by identity.
  const [presses] = useState(() => {
    const pressCache = new Map<string, () => void>();
    const pressFor = (name: string): (() => void) => {
      let cb = pressCache.get(name);
      if (!cb) {
        // Bounded across retargets.
        if (pressCache.size >= 64) {
          const first = pressCache.keys().next().value;
          if (first !== undefined) pressCache.delete(first);
        }
        cb = () => setPick(name);
        pressCache.set(name, cb);
      }
      return cb;
    };
    return { pressCache, pressFor };
  });
  if (prevSwarmId !== swarmId) {
    setPrevSwarmId(swarmId);
    setPick(null);
    presses.pressCache.clear();
  }
  const files = q.data?.files ?? [];
  const file = pick === null ? files[0] : (files.find((f) => f.name === pick) ?? files[0]);
  const pressFor = presses.pressFor;
  const onRefresh = useCallback(() => void q.refetch().catch(() => {}), [q.refetch]);
  const fileName = file?.name;
  return (
    <View style={{ flex: 1 }}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6, margin: 12 }}>
        {files.map((f) => (
          <Chip key={f.name} colors={colors} label={f.name} on={f.name === fileName} onPress={pressFor(f.name)} />
        ))}
        <View style={{ flex: 1 }} />
        <Chip colors={colors} label={q.isFetching ? "Refreshing…" : "Refresh"} onPress={onRefresh} />
      </View>
      {q.error ? (
        <Text selectable style={{ color: colors.statusDanger, padding: 12 }}>
          {q.data ? "Could not refresh" : "Could not read files"}: {errorText(q.error)}
        </Text>
      ) : null}
      {!file ? (
        q.error ? null : <Text style={{ color: colors.foregroundMuted, padding: 12 }}>{q.isPending ? "Loading…" : "No files."}</Text>
      ) : (
        <>
          {file.truncated && (
            <Text style={{ color: colors.statusWarning, fontSize: 12, marginHorizontal: 12, marginBottom: 6 }}>
              Large file: showing only its end.
            </Text>
          )}
          <ScrollView style={{ flex: 1, marginHorizontal: 12, marginBottom: 12, borderRadius: 8, backgroundColor: colors.surface1 }}>
            <Text selectable style={{ fontFamily: MONO, fontSize: 12, lineHeight: 17, color: colors.foreground, padding: 10 }}>
              {file.text || "(empty)"}
            </Text>
          </ScrollView>
        </>
      )}
    </View>
  );
});

const FILE_MAX_H = 420;
export function isMarkdownName(name: string): boolean {
  const dot = name.lastIndexOf(".");
  const ext = name.slice(dot + 1).toLowerCase();
  return dot >= 0 && (ext === "md" || ext === "markdown");
}

type FileCardProps = { colors: Colors; hostId: string; swarmId: string; path: string; onClose: () => void };

/** A file a narrator's view links to, read through the server's allow-list, in a card over the tab. */
export const FileCard = memo(function FileCard({ colors, hostId, swarmId, path, onClose }: FileCardProps) {
  const read = useRpc(fileRpc);
  // No refetch on window focus: that would re-read up to 256 KiB.
  const q = useQuery({ queryKey: ["swarm.file", swarmId, path, hostId], queryFn: () => read({ id: swarmId, path }), refetchOnWindowFocus: false });
  // Read from the current `path`: the card is retargeted in place.
  const fallbackName = path.slice(path.lastIndexOf("/") + 1);
  const name = q.data?.name ?? fallbackName;
  return (
    <View style={{ marginHorizontal: 16, marginTop: 12, borderRadius: 8, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1 }}>
      <View style={{ flexDirection: "row", alignItems: "center", padding: 10, borderBottomWidth: 1, borderBottomColor: colors.border }}>
        <Text numberOfLines={1} style={{ color: colors.foreground, fontWeight: "700", flex: 1 }}>
          {name}
        </Text>
        <Pressable accessibilityRole="button" accessibilityLabel={`Close ${name}`} onPress={onClose} hitSlop={8}>
          <Text style={{ color: colors.foregroundMuted, fontSize: 16 }}>✕</Text>
        </Pressable>
      </View>
      <ScrollView style={{ maxHeight: FILE_MAX_H }} contentContainerStyle={{ padding: 10 }}>
        {q.error ? (
          <Text selectable style={{ color: colors.statusDanger }}>
            Could not read {name}: {errorText(q.error)}
          </Text>
        ) : !q.data ? (
          <Text style={{ color: colors.foregroundMuted }}>Loading…</Text>
        ) : isMarkdownName(name) ? (
          <Markdown>{q.data.text}</Markdown>
        ) : (
          <Text selectable style={{ fontFamily: MONO, fontSize: 12, lineHeight: 17, color: colors.foreground }}>
            {q.data.text || "(empty)"}
          </Text>
        )}
        {!q.error && q.data?.truncated && <Text style={{ color: colors.statusWarning, fontSize: 12, marginTop: 6 }}>Large file: showing only its start.</Text>}
      </ScrollView>
    </View>
  );
});
