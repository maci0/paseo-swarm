import { useRpc } from "@getpaseo/plugin/client";
import { Markdown, ScrollView } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { memo, useCallback, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { errorText, fileRpc, rawRpc } from "../shared/swarm";
import { Chip, type Colors } from "./bits";
import { MONO } from "./rich";

/**
 * The files a swarm is read from, as the server read them. Fetched on open and on Refresh, not polled.
 * A file whose text is empty still renders its chips row (Refresh stays reachable); "(empty)" is
 * the only zero-work path, so a dropped scenario cannot pass as a blank screen.
 */
export const Raw = memo(function Raw({ colors, swarmId }: { colors: Colors; swarmId: string }) {
  const raw = useRpc(rawRpc);
  // refetchOnWindowFocus off: the header contract is fetched on open and on Refresh, not polled,
  // but React Query's default re-reads up to three 256 KiB files (plus the oversized-roster whole
  // parse) on every window-focus return. Mount-on-open and the Refresh chip still fetch.
  const q = useQuery({ queryKey: ["swarm.raw", swarmId], queryFn: () => raw({ id: swarmId }), refetchOnWindowFocus: false });
  const [pick, setPick] = useState<string | null>(null);
  // One screen instance can be retargeted to another swarm (Swarm does not remount on a
  // params.id change; it resets its own per-swarm state during render). A pick naming the
  // previous swarm's file must not carry over: the new swarm's same-named file (members.json
  // exists in both) would silently select it instead of the default first file.
  const [prevSwarmId, setPrevSwarmId] = useState(swarmId);
  // pressCache + pressFor are a per-component-life memo: the factory itself (a closure over setPick/pressCache) is built once in state, not recreated per render. Stable identity keeps Chip memo hits on re-renders where callbacks are not consumed.
  const [memo] = useState(() => {
    const pressCache = new Map<string, () => void>();
    const pressFor = (name: string): (() => void) => {
      let cb = pressCache.get(name);
      if (!cb) {
        // Bounded: file lists are small (bounded by the server allow-list), but
        // a swarm retargeted many times must not grow this Map without limit.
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
    memo.pressCache.clear();
  }
  const files = q.data?.files ?? [];
  // No pick yet: the find can only fall through to files[0], so skip its scan.
  const file = pick === null ? files[0] : (files.find((f) => f.name === pick) ?? files[0]);
  // Stable press targets: Chip's memo compares `onPress` by identity (chipPropsEqual in
  // bits.tsx), so a fresh `() => setPick` closure per render defeated the memo and
  // re-rendered every file chip on each Raw render. One stable callback per file name,
  // cached in a Map held in state so its identity survives re-renders.
  const pressFor = memo.pressFor;
  const onRefresh = useCallback(() => void q.refetch().catch(() => {}), [q.refetch]);
  // Hoisted verbatim: the selected file's name is fixed for this render, so
  // the chips loop below compares against it instead of re-reading file?.name
  // (and the optional chain) on every file.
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
          Could not read files: {errorText(q.error)}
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
});

const FILE_MAX_H = 420;
/** Extension check by suffix, not regex: runs on every FileCard render for data present.
 *  Both arms fold ASCII case by code point (|32) instead of allocating a lowercased
 *  copy; exact against the `toLowerCase() === "md" / "markdown"` reference over the
 *  full BMP (single-position sweep per slot and pair sweep over every code unit
 *  folding to ASCII a-z; pinned in tests). The one non-ASCII unit folding to an ASCII
 *  letter in "markdown" is KELVIN SIGN U+212A -> 'k' in slot 3; no unit-context fold
 *  (final sigma, length-changing İ) lands on "markdown", and those stay rejected.
 *  The 9-char arm therefore reads code units in place instead of slice+toLowerCase. */
export function isMarkdownName(name: string): boolean {
  const dot = name.lastIndexOf(".");
  if (dot < 0) return false;
  // Length from the dot, then code units in place: the old slice(dot) allocated a
  // copy on every FileCard render for the common ".md" arm. charCodeAt past the
  // end is NaN (never 109/100), so short tails still reject as before.
  const extLen = name.length - dot;
  if (extLen === 3) return (name.charCodeAt(dot + 1) | 32) === 109 && (name.charCodeAt(dot + 2) | 32) === 100;
  if (extLen !== 9) return false;
  // "markdown" folded: each slot's |32 must hit its letter, except slot 3 ('k'),
  // which also takes U+212A KELVIN SIGN (the only non-ASCII BMP fold to 'k').
  const kSlot = name.charCodeAt(dot + 4);
  return (
    (name.charCodeAt(dot + 1) | 32) === 109 &&
    (name.charCodeAt(dot + 2) | 32) === 97 &&
    (name.charCodeAt(dot + 3) | 32) === 114 &&
    ((kSlot | 32) === 107 || kSlot === 0x212a) &&
    (name.charCodeAt(dot + 5) | 32) === 100 &&
    (name.charCodeAt(dot + 6) | 32) === 111 &&
    (name.charCodeAt(dot + 7) | 32) === 119 &&
    (name.charCodeAt(dot + 8) | 32) === 110
  );
}

/** A file a narrator's view links to, read through the server's allow-list, in a card over the tab. */
export type FileCardProps = { colors: Colors; swarmId: string; path: string; onClose: () => void };

/** FileCard's memo lanes: every prop is identity-compared except `onClose`,
 *  which the caller recreates per render (`() => setFile(null)` in screens.tsx,
 *  an inline closure in the shipped call) — a fresh identity each screen render
 *  defeated this memo and re-rendered the whole card (query read + `isMarkdownName`
 *  + the 256 KiB-capped text tree) on every tick. Every closure that closes the
 *  card does the same thing, so identity carries no output; the card re-renders
 *  when `colors`, `swarmId`, or `path` change, exactly the inputs it renders from.
 *  `onClose` is still read at press time, so the latest closure fires. */
export function fileCardPropsEqual(prev: FileCardProps, next: FileCardProps): boolean {
  return prev.colors === next.colors && prev.swarmId === next.swarmId && prev.path === next.path;
}

export const FileCard = memo(function FileCard({ colors, swarmId, path, onClose }: FileCardProps) {
  const read = useRpc(fileRpc);
  // refetchOnWindowFocus off, same as Raw above: the card's contract is fetched on open,
  // not polled, but React Query's default re-reads up to a 256 KiB-capped file on every
  // window-focus return for a card the user merely left open. Reopening the card refetches.
  const q = useQuery({ queryKey: ["swarm.file", swarmId, path], queryFn: () => read({ id: swarmId, path }), refetchOnWindowFocus: false });
  // Basename of `path` for the pending/error lanes: derived from the current
  // `path` prop each render, not captured once in state. This instance is not
  // remounted on a retarget (screens.tsx renders it keyless, and
  // fileCardPropsEqual re-renders on path change), so a mount-only snapshot
  // would keep naming the previous file (and pick Markdown vs plain text by
  // its extension) while `q` already reads the new path. Same pattern as Raw's
  // prevSwarmId reset: state captured at mount is stale after a prop retarget.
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
        {q.data?.truncated && <Text style={{ color: colors.statusWarning, fontSize: 12, marginTop: 6 }}>Large file: showing only its start.</Text>}
      </ScrollView>
    </View>
  );
});
