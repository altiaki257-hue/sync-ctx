import type { PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { TARGET_ID, SyncCtxError, compileContext, createManifest, type CompileResult } from "sync-ctx/core";
import { SLICE_KEY } from "../shared/contracts";
import type { BaselineStore } from "./baseline";
import { discoverSources } from "./discovery";
import { errnoCode } from "./errors";
import { isInside, isWellFormedSource, realpath } from "./paths";
import { resolveWorkspaceRoot, type WorkspaceResolver } from "./workspace";

export interface InjectSettings {
  autoInject: boolean;
  maxInjectBytes: number;
}

export interface OpenHookDeps {
  /** Null when the settings document is unreadable; the hook then does nothing. */
  settings: () => Promise<InjectSettings | null>;
  resolver: WorkspaceResolver;
  baseline: BaselineStore;
  /** Waits between retries of a locked (EBUSY/EPERM) source read; its length is the number of retries. */
  retryDelaysMs?: number[];
  resolveTimeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

export type OpenHookResult = (Omit<PluginSessionOpenRequest, "metadata" | "background"> & { metadata?: PluginSessionOpenRequest["metadata"] }) | undefined;

export const NOTICE_MAX = 200;
const DEFAULT_RETRY_MS = [20, 60];

const clip = (s: string, max = NOTICE_MAX): string => {
  const flat = s.replace(/[\x00-\x1f\x7f]+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
};

function parseSlice(raw: unknown): { source: string; target: string } | null {
  if (typeof raw !== "string") return null;
  const at = raw.lastIndexOf("#");
  if (at <= 0) return null;
  const source = raw.slice(0, at);
  const target = raw.slice(at + 1);
  return isWellFormedSource(source) && TARGET_ID.test(target) ? { source, target } : null;
}

const withTimeout = <T>(p: Promise<T>, ms: number): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("timeout")), ms);
    t.unref?.();
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });

function withPrompt(request: PluginSessionOpenRequest, text: string): OpenHookResult {
  const existing = request.appendSystemPrompt ?? [];
  if (existing.includes(text)) return undefined;
  return { ...request, appendSystemPrompt: [...existing, text] };
}

/**
 * I5-I10: the `agent.open.before` hook. It only reads (compileContext), writes nothing, never throws, and when a
 * slice cannot be produced it injects nothing (never a stale `_ctx` file) beyond an optional one-line notice.
 */
export function createOpenBeforeHook(deps: OpenHookDeps): (request: PluginSessionOpenRequest) => Promise<OpenHookResult> {
  const retries = deps.retryDelaysMs ?? DEFAULT_RETRY_MS;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const resolveTimeout = deps.resolveTimeoutMs ?? 5000;

  async function compileWithRetry(abs: string, root: string): Promise<{ compiled: CompileResult } | { busy: true } | { error: unknown }> {
    for (let attempt = 0; ; attempt++) {
      try {
        return { compiled: compileContext(abs, { root }) };
      } catch (err) {
        const busy = errnoCode(err) === "EBUSY" || errnoCode(err) === "EPERM";
        if (!busy) return { error: err };
        if (attempt >= retries.length) return { busy: true };
        await sleep(retries[attempt] as number);
      }
    }
  }

  async function run(request: PluginSessionOpenRequest): Promise<OpenHookResult> {
    const settings = await deps.settings();
    if (!settings || !settings.autoInject) return undefined;
    if (request.purpose === "history") return undefined;
    // Paseo 0.20.2 does not type `capabilities` on the open request; honour it if a newer daemon sends it.
    const caps = (request as { capabilities?: { appendSystemPrompt?: unknown } }).capabilities;
    if (caps && caps.appendSystemPrompt === false) return undefined;
    if (!request.workspaceId) return undefined;
    const workspaceId = request.workspaceId;

    // Explicit selection only: `metadata` beats `labels`, and a present-but-invalid metadata value does not fall back.
    const metadata = request.metadata as Readonly<Record<string, unknown>>;
    const rawSelection = Object.hasOwn(metadata, SLICE_KEY) ? metadata[SLICE_KEY] : Object.hasOwn(request.labels, SLICE_KEY) ? request.labels[SLICE_KEY] : undefined;
    if (rawSelection === undefined) {
      deps.baseline.record(request.agentId, { status: "none", workspaceId });
      return undefined;
    }
    const fail = (code: string, notice: string, sel?: { source: string; target: string }, line?: number): void => {
      deps.baseline.record(request.agentId, { status: "error", workspaceId, ...sel, code, ...(line !== undefined ? { line } : {}), notice });
    };
    const sel = parseSlice(rawSelection);
    if (!sel) {
      fail("BAD_SELECTION", `[sync-ctx] error (BAD_SELECTION): expected "<source>#<target>"`);
      return undefined;
    }

    const root = await withTimeout(resolveWorkspaceRoot(deps.resolver, workspaceId), resolveTimeout);
    let agentCwd: string;
    try {
      agentCwd = realpath(request.cwd);
    } catch {
      return undefined;
    }
    if (!isInside(root, agentCwd)) return undefined;

    const hit = discoverSources(root).find((d) => d.rel === sel.source);
    if (!hit) {
      fail("UNKNOWN_SOURCE", `[sync-ctx] error (UNKNOWN_SOURCE): ${sel.source}`, sel);
      return undefined;
    }

    const result = await compileWithRetry(hit.abs, root);
    if ("busy" in result) {
      deps.baseline.record(request.agentId, { status: "busy", workspaceId, ...sel });
      return undefined;
    }
    if ("error" in result) {
      const err = result.error;
      const code = err instanceof SyncCtxError ? err.code : errnoCode(err) || "INTERNAL";
      const where = err instanceof SyncCtxError ? `${err.file ?? sel.source}${err.line ? `:${err.line}` : ""}` : sel.source;
      const notice = clip(`[sync-ctx] error (${code}): ${where}`);
      fail(code, notice, sel, err instanceof SyncCtxError ? err.line : undefined);
      return withPrompt(request, notice);
    }

    const { compiled } = result;
    const out = compiled.targets.find((t) => t.target === sel.target);
    if (!out) {
      fail("UNKNOWN_TARGET", `[sync-ctx] error (UNKNOWN_TARGET): ${sel.source}#${sel.target}`, sel);
      return undefined;
    }
    const bytes = Buffer.byteLength(out.content, "utf8");
    if (bytes > settings.maxInjectBytes) {
      const notice = clip(`[sync-ctx] oversize (${bytes} > ${settings.maxInjectBytes} bytes): ${sel.source}#${sel.target} not injected`);
      fail("OVERSIZE", notice, sel);
      return withPrompt(request, notice);
    }
    if (out.content === "") {
      fail("EMPTY_TARGET", `[sync-ctx] error (EMPTY_TARGET): ${sel.source}#${sel.target}`, sel);
      return undefined;
    }

    const full = createManifest(compiled);
    deps.baseline.record(request.agentId, {
      status: "injected",
      workspaceId,
      ...sel,
      tokens: out.tokens,
      sha: out.sha,
      manifest: { ...full, targets: { [sel.target]: full.targets[sel.target]! } },
    });
    return withPrompt(request, out.content);
  }

  return async (request) => {
    try {
      return await run(request);
    } catch {
      return undefined;
    }
  };
}
