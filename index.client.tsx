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
    teardown ??= (async () => {
      // A cleanup that returns a rejected promise must not stop the rest from running:
      // Promise.all rejects on the first rejection while the other cleanups are already
      // invoked, but a cleanup that throws synchronously would stop the map before the
      // later registrations are ever unregistered. Run every cleanup, then surface the
      // first failure.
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
      if (failed) throw firstError;
    })();
    return teardown;
  };
}
