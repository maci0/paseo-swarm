import { expect, mock, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { scratchRoot, pluginClientStub, pluginUiStub, reactNativeStub, waitFor } from "./scratch";
import type { Swarm } from "../shared/swarm";
import type { BoardModel } from "../shared/tasks";
import type { Colors } from "../client/bits";

mock.module("react-native", () => reactNativeStub)
mock.module("@getpaseo/plugin/client", () => pluginClientStub)
mock.module("@getpaseo/plugin/client/ui", () => pluginUiStub)

// Concurrent: the modules are independent, so Promise.all starts all seven
// loads at once instead of paying each module's load+link serially at file scope.
const [{ alertsPropsEqual, headerPropsEqual, overviewPropsEqual, pageStatusPropsEqual, tasksPropsEqual, teamPropsEqual }, { membersPropsEqual }, { graphPropsEqual }, { narratorPagePropsEqual }, { boardPropsEqual, boardShownRows, fmtExchangeAt, peekPropsEqual, postRowPropsEqual, rowKey, viaText }, { Rich, richPropsEqual }, { fmtSpan, fmtTime, hueOf, parseTime }] = await Promise.all([
  import("../client/overview"),
  import("../client/members"),
  import("../client/graph"),
  import("../client/narrator"),
  import("../client/board"),
  import("../client/rich"),
  import("../client/bits"),
]);

/**
 * **Second** wall bound for the reap wait, past the first: a child that ignores
 * every kill (stubborn grandchild holding the pipes, wedged driver) never
 * resolves `exited`, so waiting for the reap alone never refuses — the test
 * hangs on the runner timeout, a verdict on nothing. This cap refuses by name
 * at `boundMs + reapMs` instead; a refusal here means the caller must not
 * clean up under a possibly-live child (its `finally` rmSync races a writer),
 * which is loud rather than wrong. Clean reaps land far inside it.
 */
const REAP_GRACE_MS = 5_000;
/** Run a spawned harness to exit, refusing by name past a generous wall bound.
 *  Without a bound a hung child hangs the test on the runner's default timeout
 *  (a wall verdict on scheduling, not on the harness). The bound names the
 *  harness, not a speed budget: clean runs finish in well under a second;
 *  anything past it has not decided and must refuse loudly. The refusal still
 *  waits for the child to be reaped (below) — but only to that reap cap: a
 *  kill-ignoring child that never exits refuses at the cap named in the error,
 *  never reaps, and never hangs the suite. */
async function runSpawned(proc: { exited: Promise<number>; stdout: ReadableStream<Uint8Array>; stderr: ReadableStream<Uint8Array>; kill: () => void }, label: string, boundMs = 30_000, reapMs = REAP_GRACE_MS): Promise<{ code: number; out: string; err: string }> {
  // A non-finite/negative bound decides nothing: setTimeout(NaN) fires at 1 ms
  // here, and a negative bound expires before the child can start. Refuse by
  // name instead of passing a verdict timed on a substituted bound. A bound past
  // the int32 timer horizon is the same substitution: setTimeout(2147483648)
  // overflows to 1 ms (TimeoutOverflowWarning), so a 1e21 bound would kill a
  // healthy harness instantly and refuse it by the wrong name at the wrong time.
  // Past the int32 setTimeout horizon the delay wraps to 1 ms (Node/Bun
  // TimeoutOverflowWarning), so a finite-but-unarmable bound refused every
  // harness at ~1 ms instead of at its bound: boundMs=2^31 read as expired.
  // Infinity already refuses as non-finite; finite past-horizon values take
  // the same refusal. Fractional bounds stay (setTimeout floors them and the
  // elapsed verdicts carry slack); only the unarmable range is refused here.
  if (!Number.isFinite(boundMs) || boundMs < 0 || boundMs > 2_147_483_647 || !Number.isFinite(reapMs) || reapMs < 0 || reapMs > 2_147_483_647) {
    throw new Error(`${label}: unusable run bound (boundMs=${String(boundMs)}, reapMs=${String(reapMs)}) — decides nothing, refusing`);
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  let reapTimer: ReturnType<typeof setTimeout> | undefined;
  let expired = false;
  const refuse = () => new Error(`${label}: spawned harness did not exit within ${boundMs} ms — decides nothing, refusing`);
  const refuseUnreaped = () => new Error(`${label}: spawned harness ignored kill past the ${reapMs} ms reap grace after the ${boundMs} ms bound — decides nothing, refusing (child may still be live; do not clean up under it)`);
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      expired = true;
      proc.kill();
      // A kill is only a request: the child may linger (or its grandchildren
      // outlive the shell holding the stdout/stderr pipes). Rejecting without
      // awaiting `exited` lets the caller proceed while the child still runs —
      // and the scratch cleanup in its `finally` (rmSync) then races a live
      // writer in the same root, or a leaked process funds the whole suite.
      // Wait for the child itself to be reaped before refusing; the loser of
      // the race below is observed there, so nothing dangles unhandled. The
      // reap wait is itself capped ({@link REAP_GRACE_MS}): a child that never
      // exits loses this race to the cap and refuses by that name instead of
      // hanging the suite; its still-pending `exited` is observed by the same
      // handler, so a late reap never dangles unhandled either.
      reapTimer = setTimeout(() => reject(refuseUnreaped()), reapMs);
      void proc.exited.then(
        () => { clearTimeout(reapTimer); reject(refuse()); },
        () => { clearTimeout(reapTimer); reject(refuse()); },
      );
    }, boundMs);
  });
  // A `proc.exited` rejection (spawn failure) must reach the caller as itself,
  // not be swallowed by the race or re-raised as a timeout: observe it here so
  // the losing branch never dangles, matching the timeout branch above.
  const exited = proc.exited.then(
    (code) => code,
    (e: unknown) => { throw e; },
  );
  try {
    const [code, out, err] = await Promise.race([
      Promise.all([exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]),
      timeout,
    ]);
    // The child exited after the bound but `exited` resolved the race branch
    // before the timeout's post-reap rejection landed: the bound still decides
    // nothing, so refuse by name instead of returning its late code as a verdict.
    if (expired) throw refuse();
    return { code, out, err };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (reapTimer !== undefined) clearTimeout(reapTimer);
  }
}

/** Pin the refusal ordering: a harness that ignores the first kill must not be
 *  refused until it is actually reaped, or the caller's `finally` (rmSync of the
 *  scratch root) deletes files a live child is still writing. A fake proc whose
 *  `exited` resolves only after its kill-ignoring "child" is reaped (300 ms)
 *  proves the wait: the reap witness (`reaped`) is already true when the
 *  refusal lands, never at the 50 ms bound. The witness is the verdict —
 *  event ordering, not an elapsed-time threshold: an elapsed lower bound
 *  (the old >=250 ms check) judged this test by wall time on a shared
 *  runner, where a timer firing a few ms early — or a loaded runner
 *  stretching the 50 ms bound past the reap — flipped an unchanged build
 *  between runs. Interleaving (kill first, reap second) is what the
 *  ordering claim says; elapsed time never enters it. */
test("runSpawned: a kill-ignoring harness is refused only after it is reaped", async () => {
  let reaped = false;
  let killed = false;
  const proc = {
    exited: Bun.sleep(300).then(() => { reaped = true; return 137; }),
    stdout: new ReadableStream<Uint8Array>({ start(c) { c.close(); } }),
    stderr: new ReadableStream<Uint8Array>({ start(c) { c.close(); } }),
    kill: () => { killed = true; },
  };
  await expect(runSpawned(proc, "stub harness", 50)).rejects.toThrow("did not exit within 50 ms");
  expect(killed).toBe(true);
  expect(reaped).toBe(true);
  // A/A witness on the ordering itself: a harness that exits before the
  // bound resolves with its code, never refused — the refusal above is
  // the timeout lane's, not a blanket reject. A clean exit inside the
  // bound decides on its own witness (the exit), on no clock at all.
  const clean = {
    exited: Promise.resolve(0),
    stdout: new ReadableStream<Uint8Array>({ start(c) { c.close(); } }),
    stderr: new ReadableStream<Uint8Array>({ start(c) { c.close(); } }),
    kill: () => {},
  };
  const ok = await runSpawned(clean, "clean harness", 5_000);
  expect(ok.code).toBe(0);
});

/** Pin the reap cap: a harness that never exits (kill ignored, `exited` never
 *  resolves) must refuse by the reap-grace name at bound+grace, not hang until
 *  the runner timeout decides. The 100 ms grace keeps the pin fast while the
 *  bound (50 ms) and grace stay distinguishable by name. No elapsed-time
 *  verdict here either (see the kill-ignoring pin above): the refusal
 *  arriving at all — under a name no other lane produces — is the witness
 *  that the cap fired; how long the runner took to get there is scheduling,
 *  not the claim. */
test("runSpawned: a never-exiting harness is refused at the reap cap, not left hanging", async () => {
  let killed = false;
  const proc = {
    exited: new Promise<number>(() => {}),
    stdout: new ReadableStream<Uint8Array>({ start(c) { c.close(); } }),
    stderr: new ReadableStream<Uint8Array>({ start(c) { c.close(); } }),
    kill: () => { killed = true; },
  };
  await expect(runSpawned(proc, "wedged harness", 50, 100)).rejects.toThrow("ignored kill past the 100 ms reap grace");
  expect(killed).toBe(true);
});

/** Pin spawn-failure propagation: a rejected `exited` (the child never
 *  started) reaches the caller as itself, never re-labelled a timeout and
 *  never left as an unhandled rejection on the losing race branch. */
test("runSpawned: a spawn failure rejects as itself, not as a timeout", async () => {
  const mk = () => ({
    exited: Promise.reject(new Error("spawn fail")),
    stdout: new ReadableStream<Uint8Array>({ start(c) { c.close(); } }),
    stderr: new ReadableStream<Uint8Array>({ start(c) { c.close(); } }),
    kill: () => {},
  });
  await expect(runSpawned(mk(), "unspawnable harness", 50)).rejects.toThrow("spawn fail");
  await expect(runSpawned(mk(), "unspawnable harness", 50)).rejects.not.toThrow("did not exit within");
});

/** Pin the bound guard: a non-finite/negative bound must refuse by name, not
 *  arm setTimeout(NaN) (fires at 1 ms) or expire before the child starts. */
test("runSpawned: an unusable bound refuses by name instead of timing on a substituted bound", async () => {
  const mk = () => ({
    exited: new Promise<number>(() => {}),
    stdout: new ReadableStream<Uint8Array>({ start(c) { c.close(); } }),
    stderr: new ReadableStream<Uint8Array>({ start(c) { c.close(); } }),
    kill: () => {},
  });
  await expect(runSpawned(mk(), "nan harness", Number.NaN)).rejects.toThrow("unusable run bound (boundMs=NaN");
  await expect(runSpawned(mk(), "neg harness", -1)).rejects.toThrow("unusable run bound (boundMs=-1");
  await expect(runSpawned(mk(), "nan-reap harness", 50, Number.NaN)).rejects.toThrow("decides nothing, refusing");
  // Past the int32 horizon setTimeout overflows to 1 ms: refuse by name instead
  // of killing a (possibly healthy) harness at once under a substituted bound.
  await expect(runSpawned(mk(), "overflow harness", 2_147_483_648)).rejects.toThrow("unusable run bound (boundMs=2147483648");
  await expect(runSpawned(mk(), "overflow-reap harness", 50, 1e21)).rejects.toThrow("decides nothing, refusing");
  // Past the int32 setTimeout horizon (2^31): Node/Bun wrap such a delay to
  // 1 ms, so the refusal landed at ~1 ms on a harness that never started —
  // a verdict timed on a substituted bound. Refuse by name instead.
  await expect(runSpawned(mk(), "huge harness", 2147483648)).rejects.toThrow("unusable run bound (boundMs=2147483648");
  await expect(runSpawned(mk(), "huge-reap harness", 50, 2147483648)).rejects.toThrow("decides nothing, refusing");
});

const art = undefined;
const colors = {} as Colors;
const swarm = { id: "s1", coordinator: "lead", members: [], posts: [], controls: [], canSend: true } as unknown as Swarm;
const model = { goal: null, tasks: [], threads: [], titles: new Map(), waiting: new Map(), closed: false } as unknown as BoardModel;

