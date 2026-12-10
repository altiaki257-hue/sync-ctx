import { lstatSync, mkdirSync } from "node:fs";
import path from "node:path";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import { SyncCtxError, buildContext, compileContext, diffManifest, type BlockDelta, type CompileResult, type TargetDelta } from "sync-ctx/core";
import type { agentStatusRpc, buildRpc, inspectRpc, listRpc, syncCtxSendDelta, toggleBlockTagRpc } from "../shared/contracts";
import { formatDeltaText } from "../shared/deltaFormat";
import { DEFAULT_INJECT_BYTES } from "../shared/settings";
import { BaselineStore, sliceWarnings, targetManifest } from "./baseline";
import { discoverSourcesWithMeta } from "./discovery";
import { PluginRpcError, errnoCode, fsFailure } from "./errors";
import { inspectText, sha12 } from "./inspectView";
import { KeyedMutex } from "./mutex";
import { foldKey, isInside, realpath, safeRelFile, toPosix } from "./paths";
import { toggleBlockTag, type ToggleSeams } from "./rewriteTx";
import { readSnapshotTyped, resolveSource } from "./sources";
import { WatcherHub, type WatchEvent } from "./watcher";
import { resolveWorkspaceRoot, type WorkspaceResolver } from "./workspace";

export interface ServiceDeps {
  baseline?: BaselineStore;
  hub?: WatcherHub;
  mutex?: KeyedMutex;
  toggleSeams?: ToggleSeams;
  /** Test seam: lets a test make the build throw a raw fs error. */
  buildContext?: typeof buildContext;
}

/** Queues one message to an agent; wired to the Paseo SDK in `index.server.ts` so tests run offline. */
export type AgentSender = (agentId: string, message: string) => Promise<void>;

export interface SendDeltaEnv {
  sender: AgentSender;
  /** Null when the settings document is unreadable; the default bound still applies. */
  settings: () => Promise<{ maxInjectBytes: number } | null>;
}

/** `expected` is the sha12 the user saw in agent-status, or a full sha. */
const matchesSha = (current: string, expected: string): boolean => {
  const cur = current.toLowerCase();
  const exp = expected.toLowerCase();
  return cur === exp || (exp.length === 12 && cur.startsWith(exp));
};

const changedBlock = (b: BlockDelta, detail?: boolean) => {
  const head = { key: b.key, tokens: b.tokens };
  if (!detail) return head;
  // The formatter writes only the edits for such a block, so the full texts would be dead payload.
  if (b.unitEdits) return { ...head, unitEdits: b.unitEdits };
  return { ...head, text: b.text, ...(b.previousText !== undefined ? { previousText: b.previousText } : {}) };
};

/** Q18: everything a delta carries besides added/modified blocks; withdrawn texts only travel with `detail`. */
const deltaExtras = (delta: TargetDelta, detail?: boolean) => ({
  removedBlocks: (delta.removedBlocks ?? delta.removed.map((key): { key: string; text?: string } => ({ key }))).map((r) => (detail && r.text !== undefined ? { key: r.key, text: r.text } : { key: r.key })),
  moved: delta.moved.map((m) => ({ fromKey: m.fromKey, toKey: m.toKey })),
  headingChanges: delta.headingChanges.map((h) => ({ kind: h.kind, ...(h.before !== undefined ? { before: h.before } : {}), ...(h.after !== undefined ? { after: h.after } : {}) })),
});

const changeCount = (d: TargetDelta): number => d.added.length + d.modified.length + d.removed.length + d.moved.length + d.headingChanges.length;

/**
 * O1: an agent with a live session would replay its history on a reopen, so any history makes the delta the
 * preferred update (`resend` stays false); its exact size does not matter here.
 */
