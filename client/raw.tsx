import { useRpc } from "@getpaseo/plugin/client";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Text, View } from "react-native";
import { rawRpc } from "../shared/swarm";
import { Chip, type Colors } from "./common";
import { MONO } from "./rich";

/** The files a swarm is read from, as the server read them. Fetched on open and on Refresh, not polled. */
export function Raw({ colors, swarmId }: { colors: Colors; swarmId: string }) {
  const raw = useRpc(rawRpc);
  const q = useQuery({ queryKey: ["swarm.raw", swarmId], queryFn: () => raw({ id: swarmId }) });
  const [pick, setPick] = useState<string | null>(null);
  const files = q.data?.files ?? [];
  const file = files.find((f) => f.name === pick) ?? files[0];
  return (
    <View style={{ flex: 1 }}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6, margin: 12 }}>
        {files.map((f) => (
          <Chip key={f.name} colors={colors} label={f.name} on={f.name === file?.name} onPress={() => setPick(f.name)} />
        ))}
        <View style={{ flex: 1 }} />
        <Chip colors={colors} label={q.isFetching ? "Refreshing…" : "Refresh"} onPress={() => void q.refetch()} />
      </View>
      {q.error ? (
        <Text selectable style={{ color: colors.statusDanger, padding: 12 }}>
          Could not read files: {String(q.error)}
        </Text>
      ) : !file ? (
        <Text style={{ color: colors.foregroundMuted, padding: 12 }}>{q.isPending ? "Loading…" : "No files."}</Text>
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
}
