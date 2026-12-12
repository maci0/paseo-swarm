import { expect, mock, test } from "bun:test";
import { createRequire } from "node:module";
import { lcg, pluginClientStub, pluginUiStub, reactNativeStub, waitFor } from "./scratch";
import { parseAgySwarm } from "../server/agy";
import type { ControlLine, Post } from "../shared/swarm";

// client/overview.tsx (donePosts/latestFrom/leadAndCrew/shownThreads below) imports react-native;
// stub it here so this file passes standalone, not only after render.test.ts leaks its mock.
mock.module("react-native", () => reactNativeStub)
mock.module("@getpaseo/plugin/client", () => pluginClientStub)
mock.module("@getpaseo/plugin/client/ui", () => pluginUiStub)
import { feedbackDraft, feedbackTarget, framePayload, narratorDocument, navigateAction } from "../shared/narrator";
import { calls } from "../shared/replay";
import { byUrgency } from "../shared/swarm";
// client/board and client/screens import react-native eagerly; bun:test mock.module only
// intercepts a dynamic import after registration (a static import at module top loads the
// real react-native Flow entry and dies standalone). Load both dynamically in their tests.

// client/board and client/screens pull react-native/@getpaseo through their
// static imports, which hoist above the mock.module calls: a static import
// loads the real react-native (Flow syntax Bun cannot parse) and kills this
// file standalone, and in the gate the missing suite looked like junk output
// while every other file passed. Import them after the mocks, as render.test.ts
// and art.test.ts do for their client modules.
const { boardFilterLists, boardShownRows, newDividerOf } = await import("../client/board");

const ROSTER = JSON.stringify({
  members: { coordinator: { role: "coordinator" }, writer: { role: "worker" }, narrator: { role: "narrator" } },
});
const BOARD = [1, 2, 3].map((seq) => JSON.stringify({ seq, agent: "writer", text: `post ${seq}` })).join("\n");
const VIEW = JSON.stringify({
  as_of_seq: 3,
  headline: "on track",
  running_summary: "writing",
  attention: [{ id: "a1", kind: "review", severity: "med", title: "Review README", refs: [{ seq: 2 }], actions: [{ type: "board_post", target: 2 }] }],
  workstreams: [{ id: "w1", title: "README", owners: ["writer"], state: "active", note: "2/3", refs: [{ seq: 3 }] }],
  milestones: [{ id: "m1", text: "draft", refs: [{ seq: 1 }] }],
  feedback_ack: { text: "moved risks up" },
});
const swarm = () =>
  parseAgySwarm("x", ROSTER, BOARD, undefined, () => ({ path: "mem:narrator-test", text: VIEW, html: "<p>hi</p>", fileOk: () => false }))!;

test("the page gets the checked view in view.json's own field names", () => {
  const p = framePayload(swarm());
  expect(p?.view.as_of_seq).toBe(3);
  expect(p?.view.attention[0]).toMatchObject({ id: "a1", kind: "review", title: "Review README", actions: [{ type: "board_post", target: 2 }] });
  expect(p?.view.workstreams[0]).toMatchObject({ id: "w1", owners: ["writer"], state: "active", note: "2/3" });
  expect(p?.view.feedback_ack).toEqual({ through_seq: 0, text: "moved risks up" });
  expect(p?.meta).toEqual({
    head: 3,
    narrator: "narrator",
    members: [
      { name: "coordinator", role: "coordinator", status: "working" },
      { name: "writer", role: "worker", status: "working" },
    ],
  });
});

test("a subscriber re-entering with two nested updates drops no generation", async () => {
  // The shim queues nested DATA_UPDATEs during a dispatch; a single-slot pending
  // would silently drop the first of two nested updates.
  const { runInNewContext } = await import("node:vm");
  const p = framePayload(swarm())!;
  const doc = narratorDocument("<p>hi</p>", p, {});
  const shim = doc.match(/<script>([\s\S]*?)<\/script>/)?.[1];
  if (!shim) throw new Error("narrator document has no script block");
  const handlers: Record<string, ((e: { data: unknown }) => void) | undefined> = {};
  const sandbox: Record<string, unknown> = {
    document: {
      getElementById: () => ({ textContent: JSON.stringify({ view: { g: 0 }, meta: {} }) }),
      documentElement: { style: { setProperty: () => {} } },
    },
    window: {
      parent: { postMessage: () => {} },
      addEventListener: (type: string, fn: (e: { data: unknown }) => void) => {
        handlers[type] = fn;
      },
    },
  };
  runInNewContext(shim, sandbox);
  const w = sandbox.window as unknown as { narrator: { onData: (fn: (d: { g: number }) => void) => void } };
  const seen: number[] = [];
  let nested = false;
  w.narrator?.onData((d) => {
    seen.push(d.g);
    if (d.g === 1 && !nested) {
      nested = true;
      handlers.message!({ data: { type: "DATA_UPDATE", view: { g: 2 }, meta: {} } });
      handlers.message!({ data: { type: "DATA_UPDATE", view: { g: 3 }, meta: {} } });
    }
  });
  handlers.message!({ data: { type: "DATA_UPDATE", view: { g: 1 }, meta: {} } });
  expect(seen).toEqual([0, 1, 2, 3]);
});

test("NAVIGATE from the page opens only what the swarm has", () => {
  const s = swarm();
  expect(navigateAction({ type: "board_post", target: 2 }, s)).toEqual({ type: "board_post", target: 2, label: "#2" });
  expect(navigateAction({ type: "board_post", target: "3" }, s)?.type).toBe("board_post");
  expect(navigateAction({ type: "board_post", target: 9 }, s)).toBeNull();
  expect(navigateAction({ type: "open_conv", target: "writer" }, s)?.type).toBe("open_conv");
  expect(navigateAction({ type: "open_conv", target: "stranger" }, s)).toBeNull();
  expect(navigateAction({ type: "url", target: "https://example.com/x" }, s)?.type).toBe("url");
  expect(navigateAction({ type: "url", target: "javascript:alert(1)" }, s)).toBeNull();
  expect(navigateAction({ type: "url", target: "http://example.com" }, s)).toBeNull();
  expect(navigateAction({ type: "file", target: "/etc/passwd" }, s)).toBeNull();
  expect(navigateAction("board_post", s)).toBeNull();
});

test("the frame document keeps page data inside its script block and drops unsafe theme values", () => {
  const p = framePayload(swarm());
  if (!p) throw new Error("no payload");
  const hostile = { ...p, view: { ...p.view, headline: "</script><script>alert(1)</script>" } };
  const doc = narratorDocument("<p>page</p>", hostile, { "--foreground": "#fff", "--card": "red;}body{display:none", "--x": "url(https://e.com)" });
  expect(doc.match(/<\/script>/g)?.length).toBe(2);
  expect(doc).toContain("--foreground:#fff");
  expect(doc).not.toContain("display:none");
  expect(doc).not.toContain("url(");
  expect(doc.endsWith("\n<p>page</p>")).toBe(true);
  // Tighten the token lane: name length and value length are both bounded
  // (-- + 40 chars, 200 value chars inclusive). A length slip either way —
  // admitting a 43-char name or a 201-char value, or refusing the exact-fit
  // boundary — changes the emitted CSS and must fail here. Non-string and
  // breakout-char values are refused wholesale, not sanitised through.
  const longName = "--" + "a".repeat(40);
  const tooLongName = "--" + "a".repeat(41);
  const bounded = narratorDocument("<p>x</p>", p, {
    [longName]: "okboundary",
    [tooLongName]: "toolongnamevalue",
    "--exactly200": "v".repeat(200),
    "--over200": "w".repeat(201),
    "--numeric": 42 as never,
    "--semicolon": "a;b",
    "--brace": "a{b",
    "--angle": "a<b",
    "--backsl": "a\\b",
    "--emptyval": "",
  });
  expect(bounded).toContain(`${longName}:okboundary`);
  expect(bounded).not.toContain("toolongnamevalue");
  expect(bounded).toContain(`--exactly200:${"v".repeat(200)}`);
  expect(bounded).not.toContain("w".repeat(201));
  expect(bounded).not.toContain("--numeric");
  expect(bounded).not.toContain("a;b");
  expect(bounded).not.toContain("a{b");
  expect(bounded).not.toContain("a<b");
  expect(bounded).not.toContain("a\\b");
  expect(bounded).toContain("--emptyval:}");
  // Payload lane: a literal "</script>" in data must be escaped, and the
  // JS line separators U+2028/U+2029 must not survive raw in the JSON block
  // (a raw U+2028 inside a script string is a syntax hazard for older parsers
  // and a terminator in some embeddings). Dropping the escape passes the
  // count above only when the hostile string is the view headline; this pins
  // the escape itself on a direct payload.
  const scriptDoc = narratorDocument("<p>x</p>", { ...p, view: { ...p.view, headline: "</script><b>\u2028\u2029" } }, {});
  expect(scriptDoc).not.toContain("</script><b>");
  expect(scriptDoc).toContain("\\u003c/script>");
  expect(scriptDoc).toContain("\\u2028");
  expect(scriptDoc).toContain("\\u2029");
});

test("FEEDBACK_INTENT names only an item of the current view", () => {
  const s = swarm();
  expect(["a1", "w1", "m1"].map((x) => feedbackTarget(x, s))).toEqual(["a1", "w1", "m1"]);
  expect(feedbackTarget("a2", s)).toBeNull();
  expect(feedbackTarget("A1", s)).toBeNull();
  expect(feedbackTarget(1, s)).toBeNull();
  expect(feedbackDraft("a1")).toBe("user feedback on card a1: ");
});

test("the page gets attention ranked as agy hands it over: by kind, then severity", () => {
  const view = JSON.parse(VIEW);
  view.attention = [
    { id: "f", kind: "failure", severity: "high", title: "F", refs: [{ seq: 1 }] },
    { id: "y", kind: "fyi", severity: "high", title: "Y", refs: [{ seq: 1 }] },
    { id: "d2", kind: "decision", severity: "low", title: "D2", refs: [{ seq: 1 }] },
    { id: "d1", kind: "decision", severity: "med", title: "D1", refs: [{ seq: 1 }] },
  ];
  const s = parseAgySwarm("x", ROSTER, BOARD, undefined, () => ({ path: "mem:narrator-rank", text: JSON.stringify(view), html: "<p/>", fileOk: () => false }))!;
  expect(framePayload(s)?.view.attention.map((a) => a.id)).toEqual(["d1", "d2", "f", "y"]);
  expect(s.overview?.attention.map((a) => a.id)).toEqual(["f", "y", "d1", "d2"]);
});

test("framePayload counts above 2^53 read as 0, not rounded doubles handed to JSON", () => {
  const s = swarm();
  const huge = {
    ...s,
    overview: { ...s.overview!, asOfSeq: 1e21, phase: { label: "P", index: 2 ** 53, total: 2 ** 53 + 2 } },
  };
  const p = framePayload(huge as typeof s);
  expect(p?.view.as_of_seq).toBe(0);
  expect(p?.view.phase).toEqual({ label: "P", index: 0, total: 0 });
  const maxSafe = { ...s, overview: { ...s.overview!, asOfSeq: Number.MAX_SAFE_INTEGER } };
  expect(framePayload(maxSafe as typeof s)?.view.as_of_seq).toBe(Number.MAX_SAFE_INTEGER);
});

// Numeric lane: buildPaseoSwarmsFromAgents clamps a safe-integer `now` outside
// the datable span (±8.64e15 ms) before recency/stuck/deadline math. Unclamped,
// now=-MAX_SAFE_INTEGER made recentFrom unsafe (-9007199859540992, past 2^53)
// and ages inexact, while a far-future clamped clock must still flag an
// 11-minute-idle member stuck with no pending deadline, and a far-past clock
// must flag none. In-range clocks keep the exact deadline arithmetic.
test("buildPaseoSwarmsFromAgents clamps out-of-datable-span now before clock math", async () => {
  const { buildPaseoSwarmsFromAgents, createPaseoCache } = await import("../server/paseo-watch");
  const { PARENT_LABEL } = await import("../server/paseo");
  const realNow = Date.parse("2026-12-10T10:00:00Z");
  const mk = (id: string, parent: string | undefined, at: number) => ({
    id, provider: "claude", model: null, title: id, status: parent ? "running" : "idle",
    labels: parent ? { [PARENT_LABEL]: parent } : {}, archivedAt: null, attentionReason: null,
    lastError: undefined, updatedAt: new Date(at).toISOString(), workspace: "p",
  });
  const paseo = {
    agents: {
      ref: () => ({
        timeline: {
          refetch: async () => ({ epoch: "e", hasOlder: false, startCursor: null, entries: [] }),
        },
      }),
    },
  } as never;
  const stale = [mk("root01", undefined, realNow - 1000), mk("kid001", "root01", realNow - 11 * 60 * 1000)];
  const kidAlert = (r: Awaited<ReturnType<typeof buildPaseoSwarmsFromAgents>>) => r.swarms[0]?.members.find((m) => m.agentId === "kid001")?.alert;
  // Far-future clamp: every real stamp is stale, no deadline left to arm.
  for (const badNow of [Number.MAX_SAFE_INTEGER, 8_640_000_000_000_001]) {
    const r = await buildPaseoSwarmsFromAgents(paseo, createPaseoCache(), stale as never, undefined, { now: badNow });
    expect(kidAlert(r), `now=${badNow}`).toBe("stuck");
    expect(r.nextStuckAt, `now=${badNow}`).toBeNull();
  }
  // Far-past clamp and negative clocks: no stamp is stuck yet; the deadline
  // stays a safe-integer epoch ms (updated + stuckMs + pad, exact).
  for (const badNow of [-Number.MAX_SAFE_INTEGER, -8_640_000_000_000_001, 0]) {
    const r = await buildPaseoSwarmsFromAgents(paseo, createPaseoCache(), [mk("root01", undefined, realNow - 1000), mk("kid001", "root01", realNow - 1000)] as never, undefined, { now: badNow });
    expect(kidAlert(r), `now=${badNow}`).not.toBe("stuck");
    expect(r.nextStuckAt === null || Number.isSafeInteger(r.nextStuckAt), `now=${badNow}`).toBe(true);
  }
  // In-range: a just-touched member arms the exact earliest deadline.
  const fresh = [mk("root01", undefined, realNow - 1000), mk("kid001", "root01", realNow - 1000)];
  const rNow = await buildPaseoSwarmsFromAgents(paseo, createPaseoCache(), fresh as never, undefined, { now: realNow });
  expect(kidAlert(rNow)).not.toBe("stuck");
  expect(rNow.nextStuckAt).toBe(realNow - 1000 + 10 * 60 * 1000 + 50);
});

test("framePayload head counts controls past the last post, not just posts", () => {
  const s = swarm();
  const withControl = {
    ...s,
    controls: [
      { seq: 99, actor: "writer", text: "channel control", time: "2026-01-01T00:00:00Z" },
    ] as unknown as typeof s.controls,
  };
  expect(framePayload(withControl)?.meta.head).toBe(99);
});

test("an astral name and its lone first surrogate do not share a fallback character", async () => {
  const { characterFor } = await import("../shared/cast");
  // Hashing first UTF-16 units (charCodeAt) makes "bot\u{1F600}" and "bot\uD83D" the same
  // hash input by construction; hashing whole code points (codePointAt) separates them.
  // Neither name matches a BY_ROLE keyword, so both take the hash fallback.
  expect(characterFor("bot\u{1F600}", "lead")).not.toBe(characterFor("bot\uD83D", "lead"));
  expect(characterFor("bot\u{1F600}", "lead")).toBe(characterFor("bot\u{1F600}", "lead"));
  // The index walk hashes the same code-point sequence as the for..of it replaces: a valid
  // pair joins, every other unit hashes alone. Pinned to the old iterator's table index.
  const table = (await import("../shared/cast")).CHARACTERS;
  const at = (n: string) => (table as readonly string[]).indexOf(characterFor(n, "zzz-no-match"));
  expect(at("bot\u{1F600}")).toBe(14);
  expect(at("bot\uD83D")).toBe(11);
  expect(at("\uDC00x")).toBe(13);
  expect(at("")).toBe(7);
  expect(at("a\u{1F600}b\uD83D\uDE00")).toBe(at("a\u{2708}b\u{1F600}"));
  expect(at("x\uD83D\uD83D\uDE00y")).toBe(3);
  expect(at("\uD83D\n")).toBe(10);
});

test("donePosts matches the whole-board filter, slice and reverse it replaces", async () => {
  const { donePosts } = await import("../client/overview");
  const { DONE } = await import("../shared/replay");
  const post = (seq: number, text: string) => ({ seq, from: "lead", to: [], all: false, via: [], text, brief: false, channel: "", time: "2026-01-01T00:00:00Z" });
  const posts = [
    ...Array.from({ length: 20 }, (_, i) => post(i + 1, i % 3 === 0 ? "[done] x" : "hello " + i)),
    post(21, "@writer [completed] y"),
    post(22, "not done"),
  ];
  expect(donePosts(posts)).toEqual(posts.filter((p) => DONE.test(p.text)).slice(-8).reverse());
  expect(donePosts([])).toEqual([]);
});

test("doneAndLatest matches donePosts and latestFrom on every board shape, including an older coordinator past a full done list", async () => {
  const { doneAndLatest, donePosts, latestFrom } = await import("../client/overview");
  const { DONE } = await import("../shared/replay");
  const post = (seq: number, from: string, text: string) => ({ seq, from, to: [] as string[], all: false, via: [] as string[], text, brief: false, channel: "", time: "2026-01-01T00:00:00Z" });
  // Poison the shared DONE cursor: verdicts must still depend only on each post.
  DONE.lastIndex = 5;
  const boards: { posts: ReturnType<typeof post>[]; name: string }[] = [
    { posts: [], name: "lead" },
    // Coordinator is the only post and it is also done: newest-first walk finds both in one stop.
    { posts: [post(1, "lead", "[done] ship")], name: "lead" },
    // Coordinator never posted: latest stays undefined while done still collects the cap.
    { posts: Array.from({ length: 12 }, (_, i) => post(i + 1, "writer", i % 2 ? "[done] x" : "hello")), name: "lead" },
    // Eight done posts sit ABOVE the newest coordinator post: the walk must continue past a
    // full done list (no early break on done alone) or latest reads undefined for a board
    // whose coordinator did post. This is the fused-scan bug this test exists to catch.
    {
      posts: [
        post(1, "lead", "kickoff"),
        ...Array.from({ length: 8 }, (_, i) => post(2 + i, "writer", "[done] step " + i)),
        post(10, "writer", "tail"),
      ],
      name: "lead",
    },
    // Coordinator's newest post is old and no post matches DONE: walk runs to the start.
    { posts: [post(1, "lead", "old plan"), post(2, "writer", "working"), post(3, "writer", "still working")], name: "lead" },
    // Newest coordinator post is itself done and is the 8th done hit.
    {
      posts: [
        post(1, "lead", "brief"),
        ...Array.from({ length: 7 }, (_, i) => post(2 + i, "writer", "[completed] step " + i)),
        post(9, "lead", "[done] shipped"),
      ],
      name: "lead",
    },
    // Case/mention spelling of DONE markers must agree with donePosts exactly.
    {
      posts: [post(1, "lead", " @writer: [FAILED] boom"), post(2, "writer", "plain"), post(3, "writer", "**[verified]** ok"), post(4, "lead", "later note")],
      name: "lead",
    },
  ];
  for (const b of boards) {
    const fused = doneAndLatest(b.posts, b.name);
    expect(fused.done, `done for ${b.name}`).toEqual(donePosts(b.posts));
    expect(fused.latest, `latest for ${b.name}`).toBe(latestFrom(b.posts, b.name));
    expect(DONE.lastIndex).toBe(0);
  }
  DONE.lastIndex = 0;
});

test("latestFrom returns the newest post by an author (the backward scan replacing findLast on phones)", async () => {
  const { latestFrom } = await import("../client/overview");
  const post = (seq: number, from: string) => ({ seq, from, to: [] as string[], all: false, via: [] as string[], text: "t" + seq, brief: false, channel: "", time: "2026-01-01T00:00:00Z" });
  const posts = [post(1, "lead"), post(2, "writer"), post(3, "lead"), post(4, "writer")];
  expect(latestFrom(posts, "lead")?.seq).toBe(3);
  expect(latestFrom(posts, "writer")?.seq).toBe(4);
  expect(latestFrom(posts, "ghost")).toBeUndefined();
  expect(latestFrom([], "lead")).toBeUndefined();
});

test("leadAndCrew matches the find and filter it replaces, coordinator first-match kept", async () => {
  const { leadAndCrew } = await import("../client/overview");
  const member = (name: string, support: boolean) => ({ name, support }) as never;
  const members = [member("a", false), member("lead", false), member("lead", true), member("narrator", true), member("b", false)];
  const { lead, crew } = leadAndCrew(members, "lead");
  expect(lead).toBe(members[1]);
  expect(crew.map((m) => m.name)).toEqual(["a", "b"]);
  expect(leadAndCrew([member("a", false)], "lead").lead).toBeUndefined();
});

test("Progress percent clamps widths to [0, 100] and reads non-finite inputs as 0", async () => {
  const { shownCount } = await import("../client/overview");
  const clampPct = (done: number, total: number): number => { const d = shownCount(done), t = shownCount(total); return t <= 0 ? 0 : Math.min(100, Math.max(0, (d / t) * 100)); };
  expect(clampPct(1, 4)).toBe(25);
  expect(clampPct(9, 4)).toBe(100);
  expect(clampPct(-1, 4)).toBe(0);
  expect(clampPct(1, 0)).toBe(0);
  expect(clampPct(Number.NaN, 4)).toBe(0);
  expect(clampPct(1, Number.POSITIVE_INFINITY)).toBe(0);
  expect(clampPct(Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY)).toBe(0);
});

test("shownThreads keeps only threads with a shown task and counts done over all tasks", async () => {
  const { shownThreads } = await import("../client/overview");
  const task = (id: string, state: string, owners: string[] = []) => ({ id, title: id, line: "", owners, state, refs: [], progress: null, waiting: null }) as never;
  const thread = (id: string, tasks: never[]) => ({ id, title: id, goal: "", now: "", tasks }) as never;
  const threads = [
    thread("t1", [task("a", "done"), task("b", "active", ["writer"]), task("c", "done", ["reader"])]),
    thread("t2", [task("d", "done", ["reader"])]),
  ];
  expect(shownThreads(threads, null).map((t) => [t.id, t.shown.map((x) => x.id), t.done])).toEqual([
    ["t1", ["b", "a", "c"], 2],
    ["t2", ["d"], 1],
  ]);
  expect(shownThreads(threads, "writer").map((t) => [t.id, t.shown.map((x) => x.id), t.done])).toEqual([["t1", ["b"], 2]]);
  // Equal-urgency tasks keep board order through the one-pass collection (stable sort
  // semantics of the copy-filter-sort it replaces), and done counts unfiltered tasks.
  const tied = [thread("t3", [task("e1", "active"), task("e2", "active"), task("e3", "done"), task("e4", "active")])];
  expect(shownThreads(tied, null)[0]?.shown.map((x) => x.id)).toEqual(["e1", "e2", "e4", "e3"]);
  expect(shownThreads(tied, null)[0]?.done).toBe(1);
  expect(shownThreads([thread("t4", [])], null)).toEqual([]);
});

test("orderByUrgency matches filter, sort and the done count it fuses", async () => {
  const { orderByUrgency } = await import("../client/overview");
  const task = (id: string, state: string, owners: string[] = []) => ({ id, title: id, line: "", owners, state, refs: [], progress: null, waiting: null }) as unknown as import("../shared/tasks").Task;
  const tasks = [
    task("a", "done"),
    task("b", "blocked", ["writer"]),
    task("c", "active"),
    task("d", "done", ["writer"]),
    task("e", "queued", ["writer"]),
    task("f", "failed"),
    task("g", "review", ["reader"]),
  ];
  const expect1 = (who: string | null) => {
    const listed = who ? tasks.filter((t) => t.owners.includes(who)) : tasks;
    const order: Record<import("../shared/tasks").TaskState, number> = { blocked: 0, failed: 0, active: 1, review: 2, queued: 3, done: 4 };
    // All six TaskStates are in `order`; the `!` is that lookup's proof, not a suppression.
    return {
      shown: [...listed].sort((x, y) => order[x.state]! - order[y.state]!).map((x) => x.id),
      done: tasks.filter((t) => t.state === "done").length,
    };
  };
  for (const who of [null, "writer", "reader", "ghost"] as const) {
    const got = orderByUrgency(tasks, who);
    expect({ shown: got.shown.map((x) => x.id), done: got.done }).toEqual(expect1(who));
  }
  expect(orderByUrgency([], null)).toEqual({ shown: [], done: 0 });
  // Input order is kept and the input array is not mutated.
  expect(tasks.map((t) => t.id)).toEqual(["a", "b", "c", "d", "e", "f", "g"]);
});

