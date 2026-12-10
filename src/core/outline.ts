import { SyncCtxError } from './types.js';
import { CommentTracker, DIRECTIVE_LIKE, FenceTracker, normalizeNewlines, parseHeading, stripInlineCode } from './markdown.js';

export const OUTLINE_EXTENSIONS = ['.md', '.mdx', '.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.py'];
const MAX_SIGNATURE_CHARS = 240;

export type CodeSymbolKind =
  | 'function'
  | 'class'
  | 'interface'
  | 'type'
  | 'enum'
  | 'namespace'
  | 'variable'
  | 'reexport'
  | 'default'
  | 'method'
  | 'constant';

/** One code-outline entry. Lines are 1-based and inclusive. */
export interface CodeSymbol {
  /** Declared name; Python methods are `Class.method`, re-exports list their names, `export default <expr>` / `export =` use `default`. */
  name: string;
  kind: CodeSymbolKind;
  startLine: number;
  endLine: number;
  /** First line of the leading JSDoc block (TS/JS) or decorator (Python); equals `startLine` when there is none. */
  docStartLine: number;
  /** Declaration without its body, whitespace collapsed; Python decorators come first, one per line. */
  signature: string;
}

export interface CodeSymbols {
  symbols: CodeSymbol[];
  /** Unbalanced braces/brackets or an unclosed string, template, comment or JSX element at EOF. */
  incomplete: boolean;
}

interface OutlineSite {
  file: string;
  line: number;
}

interface Lang {
  lang: 'ts' | 'js' | 'py';
  jsx: boolean;
  dts: boolean;
}

function langOf(ext: string): Lang | null {
  const e = (ext.startsWith('.') ? ext : `.${ext}`).toLowerCase();
  if (/^\.d\.[mc]?ts$/.test(e)) return { lang: 'ts', jsx: false, dts: true };
  switch (e) {
    case '.ts':
    case '.mts':
    case '.cts':
      return { lang: 'ts', jsx: false, dts: false };
    case '.tsx':
      return { lang: 'ts', jsx: true, dts: false };
    // Plain .js cannot contain `<` in expression position, so JSX lexing is safe there and covers React-in-.js projects.
    case '.js':
    case '.jsx':
      return { lang: 'js', jsx: true, dts: false };
    case '.mjs':
    case '.cjs':
      return { lang: 'js', jsx: false, dts: false };
    case '.py':
      return { lang: 'py', jsx: false, dts: false };
    default:
      return null;
  }
}

function extOf(rel: string): string {
  const base = rel.slice(rel.lastIndexOf('/') + 1).toLowerCase();
  const dts = /\.d\.[mc]?ts$/.exec(base);
  if (dts) return dts[0];
  const dot = base.lastIndexOf('.');
  return dot >= 0 ? base.slice(dot) : '';
}

/**
 * Pure structural outline of `lines` (the file's lines, no trailing empty line) for `@include path:outline`.
 * Output is Markdown: a bullet list for Markdown sources, a fenced code block for code sources, so that
 * `compact: true` keeps code outlines byte-for-byte and outline text never becomes a parent heading.
 */
export function outlineSource(rel: string, lines: string[], site: OutlineSite): string[] {
  const ext = extOf(rel);
  if (ext === '.md' || ext === '.mdx') return markdownOutline(rel, lines, site);
  const lang = langOf(ext);
  if (!lang) {
    throw new SyncCtxError(
      'INCLUDE_OUTLINE',
      `:outline is not supported for ${rel} (supported: ${OUTLINE_EXTENSIONS.join(', ')})`,
      site.file,
      site.line,
    );
  }
  const { symbols, incomplete } = codeSymbols(lines, lang);
  return renderCode(lang.lang, symbols, incomplete);
}

/**
 * Top-level code symbols of `text` with line spans: TS/JS ES exports, CommonJS exports and `.d.ts` ambient
 * declarations; Python defs, classes (with methods) and UPPER_CASE / `Final` constants. `ext` is the file
 * extension (`.ts`, `.d.ts`, `.tsx`, `.py`, ...); unsupported extensions throw `INCLUDE_OUTLINE`.
 */
