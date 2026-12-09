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
  | "BUSY";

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
