import { createHash } from 'node:crypto';
import type { BlockRecord, Section, Tokenizer } from './types.js';
import { CommentTracker, FenceTracker, compactGfmTable, findGfmTables, maskInlineCode } from './markdown.js';
import { levelsMatch, type HeadingNode, type Membership, type ParsedDoc } from './parser.js';

/**
 * Short repeated chunks ("Yes.", "---") often carry meaning at each position, so only
 * chunks at least this long (or whole `@include` slices) are deduplicated.
 */
export const DEDUP_MIN_CHARS = 80;

export function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

const TOKEN_RE =
  /[|:+-]*-{3,}[|:+-]*|([^\sA-Za-z0-9])\1{2,}|===|!==|\*\*|=>|\/\/|\/\*|\*\/|<\/|\/>|->|::|<=|>=|&&|\|\||\?\?|\?\.|[A-Za-z]+|[0-9]+|\n+[^\S\n]*|[^\S\n]+|[^\sA-Za-z0-9]+/g;
const RULE_RUN = /^[|:+-]*-{3,}[|:+-]*$|^(.)\1{2,}$/;
const OPERATORS = new Set(['===', '!==', '**', '=>', '//', '/*', '*/', '</', '/>', '->', '::', '<=', '>=', '&&', '||', '??', '?.']);

/**
 * Deterministic, zero-dependency BPE approximation, calibrated (O9) to ~3.2-4.5 chars/token on prose and
 * TS/Python source. Word runs cost 1 per 6 letters, digit runs per 3; a newline run plus the following
 * indentation is 1 token (+1 per 8 columns); other whitespace runs of 2+ cost 1 per 8 and single spaces are free
 * (BPE merges them into the next token, punctuation included). Rules and repeated punctuation (`---`,
 * `|----|---|`, `===`, `...`) cost 1 per 8 chars, the common 2-3 char operators listed in `OPERATORS` 1, and
 * any other punctuation cluster 1 per 2 chars.
 */
export function estimateTokens(text: string): number {
  let n = 0;
  for (const m of text.matchAll(TOKEN_RE)) {
    const s = m[0];
    const c = s.charCodeAt(0);
    if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122)) n += Math.ceil(s.length / 6);
    else if (c >= 48 && c <= 57) n += Math.ceil(s.length / 3);
    else if (c === 10) n += 1 + Math.floor((s.length - s.lastIndexOf('\n') - 1) / 8);
    else if (/^\s/.test(s)) n += s.length >= 2 ? Math.ceil(s.length / 8) : 0;
    else if (s.length >= 3 && RULE_RUN.test(s)) n += Math.ceil(s.length / 8);
    else if (OPERATORS.has(s)) n += 1;
    else n += Math.ceil(s.length / 2);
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
  // Markers are located in the mask (as CommentTracker does); output is always sliced from the original line.
  const masked = maskInlineCode(line);
  let out = '';
  let i = 0;
  let removed = false;
  if (inComment) {
    const end = masked.indexOf('-->');
    if (end < 0) return { text: '', open: true, removed: true };
    i = end + 3;
    removed = true;
  }
  for (let start = masked.indexOf('<!--', i); start >= 0; start = masked.indexOf('<!--', i)) {
    out += line.slice(i, start);
    const end = masked.indexOf('-->', start + 4);
    if (end >= 0) {
      removed = true;
      i = end + 3;
      continue;
    }
    if (closesLater()) return { text: out, open: true, removed: true };
    out += '<!--';
    i = start + 4;
  }
  return { text: out + line.slice(i), open: false, removed };
}

const LIST_ITEM = /^ {0,3}(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$)/;
const INDENTED = /^(?: {4}|\t)/;
const PRE_OPEN = /^ {0,3}<pre(?:[\s>]|$)/i;
const PRE_CLOSE = /<\/pre>/i;

/**
 * Lossless Markdown compaction. Outside fenced code, indented code blocks and `<pre>` blocks: strips HTML
 * comments (a multi-line one only when its `-->` arrives before the next fence), trims trailing whitespace
 * (keeping two-space hard breaks) and collapses blank-line runs. Code and `<pre>` blocks pass through
 * byte-for-byte. GFM tables (O7) get single-space cell padding and a minimal delimiter row, re-parse-verified by
 * `compactGfmTable` (falling back to the comment-stripped rows); other lines with `|` are plain prose.
 */
