import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { SyncCtxError, type LineRangeRecord } from './types.js';
import { findCodeSymbols, outlineSource, type CodeSymbol } from './outline.js';
import { CommentTracker, DIRECTIVE_LIKE, FenceTracker, normalizeNewlines, parseHeading, slugify, stripInlineCode } from './markdown.js';

export const MAX_INCLUDE_BYTES = 512 * 1024;
export const MAX_INCLUDE_DEPTH = 8;
export const MAX_TOTAL_EXPANDED_BYTES = 2 * 1024 * 1024;

export interface IncludeContext {
  rootReal: string;
  maxDepth: number;
  maxBytes: number;
  /** Cumulative cap on bytes read across all (nested) includes of one compilation. */
  maxTotalBytes?: number;
  /** Running total; mutated during expansion. */
  usedBytes?: number;
  /** Receives the root-relative POSIX path of every file read by `@include`, at any depth. */
  deps?: Set<string>;
  /** Receives every `:Lx-Ly` include (any depth), for drift tracking. */
  lineRanges?: LineRangeRecord[];
}

export interface IncludeSpec {
  path: string;
  heading?: string;
  range?: [number, number];
  outline?: true;
}

export interface Site {
  file: string;
  line: number;
}

/** Raw-file span an include expanded: 1-based inclusive lines of `rel` (O12 containment dedup). */
export interface IncludeSpan {
  rel: string;
  startLine: number;
  endLine: number;
  /** `:outline` text is derived, not a raw span, so it never contains or is contained by another include. */
  isOutline?: boolean;
  /** The include's selector as written (`#Heading`, `#symbol`, `:L5-L9`, or `''` for a whole file). */
  selector?: string;
}

export interface IncludeResult {
  key: string;
  rel: string;
  lines: string[];
  span: IncludeSpan;
}

const INCLUDE_LINE = /^\s*@include(?:\s+(.*?))?\s*$/;

/** Directive argument (possibly empty) when `line` is an `@include` line, else null. */
export function matchInclude(line: string): string | null {
  const m = INCLUDE_LINE.exec(line);
  return m ? (m[1] ?? '') : null;
}

const fail = (site: Site, code: string, msg: string): never => {
  throw new SyncCtxError(code, msg, site.file, site.line);
};

export function parseIncludeSpec(arg: string, site: Site): IncludeSpec {
  let p = arg.trim();
  const spec: IncludeSpec = { path: p };
  if (p.endsWith(':outline')) {
    p = p.slice(0, -':outline'.length).trim();
    if (p.includes('#') || /:L\d+-L\d+$/.test(p)) {
      fail(site, 'INCLUDE_SPEC', ':outline cannot be combined with #heading or :Lstart-Lend');
    }
    if (!p) fail(site, 'INCLUDE_SYNTAX', '@include needs a relative path');
    return { path: p, outline: true };
  }
  const hash = p.indexOf('#');
  if (hash >= 0) {
    const heading = p.slice(hash + 1).trim();
    p = p.slice(0, hash).trim();
    if (!heading) fail(site, 'INCLUDE_SYNTAX', 'empty heading after "#" in @include');
    spec.heading = heading;
  } else {
    const m = /^(.*):L(\d+)-L(\d+)$/.exec(p);
    if (m) {
      const start = Number(m[2]);
      const end = Number(m[3]);
      if (start < 1 || end < start) fail(site, 'INCLUDE_RANGE', `invalid line range L${start}-L${end}`);
      p = (m[1] as string).trim();
      spec.range = [start, end];
    }
  }
  if (!p) fail(site, 'INCLUDE_SYNTAX', '@include needs a relative path');
  spec.path = p;
  return spec;
}

const SECRET_BASENAMES = [
  /^\.env/i,
  /\.key$/i,
  /\.pem$/i,
  /\.p12$/i,
  /\.pfx$/i,
  /^id_(?:rsa|ed25519|ecdsa|dsa)$/i,
  /^\.(?:npmrc|netrc)$/i,
  /^settings\.local\.json$/i,
  /^credentials/i,
];

export function isSecretPath(posixPath: string): boolean {
  // Windows silently drops trailing dots/spaces from names, so `.env.` opens `.env`.
  const segments = posixPath.split('/').map((s) => s.replace(/[. ]+$/, '')).filter(Boolean);
  if (segments.some((s) => s.toLowerCase() === '.git')) return true;
  const base = segments[segments.length - 1] ?? '';
  return SECRET_BASENAMES.some((re) => re.test(base));
}

