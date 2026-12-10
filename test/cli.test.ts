import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { CLI, fm, workspace } from './helpers.js';

const SRC = `${fm()}<!-- @preamble: all -->\nrules\n<!-- @end -->\n<!-- @sync: a -->\nalpha\n<!-- @end -->\n<!-- @sync: b, c -->\nbravo\n<!-- @end -->\n`;

function cli(cwd: string, ...args: string[]) {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: 'utf8' });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

test('build writes outputs and prints a compact table', (t) => {
  const ws = workspace(t, { 'x.ctx.md': SRC });
  const r = cli(ws.dir, 'build', 'x.ctx.md');
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^built 3 -> _ctx \(written 3, same 0, removed 0\)\n/);
  assert.match(r.out, /\na +\d+ +\d+% +written\n/);
  // Negative: broadcasting this tiny body costs 3 x 6 tokens, less than the 80 the slices and their headers take.
  assert.match(r.out, /\nmaster 6 tok x3 -> 80 tok, saved -62 \(-344\.4%\)/);
  assert.ok(r.out.split('\n').length <= 8, 'stdout stays short');
  assert.match(readFileSync(ws.path('_ctx/a.md'), 'utf8'), /^rules\n\n<!-- sync-ctx a [0-9a-f]{12} x\.ctx\.md -->\n\nalpha\n$/);
});

test('check reports freshness; diff reports block deltas as JSON', (t) => {
  const ws = workspace(t, { 'x.ctx.md': SRC });
  // Negative for the same reason as in the build test: headers outweigh slicing on a source this small.
  assert.match(cli(ws.dir, 'check', 'x.ctx.md').out, /^ok 3 targets, 80 tok, saved -344\.4%; outputs missing\n$/);
  cli(ws.dir, 'build', 'x.ctx.md');
  assert.match(cli(ws.dir, 'check', 'x.ctx.md').out, /outputs fresh/);
  ws.write('x.ctx.md', SRC.replace('alpha', 'alpha v2'));
  assert.match(cli(ws.dir, 'check', 'x.ctx.md').out, /outputs stale/);
  const d = cli(ws.dir, 'diff', 'x.ctx.md', '--json');
  assert.equal(d.code, 0, d.err);
  const json = JSON.parse(d.out);
  const a = json.targets.find((x: { target: string }) => x.target === 'a');
  assert.equal(a.status, 'changed');
  assert.deepEqual(a.modified.map((m: { text: string }) => m.text), ['alpha v2']);
  assert.equal(json.targets.find((x: { target: string }) => x.target === 'b').status, 'unchanged');
  const text = cli(ws.dir, 'diff', 'x.ctx.md');
  assert.match(text.out, /\na +changed +0 +1 +0 +\d+ +\d+\n/);
});

test('stats --json, --no-header, --no-compact, --out and --root', (t) => {
  const ws = workspace(t, { 'ctx/x.ctx.md': SRC.replace('alpha', 'alpha <!-- c -->\n@include ../shared.md'), 'shared.md': 'shared\n' });
  const s = cli(ws.dir, 'stats', 'ctx/x.ctx.md', '--json', '--root', '.');
  assert.equal(s.code, 0, s.err);
  const stats = JSON.parse(s.out);
  assert.equal(stats.stats.targets, 3);
  assert.equal(stats.targets.length, 3);
  assert.equal(stats.targets[0].sharedPrefixTokens > 0, true);
  const b = cli(ws.dir, 'build', 'ctx/x.ctx.md', '--root', '.', '--out', 'out', '--no-header', '--no-compact');
  assert.equal(b.code, 0, b.err);
  assert.equal(readFileSync(ws.path('out/a.md'), 'utf8'), 'rules\n\nalpha <!-- c -->\n\nshared\n');
  assert.equal(existsSync(ws.path('ctx/_ctx')), false);
});

test('errors go to stderr as file:line with exit 1 and write nothing', (t) => {
  const ws = workspace(t, { 'x.ctx.md': `${fm()}<!-- @sync: a -->\nx\n` });
  const r = cli(ws.dir, 'build', 'x.ctx.md');
  assert.equal(r.code, 1);
  assert.equal(r.out, '');
  assert.equal(r.err, 'error: x.ctx.md:4: unclosed @sync block; add <!-- @end -->\n');
  assert.equal(existsSync(ws.path('_ctx')), false);
});

test('--strict turns warnings into failures', (t) => {
  const ws = workspace(t, { 'x.ctx.md': `${fm()}<!-- @sync: a -->\nx\n<!-- @end -->\n` });
  assert.match(cli(ws.dir, 'check', 'x.ctx.md').out, /warn: b: receives no content/);
  const r = cli(ws.dir, 'check', 'x.ctx.md', '--strict');
  assert.equal(r.code, 1);
  assert.match(r.err, /b: receives no content/);
});

test('usage errors exit 2; --help exits 0', (t) => {
  const ws = workspace(t);
  assert.equal(cli(ws.dir).code, 2);
  assert.equal(cli(ws.dir, 'frob', 'x.ctx.md').code, 2);
  assert.equal(cli(ws.dir, 'build', 'x.ctx.md', '--bogus').code, 2);
  assert.equal(cli(ws.dir, 'build', 'x.ctx.md', '--out').code, 2);
  const h = cli(ws.dir, '--help');
  assert.equal(h.code, 0);
  assert.match(h.out, /^usage: sync-ctx/);
  const missing = cli(ws.dir, 'check', 'nope.ctx.md');
  assert.equal(missing.code, 1);
  assert.match(missing.err, /^error: source not found/);
});

test('stats/build summary flags the cache prefix as below the minimum or eligible', (t) => {
  const small = workspace(t, { 'x.ctx.md': SRC });
  assert.match(cli(small.dir, 'stats', 'x.ctx.md').out, /cache prefix \d+ tok \(below 1024 min\) \|/);
  const big = workspace(t, { 'x.ctx.md': SRC.replace('rules', 'rule '.repeat(1500)) });
  const r = cli(big.dir, 'stats', 'x.ctx.md');
  assert.match(r.out, /cache prefix \d+ tok \(eligible\) \|/);
  assert.doesNotMatch(r.out, /below/);
});
