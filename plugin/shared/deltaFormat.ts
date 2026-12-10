/** Mirrors the core's `UnitEdit` (this file may not import it); `index` is 0-based into the OLD block's units. */
export interface DeltaUnitEdit {
  kind: "replace" | "insert" | "delete";
  index: number;
  totalOld: number;
  anchor?: string;
  afterAnchor?: string;
  text?: string;
}

export interface DeltaFormatBlock {
  key: string;
  /** When non-empty, only these units are written and `text`/`previousText` are ignored. */
  unitEdits?: readonly DeltaUnitEdit[];
  /** Absent when the caller only has keys and token counts. */
  text?: string;
  /** Text the agent was given before this change; only on `modified` blocks, and only when the baseline kept it. */
  previousText?: string;
}

export interface DeltaFormatInput {
  source: string;
  target: string;
  /** Full or 12-char sha; the header always shows 12. */
  injectedSha: string;
  currentSha: string;
  added: readonly DeltaFormatBlock[];
  modified: readonly DeltaFormatBlock[];
  removed: readonly string[];
  /** Same keys as `removed`, with the withdrawn text when the baseline kept it. */
  removedBlocks?: readonly { key: string; text?: string }[];
  moved?: readonly { fromKey: string; toKey: string }[];
  headingChanges?: readonly { kind: string; before?: string; after?: string }[];
}

const SHA_CHARS = 12;

export const SUPERSEDE_LINE = "These updates supersede the matching sections in the injected sync-ctx slice.";

/**
 * Q29: block text is arbitrary Markdown, so a `## Removed:` line inside it would read as framing. A backtick fence
 * longer than every backtick run in the text cannot be closed from inside it (CommonMark: the closing fence must be
 * at least as long as the opening one).
 */
function fenced(text: string): string {
  const body = text.replace(/\n+$/, "");
  const longest = Math.max(0, ...(body.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}\n${body}\n${fence}`;
}

const oneLine = (s: string | undefined): string => (s === undefined ? "(none)" : s.replace(/[\r\n]+/g, " "));

function unitParts(key: string, u: DeltaUnitEdit): string[] {
  const was = `unit ${u.index + 1}/${u.totalOld} (was starting «${oneLine(u.anchor)}»)`;
  if (u.kind === "delete") return [`\n## Removed: ${key} ${was}`];
  const head = u.kind === "replace" ? `\n## Changed: ${key} ${was}` : `\n## Added: ${key} unit (${u.afterAnchor ? `after «${oneLine(u.afterAnchor)}»` : "at start"})`;
  return u.text === undefined ? [head] : [head, fenced(u.text)];
}

/**
 * The one delta message: the client copies it and the server queues it to the agent, so both must call this and
 * nothing else. Pure on purpose (no node or React imports) so it is allowed in `shared/`.
 */
export function formatDeltaText(d: DeltaFormatInput): string {
  const parts = [`[sync-ctx delta: ${d.source}#${d.target} ${d.injectedSha.slice(0, SHA_CHARS)} -> ${d.currentSha.slice(0, SHA_CHARS)}]`, SUPERSEDE_LINE];
  for (const h of d.headingChanges ?? []) parts.push(`\n## Heading changed (${oneLine(h.kind)}): ${oneLine(h.before)} -> ${oneLine(h.after)}`);
  for (const m of d.moved ?? []) parts.push(`\n## Moved: ${m.fromKey} -> ${m.toKey}`);
  for (const b of d.added) {
    parts.push(`\n## Added: ${b.key}`);
    if (b.text !== undefined) parts.push(fenced(b.text));
  }
  for (const b of d.modified) {
    if (b.unitEdits && b.unitEdits.length > 0) {
      for (const u of b.unitEdits) parts.push(...unitParts(b.key, u));
      continue;
    }
    parts.push(`\n## Changed: ${b.key}`);
    if (b.previousText !== undefined) parts.push("Previous:", fenced(b.previousText), ...(b.text !== undefined ? ["Updated:", fenced(b.text)] : []));
    else if (b.text !== undefined) parts.push(fenced(b.text));
  }
  const withdrawn = new Map((d.removedBlocks ?? []).map((r) => [r.key, r.text] as const));
  for (const key of d.removed) {
    parts.push(`\n## Removed: ${key}`);
    const text = withdrawn.get(key);
    if (text !== undefined) parts.push(fenced(text));
  }
  return `${parts.join("\n")}\n`;
}