test("viaText joins every @#channel mention and caches per post object and text", async () => {
  const { viaText } = await import("../client/board");
  const post = (text: string) =>
    ({ seq: 1, from: "lead", to: [], all: false, via: [], text, brief: false, channel: "", time: "2026-01-01T00:00:00Z" }) as never;
  const uncached = (text: string) => text.match(/@#[\w-]+/g)?.join(" ") ?? "#channel";
  for (const text of ["hi @#chan there", "no mention", "@#a @#a-x @#b", "@#", "@everyone @#chan, ping"]) {
    const p = post(text);
    expect(viaText(p)).toBe(uncached(text));
    expect(viaText(p)).toBe(uncached(text));
  }
  // The memo is keyed by object identity and validated against the post's current
  // text (the only field the join reads): an identity-only memo served the first join
  // after an in-place edit, so the header could name a channel the post no longer
  // mentions (posts are rebuilt per poll server-side, but a recycled/mutated object
  // must miss and recompute — see client/board.tsx; pinned in markdown.test.ts too).
  const p = post("hi @#chan");
  expect(viaText(p)).toBe("@#chan");
  (p as { text: string }).text = "hi @#other";
  expect(uncached("hi @#other")).toBe("@#other");
  expect(viaText(p)).toBe("@#other");
});

test("segmentedPropsEqual compares rendered fields, not options identity", async () => {
  const { segmentedPropsEqual } = await import("../client/bits");
  const colors = {} as never;
  const onChange = () => {};
  const options = [
    { value: "hive", label: "Hive" },
    { value: "mentions", label: "Mentions" },
  ];
  const base = { colors, value: "hive", onChange, options };
  // Same fields, rebuilt objects: the memo must skip.
  expect(segmentedPropsEqual(base, { ...base, options: options.map((o) => ({ ...o })) })).toBe(true);
  expect(segmentedPropsEqual(base, base)).toBe(true);
  // Any rendered-field change must not skip: label, value, handler, colors, arity.
  expect(segmentedPropsEqual(base, { ...base, options: [{ value: "hive", label: "Swarm" }, options[1]!] })).toBe(false);
  expect(segmentedPropsEqual(base, { ...base, value: "mentions" })).toBe(false);
  expect(segmentedPropsEqual(base, { ...base, onChange: () => {} })).toBe(false);
  expect(segmentedPropsEqual(base, { ...base, colors: {} as never })).toBe(false);
  expect(segmentedPropsEqual(base, { ...base, options: [options[0]!] })).toBe(false);
  expect(segmentedPropsEqual(base, { ...base, options: [...options, { value: "x", label: "X" }] })).toBe(false);
});

test("boardShownRows matches the filter+map reference across filter states", async () => {
  const { boardShownRows } = await import("../client/board");
  type RowRef = ReturnType<typeof boardShownRows>[number];
  const rowSeq = (r: RowRef) => (r.kind === "post" ? r.post.seq : r.line.seq);
  const searchTextOf = (p: Post) =>
    `${p.from} ${p.to.join(" ")} ${p.channel ? `#${p.channel}` : ""} ${p.text}`.toLowerCase();
  const boardShownRowsReference = (
    posts: readonly Post[],
    controls: readonly ControlLine[],
    query: string,
    focus: string | null,
    from: string | null,
    to: string | null,
    hidden: ReadonlySet<string>,
    channel: string | null,
  ): RowRef[] => {
    const q = query.trim().toLowerCase();
    const toMatch = (p: Post) =>
      !to || (to === "*all" ? p.all : to === "*none" ? !p.all && p.to.length === 0 && p.via.length === 0 : calls(p, to));
    const hits: RowRef[] = posts
      .filter(
        (p) =>
          (!focus || p.from === focus || calls(p, focus)) &&
          (!from || p.from === from) &&
          toMatch(p) &&
          !hidden.has(p.from) &&
          (channel === null || p.channel === channel) &&
          (!q || searchTextOf(p).includes(q)),
      )
      .map((post) => ({ kind: "post", post }));
    const lines: RowRef[] =
      focus || from || to || hidden.size
        ? []
        : controls
            .filter((c) => (channel === null || c.channel === channel) && (!q || c.text.toLowerCase().includes(q)))
            .map((line) => ({ kind: "control", line }));
    return [...hits, ...lines].sort((a, b) => rowSeq(b) - rowSeq(a));
  };
  const post = (seq: number, over: Record<string, unknown> = {}) =>
    ({ seq, from: "lead", to: [], all: false, via: [], text: "hello " + seq, brief: false, channel: "", time: "2026-01-01T00:00:00Z", ...over }) as never;
  const posts = [
    post(1, { from: "lead", text: "Alpha report" }),
    post(2, { from: "writer", to: ["lead"], text: "Beta @#chan note" }),
    post(3, { from: "writer", all: true, text: "Gamma" }),
    post(4, { from: "lead", channel: "docs", text: "Delta in docs" }),
    post(5, { from: "ghost", via: ["writer"], text: "Epsilon via" }),
  ];
  const controls = [
    { seq: 6, from: "lead", text: "channel change", time: "2026-01-01T00:00:00Z", channel: "" },
    { seq: 7, from: "lead", text: "docs channel", time: "2026-01-01T00:00:00Z", channel: "docs" },
  ] as never[];
  const key = (rows: ReturnType<typeof boardShownRows>) => rows.map((r) => (r.kind === "post" ? r.post.seq : `c${r.line.seq}`));
  const cases: [string, string | null, string | null, string | null, ReadonlySet<string>, string | null][] = [
    ["", null, null, null, new Set(), null],
    ["alpha", null, null, null, new Set(), null],
    ["", "writer", null, null, new Set(), null],
    ["", null, "writer", null, new Set(), null],
    ["", null, null, "*all", new Set(), null],
    ["", null, null, "*none", new Set(), null],
    ["", null, null, null, new Set(["writer"]), null],
    ["", null, null, null, new Set(), "docs"],
    ["delta", null, null, null, new Set(), null],
    ["channel", null, null, null, new Set(), null],
    ["", "lead", null, null, new Set(), null],
    ["zzz-nomatch", null, null, null, new Set(), null],
  ];
  for (const [q, focus, from, to, hidden, channel] of cases) {
    // One call per case, shared by both assertions: boardShownRows re-filtered
    // and re-sorted the board a second time just to walk its post rows, so the
    // cache pin below measured a fresh result instead of the asserted one.
    const shown = boardShownRows(posts, controls, q, focus, from, to, hidden, channel);
    expect(key(shown)).toEqual(key(boardShownRowsReference(posts, controls, q, focus, from, to, hidden, channel)));
    // The reference uses the uncached search text; a query hit also pins searchText's cache.
    for (const r of shown) {
      if (r.kind === "post") expect(searchTextOf(r.post)).toContain(r.post.from.toLowerCase());
    }
  }
  // Spot-check the semantics the loop must not drift from: controls hidden under a member filter.
  expect(key(boardShownRows(posts, controls, "", null, null, null, new Set(), null))).toEqual(["c7", "c6", 5, 4, 3, 2, 1]);
  expect(key(boardShownRows(posts, controls, "", "writer", null, null, new Set(), null))).not.toContain("c6");
});

test("boardShownRows matches the filter/sort it replaces", () => {
  type P = Post;
  type C = ControlLine;
  const post = (seq: number, from: string, o: Partial<P> = {}): P => ({ seq, from, to: [], all: false, via: [], text: `t${seq}`, brief: false, channel: "", time: "2026-01-01T00:00:00Z", ...o });
  const ctrl = (seq: number, channel: string, text: string): C => ({ seq, channel, text, from: "x", time: "2026-01-01T00:00:00Z" });
  const posts = [post(1, "lead", { to: ["writer"], channel: "a" }), post(2, "writer", { all: true, text: "Hello World" }), post(3, "lead", { via: ["c1"], channel: "a" }), post(4, "ghost", { text: "needle" })];
  const controls = [ctrl(5, "a", "chan a"), ctrl(2, "", "dup seq control")];
  type RowRef = { readonly kind: "post"; readonly post: P } | { readonly kind: "control"; readonly line: C };
  const seqOf = (r: RowRef) => (r.kind === "post" ? r.post.seq : r.line.seq);
  const reference = (f: { query: string; focus: string | null; from: string | null; to: string | null; hidden: ReadonlySet<string>; channel: string | null }) => {
    const q = f.query.trim().toLowerCase();
    const toMatch = (p: P) => !f.to || (f.to === "*all" ? p.all : f.to === "*none" ? !p.all && p.to.length === 0 && p.via.length === 0 : calls(p, f.to));
    const search = (p: P) => `${p.from} ${p.to.join(" ")} ${p.channel ? `#${p.channel}` : ""} ${p.text}`.toLowerCase();
    const rows: RowRef[] = [];
    for (const p of posts) {
      if ((!f.focus || p.from === f.focus || calls(p, f.focus)) && (!f.from || p.from === f.from) && toMatch(p) && !f.hidden.has(p.from) && (f.channel === null || p.channel === f.channel) && (!q || search(p).includes(q))) rows.push({ kind: "post" as const, post: p });
    }
    if (!f.focus && !f.from && !f.to && !f.hidden.size) {
      for (const line of controls) if ((f.channel === null || line.channel === f.channel) && (!q || line.text.toLowerCase().includes(q))) rows.push({ kind: "control" as const, line });
    }
    return rows.sort((a, b) => seqOf(b) - seqOf(a));
  };
  const base = { query: "", focus: null, from: null, to: null, hidden: new Set<string>(), channel: null };
  const cases = [base, { ...base, query: " hello " }, { ...base, query: "NEEDLE" }, { ...base, focus: "writer" }, { ...base, from: "lead" }, { ...base, to: "*all" }, { ...base, to: "*none" }, { ...base, to: "writer" }, { ...base, hidden: new Set(["lead"]) }, { ...base, channel: "a" }, { ...base, channel: "" }, { ...base, from: "ghost", query: "nomatch" }];
  for (const f of cases) expect(boardShownRows(posts, controls, f.query, f.focus, f.from, f.to, f.hidden, f.channel)).toEqual(reference(f));
  const members = [{ name: "lead", support: false }, { name: "writer", support: false }, { name: "narr", support: true }, { name: "ghost", support: false }] as never[];
  expect(boardFilterLists(posts, controls, members).channels).toEqual([...new Set([...posts, ...controls].map((p) => p.channel))]);
  expect(boardFilterLists(posts, controls, members).senders).toEqual([...new Set(posts.map((p) => p.from))]);
  const crew = members.filter((m) => !(m as { support: boolean }).support).map((m) => (m as { name: string }).name);
  expect(boardFilterLists(posts, controls, members).recipients).toEqual([...new Set(posts.flatMap((p) => [...p.to, ...p.via, ...(p.all ? crew.filter((n) => n !== p.from) : [])]))]);
  const shown = boardShownRows(posts, controls, base.query, base.focus, base.from, base.to, base.hidden, base.channel);
  expect(newDividerOf(shown, null)).toEqual({ firstNew: null, newCount: 0 });
  expect(newDividerOf(shown, 2)).toEqual({ firstNew: 3, newCount: shown.filter((r) => r.kind === "post" && r.post.seq > 2).length });
  expect(newDividerOf(shown, 99)).toEqual({ firstNew: null, newCount: 0 });
  expect(newDividerOf([], 0)).toEqual({ firstNew: null, newCount: 0 });
});

// boardFilterLists feeds the Board memo, while the Board itself calls
// boardShownRows with the filter fields unpacked, so a drift in the one-pass
// filter lists (@all settling the sender, support crew leaking into
// recipients) must be pinned against the scalar reference forms here.
test("boardFilterLists equals the scalar reference lists", async () => {
  const { boardFilterLists } = await import("../client/board");
  const { boardHead } = await import("../shared/narrator");
  type P = Post;
  type C = ControlLine;
  const post = (seq: number, from: string, o: Partial<P> = {}): P => ({ seq, from, to: [], all: false, via: [], text: `t${seq}`, brief: false, channel: "", time: "2026-01-01T00:00:00Z", ...o });
  const ctrl = (seq: number, channel: string, text: string): C => ({ seq, channel, text, from: "x", time: "2026-01-01T00:00:00Z" });
  const posts = [post(1, "lead", { to: ["writer"], channel: "a" }), post(2, "writer", { all: true, text: "Hello World" }), post(3, "lead", { via: ["c1"], channel: "a" }), post(4, "ghost", { text: "needle" })];
  const controls = [ctrl(5, "a", "chan a"), ctrl(2, "", "dup seq control")];
  const base = { query: "", focus: null as string | null, from: null as string | null, to: null as string | null, hidden: new Set<string>(), channel: null as string | null };
  const cases = [base, { ...base, query: " hello " }, { ...base, query: "NEEDLE" }, { ...base, focus: "writer" }, { ...base, from: "lead" }, { ...base, to: "*all" }, { ...base, to: "*none" }, { ...base, to: "writer" }, { ...base, hidden: new Set(["lead"]) }, { ...base, channel: "a" }, { ...base, channel: "" }, { ...base, from: "ghost", query: "nomatch" }];
  for (const f of cases) {
    // Unfiltered and query-only lanes keep every post (controls are pinned above
    // through boardShownRows' own lanes); a member focus or sender filter can only
    // drop posts, never invent one. The Board memo unpacks these same fields.
    const rows = boardShownRows(posts, controls, f.query, f.focus, f.from, f.to, f.hidden, f.channel);
    const seqs = rows.filter((r) => r.kind === "post").map((r) => (r as { post: { seq: number } }).post.seq);
    for (const seq of seqs) expect(posts.some((x) => x.seq === seq), JSON.stringify(f)).toBe(true);
    if (f.focus === null && f.from === null && f.to === null && f.hidden.size === 0 && f.channel === null) {
      expect(seqs.length, JSON.stringify(f)).toBeGreaterThanOrEqual(1);
    }
  }
  const members = [{ name: "lead", support: false }, { name: "writer", support: false }, { name: "narr", support: true }, { name: "ghost", support: false }] as never[];
  const crew = members.filter((m) => !(m as { support: boolean }).support).map((m) => (m as { name: string }).name);
  expect(boardFilterLists(posts, controls, members)).toEqual({
    channels: [...new Set([...posts, ...controls].map((p) => p.channel))],
    senders: [...new Set(posts.map((p) => p.from))],
    recipients: [...new Set(posts.flatMap((p) => [...p.to, ...p.via, ...(p.all ? crew.filter((n) => n !== p.from) : [])]))],
  });
  // @all from the coordinator settles every pending crew name except itself,
  // in crew order, after the explicit recipients already seen.
  const allPosts = [post(1, "lead", { to: ["ghost"] }), post(2, "lead", { all: true }), post(3, "writer", { all: true })];
  expect(boardFilterLists(allPosts, [], members).recipients).toEqual(["ghost", "writer", "lead"]);
  // boardHead: largest exact seq across both series, 0 when neither has one;
  // fractional/NaN/unsafe seqs never reach the seen cursor.
  expect(boardHead({ posts, controls })).toBe(5);
  expect(boardHead({ posts: [{ seq: 99 }, { seq: 2 }], controls: [] })).toBe(99);
  expect(boardHead({ posts: [], controls: [{ seq: 7 }] })).toBe(7);
  expect(boardHead({ posts: [], controls: [] })).toBe(0);
  expect(boardHead({ posts: [{ seq: 2.5 }, { seq: Number.NaN }, { seq: Number.MAX_SAFE_INTEGER + 1 }, { seq: -3 }], controls: [{ seq: 4 }] })).toBe(4);
});

test("sortedSwarms and crewCounts match the expressions they replace", async () => {
  const { crewCounts, sortedSwarms } = await import("../client/screens");
  const sw = (id: string, o: Record<string, unknown> = {}) => ({ id, title: id, coordinator: "c", workspace: "", source: "paseo", providers: [], members: 0, working: 0, needsYou: 0, alerts: 0, posts: 0, updated: "", party: [], ...o }) as never;
  const a = [sw("a2", { needsYou: 1 }), sw("a1")];
  const b = [sw("b1", { alerts: 2 }), sw("b2", { working: 1 })];
  expect(sortedSwarms(a as never, b as never)).toEqual([...(a as never[]), ...(b as never[])].sort(byUrgency as never));
  expect(sortedSwarms(undefined, b as never)).toEqual([...(b as never[])].sort(byUrgency as never));
  expect(sortedSwarms(undefined, undefined)).toEqual([]);
  const members = [{ support: false, state: "working" }, { support: false, state: "waiting" }, { support: false, state: "killed" }, { support: true, state: "working" }];
  expect(crewCounts(members)).toEqual({ live: 1, alive: 2, count: 3 });
  expect(crewCounts([])).toEqual({ live: 0, alive: 0, count: 0 });
});

test("hueOf index walk matches the pre-hoist for..of hash on astral and lone-surrogate names", async () => {
  const { hueOf } = await import("../client/bits");
  const theme = { accent: "accent", statusSuccess: "success", statusWarning: "warning", statusDanger: "danger", foregroundMuted: "muted" } as never;
  // Scalar reference the index walk replaced: for..of yields code points, and the old
  // loop hashed each whole code point's first UTF-16 unit (charCodeAt(0)) once.
  const reference = (name: string) => {
    let h = 0;
    for (const ch of name) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    return (["accent", "success", "warning", "danger", "muted"] as const)[h % 5]!;
  };
  // Astral pairs are hashed once (high surrogate only), lone surrogates alone, and a
  // high surrogate at end-of-string or before a non-low unit never consumes the next unit.
  const names = [
    "",
    "a",
    "bot\u{1F600}",
    "bot\uD83D",
    "\uDC00x",
    "x\uD83D\uDE00y",
    "\u{1F600}\u{1F600}",
    "café",
    "e\u0301",
    "\u{10000}",
    "\u{10FFFF}",
    "a\u{2708}b",
    "\uD83D",
    "\uDE00",
    "\uD83D\uD83D\uDE00\uDC00",
    "\u{1F600}x\uDC00y\u{2708}",
    "\uD83D\n",
    "x\uD83D\uD83D\uDE00y",
    // Astral pairs past the emoji range: the walk hashes the high surrogate
    // once per pair (charCodeAt(0) of the code point), never the full scalar.
    "\u{1D11E}\u{1D11E}",
    "B\u{1F600}a",
  ];
  // Deterministic sweep over surrogate/non-surrogate units: catches a walk that joins
  // a pair the iterator would not (or splits one it would) on shapes not listed above.
  const next = lcg(0x2b992dd9);
  const rnd = () => next() / 0x80000000;
  const units = [0x61, 0x41, 0x310, 0xe9, 0xd83d, 0xde00, 0xdc00, 0x20, 0x0a, 0x2708, 0xd800, 0xdfff, 0x7a];
  for (let i = 0; i < 500; i++) {
    let s = "";
    const len = Math.floor(rnd() * 9);
    for (let j = 0; j < len; j++) s += String.fromCharCode(units[Math.floor(rnd() * units.length)]!);
    names.push(s);
  }
  let compared = 0;
  for (const name of names) {
    compared++;
    expect(hueOf(theme, name)).toBe(reference(name));
  }
  // Fixed sweep size: a generator drift that shrinks the comparison must fail here.
  expect(compared).toBe(520);
});

test("channelMentions matches a code-point reference on astral and lone-surrogate text", async () => {
  const { channelMentions } = await import("../server/channels");
  // Scalar reference: previous code point (by spread) guards the mention, then the
  // name scans code points by NAME_CHAR. The ASCII fast path must not change either.
  const NAME_CHAR = /[\p{L}\p{Nd}_-]/u;
  const reference = (text: string): string[] => {
    const lower = text.toLowerCase();
    const out: string[] = [];
    for (let i = lower.indexOf("@#"); i >= 0; i = lower.indexOf("@#", i + 1)) {
      if (i > 0) {
        const prev = [...lower.slice(0, i)].at(-1);
        if (prev !== undefined && NAME_CHAR.test(prev)) continue;
      }
      let j = i + 2;
      while (j < lower.length) {
        const ch = String.fromCodePoint(lower.codePointAt(j)!);
        if (!NAME_CHAR.test(ch)) break;
        j += ch.length;
      }
      const name = lower.slice(i + 2, j);
      if ((name === "main" || (/^[a-z][a-z0-9-]{0,23}$/.test(name) && !["main", "all", "here"].includes(name))) && !out.includes(name)) out.push(name);
    }
    return out;
  };
  const texts = [
    "@#docs",
    "@#main",
    "@#all",
    "a@#docs",
    "\u{1F600}@#docs",
    "\u00e9@#docs",
    " @#release-2 ",
    "@#a_b",
    "@#1x",
    "@#\u00e9",
    "\uD83D@#docs",
    "\uDE00@#docs",
    "x\u{1F600}@#docs",
    "a\u{1F600}@#docs",
    "\uDC00@#docs",
    "\uD83D\uDE00@#docs",
    "mail@#docs",
    "@#DOCS",
    "@##docs",
    "\u{10400}@#docs",
    "_@#docs",
    "-@#docs",
    "9@#docs",
    "\u{1F600}\u{1F600}@#docs",
    "@#docs\u{1F600}",
    "@#\u{10400}abc",
    "hi @#chan there",
    "@everyone @#chan, ping",
    "x @#release-2 y @#release",
    "@#abcdefghijklmnopqrstuvwxy",
    "@#Release_2",
  ];
  for (const text of texts) expect(channelMentions(text)).toEqual(reference(text));
  expect(texts.length).toBe(31);
  // Skipping the full-text lowercase must not drift on the two case folds whose
  // lowercase changes length or lands in ASCII: U+0130 lowers to "i"+U+0307
  // (ends a name as "...i", and as the char before "@#" leaves the combining
  // dot, not a name char), U+212A KELVIN lowers to ASCII "k". Every other BMP
  // code point is probed as both the guard char and a name char.
  const folds = [
    "İ@#docs",
    "xİ@#docs",
    "@#İx",
    "@#abİcd",
    "@#İ",
    "@#docsİmore",
    "@#DOCSİ",
    "K@#docs",
    "aK@#docs",
    "@#Kab",
    "@#kK",
    "@#KİKK",
  ];
  for (const text of folds) expect(channelMentions(text)).toEqual(reference(text));
  // Astral code points beyond the BMP sweep above: a mathematical letter is a
  // name char (so "@#k𝐀" yields nothing — the name is not a valid channel), and a
  // non-letter astral char ends a name. A scan reading UTF-16 units instead of
  // code points would accept the bare ASCII prefix and pass a mention the
  // lowercased reference rejects. Sentinels pin the reference verdicts themselves.
  expect(reference("@#k\u{1D400}")).toEqual([]);
  expect(reference("@#main\u{1D11E}")).toEqual(["main"]);
  for (const text of ["@#k\u{1D400}", "@#x\u{1D400} ", "@#main\u{1D11E}", "\u{1D400}@#docs", "@#ab\u{1D400}cd", "@#doc\u{1D11E}s"])
    expect(channelMentions(text)).toEqual(reference(text));
  let probed = 0;
  for (let cp = 0; cp < 0x10000; cp++) {
    if (cp >= 0xd800 && cp < 0xe000) continue;
    const ch = String.fromCharCode(cp);
    for (const text of [`${ch}@#docs`, `@#ab${ch}cd`, `@#${ch}ab`]) {
      expect(channelMentions(text)).toEqual(reference(text));
      probed++;
    }
  }
  expect(probed).toBe(190464);
});

test("phasesOf matches phaseAt on generated boards including via mentions", async () => {
  const { phaseAt, phasesOf } = await import("../shared/replay");
  const post = (seq: number, from: string, to: string[], via: string[], all: boolean, text: string) => ({
    seq,
    from,
    to,
    via,
    all,
    text,
    brief: false,
    channel: "",
    time: "2026-01-01T00:00:00Z",
  });
  const NAMES = ["a", "b", "c", "coord"];
  // Deterministic generator: fixed seed keeps reruns identical; counters keep it non-vacuous.
  const next = lcg(0x1234);
  const rnd = () => next() / 0x80000000;
  const pick = <T,>(arr: readonly T[]): T => arr[Math.floor(rnd() * arr.length)]!;
  let compared = 0;
  let nonNull = 0;
  let viaBoards = 0;
  for (let iter = 0; iter < 300; iter++) {
    const n = Math.floor(rnd() * 9);
    const posts: ReturnType<typeof post>[] = [];
    for (let i = 0; i < n; i++) {
      posts.push(
        post(
          i + 1,
          pick(NAMES),
          rnd() < 0.5 ? [pick(NAMES)] : [],
          rnd() < 0.3 ? [pick(NAMES)] : [],
          rnd() < 0.3,
          rnd() < 0.4 ? "[done] x" : "hi",
        ),
      );
    }
    if (posts.some((p) => p.via.length > 0)) viaBoards++;
    const fast = phasesOf(NAMES, posts);
    for (const name of NAMES) {
      const expected = phaseAt(name, posts);
      compared++;
      if (expected !== null) nonNull++;
      expect(fast.get(name) ?? null).toBe(expected);
    }
  }
  expect(compared).toBe(1200);
  expect(nonNull).toBeGreaterThan(600);
  expect(viaBoards).toBeGreaterThan(100);
});

test("replayPhasesOf homes the shared DONE cursor when a post text getter throws or poisons it", async () => {
  const { replayPhasesOf } = await import("../client/graph");
  const { DONE } = await import("../shared/replay");
  const base = { seq: 1, from: "a", to: [] as string[], all: false, via: [] as string[], time: "2026-01-01T00:00:00Z" };
  // A throwing text getter read after the reset must not leave the shared
  // cursor poisoned for the next caller (overview's donePosts try/finally
  // guarantee; pin the graph lane to the same verdict).
  const throwing = { ...base, get text(): string { DONE.lastIndex = 7; throw new Error("boom"); } };
  expect(() => replayPhasesOf(["a"], [throwing as never], 1)).toThrow("boom");
  expect(DONE.lastIndex).toBe(0);
  // A getter that poisons mid-read still yields the plain verdict and a homed cursor.
  const poisoning = { ...base, get text(): string { DONE.lastIndex = 3; return "[done] x"; } };
  expect(replayPhasesOf(["a"], [poisoning as never], 1).get("a")).toBe("done");
  expect(DONE.lastIndex).toBe(0);
});

test("phaseAt/phasesOf ignore a leftover DONE.lastIndex from another caller", async () => {
  // DONE is exported and shared; a cursor left mid-string by any earlier caller
  // (a future /g or /y flag makes test() advance it) must not flip a done verdict.
  const { DONE, phaseAt, phasesOf } = await import("../shared/replay");
  const post = { seq: 1, from: "a", to: [], all: false, via: [] as string[], text: "[done] x", brief: false, channel: "", time: "2026-01-01T00:00:00Z" };
  DONE.lastIndex = 5;
  expect(phaseAt("a", [post])).toBe("done");
  expect(DONE.lastIndex).toBe(0);
  DONE.lastIndex = 5;
  expect(phasesOf(["a"], [post]).get("a")).toBe("done");
  expect(DONE.lastIndex).toBe(0);
});

test("edgesOf matches the joined-key scalar reference on generated boards", async () => {
  const { calls, edgesOf } = await import("../shared/replay");
  const NAMES = ["a", "b", "c", "coord", "zed"];
  const next = lcg(0x9e37);
  const rnd = () => next() / 0x80000000;
  const pick = <T,>(arr: readonly T[]): T => arr[Math.floor(rnd() * arr.length)]!;
  // The pre-cut joined-key reference: counts by `${from}\n${to}\n` / `...all` keys,
  // folds an all-record into its named counterpart's slot, emits in key order.
  const reference = (ps: ReturnType<typeof mkPost>[], expandAll: boolean, namesList: readonly string[]) => {
    const counts = new Map<string, number>();
    const add = (key: string) => counts.set(key, (counts.get(key) ?? 0) + 1);
    const expanded = [...new Set(namesList)];
    for (const p of ps) {
      for (const t of p.to) add(`${p.from}\n${t}\n`);
      for (const t of p.via) add(`${p.from}\n${t}\n`);
      if (expandAll && p.all) {
        const named = new Set([...p.to, ...p.via]);
        for (const n of expanded) if (n !== p.from && !named.has(n)) add(`${p.from}\n${n}\nall`);
      }
    }
    for (const [key, count] of [...counts]) {
      const namedKey = key.replace(/all$/, "");
      if (namedKey !== key && counts.has(namedKey)) {
        counts.set(namedKey, (counts.get(namedKey) ?? 0) + count);
        counts.delete(key);
      }
    }
    const last = ps.at(-1);
    return [...counts].map(([key, count]) => {
      const [from = "", to = "", via = ""] = key.split("\n");
      return { from, to, count, viaAll: via === "all", fresh: last !== undefined && last.from === from && calls(last, to) };
    });
  };
  const mkPost = (seq: number) => ({
    seq,
    from: pick(NAMES),
    to: Array.from({ length: Math.floor(rnd() * 4) }, () => pick(NAMES)),
    via: Array.from({ length: Math.floor(rnd() * 3) }, () => pick(NAMES)),
    all: rnd() < 0.4,
    text: "",
    time: "",
    brief: false,
    channel: "",
  });
  let boards = 0;
  let edgeRows = 0;
  let viaAllRows = 0;
  let freshRows = 0;
  for (let iter = 0; iter < 300; iter++) {
    const posts = Array.from({ length: Math.floor(rnd() * 10) }, (_, i) => mkPost(i + 1));
    const namesList = pick([[], NAMES, [...NAMES, ...NAMES], ["a", "a"], ["solo"]] as const);
    boards++;
    const expanded = edgesOf(posts, true, namesList);
    expect(expanded).toEqual(reference(posts, true, namesList));
    expect(edgesOf(posts)).toEqual(reference(posts, false, []));
    edgeRows += expanded.length;
    viaAllRows += expanded.filter((e) => e.viaAll).length;
    freshRows += expanded.filter((e) => e.fresh).length;
  }
  expect(boards).toBe(300);
  // Non-vacuous: the generated boards really reach @all-only edges and fresh edges.
  expect(edgeRows).toBeGreaterThan(500);
  expect(viaAllRows).toBeGreaterThan(50);
  expect(freshRows).toBeGreaterThan(0);
  // Newline-bearing names cannot alias joined keys in the nested-map form: "a\nb"->"c"
  // and "a"->"b\nc" stay distinct edges with their own counts (a joined-key form would
  // fold both into one `a\nb\nc` key and merge the counts).
  const nlPosts = [
    { seq: 1, from: "a\nb", to: ["c"], via: [], all: false, text: "", time: "", brief: false, channel: "" },
    { seq: 2, from: "a", to: ["b\nc"], via: [], all: false, text: "", time: "", brief: false, channel: "" },
    { seq: 3, from: "a", to: ["b\nc"], via: [], all: false, text: "", time: "", brief: false, channel: "" },
  ];
  expect(edgesOf(nlPosts)).toEqual([
    { from: "a\nb", to: "c", count: 1, viaAll: false, fresh: false },
    { from: "a", to: "b\nc", count: 2, viaAll: false, fresh: true },
  ]);
  // Duplicate roster names: edgesOf's @all expansion dedups `names` (like the
  // reference's `new Set(namesList)`), so a roster carrying "a" twice adds ONE
  // @all edge to a, not two. The random boards above already pass duplicated
  // lists (NAMES+NAMES, ["a","a"]) through both sides, so this pins the verdict
  // on a fixed board a reader can check by hand: dropping the dedup in
  // production (expanding the raw roster) would double the count here while
  // the scalar reference kept it single.
  const dupRosterPosts = [
    { seq: 1, from: "lead", to: [], via: [], all: true, text: "", time: "", brief: false, channel: "" },
  ];
  expect(edgesOf(dupRosterPosts, true, ["a", "a", "b"])).toEqual([
    { from: "lead", to: "a", count: 1, viaAll: true, fresh: true },
    { from: "lead", to: "b", count: 1, viaAll: true, fresh: true },
  ]);
  // The aggregate @all path (expandAll with no post naming over half the roster)
  // settles viaAll counts as sender-total minus overlaps and mints each viaAll
  // record at its first unnamed touch: rows must still equal the scalar reference
  // byte-for-byte, order included. The 300 random boards above keep to/via at
  // 0-3 names over a 5-name roster, so a board naming none or one member per @all
  // post is the shape that actually takes the aggregate; pin those shapes (and
  // the plain fallback at the gate) on fixed boards, both forms counted below.
  const aggPost = (seq: number, from: string, to: string[], via: string[], all: boolean) => ({
    seq, from, to, via, all, text: "", time: "", brief: false, channel: "",
  });
  const aggCases: [readonly ReturnType<typeof aggPost>[], readonly string[]][] = [
    // Two senders interleaving @all, each naming a different member first.
    [[aggPost(1, "a", ["b"], [], true), aggPost(2, "c", [], ["a"], true), aggPost(3, "a", [], [], true), aggPost(4, "c", ["b"], [], true)], ["a", "b", "c", "d"]],
    // Sender absent from the roster: its @all edges still expand over the roster.
    [[aggPost(1, "ghost", ["b"], [], true), aggPost(2, "ghost", [], [], true)], ["a", "b"]],
    // A member named in every @all post is never touched: no viaAll record for it.
    [[aggPost(1, "a", ["b", "c"], [], true), aggPost(2, "a", ["b"], [], true), aggPost(3, "a", ["b", "c"], [], true)], ["a", "b", "c", "d", "e", "f"]],
    // First touch deferred past a post naming everyone else, then overlapped.
    [[aggPost(1, "a", ["b", "c"], [], true), aggPost(2, "a", [], [], true), aggPost(3, "a", ["b"], [], true)], ["a", "b", "c", "d", "e", "f"]],
    // (Newline-bearing rosters are pinned against literal rows below: the
    // joined-key reference itself would alias them, so it cannot oracle them.)
    // Gate boundary: naming exactly half the roster stays aggregate; over half
    // (counting duplicate mentions) takes the plain per-member pass.
    [[aggPost(1, "a", ["b", "b"], [], true), aggPost(2, "a", ["c"], [], true)], ["a", "b", "c", "d"]],
    [[aggPost(1, "a", ["b", "c"], [], true), aggPost(2, "a", [], [], true)], ["a", "b", "c"]],
    // viaAll record minted before its named counterpart exists (fold order).
    [[aggPost(1, "a", [], [], true), aggPost(2, "a", ["b"], [], false), aggPost(3, "z", ["a"], [], false)], ["a", "b", "c"]],
  ];
  let aggBoards = 0;
  let plainBoards = 0;
  for (const [ps, roster] of aggCases) {
    const deduped = [...new Set(roster)];
    const agg = deduped.length > 0 && !ps.some((p) => p.all && p.to.length + p.via.length > deduped.length / 2);
    if (agg) aggBoards++;
    else plainBoards++;
    expect(edgesOf(ps, true, roster), `aggregate=${agg} roster=${JSON.stringify(roster)}`).toEqual(reference([...ps], true, roster));
  }
  expect(aggBoards).toBe(6);
  expect(plainBoards).toBe(1);
  // Gate-boundary boards: the `> expanded/2` test counts to+via together (with
  // duplicates) on @all posts only, against the deduped roster. Both arms must
  // equal the scalar reference (checked below per board), and the boards are
  // counted per arm so neither the aggregate nor the plain pass is vacuous at
  // the boundary. Odd roster (5): half is 2.5, so naming 2 stays aggregate and
  // 3 goes plain. Even roster (4): naming exactly half stays aggregate.
  const gateCases: [readonly ReturnType<typeof aggPost>[], readonly string[], boolean][] = [
    [[aggPost(1, "a", ["b", "c"], [], true), aggPost(2, "a", [], [], true)], ["a", "b", "c", "d", "e"], true],
    [[aggPost(1, "a", ["b", "c", "d"], [], true), aggPost(2, "a", [], [], true)], ["a", "b", "c", "d", "e"], false],
    // via mentions count toward the gate on the same footing as `to`.
    [[aggPost(1, "a", [], ["b", "c"], true), aggPost(2, "a", [], [], true)], ["a", "b", "c", "d"], true],
    [[aggPost(1, "a", [], ["b", "c", "d"], true), aggPost(2, "a", [], [], true)], ["a", "b", "c", "d"], false],
    // Duplicate mentions count: ["b","b","b"] is 3 mentions, over a 4-roster half.
    [[aggPost(1, "a", ["b", "b", "b"], [], true), aggPost(2, "a", [], [], true)], ["a", "b", "c", "d"], false],
    // A non-@all post naming over half does not trip the gate: the @all counts
    // alone decide, so this board stays on the aggregate arm.
    [[aggPost(1, "a", ["b", "c", "d"], [], false), aggPost(2, "a", [], [], true)], ["a", "b", "c", "d"], true],
    // Empty roster: no expansion either way; the gate reads aggregate=false.
    [[aggPost(1, "a", ["b"], [], true)], [], false],
    // Sender absent from a 2-roster: naming both members (2 > 1) goes plain.
    [[aggPost(1, "ghost", ["a", "b"], [], true), aggPost(2, "ghost", [], [], true)], ["a", "b"], false],
  ];
  let gateAgg = 0;
  let gatePlain = 0;
  for (const [ps, roster, wantAgg] of gateCases) {
    const deduped = [...new Set(roster)];
    const agg = deduped.length > 0 && !ps.some((p) => p.all && p.to.length + p.via.length > deduped.length / 2);
    expect(agg, `gate board roster=${JSON.stringify(roster)}`).toBe(wantAgg);
    if (agg) gateAgg++;
    else gatePlain++;
    expect(edgesOf(ps, true, roster)).toEqual(reference([...ps], true, roster));
  }
  expect(gateAgg).toBe(3);
  expect(gatePlain).toBe(5);
  // Newline-bearing roster under the aggregate, pinned literally (the nlPosts
  // board above is the plain form): "a\nb"'s @all expands over the roster, "a"
  // naming "b\nc" twice (once direct, once folded from its second @all) stays
  // one edge, and the last post's fresh verdict follows calls() per pair.
  const nlAgg = [
    aggPost(1, "a\nb", [], [], true),
    aggPost(2, "a", ["b\nc"], [], true),
    aggPost(3, "a", [], [], true),
  ];
  expect(edgesOf(nlAgg, true, ["a\nb", "a", "b\nc", "z"])).toEqual([
    { from: "a\nb", to: "a", count: 1, viaAll: true, fresh: false },
    { from: "a\nb", to: "b\nc", count: 1, viaAll: true, fresh: false },
    { from: "a\nb", to: "z", count: 1, viaAll: true, fresh: false },
    { from: "a", to: "b\nc", count: 2, viaAll: false, fresh: true },
    { from: "a", to: "a\nb", count: 2, viaAll: true, fresh: true },
    { from: "a", to: "z", count: 2, viaAll: true, fresh: true },
  ]);
});

test("renderSwarmGif sampled frames (>150 posts) draw the stop prefix phases", async () => {
  const { renderSwarmGif } = await import("../server/gif");
  const { DONE, appearanceOrder, calls } = await import("../shared/replay");
  type P = { seq: number; from: string; to: string[]; all: boolean; via: string[]; text: string; time: string; brief: boolean; channel: string };
  const mem = (name: string) => ({
    name, role: "", model: "m", state: "working" as const, last: "", agentId: null, support: false,
    alert: null, provider: "p", native: false, needsYou: false, activity: "", unread: null, channels: null,
  });
  const refPhase = (name: string, prefix: P[]): string | null => {
    let own = -1;
    let called = -1;
    prefix.forEach((p, i) => {
      if (p.from === name) own = i;
      if (calls(p, name)) called = i;
    });
    if (own < 0 && called < 0) return null;
    return called > own ? "working" : DONE.test(prefix[own]?.text ?? "") ? "done" : "waiting";
  };
  // Decode the GIF container into per-frame palette indices (mirrors the writer:
  // 720 wide, palette WORK=3 WAIT=4 else DONE/EDGE=1), as in overview.test.ts.
  const parseFrames = (gif: Uint8Array): Uint8Array[] => {
    let o = 6;
    const packed = gif[o + 4]!;
    o += 7;
    if (packed & 0x80) o += 3 * (1 << ((packed & 7) + 1));
    const frames: Uint8Array[] = [];
    const subs = (): Uint8Array[] => {
      const chunks: Uint8Array[] = [];
      for (;;) {
        const n = gif[o++]!;
        if (!n) break;
        chunks.push(gif.subarray(o, o + n));
        o += n;
      }
      return chunks;
    };
    const exts = () => {
      while (gif[o] === 0x21) {
        const label = gif[o + 1]!;
        o += 2;
        if (label === 0xff) {
          const n = gif[o++]!;
          o += n;
        }
        subs();
      }
    };
    exts();
    while (gif[o] === 0x2c) {
      o++;
      const iw = gif[o + 4]! | (gif[o + 5]! << 8);
      const ih = gif[o + 6]! | (gif[o + 7]! << 8);
      const ipacked = gif[o + 8]!;
      o += 9;
      if (ipacked & 0x80) o += 3 * (1 << ((ipacked & 7) + 1));
      const min = gif[o++]!;
      const chunks = subs();
      const data = new Uint8Array(chunks.reduce((a, c) => a + c.length, 0));
      let p = 0;
      for (const c of chunks) {
        data.set(c, p);
        p += c.length;
      }
      let acc = 0;
      let bits = 0;
      let bp = 0;
      const read = (size: number): number => {
        while (bits < size) {
          if (bp >= data.length) throw new Error("LZW overrun");
          acc |= data[bp++]! << bits;
          bits += 8;
        }
        const v = acc & ((1 << size) - 1);
        acc >>>= size;
        bits -= size;
        return v;
      };
      const clear = 1 << min;
      const eoi = clear + 1;
      let dict: number[][] = [];
      let size = min + 1;
      let prev: number[] | null = null;
      const px = new Uint8Array(iw * ih);
      let np = 0;
      const reset = () => {
        dict = Array.from({ length: clear }, (_, i) => [i]);
        dict[clear] = [];
        dict[eoi] = [];
        size = min + 1;
      };
      reset();
      for (;;) {
        const code = read(size);
        if (code === clear) {
          reset();
          prev = null;
          continue;
        }
        if (code === eoi) break;
        let entry: number[];
        if (code < dict.length && dict[code]?.length) entry = dict[code]!;
        else if (code === dict.length && prev) entry = [...prev, prev[0]!];
        else throw new Error("bad LZW code");
        for (const b of entry) px[np++] = b;
        if (prev) dict.push([...prev, entry[0]!]);
        prev = entry;
        if (dict.length === (1 << size) && size < 12) size++;
      }
      expect(np).toBe(iw * ih);
      frames.push(px);
      exts();
    }
    return frames;
  };
  // 200 posts: frame f is the sampled stop round((f+1)*200/150), not prefix f+1.
  // The ≤150-post byte-hash proof (overview.test.ts) never reaches this stops
  // arithmetic; a sampled frame drawing the wrong prefix (or a phase settled
  // early) passes every frame-count check while showing the wrong board.
  const next = lcg(0x777);
  const rnd = () => next() / 0x80000000;
  const pick = <T,>(arr: readonly T[]): T => arr[Math.floor(rnd() * arr.length)]!;
  const NAMES3 = ["lead", "w1", "w2"];
  const posts: P[] = Array.from({ length: 200 }, (_, i) => ({
    seq: i + 1,
    from: pick(NAMES3),
    to: [pick(NAMES3)],
    via: rnd() < 0.3 ? [pick(NAMES3)] : [],
    all: rnd() < 0.25,
    text: pick(["", "[done] x", "hi"]),
    time: "",
    brief: false,
    channel: "",
  }));
  // Every drawn name appears in post 1, so the layout (appearance order) is the
  // same for the full board and every sampled prefix.
  posts[0] = { ...posts[0]!, from: "lead", to: ["w1", "w2"], via: [], all: false };
  const members = [mem("lead"), mem("w1"), mem("w2")];
  const swarm = { id: "x", source: "paseo" as const, title: "demo", coordinator: "lead", members, posts, controls: [], overview: null, plan: null, narratorPage: null, canSend: false, workspace: "" };
  const drawn = appearanceOrder("lead", posts);
  expect(drawn).toEqual(["lead", "w1", "w2"]);
  const frames = parseFrames(renderSwarmGif(swarm as never));
  expect(frames.length).toBe(150);
  const TOP = 40;
  const NODE_H = 18;
  const ROW_GAP = 56;
  const COLS = 5;
  const WIDTH = 720;
  const NODE_W = 130;
  const pos = new Map(
    drawn.map((n, i) => {
      if (i === 0) return [n, { x: WIDTH / 2, y: TOP + NODE_H }] as const;
      const k = i - 1;
      const col = k % COLS;
      const cell = WIDTH / COLS;
      return [n, { x: cell * col + cell / 2, y: TOP + NODE_H + ROW_GAP * (Math.floor(k / COLS) + 1) + (col % 2) * (ROW_GAP / 4) }] as const;
    }),
  );
  let borders = 0;
  const stops = Array.from({ length: 150 }, (_, i) => Math.round(((i + 1) * 200) / 150));
  expect(stops[0]).toBe(1);
  expect(stops.at(-1)).toBe(200);
  for (let f = 0; f < frames.length; f++) {
    const prefix = posts.slice(0, stops[f]!);
    for (const n of drawn) {
      const at = pos.get(n)!;
      const border = frames[f]![(at.y - NODE_H / 2) * WIDTH + (at.x - NODE_W / 2)]!;
      const ph = refPhase(n, prefix);
      const want = ph === "working" ? 3 : ph === "waiting" ? 4 : 1;
      borders++;
      expect(border, `frame ${f} (stop ${stops[f]}) node ${n} ph=${ph}`).toBe(want);
    }
  }
  expect(borders).toBe(450);
  // Node area (below the title/counter/progress band at y<31, whose "#upto/total"
  // text legitimately differs) must byte-match a per-prefix render: the sampled
  // frame and the one-thread prefix render draw the same nodes and edges.
  const maskedEq = (a: Uint8Array, b: Uint8Array) => {
    if (a.length !== b.length) return false;
    const h = a.length / WIDTH;
    for (let y = 31; y < h; y++) for (let x = 0; x < WIDTH; x++) if (a[y * WIDTH + x] !== b[y * WIDTH + x]) return false;
    return true;
  };
  for (const fi of [0, 49, 99, 149]) {
    const upto = stops[fi]!;
    const pref = parseFrames(renderSwarmGif({ ...swarm, posts: posts.slice(0, upto) } as never));
    expect(maskedEq(frames[fi]!, pref.at(-1)!), `masked stop ${fi} upto=${upto}`).toBe(true);
  }
  // A name first reached only through `via` draws no node (appearanceOrder skips
  // via, as in graph.tsx — pinned literally in replay.test.ts). The borders and
  // masked compares above cannot see that exclusion: both sides render through
  // the same build, so a build that added via shifts both layouts alike and
  // passes. Pin it with a literal height instead: six drawn names (lead + w1..
  // w5) fit one row band (TOP + 2*ROW_GAP + NODE_H); a seventh (the via-only
  // "vg") would add a row. Height is read from the decoded frame size, not from
  // appearanceOrder, so the oracle does not share the code under test.
  const viaPosts: P[] = [
    { seq: 1, from: "lead", to: ["w1", "w2", "w3", "w4", "w5"], via: ["vg"], all: false, text: "hi", time: "", brief: false, channel: "" },
  ];
  const viaSwarm = { ...swarm, members: [...members, mem("w3"), mem("w4"), mem("w5"), mem("vg")], posts: viaPosts };
  const viaFrames = parseFrames(renderSwarmGif(viaSwarm as never));
  expect(viaFrames.length).toBe(1);
  expect(viaFrames[0]!.length / WIDTH).toBe(40 + 56 * 2 + 18);
}, 30_000);

test("parseTime reads padded and multi-space agy stamps, not NaN", async () => {
  const { fmtTime, parseTime } = await import("../client/bits");
  const expected = Date.parse("2026-12-10T10:00:00");
  // A single-space replace made these NaN: fmtTime passed them through raw and
  // fmtSpan(parseTime diff) rendered an empty span for a real board.
  for (const t of ["2026-12-10 10:00:00", "2026-12-10  10:00:00", " 2026-12-10 10:00:00", "2026-12-10\t10:00:00", "2026-12-10T10:00:00"]) {
    expect(parseTime(t)).toBe(expected);
  }
  expect(fmtTime("2026-12-10  10:00:00")).toContain("10:00");
  expect(Number.isNaN(parseTime("garbage"))).toBe(true);
  expect(parseTime("")).toBeNaN();
  // The direct-parse fast path must read exactly what the rewrite path read, on
  // every shape: exotic-whitespace separators, a slash date, and non-date text
  // still take the rewrite (a slash date parses unrewritten, so letting it
  // through would flip NaN to a real instant).
  const legacy = (t: string) => {
    const s = t.trim();
    return Date.parse(s.includes("T") ? s : s.replace(/\s+/, "T"));
  };
  const shapes = [
    "2026-12-10 10:00:00",
    "2026-12-10\t\n10:00:00",
    "2026-12-10 10:00:00",
    "2026-12-10  10:00:00",
    "2026-12-10 10:00:00",
    "2026-12-10 10:00:00",
    "2026-12-10 10:00:00",
    "2026-12-10﻿10:00:00",
    "2026-12-10",
    "2026/12/10 10:00:00",
    "abcd-ef-gh 10:00:00",
    "2026-12-10  garbage",
    "9999-99-99 99:99:99",
    // Years 0000-0099: the space form parses as a legacy date (00xx read as 19xx/20xx:
    // 0099 -> 1999, 0000 -> 2000) while the "T" rewrite is ISO-exact, so the fast
    // path must fall through to the T rewrite — claiming them reads ~1900 years off.
    // 0100 is the boundary just past the exclusion and must still agree either way.
    "0001-01-01 00:00:00",
    "0099-01-01 00:00:00",
    "0099-12-31 23:59:59",
    "0000-06-15 12:00:00",
    "0000-02-29 12:00:00",
    "0069-01-01 00:00:00",
    "0100-01-01 00:00:00",
    "Dec 10 2026",
    "+275760-09-14T00:00:00Z",
    "2026-12-10T10:00:00Z",
    "2026-12-10 10:00:00.123+02:00",
    // Tails the legacy space parser accepts but the "T" rewrite rejects: a
    // one-digit hour, an out-of-range offset (+24:00/+99:00), or a zone word.
    // The fast path must not resurrect them — "2026-12-10 1:00:00" and
    // "2026-12-10 10:00:00+24:00" read finite through Date.parse directly but
    // NaN through the rewrite the fast path claims to skip.
    "2026-12-10 1:00:00",
    "2026-12-10 10:0:00",
    "2026-12-10 10:00:0",
    "2026-12-10 10:00:00+24:00",
    "2026-12-10 10:00:00+99:00",
    "2026-12-10 10:00:00 utc",
    "2026-12-10 10:00:00+02",
    "2026-12-10 10:00:00+23:59",
    "2026-12-10 10:00",
    "2026-12-10 10:00Z",
  ];
  for (const t of shapes) {
    const got = parseTime(t);
    const want = legacy(t);
    expect(Number.isNaN(got) ? Number.isNaN(want) : got === want).toBe(true);
  }
});

test("stash keep returns when the store reports a non-finite length", async () => {
  const { keep, recall } = await import("../client/stash");
  const { z } = await import("zod");
  const schema = z.object({ n: z.number() });
  const data = new Map<string, string>();
  // Infinity length once hung storedKeys forever (the 64-match cap never
  // engages when nothing matches); non-finite reads as unenumerable instead.
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      get length() { return Number.POSITIVE_INFINITY; },
      key: () => null,
      getItem: (k: string) => data.get(k) ?? null,
      setItem: (k: string, v: string) => void data.set(k, v),
      removeItem: (k: string) => void data.delete(k),
    },
  });
  try {
    expect(() => keep("a", { n: 1 })).not.toThrow();
    expect(recall("a", schema)).toEqual({ n: 1 });
  } finally {
    Reflect.deleteProperty(globalThis, "localStorage");
  }
});