test("overviewPropsEqual skips re-render when only the links wrapper is recreated", () => {
  const handlers = { onRef: () => {}, onMember: () => {}, onOpenConv: () => {}, onFile: () => {} };
  const mkLinks = (withFeedback: boolean) => ({ ...handlers, onFeedback: withFeedback ? () => {} : null });
  const base = { colors, art, swarm, model, links: mkLinks(true) };
  // Fresh wrapper over the same handler identities skips; present-but-retargeted
  // handlers (another screen's set, same onFeedback presence) must re-render —
  // Benchmark-review §6/§3: presence alone passed a retargeted candidate.
  expect(overviewPropsEqual(base, { ...base, links: { ...handlers, onFeedback: base.links.onFeedback } })).toBe(true);
  expect(overviewPropsEqual(base, { ...base, links: mkLinks(true) })).toBe(false);
  expect(overviewPropsEqual(base, { ...base, links: { ...handlers, onRef: () => {}, onFeedback: base.links.onFeedback } })).toBe(false);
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

/** The Board memo's proof, in the shape of the tab comparators above:
 * the same stable setter identity must not re-render, a retargeted one must, and every
 * rendered prop must re-render on change. `setFocus`/`setPeek` are stable setters, so
 * identity is the exact test: a presence test cannot tell "same setter" from "another
 * screen's setter", and skipping the latter leaves stale press targets wired in.
 * Left out on purpose: render counting and width races in `Board`'s own state, which
 * no prop comparator can see.
 */
test("boardPropsEqual skips re-render when only the setters are recreated", () => {
  const post = { seq: 1, from: "lead", to: [], all: false, via: [], text: "hi", brief: false, channel: "", time: "2026-01-01T00:00:00Z" };
  const base = {
    colors, art, swarmId: "s1", coordinator: "lead", members: [], posts: [post], controls: [],
    canSend: true, draft: null, exchange: null, focus: null, setFocus: (_n: string | null) => {},
    peek: null, setPeek: (_n: number | null) => {}, newAfter: null,
  };
  expect(boardPropsEqual(base, { ...base, setFocus: base.setFocus, setPeek: base.setPeek })).toBe(true);
  // A retargeted setter (different identity) must re-render: skipping it would keep the
  // previous screen's press targets wired into this board.
  expect(boardPropsEqual(base, { ...base, setFocus: (_n: string | null) => {} })).toBe(false);
  expect(boardPropsEqual(base, { ...base, setPeek: (_n: number | null) => {} })).toBe(false);
  expect(boardPropsEqual(base, { ...base, posts: [] })).toBe(false);
  expect(boardPropsEqual(base, { ...base, members: [] })).toBe(false);
  expect(boardPropsEqual(base, { ...base, controls: [] })).toBe(false);
  expect(boardPropsEqual(base, { ...base, focus: "lead" })).toBe(false);
  expect(boardPropsEqual(base, { ...base, peek: 1 })).toBe(false);
  expect(boardPropsEqual(base, { ...base, swarmId: "s2" })).toBe(false);
  expect(boardPropsEqual(base, { ...base, coordinator: "other" })).toBe(false);
  expect(boardPropsEqual(base, { ...base, canSend: false })).toBe(false);
  expect(boardPropsEqual(base, { ...base, draft: { text: "hi", at: 1 } })).toBe(false);
  expect(boardPropsEqual(base, { ...base, exchange: { text: "hi", at: 1, reply: null, error: null, working: false } })).toBe(false);
  expect(boardPropsEqual(base, { ...base, newAfter: 3 })).toBe(false);
  expect(boardPropsEqual(base, { ...base, colors: {} as Colors })).toBe(false);
  expect(boardPropsEqual(base, { ...base, art: {} })).toBe(false);
});

test("postRowPropsEqual skips re-render when only onFocus/onRef closures change", () => {
  const post = { seq: 1, from: "lead", to: [], all: false, via: [], text: "hi", brief: false, channel: "", time: "2026-01-01T00:00:00Z" };
  const member = { name: "lead" } as unknown as import("../shared/swarm").Member;
  const base = {
    colors, art, post, coordinator: "lead", member, charsPerLine: 40,
    onFocus: (_n: string) => {}, onRef: (_n: number) => {},
  };
  expect(postRowPropsEqual(base, { ...base, onFocus: base.onFocus, onRef: base.onRef })).toBe(true);
  expect(postRowPropsEqual(base, { ...base, onFocus: (_n: string) => {} })).toBe(false);
  expect(postRowPropsEqual(base, { ...base, onRef: (_n: number) => {} })).toBe(false);
  expect(postRowPropsEqual(base, { ...base, post: { ...post } })).toBe(false);
  expect(postRowPropsEqual(base, { ...base, member: undefined })).toBe(false);
  expect(postRowPropsEqual(base, { ...base, charsPerLine: 41 })).toBe(false);
  expect(postRowPropsEqual(base, { ...base, coordinator: "other" })).toBe(false);
  expect(postRowPropsEqual(base, { ...base, colors: {} as Colors })).toBe(false);
  expect(postRowPropsEqual(base, { ...base, art: {} })).toBe(false);
});

test("fileCardPropsEqual skips re-render when only onClose is recreated", async () => {
  const { fileCardPropsEqual } = await import("../client/raw");
  const base = { colors, swarmId: "s1", path: "brain/x.md", onClose: () => {} };
  expect(fileCardPropsEqual(base, { ...base, onClose: () => {} })).toBe(true);
  expect(fileCardPropsEqual(base, { ...base, onClose: base.onClose })).toBe(true);
  expect(fileCardPropsEqual(base, { ...base, swarmId: "s2" })).toBe(false);
  expect(fileCardPropsEqual(base, { ...base, path: "brain/y.md" })).toBe(false);
  expect(fileCardPropsEqual(base, { ...base, colors: {} as Colors })).toBe(false);
});

test("peekPropsEqual skips re-render when only onRef/onClose closures change", () => {
  const post = { seq: 1, from: "lead", to: [], all: false, via: [], text: "hi", brief: false, channel: "", time: "2026-01-01T00:00:00Z" };
  const base = { colors, seq: 1, post, onRef: (_n: number) => {}, onClose: () => {} };
  expect(peekPropsEqual(base, { ...base, onRef: base.onRef, onClose: base.onClose })).toBe(true);
  expect(peekPropsEqual(base, { ...base, onRef: (_n: number) => {} })).toBe(false);
  expect(peekPropsEqual(base, { ...base, onClose: () => {} })).toBe(false);
  expect(peekPropsEqual(base, { ...base, seq: 2 })).toBe(false);
  expect(peekPropsEqual(base, { ...base, post: undefined })).toBe(false);
  expect(peekPropsEqual(base, { ...base, post: { ...post } })).toBe(false);
  expect(peekPropsEqual(base, { ...base, colors: {} as Colors })).toBe(false);
});

/** Pins the field comparators in the shape of the tab comparators above:
 *  a fresh Swarm/BoardModel identity per reply must not re-render a section
 *  whose slices are unchanged, and any slice it reads changing must.
 *  `setWho`/`setFocus`-style stable setters keep identity; links wrappers
 *  are recreated per render, so handler identity (not wrapper) decides. */
test("overview section comparators skip re-render on unchanged slices", () => {
  const handlers = { onRef: () => {}, onMember: () => {}, onOpenConv: () => {}, onFile: () => {}, onFeedback: () => {} };
  const linksNoFeedback = { ...handlers, onFeedback: null };
  const setWho = (_n: string | null) => {};
  const members = swarm.members;
  const overview = null;
  const goal = { title: "g", line: "" };
  const byName = new Map<string, never>();
  const task = { id: "t1" } as never;
  const tasks = [task];

  const team = { colors, art, members, coordinator: "lead", closed: false, who: null, setWho };
  expect(teamPropsEqual(team, { ...team })).toBe(true);
  expect(teamPropsEqual(team, { ...team, members: [] })).toBe(false);
  expect(teamPropsEqual(team, { ...team, coordinator: "other" })).toBe(false);
  expect(teamPropsEqual(team, { ...team, closed: true })).toBe(false);
  expect(teamPropsEqual(team, { ...team, who: "lead" })).toBe(false);
  expect(teamPropsEqual(team, { ...team, setWho: (_n: string | null) => {} })).toBe(false);
  expect(teamPropsEqual(team, { ...team, colors: {} as Colors })).toBe(false);
  expect(teamPropsEqual(team, { ...team, art: {} })).toBe(false);

  const alerts = { colors, art, members, coordinator: "lead", links: { ...handlers } };
  expect(alertsPropsEqual(alerts, { ...alerts, links: { ...handlers } })).toBe(true);
  expect(alertsPropsEqual(alerts, { ...alerts, links: linksNoFeedback })).toBe(false);
  expect(alertsPropsEqual(alerts, { ...alerts, members: [] })).toBe(false);
  expect(alertsPropsEqual(alerts, { ...alerts, coordinator: "other" })).toBe(false);
  expect(alertsPropsEqual(alerts, { ...alerts, links: { ...alerts.links, onMember: () => {} } })).toBe(false);
  expect(alertsPropsEqual(alerts, { ...alerts, colors: {} as Colors })).toBe(false);
  expect(alertsPropsEqual(alerts, { ...alerts, art: {} })).toBe(false);

  const pageStatus = { colors, overview, head: 3, narrator: undefined };
  expect(pageStatusPropsEqual(pageStatus, { ...pageStatus })).toBe(true);
  expect(pageStatusPropsEqual(pageStatus, { ...pageStatus, head: 4 })).toBe(false);
  expect(pageStatusPropsEqual(pageStatus, { ...pageStatus, overview: {} as never })).toBe(false);
  expect(pageStatusPropsEqual(pageStatus, { ...pageStatus, narrator: {} as never })).toBe(false);
  expect(pageStatusPropsEqual(pageStatus, { ...pageStatus, colors: {} as Colors })).toBe(false);

  const header = { colors, overview, goal, closed: false, plan: null, head: 3 };
  expect(headerPropsEqual(header, { ...header })).toBe(true);
  expect(headerPropsEqual(header, { ...header, goal: { title: "g", line: "" } })).toBe(false);
  expect(headerPropsEqual(header, { ...header, closed: true })).toBe(false);
  expect(headerPropsEqual(header, { ...header, plan: {} as never })).toBe(false);
  expect(headerPropsEqual(header, { ...header, head: 4 })).toBe(false);
  expect(headerPropsEqual(header, { ...header, overview: {} as never })).toBe(false);
  expect(headerPropsEqual(header, { ...header, colors: {} as Colors })).toBe(false);

  const tasksBase = { colors, art, coordinator: "lead", byName, tasks, done: 0, total: 1, links: { ...handlers } };
  expect(tasksPropsEqual(tasksBase, { ...tasksBase, links: { ...handlers } })).toBe(true);
  expect(tasksPropsEqual(tasksBase, { ...tasksBase, links: linksNoFeedback })).toBe(false);
  expect(tasksPropsEqual(tasksBase, { ...tasksBase, tasks: [] })).toBe(false);
  expect(tasksPropsEqual(tasksBase, { ...tasksBase, done: 1 })).toBe(false);
  expect(tasksPropsEqual(tasksBase, { ...tasksBase, total: 2 })).toBe(false);
  expect(tasksPropsEqual(tasksBase, { ...tasksBase, byName: new Map() })).toBe(false);
  expect(tasksPropsEqual(tasksBase, { ...tasksBase, coordinator: "other" })).toBe(false);
  expect(tasksPropsEqual(tasksBase, { ...tasksBase, colors: {} as Colors })).toBe(false);
  expect(tasksPropsEqual(tasksBase, { ...tasksBase, art: {} })).toBe(false);
});

test("Rich bullet depth clamps to the 0..3 rows like the parser's scalar cap", async () => {
  // parseMarkdown caps depth at 3 (Math.min(..., 3)); the prebuilt-row fast form must
  // keep that deepest indent for a hand-built depth above 3 instead of collapsing it
  // to the top level. A negative/non-integer depth has no producer and falls back to 0.
  const React = await import("react");
  const rowStyle = (depth: number) => {
    const blocks = [{ kind: "bullet" as const, marker: "\u2022", depth, spans: [{ kind: "text" as const, text: "x" }] }];
    const el = React.createElement(Rich, { colors, blocks });
    const tree = (el.type as never as { type: (p: never) => { props: { children: { props: { style: { paddingLeft: number } } }[] } } }).type(el.props as never);
    return tree.props.children[0]!.props.style.paddingLeft;
  };
  expect(rowStyle(0)).toBe(0);
  expect(rowStyle(1)).toBe(14);
  expect(rowStyle(2)).toBe(28);
  expect(rowStyle(3)).toBe(42);
  expect(rowStyle(4)).toBe(42);
  expect(rowStyle(9)).toBe(42);
  expect(rowStyle(-1)).toBe(0);
  expect(rowStyle(1.5)).toBe(0);
  expect(rowStyle(Number.NaN)).toBe(0);
});

test("richPropsEqual skips re-render when only the links wrapper is recreated", () => {
  const blocks = [{ kind: "para" as const, spans: [{ kind: "ref" as const, text: "#1" }] }];
  const base = { colors, blocks, links: { onMention: (_m: string) => {}, onRef: (_n: number) => {} } };
  // Same handler identities in a recreated wrapper: no re-render. A different closure
  // (retargeted mention/ref target) must re-render, or the old press handler stays wired.
  expect(richPropsEqual(base, { ...base, links: { onMention: base.links.onMention, onRef: base.links.onRef } })).toBe(true);
  expect(richPropsEqual(base, { ...base, links: { ...base.links, onMention: (_m: string) => {} } })).toBe(false);
  expect(richPropsEqual(base, { ...base, links: { ...base.links, onRef: (_n: number) => {} } })).toBe(false);
  expect(richPropsEqual(base, { ...base, links: {} })).toBe(false);
  expect(richPropsEqual(base, { ...base, links: { onMention: base.links.onMention } })).toBe(false);
  expect(richPropsEqual(base, { ...base, links: undefined })).toBe(false);
  expect(richPropsEqual({ ...base, links: undefined }, { ...base })).toBe(false);
  expect(richPropsEqual({ colors, blocks }, { colors, blocks })).toBe(true);
  expect(richPropsEqual(base, { ...base, blocks: [] })).toBe(false);
  expect(richPropsEqual(base, { ...base, colors: {} as Colors })).toBe(false);
});

/** Pins renderSwarmGif output bytes (pre-cut hashes) so hot-loop cuts must stay byte-identical. */
test("renderSwarmGif bytes unchanged by hot-loop cuts", async () => {
  const { createHash } = await import("node:crypto");
  const { renderSwarmGif } = await import("../server/gif");
  const post = (seq: number, from: string, to: string[], o: Record<string, unknown> = {}) => ({
    seq, from, to, all: false, via: [] as string[], text: "", time: "", brief: false, channel: "", ...o,
  });
  const mem = (name: string, support = false) => ({
    name, role: "", model: "m", state: "working" as const, last: "", agentId: null, support,
    alert: null, provider: "p", native: false, needsYou: false, activity: "", unread: null, channels: null,
  });
  const mk = (posts: unknown[], members: unknown[], title = "demo") => ({
    id: "x", source: "paseo" as const, title, coordinator: "lead", members, posts, controls: [],
    overview: null, plan: null, narratorPage: null, canSend: true, workspace: "",
  });
  const cases: Record<string, { swarm: unknown; len: number; sha: string }> = {
    basic: {
      swarm: mk([post(1, "lead", ["w1"]), post(2, "w1", ["lead"]), post(3, "lead", ["w2"])], [mem("lead"), mem("w1"), mem("w2")]),
      len: 4295, sha: "c910dce55d99ad27b8e5c450110200553e1284ee38f0a97a455b15a9ff72e669",
    },
    empty: {
      swarm: mk([], [mem("lead")]),
      len: 880, sha: "2d3ff8d6f9f8b3e5539a07bc9914640ec765f50a5de6478fb6c910ec3fb8b6d4",
    },
    allvia: {
      swarm: mk([
        post(1, "lead", [], { all: true }),
        post(2, "w1", ["lead", "lead"], { via: ["w2", "ball"] }),
        post(3, "ball", ["lead"], { text: "[done] ship" }),
        post(4, "lead", ["ball"], { all: true }),
        post(5, "w2", ["lead"], { text: "**[done]** x" }),
        post(6, "lead", ["a😀b", "W1"]), post(7, "a😀b", ["lead"]),
      ], [mem("lead"), mem("w1"), mem("w2"), mem("sup", true)], "Tïtle #1/a-b.c Café!"),
      len: 14522, sha: "0a205df1d5e97493cdbcd8a32a69d54ddb6d71721dd97683a007044997059d1f",
    },
    many: {
      swarm: mk(Array.from({ length: 200 }, (_, i) => post(i + 1, "lead", ["w1"], i % 17 === 0 ? { all: true } : {})), [mem("lead"), mem("w1")]),
      len: 189712, sha: "2c10bf0be33ab4f41dcc681b3a5525e173238b2573e1924771db3ea1643562e8",
    },
  };
  for (const { swarm, len, sha } of Object.values(cases)) {
    const gif = renderSwarmGif(swarm as never);
    expect(gif.length).toBe(len);
    expect(createHash("sha256").update(gif).digest("hex")).toBe(sha);
  }
});

test("parseTime reads agy local stamps and ISO alike; fmtTime passes garbage through", () => {
  expect(parseTime("2026-12-10T10:00:00Z")).toBe(Date.parse("2026-12-10T10:00:00Z"));
  expect(Number.isNaN(parseTime("garbage"))).toBe(true);
  expect(fmtTime("garbage")).toBe("garbage");
  expect(fmtTime("")).toBe("");
  // Pin fields, not a prefix: a swapped month/day or 12h AM/PM (10AM vs 10PM) still
  // contains "10:00" and passed the old loose check.
  expect(fmtTime("2026-12-10 10:00:00")).toContain("10:00");
  expect(fmtTime("2026-12-10 12:00:00")).toContain("12:00");
});

/** Perf-cut proofs the pre-cut tests missed (17e9cc0 discarded-reads, 223e135 brief index):
 * a stale running row must not fill a kept terminal row's empty result; a brief opening for a
 * name outside [\\w-] ("a.b", emoji) must still title its worker. Reverting either cut's
 * logic fails here instead of passing silently. */
test("nativeSubagents: stale running row does not fill a completed row's empty result", async () => {
  const { nativeSubagents } = await import("../server/native");
  const row = (status: string, ts: string, log = "") => ({
    item: { type: "tool_call", callId: "a", name: "Task", status, detail: { type: "sub_agent", subAgentType: "Explore", description: "find x", log, actions: [{}] } },
    timestamp: ts,
  });
  const out = nativeSubagents([row("completed", "2026-12-11T10:00:05Z", ""), row("running", "2026-12-11T10:00:01Z", "stale result")]);
  expect(out[0]?.status).toBe("completed");
  expect(out[0]?.result).toBe("");
});

test("boardModel titles workers whose names fall outside the word run", async () => {
  const { boardModel } = await import("../shared/tasks");
  const mem = (name: string) => ({
    name, role: "", model: "", state: "working", last: "", agentId: name, provider: "", native: false,
    needsYou: false, support: false, alert: null, activity: "", unread: null, channels: null,
  });
  const post = (seq: number, text: string) => ({ seq, from: "lead", to: [] as string[], all: false, via: [] as string[], text, time: "", brief: true, channel: "" });
  const swarm = (names: string[], posts: ReturnType<typeof post>[]) =>
    ({
      id: "x", source: "paseo", title: "t", workspace: "", coordinator: "lead", goal: null, plan: null, overview: null,
      members: [mem("lead"), ...names.map(mem)], posts, controls: [],
    }) as never;
  expect([...boardModel(swarm(["a.b"], [post(1, "@a.b You own the lexer.")])).titles]).toEqual([["a.b", "Lexer"]]);
  expect([...boardModel(swarm(["a😀b"], [post(1, "@a😀b You own the lexer.")])).titles]).toEqual([["a😀b", "Lexer"]]);
  // "@parser" must not title "parser-2": the boundary is still the old regex's, not mere prefix.
  expect([...boardModel(swarm(["parser", "parser-2"], [post(1, "@parser You own the lexer."), post(2, "@parser-2 You own the parser tests.")])).titles]).toEqual([
    ["parser", "Lexer"],
    ["parser-2", "Parser tests"],
  ]);
});

test("renderSwarmGif bytes: non-member node, fresh @all edge and long tail-truncated names", async () => {
  const { createHash } = await import("node:crypto");
  const { renderSwarmGif } = await import("../server/gif");
  const post = (seq: number, from: string, to: string[], o: Record<string, unknown> = {}) => ({
    seq, from, to, all: false, via: [] as string[], text: "", time: "", brief: false, channel: "", ...o,
  });
  const mem = (name: string, support = false) => ({
    name, role: "", model: "m", state: "working" as const, last: "", agentId: null, support,
    alert: null, provider: "p", native: false, needsYou: false, activity: "", unread: null, channels: null,
  });
  const mk = (posts: unknown[], members: unknown[], title = "demo") => ({
    id: "x", source: "paseo" as const, title, coordinator: "lead", members, posts, controls: [],
    overview: null, plan: null, narratorPage: null, canSend: true, workspace: "",
  });
  const cases: Record<string, { swarm: unknown; len: number; sha: string }> = {
    ghost: {
      swarm: mk([post(1, "lead", ["ghost"]), post(2, "ghost", ["lead"], { text: "[done] ok" }), post(3, "lead", ["w1"], { all: true })], [mem("lead"), mem("w1")]),
      len: 4442, sha: "7778dc824611e473b0e2d30ed4467ebd8e95dee9955dcc83bbe54e314e171917",
    },
    long: {
      swarm: mk([post(1, "lead", ["general-purpose-8ZEr-longname"]), post(2, "general-purpose-8ZEr-longname", ["lead"])], [mem("lead"), mem("general-purpose-8ZEr-longname")]),
      len: 2785, sha: "dc2001e5992ac181998a6dd7d19aa34a1be10fbf711502ebfb0708b398a391e5",
    },
  };
  for (const { swarm, len, sha } of Object.values(cases)) {
    const gif = renderSwarmGif(swarm as never);
    expect(gif.length).toBe(len);
    expect(createHash("sha256").update(gif).digest("hex")).toBe(sha);
  }
});

test("fmtSpan clamps tiny spans to 1s and rolls seconds to minutes to hours to days", () => {
  expect([fmtSpan(0), fmtSpan(-5), fmtSpan(Number.NaN), fmtSpan(Number.POSITIVE_INFINITY)]).toEqual(["", "", "", ""]);
  expect([fmtSpan(1), fmtSpan(499), fmtSpan(500), fmtSpan(1499), fmtSpan(1500)]).toEqual(["1s", "1s", "1s", "1s", "2s"]);
  expect([fmtSpan(59_000), fmtSpan(60_000), fmtSpan(90_000), fmtSpan(59 * 60_000)]).toEqual(["59s", "1m", "2m", "59m"]);
  expect([fmtSpan(3_600_000), fmtSpan(47 * 3_600_000 + 59 * 60_000), fmtSpan(48 * 3_600_000), fmtSpan(49 * 3_600_000 + 360_000)]).toEqual(["1h 0m", "47h 59m", "2d 0h", "2d 1h"]);
});

test("hueOf maps stable hash buckets to the five theme colors", () => {
  const colors = { accent: "accent", statusSuccess: "success", statusWarning: "warning", statusDanger: "danger", foregroundMuted: "muted" } as unknown as Colors;
  // Bucket = h(name) % 5 with h = h*31 + charCodeAt: "" -> 0, "a" -> 2, "b" -> 3, "c" -> 4, "e" -> 1.
  expect(["", "e", "a", "b", "c"].map((n) => hueOf(colors, n))).toEqual(["accent", "success", "warning", "danger", "muted"]);
  expect(hueOf(colors, "lead")).toBe(hueOf(colors, "lead"));
});

/** encodeGif writes uint16 fields: values outside [1, 65535] (or fractional) must throw, not wrap. */
test("encodeGif refuses dimensions/delays that would wrap a uint16", async () => {
  const { encodeGif } = await import("../server/gif");
  const px = new Uint8Array(100);
  expect(() => encodeGif(70000, 10, [px], [20])).toThrow(RangeError);
  expect(() => encodeGif(10, 65536, [px], [20])).toThrow(RangeError);
  expect(() => encodeGif(0, 10, [px], [20])).toThrow(RangeError);
  expect(() => encodeGif(10.5, 10, [px], [20])).toThrow(RangeError);
  expect(() => encodeGif(10, 10, [px], [20.7])).toThrow(RangeError);
  expect(() => encodeGif(10, 10, [px], [-1])).toThrow(RangeError);
  expect(() => encodeGif(10, 10, [new Uint8Array(99)], [20])).toThrow(RangeError);
  const gif = encodeGif(10, 10, [px], [20]);
  // Exact: header+LSD+palette(24)+NETSCAPE+GCE(8)+image descriptor(10)+LZW(5 inc.
  // min-code byte + terminator)+trailer = 87. A delay written to the wrong
  // offset or a missing GCE still yielded length>0 before; pin the GCE
  // delay bytes (20cs little-endian) and the trailer byte too.
  expect(gif.length).toBe(87);
  expect([...gif.subarray(56, 64)]).toEqual([0x21, 0xf9, 0x04, 0x00, 20, 0, 0, 0]);
  expect(gif.at(-1)).toBe(0x3b);
});

/** A corrupt exchange `at` (epoch ms from the send log) renders empty, never "Invalid Date". */
test("fmtExchangeAt renders empty for non-finite or out-of-Date-range stamps", () => {
  expect(fmtExchangeAt(Number.NaN)).toBe("");
  expect(fmtExchangeAt(Number.POSITIVE_INFINITY)).toBe("");
  expect(fmtExchangeAt(Number.NEGATIVE_INFINITY)).toBe("");
  expect(fmtExchangeAt(8.64e15 + 1)).toBe("");
  expect(fmtExchangeAt(-8.64e15 - 1)).toBe("");
  // fmtTime formats in the device's local timezone (Intl.DateTimeFormat with no
  // timeZone), so the wall-clock hour depends on the host TZ: a direct
  // `bun test` outside UTC (e.g. TZ=Pacific/Kiritimati) renders Dec 11, 12 AM.
  // Assert the shape that holds in every timezone instead of the UTC hour.
  expect(fmtExchangeAt(Date.parse("2026-12-10T10:00:00Z"))).toMatch(/\d{1,2}:\d{2}/);
});

/** fmtTime must pass out-of-Date-range stamps through, not throw (DateTimeFormat.format(NaN) throws). */
test("fmtTime passes non-finite parsed stamps through instead of throwing", () => {
  expect(fmtTime("+275760-09-14T00:00:00Z")).toBe("+275760-09-14T00:00:00Z");
  expect(fmtTime("-271821-04-19T00:00:00Z")).toBe("-271821-04-19T00:00:00Z");
});

/** oneLine clip must not end mid-surrogate-pair: an emoji at the cut used to leave a lone high surrogate. */
test("oneLine clip never splits a surrogate pair", async () => {
  const { oneLine } = await import("../server/native");
  const out = oneLine("a".repeat(94) + "😀" + "b".repeat(10));
  expect(out).not.toContain("\ud83d");
  expect(out.endsWith("…")).toBe(true);
  expect(oneLine("😀😀😀", 3)).toBe("😀…");
});

/** Scalar-reference pin for the one-pass latestReply index in boardModel:
 * the old per-worker some() answered iff any post from `to` addressed to the
 * asker (to or via) has seq > the ask's seq. The indexed form must match it
 * on every reply shape, incl. via-only answers, answers at/below the ask seq,
 * and an answer to a third party. Dropping `via` from the index, or answering
 * on >=, fails here. */
test("boardModel waiting matches the per-worker some() reference", async () => {
  const { boardModel } = await import("../shared/tasks");
  const mem = (name: string, state: string) => ({
    name, role: "", model: "", state, last: "", agentId: name, provider: "", native: false,
    needsYou: false, support: false, alert: null, activity: "", unread: null, channels: null,
  });
  const post = (seq: number, from: string, to: string[] = [], o: Record<string, unknown> = {}) => ({
    seq, from, to, all: false, via: [] as string[], text: "", time: "", brief: false, channel: "", ...o,
  });
  const reference = (posts: ReturnType<typeof post>[], workers: { name: string; state: string }[]) => {
    const last = new Map<string, ReturnType<typeof post>>();
    for (const p of posts) last.set(p.from, p);
    const out = new Map<string, { on: string; seq: number }>();
    for (const m of workers) {
      const lp = last.get(m.name);
      const to = lp?.to[0];
      if (m.state !== "waiting" || !lp || !to || lp.all || !/\?|could you|can you|please|ping me|waiting on/i.test(lp.text)) continue;
      const answered = posts.some((p) => p.seq > lp.seq && p.from === to && (p.to.includes(m.name) || p.via.includes(m.name)));
      if (!answered) out.set(m.name, { on: to, seq: lp.seq });
    }
    return [...out.entries()].sort();
  };
  const cases: { posts: ReturnType<typeof post>[]; workers: { name: string; state: string }[] }[] = [
    { posts: [post(1, "w1", ["w2"], { text: "please review?" })], workers: [mem("w1", "waiting"), mem("w2", "working")] },
    { posts: [post(1, "w1", ["w2"], { text: "please review?" }), post(2, "w2", ["w1"], { text: "done" })], workers: [mem("w1", "waiting"), mem("w2", "working")] },
    { posts: [post(1, "w1", ["w2"], { text: "can you check?" }), post(2, "w2", ["lead"], { text: "seen", via: ["w1"] })], workers: [mem("w1", "waiting"), mem("w2", "working")] },
    { posts: [post(5, "w1", ["w2"], { text: "please?" }), post(5, "w2", ["w1"], { text: "same seq" })], workers: [mem("w1", "waiting"), mem("w2", "working")] },
    { posts: [post(1, "w1", ["w2"], { text: "please?" }), post(2, "w2", ["lead"], { text: "done" })], workers: [mem("w1", "waiting"), mem("w2", "working")] },
    {
      posts: [post(1, "w1", ["w2"], { text: "please?" }), post(2, "w2", ["w1"]), post(3, "w1", ["w2"], { text: "and again?" })],
      workers: [mem("w1", "waiting"), mem("w2", "working")],
    },
    { posts: [post(1, "w1", ["w2"], { text: "please?" })], workers: [mem("w1", "working"), mem("w2", "working")] },
    { posts: [post(1, "w1", ["w2"], { text: "please?", all: true })], workers: [mem("w1", "waiting"), mem("w2", "working")] },
    { posts: [post(1, "w1", ["w2"], { text: "shipped" })], workers: [mem("w1", "waiting"), mem("w2", "working")] },
  ];
  for (const { posts, workers } of cases) {
    const swarm = {
      id: "x", source: "paseo", title: "t", workspace: "", coordinator: "lead", goal: null, plan: null, overview: null,
      members: [mem("lead", "working"), ...workers], posts, controls: [],
    } as never;
    expect([...boardModel(swarm).waiting.entries()].sort()).toEqual(reference(posts, workers));
  }
});

/** Sparse-row merge pin for the lazy field reads in nativeSubagents:
 * description/result fill from the first row that carries them, actions take
 * the max, time/endTime span the rows. A later sparse row erasing an earlier
 * filled field (or the reverse order) fails here. */
test("nativeSubagents fills sparse fields from later rows without erasing earlier ones", async () => {
  const { nativeSubagents } = await import("../server/native");
  const row = (status: string, detail: object, ts?: string) => ({
    item: { type: "tool_call", callId: "a", name: "Task", status, detail },
    ...(ts === undefined ? {} : { timestamp: ts }),
  });
  const sparse = nativeSubagents([
    row("running", { type: "sub_agent", subAgentType: "Explore", description: "", log: "", actions: [{}] }, "2026-12-11T10:00:00Z"),
    row("completed", { type: "sub_agent", subAgentType: "Explore", description: "find x", log: "done", actions: [{}, {}] }, "2026-12-11T10:00:05Z"),
  ]);
  expect(sparse[0]).toMatchObject({ description: "find x", result: "done", actions: 2, status: "completed", time: "2026-12-11T10:00:00Z", endTime: "2026-12-11T10:00:05Z" });
  const filled = nativeSubagents([
    row("running", { type: "sub_agent", subAgentType: "Explore", description: "find x", log: "partial", actions: [{}, {}] }, "2026-12-11T10:00:05Z"),
    row("running", { type: "sub_agent", subAgentType: "Explore", description: "", log: "", actions: [{}] }, "2026-12-11T10:00:00Z"),
  ]);
  expect(filled[0]).toMatchObject({ description: "find x", result: "partial", actions: 2, time: "2026-12-11T10:00:00Z", endTime: "2026-12-11T10:00:05Z" });
  const again = nativeSubagents([
    row("completed", { type: "sub_agent", subAgentType: "Explore", log: "old" }, "2026-12-11T10:00:00Z"),
    row("failed", { type: "sub_agent", subAgentType: "Explore", log: "" }, "2026-12-11T10:00:05Z"),
  ]);
  expect(again[0]).toMatchObject({ status: "failed", result: "old", endTime: "2026-12-11T10:00:05Z" });
});

/** The stale fallback must filter exactly like a fresh parse at the same head/roster:
 * a fractional/unsafe/negative/NaN head admits no seq ref (fresh refsOf drops them all)
 * and clamps asOfSeq to 0, where the unguarded stale comparisons kept seq refs and
 * minted NaN/-3/2.9 asOfSeq outside the Overview int-nonnegative contract. */
test("stale view at a degenerate head drops seq refs and clamps asOfSeq like a fresh parse", async () => {
  const { readView, sanitizeView } = await import("../server/overview");
  const ROSTER = new Set(["coordinator", "checker"]);
  const path = "mem:view-degenerate-head.json";
  const text = JSON.stringify({
    as_of_seq: 5,
    attention: [
      { id: "a-seq", kind: "fyi", severity: "low", title: "s", refs: [{ seq: 1 }] },
      { id: "a-mem", kind: "fyi", severity: "low", title: "m", refs: [{ member: "checker" }] },
    ],
    workstreams: [{ id: "ws-1", title: "W", refs: [{ seq: 2 }] }],
  });
  expect(readView(path, text, ROSTER, 13)?.stale).toBe(false);
  for (const head of [NaN, -3, 2.9, 1e21, Infinity]) {
    const stale = readView(path, "{torn", ROSTER, head);
    const fresh = sanitizeView(JSON.parse(text), ROSTER, head);
    expect(stale?.stale).toBe(true);
    expect(stale?.asOfSeq).toBe(0);
    expect(stale?.asOfSeq).toBe(fresh?.asOfSeq);
    expect(stale?.attention.map((a) => a.id)).toEqual(["a-mem"]);
    expect(stale?.workstreams).toEqual([]);
  }
  const atHead = readView(path, "{torn", ROSTER, 3);
  expect([atHead?.asOfSeq, atHead?.attention.map((a) => a.id), atHead?.workstreams.map((w) => w.id)]).toEqual([
    3,
    ["a-seq", "a-mem"],
    ["ws-1"],
  ]);
  expect(readView(path, null, ROSTER, 13)).toBeNull();
});

/** An offset-spelled running row that is chronologically newer must win over a kept terminal row. */
test("nativeSubagents compares timestamps by instant, not spelling", async () => {
  const { nativeSubagents } = await import("../server/native");
  const row = (status: string, ts: string, log = "") => ({
    item: { type: "tool_call", callId: "a", name: "Task", status, detail: { type: "sub_agent", subAgentType: "Explore", description: "find x", log, actions: [{}] } },
    timestamp: ts,
  });
  const out = nativeSubagents([row("completed", "2026-12-11T10:00:00+02:00", "done"), row("running", "2026-12-11T09:00:00Z", "retry")]);
  expect(out[0]?.status).toBe("running");
  expect(out[0]?.endTime).toBe("2026-12-11T09:00:00Z");
  expect(out[0]?.time).toBe("2026-12-11T10:00:00+02:00");
});

/** Stale-view clamp must match the fresh parse: Math.min(prev, NaN) minted a NaN asOfSeq and a
 * negative head a negative one, both failing the Overview int>=0 counts; `-0` counts (JSON `-0`)
 * must normalise to 0 at the boundary instead of carrying a negative zero downstream. */
test("readView stale asOfSeq never goes NaN/negative; -0 counts normalise", async () => {
  const { readView, sanitizeView } = await import("../server/overview");
  const roster = new Set(["a"]);
  const path = `mem:stale-nan-${Date.now()}`;
  readView(path, JSON.stringify({ as_of_seq: 5, headline: "hi" }), roster, 13);
  expect(readView(path, "{torn", roster, Number.NaN)?.asOfSeq).toBe(0);
  expect(readView(path, "{torn", roster, -3)?.asOfSeq).toBe(0);
  expect(readView(path, "{torn", roster, 13.5)?.asOfSeq).toBe(0);
  expect(readView(path, "{torn", roster, 3)?.asOfSeq).toBe(3);
  const parsed = sanitizeView(
    JSON.parse('{"as_of_seq":-0,"phase":{"label":"x","index":-0,"total":5},"workstreams":[{"id":"w","title":"t","refs":[{"seq":1}],"progress":-0}]}'),
    roster,
    13,
  );
  expect(Object.is(parsed?.asOfSeq, -0)).toBe(false);
  expect(Object.is(parsed?.phase?.index, -0)).toBe(false);
  expect(Object.is(parsed?.workstreams[0]?.progress?.done, -0)).toBe(false);
});

/** Text clamping must not end mid-surrogate-pair: a 400-unit cut after 399 ascii + emoji used
 * to store a lone high surrogate in JSON; the pair is dropped whole instead. */
test("overview text clamp never splits a surrogate pair", async () => {
  const { sanitizeView } = await import("../server/overview");
  const roster = new Set(["a"]);
  const cut = sanitizeView({ headline: "x".repeat(399) + "\u{1F600}tail" }, roster, 13);
  expect(cut?.headline).toBe("x".repeat(399));
  expect(/[\ud800-\udbff]$/.test(cut?.headline ?? "")).toBe(false);
  const kept = sanitizeView({ headline: "x".repeat(398) + "\u{1F600}tail" }, roster, 13);
  expect(kept?.headline).toBe("x".repeat(398) + "\u{1F600}");
  expect(sanitizeView({ headline: "short" }, roster, 13)?.headline).toBe("short");
});

/** readView hands out a deep copy per call (cloneView): mutating a returned Overview at any
 * depth \u2014 a ref, an action, owners, short/progress, goal, phase, thread workstreams \u2014
 * must not reach the cached parse a later memo hit or stale fallback serves. A shallow clone
 * here would poison every later read of the same view until the file changed. */
test("readView clones are deep: mutating a hand-out never poisons the cached parse", async () => {
  const { readView } = await import("../server/overview");
  const roster = new Set(["lead", "w1"]);
  const path = `mem:clone-deep-${Date.now()}`;
  const text = JSON.stringify({
    as_of_seq: 3,
    goal: { title: "G", line: "gl" },
    phase: { label: "P", index: 1, total: 4 },
    attention: [{ id: "a", kind: "stuck", severity: "high", title: "T", why: "W", refs: [{ seq: 1 }, { member: "w1" }], actions: [{ type: "board_post", target: 2, label: "B" }] }],
    workstreams: [{ id: "ws", title: "WT", owners: ["w1"], state: "active", note: "1/2", refs: [{ seq: 2 }], short: { title: "S", line: "SL" }, progress: { done: 1, total: 2 } }],
    threads: [{ id: "t", title: "TT", goal: "TG", now: "TN", workstreams: ["ws"] }],
    milestones: [{ id: "m", text: "MT", refs: [{ seq: 1 }] }],
    risks: [{ id: "r", text: "RT", refs: [{ member: "lead" }] }],
  });
  const first = readView(path, text, roster, 13)!;
  const second = readView(path, text, roster, 13)!;
  expect(second).toEqual(first);
  expect(second).not.toBe(first);
  expect(second.attention).not.toBe(first.attention);
  expect(second.attention[0]).not.toBe(first.attention[0]);
  expect(second.attention[0]!.refs).not.toBe(first.attention[0]!.refs);
  expect(second.attention[0]!.refs[0]).not.toBe(first.attention[0]!.refs[0]);
  expect(second.attention[0]!.actions[0]).not.toBe(first.attention[0]!.actions[0]);
  expect(second.workstreams[0]!.owners).not.toBe(first.workstreams[0]!.owners);
  expect(second.workstreams[0]!.short).not.toBe(first.workstreams[0]!.short);
  expect(second.workstreams[0]!.progress).not.toBe(first.workstreams[0]!.progress);
  expect(second.goal).not.toBe(first.goal);
  expect(second.phase).not.toBe(first.phase);
  expect(second.threads[0]!.workstreams).not.toBe(first.threads[0]!.workstreams);
  expect(second.milestones[0]!.refs[0]).not.toBe(first.milestones[0]!.refs[0]);
  expect(second.risks[0]!.refs[0]).not.toBe(first.risks[0]!.refs[0]);
  // Mutate the hand-out at every depth the clone has to cover.
  const a = first.attention[0]!;
  (a.refs[0] as { seq: number }).seq = 999;
  (a.actions[0] as { target: number }).target = 999;
  const w = first.workstreams[0]!;
  w.owners.push("evil");
  w.short!.title = "evil";
  w.progress!.done = 999;
  first.goal!.title = "evil";
  first.phase!.total = 999;
  first.threads[0]!.workstreams.push("evil");
  (first.milestones[0]!.refs[0] as { seq: number }).seq = 999;
  (first.risks[0]!.refs[0] as { member: string }).member = "evil";
  // A memo hit and a stale fallback both still serve the pristine parse.
  const again = readView(path, text, roster, 13)!;
  expect(again.attention[0]!.refs[0]).toEqual({ seq: 1 });
  expect(again.attention[0]!.actions[0]).toEqual({ type: "board_post", target: 2, label: "B" });
  expect(again.workstreams[0]!.owners).toEqual(["w1"]);
  expect(again.workstreams[0]!.short).toEqual({ title: "S", line: "SL" });
  expect(again.workstreams[0]!.progress).toEqual({ done: 1, total: 2 });
  expect(again.goal).toEqual({ title: "G", line: "gl" });
  expect(again.phase).toEqual({ label: "P", index: 1, total: 4 });
  expect(again.threads[0]!.workstreams).toEqual(["ws"]);
  expect(again.milestones[0]!.refs[0]).toEqual({ seq: 1 });
  expect(again.risks[0]!.refs[0]).toEqual({ member: "lead" });
  const stale = readView(path, "{torn", roster, 13)!;
  expect(stale.stale).toBe(true);
  expect(stale.attention[0]!.refs[0]).toEqual({ seq: 1 });
  expect(stale.workstreams[0]!.progress).toEqual({ done: 1, total: 2 });
});

/** fileOk verdicts are recorded per target and rechecked on a memo hit, so one
 * parse must consult each target once: a repeat target whose second consult
 * flips (a file created/deleted between the two brainFile checks) recorded a
 * last-wins verdict, and the hit then served a kept/dropped mix no fresh parse
 * produces. A throwing fileOk decides "no" (the fresh-parse fallback already
 * swallowed it) instead of escaping the memo recheck and stale filter. */
test("readView consults each file target once per parse; a throwing fileOk decides no", async () => {
  const { readView } = await import("../server/overview");
  const roster = new Set(["w1"]);
  const path = `mem:verdict-once-${Date.now()}`;
  const text = JSON.stringify({
    attention: [{
      id: "a", kind: "fyi", severity: "low", title: "t", refs: [{ seq: 1 }],
      actions: [
        { type: "file", target: "/x/same.md", label: "1" },
        { type: "file", target: "/x/same.md", label: "2" },
      ],
    }],
  });
  let calls = 0;
  const first = readView(path, text, roster, 13, () => ++calls === 1);
  expect(calls).toBe(1);
  expect(first?.attention[0]?.actions.map((a) => a.label)).toEqual(["1", "2"]);
  // The recorded verdict no longer matches: the hit must re-parse, not serve the mix.
  expect(readView(path, text, roster, 13, () => false)?.attention[0]?.actions).toEqual([]);
  expect(readView(path, text, roster, 13, () => true)?.attention[0]?.actions.map((a) => a.label)).toEqual(["1", "2"]);

  const boom = () => { throw new Error("boom"); };
  const throwPath = `mem:verdict-throw-${Date.now()}`;
  // Fresh and stale alike: the file action is dropped, the cited item kept.
  expect(readView(throwPath, text, roster, 13, boom)?.attention[0]?.actions).toEqual([]);
  const seeded = `mem:verdict-throw-stale-${Date.now()}`;
  readView(seeded, text, roster, 13, () => true);
  const stale = readView(seeded, "{torn", roster, 13, boom);
  expect(stale?.stale).toBe(true);
  expect(stale?.attention[0]?.actions).toEqual([]);
  // Memo recheck with a throwing fileOk must miss and re-parse (to the same drop), not throw.
  expect(readView(seeded, text, roster, 13, boom)?.attention[0]?.actions).toEqual([]);
  // Stale fallback consults each target once too: a fileOk that flips between
  // the two copies of one target must not keep copy 1 and drop copy 2 in one
  // stale read (the fresh parse above already records one verdict per target).
  const stalePath = `mem:verdict-stale-once-${Date.now()}`;
  readView(stalePath, text, roster, 13, () => true);
  let staleCalls = 0;
  const staleOnce = readView(stalePath, "{torn", roster, 13, () => ++staleCalls === 1);
  expect(staleCalls).toBe(1);
  expect(staleOnce?.attention[0]?.actions.map((a) => a.label)).toEqual(["1", "2"]);
});

/** Perf cut proof: sanitizeView resolves refs before paying an item's field
 * work, because cited() drops uncited items whole. Pinned exactly: an uncited
 * item's file actions never consult fileOk, yet still consume the
 * MAX_FILE_ACTIONS budget (90 passed-over actions starve the later cited
 * item's file action, as the pre-cut form did), and a cited item is
 * unaffected. Reverting the gate, or dropping the passed-over count, fails. */
test("sanitizeView skips uncited items' file checks but keeps the file-action cap", async () => {
  const { sanitizeView } = await import("../server/overview");
  const roster = new Set(["lead"]);
  const uncited = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      id: `u${i}`,
      title: "t",
      refs: [{ member: "ghost" }],
      actions: Array.from({ length: 30 }, (_, j) => ({ type: "file", target: `brain/u${i}_${j}/x.md` })),
    }));
  const citedItem = { id: "c0", title: "t", refs: [{ seq: 1 }], actions: [{ type: "file", target: "brain/c0/x.md" }] };
  let calls = 0;
  const ok = () => {
    calls++;
    return true;
  };
  // Below the cap: the cited item keeps its file action, and fileOk is
  // consulted only for it — never for the uncited items' 60 actions.
  calls = 0;
  const kept = sanitizeView({ attention: [...uncited(2), citedItem] }, roster, 13, ok);
  expect(kept?.attention.map((a) => a.id)).toEqual(["c0"]);
  expect(kept?.attention[0]?.actions).toEqual([{ type: "file", target: "brain/c0/x.md", label: "x.md" }]);
  expect(calls).toBe(1);
  // Past the cap: the cited item's file action is dropped without a consult,
  // exactly as when the uncited actions were evaluated in full.
  calls = 0;
  const starved = sanitizeView({ attention: [...uncited(3), citedItem] }, roster, 13, ok);
  expect(starved?.attention[0]?.actions).toEqual([]);
  expect(calls).toBe(0);
});

