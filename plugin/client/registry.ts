import { useEffect, useSyncExternalStore } from "react";

export interface VisibleEntry {
  workspaceId: string;
  agentId: string | null;
}

/**
 * Which workspaces (and agent tabs) currently show plugin UI on this client. Paseo 0.20.2 gives a
 * composer item no workspace or agent id, so the slice picker resolves its workspace from here: the
 * pill item mounts for every visible agent tab and receives both ids.
 */
export interface VisibleRegistry {
  register(entry: VisibleEntry): () => void;
  subscribe(listener: () => void): () => void;
  snapshot(): readonly VisibleEntry[];
}

export function createVisibleRegistry(): VisibleRegistry {
  const counts = new Map<string, { entry: VisibleEntry; n: number }>();
  const listeners = new Set<() => void>();
  let snap: readonly VisibleEntry[] = [];
  const emit = () => {
    snap = [...counts.values()].map((v) => v.entry);
    for (const l of listeners) l();
  };
  return {
    register(entry) {
      const key = `${entry.workspaceId}\u0000${entry.agentId ?? ""}`;
      const hit = counts.get(key);
      if (hit) hit.n++;
      else {
        counts.set(key, { entry, n: 1 });
        emit();
      }
      let done = false;
      return () => {
        if (done) return;
        done = true;
        const cur = counts.get(key);
        if (!cur) return;
        if (--cur.n === 0) {
          counts.delete(key);
          emit();
        }
      };
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    snapshot: () => snap,
  };
}

export function useRegisterVisible(registry: VisibleRegistry, workspaceId: string, agentId: string | null): void {
  useEffect(() => registry.register({ workspaceId, agentId }), [registry, workspaceId, agentId]);
}

export function useVisibleEntries(registry: VisibleRegistry): readonly VisibleEntry[] {
  return useSyncExternalStore(registry.subscribe, registry.snapshot, registry.snapshot);
}

/**
 * Prefers an exact match (the composer handle Paseo resolves for a visible agent is this composer);
 * otherwise accepts the workspace only when every visible plugin surface is in that one workspace.
 */
export function resolveWorkspace<C>(entries: readonly VisibleEntry[], composer: C, composersFor: (agentId: string) => readonly C[]): string | null {
  for (const e of entries) {
    if (e.agentId && composersFor(e.agentId).includes(composer)) return e.workspaceId;
  }
  const ids = new Set(entries.map((e) => e.workspaceId));
  return ids.size === 1 ? ([...ids][0] ?? null) : null;
}
