import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  CACHE_MIN_TOKENS,
  CACHE_MODEL_PRESETS,
  SyncCtxError,
  analyzeCachePrefix,
  auditContext,
  buildContext,
  compileContext,
  createManifest,
  diffManifest,
  inspectContext,
  readManifest,
  resolveCacheMinTokens,
  sha256,
  type AuditResult,
  type CompileOptions,
} from '../src/core/index.js';
import { CLI, FIXTURES, compileSrc, fm, workspace } from './helpers.js';

const len = (s: string): number => s.length;

function cli(cwd: string, ...args: string[]) {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: 'utf8' });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

const isErr = (code: string, line?: number) => (e: unknown): boolean =>
  e instanceof SyncCtxError && e.code === code && (line === undefined || e.line === line);

test('O10a: model presets resolve to the owner-verified minimum prefixes', () => {
  for (const m of ['opus-5.5', 'sonnet-5.5', 'haiku-5.5', 'opus-5', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-opus-5']) {
    assert.equal(resolveCacheMinTokens(m), 512, m);
  }
  for (const m of ['opus-4.8', 'sonnet-4.6', 'sonnet-5', 'default']) assert.equal(resolveCacheMinTokens(m), 1024, m);
  assert.equal(resolveCacheMinTokens('opus-4.7'), 2048);
  assert.equal(resolveCacheMinTokens('opus-4.6'), 4096);
  assert.equal(resolveCacheMinTokens('haiku-4.5'), 4096);
  assert.equal(Object.keys(CACHE_MODEL_PRESETS).length, 15);
  assert.equal(resolveCacheMinTokens(), CACHE_MIN_TOKENS);
  assert.equal(CACHE_MIN_TOKENS, 1024);
  assert.throws(() => resolveCacheMinTokens('gpt-4'), isErr('CACHE_MODEL'));
});

const CACHE_SRC = (extra: string): string => `${fm(extra)}<!-- @preamble: all -->\nshared rules\n<!-- @end -->\n<!-- @sync: all -->\nbody\n<!-- @end -->\n`;

test('O10a: frontmatter cache and CompileOptions.cache follow the documented precedence', (t) => {
  const min = (extra: string, opts: CompileOptions = {}): number => compileSrc(t, CACHE_SRC(extra), opts).stats.cacheMinTokens;
  assert.equal(min(''), 1024);
  assert.equal(min('cache: { model: opus-4.7 }\n'), 2048);
  assert.equal(min('cache:\n  model: haiku-4.5\n  minTokens: 10\n'), 10, 'frontmatter minTokens beats frontmatter model');
  assert.equal(min('cache: { minTokens: 10 }\n', { cache: { model: 'opus-5.5' } }), 512, 'options model beats frontmatter minTokens');
  assert.equal(min('cache: { minTokens: 10 }\n', { cache: { model: 'opus-5.5', minTokens: 7 } }), 7);
  assert.equal(min('cache: { minTokens: 10 }\n', { cacheMinTokens: 3, cache: { minTokens: 7 } }), 3, 'cacheMinTokens wins');
  assert.equal(compileSrc(t, CACHE_SRC('')).stats.basePrefixTokens, 0);
});

test('O10a: basePrefixTokens counts toward eligibility but never makes an unshared prefix eligible', (t) => {
  const base = compileSrc(t, CACHE_SRC(''), { tokenizer: len, cacheMinTokens: 100 });
  assert.equal(base.targets[0]!.sharedPrefixTokens, 'shared rules'.length);
  assert.equal(base.stats.cacheEligible, false);
  const lifted = compileSrc(t, CACHE_SRC('cache: { basePrefixTokens: 88 }\n'), { tokenizer: len, cacheMinTokens: 100 });
  assert.equal(lifted.stats.basePrefixTokens, 88);
  assert.equal(lifted.stats.cacheEligible, true, '12 + 88 >= 100');
  assert.equal(compileSrc(t, CACHE_SRC('cache: { basePrefixTokens: 87 }\n'), { tokenizer: len, cacheMinTokens: 100 }).stats.cacheEligible, false);
  const viaOpts = compileSrc(t, CACHE_SRC('cache: { basePrefixTokens: 1 }\n'), { tokenizer: len, cacheMinTokens: 100, cache: { basePrefixTokens: 88 } });
  assert.equal(viaOpts.stats.basePrefixTokens, 88, 'options basePrefixTokens wins');
  const unshared = compileSrc(t, `${fm('cache: { basePrefixTokens: 5000 }\n', '[a, b]')}<!-- @preamble: a -->\nx\n<!-- @end -->\n`, { tokenizer: len });
  assert.ok(unshared.targets.every((x) => !x.cacheEligible));
});

test('O10a: invalid cache frontmatter fails with FRONTMATTER and the line number', (t) => {
  const bad = (extra: string, line: number, msg: RegExp): void => {
    assert.throws(() => compileSrc(t, CACHE_SRC(extra)), (e: unknown) => isErr('FRONTMATTER', line)(e) && msg.test((e as Error).message));
  };
  bad('cache: { model: gpt-4 }\n', 3, /unknown model "gpt-4" \(valid: opus-5\.5, .*haiku-4\.5\)/);
  bad('cache:\n  model: opus-5.5\n  ttl: 5m\n', 5, /unknown key "ttl"/);
  bad('cache:\n  minTokens: -1\n', 4, /non-negative integer/);
  bad('cache:\n  basePrefixTokens: 1.5\n', 4, /non-negative integer/);
  bad('cache: 1024\n', 3, /must be a map/);
  assert.throws(() => compileSrc(t, CACHE_SRC(''), { cache: { minTokens: -2 } }), isErr('CACHE_OPTION'));
  assert.throws(() => compileSrc(t, CACHE_SRC(''), { cache: { model: 'nope' } }), isErr('CACHE_MODEL'));
});

const MB_SHARED = 'Règles — ne jamais pousser 🚀 ünïcödé';
const MB_SRC = `${fm()}<!-- @preamble: all -->\n${MB_SHARED}\n<!-- @end -->\n<!-- @preamble: a -->\nonly a — 🔒\n<!-- @end -->\n<!-- @sync: all -->\nbody\n<!-- @end -->\n`;

test('O10b: prefixBytes is the exact UTF-8 byte length of the shared preamble, multi-byte included', (t) => {
  const r = compileSrc(t, MB_SRC);
  const n = Buffer.byteLength(MB_SHARED, 'utf8');
  assert.ok(n > MB_SHARED.length, 'fixture really is multi-byte');
  for (const x of r.targets) assert.equal(x.prefixBytes, n, x.target);
  const [a, b] = [Buffer.from(r.targets[0]!.content, 'utf8'), Buffer.from(r.targets[1]!.content, 'utf8')];
  assert.ok(a.subarray(0, n).equals(b.subarray(0, n)));
  assert.equal(a.subarray(0, n).toString('utf8'), MB_SHARED);
  assert.notEqual(a[n + 2], b[n + 2], 'the shared prefix ends right after the separator');
  assert.equal(r.targets[0]!.preambleSha, sha256(`${MB_SHARED}\n\nonly a — 🔒`));
  assert.equal(r.targets[1]!.preambleSha, sha256(MB_SHARED));

  const none = compileSrc(t, `${fm('', '[a, b]')}<!-- @preamble: a -->\nx\n<!-- @end -->\n<!-- @preamble: b -->\ny\n<!-- @end -->\n`);
  assert.deepEqual(none.targets.map((x) => x.prefixBytes), [0, 0]);
  const empty = compileSrc(t, `${fm('', '[a, b]')}<!-- @sync: all -->\nbody\n<!-- @end -->\n`);
  assert.equal(empty.targets[0]!.preambleSha, sha256(''));
});

test('O10b: manifest carries prefixBytes/preambleSha; lineRanges only when :Lx-Ly is used', (t) => {
  const r = compileSrc(t, MB_SRC);
  const m = createManifest(r);
  assert.equal(m.targets.a!.prefixBytes, r.targets[0]!.prefixBytes);
  assert.equal(m.targets.a!.preambleSha, r.targets[0]!.preambleSha);
  assert.equal('lineRanges' in m, false);
  assert.equal('lineRanges' in r, false);
  const ranged = compileSrc(t, `${fm()}<!-- @sync: all -->\n@include c.txt:L2-L3\n<!-- @end -->\n`, {}, { 'c.txt': 'l1\nl2\nl3\nl4\n' });
  assert.deepEqual(ranged.lineRanges, [{ file: 'c.txt', startLine: 2, endLine: 3, hash: sha256('l2\nl3'), sourceLine: 5 }]);
  assert.deepEqual(createManifest(ranged).lineRanges, ranged.lineRanges);
});

test('O10d: diff flags preambleChanged only when the preamble text changes', (t) => {
  const ws = workspace(t);
  const file = ws.write('x.ctx.md', MB_SRC);
  buildContext(file);
  const outDir = ws.path('_ctx');
  ws.write('x.ctx.md', MB_SRC.replace('body', 'body v2'));
  const bodyOnly = diffManifest(readManifest(outDir), compileContext(file));
  assert.ok(bodyOnly.targets.every((x) => x.status === 'changed' && x.preambleChanged === undefined));
  ws.write('x.ctx.md', MB_SRC.replace('only a', 'only A'));
  const d = diffManifest(readManifest(outDir), compileContext(file));
  assert.deepEqual(d.targets.map((x) => [x.target, x.preambleChanged ?? false]), [['a', true], ['b', false], ['c', false]]);
});

test('O10d: manifests without preambleSha (pre-v0.3c) still load and never report preambleChanged', (t) => {
  const ws = workspace(t);
  const file = ws.write('x.ctx.md', MB_SRC);
  buildContext(file);
  const mf = ws.path('_ctx/manifest.json');
  const old = JSON.parse(readFileSync(mf, 'utf8'));
  for (const v of Object.values(old.targets) as Record<string, unknown>[]) {
    delete v.preambleSha;
    delete v.prefixBytes;
  }
  writeFileSync(mf, JSON.stringify(old));
  ws.write('x.ctx.md', MB_SRC.replace('only a', 'only A'));
  const prev = readManifest(ws.path('_ctx'));
  assert.ok(prev);
  const d = diffManifest(prev, compileContext(file));
  assert.equal(d.targets[0]!.status, 'changed');
  assert.ok(d.targets.every((x) => x.preambleChanged === undefined));
});

test('O10d: CLI diff prints the cache-invalidation marker only for preamble edits', (t) => {
  const ws = workspace(t, { 'x.ctx.md': MB_SRC });
  assert.equal(cli(ws.dir, 'build', 'x.ctx.md').code, 0);
  ws.write('x.ctx.md', MB_SRC.replace('body', 'body v2'));
  assert.doesNotMatch(cli(ws.dir, 'diff', 'x.ctx.md').out, /preamble changed/);
  ws.write('x.ctx.md', MB_SRC.replace(MB_SHARED, 'new shared rules'));
  const r = cli(ws.dir, 'diff', 'x.ctx.md');
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /\n\[preamble changed — shared cache prefix invalidated\]\n$/);
  assert.ok(JSON.parse(cli(ws.dir, 'diff', 'x.ctx.md', '--json').out).targets.every((x: { preambleChanged?: boolean }) => x.preambleChanged === true));
});

