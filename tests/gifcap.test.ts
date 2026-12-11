import { expect, test } from "bun:test";

// The drawn-name cap GIF encode: past the cap (171 names = a 2018px canvas)
// the export must stay bounded — a board naming thousands of one-off ghosts
// previously rendered a 65535px canvas per frame (fill + edge stepping + LZW
// over every pixel, >120s at 6000 ghosts) for nodes that mostly clipped
// off-canvas anyway. Pin the header height at the capped layout, so lifting
// the cap fails here instead of silently restoring the unbounded export.
//
// The ghosts arrive in ONE post's `to` list, not one post each: names are
// collected from from/to in appearance order either way, so the drawn set is
// identical, but the frame count is 1 instead of MAX_FRAMES (150). One post
// per ghost forced 150 full-canvas (720x2018) encodes (~6s alone, ~11.5s
// under --parallel load — junit time in .gate/) for a height assertion that
// is frame-count-independent; that encode alone set the gate wall floor.
// Sampled multi-frame rendering stays pinned by the >150-post tests in
// tests/narrator.test.ts and tests/stash.test.ts.
test("renderSwarmGif caps drawn names: a ghost-heavy board exports at the bounded height", async () => {
  const { renderSwarmGif } = await import("../server/gif");
  const mem = (name: string) => ({
    name, role: "", model: "m", state: "working" as const, last: "", agentId: null, support: false,
    alert: null, provider: "p", native: false, needsYou: false, activity: "", unread: null, channels: null,
  });
  const board = (ghosts: number) => ({
    id: "x", source: "paseo" as const, title: "demo", coordinator: "lead", members: [mem("lead")],
    posts: [{
      seq: 1, from: "lead", to: Array.from({ length: ghosts }, (_, i) => "g" + i),
      all: false, via: [], text: "x", time: "", brief: false, channel: "",
    }],
    controls: [], overview: null, plan: null, narratorPage: null, canSend: true, workspace: "",
  });
  // 600 ghosts = 601 distinct names: uncapped rows=120 (6766px), capped the
  // height is TOP + ROW_GAP*35 + NODE_H at 171 drawn names.
  const gif = renderSwarmGif(board(600) as never);
  expect(gif[8]! | (gif[9]! << 8)).toBe(2018); // TOP + ROW_GAP*35 + NODE_H at 171 drawn names
  expect(gif.length).toBeLessThan(20_000_000);
  // Past-cap ghosts change nothing drawn: the at-cap board (lead + 170 ghosts
  // = 171 names) renders byte-identical single-frame output.
  expect(renderSwarmGif(board(170) as never)).toEqual(gif);
  // Height alone passes a cap-count change whole rows taller that still
  // clips to 2018 (or a different drawn set at the same height): pin the
  // exact bytes, as gifcap2 does for its board, so any drawn-set or
  // layout drift past the cap fails here rather than passing bounded.
  const { createHash } = await import("node:crypto");
  expect(createHash("sha256").update(gif).digest("hex")).toBe("8d7d4c1a552d95fb5f462524bdbf109c71a54ed30f6373588455e234999d6d8f");
}, 30_000);

// The cap-counting encode (drawn names past an early support name) lives in
// tests/gifcap2.test.ts.
