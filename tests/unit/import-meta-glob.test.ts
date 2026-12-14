import { describe, expect, test } from "bun:test";
import {
  ASTRO_GLOB_PATTERN,
  expandImportMetaGlobs,
  extractImportMetaGlobs,
  IMPORT_META_GLOB_PATTERN,
  importMetaGlobBases,
  importMetaGlobDeepBases,
  importMetaGlobNamesDotEntry,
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
        `export const abs = /* #__PURE__ */ Object.assign({"/src/data/a.ts": __pletivo_glob_0_0, "/src/data/b.ts": __pletivo_glob_0_1});\n` +
        `export const rel = /* #__PURE__ */ Object.assign({"../data/a.ts": __pletivo_glob_1_0["default"], "../data/b.ts": __pletivo_glob_1_1["default"]});\n`,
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
      `export const pages = /* #__PURE__ */ Object.assign({"./y.ts": () => import("./y.ts?raw").then((module) => module["default"])});\n`,
    );
  });

  test("a pattern without a root or relative prefix is refused", () => {
    const { code, globs } = extractImportMetaGlobs(`import.meta.glob("@/data/*.ts");\n`, "src/x.ts");
    expect(() => expandImportMetaGlobs(code, globs, "src/x.ts", [])).toThrow(/must start with "\/", "\.\/" or "\.\.\/"/);
  });

  test("node_modules below a pattern's base is not matched, as Vite ignores it", () => {
    const { code, globs } = extractImportMetaGlobs(
      `export const a = import.meta.glob("/src/data/**/*.ts");\nexport const b = import.meta.glob("/node_modules/pkg/*.ts");\n`,
      "src/x.ts",
    );
    const files = ["src/data/a.ts", "src/data/node_modules/leak.ts", "node_modules/pkg/i.ts"];
    expect(expandImportMetaGlobs(code, globs, "src/x.ts", files).specifiers).toEqual(["./data/a.ts", "../node_modules/pkg/i.ts"]);
  });

  test("node_modules is ignored below the common base of all included patterns, as Vite does", () => {
    const { code, globs } = extractImportMetaGlobs(`import.meta.glob(["/node_modules/pkg/*.md", "/src/*.md"]);\n`, "src/x.ts");
    const files = ["node_modules/pkg/a.md", "src/b.md"];
    expect(expandImportMetaGlobs(code, globs, "src/x.ts", files).specifiers).toEqual(["./b.md"]);
  });

  test("a line without a semicolon before a bare call is not called with the expansion", () => {
    const { code, globs } = extractImportMetaGlobs(`const tag = String("x")\nimport.meta.glob("./*.ts", { eager: true })\nexport const out = tag;\n`, "src/x.ts");
    const expanded = expandImportMetaGlobs(code, globs, "src/x.ts", ["src/y.ts"]).code.replace(/^import .*\n/, "const __pletivo_glob_0_0 = 1;\n");
    const run = new Function(`${expanded.replace("export const out", "const out")}\nreturn out;`);
    expect(run()).toBe("x");
  });

  test("a call that is an arrow function's body still returns the object", () => {
    const { code, globs } = extractImportMetaGlobs(`export const load = () => import.meta.glob("./*.ts", { eager: true });\n`, "src/x.ts");
    const expanded = expandImportMetaGlobs(code, globs, "src/x.ts", ["src/y.ts"]).code.replace(/^import .*\n/, "const __pletivo_glob_0_0 = 1;\n");
    const run = new Function(`${expanded.replace("export const", "const")}\nreturn load();`);
    expect(run()).toEqual({ "./y.ts": 1 });
  });

  test("an included pattern climbing above the project root is refused by name", () => {
    const expand = (call: string) => {
      const { code, globs } = extractImportMetaGlobs(`${call};\n`, "src/pages/x.ts");
      return expandImportMetaGlobs(code, globs, "src/pages/x.ts", ["x/a.md", "src/pages/a.md"]).specifiers;
    };
    expect(() => expand(`import.meta.glob("../../../x/*.md")`)).toThrow(
      /src\/pages\/x\.ts.*"\.\.\/\.\.\/\.\.\/x\/\*\.md" leaves the project root/,
    );
    expect(() => expand(`import.meta.glob("/../outside/*.md")`)).toThrow(/"\/\.\.\/outside\/\*\.md" leaves the project root/);
    // An exclusion out there excludes nothing, as in Vite.
    expect(expand(`import.meta.glob(["./*.md", "!../../../x.md"])`)).toEqual(["./a.md"]);
  });

  test("keys are importer-relative only when every pattern is, and matches come in path order", () => {
    const files = ["src/z/y.ts", "src/b/x.ts"];
    const keysOf = (call: string) => {
      const { code, globs } = extractImportMetaGlobs(`export default ${call};\n`, "src/b/glob.ts");
      return [...expandImportMetaGlobs(code, globs, "src/b/glob.ts", files).code.matchAll(/"([^"]+)": \(\)/g)].map((m) => m[1]);
    };
    expect(keysOf(`import.meta.glob(["./*.ts", "/src/z/*.ts"])`)).toEqual(["/src/b/x.ts", "/src/z/y.ts"]);
    expect(keysOf(`import.meta.glob(["./x.ts", "../z/*.ts"])`)).toEqual(["./x.ts", "../z/y.ts"]);
    expect(keysOf(`import.meta.glob(["../z/*.ts", "!/src/z/none.ts"])`)).toEqual(["../z/y.ts"]);
  });

  test("character classes and extglobs match as Vite's picomatch matches them", () => {
    const { code, globs } = extractImportMetaGlobs(
      `export const a = import.meta.glob("../data/[ab].ts");\nexport const b = import.meta.glob("../data/@(c|d).ts");\n`,
      "src/lib/x.ts",
    );
    const files = ["src/data/a.ts", "src/data/b.ts", "src/data/c.ts", "src/data/d.ts", "src/data/ab.ts"];
    expect(expandImportMetaGlobs(code, globs, "src/lib/x.ts", files).specifiers).toEqual([
      "../data/a.ts",
      "../data/b.ts",
      "../data/c.ts",
      "../data/d.ts",
    ]);
  });

  test("a dot entry matches only where a pattern names it, as in Vite", () => {
    const expand = (call: string) => {
      const { code, globs } = extractImportMetaGlobs(`${call};\n`, "src/x.ts");
      const files = ["src/.hidden.ts", "src/y.ts", "src/.cfg/a.ts", "src/sub/.b.ts", "src/sub/c.ts"];
      return expandImportMetaGlobs(code, globs, "src/x.ts", files).specifiers;
    };
    expect(expand(`import.meta.glob("./.hidden.ts")`)).toEqual(["./.hidden.ts"]);
    expect(expand(`import.meta.glob("./.*.ts")`)).toEqual(["./.hidden.ts"]);
    expect(expand(`import.meta.glob("./.cfg/*.ts")`)).toEqual(["./.cfg/a.ts"]);
    expect(expand(`import.meta.glob("./**/*.ts")`)).toEqual(["./sub/c.ts", "./y.ts"]);
    expect(expand(`import.meta.glob(["./**/*.ts", "!./sub/*.ts"])`)).toEqual(["./y.ts"]);
  });

  test("a brace that spans directories names only the dot entries in its alternatives", () => {
    const names = (patterns: string[]) => {
      const entered = importMetaGlobNamesDotEntry({ patterns }, "src/x.ts");
      return [".storybook", ".git", ".cache", ".x", ".hidden.ts"].filter(entered);
    };
    expect(names(["/{.storybook/preview,src/x}.ts"])).toEqual([".storybook"]);
    expect(names(["./{sub/{.x,lib},a}/*.ts"])).toEqual([".x"]);
    expect(names(["./{a/b,.*}/*.ts"])).toEqual([".storybook", ".git", ".cache", ".x", ".hidden.ts"]);
    // A comma in a bracket class splits no alternatives, so such a pattern enters every dot entry.
    expect(names(["./{x/[,.]x,y}/*.ts"])).toContain(".x");
    expect(names(["./{x,y/}/*.ts"])).toEqual([]);
  });

  test("legacy as: raw and url give the default export, import: * the whole module", () => {
    const optionsOf = (options: string) => {
      const [glob] = extractImportMetaGlobs(`import.meta.glob("./*.txt", ${options});\n`, "src/x.ts").globs;
      return { importName: glob?.importName, query: glob?.query };
    };
    expect(optionsOf(`{ as: "raw" }`)).toEqual({ importName: "default", query: "?raw" });
    expect(optionsOf(`{ as: "url", import: "*" }`)).toEqual({ importName: null, query: "?url" });
    expect(optionsOf(`{ as: "worker" }`)).toEqual({ importName: null, query: "?worker" });
    expect(optionsOf(`{ import: "*" }`)).toEqual({ importName: null, query: null });
    expect(() => optionsOf(`{ as: "raw", query: "?raw" }`)).toThrow(/"as" and "query" cannot be used together/);
    expect(() => optionsOf(`{ as: "raw", import: "setup" }`)).toThrow(/"import" can only be "default" or "\*"/);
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

  test("options and patterns written with as const are read, as TypeScript compiles them away", () => {
    const source =
      `const a = import.meta.glob("./a/*.ts", { eager: true } as const);\n` +
      `const b = import.meta.glob(["./b/*.ts"] as const, { import: "default" as const, query: "?raw" });\n`;
    const { code, globs } = extractImportMetaGlobs(source, "src/x.ts", startsOf(source, IMPORT_META_GLOB_PATTERN));
    expect(code).toBe("const a = __pletivo_import_meta_glob_0__;\nconst b = __pletivo_import_meta_glob_1__;\n");
    expect(globs.map(({ patterns, eager, importName, query }) => ({ patterns, eager, importName, query }))).toEqual([
      { patterns: ["./a/*.ts"], eager: true, importName: null, query: null },
      { patterns: ["./b/*.ts"], eager: false, importName: "default", query: "?raw" },
    ]);
  });

  test("a comment between as and const is TypeScript too", () => {
    const source = `const a = import.meta.glob("./a/*.ts", { eager: true } as /* frozen */ const);\nconst b = import.meta.glob("./b/*.ts", { eager: true } as // frozen\n  const);\n`;
    const { code, globs } = extractImportMetaGlobs(source, "src/x.ts", startsOf(source, IMPORT_META_GLOB_PATTERN));
    expect(code).toBe("const a = __pletivo_import_meta_glob_0__;\nconst b = __pletivo_import_meta_glob_1__;\n");
    expect(globs.map(({ eager }) => eager)).toEqual([true, true]);
  });

  test("as const inside a string or a comment is not touched", () => {
    const source = `const a = import.meta.glob("./as const/*.ts" /* as const */, { query: "?as const" });\n`;
    const { globs } = extractImportMetaGlobs(source, "src/x.ts", startsOf(source, IMPORT_META_GLOB_PATTERN));
    expect(globs[0]?.patterns).toEqual(["./as const/*.ts"]);
    expect(globs[0]?.query).toBe("?as const");
  });

  test("arguments holding parentheses, commas and comments are read whole", () => {
    const source = `const x = import.meta.glob(["./(a)/*.md", "!./(a)/b,c.md"] /* ) */, { query: "?raw" });\n`;
    const { code, globs } = extractImportMetaGlobs(source, "src/x.ts", startsOf(source, /import\.meta\.glob/g));
    expect(code).toBe("const x = __pletivo_import_meta_glob_0__;\n");
    expect(globs[0]?.patterns).toEqual(["./(a)/*.md", "!./(a)/b,c.md"]);
    expect(globs[0]?.query).toBe("?raw");
  });

  test("a mention that is not a call is left alone, as Vite leaves it", () => {
    const source = `export const supported = typeof import.meta.glob === "function";\n`;
    expect(extractImportMetaGlobs(source, "src/x.ts", startsOf(source, IMPORT_META_GLOB_PATTERN))).toEqual({ code: source, globs: [] });
  });

  test("a comment between the callee and its arguments is skipped", () => {
    const source = `const x = import.meta.glob /* typed below */ <Mod>\n  // matches\n  ("./a/*.ts");\n`;
    const { code } = extractImportMetaGlobs(source, "src/x.ts", startsOf(source, IMPORT_META_GLOB_PATTERN));
    expect(code).toBe("const x = __pletivo_import_meta_glob_0__;\n");
    const crOnly = `const x = import.meta.glob // matches\r("./a/*.ts");\r`;
    expect(extractImportMetaGlobs(crOnly, "src/x.ts", startsOf(crOnly, IMPORT_META_GLOB_PATTERN)).code).toBe(
      "const x = __pletivo_import_meta_glob_0__;\r",
    );
  });

  test("a comment inside the type arguments is skipped, and type arguments that do not close are named", () => {
    const source = `const x = import.meta.glob<{ /* it's > */ a: 1 }>("./a/*.ts");\n`;
    expect(extractImportMetaGlobs(source, "src/x.ts", startsOf(source, IMPORT_META_GLOB_PATTERN)).code).toBe(
      "const x = __pletivo_import_meta_glob_0__;\n",
    );
    const unclosed = `const x = import.meta.glob<{ a: "1 }>("./a/*.ts");\n`;
    expect(() => extractImportMetaGlobs(unclosed, "src/x.ts", startsOf(unclosed, IMPORT_META_GLOB_PATTERN))).toThrow(
      /src\/x\.ts.*its type arguments could not be read/,
    );
  });

  test("a string holding > inside the type arguments does not end them", () => {
    const source = `const x = import.meta.glob<{ op: "a>b" }>("./a/*.ts");\n`;
    const { code, globs } = extractImportMetaGlobs(source, "src/x.ts", startsOf(source, IMPORT_META_GLOB_PATTERN));
    expect(code).toBe("const x = __pletivo_import_meta_glob_0__;\n");
    expect(globs[0]?.patterns).toEqual(["./a/*.ts"]);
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
    expect(rewriteAstroGlobs(code, "src/pages/x.astro", startsOf(code, ASTRO_GLOB_PATTERN))).toBe(code);
  });

  test("a call with type arguments, as Astro's docs write it, is rewritten in the source as written", () => {
    const source = `const posts = await Astro.glob<{ frontmatter: { title: string } }>("../posts/*.md");\n`;
    expect(rewriteAstroGlobs(source, "src/pages/x.astro", startsOf(source, ASTRO_GLOB_PATTERN))).toBe(
      `const posts = await Astro.glob<{ frontmatter: { title: string } }>(import.meta.glob("../posts/*.md"), () => "../posts/*.md");\n`,
    );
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

describe("importMetaGlobDeepBases", () => {
  test("is the base of each pattern that can match below it", () => {
    const { globs } = extractImportMetaGlobs(
      `import.meta.glob(["/*.json", "/data/**/*.md", "/src/{a/b,c}.ts", "/lib/*/x.ts", "!/x/**/*.ts"]);\n`,
      "src/pages/x.ts",
    );
    const [glob] = globs;
    if (glob === undefined) throw new Error("no glob");
    expect(importMetaGlobDeepBases(glob, "src/pages/x.ts")).toEqual(["data", "src", "lib"]);
  });
});
