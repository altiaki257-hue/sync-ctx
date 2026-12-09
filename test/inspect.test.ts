import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { SyncCtxError, compileContext, inspectContext, sha256 } from '../src/core/index.js';
import { workspace } from './helpers.js';

const SRC = [
  '---',
  'targets: [a, b, c]',
  'groups:',
  '  ab: [a, b]',
  'requires:',
  '  c: [a]',
  '---',
  '<!-- @preamble: all -->', // 8
  'pre',
  '<!-- @end -->',
  '<!-- @sync: ab -->', // 11
  'outer',
  '<!-- @sync: ab, !a -->', // 13
  'inner-b',
  '<!-- @end -->',
  '<!-- @end -->',
  '<!-- @sync: c -->', // 17
  'c-text',
  '<!-- @end -->',
  '<!-- @sync: a -->', // 20: reaches c only through requires c -> a
  'req-a',
  '<!-- @end -->',
  '<!-- @sync: b -->', // 23: empty block, yields no chunk
  '<!-- @end -->',
  '```',
  '<!-- @sync: a -->',
  '```',
  '~~~',
  '<!-- @preamble: a -->',
  '~~~',
  'loose',
  '@include docs/one.md',
  '',
].join('\n');

const FILES = { 'docs/one.md': 'one\n@include sub/two.md\n', 'docs/sub/two.md': 'two\n@include ../three.md\n', 'docs/three.md': 'three\n' };

test('inspectContext lists every directive with depth, parent and resolved targets', (t) => {
  const ws = workspace(t, FILES);
  const file = ws.write('x.ctx.md', SRC);
  const r = inspectContext(file);
  assert.deepEqual(
    r.directives.map((d) => [d.id, d.kind, d.openLine, d.endLine, d.depth, d.parentId, d.targets]),
    [
      ['d:8', 'preamble', 8, 10, 0, null, ['a', 'b', 'c']],
      ['d:11', 'sync', 11, 16, 0, null, ['a', 'b']],
      ['d:13', 'sync', 13, 15, 1, 'd:11', ['b']],
      ['d:17', 'sync', 17, 19, 0, null, ['c']],
      ['d:20', 'sync', 20, 22, 0, null, ['a', 'c']],
      ['d:23', 'sync', 23, 24, 0, null, ['b']],
    ],
  );
  const inner = r.directives[2]!;
  assert.equal(inner.raw, '<!-- @sync: ab, !a -->');
  assert.deepEqual([inner.pos, inner.neg], [['ab'], ['a']]);
  assert.equal(r.untaggedLines, 8);
  assert.equal(r.source, 'x.ctx.md');
  assert.deepEqual(r.frontmatter.targets, ['a', 'b', 'c']);

  // The inventory must agree with what compileContext actually routes.
  const c = compileContext(file, { header: false });
  const has = (target: string, text: string): boolean => c.targets.find((x) => x.target === target)!.content.includes(text);
  assert.ok(has('c', 'req-a') && has('a', 'req-a') && !has('b', 'req-a'));
  assert.ok(has('b', 'inner-b') && !has('a', 'inner-b'));
});

test('directives inside code fences are never listed', (t) => {
  const ws = workspace(t, FILES);
  const file = ws.write('x.ctx.md', SRC);
  const lines = inspectContext(file).directives.map((d) => d.openLine);
  assert.ok(!lines.some((n) => n >= 25), `fenced lines leaked: ${lines}`);
});

test('dependencies are the source plus every transitive include, sorted and deduplicated', (t) => {
  const ws = workspace(t, FILES);
  const file = ws.write('x.ctx.md', `${SRC}@include docs/three.md\n`);
  const expected = ['docs/one.md', 'docs/sub/two.md', 'docs/three.md', 'x.ctx.md'];
  assert.deepEqual(inspectContext(file).dependencies, expected);
  assert.deepEqual(compileContext(file).dependencies, expected);
});

test('rawSha covers raw bytes; sourceSha the BOM-stripped LF text', (t) => {
  const ws = workspace(t, FILES);
  const bytes = `﻿${SRC.replace(/\n/g, '\r\n')}`;
  const crlf = inspectContext(ws.write('crlf.ctx.md', bytes));
  const lf = inspectContext(ws.write('lf.ctx.md', SRC));
  assert.equal(crlf.rawSha, createHash('sha256').update(Buffer.from(bytes, 'utf8')).digest('hex'));
  assert.equal(lf.rawSha, sha256(SRC));
  assert.notEqual(crlf.rawSha, crlf.sourceSha);
  assert.equal(crlf.sourceSha, lf.sourceSha);
  assert.deepEqual(crlf.directives.map((d) => d.openLine), lf.directives.map((d) => d.openLine));
  assert.equal(compileContext(ws.path('crlf.ctx.md')).rawSha, crlf.rawSha);
});

test('inspectContext propagates validation errors and honours sourceText', (t) => {
  const ws = workspace(t);
  const file = ws.write('x.ctx.md', 'not a context file');
  assert.throws(() => inspectContext(file), (e: unknown) => e instanceof SyncCtxError && e.code === 'NO_FRONTMATTER');
  const r = inspectContext(file, { sourceText: '---\ntargets: [a]\n---\n<!-- @sync: a -->\nx\n<!-- @end -->\n' });
  assert.deepEqual(r.directives.map((d) => d.targets), [['a']]);
});
