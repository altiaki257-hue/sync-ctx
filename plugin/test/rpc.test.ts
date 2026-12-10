import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { agentStatusRpc, buildRpc, inspectRpc, listRpc, toggleBlockTagRpc } from "../shared/contracts";
import { PluginRpcError } from "../server/errors";
import { SyncCtxService } from "../server/service";
import { sha256Hex } from "../server/sources";
import { bytes, makeWorkspace, tree, FIXTURE } from "./helpers";

const rejects = (p: Promise<unknown>, code: string) =>
  assert.rejects(p, (e: unknown) => e instanceof PluginRpcError && e.code === code, code);

async function toggleArgs(svc: SyncCtxService, f: ReturnType<typeof makeWorkspace>, tag: string, enabled: boolean, source = "docs/team.ctx.md") {
  const ins = await svc.inspect(f.resolver, { workspaceId: "ws1", source });
  const d = ins.directives.find((x) => x.kind === "sync")!;
  return { workspaceId: "ws1", source, expectSha: ins.rawSha, line: d.openLine, expectRaw: d.raw, tag, enabled };
}

test("A1 confinement: bad sources, workspaces and junction escapes are typed errors and change nothing", async () => {
  const f = makeWorkspace();
  const outside = mkdtempSync(path.join(os.tmpdir(), "sync-ctx-outside-"));
  writeFileSync(path.join(outside, "evil.ctx.md"), FIXTURE);
  try {
    symlinkSync(outside, path.join(f.root, "link"), "junction");
    const svc = new SyncCtxService();
    const before = tree(f.root);
    const beforeOutside = tree(outside);
    for (const source of ["../x.ctx.md", "/etc/x.ctx.md", "C:rel.ctx.md", "C:\\x.ctx.md", "docs/team.ctx.md:s", "docs\\team.ctx.md", "docs/team.ctx.md.", "docs/../docs/team.ctx.md"]) {
      await rejects(svc.inspect(f.resolver, { workspaceId: "ws1", source }), "BAD_SOURCE");
    }
    await rejects(svc.inspect(f.resolver, { workspaceId: "ws1", source: "link/evil.ctx.md" }), "UNKNOWN_SOURCE");
    await rejects(svc.inspect(f.resolver, { workspaceId: "ws1", source: "docs/other.ctx.md" }), "UNKNOWN_SOURCE");
    await rejects(svc.inspect(f.resolver, { workspaceId: "nope", source: "docs/team.ctx.md" }), "WORKSPACE_UNKNOWN");
    await rejects(svc.inspect(f.resolver, { workspaceId: "old", source: "docs/team.ctx.md" }), "WORKSPACE_ARCHIVED");
    assert.deepEqual((await svc.list(f.resolver, { workspaceId: "ws1" })).sources.map((s) => s.relPath), ["docs/team.ctx.md"]);

    // `_ctx` junction escaping the workspace: build must refuse and the outside directory stays untouched.
    symlinkSync(outside, path.join(f.root, "docs", "_ctx"), "junction");
    await rejects(svc.build(f.resolver, { workspaceId: "ws1", source: "docs/team.ctx.md" }), "CONFINEMENT");
    assert.deepEqual(tree(outside), beforeOutside);
    assert.deepEqual({ ...tree(f.root) }, before);
  } finally {
    rmSync(path.join(f.root, "link"), { force: true });
    rmSync(path.join(f.root, "docs", "_ctx"), { force: true });
    f.cleanup();
    rmSync(outside, { recursive: true, force: true });
  }
});