export function findCodeSymbols(text: string, ext: string): CodeSymbols {
  const lang = langOf(ext);
  if (!lang) {
    const code = OUTLINE_EXTENSIONS.filter((e) => e !== '.md' && e !== '.mdx');
    throw new SyncCtxError('INCLUDE_OUTLINE', `code symbols are not supported for "${ext}" (supported: ${code.join(', ')}, .d.ts)`);
  }
  const lines = normalizeNewlines(text).split('\n');
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  return codeSymbols(lines, lang);
}

function codeSymbols(lines: string[], lang: Lang): CodeSymbols {
  return lang.lang === 'py' ? pythonSymbols(lines) : scriptSymbols(lines, lang);
}

function renderCode(lang: Lang['lang'], symbols: CodeSymbol[], incomplete: boolean): string[] {
  const comment = lang === 'py' ? '#' : '//';
  const body: string[] = [];
  const open: number[] = [];
  for (const s of symbols) {
    let indent = '';
    if (lang === 'py') indent = s.kind === 'method' ? '    ' : '';
    else {
      // Nest TS/JS entries by span containment (exports inside `namespace` / `declare module` blocks).
      while (open.length && (open[open.length - 1] as number) < s.startLine) open.pop();
      indent = '  '.repeat(open.length);
      open.push(s.endLine);
    }
    const span = s.endLine > s.startLine ? `L${s.startLine}-${s.endLine}` : `L${s.startLine}`;
    const sig = s.signature.split('\n');
    sig.forEach((l, k) => body.push(`${indent}${l}${k === sig.length - 1 ? ` ${comment} ${span}` : ''}`));
  }
  if (!body.length) body.push(lang === 'py' ? '# (no top-level defs, classes, or constants found)' : '// (no ES/CJS exports found)');
  if (incomplete) body.push(`${comment} outline may be incomplete`);
  let ticks = 3;
  for (const l of body) for (const m of l.matchAll(/`+/g)) ticks = Math.max(ticks, m[0].length + 1);
  const fence = '`'.repeat(ticks);
  return [`${fence}${lang}`, ...body, fence];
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
    const span = h.end > h.start ? `L${h.start}-${h.end}` : `L${h.start}`;
    out.push(`${'  '.repeat(stack.length)}- ${span} ${h.text || '(untitled)'}`);
    stack.push(h.level);
  }
  return out;
}

const REGEX_AFTER_WORD = new Set(['return', 'typeof', 'case', 'in', 'of', 'throw', 'yield', 'await', 'void', 'delete', 'new', 'else', 'do', 'instanceof']);
const REGEX_AFTER_PUNCT = '(,=:[!&|?{};+-*%~^<';

interface Masked {
  /** Source with comments blanked (newlines kept). */
  code: string;
  /**
   * `code` with string/template/regex bodies and JSX text blanked too; newlines inside literals become spaces,
   * so a `\n` here is always a real line break between tokens.
   */
  structure: string;
  /** `/** ... *\/` comments as [start, end) offsets, in source order. */
  docs: { start: number; end: number }[];
  incomplete: boolean;
}

type Mode = 'js' | 'template' | 'tag' | 'text';

const isWordChar = (c: string | undefined): boolean => c !== undefined && /[\w$]/.test(c);

function maskScript(src: string, jsx: boolean, ts: boolean): Masked {
  const n = src.length;
  const code: string[] = [];
  const structure: string[] = [];
  const docs: { start: number; end: number }[] = [];
  const keep = (c: string): void => {
    code.push(c);
    structure.push(c);
  };
  const lit = (c: string): void => {
    code.push(c);
    structure.push(' ');
  };
  const blank = (c: string): void => {
    const b = c === '\n' ? '\n' : ' ';
    code.push(b);
    structure.push(b);
  };
  const tagChar = (c: string): void => {
    code.push(c);
    structure.push(c === '\n' ? ' ' : c);
  };
  /** Previous significant token in `structure`: a word, `=>`, or a single punctuation char ('' at start). */
  const prevToken = (): string => {
    let k = structure.length - 1;
    while (k >= 0 && /\s/.test(structure[k] as string)) k--;
    if (k < 0) return '';
    const ch = structure[k] as string;
    if (ch === '+' || ch === '-') {
      let s = k;
      while (s > 0 && structure[s - 1] === ch) s--;
      // An even run ends in postfix `++`/`--`, after which `/` is division; an odd one ends in an operator.
      if ((k - s) % 2 === 1) return ch + ch;
    }
    if (isWordChar(ch)) {
      let s = k;
      while (s > 0 && isWordChar(structure[s - 1])) s--;
      // `x.return / 2` is a property access, not the keyword.
      return s > 0 && structure[s - 1] === '.' ? 'a' : structure.slice(s, k + 1).join('');
    }
    return ch === '>' && structure[k - 1] === '=' ? '=>' : ch;
  };
  const exprStart = (prev: string): boolean =>
    prev === '' || prev === '=>' || (prev.length === 1 && REGEX_AFTER_PUNCT.includes(prev)) || REGEX_AFTER_WORD.has(prev);
  const jsxStart = (i: number): boolean => {
    const next = src[i + 1];
    if (next === '>') return true;
    if (next === undefined || !/[A-Za-z_$]/.test(next)) return false;
    if (!ts) return true;
    // TSX generic arrows must be written `<T,>` or `<T extends U>`.
    let k = i + 1;
    while (k < n && /[\w$.:-]/.test(src[k] as string)) k++;
    while (k < n && /[ \t]/.test(src[k] as string)) k++;
    return src[k] !== ',' && !/^extends\s/.test(src.slice(k, k + 8));
  };

  const resumes: { depth: number; mode: Mode; closing: boolean }[] = [];
  const islands: number[] = [];
  let mode: Mode = 'js';
  let closing = false;
  let depth = 0;
  let incomplete = false;
  let i = 0;

  const openTag = (): void => {
    keep('<');
    i++;
    closing = src[i] === '/';
    if (closing) {
      keep('/');
      i++;
    }
    mode = 'tag';
  };
  const closeTag = (selfClosing: boolean): void => {
    let open = islands[islands.length - 1] as number;
    if (closing) open--;
    else if (!selfClosing) open++;
    if (open <= 0) {
      islands.pop();
      mode = 'js';
    } else {
      islands[islands.length - 1] = open;
      mode = 'text';
    }
  };
  const openContainer = (from: Mode): void => {
    keep('{');
    resumes.push({ depth, mode: from, closing });
    depth++;
    mode = 'js';
    i++;
  };

  while (i < n) {
    const c = src[i] as string;
    const d = src[i + 1];
    if (mode === 'template') {
      if (c === '\\') {
        lit(c);
        if (i + 1 < n) lit(d as string);
        i += 2;
      } else if (c === '`') {
        keep(c);
        mode = 'js';
        i++;
      } else if (c === '$' && d === '{') {
        // `${` and its `}` are blanked in structure so they never pair with real braces.
        lit(c);
        lit(d);
        resumes.push({ depth, mode: 'template', closing: false });
        depth++;
        mode = 'js';
        i += 2;
      } else {
        lit(c);
        i++;
      }
      continue;
    }
    if (mode === 'text') {
      if (c === '{') openContainer('text');
      else if (c === '<') openTag();
      else {
        lit(c);
        i++;
      }
      continue;
    }
    if (mode === 'tag') {
      if (c === '"' || c === "'") {
        keep(c);
        i++;
        while (i < n && src[i] !== c) lit(src[i++] as string);
        if (i < n) {
          keep(c);
          i++;
        } else incomplete = true;
      } else if (c === '{') openContainer('tag');
      else if (c === '/' && d === '>') {
        keep(c);
        keep(d);
        i += 2;
        closeTag(true);
      } else if (c === '>') {
        keep(c);
        i++;
        closeTag(false);
      } else {
        tagChar(c);
        i++;
      }
      continue;
    }
    if (c === '/' && d === '/') {
      while (i < n && src[i] !== '\n') blank(src[i++] as string);
      continue;
    }
    if (c === '/' && d === '*') {
      const start = i;
      const isDoc = src[i + 2] === '*' && src[i + 3] !== '/';
      blank(c);
      blank(d);
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) blank(src[i++] as string);
      if (i < n) {
        blank('*');
        blank('/');
        i += 2;
        if (isDoc) docs.push({ start, end: i });
      } else incomplete = true;
      continue;
    }
    if (c === '"' || c === "'") {
      keep(c);
      i++;
      while (i < n && src[i] !== c && src[i] !== '\n') {
        if (src[i] === '\\' && i + 1 < n) lit(src[i++] as string);
        lit(src[i++] as string);
      }
      if (i < n && src[i] === c) {
        keep(c);
        i++;
      } else incomplete = true;
      continue;
    }
    if (c === '`') {
      keep(c);
      mode = 'template';
      i++;
      continue;
    }
    if (c === '/' && exprStart(prevToken())) {
      // Regex literal: its body is skipped so quotes, braces and `//` inside it are inert.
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
        keep('/');
        for (i++; i < j; i++) lit(src[i] as string);
        keep('/');
        i++;
        continue;
      }
    }
    // A `<` right after `<` is the second half of a shift operator.
    if (jsx && c === '<' && src[i - 1] !== '<' && exprStart(prevToken()) && jsxStart(i)) {
      islands.push(0);
      openTag();
      continue;
    }
    if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      const top = resumes[resumes.length - 1];
      if (top && top.depth === depth) {
        resumes.pop();
        if (top.mode === 'template') lit(c);
        else keep(c);
        mode = top.mode;
        closing = top.closing;
        i++;
        continue;
      }
      if (depth < 0) {
        incomplete = true;
        depth = 0;
      }
    }
    keep(c);
    i++;
  }
  if (mode !== 'js' || depth !== 0 || resumes.length || islands.length) incomplete = true;
  return { code: code.join(''), structure: structure.join(''), docs, incomplete };
}

