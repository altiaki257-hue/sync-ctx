import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import {
  SyncCtxError,
  compactMarkdown,
  compileContext,
  createManifest,
  diffManifest,
  findCodeSymbols,
  headerLine,
  type CompileResult,
  type Manifest,
} from '../src/core/index.js';
import { CLI, compileSrc, fm, outputs, workspace } from './helpers.js';

const LONG = 'This paragraph is long enough to be deduplicated because repeating it wastes tokens.';
const errCode = (code: string) => (e: unknown) => e instanceof SyncCtxError && e.code === code;

test('Q3: a multi-line comment hides headings and @include lines from the parser', (t) => {
  const src = `${fm('', '[a]')}## Real\n<!-- @sync: a -->\n<!--\n## Hidden\n@include missing.md\n-->\nalpha\n<!-- @end -->\n`;
  const r = compileSrc(t, src);
  assert.equal(outputs(r).a, '## Real\n\nalpha\n');
  assert.deepEqual(r.targets[0]!.blocks.map((b) => b.key), ['body:Real#0']);
});

test('Q3: an unclosed <!-- never swallows a directive or a fence', (t) => {
  const src = `${fm('', '[a, b]')}<!-- @sync: a -->\nstray <!-- here\n<!-- @end -->\n<!-- @sync: b -->\nbravo -->\n<!-- @end -->\n`;
  const out = outputs(compileSrc(t, src));
  assert.equal(out.a, 'stray <!-- here\n');
  assert.equal(out.b, 'bravo -->\n');
});

test('Q3: findHeadingSlice and :outline skip headings inside comments', (t) => {
  const doc = '<!--\n# Setup\n-->\n# Setup\nreal\n# Other\nx\n';
  const r = compileSrc(t, `${fm('', '[a]')}<!-- @sync: a -->\n@include d.md#Setup\n@include d.md:outline\n<!-- @end -->\n`, {}, { 'd.md': doc });
  const a = outputs(r).a!;
  assert.ok(a.startsWith('# Setup\nreal'), a);
  assert.doesNotMatch(a, /L2/);
  assert.match(a, /^- L4-5 Setup$/m);
});

test('Q19: typo-shaped directives outside comments are malformed; commented ones and @endpoint are not', (t) => {
  for (const bad of ['<!-- @Sync: a -->', '<!-- @synch: a -->', '<!-- @Preambel: a -->', '<!-- @End -->']) {
    assert.throws(() => compileSrc(t, `${fm('', '[a]')}<!-- @sync: a -->\nx\n${bad}\n<!-- @end -->\n`), errCode('MALFORMED_DIRECTIVE'), bad);
  }
  const ok = `${fm('', '[a]')}<!-- @sync: a -->\n<!-- @endpoint docs -->\n<!--\nold <!-- @Sync: b\n-->\nx\n<!-- @end -->\n`;
  assert.equal(outputs(compileSrc(t, ok)).a, 'x\n');
});

test('Q4: compaction strips comments on | lines; a non-table | line is prose (O7 contract; was: spacing kept)', () => {
  // Trailing blanks before a non-blank line follow the prose hard-break rule (kept as two spaces).
  assert.equal(compactMarkdown('a | b <!-- c -->   \n<!-- | -->\nz'), 'a | b  \nz');
});

test('Q22: comments never span fences; indented code and <pre> pass through verbatim', () => {
  const crossing = 'a <!-- x\n```\n-->\n```\nb';
  assert.equal(compactMarkdown(crossing), crossing);
  const indented = 'para\n\n    code  <!-- c -->\n\n\n\n    more   \nend';
  assert.equal(compactMarkdown(indented), indented);
  assert.equal(compactMarkdown('- item\n\n    continued <!-- c -->   '), '- item\n\n    continued');
  assert.equal(compactMarkdown('x\n<pre>\n  a   \n\n\n<!-- k -->\n</pre>\ny <!-- z -->'), 'x\n<pre>\n  a   \n\n\n<!-- k -->\n</pre>\ny');
});

