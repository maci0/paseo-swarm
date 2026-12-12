import { afterAll, afterEach, expect, mock, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { lineCount, parseMarkdown } from "../client/markdown";
// client/overview.tsx imports react-native; stub it so the numeric guards below import standalone.
mock.module("react-native", () => reactNativeStub)
mock.module("@getpaseo/plugin/client", () => pluginClientStub)
mock.module("@getpaseo/plugin/client/ui", () => pluginUiStub)
const { shownCount } = await import("../client/overview");
// Replica of shipped pctOf (client/overview.tsx) on already-sanitized inputs:
// !(x > 0) not x <= 0, so a NaN count reads as 0. Judged below against the
// shipped spelling read from source, not against itself: a guard revert in
// overview.tsx must fail here even though this replica stays intact.
const clampPct = (done: number, total: number): number => { const d = shownCount(done), t = shownCount(total); return !(d > 0) || !(t > 0) ? 0 : Math.min(100, (d / t) * 100); };
import { buildPaseoSwarm, isStuck, nextPaseoStuckAt } from "../server/paseo";
import { seenStore, stateDir } from "../server/seen";
import { captureErrors, scratchRoot, sweepScratch, waitFor, pluginClientStub, pluginUiStub, reactNativeStub } from "./scratch";

const scratch = () => scratchRoot("seen-");

// Short store timings for held-lock and deferred-flush cases: the production
// waits (2 s lock timeout, 1 s flush window) prove only that a timer fires,
// and paying them here pinned this file at ~10 s of the gate's ~11 s (figures
// are provenance from the run that prompted the change, not a gate verdict:
// no interleaved A/A comparison is kept). The injected values drive the
// identical control flow (timeout-unlocked fall-
// through, coalesced deferred flush) in milliseconds; production keeps the
// module defaults (server/seen.ts SeenTimings).
const FAST = { lockWaitMs: 30, flushMs: 20, quietMs: 5 } as const;

// Every test below allocates its own scratch dir via scratch(); sweep them so
// repeated local runs do not accumulate one dir per test in .scratch/.
afterAll(() => sweepScratch());

// Restore every shared global this file plants, on timeout too (afterEach
// runs where a killed test's finally never does): a stepped Date.now or a
// fake setInterval/clearInterval left behind leaks into every later test in
// the process (parallel workers share it), stretching deadlines and
// swallowing timers they arm. Captured at load like tests/art.test.ts's
// REAL_TIMERS/REAL_NOW, whose afterEach pins the same leak.
const REAL_SEEN_TIMERS = {
  setInterval: globalThis.setInterval,
  clearInterval: globalThis.clearInterval,
};
const REAL_SEEN_NOW = Date.now;
afterEach(() => {
  globalThis.setInterval = REAL_SEEN_TIMERS.setInterval;
  globalThis.clearInterval = REAL_SEEN_TIMERS.clearInterval;
  Date.now = REAL_SEEN_NOW;
});

test("buildPaseoSwarm orders posts by instant, not by stamp text, across mixed UTC offsets", () => {
  // "10:00+02:00" spells later than "09:00Z" as text but is 08:00Z in time; a text
  // (localeCompare) sort would seq the 09:00Z post first and misnumber every post after it.
  const root = { id: "r1", provider: "p", model: null, title: "root", status: "running", labels: {}, updatedAt: "2026-12-10T12:00:00Z" };
  const timelines = new Map([["r1", [
    { item: { type: "assistant_message", text: "nine-z" }, timestamp: "2026-12-10T09:00:00Z", turnId: "t2" },
    { item: { type: "assistant_message", text: "ten-plus2" }, timestamp: "2026-12-10T10:00:00+02:00", turnId: "t1" },
    { item: { type: "assistant_message", text: "eight-z" }, timestamp: "2026-12-10T08:00:00Z", turnId: "t0" },
    { item: { type: "user_message", text: "no-time" }, turnId: "t-before" },
  ]]]);
  const s = buildPaseoSwarm(root, [root], timelines, Date.parse("2026-12-10T12:00:00Z"));
  // The untimestamped post keeps its text fallback ("" sorts first); the timed posts
  // follow their instants (08:00Z = the +02:00 stamp, then 09:00Z), seqs 1..n in that order.
  expect(s.posts.map((p) => [p.seq, p.text])).toEqual([
    [1, "no-time"],
    [2, "ten-plus2"],
    [3, "eight-z"],
    [4, "nine-z"],
  ]);
});

test("the read cursor only moves forward and survives a new store on the same file", async () => {
  const path = join(scratch(), "state", "seen.json");
  const a = seenStore(path, FAST);
  expect(a.mark("agy:x", 12)).toBeNull();
  expect(a.mark("agy:x", 9)).toBe(12);
  expect(a.mark("agy:x", 14)).toBe(12);
  // Rapid advancing marks coalesce: the second advance is in memory at once but reaches
  // disk on the deferred flush, so a fresh store still reads the first persisted cursor.
  expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ "agy:x": 12 });
  // Poll for the deferred flush landing (a work count) instead of sleeping a fixed
  // wall span: on a loaded shared runner 1200ms could expire before the 1s flush
  // timer fires and fail an unchanged build, while a flush that never lands should
  // fail by timeout, not by a sleep that happens to outlast it.
  await waitFor(() => {
    try {
      return (JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>)["agy:x"] === 14;
    } catch {
      return false;
    }
  }, 5000);
  expect(seenStore(path).mark("agy:x", 18)).toBe(14);
  // A backward mark still reports the cursor this instance holds (14: backward
  // marks are an in-memory no-op with no disk merge, by design).
  expect(a.mark("agy:x", 5)).toBe(14);
});

test("a junk seq or empty id never enters the cursor", () => {
  const path = join(scratch(), "seen.json");
  const s = seenStore(path);
  // NaN would poison Math.max for that id forever (and serialize as null); a negative
  // would persist a phantom 0 cursor. Both must read as a first view, not store.
  expect([s.mark("agy:y", Number.NaN), s.mark("agy:y", 5), s.mark("agy:x", -3), s.mark("agy:x", 1), s.mark("", 9), s.mark("agy:z", 2.5)]).toEqual([null, null, null, null, null, null]);
  expect(seenStore(path).mark("agy:y", 7)).toBe(5);
});

test("a corrupt or hostile file starts over instead of failing", () => {
  const dir = scratch();
  const torn = join(dir, "torn.json");
  writeFileSync(torn, '{"agy:x": 4');
  expect(seenStore(torn).mark("agy:x", 1)).toBeNull();
  const odd = join(dir, "odd.json");
  writeFileSync(odd, JSON.stringify({ "agy:x": -3, "agy:y": "7", "agy:z": 2.5, "agy:ok": 5 }));
  const s = seenStore(odd);
  expect([s.mark("agy:x", 1), s.mark("agy:y", 1), s.mark("agy:z", 1), s.mark("agy:ok", 1)]).toEqual([null, null, null, 5]);
});

test("two stores on one path merge instead of a stale instance erasing the other's cursor", () => {
  const path = join(scratch(), "state", "seen.json");
  const a = seenStore(path);
  const b = seenStore(path);
  a.mark("agy:x", 10);
  // b loaded before a advanced: without the on-disk merge in mark(), b's write would
  // drop agy:x entirely and the next view would show the whole board as new.
  b.mark("agy:y", 3);
  expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ "agy:x": 10, "agy:y": 3 });
  expect(a.mark("agy:x", 5)).toBe(10);
  // A directory where the file belongs: mark still moves in memory and throws nothing.
  const dirPath = join(scratch(), "dirpath");
  mkdirSync(dirPath, { recursive: true });
  const d = seenStore(dirPath);
  expect(d.mark("agy:x", 7)).toBeNull();
  expect(d.mark("agy:x", 3)).toBe(7);
});

test("stateDir honours XDG_STATE_HOME and falls back under ~/.local/state", () => {
  const prev = process.env.XDG_STATE_HOME;
  try {
    process.env.XDG_STATE_HOME = "/tmp/xdg-test";
    expect(stateDir()).toBe("/tmp/xdg-test/paseo-swarm");
    // Valid->invalid transition: an empty XDG_STATE_HOME must fall back too
    // (the `||` lane), not anchor seen.json under a relative "paseo-swarm/"
    // in whatever cwd the daemon happens to run from.
    process.env.XDG_STATE_HOME = "";
    expect(stateDir().endsWith("/.local/state/paseo-swarm")).toBe(true);
    expect(stateDir().startsWith("/")).toBe(true);
    Reflect.deleteProperty(process.env, "XDG_STATE_HOME");
    expect(stateDir().endsWith("/.local/state/paseo-swarm")).toBe(true);
  } finally {
    if (prev === undefined) Reflect.deleteProperty(process.env, "XDG_STATE_HOME");
    else process.env.XDG_STATE_HOME = prev;
  }
});

test("a zero or non-finite seq is a first view that stores nothing", () => {
  const path = join(scratch(), "seen.json");
  const s = seenStore(path);
  // seq 0 is the empty-board head: it must not create a cursor (a later mark(1) is
  // still a first view), and Infinity must not poison Math.max into a stored cursor.
  expect([s.mark("agy:z", 0), s.mark("agy:z", Number.POSITIVE_INFINITY), s.mark("agy:z", 1)]).toEqual([null, null, null]);
  expect(seenStore(path).mark("agy:z", 2)).toBe(1);
});

test("an unsafe seq never enters the cursor and a junk empty id is dropped", () => {
  const path = join(scratch(), "seen.json");
  const s = seenStore(path);
  expect([s.mark("agy:x", 2 ** 53), s.mark("agy:x", 5)]).toEqual([null, null]);
  expect(seenStore(path).mark("agy:x", 7)).toBe(5);
  const odd = join(scratch(), "odd.json");
  writeFileSync(odd, JSON.stringify({ "": 9, "agy:ok": 3 }));
  const s2 = seenStore(odd);
  expect(s2.mark("agy:ok", 1)).toBe(3);
  expect(s2.mark("agy:ok", 4)).toBe(3);
  expect(JSON.parse(readFileSync(odd, "utf8"))).toEqual({ "agy:ok": 4 });
});

test("degenerate numeric widths and stuck thresholds stay finite instead of overflowing", () => {
  // A sub-char width (5e-324) made len/perLine overflow to Infinity pre-fix.
  const post = parseMarkdown("x".repeat(50));
  expect(lineCount(post, 5e-324)).toBe(50);
  expect(lineCount(parseMarkdown("x"), 5e-324)).toBe(1);
  for (const bad of [0, -1, 0.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    // Fallback is 1 char/line, so the 50-char post is exactly 50 lines.
    expect(lineCount(post, bad)).toBe(50);
  }
  // An absurd finite stuckMs (1e308) made `updated + stuckMs` a year-1e305 deadline pre-fix;
  // non-finite `now` made age NaN/Infinity. Both fall back (default 10m / wall clock).
  const now = Date.parse("2026-12-10T12:00:00Z");
  const fresh = { id: "x", provider: "p", model: null, title: "t", status: "running", labels: {}, updatedAt: "2026-12-10T12:00:00Z" };
  const stale = { ...fresh, updatedAt: "2026-12-10T11:00:00Z" };
  for (const bad of [1e308, 2 ** 60, Number.MAX_VALUE]) {
    expect(isStuck(fresh, now, bad)).toBe(false);
    expect(isStuck(stale, now, bad)).toBe(true);
    expect(nextPaseoStuckAt([fresh], now, bad)).toBe(now + 600_000 + 50);
  }
  const hourAgo = { ...fresh, updatedAt: new Date(Date.now() - 3_600_000).toISOString() };
  expect(isStuck(hourAgo, Number.NaN, 600_000)).toBe(true);
  expect(nextPaseoStuckAt([hourAgo], Number.NaN, 600_000)).toBeNull();
  // Infinity `now` must not flag a just-updated agent stuck (it falls back to the wall clock).
  expect(isStuck({ ...fresh, updatedAt: new Date().toISOString() }, Number.POSITIVE_INFINITY, 600_000)).toBe(false);
});

test("spanMs refuses an unarmable fallback instead of returning it verbatim", async () => {
  const { spanMs, MAX_TIMER_MS } = await import("../server/timers");
  for (const badFallback of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1, 0.5, MAX_TIMER_MS + 1, 2 ** 53])
    expect(spanMs(undefined, badFallback), String(badFallback)).toBe(0);
  expect(spanMs(7, Number.NaN)).toBe(7);
  expect(spanMs(Number.NaN, 42)).toBe(42);
});

