import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import test from "node:test";
import { deltaText } from "../client/format";
import { syncCtxSendDelta } from "../shared/contracts";
import { PluginRpcError } from "../server/errors";
import { createOpenBeforeHook } from "../server/hooks";
import { SyncCtxService, type AgentSender, type SendDeltaEnv } from "../server/service";
import { FIXTURE, makeWorkspace, tree } from "./helpers";

const SLICE = "docs/team.ctx.md#a";
type Fx = ReturnType<typeof makeWorkspace>;

const rejects = (p: Promise<unknown>, code: string) => assert.rejects(p, (e: unknown) => e instanceof PluginRpcError && e.code === code, code);

async function open(svc: SyncCtxService, f: Fx, agentId = "ag1", workspaceId = "ws1"): Promise<void> {
  const hook = createOpenBeforeHook({ resolver: f.resolver, baseline: svc.baseline, settings: async () => ({ autoInject: true, maxInjectBytes: 131072 }) });
  await hook({ agentId, workspaceId, provider: "x", cwd: f.root, reason: "create", purpose: "interactive", title: null, background: false, labels: {}, metadata: { "sync-ctx.slice": SLICE }, tools: [], env: {}, mcpServers: {} } as never);
}

/** A recording sender; `fail`/`gate` let a test break or hold the send. */
function recorder(opts: { fail?: boolean; gate?: Promise<void>; onSend?: () => void } = {}) {
  const sent: { agentId: string; message: string }[] = [];
  const sender: AgentSender = async (agentId, message) => {
    opts.onSend?.();
    if (opts.gate) await opts.gate;
    if (opts.fail) throw Object.assign(new Error("EIO: write failed C:\\secret\\host\\path"), { code: "EIO" });
    sent.push({ agentId, message });
  };
  const env = (maxInjectBytes: number | null = 131072): SendDeltaEnv => ({ sender, settings: async () => (maxInjectBytes === null ? null : { maxInjectBytes }) });
  return { sent, env };
}

const edit = (f: Fx, from: string, to: string) => writeFileSync(f.src, FIXTURE.replace(from, to));

async function staleSetup(svc = new SyncCtxService()) {
  const f = makeWorkspace();
  await open(svc, f);
  edit(f, "alpha only", "alpha changed");
  const detailed = await svc.agentStatus(f.resolver, { workspaceId: "ws1", agentId: "ag1", detail: true });
  assert.equal(detailed.status, "stale");
  return { svc, f, detailed, sha: detailed.currentSha! };
}

test("send-delta: queues the exact delta once, advances the baseline, and the next edit diffs against the new sha", async () => {
  const { svc, f, detailed, sha } = await staleSetup();
  try {
    const rec = recorder();
    const out = syncCtxSendDelta.output.parse(await svc.sendDelta(f.resolver, { workspaceId: "ws1", agentId: "ag1", expectedCurrentSha: sha }, rec.env()));
    assert.equal(out.status, "sent");
    assert.equal(rec.sent.length, 1);
    assert.equal(rec.sent[0]!.agentId, "ag1");
    const expected = `[sync-ctx delta: docs/team.ctx.md#a ${detailed.injectedSha} -> ${sha}]\nThese updates supersede the matching sections in the injected sync-ctx slice.\n\n## Changed: body:Alpha#0\nPrevious:\n\`\`\`\nalpha only\n\`\`\`\nUpdated:\n\`\`\`\nalpha changed\n\`\`\`\n`;
    assert.equal(rec.sent[0]!.message, expected);
    // Copy delta (client) and Send delta (server) must produce the identical message.
    assert.equal(deltaText(detailed), expected);
    assert.ok(out.status === "sent" && out.newSha === sha && out.sentTokens > 0);

    const after = await svc.agentStatus(f.resolver, { workspaceId: "ws1", agentId: "ag1" });
    assert.equal(after.status, "fresh");
    assert.equal(after.injectedSha, sha);

    // A second click is a no-op, and a later edit is diffed against the advanced baseline (only the new change).
    assert.deepEqual(await svc.sendDelta(f.resolver, { workspaceId: "ws1", agentId: "ag1", expectedCurrentSha: sha }, rec.env()), { status: "unchanged" });
    assert.equal(rec.sent.length, 1);
    writeFileSync(f.src, FIXTURE.replace("alpha only", "alpha changed").replace("both text", "both changed"));
    const next = await svc.agentStatus(f.resolver, { workspaceId: "ws1", agentId: "ag1", detail: true });
    assert.equal(next.status, "stale");
    assert.deepEqual(next.blocks?.modified.map((b) => b.key), ["body:Both#0"]);
    const second = await svc.sendDelta(f.resolver, { workspaceId: "ws1", agentId: "ag1", expectedCurrentSha: next.currentSha! }, rec.env());
    assert.equal(second.status, "sent");
    assert.equal(rec.sent.length, 2);
    assert.ok(rec.sent[1]!.message.includes("both changed") && !rec.sent[1]!.message.includes("alpha changed"));
  } finally {
    f.cleanup();
  }
});

