import assert from "node:assert/strict";
import fs, { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { SyncCtxError } from "sync-ctx/core";
import { BaselineStore } from "../server/baseline";
import { createOpenBeforeHook, type InjectSettings } from "../server/hooks";
import { safeRelFile } from "../server/paths";
import { SyncCtxService } from "../server/service";
import { WatcherHub, type WatchEvent } from "../server/watcher";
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

const STALE = "<!-- sync-ctx a 000000000000 docs/team.ctx.md -->\nstale slice";
const reopen = (f: ReturnType<typeof makeWorkspace>, over: Record<string, unknown> = {}) => mk(f, { appendSystemPrompt: ["keep", STALE], ...over });

/** Makes every read of the fixture source throw, which is the only way to reach the compile failure paths on demand. */
function failSourceReads(t: TestContext, error: () => Error): () => void {
  const real = fs.readFileSync;
  const m = t.mock.method(fs, "readFileSync", ((p: never, o: never) => {
    if (String(p).endsWith("team.ctx.md")) throw error();
    return real(p, o);
  }) as typeof fs.readFileSync);
  syncBuiltinESMExports();
  return () => {
    m.mock.restore();
    syncBuiltinESMExports();
  };
}

test("no selection and autoInject off both strip a prior slice and keep other entries", async () => {
  const f = makeWorkspace();
  try {
    const none = (await setup(f).hook(reopen(f, { metadata: {} }))) as Out;
    assert.deepEqual(none?.appendSystemPrompt, ["keep"]);
    const off = (await setup(f, { autoInject: false }).hook(reopen(f))) as Out;
    assert.deepEqual(off?.appendSystemPrompt, ["keep"]);
  } finally {
    f.cleanup();
  }
});

test("a locked source strips the prior slice and injects a BUSY notice", async (t) => {
  const f = makeWorkspace();
  const restore = failSourceReads(t, () => Object.assign(new Error("locked"), { code: "EBUSY" }));
  try {
    const { hook, baseline } = setup(f);
    const out = (await hook(reopen(f))) as Out;
    assert.deepEqual(out?.appendSystemPrompt, ["keep", "[sync-ctx] not injected (BUSY): docs/team.ctx.md locked — tell the user"]);
    assert.equal(baseline.get("ag")?.status, "busy");
  } finally {
    restore();
    f.cleanup();
  }
});

test("an unexpected failure still strips the prior slice", async () => {
  const f = makeWorkspace();
  try {
    const { hook, baseline } = setup(f);
    baseline.record = () => {
      throw new Error("boom");
    };
    const out = (await hook(reopen(f))) as Out;
    assert.deepEqual(out?.appendSystemPrompt, ["keep"]);
  } finally {
    f.cleanup();
  }
});

test("a header: false source still gets the sync-ctx marker, so its slice is stripped when the selection is cleared", async () => {
  const f = makeWorkspace(FIXTURE.replace("targets: [a, b]", "targets: [a, b]\nheader: false"));
  try {
    const { hook } = setup(f);
    const first = (await hook(mk(f, { appendSystemPrompt: ["keep"] }))) as Out;
    assert.match(first!.appendSystemPrompt![1]!, /<!-- sync-ctx a [0-9a-f]{12} docs\/team\.ctx\.md -->/);
    const cleared = (await hook(mk(f, { metadata: {}, appendSystemPrompt: first!.appendSystemPrompt }))) as Out;
    assert.deepEqual(cleared?.appendSystemPrompt, ["keep"]);
  } finally {
    f.cleanup();
  }
});

test("an open without a workspaceId strips a prior slice; a history open is left alone", async () => {
  const f = makeWorkspace();
  try {
    const { hook } = setup(f);
    const out = (await hook(reopen(f, { workspaceId: undefined }))) as Out;
    assert.deepEqual(out?.appendSystemPrompt, ["keep"]);
    assert.equal(await hook(reopen(f, { workspaceId: undefined, purpose: "history" })), undefined);
  } finally {
    f.cleanup();
  }
});

test("list, inspect, build and watch errors carry no absolute host path", async (t) => {
  const f = makeWorkspace("---\ntargets: [a]\n---\n<!-- @sync: a -->\n@include inc.md\n<!-- @end -->\n");
  const inc = path.join(f.root, "docs", "inc.md");
  writeFileSync(inc, "text\n");
  const hub = new WatcherHub({
    intervalMs: 10,
    discover: () => {
      throw Object.assign(new Error(`EACCES: permission denied, scandir '${f.root}'`), { code: "EACCES" });
    },
  });
  const svc = new SyncCtxService({ hub });
  const ids = { workspaceId: "ws1", source: "docs/team.ctx.md" };
  const clean = (text: string): void => assert.ok(!text.includes(f.root) && !/[A-Za-z]:[\\/]|\/etc\//.test(text), text);
  const check = async (expected: RegExp): Promise<void> => {
    const listed = (await svc.list(f.resolver, { workspaceId: "ws1" })).sources[0]!.error!;
    assert.match(listed, expected);
    clean(listed);
    for (const call of [() => svc.inspect(f.resolver, ids), () => svc.build(f.resolver, ids)]) {
      await assert.rejects(call(), (err: Error) => {
        assert.match(err.message, expected);
        clean(err.message);
        return true;
      });
    }
  };
  const failInclude = (error: Error): (() => void) => {
    const real = fs.readFileSync;
    const m = t.mock.method(fs, "readFileSync", ((p: never, o: never) => {
      if (String(p).endsWith("inc.md")) throw error;
      return real(p, o);
    }) as typeof fs.readFileSync);
    syncBuiltinESMExports();
    return () => {
      m.mock.restore();
      syncBuiltinESMExports();
    };
  };
  let restore = (): void => {};
  try {
    restore = failInclude(Object.assign(new Error(`EIO: i/o error, read '${inc}'`), { code: "EIO" }));
    await check(/could not read docs\/team\.ctx\.md \(EIO\)/);
    restore();
    restore = failInclude(new SyncCtxError("TOO_LARGE", `bad ${inc}`, inc, 3));
    await check(/docs\/team\.ctx\.md:3: bad <absolute path>/);
    restore();
    writeFileSync(f.src, "---\ntargets: [a]\n---\n<!-- @sync: a -->\n@include /etc/passwd\n<!-- @end -->\n");
    await check(/docs\/team\.ctx\.md:5: absolute include paths are not allowed: <absolute path>/);

    const events: WatchEvent[] = [];
    await svc.watch(f.resolver, "ws1", (e) => events.push(e));
    const end = Date.now() + 3000;
    while (events.length === 0 && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
    const event = events[0];
    assert.ok(event?.type === "error");
    assert.match(event.message, /the workspace is locked or not accessible/);
    clean(event.message);
  } finally {
    restore();
    svc.dispose();
    f.cleanup();
  }
});

test("an absolute file on a compile error never reaches the notice, agent-status or send-delta", async (t) => {
  assert.equal(safeRelFile(path.resolve("x.ctx.md"), "fallback"), "fallback");
  assert.equal(safeRelFile(undefined, "fallback"), "fallback");
  assert.equal(safeRelFile("docs/inc.md", "fallback"), "docs/inc.md");

  const f = makeWorkspace();
  const svc = new SyncCtxService();
  let restore = (): void => {};
  try {
    const hook = createOpenBeforeHook({ resolver: f.resolver, baseline: svc.baseline, settings: async () => ({ autoInject: true, maxInjectBytes: 131072 }) });
    await hook(mk(f));
    writeFileSync(f.src, FIXTURE.replace("alpha only", "alpha changed"));
    restore = failSourceReads(t, () => new SyncCtxError("TOO_LARGE", `bad ${f.src}`, f.src, 3));

    const ids = { workspaceId: "ws1", agentId: "ag" };
    const st = await svc.agentStatus(f.resolver, ids);
    assert.equal(st.notice, "[sync-ctx] error (TOO_LARGE): docs/team.ctx.md:3");
    const env = { sender: async () => {}, settings: async () => null };
    await assert.rejects(svc.sendDelta(f.resolver, { ...ids, expectedCurrentSha: "000000000000" }, env), { message: "[COMPILE_ERROR] docs/team.ctx.md:3" });
    const out = (await hook(mk(f))) as Out;
    assert.equal(out?.appendSystemPrompt?.at(-1), "[sync-ctx] error (TOO_LARGE): docs/team.ctx.md:3");
  } finally {
    restore();
    f.cleanup();
  }
});
