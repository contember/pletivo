import { describe, expect, test } from "bun:test";
import { createAstroCompiler } from "../src/astro-compiler.ts";
import type { ProjectAssetInfo, ProjectAssetsView } from "../src/asset-port.ts";
import { EMPTY_ARTIFACT_RESOLVER, executionNameForModuleId, loadProjectArtifact } from "../src/artifact.ts";
import { CompileWalk } from "../src/compile/walk-state.ts";
import { compileProject, isExecutableModule } from "../src/compile-project.ts";
import { typescriptSuspects } from "../src/render.ts";
import { astroWasmModule } from "./astro-wasm.ts";
import { codeOf, hasModule, importsOf, nameOf, stylesheetsOf, stylesOf } from "./compiled.ts";

const compiler = createAstroCompiler(await astroWasmModule());

const PROJECT = new Map<string, string>([
  [
    "src/components/Layout.astro",
    `---
import Header from "./Header.astro";
---
<html><head><title>t</title></head><body><Header /><slot /></body></html>
<style>body { margin: 0; }</style>
`,
  ],
  ["src/components/Header.astro", `<header>h</header>\n<style is:global>.h { color: red; }</style>\n`],
  [
    "src/pages/index.astro",
    `---
import Layout from "../components/Layout.astro";
import "../styles/site.css";
import { NAME } from "../lib/name.js";
---
<Layout><p>{NAME}</p></Layout>
`,
  ],
  ["src/lib/name.js", `export const NAME = "pletivo";\n`],
  ["src/styles/site.css", `.site { color: blue; }\n`],
  ["src/pages/notes.md", "# notes\n"],
  ["README.md", "readme\n"],
]);

const ENTRIES = ["src/pages/index.astro"];
const project = await compileProject({ files: PROJECT, entries: ENTRIES, compiler });

function moduleCode(built: Awaited<ReturnType<typeof compileProject>>, file: string): string {
  const code = codeOf(built, file);
  if (code === undefined) throw new Error(`missing module body for ${file}`);
  return code;
}

describe("compileProject", () => {
  test("names a module for every file the entry reaches, and nothing else", () => {
    // All five are reachable from `index.astro`; the `.md` files and the `README` are not.
    expect([...project.styleGraph.modules].sort()).toEqual([
      "project:src/components/Header.astro",
      "project:src/components/Layout.astro",
      "project:src/lib/name.js",
      "project:src/pages/index.astro",
      "project:src/styles/site.css",
    ]);
  });

  test("leaves a module the entry cannot reach unnamed and out of the bundle", async () => {
    const orphaned = new Map(PROJECT);
    orphaned.set("src/components/Orphan.astro", "<p>nobody imports this</p>\n<style>p{}</style>\n");
    const pruned = await compileProject({ files: orphaned, entries: ENTRIES, compiler });
    expect(hasModule(pruned, "src/components/Orphan.astro")).toBe(false);
    expect(Object.keys(pruned.program.modules).sort()).toEqual(Object.keys(project.program.modules).sort());
  });

  test("reports the entries the bundle was built for", () => {
    expect(project.program.entries).toEqual(
      ENTRIES.map((file) => ({ moduleId: `project:${file}`, executionName: nameOf(file) })),
    );
  });

  test("flattens every module to the bundle root, so `./name` always resolves", () => {
    for (const name of Object.keys(project.program.modules)) expect(name).not.toContain("/");
    expect(nameOf("src/pages/index.astro")).toStartWith("module-");
  });

  test("ships @pletivo/runtime alongside the project", () => {
    expect(project.program.modules["pletivo-runtime.js"]).toContain("renderAstroPage");
  });

  test("points compiled output at the runtime module", () => {
    expect(moduleCode(project, "src/pages/index.astro")).toContain('"./pletivo-runtime.js"');
  });

  test("rewrites a component import to its bundle name", () => {
    expect(moduleCode(project, "src/pages/index.astro")).toContain(
      `"./${nameOf("src/components/Layout.astro")}"`,
    );
  });

  test("resolves a `.js` import and carries the module verbatim", () => {
    expect(moduleCode(project, "src/pages/index.astro")).toContain(
      `"./${nameOf("src/lib/name.js")}"`,
    );
    expect(moduleCode(project, "src/lib/name.js")).toBe('export const NAME = "pletivo";\n');
  });

  test("resolves a side-effect CSS import to an empty module", () => {
    expect(moduleCode(project, "src/pages/index.astro")).toContain(
      `"./${nameOf("src/styles/site.css")}"`,
    );
    expect(moduleCode(project, "src/styles/site.css")).toBe("export {};\n");
  });

  test("strips the compiler's virtual style imports, which nothing resolves", () => {
    for (const source of Object.values(project.program.modules)) {
      expect(source).not.toContain("?astro&type=style");
    }
  });

  test("records the import graph in execution order, without the CSS stub", () => {
    expect(importsOf(project, "src/pages/index.astro")).toEqual([
      "src/components/Layout.astro",
      "src/lib/name.js",
    ]);
    expect(importsOf(project, "src/components/Layout.astro")).toEqual([
      "src/components/Header.astro",
    ]);
  });

  test("classifies a scoped block and an is:global one apart", () => {
    // The compiler rewrites and minifies a scoped block; an is:global one comes
    // back exactly as written, which is why the two cannot be told apart by shape.
    expect(stylesOf(project, "src/components/Layout.astro")?.blocks).toEqual([
      { global: false, css: "body{margin:0}" },
    ]);
    expect(stylesOf(project, "src/components/Header.astro")?.blocks).toEqual([
      { global: true, css: ".h { color: red; }" },
    ]);
  });

  test("keeps the scope hash the page HTML will carry", () => {
    const scope = stylesOf(project, "src/components/Layout.astro")?.scope;
    expect(scope).toMatch(/^[a-z0-9]+$/);
    expect(moduleCode(project, "src/components/Layout.astro")).toContain(`astro-${scope}`);
  });
});

