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
  /** Minimum shared prefix for `cacheEligible`. Default 1024 (smallest Anthropic prompt-cache prefix). */
  cacheMinTokens?: number;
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
}

export interface CompileStats {
  targets: number;
  masterTokens: number;
  totalTokens: number;
  tokensSaved: number;
  savingsPct: number;
  sharedPrefixTokens: number;
  cachePrefixRatio: number;
  cacheEligible: boolean;
  dedupedBlocks: number;
  untaggedLines: number;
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
