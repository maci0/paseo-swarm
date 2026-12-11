import { useRpc } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { createContext, useContext, useSyncExternalStore } from "react";
import { Image, View } from "react-native";
import { BUBBLE, ROW, characterFor } from "../shared/cast";
import { type Member, type Sheet, assetsRpc } from "../shared/swarm";
import { Avatar, type Colors } from "./common";

const TICK_MS = 170;

// One clock for every sprite on screen; it runs only while something is subscribed.
let tick = 0;
let timer: ReturnType<typeof setInterval> | null = null;
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  timer ??= setInterval(() => {
    tick++;
    for (const l of listeners) l();
  }, TICK_MS);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && timer) {
      clearInterval(timer);
      timer = null;
    }
  };
}

/** True while the screen is on top and the app is in the foreground; otherwise sprites hold their frame and polls stop. */
export const OnScreen = createContext(true);
const useTick = (on: boolean) => useSyncExternalStore(on ? subscribe : () => () => {}, () => (on ? tick : 0));

/**
 * The sprite sheets (about 1 MB). They share the daemon socket with the swarm data, so callers
 * pass `after` = their data has arrived: text shows first and characters fill in behind it.
 */
export function useArt(after: boolean): Readonly<Record<string, Sheet>> | undefined {
  const assets = useRpc(assetsRpc);
  return useQuery({ queryKey: ["swarm.assets"], queryFn: () => assets({}), staleTime: Infinity, gcTime: Infinity, enabled: after }).data
    ?.images;
}

/**
 * One frame of a sheet. `col` pins a frame; otherwise the row loops on the shared clock,
 * offset by `phase` so a crowd does not move in lockstep.
 */
export function Sprite({
  sheet,
  row = 0,
  col,
  height,
  phase = 0,
  label,
}: {
  sheet: Sheet;
  row?: number;
  col?: number;
  height: number;
  phase?: number;
  label?: string;
}) {
  const animate = useContext(OnScreen);
  const t = useTick(col === undefined && animate);
  const frame = col ?? (t + phase) % sheet.cols;
  const scale = height / sheet.frameH;
  const w = Math.round(sheet.frameW * scale);
  return (
    <View
      accessible={label !== undefined}
      accessibilityRole={label !== undefined ? "image" : undefined}
      accessibilityLabel={label}
      style={{ width: w, height, overflow: "hidden" }}
    >
      <Image
        source={{ uri: sheet.uri }}
        style={{
          // transform, not left/top: a frame change is a composite, not a layout.
          position: "absolute",
          width: w * sheet.cols,
          height: height * sheet.rows,
          transform: [{ translateX: -frame * w }, { translateY: -Math.min(row, sheet.rows - 1) * height }],
        }}
      />
    </View>
  );
}

function phaseOf(name: string): number {
  let h = 0;
  for (const ch of name) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return h % 4;
}

type CharacterState = Member["state"] | "done";

/** A member's character, animated by state, with a status bubble; the letter avatar until art loads. */
export function Character({
  art,
  colors,
  name,
  coordinator,
  state,
  needsYou = false,
  alert = false,
  height,
  dim = false,
  listed = false,
}: {
  art: Readonly<Record<string, Sheet>> | undefined;
  colors: Colors;
  name: string;
  coordinator: string;
  state: CharacterState | null;
  needsYou?: boolean;
  /** An error, quota or stuck alert: the fail bubble. */
  alert?: boolean;
  height: number;
  dim?: boolean;
  /** A row in a list of posts: no typing bubble, and one still frame, so a long board does not re-render every tick. */
  listed?: boolean;
}) {
  const sheet = art?.[characterFor(name, coordinator)];
  if (!sheet) return <Avatar colors={colors} name={name} size={height} dim={dim} />;
  const row = state === "working" ? ROW.working : state === "killed" || state === "done" ? ROW.done : ROW.idle;
  const bubbles = art?.bubbles;
  const bubble = needsYou ? BUBBLE.alert : alert ? BUBBLE.fail : !listed && state === "working" ? BUBBLE.typing : undefined;
  const bubbleH = Math.max(14, Math.round(height * 0.42));
  return (
    <View style={{ opacity: dim ? 0.55 : 1 }}>
      <Sprite sheet={sheet} row={row} col={listed ? 0 : undefined} height={height} phase={phaseOf(name)} />
      {bubbles && bubble !== undefined && (
        <View pointerEvents="none" style={{ position: "absolute", right: -bubbleH * 0.45, top: -bubbleH * 0.35 }}>
          <Sprite sheet={bubbles} col={bubble} height={bubbleH} />
        </View>
      )}
    </View>
  );
}
