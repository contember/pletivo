import { describe, expect, test } from "bun:test";
import type { InjectedScripts, ModuleId } from "@pletivo/core/artifact";
import type { OrderedImportEdge, ResolvedStyleGraph } from "../src/compiled-program.ts";
import {
  TailwindNotConfiguredError,
  pageStylesheet,
  type PageStylesheetOptions,
} from "../src/project-css.ts";
import { md5Hex } from "@pletivo/core/md5";
import { tailwindDir, tailwindStylesheets } from "./tailwind-sources.ts";

const PAGE = "project:src/pages/index.astro";

type Edge = { importer: ModuleId; target: ModuleId };

/** Every executed module's edge before every stylesheet's; a test of their relative order lists `edges` itself. */
function graph(modules: ModuleId[], executionEdges: Edge[] = [], styleEdges: Edge[] = []): ResolvedStyleGraph {
  return {
    modules,
    edges: [
      ...executionEdges.map((edge): OrderedImportEdge => ({ ...edge, kind: "execution" })),
      ...styleEdges.map((edge): OrderedImportEdge => ({ ...edge, kind: "style" })),
    ],
    styles: [],
    tailwindModules: [],
  };
}

function options(
  files: Record<string, string>,
  styleGraph: ResolvedStyleGraph,
  overrides: Partial<PageStylesheetOptions> = {},
): PageStylesheetOptions {
  const encoder = new TextEncoder();
  return {
    files: new Map(Object.entries(files)),
    readBytes: (path) => (Object.hasOwn(files, path) ? new Uint8Array(encoder.encode(files[path])) : undefined),
    islandStylesheets: new Set(),
    srcDir: "src",
    rootDir: "",
    styleGraph,
    entry: PAGE,
    html: "",
    assetsInlineLimit: 4096,
    ...overrides,
  };
}

/** The stylesheet text alone, for the tests that do not look at its assets. */
async function stylesheetCss(stylesheetOptions: PageStylesheetOptions): Promise<string | null> {
  return (await pageStylesheet(stylesheetOptions))?.css ?? null;
}

