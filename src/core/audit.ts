import path from 'node:path';
import type { CompileOptions, Diagnostic, LineRangeRecord, Tokenizer } from './types.js';
import { levelsMatch, type Expr } from './parser.js';
import { compactMarkdown, DEDUP_MIN_CHARS, estimateTokens, trimBlankEdges } from './optimize.js';
import { compileWithInternals, defaultOutDir, readManifest } from './compiler.js';
import { directiveTokens } from './inspect.js';
import { CACHE_MIN_TOKENS } from './frontmatter.js';

/** A rendered preamble, one entry per piece (heading line or content chunk) with its 1-based source line. */
export interface PrefixTarget {
  target: string;
  pieces: string[];
  lines: number[];
}

/** One top-level `@preamble` block, with the targets that receive it. */
export interface PreambleBlock {
  openLine: number;
  endLine: number;
  raw: string;
  targets: string[];
  tokens: number;
}

export interface CachePrefixInput {
  /** Declared order; a target with no preamble still belongs to the `all` tier. */
  targets: PrefixTarget[];
  preambleBlocks: PreambleBlock[];
  tokenizer?: Tokenizer;
  cacheMinTokens?: number;
  basePrefixTokens?: number;
}

/**
 * A node of the preamble prefix tree. `shared` tiers are leading pieces byte-identical across `targets`;
 * `remainder` tiers are one target's pieces after its deepest shared tier.
 */
export interface CacheTier {
  /** `all` when every target shares the tier, else members joined by `+`. */
  label: string;
  targets: string[];
  kind: 'shared' | 'remainder';
  depth: number;
  /** Piece range `[startPiece, endPiece)` in each member's preamble. */
  startPiece: number;
  endPiece: number;
  tokens: number;
  /** Tokens from the start of the file through the end of this tier. */
  prefixTokens: number;
  prefixBytes: number;
  eligible: boolean;
  /** Source lines of the tier's first and last piece; absent for an empty tier. */
  lines?: [number, number];
}

/** A narrower-audience `@preamble` placed before a broader one, which keeps the broader one out of a shared prefix. */
export interface CacheMoveSuggestion {
  block: PreambleBlock;
  before: PreambleBlock;
  /** Targets that see `block` but not `before`, so cannot share `block` with `before`'s audience. */
  blocked: string[];
  message: string;
  suggestion: string;
}

export interface CacheAdvisor {
  label: string;
  targets: string[];
  prefixTokens: number;
  cacheMinTokens: number;
  basePrefixTokens: number;
  /** Tokens still missing: `cacheMinTokens - prefixTokens - basePrefixTokens`. */
  deficit: number;
  /** Later shared `@preamble` blocks that would join this tier's prefix if hoisted, in source order. */
  hoist: PreambleBlock[];
  /** Estimated prefix after hoisting `hoist`. */
  hoistedPrefixTokens: number;
  /** True when hoisting `hoist` alone reaches the threshold. */
  hoistSuffices: boolean;
  message: string;
}

export interface CacheAnalysis {
  cacheMinTokens: number;
  basePrefixTokens: number;
  tiers: CacheTier[];
  moves: CacheMoveSuggestion[];
  advisors: CacheAdvisor[];
}

const lineSpan = (b: PreambleBlock): string => `${b.openLine}-${b.endLine}`;

