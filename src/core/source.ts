import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { SyncCtxError, type CompileOptions, type Frontmatter, type LineRangeRecord } from './types.js';
import { parseFrontmatter, splitFrontmatter } from './frontmatter.js';
import { MAX_INCLUDE_BYTES, MAX_INCLUDE_DEPTH, MAX_TOTAL_EXPANDED_BYTES, escapesRoot, toPosix } from './includes.js';
import { normalizeNewlines } from './markdown.js';
import { parseBody, type ParsedDoc } from './parser.js';
import { sha256 } from './optimize.js';

// Native variant expands Windows 8.3 short names, matching the include resolver, so root comparisons agree.
const realpath = realpathSync.native ?? realpathSync;

function realOrFail(p: string, what: string): string {
  try {
    return realpath(p);
  } catch {
    throw new SyncCtxError('NOT_FOUND', `${what} not found: ${p}`);
  }
}

export interface LoadedSource {
  /** Real path of the source. */
  srcReal: string;
  rootReal: string;
  /** Source path relative to root, POSIX separators. */
  file: string;
  /** Raw decoded text: BOM and original newlines intact. */
  raw: string;
  /** sha256 of the raw UTF-8 bytes (the file's bytes, or `sourceText` encoded). */
  rawSha: string;
}

/** Validates root confinement and size, then loads the source from disk or from `options.sourceText`. */
export function loadSource(sourcePath: string, options: CompileOptions): LoadedSource {
  const abs = path.resolve(sourcePath);
  const rootReal = realOrFail(path.resolve(options.root ?? path.dirname(abs)), 'root');
  const srcReal = realOrFail(abs, 'source');
  const relRaw = path.relative(rootReal, srcReal);
  if (escapesRoot(relRaw)) throw new SyncCtxError('SOURCE_OUTSIDE_ROOT', `source is outside root ${rootReal}`, toPosix(abs));
  const file = toPosix(relRaw);
  const st = statSync(srcReal);
  if (!st.isFile()) throw new SyncCtxError('NOT_FILE', 'source is not a regular file', file);

  let bytes: Buffer;
  if (options.sourceText !== undefined) {
    bytes = Buffer.from(options.sourceText, 'utf8');
    if (bytes.length > MAX_INCLUDE_BYTES) throw new SyncCtxError('TOO_LARGE', `source exceeds ${MAX_INCLUDE_BYTES} bytes`, file);
  } else {
    if (st.size > MAX_INCLUDE_BYTES) throw new SyncCtxError('TOO_LARGE', `source exceeds ${MAX_INCLUDE_BYTES} bytes`, file);
    bytes = readFileSync(srcReal);
  }
  return {
    srcReal,
    rootReal,
    file,
    raw: options.sourceText ?? bytes.toString('utf8'),
    rawSha: createHash('sha256').update(bytes).digest('hex'),
  };
}

export interface ParsedSource extends LoadedSource {
  /** Normalized text (no BOM, LF newlines). */
  text: string;
  sourceSha: string;
  frontmatter: Frontmatter;
  doc: ParsedDoc;
  /** Source plus every transitively included file, root-relative POSIX, sorted. */
  dependencies: string[];
  /** Every `:Lx-Ly` include, in expansion order. */
  lineRanges: LineRangeRecord[];
}

export function parseSource(sourcePath: string, options: CompileOptions): ParsedSource {
  const loaded = loadSource(sourcePath, options);
  const { file, srcReal, rootReal } = loaded;
  const text = normalizeNewlines(loaded.raw);
  const { fmLines, body, bodyStartLine } = splitFrontmatter(text, file);
  const frontmatter = parseFrontmatter(fmLines, file);
  const deps = new Set<string>([file]);
  const lineRanges: LineRangeRecord[] = [];
  const doc = parseBody(body, bodyStartLine, frontmatter, {
    file,
    dir: path.dirname(srcReal),
    sourceKey: file,
    include: {
      rootReal,
      maxDepth: MAX_INCLUDE_DEPTH,
      maxBytes: MAX_INCLUDE_BYTES,
      maxTotalBytes: options.maxTotalExpandedBytes ?? MAX_TOTAL_EXPANDED_BYTES,
      usedBytes: 0,
      deps,
      lineRanges,
    },
  });
  return { ...loaded, text, sourceSha: sha256(text), frontmatter, doc, dependencies: [...deps].sort(), lineRanges };
}