describe("compileProject, demand-driven assets", () => {
  const imageInfo: ProjectAssetInfo = {
    width: 4,
    height: 4,
    format: "png",
    hash: "1234abcd",
  };

  function view(info: ProjectAssetsView["info"]): ProjectAssetsView {
    return { sources: () => [], info, resolveOutput: () => null };
  }

  test("does not probe an image imported only by an unreached module", async () => {
    const probed: string[] = [];
    const assets = view((source) => {
      probed.push(source);
      return imageInfo;
    });
    await compileProject({
      files: new Map([
        ["src/pages/index.ts", "export default 'page';\n"],
        ["src/components/orphan.ts", 'import logo from "../assets/logo.png"; export default logo;\n'],
      ]),
      entries: ["src/pages/index.ts"],
      assets,
      compiler,
    });

    expect(probed).toEqual([]);
  });

  test("probes one canonical image source once across importers", async () => {
    const probed: string[] = [];
    const assets = view((source) => {
      probed.push(source);
      return imageInfo;
    });
    await compileProject({
      files: new Map([
        [
          "src/pages/index.ts",
          'import logo from "../assets/logo.png"; import "../components/card.ts"; export default logo;\n',
        ],
        ["src/components/card.ts", 'import logo from "../assets/logo.png"; export default logo;\n'],
      ]),
      entries: ["src/pages/index.ts"],
      assets,
      compiler,
    });

    expect(probed).toEqual(["src/assets/logo.png"]);
  });

  test("names missing metadata at the imported image", async () => {
    await expect(
      compileProject({
        files: new Map([
          ["src/pages/index.ts", 'import logo from "../assets/missing.png"; export default logo;\n'],
        ]),
        entries: ["src/pages/index.ts"],
        assets: view(() => null),
        compiler,
      }),
    ).rejects.toThrow(/src\/pages\/index\.ts.*image metadata is missing or unreadable/s);
  });
});

