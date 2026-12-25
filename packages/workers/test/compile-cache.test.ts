/**
 * The per-file compile cache: that a warm compile is the same complete result, and that each
 * effect the entry has to carry by hand survives a hit.
 *
 * Every one of those effects fails silently — a missing `import.meta.env` global throws
 * at frontmatter, a dropped `astro:env` name stops the isolate booting, a lost `<style>`
 * renders an unstyled page with no error at all — so each gets its own test rather than
 * riding on the complete-result comparison that would also catch it.
 */

import { describe, expect, test } from "bun:test";
import path from "node:path";
import type {
  ParseOptions,
  ParseResult,
  TransformOptions,
  TransformResult,
} from "@astrojs/compiler/types";
import { createAstroCompiler, type AstroCompiler } from "../src/astro-compiler.ts";
import { COMPILED_FILE_FORMAT, createCompileCache, type CompileCache, type CompiledFile } from "../src/compile-cache.ts";
import { compileProject, type CompiledProject } from "../src/compile-project.ts";
import { compileCached } from "../src/compile/compile-file.ts";
import type { ProjectFiles } from "../src/project-store.ts";
import type { SourceModule } from "../src/compile/source-module.ts";
import { createProjectAssetsView } from "../src/content-files.ts";
import { IMPORT_META_ENV_GLOBAL } from "../src/env.ts";
import { astroWasmModule } from "./astro-wasm.ts";
import { codeOf, importsOf, stylesheetsOf, stylesOf } from "./compiled.ts";

const compiler = createAstroCompiler(await astroWasmModule());

/** The real compiler, with the filename of every `transform` recorded. */
function countingCompiler(): { compiler: AstroCompiler; transformed: string[] } {
  const transformed: string[] = [];
  return {
    transformed,
    compiler: {
      transform(source: string, options?: TransformOptions): Promise<TransformResult> {
        transformed.push(options?.filename ?? "");
        return compiler.transform(source, options);
      },
      // `classifyStyles` calls this; only `transform` is counted, so a style pass
      // cannot be mistaken for a recompile.
      parse(source: string, options?: ParseOptions): Promise<ParseResult> {
        return compiler.parse(source, options);
      },
    },
  };
}

/** A 4×4 PNG. Real bytes, so the header `assetInfo` reads is real. */
const PNG_4x4 = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAYAAACp8Z5+AAAAFElEQVR4nGP8z4A" +
      "AjEwMDAwMDAwMDAAOKgIBIfBvXQAAAABJRU5ErkJggg==",
  ),
  (character) => character.charCodeAt(0),
);

const PAGE = "src/pages/index.astro";

/**
 * One page reaching every branch of the per-file compile: `.astro` with a scoped and an
 * `is:global` block, `.tsx`, `.ts`, `.js`, `.css`, a `?url` import, an imported `.png`,
 * `astro:env/server`, `import.meta.env`, and the content API.
 */
const PROJECT = new Map<string, string>([
  [
    PAGE,
    `---
import Layout from "../components/Layout.astro";
import Card from "../components/Card.tsx";
import { TITLE } from "../lib/data.ts";
import { NAME } from "../lib/name.js";
import "../styles/site.css";
import formUrl from "../scripts/form.js?url";
import logo from "../assets/logo.png";
import { API_TOKEN } from "astro:env/server";
import { getCollection } from "astro:content";
const posts = await getCollection("posts");
const where = import.meta.env.SITE;
---
<Layout title={TITLE}>
  <Card name={NAME} />
  <img src={logo.src} alt="logo" />
  <a href={formUrl}>{where}{API_TOKEN}{posts.length}</a>
</Layout>
<style>a { color: rebeccapurple; }</style>
<style is:global>body { margin: 0; }</style>
`,
  ],
  [
    "src/components/Layout.astro",
    `---
export interface Props { title: string }
const { title } = Astro.props;
---
<html><head><title>{title}</title></head><body><slot /></body></html>
<style>body { background: white; }</style>
`,
  ],
  [
    "src/components/Card.tsx",
    `export default function Card({ name }: { name: string }) {
  return <div class="card">{name}</div>;
}
`,
  ],
  ["src/lib/data.ts", `export const TITLE: string = "everything";\n`],
  ["src/lib/name.js", `export const NAME = "pletivo";\n`],
  ["src/styles/site.css", `.site { color: blue; }\n`],
  ["src/scripts/form.js", `console.log("form");\n`],
  [
    "src/content.config.ts",
    `import { defineCollection, z } from "astro:content";
export const collections = {
  posts: defineCollection({ schema: z.object({ title: z.string() }) }),
};
`,
  ],
]);

