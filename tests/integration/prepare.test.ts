import { afterAll, afterEach, beforeAll, describe, expect, mock, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import {
  ANY_PROJECT_IMPORTER,
  BROWSER_BUNDLE_MODULE_PREFIX,
  parsePreparedSite,
  TAILWIND_MODULE_PREFIX,
  TAILWIND_RUNTIME_MODULE_ID,
  serializePreparedSite,
  type ArtifactModule,
  type PreparedSite,
} from "@pletivo/core/artifact";
import { __resetForTests } from "../../packages/pletivo/src/astro-host/runner";
import { bundleBrowserGraph } from "../../packages/pletivo/src/prepare/browser-bundle";
import { emitArtifact } from "../../packages/pletivo/src/prepare/emit";
import { PrepareError, prepare } from "../../packages/pletivo/src/prepare/index";
import * as tailwindModules from "../../packages/pletivo/src/prepare/tailwind-modules";

const TAILWIND_MODULES = path.resolve(import.meta.dir, "../../packages/pletivo/src/prepare/tailwind-modules.ts");

const fixtures = path.join(import.meta.dir, "../fixture-prepare");
const project = path.join(fixtures, "project");
const vendorProject = path.resolve(import.meta.dir, "../../packages/workers/test/fixture-vendor");
const temporaryDirectories: string[] = [];

afterEach(() => {
  __resetForTests();
});

afterAll(async () => {
  await Promise.all(temporaryDirectories.map((directory) => fs.rm(directory, { recursive: true })));
});

describe("pletivo prepare", () => {
  test("closes extensionless virtual A to B to npm and preserves importer-aware nested packages", async () => {
    const site = await prepare(project);
    const virtualA = targetFor(site, "project:src/pages/index.tsx", "virtual:a");
    const virtualB = targetFor(site, virtualA, "virtual:b");
    const virtualLeaf = targetFor(site, virtualB, "virtual-leaf");
    expect(virtualA).toStartWith("virtual:");
    expect(virtualB).toStartWith("virtual:");
    expect(virtualLeaf).toStartWith("npm:");

    const parentA = targetFor(site, "project:src/pages/index.tsx", "parent-a");
    const parentB = targetFor(site, "project:src/pages/index.tsx", "parent-b");
    const sharedA = targetFor(site, parentA, "shared-instance");
    const sharedB = targetFor(site, parentB, "shared-instance");
    expect(sharedA).not.toBe(sharedB);
    expect(moduleById(site, sharedA).source).toContain('"one"');
    expect(moduleById(site, sharedB).source).toContain('"two"');

    const helper = targetFor(site, virtualA, "./helper.ts");
    expect(moduleById(site, helper).source).toContain(":helper");
  });

  test("resolves package exports with explicit Worker conditions", async () => {
    const site = await prepare(project);
    const workerModule = targetFor(
      site,
      "project:src/pages/index.tsx",
      "worker-conditions",
    );
    expect(moduleById(site, workerModule).source).toContain("workerd-condition");
    expect(moduleById(site, workerModule).source).not.toContain("bun-condition");
  });

  test("carries hoisted Astro and CSS graphs outside the project root", async () => {
    const site = await prepare(project);
    const card = site.artifact.modules.find((module) => module.compilePath?.endsWith("/Card.astro"));
    const css = site.artifact.modules.find((module) => module.compilePath?.endsWith("/card.css"));
    const theme = site.artifact.modules.find((module) => module.compilePath?.endsWith("/theme.css"));
    expect(card?.kind).toBe("astro");
    expect(card?.compilePath).toStartWith("../node_modules/");
    expect(css?.kind).toBe("css");
    expect(theme?.kind).toBe("css");
    if (!css || !theme) throw new Error("Expected both hoisted CSS modules");
    expect(targetFor(site, css.id, "./theme.css")).toBe(theme.id);
  });

  test("retains TSX and JSON loader kinds", async () => {
    const site = await prepare(project);
    const kinds = new Map(site.artifact.modules.map((module) => [module.compilePath, module.kind]));
    expect([...kinds].some(([file, kind]) => file?.endsWith("/format-pkg/index.tsx") && kind === "tsx")).toBe(true);
    expect([...kinds].some(([file, kind]) => file?.endsWith("/format-pkg/data.json") && kind === "json")).toBe(true);
  });

  test("uses collision-proof virtual IDs", async () => {
    const site = await prepare(project);
    const slash = targetFor(site, "project:src/pages/index.tsx", "virtual:a/b");
    const question = targetFor(site, "project:src/pages/index.tsx", "virtual:a?b");
    expect(slash).not.toBe(question);
    expect(moduleById(site, slash).source).toContain("slash");
    expect(moduleById(site, question).source).toContain("question");
  });

  test("rejects unresolved modules and unsupported loaders fatally", async () => {
    await expectPrepareError(path.join(fixtures, "fatal-unresolved"), "could not resolve");
    await expectPrepareError(path.join(fixtures, "fatal-loader"), "unsupported module extension");
  });

  test.each(["raw", "inline", "url", "lang=text&raw", "url&v=1", "raw=true"])(
    "leaves project ?%s imports to the consumer while validating their files",
    async (query) => {
      const directory = await temporaryRepository();
      await fs.mkdir(path.join(directory, "src/pages"), { recursive: true });
      await fs.writeFile(path.join(directory, "src/data.txt"), "query import body\n");
      await fs.writeFile(
        path.join(directory, "src/pages/index.ts"),
        `import value from "../data.txt?${query}"; export default value;\n`,
      );
      const site = await prepare(directory);
      expect(site.artifact.modules).toEqual([]);
      expect(site.artifact.resolutions).toEqual([]);

      await fs.unlink(path.join(directory, "src/data.txt"));
      __resetForTests();
      await expectPrepareError(directory, "could not resolve");
    },
  );

  test("does not silently accept unsupported project query imports", async () => {
    const directory = await temporaryRepository();
    await fs.mkdir(path.join(directory, "src/pages"), { recursive: true });
    await fs.writeFile(path.join(directory, "src/data.txt"), "query import body\n");
    await fs.writeFile(
      path.join(directory, "src/pages/index.ts"),
      'import value from "../data.txt?unknown"; export default value;\n',
    );
    await expectPrepareError(directory, "could not resolve");
  });

  for (const query of ["raw", "inline", "url"]) {
    test.each([
      { specifier: "../data", file: "data.ts", source: "export default 1;", accepted: true },
      { specifier: "../data", file: "data/index.ts", source: "export default 1;", accepted: true },
      { specifier: "../data", file: "data.json", source: "{}", accepted: false },
      { specifier: "../data", file: "data.css", source: "p {}", accepted: false },
      { specifier: "../data", file: "data/index.json", source: "{}", accepted: false },
      { specifier: "../data.mjs", file: "data.ts", source: "export default 1;", accepted: true },
      { specifier: "../data.cjs", file: "data.mts", source: "export default 1;", accepted: true },
      { specifier: "../data.js", file: "data.jsx", source: "export default 1;", accepted: false },
      { specifier: "../data.json", file: "data.json", source: "{}", accepted: true },
    ])(`matches consumer resolution for $specifier?${query} with $file`, async ({ specifier, file, source, accepted }) => {
      const directory = await temporaryRepository();
      await fs.mkdir(path.join(directory, "src/pages"), { recursive: true });
      const target = path.join(directory, "src", file);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, source);
      await fs.writeFile(
        path.join(directory, "src/pages/index.ts"),
        `import value from "${specifier}?${query}"; export default value;\n`,
      );
      if (!accepted) {
        await expectPrepareError(directory, "could not resolve");
        return;
      }
      const site = await prepare(directory);
      expect(site.artifact.modules).toEqual([]);
      expect(site.artifact.resolutions).toEqual([]);
    });
  }

  test("rejects malformed carried and virtual modules with importer context", async () => {
    const malformedPackage = await capturedPrepareError(path.join(fixtures, "fatal-malformed-npm"));
    expect(malformedPackage.message).toContain("could not parse imports");
    expect(malformedPackage.message).toContain("importer \"npm:");
    __resetForTests();
    const malformedVirtual = await capturedPrepareError(path.join(fixtures, "fatal-malformed-virtual"));
    expect(malformedVirtual.message).toContain("could not parse imports");
    expect(malformedVirtual.message).toContain("importer \"virtual:");
  });

  test("rejects CommonJS JavaScript, CJS, and CTS modules", async () => {
    await expectPrepareError(path.join(fixtures, "fatal-commonjs-js"), "CommonJS module.exports");
    await expectPrepareError(path.join(fixtures, "fatal-commonjs-cjs"), "CommonJS .cjs");
    await expectPrepareError(path.join(fixtures, "fatal-commonjs-cts"), "CommonJS .cts");
  });

  describe("Tailwind @plugin and @config", () => {
    const CJS_PLUGIN = {
      "node_modules/cjs-plugin/package.json": JSON.stringify({ name: "cjs-plugin", main: "index.js" }),
      "node_modules/cjs-plugin/index.js":
        'const { prefix } = require("cjs-helper");\n' +
        "module.exports = function ({ addUtilities }) {\n" +
        "  addUtilities({ [`.${prefix}-box`]: { display: \"block\" } });\n" +
        "};\n",
      "node_modules/cjs-helper/package.json": JSON.stringify({ name: "cjs-helper", main: "index.js" }),
      "node_modules/cjs-helper/index.js": 'exports.prefix = "helper";\n',
      "node_modules/esm-config/package.json": JSON.stringify({
        name: "esm-config",
        type: "module",
        exports: { ".": { import: "./config.js", require: "./config.cjs" } },
      }),
      "node_modules/esm-config/config.js": 'export default { theme: { extend: { colors: { brand: "#123456" } } } };\n',
    };

    test("bundles a CommonJS plugin and its dependency into one ES module per stylesheet rule", async () => {
      const directory = await projectWithFiles({
        ...CJS_PLUGIN,
        "src/styles/global.css":
          '/* @plugin "commented-out"; */\n' +
          '@plugin "cjs-plugin";\n' +
          '@plugin "cjs-plugin" { mode: strict; }\n' +
          "@config 'esm-config';\n",
      });
      const site = await prepare(directory);
      const plugin = targetFor(site, "project:src/styles/global.css", "@plugin cjs-plugin");
      expect(plugin).toStartWith(TAILWIND_MODULE_PREFIX);
      const bundled = moduleById(site, plugin);
      expect(bundled.kind).toBe("js");
      expect(bundled.source).toContain('"helper"');
      expect(bundled.source).not.toContain("require(");
      expect(bundled.source).not.toMatch(/^\s*import\s/m);
      expect(bundled.source).not.toContain("node_modules");

      const value: unknown = Reflect.get(await importSource(bundled.source), "default");
      expect(typeof value).toBe("function");
      const added: unknown[] = [];
      if (typeof value === "function") value({ addUtilities: (utilities: unknown) => added.push(utilities) });
      expect(added).toEqual([{ ".helper-box": { display: "block" } }]);

      const config = moduleById(site, targetFor(site, "project:src/styles/global.css", "@config esm-config"));
      expect(Reflect.get(await importSource(config.source), "default")).toEqual({
        theme: { extend: { colors: { brand: "#123456" } } },
      });

      const tailwindSpecifiers = site.artifact.resolutions
        .filter((resolution) => resolution.target.kind === "module" && resolution.target.id.startsWith(TAILWIND_MODULE_PREFIX))
        .map((resolution) => `${resolution.importer} ${resolution.specifier}`)
        .sort();
      expect(tailwindSpecifiers).toEqual([
        "project:src/styles/global.css @config esm-config",
        "project:src/styles/global.css @plugin cjs-plugin",
      ]);
      expect(parsePreparedSite(JSON.parse(serializePreparedSite(site)))).toEqual(
        parsePreparedSite(JSON.parse(serializePreparedSite(site))),
      );
    });

    test("writes pletivo's Tailwind for the isolate only when a stylesheet has a rule", async () => {
      const withRule = await prepare(await projectWithFiles({ ...CJS_PLUGIN, "src/styles/global.css": '@plugin "cjs-plugin";\n' }));
      const tailwind = moduleById(withRule, TAILWIND_RUNTIME_MODULE_ID);
      expect(tailwind.kind).toBe("js");
      expect(tailwind.source).not.toMatch(/^\s*import\s/m);
      expect(tailwind.source).not.toContain("node_modules");
      expect(typeof Reflect.get(await importSource(tailwind.source), "compile")).toBe("function");
      __resetForTests();
      // Not the project's: a `tailwindcss` installed there is never bundled.
      const shadowed = await prepare(
        await projectWithFiles({
          ...CJS_PLUGIN,
          "node_modules/tailwindcss/package.json": JSON.stringify({ name: "tailwindcss", exports: { ".": { import: "./lib.mjs" } } }),
          "node_modules/tailwindcss/lib.mjs": "export const compile = 'project copy';\n",
          "src/styles/global.css": '@plugin "cjs-plugin";\n',
        }),
      );
      expect(moduleById(shadowed, TAILWIND_RUNTIME_MODULE_ID).source).toBe(tailwind.source);
      __resetForTests();

      const withoutRule = await prepare(
        await projectWithFiles({ ...CJS_PLUGIN, "src/styles/global.css": '/* @plugin "cjs-plugin"; */\n.plain { color: red; }\n' }),
      );
      expect(withoutRule.artifact.modules.map((module) => module.id)).not.toContain(TAILWIND_RUNTIME_MODULE_ID);
    });

    test("refuses a project, naming its first rule's stylesheet, when pletivo's own Tailwind cannot be bundled", async () => {
      const directory = await projectWithFiles({ ...CJS_PLUGIN, "src/styles/global.css": '@plugin "cjs-plugin";\n' });
      const real = { ...tailwindModules };
      mock.module(TAILWIND_MODULES, () => ({
        ...real,
        bundleTailwindRuntime: () => Promise.reject(new real.TailwindModuleBundleError("bundling failed: tailwindcss is not installed")),
      }));
      let error: PrepareError;
      try {
        error = await capturedPrepareError(directory);
      } finally {
        mock.module(TAILWIND_MODULES, () => real);
      }
      expect(error.diagnostics).toHaveLength(1);
      expect(error.diagnostics[0]?.source).toEndWith("src/styles/global.css");
      expect(error.diagnostics[0]?.hook).toBe("tailwind");
      expect(error.message).toContain("pletivo's tailwindcss cannot be bundled for the Workers host");
      expect(error.message).toContain("tailwindcss is not installed");
      __resetForTests();
    });

    test("bundles the same bytes whatever the checkout root and the working directory", async () => {
      const files = {
        ...CJS_PLUGIN,
        // Bun's browser target would inline both as absolute paths.
        "node_modules/dirname-plugin/package.json": JSON.stringify({ name: "dirname-plugin", main: "index.js" }),
        "node_modules/dirname-plugin/index.js":
          "const where = typeof __dirname === \"string\" ? __dirname + \" \" + __filename : \"\";\n" +
          "module.exports = function ({ addBase }) { addBase({ \":root\": { \"--where\": JSON.stringify(where) } }); };\n",
        "src/styles/global.css": '@plugin "cjs-plugin";\n@plugin "dirname-plugin";\n@config "esm-config";\n',
      };
      const first = await projectWithFiles(files);
      const second = await projectWithFiles(files);
      const cwd = process.cwd();
      let fromFirst: PreparedSite;
      let fromRoot: PreparedSite;
      try {
        process.chdir(first);
        fromFirst = await prepare(first);
        __resetForTests();
        process.chdir(path.parse(second).root);
        fromRoot = await prepare(second);
      } finally {
        process.chdir(cwd);
      }
      expect(serializePreparedSite(fromRoot)).toBe(serializePreparedSite(fromFirst));
      for (const module of fromRoot.artifact.modules) {
        expect(module.source).not.toContain(second);
        expect(module.source).not.toContain(path.basename(second));
      }
    });

    test("answers an @import and a @plugin of the same package each with its own target", async () => {
      const directory = await projectWithFiles({
        "node_modules/dual/package.json": JSON.stringify({
          name: "dual",
          exports: { ".": { style: "./style.css", import: "./index.js", require: "./index.js" } },
        }),
        "node_modules/dual/style.css": ".dual { color: red; }\n",
        "node_modules/dual/index.js": "module.exports = function () {};\n",
        "src/styles/global.css": '@import "dual";\n@plugin "dual";\n',
      });
      const site = await prepare(directory);
      expect(moduleById(site, targetFor(site, "project:src/styles/global.css", "dual")).kind).toBe("css");
      expect(targetFor(site, "project:src/styles/global.css", "@plugin dual")).toStartWith(TAILWIND_MODULE_PREFIX);
    });

    test("gives a CommonJS plugin compiled from ESM by its default export", async () => {
      const directory = await projectWithFiles({
        ...CJS_PLUGIN,
        "node_modules/compiled-plugin/package.json": JSON.stringify({ name: "compiled-plugin", main: "index.js" }),
        "node_modules/compiled-plugin/index.js":
          '"use strict";\n' +
          'Object.defineProperty(exports, "__esModule", { value: true });\n' +
          'const { prefix } = require("cjs-helper");\n' +
          "exports.default = function ({ addUtilities }) { addUtilities({ [`.${prefix}-grid`]: { display: \"grid\" } }); };\n",
        "src/styles/global.css": '@plugin "compiled-plugin";\n',
      });
      const site = await prepare(directory);
      const bundled = moduleById(site, targetFor(site, "project:src/styles/global.css", "@plugin compiled-plugin"));
      const value: unknown = Reflect.get(await importSource(bundled.source), "default");
      expect(typeof value).toBe("function");
      const added: unknown[] = [];
      if (typeof value === "function") value({ addUtilities: (utilities: unknown) => added.push(utilities) });
      expect(added).toEqual([{ ".helper-grid": { display: "grid" } }]);
    });

    test("refuses a plugin that needs a Node built-in, naming the stylesheet and the rule", async () => {
      const directory = await projectWithFiles({
        "node_modules/fs-plugin/package.json": JSON.stringify({ name: "fs-plugin", main: "index.js" }),
        "node_modules/fs-plugin/index.js":
          'const fs = require("node:fs");\nmodule.exports = function () { fs.readFileSync("x"); };\n',
        "src/styles/global.css": '@plugin "fs-plugin";\n',
      });
      const error = await capturedPrepareError(directory);
      expect(error.diagnostics).toHaveLength(1);
      expect(error.diagnostics[0]?.source).toEndWith("src/styles/global.css");
      expect(error.message).toContain('@plugin "fs-plugin" cannot run in the Workers host');
      expect(error.message).toContain('"node:fs"');
    });

    test("refuses a plugin reading CommonJS module.id, which would embed a path", async () => {
      const directory = await projectWithFiles({
        "node_modules/id-plugin/package.json": JSON.stringify({ name: "id-plugin", main: "index.js" }),
        "node_modules/id-plugin/index.js": "const id = module.id;\nmodule.exports = function () { return id; };\n",
        "src/styles/global.css": '@plugin "id-plugin";\n',
      });
      const error = await capturedPrepareError(directory);
      expect(error.diagnostics).toHaveLength(1);
      expect(error.diagnostics[0]?.source).toEndWith("src/styles/global.css");
      expect(error.message).toContain('@plugin "id-plugin" cannot run in the Workers host');
      expect(error.message).toContain("module.id");
      __resetForTests();
    });

    test("refuses an unresolvable target and a project-local plugin file", async () => {
      const missing = await projectWithFiles({ "src/styles/global.css": '@plugin "not-installed";\n' });
      await expectPrepareError(missing, 'could not resolve @plugin "not-installed"');

      const local = await projectWithFiles({
        "tailwind.plugin.js": "export default function () {}\n",
        "src/styles/global.css": '@plugin "../../tailwind.plugin.js";\n',
      });
      await expectPrepareError(local, "only from installed packages");
    });
  });

  test("rejects routing configuration the Workers host ignores, an unknown scopedStyleStrategy and a non-boolean compressHTML", async () => {
    const error = await capturedPrepareError(path.join(fixtures, "fatal-routing"));
    expect(error.diagnostics.map((entry) => entry.hook)).toEqual(["base", "build.format", "scopedStyleStrategy", "compressHTML"]);
  });

  test("freezes build.inlineStylesheets and a numeric vite.build.assetsInlineLimit", async () => {
    const site = await prepare(await projectWithFiles({
      "astro.config.mjs": 'export default { build: { inlineStylesheets: "never" }, vite: { build: { assetsInlineLimit: 1024 } } };\n',
      "src/pages/index.astro": "<p>x</p>\n",
    }));
    expect(site.artifact.config.inlineStylesheets).toBe("never");
    expect(site.artifact.config.assetsInlineLimit).toBe(1024);
  });

  test("refuses a function vite.build.assetsInlineLimit and an unknown build.inlineStylesheets by name", async () => {
    const error = await capturedPrepareError(await projectWithFiles({
      "astro.config.mjs": 'export default { build: { inlineStylesheets: "sometimes" }, vite: { build: { assetsInlineLimit: () => true } } };\n',
      "src/pages/index.astro": "<p>x</p>\n",
    }));
    expect(error.diagnostics.map((entry) => entry.hook)).toEqual(["build.inlineStylesheets", "vite.build.assetsInlineLimit"]);
    expect(error.diagnostics.at(-1)?.reason).toContain("set a number of bytes");
  });

  test("rejects Worker-relevant pletivo config and source directories outside the root", async () => {
    await expectPrepareError(path.join(fixtures, "fatal-pletivo-routing"), "base");
    await expectPrepareError(path.join(fixtures, "fatal-hash-assets"), "hashAssets");
    await expectPrepareError(project, "source directory", { srcDir: ".." });
    await expectPrepareError(project, "source directory", { srcDir: path.resolve(fixtures) });
  });

  test("rejects injected routes, untagged markdown plugins, and unsupported scripts", async () => {
    const error = await capturedPrepareError(path.join(fixtures, "fatal-semantics"));
    expect(error.diagnostics.map((entry) => entry.hook)).toEqual([
      "astro:config:setup",
      "before-hydration",
      "markdown",
    ]);
    expect(error.diagnostics.at(-1)?.reason).toContain("no portable module reference");
  });

  test("refuses Astro middleware by name: the project's src/middleware and each addMiddleware()", async () => {
    const error = await capturedPrepareError(path.join(fixtures, "fatal-middleware"));
    expect(error.diagnostics).toEqual([
      { source: "src/middleware.ts", hook: "middleware", reason: "Astro middleware is not run by the Workers host" },
      {
        source: "adds-middleware",
        hook: "addMiddleware",
        reason: "middleware ./src/added-middleware.ts is not run by the Workers host",
      },
    ]);
  });

  test("carries i18n, trailingSlash and redirects, and lets pages import astro:i18n", async () => {
    const site = await prepare(path.join(fixtures, "routing"));
    expect(site.artifact.config).toEqual({
      i18n: {
        defaultLocale: "en",
        locales: ["en", { path: "spanish", codes: ["es", "es-AR"] }],
        routing: { prefixDefaultLocale: false },
        fallback: { es: "en" },
      },
      trailingSlash: "always",
      redirects: [
        { source: "/old", destination: "/new", status: 301 },
        { source: "/blog/[slug]", destination: "/posts/[slug]", status: 302 },
      ],
      scopedStyleStrategy: "attribute",
      compressHTML: true,
      inlineStylesheets: "auto",
      assetsInlineLimit: 4096,
      astroCollections: { legacyCollections: false },
    });
    expect(site.artifact.resolutions).toContainEqual({
      importer: "project:src/pages/index.astro",
      specifier: "astro:i18n",
      target: { kind: "external", specifier: "astro:i18n" },
    });
  });

  test("carries tagged markdown plugins as portable references and vendors their module", async () => {
    const site = await prepare(path.join(fixtures, "markdown-plugins"));
    expect(site.artifact.config.markdown).toEqual({
      remarkPlugins: [{ module: "portable-markdown", export: "remarkShout", options: { suffix: "!" } }],
      rehypePlugins: [{ module: "portable-markdown", export: "rehypeMark" }],
      remarkRehype: { allowDangerousHtml: true },
    });
    const plugins = targetFor(site, ANY_PROJECT_IMPORTER, "portable-markdown");
    expect(moduleById(site, plugins).source).toContain("remarkShout");
  });

  test("freezes an .mdx page's pipeline, the markdown plugins it extends included, and vendors its imports", async () => {
    const directory = await markdownPluginsCopy({
      "src/pages/notes.mdx": 'import { remarkShout } from "portable-markdown";\n\nexport const shout = typeof remarkShout;\n\n# Notes\n',
    });
    const site = await prepare(directory);
    expect(site.artifact.config.mdx).toEqual({
      remarkPlugins: [{ module: "portable-markdown", export: "remarkShout", options: { suffix: "!" } }],
      rehypePlugins: [{ module: "portable-markdown", export: "rehypeMark" }],
      gfm: true,
      astro: { experimentalHeadingIdCompat: false },
    });
    const imported = targetFor(site, "project:src/pages/notes.mdx", "portable-markdown");
    expect(moduleById(site, imported).source).toContain("remarkShout");
  });

  test("freezes mdx({...}) options and refuses an untagged mdx() plugin by name", async () => {
    // Any `@astrojs/mdx` file loads as pletivo's stub, which records what `mdx()` was given.
    const integration = {
      "node_modules/@astrojs/mdx/package.json": '{ "name": "@astrojs/mdx", "type": "module", "exports": { ".": "./index.js" } }\n',
      "node_modules/@astrojs/mdx/index.js": "export default function mdx() { throw new Error('the real @astrojs/mdx ran'); }\n",
      "src/pages/notes.mdx": "# Notes\n",
    };
    const config = (plugins: string) =>
      `import mdx from "@astrojs/mdx";\nimport { rehypeMark, remarkShout } from "portable-markdown";\n` +
      `export default { markdown: { remarkPlugins: [remarkShout] }, integrations: [mdx(${plugins})] };\n`;
    const frozen = await prepare(await markdownPluginsCopy({
      ...integration,
      "astro.config.mjs": config("{ rehypePlugins: [rehypeMark], gfm: false, extendMarkdownConfig: false }"),
    }));
    expect(frozen.artifact.config.mdx).toEqual({
      remarkPlugins: [],
      rehypePlugins: [{ module: "portable-markdown", export: "rehypeMark" }],
      gfm: false,
      astro: { experimentalHeadingIdCompat: false },
    });
    __resetForTests();

    const error = await capturedPrepareError(await markdownPluginsCopy({
      ...integration,
      "astro.config.mjs": config("{ remarkPlugins: [remarkShout, function remarkUntagged() {}] }"),
    }));
    expect(error.diagnostics).toContainEqual({
      source: "astro.config",
      hook: "mdx",
      reason: expect.stringContaining("mdx().remarkPlugins[1] (remarkUntagged) is a live function"),
    });
    __resetForTests();
  });

  test("leaves the MDX pipeline out of a project without .mdx files", async () => {
    const site = await prepare(path.join(fixtures, "markdown-plugins"));
    expect(site.artifact.config.mdx).toBeUndefined();
  });

  test("refuses an MDX plugin the Workers host cannot import, by name and config", async () => {
    const directory = await markdownPluginsCopy({
      "pletivo.config.ts": "export default { mdx: { remarkPlugins: [function remarkUntagged() {}] } };\n",
      "src/pages/notes.mdx": "# Notes\n",
    });
    const error = await capturedPrepareError(directory);
    expect(error.diagnostics).toContainEqual({
      source: "pletivo.config",
      hook: "mdx",
      reason: expect.stringContaining("mdx.remarkPlugins[0] (remarkUntagged) is a live function"),
    });
    __resetForTests();
  });

  test("carries a src/pages/.well-known page's imports and skips other dot entries", async () => {
    const copied = await copyFixtures(await temporaryDirectory());
    const files: Record<string, string> = {
      "src/pages/.well-known/about.tsx": `import { value } from "parent-a";\nexport default () => <p>{value}</p>;\n`,
      // Scanned, its import would fail prepare as unresolved.
      "src/.hidden/x.ts": `import "not-installed-anywhere";\n`,
      "src/pages/.well-known/.draft.ts": `import "not-installed-anywhere";\n`,
    };
    for (const [file, source] of Object.entries(files)) {
      await fs.mkdir(path.dirname(path.join(copied, file)), { recursive: true });
      await fs.writeFile(path.join(copied, file), source);
    }
    const site = await prepare(copied);
    expect(targetFor(site, "project:src/pages/.well-known/about.tsx", "parent-a")).toStartWith("npm:");
  });

  test("emits the canonical site as JSON and as a TypeScript module", async () => {
    const site = await prepare(project);
    const directory = await temporaryDirectory();
    const emitted = await emitArtifact(directory, site);
    const imported: unknown = await import(`${pathToFileURL(emitted.modulePath).href}?v=${Date.now()}`);
    const emittedSite = moduleExport(imported, "PREPARED");
    expect(JSON.stringify(emittedSite)).toBe(serializePreparedSite(site));
    expect(await fs.readFile(emitted.jsonPath, "utf8")).toBe(serializePreparedSite(site));
    expect(parsePreparedSite(JSON.parse(await fs.readFile(emitted.jsonPath, "utf8")))).toEqual(
      parsePreparedSite(JSON.parse(serializePreparedSite(site))),
    );
    expect((await fs.readdir(directory)).sort()).toEqual(["pletivo-artifact.json", "pletivo-artifact.ts"]);
  });

  test("answers a package for any project file when every project importer agrees", async () => {
    const site = await prepare(project);
    const viaPage = targetFor(site, "project:src/pages/index.tsx", "parent-a");
    expect(targetFor(site, ANY_PROJECT_IMPORTER, "parent-a")).toBe(viaPage);
    // Relative imports stay importer-aware; only bare specifiers are shared.
    expect(site.artifact.resolutions.some((edge) =>
      edge.importer === ANY_PROJECT_IMPORTER && edge.specifier.startsWith(".")
    )).toBe(false);
  });

  test("a failed CLI leaves an existing artifact unchanged", async () => {
    const directory = await temporaryRepository();
    await fs.cp(path.join(fixtures, "fatal-routing"), directory, { recursive: true });
    const output = path.join(directory, "out");
    await fs.mkdir(output);
    const modulePath = path.join(output, "pletivo-artifact.ts");
    await fs.writeFile(modulePath, "old-module\n");
    const cli = path.resolve(import.meta.dir, "../../packages/pletivo/src/cli.ts");
    const child = Bun.spawn(["bun", cli, "prepare", "--out", "out"], {
      cwd: directory,
      stdout: "pipe",
      stderr: "pipe",
    });
    await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(await child.exited).not.toBe(0);
    expect(await fs.readFile(modulePath, "utf8")).toBe("old-module\n");
  });

  test("is deterministic independently of discovery order", async () => {
    const first = await prepare(project);
    __resetForTests();
    const second = await prepare(project);
    expect(serializePreparedSite(second)).toBe(serializePreparedSite(first));
    expect(first.artifact.scripts.headInline).toEqual([
      "window.first = true;\n",
      "window.second = true;\n",
    ]);
  });

  test("is independent of the checkout root, including absolute Vite ids", async () => {
    const first = await prepare(project);
    const directory = await temporaryRepository();
    const copiedFixtures = path.join(directory, "fixture-prepare");
    await fs.cp(fixtures, copiedFixtures, { recursive: true });
    __resetForTests();
    const copied = await prepare(path.join(copiedFixtures, "project"));
    expect(serializePreparedSite(copied)).toBe(serializePreparedSite(first));
  });

  test("records only the Astro config for the bare fixture", async () => {
    const site = await prepare(project);
    expect(site.inputs).toEqual([await inputOf(project, "astro.config.mjs")]);
  });

  test("records the digests of the config, package manifest, and text lockfiles", async () => {
    const directory = await temporaryRepository();
    const copiedFixtures = path.join(directory, "fixture-prepare");
    await fs.cp(fixtures, copiedFixtures, { recursive: true });
    const copiedProject = path.join(copiedFixtures, "project");
    await fs.writeFile(path.join(copiedProject, "package.json"), '{ "name": "prepare-inputs", "private": true }\n');
    await fs.writeFile(path.join(copiedProject, "bun.lock"), "{}\n");
    await fs.writeFile(path.join(copiedProject, "package-lock.json"), '{ "lockfileVersion": 3 }\n');
    await fs.writeFile(path.join(copiedProject, "bun.lockb"), new Uint8Array([0, 1, 2]));
    await fs.writeFile(path.join(copiedProject, "pletivo.config.ts"), "export default {};\n");

    const site = await prepare(copiedProject);
    const expected = await Promise.all(
      ["astro.config.mjs", "bun.lock", "package-lock.json", "package.json", "pletivo.config.ts"].map(async (file) => ({
        path: file,
        digest: `sha256:${createHash("sha256").update(await fs.readFile(path.join(copiedProject, file))).digest("hex")}`,
      })),
    );
    expect(site.inputs).toEqual(expected);

    const emitted = await emitArtifact(await temporaryDirectory(), site);
    const imported: unknown = await import(`${pathToFileURL(emitted.modulePath).href}?v=${Date.now()}`);
    expect(parsePreparedSite(moduleExport(imported, "PREPARED")).inputs).toEqual(expected);
  });

  test("records a site that owns its install exactly as before, inside a workspace too", async () => {
    const workspace = await temporaryRepository();
    await fs.writeFile(path.join(workspace, "package.json"), '{ "private": true, "workspaces": ["fixture-prepare/*"] }\n');
    await fs.writeFile(path.join(workspace, "bun.lock"), "{}\n");
    const copiedProject = await copyFixtures(workspace);
    await fs.writeFile(path.join(copiedProject, "package.json"), '{ "name": "flat-site", "private": true }\n');
    await fs.writeFile(path.join(copiedProject, "bun.lock"), '{ "lockfileVersion": 1 }\n');

    const site = await prepare(copiedProject);
    expect(site.inputs).toEqual(
      await Promise.all(["astro.config.mjs", "bun.lock", "package.json"].map((file) => inputOf(copiedProject, file))),
    );
  });

  test("records a workspace member's root lockfile and manifest, so a root lockfile change is seen", async () => {
    const workspace = await temporaryRepository();
    await fs.writeFile(path.join(workspace, "package.json"), '{ "private": true, "workspaces": ["fixture-prepare/*"] }\n');
    await fs.writeFile(path.join(workspace, "bun.lock"), '{ "lockfileVersion": 1, "packages": {} }\n');
    const copiedProject = await copyFixtures(workspace);
    await fs.writeFile(path.join(copiedProject, "package.json"), '{ "name": "member-site", "private": true }\n');

    const before = await prepare(copiedProject);
    expect(before.inputs).toEqual([
      await inputOf(copiedProject, "astro.config.mjs"),
      await inputOf(copiedProject, "package.json"),
      { ...(await inputOf(workspace, "bun.lock")), path: "workspace:bun.lock" },
      { ...(await inputOf(workspace, "package.json")), path: "workspace:package.json" },
    ]);
    const emitted = await emitArtifact(await temporaryDirectory(), before);
    expect(parsePreparedSite(JSON.parse(await fs.readFile(emitted.jsonPath, "utf8"))).inputs).toEqual(before.inputs);

    await fs.writeFile(path.join(workspace, "bun.lock"), '{ "lockfileVersion": 1, "packages": { "preact": [] } }\n');
    __resetForTests();
    const after = await prepare(copiedProject);
    expect(JSON.stringify(after.inputs)).not.toBe(JSON.stringify(before.inputs));
    expect(after.inputs?.find((input) => input.path === "workspace:bun.lock")).toEqual({
      ...(await inputOf(workspace, "bun.lock")),
      path: "workspace:bun.lock",
    });
  });

  test("records nothing of an enclosing install that does not list the site", async () => {
    const workspace = await temporaryRepository();
    await fs.writeFile(path.join(workspace, "package.json"), '{ "private": true, "workspaces": ["packages/*"] }\n');
    await fs.writeFile(path.join(workspace, "bun.lock"), "{}\n");
    const copiedProject = await copyFixtures(workspace);
    await fs.writeFile(path.join(copiedProject, "package.json"), '{ "name": "not-a-member", "private": true }\n');

    const site = await prepare(copiedProject);
    expect(site.inputs).toEqual(
      await Promise.all(["astro.config.mjs", "package.json"].map((file) => inputOf(copiedProject, file))),
    );
  });

  test("does not look for a workspace above the repository root", async () => {
    const outside = await temporaryRepository();
    await fs.writeFile(path.join(outside, "package.json"), '{ "private": true, "workspaces": ["**"] }\n');
    const repository = path.join(outside, "repository");
    await fs.mkdir(path.join(repository, ".git"), { recursive: true });
    const copiedProject = await copyFixtures(repository);
    await fs.writeFile(path.join(copiedProject, "package.json"), '{ "name": "repository-site", "private": true }\n');

    const site = await prepare(copiedProject);
    expect(site.inputs).toEqual(
      await Promise.all(["astro.config.mjs", "package.json"].map((file) => inputOf(copiedProject, file))),
    );
  });

  test("looks up a symlinked site's workspace where the site really lives", async () => {
    const workspace = await temporaryRepository();
    await fs.writeFile(path.join(workspace, "package.json"), '{ "private": true, "workspaces": ["fixture-prepare/*"] }\n');
    const copiedProject = await copyFixtures(workspace);
    await fs.writeFile(path.join(copiedProject, "package.json"), '{ "name": "member-site", "private": true }\n');
    const link = path.join(await temporaryRepository(), "site");
    await fs.symlink(copiedProject, link);

    const site = await prepare(link);
    expect(site.inputs?.map((input) => input.path)).toEqual([
      "astro.config.mjs",
      "package.json",
      "workspace:package.json",
    ]);
  });
});