test("stash keep bounds the orphan scan when length lies finite-huge", async () => {
  const { keep, recall } = await import("../client/stash");
  const { z } = await import("zod");
  const schema = z.object({ n: z.number() });
  const data = new Map<string, string>();
  let keyCalls = 0;
  // Finite lying length with key() never null spun the full claimed count (the
  // Infinity case above is unenumerable, a huge finite one was not capped).
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      get length() { return 50_000_000; },
      key: (i: number) => { keyCalls++; return "other:" + i; },
      getItem: (k: string) => data.get(k) ?? null,
      setItem: (k: string, v: string) => void data.set(k, v),
      removeItem: (k: string) => void data.delete(k),
    },
  });
  try {
    // Work count, not wall time: a 1s Date.now() budget on a shared runner
    // fails an unchanged build under load and passes a backward-stepped
    // clock however long the scan ran. keep's store work is countable on
    // this machine: key() calls (capped at 4096 in client/stash.ts). The
    // count here is exact, not at-most: length lies finite-huge and key()
    // never returns null or a prefixed key, so the scan runs the full cap
    // (4096) and collects nothing — a narrowed cap (or an early-stop
    // regression) passes an at-most-4096 pin silently, while 4096 pins both
    // the cap and its full run; >0 additionally fails a scan that never ran.
    keep("a", { n: 1 });
    expect(keyCalls).toBe(4096);
    expect(recall("a", schema)).toEqual({ n: 1 });
  } finally {
    Reflect.deleteProperty(globalThis, "localStorage");
  }
});

test("stash keep never throws when the store is blocked (length/removeItem throw)", async () => {
  const { keep, recall } = await import("../client/stash");
  const { z } = await import("zod");
  const schema = z.object({ n: z.number() });
  // Blocked-storage browsers throw SecurityError even on `length` and on removeItem:
  // keep() must swallow both like its get/set guards (poll effect must not throw).
  const blocked = {
    get length(): number {
      throw new Error("SecurityError");
    },
    key: (_i: number) => null,
    getItem: (_k: string) => null,
    setItem: (_k: string, _v: string) => {
      throw new Error("SecurityError");
    },
    removeItem: (_k: string) => {
      throw new Error("SecurityError");
    },
  };
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: blocked });
  try {
    expect(() => keep("a", { n: 1 })).not.toThrow();
    expect(() => keep("a", { pad: "x".repeat(300000) })).not.toThrow();
    expect(recall("a", schema)).toBeUndefined();
  } finally {
    Reflect.deleteProperty(globalThis, "localStorage");
  }
  // removeItem throwing during eviction/oversized-drop must not abort the write path.
  const data = new Map<string, string>([
    ["paseo-swarm:last:a", JSON.stringify({ n: 1 })],
    ["paseo-swarm:last:order", JSON.stringify(["a"])],
  ]);
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      length: data.size,
      key: (i: number) => [...data.keys()][i] ?? null,
      getItem: (k: string) => data.get(k) ?? null,
      setItem: (k: string, v: string) => void data.set(k, v),
      removeItem: (_k: string) => {
        throw new Error("SecurityError");
      },
    },
  });
  try {
    expect(() => keep("a", { pad: "x".repeat(300000) })).not.toThrow();
    // The throw is swallowed per call, not aborting the oversized drop: the
    // order write still lands (empty), and the value whose removal failed is
    // left untouched — never overwritten by the oversized text.
    expect(recall("a", schema)).toEqual({ n: 1 });
    expect(JSON.parse(data.get("paseo-swarm:last:order") ?? "[]")).toEqual([]);
  } finally {
    Reflect.deleteProperty(globalThis, "localStorage");
  }
});

