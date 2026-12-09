import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compileContext, createManifest, diffManifest } from '../src/core/index.js';
import { fm, workspace } from './helpers.js';

const LONG = 'Shared operating rules that every agent must follow when changing this repository safely.';
const src = (extra: string, bravo = 'bravo details') =>
  `${fm()}## Rules\n<!-- @sync: all -->\n${LONG}\n<!-- @end -->\n## A\n<!-- @sync: a -->\nalpha details\n<!-- @end -->\n## B\n<!-- @sync: b -->\n${bravo}\n<!-- @end -->\n${extra}`;

function pair(t: Parameters<typeof workspace>[0], before: string, after: string) {
  const ws = workspace(t);
  const file = ws.write('x.ctx.md', before);
  const prev = createManifest(compileContext(file));
  ws.write('x.ctx.md', after);
  return diffManifest(prev, compileContext(file));
}

test('unchanged targets cost zero delta tokens', (t) => {
  const d = pair(t, src(''), src(''));
  assert.ok(d.targets.every((x) => x.status === 'unchanged' && x.deltaTokens === 0));
  assert.equal(d.deltaTokens, 0);
});

test('a modified block yields a block-level delta cheaper than a full resend', (t) => {
  const d = pair(t, src(''), src('', 'bravo details v2'));
  const a = d.targets.find((x) => x.target === 'a')!;
  const b = d.targets.find((x) => x.target === 'b')!;
  assert.equal(a.status, 'unchanged');
  assert.equal(b.status, 'changed');
  assert.deepEqual(b.modified.map((m) => [m.key, m.text]), [['body:B#0', 'bravo details v2']]);
  assert.deepEqual([b.added, b.removed], [[], []]);
  assert.ok(b.deltaTokens < b.fullTokens, `${b.deltaTokens} < ${b.fullTokens}`);
  assert.equal(b.resend, false);
  assert.equal(d.savedTokens, d.fullTokens - d.deltaTokens);
});

test('added and removed blocks are reported by key', (t) => {
  const added = pair(t, src(''), src('## C\n<!-- @sync: c, a -->\nnew section\n<!-- @end -->\n'));
  const a = added.targets.find((x) => x.target === 'a')!;
  assert.deepEqual(a.added.map((x) => x.key), ['body:C#0']);
  const removed = pair(t, src('## C\n<!-- @sync: a -->\nold\n<!-- @end -->\n'), src(''));
  assert.deepEqual(removed.targets.find((x) => x.target === 'a')!.removed, ['body:C#0']);
});

test('new and dropped targets', (t) => {
  const before = src('');
  const after = before.replace('targets: [a, b, c]', 'targets: [a, b, d]');
  const d = pair(t, before, after);
  assert.equal(d.targets.find((x) => x.target === 'd')!.status, 'added');
  assert.equal(d.targets.find((x) => x.target === 'c')!.status, 'removed');
});

test('a no-prior-manifest diff sends everything', (t) => {
  const ws = workspace(t);
  const r = compileContext(ws.write('x.ctx.md', src('')));
  const d = diffManifest(null, r);
  assert.ok(d.targets.every((x) => x.status === 'added' && x.deltaTokens === x.fullTokens));
  assert.equal(d.deltaTokens, d.fullTokens);
});

test('a new target named like an Object.prototype member is reported as added', (t) => {
  const before = src('');
  const after = before.replace('targets: [a, b, c]', 'targets: [a, b, c, constructor]').replace('<!-- @sync: a -->', '<!-- @sync: a, constructor -->');
  const d = pair(t, before, after);
  const added = d.targets.find((x) => x.target === 'constructor')!;
  assert.equal(added.status, 'added');
  assert.equal(added.deltaTokens, added.fullTokens);
});
