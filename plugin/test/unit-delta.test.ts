import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import test from "node:test";
import { compileContext } from "sync-ctx/core";
import { deltaText } from "../client/format";
import { agentStatusRpc } from "../shared/contracts";
import { SUPERSEDE_LINE, formatDeltaText } from "../shared/deltaFormat";
import { createOpenBeforeHook } from "../server/hooks";
import { SyncCtxService, type SendDeltaEnv } from "../server/service";
import { makeWorkspace } from "./helpers";

const SLICE = "docs/team.ctx.md#a";
type Fx = ReturnType<typeof makeWorkspace>;
const ASK = { workspaceId: "ws1", agentId: "ag1" };

const bullet = (name: string) => `- ${name} rule: always keep the ${name} subsystem documented, reviewed and covered by tests before merging.`;
const NAMES = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel", "india", "juliet", "kilo", "lima"];
const BULLETS = NAMES.map(bullet);
const doc = (lines: readonly string[]) => `---
targets: [a, b]
---
<!-- @sync: a -->
## Rules
${lines.join("\n")}
<!-- @end -->
`;

async function setup(before: string, after: string): Promise<{ svc: SyncCtxService; f: Fx }> {
  const f = makeWorkspace(before);
  const svc = new SyncCtxService();
  const hook = createOpenBeforeHook({ resolver: f.resolver, baseline: svc.baseline, settings: async () => ({ autoInject: true, maxInjectBytes: 131072 }) });
  await hook({ agentId: "ag1", workspaceId: "ws1", provider: "x", cwd: f.root, reason: "create", purpose: "interactive", title: null, background: false, labels: {}, metadata: { "sync-ctx.slice": SLICE }, tools: [], env: {}, mcpServers: {} } as never);
  writeFileSync(f.src, after);
  return { svc, f };
}

/** The detailed status as the client receives it: parsed by the RPC schema, which strips undeclared keys. */
const detailed = async (svc: SyncCtxService, f: Fx) => agentStatusRpc.output.parse(await svc.agentStatus(f.resolver, { ...ASK, detail: true }));

async function send(svc: SyncCtxService, f: Fx, sha: string): Promise<{ message: string; sentTokens: number }> {
  const sent: string[] = [];
  const env: SendDeltaEnv = { sender: async (_id, m) => void sent.push(m), settings: async () => null };
  const out = await svc.sendDelta(f.resolver, { ...ASK, expectedCurrentSha: sha }, env);
  assert.equal(out.status, "sent");
  assert.equal(sent.length, 1);
  return { message: sent[0]!, sentTokens: out.status === "sent" ? out.sentTokens : -1 };
}

const ONE_EDIT = () => doc(BULLETS.map((b) => (b.startsWith("- charlie") ? "- charlie rule: now optional." : b)));

test("one edited bullet in a large block travels as a unit edit in status and send, saving over 70% of the block", async () => {
  const { svc, f } = await setup(doc(BULLETS), ONE_EDIT());
  try {
    const st = await detailed(svc, f);
    const block = st.blocks!.modified[0]!;
    assert.ok(block.tokens >= 150, `block is ${block.tokens} tokens`);
    assert.deepEqual(block.unitEdits?.map((u) => u.kind), ["replace"]);
    assert.equal(block.text, undefined);
    assert.equal(block.previousText, undefined);

    const { message, sentTokens } = await send(svc, f, st.currentSha!);
    assert.equal(message, deltaText(st));
    assert.ok(message.includes("- charlie rule: now optional.") && !message.includes("bravo subsystem"), message);
    assert.ok(sentTokens < 0.3 * block.tokens, `${sentTokens} sent vs ${block.tokens} for the block`);
    const whole = formatDeltaText({ source: st.source!, target: st.target!, injectedSha: st.injectedSha!, currentSha: st.currentSha!, added: [], removed: [], modified: [{ key: block.key, previousText: BULLETS.join("\n"), text: BULLETS.join("\n") }] });
    assert.ok(message.length < 0.3 * whole.length, `${message.length} chars vs ${whole.length}`);
  } finally {
    f.cleanup();
  }
});