test('Q5/O8: per-target heading stack and preamble ancestors carried into body', (t) => {
  const src = `${fm('', '[a, b]')}# Project Orion
<!-- @preamble: all -->
shared
<!-- @end -->
## Deploy
<!-- @sync: a -->
deploy-a
<!-- @end -->
<!-- @sync: b -->
# B only
b-text
<!-- @end -->
<!-- @sync: a -->
deploy-a2
<!-- @end -->
`;
  const r = compileSrc(t, src);
  const out = outputs(r);
  assert.equal(out.a, '# Project Orion\n\nshared\n\n## Deploy\n\ndeploy-a\n\ndeploy-a2\n');
  assert.equal(out.b, '# Project Orion\n\nshared\n\n# B only\n\nb-text\n');
  assert.deepEqual(r.targets[0]!.blocks.map((b) => b.key), ['pre:Project Orion#0', 'body:Project Orion > Deploy#0', 'body:Project Orion > Deploy#1']);
  assert.deepEqual(r.targets[0]!.structure, ['# Project Orion', '## Deploy']);
});

test('Q6: a deduplicated block keeps its heading, becomes a pointer block and warns', (t) => {
  const src = `${fm('', '[a]')}# Top\n<!-- @preamble: a -->\n${LONG}\n<!-- @end -->\n## Later\n<!-- @sync: a -->\n${LONG}\n<!-- @end -->\n<!-- @sync: a -->\n${LONG}\n<!-- @end -->\n`;
  const r = compileSrc(t, src);
  const a = r.targets[0]!;
  assert.equal(a.content, `# Top\n\n${LONG}\n\n## Later\n\n(see identical block under "preamble" above)\n\n(see identical block under "preamble" above)\n`);
  assert.equal(a.dedupedBlocks, 2);
  assert.equal(a.blocks.length, 3);
  assert.deepEqual(r.warnings.filter((w) => w.code === 'DEDUPED').map((w) => w.line), [10, 13]);
  const same = compileSrc(t, `${fm('', '[a]')}## H\n<!-- @sync: a -->\n${LONG}\n<!-- @end -->\n<!-- @sync: a -->\n${LONG}\n<!-- @end -->\n`);
  assert.equal(outputs(same).a, `## H\n\n${LONG}\n\n(see identical block above)\n`);
});

test('F1: body text of a shallower section is not left under a deeper preamble heading', (t) => {
  const src = `---\ntargets: [a]\nheader: false\n---\n# Team\n<!-- @sync: all -->\nWelcome intro.\n<!-- @end -->\n## Shared rules\n<!-- @preamble: all -->\nRule one.\n<!-- @end -->\n`;
  const r = compileSrc(t, src);
  // The preamble is rendered first, so "# Team" must be repeated to close "## Shared rules".
  assert.equal(outputs(r).a, '# Team\n\n## Shared rules\n\nRule one.\n\n# Team\n\nWelcome intro.\n');
  assert.deepEqual(r.targets[0]!.structure, ['# Team', '## Shared rules', '# Team']);
});

test('M2: parser and compactor close a comment at the same --> even inside backticks', (t) => {
  // CommonMark: backticks are literal inside a comment, so the first --> closes it and the trailing ` is visible text.
  const src = `${fm('', '[a]')}<!-- @sync: a -->\nbefore\n<!--\nHIDDEN\nthe closer is \`-->\`\n## After\ntext\n<!-- @end -->\n`;
  const r = compileSrc(t, src);
  assert.equal(outputs(r).a, 'before\n`\n\n## After\n\ntext\n');
  assert.deepEqual(r.targets[0]!.structure, ['## After']);
  assert.equal(compactMarkdown('x <!-- `-->` y'), 'x ` y');
});

