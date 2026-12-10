import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BaselineStore } from "../server/baseline";
import { createOpenBeforeHook, type InjectSettings } from "../server/hooks";
import { SyncCtxService } from "../server/service";
import { FIXTURE, makeWorkspace } from "./helpers";

const SLICE = "docs/team.ctx.md#a";
const NOTICE = /^\[sync-ctx\] not injected \((\w+)\): .+ — tell the user$/;

type Out = { appendSystemPrompt?: string[] } | undefined;
const mk = (f: ReturnType<typeof makeWorkspace>, over: Record<string, unknown> = {}) =>
  ({ agentId: "ag", workspaceId: "ws1", provider: "x", cwd: f.root, reason: "create", purpose: "interactive", title: null, background: false, labels: {}, metadata: { "sync-ctx.slice": SLICE }, tools: [], env: {}, mcpServers: {}, ...over }) as never;
const setup = (f: ReturnType<typeof makeWorkspace>, s: Partial<InjectSettings> = {}) => {
  const baseline = new BaselineStore();
  const hook = createOpenBeforeHook({ resolver: f.resolver, baseline, settings: async () => ({ autoInject: true, maxInjectBytes: 131072, ...s }), retryDelaysMs: [1, 1] });
  return { baseline, hook };
};

/** Each failed selection appends one short notice that names the code, and never a host path. */
test("fail-visible hook: each rejected selection appends a short notice with its code and no host path", async () => {
  // The shared preamble of FIXTURE would give every target content, so "e" gets no block at all here.
  const f = makeWorkspace("---\ntargets: [a, e]\n---\n<!-- @sync: a -->\nbody\n<!-- @end -->\n");
  const other = mkdtempSync(path.join(os.tmpdir(), "sync-ctx-cwd-"));
  try {
    const cases: [string, Partial<Record<string, unknown>>, string][] = [
      ["BAD_SELECTION", { metadata: { "sync-ctx.slice": "no-hash" } }, "BAD_SELECTION"],
      ["UNKNOWN_SOURCE", { metadata: { "sync-ctx.slice": "docs/nope.ctx.md#a" } }, "UNKNOWN_SOURCE"],
      ["UNKNOWN_TARGET", { metadata: { "sync-ctx.slice": "docs/team.ctx.md#zzz" } }, "UNKNOWN_TARGET"],
      ["EMPTY_TARGET", { metadata: { "sync-ctx.slice": "docs/team.ctx.md#e" } }, "EMPTY_TARGET"],
      ["CWD_OUTSIDE_WORKSPACE", { cwd: other }, "CWD_OUTSIDE_WORKSPACE"],
      ["WORKSPACE_RESOLVE_FAILED", { workspaceId: "nope" }, "WORKSPACE_RESOLVE_FAILED"],
    ];
    for (const [label, over, code] of cases) {
      const { hook } = setup(f);
      const out = (await hook(mk(f, over))) as Out;
      const notice = out?.appendSystemPrompt?.at(-1);
      assert.ok(notice, label);
      const m = NOTICE.exec(notice);
      assert.ok(m, `${label}: ${notice}`);
      assert.equal(m[1], code, label);
      assert.ok(notice.length <= 200, label);
      assert.ok(!notice.includes(f.root) && !notice.includes(other), label);
    }
    const unreadable = createOpenBeforeHook({ resolver: f.resolver, baseline: new BaselineStore(), settings: async () => null });
    const out = (await unreadable(mk(f))) as Out;
    assert.match(out?.appendSystemPrompt?.at(-1) ?? "", /^\[sync-ctx\] not injected \(SETTINGS_UNREADABLE\)/);
  } finally {
    f.cleanup();
    rmSync(other, { recursive: true, force: true });
  }
});

test("autoInject off: nothing injected, no notice, and agent-status reports disabled", async () => {
  const f = makeWorkspace();
  const svc = new SyncCtxService();
  try {
    const hook = createOpenBeforeHook({ resolver: f.resolver, baseline: svc.baseline, settings: async () => ({ autoInject: false, maxInjectBytes: 131072 }) });
    assert.equal(await hook(mk(f)), undefined);
    assert.equal(svc.baseline.get("ag")?.status, "disabled");
    const st = await svc.agentStatus(f.resolver, { workspaceId: "ws1", agentId: "ag" });
    assert.equal(st.status, "disabled");
  } finally {
    f.cleanup();
  }
});

test("a hard budget on another target does not stop the selected slice from injecting", async () => {
  const src = FIXTURE.replace("targets: [a, b]", "targets: [a, b]\nbudgets:\n  b: { hard: 1 }");
  const f = makeWorkspace(src);
  try {
    const { hook, baseline } = setup(f);
    const out = (await hook(mk(f))) as Out;
    assert.equal(out?.appendSystemPrompt?.length, 1);
    assert.ok(out!.appendSystemPrompt![0]!.includes("alpha only"));
    assert.notEqual(baseline.get("ag")?.status, "error");
  } finally {
    f.cleanup();
  }
});

test("a prior sync-ctx slice and old notice are stripped; other system prompt entries are kept in order", async () => {
  const f = makeWorkspace();
  try {
    const { hook } = setup(f);
    const old = "<!-- sync-ctx a 000000000000 docs/team.ctx.md -->\nstale slice";
    const out = (await hook(mk(f, { appendSystemPrompt: [old, "[sync-ctx] not injected (UNKNOWN_TARGET): x — tell the user", "keep"] }))) as Out;
    assert.equal(out?.appendSystemPrompt?.length, 2);
    assert.equal(out!.appendSystemPrompt![0], "keep");
    assert.match(out!.appendSystemPrompt![1]!, /<!-- sync-ctx a [0-9a-f]{12} docs\/team\.ctx\.md -->/);
    assert.ok(!out!.appendSystemPrompt!.some((p) => p.includes("stale slice")));
  } finally {
    f.cleanup();
  }
});

test("compile warnings for the injected target are kept on the baseline and reported by agent-status", async () => {
  const src = FIXTURE.replace("targets: [a, b]", "targets: [a, b]\nbudgets:\n  a: { soft: 1 }");
  const f = makeWorkspace(src);
  const svc = new SyncCtxService();
  try {
    const hook = createOpenBeforeHook({ resolver: f.resolver, baseline: svc.baseline, settings: async () => ({ autoInject: true, maxInjectBytes: 131072 }) });
    await hook(mk(f) as never);
    const entry = svc.baseline.get("ag");
    assert.equal(entry?.status, "injected");
    assert.ok(entry?.status === "injected" && entry.warnings.some((w) => w.code === "BUDGET_SOFT"));
    const st = await svc.agentStatus(f.resolver, { workspaceId: "ws1", agentId: "ag" });
    assert.equal(st.status, "fresh");
    assert.ok(st.warnings?.some((w) => w.code === "BUDGET_SOFT"));
  } finally {
    f.cleanup();
  }
});
