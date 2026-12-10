import type { BlockRecord, CompileResult, HeadingChange, Manifest, ManifestBlock, MovedBlock, Tokenizer } from './types.js';
import { estimateTokens, sha256 } from './optimize.js';
import { FenceTracker, findGfmTables, parseHeading } from './markdown.js';

export interface BlockDelta {
  key: string;
  hash: string;
  tokens: number;
  text: string;
  /** Old text of a `modified` block, when the baseline manifest carried block text. */
  previousText?: string;
  /** Verified unit-level patch from `previousText` to `text` (O3); when present `deltaTokens` counts it, not `tokens`. */
  unitEdits?: UnitEdit[];
}

/**
 * One edit against the units of the OLD block text (`splitBlockUnits`); all edits of a set apply simultaneously.
 * `replace`/`delete`: `index` is the old unit, `anchor` its (unique) anchor. `insert`: the unit goes before old unit
 * `index` (`index === totalOld` appends), after the old unit whose unique anchor is `afterAnchor` (none at index 0).
 * `text` is the whole unit, trailing newline(s) included; never a `-`/`+` line diff.
 */
export interface UnitEdit {
  kind: 'replace' | 'insert' | 'delete';
  index: number;
  totalOld: number;
  anchor?: string;
  afterAnchor?: string;
  text?: string;
}

const LIST_MARK = /^( {0,3})([-*+]|\d{1,9}[.)])([ \t]+|$)/;

/** Column width of `s` (tabs stop every 4), up to the first non-blank char when `leadingOnly`. */
const widthOf = (s: string, leadingOnly: boolean): number => {
  let col = 0;
  for (const ch of s) {
    if (ch === '\t') col += 4 - (col % 4);
    else if (ch === ' ' || !leadingOnly) col++;
    else break;
  }
  return col;
};

/**
 * Splits block text into structural units such that `units.join('') === text`: each unit keeps its trailing
 * newline and the blank lines after it. Fenced code and GFM tables are atomic; prose splits at blank lines; each
 * top-level list item is one unit together with its indented (or lazy) continuation lines and nested lists.
 */
export function splitBlockUnits(text: string): string[] {
  if (text === '') return [];
  const lines = text.split('\n');
  const tables = new Map(findGfmTables(lines));
  const fence = new FenceTracker();
  const starts: number[] = [];
  let kind: 'para' | 'list' | 'atomic' = 'atomic';
  let contentCol = 0;
  let sawBlank = false;
  let tableEnd = -1;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as string;
    const wasFenced = fence.open !== null;
    const opensFence = fence.step(line) && !wasFenced;
    if (wasFenced || i < tableEnd) continue;
    if (line.trim() === '') {
      sawBlank = true;
      continue;
    }
    const indent = widthOf(line, true);
    const list = LIST_MARK.exec(line);
    let fresh: boolean;
    if (starts.length === 0) fresh = true;
    else if (kind === 'list' && indent >= contentCol) fresh = false;
    else fresh = opensFence || tables.has(i) || parseHeading(line) !== null || list !== null || kind === 'atomic' || sawBlank;
    sawBlank = false;
    if (!fresh) continue;
    starts.push(i);
    if (tables.has(i)) tableEnd = tables.get(i) as number;
    if (opensFence || tables.has(i) || parseHeading(line)) kind = 'atomic';
    else if (list) {
      kind = 'list';
      contentCol = widthOf(list[0], false) + (list[3] === '' ? 1 : 0);
    } else kind = 'para';
  }
  if (starts.length === 0) return [text];
  starts[0] = 0;
  const offsets: number[] = [];
  for (let i = 0, at = 0; i < lines.length; i++) {
    offsets.push(at);
    at += (lines[i] as string).length + 1;
  }
  return starts.map((s, u) => text.slice(offsets[s], u + 1 < starts.length ? offsets[starts[u + 1] as number] : text.length));
}

/** First non-empty line, first 8 words, clipped to 60 chars. */
function unitAnchor(unit: string): string {
  const line = unit.split('\n').find((l) => l.trim() !== '') ?? '';
  return line.trim().split(/\s+/).slice(0, 8).join(' ').slice(0, 60);
}

function anchorCounts(units: readonly string[]): { anchors: string[]; unique: (a: string | undefined) => boolean } {
  const anchors = units.map(unitAnchor);
  const counts = new Map<string, number>();
  for (const a of anchors) counts.set(a, (counts.get(a) ?? 0) + 1);
  return { anchors, unique: (a) => a !== undefined && a !== '' && counts.get(a) === 1 };
}

/** Applies `edits` to `oldText` by index, checking every anchor (unique and matching); null when any check fails. */
export function applyUnitEdits(oldText: string, edits: readonly UnitEdit[]): string | null {
  const units = splitBlockUnits(oldText);
  const { anchors, unique } = anchorCounts(units);
  const replaced = new Map<number, string>();
  const inserts = new Map<number, string[]>();
  for (const e of edits) {
    if (e.totalOld !== units.length || !Number.isInteger(e.index) || e.index < 0) return null;
    if (e.kind === 'insert') {
      if (e.index > units.length || e.text === undefined) return null;
      if (e.index === 0 ? e.afterAnchor !== undefined : e.afterAnchor !== anchors[e.index - 1] || !unique(e.afterAnchor)) return null;
      inserts.set(e.index, [...(inserts.get(e.index) ?? []), e.text]);
      continue;
    }
    if (e.index >= units.length || replaced.has(e.index)) return null;
    if (e.anchor !== anchors[e.index] || !unique(e.anchor)) return null;
    if (e.kind === 'replace' ? e.text === undefined : e.text !== undefined) return null;
    replaced.set(e.index, e.text ?? '');
  }
  let out = '';
  for (let k = 0; k <= units.length; k++) {
    out += (inserts.get(k) ?? []).join('');
    if (k < units.length) out += replaced.get(k) ?? units[k];
  }
  return out;
}

