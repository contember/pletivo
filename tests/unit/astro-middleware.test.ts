import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "fs/promises";
import os from "os";
import path from "path";
import { projectMiddleware } from "../../packages/pletivo/src/astro-host/middleware";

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