describe("pageStylesheet canonical graph", () => {
  test("returns null when the page graph reaches no CSS", async () => {
    expect(await pageStylesheet(options({}, graph([PAGE])))).toBeNull();
  });

  test("uses artifact/package CSS edges and preserves equal-specificity cascade order", async () => {
    const layout = "npm:layout/index.js";
    const first = "npm:theme/first.css";
    const second = "npm:theme/second.css";
    const css = await stylesheetCss(options(
      {
        [first]: ".same { color: red }",
        [second]: ".same { color: blue }",
      },
      graph(
        [PAGE, layout, first, second],
        [{ importer: PAGE, target: layout }],
        [
          { importer: layout, target: first },
          { importer: PAGE, target: second },
        ],
      ),
    ));
    expect(css).toBe(
      `/* ${first} */\n.same { color: red }\n\n/* ${second} */\n.same { color: blue }`,
    );
  });

  test("follows the import walk, not path order: a sheet imported before a component comes first", async () => {
    // The page imports z.css, then a component that imports a.css: path order would put a.css first.
    const component = "project:src/components/C.astro";
    const z = "project:src/styles/z.css";
    const a = "project:src/styles/a.css";
    const css = await stylesheetCss(options(
      { "src/styles/z.css": ".z {}", "src/styles/a.css": ".a {}" },
      {
        modules: [PAGE, z, component, a],
        edges: [
          { importer: PAGE, target: z, kind: "style" },
          { importer: PAGE, target: component, kind: "execution" },
          { importer: component, target: a, kind: "style" },
        ],
        styles: [],
        tailwindModules: [],
      },
    ));
    expect(css).toBe("/* styles/z.css */\n.z {}\n\n/* styles/a.css */\n.a {}");
  });

  test("collects an opaque artifact stylesheet id without guessing its extension", async () => {
    const opaque = "npm:theme/2dd4a8";
    const css = await stylesheetCss(options(
      { [opaque]: ".opaque { color: purple }" },
      graph([PAGE, opaque], [], [{ importer: PAGE, target: opaque }]),
    ));
    expect(css).toBe(`/* ${opaque} */\n.opaque { color: purple }`);
  });

  test("emits a shared stylesheet once at its first canonical position", async () => {
    const left = "project:src/lib/left.js";
    const right = "project:src/lib/right.js";
    const shared = "project:src/styles/shared.css";
    const css = await stylesheetCss(options(
      { "src/styles/shared.css": ".shared {}" },
      graph(
        [PAGE, left, right, shared],
        [
          { importer: PAGE, target: left },
          { importer: PAGE, target: right },
        ],
        [
          { importer: left, target: shared },
          { importer: right, target: shared },
        ],
      ),
    ));
    expect(css?.match(/\.shared/g)).toHaveLength(1);
  });

  test("drops a bundled sheet's @import, whose target the graph emits, and keeps a source sheet's", async () => {
    // `pletivo build` bundles a sheet outside srcDir and a compiled component's; one under srcDir it emits as written.
    const shared = "project:styles/shared.css";
    const outside = "project:styles/outside.css";
    const component = "project:src/components/C.svelte.pletivo-style.css";
    const source = "project:src/styles/source.css";
    const css = await stylesheetCss({
      ...options(
        {
          "styles/shared.css": ".shared {}",
          "styles/outside.css": '@import "./shared.css";\n.outside {}',
          "src/components/C.svelte.pletivo-style.css": '@import url("../../styles/shared.css") screen;\n.component {}',
          "src/styles/source.css": '@import "../../styles/shared.css";\n.source {}',
        },
        graph(
          [PAGE, outside, component, source, shared],
          [],
          [
            { importer: PAGE, target: outside },
            { importer: outside, target: shared },
            { importer: PAGE, target: component },
            { importer: component, target: shared },
            { importer: PAGE, target: source },
            { importer: source, target: shared },
          ],
        ),
      ),
      islandStylesheets: new Set([component]),
    });
    expect(css).toBe(
      "/* styles/shared.css */\n.shared {}\n\n" +
        "/* styles/outside.css */\n\n.outside {}\n\n" +
        "/* components/C.svelte.pletivo-style.css */\n\n.component {}\n\n" +
        '/* styles/source.css */\n@import "../../styles/shared.css";\n.source {}',
    );
  });

  test("rewrites a source sheet's relative url() against the sheet, and leaves one naming no file", async () => {
    // `pletivo build` emits a sheet under srcDir unbundled into a page or `/assets/`, never beside the sheet.
    const source = "project:src/styles/site.css";
    const big = `<svg>${"x".repeat(5000)}</svg>`;
    const stylesheet = await pageStylesheet(options(
      {
        "src/styles/site.css": ".big { background: url(./img/big.svg); }\n.small { background: url(./img/small.svg); }\n.gone { background: url(./img/gone.png); }",
        "src/styles/img/big.svg": big,
        "src/styles/img/small.svg": "<svg/>",
      },
      graph([PAGE, source], [], [{ importer: PAGE, target: source }]),
    ));
    const url = `/assets/big.${md5Hex(new TextEncoder().encode(big)).slice(0, 8)}.svg`;
    expect(stylesheet?.css).toBe(
      "/* styles/site.css */\n" +
        `.big { background: url("${url}"); }\n` +
        `.small { background: url("data:image/svg+xml;base64,${btoa("<svg/>")}"); }\n` +
        ".gone { background: url(./img/gone.png); }",
    );
    expect(stylesheet?.cssAssets.map((link) => [link.url, link.path])).toEqual([[url, "src/styles/img/big.svg"]]);
  });

  test("keeps CSS modules absent instead of inventing a shim", async () => {
    const moduleCss = "project:src/Card.module.css";
    expect(await pageStylesheet(options(
      { "src/Card.module.css": ".card {}" },
      graph([PAGE, moduleCss], [], [{ importer: PAGE, target: moduleCss }]),
    ))).toBeNull();
  });
});

