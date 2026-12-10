import { realpathSync } from "node:fs";
import path from "node:path";

// Native variant expands Windows 8.3 short names, so root comparisons agree with the core resolver.
export const realpath: (p: string) => string = realpathSync.native ?? realpathSync;

export const IS_WIN = process.platform === "win32";

/** Case-folded on win32, where the filesystem is case-insensitive. */
export const foldKey = (p: string): string => (IS_WIN ? p.toLowerCase() : p);

export function isInside(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  if (rel === "") return true;
  return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

export const toPosix = (p: string): string => p.split(path.sep).join("/");

/** The core reports an out-of-root source by its absolute path, which must not reach an agent or an RPC client. */
export const safeRelFile = (file: string | undefined, fallback: string): string => (!file || path.isAbsolute(file) ? fallback : file);

/**
 * Shape check for a root-relative POSIX source. This is only the cheap first gate: the discovery allowlist decides.
 * A colon is rejected anywhere (drive prefixes and NTFS alternate data streams); trailing dot/space segments are
 * rejected because Windows strips them, which would alias another name.
 */
export function isWellFormedSource(source: string): boolean {
  if (source.length === 0 || source.length > 1024) return false;
  if (/[\\:*?"<>|]/.test(source) || /[\x00-\x1f]/.test(source)) return false;
  if (source.startsWith("/")) return false;
  if (!/\.ctx\.md$/i.test(source)) return false;
  return source.split("/").every((seg) => seg !== "" && seg !== "." && seg !== ".." && !/[. ]$/.test(seg));
}
