#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import {
  SyncCtxError,
  auditContext,
  buildContext,
  compileContext,
  defaultOutDir,
  diffManifest,
  readManifest,
  type AuditResult,
  type BuildOptions,
  type CacheAnalysis,
  type CompileResult,
  type Diagnostic,
} from './core/index.js';

const USAGE = `usage: sync-ctx <build|check|diff|stats|audit> <file.ctx.md> [options]
  --out <dir>       output dir (default <dir-of-file>/_ctx)
  --root <dir>      include/security root (default <dir-of-file>)
  --json            compact JSON on stdout
  --no-compact      keep comments/whitespace
  --no-header       omit the generated header line
  --strict          warnings fail
  --relax-budgets   hard budget overruns only warn
  --fail-stale      check: exit 3 when outputs are missing or stale
  --blocks          stats: add per-block and per-@include token tables
  --cache           stats: add the preamble prefix tree, move suggestions and threshold advisor
audit: read-only authoring report (hotspots, duplicates, unused groups, no-op exclusions,
  dead blocks, empty headings, :Lx-Ly drift vs --out manifest, cache prefix); exits 0 unless it cannot compile
exit codes: 0 ok, 1 error, 2 usage, 3 stale outputs (check --fail-stale)`;

interface Args {
  cmd: string;
  file: string;
  opts: BuildOptions;
  json: boolean;
  failStale: boolean;
  blocks: boolean;
  cache: boolean;
}

class UsageError extends Error {}

function parseArgs(argv: string[]): Args | 'help' {
  const pos: string[] = [];
  const opts: BuildOptions = {};
  let json = false;
  let failStale = false;
  let blocks = false;
  let cache = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    const value = (): string => {
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) throw new UsageError(`${a} needs a value`);
      return v;
    };
    switch (a) {
      case '-h':
      case '--help':
        return 'help';
      case '--out':
        opts.outDir = value();
        break;
      case '--root':
        opts.root = value();
        break;
      case '--json':
        json = true;
        break;
      case '--no-compact':
        opts.compact = false;
        break;
      case '--no-header':
        opts.header = false;
        break;
      case '--strict':
        opts.strict = true;
        break;
      case '--relax-budgets':
        opts.relaxBudgets = true;
        break;
      case '--fail-stale':
        failStale = true;
        break;
      case '--blocks':
        blocks = true;
        break;
      case '--cache':
        cache = true;
        break;
      default:
        if (a.startsWith('-')) throw new UsageError(`unknown option ${a}`);
        pos.push(a);
    }
  }
  const [cmd, file, extra] = pos;
  if (!cmd || !file || extra !== undefined) throw new UsageError('expected <command> <file>');
  if (!['build', 'check', 'diff', 'stats', 'audit'].includes(cmd)) throw new UsageError(`unknown command ${cmd}`);
  if ((blocks || cache) && cmd !== 'stats') throw new UsageError('--blocks and --cache only apply to stats');
  return { cmd, file, opts, json, failStale, blocks, cache };
}

const pct = (r: number): string => `${Math.round(r * 100)}%`;

function table(rows: (string | number)[][]): string {
  const widths = rows[0]!.map((_, c) => Math.max(...rows.map((r) => String(r[c]).length)));
  return rows
    .map((r) => r.map((cell, c) => (typeof cell === 'number' ? String(cell).padStart(widths[c]!) : String(cell).padEnd(widths[c]!))).join('  ').trimEnd())
    .join('\n');
}

function summary(c: CompileResult): string {
  const s = c.stats;
  const cacheNote = s.cacheEligible ? ' (eligible)' : s.sharedPrefixTokens > 0 ? ` (below ${s.cacheMinTokens} min)` : '';
  return (
    `master ${s.masterTokens} tok x${s.targets} -> ${s.totalTokens} tok, saved ${s.tokensSaved} (${s.savingsPct}%)` +
    ` | cache prefix ${s.sharedPrefixTokens} tok${s.basePrefixTokens ? ` + base ${s.basePrefixTokens}` : ''}${cacheNote} | dedup ${s.dedupedBlocks} | untagged ${s.untaggedLines}`
  );
}

