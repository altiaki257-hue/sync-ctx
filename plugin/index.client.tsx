import { PluginWorkspaceUnavailableError, type PluginClientContext } from "@getpaseo/plugin/client";
import { createSlicePicker } from "./client/composer";
import { createPanel, PANEL_ID } from "./client/panel";
import { createPill } from "./client/pill";
import { createVisibleRegistry } from "./client/registry";
import { SettingsScreen } from "./client/settings";

// Command callbacks run outside React, so there is no toast; an unavailable workspace just means nothing to open.
function openPanel(layout: { open(params: { panelId: string }): unknown }) {
  try {
    layout.open({ panelId: PANEL_ID });
  } catch (err) {
    // The workspace closed before the command ran; anything else is a real bug and must surface.
    if (!(err instanceof PluginWorkspaceUnavailableError)) throw err;
  }
}

export default function contribute(client: PluginClientContext) {
  const registry = createVisibleRegistry();
  const removers = [
    client.addWorkspacePanel({ id: PANEL_ID, title: "Context Slicer", icon: "Layers", locations: ["explorer"], Component: createPanel(registry) }),
    client.addCommandCenterItem({
      id: "open-sync-ctx",
      title: "Open Context Slicer",
      icon: "Layers",
      keywords: ["sync-ctx", "context", "slice", "ctx.md"],
      context: "workspace",
      onSelect({ workspaceLayout }) {
        openPanel(workspaceLayout);
      },
    }),
    // One workspace-context command: it is offered in drafts and agent composers alike, while a second
    // registration under the same name would collide.
    client.addSlashCommand({
      name: "sync-ctx",
      description: "Open the Context Slicer",
      argumentHint: "",
      context: "workspace",
      onSubmit({ workspaceLayout }) {
        openPanel(workspaceLayout);
      },
    }),
    client.addComposerItem({ id: "sync-ctx-slice", Component: createSlicePicker(client, registry) }),
    client.addComposerPillItem({ id: "sync-ctx-pill", title: "Context slice", Component: createPill(registry) }),
    client.addSettingsScreen({ id: "sync-ctx", title: "Context Slicer", icon: "Layers", Component: SettingsScreen }),
  ];
  return () => {
    for (const remove of removers.reverse()) remove();
  };
}