const ASSETS = new Map([["src/assets/logo.png", PNG_4x4]]);
const ASSET_VIEW = createProjectAssetsView(ASSETS);

function build(
  files: ReadonlyMap<string, string>,
  cache?: ReturnType<typeof createCompileCache>,
  built: AstroCompiler = compiler,
): Promise<CompiledProject> {
  return compileProject({
    files,
    entries: [PAGE],
    assets: ASSET_VIEW,
    srcDir: "src",
    compiler: built,
    cache,
  });
}

/** A file's source, made equal to the original but not the same object. */
function copyOf(source: string): string {
  return (" " + source).slice(1);
}

/** No `<style>` here `@import`s a project file. */
const NO_FILES: ProjectFiles = new Map<string, string>();

describe("a warm cache", () => {
  test("produces the identical compiled project", async () => {
    const cache = createCompileCache();
    const cold = await build(PROJECT, cache);
    const warm = await build(PROJECT, cache);

    expect(warm).toEqual(cold);
  });

  test("recompiles only the file that changed", async () => {
    const cache = createCompileCache();
    const counting = countingCompiler();

    await build(PROJECT, cache, counting.compiler);
    expect(counting.transformed).toEqual([PAGE, "src/components/Layout.astro"]);

    counting.transformed.length = 0;
    await build(PROJECT, cache, counting.compiler);
    expect(counting.transformed).toEqual([]);

    // One edit, and the page that imports it is *not* recompiled: its own bytes did
    // not move, and nothing in an entry depends on what it imports.
    const edited = new Map(PROJECT);
    edited.set("src/components/Layout.astro", `<html><body><slot /></body></html>\n`);
    counting.transformed.length = 0;
    await build(edited, cache, counting.compiler);
    expect(counting.transformed).toEqual(["src/components/Layout.astro"]);
  });

  test("recompiles a component when a stylesheet its <style> @imports changes, and only then", async () => {
    const files = new Map([
      ["src/pages/a.astro", `<p class="a">a</p>\n<style>@import "../styles/a.css";</style>\n`],
      ["src/styles/a.css", ".a { color: red; }\n"],
    ]);
    const cache = createCompileCache();
    const counting = countingCompiler();
    const options = { assets: ASSET_VIEW, srcDir: "src", compiler: counting.compiler, cache, entries: ["src/pages/a.astro"] };

    const cold = await compileProject({ ...options, files });
    expect(stylesOf(cold, "src/pages/a.astro")?.blocks[0].css).toBe(".a:where(.astro-7hbabigb){color:red}");
    await compileProject({ ...options, files: new Map(files) });
    expect(counting.transformed).toEqual(["src/pages/a.astro"]);

    const edited = new Map(files);
    edited.set("src/styles/a.css", ".a { color: blue; }\n");
    const warm = await compileProject({ ...options, files: edited });
    expect(counting.transformed).toEqual(["src/pages/a.astro", "src/pages/a.astro"]);
    expect(stylesOf(warm, "src/pages/a.astro")?.blocks[0].css).toBe(".a:where(.astro-7hbabigb){color:blue}");
  });

  test("recompiles a component once a stylesheet its <style> @imports appears", async () => {
    const files = new Map([["src/pages/a.astro", `<p class="a">a</p>\n<style>@import "../styles/a.css";</style>\n`]]);
    const cache = createCompileCache();
    const options = { assets: ASSET_VIEW, srcDir: "src", compiler, cache, entries: ["src/pages/a.astro"] };

    const before = await compileProject({ ...options, files });
    expect(stylesOf(before, "src/pages/a.astro")?.blocks[0].css).toBe('@import"../styles/a.css";');

    const added = new Map(files);
    added.set("src/styles/a.css", ".a { color: red; }\n");
    const after = await compileProject({ ...options, files: added });
    expect(stylesOf(after, "src/pages/a.astro")?.blocks[0].css).toBe(".a:where(.astro-7hbabigb){color:red}");
  });

  test("recompiles a component when package.json maps its <style>'s #… @import to another file", async () => {
    const manifest = (theme: string) => JSON.stringify({ imports: { "#theme": `./src/styles/${theme}.css` } });
    const files = new Map([
      ["package.json", manifest("red")],
      ["src/pages/a.astro", `<p class="a">a</p>\n<style>@import "#theme";</style>\n`],
      ["src/styles/red.css", ".a { color: red; }\n"],
      ["src/styles/blue.css", ".a { color: blue; }\n"],
    ]);
    const options = { assets: ASSET_VIEW, srcDir: "src", compiler, cache: createCompileCache(), entries: ["src/pages/a.astro"] };

    const before = await compileProject({ ...options, files });
    expect(stylesOf(before, "src/pages/a.astro")?.blocks[0].css).toBe(".a:where(.astro-7hbabigb){color:red}");
    const after = await compileProject({ ...options, files: new Map(files).set("package.json", manifest("blue")) });
    expect(stylesOf(after, "src/pages/a.astro")?.blocks[0].css).toBe(".a:where(.astro-7hbabigb){color:blue}");
  });

  test("resolves an extensionless <style> @import to the .css file, not a module", async () => {
    const files = new Map([
      ["src/pages/a.astro", `<p class="a">a</p>\n<style>@import "../styles/theme";</style>\n`],
      ["src/styles/theme.ts", `export const theme = { color: "red" };\n`],
      ["src/styles/theme.css", ".a { color: red; }\n"],
    ]);
    const compiled = await compileProject({ files, assets: ASSET_VIEW, srcDir: "src", compiler, entries: ["src/pages/a.astro"] });
    expect(stylesOf(compiled, "src/pages/a.astro")?.blocks[0].css).toBe(".a:where(.astro-7hbabigb){color:red}");
  });

  test("does not reuse the same text at a different path", async () => {
    // The compiler's scope hash is a function of the filename, so one entry serving two
    // paths would give both components one scope and leak their styles into each other.
    const source = `<p>x</p>\n<style>p { color: red; }</style>\n`;
    const files = new Map([
      ["src/pages/a.astro", source],
      ["src/pages/b.astro", source],
    ]);
    const cache = createCompileCache();
    const counting = countingCompiler();
    const options = { files, assets: ASSET_VIEW, srcDir: "src", compiler: counting.compiler, cache };

    const a = await compileProject({ ...options, entries: ["src/pages/a.astro"] });
    const b = await compileProject({ ...options, entries: ["src/pages/b.astro"] });

    expect(counting.transformed).toEqual(["src/pages/a.astro", "src/pages/b.astro"]);
    expect(stylesOf(a, "src/pages/a.astro")?.scope).not.toBe(
      stylesOf(b, "src/pages/b.astro")?.scope,
    );
  });

  test("hits on an equal string that is not the identical one", async () => {
    // `===` on strings is JavaScript value equality; the identity a revision gate hands
    // back is the fast path, not the check. So a store that re-reads unchanged bytes
    // still hits — it pays a comparison instead of a pointer, which is the whole reason
    // hashing was not needed.
    const cache = createCompileCache();
    const counting = countingCompiler();
    const cold = await build(PROJECT, cache, counting.compiler);

    const copied = new Map<string, string>();
    for (const [file, source] of PROJECT) copied.set(file, copyOf(source));
    counting.transformed.length = 0;
    const warm = await build(copied, cache, counting.compiler);

    expect(counting.transformed).toEqual([]);
    expect(warm).toEqual(cold);
  });
});

