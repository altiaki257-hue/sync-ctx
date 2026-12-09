import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { SyncCtxError, buildContext } from '../src/core/index.js';
import { compileSrc, fm, outputs, workspace } from './helpers.js';

function fails(t: Parameters<typeof compileSrc>[0], src: string, line: number, pattern: RegExp): void {
  assert.throws(
    () => compileSrc(t, src),
    (e: unknown) => {
      assert.ok(e instanceof SyncCtxError, String(e));
      assert.equal(e.line, line, e.message);
      assert.match(e.message, pattern);
      assert.ok(e.message.startsWith(`x.ctx.md:${line}: `), e.message);
      return true;
    },
  );
}

test('routes blocks by target, group, all and exclusions', (t) => {
  const out = outputs(
    compileSrc(
      t,
      `${fm('groups:\n  ab: [a, b]\n')}<!-- @sync: a -->
only-a
<!-- @end -->
<!-- @sync: ab -->
group-ab
<!-- @end -->
<!-- @sync: all, !b -->
not-b
<!-- @end -->
<!-- @sync: all, !ab -->
only-c
<!-- @end -->
`,
    ),
  );
  assert.equal(out.a, 'only-a\n\ngroup-ab\n\nnot-b\n');
  assert.equal(out.b, 'group-ab\n');
  assert.equal(out.c, 'not-b\n\nonly-c\n');
});

test('nested @sync intersects with the parent and applies exclusions', (t) => {
  const out = outputs(
    compileSrc(
      t,
      `${fm('groups:\n  ab: [a, b]\n')}<!-- @sync: ab -->
outer
<!-- @sync: !b -->
inner-a
<!-- @end -->
<!-- @sync: c -->
never
<!-- @end -->
<!-- @end -->
`,
    ),
  );
  assert.equal(out.a, 'outer\n\ninner-a\n');
  assert.equal(out.b, 'outer\n');
  assert.equal(out.c, '');
});

test('preamble blocks come first, byte-identical across targets', (t) => {
  const r = compileSrc(
    t,
    `${fm()}<!-- @sync: a -->
body-a
<!-- @end -->
<!-- @preamble: a, b -->
shared rules
<!-- @end -->
<!-- @sync: b -->
body-b
<!-- @end -->
`,
    { header: true },
  );
  const out = outputs(r);
  assert.ok(out.a!.startsWith('shared rules\n\n<!-- sync-ctx: target=a '), out.a);
  assert.ok(out.b!.startsWith('shared rules\n\n<!-- sync-ctx: target=b '), out.b);
  assert.ok(out.a!.endsWith('-->\n\nbody-a\n'));
  const [a, b, c] = r.targets;
  assert.ok(a!.sharedPrefixTokens > 0);
  assert.equal(a!.sharedPrefixTokens, b!.sharedPrefixTokens);
  assert.equal(c!.sharedPrefixTokens, 0);
});

test('rejects nesting between @preamble and @sync', (t) => {
  fails(t, `${fm()}<!-- @sync: a -->\n<!-- @preamble: a -->\nx\n<!-- @end -->\n<!-- @end -->\n`, 5, /@preamble cannot be nested inside @sync/);
  fails(t, `${fm()}<!-- @preamble: a -->\n<!-- @sync: a -->\nx\n<!-- @end -->\n<!-- @end -->\n`, 5, /@sync cannot be nested inside @preamble/);
  fails(t, `${fm()}<!-- @preamble: a -->\n<!-- @preamble: b -->\n<!-- @end -->\n<!-- @end -->\n`, 5, /@preamble cannot be nested/);
});

test('fails closed on structural errors with file:line', (t) => {
  fails(t, `${fm()}text\n<!-- @end -->\n`, 5, /unexpected <!-- @end -->/);
  fails(t, `${fm()}<!-- @sync: a -->\ntext\n`, 4, /unclosed @sync block/);
  fails(t, `${fm()}<!-- @sync: a -->\n\`\`\`js\ncode\n<!-- @end -->\n`, 5, /unclosed code fence/);
  fails(t, `${fm()}<!-- @sync: a, zed -->\nx\n<!-- @end -->\n`, 4, /undeclared target or group "zed"/);
  fails(t, `${fm()}<!-- @sync: !all -->\nx\n<!-- @end -->\n`, 4, /"!all" is not allowed/);
  fails(t, `${fm()}<!-- @sync: a,, b -->\nx\n<!-- @end -->\n`, 4, /empty term/);
  fails(t, `${fm()}<!-- @sync a -->\nx\n<!-- @end -->\n`, 4, /malformed directive/);
  fails(t, `${fm()}see <!-- @sync: a --> inline\n`, 4, /malformed directive/);
});

test('ignores directives and headings inside ``` and ~~~ fences (incl. longer fences)', (t) => {
  const src = `${fm()}# Top
<!-- @sync: a -->
\`\`\`\`md
\`\`\`
<!-- @sync: b -->
# not a heading
\`\`\`
<!-- @end -->
\`\`\`\`
~~~
<!-- @end -->
~~~
<!-- @end -->
`;
  const out = outputs(compileSrc(t, src));
  assert.equal(
    out.a,
    '# Top\n\n````md\n```\n<!-- @sync: b -->\n# not a heading\n```\n<!-- @end -->\n````\n~~~\n<!-- @end -->\n~~~\n',
  );
  assert.equal(out.b, '');
});

