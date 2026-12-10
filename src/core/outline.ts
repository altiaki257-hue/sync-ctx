import { SyncCtxError } from './types.js';
import { CommentTracker, DIRECTIVE_LIKE, FenceTracker, parseHeading, stripInlineCode } from './markdown.js';

export const OUTLINE_EXTENSIONS = ['.md', '.mdx', '.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.py'];
const MAX_SIGNATURE_CHARS = 240;

interface OutlineSite {
  file: string;
  line: number;
}

/**
 * Pure structural outline of `lines` (the file's lines, no trailing empty line) for `@include path:outline`.
 * Output is Markdown: a bullet list for Markdown sources, a fenced code block for code sources, so that
 * `compact: true` keeps code outlines byte-for-byte and outline text never becomes a parent heading.
 */
export function outlineSource(rel: string, lines: string[], site: OutlineSite): string[] {
  const dot = rel.lastIndexOf('.');
  const ext = dot > rel.lastIndexOf('/') ? rel.slice(dot).toLowerCase() : '';
  switch (ext) {
    case '.md':
    case '.mdx':
      return markdownOutline(rel, lines, site);
    case '.ts':
    case '.tsx':
    case '.mts':
    case '.cts':
      return fenced('ts', scriptEntries(lines), `// (no exported symbols in ${rel}, ${lines.length} lines)`, '//');
    case '.js':
    case '.jsx':
    case '.mjs':
    case '.cjs':
      return fenced('js', scriptEntries(lines), `// (no exported symbols in ${rel}, ${lines.length} lines)`, '//');
    case '.py':
      return fenced('py', pythonEntries(lines), `# (no top-level symbols in ${rel}, ${lines.length} lines)`, '#');
    default:
      throw new SyncCtxError(
        'INCLUDE_OUTLINE',
        `:outline is not supported for ${rel} (supported: ${OUTLINE_EXTENSIONS.join(', ')})`,
        site.file,
        site.line,
      );
  }
}