export function compactMarkdown(text: string): string {
  const src = text.replace(/\r\n?/g, '\n').split('\n');
  const kept: { s: string; verbatim: boolean; table?: number }[] = [];
  const tableOf = new Map<number, number>();
  findGfmTables(src).forEach(([a, b], id) => {
    for (let i = a; i < b; i++) tableOf.set(i, id);
  });
  const fence = new FenceTracker();
  const comments = new CommentTracker(src);
  let inComment = false;
  let inPre = false;
  let inIndented = false;
  let inList = false;
  let prevBlank = true;
  const nextNonBlankIndented = (i: number): boolean => {
    for (let j = i + 1; j < src.length; j++) {
      const l = src[j] as string;
      if (l.trim() !== '') return INDENTED.test(l);
    }
    return false;
  };
  for (let i = 0; i < src.length; i++) {
    const line = src[i] as string;
    const blank = line.trim() === '';
    if (!inComment) {
      let verbatim = true;
      if (inPre) inPre = !PRE_CLOSE.test(line);
      else if (fence.step(line)) inIndented = false;
      else if (PRE_OPEN.test(line)) inPre = !PRE_CLOSE.test(line);
      // CommonMark: indented code cannot interrupt a paragraph, and indented lines inside a list continue the item.
      else if (!blank && INDENTED.test(line) && (inIndented || (prevBlank && !inList))) inIndented = true;
      else if (blank && inIndented && nextNonBlankIndented(i)) verbatim = true;
      else verbatim = false;
      if (verbatim) {
        kept.push({ s: line, verbatim: true });
        prevBlank = blank;
        continue;
      }
      if (!blank) inList = LIST_ITEM.test(line) || (inList && (!prevBlank || /^\s/.test(line)));
      inIndented = false;
    }
    const r = stripComments(line, inComment, () => comments.closesAfter(i));
    inComment = r.open;
    prevBlank = blank;
    if (r.removed && r.text.trim() === '') continue;
    const table = tableOf.get(i);
    if (table !== undefined) {
      kept.push({ s: r.text, verbatim: true, table });
      continue;
    }
    const next = src[i + 1];
    const hardBreak = / {2,}$/.test(r.text) && r.text.trim() !== '' && next !== undefined && next.trim() !== '';
    kept.push({ s: hardBreak ? `${r.text.trimEnd()}  ` : r.text.trimEnd(), verbatim: false });
  }
  const rows = new Map<number, (typeof kept)[number][]>();
  for (const k of kept) if (k.table !== undefined) rows.set(k.table, [...(rows.get(k.table) ?? []), k]);
  for (const group of rows.values()) {
    const compacted = compactGfmTable(group.map((k) => k.s));
    group.forEach((k, j) => (k.s = compacted[j] as string));
  }
  const out: string[] = [];
  let lastBlank = true;
  for (const { s, verbatim } of kept) {
    const blank = !verbatim && s === '';
    if (blank && lastBlank) continue;
    out.push(s);
    lastBlank = blank;
  }
  // Verbatim blank lines live inside fences or indented code and are always followed by a code line, so a trailing '' is prose.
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
  /** One entry per deduplicated block (rendered as a pointer line). */
  deduped: { key: string; line: number; containedIn?: { rel: string; startLine: number; endLine: number; line: number } }[];
  /** Rendered heading lines, in output order. */
  structure: string[];
  /** 1-based source line of each `preamble` piece (heading line or chunk start), parallel to `preamble`. */
  preambleLines: number[];
}

/**
 * Renders one target as Markdown pieces (headings and content chunks), preamble section first. Ancestor
 * headings are emitted lazily, so headings with no included content vanish. The heading stack is rebuilt per
 * target from the headings that target can see, so another target's heading never closes this one's section.
 */