describe("pletivo prepare, subpath imports", () => {
  const PAGE = "project:src/pages/index.astro";
  const subpathProject = path.join(fixtures, "subpath-imports");

  test("carries what a package's own #… import names, by worker conditions on the server and browser ones in a script", async () => {
    const site = await prepare(subpathProject);
    const pkg = targetFor(site, PAGE, "#pkg");
    expect(pkg).toEndWith("/index.js");
    expect(moduleById(site, targetFor(site, pkg, "#side")).source).toContain("workerd-side");

    const code = bundleCode(site, browserTarget(site, ANY_PROJECT_IMPORTER, "#pkg"));
    expect(code).toContain("browser-side");
    expect(code).not.toContain("workerd-side");
  });

  test("leaves a project's #… import of its own file live, and closes what that file imports", async () => {
    const site = await prepare(subpathProject);
    const live = ["#runtime", "#lib/menu.ts"];
    const edges = [...site.artifact.resolutions, ...(site.artifact.browserResolutions ?? [])];
    expect(edges.filter((edge) => live.includes(edge.specifier))).toEqual([]);
    expect(site.artifact.modules.some((module) => module.source.includes('runtime = "'))).toBe(false);
    expect(bundleCode(site, browserTarget(site, ANY_PROJECT_IMPORTER, "subpath-pkg/extra"))).toContain("extra-module");
  });

  test("answers a #… import of a module the host provides with that module", async () => {
    const site = await prepare(subpathProject);
    expect(site.artifact.resolutions).toContainEqual({
      importer: PAGE,
      specifier: "#loaders",
      target: { kind: "external", specifier: "astro/loaders" },
    });
  });

  // The real Astro, not a copy of its map: its container reaches the middleware, and that the
  // `#astro-internal/ambient-manifest` import which `prepare` once took for a package.
  test("carries Astro's own astro/container, whose middleware imports #astro-internal/ambient-manifest", async () => {
    const nua = await fs.realpath(path.resolve(import.meta.dir, "../../node_modules/@nuasite/nua"));
    const directory = await plainProject({
      "src/pages/index.astro":
        '---\nimport { experimental_AstroContainer } from "astro/container";\n---\n<p>{typeof experimental_AstroContainer.create}</p>\n',
    });
    await fs.mkdir(path.join(directory, "node_modules"));
    await fs.symlink(path.dirname(Bun.resolveSync("astro/package.json", nua)), path.join(directory, "node_modules/astro"));

    const site = await prepare(directory);
    expect(targetFor(site, PAGE, "astro/container")).toEndWith("/dist/container/index.js");
    const ambient = site.artifact.modules.find((module) => module.id.endsWith("/dist/core/manifest/ambient.js"));
    if (!ambient) throw new Error("the container no longer reaches Astro's ambient manifest");
    expect(targetFor(site, ambient.id, "#astro-internal/ambient-manifest")).toEndWith("/dist/core/manifest/ambient-source.js");
  });

  test("names the importer, the import and the reason it has no target", async () => {
    const page = (specifier: string) => ({ "src/pages/index.astro": `---\nimport ${JSON.stringify(specifier)};\n---\n<p>x</p>\n` });
    const manifest = JSON.stringify({ imports: { "#lib/*": "./src/lib/*.ts", "#lib/private/*": null, "#gone": "./src/gone.ts" } });
    const undefinedKey = await plainProject({ ...page("#other"), "package.json": manifest });
    await expectPrepareError(undefinedKey, 'src/pages/index.astro (resolve): could not resolve "#other": "imports" in its package.json does not define it');
    const excluded = await plainProject({ ...page("#lib/private/x"), "package.json": manifest });
    await expectPrepareError(excluded, '"imports" key "#lib/private/*" in its package.json has no target');
    const missing = await plainProject({ ...page("#gone"), "package.json": manifest });
    await expectPrepareError(missing, 'could not resolve "#gone": no file matches');
  });

  test("refuses a query on a #… import that leaves the project, whose module would be the wrong value", async () => {
    const page = (specifier: string) => `---\nimport text from ${JSON.stringify(specifier)};\n---\n<p>{text}</p>\n`;
    const toPackage = await plainProject({
      "package.json": JSON.stringify({ imports: { "#ui": "some-package/file" } }),
      "src/pages/index.astro": page("#ui?raw"),
    });
    await expectPrepareError(toPackage, 'src/pages/index.astro (resolve): could not resolve "#ui?raw": it is mapped to "some-package/file"');
    const toWorkspace = await plainProject({
      "package.json": JSON.stringify({ imports: { "#shared/*": "./shared/*.ts" } }),
      "shared/label.ts": 'export default "label";\n',
      "site/src/pages/index.astro": page("#shared/label?raw"),
    });
    await expectPrepareError(path.join(toWorkspace, "site"), 'could not resolve "#shared/label?raw": it is mapped to a file outside the project');
  });

  test("carries a file outside the project a workspace root's map names, and refuses one inside it", async () => {
    const files = {
      "package.json": JSON.stringify({ imports: { "#shared/*": "./shared/*.ts", "#site/*": "./site/src/*" } }),
      "shared/label.ts": 'export const label = "shared-label";\n',
      "site/src/lib/own.ts": "export const own = 1;\n",
    };
    const outside = await plainProject({ ...files, "site/src/pages/index.astro": '---\nimport { label } from "#shared/label";\n---\n<p>{label}</p>\n' });
    const site = await prepare(path.join(outside, "site"));
    expect(moduleById(site, targetFor(site, PAGE, "#shared/label")).source).toContain("shared-label");
    __resetForTests();

    const inside = await plainProject({ ...files, "site/src/pages/index.astro": '---\nimport { own } from "#site/lib/own.ts";\n---\n<p>{own}</p>\n' });
    await expectPrepareError(path.join(inside, "site"), "define it in the project's own package.json");
  });
});