test('backtick fence info strings with backticks are not fences', (t) => {
  const out = outputs(compileSrc(t, `${fm()}<!-- @sync: a -->\n\`\`\`not\`a fence\n# Real heading\nx\n<!-- @end -->\n`));
  assert.equal(out.a, '```not`a fence\n\n# Real heading\n\nx\n');
});

test('keeps ancestor heading breadcrumbs and prunes empty headings', (t) => {
  const src = `${fm()}# Guide

## Setup

### Linux
<!-- @sync: b -->
apt install x
<!-- @end -->

### Windows
<!-- @sync: a -->
winget install x
<!-- @end -->

## Empty section

### Also empty
<!-- @sync: b -->
b only
<!-- @end -->
`;
  const out = outputs(compileSrc(t, src));
  assert.equal(out.a, '# Guide\n\n## Setup\n\n### Windows\n\nwinget install x\n');
  assert.equal(out.b, '# Guide\n\n## Setup\n\n### Linux\n\napt install x\n\n## Empty section\n\n### Also empty\n\nb only\n');
  assert.equal(out.c, '');
});

test('headings inside a block are visible only to that block\'s targets', (t) => {
  const src = `${fm()}## API
<!-- @sync: a -->
### Internal
secret detail
<!-- @end -->
<!-- @sync: b -->
public detail
<!-- @end -->
`;
  const out = outputs(compileSrc(t, src));
  assert.equal(out.a, '## API\n\n### Internal\n\nsecret detail\n');
  assert.equal(out.b, '## API\n\npublic detail\n');
});

test('untagged: omit drops and counts, all includes, error rejects', (t) => {
  const body = `# Title\nloose line\n\n<!-- @sync: a -->\ntagged\n<!-- @end -->\n`;
  const omit = compileSrc(t, fm() + body);
  assert.equal(outputs(omit).a, '# Title\n\ntagged\n');
  assert.equal(omit.stats.untaggedLines, 1);
  const all = outputs(compileSrc(t, fm('untagged: all\n') + body));
  assert.equal(all.a, '# Title\n\nloose line\n\ntagged\n');
  assert.equal(all.b, '# Title\n\nloose line\n');
  fails(t, fm('untagged: error\n') + body, 6, /untagged content/);
});

test('requires pulls dependency tags transitively for targets that matched', (t) => {
  const src = `${fm('groups:\n  api: [a]\n  types: [c]\nrequires:\n  b: [api]\n  api: [types]\n')}<!-- @sync: b -->
b-task
<!-- @end -->
<!-- @sync: api -->
api-spec
<!-- @end -->
<!-- @sync: types -->
type-defs
<!-- @end -->
<!-- @sync: api, !b -->
api-internal
<!-- @end -->
`;
  const out = outputs(compileSrc(t, src));
  assert.equal(out.b, 'b-task\n\napi-spec\n\ntype-defs\n');
  assert.equal(out.a, 'api-spec\n\ntype-defs\n\napi-internal\n');
  assert.equal(out.c, 'type-defs\n');
});

test('requires does not fire when the target matched no block through the tag', (t) => {
  const src = `${fm('groups:\n  api: [a]\nrequires:\n  b: [api]\n')}<!-- @sync: api -->
api-spec
<!-- @end -->
`;
  assert.equal(outputs(compileSrc(t, src)).b, '');
});

test('validation errors write zero output files', (t) => {
  const ws = workspace(t);
  const file = ws.write('x.ctx.md', `${fm()}<!-- @sync: a -->\nok\n<!-- @end -->\n<!-- @sync: nope -->\nx\n<!-- @end -->\n`);
  assert.throws(() => buildContext(file), /x\.ctx\.md:7: undeclared/);
  assert.equal(existsSync(ws.path('_ctx')), false);
});

test('requires[target] fires when the target matched only through a group; siblings without requires do not get it', (t) => {
  const src = `${fm('groups:\n  ui: [a, b]\nrequires:\n  a: [shared]\n', '[a, b, c, shared]')}<!-- @sync: ui -->
ui-block
<!-- @end -->
<!-- @sync: shared -->
shared-block
<!-- @end -->
`;
  const out = outputs(compileSrc(t, src));
  assert.equal(out.a, 'ui-block\n\nshared-block\n');
  assert.equal(out.b, 'ui-block\n');
});

test('an all-only preamble does not trigger requires[target]', (t) => {
  const src = `${fm('requires:\n  a: [shared]\n', '[a, b, shared]')}<!-- @preamble: all -->
rules
<!-- @end -->
<!-- @sync: shared -->
shared-block
<!-- @end -->
`;
  const out = outputs(compileSrc(t, src));
  assert.equal(out.a, 'rules\n');
  assert.equal(out.b, 'rules\n');
});
