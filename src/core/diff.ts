import type { BlockRecord, CompileResult, HeadingChange, Manifest, ManifestBlock, MovedBlock, Tokenizer } from './types.js';
import { estimateTokens } from './optimize.js';

export interface BlockDelta {
  key: string;
  hash: string;
  tokens: number;
  text: string;
  /** Old text of a `modified` block, when the baseline manifest carried block text. */
  previousText?: string;
}

export type TargetStatus = 'unchanged' | 'changed' | 'added' | 'removed';

export interface TargetDelta {
  target: string;
  status: TargetStatus;
  added: BlockDelta[];
  modified: BlockDelta[];
  removed: string[];
  /** Same keys as `removed`, with the old text when the baseline carried it. */
  removedBlocks?: Array<{ key: string; text?: string }>;
  /** Unchanged content that now sits under a different heading path. */
  moved: MovedBlock[];
  headingChanges: HeadingChange[];
  /** Tokens needed to send the block-level delta. */
  deltaTokens: number;
  fullTokens: number;
  /** Cost of re-reading the target from scratch: its full size plus any conversation history that must be replayed. */
  reopenCostTokens: number;
  /** True when re-sending the whole file is no more expensive than the delta (never when history must be replayed). */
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

export interface DiffOptions {
  /**
   * Tokens of conversation history a fresh session would have to replay; > 0 disables `resend` for
   * changed targets (an `added` target always resends: the agent has no prior slice to patch).
   */
  historyTokens?: number;
}

const pathOf = (key: string): string => key.slice(0, key.lastIndexOf('#'));

interface BlockMatch {
  added: BlockRecord[];
  modified: { block: BlockRecord; old: ManifestBlock }[];
  removed: ManifestBlock[];
  moved: MovedBlock[];
}

/**
 * Content-anchored block matching: exact hashes pair 1-to-1 within a heading path (in order), then across paths
 * (`moved`). Leftovers between the same pair of anchors in one path pair up positionally as `modified`.
 */
export function matchBlocks(oldBlocks: readonly ManifestBlock[], newBlocks: readonly BlockRecord[]): BlockMatch {
  const oldUsed = new Array<boolean>(oldBlocks.length).fill(false);
  const newUsed = new Array<boolean>(newBlocks.length).fill(false);
  const anchors = new Map<string, [number, number][]>();

  const pairByHash = (samePath: boolean): [number, number][] => {
    const pool = new Map<string, number[]>();
    oldBlocks.forEach((b, i) => {
      if (oldUsed[i]) return;
      const k = samePath ? `${pathOf(b.key)}\0${b.hash}` : b.hash;
      const list = pool.get(k);
      if (list) list.push(i);
      else pool.set(k, [i]);
    });
    const pairs: [number, number][] = [];
    newBlocks.forEach((b, j) => {
      if (newUsed[j]) return;
      const list = pool.get(samePath ? `${pathOf(b.key)}\0${b.hash}` : b.hash);
      const i = list?.shift();
      if (i === undefined) return;
      oldUsed[i] = true;
      newUsed[j] = true;
      pairs.push([i, j]);
    });
    return pairs;
  };

  for (const [i, j] of pairByHash(true)) {
    const p = pathOf(newBlocks[j]!.key);
    const list = anchors.get(p);
    if (list) list.push([i, j]);
    else anchors.set(p, [[i, j]]);
  }
  const moved = pairByHash(false).map(([i, j]): MovedBlock => {
    const o = oldBlocks[i]!;
    const n = newBlocks[j]!;
    return { fromKey: o.key, toKey: n.key, hash: n.hash, tokens: n.tokens };
  });

  const out: BlockMatch = { added: [], modified: [], removed: [], moved };
  const paths = new Set([...oldBlocks.map((b) => pathOf(b.key)), ...newBlocks.map((b) => pathOf(b.key))]);
  for (const p of paths) {
    const olds = [...oldBlocks.keys()].filter((i) => pathOf(oldBlocks[i]!.key) === p);
    const news = [...newBlocks.keys()].filter((j) => pathOf(newBlocks[j]!.key) === p);
    // Keep only anchors that are monotonic in both lists; crossing ones still count as matched, not as boundaries.
    const kept: [number, number][] = [];
    for (const a of (anchors.get(p) ?? []).sort((x, y) => x[0] - y[0])) {
      if (!kept.length || a[1] > kept[kept.length - 1]![1]) kept.push(a);
    }
    const gapOf = (idx: number, side: 0 | 1): number => kept.filter((a) => a[side] < idx).length;
    const gaps = new Map<number, { o: number[]; n: number[] }>();
    const gap = (g: number): { o: number[]; n: number[] } => {
      let v = gaps.get(g);
      if (!v) gaps.set(g, (v = { o: [], n: [] }));
      return v;
    };
    for (const i of olds) if (!oldUsed[i]) gap(gapOf(i, 0)).o.push(i);
    for (const j of news) if (!newUsed[j]) gap(gapOf(j, 1)).n.push(j);
    for (const g of [...gaps.keys()].sort((x, y) => x - y)) {
      const { o, n } = gaps.get(g)!;
      const k = Math.min(o.length, n.length);
      for (let x = 0; x < k; x++) out.modified.push({ block: newBlocks[n[x]!]!, old: oldBlocks[o[x]!]! });
      for (const i of o.slice(k)) out.removed.push(oldBlocks[i]!);
      for (const j of n.slice(k)) out.added.push(newBlocks[j]!);
    }
  }
  const newOrder = new Map(newBlocks.map((b, j) => [b, j]));
  const oldOrder = new Map(oldBlocks.map((b, i) => [b, i]));
  out.added.sort((a, b) => newOrder.get(a)! - newOrder.get(b)!);
  out.modified.sort((a, b) => newOrder.get(a.block)! - newOrder.get(b.block)!);
  out.removed.sort((a, b) => oldOrder.get(a)! - oldOrder.get(b)!);
  return out;
}

const HEADING_LINE = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/;
const headingText = (line: string): string => (HEADING_LINE.exec(line)?.[2] ?? line).trim();

/** Heading-skeleton diff: LCS on exact lines, then level changes, reorders and renames among the leftovers. */
export function diffStructure(before: readonly string[], after: readonly string[]): HeadingChange[] {
  const n = before.length;
  const m = after.length;
  const inLcsA = new Array<boolean>(n).fill(false);
  const inLcsB = new Array<boolean>(m).fill(false);
  const gapA = new Array<number>(n).fill(0);
  const gapB = new Array<number>(m).fill(0);
  if (n * m <= 4_000_000) {
    const dp = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        dp[i]![j] = before[i] === after[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
      }
    }
    for (let i = 0, j = 0, g = 0; i < n || j < m; ) {
      if (i < n && j < m && before[i] === after[j]) {
        inLcsA[i++] = true;
        inLcsB[j++] = true;
        g++;
      } else if (j >= m || (i < n && dp[i + 1]![j]! >= dp[i]![j + 1]!)) gapA[i++] = g;
      else gapB[j++] = g;
    }
  }
  const restA = [...before.keys()].filter((i) => !inLcsA[i]);
  let restB = [...after.keys()].filter((j) => !inLcsB[j]);
  const changes: HeadingChange[] = [];
  const take = (pred: (j: number) => boolean): number | undefined => {
    const j = restB.find(pred);
    if (j !== undefined) restB = restB.filter((x) => x !== j);
    return j;
  };
  const leftA: number[] = [];
  for (const i of restA) {
    const exact = take((j) => after[j] === before[i]);
    if (exact !== undefined) {
      changes.push({ kind: 'reordered', before: before[i]!, after: after[exact]! });
      continue;
    }
    const lvl = take((j) => headingText(after[j]!) === headingText(before[i]!));
    if (lvl !== undefined) changes.push({ kind: 'level', before: before[i]!, after: after[lvl]! });
    else leftA.push(i);
  }
  for (const i of leftA) {
    const ren = take((j) => gapB[j] === gapA[i]);
    if (ren !== undefined) changes.push({ kind: 'renamed', before: before[i]!, after: after[ren]! });
    else changes.push({ kind: 'removed', before: before[i]! });
  }
  for (const j of restB) changes.push({ kind: 'added', after: after[j]! });
  return changes;
}

