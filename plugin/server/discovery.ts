import { lstatSync, readdirSync } from "node:fs";
import path from "node:path";
import { foldKey, isInside, realpath, toPosix } from "./paths";

export const MAX_DEPTH = 6;
export const MAX_FILES = 100;
/** Bounds the walk itself, so a huge tree full of directories cannot stall the daemon. */
export const MAX_ENTRIES = 20000;

const SKIP_DIRS = new Set([".git", "node_modules", "_ctx"]);
const SOURCE_NAME = /\.ctx\.md$/i;

export interface DiscoveredSource {
  /** Root-relative, POSIX separators. */
  rel: string;
  abs: string;
}

/**
 * `*.ctx.md` regular files under `root` (a canonical real path). Directories are walked to MAX_DEPTH levels below
 * the root; links and junctions (anything `lstat` reports as a symlink) are never entered or listed. Walk order is
 * sorted, so a capped result is deterministic. Each hit is re-checked to resolve inside the root.
 */
export function discoverSources(root: string): DiscoveredSource[] {
  return discoverSourcesWithMeta(root).sources;
}

/** `truncated` is true when the walk stopped with entries left unvisited (MAX_FILES or MAX_ENTRIES reached). */
export function discoverSourcesWithMeta(root: string): { sources: DiscoveredSource[]; truncated: boolean } {
  const found: DiscoveredSource[] = [];
  let seen = 0;
  let truncated = false;
  const walk = (dir: string, depth: number): void => {
    let names: string[];
    try {
      names = readdirSync(dir).sort();
    } catch {
      return;
    }
    for (const name of names) {
      if (found.length >= MAX_FILES || ++seen > MAX_ENTRIES) {
        truncated = true;
        return;
      }
      const abs = path.join(dir, name);
      let st;
      try {
        st = lstatSync(abs);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        if (depth < MAX_DEPTH && !SKIP_DIRS.has(name.toLowerCase())) walk(abs, depth + 1);
      } else if (st.isFile() && SOURCE_NAME.test(name)) {
        let real: string;
        try {
          real = realpath(abs);
        } catch {
          continue;
        }
        if (!isInside(root, real) || foldKey(real) !== foldKey(abs)) continue;
        found.push({ rel: toPosix(path.relative(root, abs)), abs });
      }
    }
  };
  walk(root, 0);
  return { sources: found, truncated };
}