describe("what a cache entry has to carry", () => {
  /** One cold compile and one warm one, through the same cache. */
  async function twice(): Promise<{ cold: CompiledProject; warm: CompiledProject }> {
    const cache = createCompileCache();
    return { cold: await build(PROJECT, cache), warm: await build(PROJECT, cache) };
  }

  test("import.meta.env survives, so the entry still installs the global", async () => {
    const { warm } = await twice();
    // Missed on a hit, the page would throw at frontmatter with the substitution still
    // in the module and nothing answering it.
    expect(warm.program.requirements.importMetaEnv).toBe(true);
    expect(codeOf(warm, PAGE)).toContain(
      `globalThis.${IMPORT_META_ENV_GLOBAL}`,
    );
  });

  test("the astro:env names survive, so the generated module still exports them", async () => {
    const { warm } = await twice();
    // A dropped name is `SyntaxError: does not provide an export named 'API_TOKEN'`,
    // and the isolate refuses to start.
    expect(warm.program.requirements.env).toEqual({ client: null, server: ["API_TOKEN"] });
  });

  test("the <style> blocks survive, scope included", async () => {
    const { cold, warm } = await twice();
    const scope = stylesOf(warm, PAGE)?.scope;

    expect(stylesOf(warm, PAGE)?.blocks).toEqual([
      { global: false, css: `a:where(.astro-${scope}){color:rebeccapurple}` },
      { global: true, css: "body { margin: 0; }" },
    ]);
    expect(stylesOf(warm, "src/components/Layout.astro")).toEqual(
      stylesOf(cold, "src/components/Layout.astro"),
    );
    // The scope the HTML carries and the scope the CSS was written for are one value.
    expect(codeOf(warm, PAGE)).toContain(`astro-${scope}`);
  });

  test("a .css file still contributes a stylesheet edge and no import edge", async () => {
    const { warm } = await twice();
    expect(stylesheetsOf(warm, PAGE)).toEqual(["src/styles/site.css"]);
    expect(importsOf(warm, PAGE)).not.toContain("src/styles/site.css");
    // CSS owns an explicit empty execution list; its own @imports, if any, are style edges.
    expect(importsOf(warm, "src/styles/site.css")).toEqual([]);
  });

  test("a .js file keeps its edges and its substituted code together", async () => {
    // The specifiers are read off the pre-substitution text and the rewrite runs over
    // the post-substitution one. Nothing in the output can tell those two texts apart —
    // substitution touches no import — so this pins the pairing rather than the split.
    const files = new Map(PROJECT);
    files.set(
      "src/lib/name.js",
      `import "../styles/site.css";\nexport const NAME = import.meta.env.NAME;\n`,
    );
    const cache = createCompileCache();
    const cold = await build(files, cache);
    const warm = await build(files, cache);

    expect(stylesheetsOf(warm, "src/lib/name.js")).toEqual(["src/styles/site.css"]);
    expect(codeOf(warm, "src/lib/name.js")).toBe(
      codeOf(cold, "src/lib/name.js"),
    );
    expect(warm.program.requirements.importMetaEnv).toBe(true);
  });

  test("the effects that ride on resolve are free", async () => {
    // The claim the whole design rests on: `rewriteImports` runs on a hit too, so
    // everything `resolve` does happens again without being stored.
    const { cold, warm } = await twice();

    expect(warm.program.requirements.content).toEqual(cold.program.requirements.content);
    expect(warm.program.requirements.content?.configExecutionName).toBeString();
    expect(warm.program.requirements.images).toBe(true);
    expect(warm.urlAssets).toEqual(cold.urlAssets);
    expect([...warm.urlAssets.keys()]).toEqual([expect.stringMatching(/^\/_astro\/form\./)]);
    // The image metadata module is written inside `resolve` and carried by nothing.
    const logo = "generated:image:project:src/assets/logo.png";
    expect(codeOf(warm, logo)).toBe(codeOf(cold, logo));
    expect(codeOf(warm, logo)).toContain(`"width":4`);
  });

  test("refreshes image metadata without recompiling a warm importer", async () => {
    const cache = createCompileCache();
    const counting = countingCompiler();
    const firstAssets = createProjectAssetsView(new Map([
      ["src/assets/logo.png", { width: 4, height: 4, format: "png", hash: "11111111" }],
    ]));
    const secondAssets = createProjectAssetsView(new Map([
      ["src/assets/logo.png", { width: 8, height: 6, format: "png", hash: "22222222" }],
    ]));
    const options = {
      files: PROJECT,
      entries: [PAGE],
      srcDir: "src",
      compiler: counting.compiler,
      cache,
    };

    const cold = await compileProject({ ...options, assets: firstAssets });
    counting.transformed.length = 0;
    const warm = await compileProject({ ...options, assets: secondAssets });
    const coldLogo = codeOf(cold, "generated:image:project:src/assets/logo.png");
    const warmLogo = codeOf(warm, "generated:image:project:src/assets/logo.png");

    expect(counting.transformed).toEqual([]);
    expect(coldLogo).toContain('/_astro/logo.11111111.png');
    expect(warmLogo).toContain('/_astro/logo.22222222.png');
    expect(warmLogo).toContain('"width":8');
    expect(warmLogo).toContain('"height":6');
    expect(warmLogo).not.toBe(coldLogo);
  });

  test("a file the compiler rejects is not cached", async () => {
    const files = new Map([["src/pages/broken.astro", "<slot name/>"]]);
    const cache = createCompileCache();
    const broken = { files, entries: ["src/pages/broken.astro"], compiler, cache };

    expect(compileProject(broken)).rejects.toThrow(/slot\[name\] must be a static string/);
    expect(compileProject(broken)).rejects.toThrow(/slot\[name\] must be a static string/);
    expect(cache.get("src/pages/broken.astro")).toBeUndefined();
  });
});

