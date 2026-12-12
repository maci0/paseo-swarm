import { createHash } from "node:crypto";
import { expect, test } from "bun:test";
import { captureErrors, captureTimerDelays } from "./scratch";

// The drawn-name cap GIF encodes: past the cap (171 names = a 2018px canvas)
// the export must stay bounded — a board naming thousands of one-off ghosts
// previously rendered a 65535px canvas per frame for nodes that mostly clipped
// off-canvas anyway. Pin header height and exact bytes at the capped layout,
// so lifting the cap or changing the drawn set fails here. A support name
// must not consume a cap slot. Ghosts arrive in ONE post's `to` list so the
// frame count is 1 instead of MAX_FRAMES (150); sampled multi-frame rendering
// stays pinned in tests/narrator.test.ts and tests/stash.test.ts.
// Hashed by value, never by array identity. The former WeakMap-by-identity
// cache was a memoized verdict: renderOnce hands out ONE shared Uint8Array
// per label, so if any caller mutated that array (a header poke, a partial
// slice write), every later sha() read the first digest back over changed
// bytes and the pinned-hash verdicts passed on bytes never hashed. Identity
// is not content: hash the bytes present at each call. The cost is one
// sha256 per verdict site — the encode it verifies dominates by orders of
// magnitude, and the 600-ghost canvas is hashed at most a handful of times.
const sha = (gif: Uint8Array): string => createHash("sha256").update(gif).digest("hex");
const PIN = "8d7d4c1a552d95fb5f462524bdbf109c71a54ed30f6373588455e234999d6d8f";
const mem = (name: string, support = false) => ({
  name, role: "", model: "m", state: "working" as const, last: "", agentId: null, support,
  alert: null, provider: "p", native: false, needsYou: false, activity: "", unread: null, channels: null,
});
const board = (opts: { ghosts: number; support?: boolean }) => ({
  id: "x", source: "paseo" as const, title: "demo", coordinator: "lead",
  members: opts.support ? [mem("lead"), mem("sup", true)] : [mem("lead")],
  posts: [{
    seq: 1, from: "lead",
    to: [...(opts.support ? ["sup"] : []), ...Array.from({ length: opts.ghosts }, (_, i) => "g" + i)],
    all: false, via: [], text: "x", time: "", brief: false, channel: "",
  }],
  controls: [], overview: null, plan: null, narratorPage: null, canSend: true, workspace: "",
});
const supportCoord = (ghosts: number) => ({
  ...board({ ghosts }),
  members: [mem("lead", true)],
});

// Perf (auto-fix): renderSwarmGif is pure (no Date/random input), so the same
// board always encodes the same bytes — yet this file rendered the 600-ghost
// and both support-coordinator boards twice each (11 full 2018px-canvas
// encodes for 8 distinct boards). Cache by board label: every assertion below
// still renders its board and checks the same hashes; only the duplicate
// encodes are paid once. Keys name the full varying input (ghost count,
// early-support member, support coordinator).
// Refinement (bench-verdict §4/§6, harness-only): a label cache can pass a
// repeated call on stale bytes when the passed board varies under a reused
// label — and convergence tests compare cached bytes to each other, so a
// stateful render passes on a single encode while its second render differs.
// Refuse a label reused for a different board by name (fingerprint the
// whole snapshot — every field, so a field renderSwarmGif reads today or
// tomorrow cannot alias: a fingerprint over from/to alone aliased boards
// whose [done] text, via edges, @all flag or title differed to the same
// cached bytes, so the second board's render was never done and its hash
// verdict decided another board's work, and a field-whitelist fingerprint
// does the same for any field it forgets to list), and never let a cached
// hit skip the pinned-hash verdicts below (every caller hashes the
// returned bytes).
// No baseline changes:
// PIN/SUPPORT_COORD_PIN stay.
const PINNED_BY_KEY = new Map<string, string>();
// The in-flight render promise, published BEFORE the first await: two
// concurrent same-key callers (bun runs this file's tests sequentially today,
// but `renderOnce` is async and a future Promise.all would race the old
// check-then-act cache read — both miss, both encode, the later writer wins).
// Publishing the promise synchronously closes that window: every concurrent
// caller shares ONE encode of the fingerprinted board. A rejected render
// evicts itself so no caller is pinned to a dead promise.
const gifCache = new Map<string, Promise<Uint8Array>>();
const renderOnce = async (key: string, swarm: ReturnType<typeof board>): Promise<Uint8Array> => {
  // Snapshot first, then fingerprint the snapshot and encode the snapshot:
  // the encode is async (await import), so encoding the caller's live
  // object would let a mutation between the fingerprint and the encode
  // decide the label's verdict on a board the fingerprint never saw.
  const snapshot: ReturnType<typeof board> = {
    ...swarm,
    members: swarm.members.map((m) => ({ ...m })),
    posts: swarm.posts.map((p) => ({ ...p, to: [...p.to], via: [...p.via] })),
  };
  // Refuse a reused label for a different board before reading the cache:
  // returning another board's bytes would decide this board's verdict on work
  // it never did. Fingerprint the whole snapshot (ghost lists included; a
  // post's text decides its [done] phase, via its edges, all its @all
  // stamp): a whitelist of the fields renderSwarmGif reads today aliases
  // any field it omits — member role/state, post brief/channel/seq/time,
  // swarm id/source/workspace/controls/overview — so the second board's
  // pinned-hash verdict passed on the first board's work the day one of
  // those fields starts deciding pixels. The snapshot is JSON-safe board
  // data by construction, and every caller passes the same board shape.
  const finger = JSON.stringify(snapshot);
  const priorFinger = PINNED_BY_KEY.get(key);
  if (priorFinger !== undefined && priorFinger !== finger) {
    throw new Error(`renderOnce(${key}): label reused for a different board — refusing (cached bytes decide nothing for this board)`);
  }
  if (priorFinger === undefined) PINNED_BY_KEY.set(key, finger);
  let pending = gifCache.get(key);
  if (!pending) {
    // Encode the fingerprint snapshot above, never a second snapshot of the
    // live swarm: re-reading `swarm` here let a getter-backed board answer
    // the fingerprinted board to the first snapshot and a different board
    // to this one, caching the second board's bytes under the first board's
    // fingerprint (a later call with the fingerprinted board then hit bytes
    // encoding a board it never named). It also let a caller mutating the
    // live swarm during the async import below encode a different board
    // under this label's fingerprint. One snapshot, fingerprinted and
    // encoded, carries every field renderSwarmGif reads and drops the
    // second identical copy this cache-miss path used to build per render
    // (members + every post's to/via arrays) — same board, same bytes, one
    // snapshot. The async import below cannot tear it: `snapshot` is
    // private to this call.
    pending = (async () => {
      const { renderSwarmGif } = await import("../server/gif");
      return renderSwarmGif(snapshot as never);
    })();
    gifCache.set(key, pending);
    // Evict a failed render (never a succeeded one another caller may hold).
    pending.catch(() => {
      if (gifCache.get(key) === pending) gifCache.delete(key);
    });
  }
  // A copy per caller: the cached original decides every caller's verdict,
  // so a caller mutating its returned bytes must not rewrite it.
  return pending.then((bytes) => bytes.slice());
};

// Bench-verdict lane (§4/§6, harness-only): a label cache hit must never
// decide a different board's verdict. The fingerprint formerly covered only
// coordinator/members/from/to, so the same label on a board differing only
// in a post's [done] text, via edges, @all flag or title returned the first
// board's cached bytes and the second board's pinned hash passed on work
// it never did. Pin: each such variant under a reused label refuses by
// name, and the identical board still hits the cache (same bytes).
// Refinement (bench-verdict §4/§6, harness-only): the cache handed every
// caller the ONE encoded Uint8Array, so a caller mutating returned bytes
// rewrote the bytes later hashes judged: the verdict decided the mutation,
// not the render. `renderOnce` now resolves a copy per caller; the cached
// original never escapes. Identity pins become byte pins; PINs unchanged.
test("renderOnce refuses a reused label for a board differing in text, via, all, title, support or a post render", async () => {
  const base = await renderOnce("fp-base", board({ ghosts: 3 }));
  const withPost = (patch: Record<string, unknown>) => {
    const b = board({ ghosts: 3 });
    Object.assign(b.posts[0]!, patch);
    return b;
  };
  for (const [label, variant] of [
    ["text", withPost({ text: "[done] stem" })],
    ["via", withPost({ via: ["g0"] })],
    ["all", withPost({ all: true })],
    ["title", { ...board({ ghosts: 3 }), title: "other demo" }],
    ["support-flag", { ...board({ ghosts: 3 }), members: [mem("lead"), mem("sup", true)] }],
    ["member-count", { ...board({ ghosts: 3 }), members: [mem("lead"), mem("extra")] }],
    // Whole-snapshot fingerprint (§6 planted fault): a field the encoder
    // does not read today still refuses — the whitelist form aliased every
    // field it omitted, so the second board's hash passed on the first
    // board's bytes.
    ["member-role", { ...board({ ghosts: 3 }), members: [mem("lead"), { ...mem("g0"), role: "worker" }] }],
    ["post-brief", withPost({ brief: true })],
    ["post-channel", withPost({ channel: "docs" })],
    ["post-seq", withPost({ seq: 99 })],
    ["swarm-id", { ...board({ ghosts: 3 }), id: "other" }],
  ] as const) {
    await expect(renderOnce("fp-base", variant as never), label).rejects.toThrow(/label reused for a different board/);
  }
  expect(sha(await renderOnce("fp-base", board({ ghosts: 3 })))).toBe(sha(base));
  // In-place mutation after a render: the cached bytes still decide the
  // board that was encoded, so the unmutated board still hits the cache —
  // and the mutated board, re-rendered under the same label, refuses by
  // name instead of hashing back the first board's bytes.
  const mutated = board({ ghosts: 3 });
  const before = await renderOnce("fp-mut", mutated);
  mutated.posts[0]!.to.push("g999");
  mutated.posts[0]!.text = "[done] stem";
  expect(sha(await renderOnce("fp-mut", board({ ghosts: 3 })))).toBe(sha(before));
  await expect(renderOnce("fp-mut", mutated), "mutated-board").rejects.toThrow(/label reused for a different board/);
  // sha() is a digest of the bytes present, never of a remembered verdict:
  // flipping a byte in a returned gif must change its digest.
  const probe = new Uint8Array(base);
  const digest = sha(probe);
  probe[20] = (probe[20] ?? 0) ^ 0xff;
  expect(sha(probe)).not.toBe(digest);
}, 30_000);