test('O10c: analyzeCachePrefix builds the all -> subset -> remainder prefix tree', () => {
  const lines = [1, 2, 3];
  const c = analyzeCachePrefix({
    targets: [
      { target: 'a', pieces: ['PP', 'QQQ', 'R'], lines },
      { target: 'b', pieces: ['PP', 'QQQ', 'SS'], lines },
      { target: 'c', pieces: ['PP', 'T'], lines },
    ],
    preambleBlocks: [],
    tokenizer: len,
    cacheMinTokens: 7,
  });
  assert.deepEqual(
    c.tiers.map((x) => [x.label, x.kind, x.depth, x.tokens, x.prefixTokens, x.eligible]),
    [
      // 'PP\n\nQQQ' is 7 chars, so a+b reaches the 7-token minimum; 'PP' alone (2) does not.
      ['all', 'shared', 0, 2, 2, false],
      ['a+b', 'shared', 1, 5, 7, true],
      ['a', 'remainder', 2, 3, 10, false],
      ['b', 'remainder', 2, 4, 11, false],
      ['c', 'remainder', 1, 3, 5, false],
    ],
  );
  assert.equal(c.tiers[1]!.prefixBytes, Buffer.byteLength('PP\n\nQQQ'));
});

const MISORDERED = `${fm()}<!-- @preamble: a -->\nalpha only rules here\n<!-- @end -->\n<!-- @preamble: a, b -->\nshared by a and b rules\n<!-- @end -->\n<!-- @sync: all -->\nbody\n<!-- @end -->\n`;

