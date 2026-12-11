import type { PluginClientContext, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { SwarmListScreen, SwarmScreen } from "./client/screens";

function SwarmItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  return (
    <SidebarRow
      icon="Network"
      active={currentScreen?.screenId === "swarms" || currentScreen?.screenId === "swarm"}
      onPress={() => openScreen({ screenId: "swarms" })}
    />
  );
}

export default function contribute(client: PluginClientContext) {
  client.addScreen({ id: "swarms", title: "Swarms", Component: SwarmListScreen });
  client.addScreen({ id: "swarm", title: "Swarm", Component: SwarmScreen });
  client.addSidebarHeaderItem({ id: "swarms", title: "Swarms", Component: SwarmItem });
  client.addCommandCenterItem({
    id: "open-swarms",
    title: "Open swarms",
    icon: "Network",
    context: "global",
    onSelect({ openScreen }) {
      openScreen({ screenId: "swarms" });
    },
  });
  return () => {};
}
