import type { RpcOutput } from "@getpaseo/plugin";
import { compileContext, inspectContext, type CompileResult, type InspectResult } from "sync-ctx/core";
import type { inspectRpc } from "../shared/contracts";

export type InspectOutput = RpcOutput<typeof inspectRpc>;

export const sha12 = (sha: string): string => sha.slice(0, 12);

export function toInspectOutput(compiled: CompileResult, inspected: InspectResult): InspectOutput {
  return {
    source: compiled.source,
    rawSha: compiled.rawSha,
    sourceSha: compiled.sourceSha,
    frontmatter: compiled.frontmatter,
    directives: inspected.directives,
    dependencies: compiled.dependencies,
    targets: compiled.targets.map((t) => ({
      target: t.target,
      tokens: t.tokens,
      sha12: sha12(t.sha),
      sharedPrefixTokens: t.sharedPrefixTokens,
      cachePrefixRatio: t.cachePrefixRatio,
      cacheEligible: t.cacheEligible,
      dedupedBlocks: t.dedupedBlocks,
      ...(t.budget ? { budget: t.budget } : {}),
      prefixBytes: t.prefixBytes,
      content: t.content,
    })),
    stats: compiled.stats,
    warnings: compiled.warnings,
  };
}

/** Compiles and inspects one text snapshot so both views describe exactly the same bytes. */
export function inspectText(root: string, abs: string, text: string): InspectOutput {
  const compiled = compileContext(abs, { root, sourceText: text });
  const inspected = inspectContext(abs, { root, sourceText: text });
  return toInspectOutput(compiled, inspected);
}
