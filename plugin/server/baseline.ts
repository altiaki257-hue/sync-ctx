import type { Manifest } from "sync-ctx/core";

interface Base {
  workspaceId: string;
}

export type BaselineEntry =
  | (Base & { status: "none" })
  | (Base & { status: "busy"; source: string; target: string })
  | (Base & { status: "error"; source?: string; target?: string; code: string; line?: number; notice: string })
  | (Base & {
      status: "injected";
      source: string;
      target: string;
      tokens: number;
      /** Full sha256 of the injected target (without the generated header). */
      sha: string;
      /** Hashes of the injected blocks only, so a later diff can name exact block deltas. */
      manifest: Manifest;
    });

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

  get(agentId: string): BaselineEntry | undefined {
    return this.entries.get(agentId);
  }

  get size(): number {
    return this.entries.size;
  }
}
