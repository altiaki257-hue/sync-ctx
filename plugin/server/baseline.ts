import { createManifest, type CompileResult, type Manifest } from "sync-ctx/core";

interface Base {
  workspaceId: string;
}

export interface BaselineWarning {
  code: string;
  message: string;
  line?: number;
}

export type InjectedEntry = Base & {
  status: "injected";
  source: string;
  target: string;
  tokens: number;
  /** Full sha256 of the injected target (without the generated header). */
  sha: string;
  /**
   * Hashes of the injected blocks only, so a later diff can name exact block deltas. Unlike a manifest on disk, the
   * blocks carry their text, so the diff can show what a change or removal replaced.
   */
  manifest: Manifest;
  /** Delta tokens sent on top of the injected slice since it was injected; the agent still holds the superseded text. */
  supersededTokens: number;
  /** Global and this target's compile warnings, capped. */
  warnings: BaselineWarning[];
};

export type BaselineEntry =
  | (Base & { status: "none" })
  | (Base & { status: "busy"; source: string; target: string })
  /** A slice is selected but `autoInject` is off, so nothing was injected on purpose. */
  | (Base & { status: "disabled"; source: string; target: string })
  | (Base & { status: "error"; source?: string; target?: string; code: string; line?: number; notice: string })
  | InjectedEntry;

export const MAX_WARNINGS = 20;
const WARNING_MESSAGE_MAX = 200;

/** The injected target's slice of the full manifest, with block texts, so a later diff names exact block deltas for that target only. */
export const targetManifest = (compiled: CompileResult, target: string): Manifest => {
  const full = createManifest(compiled);
  const out = compiled.targets.find((t) => t.target === target)!;
  const mt = full.targets[target]!;
  // createManifest maps `out.blocks` in order, so the indexes line up.
  return { ...full, targets: { [target]: { ...mt, blocks: mt.blocks.map((b, i) => ({ ...b, text: out.blocks[i]!.text })) } } };
};

export function sliceWarnings(compiled: CompileResult, target: string): BaselineWarning[] {
  return compiled.warnings
    .filter((w) => w.target === undefined || w.target === target)
    .slice(0, MAX_WARNINGS)
    .map((w) => ({
      code: w.code,
      message: w.message.length <= WARNING_MESSAGE_MAX ? w.message : `${w.message.slice(0, WARNING_MESSAGE_MAX - 1)}…`,
      ...(w.line !== undefined ? { line: w.line } : {}),
    }));
}

/**
 * I13: what each agent was last given, in memory only. Written solely by the open hook; a missing entry means
 * "unknown", never a guessed fresh/stale. Bounded so a long-lived daemon cannot grow it without limit.
 */
export class BaselineStore {
  private readonly entries = new Map<string, BaselineEntry>();

  private readonly capacity: number;

  constructor(capacity = 500) {
    this.capacity = capacity;
  }

  record(agentId: string, entry: BaselineEntry): void {
    this.entries.delete(agentId);
    this.entries.set(agentId, entry);
    while (this.entries.size > this.capacity) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  /**
   * Moves an injected baseline forward after a delta was delivered. Only applies while `expected` is still the
   * stored entry, so a reopen that recorded a fresh baseline mid-send is not overwritten.
   */
  advance(
    agentId: string,
    expected: InjectedEntry,
    next: { sha: string; tokens: number; manifest: Manifest; warnings: BaselineWarning[] },
    deltaTokens: number,
  ): boolean {
    if (this.entries.get(agentId) !== expected) return false;
    this.record(agentId, { ...expected, ...next, supersededTokens: expected.supersededTokens + deltaTokens });
    return true;
  }

  get(agentId: string): BaselineEntry | undefined {
    return this.entries.get(agentId);
  }

  get size(): number {
    return this.entries.size;
  }
}