function matchBrace(s: string, open: number): number {
  let d = 0;
  for (let j = open; j < s.length; j++) {
    if (s[j] === '{') d++;
    else if (s[j] === '}' && --d === 0) return j;
  }
  return s.length - 1;
}

function skipSpace(s: string, j: number): number {
  while (j < s.length && /\s/.test(s[j] as string)) j++;
  return j;
}

const CONT_PREV = '=,([{:|&?+-<.~^%';
const CONT_NEXT = '.?:|&=,+-*%';
const CONT_WORD = /^(?:extends|implements|as|satisfies|is|keyof)\b/;

/** Whether the statement continues past the newline at `nl` (ASI heuristic on `structure`). */
function continues(s: string, nl: number, prev: string, sig: boolean): boolean {
  if (prev === '=>' || (prev.length === 1 && CONT_PREV.includes(prev))) return true;
  const k = skipSpace(s, nl);
  if (k >= s.length) return false;
  const c = s[k] as string;
  if (CONT_NEXT.includes(c) || (sig && c === '{')) return true;
  return CONT_WORD.test(s.slice(k, k + 11));
}

/** Last offset of the statement whose head ends at `j`: first `;` at depth 0, an ASI newline, or before an enclosing closer. */
function statementEnd(s: string, j: number, prev: string): number {
  let nest = 0;
  for (; j < s.length; j++) {
    const ch = s[j] as string;
    if (ch === '(' || ch === '[' || ch === '{') nest++;
    else if (ch === ')' || ch === ']' || ch === '}') {
      if (--nest < 0) return j - 1;
    } else if (nest === 0 && ch === ';') return j;
    else if (nest === 0 && ch === '\n' && !continues(s, j, prev, false)) return j - 1;
    if (!/\s/.test(ch)) prev = ch === '>' && s[j - 1] === '=' ? '=>' : ch;
  }
  return s.length - 1;
}

