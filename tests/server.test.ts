import type { PluginServerContext } from "@getpaseo/plugin/server";
import { afterEach, expect, setSystemTime, test } from "bun:test";
import contribute from "../index.server";
import { PARENT_LABEL } from "../server/paseo";
import { getSwarmRpc } from "../shared/swarm";

const T0 = Date.parse("2026-12-10T10:00:00Z");
const MINUTE = 60_000;

interface FakeAgent {
  id: string;
  provider: string;
  model: string | null;
  title: string | null;
  status: string;
  labels: Record<string, string>;
  updatedAt: string;
}

/** The daemon side of the two calls `paseoSwarms` makes, over a mutable agent list. */
function fakeDaemon(agents: FakeAgent[]) {
  let timelineReads = 0;
  const paseo = {
    agents: {
      list: async () => ({
        entries: agents.map((agent) => ({ agent: { ...agent }, project: { projectName: "p" } })),
        pageInfo: { hasMore: false, nextCursor: null },
      }),
      ref: (id: string) => ({
        timeline: {
          refetch: async () => {
            timelineReads++;
            return {
              epoch: "e",
              hasOlder: false,
              startCursor: null,
              entries: [{ item: { type: "user_message", text: `task for ${id}` }, timestamp: "2026-12-10T09:00:00Z", seqStart: 1, seqEnd: 1 }],
            };
          },
        },
      }),
    },
  };
  return { paseo, reads: () => timelineReads };
}

function serve(daemon: ReturnType<typeof fakeDaemon>) {
  const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
  // Only `handle` is called by contribute(); the fake holds the handlers by RPC name.
  const server = {
    handle: (rpc: { name: string }, fn: (input: unknown, ctx: unknown) => Promise<unknown>) => handlers.set(rpc.name, fn),
  } as unknown as PluginServerContext;
  contribute(server);
  const get = handlers.get(getSwarmRpc.name);
  if (!get) throw new Error("swarm.get not registered");
  return async (id: string) => getSwarmRpc.output.parse(await get({ id }, { paseo: daemon.paseo })).swarm;
}

afterEach(() => setSystemTime());

test("a re-polled Paseo swarm reuses its build but follows status and the stuck clock", async () => {
  setSystemTime(new Date(T0));
  const agents: FakeAgent[] = [
    { id: "root01", provider: "claude", model: null, title: "lead", status: "idle", labels: {}, updatedAt: new Date(T0 - MINUTE).toISOString() },
    { id: "kid001", provider: "codex", model: null, title: "kid", status: "running", labels: { [PARENT_LABEL]: "root01" }, updatedAt: new Date(T0 - MINUTE).toISOString() },
  ];
  const daemon = fakeDaemon(agents);
  const get = serve(daemon);

  const first = await get("paseo:root01");
  expect(first?.members.map((m) => [m.name, m.state, m.alert])).toEqual([
    ["claude-root01", "waiting", null],
    ["codex-kid001", "working", null],
  ]);
  const reads = daemon.reads();
  expect(await get("paseo:root01")).toEqual(first);
  expect(daemon.reads()).toBe(reads);

  // Nothing but the clock moves: the running child passes the 10 minute stuck mark.
  setSystemTime(new Date(T0 + 10 * MINUTE));
  expect((await get("paseo:root01"))?.members.find((m) => m.name === "codex-kid001")?.alert).toBe("stuck");

  agents[1] = { ...agents[1], status: "closed", updatedAt: new Date(T0 + 10 * MINUTE).toISOString() };
  expect((await get("paseo:root01"))?.members.find((m) => m.name === "codex-kid001")).toMatchObject({ state: "killed", alert: null });
});
