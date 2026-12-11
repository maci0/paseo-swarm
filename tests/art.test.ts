import { expect, mock, test } from "bun:test";

// client/art.tsx imports react-native components; provide minimal stubs so pure logic tests run under bun.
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

const { characterSheets, createSpriteClock, frameTransform, shouldAnimateSprite, stepInterpolation } = await import("../client/art");

test("characterSheets names only the classes the named members draw as", () => {
  expect(characterSheets(["lead"], "lead")).toEqual(["commander"]);
  expect(characterSheets(["lead", "v35b-verifier", "sr-synth-explore", "lead"], "lead").sort()).toEqual(["commander", "knight", "ranger"]);
  expect(characterSheets([], "lead")).toEqual([]);
});

test("keysLikely memoizes the pointer media query instead of reallocating it per call", async () => {
  let mediaCalls = 0;
  const g = globalThis as unknown as { matchMedia?: (q: string) => { matches: boolean } };
  const prev = g.matchMedia;
  g.matchMedia = (q: string) => {
    mediaCalls++;
    if (q !== "(pointer: fine)") throw new Error(`unexpected query ${q}`);
    return { matches: true };
  };
  try {
    const fresh = await import(`../client/keys?keys=${Date.now()}${Math.random()}`);
    expect(fresh.keysLikely()).toBe(true);
    expect(fresh.keysLikely()).toBe(true);
    expect(fresh.keysLikely()).toBe(true);
    expect(mediaCalls).toBe(1);
  } finally {
    g.matchMedia = prev;
  }
});

test("paseo-watch onlyRoot builds prune departed members' cached timelines", async () => {
  const { buildPaseoSwarmsFromAgents, createPaseoCache } = await import("../server/paseo-watch");
  const { PARENT_LABEL: PL } = await import("../server/paseo");
  const mkAgent = (id: string, parent?: string) => ({
    id, provider: "claude", model: null, title: id, status: "idle",
    labels: parent ? { [PL]: parent } : {}, archivedAt: null, attentionReason: null,
    lastError: undefined, updatedAt: "2026-12-10T09:59:00Z", workspace: "p",
  });
  const paseo = {
    agents: {
      ref: (id: string) => ({
        timeline: {
          refetch: async () => ({
            epoch: "e", hasOlder: false, startCursor: null,
            entries: [{ item: { type: "user_message", text: `hi ${id}` }, timestamp: "2026-12-10T09:00:00Z", seqStart: 1, seqEnd: 1 }],
          }),
        },
      }),
    },
  } as never;
  const cache = createPaseoCache();
  const full = [mkAgent("root1"), mkAgent("kid1", "root1")];
  await buildPaseoSwarmsFromAgents(paseo, cache, full as never, "root1", { now: Date.parse("2026-12-10T10:00:00Z") });
  expect(cache.timelines.has("kid1")).toBe(true);
  // Kid departs: a single-root watch must not retain its timeline (bounded growth).
  await buildPaseoSwarmsFromAgents(paseo, cache, [full[0]!] as never, "root1", { now: Date.parse("2026-12-10T10:00:00Z") });
  expect(cache.timelines.has("kid1")).toBe(false);
  expect(cache.timelines.has("root1")).toBe(true);
});

test("GuardedMap: a delete between claim and settle must not let the stale write win", async () => {
  const { GuardedMap } = await import("../server/paseo-watch");
  const m = new GuardedMap<string, string>();
  const stale = m.claim("k1");
  m.delete("k1"); // prune during a concurrent rebuild resets the stamp counter
  const fresh = m.claim("k1"); // reuses stamp 1; must not resurrect the stale claim as current
  expect(m.isCurrent("k1", stale)).toBe(false);
  expect(m.isCurrent("k1", fresh)).toBe(true);
  expect(m.setIfCurrent("k1", "fresh", fresh)).toBe(true);
  expect(m.setIfCurrent("k1", "stale", stale)).toBe(false);
  expect(m.get("k1")).toBe("fresh");
});

test("listAllAgents refuses an endless-cursor listing instead of paging forever", async () => {
  const { listAllAgents } = await import("../server/paseo-watch");
  let pages = 0;
  const paseo = {
    agents: {
      list: async () => {
        pages++;
        return { entries: [], pageInfo: { hasMore: true, nextCursor: `c${pages}` } };
      },
    },
  } as never;
  await expect(listAllAgents(paseo)).rejects.toThrow("exceeded 1000 pages");
  expect(pages).toBeLessThanOrEqual(1002);
});

test("shouldAnimateSprite requires unpinned multi-frame sprite, on screen, in view and motion allowed", () => {
  const base = { col: undefined, cols: 4, onScreen: true, inView: true, reducedMotion: false };
  expect(shouldAnimateSprite(base)).toBe(true);
  expect(shouldAnimateSprite({ ...base, col: 0 })).toBe(false);
  expect(shouldAnimateSprite({ ...base, cols: 1 })).toBe(false);
  expect(shouldAnimateSprite({ ...base, onScreen: false })).toBe(false);
  expect(shouldAnimateSprite({ ...base, inView: false })).toBe(false);
  expect(shouldAnimateSprite({ ...base, reducedMotion: true })).toBe(false);
});

test("frameTransform produces integer pixel translate3d offsets", () => {
  expect(frameTransform(0, 48, 0)).toBe("translate3d(0px, 0px, 0)");
  expect(frameTransform(2, 48, 96)).toBe("translate3d(-96px, -96px, 0)");
});

test("stepInterpolation builds strictly monotonic steps with phase wrap", () => {
  const { inputRange, outputRange } = stepInterpolation(4, 40, 1);
  expect(inputRange).toHaveLength(8);
  expect(outputRange).toEqual([-40, -40, -80, -80, -120, -120, 0, 0]);
  for (let i = 1; i < inputRange.length; i++) {
    expect(inputRange[i]! > inputRange[i - 1]!).toBe(true);
  }
  expect(inputRange[0]).toBe(0);
  expect(inputRange.at(-1)).toBe(4);
  expect(stepInterpolation(1, 40, 0)).toEqual({ inputRange: [0, 1], outputRange: [0, 0] });
});

test("createSpriteClock mutates only subscribed targets and stops its timer when empty", async () => {
  const clock = createSpriteClock(20);
  expect(clock.running()).toBe(false);
  expect(clock.size()).toBe(0);

  const a = { transform: "", willChange: "" };
  const b = { transform: "", willChange: "" };
  const stopA = clock.add({ style: a, cols: 4, w: 32, phase: 0, rowOffset: 0 });
  const stopB = clock.add({ style: b, cols: 4, w: 32, phase: 2, rowOffset: 48 });

  expect(clock.running()).toBe(true);
  expect(clock.size()).toBe(2);
  expect(a.willChange).toBe("transform");
  expect(a.transform).toBe("translate3d(0px, 0px, 0)");
  expect(b.transform).toBe("translate3d(-64px, -48px, 0)");

  const initialA = a.transform;
  // Poll instead of one fixed sleep: under load a throttle-delayed tick is a false failure.
  const deadline = Date.now() + 1000;
  while (a.transform === initialA && Date.now() < deadline) await Bun.sleep(5);
  expect(a.transform).not.toBe(initialA);

  stopA();
  expect(a.willChange).toBe("");
  expect(a.transform).toBe("translate3d(0px, 0px, 0)");
  expect(clock.running()).toBe(true);
  expect(clock.size()).toBe(1);

  stopB();
  expect(b.willChange).toBe("");
  expect(b.transform).toBe("translate3d(0px, -48px, 0)");
  expect(clock.running()).toBe(false);
  expect(clock.size()).toBe(0);
});
