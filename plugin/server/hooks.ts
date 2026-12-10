import type { PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { TARGET_ID, SyncCtxError, compileContext, type CompileResult } from "sync-ctx/core";
import { SLICE_KEY } from "../shared/contracts";
import { sliceWarnings, targetManifest, type BaselineStore } from "./baseline";
import { discoverSources } from "./discovery";
import { errnoCode } from "./errors";
import { isInside, isWellFormedSource, realpath, safeRelFile } from "./paths";
import { resolveWorkspaceRoot, type WorkspaceResolver } from "./workspace";

export interface InjectSettings {
  autoInject: boolean;
  maxInjectBytes: number;
}

export interface OpenHookDeps {
  /** Null (or a rejection) when the settings document is unreadable; a selected slice then gets a SETTINGS_UNREADABLE notice. */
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

/** A slice header (`<!-- sync-ctx <target> ...`) or one of this hook's notices. */
const PRIOR_SLICE = /<!--\s*sync-ctx(?::|\s)/;
const isPriorSyncCtx = (entry: string): boolean => PRIOR_SLICE.test(entry) || entry.startsWith("[sync-ctx]");

/**
 * Q28: a reopened agent may carry the `appendSystemPrompt` of its previous open, so every earlier slice or notice
 * is dropped before the new one goes in; otherwise the agent would hold two slices that disagree.
 */
export function withPrompt(request: PluginSessionOpenRequest, text: string): OpenHookResult {
  const existing = request.appendSystemPrompt ?? [];
  const next = [...existing.filter((p) => p !== text && !isPriorSyncCtx(p)), text];
  if (next.length === existing.length && next.every((p, i) => p === existing[i])) return undefined;
  return { ...request, appendSystemPrompt: next };
}

/** For opens that inject nothing: an earlier open's slice must not survive as if it were current. */
function stripPrior(request: PluginSessionOpenRequest): OpenHookResult {
  const existing = request.appendSystemPrompt ?? [];
  const filtered = existing.filter((p) => !isPriorSyncCtx(p));
  return filtered.length === existing.length ? undefined : { ...request, appendSystemPrompt: filtered };
}

const TELL_USER = " — tell the user";

/** Q8: the one-line notice for a selected slice that was not injected; it never carries a host path. */
function notInjected(code: string, detail: string): string {
  const head = `[sync-ctx] not injected (${code}): `;
  return `${head}${clip(detail, NOTICE_MAX - head.length - TELL_USER.length)}${TELL_USER}`;
}

/**
 * I5-I10: the `agent.open.before` hook. It only reads (compileContext), writes nothing, never throws, and when a
 * slice cannot be produced it injects nothing (never a stale `_ctx` file) beyond a one-line notice. Q8: once a slice
 * is selected, every reason it was not injected is recorded on the baseline, so the pill can say why.
 */
export function createOpenBeforeHook(deps: OpenHookDeps): (request: PluginSessionOpenRequest) => Promise<OpenHookResult> {
  const retries = deps.retryDelaysMs ?? DEFAULT_RETRY_MS;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const resolveTimeout = deps.resolveTimeoutMs ?? 5000;

  async function compileWithRetry(abs: string, root: string, target: string): Promise<{ compiled: CompileResult } | { busy: true } | { error: unknown }> {
    for (let attempt = 0; ; attempt++) {
      try {
        // Q9: another target's hard-budget overrun must not keep this agent from getting its own slice.
        // `header: true` overrides a source's `header: false`: `stripPrior` finds earlier slices by that marker.
        return { compiled: compileContext(abs, { root, budgetTargets: [target], header: true }) };
      } catch (err) {
        const busy = errnoCode(err) === "EBUSY" || errnoCode(err) === "EPERM";
        if (!busy) return { error: err };
        if (attempt >= retries.length) return { busy: true };
        await sleep(retries[attempt] as number);
      }
    }
  }

  /** Set once a slice is selected, so an unexpected failure after that point is still recorded. */
  type Selected = { agentId: string; workspaceId: string; sel?: { source: string; target: string } };

  async function run(request: PluginSessionOpenRequest, selected: (s: Selected) => void): Promise<OpenHookResult> {
    if (request.purpose === "history") return undefined;
    if (!request.workspaceId) return stripPrior(request);
    const workspaceId = request.workspaceId;

    // Explicit selection only: `metadata` beats `labels`, and a present-but-invalid metadata value does not fall back.
    const metadata = request.metadata as Readonly<Record<string, unknown>>;
    const rawSelection = Object.hasOwn(metadata, SLICE_KEY) ? metadata[SLICE_KEY] : Object.hasOwn(request.labels, SLICE_KEY) ? request.labels[SLICE_KEY] : undefined;
    if (rawSelection === undefined) {
      deps.baseline.record(request.agentId, { status: "none", workspaceId });
      return stripPrior(request);
    }
    selected({ agentId: request.agentId, workspaceId });

    // Paseo 0.20.2 does not type `capabilities` on the open request; honour it if a newer daemon sends it.
    const caps = (request as { capabilities?: { appendSystemPrompt?: unknown } }).capabilities;
    const canPrompt = !(caps && caps.appendSystemPrompt === false);
    const fail = (code: string, notice: string, sel?: { source: string; target: string }, line?: number): void => {
      deps.baseline.record(request.agentId, { status: "error", workspaceId, ...sel, code, ...(line !== undefined ? { line } : {}), notice });
    };
    const failVisible = (code: string, notice: string, sel?: { source: string; target: string }, line?: number): OpenHookResult => {
      fail(code, notice, sel, line);
      return canPrompt ? withPrompt(request, notice) : undefined;
    };

    const sel = parseSlice(rawSelection);
    if (!sel) return failVisible("BAD_SELECTION", notInjected("BAD_SELECTION", 'expected "<source>#<target>"'));
    selected({ agentId: request.agentId, workspaceId, sel });

    let settings: InjectSettings | null;
    try {
      settings = await deps.settings();
    } catch {
      settings = null;
    }
    if (!settings) return failVisible("SETTINGS_UNREADABLE", notInjected("SETTINGS_UNREADABLE", "sync-ctx settings could not be read"), sel);
    if (!settings.autoInject) {
      deps.baseline.record(request.agentId, { status: "disabled", workspaceId, ...sel });
      return stripPrior(request);
    }
    if (!canPrompt) {
      fail("NO_SYSTEM_PROMPT_CAP", "[sync-ctx] not injected (NO_SYSTEM_PROMPT_CAP): this agent cannot take an appended system prompt", sel);
      return undefined;
    }

    let root: string;
    try {
      root = await withTimeout(resolveWorkspaceRoot(deps.resolver, workspaceId), resolveTimeout);
    } catch {
      return failVisible("WORKSPACE_RESOLVE_FAILED", notInjected("WORKSPACE_RESOLVE_FAILED", "the workspace is unknown, archived or unavailable"), sel);
    }
    let agentCwd: string | undefined;
    try {
      agentCwd = realpath(request.cwd);
    } catch {
      agentCwd = undefined;
    }
    if (agentCwd === undefined || !isInside(root, agentCwd)) {
      return failVisible("CWD_OUTSIDE_WORKSPACE", notInjected("CWD_OUTSIDE_WORKSPACE", "the agent's working directory is outside the workspace"), sel);
    }

    const hit = discoverSources(root).find((d) => d.rel === sel.source);
    if (!hit) return failVisible("UNKNOWN_SOURCE", notInjected("UNKNOWN_SOURCE", sel.source), sel);

    const result = await compileWithRetry(hit.abs, root, sel.target);
    if ("busy" in result) {
      deps.baseline.record(request.agentId, { status: "busy", workspaceId, ...sel });
      return withPrompt(request, notInjected("BUSY", `${sel.source} locked`));
    }
    if ("error" in result) {
      const err = result.error;
      const code = err instanceof SyncCtxError ? err.code : errnoCode(err) || "INTERNAL";
      const where = err instanceof SyncCtxError ? `${safeRelFile(err.file, sel.source)}${err.line ? `:${err.line}` : ""}` : sel.source;
      const notice = clip(`[sync-ctx] error (${code}): ${where}`);
      return failVisible(code, notice, sel, err instanceof SyncCtxError ? err.line : undefined);
    }

    const { compiled } = result;
    const out = compiled.targets.find((t) => t.target === sel.target);
    if (!out) return failVisible("UNKNOWN_TARGET", notInjected("UNKNOWN_TARGET", `${sel.source}#${sel.target}`), sel);
    const bytes = Buffer.byteLength(out.content, "utf8");
    if (bytes > settings.maxInjectBytes) {
      const notice = clip(`[sync-ctx] oversize (${bytes} > ${settings.maxInjectBytes} bytes): ${sel.source}#${sel.target} not injected`);
      return failVisible("OVERSIZE", notice, sel);
    }
    // The header line is always emitted, so an empty target is one with no blocks (the core's EMPTY_TARGET warning), not empty content.
    if (out.blocks.length === 0) return failVisible("EMPTY_TARGET", notInjected("EMPTY_TARGET", `${sel.source}#${sel.target} has no content`), sel);

    deps.baseline.record(request.agentId, {
      status: "injected",
      workspaceId,
      ...sel,
      tokens: out.tokens,
      sha: out.sha,
      manifest: targetManifest(compiled, sel.target),
      supersededTokens: 0,
      warnings: sliceWarnings(compiled, sel.target),
    });
    return withPrompt(request, out.content);
  }

  return async (request) => {
    let selected: Selected | undefined;
    try {
      return await run(request, (s) => (selected = s));
    } catch {
      try {
        if (selected) {
          // The error's own message may embed host paths, so only a fixed notice is kept.
          deps.baseline.record(selected.agentId, { status: "error", workspaceId: selected.workspaceId, ...selected.sel, code: "INTERNAL", notice: "[sync-ctx] not injected (INTERNAL): unexpected error" });
        }
      } catch {
        // Recording is best effort; the hook itself must never throw.
      }
      try {
        return stripPrior(request);
      } catch {
        return undefined;
      }
    }
  };
}