describe("pletivo prepare, browser scripts", () => {
  const browserProject = path.join(fixtures, "browser-scripts");

  test("a pletivo-native project carries no Astro collection semantics, so the isolate still fails on an unknown collection", async () => {
    const site = await prepare(browserProject);
    expect(site.artifact.config.astroCollections).toBeUndefined();
  });

  test("closes processed <script> imports with browser conditions, apart from the server graph", async () => {
    const site = await prepare(browserProject);
    const browser = site.artifact.browserResolutions ?? [];
    const pkg = browserTarget(site, ANY_PROJECT_IMPORTER, "browser-pkg");
    expect(bundleCode(site, pkg)).toContain("browser-condition");
    expect(bundleCode(site, pkg)).not.toContain("server-condition");

    // A project file the script imports contributes its own package imports.
    browserTarget(site, ANY_PROJECT_IMPORTER, "browser-pkg/extra");
    // is:inline is the browser's business; nothing is carried for it.
    expect(browser.some((edge) => edge.specifier === "inline-only-package")).toBe(false);
    // A carried component's script resolves from its own package identity.
    const widget = site.artifact.modules.find((module) => module.compilePath?.endsWith("/Widget.astro"));
    if (!widget) throw new Error("the component was not carried");
    const widgetDep = browserTarget(site, widget.id, "browser-dep");
    // The script's own imports never reach the server graph.
    expect(site.artifact.resolutions.some((edge) => edge.specifier === "browser-pkg")).toBe(false);

    // browser-dep, reached by both, is one module of a chunk both import, so it runs once.
    const depFiles = site.artifact.modules.filter((module) => module.source.includes("document.title=label"));
    expect(depFiles.map((module) => module.id)).toHaveLength(1);
    const chunk = depFiles[0]?.id ?? "";
    expect(chunk).toStartWith(BROWSER_BUNDLE_MODULE_PREFIX);
    expect(browser.filter((edge) => edge.target.kind === "module" && edge.target.id === chunk).map((edge) => edge.importer).sort())
      .toEqual([pkg, widgetDep].sort());
  });

  test("answers every browser import from the bundle, and carries a browser-only package file nowhere else", async () => {
    const site = await prepare(browserProject);
    const browser = site.artifact.browserResolutions ?? [];
    const bundle = site.artifact.modules.filter((module) => module.id.startsWith(BROWSER_BUNDLE_MODULE_PREFIX));
    expect(bundle.length).toBeGreaterThan(0);
    for (const edge of browser) {
      expect(edge.target.kind === "module" && edge.target.id.startsWith(BROWSER_BUNDLE_MODULE_PREFIX)).toBe(true);
    }
    // Each bundle file's import is answered under its own id.
    for (const module of bundle) {
      for (const match of module.source.matchAll(/from"(\.\/[^"]+)"/g)) {
        expect(browser.some((edge) => edge.importer === module.id && edge.specifier === match[1])).toBe(true);
      }
    }
    // browser-dep is imported by no server module: the artifact carries it only inside the bundle.
    expect(site.artifact.modules.some((module) => module.id.startsWith("npm:") && module.source.includes("document.title = label"))).toBe(false);
  });

  test("bundles a package's stylesheet, JSON and lazy import as the host serves them one by one", async () => {
    const directory = await projectWithFiles({
      "src/pages/index.astro": '<p>x</p>\n<script>\n  import { load, value } from "styled-pkg";\n  load().then(() => value);\n</script>\n',
      "node_modules/styled-pkg/package.json": JSON.stringify({ name: "styled-pkg", version: "1.0.0", type: "module", exports: "./index.js" }),
      "node_modules/styled-pkg/index.js":
        'import "./style.css";\nimport data from "./data.json";\nexport const value = data.answer;\nexport const load = () => import("./lazy.js");\n',
      "node_modules/styled-pkg/style.css": ".styled { color: red; }\n",
      "node_modules/styled-pkg/data.json": '{ "answer": 42 }\n',
      "node_modules/styled-pkg/lazy.js": 'export const lazy = "lazy-module";\n',
    });
    const site = await prepare(directory);
    const entry = browserTarget(site, ANY_PROJECT_IMPORTER, "styled-pkg");
    const code = bundleCode(site, entry);
    // Applied when the import runs, as the host applies a stylesheet it serves on its own.
    const style = site.artifact.modules.find((module) => module.source.includes("style.dataset.pletivoModule"));
    expect(style?.id).toBe(entry);
    expect(code).toMatch(/style\.dataset\.pletivoModule="npm:[0-9a-f]+\/style\.css"/);
    expect(code).toContain(".styled { color: red; }");
    expect(code).toContain("document.head.append(style)");
    expect(code).toContain("{answer:42}");
    // The lazy module is a chunk of its own, loaded only when the import runs.
    const lazySpecifier = /import\("(\.\/[^"]+)"\)/.exec(code)?.[1];
    const lazy = browserTarget(site, entry, lazySpecifier ?? "");
    expect(bundleCode(site, lazy)).toContain("lazy-module");
    expect(code).not.toContain("lazy-module");
  });

  test("refuses, naming the module, a browser graph whose import it does not answer", async () => {
    const entry: ArtifactModule = { id: "npm:pkg/index.js", kind: "js", source: 'import { dep } from "./dep.js";\nexport const value = dep;\n' };
    const error = await bundleBrowserGraph(new Map([[entry.id, entry]]), [
      { importer: ANY_PROJECT_IMPORTER, specifier: "pkg", target: { kind: "module", id: entry.id } },
    ]).then(
      () => null,
      (rejection: unknown) => rejection,
    );
    if (!(error instanceof PrepareError)) throw new Error(`expected a PrepareError, got ${String(error)}`);
    expect(error.message).toContain('npm:pkg/index.js (browser bundle): "./dep.js" is not in the browser graph');
  });

  test("bundles the same bytes whatever the checkout root", async () => {
    const first = await prepare(browserProject);
    const directory = await temporaryRepository();
    await fs.cp(browserProject, path.join(directory, "browser-scripts"), { recursive: true });
    __resetForTests();
    const copied = await prepare(path.join(directory, "browser-scripts"));
    expect(serializePreparedSite(copied)).toBe(serializePreparedSite(first));
  });

  test("refuses a script import that only exists on the server", async () => {
    const directory = await temporaryRepository();
    await fs.cp(browserProject, directory, { recursive: true });
    await fs.writeFile(
      path.join(directory, "src/pages/index.astro"),
      '<p>x</p>\n<script>\n  import { getCollection } from "astro:content";\n  getCollection("x");\n</script>\n',
    );
    await expectPrepareError(directory, "only exists on the server");
  });
});

