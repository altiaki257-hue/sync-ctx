import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { SyncCtxError, buildContext, compileContext, diffManifest, readManifest, renameWithRetry } from '../src/core/index.js';
import { compileSrc, fm, workspace } from './helpers.js';

const SRC = `${fm('budgets:\n  default: 1000\n')}<!-- @sync: a -->\nalpha\n<!-- @end -->\n<!-- @sync: b, c -->\nbravo\n<!-- @end -->\n`;

test('generated header is one line with target, sha12 and source', (t) => {
  const r = compileSrc(t, SRC, { header: true });
  const a = r.targets[0]!;
  assert.match(a.content, /^<!-- sync-ctx: target=a sha=[0-9a-f]{12} src=x\.ctx\.md -->\n\nalpha\n$/);
  assert.ok(a.content.includes(`sha=${a.sha.slice(0, 12)}`));
  assert.equal(compileSrc(t, `${fm('header: false\n')}<!-- @sync: a -->\nx\n<!-- @end -->\n`, { header: undefined }).targets[0]!.content, 'x\n');
});

test('compilation is deterministic', (t) => {
  const ws = workspace(t, { 'x.ctx.md': SRC });
  const one = compileContext(ws.path('x.ctx.md'));
  const two = compileContext(ws.path('x.ctx.md'));
  assert.deepEqual(one, two);
});

test('budgets: soft warns, hard fails, relax and strict adjust', (t) => {
  const tok = (s: string): number => s.length;
  const src = `${fm('budgets:\n  default: { soft: 3 }\n  b: { hard: 4 }\n')}<!-- @sync: all -->\nhello\n<!-- @end -->\n`;
  assert.throws(
    () => compileSrc(t, src, { tokenizer: tok }),
    (e: unknown) => e instanceof SyncCtxError && e.code === 'BUDGET_HARD' && e.line === 5 && /b: 6 tokens exceeds hard budget 4/.test(e.message),
  );
  const relaxed = compileSrc(t, src, { tokenizer: tok, relaxBudgets: true });
  assert.deepEqual(relaxed.warnings.map((w) => `${w.code}:${w.target}`), ['BUDGET_SOFT:a', 'BUDGET_HARD:b', 'BUDGET_SOFT:c']);
  assert.throws(() => compileSrc(t, src, { tokenizer: tok, relaxBudgets: true, strict: true }), /a: 6 tokens exceeds soft budget 3/);
});

test('empty targets warn, and fail under strict', (t) => {
  const src = `${fm()}<!-- @sync: a -->\nx\n<!-- @end -->\n`;
  assert.deepEqual(compileSrc(t, src).warnings.map((w) => w.code), ['EMPTY_TARGET', 'EMPTY_TARGET']);
  assert.throws(() => compileSrc(t, src, { strict: true }), /b: receives no content/);
});

test('buildContext writes targets and manifest atomically, skips unchanged, removes stale', (t) => {
  const ws = workspace(t, { 'x.ctx.md': SRC });
  const first = buildContext(ws.path('x.ctx.md'));
  assert.deepEqual(first.written, ['a', 'b', 'c']);
  assert.deepEqual(readdirSync(ws.path('_ctx')).sort(), ['a.md', 'b.md', 'c.md', 'manifest.json']);
  assert.equal(readFileSync(ws.path('_ctx/a.md'), 'utf8'), first.compiled.targets[0]!.content);
  const m = readManifest(ws.path('_ctx'))!;
  assert.equal(m.version, 1);
  assert.equal(m.source, 'x.ctx.md');
  assert.deepEqual(Object.keys(m.targets), ['a', 'b', 'c']);
  assert.ok(!JSON.stringify(m).includes('alpha'), 'manifest stores hashes, not text');

  const second = buildContext(ws.path('x.ctx.md'));
  assert.deepEqual(second.written, []);
  assert.deepEqual(second.unchanged, ['a', 'b', 'c']);
  assert.ok(second.diff.targets.every((d) => d.status === 'unchanged'));

  ws.write('x.ctx.md', SRC.replace('targets: [a, b, c]', 'targets: [a, b]').replace('b, c', 'b'));
  const third = buildContext(ws.path('x.ctx.md'));
  assert.deepEqual(third.removed, ['c']);
  assert.deepEqual(readdirSync(ws.path('_ctx')).sort(), ['a.md', 'b.md', 'manifest.json']);
  assert.equal(third.diff.targets.find((d) => d.target === 'c')!.status, 'removed');
});

