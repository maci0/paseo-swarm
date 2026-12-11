import type {
  PluginClientContext,
  PluginScreenProps,
  PluginSidebarItemProps,
  PluginWorkspacePanelProps,
} from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { Swarm } from "./client/swarm";

function SwarmScreen({ theme, layout, navigation }: PluginScreenProps) {
  return <Swarm colors={theme.colors} navigation={navigation} compact={layout.compact} />;
}

function SwarmPanel({ theme, layout, navigation, workspaceId }: PluginWorkspacePanelProps) {
  return (
    <Swarm colors={theme.colors} navigation={navigation} compact={layout.compact} workspaceId={workspaceId} />
  );
}

function SwarmItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  return (
    <SidebarRow
      icon="Network"
      active={currentScreen?.screenId === "swarm"}
      onPress={() => openScreen({ screenId: "swarm" })}
    />
  );
}

export default function contribute(client: PluginClientContext) {
  client.addScreen({ id: "swarm", title: "Swarm", Component: SwarmScreen });
  client.addSidebarHeaderItem({ id: "swarm", title: "Swarm", Component: SwarmItem });
  client.addWorkspacePanel({ id: "swarm", title: "Swarm", icon: "Network", Component: SwarmPanel });
  client.addCommandCenterItem({
    id: "open-swarm-panel",
    title: "Open workspace swarm",
    icon: "Network",
    context: "workspace",
    onSelect({ workspaceLayout }) {
      workspaceLayout.open({ panelId: "swarm" });
    },
  });
  return () => {};
}