export function renderTarget(doc: ParsedDoc, m: Membership, includeUntagged: boolean, opts: RenderOptions): RenderedTarget {
  const seen = new Map<string, { path: string; section: Section }>();
  // Raw include spans rendered in full so far, for O12 containment pointers.
  const spans: { rel: string; startLine: number; endLine: number; line: number; path: string; section: Section }[] = [];
  const blocks: BlockRecord[] = [];
  const deduped: RenderedTarget['deduped'] = [];
  const structure: string[] = [];
  const headingLine = (h: HeadingNode): string => (opts.compact ? compactMarkdown(h.raw).trim() || h.raw.trim() : h.raw.trimEnd());

  const render = (section: Section, carried: readonly HeadingNode[]): { pieces: string[]; lines: number[]; open: HeadingNode[] } => {
    const pieces: string[] = [];
    const lines: number[] = [];
    // The heading chain a reader is currently under in the output; a heading closed by another must be repeated.
    const open = carried.slice();
    const ordinals = new Map<string, number>();
    const stack: HeadingNode[] = [];
    let next = 0;
    for (const c of doc.chunks) {
      for (; next < c.headingCount; next++) {
        const h = doc.headings[next] as HeadingNode;
        if (!((h.section === 'structural' || h.section === section) && levelsMatch(h.levels, m))) continue;
        while (stack.length && (stack[stack.length - 1] as HeadingNode).level >= h.level) stack.pop();
        stack.push(h);
      }
      if (c.section !== section) continue;
      if (c.untagged ? !includeUntagged : !levelsMatch(c.levels, m)) continue;
      const raw = c.lines.join('\n');
      let text = opts.compact ? compactMarkdown(raw) : trimBlankEdges(raw);
      if (text.trim() === '') continue;
      const crumbs = stack.slice();
      const path = crumbs.map((h) => h.text).join(' > ');
      const dk = dedupKey(text);
      const first = seen.get(dk);
      const label = (at: { path: string; section: Section }): string => {
        const where = at.section === 'preamble' && section !== 'preamble' ? 'preamble' : at.path;
        return where && (where !== path || at.section !== section) ? `, under "${where}"` : '';
      };
      const dup = first !== undefined && (c.include !== undefined || dk.length >= DEDUP_MIN_CHARS);
      const span = c.includeSpan && !c.includeSpan.isOutline ? c.includeSpan : undefined;
      const host = !dup && span ? spans.find((a) => a.rel === span.rel && span.startLine >= a.startLine && span.endLine <= a.endLine) : undefined;
      if (dup) {
        const under = label(first);
        text = under ? `(see identical block${under.slice(1)} above)` : '(see identical block above)';
      } else if (host && span) {
        // The pointer names the include as written: compacted output prints no line numbers to look up.
        text = `(see ${span.rel}${span.selector ?? ''} above${label(host)})`;
      } else {
        if (!first) seen.set(dk, { path, section });
        if (span) spans.push({ ...span, line: c.line, path, section });
      }
      let kept = 0;
      while (kept < open.length && kept < crumbs.length && (open[kept] as HeadingNode).id === (crumbs[kept] as HeadingNode).id) kept++;
      // A deeper heading is on screen (from the preamble) but this chunk belongs to its ancestor: repeat the ancestor.
      const reopen = kept === crumbs.length && open.length > kept && kept > 0;
      open.length = kept;
      const emit = (h: HeadingNode): void => {
        const line = headingLine(h);
        pieces.push(line);
        lines.push(h.line);
        structure.push(line);
      };
      if (reopen) emit(crumbs[kept - 1] as HeadingNode);
      for (const h of crumbs.slice(kept)) {
        open.push(h);
        emit(h);
      }
      pieces.push(text);
      lines.push(c.line);
      const n = ordinals.get(path) ?? 0;
      ordinals.set(path, n + 1);
      const key = `${section === 'preamble' ? 'pre' : 'body'}:${path}#${n}`;
      if (dup) deduped.push({ key, line: c.line });
      else if (host && span) deduped.push({ key, line: c.line, containedIn: { rel: host.rel, startLine: host.startLine, endLine: host.endLine, line: host.line } });
      blocks.push({ key, hash: sha256(text).slice(0, 16), tokens: opts.tokenizer(text), text, section, line: c.line });
    }
    return { pieces, lines, open };
  };

  const pre = render('preamble', []);
  // Headings still open at the end of the preamble are already on screen: the body must not repeat them.
  const body = render('body', pre.open);
  return { preamble: pre.pieces, body: body.pieces, blocks, dedupedBlocks: deduped.length, deduped, structure, preambleLines: pre.lines };
}

export function commonLeadingPieces(a: string[], b: string[]): number {
  let k = 0;
  while (k < a.length && k < b.length && a[k] === b[k]) k++;
  return k;
}
