import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import {
  SyncCtxError,
  type BuildOptions,
  type CompileOptions,
  type CompileResult,
  type Diagnostic,
  type Manifest,
  type TargetOutput,
  type Tokenizer,
} from './types.js';
import { levelsMatch, resolveMembership, type Membership } from './parser.js';
import { parseSource, type ParsedSource } from './source.js';
import { commonLeadingPieces, estimateTokens, renderTarget, sha256, type RenderedTarget } from './optimize.js';
import { diffManifest, type DiffResult } from './diff.js';
import { resolveCacheMinTokens, splitFrontmatter } from './frontmatter.js';

export { CACHE_MIN_TOKENS, CACHE_MODEL_PRESETS, resolveCacheMinTokens } from './frontmatter.js';
export const MANIFEST_FILE = 'manifest.json';

const round = (n: number, digits: number): number => Math.round(n * 10 ** digits) / 10 ** digits;

export function headerLine(target: string, sha: string, source: string): string {
  return `<!-- sync-ctx ${target} ${sha.slice(0, 12)} ${source} -->`;
}

/** Parse/render state behind a `CompileResult`, shared with `auditContext` so it never re-parses. */
export interface CompileInternals {
  parsed: ParsedSource;
  members: Map<string, Membership>;
  /** Parallel to `frontmatter.targets`. */
  rendered: RenderedTarget[];
  compact: boolean;
  tokenizer: Tokenizer;
}

const checkCacheOption = (name: string, v: number | undefined): void => {
  if (v !== undefined && (!Number.isSafeInteger(v) || v < 0)) {
    throw new SyncCtxError('CACHE_OPTION', `${name} must be a non-negative integer, got ${String(v)}`);
  }
};

/** Pure in-memory compile; throws SyncCtxError (with file:line) on any validation failure. */
export function compileContext(sourcePath: string, options: CompileOptions = {}): CompileResult {
  return compileWithInternals(sourcePath, options).result;
}

