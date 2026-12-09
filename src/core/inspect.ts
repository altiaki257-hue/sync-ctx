import type { CompileOptions, DirectiveInfo, InspectResult } from './types.js';
import { levelsMatch, resolveMembership } from './parser.js';
import { parseSource } from './source.js';

/**
 * Directive inventory plus transitive dependencies, with no rendering. Every `@sync`/`@preamble` block outside
 * code fences is listed (even empty ones); `targets` uses the same membership algebra as `compileContext`.
 */
export function inspectContext(sourcePath: string, options: CompileOptions = {}): InspectResult {
  const p = parseSource(sourcePath, options);
  const members = resolveMembership(p.doc, p.frontmatter);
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
