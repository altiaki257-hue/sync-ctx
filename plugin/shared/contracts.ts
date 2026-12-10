import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

// Inputs carry only a workspace id and a root-relative POSIX source: never a cwd, an absolute path or an outDir.
const workspaceId = z.string().min(1).max(256);
const source = z.string().min(1).max(1024);

const budget = z.object({
  soft: z.number().optional(),
  hard: z.number().optional(),
  line: z.number().optional(),
});

const diagnostic = z.object({
  code: z.string(),
  message: z.string(),
  target: z.string().optional(),
  line: z.number().optional(),
});

const frontmatter = z.object({
  targets: z.array(z.string()),
  groups: z.record(z.string(), z.array(z.string())),
  requires: z.record(z.string(), z.array(z.string())),
  untagged: z.enum(["omit", "all", "error"]),
  compact: z.boolean(),
  header: z.boolean(),
  budgets: z.object({ default: budget.optional(), targets: z.record(z.string(), budget) }),
});

const directive = z.object({
  id: z.string(),
  kind: z.enum(["preamble", "sync"]),
  openLine: z.number(),
  endLine: z.number(),
  raw: z.string(),
  pos: z.array(z.string()),
  neg: z.array(z.string()),
  depth: z.number(),
  parentId: z.string().nullable(),
  targets: z.array(z.string()),
  /** Tokens this block owns directly (nested blocks count toward their own entry); absent from pre-0.3.0 cores. */
  tokens: z.number().optional(),
});

const inspectTarget = z.object({
  target: z.string(),
  tokens: z.number(),
  sha12: z.string(),
  sharedPrefixTokens: z.number(),
  cachePrefixRatio: z.number(),
  cacheEligible: z.boolean(),
  dedupedBlocks: z.number(),
  budget: budget.optional(),
  /** Exact UTF-8 bytes of the leading preamble shared with at least one other target. */
  prefixBytes: z.number().optional(),
  content: z.string(),
});

const stats = z.object({
  targets: z.number(),
  masterTokens: z.number(),
  totalTokens: z.number(),
  tokensSaved: z.number(),
  savingsPct: z.number(),
  sharedPrefixTokens: z.number(),
  cachePrefixRatio: z.number(),
  cacheEligible: z.boolean(),
  dedupedBlocks: z.number(),
  untaggedLines: z.number(),
  /** Active `cacheEligible` threshold after options/frontmatter/model-preset precedence. */
  cacheMinTokens: z.number().optional(),
  basePrefixTokens: z.number().optional(),
});

export const inspectResultSchema = z.object({
  source,
  rawSha: z.string(),
  sourceSha: z.string(),
  frontmatter,
  directives: z.array(directive),
  dependencies: z.array(z.string()),
  targets: z.array(inspectTarget),
  stats,
  warnings: z.array(diagnostic),
});

export const listRpc = defineRpc({
  name: "sync-ctx.list",
  input: z.object({ workspaceId }),
  output: z.object({
    sources: z.array(
      z.object({
        relPath: z.string(),
        targets: z.array(z.string()),
        targetTokens: z.record(z.string(), z.number()).optional(),
        totalTokens: z.number(),
        savingsPct: z.number(),
        sharedPrefixTokens: z.number(),
        cacheEligible: z.boolean(),
        error: z.string().optional(),
      }),
    ),
    /** Present (true) when discovery hit its file or entry cap, so `sources` may be incomplete. */
    truncated: z.boolean().optional(),
  }),
});

export const inspectRpc = defineRpc({
  name: "sync-ctx.inspect",
  input: z.object({ workspaceId, source }),
  output: inspectResultSchema,
});

export const toggleBlockTagRpc = defineRpc({
  name: "sync-ctx.toggle-block-tag",
  input: z.object({
    workspaceId,
    source,
    expectSha: z.string().min(1),
    line: z.number().int().min(1),
    expectRaw: z.string(),
    tag: z.string().min(1).max(64),
    enabled: z.boolean(),
    /** Q11: also write the edit when it changes other directives' targets (through `requires`). Default false. */
    allowSideEffects: z.boolean().optional(),
  }),
  output: z.discriminatedUnion("status", [
    z.object({ status: z.literal("ok"), rawSha: z.string(), inspect: inspectResultSchema }),
    z.object({ status: z.literal("stale"), currentSha: z.string() }),
    // Nothing was written: the edit would also change the targets of the `affected` directives.
    z.object({
      status: z.literal("side-effects"),
      ok: z.literal(false),
      reason: z.literal("side-effects"),
      affected: z.array(z.object({ id: z.string(), openLine: z.number(), added: z.array(z.string()), removed: z.array(z.string()) })),
    }),
  ]),
});