describe("pletivo prepare on the vendor fixture", () => {
  let site: PreparedSite;

  beforeAll(async () => {
    site = await prepare(vendorProject);
  });

  test("freezes only config fields the Workers host consumes", () => {
    expect(site.artifact.config).toEqual({
      site: "https://vendor.example",
      scopedStyleStrategy: "attribute",
      compressHTML: true,
      inlineStylesheets: "auto",
      assetsInlineLimit: 4096,
      astroCollections: { legacyCollections: false },
    });
  });

  test("freezes supported injectScript bodies in semantic order", () => {
    expect(site.artifact.scripts).toEqual({
      headInline: ['window.__vendorDemo = "ready";\n'],
      page: [],
    });
  });

  test("carries npm source graphs with package-local identities and compile paths", () => {
    const paths = site.artifact.modules.map((module) => module.compilePath);
    expect(paths).toContain("node_modules/pletivo-vendor-demo/components/Badge.astro");
    expect(paths).toContain("node_modules/pletivo-vendor-demo/components/palette.ts");
    expect(paths).toContain("node_modules/pletivo-vendor-demo/index.js");
    expect(paths).toContain("node_modules/pletivo-vendor-demo/internal/title-case.js");
    expect(site.artifact.modules.every((module) => module.id.startsWith("npm:") || module.id.startsWith("virtual:"))).toBe(true);
  });

  test("keeps relative extension remapping importer-aware", () => {
    const palette = site.artifact.modules.find((module) => module.compilePath?.endsWith("/palette.ts"));
    const badge = site.artifact.modules.find((module) => module.compilePath?.endsWith("/Badge.astro"));
    if (!palette || !badge) throw new Error("Expected both vendor fixture modules");
    expect(site.artifact.resolutions).toContainEqual({
      importer: badge.id,
      specifier: "./palette.js",
      target: { kind: "module", id: palette.id },
    });
  });

  test("freezes virtual module source and its project resolution", () => {
    const frozen = site.artifact.modules.find((module) => module.id.startsWith("virtual:"));
    expect(frozen?.source).toContain('"positive":"#0a7d32"');
    expect(frozen?.kind).toBe("ts");
    expect(site.artifact.resolutions.some((edge) =>
      edge.specifier === "virtual:vendor-demo" && edge.target.kind === "module" && edge.target.id === frozen?.id
    )).toBe(true);
  });
});

