import assert from "node:assert/strict";
import { appendFileSync, existsSync, rmSync } from "node:fs";
import test from "node:test";
import { discoverSources } from "../server/discovery";
import { WatcherHub, type WatchEvent } from "../server/watcher";
import { makeWorkspace } from "./helpers";

const until = async (cond: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
  assert.ok(cond(), "condition not met in time");
};

test("A8 watcher: shared loop, events to both, no Windows handles after last unsubscribe, poll errors survive", async () => {
  const f = makeWorkspace();
  let failOnce = true;
  let discovers = 0;
  const hub = new WatcherHub({
    intervalMs: 20,
    discover: (root) => {
      discovers++;
      if (failOnce && discovers === 3) {
        failOnce = false;
        throw new Error("boom");
      }
      return discoverSources(root);
    },
  });
  try {
    const a: WatchEvent[] = [];
    const b: WatchEvent[] = [];
    const offA = hub.subscribe(f.root, (e) => a.push(e));
    const offB = hub.subscribe(f.root.toUpperCase() === f.root ? f.root : f.root, (e) => b.push(e));
    assert.equal(hub.rootCount, 1);
    assert.equal(hub.listenerCount(f.root), 2);
    await until(() => a.some((e) => e.type === "error"));
    appendFileSync(f.src, "\nmore\n");
    await until(() => a.some((e) => e.type === "changed") && b.some((e) => e.type === "changed"));
    const ev = a.find((e) => e.type === "changed");
    assert.deepEqual(ev?.type === "changed" ? ev.sources : [], ["docs/team.ctx.md"]);
    offA();
    offA();
    assert.equal(hub.rootCount, 1);
    offB();
    assert.equal(hub.rootCount, 0);
    rmSync(f.root, { recursive: true, force: false, maxRetries: 0 });
    assert.ok(!existsSync(f.root));
  } finally {
    hub.closeAll();
    f.cleanup();
  }
});
