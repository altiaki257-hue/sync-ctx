import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { compactMarkdown, compileContext, estimateTokens } from '../src/core/index.js';
import { FIXTURES, compileSrc, fm, outputs } from './helpers.js';

test('estimateTokens is deterministic and code-aware', () => {
  assert.equal(estimateTokens(''), 0);
  const prose = 'The worker retries jobs when the lease expires and reports progress.';
  const code = 'if(a[i]!==b[i]){x+=f(a,b);}else{y=g(c)?.[0]??1;}';
  assert.equal(estimateTokens(prose), estimateTokens(prose));
  // Equal length, but symbol-dense code must cost more than prose.
  assert.ok(estimateTokens(code) / code.length > estimateTokens(prose) / prose.length);
  assert.equal(estimateTokens('hello'), 1);
  assert.equal(estimateTokens('a\n\n\nb'), 3);
});

test('compaction strips HTML comments outside code, keeps inline code and fences byte-for-byte', () => {
  const src = [
    'Intro <!-- drop me --> text',
    '<!-- whole line -->',
    'Keep `<!-- inline code -->` and ``a `<!--` b``.',
    '<!--',
    'multi-line comment',
    '-->',
    '```html',
    '<!-- kept in code -->   ',
    '',
    '',
    '',
    '    indented   ',
    '```',
    'end',
  ].join('\n');
  assert.equal(
    compactMarkdown(src),
    [
      'Intro  text',
      'Keep `<!-- inline code -->` and ``a `<!--` b``.',
      '```html',
      '<!-- kept in code -->   ',
      '',
      '',
      '',
      '    indented   ',
      '```',
      'end',
    ].join('\n'),
  );
});

test('compaction re-pads GFM tables but keeps every cell (O7 contract; was: rows untouched)', () => {
  const table = '| a  |  b <!-- c --> |   \n|----|------|\n|  1 |  2   |  ';
  // Q4: comments go even on table rows; O7 then rewrites padding and the delimiter row, cells unchanged.
  const compacted = '| a | b |\n|-|-|\n| 1 | 2 |';
  assert.equal(compactMarkdown(`before\n\n\n\n${table}\n\n\n\nafter`), `before\n\n${compacted}\n\nafter`);
});

test('compaction collapses blank runs, trims trailing space, keeps indentation and hard breaks', () => {
  assert.equal(compactMarkdown('\n\na  \nb\t\n\n\n\n  - item   \n    nested\n\n\n'), 'a  \nb\n\n  - item  \n    nested');
  assert.equal(compactMarkdown('line\r\nnext'), 'line\nnext');
});

test('an unterminated <!-- is kept literally (no content loss)', () => {
  assert.equal(compactMarkdown('a <!-- b\nc'), 'a <!-- b\nc');
});

test('compact: false keeps comments and inner whitespace', (t) => {
  const src = `${fm('', '[a]')}<!-- @sync: a -->\nx <!-- note -->  \n\n\n\ny\n<!-- @end -->\n`;
  assert.equal(outputs(compileSrc(t, src, { compact: false })).a, 'x <!-- note -->  \n\n\n\ny\n');
  assert.equal(outputs(compileSrc(t, src)).a, 'x\n\ny\n');
});

test('structural dedup keeps the first long block and every short one', (t) => {
  const para = 'This paragraph is long enough to be deduplicated because repeating it wastes tokens.';
  const src = `${fm('', '[a, b]')}## One
<!-- @sync: a -->
${para}
<!-- @end -->
<!-- @sync: all -->
Yes.
<!-- @end -->
## Two
<!-- @sync: all -->
${para}

Yes.
<!-- @end -->
## Three
<!-- @sync: a -->
${para}
<!-- @end -->
<!-- @sync: all -->
Yes.
<!-- @end -->
`;
  const r = compileSrc(t, src);
  const out = outputs(r);
  assert.equal(out.a, `## One\n\n${para}\n\nYes.\n\n## Two\n\n${para}\n\nYes.\n\n## Three\n\n(see identical block under "One" above)\n\nYes.\n`);
  assert.equal(r.targets[0]!.dedupedBlocks, 1);
  assert.equal(r.targets[1]!.dedupedBlocks, 0);
  assert.equal(r.stats.dedupedBlocks, 1);
});

test('identical @include slices are deduplicated regardless of size', (t) => {
  const src = `${fm('', '[a]')}## One\n<!-- @sync: a -->\n@include s.md\n<!-- @end -->\n## Two\n<!-- @sync: a -->\n@include s.md\n<!-- @end -->\n`;
  const r = compileSrc(t, src, {}, { 's.md': 'short\n' });
  assert.equal(outputs(r).a, '## One\n\nshort\n\n## Two\n\n(see identical block under "One" above)\n');
  assert.equal(r.targets[0]!.dedupedBlocks, 1);
});

test('pluggable tokenizer drives every count', (t) => {
  const chars = (s: string): number => s.length;
  const src = `${fm('', '[a, b]')}<!-- @sync: a -->\naaaa\n<!-- @end -->\n<!-- @sync: b -->\nbb\n<!-- @end -->\n`;
  const r = compileSrc(t, src, { tokenizer: chars });
  assert.equal(r.targets[0]!.tokens, 'aaaa\n'.length);
  assert.equal(r.targets[1]!.tokens, 'bb\n'.length);
  assert.equal(r.stats.masterTokens, 'aaaa\nbb\n'.length);
  assert.equal(r.stats.totalTokens, 8);
  assert.equal(r.stats.tokensSaved, 8);
  assert.equal(r.stats.savingsPct, 50);
});