/** Pure: reads only `input`, never changes compiled text. */
export function analyzeCachePrefix(input: CachePrefixInput): CacheAnalysis {
  const tokenizer = input.tokenizer ?? estimateTokens;
  const min = input.cacheMinTokens ?? CACHE_MIN_TOKENS;
  const base = input.basePrefixTokens ?? 0;
  const all = input.targets.map((t) => t.target);
  const memo = new Map<string, number[]>();
  const prefixTok = (p: PrefixTarget, end: number): number => {
    let row = memo.get(p.target);
    if (!row) memo.set(p.target, (row = []));
    return (row[end] ??= end === 0 ? 0 : tokenizer(p.pieces.slice(0, end).join('\n\n')));
  };
  const labelOf = (ts: string[]): string => (ts.length === all.length && all.length > 1 ? 'all' : ts.join('+'));

  const tiers: CacheTier[] = [];
  const build = (group: PrefixTarget[], start: number, depth: number): void => {
    const first = group[0] as PrefixTarget;
    let k = start;
    while (k < first.pieces.length && group.every((g) => g.pieces[k] === first.pieces[k])) k++;
    if (depth === 0 || k > start) {
      const prefixTokens = prefixTok(first, k);
      const kind = group.length > 1 ? 'shared' : 'remainder';
      const tier: CacheTier = {
        label: labelOf(group.map((g) => g.target)),
        targets: group.map((g) => g.target),
        kind,
        depth,
        startPiece: start,
        endPiece: k,
        tokens: prefixTokens - prefixTok(first, start),
        prefixTokens,
        prefixBytes: Buffer.byteLength(first.pieces.slice(0, k).join('\n\n'), 'utf8'),
        eligible: kind === 'shared' && prefixTokens > 0 && prefixTokens + base >= min,
      };
      if (k > start) tier.lines = [first.lines[start] as number, first.lines[k - 1] as number];
      tiers.push(tier);
    }
    const parts = new Map<string, PrefixTarget[]>();
    for (const g of group) {
      const piece = g.pieces[k];
      if (piece !== undefined) parts.set(piece, [...(parts.get(piece) ?? []), g]);
    }
    for (const part of parts.values()) build(part, k, depth + 1);
  };
  if (input.targets.length) build(input.targets, 0, 0);

  const blocks = input.preambleBlocks.filter((b) => b.tokens > 0 && b.targets.length > 0).sort((a, b) => a.openLine - b.openLine);
  const moves: CacheMoveSuggestion[] = [];
  blocks.forEach((b, j) => {
    if (b.targets.length < 2) return;
    const before = blocks.slice(0, j).find((a) => a.targets.length < b.targets.length && a.targets.every((t) => b.targets.includes(t)));
    if (!before) return;
    const blocked = b.targets.filter((t) => !before.targets.includes(t));
    moves.push({
      block: b,
      before,
      blocked,
      message:
        `@preamble lines ${lineSpan(b)} (${b.tokens} tok, ${b.targets.join(', ')}) follows the narrower @preamble at line ${before.openLine} ` +
        `(${before.targets.join(', ')}); ${blocked.join(', ')} cannot share it in a cached prefix with ${before.targets.join(', ')}`,
      suggestion: `move lines ${lineSpan(b)} above line ${before.openLine}`,
    });
  });

  const advisors: CacheAdvisor[] = [];
  for (const tier of tiers) {
    if (tier.kind !== 'shared' || tier.eligible || tier.prefixTokens + base >= min) continue;
    const members = input.targets.filter((t) => tier.targets.includes(t.target));
    const covered = new Set(members.flatMap((m) => m.lines.slice(0, tier.endPiece)));
    const hoistAll = blocks.filter(
      (b) => tier.targets.every((t) => b.targets.includes(t)) && ![...covered].some((l) => l >= b.openLine && l <= b.endLine),
    );
    const hoist: PreambleBlock[] = [];
    let hoisted = tier.prefixTokens;
    for (const b of hoistAll) {
      if (hoisted + base >= min) break;
      hoist.push(b);
      hoisted += b.tokens;
    }
    if (tier.prefixTokens === 0 && hoist.length === 0) continue;
    const deficit = min - tier.prefixTokens - base;
    const hoistSuffices = hoist.length > 0 && hoisted + base >= min;
    const firstMember = members[0] as PrefixTarget;
    const pieceLine = firstMember.lines[tier.endPiece];
    // Cite the directive line of the block holding the first divergent piece, not its first content line.
    const divergeLine = pieceLine === undefined ? undefined : (blocks.find((b) => pieceLine >= b.openLine && pieceLine <= b.endLine)?.openLine ?? pieceLine);
    const where = divergeLine !== undefined ? ` above line ${divergeLine}` : '';
    const head = `tier ${tier.label}: prefix ${tier.prefixTokens} tok${base ? ` + base ${base}` : ''} is ${deficit} below the ${min} min`;
    const hoistText = hoist.length ? `hoisting @preamble lines ${hoist.map(lineSpan).join(', ')}${where} would lift it to ~${hoisted} tok` : '';
    const message = hoistSuffices
      ? `${head}; ${hoistText} (eligible)`
      : `${head}${hoistText ? `; ${hoistText}, still short` : ''}; if >=${min - hoisted - base} tok of stable system prompt/tools precede this file, set cache.basePrefixTokens`;
    advisors.push({
      label: tier.label,
      targets: tier.targets,
      prefixTokens: tier.prefixTokens,
      cacheMinTokens: min,
      basePrefixTokens: base,
      deficit,
      hoist,
      hoistedPrefixTokens: hoisted,
      hoistSuffices,
      message,
    });
  }
  return { cacheMinTokens: min, basePrefixTokens: base, tiers, moves, advisors };
}

export interface AuditBlock {
  id: string;
  kind: 'preamble' | 'sync';
  openLine: number;
  endLine: number;
  targets: string[];
  tokens: number;
}

export interface AuditInclude {
  /** The trimmed `@include` line. */
  directive: string;
  /** Root-relative POSIX path of the included file. */
  file: string;
  line: number;
  tokens: number;
  /** No `#heading`, `#symbol`, `:Lx-Ly` or `:outline` selector. */
  isWholeFile: boolean;
}

