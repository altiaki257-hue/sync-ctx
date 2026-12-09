import assert from "node:assert/strict";
import { appendFileSync, rmSync } from "node:fs";
import test from "node:test";
import { contributeWith } from "../index.server";
import { watchSubscription } from "../shared/contracts";
import { PluginRpcError } from "../server/errors";
import { SyncCtxService } from "../server/service";
import { WatcherHub, type WatchEvent } from "../server/watcher";
import { toggleBlockTag } from "../server/rewriteTx";
import { KeyedMutex } from "../server/mutex";
import { makeWorkspace } from "./helpers";

const until = async (cond: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
  assert.ok(cond(), "condition not met in time");
};

/** Settled-ness probe: a handler promise that is still pending after a few poll periods has not closed the subscription. */
const settledWithin = async (p: Promise<unknown>, ms: number): Promise<boolean> => {
  let done = false;
  void p.then(
    () => (done = true),
    () => (done = true),
  );
  await new Promise((r) => setTimeout(r, ms));
  return done;
};

function harness(f: ReturnType<typeof makeWorkspace>) {
  const hub = new WatcherHub({ intervalMs: 20 });
  const handlers = new Map<string, (...args: any[]) => unknown>();
  const hooks = new Map<string, (...args: any[]) => unknown>();
  const server = {
    registerSettings: () => ({ read: async () => ({ status: "invalid", revision: "0", error: "n/a" }), subscribe: () => () => undefined }),
    handle: (contract: { name: string }, fn: (...args: any[]) => unknown) => void handlers.set(contract.name, fn),
    addHook: (name: string, fn: (...args: any[]) => unknown) => {
      hooks.set(name, fn);
      return () => hooks.delete(name);
    },
  };
  const dispose = contributeWith(server as never, { hub });
  const paseo = {
    workspaces: {
      ref: (id: string) => {
        const ws = id === "ws1" ? { workspaceDirectory: f.root, projectRootPath: f.root } : null;
        return { current: () => ws, refresh: async () => ws };
      },
    },
  };
  const watch = handlers.get(watchSubscription.name)!;
  const subscribe = (workspaceId: string) => {
    const events: WatchEvent[] = [];
    const ac = new AbortController();
    const promise = watch({ workspaceId }, { paseo, push: async (e: WatchEvent) => void events.push(e), signal: ac.signal }) as Promise<void>;
    return { events, ac, promise };
  };
  return { hub, hooks, dispose, subscribe };
}

test("watch handler stays pending while subscribed, delivers changes, and settles on abort", async () => {
  const f = makeWorkspace();
  const h = harness(f);
  try {
    const sub = h.subscribe("ws1");
    await until(() => h.hub.listenerCount(f.root) === 1);
    assert.equal(await settledWithin(sub.promise, 150), false, "promise must not settle while subscribed");
    appendFileSync(f.src, "\nmore\n");
    await until(() => sub.events.some((e) => e.type === "changed"));
    assert.equal(await settledWithin(sub.promise, 50), false);

    sub.ac.abort();
    await sub.promise;
    assert.equal(h.hub.listenerCount(f.root), 0);
    assert.equal(h.hub.rootCount, 0, "polling stops with the last subscriber");
  } finally {
    h.dispose();
    f.cleanup();
  }
});

test("watch handler settles when the workspace is archived or the plugin is disposed", async () => {
  const f = makeWorkspace();
  const h = harness(f);
  try {
    const a = h.subscribe("ws1");
    const b = h.subscribe("ws1");
    await until(() => h.hub.listenerCount(f.root) === 2);
    await h.hooks.get("workspace.archive.after")!({ workspace: { cwd: f.root } });
    await Promise.all([a.promise, b.promise]);
    assert.equal(h.hub.rootCount, 0);

    const c = h.subscribe("ws1");
    await until(() => h.hub.listenerCount(f.root) === 1);
    h.dispose();
    await c.promise;
    assert.equal(h.hub.rootCount, 0);
  } finally {
    f.cleanup();
  }
});

test("watch handler rejects immediately for an unknown workspace and leaks no subscription", async () => {
  const f = makeWorkspace();
  const h = harness(f);
  try {
    const sub = h.subscribe("nope");
    await assert.rejects(sub.promise, (e: unknown) => e instanceof PluginRpcError && e.code === "WORKSPACE_UNKNOWN");
    assert.equal(h.hub.rootCount, 0);
  } finally {
    h.dispose();
    f.cleanup();
  }
});

test("watch handler given an already-aborted signal resolves and unsubscribes", async () => {
  const f = makeWorkspace();
  const h = harness(f);
  try {
    const ac = new AbortController();
    ac.abort();
    const svc = new SyncCtxService({ hub: h.hub });
    const off = await svc.watch({ resolve: async () => ({ cwd: f.root, archivedAt: null }) }, "ws1", () => undefined, ac.signal);
    assert.equal(h.hub.rootCount, 0);
    off();
  } finally {
    h.dispose();
    f.cleanup();
  }
});

test("N2 fs failures are typed and never carry the absolute host path", async () => {
  const f = makeWorkspace();
  try {
    const svc = new SyncCtxService();
    const resolver = f.resolver;
    // Vanishes between discovery-resolution and read: the source file is deleted after a successful inspect of the dir.
    const real = await svc.inspect(resolver, { workspaceId: "ws1", source: "docs/team.ctx.md" });
    assert.ok(real.rawSha);
    const check = (err: unknown, code: string) => {
      assert.ok(err instanceof PluginRpcError, String(err));
      assert.equal(err.code, code);
      assert.ok(!err.message.includes(f.root), `message leaks host path: ${err.message}`);
      assert.ok(err.message.includes("docs/team.ctx.md"));
      return true;
    };
    const mutex = new KeyedMutex();
    const source = { rel: "docs/team.ctx.md", abs: f.src };
    rmSync(f.src);
    await assert.rejects(toggleBlockTag(mutex, { root: f.root, source, expectSha: "x", line: 1, expectRaw: "", tag: "a", enabled: true }), (e) => check(e, "SOURCE_NOT_FOUND"));
  } finally {
    f.cleanup();
  }
});
