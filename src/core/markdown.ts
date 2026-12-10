export interface FenceInfo {
  char: '`' | '~';
  len: number;
  line: number;
}

// Any indentation is accepted so fences nested in list items are still recognised.
const FENCE_OPEN = /^\s*(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE = /^\s*(`{3,}|~{3,})\s*$/;
const HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/;

export function matchFenceOpen(line: string): { char: '`' | '~'; len: number } | null {
  const m = FENCE_OPEN.exec(line);
  if (!m) return null;
  const run = m[1] as string;
  const char = run[0] as '`' | '~';
  // CommonMark: a backtick fence's info string may not contain backticks.
  if (char === '`' && (m[2] as string).includes('`')) return null;
  return { char, len: run.length };
}

export class FenceTracker {
  open: FenceInfo | null = null;

  /** Feeds one line; true when the line is fenced code or a fence delimiter. */
  step(line: string, lineNo = 0): boolean {
    if (this.open) {
      const m = FENCE_CLOSE.exec(line);
      if (m) {
        const run = m[1] as string;
        if (run[0] === this.open.char && run.length >= this.open.len) this.open = null;
      }
      return true;
    }
    const o = matchFenceOpen(line);
    if (o) {
      this.open = { ...o, line: lineNo };
      return true;
    }
    return false;
  }
}

export function parseHeading(line: string): { level: number; text: string } | null {
  const m = HEADING.exec(line);
  if (!m) return null;
  return { level: (m[1] as string).length, text: (m[2] ?? '').trim() };
}

/** GitHub-style anchor slug. */
export function slugify(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .replace(/\s/g, '-');
}

// GFM trims only spaces and tabs around cells; `String.trim` would also eat NBSP and other Unicode spaces.
const trimCell = (s: string): string => s.replace(/^[ \t]+|[ \t]+$/g, '');

/** End index of the first backtick run of exactly `len` at or after `from` (a code span's closer), or -1. */
function closingRun(s: string, from: number, len: number): number {
  for (let j = from; j < s.length; ) {
    if (s[j] !== '`') {
      j++;
      continue;
    }
    let k = j;
    while (s[k] === '`') k++;
    if (k - j === len) return k;
    j = k;
  }
  return -1;
}

/**
 * Splits a GFM table row into cells, trimmed of spaces/tabs. Escaped `\|` and pipes inside backtick code
 * spans never split; one leading and one trailing (unescaped) pipe are optional and dropped.
 */
export function splitTableRow(line: string): string[] {
  const s = trimCell(line);
  const cells: string[] = [];
  let cur = '';
  let i = s.startsWith('|') ? 1 : 0;
  let backslashes = 0;
  let endedOnPipe = false;
  while (i < s.length) {
    const ch = s[i] as string;
    endedOnPipe = false;
    if (ch === '`' && backslashes % 2 === 0) {
      let run = 1;
      while (s[i + run] === '`') run++;
      const close = closingRun(s, i + run, run);
      const end = close >= 0 ? close : i + run;
      cur += s.slice(i, end);
      i = end;
      backslashes = 0;
      continue;
    }
    if (ch === '|' && backslashes % 2 === 0) {
      cells.push(trimCell(cur));
      cur = '';
      endedOnPipe = true;
    } else cur += ch;
    backslashes = ch === '\\' ? backslashes + 1 : 0;
    i++;
  }
  if (!endedOnPipe || cur !== '') cells.push(trimCell(cur));
  return cells;
}

export type TableAlign = 'none' | 'left' | 'right' | 'center';

export interface GfmTable {
  alignments: TableAlign[];
  /** Header row first, then body rows; cells trimmed. */
  rows: string[][];
}

const DELIM_CELL = /^:?-+:?$/;
const DELIM_ROW = /^\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?$/;
const TABLE_INDENT = /^ {0,3}[^ \t]/;
const BLOCK_START = /^ {0,3}(?:[-*+](?:[ \t]|$)|\d{1,9}[.)](?:[ \t]|$)|>)/;
const PRE_OPEN = /^ {0,3}<pre(?:[\s>]|$)/i;
const PRE_CLOSE = /<\/pre>/i;

function isDelimiterRow(line: string): boolean {
  return TABLE_INDENT.test(line) && line.includes('|') && !BLOCK_START.test(line) && DELIM_ROW.test(trimCell(line));
}