const warnLines = (w: Diagnostic[]): string[] => w.map((d) => `warn: ${d.message}`);

function blockLines(a: AuditResult): string[] {
  const out = [
    'blocks:',
    table([['block', 'kind', 'lines', 'tok', 'targets'], ...a.blocks.map((b) => [b.id, b.kind, `${b.openLine}-${b.endLine}`, b.tokens, b.targets.join(',') || '-'])]),
  ];
  if (a.includes.length === 0) out.push('includes: none');
  else out.push('includes:', table([['line', 'tok', 'scope', 'include'], ...a.includes.map((i) => [i.line, i.tokens, i.isWholeFile ? 'whole' : 'slice', i.directive])]));
  return out;
}

function cacheLines(c: CacheAnalysis): string[] {
  const out = [`cache prefix tree (min ${c.cacheMinTokens}${c.basePrefixTokens ? `, base ${c.basePrefixTokens}` : ''}):`];
  for (const t of c.tiers) {
    const state = t.kind === 'remainder' ? ' (own)' : t.eligible ? ' eligible' : ' below min';
    const where = t.lines ? ` [L${t.lines[0]}-${t.lines[1]}]` : '';
    out.push(`${'  '.repeat(t.depth + 1)}${t.label}: +${t.tokens} tok -> prefix ${t.prefixTokens} tok${state}${where}`);
  }
  for (const m of c.moves) out.push(`move: ${m.message}; ${m.suggestion}`);
  for (const a of c.advisors) out.push(`advisor: ${a.message}`);
  return out;
}

function auditLines(a: AuditResult): string[] {
  const warns = a.findings.filter((f) => f.severity === 'warn').length;
  const out = [`audit ${a.source}: ${a.findings.length} finding(s) (${warns} warn, ${a.findings.length - warns} info)`];
  for (const f of a.findings) {
    out.push(`${f.severity} ${f.code}: ${f.message}`);
    if (f.suggestion) out.push(`  -> ${f.suggestion}`);
  }
  return [...out, ...blockLines(a), ...cacheLines(a.cache)];
}

function freshness(c: CompileResult, outDir: string): 'fresh' | 'stale' | 'missing' {
  const prev = readManifest(outDir);
  if (!prev) return 'missing';
  const d = diffManifest(prev, c);
  if (!d.targets.every((t) => t.status === 'unchanged')) return 'stale';
  // Manifest SHAs exclude the header and say nothing about the files on disk, so compare those too.
  for (const t of c.targets) {
    const file = path.join(outDir, t.file);
    if (!existsSync(file)) return 'missing';
    if (readFileSync(file, 'utf8') !== t.content) return 'stale';
  }
  return 'fresh';
}

