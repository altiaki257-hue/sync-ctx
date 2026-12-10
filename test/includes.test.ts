import { test } from 'node:test';
import assert from 'node:assert/strict';
import { symlinkSync } from 'node:fs';
import { SyncCtxError, compileContext } from '../src/core/index.js';
import { fm, outputs, workspace } from './helpers.js';

const DOC = `# Doc

intro

## Error Handling

Use problem+json.

\`\`\`md
## Fake heading in code
\`\`\`

### Retries

Retry 3 times.

## Next

next section
`;

function compileWith(t: Parameters<typeof workspace>[0], includeLine: string, files: Record<string, string>, root?: string) {
  const ws = workspace(t, files);
  const file = ws.write('x.ctx.md', `${fm('', '[a]')}<!-- @sync: a -->\n${includeLine}\n<!-- @end -->\n`);
  return { ws, run: () => compileContext(file, { header: false, ...(root ? { root: ws.path(root) } : {}) }) };
}

function rejects(t: Parameters<typeof workspace>[0], includeLine: string, files: Record<string, string>, code: string, root?: string): void {
  const { run } = compileWith(t, includeLine, files, root);
  assert.throws(run, (e: unknown) => {
    assert.ok(e instanceof SyncCtxError, String(e));
    assert.equal(e.code, code, e.message);
    return true;
  });
}

test('includes a whole file', (t) => {
  const { run } = compileWith(t, '@include docs/a.md', { 'docs/a.md': 'hello\nworld\n' });
  assert.equal(outputs(run()).a, 'hello\nworld\n');
});

test('includes a heading subtree by text (case-insensitive) or slug, ignoring headings in code', (t) => {
  const expected = '## Error Handling\n\nUse problem+json.\n\n```md\n## Fake heading in code\n```\n\n### Retries\n\nRetry 3 times.\n';
  for (const sel of ['error handling', 'ERROR HANDLING', 'error-handling']) {
    const { run } = compileWith(t, `@include doc.md#${sel}`, { 'doc.md': DOC });
    assert.equal(outputs(run()).a, expected, sel);
  }
});

test('includes a 1-based inclusive line range', (t) => {
  const { run } = compileWith(t, '@include doc.md:L5-L7', { 'doc.md': DOC });
  assert.equal(outputs(run()).a, '## Error Handling\n\nUse problem+json.\n');
});

test('nested includes resolve relative to the including file', (t) => {
  const { run } = compileWith(t, '@include docs/a.md', { 'docs/a.md': 'A\n@include sub/b.md\n', 'docs/sub/b.md': 'B\n' });
  assert.equal(outputs(run()).a, 'A\nB\n');
});

test('an @include inside a code fence stays literal', (t) => {
  const { run } = compileWith(t, '```\n@include nope.md\n```', {});
  assert.equal(outputs(run()).a, '```\n@include nope.md\n```\n');
});

test('rejects absolute and UNC paths', (t) => {
  rejects(t, '@include /etc/passwd', {}, 'INCLUDE_ABSOLUTE');
  rejects(t, '@include C:\\Windows\\win.ini', {}, 'INCLUDE_ABSOLUTE');
  rejects(t, '@include C:relative.md', {}, 'INCLUDE_ABSOLUTE');
  rejects(t, '@include \\\\server\\share\\x.md', {}, 'INCLUDE_UNC');
  rejects(t, '@include //server/share/x.md', {}, 'INCLUDE_UNC');
});

test('rejects .. traversal outside the root', (t) => {
  rejects(t, '@include ../outside.md', {}, 'INCLUDE_ESCAPE');
  rejects(t, '@include docs/../../outside.md', { 'docs/a.md': 'x' }, 'INCLUDE_ESCAPE');
  rejects(t, '@include ..\\outside.md', {}, 'INCLUDE_ESCAPE');
});

