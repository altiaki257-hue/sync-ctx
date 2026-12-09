import { lstatSync, mkdirSync } from "node:fs";
import path from "node:path";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import { SyncCtxError, buildContext, compileContext, diffManifest, type CompileResult } from "sync-ctx/core";
import type { agentStatusRpc, buildRpc, inspectRpc, listRpc, toggleBlockTagRpc } from "../shared/contracts";
import { BaselineStore } from "./baseline";
import { discoverSources } from "./discovery";
import { PluginRpcError, errnoCode, fsFailure } from "./errors";
import { inspectText, sha12 } from "./inspectView";
import { KeyedMutex } from "./mutex";
import { foldKey, isInside, realpath, toPosix } from "./paths";
import { toggleBlockTag, type ToggleSeams } from "./rewriteTx";
import { readSnapshotTyped, resolveSource } from "./sources";
import { WatcherHub, type WatchEvent } from "./watcher";
import { resolveWorkspaceRoot, type WorkspaceResolver } from "./workspace";

export interface ServiceDeps {
  baseline?: BaselineStore;
  hub?: WatcherHub;
  mutex?: KeyedMutex;
  toggleSeams?: ToggleSeams;
}

const changedBlock = (b: { key: string; tokens: number; text: string }, detail?: boolean) => ({ key: b.key, tokens: b.tokens, ...(detail ? { text: b.text } : {}) });

const describe = (err: unknown): string => (err instanceof SyncCtxError ? `${err.code}: ${err.message}` : err instanceof Error ? err.message : String(err));

/**
 * I3: `_ctx` is the only directory `build` may write. Verified after it exists, so a `_ctx` junction/symlink that
 * points outside the workspace (or anywhere else) is refused before a single byte is written.
 */
function prepareOutDir(root: string, sourceAbs: string): string {
  const parent = path.dirname(sourceAbs);
  const outDir = path.join(parent, "_ctx");
  const confined = (p: string): boolean => {
    try {
      const real = realpath(p);
      return isInside(root, real) && foldKey(real) === foldKey(p);
    } catch {
      return false;
    }
  };
  if (!confined(parent)) throw new PluginRpcError("CONFINEMENT", "source directory does not resolve inside the workspace");
  let st = (() => {
    try {
      return lstatSync(outDir);
    } catch {
      return null;
    }
  })();
  if (st === null) {
    mkdirSync(outDir);
    st = lstatSync(outDir);
  }
  if (st.isSymbolicLink() || !st.isDirectory() || !confined(outDir)) {
    throw new PluginRpcError("CONFINEMENT", "_ctx is not a plain directory inside the workspace");
  }
  return outDir;
}

export class SyncCtxService {
  readonly baseline: BaselineStore;
  readonly hub: WatcherHub;
  readonly mutex: KeyedMutex;
  private readonly toggleSeams: ToggleSeams;

  constructor(deps: ServiceDeps = {}) {
    this.baseline = deps.baseline ?? new BaselineStore();
    this.hub = deps.hub ?? new WatcherHub();
    this.mutex = deps.mutex ?? new KeyedMutex();
    this.toggleSeams = deps.toggleSeams ?? {};
  }

  async list(resolver: WorkspaceResolver, input: RpcInput<typeof listRpc>): Promise<RpcOutput<typeof listRpc>> {
    const root = await resolveWorkspaceRoot(resolver, input.workspaceId);
    return {
      sources: discoverSources(root).map((d) => {
        try {
          const c = compileContext(d.abs, { root });
          return {
            relPath: d.rel,
            targets: c.targets.map((t) => t.target),
            targetTokens: Object.fromEntries(c.targets.map((t) => [t.target, t.tokens])),
            totalTokens: c.stats.totalTokens,
            savingsPct: c.stats.savingsPct,
            sharedPrefixTokens: c.stats.sharedPrefixTokens,
            cacheEligible: c.stats.cacheEligible,
          };
        } catch (err) {
          return { relPath: d.rel, targets: [], totalTokens: 0, savingsPct: 0, sharedPrefixTokens: 0, cacheEligible: false, error: describe(err) };
        }
      }),
    };
  }

  async inspect(resolver: WorkspaceResolver, input: RpcInput<typeof inspectRpc>): Promise<RpcOutput<typeof inspectRpc>> {
    const root = await resolveWorkspaceRoot(resolver, input.workspaceId);
    const src = resolveSource(root, input.source);
    const snap = readSnapshotTyped(src.abs, src.rel);
    try {
      return inspectText(root, src.abs, snap.text);
    } catch (err) {
      if (err instanceof SyncCtxError) throw new PluginRpcError("COMPILE_ERROR", err.message, err.code);
      throw err;
    }
  }

