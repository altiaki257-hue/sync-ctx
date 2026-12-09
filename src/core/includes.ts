import { readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { SyncCtxError } from './types.js';
import { outlineSource } from './outline.js';
import { DIRECTIVE_LIKE, FenceTracker, normalizeNewlines, parseHeading, slugify, stripInlineCode } from './markdown.js';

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

export interface IncludeResult {
  key: string;
  rel: string;
  lines: string[];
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

const SECRET_BASENAMES = [/^\.env/i, /\.key$/i, /\.pem$/i, /\.p12$/i, /^settings\.local\.json$/i, /^credentials/i];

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

/** Returns [startIndex, endIndex) of the heading subtree, ignoring headings inside code fences. */
export function findHeadingSlice(lines: string[], wanted: string): [number, number] | null {
  const fence = new FenceTracker();
  let start = -1;
  let level = 0;
  for (let i = 0; i < lines.length; i++) {
    if (fence.step(lines[i] as string)) continue;
    const h = parseHeading(lines[i] as string);
    if (!h) continue;
    if (start < 0) {
      if (headingMatches(h.text, wanted)) {
        start = i;
        level = h.level;
      }
    } else if (h.level <= level) {
      return [start, i];
    }
  }
  return start < 0 ? null : [start, lines.length];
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
    return { key: `outline:${rel}`, rel, lines: outlineSource(rel, all, site) };
  }
  const selector = spec.heading ? `#${slugify(spec.heading)}` : spec.range ? `:L${spec.range[0]}-L${spec.range[1]}` : '';
  const key = rel + selector;
  if (stack.includes(key) || stack.includes(rel)) {
    fail(site, 'INCLUDE_CYCLE', `circular include: ${[...stack, key].join(' -> ')}`);
  }
  if (stack.length > ctx.maxDepth) fail(site, 'INCLUDE_DEPTH', `include depth exceeds ${ctx.maxDepth}`);

  const all = readLines(real);
  let lines = all;
  let offset = 0;
  if (spec.heading) {
    const slice = findHeadingSlice(all, spec.heading);
    if (!slice) fail(site, 'INCLUDE_HEADING', `heading "${spec.heading}" not found in ${rel}`);
    [offset] = slice as [number, number];
    lines = all.slice(...(slice as [number, number]));
  } else if (spec.range) {
    const [a, b] = spec.range;
    if (b > all.length) fail(site, 'INCLUDE_RANGE', `line range L${a}-L${b} out of bounds (${rel} has ${all.length} lines)`);
    offset = a - 1;
    lines = all.slice(a - 1, b);
  }
  if (ctx.maxTotalBytes !== undefined) {
    ctx.usedBytes = (ctx.usedBytes ?? 0) + Buffer.byteLength(lines.join('\n'), 'utf8');
    if (ctx.usedBytes > ctx.maxTotalBytes) fail(site, 'INCLUDE_LIMIT', `total expanded include size exceeds ${ctx.maxTotalBytes} bytes`);
  }
  return { key, rel, lines: expandIncludes(lines, path.dirname(real), ctx, rel, offset, [...stack, key]) };
}

function expandIncludes(lines: string[], fromDir: string, ctx: IncludeContext, file: string, offset: number, stack: string[]): string[] {
  const fence = new FenceTracker();
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as string;
    const site = { file, line: offset + i + 1 };
    if (fence.step(line, site.line)) {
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
