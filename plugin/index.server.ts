import type { PluginServerContext } from "@getpaseo/plugin/server";
import { agentStatusRpc, buildRpc, inspectRpc, listRpc, toggleBlockTagRpc, watchSubscription } from "./shared/contracts";
import { syncCtxSettings } from "./shared/settings";
import { createOpenBeforeHook } from "./server/hooks";
import { SyncCtxService } from "./server/service";
import { createSdkResolver } from "./server/workspace";

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(syncCtxSettings);
  const service = new SyncCtxService();

  server.handle(listRpc, (input, { paseo }) => service.list(createSdkResolver(paseo), input));
  server.handle(inspectRpc, (input, { paseo }) => service.inspect(createSdkResolver(paseo), input));
  server.handle(toggleBlockTagRpc, (input, { paseo }) => service.toggleBlockTag(createSdkResolver(paseo), input));
  server.handle(buildRpc, (input, { paseo }) => service.build(createSdkResolver(paseo), input));
  server.handle(agentStatusRpc, (input, { paseo }) => service.agentStatus(createSdkResolver(paseo), input));

  // The subscription stays open until `signal` aborts; the hub ref-counts one polling loop per workspace root.
  server.handle(watchSubscription, async (input, { paseo, push, signal }) => {
    await service.watch(createSdkResolver(paseo), input.workspaceId, (event) => void push(event).catch(() => undefined), signal);
  });

  const removeOpenHook = server.addHook("agent.open.before", async ({ request }, { paseo }) => {
    const hook = createOpenBeforeHook({
      resolver: createSdkResolver(paseo),
      baseline: service.baseline,
      settings: async () => {
        const state = await settings.read();
        return state.status === "ready" ? state.values : null;
      },
    });
    return hook(request);
  });

  const removeArchiveHook = server.addHook("workspace.archive.after", async ({ workspace }) => {
    service.hub.closeRoot(workspace.cwd);
  });

  return () => {
    removeOpenHook();
    removeArchiveHook();
    service.dispose();
  };
}