test('allows .. that stays inside an explicit root', (t) => {
  const ws = workspace(t, { 'shared/rules.md': 'rule\n' });
  const file = ws.write('ctx/x.ctx.md', `${fm('', '[a]')}<!-- @sync: a -->\n@include ../shared/rules.md\n<!-- @end -->\n`);
  assert.equal(compileContext(file, { root: ws.dir, header: false }).targets[0]!.content, 'rule\n');
  assert.throws(() => compileContext(file), (e: unknown) => e instanceof SyncCtxError && e.code === 'INCLUDE_ESCAPE');
});

test('rejects secret-shaped paths before touching the filesystem', (t) => {
  // None of these files exist: a SECRET (not MISSING) error proves the check runs before any fs access.
  for (const p of ['.env', '.env.local', 'cfg/.envrc', 'id.key', 'certs/server.pem', 'store.p12', '.claude/settings.local.json', 'credentials.json', 'CREDENTIALS', '.git/config', 'a/.git/HEAD']) {
    rejects(t, `@include ${p}`, {}, 'INCLUDE_SECRET');
  }
});

test('rejects missing files, headings and out-of-range lines', (t) => {
  rejects(t, '@include nope.md', {}, 'INCLUDE_MISSING');
  rejects(t, '@include doc.md#No Such Heading', { 'doc.md': DOC }, 'INCLUDE_HEADING');
  rejects(t, '@include doc.md#Fake heading in code', { 'doc.md': DOC }, 'INCLUDE_HEADING');
  rejects(t, '@include doc.md:L1-L999', { 'doc.md': DOC }, 'INCLUDE_RANGE');
  rejects(t, '@include doc.md:L5-L2', { 'doc.md': DOC }, 'INCLUDE_RANGE');
  rejects(t, '@include doc.md:L0-L2', { 'doc.md': DOC }, 'INCLUDE_RANGE');
  rejects(t, '@include', {}, 'INCLUDE_SYNTAX');
  rejects(t, '@include docs', { 'docs/a.md': 'x' }, 'INCLUDE_NOT_FILE');
});

test('rejects circular includes, self-includes and depth > 8', (t) => {
  rejects(t, '@include a.md', { 'a.md': '@include b.md\n', 'b.md': '@include a.md\n' }, 'INCLUDE_CYCLE');
  rejects(t, '@include x.ctx.md', {}, 'INCLUDE_CYCLE');
  rejects(t, '@include a.md#One', { 'a.md': '# One\n@include a.md#one\n' }, 'INCLUDE_CYCLE');

  const chain = (n: number): Record<string, string> => {
    const files: Record<string, string> = {};
    for (let i = 1; i <= n; i++) files[`f${i}.md`] = i < n ? `@include f${i + 1}.md\n` : 'leaf\n';
    return files;
  };
  const { run } = compileWith(t, '@include f1.md', chain(8));
  assert.equal(outputs(run()).a, 'leaf\n');
  rejects(t, '@include f1.md', chain(9), 'INCLUDE_DEPTH');
});

test('rejects files over 512 KiB', (t) => {
  rejects(t, '@include big.md', { 'big.md': 'x'.repeat(512 * 1024 + 1) }, 'INCLUDE_TOO_LARGE');
  const { run } = compileWith(t, '@include ok.md', { 'ok.md': 'y'.repeat(512 * 1024) });
  assert.equal(run().targets[0]!.content.length, 512 * 1024 + 1);
});

test('rejects slices ending in an open fence and directives inside included files', (t) => {
  rejects(t, '@include doc.md:L1-L2', { 'doc.md': '```js\ncode\n```\n' }, 'INCLUDE_OPEN_FENCE');
  rejects(t, '@include doc.md', { 'doc.md': '<!-- @sync: a -->\nx\n<!-- @end -->\n' }, 'INCLUDE_DIRECTIVE');
});

