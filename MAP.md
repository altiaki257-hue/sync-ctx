# Module map

`src/core/` is pure library code (no stdout, no `process.exit`) so the Phase 2 Paseo
plugin can import it directly. Pipeline: frontmatter -> parser (+includes) -> membership
-> optimize/render -> compiler (stats, budgets, write) -> diff.

| File | Role |
|------|------|
| `src/core/types.ts` | Public types, `SyncCtxError` (code, file, line). |
| `src/core/markdown.ts` | Fence tracker, ATX heading parse, slugify, table/inline-code helpers. |
| `src/core/frontmatter.ts` | `splitFrontmatter`, strict YAML-subset parser, schema validation (targets, groups, requires cycles, budgets). |
| `src/core/includes.ts` | `@include` parsing, root/secret/symlink/size/depth/cycle checks, heading and line-range slicing. |
| `src/core/parser.ts` | Body walk: directives, scopes, heading stack, chunks; `parseExpr`; `resolveMembership` (requires fixpoint); `levelsMatch`. |
| `src/core/optimize.ts` | `estimateTokens`, `compactMarkdown`, `renderTarget` (breadcrumbs, dedup, block records). |
| `src/core/source.ts` | `loadSource`/`parseSource`: root + realpath(.native) confinement, 512 KiB cap, `sourceText` seam (unsaved buffers), `rawSha` (raw bytes) vs `sourceSha` (BOM/LF-normalized), transitive `dependencies`. |
| `src/core/inspect.ts` | `inspectContext`: every `@sync`/`@preamble` block outside fences (even empty) with depth, parentId and `targets[]` via `resolveMembership`+`levelsMatch`; plus `dependencies`. |
| `src/core/rewrite.ts` | `rewriteDirective`: pure one-line tag rewrite using parser's `OPEN`; keeps BOM/EOL/indent/spacing, `STALE_DIRECTIVE`/`DIRECTIVE_MISMATCH` guards, tag injection rejected. |
| `src/core/compiler.ts` | `compileContext` (in-memory), `buildContext` (atomic writes, stale cleanup, manifest last), `renameWithRetry`, `writeFileAtomic` (exported for the plugin). |
| `src/core/diff.ts` | `diffManifest`: per-target sha, then per-block key/hash deltas. |
| `src/core/index.ts` | Public exports (`sync-ctx` and `sync-ctx/core`; both have `import` + `default` conditions). |
| `src/cli.ts` | Thin CLI: arg parsing, terse tables/JSON, exit codes. |
| `test/*.test.ts` | `node:test` suites; compiled to `dist-test/` by `tsconfig.test.json`. `test/fixtures/demo` is the README demo. |

Key invariants:
- A chunk never splits a code fence (directives/headings inside fences are inert), so
  per-chunk compaction cannot corrupt code.
- Block key = `<pre|body>:<heading path>#<ordinal>`; diffs match on key, compare on hash.
- Manifest holds hashes only (no text), no timestamps: rebuilding unchanged input is byte-identical.