// Bench-verdict lane (§4/§6, harness-only): returned bytes are a per-caller
// copy, so mutating them decides nothing later. Pin: flip a byte in the
// first caller's gif; a later same-label call still hashes to the digest
// taken before the flip, and the two callers' arrays are distinct objects.
test("renderOnce caller mutation of returned bytes decides no later verdict", async () => {
  const first = await renderOnce("fp-copy", board({ ghosts: 3 }));
  const digest = sha(first);
  first[20] = (first[20] ?? 0) ^ 0xff;
  const second = await renderOnce("fp-copy", board({ ghosts: 3 }));
  expect(second).not.toBe(first);
  expect(sha(second)).toBe(digest);
}, 30_000);

// Bench-verdict lane (§4/§6, harness-only): the encode runs after an async
// import, so mutating the passed board in that window must not change the
// bytes cached under its fingerprint. Pin: mutate a fresh board's ghost
// list synchronously after the renderOnce call (before awaiting it); the
// resolved bytes are the board as fingerprinted (equal to a clean call's),
// and a later call with the unmutated board hits those bytes.
test("renderOnce encodes the board as fingerprinted, not a board mutated during the async import", async () => {
  const mutated = board({ ghosts: 3 });
  const pending = renderOnce("fp-window", mutated);
  mutated.posts[0]!.to = Array.from({ length: 600 }, (_, i) => "g" + i);
  mutated.members.push(mem("late"));
  const gif = await pending;
  const clean = await renderOnce("fp-window", board({ ghosts: 3 }));
  expect(sha(gif)).toBe(sha(clean));
  expect(sha(gif)).not.toBe(PIN);
}, 30_000);

// Concurrency fix pin (renderOnce, this file): the encode must use the
// fingerprint snapshot, not a second snapshot of the live swarm. A
// getter-backed board answering the 3-ghost board to the fingerprint reads
// (spread + map) and a different board to a later re-read encoded the
// later board under the 3-ghost fingerprint, and a clean 3-ghost call then
// hit those bytes. Pin: the torn board encodes exactly the fingerprinted
// board (byte-identical to a clean call's copy; a distinct per-caller copy,
// never the cached object itself — renderOnce returns a per-caller slice
// since the copy-lane above, so identity cannot hold and a caller's
// mutation cannot rewrite the bytes later verdicts hash).
test("renderOnce encodes the fingerprinted snapshot, not a second live re-read", async () => {
  let reads = 0;
  const torn = {
    ...board({ ghosts: 3 }),
    get posts() {
      reads++;
      const ghosts = reads >= 3 ? 600 : 3;
      return board({ ghosts }).posts;
    },
  } as ReturnType<typeof board>;
  const gif = await renderOnce("fp-tear", torn);
  const clean = await renderOnce("fp-tear", board({ ghosts: 3 }));
  // renderOnce returns a per-caller copy, so identity differs by design;
  // the encoded bytes are the pin.
  expect(gif).not.toBe(clean);
  expect(sha(gif)).toBe(sha(clean));
  // renderOnce resolves a copy per caller, so identity differs by design;
  // compare bytes (the sibling pin above compares sha() for the same reason).
  expect(gif).toEqual(clean);
  expect(sha(gif)).not.toBe(PIN);
  expect(reads).toBeLessThan(3);
}, 30_000);

// Concurrency fix pin (client/art.tsx subscribeReduceMotion): host
// registration that throws must not strand the half-made registration. The
// old code added the listener, then started the watch unguarded, so a throw
// from AccessibilityInfo.addEventListener left the listener in the set with
// no teardown — every later subscribe joined a watch that never started.
// Pin: the throw propagates and the next subscribe starts a fresh watch.
test("subscribeReduceMotion rolls back when host registration throws", async () => {
  const { mock } = await import("bun:test");
  const { createRequire } = await import("node:module");
  const { reactNativeStub: rnBase, pluginClientStub, pluginUiStub } = await import("./scratch");
  // Captured before mocking so finally hands the real modules back: a leaked
  // react mock poisons sibling files sharing this process (art.test reads
  // the real memo/JSX runtime).
  const realJsx = await import("react/jsx-runtime");
  // Spread the real react (createRequire on the CJS entry, as hermes) and
  // override only the hooks this harness drives. The former identity
  // `memo: (fn) => fn` poisoned every later first import in this process:
  // mock.module("react", () => realReact) in finally does NOT restore the
  // real memo for later imports (Bun keeps serving the registered mock's
  // memo to a fresh `await import("react")` — proven by probe: memo stayed
  // `(fn) => fn` after that write-back), so a later plain
  // `await import("../client/art")` in this file got a bare-function Sprite
  // (no `.type`) and the fractional-width test read `body` as undefined.
  // Real memo in the mock keeps later imports correct in any test order.
  const RealReact = createRequire(import.meta.url)("../node_modules/react/index.js") as Record<string, unknown>;
  const realReact = RealReact;
  let addThrows = true;
  let addCalls = 0;
  let removeCalls = 0;
  let capturedSubscribe: ((listener: () => void) => () => void) | undefined;
  mock.module("react", () => ({
    ...RealReact,
    createContext: () => ({ Provider: () => null }),
    useContext: () => true,
    useEffect: () => {},
    useLayoutEffect: () => {},
    useMemo: (create: () => unknown) => create(),
    useRef: (init: unknown) => ({ current: init }),
    useState: (init: unknown) => [typeof init === "function" ? (init as () => unknown)() : init, () => {}],
    useSyncExternalStore: (sub: (l: () => void) => () => void, get: () => boolean) => {
      capturedSubscribe = sub;
      return get();
    },
  }));
  mock.module("react-native", () => ({
    ...rnBase,
    AccessibilityInfo: {
      isReduceMotionEnabled: async () => false,
      addEventListener: () => {
        addCalls++;
        if (addThrows) throw new Error("host-add-boom");
        return { remove() { removeCalls++; } };
      },
    },
    Platform: { OS: "web", select: (o: Record<string, string>) => o.default },
  }));
  mock.module("@tanstack/react-query", () => ({
    useQuery: () => ({ data: undefined }),
    // useMutation: board/graph import it; a mock without it poisons later
    // screens imports in this process (named-export linkage fails).
    useMutation: () => ({ mutate: () => {}, isPending: false }),
    useQueryClient: () => ({ getQueryData: () => undefined, setQueryData: () => {} }),
  }));
  mock.module("@getpaseo/plugin/client", () => pluginClientStub);
  mock.module("@getpaseo/plugin/client/ui", () => pluginUiStub);
  mock.module("react/jsx-runtime", () => ({
    jsx: (type: unknown, props: unknown) => ({ type, props }),
    jsxs: (type: unknown, props: unknown) => ({ type, props }),
    Fragment: Symbol.for("conc.fragment"),
  }));
  try {
    const { Sprite } = await import(`../client/art?conc-reg=${Date.now()}${Math.random()}`);
    const body = ((Sprite as { type?: unknown }).type ?? Sprite) as (p: never) => { type: unknown; props: Record<string, unknown> };
    const el = body({
      sheet: { uri: "data:,", rows: 1, cols: 4, frameW: 32, frameH: 32 },
      row: 0, height: 26, phase: 0,
    } as never);
    // The animated branch is an element, not a call: invoke its body so
    // useReduceMotion's useSyncExternalStore capture runs.
    const inner = ((el.type as { type?: unknown })?.type ?? el.type) as (p: never) => unknown;
    inner(el.props as never);
    expect(capturedSubscribe).toBeDefined();
    expect(() => capturedSubscribe!(() => {})).toThrow("host-add-boom");
    addThrows = false;
    const unsub = capturedSubscribe!(() => {});
    expect(addCalls).toBe(2);
    unsub();
    expect(removeCalls).toBe(1);
  } finally {
    mock.module("react", () => realReact);
    mock.module("react/jsx-runtime", () => realJsx);
    mock.module("react-native", () => rnBase);
    mock.module("@getpaseo/plugin/client", () => pluginClientStub);
    mock.module("@getpaseo/plugin/client/ui", () => pluginUiStub);
  }
}, 30_000);

