import assert from "node:assert/strict";
import test from "node:test";
import { SyncCtxService } from "../server/service";
import { bytes, makeWorkspace } from "./helpers";

// `requires.b: [c]` pulls every block tagged c into target b, so tagging the first block with b also moves the second block.
const REQUIRES = `---
targets: [a, b, c]
requires:
  b: [c]
---
<!-- @sync: a -->
## One
one
<!-- @end -->

<!-- @sync: c -->
## Two
two
<!-- @end -->
`;

test("Q11: an edit that also moves another block is refused without writing, and applies with allowSideEffects", async () => {
  const f = makeWorkspace(REQUIRES);
  const svc = new SyncCtxService();
  const source = "docs/team.ctx.md";
  try {
    const before = bytes(f.src);
    const ins = await svc.inspect(f.resolver, { workspaceId: "ws1", source });
    const first = ins.directives[0]!;
    const request = { workspaceId: "ws1", source, expectSha: ins.rawSha, line: first.openLine, expectRaw: first.raw, tag: "b", enabled: true };

    const refused = await svc.toggleBlockTag(f.resolver, request);
    assert.equal(refused.status, "side-effects");
    assert.deepEqual(
      refused.status === "side-effects" ? refused.affected.map((a) => ({ openLine: a.openLine, added: a.added, removed: a.removed })) : [],
      [{ openLine: 11, added: ["b"], removed: [] }],
    );
    assert.deepEqual(bytes(f.src), before);

    const applied = await svc.toggleBlockTag(f.resolver, { ...request, allowSideEffects: true });
    assert.equal(applied.status, "ok");
    assert.notDeepEqual(bytes(f.src), before);
    const after = await svc.inspect(f.resolver, { workspaceId: "ws1", source });
    assert.deepEqual(after.directives.map((d) => d.targets), [["a", "b"], ["b", "c"]]);
  } finally {
    f.cleanup();
  }
});