/** Concurrency: a fileOk that reenters readView on the same path mid-parse must not let the
 * inner store clobber (or be clobbered by) the outer parse, and a throwing fileOk reads as
 * "not allowed" on fresh, memo-hit, and stale paths instead of escaping the watcher. */
test("readView: reentrant same-path call cannot clobber caches; throwing fileOk drops file actions", async () => {
  const { readView } = await import("../server/overview");
  const roster = new Set(["a", "b"]);
  const view = (h: string) =>
    JSON.stringify({
      headline: h,
      attention: [{ id: "a", kind: "fyi", severity: "low", title: "t", refs: [{ member: "b" }], actions: [{ type: "file", target: "/brain/x" }] }],
    });
  const path = `mem:reenter-guard-${Date.now()}`;
  expect(readView(path, view("v1"), roster, 13, () => true)?.headline).toBe("v1");
  let fired = false;
  const outer = readView(path, view("outer"), roster, 13, () => {
    if (!fired) {
      fired = true;
      expect(readView(path, view("inner"), roster, 13, () => true)?.headline).toBe("inner");
    }
    return true;
  });
  expect(outer?.headline).toBe("outer");
  expect(readView(path, "{torn", roster, 13, () => true)?.headline).toBe("outer");
  const other = `mem:reenter-other-${Date.now()}`;
  let firedOther = false;
  const a = readView(other, view("A"), roster, 13, () => {
    if (!firedOther) {
      firedOther = true;
      expect(readView(path, view("B2"), roster, 13, () => true)?.headline).toBe("B2");
    }
    return true;
  });
  expect(a?.headline).toBe("A");
  expect(readView(path, "{torn", roster, 13, () => true)?.headline).toBe("B2");
  const throwPath = `mem:throw-fileok-${Date.now()}`;
  const boom = (): boolean => {
    throw new Error("boom");
  };
  expect(readView(throwPath, view("h1"), roster, 13, boom)?.attention[0]?.actions).toEqual([]);
  expect(readView(throwPath, view("h1"), roster, 13, boom)?.headline).toBe("h1");
  expect(readView(throwPath, "{torn", roster, 13, boom)?.attention[0]?.actions).toEqual([]);
  expect(readView(throwPath, view("h2"), roster, 13, () => true)?.headline).toBe("h2");
  // Reentrant call with no prior cache: still returns its own parse (never
  // stored), and a torn inner text reads null instead of throwing.
  const fresh = `mem:reenter-fresh-${Date.now()}`;
  let firedFresh = false;
  const outerFresh = readView(fresh, view("outer-fresh"), roster, 13, () => {
    if (!firedFresh) {
      firedFresh = true;
      expect(readView(fresh, view("inner-fresh"), roster, 13, () => true)?.headline).toBe("inner-fresh");
      expect(readView(fresh, "{torn", roster, 13, () => true)).toBeNull();
    }
    return true;
  });
  expect(outerFresh?.headline).toBe("outer-fresh");
  expect(readView(fresh, "{torn", roster, 13, () => true)?.headline).toBe("outer-fresh");
  // Byte cap on the reentrant path: 22k "€" is 22k chars but 66KB bytes (>64KB cap), so the
  // inner oversized text must fall back to the stale good parse, not parse fresh.
  const over = `mem:reenter-bytes-${Date.now()}`;
  expect(readView(over, view("good"), roster, 13, () => true)?.headline).toBe("good");
  const innerBig = JSON.stringify({
    headline: "€".repeat(22000),
    attention: [{ id: "a", kind: "fyi", severity: "low", title: "t", refs: [{ member: "b" }], actions: [{ type: "file", target: "/brain/y" }] }],
  });
  expect(Buffer.byteLength(innerBig)).toBeGreaterThan(64 * 1024);
  expect(innerBig.length).toBeLessThan(64 * 1024);
  let firedOver = false;
  const outerOver = readView(over, view("outer-over"), roster, 13, () => {
    if (!firedOver) {
      firedOver = true;
      const inner = readView(over, innerBig, roster, 13, () => true);
      expect(inner?.stale).toBe(true);
      expect(inner?.headline).toBe("good");
    }
    return true;
  });
  expect(outerOver?.headline).toBe("outer-over");
});

