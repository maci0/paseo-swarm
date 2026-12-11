import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const memberState = z.enum(["working", "waiting", "killed"]);

export const member = z.object({
  name: z.string(),
  role: z.string(),
  model: z.string(),
  state: memberState,
  last: z.string(),
  /** Paseo agent to open on press (the parent, for native subagents); null for agy members. */
  agentId: z.string().nullable(),
  /** Provider that runs it: claude, codex, grok, antigravity, ... */
  provider: z.string(),
  /** Started by its provider's own subagent tool rather than as a Paseo or agy member. */
  native: z.boolean(),
  /** Blocked on a person: a pending permission, or a waiting coordinator that asked a question. */
  needsYou: z.boolean(),
});

export const post = z.object({
  seq: z.number(),
  from: z.string(),
  to: z.array(z.string()),
  text: z.string(),
  /** A coordinator's or parent's assignment to a member, as opposed to conversation. */
  brief: z.boolean(),
  /** agy board channel; "" is the main channel, and Paseo swarms have only that. */
  channel: z.string(),
  /** ISO time, or agy's local "YYYY-MM-DD HH:MM:SS". */
  time: z.string(),
});

export const swarm = z.object({
  id: z.string(),
  source: z.enum(["antigravity", "paseo"]),
  title: z.string(),
  /** Paseo project and workspace the root runs in, or "Antigravity"; the list groups by it. */
  workspace: z.string(),
  coordinator: z.string(),
  members: z.array(member),
  posts: z.array(post),
  /** Messages typed on the board go to the coordinator agent (Paseo swarms). */
  canSend: z.boolean(),
});

export const PARTY_SIZE = 3;

export const swarmSummary = swarm
  .pick({ id: true, source: true, title: true, workspace: true, coordinator: true })
  .extend({
    members: z.number(),
    working: z.number(),
    needsYou: z.number(),
    posts: z.number(),
    updated: z.string(),
    providers: z.array(z.string()),
    /** Up to PARTY_SIZE non-coordinator members, working first and retired last, for the list row. */
    party: z.array(member.pick({ name: true, state: true })).max(PARTY_SIZE),
  });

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

export const sendRpc = defineRpc({
  name: "swarm.send",
  input: z.object({ id: z.string(), text: z.string().trim().min(1).max(20_000) }),
  output: z.object({ ok: z.literal(true) }),
});

export const sheet = z.object({
  /** data: URI of the PNG. */
  uri: z.string(),
  rows: z.number().int().positive(),
  cols: z.number().int().positive(),
  /** Size of one frame in image pixels. */
  frameW: z.number().int().positive(),
  frameH: z.number().int().positive(),
});
export type Sheet = z.infer<typeof sheet>;

/** Art from assets/art/, keyed by file name without extension. */
export const assetsRpc = defineRpc({
  name: "swarm.assets",
  input: z.object({}),
  output: z.object({ images: z.record(z.string(), sheet) }),
});
