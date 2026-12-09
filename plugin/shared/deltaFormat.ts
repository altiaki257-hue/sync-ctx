export interface DeltaFormatBlock {
  key: string;
  /** Absent when the caller only has keys and token counts. */
  text?: string;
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
}

const SHA_CHARS = 12;

/**
 * The one delta message: the client copies it and the server queues it to the agent, so both must call this and
 * nothing else. Pure on purpose (no node or React imports) so it is allowed in `shared/`.
 */
export function formatDeltaText(d: DeltaFormatInput): string {
  const parts = [`[sync-ctx delta: ${d.source}#${d.target} ${d.injectedSha.slice(0, SHA_CHARS)} -> ${d.currentSha.slice(0, SHA_CHARS)}]`];
  const body = (verb: string, b: DeltaFormatBlock) => {
    parts.push(`\n## ${verb}: ${b.key}`);
    if (b.text !== undefined) parts.push(b.text.replace(/\s+$/, ""));
  };
  for (const b of d.added) body("Added", b);
  for (const b of d.modified) body("Changed", b);
  for (const key of d.removed) parts.push(`\n## Removed: ${key}`);
  return `${parts.join("\n")}\n`;
}
