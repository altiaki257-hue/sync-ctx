import type { PluginServerContext } from "@getpaseo/plugin/server";
import { agentStatusRpc, buildRpc, inspectRpc, listRpc, syncCtxSendDelta, toggleBlockTagRpc, watchSubscription } from "./shared/contracts";
import { syncCtxSettings } from "./shared/settings";
import { createOpenBeforeHook } from "./server/hooks";
import { SyncCtxService, type ServiceDeps } from "./server/service";
import { createSdkResolver } from "./server/workspace";

export default function contribute(server: PluginServerContext) {
  return contributeWith(server);
}

/** Test seam: `deps` lets a test inject a fast-polling hub. */
export function contributeWith(server: PluginServerContext, deps?: ServiceDeps) {
  const settings = server.registerSettings(syncCtxSettings);
  const service = new SyncCtxService(deps);

  server.handle(listRpc, (input, { paseo }) => service.list(createSdkResolver(paseo), input));
  server.handle(inspectRpc, (input, { paseo }) => service.inspect(createSdkResolver(paseo), input));
  server.handle(toggleBlockTagRpc, (input, { paseo }) => service.toggleBlockTag(createSdkResolver(paseo), input));
  server.handle(buildRpc, (input, { paseo }) => service.build(createSdkResolver(paseo), input));
  server.handle(agentStatusRpc, (input, { paseo }) => service.agentStatus(createSdkResolver(paseo), input));

  // Paseo closes a subscription as soon as the handler's promise settles, so the promise must stay pending until the
  // client aborts or the workspace's watch is closed (archive/dispose). Setup errors still reject immediately.
  // "queue" waits for the agent's running turn to end instead of interrupting it.
  server.handle(syncCtxSendDelta, (input, { paseo }) =>
    service.sendDelta(createSdkResolver(paseo), input, {
      sender: (agentId, message) => paseo.agents.ref(agentId).send(message, { activeTurnBehavior: "queue" }),
      settings: async () => {
        const state = await settings.read();
        return state.status === "ready" ? state.values : null;
      },
    }),
  );

  server.handle(watchSubscription, async (input, { paseo, push, signal }) => {
    let closeWatch: () => void = () => undefined;
    const closed = new Promise<void>((resolve) => {
      closeWatch = resolve;
    });
    const unsubscribe = await service.watch(createSdkResolver(paseo), input.workspaceId, (event) => void push(event).catch(() => undefined), signal, closeWatch);
    try {
      if (signal.aborted) return;
      const aborted = new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      await Promise.race([closed, aborted]);
    } finally {
      unsubscribe();
    }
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