// Bench-verdict pin (client/art.tsx createSpriteClock): a style setter
// throwing on every tick froze its sprite at the last painted frame with
// no stderr, so the ticks read as delivered work for a sprite that never
// moved. The catch now names the freeze once per clock (decides nothing
// for that sprite); isolation (later sprites still paint) and the frame
// advance (next successful paint lands on the scalar frame) are unchanged,
// so dropping the notice fails here while paints stay identical.
test("createSpriteClock names a throwing style setter once and still paints its neighbours", async () => {
  const { createRequire } = await import("node:module");
  const { reactNativeStub: rnBase, pluginClientStub, pluginUiStub } = await import("./scratch");
  const { mock } = await import("bun:test");
  const realJsx = await import("react/jsx-runtime");
  const RealReact = createRequire(import.meta.url)("../node_modules/react/index.js") as Record<string, unknown>;
  mock.module("react", () => ({
    ...RealReact,
    createContext: () => ({ Provider: () => null }),
    useContext: () => true,
    useEffect: () => {},
    useLayoutEffect: () => {},
    useMemo: (create: () => unknown) => create(),
    useRef: (init: unknown) => ({ current: init }),
    useState: (init: unknown) => [typeof init === "function" ? (init as () => unknown)() : init, () => {}],
    useSyncExternalStore: (_sub: unknown, get: () => unknown) => (get as () => unknown)(),
  }));
  mock.module("react-native", () => rnBase);
  mock.module("@getpaseo/plugin/client", () => pluginClientStub);
  mock.module("@getpaseo/plugin/client/ui", () => pluginUiStub);
  const realSI = globalThis.setInterval;
  const realCI = globalThis.clearInterval;
  const realError = console.error;
  const errs: string[] = [];
  const tickBox: { step: (() => void) | null } = { step: null };
  (globalThis as unknown as { setInterval: unknown }).setInterval = (fn: () => void) => { tickBox.step = fn; return 4242; };
  (globalThis as unknown as { clearInterval: unknown }).clearInterval = () => {};
  console.error = (...a: unknown[]) => { errs.push(a.map(String).join(" ")); };
  try {
    const { createSpriteClock } = await import(`../client/art?paint-throw=${Date.now()}${Math.random()}`);
    const clock = createSpriteClock(10);
    let armed = false;
    let stored = "";
    const badStyle = {
      willChange: "",
      get transform() { return stored; },
      set transform(v: string) { if (armed) throw new Error("setter-boom"); stored = v; },
    };
    const goodStyle = { transform: "", willChange: "" };
    const stopBad = clock.add({ style: badStyle, cols: 4, w: 10, phase: 0, rowOffset: 0 });
    const stopGood = clock.add({ style: goodStyle, cols: 4, w: 10, phase: 0, rowOffset: 0 });
    armed = true;
    tickBox.step?.();
    tickBox.step?.();
    armed = false;
    // Later-added neighbour still painted both ticks (isolation unchanged).
    expect(goodStyle.transform).toBe("translate3d(-20px, 0px, 0)");
    // Frozen sprite holds its initial frame; the notice fired exactly once
    // across both throwing ticks.
    expect(badStyle.transform).toBe("translate3d(0px, 0px, 0)");
    expect(errs.filter((m) => m.includes("sprite paint refused") && m.includes("decides nothing"))).toHaveLength(1);
    // Next successful paint lands on the scalar frame for the tick count
    // reached (frame already advanced past the two refused paints).
    tickBox.step?.();
    expect(badStyle.transform).toBe("translate3d(-30px, 0px, 0)");
    expect(errs.filter((m) => m.includes("sprite paint refused"))).toHaveLength(1);
    stopBad();
    stopGood();
  } finally {
    console.error = realError;
    globalThis.setInterval = realSI;
    globalThis.clearInterval = realCI;
    mock.module("react", () => RealReact);
    mock.module("react/jsx-runtime", () => realJsx);
    mock.module("react-native", () => rnBase);
    mock.module("@getpaseo/plugin/client", () => pluginClientStub);
    mock.module("@getpaseo/plugin/client/ui", () => pluginUiStub);
  }
}, 30_000);

test("renderSwarmGif caps drawn names: a ghost-heavy board exports at the bounded height", async () => {
  // 600 ghosts = 601 distinct names: uncapped rows=120 (6766px), capped the
  // height is TOP + ROW_GAP*35 + NODE_H at 171 drawn names.
  const gif = await renderOnce("n600", board({ ghosts: 600 }));
  expect(gif[8]! | (gif[9]! << 8)).toBe(2018); // TOP + ROW_GAP*35 + NODE_H at 171 drawn names
  expect(gif.length).toBeLessThan(20_000_000);
  // Height alone passes a cap-count change whole rows taller that still
  // clips to 2018 (or a different drawn set at the same height): pin the
  // exact bytes so any drawn-set or layout drift past the cap fails here
  // rather than passing bounded. The byte pin also covers past-cap
  // invariance (any cap change — lower, so fewer ghosts draw, or higher,
  // so more draw — changes these bytes; the at-cap board, lead + 170
  // ghosts = 171 names, renders byte-identical output), so that board is
  // not re-rendered only to compare equal: it cost a second full-canvas
  // encode per run for an assertion the hash already decides.
  expect(sha(gif)).toBe(PIN);
}, 30_000);

test("renderSwarmGif cap counts drawn names past an early support name", async () => {
  const gif = await renderOnce("s200", board({ ghosts: 200, support: true }));
  expect(gif[8]! | (gif[9]! << 8)).toBe(2018);
  expect(sha(gif)).toBe(PIN);
});

// SIMD-review lane equivalence (auto-fix, test-only): the lazy cap scan in
// renderSwarmGif (server/gif.ts: first 171 non-support names in appearance
// order, coordinator first) claims every past-cap board converges to the
// at-cap bytes. The PINs above pin two past-cap counts (600, and 200 with an
// early support name) to the capped layout, but never state the convergence
// itself: a cap-count drift that still lands on 2018px and the same drawn
// prefix for those two boards would pass, while a second past-cap count
// rendering different bytes is the fault the cap exists to prevent. Pin
// byte equality across past-cap counts and against the at-cap board
// (lead + 170 ghosts = 171 drawn names), so any cap drift fails as a
// convergence break, not only as hash drift.
test("renderSwarmGif past-cap boards converge byte for byte to the at-cap export", async () => {
  const atCap = await renderOnce("n170", board({ ghosts: 170 }));
  expect(sha(atCap)).toBe(PIN);
  for (const ghosts of [171, 200, 600]) {
    const gif = await renderOnce(`n${ghosts}`, board({ ghosts }));
    expect(gif[8]! | (gif[9]! << 8), `ghosts=${ghosts}`).toBe(2018);
    expect(sha(gif), `ghosts=${ghosts}`).toBe(sha(atCap));
  }
}, 30_000);

// SIMD-review lane equivalence (auto-fix, test-only): the cap scan seeds
// `seen` with the coordinator and pushes it only when it is not support, so
// a support coordinator consumes no drawn slot and the cap fills with the
// first 171 ghosts. No board above has a support coordinator: a lane that
// pushed the coordinator unconditionally (or seeded `seen` without it, so a
// later post re-adds it past the cap) still passes both PINs while drawing
// the coordinator node and one fewer ghost. Pin the support-coordinator
// convergence: past-cap counts render the 171-ghost bytes at 2018px, and
// the 170-ghost board (170 drawn names, one row short of the cap) differs.
test("renderSwarmGif cap excludes a support coordinator from the drawn set", async () => {
  const capped = await renderOnce("sc171", supportCoord(171));
  expect(capped[8]! | (capped[9]! << 8)).toBe(2018);
  expect(sha(await renderOnce("sc600", supportCoord(600)))).toBe(sha(capped));
  expect(sha(await renderOnce("sc170", supportCoord(170)))).not.toBe(sha(capped));
}, 30_000);

// Bench-verdict lane (auto-fix, harness-only): the support-coordinator
// convergence above compares capped bytes to each other, which passes a
// layout where the support coordinator consumes a drawn slot and the cap
// fills at 170 ghosts + lead (171 drawn incl. lead) — past-cap boards still
// converge to one another, and the 170-ghost board still differs. Pin the
// capped bytes themselves (height + length + hash): any slot-consumption
// drift changes the drawn set and these bytes, so the verdict fails here
// instead of passing on self-agreement. Hash recorded on the current
// build; a deliberate cap/layout change re-records it with its figure.
test("framePayload torn refs/actions truncate at the torn slot instead of throwing", async () => {
  const { framePayload } = await import("../shared/narrator");
  const swarmWith = (workstreams: unknown, attention: unknown = []) =>
    ({
      id: "x", source: "paseo", title: "t", coordinator: "lead", members: [], posts: [], controls: [],
      plan: null, narratorPage: null, canSend: true, workspace: "",
      overview: { asOfSeq: 1, updatedAt: "", headline: "h", phase: null, attention, workstreams, milestones: [], risks: [], feedbackAck: null },
    }) as never;
  const ws = (refs: unknown) => [{ id: "w1", refs, title: "t", owners: [], state: "s", note: "n" }];
  expect(framePayload(swarmWith(ws([undefined, { seq: 5 }])))?.view.workstreams[0]!.refs).toEqual([]);
  expect(framePayload(swarmWith(ws([{ seq: 5 }, undefined, { member: "lead" }])))?.view.workstreams[0]!.refs).toEqual([{ seq: 5 }]);
  const tornRefs: unknown[] = [{ member: "lead" }];
  Object.defineProperty(tornRefs, "length", { value: 2 });
  expect(framePayload(swarmWith(ws(tornRefs)))?.view.workstreams[0]!.refs).toEqual([{ member: "lead" }]);
  const attn = [{ id: "a1", kind: "fyi", severity: "low", title: "t", why: "w", refs: [], actions: [{ type: "url", target: "https://e/1", label: "e" }, undefined] }];
  expect(framePayload(swarmWith([], attn))?.view.attention[0]!.actions).toEqual([{ type: "url", target: "https://e/1", label: "e" }]);
  // Owners take the same torn-slot rule as refs/actions (shared/narrator.ts
  // buildWorkstreams): an undefined element or a length-only tail ends the
  // copy there, so no undefined (JSON null) owner reaches the page payload.
  const wsOwners = (owners: unknown) => [{ id: "w1", refs: [], title: "t", owners, state: "s", note: "n" }];
  expect(framePayload(swarmWith(wsOwners(["a", undefined, "c"])))?.view.workstreams[0]!.owners).toEqual(["a"]);
  const tornOwners: unknown[] = ["a", "b"];
  Object.defineProperty(tornOwners, "length", { value: 3 });
  expect(framePayload(swarmWith(wsOwners(tornOwners)))?.view.workstreams[0]!.owners).toEqual(["a", "b"]);
  const sparseOwners: unknown[] = new Array(3);
  sparseOwners[0] = "a";
  sparseOwners[2] = "c";
  expect(framePayload(swarmWith(wsOwners(sparseOwners)))?.view.workstreams[0]!.owners).toEqual(["a"]);
  expect(framePayload(swarmWith(wsOwners(["a", "b"])))?.view.workstreams[0]!.owners).toEqual(["a", "b"]);
});

const SUPPORT_COORD_PIN = "a61524ca9d0007c043fd85dda43842c6f61883bd4adaa193a00e21a8b74e8e67";
test("renderSwarmGif support-coordinator cap pins drawn-set bytes, not only convergence", async () => {
  for (const ghosts of [171, 600]) {
    const gif = await renderOnce(`sc${ghosts}`, supportCoord(ghosts));
    expect(gif[8]! | (gif[9]! << 8), `ghosts=${ghosts}`).toBe(2018);
    expect(gif.length, `ghosts=${ghosts}`).toBe(19_594);
    expect(sha(gif), `ghosts=${ghosts}`).toBe(SUPPORT_COORD_PIN);
  }
}, 30_000);

