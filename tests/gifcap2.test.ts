import { expect, test } from "bun:test";

// The drawn-name cap counting drawn (non-support) names: a support name early
// in appearance order must not consume a cap slot. The board is ONE post
// naming the support member then 200 ghosts: appearance order (lead, sup,
// g0..g199) and the drawn set (lead + g0..g169, 171 names) are the same as
// the former one-post-per-ghost board, but the frame count is 1 instead of
// MAX_FRAMES (150), so the encode costs ~0.1s instead of ~6s alone (~11s
// under --parallel load, junit time in .gate/) — that encode alone set the
// gate wall floor (figures are provenance from the run that prompted the
// change, not a gate verdict: no interleaved A/A comparison is kept). The sha256 pin still distinguishes a support slot being
// consumed (drawn set lead + g0..g168 renders different bytes), and the
// height pin distinguishes the cap being lifted (201 names -> 2354px).
test("renderSwarmGif cap counts drawn names past an early support name", async () => {
  const { renderSwarmGif } = await import("../server/gif");
  const { createHash } = await import("node:crypto");
  const mem = (name: string, support = false) => ({
    name, role: "", model: "m", state: "working" as const, last: "", agentId: null, support,
    alert: null, provider: "p", native: false, needsYou: false, activity: "", unread: null, channels: null,
  });
  const swarm = {
    id: "x", source: "paseo" as const, title: "demo", coordinator: "lead",
    members: [mem("lead"), mem("sup", true)],
    posts: [{
      seq: 1, from: "lead",
      to: ["sup", ...Array.from({ length: 200 }, (_, i) => "g" + i)],
      all: false, via: [], text: "x", time: "", brief: false, channel: "",
    }],
    controls: [], overview: null, plan: null, narratorPage: null, canSend: true, workspace: "",
  };
  const gif = renderSwarmGif(swarm as never);
  expect(gif[8]! | (gif[9]! << 8)).toBe(2018);
  expect(createHash("sha256").update(gif).digest("hex")).toBe("8d7d4c1a552d95fb5f462524bdbf109c71a54ed30f6373588455e234999d6d8f");
});
