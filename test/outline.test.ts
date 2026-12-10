import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { SyncCtxError, compileContext, estimateTokens, findCodeSymbols, inspectContext } from '../src/core/index.js';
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
      '- L1-21 Spec Title',
      '  - L5-18 Server Hooks',
      '    - L15-18 agent.open.before',
      '  - L19-21 Other',
      '',
    ].join('\n'),
  );
});

test('markdown outline survives compact and never becomes a parent heading', (t) => {
  const plain = outline(t, 'spec.md', MD);
  const compact = outline(t, 'spec.md', MD, { compact: true });
  assert.ok(compact.includes('- L5-18 Server Hooks'), compact);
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
      'export async function fetchAll(url: string, opts: { retries: number } = { retries: 1 }): Promise<string[]> // L10-16',
      'export class Foo extends Bar // L18-20',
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
  assert.equal(outline(t, 'b.ts', 'const a = 1;\nconst b = 2;\n'), '```ts\n// (no ES/CJS exports found)\n```\n');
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
      'class Svc(Base) # L8-18',
      '    def run(self, a: int, b: str = "x") -> None # L14-16',
      '    async def go(self) # L18',
      'def top(a, b) # L20-21',
      'async def atop() -> int # L23-24',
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

const sigs = (text: string, ext: string): string[] => findCodeSymbols(text, ext).symbols.map((s) => `${s.signature} L${s.startLine}-${s.endLine}`);

test('Q7: JSX text apostrophes and // do not desync later exports', () => {
  const src = "export function A() {\n  return <b>don't</b>;\n}\nexport const B = () => <p>see // here {x}</p>;\nexport const C = 1;\n";
  const r = findCodeSymbols(src, '.tsx');
  assert.deepEqual(sigs(src, '.tsx'), ['export function A() L1-3', 'export const B = () => L4-4', 'export const C L5-5']);
  assert.equal(r.incomplete, false);
  assert.deepEqual(sigs('export const X = <div>{a}</div>;\nexport const Y = <><i>it\'s</i></>;\nexport const Z = 2;\n', '.jsx').map((s) => s.split(' ')[2]), ['X', 'Y', 'Z']);
});

test('Q7: regex after return/typeof/case is a regex, not division; unclosed brace flags incomplete', (t) => {
  const src = 'export function f(s: string) {\n  return /[{]/.test(s);\n}\nexport const g = 2;\n';
  assert.deepEqual(sigs(src, '.ts'), ['export function f(s: string) L1-3', 'export const g L4-4']);
  assert.equal(findCodeSymbols(src, '.ts').incomplete, false);
  assert.equal(findCodeSymbols('function h(x) { switch (x) { case /"/.test(x): return 1; } }\nexport const k = 1;\n', '.js').symbols[0]?.name, 'k');
  const out = outline(t, 'u.ts', 'export function f() {\n  if (x) {\n');
  assert.equal(out, '```ts\nexport function f() // L1-2\n// outline may be incomplete\n```\n');
  assert.equal(findCodeSymbols('const s = `open\n', '.ts').incomplete, true);
});

test('Q14: arrow params, generics and object return types are kept', () => {
  const src = [
    'export const f = async <T,>(a: T, b: { x: number }): Promise<{ ok: boolean }> => {',
    '  return { ok: true };',
    '};',
    'export const h = (x: number): { y: number } => ({ y: x });',
    'export function obj(a: A): { a: number; b: string } {',
    '  return null!;',
    '}',
    'export const plain = (1 + 2) * 3;',
    'export const fn = function named(a: string) {',
    '};',
  ].join('\n');
  assert.deepEqual(sigs(src, '.ts'), [
    'export const f = async <T,>(a: T, b: { x: number }): Promise<{ ok: boolean }> => L1-3',
    'export const h = (x: number): { y: number } => L4-4',
    'export function obj(a: A): { a: number; b: string } L5-7',
    'export const plain L8-8',
    'export const fn = function named(a: string) L9-10',
  ]);
});

test('Q15: CommonJS, ambient .d.ts, Python constants and honest empty messages', (t) => {
  const cjs = "module.exports = { a, b: 1, run() {} };\nexports.x = function (a, b) { return a; };\nexports.VERSION = '1';\nmodule.exports.y = (q) => q;\n";
  assert.deepEqual(sigs(cjs, '.cjs'), ['module.exports = { a, b, run } L1-1', 'exports.x = function (a, b) L2-2', 'exports.VERSION L3-3', 'module.exports.y = (q) => L4-4']);
  const dts = "declare function f(a: string): void;\ndeclare const VERSION: string;\ndeclare namespace NS {\n  function g(): void;\n}\ndeclare module 'foo' {\n  export function h(): void;\n}\n";
  assert.equal(
    outline(t, 'types/x.d.ts', dts),
    "```ts\ndeclare function f(a: string): void // L1\ndeclare const VERSION: string // L2\ndeclare namespace NS // L3-5\ndeclare module 'foo' // L6-8\n  export function h(): void // L7\n```\n",
  );
  assert.deepEqual(findCodeSymbols(dts, '.ts').symbols.map((s) => s.name), ['h'], 'declare is only ambient in .d.ts');
  const py = 'MAX_RETRIES = 5\nTIMEOUT: float = 1.5\nname: Final = "x"\nlower = 2\nX == 1\n';
  assert.deepEqual(sigs(py, '.py'), ['MAX_RETRIES L1-1', 'TIMEOUT: float L2-2', 'name: Final L3-3']);
  assert.equal(outline(t, 'e.js', 'const a = 1;\n'), '```js\n// (no ES/CJS exports found)\n```\n');
  assert.equal(outline(t, 'e.py', 'x = 1\n'), '```py\n# (no top-level defs, classes, or constants found)\n```\n');
});

test('Q27: Python escaped docstring quotes, decorators and TYPE_CHECKING-guarded defs', (t) => {
  const py = [
    '"""Doc with \\""" escaped; def fake(): pass"""',
    'if TYPE_CHECKING:',
    '    def typed(a: int) -> int: ...',
    'try:',
    '    import fast',
    'except ImportError:',
    '    def fallback():',
    '        pass',
    '',
    '@dataclass(frozen=True)',
    'class P:',
    '    """x \\""" def hidden(): y"""',
    '    @property',
    '    def b(self) -> int:',
    '        return 1',
  ].join('\n');
  assert.equal(
    outline(t, 'm.py', py),
    [
      '```py',
      'def typed(a: int) -> int # L3',
      'def fallback() # L7-8',
      '@dataclass(frozen=True)',
      'class P # L11-15',
      '    @property',
      '    def b(self) -> int # L14-15',
      '```',
      '',
    ].join('\n'),
  );
  const syms = findCodeSymbols(py, '.py').symbols;
  assert.deepEqual(
    syms.map((s) => [s.name, s.kind, s.docStartLine, s.startLine, s.endLine]),
    [
      ['typed', 'function', 3, 3, 3],
      ['fallback', 'function', 7, 7, 8],
      ['P', 'class', 10, 11, 15],
      ['P.b', 'method', 13, 14, 15],
    ],
  );
  assert.equal(findCodeSymbols('x = """open\n', '.py').incomplete, true);
});

test('O5: findCodeSymbols spans and JSDoc docStartLine', () => {
  const src = ['/**', ' * Adds.', ' */', 'export function add(a: number, b: number): number {', '  return a + b;', '}', '', '/** One-liner. */', 'export const ONE = 1;', 'export type T = {', '  a: 1;', '};'].join('\r\n');
  assert.deepEqual(findCodeSymbols(src, 'ts').symbols, [
    { name: 'add', kind: 'function', startLine: 4, endLine: 6, docStartLine: 1, signature: 'export function add(a: number, b: number): number' },
    { name: 'ONE', kind: 'variable', startLine: 9, endLine: 9, docStartLine: 8, signature: 'export const ONE' },
    { name: 'T', kind: 'type', startLine: 10, endLine: 12, docStartLine: 10, signature: 'export type T' },
  ]);
  assert.throws(() => findCodeSymbols('x', '.json'), (e: unknown) => e instanceof SyncCtxError && e.code === 'INCLUDE_OUTLINE');
});
