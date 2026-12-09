import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SyncCtxError, compileContext, inspectContext, rewriteDirective } from '../src/core/index.js';
import { workspace } from './helpers.js';

const BOM = '﻿';
const FIXTURE = `${BOM}---\r\ntargets: [a, b]\r\n---\r\n  <!-- @sync: a -->  \r\n  text\r\n  <!-- @end -->\r\n`;
const edit = (over: Partial<Parameters<typeof rewriteDirective>[1]> = {}): Parameters<typeof rewriteDirective>[1] => ({
  line: 4,
  expectRaw: '<!-- @sync: a -->',
  pos: ['a', 'b'],
  neg: [],
  ...over,
});
const codeOf = (fn: () => unknown): string | undefined => {
  try {
    fn();
  } catch (e) {
    return e instanceof SyncCtxError ? e.code : `non-SyncCtxError: ${String(e)}`;
  }
  return undefined;
};

test('rewrites exactly one line, keeping BOM, CRLF, indentation and trailing whitespace', () => {
  const out = rewriteDirective(FIXTURE, edit());
  assert.equal(out, FIXTURE.replace('@sync: a -->', '@sync: a, b -->'));
  assert.ok(out.startsWith(`${BOM}---\r\n`));
  const before = FIXTURE.split('\r\n');
  const after = out.split('\r\n');
  assert.deepEqual(after.flatMap((l, i) => (l === before[i] ? [] : [i + 1])), [4]);
});

test('toggling a tag on then off restores the exact bytes', () => {
  const on = rewriteDirective(FIXTURE, edit());
  assert.notEqual(on, FIXTURE);
  const off = rewriteDirective(on, edit({ expectRaw: '<!-- @sync: a, b -->', pos: ['a'] }));
  assert.equal(off, FIXTURE);
  const neg = rewriteDirective(FIXTURE, edit({ pos: ['a', 'b'], neg: ['b'] }));
  assert.ok(neg.includes('<!-- @sync: a, b, !b -->'));
});

test('keeps non-canonical spacing, lone-CR and LF endings, preamble kind', () => {
  const odd = '---\ntargets: [a, b]\n---\n<!--@preamble:a-->\rbody\n';
  const on = rewriteDirective(odd, edit({ expectRaw: '<!--@preamble:a-->', pos: ['a', 'b'] }));
  assert.equal(on, '---\ntargets: [a, b]\n---\n<!--@preamble:a, b-->\rbody\n');
  assert.equal(rewriteDirective(on, edit({ expectRaw: '<!--@preamble:a, b-->', pos: ['a'] })), odd);
});

test('rejects drift: wrong text, non-directive line, missing line, fenced and frontmatter lines', () => {
  assert.equal(codeOf(() => rewriteDirective(FIXTURE, edit({ expectRaw: '<!-- @sync: b -->' }))), 'STALE_DIRECTIVE');
  assert.equal(codeOf(() => rewriteDirective(FIXTURE, edit({ line: 5, expectRaw: 'text' }))), 'DIRECTIVE_MISMATCH');
  assert.equal(codeOf(() => rewriteDirective(FIXTURE, edit({ line: 99 }))), 'DIRECTIVE_MISMATCH');
  assert.equal(codeOf(() => rewriteDirective(FIXTURE, edit({ line: 0 }))), 'DIRECTIVE_MISMATCH');
  assert.equal(codeOf(() => rewriteDirective(FIXTURE, edit({ line: 2.5 }))), 'DIRECTIVE_MISMATCH');
  const fenced = '---\ntargets: [a, b]\n---\n```md\n<!-- @sync: a -->\n```\n~~~\n<!-- @sync: a -->\n~~~\n';
  for (const line of [5, 8]) assert.equal(codeOf(() => rewriteDirective(fenced, edit({ line }))), 'DIRECTIVE_MISMATCH');
  const inFm = '---\n<!-- @sync: a -->\ntargets: [a]\n---\n';
  assert.equal(codeOf(() => rewriteDirective(inFm, edit({ line: 2 }))), 'DIRECTIVE_MISMATCH');
  assert.equal(rewriteDirective(fenced + '<!-- @sync: a -->\n', edit({ line: 10 })).split('\n')[9], '<!-- @sync: a, b -->');
});

test('rejects empty expressions and tag injection', () => {
  assert.equal(codeOf(() => rewriteDirective(FIXTURE, edit({ pos: [], neg: [] }))), 'EMPTY_EXPR');
  for (const bad of ['', ' ', 'a b', 'a\nb', 'a\r\nb', 'a-->', 'a --> <!-- @end', 'a,b', '!a', 'A', '-a', 'a b']) {
    assert.equal(codeOf(() => rewriteDirective(FIXTURE, edit({ pos: [bad] }))), 'BAD_EXPR', JSON.stringify(bad));
    assert.equal(codeOf(() => rewriteDirective(FIXTURE, edit({ neg: [bad] }))), 'BAD_EXPR', JSON.stringify(bad));
  }
  assert.equal(codeOf(() => rewriteDirective(FIXTURE, edit({ pos: ['a'], neg: ['all'] }))), 'BAD_EXPR');
  assert.equal(rewriteDirective(FIXTURE, edit({ pos: [], neg: ['b'] })).includes('<!-- @sync: !b -->'), true);
});

test('double toggle and no-op edits are byte-identical for non-canonical expressions', () => {
  const doc = (expr: string): string => `---\ntargets: [a, b, c]\n---\n<!-- @sync: ${expr} -->\nx\n<!-- @end -->\n`;
  const e = (expr: string, pos: string[], neg: string[]) => ({ line: 4, expectRaw: `<!-- @sync: ${expr} -->`, pos, neg });

  const ab = doc('a,b');
  const addC = rewriteDirective(ab, e('a,b', ['a', 'b', 'c'], []));
  assert.equal(addC, doc('a,b,c'));
  assert.equal(rewriteDirective(addC, e('a,b,c', ['a', 'b'], [])), ab);

  const neg = doc('!c, a');
  const addB = rewriteDirective(neg, e('!c, a', ['a', 'b'], ['c']));
  assert.equal(addB, doc('!c, a, b'));
  assert.equal(rewriteDirective(addB, e('!c, a, b', ['a'], ['c'])), neg);

  const mixed = doc('!c, a,b');
  assert.equal(rewriteDirective(mixed, e('!c, a,b', ['b', 'a'], ['c'])), mixed);
});

test('non-array pos/neg throws a SyncCtxError', () => {
  assert.equal(codeOf(() => rewriteDirective(FIXTURE, edit({ pos: 'a' as unknown as string[] }))), 'DIRECTIVE_MISMATCH');
  assert.equal(codeOf(() => rewriteDirective(FIXTURE, edit({ neg: undefined as unknown as string[] }))), 'DIRECTIVE_MISMATCH');
});

test('inspect output feeds rewrite directly, and the result compiles', (t) => {
  const ws = workspace(t);
  const file = ws.write('x.ctx.md', FIXTURE);
  const d = inspectContext(file).directives[0]!;
  assert.equal(d.openLine, 4);
  const next = rewriteDirective(FIXTURE, { line: d.openLine, expectRaw: d.raw, pos: [...d.pos, 'b'], neg: d.neg });
  const r = compileContext(file, { sourceText: next, header: false });
  assert.deepEqual(r.targets.map((x) => x.content), ['  text\n', '  text\n']);
});