describe("the scoped-style strategy", () => {
  const module: SourceModule = {
    id: "project:src/pages/scoped.astro",
    kind: "astro",
    source: "<a>x</a>\n<style>a { color: red; }</style>\n",
    compilePath: "src/pages/scoped.astro",
    executionName: "scoped",
    origin: "project",
  };

  test("compiles with the artifact's strategy and keys the cache on it", async () => {
    const cache = createCompileCache();
    const attribute = await compileCached(module, compiler, cache, {
      annotateSourceFile: false,
      scopedStyleStrategy: "attribute",
      compressHTML: undefined,
    }, NO_FILES);
    const scope = attribute.styles?.scope;
    expect(attribute.styles?.blocks).toEqual([{ global: false, css: `a[data-astro-cid-${scope}]{color:red}` }]);
    expect(attribute.code ?? attribute.source).toContain(`data-astro-cid-${scope}`);

    const where = await compileCached(module, compiler, cache, {
      annotateSourceFile: false,
      scopedStyleStrategy: undefined,
      compressHTML: undefined,
    }, NO_FILES);
    expect(where.styles?.blocks).toEqual([{ global: false, css: `a:where(.astro-${scope}){color:red}` }]);
  });
});

describe("compressHTML and the scope id", () => {
  const module: SourceModule = {
    id: "project:src/pages/spaced.astro",
    kind: "astro",
    source: "<div>\n  <p>a</p>\n</div>\n",
    compilePath: "src/pages/spaced.astro",
    executionName: "spaced",
    origin: "project",
  };

  test("compiles with compact and keys the cache on it", async () => {
    const cache = createCompileCache();
    const options = { annotateSourceFile: false, scopedStyleStrategy: undefined };
    const compact = await compileCached(module, compiler, cache, { ...options, compressHTML: true }, NO_FILES);
    expect(compact.code ?? compact.source).toContain("<div> <p>a</p> </div>");
    const spaced = await compileCached(module, compiler, cache, { ...options, compressHTML: false }, NO_FILES);
    expect(spaced.code ?? spaced.source).toContain("<div>\n  <p>a</p>\n</div>");
  });

  test("hashes the root-relative path into the scope id, as the Bun host and Astro do", async () => {
    // The Bun host's tests/integration/astro-compile-options.test.ts asserts the same id for this file.
    const fixture = path.resolve(import.meta.dir, "../../../tests/fixture-astro-compile-options/src/components/Subject.astro");
    const subject: SourceModule = {
      ...module,
      id: "project:src/components/Subject.astro",
      source: await Bun.file(fixture).text(),
      compilePath: "src/components/Subject.astro",
      executionName: "subject",
    };
    const compiled = await compileCached(subject, compiler, undefined, {
      annotateSourceFile: false,
      scopedStyleStrategy: "attribute",
      compressHTML: true,
    }, NO_FILES);
    expect(compiled.styles?.scope).toBe("t7m3ubvd");
  });

  test("without compressHTML (a pletivo-native project, or an older artifact) compiles as before", async () => {
    const fixture = path.resolve(import.meta.dir, "../../../tests/fixture-astro-compile-options/src/components/Subject.astro");
    const subject: SourceModule = { ...module, source: await Bun.file(fixture).text(), compilePath: "src/components/Subject.astro" };
    const compiled = await compileCached(subject, compiler, undefined, {
      annotateSourceFile: false,
      scopedStyleStrategy: "attribute",
      compressHTML: undefined,
    }, NO_FILES);
    const before = await compiler.transform(subject.source, { filename: subject.compilePath, scopedStyleStrategy: "attribute" });
    expect(compiled.styles?.scope).toBe(before.scope);
    expect(compiled.styles?.scope).not.toBe("t7m3ubvd");
    expect(compiled.code ?? compiled.source).toContain("<h2 data-astro-cid-");
    expect(compiled.code ?? compiled.source).toContain(">   Title   </h2>");
  });
});

