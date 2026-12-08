import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { expandGlobs, globMatches } from "../../packages/pletivo/src/import-meta-glob";

let root = "";

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "pletivo-glob-bun-"));
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

async function write(rel: string, content = "export default 1;\n"): Promise<string> {
  const abs = path.join(root, rel);
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, content);
  return abs;
}

describe("import.meta.glob on the Bun host, over the files on disk", () => {
  test("character classes and dot entries a pattern names are listed, as Vite lists them", async () => {
    for (const file of ["data/a.ts", "data/b.ts", "data/c.ts", "data/.hidden.ts", "data/.cfg/d.ts", "data/sub/e.ts"]) {
      await write(file);
    }
    const importer = await write(
      "src/x.ts",
      `export const picked = import.meta.glob(["../data/[ab].ts", "../data/.hidden.ts", "../data/.cfg/*.ts"]);\n` +
        `export const all = import.meta.glob("/data/**/*.ts");\n`,
    );
    const globbed = expandGlobs(await Bun.file(importer).text(), importer, "ts", root, false);
    expect(globbed?.specifiers).toEqual([
      "../data/.cfg/d.ts",
      "../data/.hidden.ts",
      "../data/a.ts",
      "../data/b.ts",
      "../data/a.ts",
      "../data/b.ts",
      "../data/c.ts",
      "../data/sub/e.ts",
    ]);
    expect(globbed?.patterns).toEqual([["../data/[ab].ts", "../data/.hidden.ts", "../data/.cfg/*.ts"], ["/data/**/*.ts"]]);
  });

  test("a dot entry named inside a brace that spans directories is listed", async () => {
    for (const file of ["data/.cfg/d.ts", "data/lib/j.ts", "data/sub/.x/f.ts", "data/.other/o.ts"]) await write(file);
    const importer = await write(
      "src/x.ts",
      `export const a = import.meta.glob("../data/{.cfg/d,lib/j}.ts");\nexport const b = import.meta.glob("../data/{sub/.x,lib}/*.ts");\n`,
    );
    const globbed = expandGlobs(await Bun.file(importer).text(), importer, "ts", root, false);
    expect(globbed?.specifiers).toEqual(["../data/.cfg/d.ts", "../data/lib/j.ts", "../data/lib/j.ts", "../data/sub/.x/f.ts"]);
  });

  test("options written with as const in TypeScript expand", async () => {
    await write("src/notes/a.ts");
    const importer = await write(
      "src/x.ts",
      `export const notes = import.meta.glob("./notes/*.ts", { eager: true, import: "default" } as const);\n`,
    );
    const globbed = expandGlobs(await Bun.file(importer).text(), importer, "ts", root, false);
    expect(globbed?.code).toContain(`import * as __pletivo_glob_0_0 from "./notes/a.ts";`);
    expect(globbed?.code).toContain(`Object.assign({"./notes/a.ts": __pletivo_glob_0_0["default"]})`);
  });

  test("a root-based glob's matches are the files it names, not the whole tree", async () => {
    const a = await write("a.json", "{}");
    await write("node_modules/pkg/b.json", "{}");
    await write(".git/c.json", "{}");
    await write("dist/d.json", "{}");
    const importer = await write("src/x.ts", "");
    expect(globMatches(root, importer, ["/*.json"])).toEqual([a]);
  });
});