test('M2: comments and inline code are scanned left to right, whichever starts first', () => {
  const literal = 'Use `<!-- not a comment` and `-->` safely';
  assert.equal(compactMarkdown(literal), literal);
  assert.equal(compactMarkdown('see <!-- hidden ` tick --> and `code`'), 'see  and `code`');
  assert.equal(compactMarkdown('<!-- a ` b --> Keep `x`'), ' Keep `x`');
  assert.equal(compactMarkdown('<!-- a ` b --> Keep `x`\nImportant\n<!-- note -->'), ' Keep `x`\nImportant');
  // CommonMark: an escaped backtick opens no code span, so the comment after it is real.
  assert.equal(compactMarkdown('\\` <!-- hidden --> `'), '\\`  `');
});

test('Q9: budgetTargets limits which hard budgets fail', (t) => {
  const tok = (s: string): number => s.length;
  const src = `${fm('budgets:\n  a: { hard: 2 }\n  b: { hard: 2 }\n')}<!-- @sync: all -->\nhello\n<!-- @end -->\n`;
  const r = compileSrc(t, src, { tokenizer: tok, budgetTargets: ['c'] });
  assert.deepEqual(r.warnings.filter((w) => w.code === 'BUDGET_HARD').map((w) => w.target), ['a', 'b']);
  assert.throws(() => compileSrc(t, src, { tokenizer: tok, budgetTargets: ['b'] }), (e: unknown) => errCode('BUDGET_HARD')(e) && /b: 6/.test(String(e)) && !/a: 6/.test(String(e)));
  assert.throws(() => compileSrc(t, src, { tokenizer: tok, budgetTargets: ['c'], strict: true }), errCode('BUDGET_HARD'));
});

test('Q10: REQUIRES_INACTIVE when a target only gets content through all/negation', (t) => {
  const src = `${fm('groups:\n  api: [a]\nrequires:\n  b: [api]\n')}<!-- @sync: all -->\nshared\n<!-- @end -->\n<!-- @sync: !c -->\nnot c\n<!-- @end -->\n<!-- @sync: api -->\napi\n<!-- @end -->\n`;
  const r = compileSrc(t, src);
  assert.equal(outputs(r).b, 'shared\n\nnot c\n');
  assert.deepEqual(r.warnings.filter((w) => w.code === 'REQUIRES_INACTIVE').map((w) => w.target), ['b']);
  const fired = compileSrc(t, `${src}<!-- @sync: b -->\nbee\n<!-- @end -->\n`);
  assert.equal(fired.warnings.filter((w) => w.code === 'REQUIRES_INACTIVE').length, 0);
  assert.match(outputs(fired).b!, /api/);
});

test('Q12: Markdown includes nest their headings under the parent heading', (t) => {
  const r = compileSrc(t, `${fm('', '[a]')}## Parent\n<!-- @sync: a -->\n@include s.md\n<!-- @end -->\n`, {}, { 's.md': '# Inc\ntext\n## Sub\nmore\n```\n# not a heading\n```\n' });
  assert.equal(outputs(r).a, '## Parent\n\n### Inc\ntext\n#### Sub\nmore\n```\n# not a heading\n```\n');
  const top = compileSrc(t, `${fm('', '[a]')}<!-- @sync: a -->\n@include s.md\n<!-- @end -->\n`, {}, { 's.md': '# Inc\ntext\n' });
  assert.equal(outputs(top).a, '# Inc\ntext\n');
});

test('Q13: an ambiguous #heading include fails with the matching lines', (t) => {
  const src = `${fm('', '[a]')}<!-- @sync: a -->\n@include d.md#Setup\n<!-- @end -->\n`;
  assert.throws(
    () => compileSrc(t, src, {}, { 'd.md': '# A\n## Setup\nx\n# B\n## Setup\ny\n' }),
    (e: unknown) => errCode('INCLUDE_HEADING_AMBIGUOUS')(e) && /lines 2, 5/.test(String(e)),
  );
});

