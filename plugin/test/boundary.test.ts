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

const CLIENT_ALLOWED = new Set(["@getpaseo/plugin", "@getpaseo/plugin/client", "@getpaseo/plugin/client/ui", "react", "react-native", "@tanstack/react-query", "zod"]);
const clientFiles = () => [...files("client").filter((p) => /\.tsx?$/.test(p)), "index.client.tsx"];

test("A10 client boundary: only the Paseo client allowlist, ../shared and sibling client modules", () => {
  for (const p of clientFiles()) {
    const inClient = p !== "index.client.tsx";
    for (const spec of importsOf(read(p))) {
      const ok = CLIENT_ALLOWED.has(spec) || (inClient ? /^\.\.\/shared\/[\w-]+$|^\.\/[\w-]+$/.test(spec) : /^\.\/(client|shared)\/[\w-]+$/.test(spec));
      assert.ok(ok, `${p} imports ${spec}`);
    }
  }
});

test("A10 client boundary: no DOM globals, HTML tags, className or onClick", () => {
  // Same pattern as the manual audit; `<[a-z]+[ >]` catches lowercase JSX intrinsics such as <div>.
  const dom = /document\.|window\.|localStorage|navigator\.|<[a-z]+[ >]|className=|onClick=/;
  for (const p of clientFiles()) {
    const lines = stripComments(read(p)).split("\n");
    lines.forEach((line, i) => assert.ok(!dom.test(line), `${p}:${i + 1}: ${line.trim()}`));
  }
});
