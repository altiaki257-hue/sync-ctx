# Changelog

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

## 0.3.1 - 2026-12-11

### Changed
- README opens with a worked example, quickstart and supported workflows; evaluation details moved below.
- The multi-agent example assumes a 3000-token harness prefix (`cache.basePrefixTokens`, not measured),
  so its shared prefix counts as cache-eligible.
- The `stats` baseline (`masterTokens`) no longer counts frontmatter or `@sync`/`@preamble`/`@end`
  directive lines. No agent receives them, and counting them let extra config raise the saving without
  any better slicing. Savings figures are therefore lower, and tiny sources can show negative savings
  because the generated headers outweigh what slicing removes. Rebuilding unchanged input changes the
  stats in `_ctx/manifest.json` (freshness checks are unaffected).

## [0.3.0] - 2026-12-10

### Added
- `@include path#symbol` for one TS/JS/Python symbol.
- Verified unit-level deltas: Send delta, Copy delta and library baselines carry only the changed
  paragraphs, list items or fences when that rebuilds the new block exactly.
- Frontmatter `cache` with model presets and `basePrefixTokens`; `prefixBytes` per target.
- `sync-ctx audit`, `stats --blocks` and `stats --cache`.
- `check --fail-stale` (exit code 3).
- GFM table compaction, re-parsed to verify the table is unchanged.
- Pointers for blocks already contained in an earlier `@include` slice.
- Paseo plugin: per-block token badges, hotspot and compile warnings.

### Changed
- Paseo plugin: the open hook says why a selected slice was not injected, and removes stale slices.
- Fenced code includes are verbatim leaves.

### Fixed
- Zero-loss hardening of comment handling, includes, per-target rendering, heading re-emission,
  outlines, delta framing and output freshness checks.
- SSH private key names, `.npmrc`, `.netrc` and `*.pfx` are blocked from `@include`.
- Paseo plugin: panel and watch errors no longer show absolute host paths.

## [0.2.0] - 2026-12-10

Initial public release.

### Added
- Core library and CLI (`build`, `check`, `diff`, `stats`): tagged sources, groups, `requires`,
  `@include` (whole file, heading, line range, `:outline`), budgets, manifest and block deltas.
- Paseo plugin: Context Slicer panel, slice picker, composer pill, auto-injection and Send delta.
- MIT license and security policy.
