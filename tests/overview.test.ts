import { expect, test } from "bun:test";
import { VIEW_MAX_BYTES, readView, sanitizeView } from "../server/overview";

const ROSTER = new Set(["coordinator", "docs-writer", "checker"]);
// Shape copied from a real narrator view.json (agy 1.5.25, "tiny date CLI" swarm).
const VIEW = {
  version: 1,
  as_of_seq: 13,
  updated_at: "2026-12-11T04:30:00Z",
  headline: "README.md approved by checker; work complete.",
  goal: { title: "Write and review date CLI docs", line: "Approved (#11, #12)." },
  running_summary: "All work finished and approved.",
  phase: { label: "Done", index: 3, total: 3 },
  attention: [
    { id: "a1", kind: "fyi", severity: "low", title: "note", why: "", refs: [{ seq: 2 }] },
    {
      id: "a2",
      kind: "decision",
      severity: "high",
      title: "pick a license",
      why: "checker asked",
      refs: [{ member: "checker" }],
      actions: [
        { type: "open_conv", target: "checker" },
        { type: "url", target: "http://example.com", label: "plain http" },
        { type: "url", target: "https://spdx.org/licenses/", label: "SPDX" },
        { type: "file", target: "/etc/passwd" },
        { type: "board_post", target: 99 },
      ],
    },
    { id: "a3", kind: "bogus", severity: "urgent", title: "uncited", refs: [] },
  ],
  workstreams: [
    { id: "ws-readme", title: "README.md", owners: ["docs-writer", "ghost"], state: "done", note: "Approved in #11", refs: [{ seq: 11 }] },
    { id: "ws-future", title: "future", owners: [], state: "weird", refs: [{ seq: 40 }] },
  ],
  threads: [{ id: "t-date-cli", title: "Date CLI", goal: "Ship it.", now: "Approved", workstreams: ["ws-readme", "ws-future"] }],
  milestones: [{ id: "m-12", text: "Checker approved", refs: [{ seq: 12 }, { seq: 13 }] }],
  risks: [],
};

test("narrator view is checked like agy checks it", () => {
  const o = sanitizeView(VIEW, ROSTER, 13);
  expect(o?.goal).toEqual({ title: "Write and review date CLI docs", line: "Approved (#11, #12)." });
  expect(o?.phase).toEqual({ label: "Done", index: 3, total: 3 });
  // uncited a3 dropped, decision ranked before fyi
  expect(o?.attention.map((a) => [a.id, a.kind, a.severity])).toEqual([
    ["a2", "decision", "high"],
    ["a1", "fyi", "low"],
  ]);
  expect(o?.attention[0]?.actions).toEqual([
    { type: "open_conv", target: "checker", label: "Open checker" },
    { type: "url", target: "https://spdx.org/licenses/", label: "SPDX" },
  ]);
  // ws-future cites a post past the board head, so it has no refs left and is dropped
  expect(o?.workstreams.map((w) => [w.id, w.owners, w.state, w.progress])).toEqual([["ws-readme", ["docs-writer"], "done", null]]);
  const progress = (w: object) => sanitizeView({ workstreams: [{ id: "w", title: "t", refs: [{ seq: 1 }], ...w }] }, ROSTER, 13)?.workstreams[0]?.progress;
  expect(progress({ note: "14/30 tokens ported" })).toEqual({ done: 14, total: 30 });
  expect(progress({ note: "3 of 4 files" })).toEqual({ done: 3, total: 4 });
  expect(progress({ note: "at 12/1 PM, cl/12/34" })).toBeNull();
  expect(progress({ progress: { done: 9, total: 4 } })).toEqual({ done: 4, total: 4 });
  expect(progress({ progress: 42 })).toEqual({ done: 42, total: 100 });
  expect(o?.threads[0]?.workstreams).toEqual(["ws-readme"]);
  expect(o?.milestones[0]?.refs).toEqual([{ seq: 12 }, { seq: 13 }]);
  expect(sanitizeView([], ROSTER, 13)).toBeNull();
});

test("a torn or oversized view keeps the last good parse, marked stale", () => {
  const path = "mem:view.json";
  expect(readView(path, null, ROSTER, 13)).toBeNull();
  expect(readView(path, JSON.stringify(VIEW), ROSTER, 13)?.stale).toBe(false);
  const torn = readView(path, '{"headline": "half', ROSTER, 13);
  expect([torn?.stale, torn?.headline]).toEqual([true, VIEW.headline]);
  const big = JSON.stringify({ ...VIEW, headline: "x".repeat(VIEW_MAX_BYTES) });
  expect(readView(path, big, ROSTER, 13)?.stale).toBe(true);
  expect(readView(path, null, ROSTER, 13)).toBeNull();
  expect(readView(path, "{", ROSTER, 13)).toBeNull();
});

test("attention is ranked by severity, keeping the narrator's order within one", () => {
  const items = [
    { id: "d", kind: "decision", severity: "med", title: "d", refs: [{ seq: 1 }] },
    { id: "f", kind: "failure", severity: "high", title: "f", refs: [{ seq: 1 }] },
    { id: "r", kind: "review", severity: "med", title: "r", refs: [{ seq: 1 }] },
  ];
  expect(sanitizeView({ attention: items }, ROSTER, 13)?.attention.map((a) => a.id)).toEqual(["f", "d", "r"]);
});