/** Parses table lines (header, delimiter, body rows) into alignments and trimmed cells; null when not a valid GFM table. */
export function parseGfmTable(lines: readonly string[]): GfmTable | null {
  if (lines.length < 2 || !isDelimiterRow(lines[1] as string)) return null;
  const header = splitTableRow(lines[0] as string);
  const delim = splitTableRow(lines[1] as string);
  if (header.length !== delim.length || !delim.every((c) => DELIM_CELL.test(c))) return null;
  const alignments = delim.map((c): TableAlign => {
    const l = c.startsWith(':');
    const r = c.endsWith(':');
    return l && r ? 'center' : l ? 'left' : r ? 'right' : 'none';
  });
  return { alignments, rows: [header, ...lines.slice(2).map(splitTableRow)] };
}

/**
 * GFM tables as `[start, end)` line ranges: a header row with `|`, then a delimiter row with the same cell count
 * (both indented < 4 spaces, header not a list item/quote/heading), then rows up to a blank line, fence,
 * heading, list item, quote or line without `|`. Lines in fences, `<pre>` or HTML comments never take part.
 */
export function findGfmTables(lines: readonly string[]): [number, number][] {
  const fence = new FenceTracker();
  const comments = new CommentTracker(lines);
  const usable: boolean[] = [];
  let inPre = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as string;
    usable[i] = false;
    if (inPre) inPre = !PRE_CLOSE.test(line);
    else if (fence.step(line)) continue;
    else if (comments.step(line, i) || comments.openAt !== null) continue;
    else if (PRE_OPEN.test(line)) inPre = !PRE_CLOSE.test(line);
    else usable[i] = true;
  }
  const rowLike = (i: number): boolean => {
    const l = lines[i] as string;
    return usable[i] === true && TABLE_INDENT.test(l) && l.includes('|') && !BLOCK_START.test(l) && !parseHeading(l);
  };
  const out: [number, number][] = [];
  for (let i = 0; i + 1 < lines.length; i++) {
    if (!rowLike(i) || !usable[i + 1] || !isDelimiterRow(lines[i + 1] as string)) continue;
    if (!parseGfmTable([lines[i] as string, lines[i + 1] as string])) continue;
    let j = i + 2;
    while (j < lines.length && rowLike(j) && !matchFenceOpen(lines[j] as string)) j++;
    out.push([i, j]);
    i = j - 1;
  }
  return out;
}

const ALIGN_MARK: Record<TableAlign, string> = { none: '-', left: ':-', right: '-:', center: ':-:' };

/**
 * Rewrites a GFM table with single-space cell padding and a minimal delimiter row (`|-|:-:|`), keeping cell text
 * byte-for-byte. Zero-loss guard: both versions are re-parsed and must give the same alignments and cells, else
 * the input lines come back unchanged.
 */
export function compactGfmTable(lines: readonly string[]): string[] {
  const before = parseGfmTable(lines);
  if (!before) return lines.slice();
  const lead = /^ */.exec(lines[0] as string)?.[0] ?? '';
  const row = (cells: string[]): string => `${lead}|${cells.map((c) => (c === '' ? ' ' : ` ${c} `)).join('|')}|`;
  const [header, ...body] = before.rows as [string[], ...string[][]];
  const out = [row(header), `${lead}|${before.alignments.map((a) => ALIGN_MARK[a]).join('|')}|`, ...body.map(row)];
  const after = parseGfmTable(out);
  return after && JSON.stringify(after) === JSON.stringify(before) ? out : lines.slice();
}

export interface LineScan {
  /** `[start, end)` ranges of `line` that are HTML comment text. */
  comments: [number, number][];
  /** `[start, end)` ranges of inline code spans outside comments. */
  code: [number, number][];
  /** A comment is still open at the end of the line. */
  open: boolean;
}

/**
 * The one scanner for comments and inline code; separate scanners that disagree leak hidden text or drop visible
 * text. As in CommonMark, whichever starts first wins: inside a code span `<!--`/`-->` are literal, and inside a
 * comment backticks are literal, so the first `-->` closes it. A `<!--` with no `-->` on the line opens a comment
 * only when `closesLater()`.
 */
export function scanLine(line: string, inside: boolean, closesLater: () => boolean): LineScan {
  const comments: [number, number][] = [];
  const code: [number, number][] = [];
  let i = 0;
  if (inside) {
    const end = line.indexOf('-->');
    if (end < 0) return { comments: [[0, line.length]], code, open: true };
    i = end + 3;
    comments.push([0, i]);
  }
  while (i < line.length) {
    if (line[i] === '\\' && (line[i + 1] === '\\' || line[i + 1] === '`')) {
      i += 2;
    } else if (line[i] === '`') {
      let j = i;
      while (line[j] === '`') j++;
      const end = closingRun(line, j, j - i);
      if (end >= 0) code.push([i, end]);
      i = end >= 0 ? end : j;
    } else if (line.startsWith('<!--', i)) {
      const end = line.indexOf('-->', i + 4);
      if (end >= 0) {
        comments.push([i, end + 3]);
        i = end + 3;
      } else if (closesLater()) {
        comments.push([i, line.length]);
        return { comments, code, open: true };
      } else i += 4;
    } else i++;
  }
  return { comments, code, open: false };
}