const TYPE_START = ':|&,(<?';

/**
 * Scans a declaration head from `j` on `structure`: stops before a body `{`, `;`, an ASI newline or an enclosing
 * closer; `stopEq` also stops at an assignment `=`, `arrow` stops after `=>`. `{` after a type position
 * (`:`, `|`, `&`, `=>`, ...) is an object type literal and is skipped whole, so `(): { a: T } {` keeps its return type.
 */
function scanHead(s: string, from: number, j: number, prev: string, opts: { stopEq: boolean; arrow: boolean }): { end: number; body: number } {
  let nest = 0;
  let angle = 0;
  const saved: number[] = [];
  for (; j < s.length; j++) {
    const ch = s[j] as string;
    if (j - from > MAX_SIGNATURE_CHARS * 3) return { end: j, body: -1 };
    if (ch === '\n') {
      if (nest === 0 && angle === 0 && !continues(s, j, prev, true)) return { end: j, body: -1 };
      continue;
    }
    if (/\s/.test(ch)) continue;
    if (ch === '(' || ch === '[') {
      nest++;
      saved.push(angle);
      angle = 0;
    } else if (ch === ')' || ch === ']') {
      if (nest === 0) return { end: j, body: -1 };
      nest--;
      angle = saved.pop() ?? 0;
    } else if (ch === '<' && (isWordChar(prev) || (opts.arrow && prev === '='))) angle++;
    else if (ch === '>' && angle > 0 && prev !== '=') angle--;
    else if (nest === 0 && angle === 0) {
      if (ch === ';' || ch === '}') return { end: j, body: -1 };
      if (ch === '{') {
        if (prev === '=>' || (prev.length === 1 && TYPE_START.includes(prev))) {
          j = matchBrace(s, j);
          prev = '}';
          continue;
        }
        return { end: j, body: j };
      }
      if (ch === '=') {
        const next = s[j + 1];
        if (next === '>') {
          if (opts.arrow) {
            const k = skipSpace(s, j + 2);
            return { end: j + 2, body: s[k] === '{' ? k : -1 };
          }
          prev = '=>';
          j++;
          continue;
        }
        if (opts.stopEq && next !== '=' && !'=!<>'.includes(s[j - 1] as string)) return { end: j, body: -1 };
      }
    }
    prev = ch;
  }
  return { end: s.length, body: -1 };
}