test('O10c: a narrower @preamble before a broader one yields a move suggestion with source lines', (t) => {
  const ws = workspace(t);
  const file = ws.write('x.ctx.md', MISORDERED);
  const before = compileContext(file).targets.map((x) => x.content);
  const a = auditContext(file);
  assert.equal(a.cache.moves.length, 1);
  const mv = a.cache.moves[0]!;
  assert.deepEqual([mv.block.openLine, mv.block.endLine, mv.before.openLine, mv.blocked], [7, 9, 4, ['b']]);
  assert.equal(mv.suggestion, 'move lines 7-9 above line 4');
  assert.match(mv.message, /follows the narrower @preamble at line 4/);
  assert.deepEqual(a.cache.tiers.filter((x) => x.kind === 'shared').map((x) => [x.label, x.prefixTokens]), [['all', 0]], 'a and b share nothing');
  assert.deepEqual(compileContext(file).targets.map((x) => x.content), before, 'analysis never reorders prose');
  assert.equal(readFileSync(file, 'utf8'), MISORDERED);
});

const LONG = 'Every agent must follow the shared protocol for reviews, commits and hand-offs in this repo. '.repeat(3).trim();
const ADVISE = `${fm()}<!-- @preamble: all -->\nshort shared rule\n<!-- @end -->\n<!-- @preamble: a -->\na specific\n<!-- @end -->\n<!-- @preamble: all -->\n${LONG}\n<!-- @end -->\n<!-- @sync: all -->\nbody\n<!-- @end -->\n`;