test('rejects symlink/junction escapes outside the root', (t) => {
  const outside = workspace(t, { 'secret.md': 'outside data\n' });
  const ws = workspace(t);
  try {
    // Junctions need no admin rights on Windows; elsewhere the type argument is ignored.
    symlinkSync(outside.dir, ws.path('linked'), 'junction');
  } catch (err) {
    t.skip(`cannot create directory link: ${(err as Error).message}`);
    return;
  }
  const file = ws.write('x.ctx.md', `${fm('', '[a]')}<!-- @sync: a -->\n@include linked/secret.md\n<!-- @end -->\n`);
  assert.throws(
    () => compileContext(file),
    (e: unknown) => e instanceof SyncCtxError && e.code === 'INCLUDE_SYMLINK_ESCAPE',
  );
});

test('rejects a file symlink to a secret inside the root', (t) => {
  const ws = workspace(t, { '.env': 'TOKEN=redacted\n' });
  try {
    symlinkSync(ws.path('.env'), ws.path('notes.md'), 'file');
  } catch (err) {
    t.skip(`file symlinks unavailable: ${(err as Error).message}`);
    return;
  }
  const file = ws.write('x.ctx.md', `${fm('', '[a]')}<!-- @sync: a -->\n@include notes.md\n<!-- @end -->\n`);
  assert.throws(() => compileContext(file), (e: unknown) => e instanceof SyncCtxError && e.code === 'INCLUDE_SECRET');
});

test('include errors carry the including file and line', (t) => {
  const ws = workspace(t, { 'docs/a.md': 'one\n@include missing.md\n' });
  const file = ws.write('x.ctx.md', `${fm('', '[a]')}<!-- @sync: a -->\n@include docs/a.md\n<!-- @end -->\n`);
  assert.throws(() => compileContext(file), /docs\/a\.md:2: include not found: missing\.md/);
});

for (const p of ['.git::$INDEX_ALLOCATION/config', 'id.key::$DATA', 'settings.local.json::$DATA', 'notes.md:stream']) {
  test(`rejects NTFS alternate data stream path ${p}`, (t) => {
    rejects(t, `@include ${p}`, { 'notes.md': 'x\n' }, 'INCLUDE_PATH');
  });
}

for (const p of ['.env.', '.env ', 'id.key.', 'settings.local.json ', 'sub/.git./config', 'credentials.. .']) {
  test(`rejects trailing dot/space secret variant ${JSON.stringify(p)}`, (t) => {
    rejects(t, `@include ${p}`, { '.env': 'S=1\n', 'id.key': 'k\n', 'settings.local.json': '{}\n', 'credentials': 'c\n' }, 'INCLUDE_SECRET');
  });
}

for (const p of ['.npmrc', '.netrc', 'id_rsa', 'keys/id_ed25519', 'id_ecdsa', 'id_dsa', 'cert.pfx', '.npmrc.']) {
  test(`rejects credential file ${p}`, (t) => {
    // The files exist, so only the secret check can produce this error.
    const names = ['.npmrc', '.netrc', 'id_rsa', 'keys/id_ed25519', 'id_ecdsa', 'id_dsa', 'cert.pfx'];
    rejects(t, `@include ${p}`, Object.fromEntries(names.map((n) => [n, 'x\n'])), 'INCLUDE_SECRET');
  });
}

test('total expanded include size is capped across exponential fan-out', (t) => {
  const files: Record<string, string> = { 'l7.md': 'leaf line of text\n' };
  for (let i = 6; i >= 0; i--) files[`l${i}.md`] = `@include l${i + 1}.md\n@include l${i + 1}.md\n`;
  const ws = workspace(t, files);
  const file = ws.write('x.ctx.md', `${fm('', '[a]')}<!-- @sync: a -->\n@include l0.md\n<!-- @end -->\n`);
  assert.ok(compileContext(file, { header: false }).targets[0]!.content.length > 0);
  assert.throws(
    () => compileContext(file, { header: false, maxTotalExpandedBytes: 200 }),
    (e: unknown) => e instanceof SyncCtxError && e.code === 'INCLUDE_LIMIT' && /l\d\.md:\d/.test(e.message + String(e.file)),
  );
});