test("saneNow and spanMs normalise -0 to 0, as countOf/seen do for cursors", async () => {
  const { saneNow, spanMs } = await import("../server/timers");
  // -0 is a safe integer >= 0, so both guards honored it verbatim pre-fix: an
  // Object.is-strict deadline/assert downstream saw -0 where 0 was meant.
  expect(Object.is(saneNow(-0), -0)).toBe(false);
  expect(saneNow(-0)).toBe(0);
  expect(Object.is(spanMs(-0, 5), -0)).toBe(false);
  expect(Object.is(spanMs(Number.NaN, -0), -0)).toBe(false);
});

test("an explicitly unusable now/span warns once that it decides nothing; undefined stays silent", async () => {
  // saneNow/spanMs substitute the wall clock / fallback for a garbage value:
  // the substituted verdict must print (once per kind) rather than pass
  // silently, while the ordinary undefined "use the default" call stays
  // silent. A fresh module load resets the warn-once set, so the counts
  // below are exact, not order-dependent.
  const { saneNow, spanMs } = await import(`../server/timers?timers-warn=${Date.now()}-${randomUUID()}`);
  const { errors: errs, restore } = captureErrors();
  try {
    // Wall-clock call: exact only as a bracket. A stub returning 1 (or a
    // far-future constant) passed the old `> 0` and poisoned every age/deadline.
    const before = Date.now();
    const substituted = saneNow(undefined);
    const after = Date.now();
    expect(Number.isSafeInteger(substituted), "saneNow undefined lands a safe integer").toBe(true);
    expect(substituted, `saneNow(undefined)=${substituted} in [${before},${after}]`).toBeGreaterThanOrEqual(before);
    expect(substituted).toBeLessThanOrEqual(after);
    expect(spanMs(undefined, 42)).toBe(42);
    expect(errs.length).toBe(0);
    saneNow(Number.NaN);
    saneNow(Number.POSITIVE_INFINITY);
    expect(errs.filter((m) => m.includes("now") && m.includes("decides nothing")).length).toBe(1);
    expect(spanMs(Number.NaN, 42)).toBe(42);
    expect(spanMs(0.5, 42)).toBe(42);
    expect(errs.filter((m) => m.includes("span") && m.includes("decides nothing")).length).toBe(1);
    // A valid explicit value warns never; a bad fallback warns under its own kind.
    expect(spanMs(7, Number.NaN)).toBe(7);
    expect(errs.filter((m) => m.includes("span") && m.includes("decides nothing")).length).toBe(1);
    expect(spanMs(undefined, Number.NaN)).toBe(0);
    expect(errs.filter((m) => m.includes("fallback span") && m.includes("decides nothing")).length).toBe(1);
    // Both bad at once is still one substituted verdict (0): it must not print
    // two "decides nothing" lines for the one span.
    expect(spanMs(Number.NaN, Number.NaN)).toBe(0);
    expect(errs.filter((m) => m.includes("decides nothing")).length).toBe(3);
  } finally {
    restore();
  }
});

test("stash keep survives a toJSON/getter that throws on the finiteness walk's second read", async () => {
  // keep() stringifies first (toJSON/getter read 1 may succeed with a
  // candidate null text), then hasNonFiniteNumber re-reads the value: a
  // second-read throw escaped into the calling effect pre-fix. keep() must
  // never throw; an unreadable value is not kept and the previous copy stays.
  const { keep, recall } = await import("../client/stash");
  const { z } = await import("zod");
  const data = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      length: 0,
      key: () => null,
      getItem: (k: string) => data.get(k) ?? null,
      setItem: (k: string, v: string) => void data.set(k, v),
      removeItem: (k: string) => void data.delete(k),
    },
  });
  try {
    const schema = z.object({ n: z.number().nullable() });
    keep("a", { n: 1 });
    let calls = 0;
    const evilToJSON = {
      toJSON() {
        calls++;
        if (calls === 1) return { n: Number.NaN };
        throw new Error("second-call throw");
      },
    };
    expect(() => keep("a", evilToJSON)).not.toThrow();
    // Previous copy intact (not overwritten with the mangled null text).
    expect(recall("a", schema)).toEqual({ n: 1 });
    let reads = 0;
    const evilGetter = {};
    Object.defineProperty(evilGetter, "n", {
      enumerable: true,
      get() {
        reads++;
        if (reads === 1) return Number.NaN;
        throw new Error("getter second throw");
      },
    });
    expect(() => keep("a", evilGetter)).not.toThrow();
    expect(recall("a", schema)).toEqual({ n: 1 });
    // A later ordinary keep still lands.
    keep("a", { n: 2 });
    expect(recall("a", schema)).toEqual({ n: 2 });
  } finally {
    Reflect.deleteProperty(globalThis, "localStorage");
  }
});

test("fmtSpan renders no span for a finite span past twice the Date range", async () => {
  const { fmtSpan } = await import("../client/bits");
  for (const v of [1e21, 1e308, Number.MAX_VALUE]) expect(fmtSpan(v), String(v)).toBe("");
  expect(fmtSpan(8_640_000_000_000_000)).toBe("100000000d 0h");
  expect(fmtSpan(59_500)).toBe("1m");
});

test("a -0 cursor from disk normalises to 0 and an advancing flush survives a backwards clock step", async () => {
  const path = join(scratch(), "seen.json");
  writeFileSync(path, "{\"agy:x\":-0}");
  const s = seenStore(path);
  // -0 is a safe integer >= 0, so load() kept it; it must normalise to +0 (the
  // countOf convention) or mark() would hand -0 back as the previous cursor.
  expect(Object.is(s.mark("agy:x", 0), -0)).toBe(false);
  expect(s.mark("agy:x", 1)).toBe(0);
  expect(Object.is(s.mark("agy:x", 1), -0)).toBe(false);
  // Flush wait is clamped to the window: with the wall clock stepped back an
  // hour after a flush, the raw difference would defer the next flush by the
  // step. Pin it through the public store: a rapid second advance still lands
  // on disk within the window from the stepped-back clock.
  const path2 = join(scratch(), "seen2.json");
  const a = seenStore(path2, FAST);
  expect(a.mark("agy:y", 3)).toBeNull();
  const realNow = Date.now;
  try {
    Date.now = () => realNow() - 3_600_000;
    expect(a.mark("agy:y", 4)).toBe(3);
  } finally {
    Date.now = realNow;
  }
  // Poll for the deferred flush landing (a work count) instead of sleeping a fixed
  // wall span, as in the cursor test above: on a loaded shared runner 1200ms could
  // expire before the flush timer fires and fail an unchanged build, while a flush
  // that never lands should fail by timeout, not by a sleep that outlasts it.
  await waitFor(() => {
    try {
      return (JSON.parse(readFileSync(path2, "utf8")) as Record<string, unknown>)["agy:y"] === 4;
    } catch {
      return false;
    }
  }, 5000);
  expect(seenStore(path2).mark("agy:y", 9)).toBe(4);
});

test("overview counts never render unsafe doubles and the bar matches the shown text", () => {
  // 1e21 is an integer double past 2^53: shown raw it renders "1e+21", and as a board seq
  // head-asOf collapses by rounding. Fractional 0.5/1 floored text to 0/1 while the bar
  // (raw ratio) painted 50%; a subnormal total painted 100% beside "1/0". Bar and text
  // must both derive from shownCount.
  for (const v of [1e21, 2 ** 53, Number.MAX_VALUE]) expect(shownCount(v)).toBe(0);
  expect(shownCount(Number.MAX_SAFE_INTEGER)).toBe(Number.MAX_SAFE_INTEGER);
  expect(shownCount(2.9)).toBe(2);
  expect(clampPct(0.5, 1)).toBe(0);
  expect(clampPct(1, 5e-324)).toBe(0);
  expect(clampPct(1e21, 4)).toBe(0);
  expect(clampPct(1, 4)).toBe(25);
  expect(clampPct(3, 4)).toBe(75);
  expect(clampPct(9, 4)).toBe(100);
  // Judged lanes: a NaN/negative/unsafe done beside a sane total must read 0%
  // (the `!(x > 0)` guard), never a NaN% width or a full bar over 0 text.
  for (const [d, t] of [[Number.NaN, 4], [1, Number.NaN], [-1, 4], [1, -4], [Number.POSITIVE_INFINITY, 4], [1, Number.POSITIVE_INFINITY]] as const)
    expect(clampPct(d, t), `clampPct(${String(d)}, ${String(t)})`).toBe(0);
  // The replica above proves nothing about the shipped bar unless the
  // shipped guard is the one it replicates: pin the shipped spelling so a
  // revert to `d > 0 && t > 0` (NaN reads as positive through `<= 0`) or to
  // `t <= 0` alone fails here instead of passing on the replica.
  const src = readFileSync(join(import.meta.dir, "..", "client", "overview.tsx"), "utf8");
  expect(src).toContain("return !(d > 0) || !(t > 0) ? 0 : Math.min(100, (d / t) * 100);");
  expect(src).not.toContain("t <= 0 ? 0 : Math.min(100, Math.max(0, (d / t) * 100))");
});

test("a stale lock dir from a crashed holder is stolen, not waited on forever", () => {
  // Crashed holder left `${path}.lock` behind with an old mtime: mark() must steal
  // it (rename-aside) and persist, rather than timing out unlocked every time.
  // The successor-lock case is pinned by the identity-token release in seen.ts:
  // a stolen holder's late release must not delete the stealer's fresh lock dir.
  const path = join(scratch(), "seen.json");
  const lockDir = `${path}.lock`;
  mkdirSync(lockDir, { recursive: true });
  const old = new Date(Date.now() - 20000);
  utimesSync(lockDir, old, old);
  const s = seenStore(path);
  expect(s.mark("agy:x", 10)).toBeNull();
  expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ "agy:x": 10 });
  expect(existsSync(lockDir)).toBe(false);
  const s2 = seenStore(path);
  expect(s2.mark("agy:x", 12)).toBe(10);
});