test('O10e: threshold advisor proposes hoisting a later shared block that lifts a tier over the minimum', (t) => {
  const ws = workspace(t);
  const file = ws.write('x.ctx.md', ADVISE);
  const a = auditContext(file, { tokenizer: len, cacheMinTokens: 100 });
  const all = a.cache.tiers.find((x) => x.label === 'all')!;
  assert.equal(all.prefixTokens, 'short shared rule'.length);
  assert.equal(a.cache.tiers.find((x) => x.label === 'b+c')!.eligible, true);
  assert.equal(a.cache.advisors.length, 1);
  const adv = a.cache.advisors[0]!;
  assert.deepEqual([adv.label, adv.deficit, adv.hoistSuffices, adv.hoist.map((h) => h.openLine)], ['all', 83, true, [10]]);
  assert.equal(adv.hoistedPrefixTokens, 17 + LONG.length);
  assert.match(adv.message, /hoisting @preamble lines 10-12 above line 7 would lift it to ~\d+ tok \(eligible\)/);
  assert.deepEqual(a.cache.moves.map((m) => m.suggestion), ['move lines 10-12 above line 7']);
});

test('O10e: without a hoist candidate the advisor points at basePrefixTokens, which clears it', (t) => {
  const ws = workspace(t);
  const file = ws.write('x.ctx.md', CACHE_SRC(''));
  const a = auditContext(file, { tokenizer: len, cacheMinTokens: 100 });
  assert.equal(a.cache.advisors.length, 1);
  assert.equal(a.cache.advisors[0]!.deficit, 88);
  assert.match(a.cache.advisors[0]!.message, /if >=88 tok of stable system prompt\/tools precede this file, set cache\.basePrefixTokens/);
  const lifted = auditContext(file, { tokenizer: len, cacheMinTokens: 100, cache: { basePrefixTokens: 88 } });
  assert.deepEqual(lifted.cache.advisors, []);
  assert.equal(lifted.cache.tiers[0]!.eligible, true);
});

