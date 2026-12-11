import type { PluginClientContext, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { SwarmListScreen, SwarmPeek, SwarmScreen } from "./client/screens";

function SwarmItem({ currentScreen, openPopover }: PluginSidebarItemProps) {
  return (
    <SidebarRow
      icon="Network"
      active={currentScreen?.screenId === "swarms" || currentScreen?.screenId === "swarm"}
      onPress={() => openPopover(SwarmPeek)}
    />
  );
}

export default function contribute(client: PluginClientContext) {
  const cleanups = [
    client.addScreen({ id: "swarms", title: "Swarms", Component: SwarmListScreen }),
    client.addScreen({ id: "swarm", title: "Swarm", Component: SwarmScreen }),
    client.addSidebarHeaderItem({ id: "swarms", title: "Swarms", Component: SwarmItem }),
    client.addCommandCenterItem({
      id: "open-swarms",
      title: "Open swarms",
      icon: "Network",
      context: "global",
      onSelect({ openScreen }) {
        openScreen({ screenId: "swarms" });
      },
    }),
  ];
  // A reload re-runs contribute: without these, the old screens/items stay registered
  // alongside the new ones (duplicate entries, stale components still mounted).
  // The teardown is claimed synchronously on first invocation and memoized: a host
  // that invokes cleanup twice (reload racing unmount, or a retry after a failure)
  // must not run the host's unregistrations a second time — a repeat call could
  // unregister a registration the *new* contribute has since re-created under the
  // same id, or throw a spurious failure that masks the first. Concurrent callers
  // share the one in-flight teardown (and its first failure) instead.
  let teardown: Promise<void> | null = null;
  return () => {
    // Claim the slot synchronously *before* the async IIFE runs: an async
    // function executes synchronously up to its first await, so with
    // `teardown ??= (async () => { ... await Promise.all(cleanups.map(...)) })()`
    // the first host cleanup is invoked before the `??=` assignment lands,
    // and a cleanup that synchronously re-enters this teardown (host reload
    // racing unmount) still sees `teardown === null` and starts a second,
    // competing run — unregistering ids the new contribute may have
    // re-created. Seeding the slot with an already-created promise closes
    // that window: every caller in the window shares the one teardown.
    if (teardown !== null) return teardown;
    let resolveTeardown!: () => void;
    let rejectTeardown!: (e: unknown) => void;
    teardown = new Promise<void>((resolve, reject) => {
      resolveTeardown = resolve;
      rejectTeardown = reject;
    });
    // A host that invokes cleanup without awaiting the returned promise must
    // not turn a cleanup failure into an unhandled rejection (which kills
    // the host process under Node/Bun defaults). This branch only marks the
    // shared promise handled; awaiters of the returned promise still
    // observe the rejection.
    teardown.catch(() => {});
    // The worker's own promise gets the same guard: it is fire-and-forget
    // (`void`), so any throw outside the per-cleanup try (a hostile thenable
    // settling the shared promise twice, a future edit above the await) must
    // reject the shared teardown instead of escaping as an unhandled rejection
    // that kills a host which never awaited the returned promise. A rejection
    // here still reaches awaiters via `teardown` only if the worker has not
    // already settled it; the settle-once promise makes the guard a no-op then.
    void (async () => {
      // A cleanup that returns a rejected promise must not stop the rest from running:
      // Promise.all rejects on the first rejection while the other cleanups are already
      // invoked, but a cleanup that throws synchronously would stop the map before the
      // later registrations are ever unregistered. Run every cleanup, then surface the
      // first failure through the shared promise, so concurrent and repeat
      // callers all observe the one teardown and its first failure.
      let firstError: unknown;
      let failed = false;
      await Promise.all(
        cleanups.map(async (cleanup) => {
          try {
            await cleanup();
          } catch (e) {
            if (!failed) {
              failed = true;
              firstError = e;
            }
          }
        }),
      );
      if (failed) rejectTeardown(firstError);
      else resolveTeardown();
    })().catch((e: unknown) => rejectTeardown(e));
    return teardown;
  };
}
