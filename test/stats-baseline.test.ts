import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compileSrc, fm } from './helpers.js';

const chars = (s: string): number => s.length;

test('extra frontmatter keys change neither master tokens nor the saving', (t) => {
  const body = '<!-- @sync: a -->\nalpha rules\n<!-- @end -->\n<!-- @sync: b -->\nbeta rules\n<!-- @end -->\n';
  const plain = compileSrc(t, `${fm('', '[a, b]')}${body}`).stats;
  const extra = compileSrc(t, `${fm('cache:\n  model: opus-5.5\n  basePrefixTokens: 3000\n', '[a, b]')}${body}`).stats;
  assert.equal(extra.masterTokens, plain.masterTokens);
  assert.equal(extra.tokensSaved, plain.tokensSaved);
  assert.equal(extra.savingsPct, plain.savingsPct);
});

test('master tokens are the body without frontmatter or directive lines', (t) => {
  const fenced = '```md\n<!-- @sync: a -->\n<!-- @end -->\n```';
  const src = `${fm('', '[a]')}<!-- @preamble: a -->\nrules\n<!-- @end -->\n  <!-- @sync: a -->\n${fenced}\n<!-- note -->\n  <!-- @end -->\nloose\n`;
  // Directives inside a fence are inert content, and ordinary comments are part of the document.
  assert.equal(compileSrc(t, src, { tokenizer: chars }).stats.masterTokens, `rules\n${fenced}\n<!-- note -->\nloose\n`.length);
});