export type AuditCode =
  | 'WHOLE_FILE_HOTSPOT'
  | 'DUPLICATE_CROSS_TARGET'
  | 'UNUSED_GROUP'
  | 'NOOP_EXCLUSION'
  | 'DEAD_BLOCK'
  | 'EMPTY_HEADING'
  | 'LINE_RANGE_DRIFT';

export interface AuditFinding {
  code: AuditCode;
  severity: 'info' | 'warn';
  line?: number;
  message: string;
  suggestion?: string;
}

export interface AuditResult {
  source: string;
  blocks: AuditBlock[];
  includes: AuditInclude[];
  findings: AuditFinding[];
  cache: CacheAnalysis;
  /** Compile warnings, unchanged. */
  warnings: Diagnostic[];
}

export interface AuditOptions extends CompileOptions {
  /** Where the previous `manifest.json` lives (for `LINE_RANGE_DRIFT`). Default `defaultOutDir(sourcePath)`. */
  outDir?: string;
}

/** Whole-file includes above this many tokens are hotspots. */
export const HOTSPOT_TOKENS = 800;

const SYMBOL_EXT = /\.(?:[mc]?ts|tsx|[mc]?js|jsx|py)$/i;
const MARKDOWN_EXT = /\.(?:md|mdx|markdown)$/i;

const normalize = (text: string): string =>
  text
    .split('\n')
    .map((l) => l.trimEnd())
    .join('\n')
    .trim();