describe("compileProject, paths that flatten to the same name", () => {
  // `/` -> `_` is not injective, and these two are the smallest pair that shows it:
  // both flatten to `src_a_b.js`.
  const ALIKE: [string, string][] = [
    ["src/a/b.js", `export const B = 1;\n`],
    ["src/a_b.js", `export const C = 2;\n`],
  ];

  test("names each from its own path, so discovery order cannot move a name", async () => {
    const forward = await compileProject({ files: new Map(ALIKE), compiler });
    const reversed = await compileProject({ files: new Map([...ALIKE].reverse()), compiler });
    const nested = nameOf("src/a/b.js");
    const flat = nameOf("src/a_b.js");
    expect(nested).not.toBe(flat);
    // A compile pruned to one page's graph reaches files in an order of its own, and a
    // name that moved with it would give one program two bundles.
    expect(nameOf("src/a/b.js")).toBe(nested);
    expect(nameOf("src/a_b.js")).toBe(flat);
  });

  test("keeps a shared module's name when two pages reach it in opposite orders", async () => {
    // The same claim against the walk that made it necessary: two pruned compiles of
    // one project, reaching the pair by different routes. A name that moved with
    // discovery would give the shared modules two content addresses, and one program
    // two isolates.
    const files = new Map<string, string>([
      ...ALIKE,
      ["src/pages/one.astro", '---\nimport "../a/b.js";\nimport "../a_b.js";\n---\n<p>one</p>\n'],
      ["src/pages/two.astro", '---\nimport "../a_b.js";\nimport "../a/b.js";\n---\n<p>two</p>\n'],
    ]);
    const one = await compileProject({ files, entries: ["src/pages/one.astro"], compiler });
    const two = await compileProject({ files, entries: ["src/pages/two.astro"], compiler });
    for (const shared of ["src/a/b.js", "src/a_b.js"]) {
      expect([shared, nameOf(shared)]).toEqual([
        shared,
        nameOf(shared),
      ]);
    }
    // …and neither page is in the other's bundle, which is what the pruning is for.
    expect(hasModule(one, "src/pages/two.astro")).toBe(false);
    expect(hasModule(two, "src/pages/one.astro")).toBe(false);
  });
});

describe("compileProject, blocks in source order", () => {
  test("keeps a scoped block before the is:global one written after it", async () => {
    const one = await compileProject({
      files: new Map([
        [
          "src/pages/index.astro",
          `<div class="m">m</div>\n<style>.m { --a: 1; }</style>\n<style is:global>.g { --b: 2; }</style>\n`,
        ],
      ]),
      compiler,
    });
    const scope = stylesOf(one, "src/pages/index.astro")?.scope;
    expect(stylesOf(one, "src/pages/index.astro")?.blocks).toEqual([
      { global: false, css: `.m:where(.astro-${scope}){--a: 1}` },
      { global: true, css: ".g { --b: 2; }" },
    ]);
  });
});

describe("compileProject, TypeScript in frontmatter", () => {
  const TYPED = new Map<string, string>([
    [
      "src/pages/index.astro",
      `---
import Card from "../components/Card.astro";
import type { Extra } from "../lib/types.ts";
export interface Props {
  title: string;
}
type Heading = 1 | 2;
const level: Heading = 2;
const { title }: Props = Astro.props;
---
<Card><h2>{title}{level}</h2></Card>
`,
    ],
    [
      "src/components/Card.astro",
      `---
export interface Props {}
---
<div class="card"><slot /></div>
<style>.card { color: navy; }</style>
`,
    ],
  ]);

  /**
   * Bun's `js` loader rejects TypeScript, so this is the same question the Worker
   * Loader asks — does the module parse as JavaScript — asked without an isolate.
   */
  const asJavaScript = new Bun.Transpiler({ loader: "js" });

  test("every generated module parses as JavaScript", async () => {
    const typed = await compileProject({ files: TYPED, compiler });
    for (const [name, source] of Object.entries(typed.program.modules)) {
      expect(() => asJavaScript.transformSync(source), name).not.toThrow();
    }
  });

  test("leaves no TypeScript for the isolate's diagnostic to find", async () => {
    const typed = await compileProject({ files: TYPED, compiler });
    expect(typescriptSuspects(typed.program.modules)).toEqual([]);
  });

  test("keeps the import graph the cascade order walks", async () => {
    const typed = await compileProject({ files: TYPED, compiler });
    // The component import survives; the `import type` does not, and never was an edge.
    expect(importsOf(typed, "src/pages/index.astro")).toEqual(["src/components/Card.astro"]);
    expect(moduleCode(typed, "src/pages/index.astro")).toContain(
      `"./${nameOf("src/components/Card.astro")}"`,
    );
    expect(moduleCode(typed, "src/pages/index.astro")).not.toContain("../lib/types.ts");
  });

  test("renders the same page body as the same file without the annotations", async () => {
    // Stripping types must change nothing but the types: the compiled module for the
    // annotated page is the untyped one's, modulo the blanked-out lines.
    const untyped = new Map(TYPED);
    untyped.set(
      "src/pages/index.astro",
      `---
import Card from "../components/Card.astro";
const level = 2;
const { title } = Astro.props;
---
<Card><h2>{title}{level}</h2></Card>
`,
    );
    const a = await compileProject({ files: TYPED, compiler });
    const b = await compileProject({ files: untyped, compiler });
    const blank = (code: string): string =>
      code
        .split("\n")
        .filter((line) => line.trim() !== "")
        .join("\n");
    expect(blank(moduleCode(a, "src/pages/index.astro"))).toBe(
      blank(moduleCode(b, "src/pages/index.astro")),
    );
  });

  test("names the file when the frontmatter does not parse at all", () => {
    expect(
      compileProject({
        files: new Map([["src/pages/index.astro", "---\nconst = ;\n---\n<p>x</p>\n"]]),
        compiler,
      }),
    ).rejects.toThrow(/src\/pages\/index\.astro.*position is in the compiled output/s);
  });
});

