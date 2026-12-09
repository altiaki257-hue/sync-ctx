# sync-ctx

Compile one tagged Markdown source (`*.ctx.md`) into per-subagent context files
(`_ctx/<target>.md`), a manifest, and block-level update deltas. Zero runtime
dependencies; Node 24+.

## Agent-first evaluation

**What it does:** one tagged `.ctx.md` -> deterministic per-subagent slices (`_ctx/<target>.md`); a byte-identical shared `@preamble` for prompt-cache prefix hits; `@include path:outline` (MD/TS/JS/Py); block-level update deltas (CLI + optional thin Paseo plugin with auto-injection and a 1-tap queued `Send delta`).

**Measured (reproducible via `npm test`):**
- 4-agent demo brief (`test/fixtures/demo/team.ctx.md`): **61.4% fewer input tokens** (3,928 -> 1,517 tok).
- Structural outline (`@include src/core/compiler.ts:outline`): **92.0% fewer tokens** (3,635 -> 290 tok).
- Overhead: 0 runtime npm dependencies in `sync-ctx/core`; 0 idle tokens and 0 MCP tool schemas added to Paseo agents (unselected agents are untouched).
- Safety/tests: 158 automated tests (117 core/CLI + 41 plugin); CI on Ubuntu + Windows (Node 24); fail-closed path/ADS/8.3/symlink/secret/size boundaries ([SECURITY.md](SECURITY.md)).

**Worth adding if:** you dispatch 2+ subagents/lanes sharing overlapping rules/specs/contracts, want shared prompt-cache prefixes without rewriting briefs N times, or want minimal mid-flight delta updates instead of resending full docs.

**Skip if:** you only run single isolated agents, or you want project-wide RAG/memory/chat-history recovery (use `Contextualise`, `Memorise`, or `Context Mode`; sync-ctx composes alongside them and does not duplicate them).

Docs: [llms.txt](llms.txt) | [MAP.md](MAP.md) | [SECURITY.md](SECURITY.md) | [plugin/OVERVIEW.md](plugin/OVERVIEW.md)

## Source syntax

```markdown
---
targets: [planner, coder, reviewer]   # required, ids: [a-z0-9][a-z0-9_-]*, "all" reserved
groups:
  impl: [coder]                       # group -> targets
requires:
  coder: [impl]                       # matched via coder => also receive impl blocks (transitive)
untagged: omit                        # omit | all | error
compact: true                         # lossless compaction (default true)
header: true                          # 1-line generated header (default true)
budgets:
  default: 4000                       # bare number = soft (warn)
  coder: { soft: 3000, hard: 6000 }   # hard fails the build unless --relax-budgets
---

<!-- @preamble: all -->
## Shared rules                         (emitted first, byte-identical => prompt-cache prefix)
<!-- @end -->

## API
<!-- @sync: impl, reviewer -->
@include docs/api.md#Endpoints          (heading subtree; also path, or path:L10-L40)
@include src/core/compiler.ts:outline  (~100-250 token outline with line numbers: .md/.mdx headings, TS/JS exports, .py defs)
<!-- @sync: !reviewer -->
Nested blocks intersect with the parent; `!x` excludes.
<!-- @end -->
<!-- @end -->
```

Rules: directives must sit alone on a line; anything inside ``` / ~~~ fences is
literal. Unknown keys/tags, unclosed blocks or fences, stray `@end`, nested
`@preamble`, and unsafe includes fail with `file:line` and write nothing.

Includes are confined to `--root` (default: the source's directory): no absolute,
UNC, `..`-escaping or symlink-escaping paths; no `.env*`, `*.key`, `*.pem`, `*.p12`,
`settings.local.json`, `credentials*`, `.git/**`; max 512 KiB per file, depth 8, no cycles.

## Output optimizations

- Preamble first, then a header `<!-- sync-ctx: target=coder sha=<12hex> src=team.ctx.md -->`,
  then the body, so targets with the same preamble share a cacheable prefix.
- Ancestor headings are kept as breadcrumbs; headings with no included content vanish.
- Repeated blocks (>= 80 chars) and repeated `@include` slices are emitted once per target.
- Compaction strips HTML comments, trailing spaces and extra blank lines outside
  fenced code; code fences and table rows are left byte-for-byte.

## CLI

```text
sync-ctx build team.ctx.md            # write _ctx/<target>.md + manifest.json
sync-ctx check team.ctx.md --strict   # validate; warnings fail; reports fresh/stale
sync-ctx diff  team.ctx.md --json     # block deltas vs _ctx/manifest.json
sync-ctx stats team.ctx.md            # tokens, cache prefix, dedup, budgets
  --out <dir> --root <dir> --json --no-compact --no-header --strict --relax-budgets
```

```text
$ sync-ctx stats test/fixtures/demo/team.ctx.md
target    tok  blocks  prefix  ratio  dedup  budget
planner   299       3      89  30%        0  s4000
...
master 982 tok x4 -> 1517 tok, saved 2411 (61.4%) | cache prefix 89 tok (below 1024 min) | dedup 0 | untagged 2
```

Exit codes: 0 ok, 1 compile/IO error (stderr `error: file:line: ...`), 2 usage.

## Library

```ts
import { compileContext, buildContext, diffManifest, readManifest } from 'sync-ctx/core';

const result = compileContext('team.ctx.md', { tokenizer: (s) => myCount(s) });
const built = buildContext('team.ctx.md', { outDir: '_ctx' }); // built.diff = delta vs previous manifest
```

## Paseo plugin

`plugin/` is a Paseo plugin (Paseo 0.20.2+) with a Context Slicer panel, a slice
picker and a composer pill. The pill shows when an agent's slice is stale and offers
**Send delta**, which queues the changed blocks to that agent without interrupting
its running turn. See [`plugin/OVERVIEW.md`](plugin/OVERVIEW.md) and
[`SECURITY.md`](SECURITY.md).

One-command install:

```text
paseo plugin add github:altiaki257-hue/sync-ctx:plugin
npm install -g github:altiaki257-hue/sync-ctx          # CLI
npx github:altiaki257-hue/sync-ctx stats <file>        # CLI without installing
```

npm 12+ blocks git dependencies by default (`EALLOWGIT`); add `--allow-git=all` to the npm/npx commands above.

Local clone setup (contributors):

```text
npm install && npm run build
cd plugin && npm install
paseo plugin install /absolute/path/to/sync-ctx/plugin
```

After rebuilding the core library, refresh the plugin's copy:

```text
rm -rf plugin/node_modules/sync-ctx && npm install   # run inside plugin/
paseo plugin reload sync-ctx
```

## Develop

```text
npm install && npm run typecheck && npm test
```

License: [MIT](LICENSE).
