import { expect, test } from "bun:test";

// The drawn-name cap counting drawn (non-support) names, split into its own
// file from tests/gifcap.test.ts (gate time): per-file timings (.gate/
// timings.json) recorded gifcap.test.ts at 12.25s of a 42.16s sum on 4 cores
// with a 12.78s wall — its two cap tests alone 6.42s + 5.82s (junit time)
// ran sequentially in one worker, so the file alone set the wall floor.
// Bun parallelises by file, so as its own file this encode runs side by
// side with gifcap.test.ts and the rest of the suite instead of extending
// the chain that ends last. No assertion moves: same board, same pin.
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