/** Compares the previous manifest with a fresh compile: content-anchored blocks plus the heading skeleton. */
export function diffManifest(prev: Manifest | null, next: CompileResult, tokenizer: Tokenizer = estimateTokens, options?: DiffOptions): DiffResult {
  const history = options?.historyTokens ?? 0;
  const targets: TargetDelta[] = [];
  const resendFor = (status: TargetStatus, deltaTokens: number, tokens: number): boolean =>
    status === 'added' || (history === 0 && deltaTokens >= tokens);
  for (const t of next.targets) {
    const old = prev && Object.hasOwn(prev.targets, t.target) ? prev.targets[t.target] : undefined;
    const base = { target: t.target, fullTokens: t.tokens, reopenCostTokens: t.tokens + history };
    const toDelta = (b: BlockRecord): BlockDelta => ({ key: b.key, hash: b.hash, tokens: b.tokens, text: b.text });
    if (!old) {
      targets.push({
        ...base,
        status: 'added',
        added: t.blocks.map(toDelta),
        modified: [],
        removed: [],
        moved: [],
        headingChanges: [],
        deltaTokens: t.tokens,
        resend: resendFor('added', t.tokens, t.tokens),
      });
      continue;
    }
    if (old.sha === t.sha) {
      targets.push({ ...base, status: 'unchanged', added: [], modified: [], removed: [], moved: [], headingChanges: [], deltaTokens: 0, resend: false });
      continue;
    }
    const mb = matchBlocks(old.blocks ?? [], t.blocks);
    const added = mb.added.map(toDelta);
    const modified = mb.modified.map(({ block, old: o }) => {
      const d = toDelta(block);
      if (o.text !== undefined) d.previousText = o.text;
      return d;
    });
    const removed = mb.removed.map((b) => b.key);
    const removedBlocks = mb.removed.map((b) => (b.text !== undefined ? { key: b.key, text: b.text } : { key: b.key }));
    const headingChanges =
      old.structure && old.structureSha !== t.structureSha ? diffStructure(old.structure, t.structure) : [];
    const changes = added.length + modified.length + removed.length + mb.moved.length + headingChanges.length;
    const deltaTokens =
      changes === 0
        ? t.tokens
        : [...added, ...modified].reduce((s, b) => s + b.tokens + tokenizer(b.key), 0) +
          (removed.length ? tokenizer(removed.join('\n')) : 0) +
          mb.moved.reduce((s, mv) => s + tokenizer(`${mv.fromKey} -> ${mv.toKey}`), 0) +
          headingChanges.reduce((s, h) => s + tokenizer(`${h.before ?? ''} -> ${h.after ?? ''}`), 0);
    targets.push({
      ...base,
      status: 'changed',
      added,
      modified,
      removed,
      removedBlocks,
      moved: mb.moved,
      headingChanges,
      deltaTokens,
      resend: resendFor('changed', deltaTokens, t.tokens),
    });
  }
  for (const [name, old] of Object.entries(prev?.targets ?? {})) {
    if (next.targets.some((t) => t.target === name)) continue;
    targets.push({
      target: name,
      status: 'removed',
      added: [],
      modified: [],
      removed: (old.blocks ?? []).map((b) => b.key),
      moved: [],
      headingChanges: [],
      deltaTokens: 0,
      fullTokens: 0,
      reopenCostTokens: 0,
      resend: false,
    });
  }
  const deltaTokens = targets.reduce((s, t) => s + (t.resend ? t.fullTokens : t.deltaTokens), 0);
  const fullTokens = targets.reduce((s, t) => s + (t.status === 'unchanged' || t.status === 'removed' ? 0 : t.fullTokens), 0);
  return { source: next.source, targets, deltaTokens, fullTokens, savedTokens: fullTokens - deltaTokens };
}