test('master tokens count expanded includes, not the directive line', (t) => {
  const chars = (s: string): number => s.length;
  const body = 'z'.repeat(100);
  const src = `${fm('', '[a]')}<!-- @sync: a -->\n@include big.md\n<!-- @end -->\n`;
  const r = compileSrc(t, src, { tokenizer: chars }, { 'big.md': body });
  // The body's only other content is the newline after the include line.
  assert.equal(r.stats.masterTokens, body.length + '\n'.length);
});

test('cache prefix ratio and eligibility', (t) => {
  const rules = Array.from({ length: 400 }, (_, i) => `- rule ${i}: always verify behaviour before reporting results.`).join('\n');
  const src = `${fm()}<!-- @preamble: a, b -->\n${rules}\n<!-- @end -->\n<!-- @sync: all -->\ntask\n<!-- @end -->\n`;
  const r = compileSrc(t, src, { header: true });
  const [a, b, c] = r.targets;
  assert.ok(a!.sharedPrefixTokens >= 1024, String(a!.sharedPrefixTokens));
  assert.equal(a!.cacheEligible, true);
  assert.equal(b!.cacheEligible, true);
  assert.equal(c!.sharedPrefixTokens, 0);
  assert.equal(c!.cacheEligible, false);
  assert.ok(a!.cachePrefixRatio > 0.9 && a!.cachePrefixRatio <= 1, String(a!.cachePrefixRatio));
  assert.equal(a!.content.slice(0, rules.length), b!.content.slice(0, rules.length));
  assert.equal(r.stats.cacheEligible, true);
  const small = compileSrc(t, src, { cacheMinTokens: 1_000_000 });
  assert.equal(small.stats.cacheEligible, false);
});

test('demo fixture: token savings vs sending the master to every agent', (t) => {
  const r = compileContext(path.join(FIXTURES, 'demo/team.ctx.md'));
  const s = r.stats;
  t.diagnostic(`demo: master=${s.masterTokens} x${s.targets} total=${s.totalTokens} saved=${s.tokensSaved} (${s.savingsPct}%) prefix=${s.sharedPrefixTokens}`);
  assert.equal(s.targets, 4);
  assert.equal(s.untaggedLines, 2);
  // The figures README, llms.txt and llms-full.txt quote: 4 x 544 = 2176 broadcast vs 1137 sliced.
  assert.deepEqual([s.masterTokens, s.totalTokens, s.tokensSaved, s.savingsPct], [544, 1137, 1039, 47.7]);
  for (const target of r.targets) {
    assert.ok(!target.content.includes('Maintainer scratch notes'), `${target.target} leaked untagged notes`);
    assert.ok(!target.content.includes('@sync'), `${target.target} leaked directives`);
    assert.ok(target.content.startsWith('# Project Orion\n\n## Shared rules\n'), target.target);
  }
  const out = outputs(r);
  // O7: compact output re-pads the demo's API table to single spaces.
  assert.ok(out.tester!.includes('| POST | /jobs | enqueue a job |'), 'tester gets api via requires');
  assert.ok(!out.planner!.includes('## Testing'));
  assert.ok(!out.reviewer!.includes('Write tests first'));
});

test('O9: estimateTokens folds rules, counts operators once, keeps realistic ratios', () => {
  // Was 31 (one per symbol); BPE merges dash runs into a few tokens.
  assert.ok(estimateTokens('|------------------|----------|') <= 10, String(estimateTokens('|------------------|----------|')));
  assert.equal(estimateTokens('---'), 1);
  assert.equal(estimateTokens('========'), 1);
  assert.equal(estimateTokens('...'), 1);
  for (const op of ['===', '!==', '=>', '//', '/*', '*/', '**', '</', '/>', '->', '::', '<=', '>=', '&&', '||', '??', '?.']) assert.equal(estimateTokens(op), 1, op);
  // 9 single-letter words + 8 operators; single spaces next to them are free.
  assert.equal(estimateTokens('a === b && c !== d => e ?? f?.g'), 13);
  assert.equal(estimateTokens('a=b'), estimateTokens('a = b'));
  const ratio = (s: string): number => s.length / estimateTokens(s);
  const prose =
    'The worker retries failed jobs when the lease expires, then reports progress to the coordinator. ' +
    'Each agent receives only the slice of shared context that matches its role, which keeps prompts short and cacheable.';
  const ts = [
    'export function compileContext(file: string, options: CompileOptions = {}): CompileResult {',
    '  const source = loadSource(file, options);',
    '  const targets = source.doc.targets.map((target) => renderTarget(source.doc, target, options));',
    '  if (targets.length === 0) throw new SyncCtxError("NO_TARGETS", "no targets", file);',
    '  return { file, targets, dependencies: [...source.dependencies].sort() };',
    '}',
  ].join('\n');
  const py = [
    'def load_config(path: str, *, strict: bool = False) -> dict[str, object]:',
    '    """Read the config file and validate every key."""',
    '    with open(path, encoding="utf-8") as handle:',
    '        data = json.load(handle)',
    '    if strict and "version" not in data:',
    '        raise ValueError("missing version")',
    '    return data',
  ].join('\n');
  for (const [name, text] of [['prose', prose], ['ts', ts], ['py', py]] as const) {
    const r = ratio(text);
    assert.ok(r >= 3.2 && r <= 4.5, `${name} ${r.toFixed(2)} chars/token`);
  }
});
