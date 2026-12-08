import { describe, expect, test } from "bun:test";
import {
  expandImportMetaGlobs,
  extractImportMetaGlobs,
  importMetaGlobBases,
  rewriteAstroGlobs,
} from "@pletivo/core/import-meta-glob";

describe("import.meta.glob, compiled", () => {
  test("a call becomes a placeholder that keeps its literal arguments", () => {
    const { code, globs } = extractImportMetaGlobs(
      `const all = import.meta.glob(["/src/a/*.ts", "!/src/a/skip.ts"], { eager: true, import: "default" });\n`,
      "src/lib/x.ts",
    );
    expect(code).toBe("const all = __pletivo_import_meta_glob_0__;\n");
    expect(globs).toEqual([{
      placeholder: "__pletivo_import_meta_glob_0__",
      patterns: ["/src/a/*.ts", "!/src/a/skip.ts"],
      eager: true,
      importName: "default",
      query: null,
    }]);
  });

  test("code without a call is left untouched", () => {
    const source = `export const meta = import.meta.url;\n`;
    expect(extractImportMetaGlobs(source, "src/x.ts")).toEqual({ code: source, globs: [] });
  });

  test("a pattern that is not a literal is refused by name", () => {
    expect(() => extractImportMetaGlobs(`import.meta.glob(pattern);\n`, "src/x.ts")).toThrow(
      /src\/x\.ts.*import\.meta\.glob: the pattern must be a string literal/,
    );
    expect(() => extractImportMetaGlobs(`import.meta.glob("/a/*", { base: "/x" });\n`, "src/x.ts")).toThrow(
      /option "base"/,
    );
  });

  test("an eager glob imports each match and keys it the way it was written", () => {
    const { code, globs } = extractImportMetaGlobs(
      `export const abs = import.meta.glob("/src/data/*.ts", { eager: true });\n` +
        `export const rel = import.meta.glob("../data/*.ts", { eager: true, import: "default" });\n`,
      "src/lib/x.ts",
    );
    const expanded = expandImportMetaGlobs(code, globs, "src/lib/x.ts", ["src/data/b.ts", "src/data/a.ts", "src/lib/x.ts"]);
    expect(expanded.specifiers).toEqual(["../data/a.ts", "../data/b.ts", "../data/a.ts", "../data/b.ts"]);
    expect(expanded.code).toBe(
      `import * as __pletivo_glob_0_0 from "../data/a.ts";\n` +
        `import * as __pletivo_glob_0_1 from "../data/b.ts";\n` +
        `import * as __pletivo_glob_1_0 from "../data/a.ts";\n` +
        `import * as __pletivo_glob_1_1 from "../data/b.ts";\n` +
        `export const abs = {"/src/data/a.ts": __pletivo_glob_0_0, "/src/data/b.ts": __pletivo_glob_0_1};\n` +
        `export const rel = {"../data/a.ts": __pletivo_glob_1_0["default"], "../data/b.ts": __pletivo_glob_1_1["default"]};\n`,
    );
  });

  test("a lazy glob loads each match on demand, the importer and excluded files left out", () => {
    const { code, globs } = extractImportMetaGlobs(
      `export const pages = import.meta.glob(["./*.ts", "!./skip.ts"], { query: "?raw", import: "default" });\n`,
      "src/x.ts",
    );
    const expanded = expandImportMetaGlobs(code, globs, "src/x.ts", ["src/x.ts", "src/y.ts", "src/skip.ts", "src/.hidden.ts"]);
    expect(expanded.specifiers).toEqual(["./y.ts?raw"]);
    expect(expanded.code).toBe(
      `export const pages = {"./y.ts": () => import("./y.ts?raw").then((module) => module["default"])};\n`,
    );
  });

  test("a pattern without a root or relative prefix is refused", () => {
    const { code, globs } = extractImportMetaGlobs(`import.meta.glob("@/data/*.ts");\n`, "src/x.ts");
    expect(() => expandImportMetaGlobs(code, globs, "src/x.ts", [])).toThrow(/must start with "\/", "\.\/" or "\.\.\/"/);
  });
});

/** Where each match of `pattern` starts; the hosts pass only the ones that are code. */
function startsOf(code: string, pattern: RegExp): number[] {
  return [...code.matchAll(pattern)].map((match) => match.index);
}

describe("import.meta.glob, from the source as written", () => {
  test("a TypeScript call with type arguments and a cast is replaced, the types left around it", () => {
    const source =
      `type Mod = { default: number };\n` +
      `const mods = import.meta.glob<Mod>("./a/*.ts", { eager: true }) as Record<string, Mod>;\n`;
    const { code, globs } = extractImportMetaGlobs(source, "src/x.ts", startsOf(source, /import\.meta\.glob/g));
    expect(code).toBe(`type Mod = { default: number };\nconst mods = __pletivo_import_meta_glob_0__ as Record<string, Mod>;\n`);
    expect(globs.map(({ patterns, eager }) => ({ patterns, eager }))).toEqual([{ patterns: ["./a/*.ts"], eager: true }]);
  });

  test("arguments holding parentheses, commas and comments are read whole", () => {
    const source = `const x = import.meta.glob(["./(a)/*.md", "!./(a)/b,c.md"] /* ) */, { query: "?raw" });\n`;
    const { code, globs } = extractImportMetaGlobs(source, "src/x.ts", startsOf(source, /import\.meta\.glob/g));
    expect(code).toBe("const x = __pletivo_import_meta_glob_0__;\n");
    expect(globs[0]?.patterns).toEqual(["./(a)/*.md", "!./(a)/b,c.md"]);
    expect(globs[0]?.query).toBe("?raw");
  });

  test("a call whose arguments are not literals is refused by name", () => {
    const source = `const x = import.meta.glob(dir + "/*.md");\n`;
    expect(() => extractImportMetaGlobs(source, "src/x.ts", startsOf(source, /import\.meta\.glob/g))).toThrow(
      /src\/x\.ts.*the pattern must be a string literal/,
    );
  });
});

describe("Astro.glob", () => {
  test("becomes Astro.glob(import.meta.glob(p), () => p), as Astro's postprocess writes it", () => {
    const compiled = `const posts = await Astro2.glob("../posts/*.md");\nconst same = Astro.glob('./a/*.astro');\n`;
    const expected =
      `const posts = await Astro2.glob(import.meta.glob("../posts/*.md"), () => "../posts/*.md");\n` +
      `const same = Astro.glob(import.meta.glob('./a/*.astro'), () => './a/*.astro');\n`;
    expect(rewriteAstroGlobs(compiled, "src/pages/x.astro")).toBe(expected);
    expect(rewriteAstroGlobs(compiled, "src/pages/x.astro", startsOf(compiled, /Astro2?\.glob(?=\()/g))).toBe(expected);
  });

  test("code without a call, or another object's glob, is left alone", () => {
    const code = `const g = Astro.glob;\nconst h = other.glob("./x");\n`;
    expect(rewriteAstroGlobs(code, "src/pages/x.astro")).toBe(code);
  });
});

describe("importMetaGlobBases", () => {
  test("is the literal directory part of each included pattern, as a project path", () => {
    const { globs } = extractImportMetaGlobs(
      `import.meta.glob(["../posts/**/*.md", "/src/data/*.{ts,js}", "./one.ts", "!../posts/drafts/*.md"]);\n`,
      "src/pages/x.ts",
    );
    const [glob] = globs;
    if (glob === undefined) throw new Error("no glob");
    expect(importMetaGlobBases(glob, "src/pages/x.ts")).toEqual(["src/posts", "src/data", "src/pages"]);
  });
});
