import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { inflateSync } from "node:zlib";
import { afterEach, expect, mock, test } from "bun:test";
import { pluginClientStub, pluginUiStub, reactNativeStub, waitFor } from "./scratch";

// client/art.tsx imports react-native components; provide minimal stubs so pure logic tests run under bun.
mock.module("@getpaseo/plugin/client/ui", () => pluginUiStub);
mock.module("react-native", () => reactNativeStub);
mock.module("@getpaseo/plugin/client", () => pluginClientStub);

const { characterSheets, createSpriteClock, frameTransform, stepInterpolation, Sprite } = await import("../client/art");

// Timer mocks below restore in try/finally, but a test that times out (or is
// killed) never runs its finally, leaking the mocked globalThis timers into
// every later test in the process. afterEach runs on timeout too (verified),
// so restoring the module-load real timers here makes the leak impossible.
const REAL_TIMERS = {
  setTimeout: globalThis.setTimeout,
  clearTimeout: globalThis.clearTimeout,
  setInterval: globalThis.setInterval,
  clearInterval: globalThis.clearInterval,
};
/** The real Date.now, captured at load beside the timers: tests plant a stepped
 *  Date.now on the shared global (see the waitFor deadline pin) and restore it
 *  in their finally; a test that times out mid-plant never runs its finally,
 *  so afterEach restores from this capture instead (proven there). */
const REAL_NOW = Date.now;
/** Real console.error at load: the reentrant-mark test replaces it and restores in
 *  its finally, which a timeout/kill skips — same leak shape as the timers/clock
 *  above, stranding the fake interceptor for every later test in this process. */
const REAL_ERROR = console.error;
afterEach(() => {
  console.error = REAL_ERROR;
  globalThis.setTimeout = REAL_TIMERS.setTimeout;
  globalThis.clearTimeout = REAL_TIMERS.clearTimeout;
  globalThis.setInterval = REAL_TIMERS.setInterval;
  globalThis.clearInterval = REAL_TIMERS.clearInterval;
  // Date.now joins the restore set: the stepped-clock test plants a +1h
  // Date.now on the shared globalThis and restores it only in its own
  // finally — a timeout/kill between plant and finally (or a throw in the
  // test body before the plant's finally is reached) leaked the stepped
  // clock into every later test in this process (parallel workers share
  // it), stretching every Date.now deadline they arm. afterEach runs on
  // timeout too, so restoring here closes the leak the timer set closes.
  Date.now = REAL_NOW;
});

test("characterSheets names only the classes the named members draw as", () => {
  expect(characterSheets(["lead"], "lead")).toEqual(["commander"]);
  expect(characterSheets(["lead", "v35b-verifier", "sr-synth-explore", "lead"], "lead").sort()).toEqual(["commander", "knight", "ranger"]);
  expect(characterSheets([], "lead")).toEqual([]);
});