const DECL =
  /^(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(function\b\s*\*?|class\b|interface\b|type\b|enum\b|const\s+enum\b|namespace\b|module\b|global\b|const\b|let\b|var\b|using\b)\s*([\w$.]+|'[^'\n]*'|"[^"\n]*")?/;
const CJS = /^(module\s*\.\s*exports|exports)\s*(?:\.\s*([\w$]+)\s*)?=(?!=)/;
const FUNCTION_RHS = /^(?:async\b\s*(?:function\b|\(|<|[\w$]+\s*=>)|function\b|class\b|\(|<|[\w$]+\s*=>)/;

const KIND: Record<string, CodeSymbolKind> = {
  function: 'function',
  class: 'class',
  interface: 'interface',
  type: 'type',
  enum: 'enum',
  namespace: 'namespace',
  module: 'namespace',
  global: 'namespace',
  const: 'variable',
  let: 'variable',
  var: 'variable',
  using: 'variable',
};

interface Decl {
  name: string;
  kind: CodeSymbolKind;
  signature: string;
  /** Offset of the statement's last character. */
  last: number;
}

function objectKeys(m: Masked, open: number, close: number): string[] {
  const keys: string[] = [];
  let nest = 0;
  let expect = true;
  for (let j = open + 1; j < close; j++) {
    const ch = m.structure[j] as string;
    if ('([{'.includes(ch)) {
      nest++;
      expect = false;
    } else if (')]}'.includes(ch)) nest--;
    else if (nest === 0 && ch === ',') expect = true;
    else if (nest === 0 && expect && !/\s/.test(ch)) {
      const k = /^(?:(?:async|get|set|static)\s+(?=[\w$*]))?\*?\s*(\.\.\.[\w$.]+|[\w$]+|"[^"\n]*"|'[^'\n]*')/.exec(m.code.slice(j, close));
      if (k) keys.push(k[1] as string);
      expect = false;
    }
  }
  return keys;
}

/**
 * Value at `rhs` (head ends at `headEnd`): function-like values keep params and return type; with `whole`
 * (`module.exports = ...`) object literals list their keys and other values are shown; otherwise the head only.
 */
function assigned(m: Masked, from: number, headEnd: number, rhs: number, name: string, kind: CodeSymbolKind, whole: boolean): Decl {
  const s = m.structure;
  const head = tidy(m.code.slice(from, headEnd));
  const rhsCode = m.code.slice(rhs, rhs + 200);
  if (FUNCTION_RHS.test(rhsCode)) {
    const r = scanHead(s, from, rhs, '=', { stopEq: false, arrow: true });
    const arrow = m.code.slice(r.end - 2, r.end) === '=>';
    const fn = arrow || /^(?:async\s+)?function\b/.test(rhsCode);
    const isClass = /^class\b/.test(rhsCode);
    if (fn || isClass) {
      const last = r.body >= 0 ? matchBrace(s, r.body) : statementEnd(s, r.end, arrow ? '=>' : ')');
      return { name, kind: isClass ? 'class' : 'function', signature: tidy(m.code.slice(from, r.end)), last };
    }
  }
  if (whole && s[rhs] === '{') {
    const close = matchBrace(s, rhs);
    return { name, kind, signature: tidy(`${head} = { ${objectKeys(m, rhs, close).join(', ')} }`), last: close };
  }
  const last = statementEnd(s, rhs, '=');
  return { name, kind, signature: whole ? statementText(m, from, last) : head, last };
}

function statementText(m: Masked, from: number, last: number): string {
  return tidy(m.code.slice(from, m.structure[last] === ';' ? last : last + 1));
}

function declaration(m: Masked, from: number): Decl | null {
  const s = m.structure;
  const code = m.code.slice(from, from + 400);
  const re = /^export\s*(?:type\s*\{|\{|(?:type\s+)?\*)/.exec(code);
  if (re) {
    let j = from + re[0].length;
    if (re[0].endsWith('{')) j = matchBrace(s, j - 1) + 1;
    while (j < s.length && s[j] !== ';' && s[j] !== '\n') j++;
    const text = m.code.slice(from, j);
    const list = /\{([^}]*)\}/.exec(text);
    const alias = /\*\s*as\s+([\w$]+)/.exec(text);
    const name = list
      ? (list[1] as string)
          .split(',')
          .map((x) => (x.trim().split(/\s+/).pop() as string) ?? '')
          .filter(Boolean)
          .join(', ')
      : alias
        ? (alias[1] as string)
        : '*';
    return { name, kind: 'reexport', signature: tidy(text), last: j < s.length && s[j] === ';' ? j : j - 1 };
  }
  const nsAlias = /^export\s+as\s+namespace\s+([\w$]+)/.exec(code);
  if (nsAlias) return { name: nsAlias[1] as string, kind: 'namespace', signature: tidy(nsAlias[0]), last: statementEnd(s, from + nsAlias[0].length, 'e') };
  const importEq = /^export\s+import\s+([\w$]+)\s*=/.exec(code);
  if (importEq) {
    const last = statementEnd(s, from + importEq[0].length, '=');
    return { name: importEq[1] as string, kind: 'variable', signature: statementText(m, from, last), last };
  }
  const exportEq = /^export\s*=(?!=)/.exec(code);
  if (exportEq) {
    const last = statementEnd(s, from + exportEq[0].length, '=');
    return { name: 'default', kind: 'default', signature: statementText(m, from, last), last };
  }
  const cjs = CJS.exec(code);
  if (cjs) {
    const name = cjs[2] ?? (cjs[1] as string).replace(/\s+/g, '');
    const eq = from + cjs[0].length - 1;
    return assigned(m, from, eq, skipSpace(s, eq + 1), name, 'variable', !cjs[2]);
  }
  const decl = DECL.exec(code);
  if (decl) {
    const word = (decl[1] as string).replace(/[\s*]+$/, '').replace(/\s+/g, ' ');
    const kind: CodeSymbolKind = word === 'const enum' ? 'enum' : (KIND[word] ?? 'variable');
    let name = decl[2] && !/^(?:extends|implements)$/.test(decl[2]) ? decl[2] : '';
    let j = from + (name ? decl[0].length : decl[0].length - (decl[2]?.length ?? 0));
    if (kind === 'variable') {
      if (!name && (s[skipSpace(s, j)] === '{' || s[skipSpace(s, j)] === '[')) {
        const open = skipSpace(s, j);
        const close = s[open] === '{' ? matchBrace(s, open) : bracketEnd(s, open);
        name = tidy(m.code.slice(open, close + 1));
        j = close + 1;
      }
      const r = scanHead(s, from, j, name ? 'a' : 't', { stopEq: true, arrow: false });
      if (s[r.end] === '=' && s[r.end + 1] !== '=') return assigned(m, from, r.end, skipSpace(s, r.end + 1), name, 'variable', false);
      const last = r.body >= 0 ? matchBrace(s, r.body) : s[r.end] === ';' ? r.end : r.end - 1;
      return { name, kind, signature: tidy(m.code.slice(from, r.end)), last };
    }
    if (!name) name = /^export\s+default\b/.test(code) ? 'default' : word;
    const r = scanHead(s, from, j, isWordChar(s[j - 1]) ? 'a' : (s[j - 1] ?? ''), { stopEq: kind === 'type', arrow: false });
    let last: number;
    if (r.body >= 0) last = matchBrace(s, r.body);
    else if (s[r.end] === '=') last = statementEnd(s, r.end + 1, '=');
    else last = s[r.end] === ';' ? r.end : r.end - 1;
    return { name, kind, signature: tidy(m.code.slice(from, r.end)), last };
  }
  const def = /^export\s+default\b/.exec(code);
  if (def) {
    const at = skipSpace(s, from + def[0].length);
    if (s[at] === '{') {
      const close = matchBrace(s, at);
      return { name: 'default', kind: 'default', signature: tidy(`export default { ${objectKeys(m, at, close).join(', ')} }`), last: close };
    }
    return assigned(m, from, at, at, 'default', 'default', true);
  }
  return null;
}

function bracketEnd(s: string, open: number): number {
  let d = 0;
  for (let j = open; j < s.length; j++) {
    if (s[j] === '[') d++;
    else if (s[j] === ']' && --d === 0) return j;
  }
  return s.length - 1;
}

function scriptSymbols(lines: string[], lang: Lang): CodeSymbols {
  const src = lines.join('\n');
  const m = maskScript(src, lang.jsx, lang.lang === 'ts');
  const starts: number[] = [];
  for (let i = 0, at = 0; i < lines.length; i++) {
    starts.push(at);
    at += (lines[i] as string).length + 1;
  }
  const lineOf = (pos: number): number => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if ((starts[mid] as number) <= pos) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
  const symbols: CodeSymbol[] = [];
  let doc = 0;
  for (let li = 0; li < lines.length; li++) {
    const s0 = starts[li] as number;
    const text = m.structure.slice(s0, s0 + (lines[li] as string).length);
    const lead = text.length - text.trimStart().length;
    const t = text.slice(lead);
    if (!(/^export\b/.test(t) || CJS.test(t) || (lang.dts && /^declare\s/.test(t)))) continue;
    const from = s0 + lead;
    const d = declaration(m, from);
    if (!d) continue;
    while (doc < m.docs.length && (m.docs[doc] as { end: number }).end <= from) doc++;
    const prevDoc = m.docs[doc - 1];
    const docStart = prevDoc && /^[^\S\n]*\n?[^\S\n]*$/.test(m.structure.slice(prevDoc.end, from)) ? lineOf(prevDoc.start) : li + 1;
    symbols.push({
      name: d.name,
      kind: d.kind,
      startLine: li + 1,
      endLine: Math.max(li + 1, lineOf(Math.max(from, d.last))),
      docStartLine: docStart,
      signature: d.signature,
    });
  }
  return { symbols, incomplete: m.incomplete };
}

function pythonSymbols(lines: string[]): CodeSymbols {
  // Mask comments and strings (single-line and triple-quoted) line by line, keeping column positions.
  const n = lines.length;
  const masked: string[] = [];
  const kept: string[] = [];
  const tripleAt: boolean[] = [];
  const parensAt: number[] = [];
  const contAt: boolean[] = [];
  let triple: string | null = null;
  let parens = 0;
  let cont = false;
  for (const line of lines) {
    tripleAt.push(triple !== null);
    parensAt.push(parens);
    contAt.push(cont);
    let m = '';
    let k = '';
    let i = 0;
    while (i < line.length) {
      const c = line[i] as string;
      if (triple) {
        if (c === '\\') {
          // An escaped quote (`\"""`) never closes the string, even in raw strings.
          const w = Math.min(2, line.length - i);
          m += ' '.repeat(w);
          k += ' '.repeat(w);
          i += 2;
        } else if (line.startsWith(triple, i)) {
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
    for (const ch of m) {
      if (ch === '(' || ch === '[' || ch === '{') parens++;
      else if (ch === ')' || ch === ']' || ch === '}') parens = Math.max(0, parens - 1);
    }
    cont = triple === null && m.endsWith('\\');
    masked.push(m);
    kept.push(k);
  }

  const trimmed = (i: number): string => (lines[i] as string).trim();
  const indentOf = (i: number): number => (lines[i] as string).length - (lines[i] as string).trimStart().length;
  const continuation = (i: number): boolean => (tripleAt[i] as boolean) || (parensAt[i] as number) > 0 || (contAt[i] as boolean);
  const structural = (i: number): boolean => !continuation(i) && trimmed(i) !== '' && !trimmed(i).startsWith('#');
  const content = (i: number): boolean => trimmed(i) !== '' && (continuation(i) || !trimmed(i).startsWith('#'));
  const stmtLast = (i: number): number => {
    let j = i;
    while (j + 1 < n && continuation(j + 1)) j++;
    return j;
  };
  const blockEnd = (i: number, indent: number): number => {
    let end = stmtLast(i);
    for (let j = end + 1; j < n; j++) {
      if (structural(j) && indentOf(j) <= indent) break;
      if (content(j)) end = j;
    }
    return end;
  };
  const gather = (i: number): string => {
    let sig = '';
    for (let j = i; j <= stmtLast(i); j++) sig += ` ${(kept[j] as string).trim()}`;
    return sig;
  };

  const symbols: CodeSymbol[] = [];
  const header = /^(?:async\s+)?def\s+([A-Za-z_]\w*)|^class\s+([A-Za-z_]\w*)/;
  let cls: { indent: number; body: number; name: string } | null = null;
  let guard: { body: number } | null = null;
  let deco: { line: number; indent: number; texts: string[] } | null = null;
  for (let i = 0; i < n; i++) {
    if (!structural(i)) continue;
    const ind = indentOf(i);
    const m = (masked[i] as string).trimStart();
    if (cls && ind <= cls.indent) cls = null;
    if (cls && cls.body < 0 && ind > cls.indent) cls.body = ind;
    // Defs guarded by a top-level compound statement (`if TYPE_CHECKING:`, `try:`) are still module-level.
    if (ind === 0) guard = /^(?:if|elif|else|try|except|finally)\b/.test(m) ? { body: -1 } : null;
    else if (guard && guard.body < 0) guard.body = ind;
    const topish = ind === 0 || (guard !== null && ind === guard.body);
    const inClass = cls !== null && ind === cls.body;
    if (m.startsWith('@')) {
      if (topish || inClass) {
        if (!deco || deco.indent !== ind) deco = { line: i, indent: ind, texts: [] };
        deco.texts.push(tidy(gather(i)));
      }
      continue;
    }
    const pending = deco && deco.indent === ind ? deco : null;
    deco = null;
    const h = header.exec(m);
    const isMethod = inClass && h !== null && h[1] !== undefined;
    if (h && (topish || isMethod)) {
      const own = (h[1] ?? h[2]) as string;
      const sig = cutAtColon(tidy(gather(i)));
      symbols.push({
        name: isMethod && cls ? `${cls.name}.${own}` : own,
        kind: h[2] ? 'class' : isMethod ? 'method' : 'function',
        startLine: i + 1,
        endLine: blockEnd(i, ind) + 1,
        docStartLine: pending ? pending.line + 1 : i + 1,
        signature: [...(pending?.texts ?? []), sig].join('\n'),
      });
      if (h[2]) cls = { indent: ind, body: -1, name: own };
      continue;
    }
    if (ind !== 0) continue;
    const c = /^([A-Za-z_]\w*)\s*(?::\s*([^=]*?))?\s*=(?!=)/.exec(m);
    if (!c) continue;
    const name = c[1] as string;
    if (!((/^[A-Z_][A-Z0-9_]*$/.test(name) && /[A-Z]/.test(name)) || /^Final\b/.test(c[2] ?? ''))) continue;
    symbols.push({
      name,
      kind: 'constant',
      startLine: i + 1,
      endLine: stmtLast(i) + 1,
      docStartLine: i + 1,
      signature: tidy((kept[i] as string).slice(0, c[0].length - 1)),
    });
  }
  return { symbols, incomplete: triple !== null || parens > 0 };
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
