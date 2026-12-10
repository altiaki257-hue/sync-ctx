# sync-ctx

[![CI](https://github.com/altiaki257-hue/sync-ctx/actions/workflows/ci.yml/badge.svg)](https://github.com/altiaki257-hue/sync-ctx/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node 24+](https://img.shields.io/badge/node-24%2B-brightgreen.svg)](package.json)
[![Zero runtime deps](https://img.shields.io/badge/runtime%20deps-0-brightgreen.svg)](package.json)

**Stop burning tokens on subagents:** compile one tagged spec into cache-aligned subagent briefs (prompt-cache eligible once the shared prefix clears the model minimum), with 48–95% fewer tokens in [our benchmarks](#agent-first-evaluation) (sliced briefs, outlines, library/plugin update deltas) and zero runtime deps.

You write one `team.ctx.md`:

```markdown
---
targets: [planner, coder]
---
<!-- @preamble: all -->
Answer in terse bullets. Never push or deploy. Cite `file:line`.
<!-- @end -->
<!-- @sync: planner -->
## Roadmap
Ship job priorities first, then multi-region failover.
<!-- @end -->
<!-- @sync: coder -->
## Build
Run `npm ci && npm test` before reporting.
<!-- @end -->
```

`sync-ctx build team.ctx.md` gives each agent only its own brief, with the shared preamble first and byte-identical:

<table>
<tr><th><code>_ctx/planner.md</code></th><th><code>_ctx/coder.md</code></th></tr>
<tr>
<td valign="top">

```markdown
Answer in terse bullets. Never push or deploy. Cite `file:line`.

<!-- sync-ctx planner b64c3a1a39b8 team.ctx.md -->

## Roadmap

Ship job priorities first, then multi-region failover.
```

</td>
<td valign="top">

```markdown
Answer in terse bullets. Never push or deploy. Cite `file:line`.

<!-- sync-ctx coder e423d332ab2a team.ctx.md -->

## Build

Run `npm ci && npm test` before reporting.
```

</td>
</tr>
</table>

## Quickstart

![Terminal demo on the multi-agent example: stats, build, a one-line edit, then a diff showing only the backend slice changed](docs/demo.gif)

Needs Node 24+. Save the source above as `team.ctx.md`, then:

```text
npx sync-ctx build team.ctx.md
npx sync-ctx stats team.ctx.md
```

Or install the CLI once with `npm install -g sync-ctx` and drop the `npx`.

For unreleased `main`, install from GitHub with `npm install -g github:altiaki257-hue/sync-ctx`; npm 12+ blocks git dependencies by default (`EALLOWGIT`), so add `--allow-git=all`.

## Works with any agent workflow

- **Claude Code, Codex, Cursor, LangGraph, custom orchestrators:** run `sync-ctx build team.ctx.md` and hand each agent `_ctx/<target>.md`, or import `sync-ctx/core` from JavaScript/TypeScript and compile in memory.
- **CI drift gate:** commit `_ctx/` and run `sync-ctx check team.ctx.md --strict --fail-stale`; exit code 3 means the outputs are missing or stale.
- **Paseo:** pick a slice and it is added to the agent's system prompt when the agent opens; edit tags in the Context Slicer panel; push changes with a 1-tap `Send delta`. See [Paseo plugin](#paseo-plugin).

## Agent-first evaluation

**What it does:** one tagged `.ctx.md` -> deterministic per-subagent slices (`_ctx/<target>.md`); a byte-identical shared `@preamble` for prompt-cache prefix hits with model-aware thresholds; `@include path:outline` (MD/TS/JS/Py) and `@include path#symbol`; block-level update deltas (`sync-ctx diff`), narrowed to sha256-verified unit edits in the library and the optional thin Paseo plugin (auto-injection and a 1-tap queued `Send delta`); a read-only `audit` for token hotspots.

**Measured on `main`, after 0.3.0** (estimated tokens; `npm test` prints the demo, outline and delta figures):
npm 0.3.0 still counts frontmatter and directive lines in `master`, so its `stats` shows a larger baseline and a higher saving than these figures until the next release.
- 4-agent demo brief (`test/fixtures/demo/team.ctx.md`): **47.7% fewer input tokens** (2,176 -> 1,137 tok) than sending every agent the whole source without its frontmatter and directive lines.
- Structural outline (`@include src/core/compiler.ts:outline`): **92.2% fewer tokens** (4,096 -> 320 tok).
- Exact symbol slice (`@include src/core/compiler.ts#buildContext`): **87.6% fewer tokens** (4,096 -> 506 tok, byte-exact verbatim leaf; `stats --no-header`).
- Mid-flight 1-bullet edit in a 913-tok block (`Send delta`, or `diffManifest` with a baseline that keeps block text): **95.4% fewer delta tokens** (913 -> 42 tok, sha256-verified unit edits). `sync-ctx diff` resends the whole changed block.
- Overhead: 0 runtime npm dependencies in `sync-ctx/core`; 0 idle tokens and 0 MCP tool schemas added to Paseo agents (unselected agents are untouched).
- Safety/tests: 279 passing automated tests (205 core/CLI + 74 plugin); CI on Ubuntu + Windows (Node 24); fail-closed path/ADS/8.3/symlink/secret/size boundaries ([SECURITY.md](SECURITY.md)).

**Worth adding if:** you dispatch 2+ subagents/lanes sharing overlapping rules/specs/contracts, want shared prompt-cache prefixes without rewriting briefs N times, or want minimal mid-flight delta updates instead of resending full docs.

**Skip if:** you only run single isolated agents, or you want project-wide RAG/memory/chat-history recovery (use `Contextualise`, `Memorise`, or `Context Mode`; sync-ctx composes alongside them and does not duplicate them).

Docs: [llms.txt](llms.txt) | [llms-full.txt](llms-full.txt) | [examples/multi-agent-team/](examples/multi-agent-team/) | [CHANGELOG.md](CHANGELOG.md) | [CONTRIBUTING.md](CONTRIBUTING.md) | [MAP.md](MAP.md) | [SECURITY.md](SECURITY.md) | [plugin/OVERVIEW.md](plugin/OVERVIEW.md)

## How sync-ctx compares

| | Manual copy-paste | Full-doc broadcast | RAG/memory plugins | `sync-ctx` |
|---|---|---|---|---|
| Token cost | Depends on how carefully you trim | Every agent pays for the whole document | Depends on what is retrieved | Each agent gets only its tagged blocks |
| Cache prefix sharing | Breaks when hand-written openings differ | Shared if the document comes first | Varies with the retrieved text | Byte-identical `@preamble` first |
| Mid-flight updates | Rewrite and resend by hand | Resend the document | Picked up on a later retrieval | Changed blocks, or verified unit edits (plugin/library) |
| Zero-loss determinism | Can drop or drift | Complete, no slicing | Selection is by relevance, so a rule can be missed | Explicit tags, byte-identical rebuilds, fenced code untouched |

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
cache: { model: opus-5.5, basePrefixTokens: 900 }  # or minTokens: 2048; optional
---

<!-- @preamble: all -->
## Shared rules                         (emitted first, byte-identical => prompt-cache prefix)
<!-- @end -->

## API
<!-- @sync: impl, reviewer -->
@include docs/api.md#Endpoints          (heading subtree; also path, or path:L10-L40)
@include src/core/compiler.ts:outline  (~100-350 token outline with line numbers: .md/.mdx headings, TS/JS exports, .py defs)
@include src/core/compiler.ts#compileContext  (one TS/JS/Py symbol with its doc comment, fenced, with its line span)
<!-- @sync: !reviewer -->
Nested blocks intersect with the parent; `!x` excludes.
<!-- @end -->
<!-- @end -->
```

Rules: directives must sit alone on a line; anything inside ``` / ~~~ fences is
literal. Unknown keys/tags, unclosed blocks or fences, stray `@end`, nested
`@preamble`, and unsafe includes fail with `file:line` and write nothing.

`cache` sets the prompt-cache threshold used for `cacheEligible`: `model` picks a
preset minimum cacheable prefix (e.g. `opus-5.5` = 512 tokens), `minTokens` overrides it,
and `basePrefixTokens` counts stable content (system prompt, tools) that precedes the
slice in the cached prefix. Default: 1024 tokens, no base prefix. Unknown models fail.

Includes are confined to `--root` (default: the source's directory): no absolute,
UNC, `..`-escaping or symlink-escaping paths; no `.env*`, `*.key`, `*.pem`, `*.p12`, `*.pfx`,
`id_rsa`, `id_ed25519`, `id_ecdsa`, `id_dsa`, `.npmrc`, `.netrc`, `settings.local.json`,
`credentials*`, `.git/**`; max 512 KiB per file, depth 8, no cycles.

## Output optimizations

- Preamble first, then a compact header `<!-- sync-ctx coder <12hex> team.ctx.md -->`
  (target, content sha, source), then the body, so targets with the same preamble share
  a cacheable prefix.
- Ancestor headings are kept as breadcrumbs; headings with no included content vanish.
- Repeated blocks (>= 80 chars), and blocks already contained in an earlier `@include`
  slice, are emitted once per target; later copies become a short pointer.
- Compaction strips HTML comments, trailing spaces and extra blank lines outside
  fenced code, and pads GFM table cells to single spaces with a minimal delimiter row
  (re-parsed to verify the table is unchanged); fenced code is left byte-for-byte.
- Changed blocks in a delta are sent as unit-level edits (paragraphs, list items, code
  fences) only when applying them to the old block is sha256-verified to reproduce the
  new block and they are clearly smaller; otherwise the whole block is sent. This needs
  the old block text, which `manifest.json` does not store: it applies to the Paseo plugin
  and to `diffManifest` with a text-carrying baseline, not to `sync-ctx diff`.

## CLI

```text
sync-ctx build team.ctx.md            # write _ctx/<target>.md + manifest.json
sync-ctx check team.ctx.md --strict   # validate; warnings fail; reports fresh/stale
sync-ctx check team.ctx.md --fail-stale  # exit 3 when _ctx/ outputs are missing or stale
sync-ctx diff  team.ctx.md --json     # block deltas vs _ctx/manifest.json
sync-ctx stats team.ctx.md            # tokens, cache prefix, dedup, budgets
sync-ctx stats team.ctx.md --blocks   # + per-block and per-@include token tables
sync-ctx stats team.ctx.md --cache    # + preamble prefix tree, move suggestions, threshold advisor
sync-ctx audit team.ctx.md            # read-only: hotspots, duplicates, unused groups, dead blocks, :Lx-Ly drift
  --out <dir> --root <dir> --json --no-compact --no-header --strict --relax-budgets
```

npm 0.3.0 still counts frontmatter and directive lines in `master`, so its `stats` shows a larger baseline and a higher saving than these figures until the next release.

```text
$ sync-ctx stats test/fixtures/demo/team.ctx.md
target    tok  blocks  prefix  ratio  dedup  budget
planner   253       3      78  31%        0  s4000
...
master 544 tok x4 -> 1137 tok, saved 1039 (47.7%) | cache prefix 78 tok (below 1024 min) | dedup 0 | untagged 2
```

The [multi-agent example](examples/multi-agent-team/) sets `cache: { model: opus-5.5, basePrefixTokens: 3000 }`.
Its cache line **includes an assumed (not measured) 3000-token harness prefix**; the 83-token preamble
alone is below the model's 512 minimum:

```text
$ sync-ctx stats examples/multi-agent-team/team.ctx.md
target    tok  blocks  prefix  ratio  dedup  budget
planner   225       3      83  37%        0  s800/h1500
...
master 523 tok x4 -> 1305 tok, saved 787 (37.6%) | cache prefix 83 tok + base 3000 (eligible) | dedup 0 | untagged 0
```

Exit codes: 0 ok, 1 compile/IO error (stderr `error: file:line: ...`), 2 usage, 3 stale
outputs (`check --fail-stale`). `audit` exits 0 unless the source cannot compile.

The cache prefix figure is the split the API sees (shared preamble plus `basePrefixTokens`
against the active threshold); whether a provider actually caches it depends on how the
prompt is assembled.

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
npm install -g sync-ctx          # CLI
npx sync-ctx stats <file>        # CLI without installing
```

For unreleased `main`, the CLI also installs from `github:altiaki257-hue/sync-ctx`; npm 12+ blocks git dependencies by default (`EALLOWGIT`), so add `--allow-git=all`.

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
