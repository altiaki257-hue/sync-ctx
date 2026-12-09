import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { SyncCtxError, MAX_INCLUDE_BYTES, compileContext, sha256 } from '../src/core/index.js';
import { fm, workspace } from './helpers.js';

const GOOD = `${fm('', '[a]')}<!-- @sync: a -->\nmemory text\n<!-- @end -->\n`;
const code = (e: unknown): string | undefined => (e instanceof SyncCtxError ? e.code : undefined);

test('sourceText is compiled instead of the file on disk', (t) => {
  // Disk content is not a valid context file, so reading it would throw NO_FRONTMATTER.
  const ws = workspace(t, { 'x.ctx.md': 'garbage on disk' });
  const r = compileContext(ws.path('x.ctx.md'), { sourceText: GOOD, header: false });
  assert.equal(r.targets[0]!.content, 'memory text\n');
  assert.equal(r.rawSha, sha256(GOOD));
  assert.equal(r.source, 'x.ctx.md');
  assert.deepEqual(r.dependencies, ['x.ctx.md']);
  assert.throws(() => compileContext(ws.path('x.ctx.md')), (e) => code(e) === 'NO_FRONTMATTER');
});

test('sourceText matches the on-disk compile, and includes resolve next to sourcePath', (t) => {
  const src = `${fm('', '[a]')}<!-- @sync: a -->\n@include inc.md\n<!-- @end -->\n`;
  const ws = workspace(t, { 'x.ctx.md': src, 'inc.md': 'included\n' });
  const disk = compileContext(ws.path('x.ctx.md'), { header: false });
  const mem = compileContext(ws.path('x.ctx.md'), { header: false, sourceText: src });
  assert.deepEqual(mem, disk);
  assert.deepEqual(mem.dependencies, ['inc.md', 'x.ctx.md']);
});

test('sourceText enforces the 512 KiB cap in bytes, not characters', (t) => {
  const ws = workspace(t, { 'x.ctx.md': GOOD });
  const head = `${fm('', '[a]')}<!-- @sync: a -->\n`;
  const tail = '\n<!-- @end -->\n';
  const pad = (bytes: number): string => `${head}${'x'.repeat(bytes - Buffer.byteLength(head + tail))}${tail}`;
  const atCap = pad(MAX_INCLUDE_BYTES);
  assert.equal(Buffer.byteLength(atCap), MAX_INCLUDE_BYTES);
  assert.doesNotThrow(() => compileContext(ws.path('x.ctx.md'), { sourceText: atCap }));
  assert.throws(() => compileContext(ws.path('x.ctx.md'), { sourceText: `${atCap}x` }), (e) => code(e) === 'TOO_LARGE');
  // Fewer characters than the cap, more bytes (3 bytes each).
  const multibyte = '€'.repeat(Math.floor(MAX_INCLUDE_BYTES / 3) + 1);
  assert.ok(multibyte.length < MAX_INCLUDE_BYTES);
  assert.throws(() => compileContext(ws.path('x.ctx.md'), { sourceText: head + multibyte + tail }), (e) => code(e) === 'TOO_LARGE');
});

test('sourceText does not bypass root confinement or the existence check', (t) => {
  const ws = workspace(t, { 'in/x.ctx.md': 'x', 'out/y.ctx.md': 'y' });
  assert.throws(
    () => compileContext(ws.path('out/y.ctx.md'), { root: ws.path('in'), sourceText: GOOD }),
    (e) => code(e) === 'SOURCE_OUTSIDE_ROOT',
  );
  assert.throws(
    () => compileContext(ws.path('in/../out/y.ctx.md'), { root: ws.path('in'), sourceText: GOOD }),
    (e) => code(e) === 'SOURCE_OUTSIDE_ROOT',
  );
  assert.throws(() => compileContext(path.join(ws.dir, 'missing.ctx.md'), { sourceText: GOOD }), (e) => code(e) === 'NOT_FOUND');
  assert.throws(() => compileContext(ws.path('in/x.ctx.md'), { root: ws.path('nope'), sourceText: GOOD }), (e) => code(e) === 'NOT_FOUND');
});
