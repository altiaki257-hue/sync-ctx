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

// Conservative on purpose: any line with a pipe may be a table row, and table rows are never rewritten.
export function isTableLine(line: string): boolean {
  return line.includes('|');
}

export function stripInlineCode(line: string): string {
  return line.replace(/(`+).*?\1/g, '');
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
export const DIRECTIVE_TYPO = /<!--\s*@\s*(?:(?:sync|synch|preamble|preambel)\s*:|(?:sync|synch|preamble|preambel|end)\s*-->)/i;

/**
 * Tracks multi-line `<!-- ... -->` comments outside fenced code. A comment only counts as open when its `-->`
 * arrives before the next fence line: an opener that would swallow a code fence (or never closes) stays literal,
 * matching `compactMarkdown`, so no comment state ever spans fenced code.
 */
export class CommentTracker {
  /** 0-based index of the line that opened the current comment, or null. */
  openAt: number | null = null;
  private readonly closesAt: Int32Array;

  /** `barrier` marks extra lines a comment may never span (the parser passes its directive lines). */
  constructor(lines: readonly string[], barrier?: (line: string) => boolean) {
    // closesAt[i]: does a `-->` occur on some line j >= i before any fence (or barrier) line? (1 = yes, 0 = no)
    this.closesAt = new Int32Array(lines.length + 1);
    for (let j = lines.length - 1; j >= 0; j--) {
      const l = lines[j] as string;
      const wall = matchFenceOpen(l) !== null || (barrier?.(l) ?? false);
      this.closesAt[j] = wall ? 0 : stripInlineCode(l).includes('-->') ? 1 : (this.closesAt[j + 1] as number);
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
    const s = stripInlineCode(line);
    let pos = 0;
    let inside = wasIn;
    for (;;) {
      if (inside) {
        const end = s.indexOf('-->', pos);
        if (end < 0) break;
        pos = end + 3;
        inside = false;
        this.openAt = null;
        continue;
      }
      const start = s.indexOf('<!--', pos);
      if (start < 0) break;
      const end = s.indexOf('-->', start + 4);
      if (end >= 0) {
        pos = end + 3;
        continue;
      }
      if (this.closesAfter(i)) {
        inside = true;
        this.openAt = i;
      }
      break;
    }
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
