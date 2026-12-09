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

export const DIRECTIVE_LIKE = /<!--\s*@(?:sync|preamble|end)\b/;