export const buildRpc = defineRpc({
  name: "sync-ctx.build",
  input: z.object({ workspaceId, source }),
  output: z.object({
    outRelDir: z.string(),
    written: z.array(z.string()),
    unchanged: z.array(z.string()),
    removed: z.array(z.string()),
    stats,
    warnings: z.array(diagnostic),
  }),
});

const unitEdit = z.object({
  kind: z.enum(["replace", "insert", "delete"]),
  index: z.number(),
  totalOld: z.number(),
  anchor: z.string().optional(),
  afterAnchor: z.string().optional(),
  text: z.string().optional(),
});

const changedBlock = z.object({ key: z.string(), tokens: z.number(), text: z.string().optional(), previousText: z.string().optional(), unitEdits: z.array(unitEdit).optional() });

export const agentStatusRpc = defineRpc({
  name: "sync-ctx.agent-status",
  // `detail` adds block texts (`text`, `previousText`, removed text) to `blocks` (for copying the delta); a modified
  // block with `unitEdits` carries those instead of `text`/`previousText`. Without it only keys and token counts travel.
  input: z.object({ workspaceId, agentId: z.string().min(1).max(256), detail: z.boolean().optional() }),
  output: z.object({
    status: z.enum(["none", "unknown", "fresh", "stale", "error", "busy", "disabled"]),
    source: z.string().optional(),
    target: z.string().optional(),
    tokens: z.number().optional(),
    injectedSha: z.string().optional(),
    currentSha: z.string().optional(),
    deltaTokens: z.number().optional(),
    changedBlocks: z.number().optional(),
    blocks: z
      .object({
        added: z.array(changedBlock),
        modified: z.array(changedBlock),
        removed: z.array(z.string()),
        removedBlocks: z.array(z.object({ key: z.string(), text: z.string().optional() })).optional(),
        moved: z.array(z.object({ fromKey: z.string(), toKey: z.string() })).optional(),
        headingChanges: z.array(z.object({ kind: z.string(), before: z.string().optional(), after: z.string().optional() })).optional(),
      })
      .optional(),
    notice: z.string().optional(),
    /** Why the hook did not inject the selected slice (baseline error only). */
    code: z.string().optional(),
    warnings: z.array(z.object({ code: z.string(), message: z.string(), line: z.number().optional() })).optional(),
    /** Delta tokens already sent on top of the injected slice. */
    supersededTokens: z.number().optional(),
    /** The superseded text plus this delta outweigh a fresh slice: reopening is cheaper for the agent's context. */
    reopenRecommended: z.boolean().optional(),
  }),
});

export const syncCtxSendDelta = defineRpc({
  name: "sync-ctx.send-delta",
  // `expectedCurrentSha` is the `currentSha` the user saw in agent-status (12 chars) or the full sha: a delta the user
  // has not seen is never sent.
  input: z.object({ workspaceId, agentId: z.string().min(1).max(256), expectedCurrentSha: z.string().regex(/^[0-9a-f]{12,64}$/i) }),
  output: z.discriminatedUnion("status", [
    z.object({ status: z.literal("sent"), sentTokens: z.number(), newSha: z.string() }),
    z.object({ status: z.literal("stale"), currentSha: z.string() }),
    z.object({ status: z.literal("unchanged") }),
  ]),
});

export const watchSubscription = defineSubscription({
  name: "sync-ctx.watch",
  input: z.object({ workspaceId }),
  event: z.discriminatedUnion("type", [
    z.object({ type: z.literal("changed"), sources: z.array(z.string()), at: z.number() }),
    z.object({ type: z.literal("error"), message: z.string() }),
  ]),
});

export const SLICE_KEY = "sync-ctx.slice";
