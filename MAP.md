# Module map

`src/core/` is pure library code (no stdout, no `process.exit`) so the Paseo
plugin can import it directly. Pipeline: frontmatter -> parser (+includes) -> membership
-> optimize/render -> compiler (stats, budgets, write) -> diff.

| File | Role |
|------|------|
| `src/core/types.ts` | Public types, `SyncCtxError` (code, file, line). |
| `src/core/markdown.ts` | Fence and multi-line comment trackers, ATX heading parse/shift, slugify, directive-typo shape, inline-code helpers; GFM tables (O7): `splitTableRow` (escaped pipes, code spans), `parseGfmTable`, `findGfmTables`, `compactGfmTable` (re-parse-verified single-space padding + minimal delimiter). |
| `src/core/frontmatter.ts` | `splitFrontmatter`, strict YAML-subset parser, schema validation (targets, groups, requires cycles, budgets, `cache: {model, minTokens, basePrefixTokens}`); `CACHE_MIN_TOKENS`, `CACHE_MODEL_PRESETS`, `resolveCacheMinTokens` (O10a). |
| `src/core/includes.ts` | `@include` parsing, root/secret/symlink/size/depth/cycle checks, heading (ambiguity-checked) and line-range slicing, `path#symbol` for code files via `findCodeSymbols` (O4: overloads merged; fails closed on missing/ambiguous/incomplete), code-fence wrapping of non-Markdown includes; every result carries an `IncludeSpan` (raw lines, O12). |
| `src/core/outline.ts` | Pure, zero-dep structural outlines for `@include path:outline` (Markdown `- L7-22 Title`; TS/JS ES/CJS exports + `.d.ts` ambient decls; Python defs/classes/decorators/constants) with `L28-114` spans. `findCodeSymbols(text, ext)` returns `CodeSymbol`s (name, kind, start/end/docStart lines, signature) for reuse by `@include path#symbol`. JSX-, regex- and template-aware lexer; flags `incomplete` on unbalanced input. |
| `src/core/parser.ts` | Body walk: directives, scopes, heading stack, chunks; `parseExpr`; `resolveMembership` (requires fixpoint); `levelsMatch`. |
| `src/core/optimize.ts` | `estimateTokens`, `compactMarkdown` (GFM tables compacted, other `|` lines are prose), `renderTarget` (breadcrumbs, dedup, O12 contained-include pointers, block records). |
| `src/core/source.ts` | `loadSource`/`parseSource`: root + realpath(.native) confinement, 512 KiB cap, `sourceText` seam (unsaved buffers), `rawSha` (raw bytes) vs `sourceSha` (BOM/LF-normalized), transitive `dependencies`. |
| `src/core/inspect.ts` | `inspectContext`: every `@sync`/`@preamble` block outside fences (even empty) with depth, parentId, `targets[]` via `resolveMembership`+`levelsMatch` and directly-owned `tokens` (`directiveTokens`, O11); plus `dependencies`. |
| `src/core/audit.ts` | Zero-mutation diagnostics. `analyzeCachePrefix` (pure): preamble prefix tree (`all` -> subset -> per-target remainder), narrower-before-broader `@preamble` move suggestions, threshold advisor (hoist / `basePrefixTokens`). `auditContext`: per-block and per-`@include` tokens plus findings `WHOLE_FILE_HOTSPOT`, `DUPLICATE_CROSS_TARGET`, `UNUSED_GROUP`, `NOOP_EXCLUSION`, `DEAD_BLOCK`, `EMPTY_HEADING`, `LINE_RANGE_DRIFT` (vs previous `manifest.json`). Writes nothing. |
| `src/core/rewrite.ts` | `rewriteDirective`: pure one-line tag rewrite using parser's `OPEN`; keeps BOM/EOL/indent/spacing, `STALE_DIRECTIVE`/`DIRECTIVE_MISMATCH` guards, tag injection rejected. |
| `src/core/compiler.ts` | `compileContext` (in-memory; `compileWithInternals` shares parse/render state with audit; cache threshold precedence, `prefixBytes`, `preambleSha`, `lineRanges`), `buildContext` (atomic writes, stale cleanup, manifest last), `renameWithRetry`, `writeFileAtomic` (exported for the plugin). |
| `src/core/diff.ts` | `diffManifest`: per-target sha, content-anchored block matching (moved/modified/added/removed), heading-skeleton changes, resend/reopen cost. O3: `splitBlockUnits` (exact, `join('')`), `computeUnitEdits` (anchor-unique, <=50% changed, <75% tokens, sha256-verified), `applyUnitEdits`, `unitEditTokens`; `BlockDelta.unitEdits`. O10d: `TargetDelta.preambleChanged` when the baseline `preambleSha` differs. |
| `src/core/index.ts` | Public exports (`sync-ctx` and `sync-ctx/core`; both have `import` + `default` conditions). |
| `src/cli.ts` | Thin CLI: `build`/`check`/`diff`/`stats [--blocks] [--cache]`/`audit [--json]`, terse tables/JSON, exit codes; `diff` prints `[preamble changed — shared cache prefix invalidated]`. |
| `llms.txt` | Agent-discovery summary (capabilities, benchmarks, non-goals, commands). |
| `llms-full.txt` | Single-fetch complete reference for agents (frontmatter, includes, CLI, library API, plugin, security, figures); update with behaviour changes. |
| `CHANGELOG.md`, `CONTRIBUTING.md` | Release notes; dev setup, invariants and PR rules. |
| `examples/` | `multi-agent-team/`: runnable 4-target source with its included API document; passes `check --strict`. |
| `docs/demo.tape` | charmbracelet/vhs script for the stats -> edit -> diff demo (renders `docs/demo.gif` with vhs; the committed GIF is shown in the README quickstart; neither file is in the npm package). |
| `test/*.test.ts` | `node:test` suites; compiled to `dist-test/` by `tsconfig.test.json`. `test/fixtures/demo` is the README demo. |

