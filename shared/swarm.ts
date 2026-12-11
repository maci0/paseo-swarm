import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const memberState = z.enum(["working", "waiting", "killed"]);

export const member = z.object({
  name: z.string(),
  role: z.string(),
  model: z.string(),
  state: memberState,
  last: z.string(),
  /** Paseo agent to open on press; null for agy members and native subagents. */
  agentId: z.string().nullable(),
});

export const post = z.object({
  seq: z.number(),
  from: z.string(),
  to: z.array(z.string()),
  text: z.string(),
  /** ISO time, or agy's local "YYYY-MM-DD HH:MM:SS". */
  time: z.string(),
});

export const swarm = z.object({
  id: z.string(),
  source: z.enum(["antigravity", "paseo"]),
  title: z.string(),
  coordinator: z.string(),
  members: z.array(member),
  posts: z.array(post),
});

export const swarmSummary = swarm
  .pick({ id: true, source: true, title: true, coordinator: true })
  .extend({ members: z.number(), working: z.number(), posts: z.number(), updated: z.string() });

export type Member = z.infer<typeof member>;
export type Post = z.infer<typeof post>;
export type Swarm = z.infer<typeof swarm>;
export type SwarmSummary = z.infer<typeof swarmSummary>;

export const listSwarmsRpc = defineRpc({
  name: "swarm.list",
  input: z.object({}),
  output: z.object({ swarms: z.array(swarmSummary) }),
});

export const getSwarmRpc = defineRpc({
  name: "swarm.get",
  input: z.object({ id: z.string() }),
  output: z.object({ swarm: swarm.nullable() }),
});

export const exportGifRpc = defineRpc({
  name: "swarm.export-gif",
  input: z.object({ id: z.string() }),
  output: z.object({ path: z.string() }),
});