describe("an async cache", () => {
  const module: SourceModule = {
    id: "project:src/pages/async.astro",
    kind: "astro",
    source: "<h1>async</h1>\n<style>h1 { color: red; }</style>\n",
    compilePath: "src/pages/async.astro",
    executionName: "async",
    origin: "project",
  };
  const options = { annotateSourceFile: false, scopedStyleStrategy: undefined, compressHTML: undefined };

  test("serves a held entry without a compile, and the compile waits for its set", async () => {
    const stored = new Map<string, CompiledFile>();
    /** A persistent cache backed by an async store: each answer settles on a later task. */
    const cache: CompileCache = {
      get: async (file) => {
        await Bun.sleep(1);
        return stored.get(file);
      },
      set: async (file, entry) => {
        await Bun.sleep(1);
        stored.set(file, entry);
      },
    };

    const cold = await compileCached(module, compiler, cache, options, NO_FILES);
    expect(stored.get(module.compilePath)).toBe(cold);

    const counting = countingCompiler();
    const warm = await compileCached(module, counting.compiler, cache, options, NO_FILES);
    expect(counting.transformed).toEqual([]);
    expect(warm).toBe(cold);
  });

  // The contract: a store answers a miss for what it cannot read and drops what it cannot hold,
  // so a rejection is the host's store failing, and the compile fails with it.
  test("a rejecting get fails the compile", async () => {
    const counting = countingCompiler();
    const cache: CompileCache = {
      get: () => Promise.reject(new Error("store unreachable")),
      set: () => {},
    };

    await expect(compileCached(module, counting.compiler, cache, options, NO_FILES)).rejects.toThrow("store unreachable");
    expect(counting.transformed).toEqual([]);
  });

  test("a rejecting set fails the compile it was asked to keep", async () => {
    const counting = countingCompiler();
    const cache: CompileCache = {
      get: () => undefined,
      set: () => Promise.reject(new Error("store full")),
    };

    await expect(compileCached(module, counting.compiler, cache, options, NO_FILES)).rejects.toThrow("store full");
    expect(counting.transformed).toEqual([module.compilePath]);
  });
});

