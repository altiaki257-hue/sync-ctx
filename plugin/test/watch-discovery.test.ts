import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { discoverSourcesWithMeta, MAX_FILES } from "../server/discovery";
import { SyncCtxService } from "../server/service";
import { WatcherHub, type WatchEvent } from "../server/watcher";
import { FIXTURE, makeWorkspace } from "./helpers";

const until = async (cond: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
  assert.ok(cond(), "condition not met in time");
};

const INCLUDING = `---
targets: [a]
---
<!-- @sync: a -->
body
@include inc.md
<!-- @end -->
`;

test("Q25: a source whose @include target is missing is re-inspected, so creating the include reports a change", async () => {
  const f = makeWorkspace(INCLUDING);
  const hub = new WatcherHub({ intervalMs: 20 });
  try {
    const events: WatchEvent[] = [];
    const off = hub.subscribe(f.root, (e) => events.push(e));
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(events.filter((e) => e.type === "changed").length, 0);
    writeFileSync(path.join(f.root, "docs", "inc.md"), "included text\n");
    await until(() => events.some((e) => e.type === "changed" && e.sources.includes("docs/team.ctx.md")));
    off();
  } finally {
    hub.closeAll();
    f.cleanup();
  }
});

test("discovery: more than MAX_FILES sources reports truncated in discovery and agent list; a small workspace does not", async () => {
  const f = makeWorkspace();
  try {
    const small = discoverSourcesWithMeta(f.root);
    assert.equal(small.truncated, false);
    const svc = new SyncCtxService();
    assert.equal((await svc.list(f.resolver, { workspaceId: "ws1" })).truncated, undefined);

    mkdirSync(path.join(f.root, "many"));
    for (let i = 0; i < MAX_FILES + 1; i++) writeFileSync(path.join(f.root, "many", `s${String(i).padStart(3, "0")}.ctx.md`), FIXTURE);
    const big = discoverSourcesWithMeta(f.root);
    assert.equal(big.truncated, true);
    assert.equal(big.sources.length, MAX_FILES);
    assert.equal((await svc.list(f.resolver, { workspaceId: "ws1" })).truncated, true);
  } finally {
    f.cleanup();
  }
});