test('O11: inspectContext reports per-directive tokens owned directly by each block', (t) => {
  const ws = workspace(t);
  const file = ws.write('x.ctx.md', `${fm()}<!-- @sync: a, b -->\n## Head\nouter text\n<!-- @sync: a -->\ninner\n<!-- @end -->\n<!-- @end -->\n<!-- @sync: c -->\n<!-- @end -->\n`);
  const r = inspectContext(file, { tokenizer: len });
  // '## Head' (7) + 'outer text' (10) belong to the outer block; 'inner' (5) only to the nested one.
  assert.deepEqual(r.directives.map((d) => [d.id, d.tokens]), [['d:4', 17], ['d:7', 5], ['d:11', 0]]);
  assert.ok(inspectContext(file).directives[0]!.tokens > 0, 'default tokenizer');
});

const BIG = Array.from({ length: 300 }, (_, i) => `Paragraph ${i}: the gateway, worker and store exchange signed job envelopes.`).join('\n\n');
const DUP = 'This identical paragraph about deployment safety is long enough to count as a duplicate block here.';
const AUDIT_SRC = [
  '---',
  'targets: [a, b, c]',
  'groups:',
  '  ab: [a, b]',
  '  unused: [b, c]',
  'cache: { model: opus-5.5 }',
  '---',
  '# Title',
  '<!-- @sync: all -->',
  '@include big.md',
  '<!-- @end -->',
  '<!-- @sync: a -->',
  DUP,
  '<!-- @end -->',
  '<!-- @sync: b -->',
  DUP,
  '<!-- @end -->',
  '<!-- @sync: a, !c -->',
  'noop exclusion text',
  '<!-- @end -->',
  '<!-- @sync: a -->',
  '<!-- @sync: c -->',
  'dead text',
  '<!-- @end -->',
  '<!-- @end -->',
  '## Empty section',
  'untagged note omitted',
  '## Ranged',
  '<!-- @sync: ab -->',
  '@include code.txt:L2-L3',
  '<!-- @end -->',
  '',
].join('\n');
const AUDIT_FILES = { 'x.ctx.md': AUDIT_SRC, 'big.md': `${BIG}\n`, 'code.txt': 'l1\nl2\nl3\nl4\n' };

const codes = (a: AuditResult): [string, number | undefined][] => a.findings.map((f) => [f.code, f.line]);