test("build writes only <dir>/_ctx and contracts validate outputs", async () => {
  const f = makeWorkspace();
  try {
    const svc = new SyncCtxService();
    const r = buildRpc.output.parse(await svc.build(f.resolver, { workspaceId: "ws1", source: "docs/team.ctx.md" }));
    assert.equal(r.outRelDir, "docs/_ctx");
    assert.deepEqual(r.written.sort(), ["a", "b"]);
    assert.deepEqual(readdirSync(path.join(f.root, "docs", "_ctx")).sort(), ["a.md", "b.md", "manifest.json"]);
    assert.deepEqual((await svc.build(f.resolver, { workspaceId: "ws1", source: "docs/team.ctx.md" })).unchanged.sort(), ["a", "b"]);
    inspectRpc.output.parse(await svc.inspect(f.resolver, { workspaceId: "ws1", source: "docs/team.ctx.md" }));
    listRpc.output.parse(await svc.list(f.resolver, { workspaceId: "ws1" }));
  } finally {
    f.cleanup();
  }
});

test("A2 stale guard: concurrent writer's bytes survive, before and after compile", async () => {
  const f = makeWorkspace();
  try {
    const svc = new SyncCtxService();
    const args = await toggleArgs(svc, f, "b", true);
    const other = Buffer.from(FIXTURE + "\nconcurrent edit\n");
    writeFileSync(f.src, other);
    const r = await svc.toggleBlockTag(f.resolver, args);
    assert.equal(r.status, "stale");
    assert.deepEqual(bytes(f.src), other);

    writeFileSync(f.src, FIXTURE);
    const raced = new SyncCtxService({ toggleSeams: { afterCompile: () => writeFileSync(f.src, other) } });
    const r2 = await raced.toggleBlockTag(f.resolver, await toggleArgs(raced, f, "b", true));
    assert.equal(r2.status, "stale");
    assert.deepEqual(bytes(f.src), other);
    assert.deepEqual(readdirSync(path.dirname(f.src)).filter((n) => n.endsWith(".tmp")), []);
  } finally {
    f.cleanup();
  }
});

test("A3 compile-before-swap: hard budget / bad tag / bad directive reject with identical bytes and no temp files", async () => {
  // Calibrated counts: target b is 33 tokens before the edit and 39 after it, so 36 lets the setup compile and the edit fail.
  const src = FIXTURE.replace("targets: [a, b]", "targets: [a, b]\nbudgets:\n  b: { hard: 36 }");
  const f = makeWorkspace(src);
  try {
    const svc = new SyncCtxService();
    const before = tree(f.root);
    const args = await toggleArgs(svc, f, "b", true);
    await rejects(svc.toggleBlockTag(f.resolver, { ...args, line: 10, expectRaw: "<!-- @sync: a -->", tag: "b", enabled: true }), "COMPILE_REJECTED");
    await rejects(svc.toggleBlockTag(f.resolver, { ...args, tag: "zzz" }), "BAD_TAG");
    await rejects(svc.toggleBlockTag(f.resolver, { ...args, tag: "a b" }), "BAD_TAG");
    await rejects(svc.toggleBlockTag(f.resolver, { ...args, expectRaw: "<!-- @sync: nope -->" }), "DIRECTIVE_MISMATCH");
    await rejects(svc.toggleBlockTag(f.resolver, { ...args, line: 1 }), "DIRECTIVE_MISMATCH");
    assert.deepEqual(tree(f.root), before);
  } finally {
    f.cleanup();
  }
});

test("A4 minimal diff on CRLF+BOM: one line changes, double toggle restores the original bytes", async () => {
  const f = makeWorkspace(FIXTURE, "\r\n", true);
  try {
    const svc = new SyncCtxService();
    const original = bytes(f.src);
    const on = await svc.toggleBlockTag(f.resolver, await toggleArgs(svc, f, "b", true));
    assert.equal(on.status, "ok");
    const a = original.toString("utf8").split("\r\n");
    const b = bytes(f.src).toString("utf8").split("\r\n");
    assert.equal(a.length, b.length);
    assert.equal(a.filter((l, i) => l !== b[i]).length, 1);
    assert.ok(bytes(f.src).subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])));
    const off = await svc.toggleBlockTag(f.resolver, await toggleArgs(svc, f, "b", false));
    assert.equal(off.status, "ok");
    assert.deepEqual(bytes(f.src), original);
    toggleBlockTagRpc.output.parse(on);
    // Removing the only target would widen the block to everyone else: refused.
    await rejects(svc.toggleBlockTag(f.resolver, { ...(await toggleArgs(svc, f, "a", false)) }), "NO_VALID_EDIT");
    assert.deepEqual(bytes(f.src), original);
  } finally {
    f.cleanup();
  }
});