test('stale cleanup ignores manifest entries that are not target file names', (t) => {
  const ws = workspace(t, { 'x.ctx.md': SRC, 'keep.txt': 'precious' });
  buildContext(ws.path('x.ctx.md'));
  const m = readManifest(ws.path('_ctx'))!;
  m.targets.evil = { file: '../keep.txt', sha: 'x', tokens: 1, blocks: [] };
  writeFileSync(ws.path('_ctx/manifest.json'), JSON.stringify(m));
  const r = buildContext(ws.path('x.ctx.md'));
  assert.deepEqual(r.removed, []);
  assert.equal(readFileSync(ws.path('keep.txt'), 'utf8'), 'precious');
});

test('validation failure leaves previous outputs byte-identical and adds no files', (t) => {
  const ws = workspace(t, { 'x.ctx.md': SRC });
  buildContext(ws.path('x.ctx.md'));
  const before = Object.fromEntries(readdirSync(ws.path('_ctx')).map((f) => [f, readFileSync(ws.path(`_ctx/${f}`), 'utf8')]));
  ws.write('x.ctx.md', SRC.replace('alpha', 'alpha\n<!-- @sync: ghost -->\n<!-- @end -->'));
  assert.throws(() => buildContext(ws.path('x.ctx.md')), /undeclared target or group "ghost"/);
  const after = Object.fromEntries(readdirSync(ws.path('_ctx')).map((f) => [f, readFileSync(ws.path(`_ctx/${f}`), 'utf8')]));
  assert.deepEqual(after, before);
});

test('custom --out dir and no temp files left behind', (t) => {
  const ws = workspace(t, { 'x.ctx.md': SRC });
  const r = buildContext(ws.path('x.ctx.md'), { outDir: ws.path('out/deep') });
  assert.equal(r.outDir, ws.path('out/deep'));
  assert.ok(existsSync(ws.path('out/deep/manifest.json')));
  assert.ok(readdirSync(ws.path('out/deep')).every((f) => !f.endsWith('.tmp')));
  assert.equal(existsSync(ws.path('_ctx')), false);
});

test('renameWithRetry retries EPERM/EBUSY then succeeds, rethrows others and exhaustion', () => {
  const failing = (codes: string[]) => {
    let calls = 0;
    const fn = (): void => {
      const code = codes[calls++];
      if (code) throw Object.assign(new Error(code), { code });
    };
    return { fn, calls: () => calls };
  };
  const ok = failing(['EPERM', 'EBUSY']);
  renameWithRetry('a', 'b', ok.fn);
  assert.equal(ok.calls(), 3);

  const fatal = failing(['ENOENT']);
  assert.throws(() => renameWithRetry('a', 'b', fatal.fn), /ENOENT/);
  assert.equal(fatal.calls(), 1);

  const stuck = failing(Array(10).fill('EBUSY'));
  assert.throws(() => renameWithRetry('a', 'b', stuck.fn, 3), /EBUSY/);
  assert.equal(stuck.calls(), 3);
});

test('readManifest returns null for missing or corrupt manifests', (t) => {
  const ws = workspace(t, { '_ctx/manifest.json': '{not json' });
  assert.equal(readManifest(ws.path('_ctx')), null);
  assert.equal(readManifest(ws.path('nowhere')), null);
  assert.equal(diffManifest(null, compileContext(ws.write('x.ctx.md', SRC))).targets[0]!.status, 'added');
});

test('source outside an explicit root is rejected', (t) => {
  const ws = workspace(t, { 'a/x.ctx.md': SRC, 'b/.keep': '' });
  assert.throws(() => compileContext(ws.path('a/x.ctx.md'), { root: ws.path('b') }), (e: unknown) => e instanceof SyncCtxError && e.code === 'SOURCE_OUTSIDE_ROOT');
});

test('stale cleanup never deletes a differently-cased file named by a tampered manifest', (t) => {
  const ws = workspace(t, { 'x.ctx.md': SRC, '_ctx/README.md': 'keep me\n' });
  const file = ws.path('x.ctx.md');
  buildContext(file);
  const m = readManifest(ws.path('_ctx'))!;
  (m.targets as Record<string, unknown>).ghost = { file: 'readme.md', sha: '', tokens: 0, blocks: [] };
  writeFileSync(ws.path('_ctx/manifest.json'), JSON.stringify(m));
  const r = buildContext(file);
  assert.ok(!r.removed.includes('ghost'));
  assert.equal(readFileSync(ws.path('_ctx/README.md'), 'utf8'), 'keep me\n');
});

test('tags named after Object.prototype members do not throw raw TypeErrors', (t) => {
  const src = `${fm('requires:\n  b: [constructor]\nbudgets:\n  default: 100000\n', '[constructor, b]')}<!-- @sync: b -->\nhello\n<!-- @end -->\n`;
  const out = compileSrc(t, src, { header: false });
  assert.deepEqual(out.targets.map((x) => x.target), ['constructor', 'b']);
});
