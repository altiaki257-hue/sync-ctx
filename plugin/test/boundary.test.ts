import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { stripComments } from "./strip";

const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
const plugin = path.resolve(here, "..");
const files = (dir: string): string[] =>
  readdirSync(path.join(plugin, dir)).flatMap((n) => {
    const p = path.join(dir, n);
    return statSync(path.join(plugin, p)).isDirectory() ? files(p) : [p];
  });
const read = (p: string) => readFileSync(path.join(plugin, p), "utf8");
const importsOf = (src: string) => [...src.matchAll(/(?:from|import)\s*\(?\s*["']([^"']+)["']/g)].map((m) => m[1]!);

test("A10 boundary: no forked parsing, no React in server, shared imports only zod and the SDK", () => {
  const all = [...files("server"), ...files("shared"), ...(existsSync(path.join(plugin, "client")) ? files("client") : [])].filter((p) => /\.tsx?$/.test(p));
  for (const p of [...all, "index.server.ts", "index.client.tsx"]) {
    const s = stripComments(read(p));
    assert.ok(!/@(sync|end|preamble)\b/.test(s), `${p}: directive syntax`);
    assert.ok(!/FenceTracker/.test(s), `${p}: FenceTracker`);
  }
  for (const p of [...files("server"), "index.server.ts"]) {
    for (const spec of importsOf(read(p))) assert.ok(!/^react(-native)?($|\/)/.test(spec) && !spec.includes("/client"), `${p} imports ${spec}`);
  }
  for (const p of files("shared")) {
    for (const spec of importsOf(read(p))) assert.ok(spec === "zod" || spec === "@getpaseo/plugin", `${p} imports ${spec}`);
  }
  const rootCode = readdirSync(plugin).filter((n) => /\.(ts|tsx|js|mjs)$/.test(n));
  assert.deepEqual(rootCode.sort(), ["index.client.tsx", "index.server.ts"]);
});