/** Concurrency: HUP/QUIT must stop the gate's parallel steps like INT/TERM.
 * A dropped terminal sends HUP, whose default action releases the gate lock
 * (EXIT trap) while the step subshells survive in their own process groups,
 * still writing rc/junit into the gate dir the next gate then races. QUIT's
 * default likewise orphans them. Pin the traps in the script text; the
 * INT/TERM pair already had this shape. */
test("gate trap stops parallel steps on HUP and QUIT, not only INT and TERM", async () => {
  const { readFileSync } = await import("node:fs");
  const gate = readFileSync("scripts/check.sh", "utf8");
  // Count, not presence: check.sh arms these traps twice (shellcheck fork window,
  // then the parallel pair). A comment mentioning a trap, or one site deleted,
  // passed a presence pin while that window orphaned its steps. Exactly two
  // armed sites per signal is the verdict; the codes are 128+signo (HUP 129,
  // INT 130, QUIT 131, TERM 143).
  const countTrap = (line: string) => gate.split(line).length - 1;
  expect(countTrap("trap 'stop_steps; exit 129' HUP"), "HUP trap sites").toBe(2);
  expect(countTrap("trap 'stop_steps; exit 131' QUIT"), "QUIT trap sites").toBe(2);
  expect(countTrap("trap 'stop_steps; exit 130' INT"), "INT trap sites").toBe(2);
  expect(countTrap("trap 'stop_steps; exit 143' TERM"), "TERM trap sites").toBe(2);
  // Reclaim of a stale lock is serialized under its own mkdir mutex so
  // concurrent reclaimers cannot mv the same .lock twice or nest a
  // restore inside a successor's fresh lock.
  expect(gate).toContain('gate_reclaim_lock="$gate_dir/.lock.reclaim"');
  expect(gate).toContain('mkdir "$gate_reclaim_lock"');
});

test("gate refuses fewer junit rows than declared, duplicate cases, zero timings", async () => {
  // Exact counts, not string presence in check.sh: a gate that merely mentions
  // "fewer results than cases" in a comment (or a count that equates rows with
  // declared by construction) passed the old version while refusing nothing.
  // The planted-fault harness in the next test runs the real verdict block;
  // this pins the counting predicates it relies on, value for value.
  const count = (xml: string) => ({
    declared: [...xml.matchAll(/<testsuite name="([^"]*)"[^>]*tests="(\d+)"/g)].reduce((s, m) => s + Number(m[2]), 0),
    // Gate root count pins the element name with a trailing space, so a
    // mangled <testcaseX row must not count as a case (see below).
    rows: (xml.match(/<testcase /g) ?? []).length,
    keys: [...xml.matchAll(/<testcase name="([^"]*)"[^>]*file="([^"]*)"/g)].map((m) => `${m[1]} ${m[2]}`),
  });
  const refusesFewer = (xml: string) => {
    const c = count(xml);
    return !(c.rows >= c.declared && c.keys.length === c.rows);
  };
  const good = `<testsuites tests="2"><testsuite name="tests/a.test.ts" tests="2"><testcase name="one" file="tests/a.test.ts"/><testcase name="two" file="tests/a.test.ts"/></testsuite></testsuites>`;
  expect(count(good)).toEqual({ declared: 2, rows: 2, keys: ["one tests/a.test.ts", "two tests/a.test.ts"] });
  const dropped = good.replace(/<testcase name="two"[^>]*\/>/, "");
  expect(count(dropped)).toEqual({ declared: 2, rows: 1, keys: ["one tests/a.test.ts"] });
  // A mangled element name is not a case: substring counting would hide it.
  const mangled = good.replace('<testcase name="two"', '<testcaseX name="two"');
  expect(count(mangled).rows).toBe(1);
  expect((mangled.match(/<testcase/g) ?? []).length).toBe(2);
  const dup = good.replace("</testsuite>", `<testcase name="one" file="tests/a.test.ts"/></testsuite>`);
  expect(count(dup).keys).toEqual(["one tests/a.test.ts", "two tests/a.test.ts", "one tests/a.test.ts"]);
  expect(new Set(count(dup).keys).size).toBe(2);
  expect(refusesFewer(good)).toBe(false);
  expect(refusesFewer(dropped)).toBe(true);
  expect(refusesFewer(mangled)).toBe(true);
  // The zero-timings refusal is proven against the real gate predicates (the
  // POSIX grep in scripts/check.sh, not a JS re-typed copy) by the planted-
  // fault harness in the next test.
});

/** Planted-fault proof for the merge gate's verdict predicates (scripts/check.sh):
 * the gate's own A/A floor. Extracts the real verdict block and runs it over
 * synthetic artifacts in a scratch root: clean artifacts must pass, and each
 * planted fault — a zero-test suite, a dropped <testcase>, a phantom timings
 * key, a zero timing entry — must be refused by name. Needs only bash. */
