import { expect, test } from "bun:test";

// The drawn-name cap GIF encodes split out of stash.test.ts (gate time):
// per-file timings (.gate/timings.json) recorded stash.test.ts at 22.5s of a
// 60.2s sum, its two cap tests alone 9.5s + 12.3s (junit time), against a
// 22.5s wall floor on 4 cores. Bun parallelises by file, so a file's tests
// run sequentially in one worker; as their own file the two encodes run
// side by side with the rest of the suite instead of extending the chain
// that ends last. No assertion moves: same boards, same pins.

// Past the drawn-name cap (171 names = a 2018px canvas) the export must stay
// bounded: a board naming thousands of one-off ghosts previously rendered a
// 65535px canvas per frame (fill + edge stepping + LZW over every pixel,
// >120s at 6000 ghosts) for nodes that mostly clipped off-canvas anyway. Pin
// the header height at the capped layout, so lifting the cap fails here
// instead of silently restoring the unbounded export. Only 172 names are
// needed to prove the cap (600 distinct ghosts are cap+1 in appearance order
// once lead is counted): the bounded canvas costs the same per frame past
// the cap, so the smaller board carries the identical assertion in ~1/60 the
// posts and does not blow bun's 5s default timeout under parallel load — the
// 600-ghost form passed alone (~9s) and timed out whenever the suite ran
// --parallel, i.e. failed on scheduler load, not on behavior.
// The timeout below stays explicit (not the runner default) for the same
// reason: this is real GIF encode work, and under --parallel load a healthy
// encode can exceed 5s on a busy machine. The bound still refuses a hang.
test("renderSwarmGif caps drawn names: a ghost-heavy board exports at the bounded height", async () => {
  const { renderSwarmGif } = await import("../server/gif");
  type P = { seq: number; from: string; to: string[]; all: boolean; via: string[]; text: string; time: string; brief: boolean; channel: string };
  const mem = (name: string) => ({
    name, role: "", model: "m", state: "working" as const, last: "", agentId: null, support: false,
    alert: null, provider: "p", native: false, needsYou: false, activity: "", unread: null, channels: null,
  });
  // 171 ghosts + lead = 172 names, one past the 171 cap: uncapped this is
  // already rows=35 (2018px); an uncapped 600-ghost board would be far taller.
  // The assertion below pins the capped height either way.
  const posts: P[] = Array.from({ length: 171 }, (_, i) => ({
    seq: i + 1, from: "lead", to: ["g" + i], all: false, via: [], text: "x", time: "", brief: false, channel: "",
  }));
  const swarm = { id: "x", source: "paseo" as const, title: "demo", coordinator: "lead", members: [mem("lead")], posts, controls: [], overview: null, plan: null, narratorPage: null, canSend: true, workspace: "" };
  const gif = renderSwarmGif(swarm as never);
  expect(gif[8]! | (gif[9]! << 8)).toBe(2018); // TOP + ROW_GAP*35 + NODE_H at 171 drawn names
  expect(gif.length).toBeLessThan(20_000_000);
}, 30_000);

// The drawn-name cap must count drawn (non-support) names: a support name early
// in appearance order is skipped, so the 171st drawn ghost still draws and the
// 172nd does not. The hash pins the exact capped layout (height alone would
// also pass if the cap counted the support name and drew one fewer ghost).
test("renderSwarmGif cap counts drawn names past an early support name", async () => {
  const { renderSwarmGif } = await import("../server/gif");
  const { createHash } = await import("node:crypto");
  type P = { seq: number; from: string; to: string[]; all: boolean; via: string[]; text: string; time: string; brief: boolean; channel: string };
  const mem = (name: string, support = false) => ({
    name, role: "", model: "m", state: "working" as const, last: "", agentId: null, support,
    alert: null, provider: "p", native: false, needsYou: false, activity: "", unread: null, channels: null,
  });
  const posts: P[] = [
    { seq: 0, from: "lead", to: ["sup"], all: false, via: [], text: "x", time: "", brief: false, channel: "" },
    ...Array.from({ length: 200 }, (_, i) => ({
      seq: i + 1, from: "lead", to: ["g" + i], all: false, via: [], text: "x", time: "", brief: false, channel: "",
    })),
  ];
  const swarm = { id: "x", source: "paseo" as const, title: "demo", coordinator: "lead", members: [mem("lead"), mem("sup", true)], posts, controls: [], overview: null, plan: null, narratorPage: null, canSend: true, workspace: "" };
  const gif = renderSwarmGif(swarm as never);
  expect(gif[8]! | (gif[9]! << 8)).toBe(2018);
  expect(createHash("sha256").update(gif).digest("hex")).toBe("755f36592b0ad74f7502829a6fd6e37b78c6739c01bf28d1e57ab24c174598b5");
}, 30_000);