const LIVE_SESSION = { historyTokens: 1 };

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
  /** Serializes sends per agent so a double click cannot queue the same delta twice. */
  private readonly sendMutex = new KeyedMutex();
  private readonly toggleSeams: ToggleSeams;
  private readonly buildContext: typeof buildContext;

  constructor(deps: ServiceDeps = {}) {
    this.baseline = deps.baseline ?? new BaselineStore();
    this.hub = deps.hub ?? new WatcherHub();
    this.mutex = deps.mutex ?? new KeyedMutex();
    this.toggleSeams = deps.toggleSeams ?? {};
    this.buildContext = deps.buildContext ?? buildContext;
  }

  async list(resolver: WorkspaceResolver, input: RpcInput<typeof listRpc>): Promise<RpcOutput<typeof listRpc>> {
    const root = await resolveWorkspaceRoot(resolver, input.workspaceId);
    const { sources, truncated } = discoverSourcesWithMeta(root);
    return {
      ...(truncated ? { truncated: true } : {}),
      sources: sources.map((d) => {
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
      { root, source, expectSha: input.expectSha, line: input.line, expectRaw: input.expectRaw, tag: input.tag, enabled: input.enabled, allowSideEffects: input.allowSideEffects === true },
      this.toggleSeams,
    );
  }

  async build(resolver: WorkspaceResolver, input: RpcInput<typeof buildRpc>): Promise<RpcOutput<typeof buildRpc>> {
    const root = await resolveWorkspaceRoot(resolver, input.workspaceId);
    const src = resolveSource(root, input.source);
    return this.mutex.run(src.abs, () => {
      try {
        const outDir = prepareOutDir(root, src.abs);
        const r = this.buildContext(src.abs, { root, outDir });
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
      case "disabled":
        return { status: "disabled", source: entry.source, target: entry.target };
      case "error":
        return { status: "error", ...(entry.source ? { source: entry.source } : {}), ...(entry.target ? { target: entry.target } : {}), code: entry.code, notice: entry.notice };
      case "injected":
        break;
    }

    const base = { source: entry.source, target: entry.target };
    // The agent still holds its injected slice when the source breaks later, unlike a baseline error (never injected).
    const held = { ...base, tokens: entry.tokens, injectedSha: sha12(entry.sha) };
    let compiled: CompileResult;
    try {
      compiled = compileContext(resolveSource(root, entry.source).abs, { root, budgetTargets: [entry.target] });
    } catch (err) {
      if (errnoCode(err) === "EBUSY" || errnoCode(err) === "EPERM") return { status: "busy", ...base };
      const notice = err instanceof SyncCtxError ? `[sync-ctx] error (${err.code}): ${safeRelFile(err.file, entry.source)}${err.line ? `:${err.line}` : ""}` : `[sync-ctx] source unavailable: ${entry.source}`;
      return { status: "error", ...held, notice: notice.slice(0, 200) };
    }
    const current = compiled.targets.find((t) => t.target === entry.target);
    if (!current) return { status: "error", ...held, notice: `[sync-ctx] target no longer exists: ${entry.target}`.slice(0, 200) };

    const common = {
      ...base,
      tokens: entry.tokens,
      injectedSha: sha12(entry.sha),
      currentSha: sha12(current.sha),
      supersededTokens: entry.supersededTokens,
      ...(entry.warnings.length > 0 ? { warnings: entry.warnings } : {}),
    };
    if (current.sha === entry.sha) return { status: "fresh", ...common, reopenRecommended: entry.supersededTokens > current.tokens };
    const delta = diffManifest(entry.manifest, compiled, undefined, LIVE_SESSION).targets.find((t) => t.target === entry.target);
    return {
      status: "stale",
      ...common,
      ...(delta
        ? {
            deltaTokens: delta.deltaTokens,
            changedBlocks: changeCount(delta),
            reopenRecommended: entry.supersededTokens + delta.deltaTokens > current.tokens,
            blocks: {
              added: delta.added.map((b) => changedBlock(b, input.detail)),
              modified: delta.modified.map((b) => changedBlock(b, input.detail)),
              removed: delta.removed,
              ...deltaExtras(delta, input.detail),
            },
          }
        : {}),
    };
  }

  /**
   * S3: queues the agent's stale delta once, and only the delta the user has seen. Order matters: the baseline moves
   * only after `sender` resolves, so a failed send leaves the agent stale instead of silently marking it fresh.
   */
  async sendDelta(resolver: WorkspaceResolver, input: RpcInput<typeof syncCtxSendDelta>, env: SendDeltaEnv): Promise<RpcOutput<typeof syncCtxSendDelta>> {
    const root = await resolveWorkspaceRoot(resolver, input.workspaceId);
    return this.sendMutex.run(input.agentId, async () => {
      const entry = this.baseline.get(input.agentId);
      if (!entry || entry.workspaceId !== input.workspaceId || entry.status !== "injected") {
        throw new PluginRpcError("NO_BASELINE", "no injected slice is recorded for this agent in this workspace");
      }

      let compiled: CompileResult;
      try {
        compiled = compileContext(resolveSource(root, entry.source).abs, { root, budgetTargets: [entry.target] });
      } catch (err) {
        if (err instanceof SyncCtxError) throw new PluginRpcError("COMPILE_ERROR", `${safeRelFile(err.file, entry.source)}${err.line ? `:${err.line}` : ""}`, err.code);
        throw fsFailure(err, entry.source);
      }
      const current = compiled.targets.find((t) => t.target === entry.target);
      if (!current) throw new PluginRpcError("COMPILE_ERROR", `target no longer exists: ${entry.target}`);

      if (current.sha === entry.sha) return { status: "unchanged" as const };
      if (!matchesSha(current.sha, input.expectedCurrentSha)) return { status: "stale" as const, currentSha: sha12(current.sha) };

      const delta = diffManifest(entry.manifest, compiled, undefined, LIVE_SESSION).targets.find((t) => t.target === entry.target);
      // A heading-only change (level, rename) is a real delta: refusing it would force a cache-busting reopen.
      if (!delta || changeCount(delta) === 0) {
        throw new PluginRpcError("EMPTY_DELTA", "the slice changed without block-level changes; reopen the agent to re-inject it");
      }
      const message = formatDeltaText({
        source: entry.source,
        target: entry.target,
        injectedSha: entry.sha,
        currentSha: current.sha,
        added: delta.added,
        modified: delta.modified,
        removed: delta.removed,
        ...deltaExtras(delta, true),
      });
      const limit = (await env.settings())?.maxInjectBytes ?? DEFAULT_INJECT_BYTES;
      const size = Buffer.byteLength(message, "utf8");
      if (size > limit) throw new PluginRpcError("DELTA_TOO_LARGE", `delta is ${size} bytes, over the ${limit} byte limit; reopen the agent to re-inject the slice`);

      try {
        await env.sender(input.agentId, message);
      } catch {
        // The sender's own message may embed host paths, so it is dropped.
        throw new PluginRpcError("SEND_FAILED", "could not queue the delta for the agent; it is still stale");
      }

      this.baseline.advance(
        input.agentId,
        entry,
        { sha: current.sha, tokens: current.tokens, manifest: targetManifest(compiled, entry.target), warnings: sliceWarnings(compiled, entry.target) },
        delta.deltaTokens,
      );
      return { status: "sent" as const, sentTokens: delta.deltaTokens, newSha: sha12(current.sha) };
    });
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