test('O11: auditContext reports all seven finding codes with lines and suggestions', (t) => {
  const ws = workspace(t, AUDIT_FILES);
  const file = ws.path('x.ctx.md');
  const first = auditContext(file);
  assert.equal(first.findings.some((f) => f.code === 'LINE_RANGE_DRIFT'), false, 'no previous manifest, no drift');
  buildContext(file);
  ws.write('code.txt', 'l1\nCHANGED\nl3\nl4\n');
  const a = auditContext(file);
  assert.deepEqual(codes(a), [
    ['UNUSED_GROUP', undefined],
    ['WHOLE_FILE_HOTSPOT', 10],
    ['DUPLICATE_CROSS_TARGET', 13],
    ['NOOP_EXCLUSION', 18],
    ['DEAD_BLOCK', 22],
    ['EMPTY_HEADING', 26],
    ['LINE_RANGE_DRIFT', 30],
  ]);
  const by = (c: string) => a.findings.find((f) => f.code === c)!;
  assert.match(by('UNUSED_GROUP').message, /group "unused"/);
  assert.match(by('WHOLE_FILE_HOTSPOT').suggestion!, /big\.md#<heading> or @include big\.md:outline/);
  assert.match(by('DUPLICATE_CROSS_TARGET').suggestion!, /<!-- @sync: ab -->/);
  assert.match(by('NOOP_EXCLUSION').message, /"!c" in <!-- @sync: a, !c --> excludes no target/);
  assert.match(by('EMPTY_HEADING').message, /"Empty section"/);
  assert.match(by('LINE_RANGE_DRIFT').suggestion!, /#<heading> or #<symbol>/);
  assert.equal(by('WHOLE_FILE_HOTSPOT').severity, 'warn');

  assert.deepEqual(
    a.includes.map((i) => [i.line, i.file, i.isWholeFile, i.directive]),
    [
      [10, 'big.md', true, '@include big.md'],
      [30, 'code.txt', false, '@include code.txt:L2-L3'],
    ],
  );
  assert.ok(a.includes[0]!.tokens > 800);
  assert.deepEqual(a.blocks.find((b) => b.openLine === 22)!.targets, []);
  assert.equal(a.cache.cacheMinTokens, 512);
});

test('O11: audit is zero-mutation: no files written, compiled output byte-identical', (t) => {
  const ws = workspace(t, AUDIT_FILES);
  const file = ws.path('x.ctx.md');
  const snapshot = () => Object.fromEntries(readdirSync(ws.dir).map((f) => [f, statSync(path.join(ws.dir, f)).mtimeMs]));
  const before = compileContext(file).targets.map((x) => x.content);
  const files = snapshot();
  auditContext(file);
  assert.deepEqual(snapshot(), files, 'audit without a build creates no _ctx/');
  buildContext(file);
  const built = Object.fromEntries(readdirSync(ws.path('_ctx')).map((f) => [f, readFileSync(ws.path(`_ctx/${f}`), 'utf8')]));
  auditContext(file);
  assert.equal(cli(ws.dir, 'audit', 'x.ctx.md').code, 0);
  assert.equal(cli(ws.dir, 'stats', 'x.ctx.md', '--blocks', '--cache').code, 0);
  assert.deepEqual(Object.fromEntries(readdirSync(ws.path('_ctx')).map((f) => [f, readFileSync(ws.path(`_ctx/${f}`), 'utf8')])), built);
  assert.deepEqual(compileContext(file).targets.map((x) => x.content), before);
});

test('O10/O11: demo outputs stay byte-identical to the v0.3b compiler', () => {
  const demo = path.join(FIXTURES, 'demo/team.ctx.md');
  // SHA-256 of each target's content, recorded from the v0.3b build (c07dee7) before any v0.3c change.
  const expected = {
    planner: 'd5ff1862d6617eabaeb123676a09be65640d4f5db20d77d5b9d2ad2fdfc16416',
    coder: 'a0025eece141e35bbb37285b2881ea9508a8953b394fec7159c5ccca8a903c46',
    reviewer: '4271e12d0920ae86fc34207b0660fa9d403a824055d126d8b33775cedb34e709',
    tester: 'b455ca06edf058732b7674350b231e2130bae91a3579b1ea8a0d39288253a3bc',
  };
  const shas = () => Object.fromEntries(compileContext(demo).targets.map((x) => [x.target, sha256(x.content)]));
  assert.deepEqual(shas(), expected);
  auditContext(demo, { outDir: path.join(FIXTURES, 'demo/_ctx-does-not-exist') });
  assert.deepEqual(shas(), expected);
  const nc = Object.fromEntries(compileContext(demo, { compact: false }).targets.map((x) => [x.target, sha256(x.content)]));
  assert.equal(nc.coder, '07b188c42abe95acf653456cecb2bdcea489b0ff11dba81468ad39a5af18b7b1');
});

test('O11 CLI: audit prints a report (exit 0), --json parses, compile errors exit 1', (t) => {
  const ws = workspace(t, AUDIT_FILES);
  const r = cli(ws.dir, 'audit', 'x.ctx.md');
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^audit x\.ctx\.md: 6 finding\(s\) \(3 warn, 3 info\)\n/);
  for (const c of ['WHOLE_FILE_HOTSPOT', 'DUPLICATE_CROSS_TARGET', 'UNUSED_GROUP', 'NOOP_EXCLUSION', 'DEAD_BLOCK', 'EMPTY_HEADING']) {
    assert.match(r.out, new RegExp(`(warn|info) ${c}: `));
  }
  assert.match(r.out, /\nblocks:\n/);
  assert.match(r.out, /\ncache prefix tree \(min 512\):\n/);
  const j = JSON.parse(cli(ws.dir, 'audit', 'x.ctx.md', '--json').out) as AuditResult;
  assert.equal(j.findings.length, 6);
  assert.ok(Array.isArray(j.blocks) && Array.isArray(j.includes) && Array.isArray(j.cache.tiers));
  ws.write('bad.ctx.md', 'no frontmatter\n');
  const bad = cli(ws.dir, 'audit', 'bad.ctx.md');
  assert.equal(bad.code, 1);
  assert.match(bad.err, /missing frontmatter/);
});

test('O11 CLI: audit --out reads the drift baseline from that directory', (t) => {
  const ws = workspace(t, AUDIT_FILES);
  assert.equal(cli(ws.dir, 'build', 'x.ctx.md', '--out', 'gen').code, 0);
  ws.write('code.txt', 'l1\nCHANGED\nl3\nl4\n');
  assert.doesNotMatch(cli(ws.dir, 'audit', 'x.ctx.md').out, /LINE_RANGE_DRIFT/);
  assert.match(cli(ws.dir, 'audit', 'x.ctx.md', '--out', 'gen').out, /warn LINE_RANGE_DRIFT: line 30: code\.txt:L2-L3 changed/);
});

test('O11 CLI: stats --blocks and --cache add tables; summary uses the active threshold', (t) => {
  const ws = workspace(t, { ...AUDIT_FILES, 'y.ctx.md': `${fm('cache: { model: opus-5.5 }\n')}<!-- @preamble: all -->\nshared rules\n<!-- @end -->\n` });
  const plain = cli(ws.dir, 'stats', 'y.ctx.md');
  assert.match(plain.out, /cache prefix \d+ tok \(below 512 min\) \|/);
  assert.doesNotMatch(plain.out, /blocks:|cache prefix tree/);
  const b = cli(ws.dir, 'stats', 'x.ctx.md', '--blocks');
  assert.equal(b.code, 0, b.err);
  assert.match(b.out, /\nblocks:\nblock +kind +lines +tok +targets\n/);
  assert.match(b.out, /\nincludes:\nline +tok +scope +include\n +10 +\d+ +whole +@include big\.md\n/);
  const c = cli(ws.dir, 'stats', 'y.ctx.md', '--cache');
  assert.match(c.out, /\ncache prefix tree \(min 512\):\n {2}all: \+\d+ tok -> prefix \d+ tok below min \[L6-6\]\n/);
  assert.match(c.out, /\nadvisor: tier all: prefix \d+ tok is \d+ below the 512 min; /);
  const j = JSON.parse(cli(ws.dir, 'stats', 'x.ctx.md', '--json', '--blocks', '--cache').out);
  assert.ok(j.blocks && j.includes && j.cache && j.stats.cacheMinTokens === 512);
  assert.equal(cli(ws.dir, 'build', 'x.ctx.md', '--blocks').code, 2);
  assert.match(cli(ws.dir, '--help').out, /<build\|check\|diff\|stats\|audit>[\s\S]*--blocks[\s\S]*--cache/);
});
