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
  return async () => {
    await Promise.all(cleanups.map((cleanup) => cleanup()));
  };
}