function run(args: Args, out: (s: string) => void): number {
  const { cmd, file, opts, json } = args;
  const outDir = path.resolve(opts.outDir ?? defaultOutDir(file));
  const rel = (p: string): string => path.relative(process.cwd(), p) || '.';

  if (cmd === 'build') {
    const b = buildContext(file, { ...opts, outDir });
    const c = b.compiled;
    if (json) {
      out(JSON.stringify({ out: b.outDir, written: b.written, unchanged: b.unchanged, removed: b.removed, stats: c.stats, warnings: c.warnings, targets: c.targets.map(brief) }));
      return 0;
    }
    const status = new Map([...b.written.map((t) => [t, 'written'] as const), ...b.unchanged.map((t) => [t, 'same'] as const)]);
    out(`built ${c.targets.length} -> ${rel(b.outDir)} (written ${b.written.length}, same ${b.unchanged.length}, removed ${b.removed.length})`);
    out(table([['target', 'tok', 'prefix', 'status'], ...c.targets.map((t) => [t.target, t.tokens, pct(t.cachePrefixRatio), status.get(t.target) ?? ''])]));
    out(summary(c));
    for (const l of warnLines(c.warnings)) out(l);
    return 0;
  }

  if (cmd === 'audit') {
    const a = auditContext(file, { ...opts, outDir });
    if (json) out(JSON.stringify(a));
    else for (const l of auditLines(a)) out(l);
    return 0;
  }

  const c = compileContext(file, opts);
  if (cmd === 'check') {
    const fresh = freshness(c, outDir);
    if (json) out(JSON.stringify({ ok: true, outputs: fresh, stats: c.stats, warnings: c.warnings }));
    else {
      out(`ok ${c.targets.length} targets, ${c.stats.totalTokens} tok, saved ${c.stats.savingsPct}%; outputs ${fresh}`);
      for (const l of warnLines(c.warnings)) out(l);
    }
    return args.failStale && fresh !== 'fresh' ? 3 : 0;
  }
  if (cmd === 'diff') {
    const d = diffManifest(readManifest(outDir), c, opts.tokenizer);
    if (json) {
      out(JSON.stringify(d));
      return 0;
    }
    out(
      table([
        ['target', 'status', '+', '~', '-', 'delta', 'full'],
        ...d.targets.map((t) => [t.target, t.resend && t.status === 'changed' ? 'resend' : t.status, t.added.length, t.modified.length, t.removed.length, t.deltaTokens, t.fullTokens]),
      ]),
    );
    out(`update ${d.deltaTokens} tok vs full ${d.fullTokens} (saved ${d.savedTokens})`);
    if (d.targets.some((t) => t.preambleChanged)) out('[preamble changed — shared cache prefix invalidated]');
    return 0;
  }
  // stats
  const a = args.blocks || args.cache ? auditContext(file, { ...opts, outDir }) : null;
  if (json) {
    const extra = a ? { ...(args.blocks ? { blocks: a.blocks, includes: a.includes } : {}), ...(args.cache ? { cache: a.cache } : {}) } : {};
    out(JSON.stringify({ stats: c.stats, warnings: c.warnings, targets: c.targets.map(brief), ...extra }));
    return 0;
  }
  out(
    table([
      ['target', 'tok', 'blocks', 'prefix', 'ratio', 'dedup', 'budget'],
      ...c.targets.map((t) => [
        t.target,
        t.tokens,
        t.blocks.length,
        t.sharedPrefixTokens,
        pct(t.cachePrefixRatio),
        t.dedupedBlocks,
        t.budget ? [t.budget.soft && `s${t.budget.soft}`, t.budget.hard && `h${t.budget.hard}`].filter(Boolean).join('/') : '-',
      ]),
    ]),
  );
  out(summary(c));
  for (const l of warnLines(c.warnings)) out(l);
  if (a && args.blocks) for (const l of blockLines(a)) out(l);
  if (a && args.cache) for (const l of cacheLines(a.cache)) out(l);
  return 0;
}

function brief(t: CompileResult['targets'][number]) {
  return {
    target: t.target,
    file: t.file,
    tokens: t.tokens,
    sha: t.sha.slice(0, 12),
    blocks: t.blocks.length,
    sharedPrefixTokens: t.sharedPrefixTokens,
    cachePrefixRatio: t.cachePrefixRatio,
    cacheEligible: t.cacheEligible,
    prefixBytes: t.prefixBytes,
    dedupedBlocks: t.dedupedBlocks,
  };
}

function main(argv: string[]): number {
  const out = (s: string): void => {
    process.stdout.write(`${s}\n`);
  };
  try {
    const args = parseArgs(argv);
    if (args === 'help') {
      out(USAGE);
      return 0;
    }
    return run(args, out);
  } catch (err) {
    if (err instanceof UsageError) {
      process.stderr.write(`error: ${err.message}\n${USAGE}\n`);
      return 2;
    }
    const msg = err instanceof SyncCtxError || err instanceof Error ? err.message : String(err);
    process.stderr.write(`error: ${msg}\n`);
    return 1;
  }
}

process.exitCode = main(process.argv.slice(2));
