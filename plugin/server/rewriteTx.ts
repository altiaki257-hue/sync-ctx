import { compileContext, inspectContext, rewriteDirective, writeFileAtomic, SyncCtxError, type CompileResult, type DirectiveInfo, type InspectResult } from "sync-ctx/core";
import { PluginRpcError, coreMessage, fsFailure } from "./errors";
import { toInspectOutput, type InspectOutput } from "./inspectView";
import type { KeyedMutex } from "./mutex";
import { readSnapshotTyped, sha256Hex, type ResolvedSource } from "./sources";

export interface ToggleRequest {
  root: string;
  source: ResolvedSource;
  expectSha: string;
  line: number;
  expectRaw: string;
  tag: string;
  enabled: boolean;
  /** Q11: write even when other directives' targets change too. */
  allowSideEffects?: boolean;
}

export interface AffectedDirective {
  id: string;
  openLine: number;
  added: string[];
  removed: string[];
}

export type ToggleOutcome =
  | { status: "ok"; rawSha: string; inspect: InspectOutput }
  | { status: "stale"; currentSha: string }
  | { status: "side-effects"; ok: false; reason: "side-effects"; affected: AffectedDirective[] };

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

function syncCtxFailure(err: unknown, source: string): never {
  if (err instanceof SyncCtxError) throw new PluginRpcError("COMPILE_ERROR", coreMessage(err, source), err.code);
  throw err;
}

function findDirective(inspected: InspectResult, line: number): DirectiveInfo | undefined {
  return inspected.directives.find((d) => d.openLine === line);
}

const isDescendant = (all: DirectiveInfo[], d: DirectiveInfo, ancestorId: string): boolean => {
  for (let p = d.parentId; p !== null; p = all.find((x) => x.id === p)?.parentId ?? null) if (p === ancestorId) return true;
  return false;
};

/**
 * Q11: directives other than the edited one whose targets the edit changes, e.g. through `requires` pulling a tag
 * into a far block. `rewriteDirective` rewrites one line in place, so directives pair up by index. A nested block
 * that only follows its parent's toggled tag is the expected inheritance, not a side effect. Null when the
 * directive lists no longer pair up (the candidate is then unusable).
 */
function sideEffects(before: InspectResult, after: InspectResult, edited: DirectiveInfo, tag: string, enabled: boolean): AffectedDirective[] | null {
  if (before.directives.length !== after.directives.length) return null;
  const out: AffectedDirective[] = [];
  for (const [i, b] of before.directives.entries()) {
    const a = after.directives[i]!;
    if (a.openLine !== b.openLine) return null;
    if (b.id === edited.id) continue;
    const added = a.targets.filter((t) => !b.targets.includes(t));
    const removed = b.targets.filter((t) => !a.targets.includes(t));
    if (added.length + removed.length === 0) continue;
    const onlyTag = enabled ? removed.length === 0 && added.length === 1 && added[0] === tag : added.length === 0 && removed.length === 1 && removed[0] === tag;
    if (!(onlyTag && isDescendant(before.directives, b, edited.id))) out.push({ id: a.id, openLine: a.openLine, added, removed });
  }
  return out;
}

/**
 * I4: the only rewrite path. Under a per-file mutex: check the sha, build the candidate with the core's one-line
 * rewrite, prove in memory that it compiles and that the target's membership flipped (and nothing else on that
 * directive moved), refuse (Q11) an edit that also changes other directives' targets unless the caller allowed it,
 * re-check the sha, then swap atomically. Every early exit leaves the file untouched.
 */
export async function toggleBlockTag(mutex: KeyedMutex, req: ToggleRequest, seams: ToggleSeams = {}): Promise<ToggleOutcome> {
  return mutex.run(req.source.abs, () => {
    const { root, source } = req;
    const before = readSnapshotTyped(source.abs, source.rel);
    if (before.rawSha !== req.expectSha) return { status: "stale", currentSha: before.rawSha };

    let inspected: InspectResult;
    try {
      inspected = inspectContext(source.abs, { root, sourceText: before.text });
    } catch (err) {
      return syncCtxFailure(err, source.rel);
    }
    if (!inspected.frontmatter.targets.includes(req.tag)) {
      throw new PluginRpcError("BAD_TAG", `"${req.tag}" is not a declared target`);
    }
    const dir = findDirective(inspected, req.line);
    if (!dir) throw new PluginRpcError("DIRECTIVE_MISMATCH", `line ${req.line} is not a block directive`);
    if (dir.raw !== req.expectRaw) throw new PluginRpcError("DIRECTIVE_MISMATCH", `line ${req.line} changed since it was read`);

    const wantMember = req.enabled;
    if (dir.targets.includes(req.tag) === wantMember) {
      return { status: "ok", rawSha: before.rawSha, inspect: toInspectOutput(compileOrThrow(source, root, before.text), inspected) };
    }
    const expected = wantMember ? [...dir.targets, req.tag] : without(dir.targets, req.tag);

    const commit = (text: string, compiled: CompileResult, after: InspectResult): ToggleOutcome => {
      seams.afterCompile?.();
      const again = readSnapshotTyped(source.abs, source.rel);
      if (again.rawSha !== req.expectSha) return { status: "stale", currentSha: again.rawSha };
      try {
        writeFileAtomic(source.abs, text);
      } catch (err) {
        throw fsFailure(err, source.rel);
      }
      return { status: "ok", rawSha: sha256Hex(Buffer.from(text, "utf8")), inspect: toInspectOutput(compiled, after) };
    };

    let compileError: unknown;
    // The first valid edit that also moves other blocks; used only when no candidate is free of side effects.
    let withEffects: { text: string; compiled: CompileResult; after: InspectResult; affected: AffectedDirective[] } | undefined;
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
      const affected = sideEffects(inspected, after, dir, req.tag, req.enabled);
      if (affected === null) continue;

      let compiled: CompileResult;
      try {
        compiled = compileContext(source.abs, { root, sourceText: text });
      } catch (err) {
        compileError ??= err;
        continue;
      }
      if (affected.length > 0) {
        withEffects ??= { text, compiled, after, affected };
        continue;
      }
      return commit(text, compiled, after);
    }
    if (withEffects) {
      if (!req.allowSideEffects) return { status: "side-effects", ok: false, reason: "side-effects", affected: withEffects.affected };
      return commit(withEffects.text, withEffects.compiled, withEffects.after);
    }
    if (compileError instanceof SyncCtxError) {
      throw new PluginRpcError("COMPILE_REJECTED", `edit rejected: ${coreMessage(compileError, source.rel)}`, compileError.code);
    }
    throw new PluginRpcError("NO_VALID_EDIT", `cannot ${req.enabled ? "add" : "remove"} "${req.tag}" on line ${req.line} without changing other targets`);
  });
}

function compileOrThrow(source: ResolvedSource, root: string, text: string) {
  try {
    return compileContext(source.abs, { root, sourceText: text });
  } catch (err) {
    return syncCtxFailure(err, source.rel);
  }
}