/** Token cost of sending `edits`: unit text plus its anchor and ~2 tokens of framing per edit. */
export function unitEditTokens(edits: readonly UnitEdit[], tokenizer: Tokenizer = estimateTokens): number {
  return edits.reduce((s, e) => s + tokenizer(e.text ?? '') + tokenizer(e.anchor ?? e.afterAnchor ?? '') + 2, 0);
}

const MAX_LCS_CELLS = 250_000;

/** Index pairs of a longest common subsequence of equal units. */
function lcsPairs(a: readonly string[], b: readonly string[]): [number, number][] {
  if (a.length * b.length > MAX_LCS_CELLS) return [];
  const dp = Array.from({ length: a.length + 1 }, () => new Int32Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      dp[i]![j] = a[i] === b[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
    }
  }
  const pairs: [number, number][] = [];
  for (let i = 0, j = 0; i < a.length && j < b.length; ) {
    if (a[i] === b[j]) pairs.push([i++, j++]);
    else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) i++;
    else j++;
  }
  return pairs;
}

/**
 * Verified unit-level patch turning `oldText` into `newText`, or undefined to fall back to the whole block. Only
 * for blocks of >= `minBlockTokens` (default 150) with >= 2 old units. Falls back when more than half the units
 * change, when the edits cost >= 75% of the new block, when any edited unit's anchor is empty or not unique among
 * the old units, or when `applyUnitEdits` does not rebuild `newText` byte-for-byte (sha256).
 */
export function computeUnitEdits(oldText: string, newText: string, tokenizer: Tokenizer = estimateTokens, minBlockTokens = 150): UnitEdit[] | undefined {
  const newTokens = tokenizer(newText);
  if (Math.max(tokenizer(oldText), newTokens) < minBlockTokens) return undefined;
  const o = splitBlockUnits(oldText);
  const n = splitBlockUnits(newText);
  if (o.length < 2) return undefined;
  let p = 0;
  while (p < o.length && p < n.length && o[p] === n[p]) p++;
  let s = 0;
  while (s < o.length - p && s < n.length - p && o[o.length - 1 - s] === n[n.length - 1 - s]) s++;
  const om = o.slice(p, o.length - s);
  const nm = n.slice(p, n.length - s);
  const { anchors } = anchorCounts(o);
  const edits: UnitEdit[] = [];
  let oi = 0;
  let nj = 0;
  for (const [ai, aj] of [...lcsPairs(om, nm), [om.length, nm.length] as [number, number]]) {
    const k = Math.min(ai - oi, aj - nj);
    for (let x = 0; x < ai - oi; x++) {
      const index = p + oi + x;
      if (x < k) edits.push({ kind: 'replace', index, totalOld: o.length, anchor: anchors[index] as string, text: nm[nj + x] as string });
      else edits.push({ kind: 'delete', index, totalOld: o.length, anchor: anchors[index] as string });
    }
    for (let y = k; y < aj - nj; y++) {
      const index = p + ai;
      const e: UnitEdit = { kind: 'insert', index, totalOld: o.length, text: nm[nj + y] as string };
      if (index > 0) e.afterAnchor = anchors[index - 1] as string;
      edits.push(e);
    }
    oi = ai + 1;
    nj = aj + 1;
  }
  if (edits.length === 0) return undefined;
  if (edits.length > 0.5 * Math.max(o.length, n.length)) return undefined;
  if (unitEditTokens(edits, tokenizer) >= 0.75 * newTokens) return undefined;
  const { unique } = anchorCounts(o);
  for (const e of edits) {
    if (e.kind === 'insert' ? e.index > 0 && !unique(e.afterAnchor) : !unique(e.anchor)) return undefined;
  }
  const rebuilt = applyUnitEdits(oldText, edits);
  if (rebuilt === null || sha256(rebuilt) !== sha256(newText)) return undefined;
  return edits;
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
  /** Set (true) only when the baseline recorded a `preambleSha` and the preamble text changed: the cached prefix is gone. */
  preambleChanged?: true;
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
    const preambleChanged = old.preambleSha !== undefined && old.preambleSha !== t.preambleSha;
    if (old.sha === t.sha) {
      // `sha` hashes preamble and body joined, so a block crossing the boundary keeps `sha` but moves the cache prefix.
      const same: TargetDelta = { ...base, status: 'unchanged', added: [], modified: [], removed: [], moved: [], headingChanges: [], deltaTokens: 0, resend: false };
      if (preambleChanged) same.preambleChanged = true;
      targets.push(same);
      continue;
    }
    const mb = matchBlocks(old.blocks ?? [], t.blocks);
    const added = mb.added.map(toDelta);
    const modified = mb.modified.map(({ block, old: o }) => {
      const d = toDelta(block);
      if (o.text !== undefined) {
        d.previousText = o.text;
        const edits = computeUnitEdits(o.text, block.text, tokenizer);
        if (edits) d.unitEdits = edits;
      }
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
        : [...added, ...modified].reduce((s, b) => s + (b.unitEdits ? unitEditTokens(b.unitEdits, tokenizer) : b.tokens) + tokenizer(b.key), 0) +
          (removed.length ? tokenizer(removed.join('\n')) : 0) +
          mb.moved.reduce((s, mv) => s + tokenizer(`${mv.fromKey} -> ${mv.toKey}`), 0) +
          headingChanges.reduce((s, h) => s + tokenizer(`${h.before ?? ''} -> ${h.after ?? ''}`), 0);
    const delta: TargetDelta = {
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
    };
    if (preambleChanged) delta.preambleChanged = true;
    targets.push(delta);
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
