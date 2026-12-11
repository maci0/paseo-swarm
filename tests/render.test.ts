import { expect, mock, test } from "bun:test";
import type { Swarm } from "../shared/swarm";
import type { BoardModel } from "../shared/tasks";
import type { Colors } from "../client/common";

mock.module("react-native", () => ({
  AccessibilityInfo: { isReduceMotionEnabled: async () => false, addEventListener: () => ({ remove() {} }) },
  Animated: { Value: class {}, View: () => null, loop: () => ({ start() {}, stop() {} }), timing: () => ({}) },
  Easing: { linear: (v: number) => v },
  Image: () => null,
  Keyboard: { addListener: () => ({ remove() {} }) },
  Linking: { openURL: async () => {} },
  Platform: { OS: "web", select: (o: Record<string, string>) => o.default },
  Pressable: () => null,
  Text: () => null,
  TextInput: () => null,
  View: () => null,
}));
mock.module("@getpaseo/plugin/client", () => ({
  useRpc: () => async () => ({}),
}));
mock.module("@getpaseo/plugin/client/ui", () => ({
  FlatList: () => null,
  HtmlFrame: () => null,
  Markdown: () => null,
  ScrollView: () => null,
}));

const { overviewPropsEqual } = await import("../client/overview");
const { membersPropsEqual } = await import("../client/members");
const { graphPropsEqual } = await import("../client/graph");
const { narratorPagePropsEqual } = await import("../client/narrator");

const colors = {} as Colors;
const art = undefined;
const swarm = { id: "s1", coordinator: "lead", members: [], posts: [], controls: [], canSend: true } as unknown as Swarm;
const model = { goal: null, tasks: [], threads: [], titles: new Map(), waiting: new Map(), closed: false } as unknown as BoardModel;

test("overviewPropsEqual skips re-render when only the links wrapper is recreated", () => {
  const mkLinks = (withFeedback: boolean) => ({
    onRef: () => {},
    onMember: () => {},
    onOpenConv: () => {},
    onFile: () => {},
    onFeedback: withFeedback ? () => {} : null,
  });
  const base = { colors, art, swarm, model, links: mkLinks(true) };
  expect(overviewPropsEqual(base, { ...base, links: mkLinks(true) })).toBe(true);
  expect(overviewPropsEqual(base, { ...base, links: mkLinks(false) })).toBe(false);
  expect(overviewPropsEqual(base, { ...base, swarm: { ...swarm } })).toBe(false);
  expect(overviewPropsEqual(base, { ...base, model: { ...model } })).toBe(false);
  expect(overviewPropsEqual(base, { ...base, colors: {} as Colors })).toBe(false);
});

test("membersPropsEqual skips re-render when only onPosts/onRef closures change", () => {
  const base = {
    colors,
    art,
    coordinator: "lead",
    members: swarm.members,
    posts: swarm.posts,
    navigation: undefined,
    hostId: "h1",
    onPosts: () => {},
    onRef: () => {},
    model,
  };
  expect(membersPropsEqual(base, { ...base, onPosts: () => {}, onRef: () => {} })).toBe(true);
  expect(membersPropsEqual(base, { ...base, members: [] })).toBe(false);
  expect(membersPropsEqual(base, { ...base, posts: [] })).toBe(false);
  expect(membersPropsEqual(base, { ...base, hostId: "h2" })).toBe(false);
  expect(membersPropsEqual(base, { ...base, model: { ...model } })).toBe(false);
});

test("graphPropsEqual skips re-render when only onFocus closure changes", () => {
  const base = {
    swarmId: "s1",
    colors,
    art,
    coordinator: "lead",
    members: swarm.members,
    posts: swarm.posts,
    model,
    onFocus: () => {},
  };
  expect(graphPropsEqual(base, { ...base, onFocus: () => {} })).toBe(true);
  expect(graphPropsEqual(base, { ...base, swarmId: "s2" })).toBe(false);
  expect(graphPropsEqual(base, { ...base, posts: [] })).toBe(false);
  expect(graphPropsEqual(base, { ...base, model: { ...model } })).toBe(false);
});

test("narratorPagePropsEqual skips re-render when only callbacks change", () => {
  const base = {
    colors,
    swarm,
    onAction: () => {},
    onFeedback: () => {},
    onFail: () => {},
  };
  expect(narratorPagePropsEqual(base, { ...base, onAction: () => {}, onFeedback: () => {}, onFail: () => {} })).toBe(true);
  expect(narratorPagePropsEqual(base, { ...base, onFeedback: undefined })).toBe(false);
  expect(narratorPagePropsEqual(base, { ...base, swarm: { ...swarm } })).toBe(false);
  expect(narratorPagePropsEqual(base, { ...base, colors: {} as Colors })).toBe(false);
});