test("memberChannels snapshots roster/control sets: later caller mutation rewrites no history", async () => {
  const { controlOf, memberChannels } = await import("../server/channels");
  // m.stored is caller-owned (members.json parse result, or a poll reusing the array):
  // pushing to it after the sweep must not retroactively change recorded slots, and
  // a control line's `next` array mutated after controlOf must not either.
  const stored = ["docs"];
  const roster = [{ name: "w", role: "worker", stored }];
  const lines = [
    { seq: 1, control: { op: "subscribe", channel: "docs", members: [] as string[], prev: {}, next: {} } },
    { seq: 2, control: null },
  ] as never[];
  const got = memberChannels(lines, roster as never)!;
  expect(got.get("w")).toEqual([["docs"], ["docs"]]);
  stored.push("evil");
  expect(got.get("w")).toEqual([["docs"], ["docs"]]);

  const nextSet = ["release"];
  const ctrl = controlOf({ control: { op: "subscribe", channel: "release", members: ["w"], prev: { w: null }, next: { w: nextSet } } })!;
  const lines2 = [
    { seq: 1, control: ctrl },
    { seq: 2, control: null },
  ] as never[];
  const got2 = memberChannels(lines2, [{ name: "w", role: "worker", stored: null }] as never)!;
  expect(got2.get("w")).toEqual([["release"], ["release"]]);
  nextSet.push("evil");
  expect(got2.get("w")).toEqual([["release"], ["release"]]);
  // Consumer mutation of one returned slot must not rewrite the others: every
  // line shares one `current` set until a control touches it, so slots handed
  // out by reference aliased each other.
  const mutated = got2.get("w")!;
  (mutated[0] as string[]).push("evil");
  expect(got2.get("w")).toEqual([["release", "evil"], ["release"]]);
  expect(mutated[0]).not.toBe(mutated[1]);
  // The empty set aliases too: a length-only copy guard shares the one [] across
  // every pick, so pushing into any slot rewrites the whole history.
  const empty = memberChannels(lines, [{ name: "w", role: "worker", stored: [] }] as never)!;
  const slots = empty.get("w")!;
  expect(slots).toEqual([[], []]);
  expect(slots[0]).not.toBe(slots[1]);
  (slots[0] as string[]).push("evil");
  expect(slots).toEqual([["evil"], []]);
});

test("stash keep survives a store whose key() returns a non-string", async () => {
  // A reentrant/hostile store shim returning a number from key() must read as
  // unenumerable, not throw startsWith into the calling effect.
  const { keep, recall } = await import("../client/stash");
  const { z } = await import("zod");
  const schema = z.object({ n: z.number() });
  const data = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      get length() { return 2; },
      key: (i: number) => (i === 0 ? 42 : "paseo-swarm:last:order"),
      getItem: (k: string) => data.get(k) ?? null,
      setItem: (k: string, v: string) => void data.set(k, v),
      removeItem: (k: string) => void data.delete(k),
    },
  });
  try {
    expect(() => keep("a", { n: 1 })).not.toThrow();
    expect(recall("a", schema)).toEqual({ n: 1 });
  } finally {
    Reflect.deleteProperty(globalThis, "localStorage");
  }
});

test("stash keep reentering from setItem does not orphan the nested key", async () => {
  const { keep, recall } = await import("../client/stash");
  const { z } = await import("zod");
  const schema = z.object({ n: z.number() });
  const data = new Map<string, string>();
  let nested = false;
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      get length() { return data.size; },
      key: (i: number) => [...data.keys()][i] ?? null,
      getItem: (k: string) => data.get(k) ?? null,
      setItem: (k: string, v: string) => {
        data.set(k, v);
        if (!nested && k === "paseo-swarm:last:a") {
          nested = true;
          keep("b", { n: 2 });
        }
      },
      removeItem: (k: string) => void data.delete(k),
    },
  });
  try {
    keep("a", { n: 1 });
    expect(JSON.parse(data.get("paseo-swarm:last:order") ?? "[]")).toEqual(["a", "b"]);
    expect(recall("a", schema)).toEqual({ n: 1 });
    expect(recall("b", schema)).toEqual({ n: 2 });
  } finally {
    Reflect.deleteProperty(globalThis, "localStorage");
  }
});

test("replayStepArm: a delay change under a steady stream fires on the new deadline, each arming a fresh generation", async () => {
  const { replayStepArm } = await import("../client/graph");
  let record: { at: number; scheduledAt: number; delayMs: number } | null = { at: 0, scheduledAt: 1000, delayMs: 800 };
  let fireAt = Infinity;
  const generations: object[] = [];
  for (let now = 1100; now <= 3000; now += 100) {
    const armed = replayStepArm(record, 0, now, 400);
    record = armed.record;
    generations.push(armed.record);
    fireAt = now + armed.timeoutMs;
    if (fireAt <= now + 100) break;
  }
  expect(fireAt).toBe(1500);
  expect(new Set(generations).size).toBe(generations.length);
  expect(record).toEqual({ at: 0, scheduledAt: 1100, delayMs: 400 });
  expect(replayStepArm(null, 2, 5000, 800)).toEqual({ record: { at: 2, scheduledAt: 5000, delayMs: 800 }, timeoutMs: 800 });
  expect(replayStepArm({ at: 0, scheduledAt: 1000, delayMs: 800 }, 0, 5000, 800).timeoutMs).toBe(0);
  expect(replayStepArm({ at: 0, scheduledAt: 1000, delayMs: 800 }, 3, 1100, 800)).toEqual({
    record: { at: 3, scheduledAt: 1100, delayMs: 800 },
    timeoutMs: 800,
  });
});

// Line's count label renders the count verbatim, so a corrupt count must take
// the same sane lane as the bar thickness: Infinity rendered literally
// ("Infinity") and 2.5 rendered as a fractional mention count while thick was
// already clamped. Real counts are whole numbers >= 1 from edgesOf, so the
// label floors finite counts and drops non-finite/sub-2 ones; valid lanes
// render exactly as before (2 -> "2", 1 -> no label).
// Serial: re-registers the shared react/react-native mocks and re-imports
// client/graph; under --concurrent a sibling's mock.module("react") rewrite
// lands between the register and the import, so this file's graph loads
// against the wrong react (proven: frameProps/Line lane fails only under
// --concurrent, pass alone and in the default serial run).
test.serial("Line count label floors finite counts and drops non-finite or sub-2 counts", async () => {
  mock.module("@getpaseo/plugin/client", () => pluginClientStub);
  mock.module("@getpaseo/plugin/client/ui", () => pluginUiStub);
  mock.module("react-native", () => reactNativeStub);
  const { Line } = await import("../client/graph");
  const { createElement } = await import("react");
  const colors = { accent: "#a", foregroundMuted: "#b", foreground: "#f" } as never;
  const labelOf = (count: number, viaAll = false): unknown => {
    const edge = { from: "a", to: "b", count, viaAll, fresh: false } as never;
    const el = createElement(Line as never, { colors, a: { x: 0, y: 0 }, b: { x: 100, y: 0 }, edge } as never) as unknown as {
      type: { type: (p: never) => unknown };
      props: never;
    };
    const tree = el.type.type(el.props) as unknown as {
      props: { children: Array<{ props?: { children?: unknown; style?: { height?: number } } } | null> };
    };
    return tree.props.children[2]?.props?.children ?? null;
  };
  expect(labelOf(1)).toBeNull();
  expect(labelOf(2)).toBe(2);
  expect(labelOf(3)).toBe(3);
  expect(labelOf(2.5)).toBe(2);
  expect(labelOf(1.5)).toBeNull();
  expect(labelOf(Number.POSITIVE_INFINITY)).toBeNull();
  expect(labelOf(Number.NaN)).toBeNull();
  expect(labelOf(0.5)).toBeNull();
  expect(labelOf(3, true)).toBeNull();
});

// Serial with the Line-count lane: both re-register the shared mocks and
// import client/graph across awaits; running either concurrently lets the
// other's mock.module(\"react\") rewrite land mid-import (Line lane reads
// el.type.type undefined). Serial tests run one at a time in declaration
// order, so the pair can never overlap each other's registration window.
test.serial("replayTimeoutDelay clamps timer waits to int32 so pending waits cannot fire at 1 ms", async () => {
  mock.module("@getpaseo/plugin/client", () => pluginClientStub);
  mock.module("@getpaseo/plugin/client/ui", () => pluginUiStub);
  mock.module("react-native", () => reactNativeStub);
  const { replayTimeoutDelay, REPLAY_TIMEOUT_MAX_MS, replayStepArm, replayStepDue } = await import("../client/graph");
  const MAX = REPLAY_TIMEOUT_MAX_MS;
  expect(MAX).toBe(2147483647);
  // Ordinary waits pass through; fractional waits floor (the host timer truncates too).
  expect(replayTimeoutDelay(0)).toBe(0);
  expect(replayTimeoutDelay(800)).toBe(800);
  expect(replayTimeoutDelay(800.9)).toBe(800);
  expect(replayTimeoutDelay(-0)).toBe(0);
  expect(Object.is(replayTimeoutDelay(-0), -0)).toBe(false);
  // Negative and non-finite waits never reach the host unclamped: a host handed
  // Infinity or >2^31-1 fires at 1 ms (TimeoutOverflowWarning), stepping early.
  expect(replayTimeoutDelay(-100)).toBe(0);
  expect(replayTimeoutDelay(Number.NaN)).toBe(MAX);
  expect(replayTimeoutDelay(Number.POSITIVE_INFINITY)).toBe(MAX);
  expect(replayTimeoutDelay(Number.NEGATIVE_INFINITY)).toBe(MAX);
  expect(replayTimeoutDelay(MAX)).toBe(MAX);
  expect(replayTimeoutDelay(MAX + 1)).toBe(MAX);
  expect(replayTimeoutDelay(1e308)).toBe(MAX);
  // Composition ReplayBar relies on: an armed +Infinity (pending) wait clamps to
  // the max armable delay, and the callback's deadline re-check still reads
  // not-due then, so the early (clamped) fire re-arms instead of stepping.
  const armed = replayStepArm(null, 0, 1000, Number.POSITIVE_INFINITY);
  expect(armed.record.delayMs).toBe(Number.POSITIVE_INFINITY);
  expect(replayTimeoutDelay(armed.timeoutMs)).toBe(MAX);
  expect(replayStepDue(armed.record.scheduledAt, armed.record.delayMs, 1000 + MAX, armed.record.delayMs).due).toBe(false);
  // A finite wait past the clamp likewise re-arms the remainder on the clamped
  // fire rather than stepping a full clamp-period early.
  const huge = replayStepArm(null, 0, 1000, MAX + 10000);
  expect(replayTimeoutDelay(huge.record.delayMs)).toBe(MAX);
  const verdict = replayStepDue(huge.record.scheduledAt, huge.record.delayMs, 1000 + MAX, huge.record.delayMs);
  expect(verdict).toEqual({ due: false, remainingMs: 10000 });
  expect(replayStepDue(huge.record.scheduledAt, huge.record.delayMs, 1000 + MAX + 10000, huge.record.delayMs).due).toBe(true);
});

// SIMD-review lane equivalence (auto-fix, test-only): replayStepDue's
// changed-delay lanes (client/graph.tsx) are a second implementation of the
// deadline rule its comments state — a NaN, zero, negative or -Infinity next
// delay is due now, a +Infinity or positive finite next delay arms in full,
// and only an unchanged delay resumes the scheduled deadline. Existing pins
// cover the unchanged Infinity/finite composition above; the changed-delay
// arms were unpinned, so dropping the `!(next > 0)` due guard (arming the
// corrupt delay verbatim) or flipping the past-due comparison passes them.
// The exact {due, remainingMs} pair is the contract ReplayBar arms and
// re-checks against, so every lane compares as integer bits (Object.is per
// field, NaN equal to NaN) against the scalar reference kept whole here.
test("replayStepDue changed-delay lanes equal the scalar deadline reference", async () => {
  const { replayStepDue } = await import("../client/graph");
  const reference = (scheduledAt: number, delayMs: number, now: number, nextDelayMs: number) => {
    if (Number.isNaN(nextDelayMs)) return { due: true, remainingMs: 0 };
    if (nextDelayMs !== delayMs) {
      if (!(nextDelayMs > 0)) return { due: true, remainingMs: 0 };
      return { due: false, remainingMs: nextDelayMs };
    }
    const remainingMs = scheduledAt + delayMs - now;
    return Number.isNaN(remainingMs) || remainingMs <= 0 ? { due: true as const, remainingMs: 0 } : { due: false as const, remainingMs };
  };
  const lanes: [number, number, number, number][] = [
    [1000, 800, 1100, Number.NaN],
    [1000, 800, 1100, 0],
    [1000, 800, 1100, -0],
    [1000, 800, 1100, -5],
    [1000, 800, 1100, Number.NEGATIVE_INFINITY],
    [1000, 800, 1100, Number.POSITIVE_INFINITY],
    [1000, 800, 1100, 400],
    [1000, 800, 1100, 1],
    [1000, 800, 0, 800.5],
    [1000, 0, 1100, 0],
    [1000, Number.NaN, 1100, Number.NaN],
    [1000, Number.POSITIVE_INFINITY, 1100, Number.POSITIVE_INFINITY],
    [1000, 800, 1800, 800],
    [1000, 800, 1801, 800],
    [1000, 800, 1100, 800],
    [Number.NaN, 800, 1000, 800],
    [1000, Number.NaN, 1100, 400],
    [1000, -5, -1000, -5],
    [1e308, 1e308, 0, 1e308],
  ];
  let compared = 0;
  for (const [scheduledAt, delayMs, now, nextDelayMs] of lanes) {
    compared++;
    const got = replayStepDue(scheduledAt, delayMs, now, nextDelayMs);
    const want = reference(scheduledAt, delayMs, now, nextDelayMs);
    const label = `scheduledAt=${scheduledAt} delayMs=${delayMs} now=${now} nextDelayMs=${nextDelayMs}`;
    expect(got.due, label).toBe(want.due);
    expect(Object.is(got.remainingMs, want.remainingMs), label).toBe(true);
  }
  expect(compared).toBe(lanes.length);
  // Non-vacuity: the changed-delay arms really ran (due-now and arm-in-full),
  // not only the unchanged resume lane.
  expect(replayStepDue(1000, 800, 1100, -5)).toEqual({ due: true, remainingMs: 0 });
  expect(replayStepDue(1000, 800, 1100, Number.POSITIVE_INFINITY)).toEqual({ due: false, remainingMs: Number.POSITIVE_INFINITY });
  expect(replayStepDue(1000, 800, 1100, 400)).toEqual({ due: false, remainingMs: 400 });
});

// SIMD-review lane equivalence (auto-fix, test-only): stepDelay's 2-slot cache
// is a second implementation of the uncached scalar form in its own comment.
// The exact integer-ms contract (existing tests assert exact delays) means a
// cache hit must return the uncached result bit-for-bit on every lane: the
// .5 rounding lanes (odd ms gaps at speed 2/3), clamp floors/ceilings,
// overflow from subnormal speeds, NaN gaps, non-finite speeds, and thrash
// past both slots. A speed-blind or rounding-blind cache passes the
// even-division cases above and fails here.
test("stepDelay cached lanes match the uncached reference bit-for-bit", async () => {
  const { stepDelay } = await import("../shared/replay");
  const ref = (prev: string | undefined, next: string | undefined, speed: number): number => {
    if (!Number.isFinite(speed) || speed <= 0) return 50;
    const gap = ((next ? Date.parse(next) : Number.NaN) - (prev ? Date.parse(prev) : Number.NaN)) / speed;
    if (Number.isNaN(gap)) return 50;
    return Math.round(Math.min(10000, Math.max(50, gap)));
  };
  const t0 = "2026-01-01T00:00:00Z";
  const at = (ms: number) => new Date(Date.parse(t0) + ms).toISOString();
  const stamps: (string | undefined)[] = [undefined, "", "garbage", t0, at(1), at(49), at(50), at(51), at(99), at(100), at(101), at(199), at(201), at(4000), at(8000), at(19999), at(20000), at(20001), at(-1), "2026-01-01 00:00:00", "2026-01-01 00:00:04"];
  const speeds = [1, 2, 0.5, 3, 0.1, 10, 1000, 1e-320, 5e-324, Number.MIN_VALUE, Number.EPSILON, 0, -0, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY];
  let total = 0;
  let floor = 0;
  let ceil = 0;
  let mid = 0;
  let fractional = 0;
  let badSpeed = 0;
  let nanGap = 0;
  for (const prev of stamps) {
    for (const next of stamps) {
      for (const speed of speeds) {
        const want = ref(prev, next, speed);
        const got = stepDelay(prev, next, speed);
        expect(Object.is(got, want)).toBe(true);
        expect(Object.is(stepDelay(prev, next, speed), got)).toBe(true);
        total++;
        if (!Number.isFinite(speed) || speed <= 0) badSpeed++;
        else {
          const gap = ((next ? Date.parse(next) : Number.NaN) - (prev ? Date.parse(prev) : Number.NaN)) / speed;
          if (Number.isNaN(gap)) nanGap++;
          else if (gap > 10000 || gap === Number.POSITIVE_INFINITY) ceil++;
          else if (gap < 50) floor++;
          else {
            mid++;
            if (!Number.isInteger(gap)) fractional++;
          }
        }
      }
    }
  }
  expect(total).toBe(7497);
  // Exact lane counts, not >0: a stamps/speeds edit dropping a whole lane
  // (e.g. every fractional gap, or every bad speed) previously passed on
  // the remaining lanes while claiming bit-for-bit coverage of it. The
  // six counts partition total (floor+ceil+mid+badSpeed+nanGap).
  expect(floor).toBe(2272);
  expect(ceil).toBe(793);
  expect(mid).toBe(499);
  expect(fractional).toBe(171);
  expect(badSpeed).toBe(2646);
  expect(nanGap).toBe(1287);
  expect(floor + ceil + mid + badSpeed + nanGap).toBe(total);
  expect(stepDelay(t0, at(201), 2)).toBe(101);
  expect(stepDelay(t0, at(101), 2)).toBe(51);
  expect(stepDelay(t0, at(99), 2)).toBe(50);
  // Result sink: pin the loop value so the JIT cannot delete the call as dead.
  const sink: number[] = [];
  for (const prev of stamps) for (const next of stamps) for (const speed of speeds) sink.push(stepDelay(prev, next, speed));
  expect(sink.length).toBe(total);
  expect(sink[0]).toBe(ref(stamps[0]!, stamps[0]!, speeds[0]!));
  expect(stepDelay(t0, at(19999), 2)).toBe(10000);
  const thrash: [string, string, number, number][] = [
    [t0, at(4000), 1, 4000],
    [t0, at(8000), 1, 8000],
    [t0, at(4000), 2, 2000],
  ];
  for (let round = 0; round < 3; round++) {
    for (const [prev, next, speed, want] of thrash) expect(stepDelay(prev, next, speed)).toBe(want);
  }
});

// Optimization proof, ordered (bench-review section 6): graphSheetNames and
// hiveSheetNames promise first-seen order with the saturation stop at the
// same prefix (client/graph.tsx). A set-only compare passes a reordering
// fault that changes which classes saturate first. Pin order against the
// undeduped walk on unsaturated boards (each case reaches < sat classes, so
// the `out.length >= sat` break never fires) and on one case per lane that
// saturates (sat classes with a tail past the stop), sinked (no bare
// discarded result). The saturated cases pin the stop prefix and lane
// concatenation order at saturation (a fault stopping early or reordering
// lanes fails them). Dropping the stop is output-invisible there — every
// later class is already covered — so an output compare alone cannot see
// it; each saturated case also carries a tail of fresh names and pins the
// work count with a `from`/`name` getter: the stop must return before any
// tail name is even read (the loop-top saturation check precedes the
// visit), so dropping any one break/return restarts characterFor over the
// tail and trips the count. Fresh names (not already-covered probe names)
// are required: characterFor alone cannot tell a stopped walk from one
// that kept visiting covered names, only the read count can.
test("sheet names keep first-seen order vs the undeduped walk", async () => {
  const { graphSheetNames, hiveSheetNames } = await import("../client/graph");
  const { CHARACTERS, characterFor } = await import("../shared/cast");
  const refWalk = (names: readonly string[], coord: string) => {
    const seen = new Set<string>(); const out: string[] = [];
    const sat = CHARACTERS.length + 1;
    for (const n of names) { if (out.length >= sat) break; const c = characterFor(n, coord); if (!seen.has(c)) { seen.add(c); out.push(c); } }
    return out;
  };
  const memb = (ns: string[]) => ns.map((name) => ({ name })) as never;
  const posts = (ns: string[]) => ns.map((from) => ({ from })) as never;
  const sink: string[][] = [];
  const gCases: [string, string[], string[]][] = [["lead", ["lead", "writer", "writer", "checker"], ["writer", "ghost", "lead", "checker", "ghost"]], ["lead", ["writer"], ["a", "b", "a", "c", "b", "writer"]], ["lead", [], ["x"]]];
  for (const [coord, mem, ps] of gCases) {
    const got = graphSheetNames(coord, memb(mem), posts(ps)); sink.push(got);
    expect(got).toEqual(refWalk([coord, ...mem, ...ps], coord));
    expect(new Set(got).size).toBe(got.length);
  }
  const thr = (owners: string[][]) => owners.map((o) => ({ tasks: [{ owners: o }] })) as never;
  const hCases: [string, string[], string[][]][] = [["lead", ["lead", "writer"], [["owner-x"], ["writer", "owner-y", "owner-x"]]], ["lead", ["writer"], [[], ["owner-y"]]]];
  for (const [coord, mem, th] of hCases) {
    const got = hiveSheetNames(coord, memb(mem), thr(th)); sink.push(got);
    expect(got).toEqual(refWalk([coord, ...mem, ...th.flat()], coord));
  }
  // Saturated lanes: probes covering every class (found by the same scan
  // tests/tasks.test.ts uses), coord first, so the walk stops at sat entries
  // and the tail names past it never contribute a class.
  const sat = CHARACTERS.length + 1;
  const probes: string[] = ["lead"];
  const covered = new Set<string>([characterFor("lead", "lead")]);
  for (let i = 0; covered.size < sat && i < 5000; i++) {
    const n = `probe-${i}`;
    const c = characterFor(n, "lead");
    if (!covered.has(c)) { covered.add(c); probes.push(n); }
  }
  expect(covered.size).toBe(sat);
  // Fresh names covering no new class (saturated already), each counted by a
  // getter so the stop's work count is observable: a walk that kept going
  // past saturation would read every tail name's `from`/`name` (and
  // characterFor it) while returning the same out array.
  const fresh = Array.from({ length: 50 }, (_, i) => `tail-${i}`);
  let tailReads = 0;
  const countedMember = (name: string) => ({
    get name() {
      tailReads++;
      return name;
    },
  });
  const countedPost = (name: string) => ({
    get from() {
      tailReads++;
      return name;
    },
  });
  // Owners are bare strings (no getter to count), so the fresh tail is a
  // counted iterable: each pull the walk makes past saturation counts once.
  // for-of pulls one element before the loop-top saturation check runs, so
  // a stop inside the owners loop reads exactly one fresh owner; a stop
  // before the loop (task/thread checks) reads none.
  const freshOwners = () => ({
    [Symbol.iterator]: function* () {
      for (const name of fresh) {
        tailReads++;
        yield name;
      }
    },
  });
  // Saturation inside the members lane: probes saturate, fresh member tail unread.
  tailReads = 0;
  const gotSatG = graphSheetNames(
    "lead",
    [...probes.map((name) => ({ name })), ...fresh.map(countedMember)] as never,
    posts([]),
  );
  sink.push(gotSatG);
  expect(gotSatG).toEqual(refWalk(["lead", ...probes, ...fresh], "lead"));
  expect(gotSatG.length).toBe(sat);
  expect(tailReads).toBe(0);
  // Saturation inside the posts lane: writer + probes saturate, fresh post tail unread.
  tailReads = 0;
  const gotSatGP = graphSheetNames(
    "lead",
    memb(["writer"]),
    [...probes.slice(1).map((name) => ({ from: name })), ...fresh.map(countedPost)] as never,
  );
  sink.push(gotSatGP);
  expect(gotSatGP).toEqual(refWalk(["lead", "writer", ...probes.slice(1), ...fresh], "lead"));
  expect(gotSatGP.length).toBe(sat);
  expect(tailReads).toBe(0);
  // Saturation inside the hive owners lane: writer + all but the last probe
  // put the walk at sat-1; the saturating probe heads a counted owners
  // iterable whose fresh tail the owners-loop check must not pull. The
  // iterator yields the saturating probe first (visited, count 1), then the
  // loop-top check returns before pulling the next fresh owner — so exactly
  // one counted pull; dropping that check pulls all 51. Task/thread-level
  // stops return before the loop is entered (count 0 on the second call).
  tailReads = 0;
  const hiveProbes = probes.slice(1);
  const saturatingOwners = {
    [Symbol.iterator]: function* () {
      tailReads++;
      yield hiveProbes.at(-1)!;
      for (const name of fresh) {
        tailReads++;
        yield name;
      }
    },
  };
  const gotSatH = hiveSheetNames(
    "lead",
    memb(["writer"]),
    [
      {
        tasks: [
          ...hiveProbes.slice(0, -1).map((name) => ({ owners: [name] })),
          { owners: saturatingOwners },
        ],
      },
    ] as never,
  );
  sink.push(gotSatH);
  expect(gotSatH).toEqual(refWalk(["lead", "writer", ...hiveProbes, ...fresh], "lead"));
  expect(gotSatH.length).toBe(sat);
  // Two pulls on the unmodified walk: the saturating probe, then the first
  // fresh owner pulled by for-of before its loop-top check returns (a
  // dropped check pulls all 51 — the fault run above). The fresh pull is
  // the iterator protocol's cost, charged to neither side's verdict.
  expect(tailReads).toBe(2);
  tailReads = 0;
  const gotSatH2 = hiveSheetNames(
    "lead",
    memb(["writer"]),
    [
      { tasks: hiveProbes.map((name) => ({ owners: [name] })) },
      { tasks: [{ owners: freshOwners() }] },
    ] as never,
  );
  sink.push(gotSatH2);
  expect(gotSatH2).toEqual(refWalk(["lead", "writer", ...hiveProbes, ...fresh], "lead"));
  expect(gotSatH2.length).toBe(sat);
  expect(tailReads).toBe(0);
  expect(sink.flat().length).toBeGreaterThan(0);
});

test("client teardown claimed before the first cleanup runs: synchronous re-entry shares one run", async () => {
  const { default: contribute } = await import("../index.client");
  const runs: string[] = [];
  let nested: Promise<void> | null = null;
  let cleanupRef: (() => Promise<void>) | null = null;
  const reg = (id: string) => () => {
    runs.push(id);
    if (id.startsWith("screen:swarms") && cleanupRef) nested = cleanupRef();
    return Promise.resolve();
  };
  const client = {
    addScreen: (c: { id: string }) => reg(`screen:${c.id}`),
    addSidebarHeaderItem: (c: { id: string }) => reg(`side:${c.id}`),
    addCommandCenterItem: (c: { id: string }) => reg(`cmd:${c.id}`),
  };
  cleanupRef = contribute(client as never) as () => Promise<void>;
  const first = cleanupRef();
  await first;
  expect(nested !== null).toBe(true);
  expect((nested as unknown as Promise<void>)).toBe(first);
  await nested!;
  expect(runs).toHaveLength(4);
  const boom = new Error("boom");
  const runs2: string[] = [];
  const client2 = {
    addScreen: (c: { id: string }) => async () => {
      runs2.push(`screen:${c.id}`);
      if (c.id === "swarms") throw boom;
    },
    addSidebarHeaderItem: (c: { id: string }) => async () => {
      runs2.push(`side:${c.id}`);
    },
    addCommandCenterItem: (c: { id: string }) => async () => {
      runs2.push(`cmd:${c.id}`);
    },
  };
  const cleanup2 = contribute(client2 as never) as () => Promise<void>;
  await expect(cleanup2()).rejects.toBe(boom);
  expect(runs2).toHaveLength(4);
  await expect(cleanup2()).rejects.toBe(boom);
  expect(runs2).toHaveLength(4);
});