test('Q16: non-Markdown includes are fenced with a language tag; compaction leaves them alone', (t) => {
  const code = 'const s = "```";   \n\n\n\n// <!-- keep -->\n';
  const r = compileSrc(t, `${fm('', '[a]')}<!-- @sync: a -->\n@include c.ts\n@include p.py:L2-L2\n@include n.txt\n<!-- @end -->\n`, {}, {
    'c.ts': code,
    'p.py': 'a = 1\nb = 2\n',
    'n.txt': 'plain   \n',
  });
  assert.equal(outputs(r).a, '````ts\nconst s = "```";   \n\n\n\n// <!-- keep -->\n````\n\n```py\nb = 2\n```\n\nplain\n');
});

test('Q20/Q21: dead blocks and omitted untagged lines warn with a line', (t) => {
  const src = `${fm('', '[a, b]')}loose text\n<!-- @sync: a, !a -->\nx\n<!-- @end -->\n<!-- @sync: a -->\n<!-- @sync: b -->\ny\n<!-- @end -->\nz\n<!-- @end -->\n`;
  const r = compileSrc(t, src);
  assert.deepEqual(r.warnings.filter((w) => w.code === 'DEAD_BLOCK').map((w) => w.line), [5, 9]);
  assert.deepEqual(r.warnings.filter((w) => w.code === 'UNTAGGED_OMITTED').map((w) => w.line), [4]);
  const all = compileSrc(t, `${fm('untagged: all\n', '[a]')}loose\n`);
  assert.equal(all.warnings.filter((w) => w.code === 'UNTAGGED_OMITTED').length, 0);
});

test('O13: header is short and keeps the 12-char sha', () => {
  assert.equal(headerLine('a', '0123456789abcdef', 'x.ctx.md'), '<!-- sync-ctx a 0123456789ab x.ctx.md -->');
});

function baseline(r: CompileResult): Manifest {
  const m = createManifest(r);
  for (const t of r.targets) m.targets[t.target]!.blocks.forEach((b, i) => (b.text = t.blocks[i]!.text));
  return m;
}

function twoCompiles(t: Parameters<typeof workspace>[0], before: string, after: string): [CompileResult, CompileResult] {
  const ws = workspace(t);
  const file = ws.write('x.ctx.md', before);
  const r1 = compileContext(file);
  ws.write('x.ctx.md', after);
  return [r1, compileContext(file)];
}

const D = (body: string) => `${fm('', '[a]')}${body}`;
const blk = (h: string, text: string) => `${h}\n<!-- @sync: a -->\n${text}\n<!-- @end -->\n`;

test('Q1/Q18: content-anchored matching reports moved, modified (with previousText) and removedBlocks', (t) => {
  const before = D(blk('## A', LONG) + blk('## B', 'bravo one') + blk('## C', 'charlie'));
  const after = D(blk('## A', 'alpha new') + blk('## B', 'bravo two') + blk('## D', LONG));
  const [r1, r2] = twoCompiles(t, before, after);
  const onDisk = createManifest(r1);
  assert.ok(onDisk.targets.a!.blocks.every((b) => !('text' in b)));
  const a = diffManifest(baseline(r1), r2).targets[0]!;
  assert.deepEqual(a.moved.map((m) => [m.fromKey, m.toKey]), [['body:A#0', 'body:D#0']]);
  assert.deepEqual(a.modified.map((m) => [m.key, m.previousText, m.text]), [['body:B#0', 'bravo one', 'bravo two']]);
  assert.deepEqual(a.added.map((x) => x.key), ['body:A#0']);
  assert.deepEqual(a.removedBlocks, [{ key: 'body:C#0', text: 'charlie' }]);
  assert.deepEqual(a.removed, ['body:C#0']);
});