test("send-delta: a full sha is accepted; a wrong sha returns stale with the current sha and sends nothing", async () => {
  const { svc, f, sha } = await staleSetup();
  try {
    const rec = recorder();
    const before = svc.baseline.get("ag1");
    const wrong = "0".repeat(12);
    assert.deepEqual(await svc.sendDelta(f.resolver, { workspaceId: "ws1", agentId: "ag1", expectedCurrentSha: wrong }, rec.env()), { status: "stale", currentSha: sha });
    // The user saw this delta, then the file changed again: their sha no longer matches.
    edit(f, "alpha only", "alpha changed again");
    const r = await svc.sendDelta(f.resolver, { workspaceId: "ws1", agentId: "ag1", expectedCurrentSha: sha }, rec.env());
    assert.equal(r.status, "stale");
    assert.ok(r.status === "stale" && r.currentSha !== sha);
    assert.equal(rec.sent.length, 0);
    assert.equal(svc.baseline.get("ag1"), before);

    const fresh = await svc.agentStatus(f.resolver, { workspaceId: "ws1", agentId: "ag1" });
    const full = await svc.sendDelta(f.resolver, { workspaceId: "ws1", agentId: "ag1", expectedCurrentSha: fresh.currentSha!.toUpperCase() }, rec.env());
    assert.equal(full.status, "sent");
    assert.equal(rec.sent.length, 1);
    assert.ok(syncCtxSendDelta.input.safeParse({ workspaceId: "w", agentId: "a", expectedCurrentSha: "abc" }).success === false);
  } finally {
    f.cleanup();
  }
});

test("send-delta: unchanged slice sends nothing, even with a bogus expected sha", async () => {
  const svc = new SyncCtxService();
  const f = makeWorkspace();
  try {
    await open(svc, f);
    const rec = recorder();
    assert.deepEqual(await svc.sendDelta(f.resolver, { workspaceId: "ws1", agentId: "ag1", expectedCurrentSha: "f".repeat(12) }, rec.env()), { status: "unchanged" });
    assert.equal(rec.sent.length, 0);
  } finally {
    f.cleanup();
  }
});

test("send-delta: a failing sender leaves the baseline stale and leaks no host path", async () => {
  const { svc, f, sha } = await staleSetup();
  try {
    const before = svc.baseline.get("ag1");
    const rec = recorder({ fail: true });
    await assert.rejects(svc.sendDelta(f.resolver, { workspaceId: "ws1", agentId: "ag1", expectedCurrentSha: sha }, rec.env()), (e: unknown) => {
      assert.ok(e instanceof PluginRpcError && e.code === "SEND_FAILED");
      assert.ok(!/secret|[A-Za-z]:\\|EIO/.test((e as Error).message), (e as Error).message);
      return true;
    });
    assert.equal(svc.baseline.get("ag1"), before);
    assert.equal((await svc.agentStatus(f.resolver, { workspaceId: "ws1", agentId: "ag1" })).status, "stale");
    // A retry after the failure works.
    const ok = recorder();
    assert.equal((await svc.sendDelta(f.resolver, { workspaceId: "ws1", agentId: "ag1", expectedCurrentSha: sha }, ok.env())).status, "sent");
  } finally {
    f.cleanup();
  }
});