test("a lock stamped in the future by a skewed holder clock is stale, not fresh forever", () => {
  // A crashed holder ahead of this clock left dir+owner mtimes an hour in the
  // future: `now - beat` stays negative on this clock, so the lock read fresh
  // until the clock caught up and every flush waited out LOCK_WAIT_MS unlocked.
  // A beat past LOCK_STALE_MS ahead is skew, so it is stolen like an old lock.
  const path = join(scratch(), "seen.json");
  const lockDir = `${path}.lock`;
  mkdirSync(lockDir, { recursive: true });
  writeFileSync(join(lockDir, "owner"), "9999:skewed-holder-token");
  const future = new Date(Date.now() + 3600_000);
  utimesSync(lockDir, future, future);
  utimesSync(join(lockDir, "owner"), future, future);
  const s = seenStore(path);
  expect(s.mark("agy:x", 10)).toBeNull();
  expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ "agy:x": 10 });
  expect(existsSync(lockDir)).toBe(false);
});

test("a stale-looking lock whose owner stamp is fresh is a live holder, not stolen, and its stamp survives", () => {
  // A live holder's critical section may outlast LOCK_STALE_MS under load;
  // its dir mtime is old but its owner stamp is fresh. Stealing it would put
  // two processes in mark() at once. The waiter must instead time out
  // unlocked (persisting best-effort) and leave the live lock untouched —
  // and this store's own stamp must never truncate the live owner's file.
  const path = join(scratch(), "seen.json");
  const lockDir = `${path}.lock`;
  mkdirSync(lockDir, { recursive: true });
  writeFileSync(join(lockDir, "owner"), "9999:live-holder-token");
  const old = new Date(Date.now() - 20000);
  utimesSync(lockDir, old, old);
  const s = seenStore(path, FAST);
  // Waiter cannot take the live lock within LOCK_WAIT_MS; it falls through
  // unlocked and still persists best-effort, but the live lock dir+stamp stay.
  expect(s.mark("agy:x", 10)).toBeNull();
  expect(existsSync(lockDir)).toBe(true);
  expect(readFileSync(join(lockDir, "owner"), "utf8")).toBe("9999:live-holder-token");
});

test("a torn file, a missed lock, and an unpersistable path warn that they decide nothing", async () => {
  // Pin: the silent fallbacks must print (once per kind) that they decide
  // nothing, instead of passing silently — a planted unwritable path and a
  // torn file both warn, and a repeat offence does not warn again.
  const dir = scratch();
  const torn = join(dir, "torn.json");
  writeFileSync(torn, '{"agy:x": 4');
  const { errors: seenErrors, restore } = captureErrors();
  try {
    const s = seenStore(torn);
    s.mark("agy:x", 1);
    s.mark("agy:x", 2);
    // Exact, not `.some(...)`: a lone "decides nothing" from an unrelated
    // kind (an earlier test's deferred flush landing in this window) would
    // satisfy a loose check while the torn-file warning itself vanished.
    const tornWarnings = seenErrors.filter((m) => m.includes("torn") && m.includes("decides nothing"));
    expect(tornWarnings.length, tornWarnings.join(" | ")).toBe(1);

    // Unpersistable: a directory where the file belongs. It warns once, still
    // moves in memory, and throws nothing (the RPC must not fail).
    const dirPath = join(dir, "dirpath");
    mkdirSync(dirPath, { recursive: true });
    const before = seenErrors.length;
    const d = seenStore(dirPath);
    expect(d.mark("agy:x", 7)).toBeNull();
    expect(d.mark("agy:x", 9)).toBe(7);
    expect(d.mark("agy:x", 11)).toBe(9);
    expect(seenErrors.slice(before).filter((m) => m.includes("not persisted")).length).toBe(1);

    // A missed lock on the deferred flush path warns too: persist() reaches the
    // lock without mark()'s warning, so an unlocked merge must not pass silently
    // there either. Hold the lock dir fresh (not stale) so acquireLock times out.
    const lockPath = join(dir, "locked.json");
    const lockDir = `${lockPath}.lock`;
    mkdirSync(lockDir, { recursive: true });
    const ls = seenStore(lockPath, FAST);
    const lockBefore = seenErrors.length;
    // First advance persists at once and warns once per kind; a second rapid
    // advance coalesces onto the deferred flush, whose persist() re-offends
    // under the same kind and must not warn again. Await the deferred flush
    // landing on disk (cursor 2) before counting, or the assertion only ever
    // sees the synchronous mark and passes even if the deferred path never
    // reaches persist(). Exactly one, not >=1: a looser bound passes a
    // warn-per-flush regression that floods stderr.
    ls.mark("agy:x", 1);
    ls.mark("agy:x", 2);
    await waitFor(() => {
      try {
        return (JSON.parse(readFileSync(lockPath, "utf8")) as Record<string, unknown>)["agy:x"] === 2;
      } catch {
        return false;
      }
    }, 5000);
    expect(seenErrors.slice(lockBefore).filter((m) => m.includes("decides nothing") && m.includes("lock")).length).toBe(1);
  } finally {
    restore();
  }
});

test("an oversized or over-long seen file is bounded, and a long id never enters the cursor", async () => {
  // seen.json past the legitimate shape (1 MiB / 4096 entries / 512-char ids)
  // is a planted/corrupt file, not a cursor set: load starts over (with the
  // existing "torn" warning) instead of allocating whole-file, and mark()
  // applies the same id-length bound on write.
  const dir = scratch();
  const big = join(dir, "big.json");
  writeFileSync(big, `{"agy:x":1}${" ".repeat(1024 * 1024)}`);
  const s = seenStore(big, FAST);
  expect(s.mark("agy:x", 1)).toBeNull();
  const longId = "agy:" + "x".repeat(600);
  expect(s.mark(longId, 5)).toBeNull();
  expect(seenStore(big).mark(longId, 5)).toBeNull();
  // A normal advancing mark still works after the oversized start-over (the
  // second advance coalesces onto the deferred flush, so poll for it).
  expect(s.mark("agy:y", 3)).toBeNull();
  await waitFor(() => {
    try { return (JSON.parse(readFileSync(big, "utf8")) as Record<string, unknown>)["agy:y"] === 3; } catch { return false; }
  }, 5000);
  expect(seenStore(big).mark("agy:y", 4)).toBe(3);
});

test("an over-cap seen file keeps the newest cursors, not the stalest head", async () => {
  // File order is last-advance order (mark() re-inserts, serializeSeen iterates
  // Map order), so an over-cap file's tail holds the most recently read
  // swarms. load() capped by breaking at the first 4096 entries kept the
  // stalest head and dropped the newest cursors — after restart those boards
  // read as all-new. A planted/merged file past the cap must trim from the
  // front, matching trimSeen's recency eviction.
  const dir = scratch();
  const file = join(dir, "overcap.json");
  const planted: Record<string, number> = {};
  for (let i = 0; i < 5000; i++) planted[`agy:f${i}`] = i + 1;
  writeFileSync(file, JSON.stringify(planted));
  const s = seenStore(file);
  // Newest (tail) survives with its cursor; stalest (head) is evicted.
  expect(s.mark("agy:f4999", 9999)).toBe(5000);
  expect(s.mark("agy:f4097", 9999)).toBe(4098);
  expect(s.mark("agy:f904", 9999)).toBe(905);
  expect(s.mark("agy:f903", 9999)).toBeNull();
  expect(s.mark("agy:f0", 9999)).toBeNull();
});

test("an unlocked persist whose file moved during the last rewrite does not overwrite the rival advance", async () => {
  // Hold the lock fresh so persist() falls through unlocked (the FAST wait
  // times out in ms). The first advancing mark persists at once and merges
  // whatever is on disk; then a rival "process" keeps rewriting seen.json
  // with advancing cursors while our deferred flush runs its re-merge
  // rounds. The final token check must refuse the rename rather than
  // dropping the rival advance, and a later uncontended flush lands both.
  const dir = scratch();
  const path = join(dir, "raced.json");
  const lockDir = `${path}.lock`;
  mkdirSync(lockDir, { recursive: true });
  const s = seenStore(path, FAST);
  expect(s.mark("agy:x", 7)).toBeNull();
  expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ "agy:x": 7 });
  // Rival advances land while our deferred flush (quiet 5ms + window 20ms)
  // is mid-rewrite; each write changes the file token.
  let rivalSeq = 100;
  const rivalTimer = setInterval(() => {
    rivalSeq += 1;
    // A real rival store merges before writing; mirror that so the file the
    // race is judged on always carries every cursor written so far.
    let cur: Record<string, unknown> = {};
    try { cur = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>; } catch { cur = {}; }
    writeFileSync(path, JSON.stringify({ ...cur, "agy:rival": rivalSeq }));
  }, 2);
  try {
    expect(s.mark("agy:x", 9)).toBe(7);
    // Poll for a work witness that the deferred flush actually ran, instead
    // of sleeping a fixed 300 ms and reading whatever the file holds: under
    // load the flush timer can fire after a fixed sleep expires, so the
    // assertions below would pass vacuously (agy:x still 7, rival intact)
    // even if the flush never ran — a case that never reaches the compared
    // work. The witness: the rival seq keeps advancing past 100 (the rival
    // ran) AND our flush's tmp file was written. persist() writes tmpPath
    // (`${path}.${pid}.${uniqTag}.tmp`) before its token gate; a refused
    // rename leaves that tmp behind (only the catch path unlinks it), so
    // its presence past the flush window proves the gate ran. A clean
    // re-merge rename consumes the tmp, so also accept agy:x === 9 landed
    // while the rival still advances. waitFor times out (fails) when
    // neither lands, never passing on an unrun flush.
    await waitFor(() => {
      let names: string[] = [];
      try {
        names = readdirSync(dir);
      } catch { /* dir gone mid-poll: poll again */ }
      const tmpLanded = names.some((n) => n.startsWith(`raced.json.${process.pid}.`) && n.endsWith(".tmp"));
      let rivalLive = false;
      let landedNine = false;
      try {
        const onDisk = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
        rivalLive = typeof onDisk["agy:rival"] === "number" && (onDisk["agy:rival"] as number) >= rivalSeq;
        landedNine = onDisk["agy:x"] === 9;
      } catch { /* rival mid-write: poll again */ }
      return rivalLive && (tmpLanded || landedNine);
    }, 5000, "deferred flush ran under rival writes (tmp or merged rename)");
  } finally {
    clearInterval(rivalTimer);
  }
  const afterRace = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  // The rival's last advance survived: our flush never renamed over it. The
  // expected value is the rival's latest written seq at teardown (above),
  // not a ">= 100" floor: a flush that dropped N rival advances yet left a
  // value past 100 passed the loose floor. clearInterval in finally runs
  // before this read, so no rival write can land between the two.
  expect(afterRace["agy:rival"], "rival cursor after race").toBe(rivalSeq);
  // agy:x on disk is either our pre-race 7 (refused rename) or 9 merged by a
  // flush that re-merged cleanly — never a stale snapshot missing the rival,
  // and never a rename that dropped agy:x altogether.
  expect([7, 9]).toContain(afterRace["agy:x"] as number);
  // Release the lock so the next flush persists uncontended: both cursors land.
  const { rmSync } = await import("node:fs");
  rmSync(lockDir, { recursive: true, force: true });
  expect(s.mark("agy:y", 3)).toBeNull();
  await waitFor(() => {
    try {
      const onDisk = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
      return onDisk["agy:x"] === 9 && typeof onDisk["agy:rival"] === "number" && onDisk["agy:y"] === 3;
    } catch {
      return false;
    }
  }, 5000);
});

test("a persisted cursor survives a fresh store on the same path (rename + parent-dir sync)", async () => {
  // persist() fsyncs the temp file, renames it, then fsyncs the parent
  // directory so the rename itself is durable; a fresh store must read the
  // advanced cursor back, not a resurrected empty/previous file.
  const dir = scratch();
  const file = join(dir, "seen.json");
  const s = seenStore(file);
  expect(s.mark("agy:durability-check", 7)).toBeNull();
  const fresh = seenStore(file);
  expect(fresh.mark("agy:durability-check", 8)).toBe(7);
});