test("A9 baseline: unknown -> fresh -> stale with block deltas -> new store unknown", async () => {
  const { createOpenBeforeHook } = await import("../server/hooks");
  const f = makeWorkspace();
  try {
    const svc = new SyncCtxService();
    const hook = createOpenBeforeHook({ resolver: f.resolver, baseline: svc.baseline, settings: async () => ({ autoInject: true, maxInjectBytes: 131072 }) });
    const q = { workspaceId: "ws1", agentId: "ag1" };
    assert.deepEqual(await svc.agentStatus(f.resolver, q), { status: "unknown" });
    const req = { agentId: "ag1", workspaceId: "ws1", provider: "x", cwd: f.root, reason: "create", purpose: "interactive", title: null, background: false, labels: {}, metadata: { "sync-ctx.slice": "docs/team.ctx.md#a" }, tools: [], env: {}, mcpServers: {} } as never;
    await hook(req);
    const fresh = agentStatusRpc.output.parse(await svc.agentStatus(f.resolver, q));
    assert.equal(fresh.status, "fresh");
    assert.equal(fresh.injectedSha, fresh.currentSha);
    writeFileSync(f.src, FIXTURE.replace("alpha only", "alpha changed"));
    const stale = await svc.agentStatus(f.resolver, q);
    assert.equal(stale.status, "stale");
    assert.equal(stale.changedBlocks, 1);
    assert.ok((stale.deltaTokens ?? 0) > 0);
    assert.deepEqual(stale.blocks?.modified.map((b) => [b.key, b.text]), [["body:Alpha#0", undefined]]);
    const detailed = agentStatusRpc.output.parse(await svc.agentStatus(f.resolver, { ...q, detail: true }));
    assert.match(detailed.blocks?.modified[0]?.text ?? "", /alpha changed/);
    assert.deepEqual(await new SyncCtxService().agentStatus(f.resolver, q), { status: "unknown" });
    assert.ok(existsSync(f.src));
    mkdirSync(path.join(f.root, "x"), { recursive: true });
  } finally {
    f.cleanup();
  }
});

test("build maps raw fs failures to typed errors without absolute host paths", async () => {
  const f = makeWorkspace();
  try {
    // A regular file where the `_ctx` directory belongs makes the out-dir setup fail with a raw errno error.
    writeFileSync(path.join(f.root, "docs", "_ctx"), "not a directory");
    const svc = new SyncCtxService();
    await assert.rejects(svc.build(f.resolver, { workspaceId: "ws1", source: "docs/team.ctx.md" }), (e: unknown) => {
      assert.ok(e instanceof PluginRpcError, String(e));
      assert.ok(!e.message.includes(f.root), e.message);
      return true;
    });
  } finally {
    f.cleanup();
  }
});

test("N1 toggle-block-tag compile errors carry no absolute host path", async () => {
  const f = makeWorkspace();
  try {
    const svc = new SyncCtxService();
    const args = await toggleArgs(svc, f, "b", true);
    const include = path.join(f.root, "secret.md").replaceAll("\\", "/");
    // The include sits in the file being toggled, so the core error detail echoes the absolute host path.
    writeFileSync(f.src, FIXTURE.replace("alpha only", `@include ${include}`));
    const expectSha = sha256Hex(bytes(f.src));
    await assert.rejects(svc.toggleBlockTag(f.resolver, { ...args, expectSha }), (err: Error) => {
      assert.match(err.message, /^\[COMPILE_ERROR\] docs\/team\.ctx\.md:\d+: .*<absolute path>/);
      assert.ok(!err.message.includes(include) && !err.message.includes(f.root), err.message);
      return true;
    });
  } finally {
    f.cleanup();
  }
});