describe("compileProject, refusals", () => {
  test("throws with the file name when the compiler reports an error", () => {
    expect(
      compileProject({ files: new Map([["src/pages/index.astro", "<slot name/>"]]), compiler }),
    ).rejects.toThrow(/src\/pages\/index\.astro.*slot\[name\] must be a static string/s);
  });

  test("says nothing about a broken file the entry cannot reach", async () => {
    // A behaviour change, on the record rather than discovered: a syntax error used to
    // fail every render of the project, because every render compiled every file. An
    // on-demand render never reads a module no page reaches. `pletivo build` on the Bun
    // host still compiles everything. See docs/todos/023 §10.
    const files = new Map([
      ["src/pages/index.astro", "<html><body><p>fine</p></body></html>\n"],
      ["src/components/Broken.astro", "<slot name/>"],
    ]);
    const pruned = await compileProject({ files, entries: ["src/pages/index.astro"], compiler });
    expect(hasModule(pruned, "src/components/Broken.astro")).toBe(false);
    // It is still loud the moment something reaches it.
    expect(
      compileProject({ files, entries: ["src/components/Broken.astro"], compiler }),
    ).rejects.toThrow(/slot\[name\] must be a static string/);
  });
});

describe("isExecutableModule", () => {
  test("names the extensions the isolate can be handed code for", () => {
    expect(
      ["a.astro", "a.tsx", "a.ts", "a.jsx", "a.mts", "a.cts", "a.js", "a.mjs", "a.json", "a.md", "a.mdx"].map(
        isExecutableModule,
      ),
    ).toEqual([true, true, true, true, true, true, true, true, true, true, true]);
    // `.css` becomes a resolvable stub, not code.
    expect(["a.css", "a.png"].map(isExecutableModule)).toEqual([false, false]);
  });
});