export const toPosix = (p: string): string => p.split(path.sep).join('/');

export function escapesRoot(rel: string): boolean {
  return rel === '..' || rel.startsWith(`..${path.sep}`) || rel.startsWith('../') || path.isAbsolute(rel);
}

/** Validates an include path against the root boundary; returns its real path. Never reads a rejected file. */
export function resolveSafePath(p: string, fromDir: string, ctx: IncludeContext, site: Site): { real: string; rel: string } {
  if (p.includes('\0')) fail(site, 'INCLUDE_PATH', 'include path contains a NUL byte');
  if (p.startsWith('\\\\') || p.startsWith('//')) fail(site, 'INCLUDE_UNC', `UNC paths are not allowed: ${p}`);
  if (path.isAbsolute(p) || path.win32.isAbsolute(p) || path.posix.isAbsolute(p) || /^[A-Za-z]:/.test(p)) {
    fail(site, 'INCLUDE_ABSOLUTE', `absolute include paths are not allowed: ${p}`);
  }
  // ':' is never valid in a Windows path segment except as a drive or NTFS alternate-data-stream marker (`id.key::$DATA`).
  if (p.includes(':')) fail(site, 'INCLUDE_PATH', `":" is not allowed in include paths: ${p}`);
  const normalized = p.replace(/\\/g, '/');
  const resolved = path.resolve(fromDir, normalized);
  const rel = path.relative(ctx.rootReal, resolved);
  if (escapesRoot(rel)) fail(site, 'INCLUDE_ESCAPE', `include escapes root: ${p}`);
  if (isSecretPath(normalized) || isSecretPath(toPosix(rel))) fail(site, 'INCLUDE_SECRET', `refusing secret-shaped path: ${p}`);
  let real: string;
  try {
    // native variant expands Windows 8.3 short names so the secret/root checks see the canonical name.
    real = (realpathSync.native ?? realpathSync)(resolved);
  } catch {
    return fail(site, 'INCLUDE_MISSING', `include not found: ${p}`);
  }
  const realRel = path.relative(ctx.rootReal, real);
  if (escapesRoot(realRel)) fail(site, 'INCLUDE_SYMLINK_ESCAPE', `include resolves outside root via symlink: ${p}`);
  if (isSecretPath(toPosix(realRel))) fail(site, 'INCLUDE_SECRET', `refusing secret-shaped path: ${p}`);
  const st = statSync(real);
  if (!st.isFile()) fail(site, 'INCLUDE_NOT_FILE', `include is not a regular file: ${p}`);
  if (st.size > ctx.maxBytes) fail(site, 'INCLUDE_TOO_LARGE', `include exceeds ${ctx.maxBytes} bytes: ${p}`);
  return { real, rel: toPosix(realRel) };
}

function headingMatches(text: string, wanted: string): boolean {
  return text.toLowerCase() === wanted.toLowerCase() || slugify(text) === wanted.toLowerCase();
}

/**
 * Returns [startIndex, endIndex) of the heading subtree, ignoring headings inside code fences and HTML comments.
 * Throws INCLUDE_HEADING_AMBIGUOUS when more than one heading matches, so a later duplicate is never silently skipped.
 */
export function findHeadingSlice(lines: string[], wanted: string, site?: Site): [number, number] | null {
  const fence = new FenceTracker();
  const comments = new CommentTracker(lines);
  const heads: { i: number; level: number; match: boolean }[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as string;
    if (fence.step(line)) continue;
    if (comments.step(line, i)) continue;
    const h = parseHeading(line);
    if (h) heads.push({ i, level: h.level, match: headingMatches(h.text, wanted) });
  }
  const hits = heads.filter((h) => h.match);
  if (hits.length > 1) {
    throw new SyncCtxError(
      'INCLUDE_HEADING_AMBIGUOUS',
      `heading "${wanted}" is ambiguous: matches lines ${hits.map((h) => h.i + 1).join(', ')}`,
      site?.file,
      site?.line,
    );
  }
  const first = hits[0];
  if (!first) return null;
  const next = heads.find((h) => h.i > first.i && h.level <= first.level);
  return [first.i, next ? next.i : lines.length];
}