test('Q1: duplicate hashes in one path pair by position; an insertion is not a cascade of modifications', (t) => {
  const before = D(blk('## A', 'one') + blk('', 'dup') + blk('', 'dup'));
  const after = D(blk('## A', 'one') + blk('', 'dup') + blk('', 'inserted') + blk('', 'dup'));
  const [r1, r2] = twoCompiles(t, before, after);
  const a = diffManifest(createManifest(r1), r2).targets[0]!;
  assert.deepEqual(a.added.map((x) => x.text), ['inserted']);
  assert.deepEqual([a.modified, a.removed, a.moved], [[], [], []]);
});

test('O2: heading-only edits are reported as headingChanges, never an empty delta', (t) => {
  const before = D(blk('## A', 'alpha') + blk('## B', 'bravo'));
  const [r1, level] = twoCompiles(t, before, before.replace('## B', '### B'));
  const d = diffManifest(createManifest(r1), level).targets[0]!;
  assert.equal(d.status, 'changed');
  assert.deepEqual(d.headingChanges, [{ kind: 'level', before: '## B', after: '### B' }]);
  assert.ok(d.deltaTokens > 0);
  const [, renamed] = twoCompiles(t, before, before.replace('## B', '## Bravo'));
  const rd = diffManifest(createManifest(r1), renamed).targets[0]!;
  assert.deepEqual(rd.headingChanges, [{ kind: 'renamed', before: '## B', after: '## Bravo' }]);
  assert.deepEqual(rd.moved.map((m) => m.toKey), ['body:Bravo#0']);
  const [, swapped] = twoCompiles(t, before, D(blk('## B', 'bravo') + blk('## A', 'alpha')));
  assert.ok(diffManifest(createManifest(r1), swapped).targets[0]!.headingChanges.some((h) => h.kind === 'reordered'));
  const v1 = createManifest(r1);
  delete v1.targets.a!.structure;
  delete v1.targets.a!.structureSha;
  assert.deepEqual(diffManifest(v1, renamed).targets[0]!.headingChanges, []);
});

test('O1: historyTokens adds to reopen cost and disables resend for changed targets only', (t) => {
  const [r1, r2] = twoCompiles(t, D(blk('## A', 'a')), D(blk('## A', 'b')));
  const plain = diffManifest(null, r2).targets[0]!;
  assert.equal(plain.resend, true);
  assert.equal(plain.reopenCostTokens, plain.fullTokens);
  const withHistory = diffManifest(createManifest(r1), r2, undefined, { historyTokens: 5000 }).targets[0]!;
  assert.equal(withHistory.resend, false);
  assert.equal(withHistory.reopenCostTokens, withHistory.fullTokens + 5000);
  assert.equal(withHistory.status, 'changed');
  // A brand-new target has no prior slice in the agent's history, so it must still be sent whole.
  const added = diffManifest(null, r2, undefined, { historyTokens: 1 }).targets[0]!;
  assert.equal(added.status, 'added');
  assert.equal(added.resend, true);
});

test('Q24: check --fail-stale exits 3 when outputs are missing or stale', (t) => {
  const ws = workspace(t, { 'x.ctx.md': D(blk('## A', 'a')) });
  const run = (...args: string[]) => spawnSync(process.execPath, [CLI, ...args], { cwd: ws.dir, encoding: 'utf8' }).status;
  assert.equal(run('check', 'x.ctx.md'), 0);
  assert.equal(run('check', 'x.ctx.md', '--fail-stale'), 3);
  assert.equal(run('build', 'x.ctx.md'), 0);
  assert.equal(run('check', 'x.ctx.md', '--fail-stale'), 0);
  ws.write('x.ctx.md', D(blk('## A', 'changed')));
  assert.equal(run('check', 'x.ctx.md', '--fail-stale'), 3);
});

