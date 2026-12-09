import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { WorkspaceResolver } from "../server/workspace";

export const FIXTURE = `---
targets: [a, b]
---
<!-- @preamble: all -->
shared preamble text
<!-- @end -->

<!-- @sync: a -->
## Alpha
alpha only
<!-- @end -->

<!-- @sync: a, b -->
## Both
both text
<!-- @end -->
`;

export interface Fixture {
  root: string;
  src: string;
  resolver: WorkspaceResolver;
  cleanup(): void;
}

export function makeWorkspace(content = FIXTURE, eol = "\n", bom = false): Fixture {
  const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "sync-ctx-plugin-")));
  mkdirSync(path.join(root, "docs"));
  const src = path.join(root, "docs", "team.ctx.md");
  writeFileSync(src, (bom ? "\uFEFF" : "") + content.replace(/\n/g, eol));
  const workspaces: Record<string, { cwd: string; archivedAt: string | null }> = {
    ws1: { cwd: root, archivedAt: null },
    old: { cwd: root, archivedAt: "2026-01-01T00:00:00Z" },
  };
  return {
    root,
    src,
    resolver: { resolve: async (id) => (Object.hasOwn(workspaces, id) ? (workspaces[id] ?? null) : null) },
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

export const bytes = (p: string): Buffer => readFileSync(p);

/** Every file path under dir, relative, to prove a rejected call changed nothing and left no temp files. */
export function tree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string): void => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isSymbolicLink()) continue;
      else if (e.isDirectory()) walk(p);
      else out[path.relative(dir, p)] = readFileSync(p).toString("base64");
    }
  };
  walk(dir);
  return out;
}
