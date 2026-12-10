import assert from "node:assert/strict";
import test from "node:test";
import { budgetState, cacheLabel, chipState, deltaText, formatTokenChange, formatTokens, lineRange, parseInjectBytes, parseSliceValue, pillLabel, selectSlice, sliceOptions, toggleIntent } from "../client/format";
import { createVisibleRegistry, resolveWorkspace } from "../client/registry";

test("a negative saving reads as a token increase, never a doubled sign", () => {
  assert.deepEqual([47.7, -344.4, 0, -0.4].map(formatTokenChange), ["−48%", "+344%", "0%", "0%"]);
});

test("formatTokens / lineRange", () => {
  assert.deepEqual([0, 999, 1000, 1250, 9999, 12_400].map(formatTokens), ["0", "999", "1k", "1.3k", "10k", "12k"]);
  assert.equal(lineRange({ openLine: 12, endLine: 28 }), "L12–L28");
  assert.equal(lineRange({ openLine: 4, endLine: 4 }), "L4");
});

test("chips read membership from server targets; a press flips it", () => {
  // Inherited member: in targets without being named on the line.
  const d = { targets: ["a", "b"], pos: ["a"], neg: ["c"] };
  assert.deepEqual(chipState(d, "b"), { member: true, explicit: false, excluded: false });
  assert.deepEqual(chipState(d, "c"), { member: false, explicit: false, excluded: true });
  assert.equal(toggleIntent(d, "a"), false);
  assert.equal(toggleIntent(d, "c"), true);
});

test("slice values split on the last #, like the open hook", () => {
  assert.deepEqual(parseSliceValue("docs/a#b.ctx.md#coder"), { source: "docs/a#b.ctx.md", target: "coder", value: "docs/a#b.ctx.md#coder" });
  for (const bad of ["", "#x", "docs/a.ctx.md#", 3, null]) assert.equal(parseSliceValue(bad), null);
});

test("sliceOptions: None first, per-target tokens, errored sources skipped, unknown current kept", () => {
  const list = {
    sources: [
      { relPath: "a.ctx.md", targets: ["x", "y"], targetTokens: { x: 1200, y: 40 }, totalTokens: 1240, savingsPct: 10, sharedPrefixTokens: 0, cacheEligible: false },
      { relPath: "bad.ctx.md", targets: [], totalTokens: 0, savingsPct: 0, sharedPrefixTokens: 0, cacheEligible: false, error: "E" },
    ],
  };
  const opts = sliceOptions(list, "gone.ctx.md#z");
  assert.deepEqual(opts.map((o) => [o.value, o.description]), [["", "Inject nothing"], ["a.ctx.md#x", "1.2k tok"], ["a.ctx.md#y", "40 tok"], ["gone.ctx.md#z", "Not found in this workspace"]]);
});

test("pillLabel covers every status and pending selections", () => {
  const base = { source: "a.ctx.md", target: "x" };
  assert.equal(pillLabel({ status: "none" }, null), null);
  assert.equal(pillLabel({ status: "unknown" }, undefined), null);
  assert.equal(pillLabel(undefined, null), null);
  assert.equal(pillLabel({ status: "fresh", ...base, tokens: 1500 }, "a.ctx.md#x"), "x · 1.5k tok");
  assert.equal(pillLabel({ status: "stale", ...base, deltaTokens: 42 }, "a.ctx.md#x"), "x · stale (+42 tok)");
  assert.equal(pillLabel({ status: "error", ...base, notice: "n" }, "a.ctx.md#x"), "x · not injected");
  // The agent still holds an earlier slice when the server knows its sha, so the error is about that slice.
  assert.equal(pillLabel({ status: "error", ...base, injectedSha: "111", notice: "n" }, "a.ctx.md#x"), "x · slice error");
  assert.equal(pillLabel({ status: "disabled", ...base }, "a.ctx.md#x"), "x · auto-inject off");
  assert.equal(pillLabel({ status: "disabled", ...base }, null), null);
  // Nothing was injected while disabled, so the label follows the selection, not the target of the last open.
  assert.equal(pillLabel({ status: "disabled", ...base }, "a.ctx.md#y"), "y · auto-inject off");
  assert.equal(pillLabel({ status: "busy", ...base }, "a.ctx.md#x"), "x · busy");
  assert.equal(pillLabel({ status: "unknown" }, "a.ctx.md#y"), "y · applies next open");
  assert.equal(pillLabel({ status: "fresh", ...base, tokens: 1 }, "a.ctx.md#y"), "y · applies next open");
  assert.equal(pillLabel({ status: "fresh", ...base, tokens: 1 }, null), "x · removed next open");
});

