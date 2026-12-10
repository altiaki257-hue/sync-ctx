export * from './types.js';
export { CACHE_MODEL_PRESETS, TARGET_ID, parseFrontmatter, resolveCacheMinTokens, splitFrontmatter } from './frontmatter.js';
export {
  MAX_INCLUDE_BYTES,
  MAX_INCLUDE_DEPTH,
  fenceCode,
  findHeadingSlice,
  isSecretPath,
  parseIncludeSpec,
  resolveInclude,
  resolveSafePath,
} from './includes.js';
export type { IncludeSpan } from './includes.js';
export { OUTLINE_EXTENSIONS, findCodeSymbols, outlineSource } from './outline.js';
export type { CodeSymbol, CodeSymbolKind, CodeSymbols } from './outline.js';
export { levelsMatch, parseBody, parseExpr, resolveMembership } from './parser.js';
export { directiveTokens, inspectContext } from './inspect.js';
export { HOTSPOT_TOKENS, analyzeCachePrefix, auditContext } from './audit.js';
export type {
  AuditBlock,
  AuditCode,
  AuditFinding,
  AuditInclude,
  AuditOptions,
  AuditResult,
  CacheAdvisor,
  CacheAnalysis,
  CacheMoveSuggestion,
  CachePrefixInput,
  CacheTier,
  PreambleBlock,
  PrefixTarget,
} from './audit.js';
export { rewriteDirective } from './rewrite.js';
export type { DirectiveEdit } from './rewrite.js';
export type { Chunk, Expr, HeadingNode, Membership, ParsedDoc } from './parser.js';
export { DEDUP_MIN_CHARS, compactMarkdown, estimateTokens, renderTarget, sha256 } from './optimize.js';
export {
  CommentTracker,
  DIRECTIVE_TYPO,
  FenceTracker,
  compactGfmTable,
  findGfmTables,
  parseGfmTable,
  parseHeading,
  shiftHeadings,
  slugify,
  splitTableRow,
} from './markdown.js';
export type { GfmTable, TableAlign } from './markdown.js';
export {
  CACHE_MIN_TOKENS,
  MANIFEST_FILE,
  buildContext,
  compileContext,
  createManifest,
  defaultOutDir,
  headerLine,
  readManifest,
  renameWithRetry,
  writeFileAtomic,
} from './compiler.js';
export type { BuildResult } from './compiler.js';
export { applyUnitEdits, computeUnitEdits, diffManifest, diffStructure, matchBlocks, splitBlockUnits, unitEditTokens } from './diff.js';
export type { BlockDelta, DiffOptions, DiffResult, TargetDelta, TargetStatus, UnitEdit } from './diff.js';
