import { SyncCtxError, type Frontmatter, type Section } from './types.js';
import { DIRECTIVE_LIKE, FenceTracker, parseHeading, stripInlineCode } from './markdown.js';
import { matchInclude, resolveInclude, type IncludeContext } from './includes.js';

export interface Expr {
  pos: string[];
  neg: string[];
  raw: string;
  line: number;
}

export interface HeadingNode {
  id: number;
  level: number;
  text: string;
  raw: string;
  line: number;
  /** Enclosing block expressions, outermost first; empty for structural headings. */
  levels: Expr[];
  section: Section | 'structural';
}

export interface Chunk {
  id: number;
  section: Section;
  untagged: boolean;
  levels: Expr[];
  lines: string[];
  /** Heading stack (ancestors) at the chunk's position. */
  headings: HeadingNode[];
  line: number;
  /** Include key when the chunk is one expanded `@include`. */
  include?: string;
}

export interface IncludeUse {
  directive: string;
  lines: string[];
}

/** One `@sync`/`@preamble` block outside code fences, including blocks that produce no chunks. */
export interface DirectiveNode {
  id: string;
  kind: 'sync' | 'preamble';
  openLine: number;
  endLine: number;
  raw: string;
  expr: Expr;
  /** Enclosing expressions, outermost first, ending with this block's own. */
  levels: Expr[];
  depth: number;
  parentId: string | null;
}

export interface ParsedDoc {
  chunks: Chunk[];
  untaggedLines: number;
  includes: IncludeUse[];
  directives: DirectiveNode[];
}

export interface ParseContext {
  /** Display path used in errors. */
  file: string;
  /** Real directory of the source file; base for relative includes. */
  dir: string;
  sourceKey: string;
  include: IncludeContext;
}

/** Groups: 1 = everything before the expression, 2 = kind, 3 = expression, 4 = closing. `rewriteDirective` reuses the split. */
export const OPEN = /^(<!--\s*@(sync|preamble)\s*:\s*)(.*?)(\s*-->)$/;
const END = /^<!--\s*@end\s*-->$/;

export function parseExpr(raw: string, line: number, fm: Frontmatter, file: string): Expr {
  const fail = (code: string, msg: string): never => {
    throw new SyncCtxError(code, msg, file, line);
  };
  if (!raw.trim()) fail('EMPTY_EXPR', 'empty target expression');
  const pos: string[] = [];
  const neg: string[] = [];
  for (const part of raw.split(',')) {
    let name = part.trim();
    if (!name) fail('BAD_EXPR', `empty term in "${raw}"`);
    const isNeg = name.startsWith('!');
    if (isNeg) name = name.slice(1).trim();
    if (name === 'all') {
      if (isNeg) fail('BAD_EXPR', '"!all" is not allowed');
      pos.push(name);
      continue;
    }
    if (!fm.targets.includes(name) && !Object.hasOwn(fm.groups, name)) {
      fail('UNKNOWN_TAG', `undeclared target or group "${name}"`);
    }
    (isNeg ? neg : pos).push(name);
  }
  return { pos, neg, raw: raw.trim(), line };
}

