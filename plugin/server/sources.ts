import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import path from "node:path";
import { MAX_INCLUDE_BYTES } from "sync-ctx/core";
import { discoverSources } from "./discovery";
import { PluginRpcError, fsFailure } from "./errors";
import { foldKey, isInside, isWellFormedSource, realpath } from "./paths";

export interface ResolvedSource {
  rel: string;
  /** Absolute path under the canonical root. */
  abs: string;
}

/** I1/I2: the source must be well-formed AND be exactly one of the files discovery returns for this root. */
export function resolveSource(root: string, source: string): ResolvedSource {
  if (typeof source !== "string" || !isWellFormedSource(source)) {
    throw new PluginRpcError("BAD_SOURCE", "source must be a root-relative POSIX path to a *.ctx.md file");
  }
  const hit = discoverSources(root).find((d) => d.rel === source);
  if (!hit) throw new PluginRpcError("UNKNOWN_SOURCE", `not a discovered source: ${source}`);
  let real: string;
  try {
    real = realpath(hit.abs);
  } catch {
    throw new PluginRpcError("UNKNOWN_SOURCE", `not a discovered source: ${source}`);
  }
  if (!isInside(root, real) || foldKey(real) !== foldKey(path.join(root, ...source.split("/")))) {
    throw new PluginRpcError("CONFINEMENT", "source does not resolve to its own path inside the workspace");
  }
  return { rel: hit.rel, abs: hit.abs };
}

export interface SourceSnapshot {
  bytes: Buffer;
  text: string;
  /** sha256 of the raw bytes: the optimistic-concurrency token. */
  rawSha: string;
}

/**
 * One read of a regular, non-linked file. Bytes that are not valid UTF-8 are refused: decoding would be lossy and a
 * rewrite would silently corrupt them.
 */
export function readSnapshot(abs: string): SourceSnapshot {
  const st = lstatSync(abs);
  if (st.isSymbolicLink() || !st.isFile()) throw new PluginRpcError("CONFINEMENT", "source is not a regular file");
  if (st.size > MAX_INCLUDE_BYTES) throw new PluginRpcError("TOO_LARGE", `source exceeds ${MAX_INCLUDE_BYTES} bytes`);
  const bytes = readFileSync(abs);
  const text = bytes.toString("utf8");
  if (!Buffer.from(text, "utf8").equals(bytes)) throw new PluginRpcError("NOT_UTF8", "source is not valid UTF-8");
  return { bytes, text, rawSha: createHash("sha256").update(bytes).digest("hex") };
}

export const sha256Hex = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");

/** `readSnapshot` with raw fs errors replaced by typed ones that cite only the root-relative `rel`. */
export function readSnapshotTyped(abs: string, rel: string): SourceSnapshot {
  try {
    return readSnapshot(abs);
  } catch (err) {
    throw fsFailure(err, rel);
  }
}