test("send-delta: no baseline, another workspace's agent, non-injected baselines and bad workspaces never send", async () => {
  const svc = new SyncCtxService();
  const f = makeWorkspace();
  try {
    const rec = recorder();
    const args = { workspaceId: "ws1", agentId: "ag1", expectedCurrentSha: "a".repeat(12) };
    await rejects(svc.sendDelta(f.resolver, args, rec.env()), "NO_BASELINE");

    await open(svc, f, "ag1", "ws1");
    edit(f, "alpha only", "alpha changed");
    // Same agent id asked through a different (valid) workspace: its baseline belongs to ws1.
    const other = makeWorkspace();
    try {
      await rejects(svc.sendDelta({ resolve: async (id) => (id === "wsOther" ? { cwd: other.root, archivedAt: null } : null) }, { ...args, workspaceId: "wsOther" }, rec.env()), "NO_BASELINE");
    } finally {
      other.cleanup();
    }

    svc.baseline.record("busy", { status: "busy", workspaceId: "ws1", source: "docs/team.ctx.md", target: "a" });
    svc.baseline.record("none", { status: "none", workspaceId: "ws1" });
    svc.baseline.record("err", { status: "error", workspaceId: "ws1", code: "X", notice: "n" });
    for (const agentId of ["busy", "none", "err", "missing"]) await rejects(svc.sendDelta(f.resolver, { ...args, agentId }, rec.env()), "NO_BASELINE");

    await rejects(svc.sendDelta(f.resolver, { ...args, workspaceId: "nope" }, rec.env()), "WORKSPACE_UNKNOWN");
    await rejects(svc.sendDelta(f.resolver, { ...args, workspaceId: "old" }, rec.env()), "WORKSPACE_ARCHIVED");
    assert.equal(rec.sent.length, 0);
  } finally {
    f.cleanup();
  }
});

test("send-delta: a delta over maxInjectBytes is rejected without sending and the baseline stays stale", async () => {
  const { svc, f, detailed, sha } = await staleSetup();
  try {
    const bytes = Buffer.byteLength(deltaText(detailed), "utf8");
    const rec = recorder();
    await rejects(svc.sendDelta(f.resolver, { workspaceId: "ws1", agentId: "ag1", expectedCurrentSha: sha }, rec.env(bytes - 1)), "DELTA_TOO_LARGE");
    assert.equal(rec.sent.length, 0);
    assert.equal((await svc.agentStatus(f.resolver, { workspaceId: "ws1", agentId: "ag1" })).status, "stale");
    // Exactly at the limit is allowed.
    assert.equal((await svc.sendDelta(f.resolver, { workspaceId: "ws1", agentId: "ag1", expectedCurrentSha: sha }, rec.env(bytes))).status, "sent");
    assert.equal(rec.sent.length, 1);
  } finally {
    f.cleanup();
  }
});

test("send-delta: unreadable settings still enforce the default bound", async () => {
  const svc = new SyncCtxService();
  const f = makeWorkspace();
  try {
    await open(svc, f);
    writeFileSync(f.src, FIXTURE + `
<!-- @sync: a -->
## Big
${"word ".repeat(40000)}
<!-- @end -->
`);
    const st = await svc.agentStatus(f.resolver, { workspaceId: "ws1", agentId: "ag1" });
    const rec = recorder();
    await rejects(svc.sendDelta(f.resolver, { workspaceId: "ws1", agentId: "ag1", expectedCurrentSha: st.currentSha! }, rec.env(null)), "DELTA_TOO_LARGE");
    assert.equal(rec.sent.length, 0);
  } finally {
    f.cleanup();
  }
});