test("keysLikely memoizes the pointer media query instead of reallocating it per call", async () => {
  let mediaCalls = 0;
  const g = globalThis as unknown as { matchMedia?: ((q: string) => { matches: boolean }) | undefined };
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

test("keysLikely caches a throwing matchMedia instead of re-throwing per render", async () => {
  // The cache was only set after a successful matchMedia call, so a webview
  // whose matchMedia throws re-entered it (and re-threw) on every render.
  // The failure is frame-constant: cache matches:false and never re-enter.
  let mediaCalls = 0;
  const g = globalThis as unknown as { matchMedia?: ((q: string) => { matches: boolean }) | undefined };
  const prev = g.matchMedia;
  g.matchMedia = () => {
    mediaCalls++;
    throw new Error("broken webview");
  };
  try {
    const fresh = await import(`../client/keys?keys-throw=${Date.now()}${Math.random()}`);
    expect(fresh.keysLikely()).toBe(false);
    expect(fresh.keysLikely()).toBe(false);
    expect(fresh.keysLikely()).toBe(false);
    expect(mediaCalls).toBe(1);
  } finally {
    g.matchMedia = prev;
  }
});

test("paseo-watch builds prune departed members' cached timelines", async () => {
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
  for (const onlyRoot of ["root1", undefined]) {
    const cache = createPaseoCache();
    const full = [mkAgent("root1"), mkAgent("kid1", "root1")];
    await buildPaseoSwarmsFromAgents(paseo, cache, full as never, onlyRoot, { now: Date.parse("2026-12-10T10:00:00Z") });
    expect(cache.timelines.has("kid1")).toBe(true);
    // Kid departs: neither a single-root nor a list watch may retain its timeline (bounded growth).
    await buildPaseoSwarmsFromAgents(paseo, cache, [full[0]!] as never, onlyRoot, { now: Date.parse("2026-12-10T10:00:00Z") });
    expect(cache.timelines.has("kid1")).toBe(false);
    expect(cache.timelines.has("root1")).toBe(true);
  }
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

test("GuardedMap: deleting one key must not invalidate another key's in-flight write", async () => {
  const { GuardedMap } = await import("../server/paseo-watch");
  const m = new GuardedMap<string, string>();
  const claimed = m.claim("k1");
  m.delete("k2"); // pruning an unrelated key mid-fetch (concurrent builds prune departed roots)
  expect(m.isCurrent("k1", claimed)).toBe(true);
  expect(m.setIfCurrent("k1", "v1", claimed)).toBe(true);
  expect(m.get("k1")).toBe("v1");
  // A clear still invalidates every in-flight write.
  const after = m.claim("k1");
  m.clear();
  expect(m.isCurrent("k1", after)).toBe(false);
});

test("runPaseoWatch: an agent_update during snapshot pagination survives the swap-in", async () => {
  const { runPaseoWatch, createPaseoCache } = await import("../server/paseo-watch");
  const { PARENT_LABEL: PL } = await import("../server/paseo");
  const now = Date.parse("2026-12-10T10:00:00Z");
  const mk = (id: string, status: string) => ({
    id, provider: "claude", model: null, title: id, status,
    labels: id === "kid001" ? { [PL]: "root01" } : {},
    updatedAt: new Date(now).toISOString(), archivedAt: null, attentionReason: null, lastError: undefined,
  });
  const root = mk("root01", "idle");
  const kidIdle = mk("kid001", "idle");
  const kidRunning = mk("kid001", "running");
  let observer: { snapshot?: (s: unknown) => void; update?: (m: unknown) => void } | undefined;
  let gateResolve!: () => void;
  const gate = new Promise<void>((r) => { gateResolve = r; });
  let lists = 0;
  const paseo = {
    agents: {
      list: async (opts?: { subscribe?: object; page?: { cursor?: string } }) => {
        lists++;
        if (opts?.page?.cursor === "c2") {
          await gate;
          return { entries: [{ agent: kidIdle, project: { projectName: "p" } }], pageInfo: { hasMore: false, nextCursor: null } };
        }
        const base = { entries: [{ agent: root, project: { projectName: "p" } }, { agent: kidIdle, project: { projectName: "p" } }], pageInfo: { hasMore: false, nextCursor: null } };
        if (!opts?.subscribe) return base;
        return {
          ...base,
          subscription: {
            subscriptionId: "sub-1",
            subscribe: (obs: typeof observer) => { observer = obs; obs?.snapshot?.({ subscriptionId: "sub-1", entries: base.entries, pageInfo: base.pageInfo }); return () => {}; },
            release: async () => {},
          },
        };
      },
      ref: () => ({
        timeline: {
          refetch: async () => ({
            epoch: "e", hasOlder: false, startCursor: null,
            entries: [{ item: { type: "user_message", text: "hi" }, timestamp: "2026-12-10T09:00:00Z", seqStart: 1, seqEnd: 1 }],
          }),
        },
      }),
    },
  } as never;
  const ac = new AbortController();
  const outputs: { members: { name: string; state: string }[] }[][] = [];
  const done = runPaseoWatch(paseo, createPaseoCache(), ac.signal, (s) => s, (o) => outputs.push(o), { debounceMs: 5 });
  try {
    await waitFor(() => Boolean(observer), 2000, "snapshot observer to subscribe", 2);
    await waitFor(() => outputs.length >= 1, 2000, "first watch output", 2);
    expect(outputs.at(-1)?.[0]?.members.find((m) => m.name.endsWith("kid001"))?.state).not.toBe("working");
    // New snapshot starts paginating; kid turns running mid-pagination (postdates the snapshot).
    observer!.snapshot?.({ subscriptionId: "sub-2", entries: [{ agent: root, project: { projectName: "p" } }], pageInfo: { hasMore: true, nextCursor: "c2" } });
    await waitFor(() => lists >= 2, 2000, "second snapshot pagination to start", 2);
    observer!.update?.({ type: "agent_update", payload: { kind: "upsert", agent: { ...kidRunning }, project: { projectName: "p" } } });
    gateResolve();
    await waitFor(
      () => outputs.at(-1)?.[0]?.members.find((m) => m.name.endsWith("kid001"))?.state === "working",
      2000,
      "mid-pagination agent_update to reach the output as working",
      2,
    );
    expect(outputs.at(-1)?.[0]?.members.find((m) => m.name.endsWith("kid001"))?.state).toBe("working");
  } finally {
    ac.abort();
    await done.catch(() => {});
  }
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
  // Exact work count, not a <=1002 ceiling: the cap raises after the fetch at
  // pages>=1000, i.e. the 1001st fetch — a ceiling 1-2 higher passed a cap
  // drifted to 1001/1002 fetches (more endless paging) as "refused".
  expect(pages).toBe(1001);
});

test("characterFor hash matches the code-point reference on astral and lone-surrogate names", async () => {
  // shared/cast.ts hash() walks UTF-16 units joining surrogate pairs; it must reproduce the
  // for..of code-point hash it replaced (astral character vs lone high surrogate must not
  // collide), or distinct members swap classes. Reference below is the independent for..of form.
  const { CHARACTERS, characterFor } = await import("../shared/cast");
  const refHash = (s: string) => {
    let h = 2166136261;
    for (const ch of s) h = Math.imul(h ^ (ch.codePointAt(0) ?? 0), 16777619) >>> 0;
    return h;
  };
  // Index is always in range (hash % length over a non-empty tuple); the `!` is that proof, not a suppression.
  const refClass = (s: string) => CHARACTERS[refHash(s) % CHARACTERS.length]!;
  const inputs = [
    "bot\u{1F600}", "bot\uD83D", "bot\uDE00", "\u{1F600}", "\uD83D\uDE00", "a\u{1F600}b",
    "\uD83Dx", "x\uDE00", "\u{10FFFF}", "plain-name-1", "\u00E9clair", "\u00A0lead", "",
  ];
  for (const s of inputs) expect(characterFor(s, "__coordinator__"), JSON.stringify(s)).toBe(refClass(s));
  const pieces = ["a", "z", "0", "_", "-", "\u{1F600}", "\uD83D", "\uDE00", "\u00E9", "x"];
  let seed = 7;
  // Math.imul: seed*1103515245 exceeds 2^53 and rounds in double arithmetic, collapsing
  // the sequence onto multiples of 16 (only 9 of 10 mod-10 residues ever occur), so string
  // lengths/kinds would never be exercised uniformly. imul keeps the low 32 bits exact.
  const rnd = () => { seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff; return seed; };
  let checked = 0;
  // Role keywords pick a class before the hash; keep this proof on the hash path only.
  // Hoisted: the literal sat inside the 3000-iteration loop, recompiling per name.
  const ROLE_KEYWORD = /verif|review|audit|check|guard|lint|explor|search|scan|find|fetch|research|scout|harvest|test|bench|perf|profil|doc|write|readme|scribe|summar|narrat|build|engine|codegen|compile|infra|fix|monitor|watch|deploy|ops|crack|stub|unblock|hack|exploit|design|ux|render|plan|architect|spec/i;
  for (let t = 0; t < 3000; t++) {
    let s = "";
    const n = rnd() % 10;
    for (let i = 0; i < n; i++) s += pieces[rnd() % pieces.length];
    if (ROLE_KEYWORD.test(s)) continue;
    // No JSON.stringify message arg: bun evaluates it eagerly per expect
    // (~3000 stringifies); the loop position is the diagnostic on failure.
    expect(characterFor(s, "__coordinator__")).toBe(refClass(s));
    checked++;
  }
  // Exact, not a floor: the generator is fixed-seed, so any drift in the
  // compared set (or a keyword-skip silently eating cases) must fail here.
  // A >1000 floor passed a weakened proof with most cases skipped.
  expect(checked).toBe(3000);
});


// Invoke the Sprite memo body whether this file's module was bound under
// art.test's own stubs or a sibling test file's superset stubs in one shared
// process (bun test without --isolate): a sibling's `memo: fn => fn` stub
// makes Sprite the bare function, so `.type` is undefined and the lane below
// read props off the wrong shape -- the verdict depended on invocation order,
// failing an unchanged build. Unwrap the memo object when present, else the
// bare function itself IS the body.
type SpriteBody = (props: { sheet: { uri: string; rows: number; cols: number; frameW: number; frameH: number }; row: number; col?: number; height: number; phase: number }) => { props: Record<string, unknown> };
function spriteBody(): SpriteBody {
  const t = (Sprite as unknown as { type?: unknown }).type;
  return (typeof t === "function" ? t : Sprite) as SpriteBody;
}

test("Sprite collapses a non-finite/negative height to 0 in every layout prop, not just the scale", () => {
  // scale already collapsed w to 0 for a bad height, but the raw prop reached
  // the animated branches and the pinned outer style: height NaN drew a
  // NaN-height box around a 0-width sprite. Invoke the memo body directly and
  // inspect the element it returns (no renderer in this stubbed suite).
  const body = spriteBody();
  const sheet = { uri: "data:,", rows: 1, cols: 4, frameW: 32, frameH: 32 };
  for (const height of [Number.NaN, Number.POSITIVE_INFINITY, -5]) {
    const pinned = body({ sheet, row: 0, col: 0, height, phase: 0 });
    expect((pinned.props.style as { height: number }).height, `pinned height=${height}`).toBe(0);
    expect((pinned.props.style as { width: number }).width, `pinned height=${height}`).toBe(0);
    const animated = body({ sheet, row: 0, height, phase: 0 });
    expect(animated.props.height, `animated height=${height}`).toBe(0);
  }
  expect(body({ sheet, row: 0, height: 26, phase: 0 }).props.height).toBe(26);
});

test("frameTransform produces integer pixel translate3d offsets", () => {
  expect(frameTransform(0, 48, 0)).toBe("translate3d(0px, 0px, 0)");
  expect(frameTransform(2, 48, 96)).toBe("translate3d(-96px, -96px, 0)");
  // Finite-but-absurd products/offsets serialize as "-2000000000000000px" / "1e+308px":
  // past the layout cap the offset reads as still frame 0, never an exponential string.
  expect(frameTransform(2, 1e15, -1e308)).toBe("translate3d(0px, 0px, 0)");
  expect(frameTransform(1, 1e308, 1e308)).toBe("translate3d(0px, 0px, 0)");
});

test("Sprite collapses finite-but-absurd heights and frame widths to 0, not 1e308-pt boxes", () => {
  const body = spriteBody();
  const sheet = { uri: "data:,", rows: 1, cols: 4, frameW: 32, frameH: 32 };
  for (const height of [1e308, 4097 + 1]) {
    const pinned = body({ sheet, row: 0, col: 0, height, phase: 0 }) as { props: Record<string, unknown> };
    expect((pinned.props.style as { height: number }).height, `height=${height}`).toBe(0);
    expect((pinned.props.style as { width: number }).width, `width=${height}`).toBe(0);
  }
  // frameW 1e308 at scale 1: the product is finite, so isFinite alone let w = 1e308 through.
  const wide = { ...sheet, frameW: 1e308 };
  const pinnedWide = body({ sheet: wide, row: 0, col: 0, height: 32, phase: 0 }) as { props: Record<string, unknown> };
  expect((pinnedWide.props.style as { width: number }).width).toBe(0);
  // A normal sprite still sizes: frameW 32 at height 32 over frameH 32 -> w 32.
  const normal = body({ sheet, row: 0, col: 0, height: 32, phase: 0 }) as { props: Record<string, unknown> };
  expect((normal.props.style as { width: number }).width).toBe(32);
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
  // Negative phase wraps forward (JS % keeps the dividend's sign): -1 mod 4 starts at frame 3.
  expect(stepInterpolation(4, 40, -1).outputRange[0]).toBe(-120);
  expect(stepInterpolation(4, 40, -5).outputRange[0]).toBe(-120);
  // Layout caps: a frame width past MAX_LAYOUT_PX (4096), negative or NaN reads
  // as 0 (still), never a 5000px-step range; and a width in cap whose per-frame
  // product passes the cap falls back per frame (frame 3 at w=2000: 6000 > 4096
  // paints 0 while frames 1-2 keep -2000/-4000). Dropping either cap passes the
  // lanes above while serializing absurd offsets for a corrupt sheet.
  expect(stepInterpolation(4, 5000, 0).outputRange).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
  expect(stepInterpolation(4, 4097, 0).outputRange).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
  expect(stepInterpolation(4, -5, 0).outputRange).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
  expect(stepInterpolation(4, Number.NaN, 0).outputRange).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
  expect(stepInterpolation(4, 2000, 0).outputRange).toEqual([0, 0, -2000, -2000, -4000, -4000, 0, 0]);
  expect(stepInterpolation(4, 4096, 0).outputRange).toEqual([0, 0, -4096, -4096, 0, 0, 0, 0]);
});

test("createSpriteClock falls back to the normal tick for an overflowing interval", async () => {
  // setInterval overflows a signed 32-bit delay to ~1 ms: tickMs 1e308 or 2^31 (and a
  // sub-millisecond 0.5, which the timer truncates to 0) must fall back to TICK_MS, not
  // spin painting every millisecond. Assert the delay handed to setInterval directly:
  // a wall-clock paint count over a fixed sleep (<5 in 60 ms) false-fails on a loaded
  // runner (throttled timers paint late, or the sleep returns early with paints queued)
  // and passes a 1 ms-overflow clock that merely has not been scheduled yet. Capturing
  // the delay is load-independent and fails on the old normalization for every bad input.
  const { TICK_MS } = await import("../client/art");
  const realSetInterval = globalThis.setInterval;
  const realClearInterval = globalThis.clearInterval;
  const delays: unknown[] = [];
  globalThis.setInterval = ((fn: unknown, delay?: unknown, ...args: unknown[]) => {
    delays.push(delay);
    return realSetInterval(fn as never, 3_600_000, ...(args as never[]));
  }) as typeof setInterval;
  globalThis.clearInterval = (() => {}) as typeof clearInterval;
  try {
    for (const bad of [1e308, 2_147_483_648, 0.5, Number.NaN, -5]) {
      delays.length = 0;
      const clock = createSpriteClock(bad);
      const style = { transform: "", willChange: "" };
      const stop = clock.add({ style, cols: 2, w: 10, phase: 0, rowOffset: 0 });
      expect(delays, `tickMs=${bad}`).toEqual([TICK_MS]);
      stop();
    }
    // Control: a valid tick passes through untouched, so the capture itself cannot
    // manufacture the fallback verdict above.
    delays.length = 0;
    const ok = createSpriteClock(42);
    const okStop = ok.add({ style: { transform: "", willChange: "" }, cols: 2, w: 10, phase: 0, rowOffset: 0 });
    expect(delays, "tickMs=42 passthrough").toEqual([42]);
    okStop();
  } finally {
    globalThis.setInterval = realSetInterval;
    globalThis.clearInterval = realClearInterval;
  }
});

test("createSpriteClock reduces a huge phase mod cols before adding the tick", () => {
  // tick + phase rounds above 2^53 and drops the phase's low bits, so the start frame
  // must sum the residues: at tick 0 a phase of 1e16 (its own double residue is 1 mod 3)
  // lands on frame 1, and a negative phase wraps forward to frame 3 mod 4.
  const clock = createSpriteClock(100);
  const a = { transform: "", willChange: "" };
  const stopA = clock.add({ style: a, cols: 3, w: 10, phase: 1e16, rowOffset: 0 });
  expect(a.transform).toBe(frameTransform(1, 10, 0));
  stopA();
  const b = { transform: "", willChange: "" };
  const stopB = clock.add({ style: b, cols: 4, w: 10, phase: -1, rowOffset: 0 });
  expect(b.transform).toBe(frameTransform(3, 10, 0));
  stopB();
});

test("createSpriteClock caps an over-1024 sheet to one still frame, matching stepInterpolation", async () => {
  // Both fast forms cap at MAX_STEP_COLS: the web clock precomputes one frame string per
  // column, so cols past the cap must paint the single frame-0 string and never animate,
  // exactly like stepInterpolation's still range. The scalar modulo formula would keep
  // stepping ((tick+phase)%cols), so this test pins the documented cap divergence itself:
  // at the cap the clock animates, one past it the clock holds frame 0 byte-for-byte.
  const capped = createSpriteClock(2);
  const still = { transform: "sentinel:unpainted", willChange: "" };
  const stopStill = capped.add({ style: still, cols: 1025, w: 10, phase: 3, rowOffset: 0 });
  expect(still.transform).toBe(frameTransform(0, 10, 0));
  expect(still.transform).toBe("translate3d(0px, 0px, 0)");
  // Same-clock moving control (at-cap 1024): waiting for its paint to move
  // proves ticks actually ran on this clock, by work count rather than a
  // fixed sleep. The old Bun.sleep(20) passed vacuously on a loaded runner:
  // a throttled 2 ms timer that had not fired in 20 ms left the capped
  // target at frame 0 whether or not the cap held, so an animating
  // regression passed. If ticks never land, waitFor times out (fail), never
  // a vacuous pass. Sentinel prefill above already guards never-painted.
  const moving = { transform: "", willChange: "" };
  const stopMoving = capped.add({ style: moving, cols: 1024, w: 1, phase: 0, rowOffset: 0 });
  const first = moving.transform;
  expect(first).toBe("translate3d(0px, 0px, 0)");
  await waitFor(() => moving.transform !== first, 2000, "at-cap sheet on capped clock to animate (ticks ran)", 2);
  expect(still.transform, "capped sheet held frame 0 across landed ticks").toBe("translate3d(0px, 0px, 0)");
  stopMoving();
  stopStill();
  expect(stepInterpolation(1025, 10, 3)).toEqual({ inputRange: [0, 1], outputRange: [0, 0] });
});

test("createSpriteClock paints the scalar (tick+phase)%cols sequence frame for frame", async () => {
  // Proof owed by the fast clock (precomputed frames[] + per-entry +1 step, client/art.tsx
  // normalize/step): every painted transform must be byte-identical to the scalar reference
  // frameTransform(((tick % cols) + (phase % cols) + cols) % cols, w, rowOffset) at the same
  // tick count, for negative and huge phases too. Single-frame pins (initial paint, one tick)
  // pass a clock that steps +1 from a wrong start or re-bases on the wrong residue; this
  // sequence fails on either. The >1024 cap is a documented divergence from the scalar form
  // (pinned separately above), so it stays out of this reference.
  const clock = createSpriteClock(2);
  const cases: { cols: number; phase: number; w: number; rowOffset: number }[] = [
    { cols: 4, phase: 0, w: 32, rowOffset: 0 },
    { cols: 4, phase: 2, w: 32, rowOffset: 48 },
    { cols: 5, phase: -1, w: 10, rowOffset: 7 },
    { cols: 3, phase: 1e16, w: 10, rowOffset: 0 },
    { cols: 2, phase: 7, w: 16, rowOffset: 3 },
  ];
  const scalarFrame = (c: (typeof cases)[number], tick: number) =>
    frameTransform((((tick % c.cols) + (c.phase % c.cols) + c.cols) % c.cols), c.w, c.rowOffset);
  const paints: string[][] = cases.map(() => []);
  const stops = cases.map((c, i) => {
    let current = "";
    const style = {
      get transform() { return current; },
      set transform(v: string) { current = v; paints[i]!.push(v); },
      willChange: "",
    };
    return clock.add({ style, cols: c.cols, w: c.w, phase: c.phase, rowOffset: c.rowOffset });
  });
  // add() paints the tick-0 frame per target; the clock ticks after that at 2 ms.
  for (let i = 0; i < cases.length; i++) expect(paints[i], `tick 0 case ${i}`).toEqual([scalarFrame(cases[i]!, 0)]);
  // Wait until every target has painted through tick 5 (add paint + 5 ticks), then stop
  // before tick 6 can land an extra paint between stopping one target and the next.
  await waitFor(() => paints.every((p) => p.length >= 6), 2000, "sprite clock to paint 6 frames per target", 2);
  for (const stop of stops) stop();
  for (let i = 0; i < cases.length; i++) {
    const got = paints[i]!.slice(0, 6);
    expect(got, `case ${i} cols=${cases[i]!.cols} phase=${cases[i]!.phase}`).toEqual(
      [0, 1, 2, 3, 4, 5].map((t) => scalarFrame(cases[i]!, t)),
    );
  }
});

test("seen serializer writes JSON-escaped keys byte-identical to the spread+map form", async () => {
  // Proof owed by serializeSeen (server/seen.ts, replacing the spread+map form): the
  // persisted file must parse back to the same map AND equal the old form's bytes for
  // keys needing JSON escaping (quote, backslash, control char, non-ASCII). A serializer
  // interpolating keys raw passes plain agy:/paseo: ids and corrupts these on disk.
  const { seenStore } = await import("../server/seen");
  const { join } = await import("node:path");
  const { readFileSync, unlinkSync } = await import("node:fs");
  const path = join(import.meta.dir, "..", ".scratch", `seen-ser-${Date.now()}-${Math.random()}.json`);
  // Remove the probe file when done: this test writes one bare file per run
  // into .scratch/ (not a scratchRoot dir sweepScratch tracks), so without
  // this every local run leaks one seen-ser-*.json forever.
  const cleanup = () => {
    try {
      unlinkSync(path);
    } catch {
      // Already gone (never flushed): decides nothing.
    }
  };
  // Short timings: this test proves serializer bytes, not the production
  // flush window (1 s), which cost its poll ~1 s.
  const s = seenStore(path, { flushMs: 20 });
  const entries: [string, number][] = [
    ['agy:quote"key', 3],
    ["agy:back\\slash", 5],
    ["agy:tab\tkey", 7],
    ["agy:caf\u00e9", 11],
    ["paseo:/plain/path", 13],
  ];
  for (const [k, v] of entries) s.mark(k, v);
  // First mark persists at once; later advances coalesce behind the flush timer,
  // so poll on the work (all five keys on disk) instead of a fixed sleep. The flush
  // window is ~1 s: a 2 ms poll read+parsed the file ~500 times for no verdict gain
  // (the condition is monotone once flushed), so poll at 25 ms instead.
  await waitFor(() => {
    try {
      const onDisk = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
      return entries.every(([k, v]) => onDisk[k] === v);
    } catch {
      return false;
    }
  }, 3000, "seen serializer flush of all five keys", 25);
  const text = readFileSync(path, "utf8");
  const oldForm = `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${v}`).join(",")}}`;
  try {
    expect(text).toBe(oldForm);
    expect(JSON.parse(text)).toEqual(Object.fromEntries(entries));
  } finally {
    cleanup();
  }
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
  await waitFor(() => a.transform !== initialA, 1000, "sprite clock tick to move a subscribed target", 2);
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

test("createSpriteClock: a throwing style setter cannot strand registration, leak the timer, or starve later targets", async () => {
  // A dead node's setter throwing mid-registration used to leave a zombie
  // entry (size 1, no timer, no release handle); throwing in release() left
  // the interval running over an empty map forever; throwing in step()
  // skipped every later target that tick and every tick after (snapshot
  // order), escaping the interval callback as an unhandled error.
  const clock = createSpriteClock(5);
  let failSet = false;
  let cur = "";
  const bad = {
    get transform() { return cur; },
    set transform(v: string) { if (failSet) throw new Error("dead node"); cur = v; },
    willChange: "",
  };
  failSet = true;
  expect(() => clock.add({ style: bad, cols: 2, w: 10, phase: 0, rowOffset: 0 })).toThrow("dead node");
  expect(clock.size()).toBe(0);
  expect(clock.running()).toBe(false);
  failSet = false;
  const stopBad = clock.add({ style: bad, cols: 2, w: 10, phase: 0, rowOffset: 0 });
  const good = { transform: "", willChange: "" };
  const stopGood = clock.add({ style: good, cols: 2, w: 10, phase: 0, rowOffset: 0 });
  // Throwing ticks: the good target registered after the bad one still paints.
  failSet = true;
  const goodBefore = good.transform;
  await waitFor(() => good.transform !== goodBefore, 1000, "good target to paint past a throwing sibling", 2);
  failSet = false;
  // Throwing release: registration and timer bookkeeping still complete.
  failSet = true;
  expect(() => stopBad()).not.toThrow();
  expect(clock.size()).toBe(1);
  expect(clock.running()).toBe(true);
  failSet = false;
  stopGood();
  expect(clock.size()).toBe(0);
  expect(clock.running()).toBe(false);
});

test("prefetchArt: a reentrant call from inside assets() joins the in-flight fetch instead of duplicating it", async () => {
  // Registration used to happen after assets() was invoked, whose synchronous
  // prefix runs before the first await: a fetch triggered reentrantly during
  // that prefix saw no in-flight entry and put the same sheets on the wire twice.
  const { prefetchArt } = await import("../client/art");
  const cache = new Map<string, unknown>();
  const client = {
    getQueryData: (k: readonly string[]) => cache.get(k[1]!),
    setQueryData: (k: readonly string[], v: unknown) => { cache.set(k[1]!, v); },
    setQueryDefaults: () => {},
  } as never;
  let calls = 0;
  let inner: Promise<void> | null = null;
  const sheet = { uri: "x", rows: 1, cols: 1, frameW: 1, frameH: 1 } as never;
  const assets = async () => {
    calls++;
    if (calls === 1) inner = prefetchArt(client, assets, ["bubbles"]);
    return { images: { bubbles: sheet } };
  };
  await prefetchArt(client, assets, ["bubbles"]);
  await inner;
  expect(calls).toBe(1);
  expect(cache.get("bubbles")).toBe(sheet);
});

test("fetchSheets: concurrent callers join the in-flight fetch per sheet; a failure retries clean", async () => {
  // useArt's query and a hover prefetch can ask for the same roster sheets at
  // once: the overlapping name joins the live fetch, only the uncovered
  // remainder goes on the wire a second time. Before this shared helper the
  // two paths kept separate registries and re-sent the sheets (8–14 KB each).
  const { fetchSheets } = await import("../client/art");
  const cache = new Map<string, unknown>();
  const client = {
    getQueryData: (k: readonly string[]) => cache.get(k[1]!),
    setQueryData: (k: readonly string[], v: unknown) => { cache.set(k[1]!, v); },
    setQueryDefaults: () => {},
  } as never;
  const sheet = { uri: "x", rows: 1, cols: 1, frameW: 1, frameH: 1 } as never;
  const sent: string[][] = [];
  // Gated on an explicit release, not Bun.sleep(5): a fixed wall sleep lets a
  // fast/loaded runner sequence the two calls instead of overlapping them,
  // so `sent` could read as deduped (or split) by timing, not by the join.
  // Holding only the first fetch until both callers have issued makes the
  // overlap a work fact on any load (sent entry implies in-flight
  // registration); the verdict below is then order/count, not time.
  let releaseFetch: () => void = () => {};
  const fetchGate = new Promise<void>((resolve) => { releaseFetch = resolve; });
  const assets = async (input: { sheets?: string[] }) => {
    sent.push([...(input.sheets ?? [])]);
    if (sent.length === 1) await fetchGate;
    const images: Record<string, unknown> = {};
    for (const n of input.sheets ?? []) images[n] = sheet;
    return { images } as never;
  };
  const first = fetchSheets(client, assets as never, ["mage"]);
  // A waitFor timeout must fail this test, not be swallowed: the old
  // `.catch(() => { releaseFetch(); })` released the gate and let the
  // assertions below judge a run whose first fetch never registered —
  // `sent` could then read as deduped by timing, not by the join (§4:
  // a case that never reaches the compared work must be refused).
  // Release the gate in a finally so a timed-out run still unwinds, but
  // rethrow so the verdict stays a failure, exactly as watch.test.ts
  // rethrows its waitFor timeouts with the observed counts.
  const both = (async () => {
    try {
      await waitFor(() => sent.length === 1, 5_000, "first fetchSheets call to register mage in flight", 1);
    } catch (e) {
      releaseFetch();
      throw new Error(`first fetchSheets call never registered in flight (sent=${JSON.stringify(sent)}): ${e}`);
    }
    const joined = Promise.all([first, fetchSheets(client, assets as never, ["mage", "bubbles"])]);
    // Both callers have issued their wire fetch (or joined) before release:
    // wait for two sends or a tick proving the second joined the first.
    try {
      await waitFor(() => sent.length >= 2 || (sent.length >= 1 && cache.get("bubbles") === sheet), 2000, "second fetchSheets caller to issue or join", 2);
    } catch (e) {
      releaseFetch();
      throw new Error(`second fetchSheets caller never issued or joined (sent=${JSON.stringify(sent)}): ${e}`);
    }
    releaseFetch();
    return joined;
  })();
  await both;
  expect(sent).toEqual([["mage"], ["bubbles"]]);
  expect(cache.get("mage")).toBe(sheet);
  expect(cache.get("bubbles")).toBe(sheet);
  // A failed fetch registers nothing: the next caller retries the same sheet.
  let fail = true;
  const flaky = async (input: { sheets?: string[] }) => {
    if (fail) throw new Error("boom");
    const images: Record<string, unknown> = {};
    for (const n of input.sheets ?? []) images[n] = sheet;
    return { images } as never;
  };
  await expect(fetchSheets(client, flaky as never, ["rogue"])).rejects.toThrow("boom");
  fail = false;
  await fetchSheets(client, flaky as never, ["rogue"]);
  expect(cache.get("rogue")).toBe(sheet);
});

test("a fetched sheet outlives the client's default gcTime", async () => {
  const { QueryClient } = await import("@tanstack/query-core");
  const { fetchSheets } = await import("../client/art");
  const client = new QueryClient({ defaultOptions: { queries: { gcTime: 0 } } });
  const sheet = { uri: "x", rows: 1, cols: 1, frameW: 1, frameH: 1 };
  client.setQueryData(["other"], 1);
  await fetchSheets(client as never, async () => ({ images: { mage: sheet } }), ["mage"]);
  await waitFor(() => client.getQueryData(["other"]) === undefined, 2000, "default gc to drop an unobserved entry", 1);
  await Bun.sleep(5);
  expect(client.getQueryData(["swarm.sheet", "mage"])).toEqual(sheet);
});

// useSheet/useBeds are the only exported art hooks with no test naming them
// (fetchSheets beneath them is pinned above): a beds filter that stopped
// deduping, a NUL key that collapsed ["camp","inn"] onto ["camp,inn"], or a
// useSheet queryFn returning a stale cached sheet for another name would
// serve the wrong backdrop/sheet with every existing test green. Pin the
// query wiring the hooks declare (key, enabled gate, wire filter) and run
// their queryFns against a stub RPC + cache, as the useKeys tests call hooks
// directly with mocked react.
test("useSheet and useBeds wire their query keys, enabled gates and wire filters", async () => {
  const { mock } = await import("bun:test");
  const queries: { queryKey: readonly string[]; enabled?: boolean; queryFn: () => Promise<unknown> }[] = [];
  const cache = new Map<string, unknown>();
  const client = {
    getQueryData: (k: readonly string[]) => cache.get(k[1]!),
    setQueryData: (k: readonly string[], v: unknown) => { cache.set(k[1]!, v); },
    setQueryDefaults: () => {},
  };
  const chest = { uri: "chest-uri" } as never;
  const camp = { uri: "camp-uri" } as never;
  const inn = { uri: "inn-uri" } as never;
  const sheetCalls: { sheets?: string[] }[] = [];
  const bedCalls: { beds?: string[] }[] = [];
  mock.module("react", () => ({
    useMemo: (create: () => unknown) => create(),
    useContext: () => null,
    useRef: (init: unknown) => ({ current: init }),
    useEffect: () => {},
    useLayoutEffect: () => {},
    useState: (init: unknown) => [init, () => {}],
    useSyncExternalStore: () => undefined,
    createContext: () => ({ Provider: () => null }),
    memo: (fn: unknown) => fn,
  }));
  mock.module("react-native", () => reactNativeStub);
  mock.module("@tanstack/react-query", () => ({
    useQuery: (opts: { queryKey: readonly string[]; enabled?: boolean; queryFn: () => Promise<unknown> }) => {
      queries.push(opts);
      return { data: undefined };
    },
    useQueryClient: () => client,
  }));
  mock.module("@getpaseo/plugin/client", () => ({
    useRpc: (contract: { name?: string }) => async (input: never) => {
      if (contract?.name === "swarm.beds") {
        bedCalls.push(input as { beds?: string[] });
        const wanted = (input as { beds?: string[] }).beds ?? ["camp", "inn"];
        return { images: Object.fromEntries(wanted.map((n) => [n, n === "camp" ? camp : inn])) };
      }
      sheetCalls.push(input as { sheets?: string[] });
      const wanted = (input as { sheets?: string[] }).sheets ?? [];
      return { images: Object.fromEntries(wanted.map((n) => [n, n === "chest" ? chest : { uri: n }])) };
    },
    useActionScope: () => null,
    useSubscription: () => ({ status: "closed" }),
    useQuery: () => ({}),
    useMutation: () => ({}),
    useQueryClient: () => client,
  }));
  try {
    const { useArt, useSheet, useBeds, Sprite } = await import(`../client/art?hooks=${Date.now()}${Math.random()}`);
    // useArt: a class still loading must not take the loaded ones off the screen.
    expect(useArt(true, ["mage"])).toBeUndefined();
    cache.set("mage", chest);
    expect(useArt(true, ["mage", "rogue"])).toEqual({ mage: chest });
    expect(useArt(false, ["mage"])).toBeUndefined();
    cache.delete("mage");
    // Pixelated scaling goes on the sprite's box: react-native-web's <img> is hidden, its background div paints.
    const el = Sprite({ sheet: { uri: "x", rows: 1, cols: 1, frameW: 1, frameH: 1 }, height: 10 }) as { props: { ref: (node: unknown) => void } };
    const hidden = { style: {} };
    const box = { style: {} as { imageRendering?: string }, querySelector: () => hidden };
    el.props.ref(box);
    expect(box.style.imageRendering).toBe("pixelated");
    // useSheet: gated off, the query must not be enabled (no wire fetch).
    useSheet("chest", false);
    expect(queries.at(-1)).toMatchObject({ queryKey: ["swarm.sheet", "chest"], enabled: false });
    // Enabled: queryFn fetches exactly [name] and returns the cached sheet.
    useSheet("chest", true);
    const sheetQuery = queries.at(-1)!;
    expect(sheetQuery).toMatchObject({ queryKey: ["swarm.sheet", "chest"], enabled: true });
    expect(await sheetQuery.queryFn()).toBe(chest);
    expect(sheetCalls).toEqual([{ sheets: ["chest"] }]);
    expect(cache.get("chest")).toBe(chest);
    // useBeds: deduped + sorted on the wire, NUL key so ["camp","inn"] cannot
    // collide with a single bed literally named "camp,inn".
    useBeds(true, ["inn", "camp", "inn"]);
    const bedsQuery = queries.at(-1)!;
    expect(bedsQuery.queryKey).toEqual(["swarm.beds", "camp\0inn"]);
    expect(bedsQuery.enabled).toBe(true);
    // queryFn is the raw RPC (the hook unwraps .images on render).
    expect(await bedsQuery.queryFn()).toEqual({ images: { camp, inn } });
    expect(bedCalls).toEqual([{ beds: ["camp", "inn"] }]);
    useBeds(true, ["camp,inn"]);
    expect(queries.at(-1)!.queryKey).toEqual(["swarm.beds", "camp,inn"]);
    expect(queries.at(-1)!.queryKey).not.toEqual(bedsQuery.queryKey);
    // Empty beds: bed filter omitted (server default lane), not an empty list.
    bedCalls.length = 0;
    useBeds(true, []);
    expect(queries.at(-1)!.queryKey).toEqual(["swarm.beds", ""]);
    await queries.at(-1)!.queryFn();
    expect(bedCalls).toEqual([{}]);
    // Gated off: disabled verbatim.
    useBeds(false, ["camp"]);
    expect(queries.at(-1)).toMatchObject({ queryKey: ["swarm.beds", "camp"], enabled: false });
  } finally {
    mock.module("@tanstack/react-query", () => ({ useQuery: () => ({ data: undefined }), useQueryClient: () => ({}) }));
    mock.module("@getpaseo/plugin/client", () => pluginClientStub);
  }
});

test("BEDS backdrops are the exact nearest-neighbour halving of their source PNGs", async () => {
  // The halved embed is a speed/size optimization: its proof is pixel-exact equality with an
  // independent halving of the kept source, not a size or dimension check (a shifted, scrambled
  // or truncated halving passes those and ships a wrong backdrop). Palette passes through.
  const { BEDS } = await import("../server/art");
  const pngChunks = (bytes: Buffer) => {
    const out: { type: string; data: Buffer }[] = [];
    for (let i = 8; i + 12 <= bytes.length; ) {
      const len = bytes.readUInt32BE(i);
      const type = bytes.toString("ascii", i + 4, i + 8);
      out.push({ type, data: bytes.subarray(i + 8, i + 8 + len) });
      i += 12 + len;
      if (type === "IEND") break;
    }
    return out;
  };
  const raster = (bytes: Buffer) => inflateSync(Buffer.concat(pngChunks(bytes).filter((c) => c.type === "IDAT").map((c) => c.data)));
  for (const name of ["camp", "inn"] as const) {
    const source = readFileSync(join(import.meta.dir, "..", "assets", "art", `${name}.png`));
    const width = source.readUInt32BE(16);
    const height = source.readUInt32BE(20);
    const embedded = Buffer.from(BEDS[name]!.uri.slice("data:image/png;base64,".length), "base64");
    expect([embedded.readUInt32BE(16), embedded.readUInt32BE(20)], name).toEqual([width / 2, height / 2]);
    const chunk = (bytes: Buffer, type: string) => pngChunks(bytes).find((c) => c.type === type)?.data;
    expect(chunk(embedded, "PLTE")!.equals(chunk(source, "PLTE")!), name).toBe(true);
    // Every non-IDAT/IEND chunk of the source survives (tRNS and friends), in order,
    // except the volatile set (tIME + tEXt/iTXt/zTXt): embed-art strips encoder
    // wall-clock/host text so identical pixels embed identically
    // (see halvePalettedPng in scripts/embed-art.ts).
    const VOLATILE = new Set(["tIME", "tEXt", "iTXt", "zTXt"]);
    const kept = (b: Buffer) => pngChunks(b).filter((c) => c.type !== "IDAT" && c.type !== "IEND" && !VOLATILE.has(c.type)).map((c) => c.type);
    expect(pngChunks(embedded).some((c) => VOLATILE.has(c.type)), name).toBe(false);
    expect(kept(embedded), name).toEqual(kept(source));
    const srcRaw = raster(source);
    // The reference below indexes srcRaw by source geometry: a short scanline stream (or a
    // filter byte it never checks) would read undefined and the halving could still compare
    // wrong only by luck. Pin the exact raster length and every row's filter byte first.
    expect(srcRaw.length, name).toBe((width + 1) * height);
    expect(raster(embedded).length, name).toBe((width / 2 + 1) * (height / 2));
    const stride = width + 1;
    const expected = Buffer.alloc((width / 2 + 1) * (height / 2));
    for (let y = 0; y < height / 2; y++) {
      expect(srcRaw[y * 2 * stride], name).toBe(0);
      const dst = y * (width / 2 + 1);
      expected[dst] = 0;
      for (let x = 0; x < width / 2; x++) expected[dst + 1 + x] = srcRaw[y * 2 * stride + 1 + x * 2]!;
    }
    expect(raster(embedded).equals(expected), name).toBe(true);
    expect([BEDS[name]!.frameW, BEDS[name]!.frameH], name).toEqual([width / 2, height / 2]);
  }
});

test("every embedded sheet has its palette and transparency before the image data, as PNG requires", async () => {
  const { ART, BEDS } = await import("../server/art");
  let transparent = 0;
  for (const [name, { uri }] of [...Object.entries(ART), ...Object.entries(BEDS)]) {
    const png = Buffer.from(uri.slice(uri.indexOf(",") + 1), "base64");
    const types: string[] = [];
    for (let i = 8; i < png.length; i += 12 + png.readUInt32BE(i)) types.push(png.toString("latin1", i + 4, i + 8));
    expect(types.slice(types.indexOf("IDAT")), name).toEqual(["IDAT", "IEND"]);
    if (types.includes("tRNS")) transparent++;
  }
  expect(transparent).toBeGreaterThan(0);
});

test("GuardedMap: a pruned key's stale in-flight write cannot resurrect it after a new claim", async () => {
  const { GuardedMap } = await import("../server/paseo-watch");
  const map = new GuardedMap<string, string>();
  const stale = map.claim("a");
  expect(map.delete("a")).toBe(false);
  const fresh = map.claim("a");
  // Stale fetch settling after prune + a fresh claim must not write over / resurrect.
  expect(map.setIfCurrent("a", "stale", stale)).toBe(false);
  expect(map.get("a")).toBeUndefined();
  expect(map.setIfCurrent("a", "fresh", fresh)).toBe(true);
  expect(map.get("a")).toBe("fresh");
  // And a delete with no in-flight claim still removes the value.
  expect(map.delete("a")).toBe(true);
  expect(map.has("a")).toBe(false);
});

test("every embedded sheet is the exact nearest-neighbour halving of its source PNG", async () => {
  // Same proof as the BEDS test above, over ART: embedded raster must equal an
  // independent halving of the source — dropping each odd frame's trailing
  // column only when it is all palette index 0 (transparent), refusing opaque.
  const { ART } = await import("../server/art");
  const pngChunks = (bytes: Buffer) => {
    const out: { type: string; data: Buffer }[] = [];
    for (let i = 8; i + 12 <= bytes.length; ) {
      const len = bytes.readUInt32BE(i);
      const type = bytes.toString("ascii", i + 4, i + 8);
      out.push({ type, data: bytes.subarray(i + 8, i + 8 + len) });
      i += 12 + len;
      if (type === "IEND") break;
    }
    return out;
  };
  const raster = (bytes: Buffer) => inflateSync(Buffer.concat(pngChunks(bytes).filter((c) => c.type === "IDAT").map((c) => c.data)));
  const VOLATILE = new Set(["tIME", "tEXt", "iTXt", "zTXt"]);
  const grids = JSON.parse(readFileSync(join(import.meta.dir, "..", "assets", "art", "sheets.json"), "utf8")) as Record<string, [number, number]>;
  for (const file of readdirSync(join(import.meta.dir, "..", "assets", "art")).filter((f) => f.endsWith(".png")).sort((a, b) => (a < b ? -1 : 1))) {
    const name = file.slice(0, -4);
    if (name === "camp" || name === "inn") continue;
    const source = readFileSync(join(import.meta.dir, "..", "assets", "art", file));
    const width = source.readUInt32BE(16);
    const height = source.readUInt32BE(20);
    const [rows, cols] = grids[name] ?? [1, 1];
    const embedded = Buffer.from(ART[name]!.uri.slice("data:image/png;base64,".length), "base64");
    const srcRaw = raster(source);
    expect(srcRaw.length, name).toBe((width + 1) * height);
    const stride = width + 1;
    const frameW = width / cols;
    const odd = frameW % 2 === 1;
    // Reference raster: trim the trailing column of odd frames (all index 0), then halve.
    let refW = width;
    let refRaw = srcRaw;
    if (odd) {
      refW = width - cols;
      refRaw = Buffer.alloc((refW + 1) * height);
      for (let y = 0; y < height; y++) {
        expect(srcRaw[y * stride], name).toBe(0);
        const out = y * (refW + 1);
        refRaw[out] = 0;
        for (let f = 0; f < cols; f++) {
          expect(srcRaw[y * stride + 1 + f * frameW + frameW - 1], `${name} trailing column opaque`).toBe(0);
          srcRaw.copy(refRaw, out + 1 + f * (frameW - 1), y * stride + 1 + f * frameW, y * stride + 1 + f * frameW + frameW - 1);
        }
      }
    }
    const refStride = refW + 1;
    const expected = Buffer.alloc((refW / 2 + 1) * (height / 2));
    for (let y = 0; y < height / 2; y++) {
      expect(refRaw[y * 2 * refStride], name).toBe(0);
      const dst = y * (refW / 2 + 1);
      expected[dst] = 0;
      for (let x = 0; x < refW / 2; x++) expected[dst + 1 + x] = refRaw[y * 2 * refStride + 1 + x * 2]!;
    }
    expect(raster(embedded).equals(expected), name).toBe(true);
    expect([embedded.readUInt32BE(16), embedded.readUInt32BE(20)], name).toEqual([refW / 2, height / 2]);
    expect([ART[name]!.frameW, ART[name]!.frameH], name).toEqual([refW / 2 / cols, height / 2 / rows]);
    const keptTypes = (b: Buffer) => pngChunks(b).filter((c) => c.type !== "IDAT" && c.type !== "IEND" && !VOLATILE.has(c.type)).map((c) => c.type);
    expect(keptTypes(embedded), name).toEqual(keptTypes(source));
    const chunk = (bytes: Buffer, type: string) => pngChunks(bytes).find((c) => c.type === type)?.data;
    expect(chunk(embedded, "PLTE")!.equals(chunk(source, "PLTE")!), name).toBe(true);
  }
});

test("postStats counts equal the per-member reference including @all, dups and outsiders", async () => {
  const { postStats } = await import("../client/members");
  const { calls } = await import("../shared/replay");
  const member = (name: string) => ({ name }) as never;
  const post = (from: string, to: string[], via: string[], all: boolean) =>
    ({ seq: 0, from, to, via, all, text: "", brief: false, channel: "", time: "" }) as never;
  const reference = (members: readonly { name: string }[], posts: readonly never[]) => {
    const out = new Map<string, number>();
    for (const name of new Set(members.map((m) => m.name))) {
      let n = 0;
      for (const p of posts as readonly { from: string; to: string[]; via: string[]; all: boolean }[]) {
        if (p.from === name || calls(p as never, name)) n++;
      }
      out.set(name, n);
    }
    return out;
  };
  const cases: [string[], ReturnType<typeof post>[]][] = [
    [[], [post("a", ["b"], [], true)]],
    [["a", "b", "c"], []],
    [["a", "b", "c"], [post("a", ["a", "b"], ["b"], true), post("a", ["b"], ["b"], false), post("b", [], [], true)]],
    [["a", "a", "b"], [post("outsider", ["a"], [], true), post("outsider", ["outsider", "b"], [], false)]],
    [["lead"], [post("lead", ["lead", "lead"], ["lead"], false)]],
  ];
  for (const [names, posts] of cases) {
    const members = names.map(member);
    expect([...postStats(members, posts).counts]).toEqual([...reference(members, posts)]);
  }
});

test("memberListRows preserves order: headings, members, retired toggle, retired", async () => {
  const { memberListRows, memberListRowKey } = await import("../client/members");
  const m = (name: string) => ({ name }) as never;
  const sections: [string, never[]][] = [
    ["Needs attention", [m("a")]],
    ["Active", []],
    ["Standing by", [m("b"), m("c")]],
    ["Narrators and monitors", []],
  ];
  const retired: never[] = [m("z")];
  const opened = memberListRows(sections, retired, true);
  expect(opened.map(memberListRowKey)).toEqual(["h:Needs attention", "m:a", "h:Standing by", "m:b", "m:c", "retired-toggle", "m:z"]);
  expect(opened[0]).toEqual({ kind: "heading", label: "Needs attention", count: 1 });
  expect(opened[5]).toEqual({ kind: "retired-toggle", count: 1 });
  expect(memberListRows(sections, retired, false).map(memberListRowKey)).toEqual(["h:Needs attention", "m:a", "h:Standing by", "m:b", "m:c", "retired-toggle"]);
  expect(memberListRows(sections, [], true).map(memberListRowKey)).toEqual(["h:Needs attention", "m:a", "h:Standing by", "m:b", "m:c"]);
  expect(memberListRows([], [], true)).toEqual([]);
});

// SIMD-review lane equivalence (auto-fix, test-only): headingRow's 64-entry
// cache (client/members.tsx) shares one frozen row per label+count and evicts
// oldest-first past the cap so dynamic labels cannot grow it without bound
// for the life of the process. The watch.test.ts sharing pin never fills the
// cache, so dropping the eviction loop (unbounded growth) or evicting in the
// wrong order passed it while a long-lived process leaked one entry per
// distinct label. Fill past the cap with fresh labels: the oldest label must
// re-mint (a fresh, still equal and frozen row), a recent label must still
// hit the shared row, and every re-minted row still equals the scalar
// {kind,label,count} form. Labels are fresh per run so earlier tests that
// already cached the four shipped labels cannot shift the eviction point.
test("memberListRows heading cache evicts oldest-first past its 64-entry cap", async () => {
  const { memberListRows } = await import("../client/members");
  const m = (name: string) => ({ name }) as never;
  const tick = `${Date.now()}${Math.random()}`;
  const heading = (label: string, count = 1) =>
    memberListRows([[label, Array.from({ length: count }, (_, i) => m(`${label}-${i}`))]] as never, [], true)[0]!;
  const scalar = (label: string, count = 1) => ({ kind: "heading" as const, label, count });
  const firstLabel = `evict-first-${tick}`;
  const first = heading(firstLabel);
  expect(first).toEqual(scalar(firstLabel));
  expect(heading(firstLabel)).toBe(first);
  // Fill distinct labels well past the 64 cap (each is its own cache entry).
  const fillLabels: string[] = [];
  for (let i = 0; i < 72; i++) {
    const label = `evict-fill-${tick}-${i}`;
    fillLabels.push(label);
    expect(heading(label)).toEqual(scalar(label));
  }
  // Oldest-first eviction: the first label is gone, so it re-mints a fresh
  // (not shared) row that still equals the scalar form and is frozen.
  const reminted = heading(firstLabel);
  expect(reminted).toEqual(scalar(firstLabel));
  expect(reminted).not.toBe(first);
  expect(Object.isFrozen(reminted)).toBe(true);
  // Recent labels survive: the last filled label still hits its shared row.
  const lastLabel = fillLabels.at(-1)!;
  const last = heading(lastLabel);
  expect(heading(lastLabel)).toBe(last);
  // A count change on an evicted label mints the scalar row for the new count.
  expect(heading(firstLabel, 3)).toEqual(scalar(firstLabel, 3));
});

test("waitFor refuses a non-finite timeout instead of polling forever", async () => {
  const { waitFor } = await import("./scratch");
  await expect(waitFor(() => false, Number.POSITIVE_INFINITY)).rejects.toThrow("finite");
  await expect(waitFor(() => false, Number.NaN)).rejects.toThrow("finite");
  await expect(waitFor(() => false, -1)).rejects.toThrow("finite");
  // Finite but absurd: 1e308 / MAX_SAFE_INTEGER make the deadline unreachable, so the gate
  // would hang forever instead of failing — refuse them like the non-finite bounds.
  await expect(waitFor(() => false, 1e308)).rejects.toThrow("finite");
  await expect(waitFor(() => false, Number.MAX_SAFE_INTEGER)).rejects.toThrow("finite");
  await expect(waitFor(() => true, 0)).resolves.toBeUndefined();
  // A false condition still times out: the gate must fail, not pass on a never-true wait.
  await expect(waitFor(() => false, 20)).rejects.toThrow("Timed out");
  // Planted backward wall-clock step: a Date.now() deadline recedes by the step and a false
  // condition polls ~forever instead of failing (reproduced before the monotonic fix: still
  // pending 500 ms real on a 50 ms bound after a 1 h step back). performance.now must reject.
  const realNow = Date.now;
  try {
    let stepped = false;
    const cond = () => {
      if (!stepped) { stepped = true; Date.now = () => realNow() - 3_600_000; }
      return false;
    };
    await expect(waitFor(cond, 50)).rejects.toThrow("Timed out");
  } finally {
    Date.now = realNow;
  }
});

test("buildPaseoSwarm: distinct native calls stripping to one name keep distinct members", async () => {
  const { buildPaseoSwarm } = await import("../server/paseo");
  const agent = (id: string) => ({ id, provider: "p", model: null, title: id, status: "idle", labels: {}, workspace: "w" });
  const call = (callId: string, kind: string, description: string, log: string, timestamp: string) => ({
    item: { type: "tool_call", callId, name: "Task", status: "completed", detail: { type: "sub_agent", subAgentType: kind, description, log } },
    timestamp,
  });
  const timelines = new Map([["r000001", [
    call("aaa-1234", "A B", "first", "r1", "2026-12-10T10:00:00Z"),
    call("bbb-1234", "AB", "second", "r2", "2026-12-10T10:01:00Z"),
  ]]]);
  const s = buildPaseoSwarm(agent("r000001") as never, [agent("r000001")] as never, timelines);
  // Both strip to AB-1234 under kind+last4; the second must widen, not merge into the first
  // member (which would drop its distinct last post and brief).
  expect(new Set(s.members.map((m) => m.name)).size).toBe(s.members.length);
  expect(s.members.map((m) => m.last)).toEqual(["second", "[completed] r1", "[completed] r2"]);
  expect(s.posts.map((p) => `${p.from}>${p.to.join(",")} ${p.text}`)).toEqual([
    "p-r00000>AB-1234 first",
    "AB-1234>p-r00000 [completed] r1",
    "p-r00000>AB-bbb-1234 second",
    "AB-bbb-1234>p-r00000 [completed] r2",
  ]);
  // Uncontended names keep the short form existing boards already carry.
  const solo = new Map([["r000001", [call("only-9999", "Explore", "x", "r", "2026-12-10T10:00:00Z")]]]);
  expect(buildPaseoSwarm(agent("r000001") as never, [agent("r000001")] as never, solo).members.map((m) => m.name)).toEqual(["p-r00000", "Explore-9999"]);
});

test("buildPaseoSwarm post order: parsed instants, text fallback, stable ties (parse-once sort)", async () => {
  const { buildPaseoSwarm } = await import("../server/paseo");
  const agent = (id: string) => ({ id, provider: "p", model: null, title: id, status: "idle", labels: {}, workspace: "w" });
  const msg = (text: string, timestamp: string) => ({ item: { type: "user_message", text }, timestamp });
  // Mixed offset spellings (09:00+02:00 = 07:00Z, before 08:00Z despite text order),
  // duplicate stamps (stable: input order kept), an unparseable stamp, and an empty
  // stamp. Expected order computed by the transitive comparator production uses:
  // unparseable stamps first (text order among themselves, input order on equal
  // text), then parsed instants (input order on equal instants). The old per-pair
  // mixed fallback (parsed when both parse, text otherwise) is intransitive when
  // offset spellings make text and instant order disagree, so seqs followed input
  // order and depended on engine sort internals — not a contract (pinned
  // input-independently in tests/render.test.ts). The reference below states that
  // transitive rule directly, independently of production's parse-once
  // decorate-sort-undecorate shape, with explicit index tie-breaks for stability.
  const timelines = new Map([["r000001", [
    msg("zulu-08", "2026-12-10T08:00:00Z"),
    msg("plus2-09", "2026-12-10T09:00:00+02:00"),
    msg("zulu-08-dup", "2026-12-10T08:00:00Z"),
    msg("local-stamp", "local-stamp"),
    msg("empty-stamp", ""),
  ]]]);
  const s = buildPaseoSwarm(agent("r000001") as never, [agent("r000001")] as never, timelines);
  // The pre-optimization per-pair comparator was intransitive (finite/fallback
  // mixing), so its order tracked engine sort internals: the fixed order puts
  // unparsed stamps first by text, then parseable instants (see server/paseo.ts).
  const reference = (xs: { time: string; text: string }[]) =>
    [...xs]
      .map((x, i) => ({ x, i }))
      .sort((a, b) => {
        const xm = a.x.time ? Date.parse(a.x.time) : Number.NaN;
        const ym = b.x.time ? Date.parse(b.x.time) : Number.NaN;
        const xf = Number.isFinite(xm);
        const yf = Number.isFinite(ym);
        if (xf && yf) return xm - ym || a.i - b.i;
        if (xf !== yf) return xf ? 1 : -1;
        if (a.x.time !== b.x.time) return a.x.time < b.x.time ? -1 : 1;
        return a.i - b.i;
      })
      .map((d) => d.x);
  const raw = [
    { time: "2026-12-10T08:00:00Z", text: "zulu-08" },
    { time: "2026-12-10T09:00:00+02:00", text: "plus2-09" },
    { time: "2026-12-10T08:00:00Z", text: "zulu-08-dup" },
    { time: "local-stamp", text: "local-stamp" },
    { time: "", text: "empty-stamp" },
  ];
  expect(s.posts.map((p) => p.text)).toEqual(reference(raw).map((p) => p.text));
  // seq is dense 1..n in sorted order.
  expect(s.posts.map((p) => p.seq)).toEqual(
    s.posts.map((_, i) => i + 1),
  );
});

test("buildPaseoSwarm keeps only each turn's last chunk (deferred reply materialization)", async () => {
  const { buildPaseoSwarm } = await import("../server/paseo");
  const agent = (id: string) => ({ id, provider: "p", model: null, title: id, status: "idle", labels: {}, workspace: "w" });
  const chunk = (text: string, turnId: string, timestamp: string) => ({ item: { type: "assistant_message", text }, timestamp, turnId });
  // A turn streams many chunks under one turnId; only the last survives. The stamp-keyed
  // (no turnId) pair at one timestamp likewise keeps only its last chunk.
  const timelines = new Map([["r000001", [
    chunk("A-1", "A", "2026-12-10T10:00:00Z"),
    chunk("B-1", "B", "2026-12-10T10:01:00Z"),
    chunk("A-2", "A", "2026-12-10T10:02:00Z"),
    chunk("A-final", "A", "2026-12-10T10:03:00Z"),
    chunk("B-final", "B", "2026-12-10T10:04:00Z"),
    { item: { type: "assistant_message", text: "stamp-1" }, timestamp: "2026-12-10T10:05:00Z" },
    { item: { type: "assistant_message", text: "stamp-final" }, timestamp: "2026-12-10T10:05:00Z" },
  ]]]);
  const s = buildPaseoSwarm(agent("r000001") as never, [agent("r000001")] as never, timelines);
  expect(s.posts.map((p) => p.text)).toEqual(["A-final", "B-final", "stamp-final"]);
});

test("buildPaseoSwarm member last: a newer non-member post must not swallow an older member reply", async () => {
  const { buildPaseoSwarm, PARENT_LABEL: PL } = await import("../server/paseo");
  const agent = (id: string, labels: Record<string, string> = {}) => ({ id, provider: "p", model: null, title: id, status: "idle", labels, workspace: "w" });
  const msg = (type: string, text: string, timestamp: string) => ({ item: { type, text }, timestamp });
  const root = agent("r000001");
  const kid = agent("k000001", { [PL]: "r000001" });
  const timelines = new Map<string, unknown[]>([
    ["r000001", [
      msg("assistant_message", "root-reply", "2026-12-10T10:00:00Z"),
      msg("user_message", "hi root", "2026-12-10T11:00:00Z"),
    ]],
    ["k000001", [msg("assistant_message", "kid-reply", "2026-12-10T10:30:00Z")]],
  ]);
  const s = buildPaseoSwarm(root as never, [root, kid] as never, timelines as never);
  expect(s.posts.map((p) => p.from)).toEqual(["p-r00000", "p-k00000", "you"]);
  expect(s.members.map((m) => m.last)).toEqual(["root-reply", "kid-reply"]);
});

test("buildPaseoSwarm activity equals activityOf(entries) on every entry shape (single-pass label)", async () => {
  // The single-pass lastToolCall tracking is an optimization of activityOf's backward
  // findLast: its proof is equality with that reference on shapes where the two could
  // diverge — an unnamed/newer tool_call, a named one under whitespace-only text (the
  // pass `continue`s past text but must still track the call), a non-record item, and
  // a working agent with no named call at all.
  const { buildPaseoSwarm } = await import("../server/paseo");
  const { activityOf } = await import("../server/native");
  const agent = (status: string) => ({ id: "r000001", provider: "p", model: null, title: "r", status, labels: {}, workspace: "w" });
  const call = (name: unknown, detail?: Record<string, unknown>) => ({
    item: { type: "tool_call", ...(name === undefined ? {} : { name }), ...(detail ? { detail } : {}) },
    timestamp: "2026-12-10T10:00:00Z",
  });
  const msg = (text: string) => ({ item: { type: "assistant_message", text }, timestamp: "2026-12-10T10:01:00Z" });
  const read = { type: "read", filePath: "/w/b.ts" };
  const exec = { type: "exec", command: "make test" };
  const cases: unknown[][] = [
    [call("Read", read), call("Bash", exec), msg(" "), call(123)],
    [call("Read", read), call(undefined), msg("done")],
    [call("Read", read), { item: "tool_call", timestamp: "2026-12-10T10:02:00Z" } as never, msg("done")],
    [msg("only text")],
    [],
    [call("Read", read), call("Bash")],
  ];
  for (const entries of cases) {
    const timelines = new Map([["r000001", entries]]);
    const s = buildPaseoSwarm(agent("running") as never, [agent("running")] as never, timelines as never);
    expect(s.members[0]!.activity).toBe(activityOf(entries as never));
    // A non-working member never carries the label, whatever the timeline holds.
    const idle = buildPaseoSwarm(agent("idle") as never, [agent("idle")] as never, timelines as never);
    expect(idle.members[0]!.activity).toBe("");
  }
});

test("isStuck never flags an archived running agent (nextStuckAt already skips it)", async () => {
  // nextStuckAt skips archived agents, so the deadline that would move such an
  // agent to "stuck" never fires; isStuck flagging it anyway left a killed-state member
  // wearing a stuck alert the watch could never have scheduled a rebuild for.
  const { buildPaseoSwarm } = await import("../server/paseo");
  const { isStuck, nextStuckAt } = await import("./refs");
  const now = Date.parse("2026-12-10T12:00:00Z");
  const archived = { id: "x", provider: "p", model: null, title: "t", status: "running", labels: {}, updatedAt: "2026-12-10T10:00:00Z", archivedAt: "2026-12-10T11:00:00Z" };
  expect(isStuck(archived as never, now)).toBe(false);
  expect(await nextStuckAt([archived] as never, now)).toBeNull();
  const s = buildPaseoSwarm(archived as never, [archived] as never, new Map(), now);
  expect(s.members[0]!.state).toBe("killed");
  expect(s.members[0]!.alert).toBeNull();
  // The same agent unarchived is stuck, as before.
  const live = { ...archived, archivedAt: null };
  expect(isStuck(live as never, now)).toBe(true);
});

test("an archived agent raises neither an alert nor needs-you", async () => {
  const { buildPaseoSwarm } = await import("../server/paseo");
  const member = (over: object) => {
    const a = { id: "x", provider: "p", model: null, title: "t", status: "error", lastError: "429 quota", awaitsPermission: true, labels: {}, ...over };
    return buildPaseoSwarm(a, [a], new Map()).members[0]!;
  };
  expect(member({ archivedAt: "2026-12-10T11:00:00Z" })).toMatchObject({ state: "killed", alert: null, needsYou: false });
  expect(member({ archivedAt: null })).toMatchObject({ state: "waiting", alert: "quota", needsYou: true });
});

test("paseo stuck thresholds refuse fractional ms instead of flagging just-touched agents", async () => {
  // Epoch ms are integers (Date.now/Date.parse): a fractional stuckMs (0.5) used to flag an
  // agent touched 1 ms ago stuck and made nextStuckAt return a fractional deadline;
  // a fractional `now` crossed an integer threshold sub-ms early. Both fall back now,
  // matching timers.ts spanMs (see sources.test.ts for the same 0.5 case on the agy path).
  const { buildPaseoSwarm } = await import("../server/paseo");
  const { isStuck, nextStuckAt } = await import("./refs");
  const agent = (id: string, updatedAt: string) => ({ id, provider: "p", model: null, title: id, status: "running", labels: {}, updatedAt, archivedAt: null });
  const T0 = Date.parse("2026-12-10T10:00:00Z");
  const a = agent("x", "2026-12-10T10:00:00Z");
  expect(isStuck(a as never, T0 + 1, 0.5)).toBe(false);
  expect(isStuck(a as never, T0 + 601_000, 0.5)).toBe(true);
  expect(await nextStuckAt([a] as never, T0, 0.5)).toBe(T0 + 600_050);
  expect(buildPaseoSwarm(a as never, [a] as never, new Map(), T0 + 1, 0.5).members[0]!.alert).toBeNull();
  // Fractional now is rejected for the wall clock: against a year-3000 updatedAt it neither
  // crosses the threshold nor drops the deadline, while the adjacent integer now does.
  const future = agent("y", "3000-01-01T00:00:00Z");
  const U = Date.parse("3000-01-01T00:00:00Z");
  expect(isStuck(future as never, U + 600_000.5, 600_000)).toBe(false);
  expect(isStuck(future as never, U + 600_001, 600_000)).toBe(true);
  expect(await nextStuckAt([future] as never, U + 600_000.5, 600_000)).toBe(U + 600_050);
});

test("paseo stuck checks agree on pre-epoch stamps instead of skipping them via the -1 sentinel", async () => {
  // A valid pre-epoch updatedAt parses negative (1969-12-31T23:59:59.999Z is -1 exactly,
  // ...59Z is -1000). The old stuckInstants sentinel was -1 and both consumers excluded
  // every negative instant (`updated < 0` / `>= 0`), so isStuck (which re-parses) said
  // stuck while buildPaseoSwarm said null and nextStuckAt returned no deadline —
  // the watch could never schedule the rebuild that would surface the alert.
  const { buildPaseoSwarm } = await import("../server/paseo");
  const { isStuck, nextStuckAt } = await import("./refs");
  const agent = (updatedAt: string) => ({ id: "x", provider: "p", model: null, title: "t", status: "running", labels: {}, updatedAt, archivedAt: null });
  for (const stamp of ["1969-12-31T23:59:59.999Z", "1969-12-31T23:59:59Z"]) {
    const a = agent(stamp);
    const updated = Date.parse(stamp);
    // Not yet stuck: neither path flags it, and the deadline is the real crossing instant.
    expect(isStuck(a as never, 0, 600_000), stamp).toBe(false);
    expect(await nextStuckAt([a] as never, 0, 600_000), stamp).toBe(updated + 600_050);
    expect(buildPaseoSwarm(a as never, [a] as never, new Map(), 0, 600_000).members[0]!.alert, stamp).toBeNull();
    // Past the limit: all three agree it is stuck (build alerted, no future deadline).
    expect(isStuck(a as never, 700_000, 600_000), stamp).toBe(true);
    expect(await nextStuckAt([a] as never, 700_000, 600_000), stamp).toBeNull();
    expect(buildPaseoSwarm(a as never, [a] as never, new Map(), 700_000, 600_000).members[0]!.alert, stamp).toBe("stuck");
  }
  // Unparseable and missing stamps still never flag on any path.
  for (const a of [agent("not-a-date"), { ...agent("1969-12-31T23:59:59Z"), updatedAt: undefined }]) {
    expect(isStuck(a as never, 700_000, 600_000)).toBe(false);
    expect(await nextStuckAt([a] as never, 700_000, 600_000)).toBeNull();
    expect(buildPaseoSwarm(a as never, [a] as never, new Map(), 700_000, 600_000).members[0]!.alert).toBeNull();
  }
});

test("waitFor with a label refuses non-finite and absurd-real-time timeouts instead of polling forever", async () => {
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -1, 1e308, 2_147_483_648]) {
    await expect(waitFor(() => false, bad, "bad bound", 2), String(bad)).rejects.toThrow("finite");
  }
  await expect(waitFor(() => true, 0, "zero bound", 2)).resolves.toBeUndefined();
  await expect(waitFor(() => false, 20, "short bound", 2)).rejects.toThrow("timed out");
});

test("slice-art refuses a failed batched identify instead of undercounting the padding box", async () => {
  const { scratchRoot } = await import("./scratch");
  const { mkdirSync: mk } = await import("node:fs");
  const dir = scratchRoot("slice-art-");
  try {
    const bin = join(dir, "bin");
    mk(bin, { recursive: true });
    writeFileSync(join(dir, "sheet.bin"), "PNG");
    const fake = [
      "#!/usr/bin/env bash",
      'if [[ "$1" == "--version" || "$1" == "-version" ]]; then echo "Version: ImageMagick 7.1.1-47 Q16 x86_64"; exit 0; fi',
      'if [[ "$1" == "identify" ]]; then shift; if [[ "$1" == "-format" ]]; then shift 2; fi; if [[ $# -eq 1 ]]; then echo "100 100"; exit 0; fi; echo "10 10"; exit 3; fi',
      // Batched writes use a %d pattern: number the outputs 0..n-1 like real magick
      // (n = frame count for a tiling crop of the 100x100 sheet is not derivable from
      // args alone here, so write enough numbered files for the 2x2 grid's 4 frames).
      'out=""; for a in "$@"; do case "$a" in *png) out="$a";; esac; done;',
      // [%]d spells a literal %d in the substitution pattern (a bare % starts suffix removal,
      // and a backslash escape does not survive this JS string).
      'if [[ "$out" == *"%d"* ]]; then for i in 0 1 2 3; do printf PNG > "${out/[%]d/$i}"; done; else printf PNG > "$out"; fi; exit 0',
      "",
    ].join("\n");
    writeFileSync(join(bin, "magick"), fake);
    chmodSync(join(bin, "magick"), 0o755);
    const script = join(import.meta.dir, "..", "scripts", "slice-art.sh");
    const outPath = join(dir, "out.png");
    const proc = Bun.spawn(["bash", script, join(dir, "sheet.bin"), outPath, "2", "2", "48"], {
      env: { ...process.env, PATH: `${bin}:${process.env["PATH"] ?? ""}` },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
    expect(code).not.toBe(0);
    expect(stderr).toContain("dimensions of the cropped frames");
    expect(existsSync(outPath)).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("slice-art batches crop and extent/resize into one magick process each", async () => {
  // A 3x4 sheet used to fork+exec magick 31 times (12 crops + 12 extent/resize + row
  // appends + identifies); ImageMagick start-up, not pixels, dominates a small sheet.
  // The crop pass and the extent/resize assembly must each be a single invocation
  // (plus the identifies), however many frames the grid has.
  const { scratchRoot } = await import("./scratch");
  const { mkdirSync: mk } = await import("node:fs");
  const dir = scratchRoot("slice-art-");
  try {
    const bin = join(dir, "bin");
    mk(bin, { recursive: true });
    writeFileSync(join(dir, "input.dat"), "PNG");
    const log = join(dir, "calls.log");
    const fake = [
      "#!/usr/bin/env bash",
      'if [[ "$1" == "--version" || "$1" == "-version" ]]; then echo "Version: ImageMagick 7.1.1-47 Q16 x86_64"; exit 0; fi',
      `printf '%s\n' "$*" >> "${log}"`,
      'if [[ "$1" == "identify" ]]; then shift; if [[ "$1" == "-format" ]]; then shift 2; fi; for f in "$@"; do case "$f" in *slice-out*) echo "268 192";; *input.dat*|*/in.png) echo "120 90";; *) echo "20 20";; esac; done; exit 0; fi',
      'out=""; for a in "$@"; do case "$a" in *png) out="$a";; esac; done;',
      'if [[ "$out" == *"%d"* ]]; then for i in $(seq 0 11); do printf PNG > "${out/[%]d/$i}"; done; else printf PNG > "$out"; fi; exit 0',
      "",
    ].join("\n");
    writeFileSync(join(bin, "magick"), fake);
    chmodSync(join(bin, "magick"), 0o755);
    const script = join(import.meta.dir, "..", "scripts", "slice-art.sh");
    const outPath = join(dir, "out.png");
    const proc = Bun.spawn(["bash", script, join(dir, "input.dat"), outPath, "3", "4", "64"], {
      env: { ...process.env, PATH: `${bin}:${process.env["PATH"] ?? ""}` },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
    expect(code, stderr).toBe(0);
    expect(existsSync(outPath)).toBe(true);
    const calls = readFileSync(log, "utf8").trim().split("\n");
    const crops = calls.filter((c) => c.includes(" -crop "));
    const extents = calls.filter((c) => c.includes(" -extent "));
    expect(crops).toHaveLength(1);
    expect(extents).toHaveLength(1);
    // 1 input identify + 1 crop + 1 batched identify + 1 extent/resize/append assembly
    // (row groups are in-process -append operators) + 1 verify identify = 5,
    // independent of the 12 frames.
    expect(calls).toHaveLength(5);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("slice-art refuses when an identify prints dimensions then fails (no hidden exit status)", async () => {
  // Both single-file identifies (input dimensions, final verify) read via process
  // substitution, which hides magick's exit status: a verify identify printing the expected
  // size then exiting nonzero published anyway (reproduced with a fake magick), and the
  // input identify proceeded on the partial print. Command substitution must gate both.
  const { scratchRoot } = await import("./scratch");
  const { mkdirSync: mk } = await import("node:fs");
  const run = async (failAt: "input" | "verify") => {
    const dir = scratchRoot("slice-art-");
    try {
      const bin = join(dir, "bin");
      mk(bin, { recursive: true });
      writeFileSync(join(dir, "sheet.bin"), "PNG");
      const fake = [
        "#!/usr/bin/env bash",
        'if [[ "$1" == "--version" || "$1" == "-version" ]]; then echo "Version: ImageMagick 7.1.1-47 Q16 x86_64"; exit 0; fi',
        'if [[ "$1" == "identify" ]]; then shift; fmt=""; if [[ "$1" == "-format" ]]; then fmt="$2"; shift 2; fi;',
        `  case "$1" in *slice-out*) echo "96 96"; exit ${failAt === "verify" ? 3 : 0};; esac;`,
        `  if [[ $# -eq 1 ]]; then echo "4 4"; exit ${failAt === "input" ? 3 : 0}; fi;`,
        '  for f in "$@"; do echo "2 2"; done; exit 0; fi',
        // Batched %d writes: number the outputs like real magick (see the test above).
        'last=""; for a in "$@"; do case "$a" in *png) last="$a";; esac; done; if [[ "$last" == *"%d"* ]]; then for i in 0 1 2 3; do printf PNG > "${last/[%]d/$i}"; done; else printf PNG > "$last"; fi; exit 0',
        "",
      ].join("\n");
      writeFileSync(join(bin, "magick"), fake);
      chmodSync(join(bin, "magick"), 0o755);
      const script = join(import.meta.dir, "..", "scripts", "slice-art.sh");
      const outPath = join(dir, "out.png");
      const proc = Bun.spawn(["bash", script, join(dir, "sheet.bin"), outPath, "2", "2", "48"], {
        env: { ...process.env, PATH: `${bin}:${process.env["PATH"] ?? ""}` },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
      return { code, stderr, published: existsSync(outPath) };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const badVerify = await run("verify");
  expect(badVerify.code).not.toBe(0);
  expect(badVerify.stderr).toContain("dimensions of the output sheet");
  expect(badVerify.published).toBe(false);
  const badInput = await run("input");
  expect(badInput.code).not.toBe(0);
  expect(badInput.stderr).toContain("could not identify dimensions");
  expect(badInput.published).toBe(false);
});

test("slice-art snapshots its input so a writer replacing it between identify and crop cannot change the split", async () => {
  const { scratchRoot } = await import("./scratch");
  const { mkdirSync: mk } = await import("node:fs");
  const dir = scratchRoot("slice-art-");
  try {
    const bin = join(dir, "bin");
    mk(bin, { recursive: true });
    const input = join(dir, "sheet.png");
    writeFileSync(input, "PNG-v1");
    const fake = [
      "#!/usr/bin/env bash",
      'if [[ "$1" == "--version" || "$1" == "-version" ]]; then echo "Version: ImageMagick 7.1.1-47 Q16 x86_64"; exit 0; fi',
      'if [[ "$1" == "identify" ]]; then shift; if [[ "$1" == "-format" ]]; then shift 2; fi;',
      `  case "$1" in *f_*.png) for f in "$@"; do echo "2 2"; done;; *slice-out*) for f in "$@"; do echo "96 96"; done;;`,
      `  *) if [[ -f "${input}.swapped" ]]; then echo "200 200"; else printf x > "${input}.swapped"; printf v2 > "${input}"; echo "4 4"; fi;; esac; exit 0; fi`,
      'last=""; for a in "$@"; do case "$a" in *png) last="$a";; esac; done; if [[ "$last" == *"%d"* ]]; then for i in 0 1 2 3; do printf PNG > "${last/[%]d/$i}"; done; else printf PNG > "$last"; fi; exit 0',
      "",
    ].join("\n");
    writeFileSync(join(bin, "magick"), fake);
    chmodSync(join(bin, "magick"), 0o755);
    const script = join(import.meta.dir, "..", "scripts", "slice-art.sh");
    const outPath = join(dir, "out.png");
    const proc = Bun.spawn(["bash", script, input, outPath, "2", "2", "48"], {
      env: { ...process.env, PATH: `${bin}:${process.env["PATH"] ?? ""}` },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
    expect(code, stderr).toBe(0);
    expect(existsSync(outPath)).toBe(true);
    expect(existsSync(`${input}.swapped`)).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("scratch reclaim keeps a live sibling dir when the wall clock steps forward", async () => {
  const { mkdirSync: mk, utimesSync } = await import("node:fs");
  const { join: jn } = await import("node:path");
  const parent = jn(import.meta.dir, "../.scratch");
  mk(parent, { recursive: true });
  // Per-process unique planted names: fixed names in the shared .scratch/
  // raced a concurrent run of this file (two terminals / a rerun overlapping),
  // whose rmSync/mkDir and finally-cleanup deleted this run's live dir
  // mid-assert. The pid+tag suffix keeps each run's plants its own. Random
  // bytes as hex, not the float toString(36) slice idiom: that idiom
  // truncates to "" at 0 and one char at 0.5 (the seen.ts uniqTag defect),
  // collapsing the suffix to the bare pid a recycled-pid sibling would share.
  const { randomBytes } = await import("node:crypto");
  const plantedTag = `${process.pid}-${randomBytes(8).toString("hex")}`;
  const live = jn(parent, `reclaim-live-planted-${plantedTag}`);
  const stale = jn(parent, `reclaim-stale-planted-${plantedTag}`);
  const mkDir = (p: string, mtimeMs: number) => {
    rmSync(p, { recursive: true, force: true });
    mk(p, { recursive: true });
    const d = new Date(mtimeMs);
    utimesSync(p, d, d);
  };
  try {
    // Plant a live dir (1s old) and a stale dir (2h before this process started, so it
    // predates any later process by the full window). A child process whose Date.now
    // is stepped +1h before its first scratchRoot must keep the live one (a sibling
    // worker's in-flight root) while still reclaiming the stale orphan: judging age
    // by the stepped wall clock alone deleted the live dir mid-test.
    const now = Date.now();
    const processStartMs = now - performance.now();
    mkDir(stale, processStartMs - 2 * 3_600_000);
    mkDir(live, now - 1000);
    const child = `
      const realNow = Date.now;
      let stepped = false;
      Date.now = () => { const v = realNow() + (stepped ? 3600000 : 0); stepped = true; return v; };
      const { scratchRoot } = await import("./tests/scratch");
      // Print the probe dir so the parent can delete it: the child exits
      // before any sweep, so each run otherwise leaks one reclaim-probe-*/
      // dir into .scratch/ (reclaimed only after an hour by later runs).
      console.log(scratchRoot("reclaim-probe-"));
    `;
    const proc = Bun.spawn(["bun", "-e", child], {
      cwd: jn(import.meta.dir, ".."),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, stderr, stdout] = await Promise.all([proc.exited, new Response(proc.stderr).text(), new Response(proc.stdout).text()]);
    expect(code, stderr).toBe(0);
    expect(existsSync(live), "live sibling dir must survive a forward wall-clock step").toBe(true);
    expect(existsSync(stale), "dir older than the window before process start still reclaims").toBe(false);
    const probe = stdout.trim().split("\n").pop()?.trim();
    if (probe) rmSync(probe, { recursive: true, force: true });
  } finally {
    rmSync(live, { recursive: true, force: true });
    rmSync(stale, { recursive: true, force: true });
  }
});

// Proof owed by the searchText memo (client/board.tsx): identity plus a
// fingerprint of every field the text reads. An in-place `to` edit (push or
// index write) must miss and recompute — an identity- or join-keyed memo
// serves the first text forever, so the board filter verdict then depends
// on object reuse, not on the post's content.
test("boardShownRows search text tracks in-place to[] edits to a reused post object", async () => {
  const { boardShownRows } = await import("../client/board");
  const show = (posts: never[]) =>
    boardShownRows(posts as never, [], "needle", null, null, null, new Set(), null).map((r) => (r.kind === "post" ? r.post.seq : -1));
  const post = { seq: 1, from: "lead", to: [] as string[], all: false, via: [] as string[], text: "hello", brief: false, channel: "", time: "t" } as never;
  expect(show([post])).toEqual([]);
  (post as { to: string[] }).to.push("needle");
  expect(show([post])).toEqual([1]);
  (post as { to: string[] }).to[0] = "other";
  expect(show([post])).toEqual([]);
  (post as { to: string[] }).to[0] = "needle";
  // Repartitioned but joined-equal `to` recomputes the identical value.
  expect(show([post])).toEqual([1]);
});

// Explicit 30 s per-test timeout (bun default is 5 s): the 20 s waitFor polls
// below cannot decide a verdict the runner kills first — at the default the
// poll expiry and the runner kill land on the same tick and the verdict
// reads as the runner's, not this condition's (observed fail at 5000.06ms).
// 30 s leaves the polls the deciding bounds; the conditions are monotone
// once flushed, so a longer bound only waits for work. Same shape as
// tests/gifcap.test.ts's explicit timeout for real work under --parallel.
test("seen persist refused mid-race retries once the rival settles, with no new mark", async () => {
  // The unlocked fall-through refuses its rename when a rival kept renaming
  // through every rewrite round. That refusal used to strand the cursor:
  // the flush timer was spent, `dirty` stayed set, and nothing flushed again
  // until a future advancing mark — an idle board's last advance never
  // reached disk. The refusal now re-arms one retry flush and unlinks the
  // orphan tmp it wrote.
  const { seenStore } = await import("../server/seen");
  const { scratchRoot } = await import("./scratch");
  const dir = scratchRoot("seen-retry-");
  try {
    const path = join(dir, "raced.json");
    const lockDir = `${path}.lock`;
    mkdirSync(lockDir, { recursive: true }); // fresh held lock: persist falls through unlocked
    const s = seenStore(path, { lockWaitMs: 30, flushMs: 20 });
    expect(s.mark("agy:x", 7)).toBeNull();
    expect(JSON.parse(readFileSync(path, "utf8"))["agy:x"]).toBe(7);
    // Rival process: tight rename-aside + link loop (no timer granularity), merges like
    // a real seenStore writer so it never regresses the cursor it races.
    // Runs until told to stop: a fixed number of rounds is 0.3 s of file work on an idle disk and a
    // minute on a contended one.
    const stop = join(dir, "stop");
    const rival = `
      const fs = require("node:fs");
      const path = ${JSON.stringify(path)};
      const tmp = path + ".rival";
      const aside = path + ".rival-aside";
      let n = 100;
      const deadline = Date.now() + 25000; // a test that died cannot stop it
      while (!fs.existsSync(${JSON.stringify(stop)}) && Date.now() < deadline) {
        n += 1;
        // Rename the current file aside, so the bytes merged are exactly the
        // bytes removed, then publish with link(), which fails if the store
        // published meanwhile (its file stays, merged next round). A plain
        // read-merge-rename could replace a store rename landing between the
        // read and the rename, losing the cursor after the store saw its
        // write succeed, so no retry would ever land it (seen in CI).
        let took = false;
        try { fs.renameSync(path, aside); took = true; } catch {}
        let cur = {};
        if (took) { try { cur = JSON.parse(fs.readFileSync(aside, "utf8")); } catch {} }
        const next = { ...cur, "agy:x": Math.max(cur["agy:x"] ?? 0, 7), "agy:rival": n };
        fs.writeFileSync(tmp, JSON.stringify(next));
        try { fs.linkSync(tmp, path); } catch {}
        fs.unlinkSync(tmp);
        if (took) fs.unlinkSync(aside);
      }
    `;
    const child = Bun.spawn(["bun", "-e", rival], { stdout: "ignore", stderr: "ignore" });
    // Drive the mark only once the rival has actually started renaming
    // (its counter file is the done-work witness): marking before the
    // child boots wastes the persist rounds on a quiet file and the
    // refusal never triggers — a case that never reaches the work.
    await waitFor(() => {
      try {
        return JSON.parse(readFileSync(path, "utf8"))["agy:rival"] > 100;
      } catch {
        return false;
      }
    }, 20000, "rival writer to start renaming");
    s.mark("agy:x", 9);
    // Several flush windows, so flushes run into the moving file.
    await Bun.sleep(200);
    writeFileSync(stop, "");
    expect(await child.exited).toBe(0);
    rmSync(lockDir, { recursive: true, force: true });
    // No further marks: only the refusal's retry flush can land 9 now.
    // 20000 leaves margin inside this test's explicit 30 s timeout (see
    // the test head): the poll stays the deciding bound, never the runner.
    // The condition is monotone once flushed, so a longer bound only waits
    // for work, never for a verdict the code already gave.
    await waitFor(() => {
      try {
        return JSON.parse(readFileSync(path, "utf8"))["agy:x"] === 9;
      } catch {
        return false;
      }
    }, 20000, "refused seen cursor to retry onto disk once the rival settles");
    const settled = JSON.parse(readFileSync(path, "utf8"));
    expect(typeof settled["agy:rival"]).toBe("number");
    expect(readdirSync(dir).filter((n) => n.endsWith(".tmp"))).toEqual([]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

test("seen retry after a failed first persist waits the flush window, never spins at 0 ms", async () => {
  // lastFlush starts at the 0 sentinel; the failed first persist never stamps
  // it, so flushSoon's window math read flushMs - (now - 0) and clamped the
  // retry to a 0 ms timer: persist re-armed every macrotask forever on a
  // permanently unwritable path. Assert the delay handed to setTimeout:
  // a wall-clock attempt count only passes a spin that has not been scheduled
  // yet under load, the delay decides either way.
  const { seenStore } = await import("../server/seen");
  const { scratchRoot } = await import("./scratch");
  const dir = scratchRoot("seen-retry-spin-");
  const realSetTimeout = globalThis.setTimeout;
  const delays: unknown[] = [];
  const timers: ReturnType<typeof setTimeout>[] = [];
  globalThis.setTimeout = ((fn: unknown, delay?: unknown, ...args: unknown[]) => {
    delays.push(delay);
    const timer = realSetTimeout(fn as never, delay as never, ...(args as never[]));
    timers.push(timer);
    return timer;
  }) as typeof setTimeout;
  try {
    // Parent is a file: mkdir in persist throws on every attempt, fast.
    const parent = join(dir, "parent-file");
    writeFileSync(parent, "not a dir");
    const s = seenStore(join(parent, "seen.json"), { lockWaitMs: 5, flushMs: 1000 });
    expect(s.mark("agy:x", 5)).toBeNull();
    // The refusal's retry must wait the full flush window (the never-flushed
    // sentinel is not an epoch timestamp), never the 0 ms a spin would hand.
    expect(delays, `delays=${JSON.stringify(delays)}`).toEqual([1000]);
  } finally {
    globalThis.setTimeout = realSetTimeout;
    // An armed retry would recreate dir after the cleanup.
    for (const timer of timers) clearTimeout(timer);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("seen marks after a failed first persist join its armed retry instead of re-persisting synchronously per tick", async () => {
  // A failed first persist arms a full-window retry but leaves lastFlush
  // at 0, so the next advancing mark re-took the lastFlush-zero lane and
  // paid a full synchronous persist (mkdir + lock wait + write) per head
  // tick on a permanently unwritable path. Count setTimeout arms instead
  // of wall time (load decides wall time): after the failed first persist
  // exactly one retry is armed and later marks arm nothing.
  const { seenStore } = await import("../server/seen");
  const { scratchRoot } = await import("./scratch");
  const dir = scratchRoot("seen-retry-join-");
  const realSetTimeout = globalThis.setTimeout;
  const delays: unknown[] = [];
  const timers: ReturnType<typeof setTimeout>[] = [];
  globalThis.setTimeout = ((fn: unknown, delay?: unknown, ...args: unknown[]) => {
    delays.push(delay);
    const timer = realSetTimeout(fn as never, delay as never, ...(args as never[]));
    timers.push(timer);
    return timer;
  }) as typeof setTimeout;
  try {
    const parent = join(dir, "parent-file");
    writeFileSync(parent, "not a dir");
    const s = seenStore(join(parent, "seen.json"), { lockWaitMs: 5, flushMs: 1000 });
    expect(s.mark("agy:x", 1)).toBeNull();
    expect(delays, `delays=${JSON.stringify(delays)}`).toEqual([1000]);
    expect(s.mark("agy:x", 2)).toBe(1);
    expect(s.mark("agy:x", 3)).toBe(2);
    expect(delays.filter((d) => d === 1000), `delays=${JSON.stringify(delays)}`).toHaveLength(1);
  } finally {
    globalThis.setTimeout = realSetTimeout;
    // An armed retry would recreate dir after the cleanup.
    for (const timer of timers) clearTimeout(timer);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("seen retry after a failed persist following a success waits the flush window, never spins at 0 ms", async () => {
  // Companion to the failed-first-persist pin above: once a successful
  // flush has stamped lastFlush, flushSoon's since-lastFlush math clamped
  // the retry wait to 0 once the window elapsed, and scheduleRetryFlush
  // routing through it spun persist at macrotask rate forever on a
  // permanently unwritable path (0-delay timers, unbounded).
  // The retry now waits a full window since its own last attempt. Assert
  // the delays handed to setTimeout, same load reason as above.
  const { seenStore } = await import("../server/seen");
  const { scratchRoot } = await import("./scratch");
  const dir = scratchRoot("seen-retry-spin2-");
  const realPerfNow = performance.now;
  const realSetTimeout = globalThis.setTimeout;
  const delays: unknown[] = [];
  const timers: ReturnType<typeof setTimeout>[] = [];
  globalThis.setTimeout = ((fn: unknown, delay?: unknown, ...args: unknown[]) => {
    delays.push(delay);
    const timer = realSetTimeout(fn as never, delay as never, ...(args as never[]));
    timers.push(timer);
    return timer;
  }) as typeof setTimeout;
  try {
    const path = join(dir, "seen.json");
    const s = seenStore(path, { lockWaitMs: 5, flushMs: 150 });
    // Stopped until the second mark: on a busy host the window could run out before it.
    performance.now = () => 1000;
    expect(s.mark("agy:x", 5)).toBeNull();
    expect(JSON.parse(readFileSync(path, "utf8"))["agy:x"]).toBe(5);
    // Break the parent after the success: every later persist fails fast.
    rmSync(dir, { recursive: true, force: true });
    writeFileSync(dir, "not a dir");
    delays.length = 0;
    s.mark("agy:x", 9);
    performance.now = realPerfNow;
    // Let the deferred flush fail and its retry arm: the retry delay
    // must be the full flush window (150), never the 0 the spin handed.
    // waitFor's own poll timers (5 ms) are recorded too.
    const flushes = () => delays.filter((d) => d !== 5);
    await waitFor(() => flushes().length >= 2, 3000, "seen retry after success to arm past its flush timer", 5);
    // The first is the deferred flush: flushMs minus the time since the success, here none.
    expect(flushes().slice(0, 2), `delays=${JSON.stringify(delays)}`).toEqual([150, 150]);
  } finally {
    performance.now = realPerfNow;
    globalThis.setTimeout = realSetTimeout;
    // An armed retry would recreate dir after the cleanup.
    for (const timer of timers) clearTimeout(timer);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("seen lock wait stays bounded on a NaN or frozen performance counter", async () => {
  // Numerics lane: acquireLock's deadline was raw performance.now(), so a
  // NaN/Infinity counter made `now >= deadline` never fire (mark() wedged in
  // a synchronous spin forever) and a frozen counter never reached the
  // deadline either. Both lanes must time out at lockWaitMs and persist
  // unlocked (best-effort) instead of hanging: hold the lock fresh, break
  // the counter, and mark must return with the cursor on disk.
  const { seenStore } = await import("../server/seen");
  const { scratchRoot } = await import("./scratch");
  for (const [name, now] of [["nan", () => NaN], ["frozen", () => 1234]] as const) {
    const dir = scratchRoot(`seen-badcounter-${name}-`);
    const path = join(dir, "seen.json");
    mkdirSync(`${path}.lock`, { recursive: true });
    writeFileSync(join(dir, "seen.json.lock", "owner"), "999999:1:rival");
    const realPerformance = Object.getOwnPropertyDescriptor(globalThis, "performance");
    try {
      Object.defineProperty(globalThis, "performance", { value: { now }, configurable: true });
      const s = seenStore(path, { lockWaitMs: 60, flushMs: 20 });
      const t0 = Date.now();
      expect(s.mark("agy:x", 7), name).toBeNull();
      expect(Date.now() - t0, `${name} mark must stay bounded`).toBeLessThan(5000);
      expect(JSON.parse(readFileSync(path, "utf8"))["agy:x"], name).toBe(7);
    } finally {
      if (realPerformance) Object.defineProperty(globalThis, "performance", realPerformance);
      else delete (globalThis as { performance?: unknown }).performance;
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("seen flush window runs on monotonic elapsed: a forward wall step does not expire it", async () => {
  // flushSoon's wait is flushMs minus elapsed since the last success. On
  // Date.now() a forward step (+1 h) made the difference huge and clamped
  // the wait to 0 — the window the caller sized decided nothing. The wait
  // now reads performance.now(), so the step leaves it at the full window
  // minus real elapsed (~ms). Assert the delay handed to setTimeout: a
  // wall verdict over the flush landing would pass on load, not the step.
  const { seenStore } = await import("../server/seen");
  const { scratchRoot, waitFor: wf } = await import("./scratch");
  const dir = scratchRoot("seen-fwd-step-");
  const realNow = Date.now;
  const realPerfNow = performance.now;
  const realSetTimeout2 = globalThis.setTimeout;
  const delays2: unknown[] = [];
  globalThis.setTimeout = ((fn: unknown, delay?: unknown, ...args: unknown[]) => {
    delays2.push(delay);
    return realSetTimeout2(fn as never, delay as never, ...(args as never[]));
  }) as typeof setTimeout;
  try {
    const path2 = join(dir, "seen.json");
    const s2 = seenStore(path2, { lockWaitMs: 5, flushMs: 200 });
    // Only the wall clock moves: on a busy host the window could run out before the second mark.
    performance.now = () => 1000;
    expect(s2.mark("agy:x", 5)).toBeNull();
    delays2.length = 0;
    Date.now = () => realNow() + 3_600_000;
    expect(s2.mark("agy:x", 9)).toBe(5);
    expect(delays2).toEqual([200]);
    Date.now = realNow;
    performance.now = realPerfNow;
    await wf(() => {
      try { return JSON.parse(readFileSync(path2, "utf8"))["agy:x"] === 9; } catch { return false; }
    }, 3000, "forward-stepped seen flush to land on monotonic window", 5);
  } finally {
    Date.now = realNow;
    performance.now = realPerfNow;
    globalThis.setTimeout = realSetTimeout2;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("seen: a mark reentered from the no-lock warn joins the in-flight persist instead of recursing into a second lock wait", async () => {
  // persist()'s warnOnce lanes call console.error; a handler that marks again
  // reentered persist() and blocked LOCK_WAIT_MS acquiring the lock the outer
  // persist already held, then renamed unlocked underneath it (two full lock
  // waits measured for one mark). The single-flight guard returns at once and
  // the outer generation check retries the reentrant advance. Pin both: the
  // outer mark returns after roughly one lock wait (not two), and both
  // cursors reach disk.
  const { seenStore } = await import("../server/seen");
  const { scratchRoot } = await import("./scratch");
  const dir = scratchRoot("seen-reenter-");
  const path = join(dir, "seen.json");
  // Rival holds the lock fresh: acquireLock waits out lockWaitMs, then the
  // no-lock warn fires inside persist.
  mkdirSync(`${path}.lock`, { recursive: true });
  writeFileSync(join(dir, "seen.json.lock", "owner"), "999999:1:rival");
  const realError = console.error;
  let reentered = false;
  console.error = (...args: unknown[]) => {
    if (!reentered && args.map(String).join(" ").includes("not acquired")) {
      reentered = true;
      s.mark("agy:second", 7);
    }
  };
  const s = seenStore(path, { lockWaitMs: 200, flushMs: 100 });
  try {
    // Work-count verdict, not wall time (§1): a second persist pays a second
    // full lock wait (many 5 ms Atomics.wait spins to the 200 ms deadline).
    // Count those waits directly — load-independent, fails on the old
    // recursing persist however fast the runner, passes one wait however
    // loaded. The old elapsed<350 wall verdict false-failed an unchanged
    // build under load and passed two waits squeezed under 350.
    const realWait = Atomics.wait;
    let lockWaits = 0;
    Atomics.wait = ((sab: unknown, ...rest: unknown[]) => { lockWaits++; return (realWait as (...a: unknown[]) => unknown)(sab, ...rest); }) as typeof Atomics.wait;
    let elapsed = 0;
    let inconclusiveSpinArm = false;
    try {
      const t0 = performance.now();
      expect(s.mark("agy:first", 5)).toBeNull();
      elapsed = performance.now() - t0;
    } finally {
      Atomics.wait = realWait;
    }
    expect(reentered).toBe(true);
    // One wait's worth of spins (~200/5 + slack), not two. Atomics.wait may
    // be absent/stubbed on some runtimes (seen falls back to a busy spin):
    // then lockWaits stays 0 and the spin count decides nothing. The wall
    // elapsed must not decide then either: a shared-runner stall past any
    // bound false-fails an unchanged build, and two fast spins squeeze
    // under any bound — inconclusive, not a pass. Log the elapsed as a
    // labelled wall figure and let reentered + the disk
    // waitFor below decide; a recursing persist on such a runtime is
    // caught there by the second lock wait's stall, never by this figure.
    if (lockWaits > 0) expect(lockWaits).toBeLessThan(60);
    else {
      // Inconclusive, never a pass (§3): the spin-count arm did not run, so
      // this test's verdict on single-flight is INCONCLUSIVE and must be
      // visible in the output, not hidden behind the disk waitFor passing.
      // Merging this as a pass would let a recursing persist's extra lock
      // wait through on any Atomics.wait-less runtime. The disk assertions
      // still run and decide persistence; they do not upgrade this arm.
      console.error(`seen reentrant: INCONCLUSIVE spin-count arm — Atomics.wait unavailable, wall elapsed ${elapsed.toFixed(1)} ms decides nothing about spin count (reentered + disk decide persistence only; spin verdict inconclusive, not pass)`);
      // Fail the arm, not the test file: an inconclusive arm merged as a pass
      // lets a recursing persist through on Atomics.wait-less runtimes (§3).
      // Throwing after the disk waitFor below would skip persistence proof,
      // so record the arm verdict and throw at the end of the try block.
      inconclusiveSpinArm = true;
    }
    // The busy-spin fallback must print that it decides nothing (once per
    // process): a silent spin lane lets a wall-time verdict masquerade as a
    // wait-count verdict on a runtime without Atomics.wait.
    const seenSrc = readFileSync("server/seen.ts", "utf8");
    expect(seenSrc, "busy-spin fallback must print decides-nothing").toContain("Atomics.wait unavailable; lock wait falling back to a bounded busy spin");
    await waitFor(() => {
      try {
        const disk = JSON.parse(readFileSync(path, "utf8"));
        return disk["agy:first"] === 5 && disk["agy:second"] === 7;
      } catch { return false; }
    }, 3000, "seen reentrant mark reaches disk", 5);
    if (inconclusiveSpinArm) throw new Error("seen reentrant: INCONCLUSIVE spin-count arm — Atomics.wait unavailable; single-flight spin verdict not pass");
  } finally {
    console.error = realError;
    rmSync(dir, { recursive: true, force: true });
  }
});

// SIMD-review lane equivalence (auto-fix, test-only): typing() (client/keys.ts)
// picks its literal by first char code (73=I, 84=T, 83=S) instead of three
// comparisons, and the overview useKeys test pins only the four canonical
// tags plus lowercase "input". Pin every lane against the pre-dispatch scalar
// reference: exact tag strings, first-letter neighbours that must not match
// (H/J/K, R/S/T/U), superstrings sharing the first letter (INPUTX — the old
// `===` rejected it, a startsWith rewrite would swallow it), the empty tag
// (charCodeAt(0) is NaN, handled explicitly), non-string tagName (String()
// coercion), a tagName getter that throws (must propagate, not be swallowed
// as "not typing"), isContentEditable strict-true only ("true"/1 are not
// editable), and non-object targets.
test("useKeys typing dispatch matches the exact-tag scalar reference on every lane", async () => {
  const { mock } = await import("bun:test");
  const effects: (() => void)[] = [];
  const layouts: (() => void)[] = [];
  const refBox: { current: unknown } = { current: undefined };
  mock.module("react", () => ({
    useRef: (init: unknown) => {
      if (refBox.current === undefined) refBox.current = init;
      return refBox;
    },
    useEffect: (fn: () => void) => {
      effects.push(fn);
    },
    useLayoutEffect: (fn: () => void) => {
      layouts.push(fn);
    },
  }));
  mock.module("react-native", () => reactNativeStub);
  const g = globalThis as unknown as {
    addEventListener?: ((t: string, fn: (e: unknown) => void) => void) | undefined;
    removeEventListener?: ((t: string, fn: (e: unknown) => void) => void) | undefined;
  };
  const prevAdd = g.addEventListener;
  const prevRemove = g.removeEventListener;
  let listener: ((e: unknown) => void) | null = null;
  g.addEventListener = (_t, fn) => {
    listener = fn;
  };
  g.removeEventListener = () => {
    listener = null;
  };
  try {
    const { useKeys } = await import(`../client/keys?keys-typing=${Date.now()}${Math.random()}`);
    let calls = 0;
    useKeys(() => {
      calls++;
      return false;
    }, true);
    for (const fn of layouts.splice(0)) fn();
    for (const fn of effects.splice(0)) fn();
    expect(listener).not.toBeNull();
    const fire = (target: unknown) => {
      const before = calls;
      listener!({ key: "x", altKey: false, ctrlKey: false, metaKey: false, target, preventDefault: () => {} } as never);
      return calls === before; // typing: handler NOT called
    };
    // Scalar reference: the pre-dispatch form (exact tag match, strict
    // isContentEditable). A lane loosened by one char (72/74 -> INPUT,
    // 82/84 -> SELECT, a startsWith superstring, "true" -> editable)
    // flips a verdict here even though the canonical tags still pass.
    const refTyping = (target: unknown): boolean => {
      if (typeof target !== "object" || target === null) return false;
      if ("isContentEditable" in target && target.isContentEditable === true) return true;
      const tag = "tagName" in target ? String(target.tagName) : "";
      return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
    };
    const cases: unknown[] = [
      { tagName: "INPUT" },
      { tagName: "TEXTAREA" },
      { tagName: "SELECT" },
      { tagName: "input" },
      { tagName: "Input" },
      { tagName: "textArea" },
      { tagName: "" },
      { tagName: "H" },
      { tagName: "I" },
      { tagName: "J" },
      { tagName: "INPU" },
      { tagName: "INPUTX" },
      { tagName: "INPUT " },
      { tagName: " INPUT" },
      { tagName: "R" },
      { tagName: "S" },
      { tagName: "SELEC" },
      { tagName: "SELECTX" },
      { tagName: "T" },
      { tagName: "TEXTARE" },
      { tagName: "TEXTAREAX" },
      { tagName: "U" },
      { tagName: "DIV" },
      { tagName: "BUTTON" },
      { tagName: "A" },
      {},
      { isContentEditable: true },
      { tagName: "DIV", isContentEditable: true },
      { tagName: "INPUT", isContentEditable: true },
      { tagName: "DIV", isContentEditable: false },
      { tagName: "DIV", isContentEditable: "true" },
      { tagName: "DIV", isContentEditable: 1 },
      { tagName: 73 },
      { tagName: null },
      { tagName: undefined },
      { tagName: ["INPUT"] },
      null,
      undefined,
      "INPUT",
      73,
      true,
    ];
    for (const target of cases) {
      expect(fire(target), JSON.stringify(target)).toBe(refTyping(target)); // fire()=handler skipped = typing
    }
    // A throwing tagName getter propagates out of the listener (the shipped
    // code does not swallow it); a rewrite that caught it as non-typing
    // would silently drive the replay from a broken field.
    const evil = Object.defineProperty({}, "tagName", {
      get() {
        throw new Error("boom");
      },
    });
    expect(() => listener!({ key: "x", altKey: false, ctrlKey: false, metaKey: false, target: evil, preventDefault: () => {} } as never)).toThrow("boom");
  } finally {
    g.addEventListener = prevAdd;
    g.removeEventListener = prevRemove;
  }
});

// SIMD-review fractional-lane equivalence (auto-fix, test-only): lineCount
// (client/markdown.ts) claims exact ceil(len/perLine). Its fractional lane
// must match ceil against the exact binary rational of the float perLine
// (BigInt mantissa decomposition, independent reference below) on every
// lane -- not the float quotient (113/1.13 = 100.00000000000001 -> 101
// exact, the old epsilon nudge gave 100) and not a nudged ceil (8/(8/7 as
// float) is just above 7 -> 8, the old nudge gave 7). Integer widths keep
// the integer-division lane. A lane loosened by one ulp (nudge restored,
// mantissa shift off by one, implicit bit dropped) flips a verdict here
// even though whole-number widths still pass.
test("lineCount fractional lane matches exact binary-rational ceil on every lane", async () => {
  const { lineCount } = await import("../client/markdown");
  const view = new DataView(new ArrayBuffer(8));
  const exactCeil = (len: number, per: number): number => {
    if (len === 0) return 1;
    view.setFloat64(0, per, false);
    const hi = view.getUint32(0, false);
    const lo = view.getUint32(4, false);
    const exp = ((hi >>> 20) & 0x7ff) - 1023;
    const mant = (BigInt(hi & 0xfffff) << 32n) + BigInt(lo) + (1n << 52n);
    let num = BigInt(len);
    let den = mant;
    const e = exp - 52;
    if (e >= 0) den <<= BigInt(e);
    else num <<= BigInt(-e);
    return Math.max(1, Number((num + den - 1n) / den));
  };
  const para = (len: number) => [{ kind: "para" as const, spans: [{ kind: "text" as const, text: "x".repeat(len) }] }];
  // lineCount reads only spans[].text.length; exactCeil needs no text.
  // A single shared span object per length (built once, reused for every
  // per) replaces a fresh 0..19999-char string + block + span object per
  // expect (~12000 allocations in the 400-len sweep alone).
  const paraCache = new Map<number, ReturnType<typeof para>>();
  const paraShared = (len: number) => {
    let p = paraCache.get(len);
    if (!p) paraCache.set(len, (p = para(len)));
    return p;
  };
  let checked = 0;
  const pers = new Set<number>();
  for (let k = 1; k < 60; k++) {
    pers.add(1 + (k / 100) * 1.13);
    pers.add(1.000001 * k);
    pers.add(k * 0.37 + 1.0000001);
    pers.add(k / 7 + 1);
    pers.add(k / 3 + 1.5);
  }
  pers.add(1.13);
  pers.add(8 / 7);
  pers.add(3.3);
  pers.add(2.718281828);
  pers.add(1.0000000001);
  pers.add(1.0000000000000002);
  pers.add(1.5);
  pers.add(2.5);
  for (const per of pers) {
    if (!(per >= 1) || !Number.isFinite(per) || Number.isInteger(per)) continue;
    for (let len = 0; len < 400; len++) {
      // No template-literal message: eagerly built per expect (~12000).
      expect(lineCount(paraShared(len), per)).toBe(exactCeil(len, per));
      checked++;
    }
    for (const len of [1000, 5000, 20000]) {
      expect(lineCount(paraShared(len), per)).toBe(exactCeil(len, per));
      checked++;
    }
  }
  // Named lanes: the documented hair-above example and the just-below-rational
  // undershoot that a relative-epsilon nudge got wrong.
  expect(lineCount(para(113), 1.13)).toBe(101);
  expect(lineCount(para(112), 1.13)).toBe(100);
  expect(lineCount(para(114), 1.13)).toBe(101);
  expect(lineCount(para(8), 8 / 7)).toBe(8);
  expect(lineCount(para(16), 8 / 7)).toBe(15);
  expect(lineCount(para(250), 100)).toBe(3);
  expect(lineCount(para(200), 100)).toBe(2);
  expect(lineCount(para(0), 1.13)).toBe(1);
  // Exact (293 valid pers x 403 lens), not a >10000 floor: a generator drift
  // shrinking the compared set by an order of magnitude still passed the floor.
  expect(checked).toBe(118079);
});

// embed-art claim identity and caller epoch must stay exact past 2^53: ino/dev
// are 64-bit and collapse as doubles (9007199254740993 === 9007199254740992 as
// numbers), so a float stat could read a rival inode as this run's lock and
// release it; likewise an epoch digit string past MAX_SAFE_INTEGER exported
// verbatim is parsed by downstream tools with clamp/wrap divergence. Pin
// bigint stats at every claim comparison and the BigInt epoch bound by source.
test("embed-art: claim identity uses bigint stats and the epoch bound is exact", () => {
  const src = readFileSync("scripts/embed-art.ts", "utf8");
  expect(Number(9007199254740993n) === Number(9007199254740992n)).toBe(true);
  expect(9007199254740993n === (9007199254740992n as bigint)).toBe(false);
  expect(src).toContain("fstatSync(fromFd, { bigint: true })");
  expect(src).toContain("statSync(lockPath, { throwIfNoEntry: false, bigint: true })");
  expect(src).toContain("statSync(trash, { bigint: true })");
  expect(src).toContain("dev: bigint; ino: bigint");
  // The epoch env name is split so this pin does not itself read as a pin site.
  expect(src).toContain("BigInt(process.env.SOURCE" + "_DATE_EPOCH) > BigInt(Number.MAX_SAFE_INTEGER)");
  expect(src).not.toContain("fstatSync(fromFd)");
  expect(src).not.toContain("statSync(trash)");
});

// embed-art grid and lock-wait bounds: a corrupt sheets.json grid must be
// refused before halvePalettedPng consumes cols (a string "4" coerces through
// `%`/`/` into the trim lane: 364 % "4" === 0 with frameW 91 odd), and the
// 30 s lock wait must bound the reclaim path too, not only the live-holder
// sleep: an empty stamp costs a 1 s settled grace per attempt, so unchecked
// reclaim churn drifts toward the 10,000-attempt cap (~2.8 h) instead of the
// documented refusal. Pin both orderings by source, as above.
test("embed-art: grid refusal precedes halve and the lock deadline bounds reclaim", () => {
  const src = readFileSync("scripts/embed-art.ts", "utf8");
  const gridAt = src.indexOf("sheets.json grid must be positive integers");
  const halveAt = src.indexOf("halvePalettedPng(source, cols)");
  expect(gridAt).toBeGreaterThanOrEqual(0);
  expect(halveAt).toBeGreaterThan(gridAt);
  expect(src).not.toContain("halvePalettedPng(source, grids[name]?.[1] ?? 1)");
  const deadlineChecks = src.split("performance.now() >= lockDeadline").length - 1;
  expect(deadlineChecks).toBeGreaterThanOrEqual(2);
  expect(src, "settled grace must carry an attempt bound").toContain("attempt < 100");
});

test("embed-art names an unwritable folder and a corrupt sheet for what they are", async () => {
  const { copyFileSync, cpSync, mkdirSync, rmSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { scratchRoot, sweepScratch } = await import("./scratch");
  const dir = scratchRoot("embed-errors-");
  try {
    mkdirSync(join(dir, "scripts"));
    copyFileSync("scripts/embed-art.ts", join(dir, "scripts", "embed-art.ts"));
    for (const f of [".tool-versions", "paseo-plugin.json"]) copyFileSync(f, join(dir, f));
    cpSync("assets/art", join(dir, "assets", "art"), { recursive: true });
    const run = async () => {
      const proc = Bun.spawn(["bun", join(dir, "scripts", "embed-art.ts")], { stdout: "ignore", stderr: "pipe" });
      const [code, err] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
      return { code, err };
    };
    // No server/ folder: the lock cannot be written, and no other run holds it.
    const unwritable = await run();
    expect(unwritable.code).toBe(1);
    expect(unwritable.err).toContain("ENOENT");
    expect(unwritable.err).not.toContain("still holds");
    mkdirSync(join(dir, "server"));
    const sheet = join(dir, "assets", "art", "slime.png");
    const png = readFileSync(sheet);
    png.fill(0xff, png.indexOf("IDAT") + 4, png.indexOf("IDAT") + 12);
    writeFileSync(sheet, png);
    const corrupt = await run();
    expect(corrupt.code).toBe(1);
    expect(corrupt.err).toContain("slime.png: halve: could not decompress the pixels");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    sweepScratch();
  }
});