// Concurrency: a frame echoing READY on every DATA_UPDATE must not recurse
// READY -> send -> DATA_UPDATE -> READY to a stack overflow. The mid-post READY
// defers its re-post to the outermost send's settle (one replay, under
// `replaying` so the replay's own echo re-arms nothing). Isolated harness:
// the committed timeline test's hook renders+flushes on every post, which
// would recurse through the harness itself, not through the READY handler.
// Serial: registers its own closure-capturing react + ui mocks (frameProps
// lives in this test's closure); a concurrent sibling registering the same
// mock.module("react") between here and the dynamic import below swaps the
// registry, so NarratorPage renders under the sibling's hooks and frameProps
// stays null (proven under --concurrent; passes serially).
test.serial("narrator: a READY echoed during a DATA_UPDATE post defers instead of recursing", async () => {
  const effects: (() => void)[] = [];
  const layouts: (() => void)[] = [];
  const slots: unknown[] = [];
  let slot = 0;
  const noopHook = () => undefined;
  // Spread real react (hermes lane): identity `memo` poisons the cached
  // client/graph module for later first-imports in this process — graph's
  // memo'd Line loses its {type} wrapper and a later Line lane reads
  // el.type.type undefined in any test order. Real memo stays correct.
  const RealReact = createRequire(import.meta.url)("../node_modules/react/index.js") as Record<string, unknown>;
  mock.module("react", () => ({
    ...RealReact,
    createContext: () => ({ Provider: () => null, Consumer: () => null }),
    useContext: () => null,
    useState: (v: unknown) => [typeof v === "function" ? (v as () => unknown)() : v, () => {}],
    useReducer: (_r: unknown, v: unknown) => [v, () => {}],
    useSyncExternalStore: () => undefined,
    useId: () => ":r0:",
    useTransition: () => [false, (fn: () => void) => fn()],
    useDeferredValue: (v: unknown) => v,
    useImperativeHandle: noopHook,
    useDebugValue: noopHook,
    startTransition: (fn: () => void) => fn(),
    lazy: () => () => null,
    forwardRef: (fn: unknown) => fn,
    Fragment: Symbol.for("react.fragment"),
    StrictMode: Symbol.for("react.strict_mode"),
    Suspense: Symbol.for("react.suspense"),
    useRef: (init: unknown) => {
      const i = slot++;
      if (slots[i] === undefined) slots[i] = { current: init };
      return slots[i];
    },
    useMemo: (fn: () => unknown, deps: unknown[]) => {
      const i = slot++;
      const cur = slots[i] as { deps: unknown[]; val: unknown } | undefined;
      if (cur && cur.deps.length === deps.length && cur.deps.every((d, j) => Object.is(d, deps[j]))) return cur.val;
      const v = fn();
      slots[i] = { deps: [...deps], val: v };
      return v;
    },
    useCallback: (fn: () => unknown) => fn,
    useEffect: (fn: () => void) => { effects.push(fn); },
    useLayoutEffect: (fn: () => void) => { layouts.push(fn); },
  }));
  mock.module("react/jsx-runtime", () => ({ jsx: (t: unknown, p: unknown) => ({ type: t, props: p }), jsxs: (t: unknown, p: unknown) => ({ type: t, props: p }), Fragment: Symbol.for("react.fragment") }));
  let frameProps: { onMessage?: (m: unknown) => void; ref?: { current: unknown } } | null = null;
  const posted: { type: string }[] = [];
  let echo: (() => void) | null = null;
  const handle = {
    postMessage(m: { type: string }) {
      posted.push(m);
      const r = echo;
      echo = null;
      if (r) r();
    },
  };
  mock.module("@getpaseo/plugin/client/ui", () => ({
    FlatList: () => null,
    Markdown: () => null,
    ScrollView: () => null,
    HtmlFrame: (props: NonNullable<typeof frameProps> & { ref: { current: unknown } }) => { frameProps = props; if (props.ref) props.ref.current = handle; return null; },
  }));
  const { NarratorPage: NarratorPageMemo } = await import(`../client/narrator?readyecho=${Date.now()}${Math.random()}`);
  // Real memo wraps NarratorPage: unwrap to the inner function (hermes lane).
  const NarratorPage = ((NarratorPageMemo as unknown as { type?: unknown }).type ?? NarratorPageMemo) as typeof NarratorPageMemo;
  const colors = { surface0: "s0", foreground: "fg", surface1: "s1", border: "b", accent: "a1", accentForeground: "af", surface2: "s2", foregroundMuted: "fm", statusDanger: "d" } as never;
  const ov = (headline: string) => ({ asOfSeq: 3, updatedAt: "", headline, goal: null, runningSummary: "", phase: null, attention: [], workstreams: [], threads: [], milestones: [], risks: [], feedbackAck: "", stale: false }) as never;
  const mk = (headline: string) => ({ narratorPage: "<p>hi</p>", overview: ov(headline), members: [], posts: [], controls: [], coordinator: "c" }) as never;
  const render = (props: Record<string, unknown>) => {
    slot = 0;
    const el = (NarratorPage as (p: Record<string, unknown>) => { type: (p: never) => unknown; props: never } | null)(props);
    if (el && typeof el.type === "function") el.type(el.props);
  };
  const flush = () => { for (const fn of layouts.splice(0)) fn(); for (const fn of effects.splice(0)) fn(); };
  render({ colors, swarm: mk("v1"), onAction: () => {}, onFail: () => {} });
  flush();
  frameProps!.onMessage!({ type: "READY" });
  expect(posted.map((p) => p.type)).toEqual(["DATA_UPDATE", "THEME"]);
  // Echo READY once, reentrantly, during the next DATA_UPDATE post: bounded.
  posted.length = 0;
  echo = () => { frameProps!.onMessage!({ type: "READY" }); };
  frameProps!.onMessage!({ type: "READY" });
  expect(posted.map((p) => p.type)).toEqual(["DATA_UPDATE", "THEME", "DATA_UPDATE"]);
  // Persistent echo on every post: one replay per READY, never a stack overflow.
  let persistent = true;
  const persistentEcho = () => { if (persistent) { echo = persistentEcho; frameProps!.onMessage!({ type: "READY" }); } };
  echo = persistentEcho;
  posted.length = 0;
  let threw = "";
  try { frameProps!.onMessage!({ type: "READY" }); } catch (e) { threw = String(e); }
  persistent = false;
  echo = null;
  expect(threw).toBe("");
  expect(posted.map((p) => p.type)).toEqual(["DATA_UPDATE", "THEME", "DATA_UPDATE", "THEME"]);
});

// Concurrency: a READY echoed reentrantly during a THEME-only post (the passive
// theme effect, no DATA_UPDATE in flight) sets deferringReady, but only `send`
// drains it. The deferred replay must also run when the outermost post was the
// THEME post itself, or the reloaded frame keeps its stale embedded snapshot
// (sent was invalidated) until an unrelated payload commit.
// Serial for the same shared-mock-registry race as the DATA_UPDATE READY
// lane above: this test's react/ui mocks are closure-bound to its own
// frameProps, and --concurrent lets a sibling's registration win the import.
test.serial("narrator: a READY echoed during a THEME post defers and replays after the THEME settles", async () => {
  type DepFn = (fn: () => void, deps?: unknown[]) => void;
  const effects: { fn: () => void; deps?: unknown[] | undefined }[] = [];
  const layouts: { fn: () => void; deps?: unknown[] | undefined }[] = [];
  const effectSlots: { deps?: unknown[] | undefined }[] = [];
  const slots: unknown[] = [];
  let slot = 0;
  let effSlot = 0;
  let cbSlot = 0;
  const cbCache: { deps?: unknown[] | undefined; fn: unknown }[] = [];
  const noopHook = () => undefined;
  const eff = (list: typeof effects): DepFn => (fn, deps) => {
    const i = effSlot++;
    const cur = effectSlots[i];
    if (cur && deps && cur.deps && cur.deps.length === deps.length && cur.deps.every((d, j) => Object.is(d, deps[j]))) return;
    effectSlots[i] = { deps: deps ? [...deps] : undefined };
    list.push({ fn, deps });
  };
  // Spread real react (hermes lane): identity `memo` poisons cached
  // client/graph (memo'd Line) for later first-imports in this process.
  const RealReact = createRequire(import.meta.url)("../node_modules/react/index.js") as Record<string, unknown>;
  mock.module("react", () => ({
    ...RealReact,
    createContext: () => ({ Provider: () => null, Consumer: () => null }),
    useContext: () => null,
    useState: (v: unknown) => [typeof v === "function" ? (v as () => unknown)() : v, () => {}],
    useReducer: (_r: unknown, v: unknown) => [v, () => {}],
    useSyncExternalStore: () => undefined,
    useId: () => ":r0:",
    useTransition: () => [false, (fn: () => void) => fn()],
    useDeferredValue: (v: unknown) => v,
    useImperativeHandle: noopHook,
    useDebugValue: noopHook,
    startTransition: (fn: () => void) => fn(),
    lazy: () => () => null,
    forwardRef: (fn: unknown) => fn,
    Fragment: Symbol.for("react.fragment"),
    StrictMode: Symbol.for("react.strict_mode"),
    Suspense: Symbol.for("react.suspense"),
    useRef: (init: unknown) => {
      const i = slot++;
      if (slots[i] === undefined) slots[i] = { current: init };
      return slots[i];
    },
    useMemo: (fn: () => unknown, deps: unknown[]) => {
      const i = slot++;
      const cur = slots[i] as { deps: unknown[]; val: unknown } | undefined;
      if (cur && cur.deps.length === deps.length && cur.deps.every((d, j) => Object.is(d, deps[j]))) return cur.val;
      const v = fn();
      slots[i] = { deps: [...deps], val: v };
      return v;
    },
    useCallback: (fn: () => unknown, deps?: unknown[]) => { const i = cbSlot++; const cur = cbCache[i]; if (cur && deps && cur.deps && cur.deps.length === deps.length && cur.deps.every((d, j) => Object.is(d, deps[j]))) return cur.fn; cbCache[i] = { deps: deps ? [...deps] : undefined, fn }; return fn; },
    useEffect: eff(effects),
    useLayoutEffect: eff(layouts),
  }));
  mock.module("react/jsx-runtime", () => ({ jsx: (t: unknown, p: unknown) => ({ type: t, props: p }), jsxs: (t: unknown, p: unknown) => ({ type: t, props: p }), Fragment: Symbol.for("react.fragment") }));
  let frameProps: { onMessage?: (m: unknown) => void; ref?: { current: unknown } } | null = null;
  const posted: { type: string }[] = [];
  let echo: (() => void) | null = null;
  const handle = {
    postMessage(m: { type: string }) {
      posted.push(m);
      const r = echo;
      echo = null;
      if (r) r();
    },
  };
  mock.module("@getpaseo/plugin/client/ui", () => ({
    FlatList: () => null,
    Markdown: () => null,
    ScrollView: () => null,
    HtmlFrame: (props: NonNullable<typeof frameProps> & { ref: { current: unknown } }) => { frameProps = props; if (props.ref) props.ref.current = handle; return null; },
  }));
  const { NarratorPage: NarratorPageMemo } = await import(`../client/narrator?themeecho=${Date.now()}${Math.random()}`);
  // Real memo wraps NarratorPage: unwrap to the inner function (hermes lane).
  const NarratorPage = ((NarratorPageMemo as unknown as { type?: unknown }).type ?? NarratorPageMemo) as typeof NarratorPageMemo;
  const base = { surface0: "s0", foreground: "fg", surface1: "s1", border: "b", accent: "a1", accentForeground: "af", surface2: "s2", foregroundMuted: "fm", statusDanger: "d" };
  const colors1 = base as never;
  const colors2 = { ...base, foreground: "fg2" } as never;
  const ov = (headline: string) => ({ asOfSeq: 3, updatedAt: "", headline, goal: null, runningSummary: "", phase: null, attention: [], workstreams: [], threads: [], milestones: [], risks: [], feedbackAck: "", stale: false }) as never;
  const swarm1 = { narratorPage: "<p>hi</p>", overview: ov("v1"), members: [], posts: [], controls: [], coordinator: "c" } as never;
  const render = (props: Record<string, unknown>) => {
    slot = 0;
    effSlot = 0;
    cbSlot = 0;
    const el = (NarratorPage as (p: Record<string, unknown>) => { type: (p: never) => unknown; props: never } | null)(props);
    if (el && typeof el.type === "function") el.type(el.props);
  };
  const flush = () => { for (const e of layouts.splice(0)) e.fn(); for (const e of effects.splice(0)) e.fn(); };
  render({ colors: colors1, swarm: swarm1, onAction: () => {}, onFail: () => {} });
  flush();
  frameProps!.onMessage!({ type: "READY" });
  expect(posted.map((p) => p.type)).toEqual(["DATA_UPDATE", "THEME"]);
  // Colors-only commit (same swarm identity): commit effect does not re-send
  // (deps [page, payload, send]), only the passive sendTheme effect posts.
  // Echo READY reentrantly during that THEME post: the handler invalidates
  // sent/sentTheme and defers; the settle must replay one DATA_UPDATE+THEME.
  posted.length = 0;
  echo = () => { frameProps!.onMessage!({ type: "READY" }); };
  render({ colors: colors2, swarm: swarm1, onAction: () => {}, onFail: () => {} });
  flush();
  expect(posted.map((p) => p.type)).toEqual(["THEME", "DATA_UPDATE", "THEME"]);
  // Persistent echo on the THEME-only path: one replay per READY, no recursion.
  let persistent = true;
  const persistentEcho = () => { if (persistent) { echo = persistentEcho; frameProps!.onMessage!({ type: "READY" }); } };
  echo = persistentEcho;
  posted.length = 0;
  let threw = "";
  try { render({ colors: colors1, swarm: swarm1, onAction: () => {}, onFail: () => {} }); flush(); } catch (e) { threw = String(e); }
  persistent = false;
  echo = null;
  expect(threw).toBe("");
  expect(posted.map((p) => p.type)).toEqual(["THEME", "DATA_UPDATE", "THEME"]);
});

// SIMD-review lane equivalence (auto-fix, test-only): firstLine160 is the
// hand-walked form of the "first line, 160 units, no split pair" scalar rule
// in its comment. The loop (not a one-strip) is the lane that matters: two
// high surrogates at the cut survive a single strip as a lone surrogate.
// Driven through onError/onMessage ERROR, the only consumers, with the
// fallbacks (`|| e.type`, `|| "script error"`) pinned on the empty lanes.
// Serial for the same shared-mock-registry race: closure-bound react/ui
// mocks plus a cache-busted narrator import spanning an await; a concurrent
// sibling's mock.module("react") rewrite wins the import and frameProps
// stays null (proven under --concurrent across seeds).
test.serial("narrator error cap: first-line 160 walk strips every trailing high surrogate", async () => {
  const effects: (() => void)[] = [];
  const layouts: (() => void)[] = [];
  const slots: unknown[] = [];
  let slot = 0;
  const noopHook = () => undefined;
  // Spread real react (hermes lane): identity `memo` poisons the cached
  // client/graph module for later first-imports in this process — graph's
  // memo'd Line loses its {type} wrapper and a later Line lane reads
  // el.type.type undefined in any test order. Real memo stays correct.
  const RealReact = createRequire(import.meta.url)("../node_modules/react/index.js") as Record<string, unknown>;
  mock.module("react", () => ({
    ...RealReact,
    createContext: () => ({ Provider: () => null, Consumer: () => null }),
    useContext: () => null,
    useState: (v: unknown) => [typeof v === "function" ? (v as () => unknown)() : v, () => {}],
    useReducer: (_r: unknown, v: unknown) => [v, () => {}],
    useSyncExternalStore: () => undefined,
    useId: () => ":r0:",
    useTransition: () => [false, (fn: () => void) => fn()],
    useDeferredValue: (v: unknown) => v,
    useImperativeHandle: noopHook,
    useDebugValue: noopHook,
    startTransition: (fn: () => void) => fn(),
    lazy: () => () => null,
    forwardRef: (fn: unknown) => fn,
    Fragment: Symbol.for("react.fragment"),
    StrictMode: Symbol.for("react.strict_mode"),
    Suspense: Symbol.for("react.suspense"),
    useRef: (init: unknown) => {
      const i = slot++;
      if (slots[i] === undefined) slots[i] = { current: init };
      return slots[i];
    },
    useMemo: (fn: () => unknown, deps: unknown[]) => {
      const i = slot++;
      const cur = slots[i] as { deps: unknown[]; val: unknown } | undefined;
      if (cur && cur.deps.length === deps.length && cur.deps.every((d, j) => Object.is(d, deps[j]))) return cur.val;
      const v = fn();
      slots[i] = { deps: [...deps], val: v };
      return v;
    },
    useCallback: (fn: () => unknown) => fn,
    useEffect: (fn: () => void) => { effects.push(fn); },
    useLayoutEffect: (fn: () => void) => { layouts.push(fn); },
  }));
  mock.module("react/jsx-runtime", () => ({ jsx: (t: unknown, p: unknown) => ({ type: t, props: p }), jsxs: (t: unknown, p: unknown) => ({ type: t, props: p }), Fragment: Symbol.for("react.fragment") }));
  let frameProps: { onMessage?: (m: unknown) => void; onError?: (e: { type: string; message: string }) => void; ref?: { current: unknown } } | null = null;
  const handle = { postMessage: () => {} };
  mock.module("@getpaseo/plugin/client/ui", () => ({
    FlatList: () => null,
    Markdown: () => null,
    ScrollView: () => null,
    HtmlFrame: (props: NonNullable<typeof frameProps> & { ref: { current: unknown } }) => { frameProps = props; if (props.ref) props.ref.current = handle; return null; },
  }));
  const { NarratorPage: NarratorPageMemo } = await import(`../client/narrator?errcap=${Date.now()}${Math.random()}`);
  // Real memo wraps NarratorPage: unwrap to the inner function (hermes lane).
  const NarratorPage = ((NarratorPageMemo as unknown as { type?: unknown }).type ?? NarratorPageMemo) as typeof NarratorPageMemo;
  const colors = { surface0: "s0", foreground: "fg", surface1: "s1", border: "b", accent: "a1", accentForeground: "af", surface2: "s2", foregroundMuted: "fm", statusDanger: "d" } as never;
  const ov = (headline: string) => ({ asOfSeq: 3, updatedAt: "", headline, goal: null, runningSummary: "", phase: null, attention: [], workstreams: [], threads: [], milestones: [], risks: [], feedbackAck: "", stale: false }) as never;
  const swarm = { narratorPage: "<p>hi</p>", overview: ov("v1"), members: [], posts: [], controls: [], coordinator: "c" } as never;
  const reasons: string[] = [];
  const render = (props: Record<string, unknown>) => {
    slot = 0;
    const el = (NarratorPage as (p: Record<string, unknown>) => { type: (p: never) => unknown; props: never } | null)(props);
    if (el && typeof el.type === "function") el.type(el.props);
  };
  render({ colors, swarm, onAction: () => {}, onFail: (r: string) => reasons.push(r) });
  for (const fn of layouts.splice(0)) fn();
  for (const fn of effects.splice(0)) fn();
  const hi = "\uD800";
  const lo = "\uDC00";
  const cases: [string, string][] = [
    ["boom", "boom"],
    ["boom\nsecond line", "boom"],
    ["", "script"],
    ["\nsecond", "script"],
  ];
  for (const [message, want] of cases) {
    reasons.length = 0;
    frameProps!.onError!({ type: "script", message });
    expect(reasons).toEqual([want]);
  }
  reasons.length = 0;
  frameProps!.onError!({ type: "load", message: "" });
  expect(reasons).toEqual(["load"]);
  reasons.length = 0;
  frameProps!.onError!({ type: "other", message: "boom" });
  expect(reasons).toEqual([]);
  const capped: [string, string, number][] = [
    ["a".repeat(200), "a".repeat(160), 160],
    [`${"a".repeat(159)}${hi}`, "a".repeat(159), 159],
    [`${"a".repeat(158)}${hi}${hi}`, "a".repeat(158), 158],
    [`${"a".repeat(158)}${hi}${hi}${lo}`, "a".repeat(158), 158],
    [`${"a".repeat(158)}${hi}${lo}`, `${"a".repeat(158)}${hi}${lo}`, 160],
    [`${"a".repeat(159)}${lo}`, `${"a".repeat(159)}${lo}`, 160],
    [`ab${hi}`, "ab", 2],
    [hi, "", 0],
    [`${"a".repeat(200)}\nboom`, "a".repeat(160), 160],
  ];
  for (const [message, want, len] of capped) {
    reasons.length = 0;
    frameProps!.onError!({ type: "script", message });
    if (want === "") expect(reasons).toEqual(["script"]);
    else expect(reasons).toEqual([want]);
    expect(want).toHaveLength(len);
  }
  reasons.length = 0;
  frameProps!.onMessage!({ type: "ERROR", message: "" });
  expect(reasons).toEqual(["script error"]);
  reasons.length = 0;
  frameProps!.onMessage!({ type: "ERROR", message: `x\n${"y".repeat(200)}` });
  expect(reasons).toEqual(["x"]);
  reasons.length = 0;
  frameProps!.onMessage!({ type: "ERROR", message: 42 });
  expect(reasons).toEqual(["script error"]);
});

// SIMD-review lane equivalence (auto-fix, test-only): the absent-onFeedback
// lane of the memo comparator, unpinned by the render.test cases (whose base
// always carries onFeedback): both-absent must compare equal so a page with
// no feedback handler does not re-render on every callback-only commit.
// Serial: imports client/narrator across an await while siblings rewrite
// the react/ui mocks this lane's module graph resolves; keep it out of the
// concurrent pool with the other narrator mock lanes above.
test.serial("narratorPagePropsEqual: both-absent onFeedback lane compares equal", async () => {
  const { narratorPagePropsEqual } = await import(`../client/narrator?propslane=${Date.now()}${Math.random()}`);
  const colors = { surface0: "s0" } as never;
  const swarm = { coordinator: "c" } as never;
  const base = { colors, swarm, onAction: () => {}, onFail: () => {} };
  expect(narratorPagePropsEqual(base, { ...base })).toBe(true);
  expect(narratorPagePropsEqual(base, { ...base, onAction: () => {}, onFail: () => {} })).toBe(true);
  expect(narratorPagePropsEqual(base, { ...base, onFeedback: () => {} })).toBe(false);
  expect(narratorPagePropsEqual({ ...base, onFeedback: () => {} }, base)).toBe(false);
  expect(narratorPagePropsEqual({ ...base, onFeedback: () => {} }, { ...base, onFeedback: () => {} })).toBe(true);
  expect(narratorPagePropsEqual(base, { ...base, swarm: { coordinator: "c" } as never })).toBe(false);
  expect(narratorPagePropsEqual(base, { ...base, colors: { surface0: "s0" } as never })).toBe(false);
});

