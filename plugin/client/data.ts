import { useRpc, useSubscription } from "@getpaseo/plugin/client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { agentStatusRpc, inspectRpc, listRpc, syncCtxSendDelta, watchSubscription } from "../shared/contracts";
import { queryKeys } from "./format";

export function useSourceList(workspaceId: string) {
  const list = useRpc(listRpc);
  return useQuery({
    queryKey: queryKeys.list(workspaceId),
    queryFn: () => list({ workspaceId }),
    staleTime: 30_000,
  });
}

export function useInspect(workspaceId: string, source: string | null) {
  const inspect = useRpc(inspectRpc);
  return useQuery({
    queryKey: queryKeys.inspect(workspaceId, source ?? ""),
    queryFn: () => inspect({ workspaceId, source: source as string }),
    enabled: source !== null,
    staleTime: 30_000,
    retry: false,
  });
}

/** `revision` folds in agent-side changes (reopen, metadata) that produce no file event. */
export function useAgentStatus(workspaceId: string, agentId: string, detail: boolean, revision: string) {
  const status = useRpc(agentStatusRpc);
  return useQuery({
    queryKey: [...queryKeys.agentStatus(workspaceId, agentId, detail), revision],
    queryFn: () => status({ workspaceId, agentId, ...(detail ? { detail: true } : {}) }),
    staleTime: 10_000,
    retry: false,
    // Keep the previous status across revisions of the same agent only, never another agent's.
    placeholderData: (prev, prevQuery) => (prevQuery?.queryKey[3] === agentId ? prev : undefined),
  });
}

/** Queues the stale delta to the agent; every outcome refreshes agent-status so the pill shows the new truth. */
export function useSendDelta(workspaceId: string, agentId: string) {
  const send = useRpc(syncCtxSendDelta);
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (expectedCurrentSha: string) => send({ workspaceId, agentId, expectedCurrentSha }),
    onSettled: () => qc.invalidateQueries({ queryKey: queryKeys.agentStatusOf(workspaceId, agentId) }),
  });
}

/** Keeps every sync-ctx query of the workspace (list, inspect, agent-status) live on file changes. */
export function useWatchWorkspace(workspaceId: string) {
  const qc = useQueryClient();
  return useSubscription(watchSubscription, { workspaceId }, (event) => {
    if (event.type === "changed") void qc.invalidateQueries({ queryKey: queryKeys.all(workspaceId) });
  });
}