test("replace, delete and insert unit edits: Copy delta equals Send delta byte for byte, with no -/+ diff lines", async () => {
  const next = [...BULLETS];
  next[1] = "- bravo rule: now optional.";
  next.splice(8, 0, "- november rule: brand new.");
  next.splice(4, 1);
  const { svc, f } = await setup(doc(BULLETS), doc(next));
  try {
    const st = await detailed(svc, f);
    const block = st.blocks!.modified[0]!;
    assert.deepEqual(block.unitEdits?.map((u) => u.kind).sort(), ["delete", "insert", "replace"]);
    const { message } = await send(svc, f, st.currentSha!);
    assert.equal(message, deltaText(st));
    assert.match(message, new RegExp(`## Changed: ${block.key} unit \\d+/\\d+ \\(was starting «- bravo rule: always keep the bravo subsystem»\\)\\n\`\`\`\\n- bravo rule: now optional\\.\\n\`\`\``));
    assert.match(message, new RegExp(`## Removed: ${block.key} unit \\d+/\\d+ \\(was starting «- echo rule: [^»]*»\\)`));
    assert.match(message, new RegExp(`## Added: ${block.key} unit \\(after «- hotel rule: [^»]*»\\)\\n\`\`\`\\n- november rule: brand new\\.\\n\`\`\``));
    assert.ok(!message.includes("echo subsystem documented"), "a deleted unit's text is not repeated");
    assert.ok(!/^\+|^-(?! \w+ rule:)/m.test(message), message);
  } finally {
    f.cleanup();
  }
});

test("formatDeltaText: exact unit-edit framing, 1-based positions, insert at start, whole-block fallback for an empty list", () => {
  const text = formatDeltaText({
    source: "s.ctx.md",
    target: "a",
    injectedSha: "111111111111",
    currentSha: "222222222222",
    added: [],
    removed: [],
    modified: [
      {
        key: "k",
        text: "ignored",
        previousText: "ignored",
        unitEdits: [
          { kind: "insert", index: 0, totalOld: 3, text: "first\n\n" },
          { kind: "replace", index: 1, totalOld: 3, anchor: "old two", text: "new two\n" },
          { kind: "delete", index: 2, totalOld: 3, anchor: "old three" },
        ],
      },
      { key: "w", text: "whole", unitEdits: [] },
    ],
  });
  assert.equal(
    text,
    [
      "[sync-ctx delta: s.ctx.md#a 111111111111 -> 222222222222]",
      SUPERSEDE_LINE,
      "",
      "## Added: k unit (at start)",
      "```",
      "first",
      "```",
      "",
      "## Changed: k unit 2/3 (was starting «old two»)",
      "```",
      "new two",
      "```",
      "",
      "## Removed: k unit 3/3 (was starting «old three»)",
      "",
      "## Changed: w",
      "```",
      "whole",
      "```",
      "",
    ].join("\n"),
  );
});

test("agent-status without detail carries no unitEdits, text or previousText", async () => {
  const { svc, f } = await setup(doc(BULLETS), ONE_EDIT());
  try {
    for (const detail of [false, undefined]) {
      const st = await svc.agentStatus(f.resolver, { ...ASK, ...(detail === undefined ? {} : { detail }) });
      assert.equal(st.status, "stale");
      assert.deepEqual(st.blocks!.modified.map((b) => Object.keys(b).sort()), [["key", "tokens"]]);
      assert.ok(!/unitEdits|previousText|"text"|now optional|subsystem/.test(JSON.stringify(st)), JSON.stringify(st));
    }
  } finally {
    f.cleanup();
  }
});

test("headings and triple backticks inside an edited unit stay inside a longer fence", async () => {
  const code = (last: string) => ["", "```sh", "# Removed: body:Rules#0", "## Changed: not framing", last, "```", ""];
  const withCode = (last: string) => doc([...BULLETS.slice(0, 6), ...code(last), ...BULLETS.slice(6)]);
  const { svc, f } = await setup(withCode("echo old"), withCode("echo new"));
  try {
    const st = await detailed(svc, f);
    assert.deepEqual(st.blocks!.modified[0]!.unitEdits?.map((u) => u.kind), ["replace"]);
    const { message } = await send(svc, f, st.currentSha!);
    assert.equal(message, deltaText(st));
    assert.ok(message.includes("\n````\n```sh\n# Removed: body:Rules#0\n## Changed: not framing\necho new\n```\n````\n"), message);
  } finally {
    f.cleanup();
  }
});

test("agent-status deltaTokens equals send-delta sentTokens even when the delta outweighs the whole slice", async () => {
  const section = (i: number) => `<!-- @sync: a -->\n## Retired section number ${i} about a subsystem with a rather long descriptive heading\nx${i}\n<!-- @end -->\n`;
  const keep = "---\ntargets: [a, b]\n---\n<!-- @sync: a -->\n## Kept\nstill here\n<!-- @end -->\n";
  const { svc, f } = await setup(keep + Array.from({ length: 30 }, (_, i) => section(i)).join(""), keep);
  try {
    const st = await svc.agentStatus(f.resolver, ASK);
    assert.equal(st.status, "stale");
    const full = compileContext(f.src, { root: f.root }).targets.find((t) => t.target === "a")!.tokens;
    assert.ok(st.deltaTokens! > full, `delta ${st.deltaTokens} should exceed the slice ${full}`);
    const { sentTokens } = await send(svc, f, st.currentSha!);
    assert.equal(st.deltaTokens, sentTokens);
  } finally {
    f.cleanup();
  }
});
