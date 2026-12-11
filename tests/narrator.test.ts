import { expect, test } from "bun:test";
import { parseAgySwarm } from "../server/agy";
import { feedbackDraft, feedbackTarget, framePayload, narratorDocument, navigateAction } from "../shared/narrator";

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