// Concurrency fix pin (captureErrors, tests/scratch.ts): the shared
// console.error interceptor must survive out-of-order and repeated restores.
// The old blind write-back killed a still-active inner capture when the
// outer restored first, and a stale second restore overwrote a newer
// capture: a late restore decides the verdict on a dead capture. Pin:
// inner keeps the line after the outer restore, the last restore puts the
// true original back, and a stale restore never clobbers a newer capture.
test("captureErrors survives out-of-order and repeated restores without clobbering", () => {
  const realError = console.error;
  const outer = captureErrors();
  const inner = captureErrors();
  try {
    console.error("both-1");
    outer.restore();
    console.error("inner-only");
    inner.restore();
    expect(console.error).toBe(realError);
    expect(inner.errors).toEqual(["both-1", "inner-only"]);
    expect(outer.errors).toEqual(["both-1"]);
    outer.restore();
    const fresh = captureErrors();
    try {
      outer.restore();
      console.error("fresh-1");
      expect(fresh.errors).toEqual(["fresh-1"]);
    } finally {
      fresh.restore();
    }
    expect(console.error).toBe(realError);
  } finally {
    outer.restore();
    inner.restore();
    if (console.error !== realError) console.error = realError;
  }
});

// SIMD-review lane equivalence (auto-fix, test-only): framePayload's rank
// lane (shared/narrator.ts buildAttention) must reproduce the lexicographic
// (kind, then severity) reference on every kind\u00d7severity cell, unknown
// severity ranking last within its kind and unknown kind after every known
// kind. The single-number form `kindRank*3 + severityRank` with a 99
// fallback let an unknown severity spill past the kind multiplier
// (decision/unknown = 99 sorted behind quota/high = 12); pin every cell
// against the tuple-sort reference so a fallback or multiplier drift fails.
test("framePayload attention rank matches the lexicographic (kind, severity) reference on every cell", async () => {
  const { framePayload } = await import("../shared/narrator");
  const KIND_RANK: Readonly<Record<string, number>> = Object.assign(Object.create(null), {
    decision: 0, failure: 1, review: 2, stuck: 3, quota: 4, error: 5, fyi: 6,
  });
  const SEVERITY_RANK: Readonly<Record<string, number>> = Object.assign(Object.create(null), { high: 0, med: 1, low: 2 });
  const kinds = ["decision", "failure", "review", "stuck", "quota", "error", "fyi", "bogus"];
  const severities = ["high", "med", "low", "urgent"];
  const attention: { id: string; kind: string; severity: string; title: string; why: string; refs: never[]; actions: never[] }[] = [];
  let cell = 0;
  for (const kind of kinds) {
    for (const severity of severities) {
      attention.push({ id: `c${cell}`, kind, severity, title: "t", why: "w", refs: [], actions: [] });
      cell++;
    }
  }
  expect(cell).toBe(32);
  const swarm = {
    id: "x", source: "paseo", title: "t", coordinator: "lead", members: [], posts: [], controls: [],
    plan: null, narratorPage: null, canSend: true, workspace: "",
    overview: { asOfSeq: 1, updatedAt: "", headline: "h", phase: null, attention, workstreams: [], milestones: [], risks: [], feedbackAck: null },
  } as never;
  const reference = attention
    .map((a, i) => ({ id: a.id, kr: KIND_RANK[a.kind] ?? 99, sr: SEVERITY_RANK[a.severity] ?? 99, i }))
    .sort((x, y) => x.kr - y.kr || x.sr - y.sr || x.i - y.i)
    .map((x) => x.id);
  expect(reference.length).toBe(32);
  expect(framePayload(swarm)?.view.attention.map((a) => a.id)).toEqual(reference);
  // The cell sweep above appends severities in rank order, so an unknown
  // severity clamped to low's rank (2) ties with low and still lands last
  // by index — it passed while ranking an unknown-severity item fed FIRST
  // above a same-kind low item (clamp tie broken by input order, not by
  // severity). Feed unknown-first per kind and pin strict-last placement.
  const reversed = [
    { id: "unk", kind: "decision", severity: "urgent", title: "t", why: "w", refs: [], actions: [] },
    { id: "low", kind: "decision", severity: "low", title: "t", why: "w", refs: [], actions: [] },
    { id: "unkKind", kind: "bogus", severity: "high", title: "t", why: "w", refs: [], actions: [] },
    { id: "fyiLow", kind: "fyi", severity: "low", title: "t", why: "w", refs: [], actions: [] },
  ] as never[];
  const reversedSwarm = {
    id: "x", source: "paseo", title: "t", coordinator: "lead", members: [], posts: [], controls: [],
    plan: null, narratorPage: null, canSend: true, workspace: "",
    overview: { asOfSeq: 1, updatedAt: "", headline: "h", phase: null, attention: reversed, workstreams: [], milestones: [], risks: [], feedbackAck: null },
  } as never;
  expect(framePayload(reversedSwarm)?.view.attention.map((a) => a.id)).toEqual(["low", "unk", "fyiLow", "unkKind"]);
});

// SIMD-review lane equivalence (auto-fix, test-only): narrator countOf's
// `v + 0` folds -0 to +0 on every count it hands the page, and the JSON
// boundary erases the sign (JSON.stringify(-0) === "0"), so only an
// Object.is lane sees a dropped fold. The existing counts pin covers
// 1e21/2^53/MAX_SAFE_INTEGER through framePayload (tests/narrator.test.ts)
// but never -0: a countOf that returned v verbatim would pass every
// JSON/value compare while minting -0 the page (and scriptJson) can
// distinguish only by bits. Pin as_of_seq and phase mirror counts against
// the scalar exact-count reference (safe non-negative int, sign folded),
// every lane bit-compared.
test("framePayload counts fold -0 to +0 bit for bit against the exact-count reference", async () => {
  const { framePayload, seriesHead, boardHead } = await import("../shared/narrator");
  const refCount = (v: unknown): number =>
    typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v + 0 : 0;
  const lanes: unknown[] = [-0, 0, 1, 5, -1, 1.5, 2.9, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 2 ** 53, 2 ** 53 + 2, 1e21, Number.MAX_SAFE_INTEGER, "3", null, undefined, 3n];
  for (const v of lanes) {
    const swarm = {
      id: "x", source: "paseo", title: "t", coordinator: "lead", members: [], posts: [], controls: [],
      plan: null, narratorPage: null, canSend: true, workspace: "",
      overview: { asOfSeq: v, updatedAt: "", headline: "h", phase: { label: "P", index: v, total: v }, attention: [], workstreams: [], milestones: [], risks: [], feedbackAck: null },
    } as never;
    const view = framePayload(swarm)?.view;
    const want = refCount(v);
    expect(Object.is(view?.as_of_seq, want), `as_of_seq(${String(v)})`).toBe(true);
    expect(Object.is(view?.phase?.index, want), `phase.index(${String(v)})`).toBe(true);
    expect(Object.is(view?.phase?.total, want), `phase.total(${String(v)})`).toBe(true);
  }
  // Head lanes ride the same exact-count contract: seriesHead's inlined
  // validSeq verdict must equal the validSeq reference scan on every lane
  // mix (order shuffled, torn/non-number seqs included), or a head taken
  // from a rounded 2^53+ double would hand the page a position no post owns.
  const validSeq = (v: unknown): number | null =>
    typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : null;
  const refHead = (xs: readonly { seq: number }[]): number =>
    xs.reduce((h, x) => Math.max(h, validSeq(x.seq) ?? 0), 0);
  const seqLanes: unknown[] = [-0, 0, 1, -1, 2, 2.5, 99, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53, Number.MAX_SAFE_INTEGER, "5", null, 5n];
  const mixes: unknown[][] = [seqLanes, [...seqLanes].reverse(), seqLanes.filter((_, i) => i % 2 === 0), seqLanes.filter((_, i) => i % 2 === 1)];
  for (const mix of mixes) {
    const xs = mix.map((seq) => ({ seq })) as { seq: number }[];
    expect(seriesHead(xs), `seriesHead(${mix.map(String).join(",")})`).toBe(refHead(xs));
  }
  expect(boardHead({ posts: [{ seq: 99 }, { seq: 2 }], controls: [{ seq: 7 }] })).toBe(refHead([{ seq: 99 }, { seq: 2 }, { seq: 7 }]));
  expect(boardHead({ posts: [], controls: [] })).toBe(0);
});