export function compileWithInternals(sourcePath: string, options: CompileOptions = {}): { result: CompileResult; internals: CompileInternals } {
  const tokenizer = options.tokenizer ?? estimateTokens;
  checkCacheOption('cacheMinTokens', options.cacheMinTokens);
  checkCacheOption('cache.minTokens', options.cache?.minTokens);
  checkCacheOption('cache.basePrefixTokens', options.cache?.basePrefixTokens);
  const parsed = parseSource(sourcePath, options);
  const { file, srcReal, rootReal, rawSha, text, sourceSha, frontmatter: fm, doc, dependencies } = parsed;
  const oc = options.cache;
  const cacheMin =
    options.cacheMinTokens ??
    oc?.minTokens ??
    (oc?.model !== undefined ? resolveCacheMinTokens(oc.model) : undefined) ??
    fm.cache?.minTokens ??
    resolveCacheMinTokens(fm.cache?.model);
  const basePrefix = oc?.basePrefixTokens ?? fm.cache?.basePrefixTokens ?? 0;
  const members = resolveMembership(doc, fm);
  const compact = options.compact ?? fm.compact;
  const header = options.header ?? fm.header;

  const rendered = fm.targets.map((t) => renderTarget(doc, members.get(t)!, fm.untagged === 'all', { compact, tokenizer }));
  const targets: TargetOutput[] = fm.targets.map((target, i) => {
    const r = rendered[i]!;
    const pre = r.preamble.join('\n\n');
    const bodyText = r.body.join('\n\n');
    const sha = sha256([pre, bodyText].filter(Boolean).join('\n\n'));
    // The header sits after the preamble so targets sharing a preamble keep a byte-identical cacheable prefix.
    const parts = [pre, header ? headerLine(target, sha, file) : '', bodyText].filter(Boolean);
    const content = parts.length ? `${parts.join('\n\n')}\n` : '';
    let shared = 0;
    rendered.forEach((other, j) => {
      if (j !== i) shared = Math.max(shared, commonLeadingPieces(r.preamble, other.preamble));
    });
    const tokens = tokenizer(content);
    const sharedText = r.preamble.slice(0, shared).join('\n\n');
    const sharedPrefixTokens = shared ? tokenizer(sharedText) : 0;
    const out: TargetOutput = {
      target,
      file: `${target}.md`,
      content,
      sha,
      tokens,
      blocks: r.blocks,
      sharedPrefixTokens,
      cachePrefixRatio: tokens ? round(sharedPrefixTokens / tokens, 3) : 0,
      cacheEligible: sharedPrefixTokens > 0 && sharedPrefixTokens + basePrefix >= cacheMin,
      dedupedBlocks: r.dedupedBlocks,
      structure: r.structure,
      structureSha: sha256(r.structure.join('\n')),
      prefixBytes: shared ? Buffer.byteLength(sharedText, 'utf8') : 0,
      preambleSha: sha256(pre),
    };
    const budget = (Object.hasOwn(fm.budgets.targets, target) ? fm.budgets.targets[target] : undefined) ?? fm.budgets.default;
    if (budget) out.budget = budget;
    return out;
  });

  const warnings: Diagnostic[] = [];
  const errors: Diagnostic[] = [];
  for (const o of targets) {
    const b = o.budget;
    if (b?.hard !== undefined && o.tokens > b.hard) {
      const d = { code: 'BUDGET_HARD', target: o.target, line: b.line, message: `${o.target}: ${o.tokens} tokens exceeds hard budget ${b.hard}` } as Diagnostic;
      const enforced = !options.relaxBudgets && (options.budgetTargets === undefined || options.budgetTargets.includes(o.target));
      (enforced ? errors : warnings).push(d);
    } else if (b?.soft !== undefined && o.tokens > b.soft) {
      warnings.push({ code: 'BUDGET_SOFT', target: o.target, line: b.line, message: `${o.target}: ${o.tokens} tokens exceeds soft budget ${b.soft}` } as Diagnostic);
    }
    if (o.blocks.length === 0) warnings.push({ code: 'EMPTY_TARGET', target: o.target, message: `${o.target}: receives no content` });
  }
  fm.targets.forEach((target, i) => {
    for (const d of rendered[i]!.deduped) {
      const c = d.containedIn;
      const message = c
        ? `${target}: block ${d.key} is contained in ${c.rel} L${c.startLine}-${c.endLine} included at line ${c.line}; replaced by a pointer`
        : `${target}: block ${d.key} duplicates an earlier block; replaced by a pointer`;
      warnings.push({ code: 'DEDUPED', target, line: d.line, message });
    }
    const req = Object.hasOwn(fm.requires, target) ? fm.requires[target]! : [];
    if (req.length && !members.get(target)!.requiresFired && targets[i]!.blocks.length > 0) {
      warnings.push({
        code: 'REQUIRES_INACTIVE',
        target,
        message: `${target}: requires.${target} (${req.join(', ')}) never applied; ${target} only receives content via "all" or negation`,
      });
    }
  });
  for (const d of doc.directives) {
    if (!fm.targets.some((t) => levelsMatch(d.levels, members.get(t)!))) {
      warnings.push({ code: 'DEAD_BLOCK', line: d.openLine, message: `line ${d.openLine}: @${d.kind}: ${d.expr.raw} reaches no target` });
    }
  }
  if (fm.untagged === 'omit' && doc.firstUntaggedLine !== undefined) {
    warnings.push({
      code: 'UNTAGGED_OMITTED',
      line: doc.firstUntaggedLine,
      message: `${doc.untaggedLines} untagged line(s) omitted (untagged: omit), first at line ${doc.firstUntaggedLine}`,
    });
  }
  if (options.strict) errors.push(...warnings.splice(0));
  if (errors.length) {
    const first = errors[0]!;
    throw new SyncCtxError(first.code, errors.map((e) => e.message).join('; '), file, first.line);
  }

  const includeDelta = doc.includes.reduce((s, u) => s + tokenizer(u.lines.join('\n')) - tokenizer(u.directive), 0);
  // Frontmatter and directive lines are compiler config that no agent needs, so counting them would let config inflate the saving.
  const { body, bodyStartLine } = splitFrontmatter(text, file);
  const directiveLines = new Set(doc.directives.flatMap((d) => [d.openLine, d.endLine]));
  const masterText = body.filter((_, i) => !directiveLines.has(bodyStartLine + i)).join('\n');
  const masterTokens = tokenizer(masterText) + includeDelta;
  const totalTokens = targets.reduce((s, t) => s + t.tokens, 0);
  const baseline = masterTokens * targets.length;
  const sharedSum = targets.reduce((s, t) => s + t.sharedPrefixTokens, 0);
  const result: CompileResult = {
    sourcePath: srcReal,
    source: file,
    root: rootReal,
    rawSha,
    sourceSha,
    dependencies,
    frontmatter: fm,
    targets,
    stats: {
      targets: targets.length,
      masterTokens,
      totalTokens,
      tokensSaved: baseline - totalTokens,
      savingsPct: baseline ? round(((baseline - totalTokens) / baseline) * 100, 1) : 0,
      sharedPrefixTokens: Math.max(0, ...targets.map((t) => t.sharedPrefixTokens)),
      cachePrefixRatio: totalTokens ? round(sharedSum / totalTokens, 3) : 0,
      cacheEligible: targets.some((t) => t.cacheEligible),
      dedupedBlocks: targets.reduce((s, t) => s + t.dedupedBlocks, 0),
      untaggedLines: doc.untaggedLines,
      cacheMinTokens: cacheMin,
      basePrefixTokens: basePrefix,
    },
    warnings,
  };
  if (parsed.lineRanges.length) result.lineRanges = parsed.lineRanges;
  return { result, internals: { parsed, members, rendered, compact, tokenizer } };
}