/** Copy the prepare fixtures into `directory`; returns the copied project. */
async function copyFixtures(directory: string): Promise<string> {
  const copiedFixtures = path.join(directory, "fixture-prepare");
  await fs.cp(fixtures, copiedFixtures, { recursive: true });
  return path.join(copiedFixtures, "project");
}

async function inputOf(directory: string, file: string): Promise<{ path: string; digest: string }> {
  const digest = createHash("sha256").update(await fs.readFile(path.join(directory, file))).digest("hex");
  return { path: file, digest: `sha256:${digest}` };
}

async function temporaryDirectory(): Promise<string> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "pletivo-prepare-"));
  temporaryDirectories.push(directory);
  return directory;
}

/** A temp dir that holds `.git`, so the workspace search never looks above it. */
async function temporaryRepository(): Promise<string> {
  const directory = await temporaryDirectory();
  await fs.mkdir(path.join(directory, ".git"));
  return directory;
}

/** A temporary repository holding `files`, keyed by path relative to its root. */
async function projectWithFiles(files: Readonly<Record<string, string>>): Promise<string> {
  const directory = await temporaryRepository();
  for (const [file, source] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(directory, file)), { recursive: true });
    await fs.writeFile(path.join(directory, file), source);
  }
  return directory;
}

/** A temporary directory holding `files`, no repository and no `node_modules`. */
async function plainProject(files: Readonly<Record<string, string>>): Promise<string> {
  const directory = await temporaryDirectory();
  for (const [file, source] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(directory, file)), { recursive: true });
    await fs.writeFile(path.join(directory, file), source);
  }
  return directory;
}

