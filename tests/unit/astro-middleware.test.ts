import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "fs/promises";
import os from "os";
import path from "path";
import { middlewareEntrypoints, projectMiddleware } from "../../packages/pletivo/src/astro-host/middleware";
import type { AddedMiddleware } from "../../packages/pletivo/src/astro-host/runner";

let root = "";

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "pletivo-middleware-"));
  await fs.mkdir(path.join(root, "src/middleware"), { recursive: true });
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

async function write(rel: string): Promise<void> {
  await fs.writeFile(path.join(root, rel), "export const onRequest = (_c, next) => next();\n");
}

function found(): string[] {
  return projectMiddleware(root, "src", []).map((entry) => entry.source);
}

test("finds src/middleware with the extensions Astro resolves it with, in Vite's order", async () => {
  await write("src/middleware.tsx");
  expect(found()).toEqual(["src/middleware.tsx"]);
  await write("src/middleware.ts");
  expect(found()).toEqual(["src/middleware.ts"]);
  // Astro runs the .js one when both are there.
  await write("src/middleware.js");
  expect(found()).toEqual(["src/middleware.js"]);
});

test("orders every pair as Vite does: .mjs, .js, .mts, .ts, .jsx, .tsx", async () => {
  await write("src/middleware.tsx");
  await write("src/middleware.jsx");
  expect(found()).toEqual(["src/middleware.jsx"]);
  await write("src/middleware.mts");
  expect(found()).toEqual(["src/middleware.mts"]);
  await write("src/middleware.mjs");
  expect(found()).toEqual(["src/middleware.mjs"]);
});

test("finds src/middleware/index, after src/middleware.*", async () => {
  await write("src/middleware/index.jsx");
  expect(found()).toEqual(["src/middleware/index.jsx"]);
  await write("src/middleware.mts");
  expect(found()).toEqual(["src/middleware.mts"]);
});

test("ignores what Astro ignores: .cjs and .cts, and a middleware directory without an index", async () => {
  await write("src/middleware.cjs");
  await write("src/middleware.cts");
  await write("src/middleware/other.ts");
  expect(found()).toEqual([]);
});

test("names nothing outside an Astro project", async () => {
  await write("src/middleware.ts");
  expect(projectMiddleware(root, "src", null)).toEqual([]);
});

test("lists the middleware for the cache key in the order it runs: pre entries, src/middleware, post entries", async () => {
  await write("src/middleware.ts");
  await write("post.mjs");
  await write("pre.mjs");
  const added: AddedMiddleware[] = [
    { integration: "a", entrypoint: path.join(root, "post.mjs"), order: "post" },
    { integration: "b", entrypoint: path.join(root, "pre.mjs"), order: "pre" },
  ];
  expect(middlewareEntrypoints(root, "src", added)).toEqual([
    path.join(root, "pre.mjs"),
    path.join(root, "src/middleware.ts"),
    path.join(root, "post.mjs"),
  ]);
});
