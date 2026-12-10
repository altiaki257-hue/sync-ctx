import type { CompileOptions, DirectiveInfo, InspectResult, Tokenizer } from './types.js';
import { levelsMatch, resolveMembership, type Expr, type ParsedDoc } from './parser.js';
import { parseSource } from './source.js';
import { compactMarkdown, estimateTokens, trimBlankEdges } from './optimize.js';

/**
 * Tokens each directive owns directly, keyed by directive id: headings and chunks whose innermost enclosing block
 * it is, rendered the way `renderTarget` renders them (before dedup pointers).
 */
export function directiveTokens(doc: ParsedDoc, compact: boolean, tokenizer: Tokenizer): Map<string, number> {
  const owner = new Map<Expr, string>(doc.directives.map((d) => [d.expr, d.id]));
  const out = new Map<string, number>(doc.directives.map((d) => [d.id, 0]));
  const add = (levels: Expr[], text: string): void => {
    const id = owner.get(levels[levels.length - 1] as Expr);
    if (id !== undefined && text.trim() !== '') out.set(id, (out.get(id) as number) + tokenizer(text));
  };
  for (const h of doc.headings) add(h.levels, compact ? compactMarkdown(h.raw).trim() || h.raw.trim() : h.raw.trimEnd());
  for (const c of doc.chunks) {
    const raw = c.lines.join('\n');
    add(c.levels, compact ? compactMarkdown(raw) : trimBlankEdges(raw));
  }
  return out;
}

/**
 * Directive inventory plus transitive dependencies, with no rendering. Every `@sync`/`@preamble` block outside
 * code fences is listed (even empty ones); `targets` uses the same membership algebra as `compileContext`.
 */
export function inspectContext(sourcePath: string, options: CompileOptions = {}): InspectResult {
  const p = parseSource(sourcePath, options);
  const members = resolveMembership(p.doc, p.frontmatter);
  const tokens = directiveTokens(p.doc, options.compact ?? p.frontmatter.compact, options.tokenizer ?? estimateTokens);
  const directives: DirectiveInfo[] = p.doc.directives.map((d) => ({
    id: d.id,
    kind: d.kind,
    openLine: d.openLine,
    endLine: d.endLine,
    raw: d.raw,
    pos: [...d.expr.pos],
    neg: [...d.expr.neg],
    depth: d.depth,
    parentId: d.parentId,
    targets: p.frontmatter.targets.filter((t) => levelsMatch(d.levels, members.get(t)!)),
    tokens: tokens.get(d.id) ?? 0,
  }));
  return {
    sourcePath: p.srcReal,
    source: p.file,
    root: p.rootReal,
    rawSha: p.rawSha,
    sourceSha: p.sourceSha,
    frontmatter: p.frontmatter,
    directives,
    dependencies: p.dependencies,
    untaggedLines: p.doc.untaggedLines,
  };
}