test("trim at the entry cap drops the stalest advances, not the oldest-inserted live cursor", async () => {
  // 4096 cursors fill the cap; the first-inserted swarm is then the most
  // recently read one. Eviction must drop a cursor nobody touched since the
  // fill, not that just-advanced one (Map.set on an existing key keeps its
  // insertion slot, so insertion-order trim evicts the live cursor first
  // and a restart resurrects its whole board as new).
  const dir = scratch();
  const file = join(dir, "seen.json");
  const s = seenStore(file, FAST);
  for (let i = 0; i < 4096; i++) s.mark(`agy:fill${i}`, 1);
  await waitFor(() => {
    try {
      return Object.keys(JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>).length === 4096;
    } catch {
      return false;
    }
  }, 5000, "cap filled on disk");
  // The first-inserted swarm is revisited and advances; a new swarm then
  // pushes the store one past the cap and forces the trim on its flush.
  expect(s.mark("agy:fill0", 99)).toBe(1);
  expect(s.mark("agy:new", 1)).toBeNull();
  await waitFor(() => {
    try {
      const onDisk = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
      return onDisk["agy:fill0"] === 99 && onDisk["agy:new"] === 1;
    } catch {
      return false;
    }
  }, 5000, "live cursor and the new cursor survive the trim");
  const onDisk = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  expect(Object.keys(onDisk).length).toBe(4096);
  const fresh = seenStore(file);
  expect(fresh.mark("agy:fill0", 100)).toBe(99);
});

test("rapid same-size advances from two stores on one path never lose a cursor to a token-aliased rename", async () => {
  // The unlocked persist gate trusts fileToken to spot a rival rename during
  // the write window. Float-mtime/ino tokens alias when a rival rewrites
  // same-size cursors inside one timestamp quantum into a recycled inode
  // (same-size overwrites inside one timestamp quantum repeat the token over
  // consecutive renames), so the token carries nanosecond stamps and the
  // persist gate adds a content witness on the unlocked fall-through. This
  // races two stores through 30 interleaved advances each and requires every
  // cursor (plus the pre-seeded rival cursor) to survive on disk.
  const { renameSync } = await import("node:fs");
  const dir = scratch();
  const file = join(dir, "token.json");
  const tmp = `${file}.rival`;
  writeFileSync(tmp, JSON.stringify({ "agy:rival": 100 }));
  renameSync(tmp, file);
  const a = seenStore(file, FAST);
  const b = seenStore(file, FAST);
  for (let i = 1; i <= 30; i++) {
    a.mark(`agy:tok-a${i}`, i);
    b.mark(`agy:tok-b${i}`, i);
  }
  await waitFor(() => {
    try {
      const onDisk = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
      return onDisk["agy:tok-a30"] === 30 && onDisk["agy:tok-b30"] === 30 && onDisk["agy:rival"] === 100;
    } catch {
      return false;
    }
  }, 5000);
  // Every interleaved advance, not just the last one per store: a token-aliased
  // rename landing a stale snapshot drops a1..a29/b1..b29 while a30/b30/rival
  // still read back, so the wait above alone passes on exactly the loss this
  // test exists to forbid. Pin all 61 keys, no extras.
  const settled = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  expect(Object.keys(settled).sort()).toEqual(
    ["agy:rival", ...Array.from({ length: 30 }, (_, i) => `agy:tok-a${i + 1}`), ...Array.from({ length: 30 }, (_, i) => `agy:tok-b${i + 1}`)].sort(),
  );
  for (let i = 1; i <= 30; i++) {
    expect(settled[`agy:tok-a${i}`], `agy:tok-a${i}`).toBe(i);
    expect(settled[`agy:tok-b${i}`], `agy:tok-b${i}`).toBe(i);
  }
});

test("a corrupt send-log first line reads as none but warns once that it decides nothing", async () => {
  // lastExchange's corrupt-first-line null joined the other "decides
  // nothing" lanes (unreadable log, bad now/span): it must print once per
  // kind instead of passing silently as "no send yet", while a missing log
  // (the ordinary no-send case) stays silent. A fresh module load resets the
  // warn-once set, so the count below is exact. The spanMs both-bad call in
  // its own test above is likewise pinned on a fresh load there.
  const { lastExchange } = await import(`../server/agysend?agysend-warn=${Date.now()}-${randomUUID()}`);
  const conv = "11111111-1111-4111-8111-111111111111";
  const dir = scratch();
  writeFileSync(join(dir, `${conv}.jsonl`), `${JSON.stringify({ event: "sent", text: "hi", at: "bad" })}\n${JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "ok" } })}\n`);
  const { errors: errs, restore } = captureErrors();
  try {
    expect(lastExchange(`agy:antigravity-cli:${conv}`, dir)).toBeNull();
    expect(lastExchange(`agy:antigravity-cli:${conv}`, dir)).toBeNull();
    expect(errs.filter((m) => m.includes("first line") && m.includes("decides nothing")).length).toBe(1);
    expect(lastExchange("agy:antigravity-cli:22222222-2222-4222-8222-222222222222", dir)).toBeNull();
    expect(errs.filter((m) => m.includes("decides nothing")).length).toBe(1);
  } finally {
    restore();
  }
});

test("an unreadable summaries file warns it decides nothing instead of silently reading as no record", async () => {
  // Bench-verdict lane: summaryRows' open failure (existing db, mode 000)
  // mapped straight to NO_RECORD with no warn, so a send was refused as
  // confidently absent for a file never read — the same silent-fallback
  // class the corrupt-first-line lane above pins. A fresh module load
  // resets the warn-once set, so the count is exact. Missing-file absence
  // (no db at all) stays silent, never warns.
  const { sendToAgy } = await import(`../server/agysend?agysend-summarywarn=${Date.now()}-${randomUUID()}`);
  const { DatabaseSync } = await import("node:sqlite");
  const conv = "11111111-1111-4111-8111-111111111111";
  const dir = scratch();
  const root = join(dir, "root");
  mkdirSync(join(root, "antigravity-cli"), { recursive: true });
  const dbPath = join(root, "antigravity-cli", "conversation_summaries.db");
  const setup = new DatabaseSync(dbPath);
  setup.exec("create table conversation_summaries (conversation_id text primary key, workspace_uris text, status text, not_fully_idle numeric)");
  setup.prepare("insert into conversation_summaries values (?, ?, ?, ?)").run(conv, JSON.stringify([`file://${dir}`]), "CASCADE_RUN_STATUS_IDLE", 0);
  setup.close();
  const { chmodSync } = await import("node:fs");
  chmodSync(dbPath, 0o000);
  const { errors: errs, restore } = captureErrors();
  try {
    await expect(sendToAgy(`agy:antigravity-cli:${conv}`, "hi", join(dir, "logs"), root)).rejects.toThrow("no record");
    await expect(sendToAgy(`agy:antigravity-cli:${conv}`, "hi", join(dir, "logs"), root)).rejects.toThrow("no record");
    expect(errs.filter((m) => m.includes("summaries") && m.includes("decides nothing")).length).toBe(1);
    // Missing file is ordinary absence: still no record, and no new warning.
    const before = errs.length;
    await expect(sendToAgy(`agy:antigravity-cli:${conv}`, "hi", join(dir, "logs"), join(dir, "no-root"))).rejects.toThrow("no record");
    expect(errs.length).toBe(before);
  } finally {
    restore();
    chmodSync(dbPath, 0o644);
  }
});

test("a zero-padded lock stamp is garbage, not a live pid 1", async () => {
  // The claim writer stamps `${process.pid}` (never padded): "0001" reads as pid 1
  // through Number(), and pid 1 never exits, so the old stamp check refused every
  // send as still-being-handled forever instead of reclaiming the foreign lock as
  // stale — the same wedging class as the pinned "1e3"/"0x10" spellings. Plain
  // "1" still names a live holder and must still refuse.
  const { sendToAgy } = await import("../server/agysend");
  const conv = "33333333-3333-4333-8333-333333333333";
  const dir = scratch();
  const logs = join(dir, "logs");
  mkdirSync(logs, { recursive: true });
  const lock = join(logs, `${conv}.lock`);
  writeFileSync(lock, "1\n");
  await expect(sendToAgy(`agy:antigravity-cli:${conv}`, "hi", logs, join(dir, "no-root"))).rejects.toThrow("still being handled");
  expect(existsSync(lock)).toBe(true);
  for (const spelling of ["0001\n", "01\n", "0000000001\n"]) {
    writeFileSync(lock, spelling);
    await expect(sendToAgy(`agy:antigravity-cli:${conv}`, "hi", logs, join(dir, "no-root")), spelling).rejects.toThrow("no record");
    expect(existsSync(lock), spelling).toBe(false);
  }
});

test("a -0 send stamp normalises to 0 for the Object.is exchange compare", async () => {
  // A foreign/hand-written log line `"at":-0"` passes the safe-integer >= 0 schema
  // (`-0 < 0` is false), but agy-watch compares exchanges with Object.is, where
  // -0 and 0 differ: a rewrite between the spellings read as a changed exchange.
  // lastExchange normalises with `+ 0`, as timers' saneNow/spanMs already do.
  const { lastExchange } = await import("../server/agysend");
  const { exchangeEqual } = await import("../server/agy-watch");
  const conv = "55555555-5555-4555-8555-555555555555";
  const dir = scratch();
  writeFileSync(join(dir, `${conv}.jsonl`), '{"event":"sent","text":"hi","at":-0}\n');
  const ex = lastExchange(`agy:antigravity-cli:${conv}`, dir);
  expect(ex).not.toBeNull();
  expect(Object.is(ex!.at, -0)).toBe(false);
  expect(ex!.at).toBe(0);
  expect(exchangeEqual(ex, { ...ex!, at: 0 })).toBe(true);
});

test("Sprite fractional width keeps a fitting subnormal-ratio width instead of collapsing to 0", async () => {
  // The fractional lane formed fw*(h/fh) first: saneHeight/fh overflows to
  // Infinity for a subnormal fh (32/1e-320) even when fw*h/fh fits, so a
  // 1e-320 x 1e-320 sheet at height 32 read width 0 instead of 32. The fix
  // multiplies first and only falls back to the ratio order when fw*h itself
  // overflows, which keeps the fw=fh=1e308 lane (ratio order finite) and the
  // genuinely absurd widths (1e308 at scale 1) collapsing to 0 as before.
  const { Sprite } = await import("../client/art");
  const body = (Sprite as unknown as { type: (p: unknown) => { props: Record<string, unknown> } }).type;
  const widthOf = (sheet: object, height: number) =>
    (body({ sheet, row: 0, col: 0, height, phase: 0 }).props.style as { width: number }).width;
  const base = { uri: "data:,", rows: 1, cols: 4 };
  expect(widthOf({ ...base, frameW: 1e-320, frameH: 1e-320 }, 32)).toBe(32);
  expect(widthOf({ ...base, frameW: 5e-324, frameH: 5e-324 }, 32)).toBe(32);
  // Ratio-order lane: fw*h overflows but (fw/fh)*h fits.
  expect(widthOf({ ...base, frameW: 1e308, frameH: 1e308 }, 32)).toBe(32);
  expect(widthOf({ ...base, frameW: 1e308, frameH: 1e308 }, 4096)).toBe(4096);
  // Both orders overflow / width past the cap: still 0, never Infinity.
  expect(widthOf({ ...base, frameW: 1e308, frameH: 1 }, 32)).toBe(0);
  expect(widthOf({ ...base, frameW: 1, frameH: 1e-320 }, 32)).toBe(0);
  // Ordinary fractional sheet unchanged.
  expect(widthOf({ ...base, frameW: 2.5, frameH: 1.5 }, 10)).toBe(17);
});

