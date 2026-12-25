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
  // Unregisters everything, so a reload does not leave the old entries beside the new ones. Runs once:
  // a repeat call could unregister what the next contribute() has registered under the same ids.
  let teardown: Promise<void> | null = null;
  return () => {
    // Assigned before any cleanup runs: one that calls back into this teardown must share it.
    if (teardown !== null) return teardown;
    let resolveTeardown!: () => void;
    let rejectTeardown!: (e: unknown) => void;
    teardown = new Promise<void>((resolve, reject) => {
      resolveTeardown = resolve;
      rejectTeardown = reject;
    });
    // A host that drops the returned promise must not see an unhandled rejection; awaiters still get the error.
    teardown.catch(() => {});
    void (async () => {
      // Every cleanup runs, even after one throws; the first error is reported.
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
