export * from './types.js';
export { TARGET_ID, parseFrontmatter, splitFrontmatter } from './frontmatter.js';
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
export { OUTLINE_EXTENSIONS, findCodeSymbols, outlineSource } from './outline.js';
export type { CodeSymbol, CodeSymbolKind, CodeSymbols } from './outline.js';
export { levelsMatch, parseBody, parseExpr, resolveMembership } from './parser.js';
export { inspectContext } from './inspect.js';
export { rewriteDirective } from './rewrite.js';
export type { DirectiveEdit } from './rewrite.js';
export type { Chunk, Expr, HeadingNode, Membership, ParsedDoc } from './parser.js';
export { DEDUP_MIN_CHARS, compactMarkdown, estimateTokens, renderTarget, sha256 } from './optimize.js';
export { CommentTracker, DIRECTIVE_TYPO, FenceTracker, parseHeading, shiftHeadings, slugify } from './markdown.js';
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
export { diffManifest, diffStructure, matchBlocks } from './diff.js';
export type { BlockDelta, DiffOptions, DiffResult, TargetDelta, TargetStatus } from './diff.js';