const PLAIN_TEXT_EXT = /\.(?:md|mdx|markdown|txt)$/i;

/** Wraps raw (non-Markdown) file lines in a backtick fence longer than any backtick run inside, so compaction never rewrites code. */
export function fenceCode(rel: string, lines: string[]): string[] {
  let ticks = 3;
  for (const l of lines) for (const m of l.matchAll(/`+/g)) ticks = Math.max(ticks, m[0].length + 1);
  const ext = path.posix.extname(rel).slice(1).toLowerCase();
  const lang = /^[a-z0-9+#-]+$/.test(ext) ? ext : '';
  const fence = '`'.repeat(ticks);
  return [`${fence}${lang}`, ...lines, fence];
}

function readLines(real: string): string[] {
  const lines = normalizeNewlines(readFileSync(real, 'utf8')).split('\n');
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/** Resolves one `@include` argument to fully expanded lines. `stack` holds the keys of the files currently being expanded. */
export function resolveInclude(arg: string, fromDir: string, ctx: IncludeContext, site: Site, stack: string[]): IncludeResult {
  const spec = parseIncludeSpec(arg, site);
  const { real, rel } = resolveSafePath(spec.path, fromDir, ctx, site);
  ctx.deps?.add(rel);
  if (spec.outline) {
    if (stack.length > ctx.maxDepth) fail(site, 'INCLUDE_DEPTH', `include depth exceeds ${ctx.maxDepth}`);
    const all = readLines(real);
    if (ctx.maxTotalBytes !== undefined) {
      ctx.usedBytes = (ctx.usedBytes ?? 0) + Buffer.byteLength(all.join('\n'), 'utf8');
      if (ctx.usedBytes > ctx.maxTotalBytes) fail(site, 'INCLUDE_LIMIT', `total expanded include size exceeds ${ctx.maxTotalBytes} bytes`);
    }
    // Leaf: outline text is never scanned for nested @include directives.
    return { key: `outline:${rel}`, rel, lines: outlineSource(rel, all, site), span: { rel, startLine: 1, endLine: all.length, isOutline: true } };
  }
  const symbolMode = spec.heading !== undefined && SYMBOL_EXT.test(rel);
  const selector = spec.heading
    ? `#${symbolMode ? spec.heading : slugify(spec.heading)}`
    : spec.range
      ? `:L${spec.range[0]}-L${spec.range[1]}`
      : '';
  const key = rel + selector;
  if (stack.includes(key) || stack.includes(rel)) {
    fail(site, 'INCLUDE_CYCLE', `circular include: ${[...stack, key].join(' -> ')}`);
  }
  if (stack.length > ctx.maxDepth) fail(site, 'INCLUDE_DEPTH', `include depth exceeds ${ctx.maxDepth}`);

  const all = readLines(real);
  let lines = all;
  let offset = 0;
  let end = all.length;
  if (symbolMode) {
    const [a, b] = findSymbolSpan(all, rel, spec.heading as string, site);
    offset = a - 1;
    end = b;
    lines = all.slice(a - 1, b);
  } else if (spec.heading) {
    const slice = findHeadingSlice(all, spec.heading, site);
    if (!slice) fail(site, 'INCLUDE_HEADING', `heading "${spec.heading}" not found in ${rel}`);
    [offset, end] = slice as [number, number];
    lines = all.slice(offset, end);
  } else if (spec.range) {
    const [a, b] = spec.range;
    if (b > all.length) fail(site, 'INCLUDE_RANGE', `line range L${a}-L${b} out of bounds (${rel} has ${all.length} lines)`);
    offset = a - 1;
    end = b;
    lines = all.slice(a - 1, b);
    ctx.lineRanges?.push({
      file: rel,
      startLine: a,
      endLine: b,
      hash: createHash('sha256').update(lines.join('\n')).digest('hex'),
      sourceLine: site.line,
    });
  }
  if (ctx.maxTotalBytes !== undefined) {
    ctx.usedBytes = (ctx.usedBytes ?? 0) + Buffer.byteLength(lines.join('\n'), 'utf8');
    if (ctx.usedBytes > ctx.maxTotalBytes) fail(site, 'INCLUDE_LIMIT', `total expanded include size exceeds ${ctx.maxTotalBytes} bytes`);
  }
  // Unlike `key`, the heading is not slugified, so a pointer reads like the source's own include.
  const span: IncludeSpan = { rel, startLine: offset + 1, endLine: end, selector: spec.heading ? `#${spec.heading}` : selector };
  // Fenced code is a verbatim leaf: `@include`, sync directives and ``` inside its strings or docstrings are program text.
  const isCode = symbolMode || (!spec.heading && !PLAIN_TEXT_EXT.test(rel));
  if (!isCode) return { key, rel, lines: expandIncludes(lines, path.dirname(real), ctx, rel, offset, [...stack, key]), span };
  const mark = /\.py$/i.test(rel) ? '#' : '//';
  const body = symbolMode ? [`${mark} ${rel} L${offset + 1}-${end}`, ...lines] : lines;
  return { key, rel, lines: fenceCode(rel, body), span };
}

/** Extensions whose `#name` selector names a code symbol (via `findCodeSymbols`), not a heading. */
const SYMBOL_EXT = /\.(?:[mc]?ts|tsx|[mc]?js|jsx|py)$/i;
const MAX_LISTED_SYMBOLS = 15;

/**
 * 1-based inclusive `[docStartLine, endLine]` of the symbol `name` (exact, case-sensitive). Contiguous same-name
 * functions (TS overload signatures + implementation, Python `@overload`s) merge into one span. Fails closed:
 * missing, ambiguous or unparseable (`incomplete`) input throws instead of guessing a span.
 */
function findSymbolSpan(lines: string[], rel: string, name: string, site: Site): [number, number] {
  const ext = /\.d\.[mc]?ts$/i.exec(rel)?.[0] ?? path.posix.extname(rel);
  const { symbols, incomplete } = findCodeSymbols(lines.join('\n'), ext);
  if (incomplete) {
    fail(site, 'INCLUDE_SYMBOL_INCOMPLETE', `cannot extract "${name}" from ${rel}: unbalanced brackets or an unclosed string/comment; fix the file or use :Lstart-Lend`);
  }
  const hits = symbols.flatMap((s, i) => (s.name === name ? [i] : []));
  if (hits.length === 0) {
    const names = [...new Set(symbols.map((s) => s.name))];
    const shown = names.slice(0, MAX_LISTED_SYMBOLS).join(', ') + (names.length > MAX_LISTED_SYMBOLS ? ', ...' : '');
    fail(site, 'INCLUDE_SYMBOL_MISSING', `symbol "${name}" not found in ${rel}; available: ${shown || '(none)'}`);
  }
  const matched = hits.map((i) => symbols[i] as CodeSymbol);
  const overloads = matched.every((s) => s.kind === 'function') && hits.every((i, k) => k === 0 || i === (hits[k - 1] as number) + 1);
  if (matched.length > 1 && !overloads) {
    const where = matched.map((s) => `L${s.startLine} ${s.kind}`).join(', ');
    fail(site, 'INCLUDE_SYMBOL_AMBIGUOUS', `symbol "${name}" is ambiguous in ${rel}: ${where}`);
  }
  const first = matched[0] as CodeSymbol;
  const start = first.docStartLine;
  const end = Math.max(...matched.map((s) => s.endLine));
  if (end < start || matched.some((s) => s.endLine < s.startLine) || start < 1 || end > lines.length) {
    fail(site, 'INCLUDE_SYMBOL_INCOMPLETE', `symbol "${name}" in ${rel} has no valid line span (L${start}-L${end})`);
  }
  return [start, end];
}

function expandIncludes(lines: string[], fromDir: string, ctx: IncludeContext, file: string, offset: number, stack: string[]): string[] {
  const fence = new FenceTracker();
  const comments = new CommentTracker(lines);
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as string;
    const site = { file, line: offset + i + 1 };
    if (fence.step(line, site.line) || comments.step(line, i)) {
      out.push(line);
      continue;
    }
    if (DIRECTIVE_LIKE.test(stripInlineCode(line))) fail(site, 'INCLUDE_DIRECTIVE', 'sync directives are not allowed inside included files');
    const arg = matchInclude(line);
    if (arg !== null) {
      out.push(...resolveInclude(arg, fromDir, ctx, site, stack).lines);
      continue;
    }
    out.push(line);
  }
  if (fence.open) {
    throw new SyncCtxError('INCLUDE_OPEN_FENCE', 'included slice ends inside an open code fence', file, fence.open.line);
  }
  return out;
}