describe.skipIf(tailwindDir() === null)("pageStylesheet Tailwind closure", () => {
  const entry = "project:src/styles/global.css";
  const tokens = "project:src/styles/tokens.css";

  async function productionTailwindGraph(
    pageEdges: Edge[] = [{ importer: PAGE, target: entry }],
  ): Promise<{ files: Record<string, string>; graph: ResolvedStyleGraph }> {
    const embedded = await tailwindStylesheets();
    const tailwindPackage = "npm:tailwindcss/root";
    return {
      files: {
        "src/styles/global.css": '@import "tailwindcss";\n@import "./tokens.css";\n.entry-sentinel { --entry: 1; }',
        "src/styles/tokens.css": "@theme { --spacing-special: 3rem; }\n.dep-sentinel { --dep: 1; }",
        [tailwindPackage]: embedded.tailwindcss,
      },
      graph: graph(
        [PAGE, tailwindPackage, tokens, entry],
        [],
        [
          ...pageEdges,
          { importer: entry, target: tailwindPackage },
          { importer: entry, target: tokens },
        ],
      ),
    };
  }

  test("does not append the Tailwind entry or imported dependency raw", async () => {
    const production = await productionTailwindGraph();
    const css = await stylesheetCss({
      ...options(production.files, production.graph),
      html: '<div class="p-special"></div>',
      tailwind: await tailwindStylesheets(),
    });
    expect(css?.match(/\.entry-sentinel/g)).toHaveLength(1);
    expect(css?.match(/\.dep-sentinel/g)).toHaveLength(1);
    expect(css).toContain(".p-special");
    expect(css).not.toContain("/* npm:tailwindcss/root */");
    expect(css).not.toContain("/* styles/tokens.css */");
  });

  test("rewrites each closure sheet's relative url() against that sheet, as the build has Tailwind rebase them", async () => {
    const production = await productionTailwindGraph();
    production.files["src/styles/global.css"] += "\n.entry-bg { background: url(./img/a.svg); }";
    production.files["src/styles/tokens.css"] += "\n.dep-bg { background: url(../icons/b.svg#i); }";
    production.files["src/styles/img/a.svg"] = "<svg>a</svg>";
    production.files["src/icons/b.svg"] = "<svg>b</svg>";
    const stylesheet = await pageStylesheet({
      ...options(production.files, production.graph),
      tailwind: await tailwindStylesheets(),
    });
    const b = `/assets/b.${md5Hex(new TextEncoder().encode("<svg>b</svg>")).slice(0, 8)}.svg`;
    expect(stylesheet?.css).toContain(`background: url("data:image/svg+xml;base64,${btoa("<svg>a</svg>")}")`);
    expect(stylesheet?.css).toContain(`background: url("${b}#i")`);
    expect(stylesheet?.cssAssets.map((link) => [link.url, link.path])).toEqual([[b, "src/icons/b.svg"]]);
  });

  test("replaces the consumed closure at its canonical before/after position", async () => {
    const before = "npm:theme/before";
    const after = "npm:theme/after";
    const production = await productionTailwindGraph([
      { importer: PAGE, target: before },
      { importer: PAGE, target: entry },
      { importer: PAGE, target: after },
    ]);
    production.files[before] = ".same { color: red }";
    production.files[after] = ".same { color: blue }";
    production.files["src/styles/global.css"] += "\n.same { color: green }";
    production.graph.modules.push(before, after);
    const css = await stylesheetCss({
      ...options(production.files, production.graph),
      tailwind: await tailwindStylesheets(),
    });
    const beforeAt = css?.indexOf("color: red") ?? -1;
    const tailwindAt = css?.indexOf("color: green") ?? -1;
    const afterAt = css?.indexOf("color: blue") ?? -1;
    expect(beforeAt).toBeGreaterThanOrEqual(0);
    expect(tailwindAt).toBeGreaterThan(beforeAt);
    expect(afterAt).toBeGreaterThan(tailwindAt);
  });

  test("rejects a project CSS module inside the Tailwind import closure", async () => {
    const embedded = await tailwindStylesheets();
    const tailwindPackage = "npm:tailwindcss/root";
    const moduleCss = "project:src/styles/card.module.css";
    await expect(pageStylesheet({
      ...options(
        {
          "src/styles/global.css": '@import "tailwindcss";\n@import "./card.module.css";',
          "src/styles/card.module.css": ".card {}",
          [tailwindPackage]: embedded.tailwindcss,
        },
        graph(
          [PAGE, entry, tailwindPackage, moduleCss],
          [],
          [
            { importer: PAGE, target: entry },
            { importer: entry, target: tailwindPackage },
            { importer: entry, target: moduleCss },
          ],
        ),
      ),
      tailwind: embedded,
    })).rejects.toThrow(/CSS module/);
  });

  test("takes candidates from decoded class values and both injected script categories", async () => {
    const production = await productionTailwindGraph();
    const scripts: InjectedScripts = {
      headInline: [`document.body.classList.add("underline")`],
      page: [`node.className = "italic"`],
    };
    const css = await stylesheetCss({
      ...options(
        production.files,
        production.graph,
      ),
      html: `<!-- class="text-red-500" --><style>.mt-8{}</style><p title="font-bold">text-blue-500</p><i class="[&amp;>svg]:block"></i>`,
      scripts,
      tailwind: await tailwindStylesheets(),
    });
    expect(css).toContain(".underline");
    expect(css).toContain(".italic");
    expect(css).toContain("svg");
    expect(css).not.toContain(".text-red-500");
    expect(css).not.toContain(".mt-8");
    expect(css).not.toContain(".font-bold");
    expect(css).not.toContain(".text-blue-500");
  });

  test("fails loudly when Tailwind sources were not embedded", async () => {
    await expect(pageStylesheet(options(
      { "src/styles/global.css": '@import "tailwindcss";' },
      graph([PAGE, entry], [], [{ importer: PAGE, target: entry }]),
    ))).rejects.toBeInstanceOf(TailwindNotConfiguredError);
  });
});