function fenced(lang: string, entries: Entry[], empty: string, comment: string): string[] {
  const body = entries.length ? entries.map((e) => `${e.indent}${e.text} ${comment} L${e.line}`) : [empty];
  let ticks = 3;
  for (const l of body) for (const m of l.matchAll(/`+/g)) ticks = Math.max(ticks, m[0].length + 1);
  const fence = '`'.repeat(ticks);
  return [`${fence}${lang}`, ...body, fence];
}

interface Entry {
  line: number;
  indent: string;
  text: string;
}

function tidy(sig: string): string {
  const s = sig
    .replace(/\s+/g, ' ')
    .replace(/\(\s+/g, '(')
    .replace(/,?\s+\)/g, ')')
    .replace(/\[\s+/g, '[')
    .replace(/,?\s+\]/g, ']')
    .trim();
  return s.length > MAX_SIGNATURE_CHARS ? `${s.slice(0, MAX_SIGNATURE_CHARS - 3)}...` : s;
}

function markdownOutline(rel: string, lines: string[], site: OutlineSite): string[] {
  const fence = new FenceTracker();
  const comments = new CommentTracker(lines);
  const heads: { level: number; text: string; start: number; end: number }[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as string;
    if (fence.step(line)) continue;
    if (comments.step(line, i)) continue;
    const h = parseHeading(line);
    if (!h) continue;
    if (DIRECTIVE_LIKE.test(stripInlineCode(line))) {
      throw new SyncCtxError('INCLUDE_DIRECTIVE', 'sync directives are not allowed inside included files', site.file, site.line);
    }
    heads.push({ level: h.level, text: h.text, start: i + 1, end: lines.length });
  }
  for (let i = 0; i < heads.length; i++) {
    const h = heads[i] as (typeof heads)[number];
    for (let j = i + 1; j < heads.length; j++) {
      if ((heads[j] as (typeof heads)[number]).level <= h.level) {
        h.end = (heads[j] as (typeof heads)[number]).start - 1;
        break;
      }
    }
  }
  const title = `_Outline of \`${rel}\` (${lines.length} lines):_`;
  if (heads.length === 0) return [`_Outline of \`${rel}\` (${lines.length} lines): (no headings)_`];
  // Indent by nesting depth (stack of open levels), not raw level, so skipped levels do not over-indent.
  const stack: number[] = [];
  const out = [title];
  for (const h of heads) {
    while (stack.length && (stack[stack.length - 1] as number) >= h.level) stack.pop();
    out.push(`${'  '.repeat(stack.length)}- \`L${h.start}–L${h.end}\` **${h.text || '(untitled)'}**`);
    stack.push(h.level);
  }
  return out;
}

/** Blanks comments always and, in `structure`, string contents too; both keep newlines so offsets and lines align. */
function maskScript(src: string): { code: string; structure: string } {
  const n = src.length;
  const code: string[] = [];
  const structure: string[] = [];
  const emit = (c: string, keepInCode: boolean, keepInStructure: boolean): void => {
    const blank = c === '\n' ? '\n' : ' ';
    code.push(keepInCode ? c : blank);
    structure.push(keepInStructure ? c : blank);
  };
  const templateDepths: number[] = [];
  let depth = 0;
  let prevSig = '';
  let i = 0;
  let inTemplate = false;
  while (i < n) {
    const c = src[i] as string;
    const d = src[i + 1];
    if (inTemplate) {
      if (c === '\\') {
        emit(c, true, false);
        if (i + 1 < n) emit(d as string, true, false);
        i += 2;
      } else if (c === '`') {
        emit(c, true, false);
        inTemplate = false;
        prevSig = '`';
        i++;
      } else if (c === '$' && d === '{') {
        emit(c, true, false);
        emit(d, true, false);
        templateDepths.push(depth);
        inTemplate = false;
        prevSig = '{';
        i += 2;
      } else {
        emit(c, true, false);
        i++;
      }
      continue;
    }
    if (c === '/' && d === '/') {
      while (i < n && src[i] !== '\n') {
        emit(' ', false, false);
        i++;
      }
      continue;
    }
    if (c === '/' && d === '*') {
      emit(' ', false, false);
      emit(' ', false, false);
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) {
        emit(src[i] as string, false, false);
        i++;
      }
      if (i < n) {
        emit(' ', false, false);
        emit(' ', false, false);
        i += 2;
      }
      continue;
    }
    if (c === '"' || c === "'") {
      emit(c, true, true);
      i++;
      while (i < n && src[i] !== c && src[i] !== '\n') {
        if (src[i] === '\\' && i + 1 < n && src[i + 1] !== '\n') {
          emit(src[i] as string, true, false);
          i++;
        }
        emit(src[i] as string, true, false);
        i++;
      }
      if (i < n && src[i] === c) {
        emit(c, true, true);
        i++;
      }
      prevSig = c;
      continue;
    }
    if (c === '`') {
      emit(c, true, true);
      inTemplate = true;
      i++;
      continue;
    }
    if (c === '/' && (prevSig === '' || '(,=:[!&|?{};'.includes(prevSig))) {
      // Regex literal (previous significant char cannot end an operand): skip so quotes inside it do not open strings.
      let j = i + 1;
      let cls = false;
      while (j < n && src[j] !== '\n') {
        const ch = src[j] as string;
        if (ch === '\\') j++;
        else if (ch === '[') cls = true;
        else if (ch === ']') cls = false;
        else if (ch === '/' && !cls) break;
        j++;
      }
      if (j < n && src[j] === '/') {
        for (; i <= j; i++) emit(src[i] as string, true, false);
        prevSig = '/';
        continue;
      }
    }
    if (c === '{') depth++;
    else if (c === '}') {
      if (templateDepths.length && templateDepths[templateDepths.length - 1] === depth) {
        templateDepths.pop();
        emit(c, true, false);
        inTemplate = true;
        i++;
        continue;
      }
      depth--;
    }
    emit(c, true, true);
    if (!/\s/.test(c)) prevSig = c;
    i++;
  }
  return { code: code.join(''), structure: structure.join('') };
}

function scriptEntries(lines: string[]): Entry[] {
  const src = lines.join('\n');
  const { code, structure } = maskScript(src);
  const starts: number[] = [];
  for (let i = 0, at = 0; i < lines.length; i++) {
    starts.push(at);
    at += (lines[i] as string).length + 1;
  }
  const entries: Entry[] = [];
  let depth = 0;
  let li = 0;
  for (let pos = 0; pos < structure.length; ) {
    // advance to the start of the next line while tracking top-level depth
    const lineEnd = structure.indexOf('\n', pos);
    const end = lineEnd < 0 ? structure.length : lineEnd;
    const text = structure.slice(pos, end);
    if (depth === 0 && /^export\b/.test(text.trimStart()) && /^\s*export\b/.test(text)) {
      const from = pos + text.indexOf('export');
      entries.push({ line: li + 1, indent: '', text: signature(code, structure, from) });
    }
    for (const ch of text) {
      if (ch === '{') depth++;
      else if (ch === '}') depth = Math.max(0, depth - 1);
    }
    pos = end + 1;
    li++;
  }
  return entries;
}

/** Signature starting at `from`: up to the first `{`, `=` (not `=>`), or `;` outside parens/brackets. */
function signature(code: string, structure: string, from: number): string {
  const rest = structure.slice(from);
  const brace = /^export\s*(?:type\s*)?\{/.exec(rest);
  const star = /^export\s*\*/.test(rest);
  let end = from;
  if (brace || star) {
    let j = from + (brace ? (brace[0] as string).length : 0);
    let d = brace ? 1 : 0;
    while (j < structure.length && d > 0) {
      if (structure[j] === '{') d++;
      else if (structure[j] === '}') d--;
      j++;
    }
    while (j < structure.length && structure[j] !== ';' && structure[j] !== '\n') j++;
    end = j;
  } else {
    let paren = 0;
    let angle = 0;
    let j = from + 6;
    for (; j < structure.length; j++) {
      const ch = structure[j] as string;
      if (ch === '(' || ch === '[') paren++;
      else if (ch === ')' || ch === ']') paren--;
      else if (ch === '<' && /\w/.test(structure[j - 1] as string)) angle++;
      else if (ch === '>' && angle > 0 && structure[j - 1] !== '=') angle--;
      else if (paren <= 0 && angle <= 0 && (ch === '{' || ch === ';')) break;
      else if (paren <= 0 && angle <= 0 && ch === '=' && structure[j + 1] !== '>' && structure[j - 1] !== '=') break;
      if (j - from > MAX_SIGNATURE_CHARS * 3) break;
    }
    end = j;
  }
  return tidy(code.slice(from, end));
}

function pythonEntries(lines: string[]): Entry[] {
  // Mask comments and strings (single-line and triple-quoted) line by line, keeping column positions.
  const masked: string[] = [];
  const kept: string[] = [];
  let triple: string | null = null;
  for (const line of lines) {
    let m = '';
    let k = '';
    let i = 0;
    while (i < line.length) {
      const c = line[i] as string;
      if (triple) {
        if (line.startsWith(triple, i)) {
          m += '   ';
          k += '   ';
          i += 3;
          triple = null;
        } else {
          m += ' ';
          k += ' ';
          i++;
        }
        continue;
      }
      if (c === '#') break;
      if (c === '"' || c === "'") {
        if (line.startsWith(c.repeat(3), i)) {
          triple = c.repeat(3);
          m += '   ';
          k += '   ';
          i += 3;
          continue;
        }
        let j = i + 1;
        while (j < line.length && line[j] !== c) j += line[j] === '\\' ? 2 : 1;
        m += c + ' '.repeat(Math.max(0, Math.min(j, line.length) - i - 1)) + (j < line.length ? c : '');
        k += line.slice(i, Math.min(j + 1, line.length));
        i = j + 1;
        continue;
      }
      m += c;
      k += c;
      i++;
    }
    masked.push(m);
    kept.push(k);
  }

  const entries: Entry[] = [];
  const header = /^(\s*)(?:class\s+\w|(?:async\s+)?def\s+\w)/;
  let parens = 0;
  let inClass = false;
  let bodyIndent = -1;
  for (let i = 0; i < masked.length; i++) {
    const m = masked[i] as string;
    const startParens = parens;
    for (const ch of m) {
      if (ch === '(' || ch === '[' || ch === '{') parens++;
      else if (ch === ')' || ch === ']' || ch === '}') parens = Math.max(0, parens - 1);
    }
    if (startParens > 0 || m.trim() === '') continue;
    const indent = m.length - m.trimStart().length;
    if (indent === 0) {
      inClass = /^class\s/.test(m);
      bodyIndent = -1;
    } else if (inClass && bodyIndent < 0) {
      bodyIndent = indent;
    }
    const h = header.exec(m);
    if (!h) continue;
    const isTop = indent === 0;
    const isMethod = inClass && indent > 0 && indent === bodyIndent && /^\s*(?:async\s+)?def\s/.test(m);
    if (!isTop && !isMethod) continue;
    // Gather a multi-line header up to its closing ':'.
    let j = i;
    let depth = 0;
    let sig = '';
    for (; j < masked.length; j++) {
      const ml = masked[j] as string;
      sig += ` ${(kept[j] as string).trim()}`;
      for (const ch of ml) {
        if (ch === '(' || ch === '[' || ch === '{') depth++;
        else if (ch === ')' || ch === ']' || ch === '}') depth--;
      }
      if (depth <= 0) break;
      if (j - i > 20) break;
    }
    entries.push({ line: i + 1, indent: isMethod ? '    ' : '', text: cutAtColon(tidy(sig)) });
  }
  return entries;
}

/** Drops a one-liner body: keeps text up to the first ':' outside brackets and quotes. */
function cutAtColon(sig: string): string {
  let depth = 0;
  let quote = '';
  for (let i = 0; i < sig.length; i++) {
    const c = sig[i] as string;
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = '';
    } else if (c === '"' || c === "'") quote = c;
    else if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') depth--;
    else if (c === ':' && depth <= 0) return sig.slice(0, i).trimEnd();
  }
  return sig;
}