// SIMD-review lane equivalence (auto-fix, test-only): lint-lines.sh refusal
// lanes beside the byte cap (preload.test pins 400/401 and the art prune).
// A lane that stops refusing decides on a partial tree while printing
// "checked": dangling source links, a GATE_DIR shape find cannot pin, and a
// non-regular server/art.ts under the exact-path prune. The empty GATE_DIR
// defaults to .gate (the `${GATE_DIR:-.gate}` form), pinned as passing.
test("lint:lines refusal lanes: dangling link, GATE_DIR shape, art.ts symlink", async () => {
  const { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { scratchRoot } = await import("./scratch");
  const repoRoot = join(import.meta.dir, "..");
  const dir = scratchRoot("lint-lines-lanes-");
  const baseEnv = { ...process.env };
  try {
    mkdirSync(join(dir, "scripts"), { recursive: true });
    mkdirSync(join(dir, "tests"), { recursive: true });
    mkdirSync(join(dir, "server"), { recursive: true });
    writeFileSync(join(dir, "package.json"), "{}\n");
    writeFileSync(join(dir, ".tool-versions"), `bun ${Bun.version}\n`);
    writeFileSync(join(dir, "scripts", "lint-lines.sh"), readFileSync(join(repoRoot, "scripts", "lint-lines.sh"), "utf8"));
    writeFileSync(join(dir, "ok.ts"), "é".repeat(200) + "\n");
    const run = async (gateDir?: string) => {
      const proc = Bun.spawn(["bash", "scripts/lint-lines.sh"], {
        cwd: dir,
        stdout: "pipe",
        stderr: "pipe",
        env: gateDir === undefined ? baseEnv : { ...baseEnv, GATE_DIR: gateDir },
      });
      const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
      return { code, out, err };
    };
    expect((await run()).code).toBe(0);
    writeFileSync(join(dir, "mb.ts"), "é".repeat(201) + "\n");
    const over = await run();
    expect(over.code).toBe(1);
    expect(over.err).toContain("mb.ts:1: 402 bytes (cap 400)");
    rmSync(join(dir, "mb.ts"));
    symlinkSync("nope.ts", join(dir, "dangle.ts"));
    const dangling = await run();
    expect(dangling.code).toBe(1);
    expect(dangling.err).toContain("dangle.ts is a dangling symlink");
    rmSync(join(dir, "dangle.ts"));
    for (const shape of [".", "..", "./x", "x/", "a/b", "a b"]) {
      const refused = await run(shape);
      expect(refused.code, shape).toBe(1);
      expect(refused.err, shape).toContain("is not a single directory name");
    }
    expect((await run("")).code).toBe(0);
    symlinkSync("../ok.ts", join(dir, "server", "art.ts"));
    const art = await run();
    expect(art.code).toBe(1);
    expect(art.err).toContain("server/art.ts is not a regular file");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Benchmark-verdict lane (auto-fix): lint-shell GATE_DIR prune rides
// find -path, so a glob shape does not pin one directory: GATE_DIR s*
// pruned ./scripts wholesale and passed "1 scripts checked" over a
// 6-script tree. Refuse glob metacharacters; default still checks all.
test("lint:shell refuses glob GATE_DIR shapes find -path cannot pin", async () => {
  const { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { scratchRoot } = await import("./scratch");
  const repoRoot = join(import.meta.dir, "..");
  const dir = scratchRoot("lint-shell-gate-");
  const fakeBin = join(dir, "..", `lint-shell-gate-bin-${process.pid}`);
  try {
    mkdirSync(join(dir, "scripts"), { recursive: true });
    mkdirSync(join(dir, "tests"), { recursive: true });
    writeFileSync(join(dir, "package.json"), "{}\n");
    writeFileSync(join(dir, ".tool-versions"), `bun ${Bun.version}\n`);
    writeFileSync(join(dir, "scripts", "lint-shell.sh"), readFileSync(join(repoRoot, "scripts", "lint-shell.sh"), "utf8"));
    writeFileSync(join(dir, "scripts", "ok.sh"), "#!/bin/sh\necho ok\n");
    mkdirSync(fakeBin, { recursive: true });
    const fake = join(fakeBin, "shellcheck");
    writeFileSync(fake, "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then printf 'ShellCheck - x\\nversion: 0.10.0\\n'; exit 0; fi\necho checked:$@\n");
    chmodSync(fake, 0o755);
    const pathEnv = `${fakeBin}:${process.env.PATH ?? ""}`;
    const run = async (gateDir: string) => {
      const proc = Bun.spawn(["bash", "scripts/lint-shell.sh"], {
        cwd: dir,
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, PATH: pathEnv, GATE_DIR: gateDir },
      });
      const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
      return { code, out, err };
    };
    for (const shape of ["s*", "?", "a[b", ".gate"]) {
      const got = await run(shape);
      if (shape === ".gate") {
        expect(got.code, shape).toBe(0);
        expect(got.out, shape).toContain("scripts/lint-shell.sh");
        expect(got.out, shape).toContain("scripts/ok.sh");
      } else {
        expect(got.code, shape).toBe(1);
        expect(got.err, shape).toContain("is not a single directory name");
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(fakeBin, { recursive: true, force: true });
  }
});

// SIMD-review lane equivalence (auto-fix, test-only): fittedText's tail lane
// (keep the last 4 glyphs past the fit budget) is the only lane the node
// budget (15 chars) and title budget (72 chars) reach in renderSwarmGif; the
// small-budget prefix lane never ships. Names differing only in the kept
// tail must render differently, and the whole GIF bytes are pinned, so a
// tail drift (slice(-3), prefix-only fit) changes the hash while frame
// counts and delays still pass.
test("gif fitted names keep the tail lane byte-exact", async () => {
  const { renderSwarmGif } = await import("../server/gif");
  const { createHash } = await import("node:crypto");
  const post = (seq: number, from: string, to: string[]) => ({ seq, from, to, all: false, via: [], text: "", time: "", brief: false, channel: "" });
  const swarm = (name: string) => ({
    id: "x",
    source: "paseo" as const,
    title: "demo",
    workspace: "w",
    coordinator: "lead",
    members: [{ name: "lead", role: "", model: "", state: "working" as const, last: "", agentId: null, provider: "", native: false, needsYou: false, support: false, alert: null, activity: "", unread: null, channels: null }],
    posts: [post(1, "lead", [name])],
    controls: [],
    overview: null,
    plan: null,
    narratorPage: null,
    canSend: false,
  });
  const hash = (name: string) => createHash("sha256").update(renderSwarmGif(swarm(name))).digest("hex");
  const tailX = hash("averylongmembername-tailx");
  const tailY = hash("averylongmembername-taily");
  expect(tailX).toBe("403cea7aa5fd8dc3b2eb7dd165bd7a32ade65abf1cb12969315909ebe4b44351");
  expect(tailY).toBe("2b0a17d17e1fec27cfc7d6ad0e86b7e02234fec852598c588006a5584f9278f3");
  expect(tailX).not.toBe(tailY);
});

// Numeric lane: a name/title whose fitted budget is non-positive must draw
// nothing, not leak glyphs past the budget. fittedText's prefix lane used
// slice(0, n) verbatim, so n=-1 returned all but the last glyph (negative
// slice counts from the end) — a budget of -1 glyphs drew 9. The clamp to
// empty for n <= 0 / NaN leaves every positive production budget (15/72)
// byte-identical, pinned by the hash test above.
test("gif fitted budget lanes: non-positive budgets draw empty, positive budgets unchanged", async () => {
  const { renderSwarmGif } = await import("../server/gif");
  const { createHash } = await import("node:crypto");
  const post = (seq: number, from: string, to: string[]) => ({ seq, from, to, all: false, via: [], text: "", time: "", brief: false, channel: "" });
  const swarm = (title: string, name: string) => ({
    id: "x",
    source: "paseo" as const,
    title,
    workspace: "w",
    coordinator: "lead",
    members: [{ name: "lead", role: "", model: "", state: "working" as const, last: "", agentId: null, provider: "", native: false, needsYou: false, support: false, alert: null, activity: "", unread: null, channels: null }],
    posts: [post(1, "lead", [name])],
    controls: [],
    overview: null,
    plan: null,
    narratorPage: null,
    canSend: false,
  });
  // Empty title draws no title glyphs; the hash differs from a titled render
  // only by the missing title pixels (counter text still draws).
  const emptyTitle = createHash("sha256").update(renderSwarmGif(swarm("", "w1"))).digest("hex");
  const titled = createHash("sha256").update(renderSwarmGif(swarm("demo", "w1"))).digest("hex");
  expect(emptyTitle).not.toBe(titled);
  // A one-glyph title still draws (positive budget lane untouched).
  const oneGlyph = createHash("sha256").update(renderSwarmGif(swarm("d", "w1"))).digest("hex");
  expect(oneGlyph).not.toBe(emptyTitle);
});

// Numeric lane: Sprite width is frameW*height/frameH rounded once. Forming
// height/frameH first double-rounds exact halves down (27x12 at h26: 58.5 -> 58)
// and overflows the scale to Infinity for a tiny frameH even when the width
// fits. Pin the exact integer lane against an independent BigInt rational
// reference; absurd integer frames still collapse past the layout cap.
test("Sprite width rounds frameW*height/frameH exactly, with no intermediate overflow", async () => {
  const { Sprite } = await import("../client/art");
  const body = (Sprite as unknown as { type: (q: unknown) => { props: Record<string, unknown> } }).type;
  const widthOf = (frameW: number, frameH: number, height: number) =>
    (body({ sheet: { uri: "data:,", rows: 1, cols: 1, frameW, frameH }, row: 0, col: 0, height, phase: 0 }).props.style as { width: number }).width;
  const exact = (fw: number, fh: number, h: number) => {
    const n = BigInt(fw) * BigInt(h);
    const d = BigInt(fh);
    let q = n / d;
    if ((n % d) * 2n >= d) q += 1n;
    return q > 4096n ? 0 : Number(q);
  };
  for (const [fw, fh, h] of [[27, 12, 26], [45, 20, 14], [23, 92, 26], [32, 32, 32], [16, 48, 64], [7, 3, 100]] as const) {
    expect(widthOf(fw, fh, h), `${fw}x${fh} h=${h}`).toBe(exact(fw, fh, h));
  }
  expect(widthOf(27, 12, 26)).toBe(59);
  expect(widthOf(45, 20, 14)).toBe(32);
  expect(widthOf(1e308, 32, 32)).toBe(0);
  expect(widthOf(Number.MAX_SAFE_INTEGER, 1, 32)).toBe(0);
});

// SIMD-review lane equivalence (auto-fix, test-only): lint-shell.sh's
// is_shell_shebang env-token loop is the lane beside the /bin/ arm pinned in
// preload.test.ts (-S and tab separators). The exact-token contract (mirrors
// scripts/check.sh) also covers env assignments, the long --split-string
// option, unknown options skipped before the interpreter, a bare dash
// stopping the scan, and /bin/sh with trailing arguments, while env python
// and /bin/bashful stay rejected. A lane that stops skipping an assignment
// or option drops a real script from discovery while printing "checked"; a
// lane that widens to substring matching sweeps in non-shell files. The fake
// shellcheck echoes its argv, so the checked list is exact.
test("lint:shell shebang token lanes: env assignments, options, bare dash", async () => {
  const { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { scratchRoot } = await import("./scratch");
  const repoRoot = join(import.meta.dir, "..");
  const dir = scratchRoot("lint-shell-tokens-");
  const fakeBin = join(dir, "..", "lint-shell-tokens-bin-" + process.pid);
  try {
    mkdirSync(join(dir, "scripts"), { recursive: true });
    mkdirSync(join(dir, "tests"), { recursive: true });
    writeFileSync(join(dir, "package.json"), "{}\n");
    writeFileSync(join(dir, ".tool-versions"), `bun ${Bun.version}\n`);
    writeFileSync(join(dir, "scripts", "lint-shell.sh"), readFileSync(join(repoRoot, "scripts", "lint-shell.sh"), "utf8"));
    const found: [string, string][] = [
      ["envassign.sh", "#!/usr/bin/env FOO=bar bash\ntrue\n"],
      ["envsplit.sh", "#!/usr/bin/env --split-string bash\ntrue\n"],
      ["envopt.sh", "#!/usr/bin/env -i bash\ntrue\n"],
      ["envoptassign.sh", "#!/usr/bin/env -S FOO=bar zsh\ntrue\n"],
      ["binargs.sh", "#!/bin/bash -e\ntrue\n"],
      ["binsh.sh", "#!/bin/sh\ntrue\n"],
    ];
    const rejected: [string, string][] = [
      ["envpython.sh", "#!/usr/bin/env python\ntrue\n"],
      ["bashful.sh", "#!/bin/bashful\ntrue\n"],
      ["envbare.sh", "#!/usr/bin/env\ntrue\n"],
      ["envmissing.sh", "#!/usr/bin/env -S\ntrue\n"],
      ["envdash.sh", "#!/usr/bin/env - bash\ntrue\n"],
    ];
    for (const [name, body] of [...found, ...rejected]) writeFileSync(join(dir, "scripts", name), body);
    mkdirSync(fakeBin, { recursive: true });
    const fake = join(fakeBin, "shellcheck");
    writeFileSync(fake, "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then printf 'ShellCheck - x\\nversion: 0.10.0\\n'; exit 0; fi\necho checked:$@\n");
    chmodSync(fake, 0o755);
    const env = { ...process.env, PATH: fakeBin + ":" + (process.env.PATH ?? "") };
    const proc = Bun.spawn(["bash", "scripts/lint-shell.sh"], { cwd: dir, stdout: "pipe", stderr: "pipe", env });
    const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    expect(code, err).toBe(0);
    const want = ["scripts/binargs.sh", "scripts/binsh.sh", "scripts/envassign.sh", "scripts/envopt.sh", "scripts/envoptassign.sh", "scripts/envsplit.sh", "scripts/lint-shell.sh"];
    expect(out).toContain("checked:--severity=style " + want.join(" "));
    expect(out).toContain(want.length + " scripts checked");
    for (const [name] of rejected) expect(out, name).not.toContain(name);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(fakeBin, { recursive: true, force: true });
  }
});

// Benchmark-verdict lane (auto-fix): readView's per-path caches are bounded
// at 32 (server/overview.ts LAST_GOOD_MAX / VIEW_MEMO_MAX): a 33rd distinct
// path evicts the oldest, so a torn read on the evicted path yields null
// (nothing kept) while the newest path still falls back to its stale parse.
// Deciding verdict is the count/null, not wall time: an unbounded or
// clear-all cache passed every small-path readView test while leaking (or
// forgetting the hot path) only past the cap. Planted-teardown pair: the
// evicted path must be null and the resident path must be stale.
test("readView per-path caches evict oldest past 32, newest stays resident", async () => {
  const { readView } = await import("../server/overview");
  const roster = new Set(["lead"]);
  const stamp = Date.now() + "-" + Math.random();
  const pathFor = (i: number) => `mem:cachecap-${stamp}-${i}.json`;
  const textFor = (i: number) => JSON.stringify({ goal: { title: "g" + i, line: "l" } });
  for (let i = 0; i < 33; i++) {
    expect(readView(pathFor(i), textFor(i), roster, 0)?.goal?.title).toBe("g" + i);
  }
  expect(readView(pathFor(0), "{torn", roster, 0)).toBeNull();
  const resident = readView(pathFor(32), "{torn", roster, 0);
  expect(resident?.stale).toBe(true);
  expect(resident?.goal?.title).toBe("g32");
});

// SIMD-review lane equivalence (auto-fix, test-only): staleView's identity-
// preserving prune lanes (server/overview.ts: pruneRefs, pruneStrings,
// pruneThreadWs, the single-file-action fast lane) must produce byte-equal
// output to the scalar reference — a fresh sanitizeView of the same items at
// the shrunk roster/head with fileOk absent (default rejects file actions)
// — for BOTH the all-valid shape (identity preserved, nothing dropped) and
// the mixed shape (first drop starts the copy, kept entries keep order).
// The overview suite pins one mixed shape; a lane fault that drops the
// entry after a valid ref, prunes owners against the pre-prune workstream
// list, or admits a single file action the scalar path rejects passes it.
test("readView stale prune lanes equal the scalar fresh-parse reference on mixed shapes", async () => {
  const { readView, sanitizeView } = await import("../server/overview");
  const { join } = await import("node:path");
  const { scratchRoot } = await import("./scratch");
  const path = join(scratchRoot("stale-lanes-"), "view.json");
  const fileOkNone = () => false;
  const raw = {
    attention: [
      { id: "keep", kind: "fyi", severity: "low", title: "all-valid", refs: [{ seq: 1 }, { member: "checker" }], actions: [{ type: "file", target: "a.txt", label: "A" }, { type: "url", target: "https://example.com/x", label: "U" }] },
      { id: "drop-first", kind: "fyi", severity: "low", title: "mixed", refs: [{ member: "ghost" }, { seq: 1 }, { member: "checker" }], actions: [{ type: "open_conv", target: "ghost", label: "G" }, { type: "open_conv", target: "checker", label: "C" }, { type: "board_post", target: 99, label: "B" }] },
      { id: "single-file", kind: "fyi", severity: "low", title: "one file action", refs: [{ seq: 1 }], actions: [{ type: "file", target: "a.txt", label: "A" }] },
      { id: "gone", kind: "fyi", severity: "low", title: "no valid refs", refs: [{ member: "ghost" }], actions: [{ type: "url", target: "https://example.com/y", label: "U" }] },
    ],
    workstreams: [
      { id: "w-keep", title: "ws1", owners: ["checker", "coordinator"], state: "active", refs: [{ seq: 1 }] },
      { id: "w-drop", title: "ws2", owners: ["ghost", "checker"], state: "active", refs: [{ member: "ghost" }, { seq: 2 }] },
      { id: "w-gone", title: "ws3", owners: ["checker"], state: "active", refs: [{ member: "ghost" }] },
    ],
    threads: [
      { id: "t1", title: "T1", workstreams: ["w-keep", "w-drop", "w-gone", "ghost"] },
      { id: "t2", title: "T2", workstreams: [] },
    ],
    milestones: [{ id: "m1", text: "done", refs: [{ member: "ghost" }, { seq: 1 }] }],
    risks: [{ id: "r1", text: "risk", refs: [{ seq: 1 }] }],
  };
  const bigRoster = new Set(["coordinator", "checker"]);
  const seeded = readView(path, JSON.stringify(raw), bigRoster, 13, () => true);
  expect(seeded?.stale).toBe(false);
  expect(seeded?.attention.map((a) => a.id)).toEqual(["keep", "drop-first", "single-file"]);
  expect(seeded?.workstreams.map((w) => w.id)).toEqual(["w-keep", "w-drop"]);
  const shrunk = new Set(["checker"]);
  const stale = readView(path, '{"torn"', shrunk, 2, undefined);
  expect(stale?.stale).toBe(true);
  const fresh = sanitizeView(JSON.parse(JSON.stringify(raw)), shrunk, 2, fileOkNone);
  expect(fresh).not.toBeNull();
  const norm = (v: unknown) => JSON.stringify(v, Object.keys(v as object).sort());
  const staleNorm = { ...stale, stale: false };
  expect(norm(staleNorm)).toBe(norm(fresh));
  expect(stale?.attention.map((a) => [a.id, a.refs.length, a.actions.length])).toEqual([["keep", 2, 1], ["drop-first", 2, 1], ["single-file", 1, 0]]);
  expect(stale?.workstreams.map((w) => [w.id, w.owners])).toEqual([["w-keep", ["checker"]], ["w-drop", ["checker"]]]);
  expect(stale?.threads.map((t) => t.workstreams)).toEqual([["w-keep", "w-drop"], []]);
  expect(stale?.milestones.map((m) => m.refs.length)).toEqual([1]);
  expect(stale?.risks.map((m) => m.refs.length)).toEqual([1]);
  expect(stale?.asOfSeq).toBe(0);
});

// SIMD-review lane equivalence (auto-fix, test-only): fmtSpan's demotion
// boundary (client/bits.tsx) is the exact gate `ms > 2 * 8.64e15` reads
// empty. Existing pins cover 1e21 and the limit value itself; the lanes
// adjacent to it — the largest representable ms at/below the limit and the
// smallest above it — are swept here against the scalar reference the gate
// replaces, so a widened/narrowed constant (2 * 8.64e15 vs 8.64e15, or an
// off-by-one ulp at 2^54-scale spacing) fails on a neighbour, not only on a
// far-past-limit value every wider gate also demotes.
test("fmtSpan demotion boundary equals the scalar gate on neighbour lanes", async () => {
  const { fmtSpan } = await import("../client/bits");
  const limit = 2 * 8_640_000_000_000_000;
  const reference = (ms: number): string => {
    if (!Number.isFinite(ms) || ms <= 0 || ms > limit) return "";
    if (ms < 60000) {
      const s = Math.round(ms / 1000);
      return s >= 60 ? "1m" : `${Math.max(1, s)}s`;
    }
    const m = Math.round(ms / 60000);
    if (m < 60) return `${m}m`;
    const h = Math.floor(m / 60);
    return h < 48 ? `${h}h ${m % 60}m` : `${Math.floor(h / 24)}d ${h % 24}h`;
  };
  const lanes: number[] = [
    limit,
    limit + 2,
    limit + 2048,
    limit - 2,
    limit - 2048,
    8_640_000_000_000_000,
    8_639_999_999_999_999,
    limit * 2,
    Number.MAX_VALUE,
    1e21,
    0,
    -0,
    -1,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
  ];
  let compared = 0;
  for (const v of lanes) {
    compared++;
    expect(fmtSpan(v), String(v)).toBe(reference(v));
  }
  expect(fmtSpan(limit)).not.toBe("");
  expect(fmtSpan(limit + 2)).toBe("");
  expect(fmtSpan(8_640_000_000_000_000)).toBe("100000000d 0h");
  expect(compared).toBe(16);
});

// SIMD-review lane equivalence (auto-fix, test-only): listAllAgents'
// pickAgent lane (server/paseo-watch.ts) projects each daemon agent to a
// StoredAgent — internal agents dropped, parent label trimmed (blank/missing
// -> no label), archivedAt/attentionReason normalised `?? null` ("" kept,
// undefined -> null), lastError verbatim (undefined kept), workspace from
// workspaceLabel. No lane pin existed: dropping a field in the projection,
// widening the internal skip, or normalising "" to null would pass
// silently. Pin every field against the scalar fresh-project reference
// below, field by field (toEqual alone reads undefined-valued keys absent).
test("listAllAgents pick lane matches the fresh-project reference field by field", async () => {
  const { listAllAgents } = await import("../server/paseo-watch");
  const { parentOf } = await import("../server/paseo");
  const agent = (o: Record<string, unknown>) => ({
    id: "a0", provider: "prov", model: "mod", title: "ttl", status: "running",
    labels: {}, updatedAt: "2026-01-01T00:00:00Z", ...o,
  });
  const project = (o: Record<string, unknown>) => ({ projectName: "proj", workspaceName: undefined, ...o });
  const entries: [ReturnType<typeof agent>, ReturnType<typeof project>][] = [
    [agent({ id: "a1", labels: { "paseo.parent-agent-id": "root" } }), project({ workspaceName: "ws" })],
    [agent({ id: "a2", labels: { "paseo.parent-agent-id": "  padded\t" }, model: null, title: null, status: "idle" }), project({})],
    [agent({ id: "a3", labels: { "paseo.parent-agent-id": "   " } }), project({ workspaceName: "   " })],
    [agent({ id: "a4", labels: {}, archivedAt: "" }), project({ workspaceName: "proj" })],
    [agent({ id: "a5", labels: { unrelated: "x" }, archivedAt: "2026-01-02T00:00:00Z", attentionReason: "", lastError: "" }), project({ workspaceName: null })],
    [agent({ id: "a6", archivedAt: null, attentionReason: null, lastError: "boom" }), project({ workspaceName: "  ws2 " })],
    [agent({ id: "a7", internal: true }), project({})],
  ];
  const paseo = {
    agents: {
      list: async () => ({
        entries: entries.map(([a, p]) => ({ agent: a, project: p })),
        pageInfo: { hasMore: false, nextCursor: null },
      }),
    },
  } as never;
  const got = await listAllAgents(paseo);
  const reference = entries
    .filter(([a]) => !(a as { internal?: unknown }).internal)
    .map(([a, p]) => {
      const parent = parentOf(a as never);
      const ws = (p.workspaceName as string | null | undefined)?.trim();
      return {
        id: a.id, provider: a.provider, model: a.model, title: a.title, status: a.status,
        labels: parent ? { "paseo.parent-agent-id": parent } : {},
        archivedAt: ((a as { archivedAt?: string | null }).archivedAt ?? null) as string | null,
        attentionReason: ((a as { attentionReason?: string | null }).attentionReason ?? null) as string | null,
        lastError: (a as { lastError?: string }).lastError as string | undefined,
        updatedAt: a.updatedAt,
        workspace: ws && ws !== p.projectName ? `${p.projectName} / ${ws}` : p.projectName,
      };
    });
  expect(got.length).toBe(reference.length);
  expect(got.map((g) => g.id)).toEqual(reference.map((r) => r.id));
  const fields = ["id", "provider", "model", "title", "status", "labels", "archivedAt", "attentionReason", "lastError", "updatedAt", "workspace"] as const;
  let compared = 0;
  for (let i = 0; i < reference.length; i++) {
    for (const f of fields) {
      expect((got[i] as never)[f], `${reference[i]!.id}.${f}`).toEqual(reference[i]![f] as never);
      compared++;
    }
    expect(Object.keys(got[i]!)).toEqual(Object.keys(reference[i]!));
  }
  expect(compared).toBe(reference.length * fields.length);
  expect(got.find((g) => g.id === "a7")).toBeUndefined();
  expect(got.find((g) => g.id === "a2")?.labels).toEqual({ "paseo.parent-agent-id": "padded" });
  expect(got.find((g) => g.id === "a3")?.labels).toEqual({});
  expect(got.find((g) => g.id === "a5")?.archivedAt).toBe("2026-01-02T00:00:00Z");
  expect(got.find((g) => g.id === "a5")?.attentionReason).toBe("");
  expect(got.find((g) => g.id === "a1")?.workspace).toBe("proj / ws");
});

// Cache-vs-fresh proof for workspaceLabelCached (benchmark-review section 6): the
// identity-keyed memo must never serve a stale label when the SAME project object
// is mutated between entries (a producer reusing one object across a page). A
// WeakMap keyed by identity alone serves the first label for every later entry;
// the memo holds only while both source fields still match, so each entry's
// workspace equals the fresh workspaceLabel of the object's current fields.
test("listAllAgents workspaceLabel cache never serves a stale label for a mutated project object", async () => {
  const { listAllAgents, workspaceLabel } = await import("../server/paseo-watch");
  const mk = (id: string) => ({
    id, provider: "prov", model: "mod", title: "ttl", status: "running",
    labels: {}, updatedAt: "2026-01-01T00:00:00Z",
  });
  const shared = { projectName: "proj", workspaceName: "  ws  " as string | undefined };
  // Entries share the one object; the page producer rewrites its fields between
  // picks, so each entry reads the state as of its own turn. Staged reads (the
  // page is consumed entry by entry) make the mutation order explicit.
  const staged: { projectName: string; workspaceName: string | undefined }[] = [
    { projectName: "proj", workspaceName: "  ws  " },
    { projectName: "proj", workspaceName: "ws2" },
    { projectName: "proj2", workspaceName: "ws2" },
    { projectName: "proj2", workspaceName: "proj2" },
  ];
  let stage = 0;
  const entries = ["m1", "m2", "m3", "m4"].map((id) => ({
    agent: mk(id),
    get project() {
      const s = staged[stage]!;
      stage++;
      shared.projectName = s.projectName;
      shared.workspaceName = s.workspaceName;
      return shared;
    },
  }));
  const paseo = {
    agents: {
      list: async () => ({
        entries,
        pageInfo: { hasMore: false, nextCursor: null },
      }),
    },
  } as never;
  const got = await listAllAgents(paseo);
  // Fresh reference per entry, from the fields as they stood at that entry.
  const fresh = ["proj / ws", "proj / ws2", "proj2 / ws2", "proj2"];
  expect(got.map((g) => g.workspace)).toEqual(fresh);
  expect(got.map((g) => g.workspace)).toEqual(
    fresh.map((_, i) => workspaceLabel(i === 0 ? { projectName: "proj", workspaceName: "ws" } : i === 1 ? { projectName: "proj", workspaceName: "ws2" } : i === 2 ? { projectName: "proj2", workspaceName: "ws2" } : { projectName: "proj2", workspaceName: "proj2" })),
  );
  // Unchanged-field reuse still hits: a fresh equal object is a miss (identity),
  // but the same untouched object keeps serving its one label.
  const stable = { projectName: "p", workspaceName: "w" };
  const paseo2 = {
    agents: {
      list: async () => ({
        entries: [
          { agent: mk("s1"), project: stable },
          { agent: mk("s2"), project: stable },
        ],
        pageInfo: { hasMore: false, nextCursor: null },
      }),
    },
  } as never;
  expect((await listAllAgents(paseo2)).map((g) => g.workspace)).toEqual(["p / w", "p / w"]);
});

test("timeline backfill snapshots pages before the next await: a producer reusing its buffer cannot rewrite held history", async () => {
  const { createPaseoCache, timelineOf } = await import("../server/paseo-watch");
  const shared: { item: { type: string; text: string }; timestamp: string; seqStart: number; seqEnd: number }[] = [];
  let calls = 0;
  const refetch = async () => {
    calls++;
    if (calls === 1) {
      shared.length = 0;
      shared.push({ item: { type: "user_message", text: "new" }, timestamp: "2026-12-10T09:00:02Z", seqStart: -0, seqEnd: 2 });
      return { epoch: "e", hasOlder: true, startCursor: { epoch: "e", seq: 1 }, entries: shared };
    }
    const tail = shared[0]!;
    tail.seqStart = 999;
    tail.seqEnd = 999;
    shared.length = 0;
    shared.push({ item: { type: "user_message", text: "old" }, timestamp: "2026-12-10T09:00:01Z", seqStart: 1, seqEnd: 1 });
    return { epoch: "e", hasOlder: false, startCursor: null, entries: shared };
  };
  const paseo = { agents: { ref: () => ({ timeline: { refetch } }) } } as never;
  const cache = createPaseoCache();
  const got = await timelineOf(paseo, cache, { id: "a1", updatedAt: "v1" }, true);
  expect(calls).toBe(2);
  expect(got.map((e) => [e.seqStart, e.seqEnd, (e.item as { text: string }).text])).toEqual([
    [1, 1, "old"],
    [0, 2, "new"],
  ]);
});

test("GuardedMap unconditional set is stamp-tracked: a stale claim cannot overwrite it", async () => {
  const { GuardedMap } = await import("../server/paseo-watch");
  const m = new GuardedMap<string, number>();
  const stale = m.claim("x");
  m.set("x", 42);
  // The seed mints a fresh stamp: the earlier claim is no longer current, so
  // its late settle drops instead of overwriting the seeded value, and a
  // prune snapshot taken before the seed (stamp 1) no longer matches.
  expect(m.isCurrent("x", stale)).toBe(false);
  expect(m.setIfCurrent("x", 1, stale)).toBe(false);
  expect(m.get("x")).toBe(42);
  expect(m.stampOf("x")).toBeGreaterThan(stale.stamp);
  // A claim taken after the seed settles normally on top of it.
  const fresh = m.claim("x");
  expect(m.setIfCurrent("x", 9, fresh)).toBe(true);
  expect(m.get("x")).toBe(9);
});

// Numeric lane: GuardedMap stamps past MAX_SAFE_INTEGER must stay unique.
// Saturating at MAX_SAFE_INTEGER (the former claim behaviour) stamped every
// later claim alike, so isCurrent stayed true for stale claims and a stale
// write landed over a fresh claim (reproduced by seeding seq there). Stepping
// by 2 keeps stamps distinct and increasing above 2^53 (spacing is 2), and a
// clear at the ceiling must likewise move the generation so a pre-clear claim
// cannot resurrect. Private seq/generation are seeded through a cast — the
// only way to reach the ceiling without 2^53 claims.
test("GuardedMap claim stamps stay unique past MAX_SAFE_INTEGER", async () => {
  const { GuardedMap } = await import("../server/paseo-watch");
  const m = new GuardedMap<string, string>();
  (m as unknown as { seq: number }).seq = Number.MAX_SAFE_INTEGER - 1;
  const a = m.claim("k");
  const b = m.claim("k");
  const c = m.claim("k");
  expect(new Set([a.stamp, b.stamp, c.stamp]).size).toBe(3);
  expect([a.stamp < b.stamp, b.stamp < c.stamp]).toEqual([true, true]);
  expect(m.isCurrent("k", a)).toBe(false);
  expect(m.isCurrent("k", b)).toBe(false);
  expect(m.isCurrent("k", c)).toBe(true);
  expect(m.setIfCurrent("k", "stale", a)).toBe(false);
  expect(m.get("k")).toBeUndefined();
  expect(m.setIfCurrent("k", "fresh", c)).toBe(true);
  expect(m.get("k")).toBe("fresh");
  (m as unknown as { generation: number }).generation = Number.MAX_SAFE_INTEGER;
  const before = m.claim("k2");
  m.clear();
  const after = m.claim("k2");
  expect(after.generation).not.toBe(before.generation);
  expect(m.isCurrent("k2", before)).toBe(false);
  expect(m.isCurrent("k2", after)).toBe(true);
});

// Unconditional-set lane at the ceiling: GuardedMap.set saturated its stamp
// at MAX_SAFE_INTEGER, so a claim minted at the ceiling stayed current after
// a seed and its late write overwrote the seeded value, and successive seeds
// (or a pre-seed prune snapshot) shared one stamp. Stepping by 2 as claim()
// does keeps every seed's stamp distinct and invalidates the older claim.
test("GuardedMap unconditional-set stamps stay unique past MAX_SAFE_INTEGER", async () => {
  const { GuardedMap } = await import("../server/paseo-watch");
  const m = new GuardedMap<string, string>();
  (m as unknown as { seq: number }).seq = Number.MAX_SAFE_INTEGER - 1;
  const stale = m.claim("k");
  expect(stale.stamp).toBe(Number.MAX_SAFE_INTEGER);
  m.set("k", "seeded");
  expect(m.isCurrent("k", stale)).toBe(false);
  expect(m.setIfCurrent("k", "stale-write", stale)).toBe(false);
  expect(m.get("k")).toBe("seeded");
  const seededStamp = m.stampOf("k");
  m.set("k", "reseeded");
  expect(m.stampOf("k")).not.toBe(seededStamp);
  expect(m.get("k")).toBe("reseeded");
  const fresh = m.claim("k");
  expect(new Set([fresh.stamp, seededStamp]).size).toBe(2);
  expect(m.setIfCurrent("k", "fresh-write", fresh)).toBe(true);
  expect(m.get("k")).toBe("fresh-write");
});

// Numeric lane: unconditional set() stamps must step past MAX_SAFE_INTEGER like
// claim() does. Saturating set() at MAX_SAFE_INTEGER stamped every seed alike,
// so a prune snapshot taken before a newer seed still matched stampOf and the
// stale prune deleted the newer entry (reproduced by seeding seq there).
test("GuardedMap set stamps stay unique past MAX_SAFE_INTEGER", async () => {
  const { GuardedMap } = await import("../server/paseo-watch");
  const m = new GuardedMap<string, string>();
  (m as unknown as { seq: number }).seq = Number.MAX_SAFE_INTEGER - 1;
  m.set("k", "v1");
  const snap = m.stampOf("k");
  m.set("k", "v2");
  expect(m.stampOf("k")).toBeGreaterThan(snap);
  expect(m.get("k")).toBe("v2");
  const stamps: number[] = [snap, m.stampOf("k")];
  m.set("k", "v3");
  stamps.push(m.stampOf("k"));
  m.set("k", "v4");
  stamps.push(m.stampOf("k"));
  expect(new Set(stamps).size).toBe(4);
  expect([stamps[0]! < stamps[1]!, stamps[1]! < stamps[2]!, stamps[2]! < stamps[3]!]).toEqual([true, true, true]);
  const stale = m.claim("k");
  m.set("k", "seeded");
  expect(m.isCurrent("k", stale)).toBe(false);
  expect(m.setIfCurrent("k", "stale", stale)).toBe(false);
  expect(m.get("k")).toBe("seeded");
});

// Numeric lane: a fixed +2 step past MAX_SAFE_INTEGER stalls at 2^54
// (18014398509481984 + 2 === 18014398509481984), so claims/seeds minted there
// shared one stamp and a stale claim still compared current. Stamps must
// step by the ulp spacing at the current magnitude (4 in [2^54, 2^55)) and
// stay unique/increasing; clear() must still advance the generation there.
test("GuardedMap stamps stay unique at 2^54, past the fixed +2 step", async () => {
  const { GuardedMap } = await import("../server/paseo-watch");
  const at54 = 2 ** 54;
  const m = new GuardedMap<string, string>();
  (m as unknown as { seq: number }).seq = at54 - 2;
  const first = m.claim("k");
  const second = m.claim("k");
  const third = m.claim("k");
  expect([first.stamp, second.stamp, third.stamp]).toEqual([at54, at54 + 4, at54 + 6]);
  expect(m.isCurrent("k", first)).toBe(false);
  m.set("k", "v1");
  const seed1 = m.stampOf("k");
  m.set("k", "v2");
  expect(m.stampOf("k")).toBeGreaterThan(seed1);
  // Non-finite/negative seeded counters wrap instead of stalling every stamp alike.
  const broken = new GuardedMap<string, string>();
  (broken as unknown as { seq: number }).seq = Number.NaN;
  const b1 = broken.claim("k");
  const b2 = broken.claim("k");
  expect(b1.stamp).toBe(1);
  expect(b2.stamp).toBeGreaterThan(b1.stamp);
  // Generation advancing through clear() at 2^54: the pre-clear claim must not resurrect.
  const g = new GuardedMap<string, string>();
  g.generation = at54;
  const before = g.claim("k");
  g.clear();
  const after = g.claim("k");
  expect(after.generation).toBeGreaterThan(before.generation);
  expect(g.isCurrent("k", before)).toBe(false);
});

// Numeric lane: at Number.MAX_VALUE the ulp step overflows to Infinity, so
// the first claim minted there carried stamp Infinity (which no finite
// fetchedAt can exceed) before the second wrapped to 1. The top-binade step
// must wrap straight to 1 like the non-finite lane: every stamp stays finite.
test("GuardedMap stamps stay finite at Number.MAX_VALUE (no Infinity stamp)", async () => {
  const { GuardedMap } = await import("../server/paseo-watch");
  const m = new GuardedMap<string, string>();
  (m as unknown as { seq: number }).seq = Number.MAX_VALUE;
  const first = m.claim("k");
  const second = m.claim("k");
  expect(Number.isFinite(first.stamp)).toBe(true);
  expect(first.stamp).toBe(1);
  expect(second.stamp).toBeGreaterThan(first.stamp);
  const g = new GuardedMap<string, string>();
  g.generation = Number.MAX_VALUE;
  const before = g.claim("k");
  g.clear();
  const after = g.claim("k");
  expect(Number.isFinite(before.generation)).toBe(true);
  expect(Number.isFinite(after.generation)).toBe(true);
  expect(g.isCurrent("k", before)).toBe(false);
});

// Numeric lane: typecheck.sh honors a caller's SOURCE_DATE_EPOCH but must
// default a digit string past MAX_SAFE_INTEGER to 0 like embed-art.ts /
// lint-tree.ts do (BigInt-exact there; length+lexicographic in shell):
// exported verbatim, 99999999999999999999 would be parsed downstream into
// int64/double with clamp/wrap/rounding divergence. Pin by source plus a
// scalar lane sweep of the same rule (length, then lexicographic, after
// stripping leading zeros; in-range strings stay verbatim). The shipped
// block runs this check once: a second pass over the already-defaulted
// epoch decided nothing (past-ceiling already 0, in-range/all-zero pass
// both compares), so pin the single occurrence too.
test("typecheck.sh SOURCE_DATE_EPOCH ceiling defaults past-safe-integer epochs to 0", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync("scripts/typecheck.sh", "utf8");
  expect(src).toContain("9007199254740991");
  expect(src).toContain("sde_norm");
  expect(src.match(/9007199254740991/g)?.length).toBe(1);
  const MAX = "9007199254740991";
  const rule = (raw: string): string => {
    if (!/^[0-9]+$/.test(raw)) return "0";
    const v = raw.replace(/^0+/, "");
    if (v === "") return raw; // all zeros: in range, exported verbatim
    if (v.length > MAX.length || (v.length === MAX.length && v > MAX)) return "0";
    return raw;
  };
  expect(rule("9007199254740991")).toBe("9007199254740991");
  expect(rule("9007199254740992")).toBe("0");
  expect(rule("99999999999999999999")).toBe("0");
  expect(rule("1700000000")).toBe("1700000000");
  expect(rule("0001700000000")).toBe("0001700000000");
  expect(rule("0009007199254740992")).toBe("0");
  expect(rule("0000")).toBe("0000");
  expect(rule("abc")).toBe("0");
});

// SIMD-review lane equivalence (auto-fix, test-only): the built-swarm cache
// hit (server/paseo-watch.ts) serves the cached swarm when every record is
// reference-equal OR sameAgent-equal to the cached tree's record. Existing
// pins reuse the identical array objects, so the reference arm alone passes
// them: dropping a field conjunction from sameAgent (title, model,
// attentionReason, lastError, archivedAt, workspace, provider) would serve
// the stale swarm for a fresh-but-changed record while every pin stays
// green. Pin both arms against a scalar reference: a fresh equal pair hits
// (identical swarm object, exact output), and each single-field change on a
// fresh object misses and rebuilds to the fresh output. Timeline fetches
// never run past the first build (empty entries, same updatedAt), so every
// verdict below is the hit/miss comparison alone.
test("built-swarm hit: fresh equal records hit, each single-field change misses", async () => {
  const { buildPaseoSwarmsFromAgents, createPaseoCache } = await import("../server/paseo-watch");
  const { PARENT_LABEL } = await import("../server/paseo");
  const now = Date.parse("2026-12-10T10:00:00Z");
  const stamp = new Date(now - 1000).toISOString();
  const mk = (o: Record<string, unknown> = {}) => ({
    id: "root01", provider: "claude", model: "m1", title: "lead", status: "idle",
    labels: {} as Record<string, string>, archivedAt: null as string | null,
    attentionReason: null as string | null, lastError: undefined as string | undefined,
    updatedAt: stamp, workspace: "p", ...o,
  });
  const kid = (o: Record<string, unknown> = {}) => ({
    id: "kid001", provider: "codex", model: "m2", title: "kid", status: "idle",
    labels: { [PARENT_LABEL]: "root01" } as Record<string, string>,
    archivedAt: null as string | null, attentionReason: null as string | null,
    lastError: undefined as string | undefined, updatedAt: stamp, workspace: "p", ...o,
  });
  let fetches = 0;
  const paseo = {
    agents: {
      ref: () => ({
        timeline: {
          refetch: async () => {
            fetches++;
            return { epoch: "e", hasOlder: false, startCursor: null, entries: [] };
          },
        },
      }),
    },
  } as never;
  // Scalar reference verdict: sameAgent-equal iff every compared field matches.
  const sameFields = (a: ReturnType<typeof mk>, b: ReturnType<typeof mk>) =>
    a.id === b.id && a.provider === b.provider && a.model === b.model && a.title === b.title &&
    a.status === b.status && (a.labels[PARENT_LABEL] ?? null) === (b.labels[PARENT_LABEL] ?? null) &&
    a.archivedAt === b.archivedAt && a.attentionReason === b.attentionReason &&
    a.lastError === b.lastError && a.updatedAt === b.updatedAt && a.workspace === b.workspace;
  const cache = createPaseoCache();
  const firstAgents = [mk(), kid()];
  const first = await buildPaseoSwarmsFromAgents(paseo, cache, firstAgents as never, undefined, { now });
  expect(first.swarms[0]?.members.length).toBe(2);
  // Fresh equal pair: hits on sameAgent alone (no reference equality), same
  // swarm object back, no new timeline fetch.
  const freshEqual = [mk(), kid()];
  expect(freshEqual[0]).not.toBe(firstAgents[0]);
  expect(sameFields(freshEqual[0]!, firstAgents[0]!)).toBe(true);
  expect(sameFields(freshEqual[1]!, firstAgents[1]!)).toBe(true);
  const afterFirst = fetches;
  const hit = await buildPaseoSwarmsFromAgents(paseo, cache, freshEqual as never, undefined, { now });
  expect(hit.swarms[0]).toBe(first.swarms[0]);
  expect(fetches).toBe(afterFirst);
  // Each single-field change on a fresh record misses and rebuilds. Every
  // variant keeps updatedAt and entries empty, so the timeline cache-hit
  // lane cannot mask the miss: only sameAgent decides, and a dropped
  // conjunction serves the stale swarm (identical object) where the fresh
  // output differs below. Kid workspace is not projected into the swarm
  // (only the root's workspace is), so that lane pins reference inequality
  // plus unchanged output: a kept hit and a correct rebuild agree on bytes
  // there, and only object identity tells them apart.
  const variants: { name: string; agents: ReturnType<typeof mk>[]; check: (s: typeof hit.swarms[0]) => void }[] = [
    { name: "kid title", agents: [mk(), kid({ title: "kid2" })], check: (s) => expect(s?.members.find((m) => m.agentId === "kid001")?.role).toBe("kid2") },
    { name: "kid model", agents: [mk(), kid({ model: "m2b" })], check: (s) => expect(s?.members.find((m) => m.agentId === "kid001")?.model).toBe("m2b") },
    { name: "kid provider", agents: [mk(), kid({ provider: "codex2" })], check: (s) => expect(s?.members.find((m) => m.agentId === "kid001")?.provider).toBe("codex2") },
    { name: "kid status+lastError", agents: [mk(), kid({ status: "error", lastError: "boom" })], check: (s) => expect(s?.members.find((m) => m.agentId === "kid001")?.alert).toBe("error") },
    { name: "kid attentionReason", agents: [mk(), kid({ attentionReason: "permission" })], check: (s) => expect(s?.members.find((m) => m.agentId === "kid001")?.needsYou).toBe(true) },
    { name: "kid lastError quota lane", agents: [mk(), kid({ status: "error", lastError: "quota exhausted" })], check: (s) => expect(s?.members.find((m) => m.agentId === "kid001")?.alert).toBe("quota") },
    { name: "kid archivedAt", agents: [mk(), kid({ archivedAt: stamp })], check: (s) => expect(s?.members.find((m) => m.agentId === "kid001")?.state).toBe("killed") },
    { name: "kid workspace", agents: [mk(), kid({ workspace: "p2" })], check: (s) => expect(s?.workspace).toBe("p") },
    { name: "root title", agents: [mk({ title: "lead2" }), kid()], check: (s) => expect(s?.title).toBe("lead2") },
    { name: "root workspace", agents: [mk({ workspace: "p2" }), kid()], check: (s) => expect(s?.workspace).toBe("p2") },
    { name: "root provider (handle)", agents: [mk({ provider: "claude2" }), kid()], check: (s) => expect(s?.coordinator).toBe("claude2-root01") },
  ];
  for (const v of variants) {
    // Fresh cache per variant: a miss rebuilds and re-caches under the new
    // fields, so reusing one cache would let a later variant hit the
    // previous variant's entry only through its own sameAgent verdict —
    // still correct, but a stale-hit fault on one lane would then poison
    // the next lane's baseline. A fresh cache isolates each lane.
    const c = createPaseoCache();
    const baseAgents = [mk(), kid()];
    const base = await buildPaseoSwarmsFromAgents(paseo, c, baseAgents as never, undefined, { now });
    const got = await buildPaseoSwarmsFromAgents(paseo, c, v.agents as never, undefined, { now });
    expect(got.swarms[0], v.name).not.toBe(base.swarms[0]);
    v.check(got.swarms[0] as typeof hit.swarms[0]);
  }
});

// Cross-root concurrency bound (server/paseo-watch.ts buildPaseoSwarmsFromAgents):
// roots built unbounded in parallel stacked each root's per-tree fetch window on a
// large cold roster. Pin: with every root's fetch gated, exactly ROOT_BUILD_CONCURRENCY
// (4) roots are in flight at once while gated — the worker-array size itself, not an
// at-most ceiling a 1-worker sequential fallback (or a 2-worker narrowing) satisfies
// by coincidence — all roots still build exactly once in root order, and overlap is
// real (peak === 4) so a sequential fallback cannot pass by coincidence. Verdict is a
// work count, never a wall-clock snapshot: poll until the exact parked count (4) is
// reached and stable across a full poll round (every worker that will start has
// started and parked), then judge that count. A fixed sleep instead fails an
// unchanged bounded build under load (workers not yet parked reads peak <= 1) and
// passes an unbounded regression whose later workers had not started when the
// sleep expired (snapshot peak <= 4). waitFor's refusal keeps an undetected pool
// inconclusive (a timeout), never a pass. Kid fetches settle immediately, so
// `inflight` counts roots currently inside buildOne's awaits and the gated pool
// fills synchronously to its worker count: peak === 4 is the exact verdict.
test("buildPaseoSwarmsFromAgents bounds cross-root concurrency and keeps root order", async () => {
  const { buildPaseoSwarmsFromAgents, createPaseoCache } = await import("../server/paseo-watch");
  const { PARENT_LABEL } = await import("../server/paseo");
  const now = Date.parse("2026-12-10T12:00:00Z");
  const stamp = new Date(now - 1000).toISOString();
  const mk = (id: string, parent?: string) => ({
    id, provider: "p", model: null, title: id, status: "idle",
    labels: parent ? { [PARENT_LABEL]: parent } : {}, archivedAt: null,
    attentionReason: null, lastError: undefined, updatedAt: stamp, workspace: "w",
  });
  const ROOTS = 9;
  const agents = Array.from({ length: ROOTS }, (_, i) => [mk(`root-${i}`), mk(`kid-${i}`, `root-${i}`)]).flat();
  let inflight = 0;
  let peak = 0;
  let parked = 0;
  let releaseAll: (() => void) | null = null;
  const gate = new Promise<void>((resolve) => { releaseAll = resolve; });
  // Root fetches hold on the gate until the test releases them; kid fetches settle
  // immediately, so `inflight` counts roots currently inside buildOne's awaits.
  const paseo = {
    agents: {
      ref: (id: string) => ({
        timeline: {
          refetch: async () => {
            const isRoot = id.startsWith("root-");
            if (isRoot) { inflight++; peak = Math.max(peak, inflight); parked++; await gate; inflight--; }
            return { epoch: "e", hasOlder: false, startCursor: null, entries: [] };
          },
        },
      }),
    },
  } as never;
  const done = buildPaseoSwarmsFromAgents(paseo, createPaseoCache(), agents as never, undefined, { now });
  // Poll the work that must exist (pool fully parked at exactly 4), never a fixed
  // sleep: the count at the gate is the verdict, and waitFor refuses inconclusively
  // (5s monotonic bound, inside the default test timeout) if the pool never parks
  // instead of passing on a short read. Require the exact count to also be stable
  // across a full poll round (no worker arrived in the last round, so every worker
  // that will start has parked)
  // — an unbounded pool's count keeps moving past 4, so it times out inconclusive
  // rather than passing on a transient snapshot; a sequential/narrowed pool never
  // reaches 4 and likewise times out. `done` raced in so a build that settles
  // without parking (no fetch reached the gate) cannot spin the poll.
  let lastParked = -1;
  let settled = false;
  void done.then(() => { settled = true; }, () => { settled = true; });
  let parkedPeak = 0;
  try {
    await waitFor(
      () => {
        parkedPeak = Math.max(parkedPeak, peak);
        if (settled) return peak === 4;
        if (peak !== 4) { lastParked = parked; return false; }
        const still = parked === lastParked && parked > 0;
        lastParked = parked;
        return still;
      },
      5000,
      "cross-root pool parks at ROOT_BUILD_CONCURRENCY",
      2,
    );
  } finally {
    // Unpark before asserting, even on timeout: release so a failed exact-count
    // pin must not leave the gated build hanging for the test timeout to decide.
    releaseAll!();
  }
  const out = await done;
  expect(parkedPeak).toBe(4);
  expect(out.swarms.map((s) => s.id)).toEqual(Array.from({ length: ROOTS }, (_, i) => `paseo:root-${i}`));
});

// Per-tree timeline pool (server/paseo-watch.ts misses window, TIMELINE_FETCH_CONCURRENCY
// = 8): bounded async workers pull miss indices in order; results land by index.
// Pin the banded form against the one-thread sequential reference: >8 misses in one
// tree (more than one band), every miss parked at a gate, every job exactly
// once (exact fetch count + per-id count), post texts equal to a fresh
// sequential fetch loop over the same agents (posts carry the per-id fetch
// text, so a band starting one miss late swaps texts and fails the byte
// compare), and the destination is the bounded pool itself (peak === 8 at
// the gate, so a sequential fallback cannot pass by coincidence).
test("per-tree timeline pool equals the sequential reference, every miss once, peak 8", async () => {
  const { buildPaseoSwarmsFromAgents, createPaseoCache } = await import("../server/paseo-watch");
  const { PARENT_LABEL } = await import("../server/paseo");
  const now = Date.parse("2026-12-10T12:00:00Z");
  const stamp = new Date(now - 1000).toISOString();
  const mk = (id: string, parent?: string) => ({
    id, provider: "p", model: null, title: id, status: "idle",
    labels: parent ? { [PARENT_LABEL]: parent } : {}, archivedAt: null,
    attentionReason: null, lastError: undefined, updatedAt: stamp, workspace: "w",
  });
  const KIDS = 11;
  const kids = Array.from({ length: KIDS }, (_, i) => `kid-${String(i).padStart(2, "0")}`);
  const agents = [mk("root-0"), ...kids.map((k) => mk(k, "root-0"))] as never[];
  const allIds = ["root-0", ...kids];
  const entry = (id: string) => ({ item: { type: "user_message", text: `fetch-${id}` }, timestamp: stamp, seqStart: 1, seqEnd: 1 });
  // Every miss parks on the gate until the test releases it: the pool fills
  // synchronously to its worker count (8), so peak === 8 is the exact verdict
  // (a sequential fallback peaks at 1 and never passes by coincidence).
  let releaseAll!: () => void;
  const gate = new Promise<void>((resolve) => { releaseAll = resolve; });
  let inflight = 0;
  let peak = 0;
  const counts = new Map<string, number>();
  const paseo = {
    agents: {
      ref: (id: string) => ({
        timeline: {
          refetch: async () => {
            counts.set(id, (counts.get(id) ?? 0) + 1);
            inflight++;
            peak = Math.max(peak, inflight);
            try {
              await gate;
              return { epoch: "e", hasOlder: false, startCursor: null, entries: [entry(id)] };
            } finally {
              inflight--;
            }
          },
        },
      }),
    },
  } as never;
  const done = buildPaseoSwarmsFromAgents(paseo, createPaseoCache(), agents, undefined, { now });
  let settled = false;
  void done.then(() => { settled = true; }, () => { settled = true; });
  try {
    await waitFor(() => peak === 8 || settled, 5000, "per-tree pool parks at TIMELINE_FETCH_CONCURRENCY", 2);
  } finally {
    releaseAll();
  }
  const out = await done;
  expect(peak, "per-tree pool peak").toBe(8);
  // Every job exactly once: exact total and per-id counts.
  expect([...counts.values()].reduce((a, b) => a + b, 0)).toBe(allIds.length);
  for (const id of allIds) expect(counts.get(id), id).toBe(1);
  const banded = out.swarms[0]!;
  expect(banded.id).toBe("paseo:root-0");
  // Sequential reference: a fresh sequential fetch loop over the same agents
  // (the gate is released, so these settle one at a time in BFS order).
  const seqTexts: string[] = [];
  for (const id of allIds) {
    const page = await (paseo as never as { agents: { ref: (i: string) => { timeline: { refetch: () => Promise<{ entries: { item: { text: string } }[] }> } } } }).agents.ref(id).timeline.refetch();
    seqTexts.push(...page.entries.map((e) => e.item.text));
  }
  // Posts are built from each agent's own fetch text; a band off by one miss
  // lands another agent's text on this post and breaks the set equality.
  const bandedTexts = banded.posts.map((p) => p.text).sort();
  expect(bandedTexts).toEqual([...seqTexts].sort());
  for (const id of allIds) expect(bandedTexts, id).toContain(`fetch-${id}`);
  // The sequential reference loop above fetched again; the banded counts were
  // already asserted exactly-once before it.
});

// boundedSwarmJson lanes (index.server.ts, via the real swarm.raw RPC): the
// ASCII fast lane, the byte-encode lane, and the RAW/4 char bound must each
// agree byte-for-byte with the scalar reference (encode whole, cut on a
// UTF-8 lead byte). Existing pins cover a 300KiB ASCII tail (char length),
// 100k 3-/4-byte chars (byte budget + no lone surrogate), and a mixed
// euro/astral run past budget. No pin covers: the exact RAW boundary (bytes ==
// RAW ships whole, +1 truncates), a string in (RAW/4, RAW] chars whose
// bytes exceed RAW (the encode lane decides, not the ASCII lane), and the
// lead-byte walk at a continuation cut. Fixtures tune the serialized length
// to the boundary via the post text.
test("boundedSwarmJson byte-boundary lanes match the scalar encode reference", async () => {
  const { handlerServer, scratchRoot } = await import("./scratch");
  const { registerSwarmServer } = await import("../index.server");
  const { rawRpc } = await import("../shared/swarm");
  const { server: rawServer, handlers } = handlerServer();
  registerSwarmServer(rawServer as never, {});
  const fn = handlers.get(rawRpc.name);
  if (!fn) throw new Error("swarm.raw not registered");
  const RAW = 256 * 1024;
  const encoder = new TextEncoder();
  let stamp = 1_700_000_000_000;
  const runCase = async (fill: string, fillChars: number) => {
    const agent = { id: "root01", provider: "claude", model: null, title: "lead", status: "idle", labels: {}, archivedAt: null, attentionReason: null, lastError: undefined, updatedAt: new Date((stamp += 60_000)).toISOString(), internal: false };
    const kid = { ...agent, id: "kid001", provider: "codex", title: "kid", labels: { "paseo.parent-agent-id": "root01" } };
    const paseo = {
      agents: {
        list: async () => ({
          entries: [agent, kid].map((a) => ({ agent: { ...a }, project: { projectName: "p" } })),
          pageInfo: { hasMore: false, nextCursor: null },
        }),
        ref: (_id: string) => ({
          timeline: {
            refetch: async () => ({
              epoch: "e",
              hasOlder: false,
              startCursor: null,
              entries: [{ item: { type: "user_message", text: fill.repeat(fillChars) }, timestamp: agent.updatedAt, seqStart: 1, seqEnd: 1 }],
            }),
          },
        }),
      },
    };
    const out = (await fn({ id: "paseo:root01" }, { paseo })) as { files: { name: string; text: string; truncated: boolean }[] };
    const file = out.files[0]!;
    expect(file.name).toBe("swarm.json");
    return file;
  };
  const small = await runCase("x", 10);
  expect(small.truncated).toBe(false);
  expect(small.text.startsWith("{")).toBe(true);
  expect(small.text.endsWith("}")).toBe(true);
  // The fill is copied into three serialized slots (root member last, root
  // post, kid post), so serialized length grows 3 bytes per fill char.
  // Probe two sizes to measure the slope, then binary-size the fill so the
  // whole JSON is exactly RAW bytes (ships whole) and RAW+3 (truncates).
  const probe100 = await runCase("x", 100);
  const probe101 = await runCase("x", 101);
  const perChar = encoder.encode(probe101.text).length - encoder.encode(probe100.text).length;
  expect(perChar).toBe(3);
  const overhead = encoder.encode(probe100.text).length - perChar * 100;
  const exactFill = (RAW - overhead) / perChar;
  expect(Number.isInteger(exactFill)).toBe(true);
  const atExact = await runCase("x", exactFill);
  expect(encoder.encode(atExact.text).length).toBe(RAW);
  expect(atExact.truncated, "exactly RAW bytes ships whole").toBe(false);
  expect(atExact.text.endsWith("}")).toBe(true);
  const oneOver = await runCase("x", exactFill + 1);
  expect(oneOver.truncated, "RAW+3 bytes truncates").toBe(true);
  expect(oneOver.text.length).toBe(RAW);
  expect(oneOver.text.endsWith("}")).toBe(true);
  // Encode lane: 200k 2-byte chars = 400k bytes, chars in (RAW/4, RAW].
  // The ASCII lane must not fire; the byte cut lands on a lead byte.
  const twoByte = await runCase("é", 200_000);
  expect(twoByte.truncated).toBe(true);
  expect(encoder.encode(twoByte.text).length).toBeLessThanOrEqual(RAW + 2);
  expect(encoder.encode(twoByte.text).length).toBeGreaterThan(RAW - 2);
  expect(twoByte.text).not.toContain("�");
  expect(twoByte.text.endsWith("}")).toBe(true);
  const fourByte = await runCase("\u{1F600}", 100_000);
  expect(fourByte.truncated).toBe(true);
  expect(encoder.encode(fourByte.text).length).toBeLessThanOrEqual(RAW + 3);
  expect(fourByte.text).not.toContain("�");
  expect(typeof scratchRoot).toBe("function");
});

// SIMD-review lane equivalence (auto-fix, test-only): boundedSwarmJson's
// three lanes (RAW/4 fast path, ASCII char tail, byte-encode + lead-byte
// walk) must each agree byte-for-byte with the scalar reference (encode
// whole, cut on a UTF-8 lead byte). The byte-boundary pin above asserts
// lengths/flags only, so a lane drift that keeps the length (ASCII lane
// firing on a multibyte string, walk off by one byte, RAW/4 bound moved)
// passes it. Every case below compares the full text + truncated flag
// against that reference, built from the real serialized swarm (probe
// template with the fill in all three slots, per-case updatedAt so the
// build cache cannot serve the probe's swarm).
test("boundedSwarmJson lanes match the scalar encode reference byte-for-byte on every lane", async () => {
  const { handlerServer } = await import("./scratch");
  const { registerSwarmServer } = await import("../index.server");
  const { rawRpc } = await import("../shared/swarm");
  const { server: rawServer, handlers } = handlerServer();
  registerSwarmServer(rawServer as never, {});
  const fn = handlers.get(rawRpc.name);
  if (!fn) throw new Error("swarm.raw not registered");
  const RAW = 256 * 1024;
  const encoder = new TextEncoder();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  // Scalar reference: encode whole, ship if within budget, else cut on a
  // UTF-8 lead byte (continuation bytes are 10xxxxxx).
  const reference = (text: string): { text: string; truncated: boolean } => {
    const bytes = encoder.encode(text);
    if (bytes.length <= RAW) return { text, truncated: false };
    let start = bytes.length - RAW;
    while ((bytes[start]! & 0xc0) === 0x80) start++;
    return { text: decoder.decode(bytes.subarray(start)), truncated: true };
  };
  // A distinct updatedAt per case: the build cache keys on it, so a reused
  // stamp would serve the probe's swarm for every later case. The scalar
  // full text rewrites the probe's stamp to the case's (the post times are
  // that stamp verbatim), so the reference still matches byte-for-byte.
  let stampMs = 1_700_000_000_000;
  const nextStamp = (): string => new Date((stampMs += 60_000)).toISOString();
  const runCase = async (fillText: string, at: string) => {
    const agent = { id: "root01", provider: "claude", model: null, title: "lead", status: "idle", labels: {}, archivedAt: null, attentionReason: null, lastError: undefined, updatedAt: at, internal: false };
    const kid = { ...agent, id: "kid001", provider: "codex", title: "kid", labels: { "paseo.parent-agent-id": "root01" } };
    const paseo = {
      agents: {
        list: async () => ({
          entries: [agent, kid].map((a) => ({ agent: { ...a }, project: { projectName: "p" } })),
          pageInfo: { hasMore: false, nextCursor: null },
        }),
        ref: (_id: string) => ({
          timeline: {
            refetch: async () => ({
              epoch: "e",
              hasOlder: false,
              startCursor: null,
              entries: [{ item: { type: "user_message", text: fillText }, timestamp: at, seqStart: 1, seqEnd: 1 }],
            }),
          },
        }),
      },
    };
    const out = (await fn({ id: "paseo:root01" }, { paseo })) as { files: { name: string; text: string; truncated: boolean }[] };
    const file = out.files[0]!;
    expect(file.name).toBe("swarm.json");
    return file;
  };
  // Full serialized text for a fill: the probe's swarm with the sentinel
  // replaced in all three slots (member last, root post, kid post). The
  // fills below need no JSON escaping (plain letters / multibyte chars).
  const probeAt = nextStamp();
  const probe = await runCase("@@FILL@@", probeAt);
  expect(probe.truncated).toBe(false);
  expect(probe.text.split("@@FILL@@").length - 1).toBe(3);
  const fullFor = (fillText: string, at: string): string => probe.text.split("@@FILL@@").join(fillText).split(probeAt).join(at);
  // Lane census: the cases must actually take the lanes they name (counted
  // from the reference shapes), not pass on a wrong-lane coincidence.
  const lanes = { underQuarter: 0, asciiTail: 0, encodeUnder: 0, encodeTrunc: 0 };
  const cases: [string, string][] = [
    // RAW/4 lane: chars <= RAW/4 ships whole however multibyte.
    ["under-quarter multibyte", "é".repeat(20_000)],
    // ASCII lane: chars > RAW, all ASCII -> char tail == byte tail.
    ["ascii tail", "x".repeat(120_000)],
    // Encode lane, ships whole: chars in (RAW/4, RAW], bytes <= RAW.
    ["encode lane under", "é".repeat(30_000)],
    // Encode lane, truncates with the lead-byte walk stepping 1 (2-byte)
    // and 2 (3-byte): the cut lands mid-character and must advance to
    // the next lead byte, in-band (chars in (RAW/4, RAW]).
    ["encode trunc walk1", "é".repeat(70_000)],
    ["encode trunc walk2", "€".repeat(60_000)],
    // Encode lane truncates, chars > RAW but a multibyte char early
    // forbids the ASCII lane (bytes > chars): head multibyte, x tail.
    ["multibyte head blocks ascii lane", "é".repeat(1_000) + "x".repeat(300_000)],
    // 4-byte chars over RAW bytes (chars in (RAW/4, RAW] at 70k fills).
    ["4-byte trunc", "\u{1F600}".repeat(70_000)],
  ];
  let walked = 0;
  for (const [label, fillText] of cases) {
    const at = nextStamp();
    const full = fullFor(fillText, at);
    const expected = reference(full);
    const bytes = encoder.encode(full);
    let walk = 0;
    if (bytes.length > RAW) {
      let s = bytes.length - RAW;
      while ((bytes[s]! & 0xc0) === 0x80) { s++; walk++; }
    }
    if (full.length <= RAW / 4) lanes.underQuarter++;
    else if (full.length > RAW && [...full].every((c) => c.codePointAt(0)! <= 0x7f)) lanes.asciiTail++;
    else if (!expected.truncated) lanes.encodeUnder++;
    else lanes.encodeTrunc++;
    if (walk > 0) walked++;
    const got = await runCase(fillText, at);
    expect(got.truncated, label).toBe(expected.truncated);
    expect(got.text, label).toBe(expected.text);
  }
  // Every lane ran, and the lead-byte walk stepped at least once: dropping
  // any lane guard (e.g. ascii lane firing whenever chars > RAW) flips a
  // byte compare above while the length-only pin stays green.
  expect(lanes.underQuarter).toBeGreaterThan(0);
  expect(lanes.asciiTail).toBe(1);
  expect(lanes.encodeUnder).toBeGreaterThan(0);
  expect(lanes.encodeTrunc).toBeGreaterThan(0);
  expect(walked).toBeGreaterThan(0);
});

// summarizeSwarms party lanes (index.server.ts): the watch pin covers the
// rank-sort reference on an interleaved working/waiting/killed roster with
// no support member and PARTY_SIZE met by the top ranks alone. The two
// early-continue lanes beside the buckets are unpinned in combination: a
// support member (narrator/monitor role, server/agy.ts isSupport) must
// neither enter a bucket nor consume a party slot, and the coordinator
// must be excluded even at the top working rank. A support working member
// placed first would silently eat a slot if the support gate drifted.
// Scalar reference: filter to non-coordinator, non-support, stable rank
// sort, slice PARTY_SIZE.
test("summarize party excludes support and coordinator lanes vs the rank-sort reference", async () => {
  const { handlerServer, scratchRoot } = await import("./scratch");
  const { registerSwarmServer } = await import("../index.server");
  const { listSwarmsRpc, PARTY_SIZE } = await import("../shared/swarm");
  const { server, handlers } = handlerServer();
  const root = scratchRoot("narrator-party-support-");
  registerSwarmServer(server as never, { agyRoot: root });
  const fn = handlers.get(listSwarmsRpc.name);
  if (!fn) throw new Error("list handler not registered");
  const { mkdirSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const conv = "0f8fad5b-d9cb-469f-a165-70867728950e";
  const dir = join(root, "antigravity-cli", "brain", conv, ".system_generated", "swarm");
  mkdirSync(dir, { recursive: true });
  const member = (extra: object = {}) => ({ wake_mode: "mentions", ...extra });
  // Roster order: coordinator (working rank would be top), a working
  // narrator (support), working w0, a working monitor (support), working
  // w1, waiting i0. Party must be exactly w0, w1, i0.
  const roster = JSON.stringify({
    title: "party support",
    members: {
      coordinator: member({ role: "Coordinator", wake_mode: "working" }),
      narrator1: member({ role: "narrator", wake_mode: "working" }),
      w0: member({ wake_mode: "working" }),
      mon1: member({ role: "monitor", wake_mode: "working" }),
      w1: member({ wake_mode: "working" }),
      i0: member({}),
    },
  });
  writeFileSync(join(dir, "members.json"), roster);
  writeFileSync(join(dir, "board.jsonl"), "");
  const out = (await fn({ source: "antigravity" }, { paseo: {} })) as { swarms: { party: { name: string; state: string }[]; coordinator: string }[] };
  const everyone = [
    ["coordinator", "working"], ["narrator1", "working"], ["w0", "working"],
    ["mon1", "working"], ["w1", "working"], ["i0", "waiting"],
  ].map(([name, state]) => ({ name: name!, state: state! }));
  const rank = (s: string) => (s === "working" ? 0 : s === "waiting" ? 1 : 2);
  const support = new Set(["narrator1", "mon1"]);
  const reference = everyone
    .filter((m) => m.name !== "coordinator" && !support.has(m.name))
    .slice()
    .sort((a, b) => rank(a.state) - rank(b.state))
    .slice(0, PARTY_SIZE);
  expect(out.swarms[0]?.party).toEqual(reference);
  expect(out.swarms[0]?.party).toEqual([
    { name: "w0", state: "working" },
    { name: "w1", state: "working" },
    { name: "i0", state: "waiting" },
  ]);
});

// Silent-fallback verdict (benchmark-review auto-fix lane): keysLikely's
// throwing-matchMedia lane cached {matches:false} with no stderr, so a broken
// webview read exactly like a real coarse-pointer device (key hints hidden,
// frame looks intentional) and no record named the unknown capability. The
// cache is frame-constant, so the notice fires once beside it (the spy counts
// stderr lines, never a wall budget): dropping the print fails here while the
// cached false and the single matchMedia entry are unchanged.
// Serial: the lanes below assign the process-global console.error (and
// matchMedia) — under --concurrent a sibling's assignment/restore lands
// mid-window and steals the notices this lane counts (proven: 0 hits).
test.serial("keysLikely throwing matchMedia warns once that its verdict decides nothing", async () => {
  const g = globalThis as unknown as { matchMedia?: ((q: string) => { matches: boolean }) | undefined };
  const prev = g.matchMedia;
  const realError = console.error;
  const errs: string[] = [];
  let calls = 0;
  console.error = (...a: unknown[]) => { errs.push(a.map(String).join(" ")); };
  g.matchMedia = () => {
    calls++;
    throw new Error("broken webview");
  };
  try {
    const fresh = await import(`../client/keys?keys-warn=${Date.now()}${Math.random()}`);
    expect(fresh.keysLikely()).toBe(false);
    expect(fresh.keysLikely()).toBe(false);
    expect(fresh.keysLikely()).toBe(false);
    expect(calls).toBe(1);
    const hits = errs.filter((m) => m.includes("matchMedia threw") && m.includes("decides nothing"));
    expect(hits).toHaveLength(1);
  } finally {
    console.error = realError;
    if (prev === undefined) delete g.matchMedia;
    else g.matchMedia = prev;
  }
});

// Silent-fallback verdict (benchmark-review auto-fix lane): keysLikely's
// missing-matchMedia lane read false exactly like a coarse pointer with no
// stderr, so key hints hid for a capability nobody named. Now cached false
// with one decides-nothing notice beside it (counts, not wall time): dropping
// the print fails here while the cached false is unchanged.
test.serial("keysLikely missing matchMedia warns once that its verdict decides nothing", async () => {
  const g = globalThis as unknown as { matchMedia?: ((q: string) => { matches: boolean }) | undefined };
  const prev = g.matchMedia;
  const realError = console.error;
  const errs: string[] = [];
  console.error = (...a: unknown[]) => { errs.push(a.map(String).join(" ")); };
  delete g.matchMedia;
  try {
    const fresh = await import(`../client/keys?keys-missing=${Date.now()}${Math.random()}`);
    expect(fresh.keysLikely()).toBe(false);
    expect(fresh.keysLikely()).toBe(false);
    expect(errs.filter((m) => m.includes("matchMedia unavailable") && m.includes("decides nothing"))).toHaveLength(1);
  } finally {
    console.error = realError;
    if (prev === undefined) delete g.matchMedia;
    else g.matchMedia = prev;
  }
});

// Silent-fallback verdict (benchmark-review auto-fix lane): makePusher
// dropped a snapshot on a throwing prepare/push/commit with bare
// `continue`/empty catch, so a lost frame read exactly like a delivered
// one and its dedupe state never advanced with no record naming it. Each
// site now prints once that it decides nothing (stream, delivery order and
// no-commit-on-failure verdicts unchanged). Counts via delivered/committed
// lists and stderr lines, never a wall budget.
test.serial("makePusher names dropped snapshots on throwing prepare/push/commit", async () => {
  const { makePusher } = await import("../index.server");
  const ac = new AbortController();
  const delivered: string[] = [];
  const committed: string[] = [];
  const emit = makePusher<string>(
    async (ev) => {
      if (ev === "pushboom") throw new Error("push boom");
      delivered.push(ev);
    },
    ac.signal,
    (ev) => {
      if (ev === "prepboom") throw new Error("prepare boom");
      return { event: ev, commit: () => { if (ev === "commitboom") throw new Error("commit boom"); committed.push(ev); } };
    },
  );
  const realError = console.error;
  const errs: string[] = [];
  console.error = (...a: unknown[]) => { errs.push(a.map(String).join(" ")); };
  try {
    emit("A");
    await waitFor(() => delivered.length === 1, 5000, "pusher to deliver A");
    emit("prepboom");
    emit("B");
    await waitFor(() => delivered.length === 2, 5000, "pusher to deliver B past throwing prepare");
    emit("pushboom");
    emit("C");
    await waitFor(() => delivered.length === 3, 5000, "pusher to deliver C past throwing push");
    emit("commitboom");
    await waitFor(() => delivered.length === 4, 5000, "pusher to deliver commitboom");
    emit("D");
    await waitFor(() => delivered.length === 5, 5000, "pusher to deliver D past throwing commit");
  } finally {
    console.error = realError;
    ac.abort();
  }
  expect(delivered).toEqual(["A", "B", "C", "commitboom", "D"]);
  expect(committed).toEqual(["A", "B", "C", "D"]);
  expect(errs.filter((m) => m.includes("prepare failed") && m.includes("decides nothing"))).toHaveLength(1);
  expect(errs.filter((m) => m.includes("push failed") && m.includes("decides nothing"))).toHaveLength(1);
  expect(errs.filter((m) => m.includes("commit failed") && m.includes("decides nothing"))).toHaveLength(1);
});

// Silent-fallback verdict (benchmark-review auto-fix lane): runPaseoWatch
// teardown swallowed release/unsubscribe throws with `catch {}` /
// `.catch(() => {})`, so a leaked daemon subscription read as a clean abort
// and no record named it. Each site now prints once that it decides nothing
// (the finally still never throws, so the watch's own error/abort verdict is
// unchanged). Drive onlyRoot with a timeline sub whose unsubscribe throws and
// a subscription whose release rejects, abort, and pin both notices plus the
// clean resolve. Counts, not wall time: the pinned lines are the verdict.
test.serial("runPaseoWatch teardown names failed releases instead of swallowing them silently", async () => {
  const { runPaseoWatch, createPaseoCache } = await import("../server/paseo-watch");
  const { PARENT_LABEL } = await import("../server/paseo");
  const now = Date.parse("2026-12-10T12:00:00Z");
  const stamp = new Date(now - 1000).toISOString();
  const mk = (id: string, parent?: string) => ({
    id, provider: "p", model: null, title: id, status: "running",
    labels: parent ? { [PARENT_LABEL]: parent } : {}, archivedAt: null,
    attentionReason: null, lastError: undefined, updatedAt: stamp, workspace: "w",
  });
  const agents = [mk("root-1"), mk("kid-1", "root-1")];
  let timelineUnsub: (() => void) | null = null;
  const paseo = {
    agents: {
      list: async () => ({
        entries: agents.map((a) => ({ agent: { ...a }, project: { projectName: "p" } })),
        pageInfo: { hasMore: false, nextCursor: null },
        subscriptionId: "s1",
        subscription: {
          subscribe: (_obs: unknown) => () => {},
          release: async () => { throw new Error("release boom"); },
        },
      }),
      ref: (_id: string) => ({
        timeline: {
          refetch: async () => ({ epoch: "e", hasOlder: false, startCursor: null, entries: [] }),
          subscribe: (_cb: never) => {
            const unsub = () => { throw new Error("unsub boom"); };
            timelineUnsub = unsub;
            return Object.assign(unsub, { ready: Promise.resolve() });
          },
        },
      }),
    },
  } as never;
  const controller = new AbortController();
  const realError = console.error;
  const errs: string[] = [];
  console.error = (...a: unknown[]) => { errs.push(a.map(String).join(" ")); };
  try {
    const watch = runPaseoWatch(paseo, createPaseoCache(), controller.signal, (s) => s, () => {}, { onlyRoot: "root-1" });
    // Wait until the running kid's timeline sub exists (syncTimelineSubs ran),
    // by work count not wall time: poll the captured unsubscribe.
    await waitFor(() => timelineUnsub !== null, 5000, "kid timeline subscribed");
    controller.abort();
    await watch;
  } finally {
    console.error = realError;
  }
  expect(errs.filter((m) => m.includes("timeline unsubscribe") && m.includes("decides nothing")).length).toBeGreaterThanOrEqual(1);
  expect(errs.filter((m) => m.includes("subscription release failed") && m.includes("decides nothing"))).toHaveLength(1);
});

// A running kid whose timeline handle has no subscribe (or returns no ready
// promise) must be named as deciding nothing, not skipped as clean. Count
// the named lanes by work, not wall time.
test.serial("runPaseoWatch names unavailable timeline subscribe/ready instead of silently skipping", async () => {
  const { runPaseoWatch, createPaseoCache } = await import("../server/paseo-watch");
  const { PARENT_LABEL } = await import("../server/paseo");
  const now = Date.parse("2026-12-10T12:00:00Z");
  const stamp = new Date(now - 1000).toISOString();
  const mk = (id: string, parent?: string) => ({
    id, provider: "p", model: null, title: id, status: "running",
    labels: parent ? { [PARENT_LABEL]: parent } : {}, archivedAt: null,
    attentionReason: null, lastError: undefined, updatedAt: stamp, workspace: "w",
  });
  const agents = [mk("root-1"), mk("kid-nosub", "root-1"), mk("kid-noready", "root-1")];
  const paseo = {
    agents: {
      list: async () => ({
        entries: agents.map((a) => ({ agent: { ...a }, project: { projectName: "p" } })),
        pageInfo: { hasMore: false, nextCursor: null },
        subscriptionId: "s1",
        subscription: {
          subscribe: (_obs: unknown) => () => {},
          release: async () => {},
        },
      }),
      ref: (id: string) => ({
        timeline: id === "kid-nosub"
          ? { refetch: async () => ({ epoch: "e", hasOlder: false, startCursor: null, entries: [] }) }
          : {
              refetch: async () => ({ epoch: "e", hasOlder: false, startCursor: null, entries: [] }),
              subscribe: (_cb: never) => () => {},
            },
      }),
    },
  } as never;
  const controller = new AbortController();
  const realError = console.error;
  const errs: string[] = [];
  console.error = (...a: unknown[]) => { errs.push(a.map(String).join(" ")); };
  try {
    const watch = runPaseoWatch(paseo, createPaseoCache(), controller.signal, (s) => s, () => {}, { onlyRoot: "root-1" });
    await waitFor(() => errs.some((m) => m.includes("kid-noready")), 5000, "both timeline lanes named");
    controller.abort();
    await watch;
  } finally {
    console.error = realError;
  }
  expect(errs.filter((m) => m.includes("timeline subscribe unavailable for kid-nosub") && m.includes("decides nothing"))).toHaveLength(1);
  expect(errs.filter((m) => m.includes("timeline subscribe returned no ready promise for kid-noready") && m.includes("decides nothing"))).toHaveLength(1);
});

// Silent-fallback verdict (benchmark-review auto-fix lane): runPaseoWatch's
// fail() kept only the first error; a later rebuild/timeline failure was
// dropped with no record, so a second fault read as the survivor. The first
// error still decides the watch; each later one now prints once beside it.
// Counts (stderr lines), never wall time: dropping the print fails here.
test("runPaseoWatch names later failures dropped behind the first", async () => {
  const { runPaseoWatch, createPaseoCache } = await import("../server/paseo-watch");
  const { PARENT_LABEL } = await import("../server/paseo");
  const now = Date.parse("2026-12-10T12:00:00Z");
  const stamp = new Date(now - 1000).toISOString();
  const mk = (id: string, parent?: string) => ({
    id, provider: "p", model: null, title: id, status: "running",
    labels: parent ? { [PARENT_LABEL]: parent } : {}, archivedAt: null,
    attentionReason: null, lastError: undefined, updatedAt: stamp, workspace: "w",
  });
  const agents = [mk("root-1"), mk("kid-1", "root-1"), mk("kid-2", "root-1")];
  const rejectReady: ((e: Error) => void)[] = [];
  const paseo = {
    agents: {
      list: async () => ({
        entries: agents.map((a) => ({ agent: { ...a }, project: { projectName: "p" } })),
        pageInfo: { hasMore: false, nextCursor: null },
        subscriptionId: "s1",
        subscription: {
          subscribe: (_obs: unknown) => () => {},
          release: async () => {},
        },
      }),
      ref: (_id: string) => ({
        timeline: {
          refetch: async () => ({ epoch: "e", hasOlder: false, startCursor: null, entries: [] }),
          subscribe: (_cb: never) => {
            const ready = new Promise<unknown>((_resolve, reject) => { rejectReady.push(reject); });
            void ready.catch(() => {});
            return Object.assign(() => {}, { ready });
          },
        },
      }),
    },
  } as never;
  const controller = new AbortController();
  const realError = console.error;
  const errs: string[] = [];
  console.error = (...a: unknown[]) => { errs.push(a.map(String).join(" ")); };
  let watchError: unknown;
  try {
    const watch = runPaseoWatch(paseo, createPaseoCache(), controller.signal, (s) => s, () => {}, { onlyRoot: "root-1" })
      .catch((e: unknown) => { watchError = e; });
    await waitFor(() => rejectReady.length >= 2, 5000, "both kid timelines subscribed");
    rejectReady[0]!(new Error("first boom"));
    await waitFor(() => watchError !== undefined, 5000, "watch to fail on first ready rejection");
    rejectReady[1]!(new Error("second boom"));
    await waitFor(() => errs.some((m) => m.includes("later failure dropped") && m.includes("second boom")), 5000, "second failure named");
    await watch;
  } finally {
    console.error = realError;
    controller.abort();
  }
  expect((watchError as Error)?.message).toBe("first boom");
  expect(errs.filter((m) => m.includes("later failure dropped") && m.includes("decides nothing"))).toHaveLength(1);
});
