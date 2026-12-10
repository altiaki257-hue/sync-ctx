import type { RpcOutput } from "@getpaseo/plugin";
import type { agentStatusRpc, buildRpc, inspectRpc, listRpc } from "../shared/contracts";
import { SLICE_KEY } from "../shared/contracts";
import { formatDeltaText } from "../shared/deltaFormat";
import { MAX_INJECT_BYTES, MIN_INJECT_BYTES } from "../shared/settings";

type ListRpc = typeof listRpc;
type InspectRpc = typeof inspectRpc;
type AgentStatusRpc = typeof agentStatusRpc;
type BuildRpc = typeof buildRpc;

export type SourceList = RpcOutput<ListRpc>;
export type InspectResult = RpcOutput<InspectRpc>;
export type Directive = InspectResult["directives"][number];
export type InspectTarget = InspectResult["targets"][number];
export type AgentStatus = RpcOutput<AgentStatusRpc>;
export type BuildResult = RpcOutput<BuildRpc>;

/** Fallback when the core does not report `stats.cacheMinTokens` (pre-0.3.0); mirrors the core's default. */
export const CACHE_MIN_TOKENS = 1024;

/** Per-block token count above which a block is flagged as a hotspot. */
export const BLOCK_HOTSPOT_TOKENS = 800;

export const queryKeys = {
  agentStatusOf: (workspaceId: string, agentId: string) => ["sync-ctx", workspaceId, "agent-status", agentId] as const,
  all: (workspaceId: string) => ["sync-ctx", workspaceId] as const,
  list: (workspaceId: string) => ["sync-ctx", workspaceId, "list"] as const,
  inspect: (workspaceId: string, source: string) => ["sync-ctx", workspaceId, "inspect", source] as const,
  agentStatus: (workspaceId: string, agentId: string, detail: boolean) => ["sync-ctx", workspaceId, "agent-status", agentId, detail] as const,
};

export function formatTokens(n: number): string {
  if (!Number.isFinite(n)) return "0";
  const abs = Math.abs(n);
  if (abs < 1000) return String(Math.round(n));
  if (abs < 10_000) return `${(n / 1000).toFixed(1).replace(/\.0$/, "")}k`;
  return `${Math.round(n / 1000)}k`;
}

export function formatPct(n: number): string {
  if (!Number.isFinite(n)) return "0%";
  return `${Math.round(n)}%`;
}

/** A saving as the change in tokens: "−48%" when slicing saves, "+12%" when the slices cost more than the source. */
export function formatTokenChange(savingsPct: number): string {
  const r = Number.isFinite(savingsPct) ? Math.round(savingsPct) : 0;
  if (r === 0) return "0%";
  return r > 0 ? `−${r}%` : `+${-r}%`;
}

export function lineRange(d: Pick<Directive, "openLine" | "endLine">): string {
  return d.endLine > d.openLine ? `L${d.openLine}–L${d.endLine}` : `L${d.openLine}`;
}

export function kindBadge(kind: Directive["kind"]): string {
  return `@${kind}`;
}

/**
 * Chip state for one declared target on one block, read only from the server's verdict:
 * `targets` decides membership, `pos`/`neg` only say whether this line names the tag itself.
 */
export type ChipState = { member: boolean; explicit: boolean; excluded: boolean };

export function chipState(d: Pick<Directive, "targets" | "pos" | "neg">, tag: string): ChipState {
  return { member: d.targets.includes(tag), explicit: d.pos.includes(tag), excluded: d.neg.includes(tag) };
}

/** The `enabled` flag a chip press sends: flip the server-computed membership. */
export function toggleIntent(d: Pick<Directive, "targets">, tag: string): boolean {
  return !d.targets.includes(tag);
}

export interface SliceRef {
  source: string;
  target: string;
  value: string;
}

export function sliceValue(source: string, target: string): string {
  return `${source}#${target}`;
}

/** Splits a `sync-ctx.slice` metadata value the same way the open hook does (last `#`). */
export function parseSliceValue(raw: unknown): SliceRef | null {
  if (typeof raw !== "string") return null;
  const at = raw.lastIndexOf("#");
  if (at <= 0 || at === raw.length - 1) return null;
  return { source: raw.slice(0, at), target: raw.slice(at + 1), value: raw };
}

/** Same precedence as the open hook: a present `metadata` key wins even when invalid; `labels` is only the fallback. */
export function selectSlice(metadata: Readonly<Record<string, unknown>>, labels?: Readonly<Record<string, string>>): unknown {
  if (Object.hasOwn(metadata, SLICE_KEY)) return metadata[SLICE_KEY];
  return labels && Object.hasOwn(labels, SLICE_KEY) ? labels[SLICE_KEY] : null;
}

export interface SliceOption {
  value: string;
  label: string;
  description?: string;
}

export const NO_SLICE = "";

export function sliceOptions(list: SourceList | undefined, current: string | null): SliceOption[] {
  const options: SliceOption[] = [{ value: NO_SLICE, label: "None", description: "Inject nothing" }];
  for (const src of list?.sources ?? []) {
    if (src.error) continue;
    for (const target of src.targets) {
      const tokens = src.targetTokens?.[target];
      options.push({
        value: sliceValue(src.relPath, target),
        label: sliceValue(src.relPath, target),
        ...(tokens !== undefined ? { description: `${formatTokens(tokens)} tok` } : {}),
      });
    }
  }
  if (current && !options.some((o) => o.value === current)) {
    options.push({ value: current, label: current, description: "Not found in this workspace" });
  }
  return options;
}