/** Authoring report: compiles in memory and reads the previous manifest; writes nothing. */
export function auditContext(sourcePath: string, options: AuditOptions = {}): AuditResult {
  const { result, internals } = compileWithInternals(sourcePath, options);
  const { parsed, members, rendered, compact, tokenizer } = internals;
  const { doc, frontmatter: fm } = parsed;
  const render = (raw: string): string => (compact ? compactMarkdown(raw) : trimBlankEdges(raw));
  const reach = (levels: Expr[]): string[] => fm.targets.filter((t) => levelsMatch(levels, members.get(t)!));

  const owned = directiveTokens(doc, compact, tokenizer);
  const blocks: AuditBlock[] = doc.directives.map((d) => ({
    id: d.id,
    kind: d.kind,
    openLine: d.openLine,
    endLine: d.endLine,
    targets: reach(d.levels),
    tokens: owned.get(d.id) ?? 0,
  }));
  const byId = new Map(blocks.map((b) => [b.id, b]));

  // Include chunks and `doc.includes` are pushed together by the parser, so they pair up by order.
  const includeChunks = doc.chunks.filter((c) => c.include !== undefined);
  const includes: AuditInclude[] = includeChunks.map((c, i) => ({
    directive: (doc.includes[i]?.directive ?? '').trim(),
    file: c.includeSpan?.rel ?? '',
    line: c.line,
    tokens: tokenizer(render(c.lines.join('\n'))),
    isWholeFile: c.include === c.includeSpan?.rel,
  }));

  const findings: AuditFinding[] = [];
  for (const inc of includes) {
    if (!inc.isWholeFile || inc.tokens <= HOTSPOT_TOKENS) continue;
    const narrow = SYMBOL_EXT.test(inc.file)
      ? `@include ${inc.file}#<symbol> or @include ${inc.file}:outline`
      : MARKDOWN_EXT.test(inc.file)
        ? `@include ${inc.file}#<heading> or @include ${inc.file}:outline`
        : `@include ${inc.file}:Lstart-Lend or @include ${inc.file}:outline`;
    findings.push({
      code: 'WHOLE_FILE_HOTSPOT',
      severity: 'warn',
      line: inc.line,
      message: `line ${inc.line}: whole-file @include ${inc.file} costs ${inc.tokens} tok (> ${HOTSPOT_TOKENS})`,
      suggestion: `include only what the targets need: ${narrow}`,
    });
  }

  const owner = new Map(doc.directives.map((d) => [d.expr, d]));
  const dupes = new Map<string, { id: string; line: number }[]>();
  for (const c of doc.chunks) {
    const d = owner.get(c.levels[c.levels.length - 1] as Expr);
    const b = d && byId.get(d.id);
    if (!d || !b || d.kind !== 'sync' || b.targets.length === 0 || b.targets.length === fm.targets.length) continue;
    const text = normalize(render(c.lines.join('\n')));
    if (text.length < DEDUP_MIN_CHARS) continue;
    const list = dupes.get(text) ?? [];
    if (!list.some((x) => x.id === d.id)) list.push({ id: d.id, line: c.line });
    dupes.set(text, list);
  }
  for (const [text, sites] of dupes) {
    if (sites.length < 2) continue;
    const union = fm.targets.filter((t) => sites.some((s) => byId.get(s.id)!.targets.includes(t)));
    const group = Object.keys(fm.groups).find((g) => {
      const m = fm.groups[g] as string[];
      return m.length === union.length && union.every((t) => m.includes(t));
    });
    const tag = union.length === fm.targets.length ? 'all' : (group ?? union.join(', '));
    findings.push({
      code: 'DUPLICATE_CROSS_TARGET',
      severity: 'info',
      line: sites[0]!.line,
      message:
        `identical ${text.length}-char block repeated in ${sites.length} target-specific @sync blocks ` +
        `(${sites.map((s) => `line ${s.line}: ${byId.get(s.id)!.targets.join(', ')}`).join('; ')})`,
      suggestion: `keep one copy under <!-- @sync: ${tag} --> and delete the others`,
    });
  }

  const used = new Set<string>();
  for (const d of doc.directives) for (const n of [...d.expr.pos, ...d.expr.neg]) used.add(n);
  for (const [k, deps] of Object.entries(fm.requires)) for (const n of [k, ...deps]) used.add(n);
  for (const g of Object.keys(fm.groups)) {
    if (used.has(g)) continue;
    findings.push({
      code: 'UNUSED_GROUP',
      severity: 'info',
      message: `group "${g}" (${fm.groups[g]!.join(', ')}) is never used in a directive or requires`,
      suggestion: `remove "${g}" from groups or tag a block with it`,
    });
  }

  for (const d of doc.directives) {
    if (d.expr.neg.length === 0) continue;
    const scope = reach([...d.levels.slice(0, -1), { ...d.expr, neg: [] }]);
    for (const n of d.expr.neg) {
      if (scope.some((t) => members.get(t)!.real.has(n))) continue;
      findings.push({
        code: 'NOOP_EXCLUSION',
        severity: 'warn',
        line: d.openLine,
        message: `line ${d.openLine}: "!${n}" in ${d.raw} excludes no target (scope: ${scope.join(', ') || 'none'})`,
        suggestion: `drop "!${n}" or fix the tag`,
      });
    }
  }

  for (const b of blocks) {
    if (b.targets.length) continue;
    findings.push({
      code: 'DEAD_BLOCK',
      severity: 'warn',
      line: b.openLine,
      message: `line ${b.openLine}: @${b.kind} block (lines ${b.openLine}-${b.endLine}) reaches no target`,
      suggestion: 'retag it or delete it',
    });
  }

  const active = doc.chunks.map((c) => {
    if (render(c.lines.join('\n')).trim() === '') return false;
    return c.untagged ? fm.untagged === 'all' : reach(c.levels).length > 0;
  });
  for (const h of doc.headings) {
    const next = doc.headings.find((x) => x.id > h.id && x.level <= h.level);
    const endId = next ? next.id : doc.headings.length;
    const live = doc.chunks.some((c, i) => active[i] && c.headingCount > h.id && c.headingCount <= endId);
    if (live) continue;
    findings.push({
      code: 'EMPTY_HEADING',
      severity: 'info',
      line: h.line,
      message: `line ${h.line}: heading "${h.text}" has no content for any target, so it is never rendered`,
      suggestion: 'add tagged content under it or delete it',
    });
  }

  const prev = readManifest(path.resolve(options.outDir ?? defaultOutDir(sourcePath)));
  const prevRanges: LineRangeRecord[] = Array.isArray(prev?.lineRanges) ? prev.lineRanges : [];
  for (const r of result.lineRanges ?? []) {
    const same = prevRanges.filter((p) => p && p.file === r.file && p.startLine === r.startLine && p.endLine === r.endLine);
    const old = same.find((p) => p.sourceLine === r.sourceLine) ?? same[0];
    if (!old || old.hash === r.hash) continue;
    findings.push({
      code: 'LINE_RANGE_DRIFT',
      severity: 'warn',
      line: r.sourceLine,
      message: `line ${r.sourceLine}: ${r.file}:L${r.startLine}-L${r.endLine} changed since the last build; the range may now cover different code`,
      suggestion: `anchor it with @include ${r.file}#<heading> or #<symbol> instead of a line range`,
    });
  }
  findings.sort((a, b) => (a.line ?? 0) - (b.line ?? 0));

  const preambleBlocks: PreambleBlock[] = doc.directives
    .filter((d) => d.kind === 'preamble')
    .map((d) => ({ openLine: d.openLine, endLine: d.endLine, raw: d.raw, targets: byId.get(d.id)!.targets, tokens: byId.get(d.id)!.tokens }));
  const cache = analyzeCachePrefix({
    targets: fm.targets.map((target, i) => ({ target, pieces: rendered[i]!.preamble, lines: rendered[i]!.preambleLines })),
    preambleBlocks,
    tokenizer,
    cacheMinTokens: result.stats.cacheMinTokens,
    basePrefixTokens: result.stats.basePrefixTokens,
  });

  return { source: result.source, blocks, includes, findings, cache, warnings: result.warnings };
}