Key invariants:
- A chunk never splits a code fence (directives/headings inside fences are inert), so
  per-chunk compaction cannot corrupt code.
- Block key = `<pre|body>:<heading path>#<ordinal>`; diffs match on key, compare on hash.
- Manifest holds hashes only (no text), no timestamps: rebuilding unchanged input is byte-identical. `lineRanges` is written only when a `:Lx-Ly` include exists.
- Diagnostics (`audit`, `stats --blocks/--cache`) never reorder or rewrite compiled text.

## Paseo plugin (`plugin/`)

Thin plugin (`paseo-plugin-sync-ctx`, Paseo `>=0.20.2`) that imports `sync-ctx/core` via `"sync-ctx": "file:.."`; no parsing lives here.
Paseo's bundler rejects modules outside `client/`, `server/`, `shared/`, so `plugin/.npmrc` sets `install-links=true` (real copy in `plugin/node_modules`, not a symlink); after changing the root library run root `npm run build` then `npm install` in `plugin/`.
`index.client.tsx` registers the client UI (React Native + `@getpaseo/plugin/client/ui` only). `shared/` = zod contracts + settings (imports only `zod`, `@getpaseo/plugin`).

| File | Role |
|------|------|
| `plugin/index.server.ts` | Registers settings, RPCs, `syncCtx.watch`, `agent.open.before`, `workspace.archive.after`; cleanup closes watchers. |
| `plugin/server/service.ts` | list/inspect/toggle/build/agentStatus/watch; `build` writes only a verified in-root `<dir>/_ctx`. |
| `plugin/server/sources.ts`, `discovery.ts` | Source allowlist: bounded `*.ctx.md` walk (depth 6, 100 files, no links/junctions); shape + discovery gate on every RPC. |
| `plugin/server/rewriteTx.ts` | Mutex, sha check, `rewriteDirective`, in-memory compile + membership proof, sha re-check, atomic swap. |
| `plugin/server/hooks.ts` | Pure, fail-open open hook: explicit `sync-ctx.slice` selection only, append-only, size cap, <=200 char notices. |
| `plugin/server/watcher.ts` | Ref-counted stat-polling hub per canonical root (no directory handles). |
| `plugin/server/baseline.ts` | In-memory per-agent injected baseline (written only by the hook). |
| `plugin/server/workspace.ts` | `WorkspaceResolver` seam + SDK resolver. |
| `plugin/index.client.tsx` | Registers the Explorer panel `sync-ctx`, Command Center item, `/sync-ctx`, composer slice picker, composer pill, settings screen. |
| `plugin/client/format.ts` | Pure helpers (query keys, token/line/pill labels, slice options, chip state from server `targets`/`pos`/`neg`, delta text, budget/cache labels); unit-tested. |
| `plugin/client/registry.ts` | Visible-surface registry: resolves a composer item's workspace (0.20.2 composers carry no ids) by composer identity, else a single visible workspace. |
| `plugin/client/data.ts` | TanStack Query hooks over the RPCs; `sync-ctx.watch` invalidates every `["sync-ctx", ws]` query. |
| `plugin/client/panel.tsx`, `blocks.tsx`, `preview.tsx` | Context Slicer panel: split when wide (>=640px measured), Blocks/Preview toggle when compact; server-confirmed tag toggles (stale -> refetch + banner); Build `_ctx/`. |
| `plugin/client/composer.tsx`, `pill.tsx`, `settings.tsx`, `atoms.tsx`, `styles.ts` | Slice `Select`, status pill + popover (copy delta, open panel), settings screen, themed RN atoms. |
| `plugin/test/` | `node --test` on `.ts` via `register.mjs` (extensionless import resolver). |

Paseo 0.20.2 notes: RPC names must match `^[a-z][a-z0-9._-]*$` (so `sync-ctx.toggle-block-tag`, not camelCase); the open request has no `capabilities` field; workspace descriptors have `archivingAt`, not `archivedAt`.
