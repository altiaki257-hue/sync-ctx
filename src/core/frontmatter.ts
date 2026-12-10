import { SyncCtxError, type Budget, type CacheConfig, type Frontmatter, type UntaggedMode } from './types.js';

export const TARGET_ID = /^[a-z0-9][a-z0-9_-]*$/;
export const RESERVED = 'all';

/** Default minimum cacheable prefix in tokens (the `default` preset). */
export const CACHE_MIN_TOKENS = 1024;

/** Minimum cacheable prompt prefix (tokens) per model; values verified by the owner for v0.3c (2026-12-10). */
export const CACHE_MODEL_PRESETS: Readonly<Record<string, number>> = Object.freeze({
  'opus-5.5': 512,
  'sonnet-5.5': 512,
  'haiku-5.5': 512,
  'opus-5': 512,
  'claude-opus-5-5': 512,
  'claude-sonnet-5-5': 512,
  'claude-haiku-5-5': 512,
  'claude-opus-5': 512,
  'opus-4.8': 1024,
  'sonnet-4.6': 1024,
  'sonnet-5': 1024,
  default: 1024,
  'opus-4.7': 2048,
  'opus-4.6': 4096,
  'haiku-4.5': 4096,
});

/** `CACHE_MIN_TOKENS` when `model` is undefined; throws `CACHE_MODEL` for a key not in `CACHE_MODEL_PRESETS`. */
export function resolveCacheMinTokens(model?: string): number {
  if (model === undefined) return CACHE_MIN_TOKENS;
  if (!Object.hasOwn(CACHE_MODEL_PRESETS, model)) {
    throw new SyncCtxError('CACHE_MODEL', `unknown cache model "${model}" (valid: ${Object.keys(CACHE_MODEL_PRESETS).join(', ')})`);
  }
  return CACHE_MODEL_PRESETS[model] as number;
}

const KEYS = new Set(['targets', 'groups', 'requires', 'untagged', 'compact', 'header', 'budgets', 'cache']);

export interface FmLine {
  text: string;
  line: number;
}

interface Scalar {
  kind: 'scalar';
  value: string;
  line: number;
}
interface ListNode {
  kind: 'list';
  items: Scalar[];
  line: number;
}
interface Entry {
  key: string;
  line: number;
  value: YNode;
}
interface MapNode {
  kind: 'map';
  entries: Map<string, Entry>;
  line: number;
}
type YNode = Scalar | ListNode | MapNode;

interface Tok {
  indent: number;
  text: string;
  line: number;
}

export function splitFrontmatter(
  text: string,
  file: string,
): { fmLines: FmLine[]; body: string[]; bodyStartLine: number } {
  const lines = text.split('\n');
  if ((lines[0] ?? '').trimEnd() !== '---') {
    throw new SyncCtxError('NO_FRONTMATTER', 'missing frontmatter: file must start with "---" and declare targets', file, 1);
  }
  const end = lines.findIndex((l, i) => i > 0 && l.trimEnd() === '---');
  if (end < 0) throw new SyncCtxError('UNCLOSED_FRONTMATTER', 'frontmatter is not closed with "---"', file, 1);
  return {
    fmLines: lines.slice(1, end).map((t, i) => ({ text: t, line: i + 2 })),
    body: lines.slice(end + 1),
    bodyStartLine: end + 2,
  };
}

function stripComment(s: string): string {
  let quote: string | null = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote) {
      if (c === quote) quote = null;
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (c === '#' && (i === 0 || /\s/.test(s[i - 1] as string))) {
      return s.slice(0, i);
    }
  }
  return s;
}

const isItem = (t: string): boolean => t === '-' || t.startsWith('- ');

class YamlSubsetParser {
  private i = 0;
  private readonly toks: Tok[];

  constructor(
    lines: FmLine[],
    private readonly file: string,
  ) {
    this.toks = [];
    for (const { text, line } of lines) {
      const lead = (/^[ \t]*/.exec(text) as RegExpExecArray)[0];
      if (lead.includes('\t')) this.fail(line, 'tabs are not allowed in frontmatter indentation');
      const body = stripComment(text.slice(lead.length)).trimEnd();
      if (body) this.toks.push({ indent: lead.length, text: body, line });
    }
  }

