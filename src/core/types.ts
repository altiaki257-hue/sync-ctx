export type UntaggedMode = 'omit' | 'all' | 'error';

export interface Budget {
  soft?: number;
  hard?: number;
  /** 1-based source line of the budget entry, for error messages. */
  line?: number;
}

export interface Frontmatter {
  targets: string[];
  groups: Record<string, string[]>;
  requires: Record<string, string[]>;
  untagged: UntaggedMode;
  compact: boolean;
  header: boolean;
  budgets: { default?: Budget; targets: Record<string, Budget> };
  /** Present only when the frontmatter declares `cache`. */
  cache?: CacheConfig;
}

/** Prompt-cache threshold settings (frontmatter `cache:` or `CompileOptions.cache`). */
export interface CacheConfig {
  /** Key of `CACHE_MODEL_PRESETS`; selects the model's minimum cacheable prefix. */
  model?: string;
  /** Explicit minimum cacheable prefix in tokens; wins over `model`. */
  minTokens?: number;
  /** Tokens of stable content (system prompt, tools) that precede this file in the cached prefix. */
  basePrefixTokens?: number;
}

/** Returns a token count for `text`; must be deterministic for stable manifests. */
export type Tokenizer = (text: string) => number;

export interface CompileOptions {
  /** Security boundary for the source and every `@include`. Default: the source file's directory. */
  root?: string;
  /** Overrides frontmatter `compact`. */
  compact?: boolean;
  /** Overrides frontmatter `header`. */
  header?: boolean;
  /** Turn every warning (soft budget, empty target) into a compile error. */
  strict?: boolean;
  /** Downgrade hard-budget overruns to warnings. */
  relaxBudgets?: boolean;
  /** When set, only these targets fail on a hard-budget overrun; the rest only warn (unless `strict`). */
  budgetTargets?: string[];
  tokenizer?: Tokenizer;
  /** Minimum shared prefix for `cacheEligible`; wins over `cache` and frontmatter. Default `CACHE_MIN_TOKENS` (1024). */
  cacheMinTokens?: number;
  /** Overrides frontmatter `cache` field by field. */
  cache?: CacheConfig;
  /** Cap on cumulative bytes of all expanded includes. Default 2 MiB. */
  maxTotalExpandedBytes?: number;
  /**
   * Source text to compile instead of reading `sourcePath` (unsaved editor buffers). `sourcePath` must still
   * exist inside `root`: it fixes the root check and the base directory for relative `@include`s.
   */
  sourceText?: string;
}

export interface BuildOptions extends CompileOptions {
  /** Default: `<dir-of-source>/_ctx`. */
  outDir?: string;
}

export interface Diagnostic {
  code: string;
  message: string;
  target?: string;
  line?: number;
}

export type Section = 'preamble' | 'body';

export interface BlockRecord {
  /** Stable identity across edits: `<pre|body>:<heading path>#<ordinal>`. */
  key: string;
  hash: string;
  tokens: number;
  text: string;
  section: Section;
  line: number;
}

export interface TargetOutput {
  target: string;
  file: string;
  content: string;
  /** sha256 of the content without the generated header. */
  sha: string;
  tokens: number;
  blocks: BlockRecord[];
  sharedPrefixTokens: number;
  cachePrefixRatio: number;
  cacheEligible: boolean;
  dedupedBlocks: number;
  budget?: Budget;
  /** Rendered heading lines in output order (the target's heading skeleton). */
  structure: string[];
  /** sha256 of `structure.join('\n')`. */
  structureSha: string;
  /** Exact UTF-8 bytes of the leading preamble pieces shared with at least one other target; 0 when none. */
  prefixBytes: number;
  /** sha256 of the target's rendered preamble text (`''` when it has none). */
  preambleSha: string;
}

export interface CompileStats {
  targets: number;
  /** Full-broadcast baseline per target: the source body with includes expanded, without frontmatter or directive lines. */
  masterTokens: number;
  totalTokens: number;
  tokensSaved: number;
  savingsPct: number;
  sharedPrefixTokens: number;
  cachePrefixRatio: number;
  cacheEligible: boolean;
  dedupedBlocks: number;
  untaggedLines: number;
  /** Active `cacheEligible` threshold after options/frontmatter/preset precedence. */
  cacheMinTokens: number;
  /** Stable tokens assumed to precede every target's prefix (counted toward `cacheEligible`). */
  basePrefixTokens: number;
}