test("selectSlice falls back to labels only when metadata omits the key", () => {
  const labels = { "sync-ctx.slice": "a.ctx.md#x" };
  const fresh = { status: "fresh" as const, source: "a.ctx.md", target: "x", tokens: 1500 };
  assert.equal(selectSlice({}, labels), "a.ctx.md#x");
  assert.equal(pillLabel(fresh, selectSlice({}, labels)), "x · 1.5k tok");
  assert.equal(selectSlice({ "sync-ctx.slice": "a.ctx.md#y" }, labels), "a.ctx.md#y");
  // The open hook rejects these rather than reading the label, so the pill must not show the label either.
  for (const present of ["", "nope", null, 3, undefined]) assert.equal(selectSlice({ "sync-ctx.slice": present }, labels), present);
  assert.equal(selectSlice({}), null);
  assert.equal(selectSlice({}, {}), null);
  assert.equal(selectSlice(Object.create(labels), Object.create(labels)), null);
});

test("deltaText lists added/changed/removed blocks with their text", () => {
  const s = {
    status: "stale" as const,
    source: "a.ctx.md",
    target: "x",
    injectedSha: "111",
    currentSha: "222",
    blocks: { added: [{ key: "body:New#0", tokens: 3, text: "new text\n" }], modified: [{ key: "body:Alpha#0", tokens: 2, text: "alpha changed" }], removed: ["body:Old#0"] },
  };
  assert.equal(
    deltaText(s),
    "[sync-ctx delta: a.ctx.md#x 111 -> 222]\nThese updates supersede the matching sections in the injected sync-ctx slice.\n\n## Added: body:New#0\n```\nnew text\n```\n\n## Changed: body:Alpha#0\n```\nalpha changed\n```\n\n## Removed: body:Old#0\n",
  );
  assert.equal(deltaText({ status: "fresh" }), "");
});

test("budget, cache and inject-size helpers", () => {
  assert.deepEqual(budgetState({ tokens: 120, budget: { soft: 100, hard: 200 } }), { label: "over soft 100", tone: "warn" });
  assert.deepEqual(budgetState({ tokens: 250, budget: { hard: 200 } }), { label: "over hard 200", tone: "over" });
  assert.equal(budgetState({ tokens: 1 }), null);
  assert.equal(cacheLabel({ sharedPrefixTokens: 800, cacheEligible: false }), "800 shared · below 1024 min");
  assert.deepEqual(parseInjectBytes(" 8192 "), { value: 8192 });
  assert.ok("error" in parseInjectBytes("12.5"));
  assert.ok("error" in parseInjectBytes("100"));
});

test("registry: ref-counted entries; composer workspace by identity, else a single visible workspace", () => {
  const r = createVisibleRegistry();
  const off1 = r.register({ workspaceId: "w1", agentId: "a1" });
  const off2 = r.register({ workspaceId: "w1", agentId: "a1" });
  r.register({ workspaceId: "w2", agentId: "a2" });
  assert.equal(r.snapshot().length, 2);
  off1();
  off1();
  assert.equal(r.snapshot().length, 2);
  const mine = {};
  assert.equal(resolveWorkspace(r.snapshot(), mine, (id) => (id === "a2" ? [mine] : [])), "w2");
  assert.equal(resolveWorkspace(r.snapshot(), {}, () => []), null);
  off2();
  assert.equal(resolveWorkspace(r.snapshot(), {}, () => []), "w2");
});