export function parseBody(body: string[], startLine: number, fm: Frontmatter, ctx: ParseContext): ParsedDoc {
  const fail = (line: number, code: string, msg: string): never => {
    throw new SyncCtxError(code, msg, ctx.file, line);
  };
  const scopes: { kind: 'sync' | 'preamble'; expr: Expr; node: DirectiveNode }[] = [];
  const directives: DirectiveNode[] = [];
  const fence = new FenceTracker();
  const stack: HeadingNode[] = [];
  const chunks: Chunk[] = [];
  const includes: IncludeUse[] = [];
  let cur: Chunk | null = null;
  let untaggedLines = 0;
  let headingId = 0;

  const section = (): Section => (scopes[0]?.kind === 'preamble' ? 'preamble' : 'body');
  const newChunk = (line: number): Chunk => {
    const c: Chunk = {
      id: chunks.length,
      section: section(),
      untagged: scopes.length === 0,
      levels: scopes.map((s) => s.expr),
      lines: [],
      headings: stack.slice(),
      line,
    };
    chunks.push(c);
    return c;
  };
  const noteUntagged = (line: string, lineNo: number): void => {
    if (scopes.length > 0 || line.trim() === '') return;
    untaggedLines++;
    if (fm.untagged === 'error') {
      fail(lineNo, 'UNTAGGED', 'untagged content (frontmatter "untagged: error"); wrap it in <!-- @sync: ... --> ... <!-- @end -->');
    }
  };

  for (let i = 0; i < body.length; i++) {
    const line = body[i] as string;
    const lineNo = startLine + i;
    if (fence.step(line, lineNo)) {
      noteUntagged(line, lineNo);
      (cur ??= newChunk(lineNo)).lines.push(line);
      continue;
    }
    const t = line.trim();
    const open = OPEN.exec(t);
    if (open) {
      cur = null;
      const kind = open[2] as 'sync' | 'preamble';
      const top = scopes[scopes.length - 1];
      if (kind === 'preamble' && top) {
        fail(lineNo, 'NESTED_PREAMBLE', top.kind === 'preamble' ? '@preamble cannot be nested' : '@preamble cannot be nested inside @sync');
      }
      if (kind === 'sync' && scopes.some((s) => s.kind === 'preamble')) {
        fail(lineNo, 'NESTED_PREAMBLE', '@sync cannot be nested inside @preamble');
      }
      const expr = parseExpr(open[3] as string, lineNo, fm, ctx.file);
      const node: DirectiveNode = {
        id: `d:${lineNo}`,
        kind,
        openLine: lineNo,
        endLine: lineNo,
        raw: t,
        expr,
        levels: [...scopes.map((s) => s.expr), expr],
        depth: scopes.length,
        parentId: top ? top.node.id : null,
      };
      directives.push(node);
      scopes.push({ kind, expr, node });
      continue;
    }
    if (END.test(t)) {
      if (scopes.length === 0) fail(lineNo, 'UNEXPECTED_END', 'unexpected <!-- @end --> with no open block');
      (scopes.pop() as { node: DirectiveNode }).node.endLine = lineNo;
      cur = null;
      continue;
    }
    if (DIRECTIVE_LIKE.test(stripInlineCode(line))) {
      fail(lineNo, 'MALFORMED_DIRECTIVE', 'malformed directive; use "<!-- @sync: a, !b -->", "<!-- @preamble: a -->" or "<!-- @end -->" alone on a line');
    }
    const h = parseHeading(line);
    if (h) {
      cur = null;
      while (stack.length && (stack[stack.length - 1] as HeadingNode).level >= h.level) stack.pop();
      stack.push({
        id: headingId++,
        level: h.level,
        text: h.text,
        raw: line,
        line: lineNo,
        levels: scopes.map((s) => s.expr),
        section: scopes.length ? section() : 'structural',
      });
      continue;
    }
    const inc = matchInclude(line);
    if (inc !== null) {
      noteUntagged(line, lineNo);
      const r = resolveInclude(inc, ctx.dir, ctx.include, { file: ctx.file, line: lineNo }, [ctx.sourceKey]);
      const c = newChunk(lineNo);
      c.include = r.key;
      c.lines.push(...r.lines);
      includes.push({ directive: line, lines: r.lines });
      cur = null;
      continue;
    }
    noteUntagged(line, lineNo);
    (cur ??= newChunk(lineNo)).lines.push(line);
  }

  if (fence.open) {
    fail(fence.open.line, 'UNCLOSED_FENCE', `unclosed code fence ${fence.open.char.repeat(fence.open.len)}`);
  }
  const open = scopes[scopes.length - 1];
  if (open) fail(open.expr.line, 'UNCLOSED_BLOCK', `unclosed @${open.kind} block; add <!-- @end -->`);
  return { chunks, untaggedLines, includes, directives };
}

export interface Membership {
  target: string;
  /** The target plus the groups that contain it; exclusions match against this. */
  real: Set<string>;
  /** `real` plus tags pulled in through `requires`. */
  tags: Set<string>;
}

export function levelsMatch(levels: Expr[], m: Membership): boolean {
  return levels.every(
    (e) => (e.pos.length === 0 || e.pos.some((p) => p === 'all' || m.tags.has(p))) && !e.neg.some((n) => m.real.has(n)),
  );
}

/**
 * Fixpoint: a target that receives a block through tag `y` also gains every tag in the
 * transitive closure of `requires.y`, which can in turn admit more blocks.
 */
export function resolveMembership(doc: ParsedDoc, fm: Frontmatter): Map<string, Membership> {
  const out = new Map<string, Membership>();
  for (const target of fm.targets) {
    const real = new Set([target, ...Object.keys(fm.groups).filter((g) => (fm.groups[g] as string[]).includes(target))]);
    const m: Membership = { target, real, tags: new Set(real) };
    out.set(target, m);
    if (Object.keys(fm.requires).length === 0) continue;
    const expanded = new Set<string>();
    for (;;) {
      const queue: string[] = [];
      for (const c of doc.chunks) {
        if (c.untagged || !levelsMatch(c.levels, m)) continue;
        for (const e of c.levels) {
          for (const p of e.pos) {
            if (p === 'all') continue;
            if (m.tags.has(p) && !expanded.has(p)) queue.push(p);
            // Matching via a group (or the target itself) must also pull requires[target]; 'all' alone never does.
            if (m.real.has(p) && !expanded.has(target)) queue.push(target);
          }
        }
      }
      let grew = false;
      while (queue.length) {
        const tag = queue.pop() as string;
        if (expanded.has(tag)) continue;
        expanded.add(tag);
        for (const dep of Object.hasOwn(fm.requires, tag) ? (fm.requires[tag] as string[]) : []) {
          if (!m.tags.has(dep)) {
            m.tags.add(dep);
            grew = true;
          }
          queue.push(dep);
        }
      }
      if (!grew) break;
    }
  }
  return out;
}
