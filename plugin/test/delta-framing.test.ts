import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import test from "node:test";
import { deltaText } from "../client/format";
import { createOpenBeforeHook } from "../server/hooks";
import { SyncCtxService, type AgentSender, type SendDeltaEnv } from "../server/service";
import { formatDeltaText, SUPERSEDE_LINE } from "../shared/deltaFormat";
import { FIXTURE, makeWorkspace } from "./helpers";

const SLICE = "docs/team.ctx.md#a";
const HEADING = `---
targets: [a]
---
## API
<!-- @sync: a -->
body text
<!-- @end -->
`;

function recorder() {
  const sent: string[] = [];
  const sender: AgentSender = async (_agentId, message) => {
    sent.push(message);
  };
  const env: SendDeltaEnv = { sender, settings: async () => ({ maxInjectBytes: 131072 }) };
  return { sent, env };
}

async function openAgent(svc: SyncCtxService, f: ReturnType<typeof makeWorkspace>) {
  const hook = createOpenBeforeHook({ resolver: f.resolver, baseline: svc.baseline, settings: async () => ({ autoInject: true, maxInjectBytes: 131072 }) });
  await hook({ agentId: "ag1", workspaceId: "ws1", provider: "x", cwd: f.root, reason: "create", purpose: "interactive", title: null, background: false, labels: {}, metadata: { "sync-ctx.slice": SLICE }, tools: [], env: {}, mcpServers: {} } as never);
}

test("formatDeltaText: supersede line, heading/moved/previous/removed framing, and fences longer than any embedded backtick run", () => {
  const text = formatDeltaText({
    source: "docs/team.ctx.md",
    target: "a",
    injectedSha: "111111111111",
    currentSha: "222222222222",
    headingChanges: [{ kind: "level", before: "## API", after: "### API" }],
    moved: [{ fromKey: "body:M#0", toKey: "body:N#0" }],
    added: [],
    modified: [{ key: "body:X#0", text: "## Removed: x\n````\nlow\n````", previousText: "old ``` x" }],
    removed: ["body:Old#0"],
    removedBlocks: [{ key: "body:Old#0", text: "gone ``` text" }],
  });
  // The updated body holds a four-backtick run, so its fence is five; the removed text holds three, so its fence is four.
  assert.equal(
    text,
    [
      "[sync-ctx delta: docs/team.ctx.md#a 111111111111 -> 222222222222]",
      SUPERSEDE_LINE,
      "",
      "## Heading changed (level): ## API -> ### API",
      "",
      "## Moved: body:M#0 -> body:N#0",
      "",
      "## Changed: body:X#0",
      "Previous:",
      "````",
      "old ``` x",
      "````",
      "Updated:",
      "`````",
      "## Removed: x",
      "````",
      "low",
      "````",
      "`````",
      "",
      "## Removed: body:Old#0",
      "````",
      "gone ``` text",
      "````",
      "",
    ].join("\n"),
  );
});

test("heading-only delta: stale with headingChanges and counted as a change, sent (not EMPTY_DELTA), Copy equals Send", async () => {
  const f = makeWorkspace(HEADING);
  const svc = new SyncCtxService();
  try {
    await openAgent(svc, f);
    writeFileSync(f.src, HEADING.replace("## API", "### API"));
    const st = await svc.agentStatus(f.resolver, { workspaceId: "ws1", agentId: "ag1", detail: true });
    assert.equal(st.status, "stale");
    assert.deepEqual(st.blocks?.headingChanges, [{ kind: "level", before: "## API", after: "### API" }]);
    // The single heading change counts, so the pill never reads "0 blocks" for a stale slice.
    assert.equal(st.changedBlocks, 1);
    const rec = recorder();
    const out = await svc.sendDelta(f.resolver, { workspaceId: "ws1", agentId: "ag1", expectedCurrentSha: st.currentSha! }, rec.env);
    assert.equal(out.status, "sent");
    assert.equal(rec.sent.length, 1);
    assert.equal(rec.sent[0], deltaText(st));
    assert.ok(rec.sent[0]!.includes("## Heading changed (level): ## API -> ### API"));
  } finally {
    f.cleanup();
  }
});

test("Copy equals Send for a delta with previous text, removed text and fenced Markdown", async () => {
  const f = makeWorkspace();
  const svc = new SyncCtxService();
  try {
    await openAgent(svc, f);
    // Drop the shared "Both" block (target a includes it) and change Alpha, so the delta carries both kinds of text.
    writeFileSync(f.src, FIXTURE.replace("alpha only", "alpha changed").replace("<!-- @sync: a, b -->\n## Both\nboth text\n<!-- @end -->\n", ""));
    const st = await svc.agentStatus(f.resolver, { workspaceId: "ws1", agentId: "ag1", detail: true });
    assert.equal(st.status, "stale");
    assert.deepEqual(st.blocks?.removed, ["body:Both#0"]);
    const rec = recorder();
    const out = await svc.sendDelta(f.resolver, { workspaceId: "ws1", agentId: "ag1", expectedCurrentSha: st.currentSha! }, rec.env);
    assert.equal(out.status, "sent");
    assert.equal(rec.sent[0], deltaText(st));
    assert.ok(rec.sent[0]!.includes("## Removed: body:Both#0\n```\nboth text\n```\n"));
    assert.ok(rec.sent[0]!.includes("Previous:\n```\nalpha only\n```\nUpdated:\n```\nalpha changed\n```\n"));
  } finally {
    f.cleanup();
  }
});

test("supersededTokens accumulates per send; reopenRecommended is exactly superseded + delta > slice tokens", async () => {
  const f = makeWorkspace(HEADING);
  const svc = new SyncCtxService();
  try {
    await openAgent(svc, f);
    let superseded = 0;
    let recommended = false;
    for (let i = 0; i < 12 && !recommended; i++) {
      writeFileSync(f.src, HEADING.replace("## API", i % 2 === 0 ? "### API" : "## API"));
      const st = await svc.agentStatus(f.resolver, { workspaceId: "ws1", agentId: "ag1" });
      assert.equal(st.status, "stale");
      assert.equal(st.supersededTokens ?? 0, superseded);
      const expected = superseded + (st.deltaTokens ?? 0) > (st.tokens ?? Infinity);
      assert.equal(st.reopenRecommended === true, expected);
      recommended = st.reopenRecommended === true;
      const rec = recorder();
      const out = await svc.sendDelta(f.resolver, { workspaceId: "ws1", agentId: "ag1", expectedCurrentSha: st.currentSha! }, rec.env);
      assert.equal(out.status, "sent");
      superseded += st.deltaTokens ?? 0;
    }
    assert.ok(recommended, "reopen should be recommended once the superseded text outweighs a fresh slice");
    const after = await svc.agentStatus(f.resolver, { workspaceId: "ws1", agentId: "ag1" });
    assert.equal(after.status, "fresh");
    assert.equal(after.supersededTokens, superseded);
  } finally {
    f.cleanup();
  }
});