// SIMD-review lane equivalence (auto-fix, test-only): Sprite's fractional
// width lane (client/art.tsx) states it rounds fw*h/fh half-up on the exact
// binary value via a BigInt mantissa decomposition, so neither multiplication
// order can overflow or lose the half (0.1*43/0.2 is 21.499... in doubles but
// exactly 21.5, rounding to 22; the cap is applied after rounding, so 4096.4
// stays in-cap at 4096 while 4096.5 rounds past it to 0). The integer lane is
// pinned against a BigInt reference in tests/narrator.test.ts and one ordinary
// fractional case (2.5x1.5 h10 -> 17) in tests/seen.test.ts, but no fractional
// lane that carries a half, an overflowing product, or the cap boundary is
// pinned: a float-product drift (Math.round(fw*h/fh), 21 for the half case and
// Infinity for the 1e308 case) or a cap-before-round drift would pass every
// existing width pin while mis-sizing those sprites by a pixel or collapsing
// a fitting width to 0. Pin every lane bit-for-bit (Object.is) against an
// independent exact-rational reference rebuilt here from the decomposition.
test("Sprite fractional width lane matches the exact half-up reference bit for bit", async () => {
  const { mock } = await import("bun:test");
  const { pluginClientStub, pluginUiStub, reactNativeStub } = await import("./scratch");
  mock.module("@getpaseo/plugin/client/ui", () => pluginUiStub);
  mock.module("react-native", () => reactNativeStub);
  mock.module("@getpaseo/plugin/client", () => pluginClientStub);
  const { Sprite } = await import("../client/art");
  // memo binds differently per mock state: under the react stub above
  // (memo identity) Sprite is the bare body; under real react it is a memo
  // object whose .type is the body (the art.test spriteBody shape). Read
  // whichever this process bound, never only .type.
  const spriteType = (Sprite as unknown as { type?: unknown }).type;
  const body = (typeof spriteType === "function" ? spriteType : Sprite) as unknown as (q: unknown) => { props: Record<string, unknown> };
  const widthOf = (frameW: number, frameH: number, height: number) =>
    (body({ sheet: { uri: "data:,", rows: 1, cols: 1, frameW, frameH }, row: 0, col: 0, height, phase: 0 }).props.style as { width: number }).width;
  // The exact-value reference the lane states: decompose each finite double
  // into mantissa * 2^exp by repeated doubling (exact for dyadic rationals),
  // divide in BigInt, round half-up once, cap after rounding at 4096.
  const refWidth = (frameW: number, frameH: number, height: number): number => {
    const fw = Number.isFinite(frameW) && frameW > 0 ? frameW : 0;
    const fh = Number.isFinite(frameH) && frameH > 0 ? frameH : 0;
    const h = Number.isFinite(height) && height > 0 && height <= 4096 ? height : 0;
    if (!(fw > 0 && fh > 0 && h > 0)) return 0;
    const parts = (x: number): [bigint, number] => {
      let e = 0;
      let v = x;
      while (!Number.isInteger(v)) {
        v *= 2;
        e--;
      }
      return [BigInt(v), e];
    };
    const [a, ae] = parts(fw);
    const [b, be] = parts(fh);
    const [c, ce] = parts(h);
    let n = a * c;
    let d = b;
    const e = ae + ce - be;
    if (e >= 0) n <<= BigInt(e);
    else d <<= BigInt(-e);
    let q = n / d;
    if ((n % d) * 2n >= d) q += 1n;
    return q <= 4096n ? Number(q) : 0;
  };
  const cases: [number, number, number][] = [
    [0.1, 0.2, 43],
    [27, 12, 26],
    [1, 2, 1],
    [3, 2, 1],
    [10, 3, 1],
    [0.5, 0.5, 1],
    [2.5, 1.5, 10],
    [4096.4, 1, 1],
    [4096.5, 1, 1],
    [4097, 1, 1],
    [16, 16, 4096],
    [1e308, 1e308, 32],
    [1e-320, 1e-320, 32],
    [5e-324, 5e-324, 32],
    [1e308, 1, 32],
    [1, 1e-320, 32],
    [-1, 16, 32],
    [16, 0, 32],
    [16, 16, 0],
    [16, 16, -5],
    [16, 16, Number.NaN],
    [Number.NaN, 16, 32],
    [16, Number.POSITIVE_INFINITY, 32],
  ];
  let checked = 0;
  for (const [fw, fh, h] of cases) {
    const want = refWidth(fw, fh, h);
    const got = widthOf(fw, fh, h);
    expect(Object.is(got, want), `width fw=${fw} fh=${fh} h=${h}`).toBe(true);
    checked++;
  }
  expect(checked).toBe(cases.length);
  // Sentinels pin the reference verdicts themselves, so a reference drift
  // cannot manufacture agreement: the exact half rounds up (the float
  // product gives 21), the cap rounds before it applies (4096.4 stays,
  // 4096.5 collapses), and the overflowing product still fits (32).
  expect(refWidth(0.1, 0.2, 43)).toBe(22);
  expect(widthOf(0.1, 0.2, 43)).toBe(22);
  expect(widthOf(4096.4, 1, 1)).toBe(4096);
  expect(widthOf(4096.5, 1, 1)).toBe(0);
  expect(widthOf(1e308, 1e308, 32)).toBe(32);
});

// Bench-verdict lane (§6, planted fault): buildAttention truncates at the
// first hole like its sibling builders (`if (!a) break`). Plant the fault
// shapes: a sparse hole mid-list must end the list there (a `continue`
// form would emit the post-hole item; a guard-less form throws on the
// hole), and a length-only tail must end at the last real item.
test("framePayload truncates a sparse or torn attention list at the hole instead of throwing", async () => {
  const { framePayload } = await import("../shared/narrator");
  const item = (id: string) => ({ id, kind: "decision", severity: "low", title: "t", why: "w", refs: [], actions: [] });
  const swarmWith = (attention: unknown) =>
    ({
      id: "x", source: "paseo", title: "t", coordinator: "lead", members: [], posts: [], controls: [],
      plan: null, narratorPage: null, canSend: true, workspace: "",
      overview: { asOfSeq: 1, updatedAt: "", headline: "h", phase: null, attention, workstreams: [], milestones: [], risks: [], feedbackAck: null },
    }) as never;
  const sparse: unknown[] = [];
  sparse[0] = item("a");
  sparse[2] = item("b");
  expect(framePayload(swarmWith(sparse))?.view.attention.map((a) => a.id)).toEqual(["a"]);
  const torn: unknown[] = [item("a"), item("b")];
  Object.defineProperty(torn, "length", { value: 3 });
  expect(framePayload(swarmWith(torn))?.view.attention.map((a) => a.id)).toEqual(["a", "b"]);
});

// Concurrency fix pin (framePayload torn kind, shared/narrator.ts): an
// attention item read for ranking must be the item emitted. A getter-backed
// kind answering "decision" on the rank read and "fyi" on the emit read
// previously sorted by decision rank but printed fyi — the torn pair let a
// low item sit above the error item it must rank below. One read per field,
// captured in the rank pass, pins the emitted kind/severity to the ranked
// ones; the error filler (rank between the two) exposes any tear.
test("framePayload emits the kind it ranked attention by (no torn rank/emit read)", async () => {
  const { framePayload } = await import("../shared/narrator");
  let kindReads = 0;
  const torn: Record<string, unknown> = {
    id: "a1", severity: "low", title: "t", why: "w", refs: [], actions: [],
  };
  Object.defineProperty(torn, "kind", {
    get() { kindReads++; return kindReads === 1 ? "decision" : "fyi"; },
  });
  const filler = { id: "a0", kind: "error", severity: "high", title: "t0", why: "w0", refs: [], actions: [] };
  const swarm = {
    id: "x", source: "paseo", title: "t", coordinator: "lead", members: [], posts: [], controls: [],
    plan: null, narratorPage: null, canSend: true, workspace: "",
    overview: { asOfSeq: 1, updatedAt: "", headline: "h", phase: null, attention: [torn, filler], workstreams: [], milestones: [], risks: [], feedbackAck: null },
  } as never;
  const view = framePayload(swarm)?.view;
  expect(view?.attention.map((a) => a.id)).toEqual(["a1", "a0"]);
  expect(view?.attention[0]?.kind).toBe("decision");
  expect(kindReads).toBe(1);
});

// Concurrency fix pins (auto-fix): torn/sparse series and boards must not
// throw or decide on a second read.
// - seriesHead (shared/narrator.ts): a sparse hole in the posts scan used to
//   throw on x.seq, failing the whole payload build; the hole is skipped.
// - channels (server/channels.ts): sparse lines holes threw in all three
//   entry points, a hand-built subscribe with undefined members/prev/next
//   threw in the sweep, and a texts getter answering the mention to
//   channelScan then "plain" to liveChansAt lost a live mention (two reads
//   of one text deciding two halves). One read per text, holes skipped,
//   missing members/prev/next read as empty/default.
// - renderOnce (this file): concurrent same-key callers share the single
//   in-flight encode (equal bytes per caller; each caller gets its own
//   copy, never the cached object).
// - captureErrors fan-out (tests/scratch.ts): one capture's throwing extra
//   must not starve the later captures' extras.
test("concurrency: torn series, sparse boards, single-read texts, shared render, isolated capture fan-out", async () => {
  const { seriesHead } = await import("../shared/narrator");
  const sparsePosts: unknown[] = [{ seq: 5 }, undefined, { seq: 99 }];
  expect(seriesHead(sparsePosts as never)).toBe(99);
  // Length captured once: a Proxy whose length shrinks mid-scan (torn board)
  // must not end the scan before the tail — the head was under-reported (2),
  // refusing real navigations past it.
  const tornLen = <T,>(arr: T[], shrinkAfter: number, shrinkTo: number) => {
    let reads = 0;
    return new Proxy(arr, {
      get(t, p, r) {
        if (p === "length") { reads++; return reads <= shrinkAfter ? t.length : shrinkTo; }
        return Reflect.get(t, p, r);
      },
    });
  };
  expect(seriesHead(tornLen([{ seq: 1 }, { seq: 2 }, { seq: 99 }], 2, 1) as never)).toBe(99);

  const { channelBoard, channelRecipients, memberChannels } = await import("../server/channels");
  const roster = [{ name: "w", role: "coordinator", stored: null }];
  const sparse: unknown[] = [];
  sparse[0] = { seq: 1, control: { op: "create", channel: "docs", members: [], prev: {}, next: {} } };
  sparse[2] = { seq: 3, control: null };
  const texts = ["", "@#docs hi", ""];
  expect(channelRecipients(sparse as never, texts, roster as never)).toEqual([null, ["w"], null]);
  expect(memberChannels(sparse as never, roster as never)).not.toBeNull();
  expect(channelBoard(sparse as never, texts, roster as never).sets).not.toBeNull();
  const fake: unknown[] = [
    { seq: 1, control: { op: "create", channel: "docs", members: [], prev: {}, next: {} } },
    { seq: 2, control: { op: "subscribe", channel: "docs", members: undefined, prev: undefined, next: undefined } },
    { seq: 3, control: null },
  ];
  expect(channelRecipients(fake as never, ["", "", "@#docs hi"], roster as never)).toEqual([null, null, ["w"]]);
  const tornTexts: string[] = ["", ""];
  let textReads = 0;
  Object.defineProperty(tornTexts, "1", {
    configurable: true,
    get() { textReads++; return textReads === 1 ? "@#docs hi" : "plain"; },
  });
  const liveLines = [
    { seq: 0, control: { op: "create", channel: "docs", members: [], prev: {}, next: {} } },
    { seq: 1, control: null },
  ];
  expect(channelRecipients(liveLines as never, tornTexts, roster as never)).toEqual([null, ["w"]]);
  expect(textReads).toBe(1);
  // sees(): length captured once — a torn shrink mid-scan hid a later channel
  // entry, deciding a member blind to a post it should see.
  const { sees } = await import("../server/channels");
  expect(sees(tornLen(["x", "docs"], 1, 1) as never, "docs")).toBe(true);
  // swarmRowPropsEqual: provider lengths captured once — the element loop
  // re-read prev length after the guard, so a torn shrink reported equal
  // over a changed provider and kept the stale row. screens imports
  // react-query/react-native: mock like the subscribe test above, restore after.
  const { mock } = await import("bun:test");
  const { reactNativeStub: rnStub, pluginClientStub: pcStub, pluginUiStub: puStub } = await import("./scratch");
  const realRq = await import("@tanstack/react-query");
  mock.module("react-native", () => rnStub);
  mock.module("@getpaseo/plugin/client", () => pcStub);
  mock.module("@getpaseo/plugin/client/ui", () => puStub);
  mock.module("@tanstack/react-query", () => ({ useQuery: () => ({}), useMutation: () => ({}), useQueryClient: () => ({}) }));
  let swarmRowPropsEqual: ((a: unknown, b: unknown) => boolean) | undefined;
  try {
    swarmRowPropsEqual = (await import(`../client/screens?conc-row=${Date.now()}${Math.random()}`)).swarmRowPropsEqual as typeof swarmRowPropsEqual;
  } finally {
    mock.module("@tanstack/react-query", () => realRq);
  }
  const rowBase = { id: "x", needsYou: 0, working: 0, updated: "", party: [], workspace: "", title: "x", source: "paseo" as const, members: 0, alerts: 0, posts: 0, coordinator: "c" };
  const sharedRow = { colors: {}, art: undefined, compact: false, onOpen: () => {}, onWarm: () => {}, onCool: () => {} };
  const mkRow = (providers: unknown) => ({ ...sharedRow, s: { ...rowBase, providers } });
  expect(swarmRowPropsEqual!(mkRow(tornLen(["a", "b"], 1, 1)) as never, mkRow(["a", "c"]) as never)).toBe(false);

  const [a, b] = await Promise.all([
    renderOnce("n600", board({ ghosts: 600 })),
    renderOnce("n600", board({ ghosts: 600 })),
  ]);
  expect(sha(b)).toBe(PIN);
  expect(sha(a)).toBe(PIN);
  expect(sha(await renderOnce("n600", board({ ghosts: 600 })))).toBe(PIN);

  const seenExtra: string[] = [];
  const capA = captureErrors(() => { throw new Error("extra-boom"); });
  const capB = captureErrors((l) => seenExtra.push(l));
  try {
    expect(() => console.error("fan-out")).toThrow("extra-boom");
    expect(seenExtra).toEqual(["fan-out"]);
    expect(capA.errors).toEqual(["fan-out"]);
    expect(capB.errors).toEqual(["fan-out"]);
  } finally {
    capA.restore();
    capB.restore();
  }
});