test("members lanes equal their kept references: props gate, fused counts, row order", async () => {
  // SIMD-review lane equivalence (auto-fix, test-only): members.tsx carries
  // three hand-folded forms with no scalar reference beside them in this
  // file (their pins live in tests/native|tasks|art|render.test.ts, which
  // cover a subset of lanes): the memo gate membersPropsEqual (each of its
  // eight compared fields is a lane a dropped field would silently strand),
  // the fused one-pass postStats (register/rest lane over from+to+via+all,
  // seq edge lanes), and memberListRows (heading/member/retired order over
  // empty sections). Each is pinned here against an independent reference
  // computed in the test, so dropping one lane -- a field from the gate, a
  // via hit from the counts, the `collectLast=false` counts-only lane --
  // fails a named expect. Exact output is the contract (reference equality
  // for the gate, full map/row equality for the folds).
  const { memberListRowKey, memberListRows, membersPropsEqual, postStats } = await import("../client/members");
  const post = (from: string, to: string[], via: string[], all: boolean, seq: number) => ({ from, to, via, all, text: "", seq }) as never;

  // membersPropsEqual: identical props equal; changing any one compared
  // field (every lane) must read unequal; only onPosts/onRef may change.
  const base = {
    colors: {},
    art: {},
    coordinator: "lead",
    members: [],
    posts: [],
    navigation: undefined,
    hostId: "h1",
    onPosts: () => {},
    onRef: () => {},
    model: {},
  } as never;
  expect(membersPropsEqual(base, base)).toBe(true);
  expect(membersPropsEqual(base, { ...(base as object), onPosts: () => {}, onRef: () => {} } as never)).toBe(true);
  const changed: [string, unknown][] = [
    ["colors", {}],
    ["art", {}],
    ["coordinator", "other"],
    ["members", []],
    ["posts", []],
    ["navigation", {}],
    ["hostId", "h2"],
    ["model", {}],
  ];
  for (const [field, value] of changed) {
    expect(membersPropsEqual(base, { ...(base as Record<string, unknown>), [field]: value } as never), field).toBe(false);
  }

  // postStats fused counts vs the per-member reference scan (calls
  // semantics inlined: from, to, via, or @all from another sender, once
  // per member per post however many lanes hit it).
  const names = ["a", "b", "c", "d", "e", "f"];
  const members = names.map((name) => ({ name })) as never;
  const posts = [
    post("a", ["b", "c", "d", "e", "b"], ["a", "f", "f"], false, 5), // dup hits count once
    post("x", ["a", "b"], [], true, 9), // @all from an outsider calls every member
    post("a", [], [], false, 3),
    post("b", ["c"], ["a"], false, 0), // seq 0: counts, but no lastSeq lane
    post("b", ["c"], [], false, -2), // negative seq: same
    post("c", [], [], false, 2.5), // fractional seq: same
    post("c", [], [], false, Number.MAX_SAFE_INTEGER + 1), // unsafe seq: same
  ];
  const refCounts = new Map<string, number>();
  for (const name of names) {
    let n = 0;
    for (const p of posts as { from: string; to: string[]; via: string[]; all: boolean }[]) {
      if (p.from === name || p.to.includes(name) || p.via.includes(name) || (p.all && p.from !== name)) n++;
    }
    if (n > 0) refCounts.set(name, n);
  }
  const fused = postStats(members, posts);
  expect([...fused.counts.entries()].sort()).toEqual([...refCounts.entries()].sort());
  // Counts-only lane must give the same counts and an empty lastSeq map.
  const countsOnly = postStats(members, posts, false);
  expect([...countsOnly.counts.entries()].sort()).toEqual([...refCounts.entries()].sort());
  expect(countsOnly.lastSeq.size).toBe(0);
  // lastSeq lanes: max safe-integer seq per sender, keyed by sender even
  // when the sender is no member; zero/negative/fractional/unsafe ignored.
  expect(fused.lastSeq.get("a")).toBe(5);
  expect(fused.lastSeq.get("x")).toBe(9);
  expect(fused.lastSeq.get("b")).toBeUndefined();
  expect(fused.lastSeq.get("c")).toBeUndefined();
  expect(postStats([], []).counts.size).toBe(0);
  expect(postStats([], []).lastSeq.size).toBe(0);

  // memberListRows: headings only for non-empty sections (in order), the
  // retired toggle only when retired exist, retired members only when shown.
  const m = (name: string) => ({ name }) as never;
  const sections = [
    ["Needs attention", [m("a")]],
    ["Active", []],
    ["Standing by", [m("b"), m("c")]],
    ["Narrators and monitors", []],
  ] as never;
  expect(memberListRows(sections, [m("z")] as never, true).map(memberListRowKey)).toEqual([
    "h:Needs attention", "m:a", "h:Standing by", "m:b", "m:c", "retired-toggle", "m:z",
  ]);
  expect(memberListRows(sections, [m("z")] as never, false).map(memberListRowKey)).toEqual([
    "h:Needs attention", "m:a", "h:Standing by", "m:b", "m:c", "retired-toggle",
  ]);
  expect(memberListRows(sections, [] as never, true).map(memberListRowKey)).toEqual([
    "h:Needs attention", "m:a", "h:Standing by", "m:b", "m:c",
  ]);
  expect(memberListRows([] as never, [] as never, true)).toEqual([]);
  const rows = memberListRows(sections, [m("z")] as never, true);
  expect(rows[0]).toEqual({ kind: "heading", label: "Needs attention", count: 1 });
  expect(rows[5]).toEqual({ kind: "retired-toggle", count: 1 });
});

// SIMD-review lane equivalence (auto-fix, test-only): sees()'s one-scan fold
// (server/channels.ts) — ""/"main" short-circuit, "*" anywhere in the set, and
// a match in any slot — against the two-includes scalar reference it replaced,
// over every slot position on both sides of the match, not just the first entry.
test("sees one-scan fold matches the two-includes reference on every slot", async () => {
  const { sees } = await import("../server/channels");
  const reference = (set: readonly string[], channel: string): boolean =>
    channel === "" || channel === "main" || set.includes("*") || set.includes(channel);
  let compared = 0;
  for (const channel of ["", "main", "docs", "release", "*", "MAIN", "Docs"]) {
    for (const set of [[], ["*"], ["main"], ["docs"], ["*", "docs"], ["docs", "*"], ["main", "docs"], ["docs", "release"], ["x", "docs", "release"]] as readonly string[][]) {
      expect(sees(set, channel), `${JSON.stringify(set)} vs ${JSON.stringify(channel)}`).toBe(reference(set, channel));
      compared++;
    }
  }
  // Early-exit is lane-observable via getter-backed reads: the scan must stop
  // at the match (never read past it) and must read every entry on a miss.
  const tracked = (vals: string[]) => {
    let reads = 0;
    const proxy = new Proxy([...vals], {
      get(t, p, r) {
        if (typeof p === "string" && /^\d+$/.test(p)) reads++;
        return Reflect.get(t, p, r);
      },
    });
    return { proxy, reads: () => reads };
  };
  const hit = tracked(["a", "docs", "b"]);
  expect(sees(hit.proxy, "docs")).toBe(true);
  expect(hit.reads()).toBe(2);
  const miss = tracked(["a", "b", "c"]);
  expect(sees(miss.proxy, "docs")).toBe(false);
  expect(miss.reads()).toBe(3);
  expect(compared).toBe(63);
});

