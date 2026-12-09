import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { SyncCtxError, compileContext, estimateTokens, inspectContext } from '../src/core/index.js';
import { fm, outputs, workspace } from './helpers.js';

type Ws = Parameters<typeof workspace>[0];

function compileLines(t: Ws, lines: string[], files: Record<string, string>, opts: { compact?: boolean } = {}) {
  const ws = workspace(t, files);
  const file = ws.write('x.ctx.md', `${fm('', '[a]')}<!-- @sync: a -->\n${lines.join('\n')}\n<!-- @end -->\n`);
  return { ws, file, result: compileContext(file, { header: false, ...opts }) };
}

function outline(t: Ws, rel: string, content: string, opts: { compact?: boolean } = {}): string {
  return outputs(compileLines(t, [`@include ${rel}:outline`], { [rel]: content }, opts).result).a as string;
}

function code(t: Ws, lines: string[], files: Record<string, string>, expected: string): void {
  assert.throws(
    () => compileLines(t, lines, files).result,
    (e: unknown) => e instanceof SyncCtxError && e.code === expected,
    expected,
  );
}

const MD = `# Spec Title

intro

## Server Hooks

\`\`\`md
## Fake in backtick fence
\`\`\`

~~~
# Fake in tilde fence
~~~

### agent.open.before

text

## Other

end
`;

test('markdown outline: nested ranges, fenced headings ignored', (t) => {
  const out = outline(t, 'docs/spec.md', MD);
  assert.equal(
    out,
    [
      '_Outline of `docs/spec.md` (21 lines):_',
      '- `L1–L21` **Spec Title**',
      '  - `L5–L18` **Server Hooks**',
      '    - `L15–L18` **agent.open.before**',
      '  - `L19–L21` **Other**',
      '',
    ].join('\n'),
  );
});

