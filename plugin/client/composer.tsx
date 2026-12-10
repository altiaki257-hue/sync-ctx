import { useComposer, type PluginClientContext, type PluginComposer } from "@getpaseo/plugin/client";
import { Select, useToast } from "@getpaseo/plugin/client/ui";
import { SLICE_KEY } from "../shared/contracts";
import { useSourceList } from "./data";
import { errorMessage, hasSources, NO_SLICE, selectSlice, sliceOptions } from "./format";
import { resolveWorkspace, useVisibleEntries, type VisibleRegistry } from "./registry";

// No effects here: Paseo's overflow sheet mounts a second instance, and both share the list query cache.
export function createSlicePicker(client: PluginClientContext, registry: VisibleRegistry) {
  return function SlicePicker() {
    const composer = useComposer();
    const entries = useVisibleEntries(registry);
    if (composer.context === "new-workspace") return null;
    const workspaceId = resolveWorkspace(entries, composer, (agentId) => client.composers({ agentId }));
    return workspaceId ? <SlicePickerFor workspaceId={workspaceId} composer={composer} /> : null;
  };
}

function SlicePickerFor({ workspaceId, composer }: { workspaceId: string; composer: PluginComposer }) {
  const list = useSourceList(workspaceId);
  const toast = useToast();
  if (!hasSources(list.data)) return null;
  const labels = (composer.agent as { labels?: Readonly<Record<string, string>> }).labels;
  const raw = selectSlice(composer.agent.metadata, labels);
  const current = typeof raw === "string" && raw !== "" ? raw : null;
  return (
    <Select
      title="Context slice"
      icon="Layers"
      value={current ?? NO_SLICE}
      options={sliceOptions(list.data, current)}
      onValueChange={({ value }) => {
        composer.setMetadata({ [SLICE_KEY]: value || null }).catch((err: unknown) => toast.error(errorMessage(err)));
      }}
    />
  );
}
