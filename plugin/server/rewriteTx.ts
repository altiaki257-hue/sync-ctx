import { compileContext, inspectContext, rewriteDirective, writeFileAtomic, SyncCtxError, type DirectiveInfo, type InspectResult } from "sync-ctx/core";
import { PluginRpcError, errnoCode } from "./errors";
import { toInspectOutput, type InspectOutput } from "./inspectView";
import type { KeyedMutex } from "./mutex";
import { readSnapshot, sha256Hex, type ResolvedSource } from "./sources";

export interface ToggleRequest {
  root: string;
  source: ResolvedSource;
  expectSha: string;
  line: number;
  expectRaw: string;
  tag: string;
  enabled: boolean;
}

export type ToggleOutcome = { status: "ok"; rawSha: string; inspect: InspectOutput } | { status: "stale"; currentSha: string };

export interface ToggleSeams {
  /** Test seam: runs after the candidate compiled and before the final re-read, where a concurrent writer can land. */
  afterCompile?: () => void;
}

interface Candidate {
  pos: string[];
  neg: string[];
}

const without = (xs: string[], x: string): string[] => xs.filter((y) => y !== x);

/**
 * Edits to try, smallest first, so the usual add/remove of a tag keeps the original bytes recoverable: a target
 * excluded with `!tag` is un-excluded by dropping that term rather than by adding a redundant positive one.
 */
function candidatesFor(d: DirectiveInfo, tag: string, enabled: boolean): Candidate[] {
  const out: Candidate[] = [];
  if (enabled) {
    if (d.neg.includes(tag)) out.push({ pos: d.pos, neg: without(d.neg, tag) });
    out.push({ pos: d.pos.includes(tag) ? d.pos : [...d.pos, tag], neg: without(d.neg, tag) });
  } else {
    if (d.pos.includes(tag)) out.push({ pos: without(d.pos, tag), neg: d.neg });
    out.push({ pos: without(d.pos, tag), neg: d.neg.includes(tag) ? d.neg : [...d.neg, tag] });
  }
  return out.filter((c, i) => out.findIndex((o) => sameCandidate(o, c)) === i && !sameCandidate(c, d));
}

const sameCandidate = (a: Candidate, b: Candidate): boolean =>
  a.pos.length === b.pos.length && a.neg.length === b.neg.length && a.pos.every((p, i) => p === b.pos[i]) && a.neg.every((n, i) => n === b.neg[i]);

const sameSet = (a: string[], b: string[]): boolean => a.length === b.length && a.every((x) => b.includes(x));

function syncCtxFailure(err: unknown): never {
  if (err instanceof SyncCtxError) throw new PluginRpcError("COMPILE_ERROR", err.message, err.code);
  throw err;
}

function findDirective(inspected: InspectResult, line: number): DirectiveInfo | undefined {
  return inspected.directives.find((d) => d.openLine === line);
}

/**
 * I4: the only rewrite path. Under a per-file mutex: check the sha, build the candidate with the core's one-line
 * rewrite, prove in memory that it compiles and that the target's membership flipped (and nothing else on that
 * directive moved), re-check the sha, then swap atomically. Every early exit leaves the file untouched.
 */
export async function toggleBlockTag(mutex: KeyedMutex, req: ToggleRequest, seams: ToggleSeams = {}): Promise<ToggleOutcome> {
  return mutex.run(req.source.abs, () => {
    const { root, source } = req;
    const before = readSnapshot(source.abs);
    if (before.rawSha !== req.expectSha) return { status: "stale", currentSha: before.rawSha };

    let inspected: InspectResult;
    try {
      inspected = inspectContext(source.abs, { root, sourceText: before.text });
    } catch (err) {
      return syncCtxFailure(err);
    }
    if (!inspected.frontmatter.targets.includes(req.tag)) {
      throw new PluginRpcError("BAD_TAG", `"${req.tag}" is not a declared target`);
    }
    const dir = findDirective(inspected, req.line);
    if (!dir) throw new PluginRpcError("DIRECTIVE_MISMATCH", `line ${req.line} is not a block directive`);
    if (dir.raw !== req.expectRaw) throw new PluginRpcError("DIRECTIVE_MISMATCH", `line ${req.line} changed since it was read`);

    const wantMember = req.enabled;
    if (dir.targets.includes(req.tag) === wantMember) {
      return { status: "ok", rawSha: before.rawSha, inspect: toInspectOutput(compileOrThrow(source.abs, root, before.text), inspected) };
    }
    const expected = wantMember ? [...dir.targets, req.tag] : without(dir.targets, req.tag);

    let compileError: unknown;
    for (const cand of candidatesFor(dir, req.tag, req.enabled)) {
      let text: string;
      try {
        text = rewriteDirective(before.text, { line: req.line, expectRaw: req.expectRaw, pos: cand.pos, neg: cand.neg });
      } catch {
        continue;
      }
      let after: InspectResult;
      try {
        after = inspectContext(source.abs, { root, sourceText: text });
      } catch {
        continue;
      }
      const d = findDirective(after, req.line);
      if (!d || !sameSet(d.targets, expected)) continue;

      let compiled;
      try {
        compiled = compileContext(source.abs, { root, sourceText: text });
      } catch (err) {
        compileError ??= err;
        continue;
      }
      seams.afterCompile?.();

      const again = readSnapshot(source.abs);
      if (again.rawSha !== req.expectSha) return { status: "stale", currentSha: again.rawSha };
      try {
        writeFileAtomic(source.abs, text);
      } catch (err) {
        if (errnoCode(err) === "EBUSY" || errnoCode(err) === "EPERM") throw new PluginRpcError("BUSY", "source is locked by another process");
        throw err;
      }
      return { status: "ok", rawSha: sha256Hex(Buffer.from(text, "utf8")), inspect: toInspectOutput(compiled, after) };
    }
    if (compileError instanceof SyncCtxError) {
      throw new PluginRpcError("COMPILE_REJECTED", `edit rejected: ${compileError.message}`, compileError.code);
    }
    throw new PluginRpcError("NO_VALID_EDIT", `cannot ${req.enabled ? "add" : "remove"} "${req.tag}" on line ${req.line} without changing other targets`);
  });
}

function compileOrThrow(abs: string, root: string, text: string) {
  try {
    return compileContext(abs, { root, sourceText: text });
  } catch (err) {
    return syncCtxFailure(err);
  }
}
