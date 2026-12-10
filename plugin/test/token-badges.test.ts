import assert from "node:assert/strict";
import test from "node:test";
import { blockTokenBadge, cacheLabel, warningLines } from "../client/format";
import { inspectRpc } from "../shared/contracts";
import { SyncCtxService } from "../server/service";
import { FIXTURE, makeWorkspace } from "./helpers";

const OPUS_FIXTURE = FIXTURE.replace("targets: [a, b]\n", "targets: [a, b]\ncache: { model: opus-5.5, basePrefixTokens: 40 }\n");

test("inspect RPC carries per-directive tokens, stats.cacheMinTokens/basePrefixTokens and target prefixBytes", async () => {
  const f = makeWorkspace(OPUS_FIXTURE);
  try {
    const svc = new SyncCtxService();
    const out = inspectRpc.output.parse(await svc.inspect(f.resolver, { workspaceId: "ws1", source: "docs/team.ctx.md" }));
    assert.equal(out.directives.length, 3);
    for (const d of out.directives) assert.ok(typeof d.tokens === "number" && d.tokens > 0, `${d.id} has tokens`);
    // opus-5.5 is a 512-token preset in the core's CACHE_MODEL_PRESETS, not the 1024 default.
    assert.equal(out.stats.cacheMinTokens, 512);
    assert.equal(out.stats.basePrefixTokens, 40);
    // Both targets open with the same `@preamble: all` text, so each has a non-empty shared byte prefix.
    for (const t of out.targets) assert.ok(typeof t.prefixBytes === "number" && t.prefixBytes > 0, `${t.target} prefixBytes`);
  } finally {
    f.cleanup();
  }
});

test("inspect RPC without a cache block reports the 1024 default", async () => {
  const f = makeWorkspace();
  try {
    const out = await new SyncCtxService().inspect(f.resolver, { workspaceId: "ws1", source: "docs/team.ctx.md" });
    assert.equal(out.stats.cacheMinTokens, 1024);
    assert.equal(out.stats.basePrefixTokens, 0);
  } finally {
    f.cleanup();
  }
});

test("blockTokenBadge: formatted count, warn only above 800", () => {
  assert.deepEqual(blockTokenBadge(140), { label: "140 tok", tone: "muted" });
  assert.deepEqual(blockTokenBadge(800), { label: "800 tok", tone: "muted" });
  assert.deepEqual(blockTokenBadge(801), { label: "801 tok", tone: "warn" });
  assert.deepEqual(blockTokenBadge(2400), { label: "2.4k tok", tone: "warn" });
});

test("cacheLabel uses the compile's cacheMinTokens, falling back to 1024", () => {
  const below = { sharedPrefixTokens: 300, cacheEligible: false };
  assert.equal(cacheLabel(below, 512), "300 shared · below 512 min");
  assert.equal(cacheLabel(below), "300 shared · below 1024 min");
  assert.equal(cacheLabel({ sharedPrefixTokens: 600, cacheEligible: true }, 512), "600 shared · eligible");
});

test("warningLines caps at 4 with a +N more tail", () => {
  const w = (i: number) => ({ code: "W", message: `m${i}`, ...(i === 0 ? { target: "a", line: 3 } : {}) });
  assert.deepEqual(warningLines([w(0)]), ["W (a) L3: m0"]);
  const six = warningLines([0, 1, 2, 3, 4, 5].map(w));
  assert.equal(six.length, 5);
  assert.equal(six[4], "+2 more");
});