  async toggleBlockTag(resolver: WorkspaceResolver, input: RpcInput<typeof toggleBlockTagRpc>): Promise<RpcOutput<typeof toggleBlockTagRpc>> {
    const root = await resolveWorkspaceRoot(resolver, input.workspaceId);
    const source = resolveSource(root, input.source);
    return toggleBlockTag(
      this.mutex,
      { root, source, expectSha: input.expectSha, line: input.line, expectRaw: input.expectRaw, tag: input.tag, enabled: input.enabled },
      this.toggleSeams,
    );
  }

  async build(resolver: WorkspaceResolver, input: RpcInput<typeof buildRpc>): Promise<RpcOutput<typeof buildRpc>> {
    const root = await resolveWorkspaceRoot(resolver, input.workspaceId);
    const src = resolveSource(root, input.source);
    return this.mutex.run(src.abs, () => {
      try {
        const outDir = prepareOutDir(root, src.abs);
        const r = buildContext(src.abs, { root, outDir });
        return {
          outRelDir: toPosix(path.relative(root, outDir)),
          written: r.written,
          unchanged: r.unchanged,
          removed: r.removed,
          stats: r.compiled.stats,
          warnings: r.compiled.warnings,
        };
      } catch (err) {
        if (err instanceof SyncCtxError) throw new PluginRpcError("COMPILE_ERROR", err.message, err.code);
        if (errnoCode(err) === "EBUSY" || errnoCode(err) === "EPERM") throw new PluginRpcError("BUSY", "a file is locked by another process");
        throw fsFailure(err, input.source);
      }
    });
  }

  async agentStatus(resolver: WorkspaceResolver, input: RpcInput<typeof agentStatusRpc>): Promise<RpcOutput<typeof agentStatusRpc>> {
    const root = await resolveWorkspaceRoot(resolver, input.workspaceId);
    const entry = this.baseline.get(input.agentId);
    if (!entry || entry.workspaceId !== input.workspaceId) return { status: "unknown" };
    switch (entry.status) {
      case "none":
        return { status: "none" };
      case "busy":
        return { status: "busy", source: entry.source, target: entry.target };
      case "error":
        return { status: "error", ...(entry.source ? { source: entry.source } : {}), ...(entry.target ? { target: entry.target } : {}), notice: entry.notice };
      case "injected":
        break;
    }

    const base = { source: entry.source, target: entry.target };
    let compiled: CompileResult;
    try {
      compiled = compileContext(resolveSource(root, entry.source).abs, { root });
    } catch (err) {
      if (errnoCode(err) === "EBUSY" || errnoCode(err) === "EPERM") return { status: "busy", ...base };
      const notice = err instanceof SyncCtxError ? `[sync-ctx] error (${err.code}): ${err.file ?? entry.source}${err.line ? `:${err.line}` : ""}` : `[sync-ctx] source unavailable: ${entry.source}`;
      return { status: "error", ...base, notice: notice.slice(0, 200) };
    }
    const current = compiled.targets.find((t) => t.target === entry.target);
    if (!current) return { status: "error", ...base, notice: `[sync-ctx] target no longer exists: ${entry.target}`.slice(0, 200) };

    const common = { ...base, tokens: entry.tokens, injectedSha: sha12(entry.sha), currentSha: sha12(current.sha) };
    if (current.sha === entry.sha) return { status: "fresh", ...common };
    const delta = diffManifest(entry.manifest, compiled).targets.find((t) => t.target === entry.target);
    return {
      status: "stale",
      ...common,
      ...(delta
        ? {
            deltaTokens: Math.min(delta.deltaTokens, delta.fullTokens),
            changedBlocks: delta.added.length + delta.modified.length + delta.removed.length,
            blocks: {
              added: delta.added.map((b) => changedBlock(b, input.detail)),
              modified: delta.modified.map((b) => changedBlock(b, input.detail)),
              removed: delta.removed,
            },
          }
        : {}),
    };
  }

  /**
   * Subscribes `push` to changes in the workspace; ends (idempotently) when `signal` aborts or the returned cleanup
   * runs. `onClose` fires if the workspace's watch is closed from outside (archive, dispose).
   */
  async watch(resolver: WorkspaceResolver, workspaceId: string, push: (event: WatchEvent) => void, signal?: AbortSignal, onClose?: () => void): Promise<() => void> {
    const root = await resolveWorkspaceRoot(resolver, workspaceId);
    const unsubscribe = this.hub.subscribe(root, push, onClose);
    signal?.addEventListener("abort", unsubscribe, { once: true });
    if (signal?.aborted) unsubscribe();
    return unsubscribe;
  }

  dispose(): void {
    this.hub.closeAll();
  }
}
