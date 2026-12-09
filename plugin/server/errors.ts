export type PluginErrorCode =
  | "WORKSPACE_UNKNOWN"
  | "WORKSPACE_ARCHIVED"
  | "WORKSPACE_UNTRUSTED"
  | "WORKSPACE_ROOT"
  | "BAD_SOURCE"
  | "UNKNOWN_SOURCE"
  | "CONFINEMENT"
  | "NOT_UTF8"
  | "TOO_LARGE"
  | "BAD_TAG"
  | "DIRECTIVE_MISMATCH"
  | "NO_VALID_EDIT"
  | "COMPILE_REJECTED"
  | "COMPILE_ERROR"
  | "BUSY"
  | "NO_BASELINE"
  | "EMPTY_DELTA"
  | "DELTA_TOO_LARGE"
  | "SEND_FAILED"
  | "SOURCE_NOT_FOUND"
  | "IO_ERROR";

/** The code is also the message prefix because an RPC rejection reaches the client as its message only. */
export class PluginRpcError extends Error {
  readonly code: PluginErrorCode;
  readonly detailCode: string | undefined;

  constructor(code: PluginErrorCode, detail: string, detailCode?: string) {
    super(`[${code}] ${detail}`);
    this.name = "PluginRpcError";
    this.code = code;
    this.detailCode = detailCode;
  }
}

export function errnoCode(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : "";
}

/**
 * Maps a raw fs failure to a typed error whose message names only the root-relative `source`: node's own message
 * embeds the absolute host path, which must not reach an RPC client.
 */
export function fsFailure(err: unknown, source: string): PluginRpcError | unknown {
  if (err instanceof PluginRpcError) return err;
  const code = errnoCode(err);
  if (code === "EBUSY" || code === "EPERM" || code === "EACCES") return new PluginRpcError("BUSY", `${source} is locked or not accessible`);
  if (code === "ENOENT") return new PluginRpcError("SOURCE_NOT_FOUND", `${source} no longer exists`);
  if (code) return new PluginRpcError("IO_ERROR", `could not read ${source} (${code})`);
  return err;
}