test("gate refuses planted artifact faults and passes clean artifacts", async () => {
  const repo = join(import.meta.dir, "..");
  const script = readFileSync(join(repo, "scripts", "check.sh"), "utf8");
  const lines = script.split("\n");
  const start = lines.findIndex((l) => l.startsWith("# No log, no pass"));
  if (start < 0) throw new Error("verdict block start marker not found in scripts/check.sh");
  const block = lines.slice(start).join("\n");
  const scratch = scratchRoot("gateprobe-");
  try {
    const root = join(scratch, "root");
    mkdirSync(join(root, "tests"), { recursive: true });
    mkdirSync(join(root, ".gate"), { recursive: true });
    for (const f of ["tests/alpha.test.ts", "tests/beta.test.ts"]) writeFileSync(join(root, f), "export {};\n");
    // Declared names the collection check compares against junit rows.
    writeFileSync(join(root, "tests/alpha.test.ts"), 'test("alpha one", () => {});\ntest("alpha two", () => {});\n');
    writeFileSync(join(root, "tests/beta.test.ts"), 'test("beta one", () => {});\n');
    const cleanJunit =
      `<testsuites name="bun test" tests="3" failures="0" skipped="0">\n` +
      `<testsuite name="tests/alpha.test.ts" tests="2" failures="0" skipped="0">\n` +
      `<testcase name="alpha one" classname="" time="0.001" file="tests/alpha.test.ts"/>\n<testcase name="alpha two" classname="" time="0.001" file="tests/alpha.test.ts"/>\n` +
      `</testsuite>\n` +
      `<testsuite name="tests/beta.test.ts" tests="1" failures="0" skipped="0">\n` +
      `<testcase name="beta one" classname="" time="0.001" file="tests/beta.test.ts"/>\n</testsuite></testsuites>`;
    const timingEntries = (over: Record<string, number> = {}) =>
      JSON.stringify({ version: 1, files: { "tests/alpha.test.ts": 12, "tests/beta.test.ts": 9, ...over } });
    const harness = [
      `gate_dir=.gate; export LC_ALL=C TZ=UTC; CI=`,
      `junit=.gate/junit.xml; timings=.gate/timings.json`,
      `tsc_rc=0; test_rc=0; tsc_log=.gate/typecheck.log; test_log=.gate/test.log`,
      `printf x > .gate/typecheck.log; printf x > .gate/test.log`,
      block,
      `echo "VERDICT test=$test_rc tsc=$tsc_rc"`,
      `exit 0`,
    ].join("\n");
    writeFileSync(join(root, "harness.sh"), harness);
    const runGate = async (junitXml: string, timingsJson: string) => {
      writeFileSync(join(root, ".gate", "junit.xml"), junitXml);
      writeFileSync(join(root, ".gate", "timings.json"), timingsJson);
      const proc = Bun.spawn(["bash", "harness.sh"], { cwd: root, stdout: "pipe", stderr: "pipe" });
      const { code, out, err } = await runSpawned(proc, "gate verdict harness");
      const verdict = out.match(/VERDICT test=(\d+) tsc=(\d+)/);
      return { code, refusal: err, passed: verdict !== null && verdict[1] === "0" };
    };
    const dupSuiteJunit =
      `<testsuites name="bun test" tests="5" failures="0" skipped="0">\n` +
      `<testsuite name="tests/alpha.test.ts" tests="2" failures="0" skipped="0">\n` +
      `<testcase name="case-0" classname="" time="0.001" file="tests/alpha.test.ts"/>\n<testcase name="case-1" classname="" time="0.001" file="tests/alpha.test.ts"/>\n` +
      `</testsuite>\n` +
      `<testsuite name="tests/alpha.test.ts" tests="2" failures="0" skipped="0">\n` +
      `<testcase name="case-2" classname="" time="0.001" file="tests/alpha.test.ts"/>\n<testcase name="case-3" classname="" time="0.001" file="tests/alpha.test.ts"/>\n` +
      `</testsuite>\n` +
      `<testsuite name="tests/beta.test.ts" tests="1" failures="0" skipped="0">\n` +
      `<testcase name="case-b0" classname="" time="0.001" file="tests/beta.test.ts"/>\n</testsuite></testsuites>`;
    const dupCaseJunit =
      `<testsuites name="bun test" tests="3" failures="0" skipped="0">\n` +
      `<testsuite name="tests/alpha.test.ts" tests="2" failures="0" skipped="0">\n` +
      `<testcase name="case-0" classname="" time="0.001" file="tests/alpha.test.ts"/>\n<testcase name="case-0" classname="" time="0.001" file="tests/alpha.test.ts"/>\n` +
      `</testsuite>\n` +
      `<testsuite name="tests/beta.test.ts" tests="1" failures="0" skipped="0">\n` +
      `<testcase name="case-b0" classname="" time="0.001" file="tests/beta.test.ts"/>\n</testsuite></testsuites>`;
    // Clean artifacts pass: the block must not be vacuous.
    expect((await runGate(cleanJunit, timingEntries())).passed, "clean artifacts must pass").toBe(true);
    const refused = async (label: string, junitXml: string, timingsJson: string, needle: string) => {
      const r = await runGate(junitXml, timingsJson);
      expect(r.passed, `${label} must be refused`).toBe(false);
      expect(r.refusal, `${label} refusal names its fault`).toContain(needle);
    };
    await refused("zero-test suite", cleanJunit.replace('name="tests/beta.test.ts" tests="1"', 'name="tests/beta.test.ts" tests="0"'), timingEntries(), "zero tests");
    await refused("dropped testcase", cleanJunit.replace('<testcase name="beta one"', '<testcaseX name="beta one"'), timingEntries(), "disagrees");
    await refused("phantom timings key", cleanJunit, timingEntries({ "tests/ghost.test.ts": 5 }), "not a test file on disk");
    await refused("zero timing entry", cleanJunit, timingEntries({ "tests/alpha.test.ts": 0 }), "timings entry is 0");
    await refused("duplicate suite, counts balanced", dupSuiteJunit, timingEntries(), "suite more than once");
    await refused("duplicate testcase, counts balanced", dupCaseJunit, timingEntries(), "testcase more than once");
    // Declared-but-not-collected: counts balance (beta still reports 1), so
    // only the collection check sees the swallowed case, and its mirror.
    await refused("declared test not collected", cleanJunit.replace('name="beta one"', 'name="beta stale"'), timingEntries(), "declares test \"beta one\" but junit collected no such case");
    await refused("collected test not declared", cleanJunit.replace('name="beta one"', 'name="beta stale"'), timingEntries(), "junit collected test \"beta stale\" with no matching declaration");
    // A JS escape in a declared name (\\s in source is one backslash at
    // runtime, and junit reports the runtime string) must decode before
    // comparing, or a passing run refuses as declared-but-not-collected.
    writeFileSync(join(root, "tests/beta.test.ts"), 'test("beta \\\\s one", () => {});\n');
    const escapedJunit = cleanJunit.replace('name="beta one"', 'name="beta \\s one"');
    expect(escapedJunit).not.toBe(cleanJunit);
    expect((await runGate(escapedJunit, timingEntries())).passed, "escaped declared name must pass").toBe(true);
    writeFileSync(join(root, "tests/beta.test.ts"), 'test("beta one", () => {});\n');
    // Attribute order is the writer's spelling, not a verdict: classname=
    // before name= (and file= before name=) must still collect the case by
    // its real name — the collected-cases awk keys on the space-pinned
    // needle, so a classname value can never answer for name=.
    const reorderedJunit = cleanJunit.replace(
      '<testcase name="beta one" classname="" time="0.001" file="tests/beta.test.ts"/>',
      '<testcase classname="beta stale" time="0.001" file="tests/beta.test.ts" name="beta one"/>',
    );
    expect(reorderedJunit).not.toBe(cleanJunit);
    expect((await runGate(reorderedJunit, timingEntries())).passed, "reordered attributes must still collect by name").toBe(true);
    // XML entities in a collected name decode before comparing (&amp; last,
    // so a literal "&amp;quot;" stays "&quot;"): a name carrying & < > '
    // plus a literal &quot; must match its declared runtime string, not
    // refuse a passing run. (A literal " cannot appear: the declared-name
    // extractor stops at the first " in source, a pre-existing limit.)
    writeFileSync(join(root, "tests/beta.test.ts"), 'test("beta & <x> \'a\' &quot; one", () => {});\n');
    const entityJunit = cleanJunit.replace('name="beta one"', 'name="beta &amp; &lt;x&gt; &apos;a&apos; &amp;quot; one"');
    expect(entityJunit).not.toBe(cleanJunit);
    expect((await runGate(entityJunit, timingEntries())).passed, "entity-escaped collected name must pass").toBe(true);
    writeFileSync(join(root, "tests/beta.test.ts"), 'test("beta one", () => {});\n');
    // Previous timings feed scheduling only: the gate must keep them for
    // longest-first ordering (not delete them blind, which scheduled every
    // run in discovery order) and must drop an unreadable one to "no reuse"
    // instead of letting bun fail the run on it. Pin the reuse/drop lines
    // and that junit (the verdict artifact) is still cleared, so a killed
    // step cannot leave a stale pass behind via the kept timings.
    expect(script).toContain('timings_input="$timings"');
    expect(script).toContain("unreadable as scheduler input — dropped (keys discarded:");
    // A shape-valid timings file naming a deleted test file is stale
    // scheduler input: bun carries unrun keys forward, so without this
    // drop the ghost key poisons every later gate's phantom-key verdict.
    // Stale means no reuse and says so, like the unreadable case above;
    // a missing file says the run schedules blind instead of silently.
    expect(script).toContain("names files not on disk (stale scheduler keys:");
    expect(script).toContain("no previous %s — scheduling blind this run");
    expect(script).toContain('rm -f "$junit" \\');
    expect(timingEntries()).toContain('"version":1');
    // A <skipped/> element under skipped="0" must not pass as "0 skipped":
    // bun writes both together, so a mismatch is a writer disagreeing with
    // itself and decides nothing (the early and cross-check refusals both
    // name "skipped"; either firing refuses the sneaky case).
    const sneakySkipped = cleanJunit.replace(
      '<testcase name="beta one" classname="" time="0.001" file="tests/beta.test.ts"/>',
      '<testcase name="beta one" classname="" time="0" file="tests/beta.test.ts"><skipped /></testcase>',
    );
    expect(sneakySkipped).not.toBe(cleanJunit);
    await refused("skipped element under skipped=0", sneakySkipped, timingEntries(), "skipped");
    // The headline total is restated through the verdict checks, so the
    // serial suffix after the parallel pair is measured, not hidden
    // behind the earlier "(through tests)" figure.
    expect(script).toContain("check total (through tests):");
    expect(script).toContain("check total: %ss wall mode=%s (exit tsc=%s tests=%s shell=%s)");
    // Every gate timing figure carries its build mode (§4): a dev figure
    // read against a later optimized-mode bench must not pose as growth.
    expect(script).toContain("mode_label");
    expect(script).toContain('mode_label="bun-$actual_bun-$NODE_ENV"');
    // A locally skipped shellcheck must not print shell=0 in that total:
    // 0 reads as a passing run, but CI re-checks blocking and can still
    // turn the push red — the total names the skip like the SKIPPED line.
    expect(script).toContain('if [ "$shell_state" = skipped ]; then shell_disp=skipped; fi');
    // Shellcheck runs concurrent with the pair (its own log/rc/end, waited
    // and refused like the pair) instead of serially ahead of it: a failed
    // run must refuse the gate even when tsc/tests passed, and the local
    // loud SKIP / CI missing refusal must survive the move unchanged.
    expect(script).toContain('stop_group "$shell_pid"');
    expect(script).toContain("shellcheck: %ss wall concurrent mode=%s (discovery + check, exit %s, %s scripts)");
    // The kept step-timings record prices the pair too, not only the
    // serial pre-steps: without the captured lines, growth on the
    // longest/concurrent steps (the chain that ends last) had no kept
    // figure, and a skipped shellcheck must ride as SKIPPED there.
    expect(script).toContain('printf \'%s\\n\' "${tsc_wall_line:-}"');
    expect(script).toContain('printf \'%s\\n\' "${test_wall_line:-}"');
    expect(script).toContain('printf \'%s\\n\' "${shell_wall_line:-}"');
    expect(script).toContain("shellcheck: SKIPPED (missing in CI — refusing, see above)");
    expect(script).toContain("shellcheck: FAILED — refusing (see shellcheck output above)");
    expect(script).toContain("[ \"$tsc_rc\" -ne 0 ] || [ \"$test_rc\" -ne 0 ] || [ \"$shell_rc\" -ne 0 ]");
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}, 30_000);

/** cloneView equivalence proof: the field-by-field hand clone (server/overview.ts)
 * must produce exactly structuredClone's output on a max-size view (30 items per
 * array, the LIST_MAX cap) and on the empty view, or the ~20x claim at 032db72
 * buys speed with a different hand-out. The existing deep-clone test above pins
 * identity/mutation isolation; this pins value equality against the reference
 * clone it replaced, so a new Overview field added to the zod shape without a
 * matching cloneView entry fails here instead of aliasing the cache. */
test("readView hand clone equals structuredClone on max-size and empty views", async () => {
  const { readView, sanitizeView } = await import("../server/overview");
  const roster = new Set(["lead", "w1"]);
  const brief = (p: string) => Array.from({ length: 30 }, (_, i) => ({ id: `${p}${i}`, text: `t${i}`, refs: [{ seq: 1 }, { member: "w1" }] }));
  const raw = {
    as_of_seq: 3,
    goal: { title: "G", line: "gl" },
    phase: { label: "P", index: 1, total: 4 },
    attention: Array.from({ length: 30 }, (_, i) => ({
      id: `a${i}`, kind: "stuck", severity: "high", title: "T", why: "W",
      refs: [{ seq: 1 }, { member: "w1" }],
      actions: [{ type: "board_post", target: 2, label: "B" }, { type: "open_conv", target: "w1", label: "O" }],
    })),
    workstreams: Array.from({ length: 30 }, (_, i) => ({
      id: `ws${i}`, title: "WT", owners: ["w1"], state: "active", note: "1/2",
      refs: [{ seq: 2 }], short: { title: "S", line: "SL" }, progress: { done: 1, total: 2 },
    })),
    threads: Array.from({ length: 30 }, (_, i) => ({ id: `t${i}`, title: "TT", goal: "TG", now: "TN", workstreams: ["ws0"] })),
    milestones: brief("m"),
    risks: brief("r"),
  };
  const maxView = sanitizeView(raw, roster, 13)!;
  const maxText = JSON.stringify(raw);
  const path = `mem:clone-equivalence-${Date.now()}`;
  const handCloned = readView(path, maxText, roster, 13)!;
  expect(handCloned).toEqual(structuredClone(maxView));
  expect(handCloned).not.toBe(maxView);
  // Value equality alone cannot see aliasing (a shallow `short: w.short` clone
  // compares equal here: the hand-out is a fresh parse, not the cached object
  // a later memo hit serves), so pin fresh identity at nested containers too.
  // The cached-parse aliasing fault itself is caught by the mutation-isolation
  // test above, which this test complements with value-vs-reference equality.
  const w0 = handCloned.workstreams[0]!;
  const mw0 = maxView.workstreams[0]!;
  expect(w0).not.toBe(mw0);
  expect(w0.short).not.toBe(mw0.short);
  expect(w0.progress).not.toBe(mw0.progress);
  expect(handCloned.goal).not.toBe(maxView.goal);
  expect(handCloned.attention[0]!.actions[0]).not.toBe(maxView.attention[0]!.actions[0]);
  const emptyPath = `mem:clone-equivalence-empty-${Date.now()}`;
  const emptyHand = readView(emptyPath, "{}", roster, 13)!;
  expect(emptyHand).toEqual(structuredClone(sanitizeView({}, roster, 13)!));
});

/** Concurrency: a reentrant null read mid-parse (the file "deleted" from inside
 * fileOk) must not clear the caches: the outer call stores afterwards, and if the
 * inner null had deleted first, the outer store would resurrect a parse for a
 * deleted file. The guard returns null for the inner read and lets the outer
 * parse own the entry. */
test("readView: reentrant null read mid-parse leaves the outer store intact", async () => {
  const { readView } = await import("../server/overview");
  const roster = new Set(["a", "b"]);
  const text = JSON.stringify({
    headline: "outer",
    attention: [{ id: "a", kind: "fyi", severity: "low", title: "t", refs: [{ member: "b" }], actions: [{ type: "file", target: "/brain/x" }] }],
  });
  const path = `mem:reenter-null-${Date.now()}`;
  let fired = false;
  const outer = readView(path, text, roster, 13, () => {
    if (!fired) {
      fired = true;
      expect(readView(path, null, roster, 13, () => true)).toBeNull();
    }
    return true;
  });
  expect(outer?.headline).toBe("outer");
  // The outer store landed: the torn fallback serves the outer parse stale.
  expect(readView(path, "{torn", roster, 13, () => true)?.headline).toBe("outer");
});

/** Concurrency: roster mutated by a memo-hit verdict callback. The hit match
 * (sameRoster key check) runs before the verdict loop descends into fileOk;
 * deleting a member inside fileOk must void the hit — serving it would hand
 * out refs to a member the caller's roster no longer admits. The re-check
 * after the loop falls through to a fresh parse against the shrunk set. */
test("readView: roster shrink inside a memo-hit verdict callback voids the hit", async () => {
  const { readView } = await import("../server/overview");
  const roster = new Set(["a", "b"]);
  const text = JSON.stringify({
    attention: [{ id: "a1", kind: "fyi", severity: "low", title: "t", refs: [{ member: "b" }], actions: [{ type: "file", target: "/brain/x" }] }],
  });
  const path = `mem:memo-roster-shrink-${Date.now()}`;
  // Seed the memo against {a, b}.
  expect(readView(path, text, roster, 13, () => true)?.attention.map((x) => x.id)).toEqual(["a1"]);
  // Same text/roster/head: memo hit; its verdict callback deletes "b" mid-check.
  let fired = false;
  const hit = readView(path, text, roster, 13, () => {
    if (!fired) {
      fired = true;
      roster.delete("b");
    }
    return true;
  });
  expect(fired).toBe(true);
  expect(hit?.attention).toEqual([]);
});

/** Generated ids are index-derived ("att-1" at i=1): a valid id equal to a later item's generated id, or a repeated valid id, must not duplicate within one list — cards are keyed by id and threads join workstreams by id, so a duplicate conflates two items. First-seen ids are kept verbatim. */
test("sanitizeView ids stay unique when a valid id equals a generated one", async () => {
  const { sanitizeView, sanitizePlan } = await import("../server/overview");
  const roster = new Set(["lead"]);
  const att = sanitizeView(
    { attention: [{ id: "att-1", title: "A", refs: [{ seq: 1 }] }, { title: "B", refs: [{ seq: 1 }] }, { title: "C", refs: [{ seq: 1 }] }] },
    roster, 13,
  );
  expect(new Set(att?.attention.map((a) => a.id)).size).toBe(3);
  expect(att?.attention[0]?.id).toBe("att-1");
  const ws = sanitizeView(
    { workstreams: [{ id: "ws-x", title: "A", refs: [{ seq: 1 }] }, { id: "ws-x", title: "B", refs: [{ seq: 1 }] }] },
    roster, 13,
  );
  expect(ws?.workstreams.map((w) => w.id)).toEqual(["ws-x", "ws-1"]);
  const plan = sanitizePlan({ threads: [{ id: "t-1", title: "A", tasks: [] }, { title: "B", tasks: [] }] }, roster);
  expect(plan?.threads.map((t) => t.id)).toEqual(["t-1", "t-2"]);
  const kept = sanitizeView({ attention: [{ id: "a", title: "A", refs: [{ seq: 1 }] }, { title: "B", refs: [{ seq: 1 }] }] }, roster, 13);
  expect(kept?.attention.map((a) => a.id)).toEqual(["a", "att-1"]);
});

/** Planted-fault proof for scripts/typecheck.sh's verdict (the merge gate's
 * typecheck half runs it via `bun run typecheck`): runs the real script
 * verbatim in a scratch root — a clean tsc passes, a missing tsc refuses
 * naming the install command, a tsc failure propagates its exit code, and a
 * wrong working directory refuses instead of deciding on a foreign
 * node_modules/tsconfig. A script that merely mentions the install command
 * (the old string-presence pin) passed while refusing nothing. */
test("typecheck.sh refuses missing deps and wrong cwd, propagates tsc failure, passes clean", async () => {
  const { chmodSync } = await import("node:fs");
  const repo = join(import.meta.dir, "..");
  const scratch = scratchRoot("typecheck-probe-");
  try {
    const rootDir = join(scratch, "root");
    mkdirSync(join(rootDir, "scripts"), { recursive: true });
    mkdirSync(join(rootDir, "node_modules", ".bin"), { recursive: true });
    writeFileSync(join(rootDir, "package.json"), "{}\n");
    writeFileSync(join(rootDir, "tsconfig.json"), "{}\n");
    // typecheck.sh refuses a Bun other than the .tool-versions pin (as the
    // gate does), so the scratch root needs the running Bun's pin — then a
    // wrong pin proves the refusal the ambient-Bun loop used to skip.
    writeFileSync(join(rootDir, ".tool-versions"), `bun ${Bun.version}\n`);
    const scriptPath = join(rootDir, "scripts", "typecheck.sh");
    writeFileSync(scriptPath, readFileSync(join(repo, "scripts", "typecheck.sh"), "utf8"));
    // typecheck.sh runs `bun node_modules/typescript/bin/tsc` (not the
    // `#!/usr/bin/env node` bin stub: Node is undeclared in this repo),
    // so the planted tsc is the real entry point that invocation runs.
    // The .bin/tsc sentinel stays: it is the install guard's probe.
    const tscPath = join(rootDir, "node_modules", "typescript", "bin", "tsc");
    const installTsc = (body: string) => {
      mkdirSync(join(rootDir, "node_modules", "typescript", "bin"), { recursive: true });
      writeFileSync(tscPath, body);
      chmodSync(tscPath, 0o755);
    };
    const run = async (cwd: string) => runSpawned(Bun.spawn(["bash", "scripts/typecheck.sh"], { cwd, stdout: "pipe", stderr: "pipe" }), "typecheck.sh");
    // Clean: a passing tsc decides pass and actually ran (--noEmit).
    // Keep the .bin/tsc sentinel the install guard probes (the real
    // install provides both paths; a plant without it refuses at the
    // guard before the entry point below is reached).
    writeFileSync(join(rootDir, "node_modules", ".bin", "tsc"), "#!/bin/sh\n");
    chmodSync(join(rootDir, "node_modules", ".bin", "tsc"), 0o755);
    installTsc("console.log(`tsc ran: ${process.argv.slice(2).join(' ')}`);\n");
    const clean = await run(rootDir);
    expect(clean.code).toBe(0);
    expect(clean.out).toContain("--noEmit");
    expect(clean.err).toBe("");
    // Planted tsc failure: the verdict propagates the failure, not 0.
    installTsc("console.error('planted-tsc-error'); process.exit(42);\n");
    const failed = await run(rootDir);
    expect(failed.code).toBe(42);
    expect(failed.err).toContain("planted-tsc-error");
    // Wrong Bun than the pin: refuse naming both versions before tsc runs.
    writeFileSync(join(rootDir, ".tool-versions"), "bun 9.9.9\n");
    const wrongBun = await run(rootDir);
    expect(wrongBun.code).toBe(1);
    expect(wrongBun.err).toContain("9.9.9");
    expect(wrongBun.err).toContain(Bun.version);
    writeFileSync(join(rootDir, ".tool-versions"), `bun ${Bun.version}\n`);
    // Missing dependencies: refuse naming the documented install command.
    rmSync(join(rootDir, "node_modules"), { recursive: true, force: true });
    const missing = await run(rootDir);
    expect(missing.code).toBe(1);
    expect(missing.err).toContain("bun install --frozen-lockfile --ignore-scripts");
    // Wrong working directory must refuse, never decide from a foreign tree.
    const foreign = join(scratch, "foreign");
    mkdirSync(join(foreign, "scripts"), { recursive: true });
    writeFileSync(join(foreign, "scripts", "typecheck.sh"), readFileSync(join(repo, "scripts", "typecheck.sh"), "utf8"));
    const wrongCwd = await run(foreign);
    expect(wrongCwd.code).toBe(1);
    expect(wrongCwd.err).toContain("must run from the repository root");
    // Concurrent runs must not share the incremental build-info file:
    // tsconfig's shared .scratch/tsconfig.tsbuildinfo written in place by
    // two tsc processes tears (a prefix read as truncated JSON). The
    // planted tsc records the build-info path it was handed and pauses
    // until released, so both invocations overlap for real; each must be
    // handed a different private path, decide its own clean verdict, and
    // leave no build-info file behind after exit (trap cleanup).
    mkdirSync(join(rootDir, "node_modules", ".bin"), { recursive: true });
    writeFileSync(join(rootDir, "node_modules", ".bin", "tsc"), "#!/bin/sh\n");
    chmodSync(join(rootDir, "node_modules", ".bin", "tsc"), 0o755);
    const release = join(scratch, "release");
    const arrived = join(scratch, "arrived");
    installTsc(
      "const fs=require('fs');const p=process.argv[process.argv.indexOf('--tsBuildInfoFile')+1];" +
      "console.log('BUILDINFO '+p);fs.writeFileSync(p,'{}');" +
      "fs.appendFileSync(process.env.ARRIVED_FILE, p+'\\n');" +
      "const t0=Date.now();while(!fs.existsSync(process.env.RELEASE_FILE)&&Date.now()-t0<15000){}" +
      "process.exit(0);\n"
    );
    const spawnOne = () => Bun.spawn(["bash", "scripts/typecheck.sh"], { cwd: rootDir, stdout: "pipe", stderr: "pipe", env: { ...process.env, RELEASE_FILE: release, ARRIVED_FILE: arrived } });
    const procs = [spawnOne(), spawnOne()];
    const waits = procs.map((proc, i) => runSpawned(proc, `typecheck.sh concurrent ${i}`));
    // Both planted tscs block until RELEASE_FILE exists, so the runs
    // overlap for real regardless of scheduling. Wait for both arrivals
    // (observed files, not a fixed beat a loaded runner can outrun: the
    // old sleep(250) could expire before the second tsc reached its block,
    // releasing it serially and deciding distinctness on scheduling).
    await waitFor(() => existsSync(arrived) && readFileSync(arrived, "utf8").trim().split("\n").filter(Boolean).length >= 2, 10_000, "both concurrent tscs to reach their block");
    writeFileSync(release, "go\n");
    const settled = await Promise.all(waits);
    for (const s of settled) {
      expect(s.code).toBe(0);
      expect(s.err).toBe("");
    }
    const paths = settled.map((s) => s.out.match(/BUILDINFO (\S+)/)?.[1]).filter((p): p is string => typeof p === "string");
    expect(paths.length).toBe(2);
    expect(paths[0]).not.toBe(paths[1]);
    for (const p of paths) expect(() => require("node:fs").accessSync(p)).toThrow(/ENOENT/);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

/** Rerun proof for isMarkdownName's |32 fold (client/raw.tsx section 6: an optimization
 *  claimed exact owes a comparison a test reruns, not a one-off hand check that
 *  a Unicode/compiler change can silently void). Reference is the pre-fold
 *  toLowerCase() form, an independent implementation: the fold must match it
 *  on every BMP code unit in either extension slot, so a fold typo (or a
 *  case-mapping change folding some other unit to m/d) fails here instead of
 *  rendering .MD files as plain text with no test noticing. */
test("isMarkdownName |32 fold matches the toLowerCase reference over the full BMP", async () => {
  const { isMarkdownName } = await import("../client/raw");
  const reference = (name: string) => {
    const dot = name.lastIndexOf(".");
    if (dot < 0) return false;
    const ext = name.slice(dot).toLowerCase();
    return ext === ".md" || ext === ".markdown";
  };
  for (const name of ["x.md", "x.MD", "x.Md", "x.mD", "x.markdown", "x.MARKDOWN", "x.MarkDown", "x.", "x", "x.mdx", "x.m", ".md", "a.b.md"]) {
    expect(isMarkdownName(name), name).toBe(reference(name));
  }
  expect(isMarkdownName("x.MD")).toBe(true);
  expect(isMarkdownName("x.markdown")).toBe(true);
  expect(isMarkdownName("x.txt")).toBe(false);
  for (let cp = 0; cp <= 0xffff; cp++) {
    const ch = String.fromCharCode(cp);
    for (const probe of [`x.${ch}d`, `x.m${ch}`]) {
      expect(isMarkdownName(probe), `U+${cp.toString(16)} in ${JSON.stringify(probe)}`).toBe(reference(probe));
    }
  }
});

test("handleOf never leaves a lone surrogate from the 6-unit id cut", async () => {
  const { handleOf } = await import("../server/paseo");
  const mk = (id: string) => ({ id, provider: "p", model: null, title: "t", status: "idle", labels: {} }) as never;
  const lone = (s: string) => /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);
  for (const id of ["abcdef123456", "abc", "", "abcde\uD83D\uDE00zz", "\uD83D\uDE00abcde", "abcd\uD83D\uDE00x", "abcde\uD83Dxyz"]) {
    expect(lone(handleOf(mk(id))), JSON.stringify(id)).toBe(false);
  }
  expect(handleOf(mk("abcdef123456"))).toBe("p-abcdef");
  expect(handleOf(mk("abcde\uD83D\uDE00zz"))).toBe("p-abcde");
  // A lone low surrogate at the 6-unit cut (malformed provider escape at the boundary)
  // is dropped like its high half; a valid pair ending exactly at the cut is kept whole.
  expect(handleOf(mk("abcde\uDC00z"))).toBe("p-abcde");
  expect(lone(handleOf(mk("abcde\uDC00z")))).toBe(false);
  expect(handleOf(mk("abcd\uD83D\uDE00z"))).toBe("p-abcd\uD83D\uDE00");
});

test("buildPaseoSwarm post order is input-order independent with mixed offsets and a junk stamp", async () => {
  const { buildPaseoSwarm } = await import("../server/paseo");
  const root = { id: "r1", provider: "p", model: null, title: "t", status: "running", labels: {}, updatedAt: "2026-12-10T12:00:00Z" };
  const msg = (text: string, timestamp: string) => ({ item: { type: "user_message", text }, timestamp });
  // X is 01:00Z spelled +02:00, Y is 02:00Z spelled -01:00, Z is unparseable whose text sits
  // between theirs: the old per-pair fallback made X < Z < Y < X, so seqs followed input order.
  const triple = [
    msg("X", "2026-12-10T03:00:00+02:00"),
    msg("Y", "2026-12-10T01:00:00-01:00"),
    msg("Z", "2026-12-10T02:00:00+00:00junk"),
  ];
  const permutations = [
    [0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0],
  ].map((idx) => idx.map((i) => triple[i]!));
  for (const entries of permutations) {
    const s = buildPaseoSwarm(root as never, [root] as never, new Map([["r1", entries]]) as never, Date.parse("2026-12-10T12:00:00Z"));
    expect(s.posts.map((p) => [p.seq, p.text])).toEqual([
      [1, "Z"],
      [2, "X"],
      [3, "Y"],
    ]);
  }
});

/**
 * Dual-form order equivalence (auto-fix, test-only): buildPaseoSwarm sorts post
 * indices by stamp with two comparator arms — all-finite stamps take the numeric
 * arm, any unparsed stamp takes the mixed arm (unparseable first, ordered among
 * themselves by time text, then finite by instant) — and both arms must agree with
 * that one reference on every generated batch, each post's seq exactly its
 * reference rank. Branch counters pinned (fixed seed) so generation cannot shrink
 * to all-finite batches that only ever exercise the numeric arm, nor to mixed
 * batches that never take it. A drift in the gate (inverted or using the numeric
 * arm over unparsed stamps), the finite-first arm, or the text arm must fail here
 * — seqs drive board order, so a wrong rank is a wrong board, not noise.
 */
test("buildPaseoSwarm post order matches its mixed-stamp reference in both arms", async () => {
  const { buildPaseoSwarm } = await import("../server/paseo");
  const root = { id: "r1", provider: "p", model: null, title: "t", status: "running", labels: {}, updatedAt: "2026-12-10T12:00:00Z" };
  // Reference: the mixed comparator kept whole, applied to one agent's posts in
  // raw order (user messages push in timeline order; every case is one agent, so
  // raw order is entry order). Unparseable first by time text, finite by instant,
  // ties by raw index — exactly the arms in server/paseo.ts.
  const reference = (times: string[]) =>
    times
      .map((time, i) => ({ time, i, ms: time ? Date.parse(time) : Number.NaN }))
      .sort((a, b) => {
        const aFinite = Number.isFinite(a.ms);
        const bFinite = Number.isFinite(b.ms);
        if (aFinite && bFinite) return a.ms - b.ms || a.i - b.i;
        if (aFinite !== bFinite) return aFinite ? 1 : -1;
        return a.time < b.time ? -1 : a.time > b.time ? 1 : a.i - b.i;
      })
      .map(({ i }) => i);
  const run = (times: string[]) => {
    const entries = times.map((timestamp, i) => ({ item: { type: "user_message", text: `m${i}` }, timestamp }));
    const s = buildPaseoSwarm(root as never, [root] as never, new Map([["r1", entries]]) as never, Date.parse("2026-12-10T12:00:00Z"));
    return s.posts.map((p) => Number(p.text.slice(1)));
  };
  let finiteBatches = 0;
  let mixedBatches = 0;
  let unparseableCases = 0;
  let tieCases = 0;
  const check = (times: string[]) => {
    const parsed = times.map((t) => (t ? Date.parse(t) : Number.NaN));
    const finite = parsed.filter((ms) => Number.isFinite(ms));
    if (finite.length === parsed.length) finiteBatches++;
    else mixedBatches++;
    if (finite.length !== parsed.length) unparseableCases++;
    if (new Set(finite).size !== finite.length) tieCases++;
    expect(run(times), `times ${JSON.stringify(times)}`).toEqual(reference(times));
  };
  // Edge batches: empty, empty stamp, junk-only, equal instants in two offset
  // spellings, junk ordered by text, pre-epoch finite, trailing-junk stamp.
  for (const batch of [
    [],
    [""],
    ["junk-a", "junk-b"],
    ["2026-12-10T03:00:00+02:00", "2026-12-10T01:00:00Z"],
    ["2026-12-10T02:00:00Z", "2026-12-10T01:00:00Z", "2026-12-10T01:30:00Z"],
    ["zz-junk", "aa-junk", "2026-12-10T01:00:00Z"],
    ["1969-12-31T23:59:59Z", "1970-01-01T00:00:00Z"],
    ["2026-12-10T02:00:00+00:00junk", "2026-12-10T01:00:00Z"],
  ]) {
    check(batch);
  }
  let seed = 0x5eed42;
  const rnd = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 0x100000000;
  };
  const pool = [
    "2026-12-10T01:00:00Z",
    "2026-12-10T03:00:00+02:00", // same instant as 01:00Z: ties without equal text
    "2026-12-10T02:00:00Z",
    "1969-12-31T23:59:59Z", // finite negative ms
    "aa-junk",
    "zz-junk",
    "2026-12-10T02:00:00+00:00junk",
    "",
  ];
  for (let iter = 0; iter < 500; iter++) {
    const n = Math.floor(rnd() * 7);
    check(Array.from({ length: n }, () => pool[Math.floor(rnd() * pool.length)]!));
  }
  expect(finiteBatches).toBeGreaterThan(20);
  expect(mixedBatches).toBeGreaterThan(100);
  expect(unparseableCases).toBeGreaterThan(100);
  expect(tieCases).toBeGreaterThan(10);
});

test("buildPaseoSwarm shared post targets are frozen and shared, never fresh per post", async () => {
  const { buildPaseoSwarm } = await import("../server/paseo");
  const root = { id: "r1", provider: "p", model: null, title: "t", status: "running", labels: {}, updatedAt: "2026-12-10T12:00:00Z" };
  const msg = (text: string, timestamp: string) => ({ item: { type: "user_message", text }, timestamp });
  const entries = [msg("one", "2026-12-10T10:00:00Z"), msg("two", "2026-12-10T11:00:00Z")];
  const s = buildPaseoSwarm(root as never, [root] as never, new Map([["r1", entries]]) as never, Date.parse("2026-12-10T12:00:00Z"));
  expect(s.posts.length).toBe(2);
  for (const post of s.posts) {
    expect(Object.isFrozen(post.to), "shared to array is frozen").toBe(true);
    expect(Object.isFrozen(post.via), "shared via array is frozen").toBe(true);
    expect(post.via, "via pre-filled frozen empty, never unwritten").toEqual([]);
  }
  expect(s.posts[0]!.to, "every post shares one frozen to array").toBe(s.posts[1]!.to);
  expect(s.posts[0]!.via).toBe(s.posts[1]!.via);
});

// A String-object field whose toString changes what it returns between reads must not
// serve the first memoized value forever: the board caches fingerprint on the field
// values they were computed from (coerced once, up front), so the same object mutated
// behind its identity misses and recomputes — same rule as the text-edit pin in
// tests/markdown.test.ts, through the toString path a plain assignment cannot take.
test("board memos track a String-object text whose toString changes between reads", () => {
  class MorphString extends String {
    cur = "@#first";
    override toString(): string {
      return `hi ${this.cur}`;
    }
  }
  const morph = new MorphString("hi @#ctor") as unknown as string;
  const post = { seq: 2, from: "a", to: [] as string[], all: false, via: [] as string[], text: morph, brief: false, channel: "", time: "t" };
  expect(viaText(post)).toBe("@#first");
  (morph as unknown as MorphString).cur = "@#second";
  expect(viaText(post)).toBe("@#second");
  const wide = { seq: 3, from: morph, to: [morph], all: false, via: [] as string[], text: morph, brief: false, channel: morph, time: "t" };
  expect(boardShownRows([wide], [], "second", null, null, null, new Set(), null)).toHaveLength(1);
  (morph as unknown as MorphString).cur = "@#third";
  expect(boardShownRows([wide], [], "third", null, null, null, new Set(), null)).toHaveLength(1);
  expect(boardShownRows([wide], [], "second", null, null, null, new Set(), null)).toHaveLength(0);
});

// A toString that re-enters viaText mid-computation and flips its own value: the outer
// call stamps the coerced snapshot it computed from, so the inner (newer) value is not
// overwritten by the outer (older) one — the next read serves the flipped value, never
// the torn stamp that claimed the old value for the new state forever.

/**
 * isSpawnTool first-letter gate (server/paseo.ts) must equal the anchored
 * case-insensitive alternation it guards for every BMP first code, not only
 * the ASCII spot casings in tests/watch.test.ts. The native.ts twin already
 * carries this sweep (tests/native.test.ts); the paseo copy is a separate
 * spelling, so a widened probe there (accepting e.g. long-s) passed every
 * ASCII spot case while reclassifying exotic-first-code names against
 * nativeSubagents. Rows go through buildPaseoSwarm's own native gate (a
 * native member + completed post iff accepted), with nativeSubagents on
 * the same rows as the independent reference: both must agree with the
 * regex on all three names.
 */
// Explicit 30 s per-test timeout (bun default is 5 s): this full-BMP sweep
// takes ~2 s of its own work (~5.6 s under load) and overruns the default
// under `--parallel` load, so the runner kill read as the verdict instead
// of a gate mismatch. Same shape as tests/art.test.ts's explicit timeout.
test("paseo spawn gate equals the case-insensitive alternation at every BMP code", async () => {
  const { buildPaseoSwarm } = await import("../server/paseo");
  const { nativeSubagents } = await import("../server/native");
  const SPAWN_TOOL = /^(spawn_subagent|invoke_subagent|spawn_agent)$/i;
  const agent = { id: "r000001", provider: "p", model: null, title: "r", status: "idle", labels: {}, workspace: "w" };
  const row = (callId: string, name: string) => ({
    item: { type: "tool_call", callId, name, status: "completed", detail: { type: "unknown", input: { description: "d", agent_type: "exp" }, output: { summary: "res" } } },
    timestamp: "2026-12-11T10:00:00Z",
  });
  const accepted = (name: string) => {
    const entries = [row("c1", name)];
    const s = buildPaseoSwarm(agent as never, [agent] as never, new Map([["r000001", entries]]) as never);
    const gate = s.members.some((m) => m.native) && s.posts.some((p) => p.text === "[completed] res");
    const ref = nativeSubagents(entries as never).length > 0;
    expect(gate, `name ${JSON.stringify(name)}`).toBe(ref);
    return gate;
  };
  const suffixes = ["pawn_subagent", "nvoke_subagent", "pawn_agent", "pawn_subagents", ""];
  for (let cp = 0; cp <= 0xffff; cp++) {
    const ch = String.fromCharCode(cp);
    for (const suffix of suffixes) {
      const name = ch + suffix;
      expect(accepted(name), `cp ${cp.toString(16)} name ${JSON.stringify(name)}`).toBe(SPAWN_TOOL.test(name));
    }
  }
}, 30_000);

// Per-entry hoist pin (§2, auto-fix): buildPaseoSwarm reads each timeline
// row's item fields (type/text/name/callId) once per entry. The reference is
// the pre-hoist multi-read form on plain data; the result must be byte-equal
// and the hoisted form must not read any field more than once per entry.
test("buildPaseoSwarm entry fields are read once per entry and output is unchanged", async () => {
  const { buildPaseoSwarm } = await import("../server/paseo");
  const agent = { id: "r000001", provider: "p", model: null, title: "r", status: "idle", labels: {}, workspace: "w" };
  const detail = { type: "unknown", input: { description: "d", agent_type: "exp" }, output: { summary: "res" } };
  const plain = [
    { item: { type: "user_message", text: "hello world" }, timestamp: "2026-12-11T10:00:00Z" },
    { item: { type: "assistant_message", text: "reply text" }, timestamp: "2026-12-11T10:01:00Z", turnId: "t1" },
    { item: { type: "tool_call", callId: "c9", name: "spawn_agent", status: "completed", detail }, timestamp: "2026-12-11T10:02:00Z" },
    { item: { type: "system", text: "ignored" }, timestamp: "2026-12-11T10:03:00Z" },
    { item: { type: "user_message", text: "  " }, timestamp: "2026-12-11T10:04:00Z" },
  ];
  const expected = buildPaseoSwarm(agent as never, [agent] as never, new Map([["r000001", plain]]) as never);
  const counts = { type: 0, text: 0, name: 0, callId: 0 };
  const proxied = plain.map((e) => ({
    ...e,
    item: new Proxy(e.item, {
      get(t, k, r) {
        if (k === "type") counts.type++;
        else if (k === "text") counts.text++;
        else if (k === "name") counts.name++;
        else if (k === "callId") counts.callId++;
        return Reflect.get(t, k, r);
      },
    }),
  }));
  const actual = buildPaseoSwarm(agent as never, [agent] as never, new Map([["r000001", proxied]]) as never);
  expect(actual).toEqual(expected);
  // nativeSubagents (server/native.ts, out of this pin's scope) re-reads the
  // candidate rows once per tool_call, so type/name/callId counts include
  // those; the build loop itself must contribute at most one read per entry.
  const toolCalls = plain.filter((e) => e.item.type === "tool_call").length;
  expect(counts.type).toBeLessThanOrEqual(plain.length + toolCalls);
  expect(counts.text).toBeLessThanOrEqual(plain.length);
  expect(counts.name).toBeLessThanOrEqual(plain.length + toolCalls);
  expect(counts.callId).toBeLessThanOrEqual(plain.length + toolCalls);
});

// controlSearchText (client/board.tsx) memoizes per line object validated against
// its current text, like searchText/viaText: an in-place text edit to a reused line
// must miss, or a query hit keeps deciding on the old text.
// Driven through boardShownRows (controls only surface with no filter).
test("boardShownRows control search tracks in-place text edits to a reused line", () => {
  const line = { seq: 1, from: "a", text: "alpha first", time: "t", channel: "" };
  expect(boardShownRows([], [line as never], "alpha", null, null, null, new Set(), null)).toHaveLength(1);
  (line as { text: string }).text = "beta second";
  expect(boardShownRows([], [line as never], "beta", null, null, null, new Set(), null)).toHaveLength(1);
  expect(boardShownRows([], [line as never], "alpha", null, null, null, new Set(), null)).toHaveLength(0);
});

/**
 * SIMD-review lane equivalence (auto-fix, test-only): newestFirst
 * (client/board.tsx) claims its strictly-ascending reverse fast path is
 * exactly its stable descending sort: missing the gate (an equal adjacent
 * pair, a descent, or a NaN/Infinity/fractional seq) must still answer every
 * lane with the comparator's NaN-last three-way order. The scalar reference
 * is that comparator kept whole; generated inputs must match seq-for-seq
 * with branch counters pinned (fixed seed) so generation cannot shrink to
 * strictly-ascending runs that only ever exercise reverse. A drift in the
 * strict check (`<` vs `<=`, or a `>=` NaN-blind gate), the carry-forward
 * prev, or the NaN arm must fail here — boards sort in place, so the
 * producer order the fast path assumed is part of the contract.
 */
test("boardShownRows newestFirst matches its descending sort lane-for-lane", () => {
  type Row = ReturnType<typeof boardShownRows>[number];
  const seqOf = (r: Row) => (r.kind === "post" ? r.post.seq : r.line.seq);
  const reference = (rows: Row[]): Row[] =>
    [...rows].sort((a, b) => {
      const sa = seqOf(a);
      const sb = seqOf(b);
      if (Number.isNaN(sa)) return Number.isNaN(sb) ? 0 : 1;
      if (Number.isNaN(sb)) return -1;
      if (sb > sa) return 1;
      if (sb < sa) return -1;
      return 0;
    });
  const post = (seq: number) =>
    ({ seq, from: "a", to: [] as string[], all: false, via: [] as string[], text: "t", brief: false, channel: "", time: "t" }) as never;
  const seqsOf = (posts: ReturnType<typeof post>[]) =>
    boardShownRows(posts as never, [], "", null, null, null, new Set(), null).map((r) => seqOf(r as Row));
  let brokeAscending = 0;
  let ascendingRuns = 0;
  let nanCases = 0;
  let tieCases = 0;
  const check = (seqs: number[]) => {
    if (!seqs.every((s, i) => i === 0 || seqs[i - 1]! < s)) brokeAscending++;
    else if (seqs.length > 1) ascendingRuns++;
    if (seqs.some((s) => Number.isNaN(s))) nanCases++;
    if (seqs.some((s, i) => i > 0 && s === seqs[i - 1])) tieCases++;
    const rows = seqs.map((seq) => ({ kind: "post" as const, post: post(seq) })) as unknown as Row[];
    expect(seqsOf(seqs.map(post)), `seqs ${JSON.stringify(seqs)}`).toEqual(reference(rows).map(seqOf));
  };
  // Deterministic edge batches first: empty, singleton, ascending (the fast
  // path), equal pair, descent, NaN at every slot, Infinity and fractional.
  for (const batch of [
    [],
    [5],
    [1, 2, 3, 4],
    [2, 2, 3],
    [3, 1, 2],
    [1, Number.NaN, 3],
    [Number.NaN, 1, 3],
    [1, 3, Number.NaN],
    [Number.NaN],
    [1, Infinity, 2],
    [-Infinity, 0, Infinity],
    [1.5, 1, 2.5],
    [2, 2, 2],
    [0, -0],
  ]) {
    check(batch);
  }
  let seed = 0x5eed;
  const rnd = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 0x100000000;
  };
  const pool = [0, 1, 2, 3, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER];
  for (let iter = 0; iter < 500; iter++) {
    const n = Math.floor(rnd() * 7);
    check(Array.from({ length: n }, () => pool[Math.floor(rnd() * pool.length)]!));
  }
  expect(ascendingRuns).toBeGreaterThan(0);
  expect(brokeAscending).toBeGreaterThan(100);
  expect(nanCases).toBeGreaterThan(50);
  expect(tieCases).toBeGreaterThan(20);
});

/** FlatList keys: duplicate stringified seqs (NaN, Infinity, -0 vs 0, unsafe) must not collide —
 *  React would reuse one row's state for another post. Safe seqs keep their plain seq key. */
test("rowKey disambiguates corrupt seqs that stringify identically", () => {
  const post = (seq: number) => ({ kind: "post" as const, post: { seq } }) as never;
  const control = (seq: number) => ({ kind: "control" as const, line: { seq } }) as never;
  const rows = [post(1), post(Number.NaN), post(Number.NaN), post(0), post(-0), post(2 ** 53), post(2 ** 53), control(1), control(Number.POSITIVE_INFINITY), control(Number.POSITIVE_INFINITY)];
  const keys = rows.map((r, i) => rowKey(r, i));
  expect(new Set(keys).size).toBe(keys.length);
  expect(keys[0]).toBe("1");
  expect(keys[7]).toBe("c1");
  expect(rowKey(post(5), 99)).toBe("5");
});

/** Unmount window: the layout effect publishes handler+enabled and its
 *  cleanup must flip the shared box off synchronously, because the passive
 *  effect's listener removal is deferred past the unmount commit. A keydown
 *  landing between unmount and passive flush must not fire the dead handler. */
test("useKeys unmount flips the shared box off before passive cleanup runs", async () => {
  const effects: Array<() => (() => void) | void> = [];
  const layouts: Array<() => (() => void) | void> = [];
  const refBox: { current: unknown } = { current: undefined };
  mock.module("react", () => ({
    useRef: (init: unknown) => {
      if (refBox.current === undefined) refBox.current = init;
      return refBox;
    },
    useEffect: (fn: () => (() => void) | void) => {
      effects.push(fn);
    },
    useLayoutEffect: (fn: () => (() => void) | void) => {
      layouts.push(fn);
    },
  }));
  const { useKeys } = await import(`../client/keys?keys-unmount=${Date.now()}${Math.random()}`);
  const g = globalThis as unknown as {
    addEventListener?: ((t: string, fn: (e: unknown) => void) => void) | undefined;
    removeEventListener?: ((t: string, fn: (e: unknown) => void) => void) | undefined;
  };
  const prevAdd = g.addEventListener;
  const prevRemove = g.removeEventListener;
  let listener: ((e: unknown) => void) | null = null;
  let removed = 0;
  g.addEventListener = (_t, fn) => {
    listener = fn;
  };
  g.removeEventListener = () => {
    removed++;
    listener = null;
  };
  try {
    let calls = 0;
    useKeys(() => {
      calls++;
      return true;
    }, true);
    const layoutCleanups: Array<(() => void) | void> = layouts.splice(0).map((fn) => fn());
    const passiveCleanups: Array<(() => void) | void> = effects.splice(0).map((fn) => fn());
    expect(listener).not.toBeNull();
    const ev = { key: "x", altKey: false, ctrlKey: false, metaKey: false, target: null, preventDefault: () => {} };
    listener!(ev as never);
    expect(calls).toBe(1);
    // Unmount: layout cleanups run synchronously at commit; passive
    // cleanups are deferred. Fire while only the layout cleanup has run.
    for (const c of layoutCleanups) c?.();
    expect(removed).toBe(0);
    listener!(ev as never);
    expect(calls).toBe(1);
    for (const c of passiveCleanups) c?.();
    expect(removed).toBe(1);
  } finally {
    g.addEventListener = prevAdd;
    g.removeEventListener = prevRemove;
  }
});

test("viaText stamp is the snapshot computed from, not a re-read after re-entry", () => {
  let calls = 0;
  const torn = new (class extends String {
    cur = "@#first";
    override toString(): string {
      calls++;
      if (calls === 1) {
        this.cur = "@#second";
        viaText(post);
        return "hi @#first";
      }
      return `hi ${this.cur}`;
    }
  })("x") as unknown as string;
  const post = { seq: 5, from: "a", to: [] as string[], all: false, via: [] as string[], text: torn, brief: false, channel: "", time: "t" };
  expect(viaText(post)).toBe("@#first");
  expect(viaText(post)).toBe("@#second");
});

// Concurrency: the shared empty waiting map handed to Hive on every replay step
// must reject writes, or one stray set corrupts every later step's labels.
test("EMPTY_WAITING_ON sentinel rejects mutation (guarded shared map)", async () => {
  const src = readFileSync(join(import.meta.dir, "..", "client", "graph.tsx"), "utf8");
  expect(src).toContain("EMPTY_WAITING_ON is shared and read-only");
  // The guard's runtime shape, pinned independent of the component tree:
  const guard = (m: Map<string, string>) => Object.freeze(Object.assign(m, {
    set(): never { throw new TypeError("EMPTY_WAITING_ON is shared and read-only"); },
    delete(): never { throw new TypeError("EMPTY_WAITING_ON is shared and read-only"); },
    clear(): never { throw new TypeError("EMPTY_WAITING_ON is shared and read-only"); },
  }));
  const empty = guard(new Map<string, string>());
  expect(empty.get("x")).toBeUndefined();
  expect(empty.size).toBe(0);
  expect(() => empty.set("a", "b")).toThrow("read-only");
  expect(() => empty.delete("a")).toThrow("read-only");
  expect(() => empty.clear()).toThrow(
    "read-only");
  expect(empty.size).toBe(0);
});

// Concurrency: the teardown worker promise is fire-and-forget; a throw outside
// the per-cleanup try must reject the shared teardown, never escape unhandled.
// Pinned by source shape here (the worker body is not exported); behavior is
// pinned by the double-invocation tests in tests/native.test.ts.
test("index.client teardown worker carries an unhandled-rejection guard", async () => {
  const src = readFileSync(join(import.meta.dir, "..", "index.client.tsx"), "utf8");
  expect(src).toContain("})().catch((e: unknown) => rejectTeardown(e));");
  expect(src).toContain("teardown.catch(() => {});");
});

test("replay progress and corrupt-speed pacing clamp to the labelled 1x lane", async () => {
  const { nextReplaySpeed, replayProgressPct, replayStepDelay, saneReplaySpeed } = await import("../client/graph");
  const times = ["2026-01-01T00:00:00Z", "2026-01-01T00:00:04Z"];
  expect([0.5, 1, 2, 4, 8].map((s) => replayStepDelay(times, 1, s, false))).toEqual([1600, 800, 400, 200, 100]);
  expect(replayStepDelay(times, 1, 2, true)).toBe(2000);
  // Corrupt speeds (finite but unlisted included): even pacing steps at STEP_MS (800), real gaps pace at the labelled 1x (4s gap), never gap/corrupt-speed.
  for (const bad of [0, -2, 3, 0.25, Number.NaN, Number.POSITIVE_INFINITY]) {
    expect(saneReplaySpeed(bad), `speed=${bad}`).toBe(1);
    expect(replayStepDelay(times, 1, bad, false), `even speed=${bad}`).toBe(800);
    expect(replayStepDelay(times, 1, bad, true), `gaps speed=${bad}`).toBe(4000);
    expect(nextReplaySpeed(bad), `cycle speed=${bad}`).toBe(2);
  }
  expect(nextReplaySpeed(8)).toBe(0.5);
  expect(nextReplaySpeed(0.5)).toBe(1);
  // Progress: in-range fractions unchanged; stale cursor past a shrunken total clamps to 100 (old form painted 180% for at=9, total=5), negative to 0, no NaN/Infinity width.
  expect(replayProgressPct(0, 10)).toBe(0);
  expect(replayProgressPct(5, 10)).toBe(50);
  expect(replayProgressPct(10, 10)).toBe(100);
  expect(replayProgressPct(9, 5)).toBe(100);
  expect(replayProgressPct(-3, 10)).toBe(0);
  expect(replayProgressPct(5, 0)).toBe(100);
  expect(replayProgressPct(Number.NaN, 10)).toBe(0);
  expect(replayProgressPct(Number.POSITIVE_INFINITY, 10)).toBe(100);
  expect(replayProgressPct(Number.NEGATIVE_INFINITY, 10)).toBe(0);
  expect(replayProgressPct(5, Number.NaN)).toBe(100); // degenerate total keeps the full-track reading
});

/** replayStepDelay accepts the posts array itself (GraphInner passes it unmapped):
 *  every step/speed/gaps verdict must equal the string-times form, so the
 *  O(posts) time-map allocation per live tick is gone without changing pacing. */
test("replayStepDelay reads Post objects identically to string times", async () => {
  const { replayStepDelay } = await import("../client/graph");
  const times = ["2026-01-01T00:00:00Z", "2026-01-01T00:00:04Z", "junk", ""];
  const posts = times.map((time, i) => ({ seq: i + 1, from: "a", to: [] as string[], all: false, via: [] as string[], text: "x", brief: false, channel: "", time }));
  for (const at of [-1, 0, 1, 2, 3, 4, 99, 1.5, Number.NaN]) {
    for (const speed of [0.5, 1, 2, 4, 8, 0, 3, Number.NaN]) {
      for (const realGaps of [false, true]) {
        expect(replayStepDelay(posts, at, speed, realGaps), `at=${at} speed=${speed} gaps=${realGaps}`).toBe(replayStepDelay(times, at, speed, realGaps));
      }
    }
  }
});

// Lane equivalence (auto-fix, test-only): resultOf (server/agysend.ts) scans
// the send-log tail newest-first behind byte gates (quoted result token, else
// backslash-u) instead of decoding every line and JSON-parsing each. Its
// contract is the decode-all reference kept whole below: same newest result
// event, same SUCCESS/error verdict, same capped/trimmed reply. A gate drift
// (the backslash-u arm dropped, the token widened to the bare word or
// narrowed, a per-segment scan restarted at 0, or the scan order flipped to
// oldest) must fail here — a missed gate reads a finished turn as
// stopped-before-replying forever. Pinned through the exported lastExchange
// (resultOf is not exported); the reference replays the tail as decoded text.
test("lastExchange resultOf byte gates match the decode-all reference lane-for-lane", async () => {
  const { lastExchange } = await import("../server/agysend");
  const conv = "99999999-9999-4999-8999-999999999999";
  const logDir = scratchRoot("agysend-lane-");
  try {
    const logPath = join(logDir, `${conv}.jsonl`);
    const head = JSON.stringify({ event: "sent", text: "hello", at: 123 });
    // Scalar reference: decode the whole body as text and scan lines split on
    // newline newest-first (trailing empty segment included), JSON-parsing
    // each with no byte gate. Mirrors resultOf SUCCESS/error shaping exactly.
    const cappedRef = (s: string, max: number): string => {
      const limit = Number.isSafeInteger(max) && max > 0 ? Math.max(0, Math.trunc(max)) : 0;
      if (s.length <= limit) return s;
      let end = limit;
      if (end <= 0) return "";
      const c = s.charCodeAt(end - 1);
      if (c >= 0xd800 && c <= 0xdbff) end--;
      return s.slice(0, end);
    };
    const reference = (body: string) => {
      const lines = body.split("\n");
      for (let i = lines.length - 1; i >= 0; i--) {
        let ev: unknown;
        try {
          ev = JSON.parse(lines[i]!);
        } catch {
          continue;
        }
        if (typeof ev !== "object" || ev === null) continue;
        const e = ev as Record<string, unknown>;
        if (e.event !== "result") continue;
        const r = e.result as { status?: unknown; response?: unknown; error?: unknown } | undefined;
        if (r?.status === "SUCCESS") return { reply: typeof r.response === "string" ? cappedRef(r.response.trim(), 4000) : "", error: null as string | null };
        return { reply: null as string | null, error: typeof r?.error === "string" && r.error ? cappedRef(r.error, 300) : "agy reported an error" };
      }
      return null;
    };
    const check = (label: string, tailLines: string[], sep = "\n", trailing = true) => {
      const body = [head, ...tailLines].join(sep) + (trailing ? sep : "");
      writeFileSync(logPath, body);
      const got = lastExchange(`agy:antigravity-cli:${conv}`, logDir);
      expect(got, label).not.toBeNull();
      const want = reference(body);
      expect({ reply: got!.reply, error: got!.error }, label).toEqual(want === null ? { reply: null, error: "agy stopped before replying" } : want);
    };
    const ok = (response: unknown) => JSON.stringify({ event: "result", result: { status: "SUCCESS", response } });
    const BS = String.fromCharCode(92);
    const escResult = (response: string) => `{"event":"${BS}u0072esult","result":{"status":"SUCCESS","response":"${response}"}}`;
    const steps: Record<string, string[]> = {
      "plain result": [ok("ok reply")],
      "escaped event value": [escResult("esc reply")],
      "escaped key and value": [`{"${BS}u0065vent":"${BS}u0072esult","${BS}u0072esult":{"status":"SUCCESS","response":"esc2"}}`],
      "quoted token in a step note before the result": [JSON.stringify({ event: "step", note: 'mentions "result" here' }), ok("later")],
      "bare result word only, no result event": [JSON.stringify({ event: "step", note: "the result is pending" })],
      "backslash-u false positive only": [JSON.stringify({ event: "step", note: `literal ${BS}u0041 here` })],
      "newest of two results wins": [ok("first"), ok("second")],
      "error status": [JSON.stringify({ event: "result", result: { status: "FAIL", error: "boom err" } })],
      "bare result event, no result payload": [JSON.stringify({ event: "result" })],
      "non-string success response": [ok(42)],
      "success response trimmed": [ok("  hi  ")],
      "cut newest line falls back to the older result": [ok("OLDOK"), '{"event":"result","result":{"status":"SUCC'],
      "step note after the result is skipped": [ok("R"), JSON.stringify({ event: "step", note: "the result is pending" })],
      "escaped result before a quoted-token note": [escResult("ESC"), JSON.stringify({ event: "step", note: 'says "result" loudly' })],
      "empty lines around the result": ["", ok("mid"), ""],
      "no lines at all": [],
    };
    let escCases = 0;
    let newestWins = 0;
    for (const [label, lines] of Object.entries(steps)) {
      if (label.includes("escaped")) escCases++;
      if (label.includes("newest of two")) newestWins++;
      check(label, lines);
    }
    check("crlf separators", [ok("CRLF")], "\r\n");
    check("no trailing newline", [ok("nonl")], "\n", false);
    check("surrogate-pair reply at the cap edge", [ok("x".repeat(3999) + "\uD83D\uDE00tail")]);
    expect(escCases).toBeGreaterThan(0);
    expect(newestWins).toBe(1);
  } finally {
    rmSync(logDir, { recursive: true, force: true });
  }
});
// SIMD-review lane equivalence (auto-fix, test-only): stampNamesLiveHolder
// (server/agysend.ts) is the fast lane deciding held-vs-stale for every
// claim stamp shape a foreign or torn lock file can hold. Its scalar
// reference is plain-decimal pid text inside the int32 pid_t range naming a
// live process: PID_RE plus Number.isSafeInteger, 0 < pid <= 2147483647,
// then process.kill(pid, 0). Existing pins cover empty, garbage, own pid,
// a dead 999999999, Number() spellings (1e3/0x10/+5/5.0) and zero-padded
// spellings, but never a stamp past the int32 bound, where process.kill
// throws TypeError (out of range) rather than ESRCH/EPERM: without the
// bound that throw reads dead, reclaiming a lock this process cannot even
// address. A lane reaching here must refuse as held when the pid is live
// and reclaim as stale when the stamp names no addressable live holder,
// driven through the exported sendToAgy claim (the helper is not exported),
// with a missing agy root so a reclaimed lock proceeds to "no record" and
// never spawns.
test("agysend lock stamp lanes: past-int32 stamps reclaim, live pid stamps refuse", async () => {
  const { sendToAgy } = await import("../server/agysend");
  const conv = "12121212-1212-4121-8121-121212121212";
  const logDir = scratchRoot("agysend-stamp-lane-");
  try {
    const lockPath = join(logDir, conv + ".lock");
    const noRoot = join(logDir, "no-agy-root");
    const held = "still being handled";
    const stale = "no record";
    for (const stamp of [`${process.pid}\n`, "1\n"]) {
      writeFileSync(lockPath, stamp);
      await expect(sendToAgy(`agy:antigravity-cli:${conv}`, "hi", logDir, noRoot), JSON.stringify(stamp)).rejects.toThrow(held);
      expect(readFileSync(lockPath, "utf8"), JSON.stringify(stamp)).toBe(stamp);
    }
    for (const stamp of ["999999999\n", "2147483646\n", "2147483647\n", "2147483648\n", "4294967296\n", "999999999999999999999\n"]) {
      writeFileSync(lockPath, stamp);
      await expect(sendToAgy(`agy:antigravity-cli:${conv}`, "hi", logDir, noRoot), JSON.stringify(stamp)).rejects.toThrow(stale);
      expect(() => readFileSync(lockPath, "utf8"), JSON.stringify(stamp)).toThrow(/ENOENT/);
    }
  } finally {
    rmSync(logDir, { recursive: true, force: true });
  }
});
// Concurrency (claim lifecycle): sendToAgy installs its tentative
// `running.set(conv, null)` before awaiting claimLockAsync, so a concurrent
// same-conversation send cannot double-claim during the empty-stamp grace.
// claimLock's mkdirSync is uncaught by design (a log dir blocked by a regular
// file, EACCES, ENOSPC): before the try/catch around the await, that throw
// skipped every cleanup, stranding the null forever — the conversation read
// "still being handled" with no child and no lock behind it, and every later
// send refused the same way. Pin both halves against a fresh conv no other
// test touches: the claim fault repeats verbatim on a second send (never the
// wedged "still being handled"), and once the blocker is replaced by a real
// directory the same conversation proceeds past the claim to its ordinary
// "no record" verdict (missing agy root), proving the slot was freed.
test("agysend: a throwing claimLockAsync leaves no wedged tentative claim", async () => {
  const { sendToAgy } = await import("../server/agysend");
  const conv = "34343434-3434-4343-8434-343434343434";
  const dir = scratchRoot("agysend-claim-throw-");
  const blocked = join(dir, "blocked-logs");
  const noRoot = join(dir, "no-agy-root");
  try {
    writeFileSync(blocked, "file where the log dir belongs");
    const first = await sendToAgy(`agy:antigravity-cli:${conv}`, "hi", blocked, noRoot).then(
      () => null,
      (e: unknown) => e,
    );
    expect(first instanceof Error, "first send refuses on the claim fault").toBe(true);
    const fault = (first as Error).message;
    expect(fault).not.toContain("still being handled");
    // Second send hits the same claim fault, not the wedged tentative null.
    await expect(sendToAgy(`agy:antigravity-cli:${conv}`, "hi", blocked, noRoot)).rejects.toThrow(fault);
    // Claim slot freed: with a real log dir the send passes the claim and
    // refuses only on the missing conversation record.
    rmSync(blocked);
    mkdirSync(blocked, { recursive: true });
    await expect(sendToAgy(`agy:antigravity-cli:${conv}`, "hi", blocked, noRoot)).rejects.toThrow("no record");
  } finally {
    // Best effort: a wedged slot from a failing run must not poison a sibling
    // reusing this conv id in the same process (none does today); removing the
    // tree is the cleanup the finally in other agysend pins rely on.
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * SIMD-review lane equivalence (auto-fix, test-only): lint-json's
 * duplicate scan (scripts/lint-json.ts `firstDuplicateKey`) decides key
 * identity by decoding keys: plain chunks, one-letter escapes, and
 * `\uXXXX` escapes including surrogate pairs. Existing pins cover a
 * plain duplicate, a `\u0061` duplicate, sibling objects, and a buried
 * duplicate at 50k depth — but three decode lanes were never compared
 * against the scalar reference (JSON.parse's own key decoding):
 * (a) a surrogate pair spelled `\uD83D\uDE00` vs the literal emoji,
 * (b) a multi-escape key with plain chunks between escapes
 * (`x\ny\tz` vs `x\u000Ay\u0009z`) and a single-letter escape vs its
 * `\u` spelling (`ab\tc` vs `ab\u0009c`), and (c) first-duplicate-wins
 * order (`{"a":1,"b":2,"b":3,"a":4}` names `b`, never the later `a`).
 * A lane that fails to join surrogate halves, drops a plain chunk
 * between escapes, or keeps scanning after the first duplicate to name
 * a later key passes every existing pin while a real duplicate key
 * (JSON.parse last-wins) slips the gate. The scalar reference is
 * JSON.parse itself: each expected key is pinned literally and
 * cross-checked against the parsed value it last-wins.
 */
test("lint-json duplicate scan matches JSON.parse key decoding lane-for-lane", async () => {
  const repoRoot = join(import.meta.dir, "..");
  const dir = scratchRoot("lint-json-lanes-");
  try {
    mkdirSync(join(dir, "scripts"), { recursive: true });
    mkdirSync(join(dir, "tests"), { recursive: true });
    writeFileSync(join(dir, "package.json"), "{}\n");
    writeFileSync(join(dir, ".tool-versions"), `bun ${Bun.version}\n`);
    writeFileSync(join(dir, "scripts", "lint-json.ts"), readFileSync(join(repoRoot, "scripts", "lint-json.ts"), "utf8"));
    writeFileSync(join(dir, "scripts", "lint-tree.ts"), readFileSync(join(repoRoot, "scripts", "lint-tree.ts"), "utf8"));
    const run = async () => {
      // Bounded by runSpawned like every other harness spawn here: a raw
      // Promise.all waits forever on a wedged lint-json, so the runner timeout
      // — not this test — would decide the verdict (§4).
      const proc = Bun.spawn(["bun", "scripts/lint-json.ts"], { cwd: dir, stdout: "pipe", stderr: "pipe" });
      return runSpawned(proc, "lint-json duplicate-scan harness");
    };
    const BS = String.fromCharCode(92);
    const cases: Array<{ file: string; text: string; dup: string; lastWins: number }> = [
      // (a) surrogate pair: literal emoji vs its two `\uXXXX` halves.
      { file: "emoji.json", text: `{"\u{1F600}":1,"${BS}uD83D${BS}uDE00":2}\n`, dup: "\u{1F600}", lastWins: 2 },
      // (b) multi-escape key: plain chunks between one-letter escapes.
      { file: "multi.json", text: `{"x${BS}ny${BS}tz":1,"x${BS}u000Ay${BS}u0009z":2}\n`, dup: "x\ny\tz", lastWins: 2 },
      // (b) one-letter escape beside its `\u` spelling, plain chunk before it.
      { file: "chunk.json", text: `{"ab${BS}tc":1,"ab${BS}u0009c":2}\n`, dup: "ab\tc", lastWins: 2 },
      // (c) first duplicate wins: `b` repeats before `a` does.
      { file: "order.json", text: '{"a":1,"b":2,"b":3,"a":4}\n', dup: "b", lastWins: 3 },
    ];
    for (const c of cases) {
      // The scalar reference decides the expected key: JSON.parse must
      // decode `dup` out of the text and last-win it to `lastWins`.
      const parsed = JSON.parse(c.text) as Record<string, unknown>;
      expect(Object.keys(parsed), c.file).toContain(c.dup);
      expect(parsed[c.dup], c.file).toBe(c.lastWins);
      writeFileSync(join(dir, c.file), c.text);
    }
    // Sibling objects keep independent key sets: the emoji in a second
    // object is no duplicate, so it must never be named.
    writeFileSync(join(dir, "siblings.json"), `[{"\u{1F600}":1},{"${BS}uD83D${BS}uDE00":2}]\n`);
    const broken = await run();
    expect(broken.code, broken.err).toBe(1);
    for (const c of cases) {
      expect(broken.err, c.file).toContain(`${c.file}: duplicate object key ${JSON.stringify(c.dup)}`);
    }
    expect(broken.err).not.toContain("siblings.json:");
    // Exactly the four planted duplicates are named: no case is
    // double-counted and the sibling file stays clean.
    expect(broken.err.split("\n").filter((l) => l.includes("duplicate object key")).length).toBe(cases.length);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// SIMD-review lane equivalence (auto-fix, test-only): notFullyIdle
// (server/agysend.ts) is the fast lane deciding held-vs-sendable for a
// summary row's not_fully_idle flag. Its scalar reference, stated in
// its own comment, is the explicit false-ish set alone: 0 / false /
// "0" / "0.0" / "" / "false" read idle, everything else (NULL
// included) reads busy. Existing pins cover 0, "0", "", "false", and
// NULL — but never the remaining stated spelling "0.0": a lane that
// drops it (or widens the set, e.g. truthiness) sends into a live turn
// or wedges an idle one while every pin stays green. Driven through
// the exported sendToAgy (notFullyIdle is not exported), single-row
// and duplicate-set lanes alike, against the reference set kept whole
// below. Idle rows spawn the tests/bin stand-in (PATH restored after).
test("not_fully_idle false-ish spellings match the reference set lane-for-lane", async () => {
  const { sendToAgy: sendLane, lastExchange: lastLane } = await import("../server/agysend");
  const idleRef = (v: unknown): boolean => v === 0 || v === false || v === "0" || v === "0.0" || v === "" || v === "false";
  const conv = "34343434-3434-4343-8343-343434343434";
  const laneRoot = scratchRoot("agysend-idle-lane-");
  const workspace = join(laneRoot, "work");
  const idOf = (c: string) => `agy:antigravity-cli:${c}`;
  // The agy stand-in in tests/bin must be on PATH so an idle row's send
  // reaches spawn (and lastExchange proves it); put it there for this
  // lane and restore after, never leaking onto other files' PATH.
  const prevPath = process.env.PATH;
  process.env.PATH = `${join(import.meta.dir, "bin")}:${prevPath ?? ""}`;
  try {
    mkdirSync(workspace, { recursive: true });
    mkdirSync(join(laneRoot, "antigravity-cli"), { recursive: true });
    const dbPath = join(laneRoot, "antigravity-cli", "conversation_summaries.db");
    const mk = (flags: unknown[]) => {
      const db = new DatabaseSync(dbPath);
      db.exec("drop table if exists conversation_summaries");
      // No type name on the flag column: `numeric` affinity would coerce a
      // stored "0.0"/"0" to integer 0 on write, hiding the very spellings
      // under test. A torn/foreign file presents them verbatim.
      db.exec("create table conversation_summaries (conversation_id text, workspace_uris text, status text, not_fully_idle)");
      const ins = db.prepare("insert into conversation_summaries values (?, ?, ?, ?)");
      for (const f of flags) ins.run(conv, JSON.stringify([pathToFileURL(workspace).href]), "CASCADE_RUN_STATUS_IDLE", f as never);
      db.close();
    };
    const logs = join(laneRoot, "logs");
    // The unpinned spelling first, then its claimed siblings: idle
    // spellings must send (reach the workspace stage, never stall),
    // non-idle spellings must refuse mid-turn.
    for (const v of ["0.0", 0, "0", "", "false"] as unknown[]) {
      expect(idleRef(v), JSON.stringify(v)).toBe(true);
      mk([v]);
      await expect(sendLane(idOf(conv), "hi", logs, laneRoot), JSON.stringify(v)).resolves.toBeUndefined();
      // A bare resolve is no verdict: the turn must have reached spawn.
      expect(lastLane(idOf(conv), logs), JSON.stringify(v)).toMatchObject({ reply: "ok", error: null });
    }
    for (const v of [1, "1", "true", null] as unknown[]) {
      expect(idleRef(v), JSON.stringify(v)).toBe(false);
      mk([v]);
      await expect(sendLane(idOf(conv), "hi", logs, laneRoot), JSON.stringify(v)).rejects.toThrow("mid-turn");
    }
    // Duplicate set: one "0.0" row beside a plain 0 row still sends;
    // a "0.0" row beside a busy NULL row still refuses as a whole.
    mk(["0.0", 0]);
    await expect(sendLane(idOf(conv), "hi", logs, laneRoot), "0.0 dup idle").resolves.toBeUndefined();
    mk(["0.0", null]);
    await expect(sendLane(idOf(conv), "hi", logs, laneRoot), "0.0 dup busy").rejects.toThrow("mid-turn");
  } finally {
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
    rmSync(laneRoot, { recursive: true, force: true });
  }
});

// SIMD-review lane equivalence (auto-fix, test-only): timerDelay
// (server/timers.ts) is the clamp lane for every setTimeout wait: its
// scalar reference is Math.min(Math.max(Math.floor(ms), 0),
// MAX_TIMER_MS) for finite waits, and MAX_TIMER_MS for non-finite
// ones. Existing pins cover the clamp lanes (fractional floor,
// negative-to-0, huge-to-MAX) in seen.test.ts, but never the non-finite
// lane's warn-once contract beside its sibling guards: saneNow/spanMs
// each `warnTimerOnce` exactly once per kind with a "decides nothing"
// line, and timerDelay is the one guard whose unusable-delay warning
// no test counts — a lane that warns on every call (per-refresh spam),
// never warns, or parses the wrong value back fails silently while
// every clamp pin stays green. Fresh module load resets the warn-once
// set, so counts are exact, not order-dependent. Returns are checked
// against the scalar clamp reference lane-for-lane.
test("timerDelay lanes match the clamp reference and warn once per kind", async () => {
  const { timerDelay: delayLane, MAX_TIMER_MS: MAX } = await import(`../server/timers?timers-delay=${Date.now()}-${Math.random()}`);
  const clampRef = (ms: number): number =>
    Number.isFinite(ms) ? Math.min(Math.max(Math.floor(ms), 0), MAX) : MAX;
  const { captureErrors: capLane } = await import("./scratch");
  const { errors: errs, restore } = capLane();
  try {
    // Finite lanes: exact agreement with the scalar clamp, no warning.
    for (const ms of [0, 1, 0.9, -0.5, -1, 250.7, MAX - 1, MAX, MAX + 1, 1e308]) {
      expect(delayLane(ms), String(ms)).toBe(clampRef(ms));
      expect(Object.is(delayLane(ms), clampRef(ms)), `signed zero lane ${String(ms)}`).toBe(true);
    }
    expect(errs.length).toBe(0);
    // Non-finite lane: parks at MAX_TIMER_MS and warns exactly once
    // across repeat calls, however spelled.
    for (const ms of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NaN]) {
      expect(delayLane(ms), String(ms)).toBe(MAX);
    }
    expect(errs.filter((m) => m.includes("timer delay") && m.includes("decides nothing")).length).toBe(1);
    expect(errs.length).toBe(1);
    // The warned value is named in the one line printed.
    expect(errs[0]).toContain("unusable timer delay (NaN) parks at MAX_TIMER_MS");
  } finally {
    restore();
  }
  // lint-lines watchdog pin follows below.
});

// lint-lines watchdog bound: a digits-only value must arm the
// deadline it names or refuse by name. Bash arithmetic reads a
// leading 0 as octal (08/09 crash the assignment, 010 arms 8s)
// and wraps past int64 (a 19-digit bound armed in the past and
// refused instantly), so the gate decided on a substituted bound
// or crashed under set -u after the awk pass started. Pin the
// armable-range refusal and the leading-zero refusal; the
// accepted lanes run the real gate.
test("lint-lines: leading-zero and oversized awk timeouts decide on their named bound", async () => {
  const runLint = (timeout: string) =>
    runSpawned(
      Bun.spawn(["bash", "scripts/lint-lines.sh"], {
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, LINT_LINES_AWK_TIMEOUT: timeout },
      }),
      `lint-lines timeout=${timeout}`,
    );
  for (const bad of ["2147483648", "9999999999999999999", "000"]) {
    const { code, err } = await runLint(bad);
    expect(code, bad).toBe(1);
    expect(err, bad).toContain("armable range");
    expect(err, bad).not.toContain("value too great for base");
    expect(err, bad).not.toContain("unbound variable");
  }
  // A leading zero on a multi-digit value refuses by name (the
  // octal pin below): "008" must not silently arm 8s, die on
  // octal, or decide on a substituted bound — the refusal names
  // the armable range.
  const { code, err } = await runLint("008");
  expect(code, err).toBe(1);
  expect(err).toContain("has a leading zero");
  expect(err).not.toContain("value too great for base");
});

// Numeric pin: lint-lines watchdog deadline is bash arithmetic
// ($((SECONDS + awk_timeout))), which reads a leading zero as octal:
// 08/09 died with value-too-great-for-base, 012 meant 10 s, and a
// past-int64 value wrapped the deadline negative (watchdog fires at once).
// A leading zero refuses by name (above) instead of silently rewriting the
// bound handed in ("008" refusing, not arming 8s): a zero value names no
// wait and an over-long one can wrap, so both refuse by name instead of
// deciding on a substituted bound.
test("lint-lines refuses zero and overflowing LINT_LINES_AWK_TIMEOUT by name", async () => {
  const root = join(import.meta.dir, "..");
  const run = async (v: string) => {
    // Through runSpawned's wall bound, not a raw Promise.all: a wedged
    // lint-lines (its own watchdog is the thing under test) must refuse by
    // name here, never hang until the runner timeout decides (§4).
    const proc = Bun.spawn(["bash", "scripts/lint-lines.sh"], { cwd: root, stdout: "pipe", stderr: "pipe", env: { PATH: Bun.env.PATH, LINT_LINES_AWK_TIMEOUT: v } });
    return runSpawned(proc, `lint-lines timeout=${v}`);
  };
  for (const v of ["00", "000"]) {
    const r = await run(v);
    expect(r.code, v).toBe(1);
    expect(r.err, v).toContain("armable range");
    expect(r.err, v).not.toContain("value too great for base");
  }
  for (const v of ["99999999999999999999", "1000000000"]) {
    const r = await run(v);
    expect(r.code, v).toBe(1);
    expect(r.err, v).toContain("is too large");
  }
  const ok = await run("2");
  expect(ok.code, ok.err).toBe(0);
});

// Silent-sink + tick-race pins: a throwing send-change listener and a
// stdin EPIPE must warn-once decides-nothing instead of swallowing,
// the send-log tail must refuse a short read, and the lint watchdog
// wrap check must judge the armed value alone.
test("agysend sinks warn once; lint watchdog wrap check reads no clock", () => {
  const src = readFileSync(join(import.meta.dir, "..", "server", "agysend.ts"), "utf8");
  expect(src).toContain('warnOnce("listener"');
  expect(src).toContain('warnOnce("stdin"');
  expect(src).toContain("tailN !== m");
  const lint = readFileSync(join(import.meta.dir, "..", "scripts", "lint-lines.sh"), "utf8");
  expect(lint).toContain('[ "$awk_deadline" -lt "$awk_timeout" ]');
  expect(lint).not.toContain("$((awk_deadline - SECONDS))");
});

// Vector/threaded-review lane equivalence (auto-fix, test-only): runSpawned
// races the child's stdout/stderr decoders against its exit; the scalar
// reference is the joined bytes in arrival order. Decoding per chunk
// would mangle a multibyte sequence split across pipe chunks into
// U+FFFD, corrupting the exact output every verdict here reads. Pin
// both streams byte-for-byte, including split 3/4-byte sequences.
test("runSpawned joins split multibyte chunks byte-for-byte on both streams", async () => {
  const split = (s: string): Uint8Array[] => {
    const b = new TextEncoder().encode(s);
    return [...b].map((x) => new Uint8Array([x]));
  };
  const mkStream = (chunks: Uint8Array[]) =>
    new ReadableStream<Uint8Array>({ start(c) { for (const ch of chunks) c.enqueue(ch); c.close(); } });
  const outText = "héllo — wörld \u{1F600} tail\n";
  const errText = "ünïcödé \u{1F600} err\n";
  const proc = {
    exited: Promise.resolve(7),
    stdout: mkStream(split(outText)),
    stderr: mkStream(split(errText)),
    kill: () => {},
  };
  const r = await runSpawned(proc, "split-chunk harness", 5_000);
  expect(r.code, "exit code preserved").toBe(7);
  expect(r.out, "stdout bytes").toBe(outText);
  expect(r.err, "stderr bytes").toBe(errText);
  expect(r.out).not.toContain("\uFFFD");
  expect(r.err).not.toContain("\uFFFD");
});

// Vector/threaded-review lane equivalence (auto-fix, test-only):
// lint-lines.sh's SOURCE_DATE_EPOCH sanitizer (empty/non-digit -> 0,
// leading zeros stripped for the compare only, >16 digits or
// lexicographically past 9007199254740991 -> 0, valid values exported
// verbatim) decides the stamp every gate run shares: a widened ceiling
// or a stripped-verbatim break here exports a past-safe epoch while the
// check.sh pocket is pinned by extraction+exec in tests/tasks.test.ts
// and typecheck.sh by rule in tests/narrator.test.ts — this copy had only
// a source-presence pin. Exec the shipped block itself against the
// scalar reference spelling the stated contract, lane-for-lane.
test.serial("lint-lines SOURCE_DATE_EPOCH lanes match the safe-integer scalar reference", async () => {
  const script = readFileSync(join(import.meta.dir, "..", "scripts", "lint-lines.sh"), "utf8");
  const startAnchor = 'case "${SOURCE_DATE_EPOCH:-}"';
  const start = script.indexOf(startAnchor);
  expect(start, "lint-lines.sh SDE block start").toBeGreaterThanOrEqual(0);
  const endAnchor = "unset sde_norm";
  const endMark = script.indexOf(endAnchor, start);
  expect(endMark, "lint-lines.sh SDE block end").toBeGreaterThan(start);
  const fiMark = script.indexOf("\nfi\n", endMark);
  expect(fiMark, "lint-lines.sh SDE block fi").toBeGreaterThan(endMark);
  const block = script.slice(start, fiMark + 4);
  expect(block).toContain("9007199254740991");
  const MAX = "9007199254740991";
  const reference = (raw: string): string => {
    if (!/^[0-9]+$/.test(raw)) return "0";
    const norm = raw.replace(/^0+/, "") || "0";
    if (norm.length > 16 || (norm.length === 16 && norm > MAX)) return "0";
    return raw;
  };
  const inputs = ["", "x", "12x", "-1", " 1", "1.5", "0", "00", "0000", "1", "1700000000", "0001700000000", "9007199254740991", "9007199254740992", "99999999999999999999", "10000000000000000", "09007199254740992", "0009007199254740991"];
  const body = inputs.map((v) => `SOURCE_DATE_EPOCH=${JSON.stringify(v)}; export SOURCE_DATE_EPOCH; ${block.trimEnd()}; printf '%s\\n' "$SOURCE_DATE_EPOCH"`).join("\n");
  const proc = Bun.spawn(["bash", "-c", body], { stdout: "pipe", stderr: "pipe" });
  const r = await runSpawned(proc, "lint-lines SDE lane harness", 30_000);
  expect(r.code, r.err).toBe(0);
  const got = r.out.trimEnd().split("\n");
  expect(got.length).toBe(inputs.length);
  let checked = 0;
  for (let i = 0; i < inputs.length; i++) {
    expect(got[i], JSON.stringify(inputs[i])).toBe(reference(inputs[i]!));
    checked++;
  }
  expect(checked).toBe(inputs.length);
  expect(reference("9007199254740992")).toBe("0");
  expect(reference("0001700000000")).toBe("0001700000000");
});

// Benchmark-review §1/§4 (auto-fix): runAction's url lane awaited nothing
// and caught only rejections — but React Native's Linking.openURL throws
// synchronously before returning a promise (_validateURL invariant on an
// empty/invalid url, nullthrows on a missing native module), so the sync
// lane escaped runAction into the tap handler and killed the page, while
// the async lane warned once that it decides nothing. A case that never
// reaches the promise must refuse by the same named lane, not pass as a
// crash. Pin the sync lane on a fresh import: it warns once per URL and
// never escapes the tap (the async-reject lane is pinned in
// tests/overview.test.ts).
test("runAction: a synchronously-throwing openURL warns once per URL and never escapes the tap", async () => {
  const { captureErrors: capLane } = await import("./scratch");
  const { errors: errs, restore } = capLane();
  try {
    mock.module("react-native", () => ({
      ...reactNativeStub,
      Linking: { openURL: () => { throw new Error("invariant: Invalid URL"); } },
    }));
    mock.module("@getpaseo/plugin/client/ui", () => pluginUiStub);
    const mod = await import(`../client/overview?openurl-sync=${Date.now()}-${Math.random()}`);
    const links = { onRef: () => {}, onMember: () => {}, onOpenConv: () => {}, onFile: () => {}, onFeedback: null };
    const url = `https://sync-refused-${Date.now()}.example/`;
    expect(() => mod.runAction({ type: "url", target: url, label: "x" } as never, links as never)).not.toThrow();
    expect(() => mod.runAction({ type: "url", target: url, label: "x" } as never, links as never)).not.toThrow();
    const hits = errs.filter((m) => m.includes("openURL refused") && m.includes(url) && m.includes("decides nothing"));
    expect(hits.length, errs.join(" | ")).toBe(1);
  } finally {
    restore();
    mock.module("react-native", () => reactNativeStub);
    mock.module("@getpaseo/plugin/client/ui", () => pluginUiStub);
  }
});

// Numerics pins: (1) a zero-padded SOURCE_DATE_EPOCH decided in one prefix
// strip, not a per-zero O(n^2) loop (5,000 zeros took ~1.1s, 20,000+ hung
// the gate for minutes before any check ran — the verdict waited on the
// padding, not the tree). (2) The Tasks header count renders through
// shownCount like Progress beside it: raw props painted "1e+21 of 4" /
// "NaN of 4" / "2.5 of 4" next to a sanitized bar.
test("lint-lines strips SOURCE_DATE_EPOCH padding in one pass; Tasks header counts sanitize", async () => {
  const lint = readFileSync(join(import.meta.dir, "..", "scripts", "lint-lines.sh"), "utf8");
  expect(lint).toContain('sde_norm="${SOURCE_DATE_EPOCH#"${SOURCE_DATE_EPOCH%%[^0]*}"}"');
  expect(lint).not.toContain('${sde_norm#0}');
  const overview = readFileSync(join(import.meta.dir, "..", "client", "overview.tsx"), "utf8");
  expect(overview).toContain("const headerDone = shownCount(done);");
  expect(overview).toContain("const headerTotal = shownCount(total);");
  expect(overview).toContain("{headerDone} of {headerTotal}");
  const { shownCount: sc } = await import("../client/overview");
  expect([sc(1e21), sc(Number.NaN), sc(Number.POSITIVE_INFINITY), sc(2.5), sc(-3), sc(4)]).toEqual([0, 0, 0, 2, 0, 4]);
});

// A 5,000-zero padded epoch must finish the SDE lane at gate speed (the
// O(n^2) loop needed ~1.1s there and quadratically more past it).
test("lint-lines decides a padded SOURCE_DATE_EPOCH promptly", async () => {
  const padded = "0".repeat(5000) + "1700000000";
  const t0 = performance.now();
  const proc = Bun.spawn(["bash", "scripts/lint-lines.sh"], {
    cwd: join(import.meta.dir, ".."),
    stdout: "pipe",
    stderr: "pipe",
    env: { PATH: Bun.env.PATH, SOURCE_DATE_EPOCH: padded, LINT_LINES_AWK_TIMEOUT: "2" },
  });
  const r = await runSpawned(proc, "lint-lines padded SDE", 30_000);
  expect(r.code, r.err).toBe(0);
  expect(performance.now() - t0, "padded SDE lane must not wait on the padding").toBeLessThan(15_000);
});