// Concurrency fix pin (captureTimerDelays, tests/scratch.ts): the shared
// setTimeout interceptor must survive out-of-order restores like
// captureErrors above. The old blind write-back killed a still-active inner
// capture when the outer restored first (inner recorded nothing after) and
// left the outer's stale wrapper installed (later timers mis-recorded into
// the dead capture). Pin: inner keeps recording after the outer restore,
// the last restore puts the true original back, a stale restore never
// clobbers a newer capture.
test("captureTimerDelays survives out-of-order and repeated restores without clobbering", () => {
  const realSetTimeout = globalThis.setTimeout;
  const outer = captureTimerDelays();
  const inner = captureTimerDelays();
  try {
    globalThis.setTimeout(() => {}, 20);
    outer.restore();
    globalThis.setTimeout(() => {}, 21);
    inner.restore();
    expect(globalThis.setTimeout).toBe(realSetTimeout);
    expect(inner.delays).toEqual([20, 21]);
    expect(outer.delays).toEqual([20]);
    outer.restore();
    const fresh = captureTimerDelays();
    try {
      outer.restore();
      globalThis.setTimeout(() => {}, 22);
      expect(fresh.delays).toEqual([22]);
    } finally {
      fresh.restore();
    }
    expect(globalThis.setTimeout).toBe(realSetTimeout);
  } finally {
    outer.restore();
    inner.restore();
    if (globalThis.setTimeout !== realSetTimeout) globalThis.setTimeout = realSetTimeout;
  }
});

// Numeric fix pin (tests/scratch.ts captureTimerDelays + scripts/lint-tree.ts
// SDE ceiling): a NaN/Infinity/huge fireMs coerced to a 1ms busy-spin timer,
// and a >MAX_SAFE_INTEGER SOURCE_DATE_EPOCH exported verbatim diverges
// local-vs-downstream parses. Both must refuse/default by the same guards
// waitFor/embed-art.ts already carry.
test("captureTimerDelays refuses an unusable fireMs instead of spinning at 1ms", () => {
  for (const bad of [0/0, 1/0, -1, 1e308, 2147483648]) {
    expect(() => captureTimerDelays(bad), String(bad)).toThrow(/fireMs must be finite/);
  }
  const ok = captureTimerDelays(2.9);
  try {
    globalThis.setTimeout(() => {}, 99);
    expect(ok.delays).toEqual([99]);
  } finally {
    ok.restore();
  }
});

