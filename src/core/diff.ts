import type { CompileResult, Manifest, Tokenizer } from './types.js';
import { estimateTokens } from './optimize.js';

export interface BlockDelta {
  key: string;
  hash: string;
  tokens: number;
  text: string;
}

export type TargetStatus = 'unchanged' | 'changed' | 'added' | 'removed';

export interface TargetDelta {
  target: string;
  status: TargetStatus;
  added: BlockDelta[];
  modified: BlockDelta[];
  removed: string[];
  /** Tokens needed to send the block-level delta. */
  deltaTokens: number;
  fullTokens: number;
  /** True when re-sending the whole file is no more expensive than the delta. */
  resend: boolean;
}

export interface DiffResult {
  source: string;
  targets: TargetDelta[];
  /** Sum of min(delta, full) over changed targets: the cheapest update cost. */
  deltaTokens: number;
  fullTokens: number;
  savedTokens: number;
}

/** Compares the previous manifest with a fresh compile at target-hash then block-hash granularity. */
export function diffManifest(prev: Manifest | null, next: CompileResult, tokenizer: Tokenizer = estimateTokens): DiffResult {
  const targets: TargetDelta[] = [];
  for (const t of next.targets) {
    const old = prev && Object.hasOwn(prev.targets, t.target) ? prev.targets[t.target] : undefined;
    const base = { target: t.target, fullTokens: t.tokens };
    const toDelta = (b: (typeof t.blocks)[number]): BlockDelta => ({ key: b.key, hash: b.hash, tokens: b.tokens, text: b.text });
    if (!old) {
      targets.push({ ...base, status: 'added', added: t.blocks.map(toDelta), modified: [], removed: [], deltaTokens: t.tokens, resend: true });
      continue;
    }
    if (old.sha === t.sha) {
      targets.push({ ...base, status: 'unchanged', added: [], modified: [], removed: [], deltaTokens: 0, resend: false });
      continue;
    }
    const oldByKey = new Map((old.blocks ?? []).map((b) => [b.key, b.hash]));
    const newKeys = new Set(t.blocks.map((b) => b.key));
    const added: BlockDelta[] = [];
    const modified: BlockDelta[] = [];
    for (const b of t.blocks) {
      const h = oldByKey.get(b.key);
      if (h === undefined) added.push(toDelta(b));
      else if (h !== b.hash) modified.push(toDelta(b));
    }
    const removed = (old.blocks ?? []).map((b) => b.key).filter((k) => !newKeys.has(k));
    const changedBlocks = added.length + modified.length + removed.length;
    const deltaTokens =
      changedBlocks === 0
        ? t.tokens
        : [...added, ...modified].reduce((s, b) => s + b.tokens + tokenizer(b.key), 0) + (removed.length ? tokenizer(removed.join('\n')) : 0);
    targets.push({ ...base, status: 'changed', added, modified, removed, deltaTokens, resend: deltaTokens >= t.tokens });
  }
  for (const [name, old] of Object.entries(prev?.targets ?? {})) {
    if (next.targets.some((t) => t.target === name)) continue;
    targets.push({
      target: name,
      status: 'removed',
      added: [],
      modified: [],
      removed: (old.blocks ?? []).map((b) => b.key),
      deltaTokens: 0,
      fullTokens: 0,
      resend: false,
    });
  }
  const deltaTokens = targets.reduce((s, t) => s + Math.min(t.deltaTokens, t.fullTokens), 0);
  const fullTokens = targets.reduce((s, t) => s + (t.status === 'unchanged' || t.status === 'removed' ? 0 : t.fullTokens), 0);
  return { source: next.source, targets, deltaTokens, fullTokens, savedTokens: fullTokens - deltaTokens };
}
