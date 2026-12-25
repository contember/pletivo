import { afterAll, beforeAll, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { packageImportFile } from "../../packages/pletivo/src/dev-imports";

let root = "";
let importer = "";

beforeAll(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "pletivo-dev-imports-")));
  const files = {
    "package.json": JSON.stringify({
      name: "own-name",
      type: "module",
      exports: "./index.ts",
      imports: { "#lib/*": "./src/lib/*.ts", "#ui": "own-name", "#by-condition": { bun: "./index.ts", default: "own-name" } },
    }),
    "index.ts": "export {};\n",
    "src/lib/label.ts": "export {};\n",
  };
  for (const [file, source] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), source);
  }
  importer = path.join(root, "src/pages/index.astro");
  await fs.mkdir(path.dirname(importer), { recursive: true });
});

afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

test("names the file of the importer's own package", () => {
  expect(packageImportFile("#lib/label", importer)).toBe(path.join(root, "src/lib/label.ts"));
  expect(packageImportFile("#by-condition", importer)).toBe(path.join(root, "index.ts"));
});

test("leaves an import mapped to a package, though its path has no node_modules", () => {
  // The package is found by its own name here, as a linked one is: outside any node_modules.
  expect(Bun.resolveSync("#ui", path.dirname(importer))).toBe(path.join(root, "index.ts"));
  expect(packageImportFile("#ui", importer)).toBeNull();
});

test("leaves an import the map does not answer", () => {
  expect(packageImportFile("#lib/missing", importer)).toBeNull();
  expect(packageImportFile("#other", importer)).toBeNull();
});