export function createManifest(result: CompileResult): Manifest {
  const targets: Manifest['targets'] = {};
  for (const t of result.targets) {
    targets[t.target] = {
      file: t.file,
      sha: t.sha,
      tokens: t.tokens,
      blocks: t.blocks.map(({ key, hash, tokens }) => ({ key, hash, tokens })),
      structure: t.structure,
      structureSha: t.structureSha,
      prefixBytes: t.prefixBytes,
      preambleSha: t.preambleSha,
    };
  }
  const m: Manifest = { version: 1, source: result.source, sourceSha: result.sourceSha, targets, stats: result.stats };
  if (result.lineRanges?.length) m.lineRanges = result.lineRanges;
  return m;
}

export function defaultOutDir(sourcePath: string): string {
  return path.join(path.dirname(path.resolve(sourcePath)), '_ctx');
}

/** Reads `<outDir>/manifest.json`; null when absent or not a valid v1 manifest. */
export function readManifest(outDir: string): Manifest | null {
  const file = path.join(outDir, MANIFEST_FILE);
  if (!existsSync(file)) return null;
  try {
    const m = JSON.parse(readFileSync(file, 'utf8')) as Manifest;
    return m && m.version === 1 && typeof m.targets === 'object' && m.targets !== null ? m : null;
  } catch {
    return null;
  }
}

const RETRYABLE = new Set(['EPERM', 'EBUSY', 'EACCES']);
const sleepSync = (ms: number): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};

/** Windows briefly locks files held by AV scanners/indexers; retry rename on EPERM/EBUSY/EACCES. */
export function renameWithRetry(from: string, to: string, rename: (a: string, b: string) => void = renameSync, attempts = 8): void {
  for (let i = 0; ; i++) {
    try {
      rename(from, to);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? '';
      if (!RETRYABLE.has(code) || i >= attempts - 1) throw err;
      sleepSync(10 * (i + 1));
    }
  }
}

export function writeFileAtomic(file: string, data: string): void {
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
  try {
    const fd = openSync(tmp, 'wx');
    try {
      writeSync(fd, data);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameWithRetry(tmp, file);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      // tmp may never have been created
    }
    throw err;
  }
}

export interface BuildResult {
  compiled: CompileResult;
  outDir: string;
  manifestPath: string;
  written: string[];
  unchanged: string[];
  removed: string[];
  diff: DiffResult;
}

// Stale-cleanup only deletes names a target could have produced, so a tampered manifest cannot delete arbitrary files.
const TARGET_FILE = /^[a-z0-9][a-z0-9_-]*\.md$/;

/** Compiles, then atomically writes `<target>.md` files and finally `manifest.json`. Validation errors write nothing. */
export function buildContext(sourcePath: string, options: BuildOptions = {}): BuildResult {
  const compiled = compileContext(sourcePath, options);
  const outDir = path.resolve(options.outDir ?? defaultOutDir(sourcePath));
  const prev = readManifest(outDir);
  const diff = diffManifest(prev, compiled, options.tokenizer);
  mkdirSync(outDir, { recursive: true });

  const written: string[] = [];
  const unchanged: string[] = [];
  for (const t of compiled.targets) {
    const file = path.join(outDir, t.file);
    if (existsSync(file) && readFileSync(file, 'utf8') === t.content) {
      unchanged.push(t.target);
      continue;
    }
    writeFileAtomic(file, t.content);
    written.push(t.target);
  }

  const removed: string[] = [];
  const onDisk = new Set(readdirSync(outDir));
  const current = new Set(compiled.targets.map((t) => t.file));
  for (const [name, entry] of Object.entries(prev?.targets ?? {})) {
    const f = entry?.file;
    if (typeof f !== 'string' || !TARGET_FILE.test(f) || current.has(f)) continue;
    const stale = path.join(outDir, f);
    // Exact-case match: on case-insensitive filesystems existsSync('readme.md') is true for README.md.
    if (onDisk.has(f)) {
      unlinkSync(stale);
      removed.push(name);
    }
  }

  const manifestPath = path.join(outDir, MANIFEST_FILE);
  writeFileAtomic(manifestPath, `${JSON.stringify(createManifest(compiled))}\n`);
  return { compiled, outDir, manifestPath, written, unchanged, removed, diff };
}