/** One `@include path:Lx-Ly` expansion, for drift detection across builds. */
export interface LineRangeRecord {
  /** Root-relative POSIX path of the included file. */
  file: string;
  startLine: number;
  endLine: number;
  /** sha256 of the raw (LF-normalized) sliced lines joined by LF. */
  hash: string;
  /** 1-based line of the `@include` directive in the file that contains it. */
  sourceLine: number;
}

export interface CompileResult {
  sourcePath: string;
  /** Source path relative to root, POSIX separators. */
  source: string;
  root: string;
  /** sha256 of the raw UTF-8 bytes, before BOM stripping and newline normalization; exact optimistic-concurrency guard. */
  rawSha: string;
  /** sha256 of the BOM-stripped, LF-normalized text. */
  sourceSha: string;
  /** Root-relative POSIX paths: the source plus every transitively `@include`d file, sorted. */
  dependencies: string[];
  frontmatter: Frontmatter;
  targets: TargetOutput[];
  stats: CompileStats;
  warnings: Diagnostic[];
  /** Every `:Lx-Ly` include, in expansion order; absent when there are none. */
  lineRanges?: LineRangeRecord[];
}

export interface DirectiveInfo {
  /** `d:<openLine>`: deterministic for a given text. */
  id: string;
  kind: 'preamble' | 'sync';
  /** 1-based source lines of the opening directive and its `@end`. */
  openLine: number;
  endLine: number;
  /** Trimmed opening line, valid as `expectRaw` for `rewriteDirective`. */
  raw: string;
  pos: string[];
  neg: string[];
  /** Number of enclosing blocks (0 = top level). */
  depth: number;
  parentId: string | null;
  /** Targets (declared order) that receive content under this block, including every enclosing block's expression. */
  targets: string[];
  /**
   * Tokens of the content this block owns directly (headings and chunks whose innermost block it is; nested
   * blocks count toward their own entry), rendered as compile would (`compact` honored).
   */
  tokens: number;
}

export interface InspectResult {
  sourcePath: string;
  source: string;
  root: string;
  rawSha: string;
  sourceSha: string;
  frontmatter: Frontmatter;
  directives: DirectiveInfo[];
  dependencies: string[];
  untaggedLines: number;
}

export interface ManifestBlock {
  key: string;
  hash: string;
  tokens: number;
  /** Block text; never written to disk, only attached to in-memory baselines so deltas can carry `previousText`. */
  text?: string;
}

export interface ManifestTarget {
  file: string;
  sha: string;
  tokens: number;
  blocks: ManifestBlock[];
  /** Absent in manifests written before v0.3. */
  structure?: string[];
  structureSha?: string;
  /** Absent in manifests written before v0.3c. */
  prefixBytes?: number;
  preambleSha?: string;
}

/** A block whose exact content reappears under a different heading path. */
export interface MovedBlock {
  fromKey: string;
  toKey: string;
  hash: string;
  tokens: number;
}

export interface HeadingChange {
  kind: 'level' | 'renamed' | 'added' | 'removed' | 'reordered';
  before?: string;
  after?: string;
}

export interface Manifest {
  version: 1;
  source: string;
  sourceSha: string;
  targets: Record<string, ManifestTarget>;
  stats: CompileStats;
  /** Written only when the source has `:Lx-Ly` includes. */
  lineRanges?: LineRangeRecord[];
}

export class SyncCtxError extends Error {
  readonly code: string;
  readonly file: string | undefined;
  readonly line: number | undefined;
  readonly detail: string;

  constructor(code: string, detail: string, file?: string, line?: number) {
    super(file ? `${file}${line ? `:${line}` : ''}: ${detail}` : detail);
    this.name = 'SyncCtxError';
    this.code = code;
    this.file = file;
    this.line = line;
    this.detail = detail;
  }
}