/** `line` without the given ascending, non-overlapping `[start, end)` ranges. */
export function cutRanges(line: string, ranges: readonly [number, number][]): string {
  let out = '';
  let pos = 0;
  for (const [start, end] of ranges) {
    out += line.slice(pos, start);
    pos = end;
  }
  return out + line.slice(pos);
}

export function stripInlineCode(line: string): string {
  return cutRanges(line, scanLine(line, false, () => false).code);
}

export function normalizeNewlines(text: string): string {
  return text.replace(/^﻿/, '').replace(/\r\n?/g, '\n');
}

// `(?![\w-])` rather than `\b`, so prose such as `@end-of-life` is not taken for `@end`.
export const DIRECTIVE_LIKE = /<!--\s*@(?:sync|preamble|end)(?![\w-])/;

/**
 * Looser, case-insensitive shape of a directive (`@Sync:`, `@synch:`, `@Preambel:`, `@End -->`). Without it a typo'd
 * directive is a plain HTML comment and its block's content is silently re-routed or dropped.
 */
export const DIRECTIVE_TYPO =
  /<!--\s*@\s*(?:(?:sync|synch|preamble|preambel)\s*:|(?:sync|synch|preamble|preambel)\s+[\w!]|(?:sync|synch|preamble|preambel|end)\s*-->)/i;

/**
 * Tracks multi-line `<!-- ... -->` comments outside fenced code. A comment only counts as open when its `-->`
 * arrives before the next fence line: an opener that would swallow a code fence (or never closes) stays literal,
 * matching `compactMarkdown`, so no comment state ever spans fenced code.
 */
export class CommentTracker {
  /** 0-based index of the line that opened the current comment, or null. */
  openAt: number | null = null;
  /** Comment ranges of the line last fed to `step`. */
  spans: readonly [number, number][] = [];
  private readonly closesAt: Int32Array;

  /** `barrier` marks extra lines a comment may never span (the parser passes its directive lines). */
  constructor(lines: readonly string[], barrier?: (line: string) => boolean) {
    // closesAt[i]: does a `-->` occur on some line j >= i before any fence (or barrier) line? (1 = yes, 0 = no)
    this.closesAt = new Int32Array(lines.length + 1);
    for (let j = lines.length - 1; j >= 0; j--) {
      const l = lines[j] as string;
      const wall = matchFenceOpen(l) !== null || (barrier?.(l) ?? false);
      this.closesAt[j] = wall ? 0 : l.includes('-->') ? 1 : (this.closesAt[j + 1] as number);
    }
  }

  /** True when a comment opened on line `i - 1` or earlier would close on a later line before any fence. */
  closesAfter(i: number): boolean {
    return this.closesAt[i + 1] === 1;
  }

  /**
   * Feeds non-fenced line `i`; returns true when the line starts inside a comment. Afterwards `openAt` says
   * whether a comment is still open at the end of the line.
   */
  step(line: string, i: number): boolean {
    const wasIn = this.openAt !== null;
    const r = scanLine(line, wasIn, () => this.closesAfter(i));
    this.spans = r.comments;
    if (!r.open) this.openAt = null;
    else if (!wasIn || r.comments.length > 1) this.openAt = i;
    return wasIn;
  }
}

const ATX_PREFIX = /^( {0,3})(#{1,6})(?=[ \t]|$)/;

/**
 * Re-levels ATX headings outside fences and HTML comments so the shallowest becomes `minLevel` (relative
 * nesting kept, clamped to 1..6). Used for Markdown `@include`s so included headings nest under the parent.
 */
export function shiftHeadings(lines: string[], minLevel: number): string[] {
  const scan = (visit: (line: string, i: number) => void): void => {
    const fence = new FenceTracker();
    const comments = new CommentTracker(lines);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i] as string;
      if (fence.step(line)) continue;
      if (comments.step(line, i)) continue;
      if (parseHeading(line)) visit(line, i);
    }
  };
  let min = 7;
  scan((line) => {
    min = Math.min(min, (parseHeading(line) as { level: number }).level);
  });
  if (min === 7 || min === minLevel) return lines;
  const delta = minLevel - min;
  const out = lines.slice();
  scan((line, i) => {
    out[i] = line.replace(ATX_PREFIX, (_, lead: string, hashes: string) => `${lead}${'#'.repeat(Math.max(1, Math.min(6, hashes.length + delta)))}`);
  });
  return out;
}