export function hasSources(list: SourceList | undefined): boolean {
  return (list?.sources.length ?? 0) > 0;
}

const injectedValue = (s: AgentStatus): string | null => (s.source && s.target ? sliceValue(s.source, s.target) : null);

/**
 * The pill's label, or null when there is nothing to show. `selected` is the agent's `sync-ctx.slice`
 * selection (see `selectSlice`); a selection that differs from what the server injected only takes effect when the agent next opens.
 */
export function pillLabel(status: AgentStatus | undefined, selected: unknown): string | null {
  const sel = parseSliceValue(selected);
  const hasSelection = selected !== undefined && selected !== null && selected !== "";
  if (!status) return sel ? `${sel.target} · …` : null;
  if (!hasSelection && (status.status === "none" || status.status === "unknown")) return null;

  const injected = injectedValue(status);
  const target = status.target ?? sel?.target ?? "slice";
  if (status.status === "disabled") return hasSelection ? `${sel?.target ?? target} · auto-inject off` : null;
  if (!hasSelection && injected) return `${target} · removed next open`;
  if (hasSelection && !sel) return "slice · invalid selection";
  if (sel && status.status !== "error" && sel.value !== injected) return `${sel.target} · applies next open`;
  switch (status.status) {
    case "fresh":
      return `${target} · ${formatTokens(status.tokens ?? 0)} tok`;
    case "stale":
      return status.deltaTokens !== undefined ? `${target} · stale (+${formatTokens(status.deltaTokens)} tok)` : `${target} · stale`;
    case "error":
      return `${target} · ${status.injectedSha ? "slice error" : "not injected"}`;
    case "busy":
      return `${target} · busy`;
    default:
      return `${target} · unknown`;
  }
}

/** Plain-text delta for the clipboard, identical to what Send delta queues; texts are present only with `detail`. */
export function deltaText(status: AgentStatus): string {
  if (status.status !== "stale" || !status.blocks || !status.source || !status.target || !status.injectedSha || !status.currentSha) return "";
  return formatDeltaText({ source: status.source, target: status.target, injectedSha: status.injectedSha, currentSha: status.currentSha, ...status.blocks });
}

export type BudgetState = { label: string; tone: "ok" | "warn" | "over" } | null;

export function budgetState(t: Pick<InspectTarget, "tokens" | "budget">): BudgetState {
  const b = t.budget;
  if (!b) return null;
  if (b.hard !== undefined && t.tokens > b.hard) return { label: `over hard ${formatTokens(b.hard)}`, tone: "over" };
  if (b.soft !== undefined && t.tokens > b.soft) return { label: `over soft ${formatTokens(b.soft)}`, tone: "warn" };
  const limit = b.soft ?? b.hard;
  return limit !== undefined ? { label: `within ${formatTokens(limit)}`, tone: "ok" } : null;
}

/** `minTokens` is the compile's `stats.cacheMinTokens`, which depends on the frontmatter `cache` model or override. */
export function cacheLabel(t: Pick<InspectTarget, "sharedPrefixTokens" | "cacheEligible">, minTokens?: number): string {
  const shared = `${formatTokens(t.sharedPrefixTokens)} shared`;
  return t.cacheEligible ? `${shared} · eligible` : `${shared} · below ${minTokens ?? CACHE_MIN_TOKENS} min`;
}

export function blockTokenBadge(tokens: number): { label: string; tone: "muted" | "warn" } {
  return { label: `${formatTokens(tokens)} tok`, tone: tokens > BLOCK_HOTSPOT_TOKENS ? "warn" : "muted" };
}

export const WARNINGS_SHOWN = 4;

/** One line per compile warning, capped at `WARNINGS_SHOWN` plus a "+N more" tail. */
export function warningLines(warnings: readonly InspectResult["warnings"][number][]): string[] {
  const lines = warnings.slice(0, WARNINGS_SHOWN).map((w) => `${w.code}${w.target ? ` (${w.target})` : ""}${w.line ? ` L${w.line}` : ""}: ${w.message}`);
  if (warnings.length > WARNINGS_SHOWN) lines.push(`+${warnings.length - WARNINGS_SHOWN} more`);
  return lines;
}

export function buildSummary(r: Pick<BuildResult, "outRelDir" | "written" | "unchanged" | "removed">): string {
  return `${r.outRelDir}: ${r.written.length} written · ${r.unchanged.length} same · ${r.removed.length} removed`;
}

export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return typeof err === "string" ? err : "Request failed";
}

export function parseInjectBytes(text: string): { value: number } | { error: string } {
  const t = text.trim();
  if (!/^\d+$/.test(t)) return { error: "Enter a whole number of bytes" };
  const value = Number(t);
  if (value < MIN_INJECT_BYTES || value > MAX_INJECT_BYTES) return { error: `Between ${MIN_INJECT_BYTES} and ${MAX_INJECT_BYTES} bytes` };
  return { value };
}
