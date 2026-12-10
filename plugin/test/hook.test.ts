import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BaselineStore } from "../server/baseline";
import { createOpenBeforeHook, type InjectSettings } from "../server/hooks";
import { FIXTURE, makeWorkspace, tree } from "./helpers";

const SLICE = "docs/team.ctx.md#a";
const mk = (f: ReturnType<typeof makeWorkspace>, over: Record<string, unknown> = {}) =>
  ({ agentId: "ag", workspaceId: "ws1", provider: "x", cwd: f.root, reason: "create", purpose: "interactive", title: null, background: false, labels: {}, metadata: { "sync-ctx.slice": SLICE }, tools: [], env: {}, mcpServers: {}, ...over }) as never;
const setup = (f: ReturnType<typeof makeWorkspace>, s: Partial<InjectSettings> = {}) => {
  const baseline = new BaselineStore();
  const hook = createOpenBeforeHook({ resolver: f.resolver, baseline, settings: async () => ({ autoInject: true, maxInjectBytes: 131072, ...s }), retryDelaysMs: [1, 1] });
  return { baseline, hook };
};
type Out = { appendSystemPrompt?: string[] } | undefined;
/** The notice a fail-visible hook appends last; "" when the hook returned nothing, so a match on it fails. */
const noticeOf = (out: unknown): string => (out as Out)?.appendSystemPrompt?.at(-1) ?? "";

test("A5 fail-open: syntax error resolves fast, only a <=200 char notice, baseline error with code+line", async () => {
  const f = makeWorkspace(FIXTURE.replace("<!-- @end -->\n\n<!-- @sync: a -->", "\n\n<!-- @sync: a -->"));
  try {
    const { hook, baseline } = setup(f);
    const t0 = Date.now();
    const out = (await hook(mk(f, { appendSystemPrompt: ["keep"] }))) as Out;
    assert.ok(Date.now() - t0 < 1000);
    assert.equal(out?.appendSystemPrompt?.length, 2);
    const notice = out!.appendSystemPrompt![1]!;
    assert.match(notice, /^\[sync-ctx\] error \(\w+\): .+:\d+$/);
    assert.ok(notice.length <= 200);
    const e = baseline.get("ag");
    assert.equal(e?.status, "error");
    assert.ok(e?.status === "error" && e.code.length > 0 && typeof e.line === "number");
    // A stale _ctx file must never stand in for the failed compile.
    assert.ok(!out!.appendSystemPrompt!.some((p) => p.includes("alpha only")));
  } finally {
    f.cleanup();
  }
});

test("A6 guards, precedence, order, background, oversize", async () => {
  const f = makeWorkspace();
  const other = mkdtempSync(path.join(os.tmpdir(), "sync-ctx-cwd-"));
  try {
    const { hook, baseline } = setup(f);
    const before = tree(f.root);
    assert.equal(await hook(mk(f, { purpose: "history" })), undefined);
    assert.equal(await hook(mk(f, { capabilities: { appendSystemPrompt: false } })), undefined);
    assert.equal(await hook(mk(f, { metadata: {}, labels: {} })), undefined);
    assert.equal(baseline.get("ag")?.status, "none");
    assert.match(noticeOf(await hook(mk(f, { metadata: { "sync-ctx.slice": "docs/team.ctx.md#zzz" } }))), /^\[sync-ctx\] not injected \(UNKNOWN_TARGET\)/);
    assert.equal(baseline.get("ag")?.status, "error");
    assert.match(noticeOf(await hook(mk(f, { cwd: other }))), /^\[sync-ctx\] not injected \(CWD_OUTSIDE_WORKSPACE\)/);
    assert.match(noticeOf(await hook(mk(f, { workspaceId: "old" }))), /^\[sync-ctx\] not injected \(WORKSPACE_RESOLVE_FAILED\)/);
    assert.match(noticeOf(await hook(mk(f, { workspaceId: "nope" }))), /^\[sync-ctx\] not injected \(WORKSPACE_RESOLVE_FAILED\)/);

    const meta = (await hook(mk(f, { metadata: { "sync-ctx.slice": SLICE }, labels: { "sync-ctx.slice": "docs/team.ctx.md#b" } }))) as Out;
    assert.ok(meta?.appendSystemPrompt?.[0]?.includes("alpha only"));
    const lab = (await hook(mk(f, { metadata: {}, labels: { "sync-ctx.slice": "docs/team.ctx.md#b" } }))) as Out;
    assert.ok(!lab?.appendSystemPrompt?.[0]?.includes("alpha only") && lab?.appendSystemPrompt?.[0]?.includes("both text"));
    const bg = (await hook(mk(f, { background: true, appendSystemPrompt: ["first", "second"] }))) as Out;
    assert.deepEqual(bg?.appendSystemPrompt?.slice(0, 2), ["first", "second"]);
    assert.equal(bg?.appendSystemPrompt?.length, 3);

    const small = setup(f, { maxInjectBytes: 10 });
    const over = (await small.hook(mk(f, { appendSystemPrompt: ["keep"] }))) as Out;
    assert.equal(over?.appendSystemPrompt?.length, 2);
    assert.match(over!.appendSystemPrompt![1]!, /^\[sync-ctx\] oversize/);
    assert.ok(over!.appendSystemPrompt![1]!.length <= 200);
    assert.equal(await setup(f, { autoInject: false }).hook(mk(f)), undefined);
    assert.deepEqual(tree(f.root), before);
  } finally {
    f.cleanup();
    rmSync(other, { recursive: true, force: true });
  }
});

test("A7 determinism: byte-identical injection, identical existing entry not duplicated", async () => {
  const f = makeWorkspace();
  try {
    const { hook } = setup(f);
    const one = (await hook(mk(f))) as Out;
    const two = (await hook(mk(f))) as Out;
    assert.deepEqual(one, two);
    assert.equal(one!.appendSystemPrompt!.length, 1);
    const again = await hook(mk(f, { appendSystemPrompt: one!.appendSystemPrompt }));
    assert.equal(again, undefined);
  } finally {
    f.cleanup();
  }
});

test("hook never throws, even when settings or resolver blow up", async () => {
  const f = makeWorkspace();
  try {
    const boom = createOpenBeforeHook({ resolver: { resolve: async () => { throw new Error("x"); } }, baseline: new BaselineStore(), settings: async () => ({ autoInject: true, maxInjectBytes: 1e5 }) });
    assert.match(noticeOf(await boom(mk(f))), /^\[sync-ctx\] not injected \(WORKSPACE_RESOLVE_FAILED\)/);
    const bad = createOpenBeforeHook({ resolver: f.resolver, baseline: new BaselineStore(), settings: async () => { throw new Error("x"); } });
    assert.match(noticeOf(await bad(mk(f))), /^\[sync-ctx\] not injected \(SETTINGS_UNREADABLE\)/);
    writeFileSync(f.src, FIXTURE);
    assert.deepEqual(readdirSync(f.root).sort(), ["docs"]);
  } finally {
    f.cleanup();
  }
});