// SIMD-review lane equivalence (auto-fix, test-only): lint-shell.sh re-walks
// discovery and refuses when the two walks disagree, so a find/sort stage
// killed mid-stream cannot pass on a truncated prefix. A fake find whose
// second invocation drops one script (output truncated after the first
// line, still exit 0) must refuse naming the change between walks — deleting
// the rewalk comparison passes scripts unchecked with a clean "checked" line.
test("lint:shell refuses when its discovery re-walk disagrees with the first walk", async () => {
  const { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const repoRoot = join(import.meta.dir, "..");
  const dir = scratch();
  const fakeBin = join(dir, "..", `lint-shell-rewalk-bin-${process.pid}`);
  try {
    mkdirSync(join(dir, "scripts"), { recursive: true });
    mkdirSync(join(dir, "tests"), { recursive: true });
    writeFileSync(join(dir, "package.json"), "{}\n");
    writeFileSync(join(dir, ".tool-versions"), `bun ${Bun.version}\n`);
    writeFileSync(join(dir, "scripts", "lint-shell.sh"), readFileSync(join(repoRoot, "scripts/lint-shell.sh"), "utf8"));
    writeFileSync(join(dir, "scripts", "ok.sh"), "#!/bin/sh\necho ok\n");
    mkdirSync(fakeBin, { recursive: true });
    const sc = join(fakeBin, "shellcheck");
    writeFileSync(sc, "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then printf 'ShellCheck - x\\nversion: 0.10.0\\n'; exit 0; fi\necho checked:$@\n");
    chmodSync(sc, 0o755);
    const realFind = (Bun.which("find") ?? "/usr/bin/find").replace(/\n$/, "");
    const state = join(fakeBin, "calls");
    const fakeFind = join(fakeBin, "find");
    writeFileSync(
      fakeFind,
      `#!/bin/sh\nn=0\n[ -f "${state}" ] && n=$(cat "${state}")\nn=$((n + 1))\nprintf %s "$n" > "${state}"\nif [ "$n" -ge 2 ]; then\n  "${realFind}" "$@" | head -n 1\nexit 0\nfi\nexec "${realFind}" "$@"\n`,
    );
    chmodSync(fakeFind, 0o755);
    const env = { ...process.env, PATH: `${fakeBin}:${process.env.PATH ?? ""}` };
    const proc = Bun.spawn(["bash", "scripts/lint-shell.sh"], { cwd: dir, stdout: "pipe", stderr: "pipe", env });
    const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    expect(code, err).toBe(1);
    expect(err).toContain("changed between walks");
    expect(out).not.toContain("scripts checked");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(fakeBin, { recursive: true, force: true });
  }
});

// Concurrency (auto-fix): lintTree walks once, then parses. A target file
// added after the walk (a concurrent edit/regen) previously passed
// unchecked while the verdict printed "checked" over the old list — the
// add side of the TOCTOU lint-lines.sh already re-walks for. Pin the
// re-walk: a parse callback that plants a bad target mid-check refuses
// the whole run (exit 1) instead of passing.
test("lintTree re-walk refuses a target added after discovery", async () => {
  const { spawnSync } = await import("node:child_process");
  const dir = scratch();
  mkdirSync(join(dir, "tests"), { recursive: true });
  writeFileSync(join(dir, "package.json"), "{}\n");
    writeFileSync(join(dir, ".tool-versions"), `bun ${Bun.version}\n`);
  writeFileSync(join(dir, ".tool-versions"), `bun ${Bun.version}\n`);
  writeFileSync(join(dir, "good.json"), '{"a":1}\n');
  const script = join(dir, "lint.ts");
  writeFileSync(script, `
    import { writeFileSync } from "node:fs";
    import { lintTree } from ${JSON.stringify(join(import.meta.dir, "..", "scripts", "lint-tree.ts"))};
    let planted = false;
    lintTree({ label: "lint:json", kind: "JSON", noneHint: "(x)",
      isTarget: (n) => n.endsWith(".json"),
      parse: (text) => { if (!planted) { planted = true; writeFileSync("bad.json", "{nope\\n"); } JSON.parse(text); return null; } });
  `);
  const r = spawnSync("bun", [script], { cwd: dir, encoding: "utf8" });
  expect(r.status, r.stderr).toBe(1);
  expect(r.stderr).toContain("changed during the check");
});

// Concurrency (auto-fix): the sprite clock's reused snapshot buffer is
// filled and consumed across one tick. A style setter that synchronously
// re-dispatches the tick (nested dispatch from inside a paint) previously
// refilled the shared buffer under the outer loop — sprites double-stepped
// or were skipped. Pin the guard: a setter that re-enters step once must
// not advance any sprite twice; every sprite lands on tick-1 frame exactly.
test("createSpriteClock drops a reentrant tick dispatched from a style setter", async () => {
  const { createSpriteClock } = await import("../client/art");
  let step: (() => void) | null = null;
  const realSI = globalThis.setInterval, realCI = globalThis.clearInterval;
  (globalThis as unknown as { setInterval: unknown }).setInterval = (fn: () => void) => { step = fn; return 4242; };
  (globalThis as unknown as { clearInterval: unknown }).clearInterval = () => {};
  try {
    const clock = createSpriteClock(10);
    const mk = (onSet?: () => void) => {
      let cur = "";
      const style = { get transform() { return cur; }, set transform(v: string) { cur = v; onSet?.(); }, willChange: "" };
      return { style, cols: 4, w: 10, phase: 0, rowOffset: 0 };
    };
    let armed = false;
    const b = mk(() => { if (armed) { armed = false; step?.(); } });
    const a = mk();
    const stopA: () => void = clock.add(a);
    const stopB: () => void = clock.add(b);
    armed = true;
    (step as (() => void) | null)?.();
    expect(a.style.transform).toBe("translate3d(-10px, 0px, 0)");
    expect(b.style.transform).toBe("translate3d(-10px, 0px, 0)");
    stopA(); stopB();
  } finally {
    globalThis.setInterval = realSI; globalThis.clearInterval = realCI;
  }
});

// Concurrency (auto-fix): encodeGif's array form validates then writes.
// A getter-backed frames/delays array that passes validation tall and
// returns short/out-of-range on the write read previously produced a
// corrupt GIF from bytes nobody validated (the lzw() twin). Pin: each
// index is read once, the validated snapshot is what gets written, so a
// second-read short frame / masked delay either throws (delay) or is
// never seen (frame reads once).
test("encodeGif validates and writes the same single read of each frame/delay", async () => {
  const { encodeGif } = await import("../server/gif");
  const full = new Uint8Array(4);
  let frameReads = 0;
  const frames: Uint8Array[] = [full, full] as Uint8Array[];
  Object.defineProperty(frames, "1", {
    configurable: true, enumerable: true,
    get() { frameReads++; return frameReads === 1 ? full : new Uint8Array(1); },
  });
  const gif = encodeGif(2, 2, frames, [10, 10]);
  expect(frameReads).toBe(1);
  expect(gif.at(-1)).toBe(0x3b);
  // Delay lane: second read would be 70000 (masked to 4464 by u16 pre-fix).
  let delayReads = 0;
  const delays: number[] = [10, 10] as number[];
  Object.defineProperty(delays, "1", {
    configurable: true, enumerable: true,
    get() { delayReads++; return delayReads === 1 ? 10 : 70000; },
  });
  const gif2 = encodeGif(2, 2, [full, full], delays);
  expect(delayReads).toBe(1);
  expect(gif2.at(-1)).toBe(0x3b);
  // A delay that is out of range on its only read still refuses.
  expect(() => encodeGif(2, 2, [full], [70000])).toThrow(RangeError);
});

// Concurrency (auto-fix): a SharedArrayBuffer-backed Uint8Array is a genuine
// typed array, so it passed lzw's view/prototype guards — but another thread
// can mutate it during the consuming loop (run-to-completion covers one JS
// thread only), tearing the stream mid-encode. Pin: SAB-backed data refuses
// in lzw and, through writeFrame, in both encodeGif lanes.
test("lzw/encodeGif refuse a SharedArrayBuffer-backed frame another thread could mutate mid-encode", async () => {
  const { encodeGif, lzw } = await import("../server/gif");
  const sabPx = new Uint8Array(new SharedArrayBuffer(4));
  expect(() => lzw(sabPx, 8)).toThrow(TypeError);
  expect(() => encodeGif(2, 2, [sabPx], [10])).toThrow(TypeError);
  expect(() => encodeGif(2, 2, () => [[sabPx, 10] as const])).toThrow(TypeError);
});

// Concurrency (auto-fix): fetchSheets computed `missing` from getQueryData
// (caller code) and fetched from that stale snapshot: a sheet landing during
// the missing-check (reentrant setQueryData) was fetched again over the wire.
// Pin: the to-fetch set re-reads the cache, so the landed sheet is never
// re-requested.
test("fetchSheets does not re-fetch a sheet that landed during its missing-check", async () => {
  const { fetchSheets } = await import("../client/art");
  const cache = new Map<string, unknown>();
  const sheet = { uri: "mage-uri" } as never;
  let landed = false;
  const client = {
    getQueryData: (k: readonly string[]) => {
      if (!landed) {
        landed = true;
        cache.set(k[1]!, sheet);
      }
      return cache.get(k[1]!);
    },
    setQueryData: (k: readonly string[], v: unknown) => { cache.set(k[1]!, v); },
  } as never;
  let wireCalls = 0;
  const assets = async () => {
    wireCalls++;
    return { images: {} } as never;
  };
  await fetchSheets(client, assets as never, ["mage"]);
  expect(wireCalls).toBe(0);
});

// SIMD/threaded-lane equivalence (auto-fix, test-only): renderSwarmGif draws
// by incremental lanes (phaseNow over the cumulative posts, edgesOf in @all
// aggregate form, in-place perimeter/fill rects) while the lanes it replaced
// recomputed every frame from that stop's post prefix (phasesOf/edgesOf
// prefixes, per-cell rect fills). Existing pins freeze whole-GIF hashes for a
// few boards and sample node borders at sampled stops, but no pin compares
// every pixel of every frame against the prefix reference on support,
// ghost, @all-aggregate, done-tagged, sampled (>150 posts) boards, where edge/fill/text lanes diverge silently.
// Decode the GIF (the repo's unlzw shape) and compare each decoded frame
// pixel-for-pixel with a reference frame rebuilt from the stop prefix.
test("renderSwarmGif frames equal prefix-reference frames on support/ghost/@all/sampled boards", async () => {
  const { Canvas, renderSwarmGif } = await import("../server/gif");
  const { edgesOf, phasesOf } = await import("../shared/replay");
  type Post = { from: string; to: string[]; via: string[]; all: boolean; text: string; at: string; seq: number };
  type Board = { title: string; coordinator: string; members: { name: string; state: string; support: boolean }[]; posts: Post[] };
  const post = (from: string, to: string[], via: string[], all: boolean, text = "hi"): Post =>
    ({ from, to, via, all, text, at: "2026-01-01T00:00:00Z", seq: 0 });
  const member = (name: string, support = false) => ({ name, state: "waiting", support });

  const unlzw = (bytes: Uint8Array, minSize: number): Uint8Array => {
    const clear = 1 << minSize;
    let size = minSize + 1;
    let table: number[][] = [];
    const reset = (): void => { table = Array.from({ length: clear + 2 }, (_, i) => [i]); size = minSize + 1; };
    reset();
    const out: number[] = [];
    let pos = 0;
    let prev: number[] | null = null;
    const read = (): number => {
      const bi = pos >> 3;
      const bo = pos & 7;
      let v = bytes[bi]! >> bo;
      if (bo + size > 8) v |= bytes[bi + 1]! << (8 - bo);
      if (bo + size > 16) v |= bytes[bi + 2]! << (16 - bo);
      pos += size;
      return v & ((1 << size) - 1);
    };
    for (;;) {
      const code = read();
      if (code === clear) { reset(); prev = null; continue; }
      if (code === clear + 1) break;
      const entry: number[] = code < table.length ? table[code]! : [...prev!, prev![0]!];
      out.push(...entry);
      if (prev) table.push([...prev, entry[0]!]);
      prev = entry;
      if (table.length === (1 << size) && size < 12) size++;
    }
    return Uint8Array.from(out);
  };
  const parseFrames = (gif: Uint8Array): { height: number; frames: Uint8Array[] } => {
    const height = gif[8]! | (gif[9]! << 8);
    let i = 13;
    if (gif[10]! & 0x80) i += 3 * 2 ** ((gif[10]! & 7) + 1);
    const frames: Uint8Array[] = [];
    while (i < gif.length) {
      const b = gif[i++]!;
      if (b === 0x3b) break;
      if (b === 0x21) {
        i++;
        while (i < gif.length) { const sz = gif[i++]!; if (sz === 0) break; i += sz; }
        continue;
      }
      i += 8;
      const pk = gif[i++]!;
      if (pk & 0x80) i += 3 * 2 ** ((pk & 7) + 1);
      const ms = gif[i++]!;
      const chunks: Uint8Array[] = [];
      while (i < gif.length) { const sz = gif[i++]!; if (sz === 0) break; chunks.push(gif.subarray(i, i + sz)); i += sz; }
      const data = new Uint8Array(chunks.reduce((s, c) => s + c.length, 0));
      let o = 0;
      for (const c of chunks) { data.set(c, o); o += c.length; }
      frames.push(unlzw(data, ms));
    }
    return { height, frames };
  };

  const WIDTH = 720;
  const COLS = 5;
  const NODE_W = 130;
  const NODE_H = 18;
  const ROW_GAP = 56;
  const TOP = 40;
  const MAX_FRAMES = 150;
  const NAME_CAP = 171;
  const fit = (s: string): string => {
    const budget = Math.max(0, Math.floor((NODE_W - 8) / 8));
    return s.length <= budget ? s : `${s.slice(0, budget - 5)}.${s.slice(-4)}`;
  };
  const referenceFrames = (s: Board): { height: number; frames: Uint8Array[] } => {
    const support = new Set(s.members.filter((m) => m.support).map((m) => m.name));
    const names: string[] = [];
    const seen = new Set([s.coordinator]);
    if (!support.has(s.coordinator)) names.push(s.coordinator);
    outer: for (const p of s.posts) {
      if (!seen.has(p.from)) { seen.add(p.from); if (!support.has(p.from)) { names.push(p.from); if (names.length >= NAME_CAP) break outer; } }
      for (const t of p.to) if (!seen.has(t)) { seen.add(t); if (!support.has(t)) { names.push(t); if (names.length >= NAME_CAP) break outer; } }
    }
    const memberNames = new Set(s.members.map((m) => m.name));
    const pos = new Map(names.map((n, i) => {
      if (i === 0) return [n, { x: WIDTH / 2, y: TOP + NODE_H }] as const;
      const k = i - 1;
      const col = k % COLS;
      return [n, { x: (WIDTH / COLS) * col + WIDTH / COLS / 2, y: TOP + NODE_H + ROW_GAP * (Math.floor(k / COLS) + 1) + (col % 2) * (ROW_GAP / 4) }] as const;
    }));
    const rows = Math.ceil((names.length - 1) / COLS);
    const height = Math.min(TOP + ROW_GAP * (rows + 1) + NODE_H, 0xffff);
    const total = s.posts.length;
    const stops = total <= MAX_FRAMES
      ? Array.from({ length: total }, (_, i) => i + 1)
      : Array.from({ length: MAX_FRAMES }, (_, i) => Math.round(((i + 1) * total) / MAX_FRAMES));
    const title = s.title.replace(/[^\w #./-]/g, "");
    const frames: Uint8Array[] = [];
    for (const upto of stops.length ? stops : [0]) {
      const prefix = s.posts.slice(0, upto);
      const phases = phasesOf(names, prefix as never);
      const edges = edgesOf(prefix as never, false, []);
      const c = new Canvas(WIDTH, height);
      c.drawLower(8, 8, title.toLowerCase(), 2);
      c.text(WIDTH - 120, 8, `#${upto}/${total}`, 7);
      c.rect(8, 26, Math.round(((WIDTH - 16) * upto) / Math.max(total, 1)), 2, 2);
      for (const e of edges) {
        const a = pos.get(e.from);
        const b = pos.get(e.to);
        if (a && b) c.line(a.x, a.y, b.x, b.y, e.fresh ? 5 : 1);
      }
      for (const n of names) {
        const p = pos.get(n)!;
        const x = p.x - NODE_W / 2;
        const y = p.y - NODE_H / 2;
        if (y >= height) continue;
        const phase = memberNames.has(n) ? (phases.get(n) ?? null) : null;
        c.rect(x, y, NODE_W, NODE_H, phase === "working" ? 3 : phase === "waiting" ? 4 : 1);
        c.rect(x + 1, y + 1, NODE_W - 2, NODE_H - 2, 6);
        c.text(x + 5, y + 4, fit(n), phase === null || phase === "done" ? 7 : 2);
      }
      frames.push(Uint8Array.from(c.px));
    }
    return { height, frames };
  };

  const boards: [string, Board][] = [];
  boards.push(["support+ghost+@all+done", {
    title: "T [x] #1", coordinator: "coord",
    members: [member("coord"), member("a"), member("b"), member("supp", true)],
    posts: [
      post("supp", ["a", "ghost"], ["b"], false),
      post("a", ["supp"], [], true),
      post("ghost", ["coord"], [], false, "[done] y"),
      post("coord", ["supp"], [], false),
    ],
  }]);
  boards.push(["support-coordinator", {
    title: "T", coordinator: "coord",
    members: [member("coord", true), member("a")],
    posts: [post("coord", ["a"], [], false), post("a", ["coord"], [], false)],
  }]);
  {
    const posts: Post[] = [];
    const pool = ["s1", "s2", "s3"];
    for (let i = 0; i < 200; i++)
      posts.push(post(pool[i % 3]!, [pool[(i + 1) % 3]!], i % 5 === 0 ? ["s2"] : [], i % 4 === 0, i % 9 === 0 ? "[done] z" : "m" + i));
    posts.push(post("s1", ["s2"], [], true));
    posts.push(post("s2", ["s1"], [], true));
    boards.push(["sampled-202-@all", {
      title: "Sampled", coordinator: "coord",
      members: [member("coord"), member("s1"), member("s2"), member("s3")],
      posts,
    }]);
  }
  for (const [label, board] of boards) {
    const got = parseFrames(renderSwarmGif(board as never));
    const want = referenceFrames(board);
    expect(got.height, label).toBe(want.height);
    expect(got.frames.length, label).toBe(want.frames.length);
    for (let f = 0; f < want.frames.length; f++)
      expect(got.frames[f]!, `${label} frame ${f}`).toEqual(want.frames[f]!);
  }
}, 30_000);

// Hotpath lane equivalence: phasesOf settles @all before the to/via scans.
// Pin equality with the scalar references (phaseAt per name; a named-first
// two-pass settle) on @all posts that also name members, mixed to/via/@all
// on the newest post, and a trailing @all from the sender itself — the
// cross-product where settle order could flip a verdict if it leaked.
test("phasesOf @all-first settle matches phaseAt on to/via/@all cross-product boards", async () => {
  const { phaseAt, phasesOf } = await import("../shared/replay");
  type P = { from: string; to: string[]; via: string[]; all: boolean; text: string; at: string; seq: number };
  const post = (from: string, to: string[] = [], via: string[] = [], all = false, text = "hi"): P =>
    ({ from, to, via, all, text, at: "2026-01-01T00:00:00Z", seq: 0 });
  const boards: [string, string[], P[]][] = [
    ["all names a member too", ["a", "b", "c"], [post("a", ["b"], [], true)]],
    ["all then named call", ["a", "b", "c"], [post("a", [], [], true), post("b", ["c"], [], false)]],
    ["named call then all from another", ["a", "b", "c"], [post("b", ["c"], [], false), post("a", [], [], true)]],
    ["all from sender after own post", ["a", "b"], [post("a"), post("a", [], [], true)]],
    ["own post after all", ["a", "b"], [post("a", [], [], true), post("b", [], [], false, "[done] x")]],
    ["via and all together", ["a", "b", "c", "d"], [post("a", ["b"], ["c"], true)]],
    ["duplicate names", ["a", "a", "b"], [post("b", ["a"], [], true)]],
    ["absent name", ["a", "ghost"], [post("a", [], [], true)]],
    ["self-naming own post", ["a", "b"], [post("a", ["a", "b"], [], true, "[done] y")]],
  ];
  for (const [label, names, posts] of boards) {
    const got = phasesOf(names, posts as never);
    const want = new Map<string, "done" | "working" | "waiting">();
    for (const n of names) {
      const ph = phaseAt(n, posts as never);
      if (ph !== null && !want.has(n)) want.set(n, ph);
    }
    expect([...got.entries()], label).toEqual([...want.entries()]);
  }
});

// Concurrency: phaseAt/phasesOf and gif's applyPost share the exported DONE
// cursor. Resetting before reading p.text left a window where a hostile text
// getter poisons lastIndex between reset and test (cursor 7 observed at test;
// flips the verdict the day DONE gains /g or /y). Pin the ordering in all
// three lanes, mirroring overview's capture-before-reset guard.
test("phaseAt/phasesOf/renderSwarmGif capture text before resetting DONE", async () => {
  const { DONE, phaseAt, phasesOf } = await import("../shared/replay");
  const { renderSwarmGif } = await import("../server/gif");
  const realTest = DONE.test.bind(DONE);
  const seen: number[] = [];
  DONE.test = ((s: string) => { seen.push(DONE.lastIndex); return realTest(s); }) as typeof DONE.test;
  const evil = () => Object.defineProperty({ seq: 1, from: "a", to: [] as string[], via: [] as string[], all: false }, "text", {
    get() { DONE.lastIndex = 7; return "[done] x"; },
  });
  try {
    expect(phaseAt("a", [evil() as never])).toBe("done");
    expect(seen).toEqual([0]);
    seen.length = 0;
    expect(phasesOf(["a"], [evil() as never]).get("a")).toBe("done");
    expect(seen).toEqual([0]);
    seen.length = 0;
    renderSwarmGif({ title: "t", coordinator: "a", members: [{ name: "a", state: "waiting", support: false }], posts: [evil()] } as never);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((c) => c === 0)).toBe(true);
  } finally { DONE.test = realTest; DONE.lastIndex = 0; }
});

// Bench-verdict lane (auto-fix): stepDelay's two-slot memo claims output is
// exact for every input ("a miss replaces the older slot, so output is
// exact", shared/replay.ts), and its only existing pin calls each input
// once, so a memo that ignored speed (returning the other slot's delay),
// keyed on the wrong slot, or let a NaN/non-positive speed poison a slot
// passed unseen. Drive the memo through its slots: alternate two speeds on
// one pair, re-read evicted inputs, and interleave garbage speeds, each
// verdict against the uncached scalar expectation (gap/speed, clamps and
// early returns written out here, not read from the memo).
test("stepDelay memo matches the uncached scalar across slot alternation and garbage speeds", async () => {
  const { stepDelay } = await import("../shared/replay");
  const prev = "2026-01-01T00:00:00Z";
  const next = "2026-01-01T00:00:10Z";
  // Scalar must be stepDelayUncached verbatim (shared/replay.ts): NaN gap -> MIN,
  // else round(clamp(gap, MIN, MAX)) — clamp BEFORE any finiteness test, so a
  // subnormal speed overflowing gap to Infinity reads MAX (10000), not MIN, and a
  // 49ms gap reads MIN (50), not 49. The prior scalar (`!finite||<=0 -> 50`, no MIN
  // floor) disagreed with production on both lanes, so widening this sweep to those
  // lanes would fail an unchanged build (fail-no-op) while the shipped lanes passed
  // it vacuously — a reference that never reproduced itself decides nothing.
  const scalar = (p: string | undefined, n: string | undefined, speed: number): number => {
    if (!Number.isFinite(speed) || speed <= 0) return 50;
    const gap = ((n ? Date.parse(n) : Number.NaN) - (p ? Date.parse(p) : Number.NaN)) / speed;
    if (Number.isNaN(gap)) return 50;
    return Math.round(Math.min(10_000, Math.max(50, gap)));
  };
  let compared = 0;
  const check = (p: string | undefined, n: string | undefined, speed: number): void => {
    expect(stepDelay(p, n, speed), `${String(p)}->${String(n)} @${String(speed)}`).toBe(scalar(p, n, speed));
    compared++;
  };
  // Prime both slots with two speeds on one pair, then alternate: a memo
  // returning the wrong slot's delay (speed ignored) fails the check.
  check(prev, next, 1);
  check(prev, next, 2);
  for (let i = 0; i < 3; i++) {
    check(prev, next, 1);
    check(prev, next, 2);
    check(prev, next, 5);
  }
  // Garbage speeds step at the minimum and must not poison a slot: the
  // valid speed after them still computes (and still matches scalar).
  check(prev, next, Number.NaN);
  check(prev, next, 0);
  check(prev, next, -0);
  check(prev, next, Number.POSITIVE_INFINITY);
  check(prev, next, 2);
  check(prev, next, 1);
  // Other pairings through the same slots: unparseable and missing times.
  check(undefined, next, 2);
  check(prev, undefined, 2);
  check("garbage", next, 1);
  check(prev, next, 1);
  check(prev, next, 2);
  // Floor/overflow lanes the prior scalar mis-stated (see scalar): a 49ms gap
  // clamps to MIN 50 (not 49), a subnormal speed overflowing the gap to
  // Infinity clamps to MAX 10000 (not MIN), and a zero/negative gap clamps
  // to MIN — each through both memo slots. Without these, a memo returning
  // the raw rounded gap passed this pin while violating the clamp contract.
  check(prev, "2026-01-01T00:00:00.049Z", 1);
  check(prev, "2026-01-01T00:00:00.049Z", 2);
  check(prev, next, 1e-320);
  check(prev, next, 5e-324);
  check(prev, prev, 1);
  check(next, prev, 1);
  check(prev, "2026-01-01T00:00:00.051Z", 1);
  // Exact sweep size: a dropped check must fail, not pass vacuously.
  expect(compared).toBe(29);
});

// Bench-verdict lane (auto-fix): the renderSwarmGif DONE-cursor pin below
// asserted only that the hostile getter ran (seen.length > 0) — a render
// that consulted DONE twice on plain posts, or never reset before a later
// post, still passed. Pin the exact sample count instead: one DONE test
// per post, every sample reading cursor 0 (captured before the getter
// poisons it). A swapped capture/read order flips a sample to 7; a
// skipped post drops the count.
test("renderSwarmGif samples DONE exactly once per post, always at cursor 0", async () => {
  const { DONE } = await import("../shared/replay");
  const { renderSwarmGif } = await import("../server/gif");
  const realTest = DONE.test.bind(DONE);
  const seen: number[] = [];
  DONE.test = ((s: string) => { seen.push(DONE.lastIndex); return realTest(s); }) as typeof DONE.test;
  const mk = (seq: number, text: string) =>
    Object.defineProperty({ seq, from: "a", to: [] as string[], via: [] as string[], all: false }, "text", {
      get() { DONE.lastIndex = 7; return text; },
    });
  try {
    renderSwarmGif({
      title: "t", coordinator: "a",
      members: [{ name: "a", state: "waiting", support: false }],
      posts: [mk(1, "[done] x"), mk(2, "[done] y"), mk(3, "plain")],
    } as never);
    expect(seen).toEqual([0, 0, 0]);
  } finally {
    DONE.test = realTest;
    DONE.lastIndex = 0;
  }
});

// SIMD-review lane equivalence (auto-fix, test-only): parseTime's calendar
// validity check (client/bits.tsx realCalendarDate) is duplicated in two
// lanes — the fast space-form lane and the rewrite lane — over constants
// read from the stamp's own digits. The existing pins name one
// representative per family (a non-leap Feb 29, a 30-day month's 31st, a
// century non-leap in each lane), so a leap rule loosened by one lane
// (year%100 dropped, Feb's dim off by one, a month's days swapped) passes
// those representatives while admitting a nonexistent day the scalar
// calendar rejects — or rejecting a real one. Sweep every month's
// boundary days across leap-rule years (ordinary leap, century non-leap,
// 400-divisible leap, year 0) in all three stamp shapes the lanes take
// (space fast lane, T rewrite lane, date-only rewrite lane) against an
// independent calendar reference: a nonexistent day reads NaN, a real
// day reads the legacy rewrite's instant. Month 13 / day 00 are Date.parse's
// own NaN on both sides and stay out of the sweep.
test("parseTime calendar validity matches the independent reference at every month boundary", async () => {
  const { parseTime } = await import("../client/bits");
  const legacy = (t: string): number => {
    const s = t.trim();
    return Date.parse(s.includes("T") ? s : s.replace(/\s+/, "T"));
  };
  const eq = (a: number, b: number): boolean => (Number.isNaN(a) && Number.isNaN(b)) || a === b;
  const realDay = (y: number, m: number, d: number): boolean => {
    if (m < 1 || m > 12 || d < 1) return false;
    const leap = y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);
    const dim = m === 2 ? (leap ? 29 : 28) : m === 4 || m === 6 || m === 9 || m === 11 ? 30 : 31;
    return d <= dim;
  };
  const p2 = (n: number): string => String(n).padStart(2, "0");
  let compared = 0;
  for (const y of [0, 1, 4, 99, 100, 400, 1900, 2000, 2023, 2024, 2100, 2400]) {
    for (let m = 1; m <= 12; m++) {
      for (const d of [1, 28, 29, 30, 31, 32]) {
        const date = `${String(y).padStart(4, "0")}-${p2(m)}-${p2(d)}`;
        for (const t of [`${date} 10:00:00`, `${date}T10:00:00Z`, date]) {
          const want = realDay(y, m, d) ? legacy(t) : Number.NaN;
          expect(eq(parseTime(t), want), t).toBe(true);
          compared++;
        }
      }
    }
  }
  // Exact sweep size (12 years x 12 months x 6 days x 3 shapes): a dropped
  // lane must fail, not pass vacuously.
  expect(compared).toBe(2592);
});

// Concurrency (auto-fix): WarmScheduler armed each dwell callback to delete+fire
// unconditionally. A callback already queued when a re-enter/leave/clear ran
// clearTimeout still fires in runtimes that cannot recall a posted timer task:
// it fired a cancelled warm AND deleted the live replacement arm from the map,
// stranding that arm untracked so a later leave/clear could no longer cancel it
// (a warm firing after unmount). Pin the generation guard: only the
// still-tracked arm for an id may fire, driven by hand like tasks.test.ts.
test.serial("WarmScheduler drops a stale queued dwell callback without untracking the live arm", async () => {
  const { WarmScheduler } = await import("../client/screens");
  type Timer = { fn: () => void; cleared: boolean };
  const timers: Timer[] = [];
  const realSet = globalThis.setTimeout;
  const realClear = globalThis.clearTimeout;
  globalThis.setTimeout = ((fn: Timer["fn"]) => {
    const timer: Timer = { fn, cleared: false };
    timers.push(timer);
    return timer as unknown as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((timer: unknown) => {
    const hit = timers.find((x) => (x as unknown) === timer);
    if (hit) hit.cleared = true;
  }) as typeof clearTimeout;
  const fired: string[] = [];
  const sched = new WarmScheduler((id) => fired.push(id));
  try {
    // Re-enter: arm1 cancelled, arm2 live. Arm1's already-queued callback runs
    // anyway (the posted-task race): it must neither fire nor untrack arm2.
    sched.enter("a");
    const arm1 = timers[timers.length - 1]!;
    sched.enter("a");
    const arm2 = timers[timers.length - 1]!;
    arm1.fn();
    expect(fired).toEqual([]);
    // Leave cancels arm2 through the map; its queued callback likewise drops.
    sched.leave("a");
    arm2.fn();
    expect(fired).toEqual([]);
    expect(arm2.cleared).toBe(true);
    // A live arm still fires exactly once and untracks itself.
    sched.enter("b");
    timers[timers.length - 1]!.fn();
    expect(fired).toEqual(["b"]);
    // Clear (unmount) drops a queued callback the same way.
    sched.enter("c");
    const armC = timers[timers.length - 1]!;
    sched.clear();
    armC.fn();
    expect(fired).toEqual(["b"]);
  } finally {
    globalThis.setTimeout = realSet;
    globalThis.clearTimeout = realClear;
  }
});

// lint-yaml's signed hex/octal fold must match Bun.YAML's collapse: -0x10
// and -16 (and -0o20, -0x0/0) are one object key, so duplicates across
// spellings refuse. Number("-0x10") is NaN, so the fold re-applies the
// sign to the magnitude; a fold that dropped it read "-0x10" as its own
// key and passed duplicate negatives the parser silently last-wins.
// Planted-fault pin: reverting to Number(signedBody) makes every signed
// case below fail. Distinct-sign and string-stayed pairs stay clean, so
// the fold cannot pass by refusing everything.
test("lint:yaml signed hex/octal keys fold onto their decimal twins", async () => {
  const { yamlLintVerdict } = await import("../scripts/lint-yaml");
  const dup = (k: string) => "duplicate mapping key " + JSON.stringify(k);
  const hits: [string, string][] = [
    ["a: {-0x10: 1, -0x10: 2}\n", dup("-16")],
    ["a: {-0x10: 1, -16: 2}\n", dup("-16")],
    ["a: {-16: 1, -0x10: 2}\n", dup("-16")],
    ["a: {-0o20: 1, -16: 2}\n", dup("-16")],
    ["a: {-0x0: 1, 0: 2}\n", dup("0")],
    ["a: {-0x0: 1, -0x0: 2}\n", dup("0")],
  ];
  for (const [text, want] of hits) expect(yamlLintVerdict(text), text.trim()).toBe(want);
  const clean = [
    "a: {-0x1: 1, 1: 2}\n",
    "a: {-0x10: 1, .nan: 2}\n",
    "a: {0b101: 1, 5: 2}\n",
    "a: {1_000: 1, 1000: 2}\n",
    "a: {-0x10000000000000000: 1, -16: 2}\n",
  ];
  for (const text of clean) expect(yamlLintVerdict(text), text.trim()).toBeNull();
  // Over-u64 spellings stay strings in Bun: identical spellings collide,
  // a decimal twin does not. At the exact -2^63 bound the magnitude folds
  // through the same decimal string Bun stores, so the pair refuses too.
  expect(yamlLintVerdict("a: {-0x10000000000000000: 1, -0x10000000000000000: 2}\n")).toBe(
    dup("-0x10000000000000000"),
  );
  expect(yamlLintVerdict("a: {-0x8000000000000000: 1, -0x8000000000000000: 2}\n")).toBe(
    dup("-9223372036854776000"),
  );
});

// Block (non-flow) negative keys: a mapping key starting with `-` at its
// column (`-1:`, `-x:`, `-0x10:`) is a key in Bun's parse, not a sequence
// entry, but the block scan's bare-dash branch (`-` alone / `-x` scalar
// entries) skipped every dash-led line whole, so block duplicates of
// negative keys passed while the flow spelling of the same fold refused
// (above). The fallthrough is colon-gated: `- -1: a` / `- -1: b` are two
// distinct sequence entries (clean), `- -x` scalars stay scalars, and a
// block-scalar body under a negative key is still scalar text. Planted
// fault: restoring the unconditional bare-dash skip fails every hit.
test("lint:yaml block negative keys fold and refuse duplicates like flow keys", async () => {
  const { yamlLintVerdict } = await import("../scripts/lint-yaml");
  const dup = (k: string) => "duplicate mapping key " + JSON.stringify(k);
  const hits: [string, string][] = [
    ["-1: a\n-1: b\n", dup("-1")],
    ["-16: a\n-0x10: b\n", dup("-16")],
    ["-0x0: x\n0: y\n", dup("0")],
    ["-0: x\n0: y\n", dup("0")],
    ["-.5: a\n-.5: b\n", dup("-0.5")],
    ["-x: a\n-x: b\n", dup("-x")],
    ["-: a\n-: b\n", dup("-")],
    ["-1e2: x\n-100: y\n", dup("-100")],
    ["-0o20: x\n-16: y\n", dup("-16")],
    ["a:\n  -2: x\n  -2: y\n", dup("-2")],
    ["- -1: a\n  -1: b\n", dup("-1")],
    ["x:\n  - -1: a\n    -1: b\n", dup("-1")],
    ["- - -1: a\n    -1: b\n", dup("-1")],
    ["- -a: 1\n  -a: 2\n", dup("-a")],
    ["- x: 1\n  -y: 2\n  -y: 3\n", dup("-y")],
    ["-1: |\n  a: 1\n  a: 2\n-1: b\n", dup("-1")],
    ["- -1: a\n  -1: |\n    x: 1\n    x: 2\n", dup("-1")],
  ];
  for (const [text, want] of hits) expect(yamlLintVerdict(text), text.trim()).toBe(want);
  const clean: [string, string | null][] = [
    ["- -1: a\n- -1: b\n", null],
    ["x:\n  - -1: a\n  - -1: b\n", null],
    ["- -x\n- -x\n", null],
    ["- -1\n- -1\n", null],
    ["-\n- x\n- x\n", null],
    ["-1: a\n1: b\n", null],
    ["-1: a\n-2: b\n", null],
    ["k: some long\n  -notakey\nj: 1\nj: 2\n", dup("j")],
    ["-1: |\n  a: 1\n  a: 1\n2: x\n2: y\n", dup("2")],
  ];
  for (const [text, want] of clean) expect(yamlLintVerdict(text), text.trim()).toBe(want);
});
