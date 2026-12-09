import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SyncCtxError, parseFrontmatter, splitFrontmatter } from '../src/core/index.js';

const parse = (text: string) => parseFrontmatter(splitFrontmatter(text, 'x.ctx.md').fmLines, 'x.ctx.md');

function rejects(text: string, line: number, pattern: RegExp): void {
  assert.throws(
    () => parse(text),
    (e: unknown) => {
      assert.ok(e instanceof SyncCtxError, `expected SyncCtxError, got ${String(e)}`);
      assert.equal(e.line, line, `line for ${e.message}`);
      assert.match(e.message, pattern);
      assert.ok(e.message.startsWith(`x.ctx.md:${line}: `), e.message);
      return true;
    },
  );
}

test('parses flow and block forms with defaults', () => {
  const f = parse(`---
# comment line
targets:
  - planner
  - coder   # trailing comment
groups:
  impl: [coder]
requires:
  coder: [impl]
---
body`);
  assert.deepEqual(f.targets, ['planner', 'coder']);
  assert.deepEqual(f.groups, { impl: ['coder'] });
  assert.deepEqual(f.requires, { coder: ['impl'] });
  assert.equal(f.untagged, 'omit');
  assert.equal(f.compact, true);
  assert.equal(f.header, true);
  assert.deepEqual(f.budgets, { targets: {} });
});

test('parses scalars, quoted strings, same-indent lists and budgets', () => {
  const f = parse(`---
targets:
- "a"
- 'b'
untagged: all
compact: false
header: false
budgets:
  default: 100
  a: { soft: 10, hard: 20 }
  b:
    hard: 5
---
`);
  assert.deepEqual(f.targets, ['a', 'b']);
  assert.equal(f.untagged, 'all');
  assert.equal(f.compact, false);
  assert.equal(f.header, false);
  assert.deepEqual(f.budgets.default, { soft: 100, line: 9 });
  assert.deepEqual(f.budgets.targets.a, { soft: 10, hard: 20, line: 10 });
  assert.deepEqual(f.budgets.targets.b, { hard: 5, line: 11 });
});

test('frontmatter must exist and be closed', () => {
  rejects('# no frontmatter\n', 1, /missing frontmatter/);
  rejects('---\ntargets: [a]\n', 1, /not closed/);
});

test('fails closed on unknown keys with line numbers', () => {
  rejects('---\ntargets: [a]\n\nmodel: opus\n---\n', 4, /unknown frontmatter key "model"/);
});

test('validates targets', () => {
  rejects('---\nuntagged: omit\n---\n', 1, /must declare "targets"/);
  rejects('---\ntargets: []\n---\n', 2, /must not be empty/);
  rejects('---\ntargets: [Coder]\n---\n', 2, /invalid target id "Coder"/);
  rejects('---\ntargets: [a, all]\n---\n', 2, /"all" is reserved/);
  rejects('---\ntargets:\n  - a\n  - a\n---\n', 4, /duplicate target "a"/);
  rejects('---\ntargets: a\n---\n', 2, /"targets" must be a list/);
});

test('validates groups', () => {
  rejects('---\ntargets: [a]\ngroups:\n  g: [z]\n---\n', 4, /unknown target "z"/);
  rejects('---\ntargets: [a]\ngroups:\n  a: [a]\n---\n', 4, /collides with a target/);
  rejects('---\ntargets: [a]\ngroups:\n  all: [a]\n---\n', 4, /reserved/);
  rejects('---\ntargets: [a]\ngroups:\n  g: []\n---\n', 4, /must not be empty/);
});

test('validates requires: unknown tags and cycles', () => {
  rejects('---\ntargets: [a, b]\nrequires:\n  zz: [a]\n---\n', 4, /unknown tag "zz"/);
  rejects('---\ntargets: [a, b]\nrequires:\n  a: [zz]\n---\n', 4, /unknown tag "zz"/);
  rejects('---\ntargets: [a, b, c]\nrequires:\n  a: [b]\n  b: [c]\n  c: [a]\n---\n', 4, /circular requires: a -> b -> c -> a/);
  rejects('---\ntargets: [a]\nrequires:\n  a: [a]\n---\n', 4, /circular requires: a -> a/);
});

test('validates enums, booleans and budgets', () => {
  rejects('---\ntargets: [a]\nuntagged: drop\n---\n', 3, /omit, all or error/);
  rejects('---\ntargets: [a]\ncompact: yes\n---\n', 3, /true or false/);
  rejects('---\ntargets: [a]\nbudgets:\n  z: 10\n---\n', 4, /unknown target "z"/);
  rejects('---\ntargets: [a]\nbudgets:\n  a: 0\n---\n', 4, /positive integer/);
  rejects('---\ntargets: [a]\nbudgets:\n  a: 1.5\n---\n', 4, /positive integer/);
  rejects('---\ntargets: [a]\nbudgets:\n  a: { soft: 9, hard: 5 }\n---\n', 4, /soft \(9\) exceeds hard \(5\)/);
  rejects('---\ntargets: [a]\nbudgets:\n  a:\n    max: 5\n---\n', 5, /unknown key "max"/);
});

test('rejects unsupported YAML syntax', () => {
  rejects('---\ntargets: [a]\n\tcompact: true\n---\n', 3, /tabs/);
  rejects('---\ntargets: &x [a]\n---\n', 2, /unsupported YAML/);
  rejects('---\ntargets: [a]\ntargets: [b]\n---\n', 3, /duplicate key/);
  rejects('---\ntargets: [a, [b]]\n---\n', 2, /nested flow/);
  rejects('---\ntargets: [a\n---\n', 2, /unterminated/);
  rejects('---\ntargets: [a]\n  compact: true\n---\n', 3, /unexpected indentation/);
  rejects('---\ntargets:\n---\n', 2, /missing value/);
  rejects('---\njust text\n---\n', 2, /expected "key: value"/);
});
