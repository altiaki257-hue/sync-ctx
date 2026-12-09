import { createHash } from 'node:crypto';
import type { BlockRecord, Section, Tokenizer } from './types.js';
import { FenceTracker, isTableLine } from './markdown.js';
import { levelsMatch, type Membership, type ParsedDoc } from './parser.js';

/**
 * Short repeated chunks ("Yes.", "---") often carry meaning at each position, so only
 * chunks at least this long (or whole `@include` slices) are deduplicated.
 */
export const DEDUP_MIN_CHARS = 80;

export function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

const TOKEN_RE = /[A-Za-z]+|[0-9]+|[^\S\n]+|\n+|[^\sA-Za-z0-9]/g;

/**
 * Deterministic BPE approximation. Word runs cost ~1 token per 5 letters, digit runs per 3,
 * each symbol 1 (so punctuation-dense code costs more than prose), newline runs 1, and
 * indentation ~1 per 4 spaces while single spaces merge into the next word.
 */
export function estimateTokens(text: string): number {
  let n = 0;
  for (const m of text.matchAll(TOKEN_RE)) {
    const s = m[0];
    const c = s.charCodeAt(0);
    if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122)) n += Math.ceil(s.length / 5);
    else if (c >= 48 && c <= 57) n += Math.ceil(s.length / 3);
    else if (c === 10) n += 1;
    else if (c === 32 || c === 9 || /^\s/.test(s)) n += s.length >= 2 ? Math.ceil(s.length / 4) : 0;
    else n += 1;
  }
  return n;
}

interface StripResult {
  text: string;
  open: boolean;
  removed: boolean;
}

/** Removes closed HTML comments outside inline code; an opener with no closer anywhere later stays literal. */
function stripComments(line: string, inComment: boolean, closesLater: () => boolean): StripResult {
  let out = '';
  let i = 0;
  let removed = false;
  if (inComment) {
    const end = line.indexOf('-->');
    if (end < 0) return { text: '', open: true, removed: true };
    i = end + 3;
    removed = true;
  }
  while (i < line.length) {
    if (line[i] === '`') {
      let run = 1;
      while (line[i + run] === '`') run++;
      const fence = '`'.repeat(run);
      let close = line.indexOf(fence, i + run);
      while (close >= 0 && line[close + run] === '`') {
        let j = close;
        while (line[j] === '`') j++;
        close = line.indexOf(fence, j);
      }
      if (close >= 0) {
        out += line.slice(i, close + run);
        i = close + run;
      } else {
        out += fence;
        i += run;
      }
      continue;
    }
    if (line.startsWith('<!--', i)) {
      const end = line.indexOf('-->', i + 4);
      if (end >= 0) {
        removed = true;
        i = end + 3;
        continue;
      }
      if (closesLater()) return { text: out, open: true, removed: true };
      out += '<!--';
      i += 4;
      continue;
    }
    out += line[i];
    i++;
  }
  return { text: out, open: false, removed };
}

/**
 * Lossless Markdown compaction. Outside fenced code and table rows: strips HTML comments,
 * trims trailing whitespace (keeping two-space hard breaks), collapses blank-line runs.
 * Fenced code and any line containing `|` are passed through byte-for-byte.
 */
export function compactMarkdown(text: string): string {
  const src = text.replace(/\r\n?/g, '\n').split('\n');
  const kept: { s: string; verbatim: boolean }[] = [];
  const fence = new FenceTracker();
  let inComment = false;
  for (let i = 0; i < src.length; i++) {
    const line = src[i] as string;
    if (!inComment && (fence.step(line) || isTableLine(line))) {
      kept.push({ s: line, verbatim: true });
      continue;
    }
    const r = stripComments(line, inComment, () => src.slice(i + 1).some((l) => l.includes('-->')));
    inComment = r.open;
    if (r.removed && r.text.trim() === '') continue;
    const next = src[i + 1];
    const hardBreak = / {2,}$/.test(r.text) && r.text.trim() !== '' && next !== undefined && next.trim() !== '';
    kept.push({ s: hardBreak ? `${r.text.trimEnd()}  ` : r.text.trimEnd(), verbatim: false });
  }
  const out: string[] = [];
  let prevBlank = true;
  for (const { s, verbatim } of kept) {
    const blank = !verbatim && s === '';
    if (blank && prevBlank) continue;
    out.push(s);
    prevBlank = blank;
  }
  // Verbatim blank lines live inside fences, which always end with a delimiter line, so a trailing '' is prose.
  while (out.length && out[out.length - 1] === '') out.pop();
  return out.join('\n');
}

export function trimBlankEdges(text: string): string {
  return text.replace(/^(?:[ \t]*\n)+/, '').replace(/(?:\n[ \t]*)+$/, '');
}

function dedupKey(text: string): string {
  return text
    .split('\n')
    .map((l) => l.trimEnd())
    .join('\n')
    .trim();
}

export interface RenderOptions {
  compact: boolean;
  tokenizer: Tokenizer;
}

export interface RenderedTarget {
  preamble: string[];
  body: string[];
  blocks: BlockRecord[];
  dedupedBlocks: number;
}

/**
 * Renders one target as Markdown pieces (headings and content chunks), preamble section
 * first. Ancestor headings are emitted lazily, so headings with no included content vanish.
 */
export function renderTarget(doc: ParsedDoc, m: Membership, includeUntagged: boolean, opts: RenderOptions): RenderedTarget {
  const seen = new Set<string>();
  const blocks: BlockRecord[] = [];
  let dedupedBlocks = 0;

  const render = (section: Section): string[] => {
    const pieces: string[] = [];
    const emitted = new Set<number>();
    const ordinals = new Map<string, number>();
    for (const c of doc.chunks) {
      if (c.section !== section) continue;
      if (c.untagged ? !includeUntagged : !levelsMatch(c.levels, m)) continue;
      const raw = c.lines.join('\n');
      const text = opts.compact ? compactMarkdown(raw) : trimBlankEdges(raw);
      if (text.trim() === '') continue;
      const key = dedupKey(text);
      if (seen.has(key) && (c.include !== undefined || key.length >= DEDUP_MIN_CHARS)) {
        dedupedBlocks++;
        continue;
      }
      seen.add(key);
      const crumbs = c.headings.filter((h) => (h.section === 'structural' || h.section === section) && levelsMatch(h.levels, m));
      for (const h of crumbs) {
        if (emitted.has(h.id)) continue;
        emitted.add(h.id);
        pieces.push(opts.compact ? compactMarkdown(h.raw).trim() || h.raw.trim() : h.raw.trimEnd());
      }
      pieces.push(text);
      const path = crumbs.map((h) => h.text).join(' > ');
      const n = ordinals.get(path) ?? 0;
      ordinals.set(path, n + 1);
      blocks.push({
        key: `${section === 'preamble' ? 'pre' : 'body'}:${path}#${n}`,
        hash: sha256(text).slice(0, 16),
        tokens: opts.tokenizer(text),
        text,
        section,
        line: c.line,
      });
    }
    return pieces;
  };

  const preamble = render('preamble');
  const body = render('body');
  return { preamble, body, blocks, dedupedBlocks };
}

export function commonLeadingPieces(a: string[], b: string[]): number {
  let k = 0;
  while (k < a.length && k < b.length && a[k] === b[k]) k++;
  return k;
}