test("lintTree SDE pin defaults a past-safe-integer epoch to 0", async () => {
  const { spawnSync } = await import("node:child_process");
  const { mkdirSync, readFileSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { scratchRoot, clearRoots } = await import("./scratch");
  const roots = [];
  const dir = scratchRoot("sde-pin-");
  roots.push(dir);
  try {
    mkdirSync(join(dir, "tests"), { recursive: true });
    mkdirSync(join(dir, "scripts"), { recursive: true });
    writeFileSync(join(dir, "package.json"), "{}\n");
    writeFileSync(join(dir, ".tool-versions"), "bun " + Bun.version + "\n");
    writeFileSync(join(dir, "scripts", "lint-tree.ts"), readFileSync(join(import.meta.dir, "..", "scripts", "lint-tree.ts"), "utf8"));
    writeFileSync(join(dir, "good.json"), '{"a":1}\n');
    const script = join(dir, "lint.ts");
    writeFileSync(script, "import { lintTree } from \"./scripts/lint-tree.ts\"; if (!lintTree) throw new Error('no lintTree'); console.log(\"SDE=\" + process.env.SOURCE_DATE_EPOCH);");
    for (const [sde, want] of [["99999999999999999999", "0"], ["1700000000", "1700000000"]]) {
      const r = spawnSync("bun", [script], { cwd: dir, encoding: "utf8", env: { ...process.env, SOURCE_DATE_EPOCH: sde } });
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toContain("SDE=" + want);
    }
  } finally {
    clearRoots(roots);
  }
});

// Concurrency fix pin (server/channels.ts): one generation per board. A
// torn lines array answering a post to channelScan and a control to the
// entry-point cursor wedged the mention cursor — every later mention
// swallowed (channelRecipients) or the first mention lost (channelBoard).
// Snapshot once at entry: the torn slot decides as its first read held.
test("channels decide one generation on torn lines (no wedged mention cursor)", async () => {
  const { channelBoard, channelRecipients } = await import("../server/channels");
  const roster = [{ name: "w", role: "coordinator", stored: null }];
  const tornLines = () => {
    const lines: unknown[] = [
      { seq: 1, control: { op: "create", channel: "docs", members: [], prev: {}, next: {} } },
      null,
      { seq: 3, control: null },
      { seq: 4, control: null },
    ];
    let reads = 0;
    Object.defineProperty(lines, "1", {
      configurable: true,
      get() { reads++; return reads === 1 ? { seq: 2, control: null } : { seq: 2, control: { op: "subscribe", channel: "docs", members: [], prev: {}, next: {} } }; },
    });
    return lines;
  };
  const texts = ["", "@#docs one", "", "@#docs two"];
  expect(channelRecipients(tornLines() as never, texts, roster as never)).toEqual([null, ["w"], null, ["w"]]);
  expect(channelBoard(tornLines() as never, texts, roster as never).recipients).toEqual(
    [null, ["w"], null, ["w"]],
  );
});

// Bench-verdict lane (§4, harness-only): lint-tree's walk descended into a
// target-named directory instead of refusing it, so a target-named symlink
// to a directory passed with only its inner files parsed while the verdict
// printed "checked" over them — lint-lines already refuses a target-named
// directory by name. Pin: target-named dir (link or real) refuses by name,
// a non-target dir link still walks its inner target normally.
test("lintTree refuses a target-named directory by name instead of descending unchecked", async () => {
  const { spawnSync } = await import("node:child_process");
  const { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { scratchRoot } = await import("./scratch");
  const dir = scratchRoot("lint-tree-dirlink-");
  try {
    mkdirSync(join(dir, "tests"), { recursive: true });
    mkdirSync(join(dir, "scripts"), { recursive: true });
    mkdirSync(join(dir, "realdir"));
    writeFileSync(join(dir, "package.json"), "{}\n");
    writeFileSync(join(dir, ".tool-versions"), `bun ${Bun.version}\n`);
    writeFileSync(join(dir, "scripts", "lint-tree.ts"), readFileSync(join(import.meta.dir, "..", "scripts", "lint-tree.ts"), "utf8"));
    writeFileSync(join(dir, "good.json"), '{"a":1}\n');
    writeFileSync(join(dir, "realdir", "inner.json"), '{"x":1}\n');
    const script = join(dir, "lint.ts");
    writeFileSync(script, `
      import { lintTree } from "./scripts/lint-tree.ts";
      lintTree({ label: "lint:json", kind: "JSON", noneHint: "(x)",
        isTarget: (n) => n.endsWith(".json"),
        parse: (text) => { JSON.parse(text); return null; } });
    `);
    const run = () => spawnSync("bun", [script], { cwd: dir, encoding: "utf8" });
    symlinkSync("realdir", join(dir, "dirlink.json"));
    let r = run();
    expect(r.status, r.stderr).toBe(1);
    expect(r.stderr).toContain("dirlink.json is not a plain file");
    expect(r.stdout).not.toContain("checked");
    rmSync(join(dir, "dirlink.json"));
    mkdirSync(join(dir, "plaindir.json"));
    r = run();
    expect(r.status, r.stderr).toBe(1);
    expect(r.stderr).toContain("plaindir.json is not a plain file");
    rmSync(join(dir, "plaindir.json"), { recursive: true });
    symlinkSync("realdir", join(dir, "dirlink"));
    r = run();
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("dirlink/inner.json");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Bench-verdict lane (§3/§4, gate harness): the prune matched the WALKED
// name, so a link named zzz-link -> node_modules descended the pruned tree
// and the gate decided files it prunes by their real name (reproduced: a
// bad node_modules/pkg/bad.json failed the gate reached only via the
// alias). Pin: the alias is pruned by its target's real name, the verdict
// prints only the walked tree's files, and a link to a non-pruned real
// directory is still walked (previous test).
test("lintTree prunes a symlink alias to a pruned directory by its real name", async () => {
  const { spawnSync } = await import("node:child_process");
  const { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { scratchRoot } = await import("./scratch");
  const dir = scratchRoot("lintprune");
  try {
    mkdirSync(join(dir, "tests"), { recursive: true });
    mkdirSync(join(dir, "scripts"), { recursive: true });
    mkdirSync(join(dir, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(dir, "package.json"), "{}\n");
    writeFileSync(join(dir, ".tool-versions"), `bun ${Bun.version}\n`);
    writeFileSync(join(dir, "scripts", "lint-tree.ts"), readFileSync(join(import.meta.dir, "..", "scripts", "lint-tree.ts"), "utf8"));
    writeFileSync(join(dir, "good.json"), '{"a":1}\n');
    writeFileSync(join(dir, "node_modules", "pkg", "bad.json"), "{nope\n");
    const script = join(dir, "lint.ts");
    writeFileSync(script, `
      import { lintTree } from "./scripts/lint-tree.ts";
      lintTree({ label: "lint:json", kind: "JSON", noneHint: "(x)",
        isTarget: (n) => n.endsWith(".json"),
        parse: (text) => { JSON.parse(text); return null; } });
    `);
    symlinkSync(join(dir, "node_modules"), join(dir, "zzz-link"), "dir");
    const r = spawnSync("bun", [script], { cwd: dir, encoding: "utf8" });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("good.json");
    expect(r.stdout).not.toContain("bad.json");
    expect(r.stdout).not.toContain("zzz-link");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// SIMD-review lane equivalence (auto-fix, test-only): Sprite's integer
// width lane (client/art.tsx) splits at fw*h < 2^53: below it the float
// product/remainder lane is exact, past it only the BigInt lane is. The
// existing exact pins fit only below the split (tests/narrator.test.ts
// ordinary integer sheets) or collapse past the layout cap above it
// (1e308, MAX_SAFE_INTEGER at h32), so raising or dropping the split --
// running the float lane past 2^53 -- passes every one of them while
// minting non-integer widths (2233.9999999999995 for the first case
// below; the float lane's rem/floored loses the low bits the BigInt lane
// keeps). Pin past-split fitting widths bit-for-bit against the BigInt
// rational reference, with the float-lane verdicts asserted different so
// the reference cannot manufacture agreement. Exact output is the stated
// contract of the lane (half-up on the exact value, cap after rounding).
test("Sprite integer width lane past 2^53 matches the BigInt reference bit for bit", async () => {
  const { mock } = await import("bun:test");
  const { pluginClientStub, pluginUiStub, reactNativeStub } = await import("./scratch");
  mock.module("@getpaseo/plugin/client/ui", () => pluginUiStub);
  mock.module("react-native", () => reactNativeStub);
  mock.module("@getpaseo/plugin/client", () => pluginClientStub);
  const { Sprite } = await import("../client/art");
  const spriteType = (Sprite as unknown as { type?: unknown }).type;
  const body = (typeof spriteType === "function" ? spriteType : Sprite) as unknown as (q: unknown) => { props: Record<string, unknown> };
  const widthOf = (frameW: number, frameH: number, height: number) =>
    (body({ sheet: { uri: "data:,", rows: 1, cols: 1, frameW, frameH }, row: 0, col: 0, height, phase: 0 }).props.style as { width: number }).width;
  const refWidth = (fw: number, fh: number, h: number): number => {
    const n = BigInt(fw) * BigInt(h);
    const d = BigInt(fh);
    let q = n / d;
    if ((n % d) * 2n >= d) q += 1n;
    return q <= 4096n ? Number(q) : 0;
  };
  const floatWidth = (fw: number, fh: number, h: number): number => {
    const prod = fw * h;
    const rem = prod % fh;
    const floored = (prod - rem) / fh;
    return floored < 4096 && rem * 2 >= fh ? floored + 1 : floored <= 4096 && rem * 2 < fh ? floored : 0;
  };
  const cases: [number, number, number][] = [
    [290360163001956, 4159142889977, 32],
    [288561922364084, 3282609851925, 32],
    [285049496948400, 4870039455705, 32],
  ];
  for (const [fw, fh, h] of cases) {
    expect(BigInt(fw) * BigInt(h) >= 9007199254740992n, `past-split fw=${fw}`).toBe(true);
    const want = refWidth(fw, fh, h);
    expect(want > 0 && want <= 4096, `fitting fw=${fw}`).toBe(true);
    expect(Object.is(floatWidth(fw, fh, h), want), `float lane disagrees fw=${fw}`).toBe(false);
    expect(Object.is(widthOf(fw, fh, h), want), `width fw=${fw} fh=${fh} h=${h}`).toBe(true);
  }
});

// SIMD-review lane equivalence (auto-fix, test-only): stepInterpolation's
// lanes (client/art.tsx) state exact steps: cols floored to a safe count
// and capped at 1024 (past it the still range), a fractional frame width
// rounded per frame with the 4096 layout cap per frame, and a phase
// truncated then wrapped per frame. The existing pins cover integer
// widths and in-cap phases (tests/art.test.ts) and trunc phases at
// integer widths (tests/overview.test.ts, w in {0,7,40}, cols <= 8, its
// reference without the 1024 cap or the per-frame layout cap). No pin
// carries a fractional width whose rounded step crosses a .5, a width
// past the layout cap at a later frame only, a huge phase, or the cap
// boundary itself. Pin every lane bit-for-bit (Object.is, sign of zero
// included) against an independent scalar reference.
test("stepInterpolation fractional, capped and huge-phase lanes match the scalar reference bit for bit", async () => {
  const { mock } = await import("bun:test");
  const { pluginClientStub, pluginUiStub, reactNativeStub } = await import("./scratch");
  mock.module("@getpaseo/plugin/client/ui", () => pluginUiStub);
  mock.module("react-native", () => reactNativeStub);
  mock.module("@getpaseo/plugin/client", () => pluginClientStub);
  const { stepInterpolation } = await import("../client/art");
  const EPS = 1e-5;
  const refSteps = (colsIn: number, fwIn: number, phaseIn: number) => {
    const floored = Number.isFinite(colsIn) ? Math.floor(colsIn) : 0;
    const cols = floored > 0 && floored <= Number.MAX_SAFE_INTEGER ? floored : 0;
    if (cols <= 1 || cols > 1024) return { inputRange: [0, 1], outputRange: [0, 0] };
    const fw = Number.isFinite(fwIn) && fwIn >= 0 && fwIn <= 4096 ? fwIn : 0;
    const phase = Number.isFinite(phaseIn) ? Math.trunc(phaseIn) : 0;
    const offset = ((phase % cols) + cols) % cols;
    const inputRange: number[] = [];
    const outputRange: number[] = [];
    for (let i = 0; i < cols; i++) {
      const frame = (i + offset) % cols;
      const product = frame * fw;
      const px = Number.isFinite(product) && Math.abs(product) <= 4096 ? Math.round(product) : 0;
      const x = px ? -px : 0;
      inputRange.push(i, i === cols - 1 ? cols : i + 1 - EPS);
      outputRange.push(x, x);
    }
    return { inputRange, outputRange };
  };
  const cases: [number, number, number][] = [
    [4, 40.5, 0],
    [4, 40.4, 1],
    [3, 13.5, 2],
    [4, 0.5, 0],
    [4, 2000.5, 0],
    [5, 7.25, -2.5],
    [4, 40, 1e16],
    [4, 40, -1.5],
    [2.5, 40, 0],
    [1024, 1, 0],
    [1025, 10, 3],
    [Number.MAX_SAFE_INTEGER, 40, 0],
    [4, Number.POSITIVE_INFINITY, 0],
    [4, 40, Number.NaN],
  ];
  let checked = 0;
  for (const [cols, w, phase] of cases) {
    const got = stepInterpolation(cols, w, phase);
    const want = refSteps(cols, w, phase);
    expect(got.inputRange.length, `cols=${cols} w=${w} phase=${phase}`).toBe(want.inputRange.length);
    expect(got.outputRange.length, `cols=${cols} w=${w} phase=${phase}`).toBe(want.outputRange.length);
    for (let i = 0; i < want.inputRange.length; i++) {
      expect(Object.is(got.inputRange[i], want.inputRange[i]), `input[${i}] cols=${cols} w=${w} phase=${phase}`).toBe(true);
      expect(Object.is(got.outputRange[i], want.outputRange[i]), `output[${i}] cols=${cols} w=${w} phase=${phase}`).toBe(true);
    }
    checked++;
  }
  expect(checked).toBe(cases.length);
  expect(refSteps(4, 40.5, 0).outputRange).toEqual([0, 0, -41, -41, -81, -81, -122, -122]);
  expect(stepInterpolation(4, 40.5, 0).outputRange).toEqual([0, 0, -41, -41, -81, -81, -122, -122]);
  expect(stepInterpolation(1025, 10, 3)).toEqual({ inputRange: [0, 1], outputRange: [0, 0] });
});

// clampedIndex/stripSize lanes (client/art.tsx Sprite pinned branch): counts arrive
// normalizedCols-normalized in-tree, but the clamp itself must not mint a fractional
// index from a fractional count (2.5 -> last 1.5, a half-frame offset stripSize then
// carries into translateX/Y) nor pass an index through unbounded under an unnormalized
// count (Infinity / past-safe-integer, where count-1 and count+1 no longer name
// distinct positions). Strip sizes fold -0 to +0 so no style carries a -0 that JSON
// round-trips to a different value. Pin through the exported Sprite body (memo unwrap
// as in tests/art.test.ts): pinned col on a 4-col sheet at w=32 reads translateX
// -32*frame; row offsets read translateY -height*row at height 32.
test("Sprite pinned clamp stays integral under fractional/unnormalized counts and folds -0 strip sizes", async () => {
  const { mock } = await import("bun:test");
  const { pluginClientStub, pluginUiStub, reactNativeStub } = await import("./scratch");
  mock.module("@getpaseo/plugin/client/ui", () => pluginUiStub);
  mock.module("react-native", () => reactNativeStub);
  mock.module("@getpaseo/plugin/client", () => pluginClientStub);
  const { Sprite } = await import("../client/art");
  type SpriteBody = (props: { sheet: { uri: string; rows: number; cols: number; frameW: number; frameH: number }; row: number; col?: number; height: number; phase: number }) => { props: Record<string, unknown> };
  const t = (Sprite as unknown as { type?: unknown }).type;
  const body = (typeof t === "function" ? t : Sprite) as SpriteBody;
  const pinnedStyle = (sheet: { uri: string; rows: number; cols: number; frameW: number; frameH: number }, props: { row?: number; col?: number; height?: number }) => {
    const tree = body({ sheet, row: 0, col: 0, height: 32, phase: 0, ...props }) as { props: { children: { props: { style: { width: number; transform: Array<{ translateX?: number; translateY?: number }> } } } } };
    return tree.props.children.props.style;
  };
  const sheet4 = { uri: "data:,", rows: 4, cols: 4, frameW: 32, frameH: 32 };
  // Fractional/unnormalized cols floor like normalizedCols (2.5 -> 2 frames: col 99
  // clamps to frame 1, -32px) instead of a fractional last 1.5 (-48px).
  expect(pinnedStyle({ ...sheet4, cols: 2.5 }, { col: 99 }).transform[0]?.translateX).toBe(-32);
  expect(pinnedStyle({ ...sheet4, cols: Number.POSITIVE_INFINITY }, { col: 99 }).transform[0]?.translateX).toBe(0);
  expect(pinnedStyle({ ...sheet4, cols: 2 ** 53 }, { col: 99 }).transform[0]?.translateX).toBe(0);
  // Same for rows through the clamped-row offset at height 32 (2.5 rows -> row 1, -32px).
  expect(pinnedStyle({ ...sheet4, rows: 2.5 }, { row: 99 }).transform[1]?.translateY).toBe(-32);
  expect(pinnedStyle({ ...sheet4, rows: Number.POSITIVE_INFINITY }, { row: 99 }).transform[1]?.translateY).toBe(0);
  // -0 never reaches a strip size: col/row -0 clamp through Math.max(0, trunc) as +0
  // and every strip product folds -0 to +0 (Object.is distinguishes the two zeros).
  const zeroStyle = pinnedStyle(sheet4, { col: -0, row: -0 });
  expect(Object.is(zeroStyle.width, -0)).toBe(false);
  expect(Object.is(pinnedStyle(sheet4, { col: -0 }).transform[0]?.translateX, -0)).toBe(false);
});

// Character bubble offsets (client/art.tsx): the offset factors are exact hundredths
// (45/100 right, 35/100 top of the integer bubbleH). Binary-scaled forms carry error
// verbatim into layout (90 * 0.35 === 31.499999999999996, not 31.5), so the bubble sat
// a hair off its exact-hundredth position. Pin the style values at a height whose
// bubbleH hits the mismatch class: height 214 -> bubbleH 90.
test("Character bubble offsets are exact hundredths of bubbleH, not binary-scaled floats", async () => {
  const { mock } = await import("bun:test");
  const { pluginClientStub, pluginUiStub, reactNativeStub } = await import("./scratch");
  mock.module("@getpaseo/plugin/client/ui", () => pluginUiStub);
  mock.module("react-native", () => reactNativeStub);
  mock.module("@getpaseo/plugin/client", () => pluginClientStub);
  const { Character } = await import("../client/art");
  const { characterFor } = await import("../shared/cast");
  const React = await import("react");
  const sheet = { uri: "x", rows: 3, cols: 4, frameW: 16, frameH: 16 };
  const bubbleSheet = { uri: "b", rows: 1, cols: 6, frameW: 16, frameH: 16 };
  const bubbleStyle = (height: number) => {
    const cls = characterFor("bubble-offset-probe", "zzz-coord");
    const el = React.createElement(Character as never, {
      art: { [cls]: sheet, bubbles: bubbleSheet }, colors: {}, name: "bubble-offset-probe", coordinator: "zzz-coord", state: "working", height,
    } as never) as unknown as { type: { type: (p: never) => unknown }; props: never };
    const tree = el.type.type(el.props) as unknown as { props: { children: unknown[] } };
    const bubbleView = tree.props.children[1] as { props?: { style?: { position: string; right: number; top: number } } } | undefined;
    return bubbleView?.props?.style;
  };
  // height 214: bubbleH = max(14, round(214*0.42)) = 90; 90*35/100 = 31.5 exactly,
  // 90*45/100 = 40.5 exactly.
  expect(bubbleStyle(214)).toEqual({ position: "absolute", right: -40.5, top: -31.5 });
  // Default-size lane stays exact too: height 32 -> bubbleH 14, offsets 6.3 / 4.9.
  expect(bubbleStyle(32)).toEqual({ position: "absolute", right: -6.3, top: -4.9 });
});

// SIMD-review lane equivalence (auto-fix, test-only): feedbackTarget's
// unrolled sibling scans (shared/narrator.ts) replaced one
// [attention, workstreams, milestones, risks] iteration, but the existing
// pin (tests/narrator.test.ts) names only a1/w1/m1 through the parsed
// VIEW fixture — no risks-lane id, no 40/41-char gate boundary, no
// miss-side id in any list. Dropping (or duplicating) one unrolled block,
// or admitting a 41-char id, passes that pin. Pin every list lane plus
// the gate edges against the scalar any-list reference.
test("feedbackTarget unrolled lanes match the any-list reference on every view list", async () => {
  const { feedbackTarget } = await import("../shared/narrator");
  const FEEDBACK_ID = /^[a-z0-9-]{1,40}$/;
  const reference = (raw: unknown, lists: readonly (readonly { id: string }[])[]) =>
    typeof raw === "string" && FEEDBACK_ID.test(raw) && lists.some((list) => list.some((it) => it.id === raw)) ? raw : null;
  const mk = (lists: string[][]) =>
    ({
      overview: {
        attention: lists[0]!.map((id) => ({ id })),
        workstreams: lists[1]!.map((id) => ({ id })),
        milestones: lists[2]!.map((id) => ({ id })),
        risks: lists[3]!.map((id) => ({ id })),
      },
    }) as never;
  const at40 = "a".repeat(40);
  const at41 = "a".repeat(41);
  const cases: [unknown, string[], string[], string[], string[]][] = [
    ["a1", ["a1"], [], [], []],
    ["w1", [], ["w1"], [], []],
    ["m1", [], [], ["m1"], []],
    ["k1", [], [], [], ["k1"]],
    ["a1", ["x1", "a1"], ["w9"], ["m9"], ["k9"]],
    ["k1", ["a9"], ["w9"], ["m9"], ["x9", "k1"]],
    ["a2", ["a1"], ["w1"], ["m1"], ["k1"]],
    [at40, [], [], [], [at40]],
    [at41, [at41], [at41], [at41], [at41]],
    ["A1", ["A1"], [], [], []],
    ["a_1", [], ["a_1"], [], []],
    ["", [""], [], [], []],
    [1, ["1"], [], [], []],
    [null, [], [], [], []],
  ];
  let hits = 0;
  for (const [raw, a, w, m, k] of cases) {
    const lists = [a, w, m, k].map((l) => l.map((id) => ({ id })));
    const want = reference(raw, lists);
    if (want !== null) hits++;
    expect(feedbackTarget(raw, mk([a, w, m, k])), `feedbackTarget(${String(raw)})`).toBe(want);
  }
  expect(hits).toBe(7);
});

// SIMD-review lane equivalence (auto-fix, test-only): channelRecipients'
// live intervals (server/channels.ts, channelScan) close on archive and
// reopen on re-create, and liveChansAt binary-searches the last segment
// starting at or before a mention. The overview sweep pins at most two
// segments (one re-create) and the boundary test one stray archive, but
// never three segments, a double create (open interval closed in place),
// or a double archive — a search landing on the first segment, or a
// close that only handled the first archive, passes every pin while
// calling members on dead channels later. Pin three-segment boards
// against the linear any-segment reference and the fused pair.
test("channelRecipients three-segment lanes match the linear liveness reference", async () => {
  const { channelBoard, channelRecipients } = await import("../server/channels");
  const roster = [{ name: "w1", role: "worker", stored: ["docs"] }] as never[];
  const ctrl = (seq: number, control: object) => ({ seq, control }) as never;
  const post = (seq: number) => ({ seq, control: null }) as never;
  const op = (name: string) => ({ op: name, channel: "docs", members: [], prev: {}, next: {} });
  const liveRef = (lines: readonly { control: { op: string; channel: string } | null }[], i: number): boolean => {
    const segs: { from: number; to: number }[] = [];
    lines.forEach((l, j) => {
      const c = l.control;
      if (!c || c.channel !== "docs") return;
      if (c.op === "create") {
        const open = segs[segs.length - 1];
        if (open && open.to === Infinity) open.to = j;
        segs.push({ from: j, to: Infinity });
      } else if (c.op === "archive") {
        const open = segs[segs.length - 1];
        if (open && open.to === Infinity) open.to = j;
      }
    });
    return segs.some((sg) => i >= sg.from && i < sg.to);
  };
  type LineT = { seq: number; control: { op: string; channel: string; members: string[]; prev: object; next: object } | null };
  const boards: LineT[][] = [
    [ctrl(1, op("create")), post(2), ctrl(3, op("archive")), post(4), ctrl(5, op("create")), post(6), ctrl(7, op("archive")), post(8), ctrl(9, op("create")), post(10)],
    [ctrl(1, op("archive")), post(2), ctrl(3, op("create")), post(4), ctrl(5, op("create")), post(6), ctrl(7, op("archive")), ctrl(8, op("archive")), post(9)],
  ];
  let liveHits = 0;
  for (const lines of boards) {
    const texts = lines.map((l) => (l.control ? "" : "@#docs hi"));
    const want = lines.map((l, i) => (!l.control && liveRef(lines, i) ? ["w1"] : null));
    liveHits += want.filter((r) => r !== null).length;
    expect(channelRecipients(lines as never, texts, roster)).toEqual(want);
    expect(channelBoard(lines as never, texts, roster).recipients).toEqual(want);
  }
  expect(liveHits).toBe(5);
});
