import { statSync } from "node:fs";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { PluginRpcError } from "./errors";
import { realpath } from "./paths";

type PaseoApi = PluginHandlerContext["paseo"];

export interface ResolvedWorkspace {
  cwd: string;
  archivedAt: string | null;
  untrusted?: boolean;
}

/** Keeps Paseo SDK workspace lookup out of the logic so tests can run offline against temp dirs. */
export interface WorkspaceResolver {
  resolve(workspaceId: string): Promise<ResolvedWorkspace | null>;
}

/**
 * Paseo 0.20.2: a workspace descriptor has no `archivedAt` or `untrusted` field; an archived workspace is
 * "not active" and `refresh()` yields null, and `archivingAt` is set while archiving. `workspaceDirectory` is
 * optional, with `projectRootPath` as the fallback.
 */
export function createSdkResolver(paseo: PaseoApi): WorkspaceResolver {
  return {
    async resolve(workspaceId) {
      const handle = paseo.workspaces.ref(workspaceId);
      const ws = handle.current() ?? (await handle.refresh());
      if (!ws) return null;
      const cwd = ws.workspaceDirectory ?? ws.projectRootPath;
      if (!cwd) return null;
      return { cwd, archivedAt: ws.archivingAt ?? null };
    },
  };
}

/** Canonical (realpath) root of a usable workspace; throws a typed error for unknown, archived or untrusted ones. */
export async function resolveWorkspaceRoot(resolver: WorkspaceResolver, workspaceId: string): Promise<string> {
  let ws: ResolvedWorkspace | null;
  try {
    ws = await resolver.resolve(workspaceId);
  } catch {
    throw new PluginRpcError("WORKSPACE_UNKNOWN", "workspace lookup failed");
  }
  if (!ws) throw new PluginRpcError("WORKSPACE_UNKNOWN", `unknown workspace ${JSON.stringify(workspaceId)}`);
  if (ws.archivedAt) throw new PluginRpcError("WORKSPACE_ARCHIVED", "workspace is archived");
  if (ws.untrusted) throw new PluginRpcError("WORKSPACE_UNTRUSTED", "workspace comes from an untrusted source");
  try {
    const root = realpath(ws.cwd);
    if (!statSync(root).isDirectory()) throw new Error("not a directory");
    return root;
  } catch {
    throw new PluginRpcError("WORKSPACE_ROOT", "workspace directory is not available");
  }
}
