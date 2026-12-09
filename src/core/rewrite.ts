import { SyncCtxError } from './types.js';
import { TARGET_ID, splitFrontmatter } from './frontmatter.js';
import { FenceTracker, normalizeNewlines } from './markdown.js';
import { OPEN } from './parser.js';

export interface DirectiveEdit {
  /** 1-based line in the raw text (a leading BOM does not count; CRLF, CR and LF each end one line). */
  line: number;
  /** Trimmed opening line the caller saw (`DirectiveInfo.raw`); guards against line drift. */
  expectRaw: string;
  pos: string[];
  neg: string[];
}

const mismatch = (code: 'STALE_DIRECTIVE' | 'DIRECTIVE_MISMATCH', detail: string, line: number): SyncCtxError =>
  new SyncCtxError(code, detail, undefined, line);

function checkTag(tag: unknown, negated: boolean): string {
  // TARGET_ID also rules out whitespace, commas, "!", newlines and "-->", so a tag can never break out of the comment.
  if (typeof tag !== 'string' || !TARGET_ID.test(tag)) throw new SyncCtxError('BAD_EXPR', `invalid tag ${JSON.stringify(tag)}`);
  if (negated && tag === 'all') throw new SyncCtxError('BAD_EXPR', '"!all" is not allowed');
  return tag;
}

/**
 * Rewrites the tag list of one `@sync`/`@preamble` opening line and nothing else: BOM, EOLs, indentation, trailing
 * whitespace and the directive's own spacing are kept, so toggling a tag on and off restores the exact bytes.
 */
export function rewriteDirective(rawText: string, edit: DirectiveEdit): string {
  const tags = [...edit.pos.map((p) => checkTag(p, false)), ...edit.neg.map((n) => `!${checkTag(n, true)}`)];
  if (tags.length === 0) throw new SyncCtxError('EMPTY_EXPR', 'empty target expression');

  const bom = rawText.startsWith('﻿') ? '﻿' : '';
  // Same line model as normalizeNewlines: split keeps each EOL at the odd indexes.
  const parts = (bom ? rawText.slice(1) : rawText).split(/(\r\n|\r|\n)/);
  const idx = (edit.line - 1) * 2;
  if (!Number.isInteger(edit.line) || edit.line < 1 || idx >= parts.length) {
    throw mismatch('DIRECTIVE_MISMATCH', `line ${edit.line} does not exist`, edit.line);
  }
  const lines = parts.filter((_, i) => i % 2 === 0);

  // A fenced or frontmatter line is inert text to the compiler, so it is never a directive here either.
  const { bodyStartLine } = splitFrontmatter(normalizeNewlines(rawText), '');
  const fence = new FenceTracker();
  let fenced = edit.line < bodyStartLine;
  if (!fenced) {
    for (let ln = bodyStartLine; ln < edit.line; ln++) fence.step(lines[ln - 1] as string, ln);
    fenced = fence.step(lines[edit.line - 1] as string, edit.line);
  }
  const line = lines[edit.line - 1] as string;
  const m = /^(\s*)([\s\S]*?)(\s*)$/.exec(line) as RegExpExecArray;
  const open = fenced ? null : OPEN.exec(m[2] as string);
  if (!open) throw mismatch('DIRECTIVE_MISMATCH', `line ${edit.line} is not a @sync/@preamble directive`, edit.line);
  if (m[2] !== edit.expectRaw) throw mismatch('STALE_DIRECTIVE', `line ${edit.line} changed: expected "${edit.expectRaw}", found "${m[2]}"`, edit.line);

  parts[idx] = `${m[1]}${open[1]}${tags.join(', ')}${open[4]}${m[3]}`;
  return bom + parts.join('');
}