  fail(line: number, msg: string): never {
    throw new SyncCtxError('FRONTMATTER', msg, this.file, line);
  }

  parseRoot(): MapNode {
    const root = this.parseMap(0);
    const rest = this.toks[this.i];
    if (rest) this.fail(rest.line, 'unexpected indentation');
    return root;
  }

  private parseMap(indent: number): MapNode {
    const node: MapNode = { kind: 'map', entries: new Map(), line: this.toks[this.i]?.line ?? 1 };
    while (this.i < this.toks.length) {
      const t = this.toks[this.i] as Tok;
      if (t.indent < indent) break;
      if (t.indent > indent) this.fail(t.line, 'unexpected indentation');
      if (isItem(t.text)) this.fail(t.line, 'unexpected list item');
      const m = /^([^\s:'"[\]{},]+)\s*:(?:\s+(.*))?$/.exec(t.text);
      if (!m) this.fail(t.line, `expected "key: value", got "${t.text}"`);
      const key = m[1] as string;
      if (node.entries.has(key)) this.fail(t.line, `duplicate key "${key}"`);
      this.i++;
      const rest = (m[2] ?? '').trim();
      let value: YNode;
      if (rest) {
        value = this.inline(rest, t.line);
      } else {
        const n = this.toks[this.i];
        if (n && n.indent > indent) value = isItem(n.text) ? this.parseList(n.indent) : this.parseMap(n.indent);
        else if (n && n.indent === indent && isItem(n.text)) value = this.parseList(indent);
        else this.fail(t.line, `missing value for "${key}"`);
      }
      node.entries.set(key, { key, line: t.line, value });
    }
    return node;
  }

  private parseList(indent: number): ListNode {
    const node: ListNode = { kind: 'list', items: [], line: this.toks[this.i]?.line ?? 1 };
    while (this.i < this.toks.length) {
      const t = this.toks[this.i] as Tok;
      if (t.indent !== indent || !isItem(t.text)) break;
      const v = t.text.slice(1).trim();
      if (!v) this.fail(t.line, 'empty list item (nested lists are not supported)');
      if (/^[[{]/.test(v) || /:(\s|$)/.test(v)) this.fail(t.line, 'nested structures in list items are not supported');
      node.items.push(this.scalar(v, t.line));
      this.i++;
    }
    return node;
  }

  private inline(rest: string, line: number): YNode {
    if (rest.startsWith('[')) {
      if (!rest.endsWith(']')) this.fail(line, 'unterminated flow list "["');
      return { kind: 'list', items: this.flowParts(rest.slice(1, -1), line).map((p) => this.scalar(p, line)), line };
    }
    if (rest.startsWith('{')) {
      if (!rest.endsWith('}')) this.fail(line, 'unterminated flow map "{"');
      const node: MapNode = { kind: 'map', entries: new Map(), line };
      for (const part of this.flowParts(rest.slice(1, -1), line)) {
        const m = /^([^\s:'"]+)\s*:\s*(.+)$/.exec(part);
        if (!m) this.fail(line, `expected "key: value" in flow map, got "${part}"`);
        const key = m[1] as string;
        if (node.entries.has(key)) this.fail(line, `duplicate key "${key}"`);
        node.entries.set(key, { key, line, value: this.scalar((m[2] as string).trim(), line) });
      }
      return node;
    }
    return this.scalar(rest, line);
  }

  private flowParts(inner: string, line: number): string[] {
    if (!inner.trim()) return [];
    if (/[[\]{}]/.test(inner)) this.fail(line, 'nested flow collections are not supported');
    const parts = inner.split(',').map((p) => p.trim());
    if (parts.some((p) => !p)) this.fail(line, 'empty element in flow collection');
    return parts;
  }

  private scalar(v: string, line: number): Scalar {
    const dq = /^"([^"\\]*)"$/.exec(v);
    if (dq) return { kind: 'scalar', value: dq[1] as string, line };
    const sq = /^'((?:[^']|'')*)'$/.exec(v);
    if (sq) return { kind: 'scalar', value: (sq[1] as string).replace(/''/g, "'"), line };
    if (/^[&*!|>%@`"']/.test(v)) this.fail(line, `unsupported YAML syntax "${v}"`);
    return { kind: 'scalar', value: v, line };
  }
}

export function parseFrontmatter(lines: FmLine[], file: string): Frontmatter {
  const root = new YamlSubsetParser(lines, file).parseRoot();
  const fail = (line: number, msg: string): never => {
    throw new SyncCtxError('FRONTMATTER', msg, file, line);
  };

  for (const e of root.entries.values()) {
    if (!KEYS.has(e.key)) fail(e.line, `unknown frontmatter key "${e.key}" (allowed: ${[...KEYS].join(', ')})`);
  }

  const asList = (e: Entry): Scalar[] => {
    if (e.value.kind !== 'list') fail(e.line, `"${e.key}" must be a list`);
    return (e.value as ListNode).items;
  };
  const asMap = (e: Entry): MapNode => {
    if (e.value.kind !== 'map') fail(e.line, `"${e.key}" must be a map`);
    return e.value as MapNode;
  };
  const asScalar = (e: Entry): Scalar => {
    if (e.value.kind !== 'scalar') fail(e.line, `"${e.key}" must be a scalar`);
    return e.value as Scalar;
  };

  const targetsEntry = root.entries.get('targets');
  if (!targetsEntry) return fail(1, 'frontmatter must declare "targets"');
  const targets: string[] = [];
  for (const s of asList(targetsEntry)) {
    if (!TARGET_ID.test(s.value)) fail(s.line, `invalid target id "${s.value}" (expected ${TARGET_ID.source})`);
    if (s.value === RESERVED) fail(s.line, `"${RESERVED}" is reserved and cannot be a target`);
    if (targets.includes(s.value)) fail(s.line, `duplicate target "${s.value}"`);
    targets.push(s.value);
  }
  if (targets.length === 0) fail(targetsEntry.line, '"targets" must not be empty');

  const groups: Record<string, string[]> = {};
  const groupsEntry = root.entries.get('groups');
  if (groupsEntry) {
    for (const g of asMap(groupsEntry).entries.values()) {
      if (!TARGET_ID.test(g.key)) fail(g.line, `invalid group name "${g.key}"`);
      if (g.key === RESERVED) fail(g.line, `"${RESERVED}" is reserved and cannot be a group`);
      if (targets.includes(g.key)) fail(g.line, `group "${g.key}" collides with a target name`);
      const members: string[] = [];
      for (const s of asList(g)) {
        if (!targets.includes(s.value)) fail(s.line, `group "${g.key}" references unknown target "${s.value}"`);
        if (!members.includes(s.value)) members.push(s.value);
      }
      if (members.length === 0) fail(g.line, `group "${g.key}" must not be empty`);
      groups[g.key] = members;
    }
  }

  const isTag = (name: string): boolean => targets.includes(name) || Object.hasOwn(groups, name);
  const requires: Record<string, string[]> = {};
  const requireLines = new Map<string, number>();
  const requiresEntry = root.entries.get('requires');
  if (requiresEntry) {
    for (const r of asMap(requiresEntry).entries.values()) {
      if (!isTag(r.key)) fail(r.line, `requires: unknown tag "${r.key}" (must be a declared target or group)`);
      const deps: string[] = [];
      for (const s of asList(r)) {
        if (!isTag(s.value)) fail(s.line, `requires.${r.key}: unknown tag "${s.value}"`);
        if (!deps.includes(s.value)) deps.push(s.value);
      }
      requires[r.key] = deps;
      requireLines.set(r.key, r.line);
    }
    const state = new Map<string, 1 | 2>();
    const visit = (n: string, trail: string[]): void => {
      const s = state.get(n);
      if (s === 2) return;
      if (s === 1) {
        const cycle = [...trail.slice(trail.indexOf(n)), n];
        fail(requireLines.get(cycle[0] as string) ?? requiresEntry.line, `circular requires: ${cycle.join(' -> ')}`);
      }
      state.set(n, 1);
      for (const c of (Object.hasOwn(requires, n) ? requires[n] : []) as string[]) visit(c, [...trail, n]);
      state.set(n, 2);
    };
    for (const k of Object.keys(requires)) visit(k, []);
  }

  const scalarOf = (key: string): Scalar | undefined => {
    const e = root.entries.get(key);
    return e ? asScalar(e) : undefined;
  };
  const bool = (key: string, dflt: boolean): boolean => {
    const s = scalarOf(key);
    if (!s) return dflt;
    if (s.value !== 'true' && s.value !== 'false') fail(s.line, `"${key}" must be true or false`);
    return s.value === 'true';
  };

  let untagged: UntaggedMode = 'omit';
  const u = scalarOf('untagged');
  if (u) {
    if (u.value !== 'omit' && u.value !== 'all' && u.value !== 'error') fail(u.line, '"untagged" must be omit, all or error');
    untagged = u.value as UntaggedMode;
  }

  const budgets: Frontmatter['budgets'] = { targets: {} };
  const budgetsEntry = root.entries.get('budgets');
  if (budgetsEntry) {
    const posInt = (s: Scalar): number => {
      if (!/^\d+$/.test(s.value) || Number(s.value) <= 0) fail(s.line, `budget must be a positive integer, got "${s.value}"`);
      return Number(s.value);
    };
    for (const b of asMap(budgetsEntry).entries.values()) {
      if (b.key !== 'default' && !targets.includes(b.key)) fail(b.line, `budgets: unknown target "${b.key}"`);
      let budget: Budget;
      if (b.value.kind === 'scalar') {
        budget = { soft: posInt(b.value), line: b.line };
      } else if (b.value.kind === 'map') {
        budget = { line: b.line };
        for (const k of b.value.entries.values()) {
          if (k.key !== 'soft' && k.key !== 'hard') fail(k.line, `budgets.${b.key}: unknown key "${k.key}" (allowed: soft, hard)`);
          budget[k.key as 'soft' | 'hard'] = posInt(asScalar(k));
        }
        if (budget.soft === undefined && budget.hard === undefined) fail(b.line, `budgets.${b.key} needs soft and/or hard`);
        if (budget.soft !== undefined && budget.hard !== undefined && budget.soft > budget.hard) {
          fail(b.line, `budgets.${b.key}: soft (${budget.soft}) exceeds hard (${budget.hard})`);
        }
      } else {
        return fail(b.line, `budgets.${b.key} must be a number or {soft, hard}`);
      }
      if (b.key === 'default') budgets.default = budget;
      else budgets.targets[b.key] = budget;
    }
  }

  const out: Frontmatter = {
    targets,
    groups,
    requires,
    untagged,
    compact: bool('compact', true),
    header: bool('header', true),
    budgets,
  };
  const cacheEntry = root.entries.get('cache');
  if (cacheEntry) {
    const cache: CacheConfig = {};
    for (const k of asMap(cacheEntry).entries.values()) {
      const s = asScalar(k);
      if (k.key === 'model') {
        if (!Object.hasOwn(CACHE_MODEL_PRESETS, s.value)) {
          fail(s.line, `cache.model: unknown model "${s.value}" (valid: ${Object.keys(CACHE_MODEL_PRESETS).join(', ')})`);
        }
        cache.model = s.value;
      } else if (k.key === 'minTokens' || k.key === 'basePrefixTokens') {
        if (!/^\d+$/.test(s.value) || !Number.isSafeInteger(Number(s.value))) {
          fail(s.line, `cache.${k.key} must be a non-negative integer, got "${s.value}"`);
        }
        cache[k.key] = Number(s.value);
      } else {
        fail(k.line, `cache: unknown key "${k.key}" (allowed: model, minTokens, basePrefixTokens)`);
      }
    }
    out.cache = cache;
  }
  return out;
}