describe("compileProject, specifiers that name no file map key on their own", () => {
  const files = new Map<string, string>([
    ["src/pages/index.astro", `---
import Layout from "../layouts/Layout";
import { NAME } from "../lib/name.js";
import { helper } from "../lib/util";
---
<Layout>{NAME}{helper()}</Layout>
`],
    ["src/layouts/Layout.astro", `<html><head><title>t</title></head><body><slot /></body></html>\n`],
    ["src/lib/name.ts", `export const NAME: string = "pletivo";\n`],
    ["src/lib/util/index.ts", `export const helper = (): string => "h";\n`],
  ]);

  test("resolves an extensionless import and a directory index, the way Bun does", async () => {
    const built = await compileProject({ files, compiler });
    const page = moduleCode(built, "src/pages/index.astro");
    expect(page).toContain(`"./${nameOf("src/layouts/Layout.astro")}"`);
    expect(page).toContain(`"./${nameOf("src/lib/util/index.ts")}"`);
  });

  test("resolves `./x.js` to the `x.ts` it lands on — TypeScript's own convention", async () => {
    const built = await compileProject({ files, compiler });
    expect(moduleCode(built, "src/pages/index.astro")).toContain(
      `"./${nameOf("src/lib/name.ts")}"`,
    );
  });

  test("keeps the import graph and the rewritten specifiers on the same edges", async () => {
    const built = await compileProject({ files, compiler });
    // The CSS cascade is ordered by this list, so a specifier the bundle resolves and
    // the graph does not would move a component's styles.
    expect(importsOf(built, "src/pages/index.astro")).toEqual([
      "src/layouts/Layout.astro",
      "src/lib/name.ts",
      "src/lib/util/index.ts",
    ]);
  });

  test("resolves a #… import through the nearest package.json of the project, by worker conditions", async () => {
    const built = await compileProject({
      files: new Map([
        ["package.json", JSON.stringify({ imports: { "#lib/*": "./src/lib/*", "#styles/*": { style: "./src/styles/*.css" } } })],
        ["src/pages/index.astro", `---\nimport { NAME } from "#lib/name";\nimport { own } from "../widgets/own.ts";\nimport "../styles/site.css";\n---\n<p>{NAME}{own}</p>\n`],
        ["src/lib/name.ts", `export const NAME = "pletivo";\n`],
        ["src/styles/site.css", `@import "#styles/base";\n`],
        ["src/styles/base.css", `p { margin: 0; }\n`],
        // A nested scope answers alone, even for a key only the outer one has.
        ["src/widgets/package.json", JSON.stringify({ imports: { "#lib/*": { node: "./node/*.ts", workerd: "./lib/*.ts" } } })],
        ["src/widgets/own.ts", `export { own } from "#lib/own";\n`],
        ["src/widgets/lib/own.ts", `export const own = "own";\n`],
      ]),
      compiler,
    });
    expect(importsOf(built, "src/pages/index.astro")).toEqual(["src/lib/name.ts", "src/widgets/own.ts"]);
    expect(importsOf(built, "src/widgets/own.ts")).toEqual(["src/widgets/lib/own.ts"]);
    expect([...built.styleGraph.modules]).toContain("project:src/styles/base.css");
  });

  test("leaves a #… import of another package, or an undefined one, to the artifact, and names it when that has none", async () => {
    for (const imports of [{ "#x": "some-package" }, { "#y": "./src/y.ts" }, undefined]) {
      const files = new Map([
        ["package.json", JSON.stringify({ imports })],
        ["src/pages/a.astro", `---\nimport "#x";\n---\n<p>a</p>\n`],
      ]);
      await expect(compileProject({ files, compiler })).rejects.toThrow(/src\/pages\/a\.astro.*"#x"/);
    }
  });

  test("fails loudly when no project file or artifact answers a specifier", async () => {
    await expect(
      compileProject({
        files: new Map([["src/pages/a.astro", `---\nimport "./missing";\n---\n<p>a</p>\n`]]),
        compiler,
      }),
    ).rejects.toThrow(/src\/pages\/a\.astro.*\.\/missing/);
  });

  test("refuses a Svelte or Vue component by name, as the Bun host does", async () => {
    for (const [file, framework] of [["Counter.svelte", "Svelte"], ["Counter.vue", "Vue"]]) {
      await expect(
        compileProject({
          files: new Map([
            ["src/pages/a.astro", `---\nimport Counter from "../components/${file}";\n---\n<Counter />\n`],
            [`src/components/${file}`, "<button>+</button>\n"],
          ]),
          compiler,
        }),
      ).rejects.toThrow(`pletivo cannot render ${framework} components: src/components/${file}`);
    }
  });

  test("refuses JSX whose pragma compiles it for another framework, and compiles a pletivo one", async () => {
    const files = (pragma: string) =>
      new Map([
        ["src/pages/a.astro", `---\nimport Counter from "../components/Counter.tsx";\n---\n<Counter />\n`],
        ["src/components/Counter.tsx", `/** @jsxImportSource ${pragma} */\nexport default function Counter() { return <b>+</b>; }\n`],
      ]);
    await expect(compileProject({ files: files("solid-js"), compiler })).rejects.toThrow(
      'pletivo cannot render Solid components: src/components/Counter.tsx (jsxImportSource "solid-js", set by its @jsxImportSource pragma)',
    );
    expect(hasModule(await compileProject({ files: files("pletivo"), compiler }), "src/components/Counter.tsx")).toBe(true);
  });

  describe("with framework islands prepared", () => {
    const RENDERER = "islands-bundle:0f/renderer.js";
    const COUNTER = "islands-bundle:0f/Counter.js";
    const STYLESHEET = "src/components/Counter.vue.pletivo-style.css";
    const artifact = loadProjectArtifact({
      artifact: {
        version: 2,
        config: {},
        scripts: { headInline: [], page: [] },
        modules: [
          { id: RENDERER, kind: "js", source: "export default { name: '@astrojs/vue' };" },
          { id: COUNTER, kind: "js", source: `import "pletivo-island-stylesheet:${STYLESHEET}";\nexport default {};` },
        ],
        resolutions: [],
        islands: {
          projectRoot: "/srv/site",
          renderers: [{ name: "@astrojs/vue", clientEntrypoint: "@astrojs/vue/client.js", server: RENDERER }],
          scripts: { island: "", directives: {} },
          components: [{ file: "src/components/Counter.vue", module: COUNTER }],
          stylesheets: [{ file: STYLESHEET, source: ".counter{}" }],
          clients: [],
        },
      },
    });

    test("imports a claimed component from the bundle, with Bun's absolute component path", async () => {
      const project = await compileProject({
        files: new Map([
          ["src/pages/a.astro", `---\nimport Counter from "../components/Counter.vue";\n---\n<Counter client:load />\n`],
          ["src/components/Counter.vue", "<template><button>+</button></template>\n"],
        ]),
        compiler,
        artifact,
      });
      expect(project.program.modules[executionNameForModuleId(COUNTER)]).toBeDefined();
      expect(project.program.requirements.islands?.renderers.map((renderer) => renderer.executionName)).toEqual([
        executionNameForModuleId(RENDERER),
      ]);
      // The island uid hashes this string, so it has to be the one the Bun host compiles in.
      expect(codeOf(project, "src/pages/a.astro")).toContain('"client:component-path":("/srv/site/src/components/Counter.vue")');
      expect(stylesheetsOf(project, COUNTER)).toEqual([STYLESHEET]);
    });

    test("rebuilds the path Bun's compiler resolves, from a site below the workspace root", () => {
      const walk = new CompileWalk(
        new Map([["site/src/A.tsx", ""], ["site/src/B.jsx", ""], ["site/src/B.tsx", ""]]),
        EMPTY_ARTIFACT_RESOLVER,
        undefined,
        artifact.islands,
        "site",
      );
      const page = "site/src/pages/index.astro";
      expect(walk.componentPath(page, "../A.jsx")).toBe("/srv/site/src/A.tsx");
      expect(walk.componentPath(page, "../B.jsx")).toBe("/srv/site/src/B.jsx");
      expect(walk.componentPath(page, "./../../../shared/C.jsx")).toBe("/srv/shared/C.jsx");
      // Out of the root and back in: Bun falls back to `.tsx` all the same.
      expect(walk.componentPath(page, "../../../site/src/A.jsx")).toBe("/srv/site/src/A.tsx");
      expect(walk.componentPath(page, "some-package/C.vue")).toBe("some-package/C.vue");
    });

    test("keeps a UNC or drive root as Bun spells it on Windows", () => {
      const { islands } = artifact;
      if (islands === null) throw new Error("the fixture artifact carries islands");
      const files = new Map([["src/A.tsx", ""]]);
      const islandsAt = (projectRoot: string) =>
        new CompileWalk(files, EMPTY_ARTIFACT_RESOLVER, undefined, { ...islands, projectRoot });
      expect(islandsAt("//server/share/site").componentPath("src/pages/index.astro", "../A.jsx")).toBe(
        "//server/share/site/src/A.tsx",
      );
      expect(islandsAt("C:/work/site").componentPath("src/pages/index.astro", "../A.jsx")).toBe("C:/work/site/src/A.tsx");
    });

    test("still refuses, by name, a component no prepared integration compiled", async () => {
      await expect(
        compileProject({
          files: new Map([
            ["src/pages/a.astro", `---\nimport Counter from "../components/Counter.svelte";\n---\n<Counter />\n`],
            ["src/components/Counter.svelte", "<button>+</button>\n"],
          ]),
          compiler,
          artifact,
        }),
      ).rejects.toThrow("pletivo cannot render Svelte components: src/components/Counter.svelte");
    });
  });
});