test('markdown outline survives compact and never becomes a parent heading', (t) => {
  const plain = outline(t, 'spec.md', MD);
  const compact = outline(t, 'spec.md', MD, { compact: true });
  assert.ok(compact.includes('`L5–L18` **Server Hooks**'), compact);
  assert.ok(!/^#/m.test(compact));
  assert.equal(compact.split('\n').filter(Boolean).length, plain.split('\n').filter(Boolean).length);
  const ws = workspace(t, { 'spec.md': MD });
  const file = ws.write('x.ctx.md', `${fm('', '[a]')}# Parent\n## Child\n<!-- @sync: a -->\n@include spec.md:outline\n<!-- @end -->\n`);
  const out = outputs(compileContext(file, { header: false })).a as string;
  assert.ok(out.startsWith('# Parent\n\n## Child\n\n_Outline'), out);
});

test('markdown without headings', (t) => {
  assert.equal(outline(t, 'n.md', 'just\ntext\n'), '_Outline of `n.md` (2 lines): (no headings)_\n');
});

const TS = `/* export const hidden = 1; */
// export const alsoHidden = 2;
import { x } from './x';
const tpl = \`
export const inTemplate = \${1 + 1};
\`;
const re = /["']export/;
function helper() { return 1; }

export async function fetchAll(
  url: string,
  opts: { retries: number } = { retries: 1 },
): Promise<string[]> {
  export_not_real();
  return [];
}

export class Foo extends Bar {
  method() {}
}
export interface Shape { a: number }
export type Id<T = string> = T;
export const MAX = 5;
export default function main() {}
export { a, b } from './m';
export * from './all';
`;

test('ts outline: exports with line numbers, comments/templates ignored, signatures collapsed', (t) => {
  const out = outline(t, 'src/a.ts', TS);
  assert.equal(
    out,
    [
      '```ts',
      'export async function fetchAll(url: string, opts: { retries: number } = { retries: 1 }): Promise<string[]> // L10',
      'export class Foo extends Bar // L18',
      'export interface Shape // L21',
      'export type Id<T = string> // L22',
      'export const MAX // L23',
      'export default function main() // L24',
      "export { a, b } from './m' // L25",
      "export * from './all' // L26",
      '```',
      '',
    ].join('\n'),
  );
  assert.ok(!out.includes('hidden') && !out.includes('inTemplate') && !out.includes('helper'));
});

test('js outline uses js fence; empty outline is one comment line', (t) => {
  assert.equal(outline(t, 'a.mjs', 'export const x = 1;\n'), '```js\nexport const x // L1\n```\n');
  assert.equal(outline(t, 'b.ts', 'const a = 1;\nconst b = 2;\n'), '```ts\n// (no exported symbols in b.ts, 2 lines)\n```\n');
});

test('ts outline survives compact byte-for-byte', (t) => {
  assert.equal(outline(t, 'a.ts', TS, { compact: true }), outline(t, 'a.ts', TS));
});

const PY = `"""Module doc.

def fake_in_doc(): pass
"""
# def fake_comment(): pass
import os

class Svc(Base):
    """Doc.
    def hidden(self): pass
    """
    x = 1

    def run(self, a: int,
            b: str = "x") -> None:
        def inner(): pass

    async def go(self): return 1

def top(a, b):  # trailing
    return a

async def atop() -> int:
    pass
`;

test('python outline: classes, defs, methods; docstrings and comments ignored', (t) => {
  assert.equal(
    outline(t, 'm.py', PY),
    [
      '```py',
      'class Svc(Base) # L8',
      '    def run(self, a: int, b: str = "x") -> None # L14',
      '    async def go(self) # L18',
      'def top(a, b) # L20',
      'async def atop() -> int # L23',
      '```',
      '',
    ].join('\n'),
  );
});

test('outline is a leaf: @include inside the file is not expanded and directives are not read', (t) => {
  const out = outline(t, 'a.ts', '// @include other.ts\nexport const x = 1;\n');
  assert.equal(out, '```ts\nexport const x // L2\n```\n');
});

test('security: outline suffix keeps every path boundary', (t) => {
  code(t, ['@include id.key::$DATA:outline'], {}, 'INCLUDE_PATH');
  code(t, ['@include .git::$INDEX_ALLOCATION/config:outline'], {}, 'INCLUDE_PATH');
  code(t, ['@include .env:outline'], {}, 'INCLUDE_SECRET');
  code(t, ['@include ../outside.md:outline'], {}, 'INCLUDE_ESCAPE');
  code(t, ['@include data.json:outline'], { 'data.json': '{}' }, 'INCLUDE_OUTLINE');
  code(t, ['@include noext:outline'], { noext: 'x' }, 'INCLUDE_OUTLINE');
  code(t, ['@include big.ts:outline'], { 'big.ts': `export const a = "${'x'.repeat(513 * 1024)}";` }, 'INCLUDE_TOO_LARGE');
  code(t, ['@include a.md#Heading:outline'], { 'a.md': '# Heading\n' }, 'INCLUDE_SPEC');
  code(t, ['@include a.md:L1-L5:outline'], { 'a.md': '# Heading\n' }, 'INCLUDE_SPEC');
  code(t, ['@include :outline'], {}, 'INCLUDE_SYNTAX');
});

test('cumulative expanded cap counts outlined files', (t) => {
  const files: Record<string, string> = {};
  const lines: string[] = [];
  for (let i = 0; i < 5; i++) {
    files[`f${i}.ts`] = `export const a = "${'x'.repeat(500 * 1024)}";`;
    lines.push(`@include f${i}.ts:outline`);
  }
  code(t, lines, files, 'INCLUDE_LIMIT');
});

test('dependencies include the outlined file; duplicates dedupe; outline and range do not collide', (t) => {
  const files = { 'foo.ts': 'export const a = 1;\nexport const b = 2;\n' };
  const dup = compileLines(t, ['@include foo.ts:outline', '', '@include foo.ts:outline'], files);
  assert.ok(dup.result.dependencies.includes('foo.ts'));
  assert.equal((outputs(dup.result).a as string).match(/export const a/g)?.length, 1);
  assert.ok(inspectContext(dup.file).dependencies.includes('foo.ts'));

  const both = compileLines(t, ['@include foo.ts:outline', '', '@include foo.ts:L1-L1'], files);
  const out = outputs(both.result).a as string;
  assert.ok(out.includes('```ts') && out.includes('export const a = 1;'), out);
  assert.equal(out.match(/export const a/g)?.length, 2);
});

test('token savings: outline of compiler.ts vs whole file', (t) => {
  const src = readFileSync(path.resolve(import.meta.dirname, '../../src/core/compiler.ts'), 'utf8');
  const full = outputs(compileLines(t, ['@include big/compiler.ts'], { 'big/compiler.ts': src }).result).a as string;
  const slim = outline(t, 'big/compiler.ts', src);
  const saved = 1 - estimateTokens(slim) / estimateTokens(full);
  console.log(`outline tokens ${estimateTokens(slim)} vs full ${estimateTokens(full)} (saved ${(saved * 100).toFixed(1)}%)`);
  assert.ok(saved > 0.6, `saved ${saved}`);
  assert.ok(slim.includes('export function compileContext'), slim);
});
