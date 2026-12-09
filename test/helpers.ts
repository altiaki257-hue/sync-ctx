import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { compileContext, type CompileOptions, type CompileResult } from '../src/core/index.js';

export const FIXTURES = path.resolve(import.meta.dirname, '../../test/fixtures');
export const CLI = path.resolve(import.meta.dirname, '../../dist/cli.js');

export interface Workspace {
  dir: string;
  path(rel: string): string;
  write(rel: string, content: string): string;
}

/** Temp dir (real path, so Windows 8.3 short names never confuse root checks), removed after the test. */
export function workspace(t: TestContext, files: Record<string, string> = {}): Workspace {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'sync-ctx-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ws: Workspace = {
    dir,
    path: (rel) => path.join(dir, rel),
    write: (rel, content) => {
      const p = path.join(dir, rel);
      mkdirSync(path.dirname(p), { recursive: true });
      writeFileSync(p, content);
      return p;
    },
  };
  for (const [rel, content] of Object.entries(files)) ws.write(rel, content);
  return ws;
}

export const fm = (extra = '', targets = '[a, b, c]'): string => `---\ntargets: ${targets}\n${extra}---\n`;

export function compileSrc(t: TestContext, src: string, opts: CompileOptions = {}, files: Record<string, string> = {}): CompileResult {
  const ws = workspace(t, files);
  const file = ws.write('x.ctx.md', src);
  return compileContext(file, { header: false, ...opts });
}

export function outputs(r: CompileResult): Record<string, string> {
  return Object.fromEntries(r.targets.map((x) => [x.target, x.content]));
}