test('B1: a heading closed by another is repeated when the body returns to it', (t) => {
  const src = D(`# B\n<!-- @sync: a -->\nb-body\n<!-- @end -->\n# A\n<!-- @preamble: a -->\npre\n<!-- @end -->\n<!-- @sync: a -->\na-body\n<!-- @end -->\n`);
  const a = compileSrc(t, src).targets[0]!;
  assert.equal(a.content, '# A\n\npre\n\n# B\n\nb-body\n\n# A\n\na-body\n');
  assert.deepEqual(a.structure, ['# A', '# B', '# A']);
});

test('B2: check --fail-stale compares the output files, not only the manifest', (t) => {
  const ws = workspace(t, { 'x.ctx.md': D(blk('## A', 'a')) });
  const run = (...args: string[]) => spawnSync(process.execPath, [CLI, ...args], { cwd: ws.dir, encoding: 'utf8' }).status;
  const check = () => run('check', 'x.ctx.md', '--fail-stale');
  assert.equal(run('build', 'x.ctx.md'), 0);
  assert.equal(check(), 0);
  assert.equal(run('check', 'x.ctx.md', '--no-header', '--fail-stale'), 3);
  ws.write('_ctx/a.md', 'hand edit\n');
  assert.equal(check(), 3);
  assert.equal(run('build', 'x.ctx.md'), 0);
  rmSync(ws.path('_ctx/a.md'));
  assert.equal(check(), 3);
});

test('N1: only directive-shaped typos are malformed; similar prose comments compile', (t) => {
  for (const bad of ['<!-- @Sync: a -->', '<!-- @synch: a -->', '<!-- @Preamble: all -->', '<!-- @End -->']) {
    assert.throws(() => compileSrc(t, D(`${bad}\nx\n`)), errCode('MALFORMED_DIRECTIVE'), bad);
  }
  const prose = '<!-- @synchronized with upstream -->\n<!-- @end-of-life: 2027 -->\nx';
  assert.equal(outputs(compileSrc(t, D(blk('', prose)), { strict: true })).a, 'x\n');
});

test('N7: untagged HTML comments are not untagged content', (t) => {
  const comments = '<!-- one -->\n<!--\ntwo\n--> <!-- three -->\n';
  const r = compileSrc(t, D(`${comments}${blk('## A', 'a')}`), { strict: true });
  assert.equal(r.stats.untaggedLines, 0);
  // Text sharing a line with a comment, and inline code that only looks like one, still count.
  const mixed = compileSrc(t, D(`<!--\nx\n--> tail\nhead <!--\ny\n-->\n\`<!-- code -->\`\n${blk('## A', 'a')}`));
  assert.equal(mixed.stats.untaggedLines, 3);
});

test('N8: shifts and postfix ++/-- do not open JSX or a regex literal', () => {
  const sources = [
    'export const a = 1 << bits;\nexport const b = 1<<bits;',
    // Read as a regex, `/ 2; /` would end inside the comment and leave its apostrophe as an open string.
    'export const a = i++ / 2; // it\'s\nexport const b = i-- / 2; // it\'s',
  ];
  for (const ext of ['.js', '.jsx', '.tsx']) {
    for (const src of sources) {
      const r = findCodeSymbols(`${src}\nexport const z = 1;\n`, ext);
      assert.equal(r.incomplete, false, `${ext} ${src}`);
      assert.equal(r.symbols.at(-1)!.signature.startsWith('export const z'), true, `${ext} ${src}`);
    }
  }
});

test('N9: aggregate deltaTokens is not capped at full size when a changed target is not resent', (t) => {
  const [r1, r2] = twoCompiles(t, D(blk('## A', 'a')), D(blk('## A', 'b')));
  const d = diffManifest(createManifest(r1), r2, () => 1000, { historyTokens: 5000 });
  assert.equal(d.targets[0]!.resend, false);
  assert.ok(d.targets[0]!.deltaTokens > d.targets[0]!.fullTokens);
  assert.equal(d.deltaTokens, d.targets[0]!.deltaTokens);
  assert.equal(d.savedTokens, d.fullTokens - d.deltaTokens);
});