/** The markdown-plugins fixture, copied into a temporary repository with `files` added. */
async function markdownPluginsCopy(files: Readonly<Record<string, string>>): Promise<string> {
  const directory = await temporaryRepository();
  await fs.cp(path.join(fixtures, "markdown-plugins"), directory, { recursive: true });
  for (const [file, source] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(directory, file)), { recursive: true });
    await fs.writeFile(path.join(directory, file), source);
  }
  return directory;
}

/** Import an ES module from its source text. */
async function importSource(source: string): Promise<object> {
  const file = path.join(await temporaryDirectory(), "module.mjs");
  await fs.writeFile(file, source);
  const imported: unknown = await import(pathToFileURL(file).href);
  if (typeof imported !== "object" || imported === null) throw new Error("import did not produce a namespace");
  return imported;
}

function targetFor(site: unknown, importer: string, specifier: string): string {
  const parsed = parsePreparedSite(site);
  const edge = parsed.artifact.resolutions.find(
    (candidate) => candidate.importer === importer && candidate.specifier === specifier,
  );
  if (!edge || edge.target.kind !== "module") {
    throw new Error(`Missing module resolution ${importer} -> ${specifier}`);
  }
  return edge.target.id;
}

function browserTarget(site: PreparedSite, importer: string, specifier: string): string {
  const edge = (site.artifact.browserResolutions ?? []).find(
    (candidate) => candidate.importer === importer && candidate.specifier === specifier,
  );
  if (edge?.target.kind !== "module") throw new Error(`Missing browser resolution ${importer} -> ${specifier}`);
  return edge.target.id;
}

/** A bundle file's code; fails for a module that is not one. */
function bundleCode(site: PreparedSite, id: string): string {
  expect(id).toStartWith(BROWSER_BUNDLE_MODULE_PREFIX);
  return moduleById(site, id).source;
}

function moduleById(site: unknown, id: string) {
  const module = parsePreparedSite(site).artifact.modules.find((candidate) => candidate.id === id);
  if (!module) throw new Error(`Missing module ${id}`);
  return module;
}

async function expectPrepareError(
  root: string,
  message: string,
  options?: Parameters<typeof prepare>[1],
): Promise<void> {
  const error = await capturedPrepareError(root, options);
  expect(error.message).toContain(message);
  __resetForTests();
}

async function capturedPrepareError(
  root: string,
  options?: Parameters<typeof prepare>[1],
): Promise<PrepareError> {
  try {
    await prepare(root, options);
  } catch (error) {
    if (error instanceof PrepareError) return error;
    throw error;
  }
  throw new Error(`Expected prepare to fail for ${root}`);
}

function moduleExport(moduleValue: unknown, name: string): unknown {
  if (typeof moduleValue !== "object" || moduleValue === null) {
    throw new Error("Generated artifact module did not export an object");
  }
  return Reflect.get(moduleValue, name);
}