describe("the compiled-file format", () => {
  test("is the version a persistent cache keys by", () => {
    // The key lists next to it fail the typecheck when CompiledFile's shape changes.
    expect(COMPILED_FILE_FORMAT).toBe("3");
  });
});

describe("createCompileCache, the bound", () => {
  function entryOf(source: string, code: string | null = null): CompiledFile {
    return { source, kind: "js", code, importMetaEnv: false, specifiers: [], envNames: null, styles: null, scripts: [], annotated: false, scopedStyleStrategy: undefined, compressHTML: undefined, trailingSlash: undefined, globs: [], mdx: undefined, componentPaths: [], styleImports: {} };
  }

  function retained(entry: CompiledFile, maxBytes: number): boolean {
    const cache = createCompileCache({ maxBytes });
    cache.set("file", entry);
    return cache.get("file") !== undefined;
  }

  test("charges the source, the code, the specifiers and the style bytes", () => {
    expect(retained(entryOf("12345", "678"), 8)).toBe(true);
    expect(retained(entryOf("12345", "678"), 7)).toBe(false);

    const astro: CompiledFile = {
      ...entryOf("1234"),
      specifiers: ["./x"],
      styles: { scope: "abcd", blocks: [{ global: false, css: "p{}" }] },
    };
    expect(retained(astro, 4 + 3 + 4 + 3)).toBe(true);
    expect(retained(astro, 4 + 3 + 4 + 3 - 1)).toBe(false);
  });

  test("re-setting a file replaces its charge rather than adding to it", () => {
    const cache = createCompileCache({ maxBytes: 7 });
    cache.set("a.js", entryOf("12345"));
    cache.set("a.js", entryOf("12"));
    cache.set("b.js", entryOf("12345"));
    expect(cache.get("a.js")?.source).toBe("12");
    expect(cache.get("b.js")).toBeDefined();
  });

  test("evicts the least recently used entry", () => {
    const cache = createCompileCache({ maxBytes: 2 });
    cache.set("a.js", entryOf("a"));
    cache.set("b.js", entryOf("b"));
    // `a` was set first, and this is what makes it the most recent instead.
    expect(cache.get("a.js")).toBeDefined();
    cache.set("c.js", entryOf("c"));

    expect(cache.get("b.js")).toBeUndefined();
    expect(cache.get("a.js")).toBeDefined();
    expect(cache.get("c.js")).toBeDefined();
  });

  test("evicts from the front while over the byte budget", () => {
    const cache = createCompileCache({ maxBytes: 10 });
    cache.set("a.js", entryOf("aaaaa"));
    cache.set("b.js", entryOf("bbbbb"));
    cache.set("c.js", entryOf("ccccc"));

    expect(cache.get("a.js")).toBeUndefined();
    expect(cache.get("b.js")).toBeDefined();
    expect(cache.get("c.js")).toBeDefined();
  });

  test("refuses an entry that would not fit on its own", () => {
    // One enormous vendored bundle must not flush the cache and then evict itself.
    const cache = createCompileCache({ maxBytes: 10 });
    cache.set("small.js", entryOf("aaa"));
    cache.set("huge.js", entryOf("x".repeat(64)));

    expect(cache.get("huge.js")).toBeUndefined();
    expect(cache.get("small.js")).toBeDefined();
  });
});