test("send-delta: unreadable settings do not block a small delta", async () => {
  const { svc, f, sha } = await staleSetup();
  try {
    const rec = recorder();
    assert.equal((await svc.sendDelta(f.resolver, { workspaceId: "ws1", agentId: "ag1", expectedCurrentSha: sha }, rec.env(null))).status, "sent");
  } finally {
    f.cleanup();
  }
});

test("send-delta: a concurrent double click queues the delta once", async () => {
  const { svc, f, sha } = await staleSetup();
  try {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const rec = recorder({ gate });
    const args = { workspaceId: "ws1", agentId: "ag1", expectedCurrentSha: sha };
    const a = svc.sendDelta(f.resolver, args, rec.env());
    const b = svc.sendDelta(f.resolver, args, rec.env());
    await new Promise((r) => setTimeout(r, 30));
    release();
    const results = await Promise.all([a, b]);
    assert.deepEqual(results.map((r) => r.status).sort(), ["sent", "unchanged"]);
    assert.equal(rec.sent.length, 1);
  } finally {
    f.cleanup();
  }
});

test("send-delta: a baseline recorded by a reopen during the send is not overwritten", async () => {
  const { svc, f, sha } = await staleSetup();
  try {
    const reopened = { status: "none" as const, workspaceId: "ws1" };
    const rec = recorder({ onSend: () => svc.baseline.record("ag1", reopened) });
    assert.equal((await svc.sendDelta(f.resolver, { workspaceId: "ws1", agentId: "ag1", expectedCurrentSha: sha }, rec.env())).status, "sent");
    assert.equal(svc.baseline.get("ag1"), reopened);
  } finally {
    f.cleanup();
  }
});

test("send-delta: a sha change without block changes is refused, not sent as an empty delta", async () => {
  const svc = new SyncCtxService();
  const f = makeWorkspace();
  try {
    await open(svc, f);
    const injected = svc.baseline.get("ag1");
    assert.equal(injected?.status, "injected");
    // The agent was given exactly today's blocks under another sha, so only the sha differs.
    if (injected?.status === "injected") svc.baseline.record("ag1", { ...injected, sha: "0".repeat(64) });
    const status = await svc.agentStatus(f.resolver, { workspaceId: "ws1", agentId: "ag1" });
    assert.equal(status.status, "stale");
    const rec = recorder();
    await rejects(svc.sendDelta(f.resolver, { workspaceId: "ws1", agentId: "ag1", expectedCurrentSha: status.currentSha! }, rec.env()), "EMPTY_DELTA");
    assert.equal(rec.sent.length, 0);
  } finally {
    f.cleanup();
  }
});

test("send-delta: a rejected call changes nothing on disk", async () => {
  const { svc, f, sha } = await staleSetup();
  try {
    const before = tree(f.root);
    const rec = recorder({ fail: true });
    await rejects(svc.sendDelta(f.resolver, { workspaceId: "ws1", agentId: "ag1", expectedCurrentSha: sha }, rec.env()), "SEND_FAILED");
    assert.deepEqual(tree(f.root), before);
  } finally {
    f.cleanup();
  }
});

test("build maps a raw errno failure (EIO) to IO_ERROR without the host path", async () => {
  const f = makeWorkspace();
  try {
    const svc = new SyncCtxService({
      buildContext: () => {
        throw Object.assign(new Error(`EIO: i/o error, read '${f.root}/x'`), { code: "EIO", message: `${f.root}/x` });
      },
    });
    await assert.rejects(svc.build(f.resolver, { workspaceId: "ws1", source: "docs/team.ctx.md" }), (e: unknown) => {
      assert.ok(e instanceof PluginRpcError && e.code === "IO_ERROR");
      assert.ok(!(e as Error).message.includes(f.root) && !(e as Error).message.includes("/x'"), (e as Error).message);
      assert.match((e as Error).message, /docs\/team\.ctx\.md/);
      return true;
    });
  } finally {
    f.cleanup();
  }
});
