/**
 * The seam a Durable Object composes: a store that reads a project, and a host that
 * serves it. Both exercised without a Durable Object under them, which is the point of
 * the split — `example-playground/` wires the same two objects to a real workspace.
 */

import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import {
  ARTIFACT_VERSION,
  ArtifactVersionError,
  digestArtifactInput,
} from "@pletivo/core/artifact";
import { loadProjectArtifact, UnsupportedArtifactExternalError } from "../src/artifact.ts";
import type {
  ParseOptions,
  ParseResult,
  TransformOptions,
  TransformResult,
} from "@astrojs/compiler/types";
import { createAstroCompiler, type AstroCompiler } from "../src/astro-compiler.ts";
import { ContentFiles, createProjectAssetsView, probeImage } from "../src/content-files.ts";
import {
  BROWSER_MODULE_FORMAT,
  browserGraphOf,
  BrowserModuleError,
  UnresolvedBrowserImportError,
} from "../src/browser-modules.ts";
import {
  createProjectHost,
  GeneratedAssetRetentionError,
  ProjectArtifactError,
  type BrowserModuleErrorEvent,
  type ProjectHostOptions,
  type RenderEvent,
} from "../src/project-host.ts";
import {
  CssAssetNotFoundError,
  CssAssetUrlError,
  MAX_CSS_ASSET_TARGETS,
  type CssAssetTarget,
} from "../src/css-assets.ts";
import { MemoryGeneratedAssetStore, type GeneratedAssetStore } from "../src/generated-asset-store.ts";
import { type PhaseTiming, withPhaseTimings } from "../src/phase-timing.ts";
import {
  RouteNotFoundError,
  type DynamicWorkerCode,
  type DynamicWorkerStub,
  type WorkerLoaderBinding,
} from "../src/render.ts";
import { createMapProjectStore, type ProjectStore } from "../src/project-store.ts";
import {
  createWorkspaceProjectStore,
  WorkspaceSnapshotChangedError,
  type WorkspaceDirent,
  type WorkspaceFiles,
} from "../src/workspace-store.ts";
import { astroWasmModule } from "./astro-wasm.ts";
import { FileLoader } from "./file-loader.ts";
import { tailwindDir, tailwindStylesheets } from "./tailwind-sources.ts";

const compiler = createAstroCompiler(await astroWasmModule());
const loader = new FileLoader();
afterAll(() => loader.cleanup());
const TAILWIND = tailwindDir() === null ? undefined : await tailwindStylesheets();

const PAGE = `---
const title = "Home";
---
<html lang="en"><head><title>{title}</title></head><body><h1>{title}</h1></body></html>
<style>h1 { color: rebeccapurple; }</style>
`;

/** A workspace held in plain objects: directory path -> its entries. */
class FakeWorkspace implements WorkspaceFiles {
  readonly reads: string[] = [];
  onRead: ((path: string) => void) | undefined;
  #revision = 1;
  readonly #text = new Map<string, string>();
  readonly #bytes = new Map<string, Uint8Array>();

  write(path: string, content: string | Uint8Array): void {
    if (typeof content === "string") this.#text.set(path, content);
    else this.#bytes.set(path, content);
    this.#revision++;
  }

  get revision(): number {
    return this.#revision;
  }

  #paths(): string[] {
    return [...this.#text.keys(), ...this.#bytes.keys()];
  }

  readdirSync(path: string): WorkspaceDirent[] {
    const prefix = path === "/" ? "/" : `${path}/`;
    const names = new Map<string, boolean>();
    for (const file of this.#paths()) {
      if (!file.startsWith(prefix)) continue;
      const rest = file.slice(prefix.length);
      const slash = rest.indexOf("/");
      if (slash === -1) names.set(rest, false);
      else names.set(rest.slice(0, slash), true);
    }
    return [...names].map(([name, isDirectory]) => ({
      name,
      isFile: () => !isDirectory,
      isDirectory: () => isDirectory,
    }));
  }

  readFileSync(path: string, encoding?: "utf-8"): string | Uint8Array {
    this.reads.push(path);
    this.onRead?.(path);
    const text = this.#text.get(path);
    if (text !== undefined) return encoding ? text : new TextEncoder().encode(text);
    const bytes = this.#bytes.get(path);
    if (bytes !== undefined) return encoding ? new TextDecoder().decode(bytes) : bytes;
    throw Object.assign(new Error(`no such file: ${path}`), { code: "ENOENT" });
  }

  statSync(path: string): { size: number } {
    const text = this.#text.get(path);
    if (text !== undefined) return { size: new TextEncoder().encode(text).byteLength };
    const bytes = this.#bytes.get(path);
    if (bytes !== undefined) return { size: bytes.byteLength };
    throw Object.assign(new Error(`no such file: ${path}`), { code: "ENOENT" });
  }
}

function hostOf(store: ProjectStore) {
  return createProjectHost({ store, loader, compiler });
}

/** The compiler, with the filename of every `transform` recorded. */
function countingCompiler(): { compiler: AstroCompiler; transformed: string[] } {
  const transformed: string[] = [];
  return {
    transformed,
    compiler: {
      transform(source: string, options?: TransformOptions): Promise<TransformResult> {
        transformed.push(options?.filename ?? "");
        return compiler.transform(source, options);
      },
      parse(source: string, options?: ParseOptions): Promise<ParseResult> {
        return compiler.parse(source, options);
      },
    },
  };
}

describe("createWorkspaceProjectStore", () => {
  test("walks the tree under the root and keys files relative to it", async () => {
    const workspace = new FakeWorkspace();
    workspace.write("/project/src/pages/index.astro", PAGE);
    workspace.write("/project/src/styles/site.css", "body { margin: 0 }");
    workspace.write("/project/package.json", `{"name":"demo"}`);
    workspace.write("/elsewhere/ignored.astro", PAGE);

    const store = createWorkspaceProjectStore(workspace, {
      root: "/project",
      revision: () => workspace.revision,
    });
    const { files } = await store.snapshot();

    expect([...files.keys()].sort()).toEqual([
      "package.json",
      "src/pages/index.astro",
      "src/styles/site.css",
    ]);
  });

  test("reads images as bytes rather than text", async () => {
    const workspace = new FakeWorkspace();
    workspace.write("/src/pages/index.astro", PAGE);
    // A one-pixel GIF, which is bytes no decoder would round-trip.
    workspace.write(
      "/src/hero.gif",
      Uint8Array.from(atob("R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw=="), (char) =>
        char.charCodeAt(0),
      ),
    );

    const store = createWorkspaceProjectStore(workspace, { revision: () => workspace.revision });
    const { files, assets } = await store.snapshot();

    expect(files.has("src/hero.gif")).toBe(false);
    const info = await assets.info("src/hero.gif");
    expect(info?.format).toBe("gif");
    const output = `/_astro/hero.${info?.hash}.gif`;
    expect((await assets.resolveOutput(output))?.bytes).toBeInstanceOf(Uint8Array);
  });

  test("skips node_modules and the other build directories", async () => {
    const workspace = new FakeWorkspace();
    workspace.write("/src/pages/index.astro", PAGE);
    workspace.write("/node_modules/preact/index.js", "export default 1;");
    workspace.write("/dist/index.html", "<html></html>");

    const store = createWorkspaceProjectStore(workspace, { revision: () => workspace.revision });
    const { files } = await store.snapshot();

    expect([...files.keys()]).toEqual(["src/pages/index.astro"]);
  });

  test("leaves out a file over maxFileBytes rather than reading it", async () => {
    const workspace = new FakeWorkspace();
    workspace.write("/src/pages/index.astro", PAGE);
    workspace.write("/src/huge.json", "x".repeat(2048));

    const store = createWorkspaceProjectStore(workspace, {
      revision: () => workspace.revision,
      maxFileBytes: 1024,
    });
    const { files } = await store.snapshot();

    expect(files.has("src/huge.json")).toBe(false);
    expect(workspace.reads).not.toContain("/src/huge.json");
  });

  describe("the revision gate", () => {
    test("an unchanged workspace is not read twice, and hands back the same maps", async () => {
      const workspace = new FakeWorkspace();
      workspace.write("/src/pages/index.astro", PAGE);
      const store = createWorkspaceProjectStore(workspace, { revision: () => workspace.revision });

      const first = await store.snapshot();
      const readsAfterFirst = workspace.reads.length;
      const second = await store.snapshot();

      expect(workspace.reads.length).toBe(readsAfterFirst);
      // The same object, so a caller that already walked this snapshot can tell it did.
      // The compile cache does not need this — an equal source hits either way — but it
      // is why an unchanged workspace costs one SQL lookup. See project-store.ts.
      expect(second.files).toBe(first.files);
      expect(second.files.get("src/pages/index.astro")).toBe(
        first.files.get("src/pages/index.astro"),
      );
    });

    test("a write is picked up", async () => {
      const workspace = new FakeWorkspace();
      workspace.write("/src/pages/index.astro", PAGE);
      const store = createWorkspaceProjectStore(workspace, { revision: () => workspace.revision });

      await store.snapshot();
      workspace.write("/src/pages/about.astro", "<html><body><p>about</p></body></html>\n");
      const after = await store.snapshot();

      expect([...after.files.keys()].sort()).toEqual([
        "src/pages/about.astro",
        "src/pages/index.astro",
      ]);
    });
  });

});

describe("createProjectHost", () => {
  test("renders a page out of the store", async () => {
    const host = hostOf(createMapProjectStore(new Map([["src/pages/index.astro", PAGE]])));

    const response = await host.fetch(new Request("https://example.test/"));

    expect(response.status).toBe(200);
    expect(response.headers.get("x-pletivo-page")).toBe("src/pages/index.astro");
    expect(await response.text()).toContain("<h1");
  });

  test("reports the listing and the wait for a warm-up before a page's render phases", async () => {
    const host = hostOf(createMapProjectStore(new Map([["src/pages/index.astro", PAGE]])));
    const phases: PhaseTiming[] = [];

    const response = await withPhaseTimings((timing) => phases.push(timing), () => host.fetch(new Request("https://example.test/")));

    expect(response.status).toBe(200);
    expect(phases.map((phase) => phase.name)).toEqual(["listing", "warm-wait", "compile", "isolate-key", "isolate-render", "stylesheet"]);
  });

  test("serves the file the page it just rendered links to", async () => {
    // A `?url` import, since the page's CSS is inlined and no longer a file anyone has
    // to fetch. This is the only thing left that fills the host's asset map, so it is
    // the only thing that can cover it.
    const host = hostOf(
      createMapProjectStore(
        new Map([
          [
            "src/pages/index.astro",
            '---\nimport formUrl from "../scripts/form.js?url";\n---\n' +
              "<html><head><title>t</title></head><body><script src={formUrl}></script></body></html>\n",
          ],
          ["src/scripts/form.js", "console.log('form');\n"],
        ]),
      ),
    );

    const html = await (await host.fetch(new Request("https://example.test/"))).text();
    const src = /src="([^"]+\.js)"/.exec(html)?.[1];
    expect(src).toBeString();

    const asset = await host.fetch(new Request(`https://example.test${src}`));
    expect(asset.status).toBe(200);
    expect(asset.headers.get("content-type")).toStartWith("text/javascript");
    expect(await asset.text()).toBe("console.log('form');\n");
  });

  test("does not probe unrelated images during an ordinary page fetch", async () => {
    let probes = 0;
    const bytes = Uint8Array.from(
      atob("R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw=="),
      (char) => char.charCodeAt(0),
    );
    const assets = createProjectAssetsView(
      new Map([["src/assets/hero.gif", bytes]]),
      (source, path) => {
        probes++;
        return probeImage(source, path);
      },
    );
    const host = hostOf(
      createMapProjectStore(new Map([["src/pages/index.astro", PAGE]]), assets),
    );

    expect((await host.fetch(new Request("https://example.test/"))).status).toBe(200);
    expect(probes).toBe(0);
  });

  test("returns known metadata-only image output as 404 without rendering a page", async () => {
    const host = hostOf(
      createMapProjectStore(
        new Map([["src/pages/index.astro", `---\nthrow new Error("page ran");\n---\n<p>x</p>\n`]]),
        new Map([
          [
            "src/assets/hero.png",
            { width: 4, height: 4, format: "png", hash: "12345678" },
          ],
        ]),
      ),
    );

    const response = await host.fetch(
      new Request("https://example.test/_astro/hero.12345678.png"),
    );
    expect(response.status).toBe(404);
    expect(await response.text()).not.toContain("page ran");
  });

  test("turns ambiguous exact image output into a 500 response", async () => {
    const metadata = { width: 4, height: 4, format: "png", hash: "12345678" };
    const host = hostOf(
      createMapProjectStore(
        new Map([["src/pages/index.astro", PAGE]]),
        new Map([
          ["a/hero.png", metadata],
          ["b/hero.png", { ...metadata }],
        ]),
      ),
    );

    const response = await host.fetch(
      new Request("https://example.test/_astro/hero.12345678.png"),
    );
    expect(response.status).toBe(500);
    expect(await response.text()).toContain("ProjectAssetOutputAmbiguityError");
  });

  test("fails the page when a referenced generated asset cannot be retained", async () => {
    const host = createProjectHost({
      store: createMapProjectStore(
        new Map([
          [
            "src/pages/index.astro",
            `---\nimport script from "../scripts/large.js?url";\n---\n<script src={script}></script>\n`,
          ],
          ["src/scripts/large.js", "export const payload = 'larger than the cache';\n"],
        ]),
      ),
      loader,
      compiler,
      generatedAssetCache: { maxEntries: 2, maxBytes: 4 },
    });

    await expect(host.render("/")).rejects.toBeInstanceOf(GeneratedAssetRetentionError);
    const response = await host.fetch(new Request("https://example.test/"));
    expect(response.status).toBe(500);
    expect(await response.text()).toContain("GeneratedAssetRetentionError");
  });

  describe("a durable generated asset store", () => {
    const files = new Map([
      [
        "src/pages/index.astro",
        `---\nimport script from "../scripts/large.js?url";\n---\n<script src={script}></script>\n`,
      ],
      ["src/scripts/large.js", "export const payload = 'larger than the cache';\n"],
    ]);

    function storeHost(store: MemoryGeneratedAssetStore, cache = { maxEntries: 2, maxBytes: 4 }) {
      return createProjectHost({
        store: createMapProjectStore(files),
        loader,
        compiler,
        generatedAssetCache: cache,
        generatedAssetStore: store,
      });
    }

    test("holds what the memory cache cannot, before the page returns", async () => {
      const store = new MemoryGeneratedAssetStore();
      const page = await storeHost(store).render("/");
      expect(page.assets).toHaveLength(1);
      expect(store.size).toBe(1);
    });

    test("serves a host that never rendered the page", async () => {
      const store = new MemoryGeneratedAssetStore();
      const [asset] = (await storeHost(store).render("/")).assets;
      if (asset === undefined) throw new Error("no generated asset");

      const cold = storeHost(store, { maxEntries: 32, maxBytes: 1024 * 1024 });
      const response = await cold.fetch(new Request(`https://example.test${asset.path}`));
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
      expect(await response.text()).toBe(asset.body);
    });
  });

  test("inlines only CSS reached from the page import graph", async () => {
    const host = hostOf(
      createMapProjectStore(
        new Map([
          ["src/pages/index.astro", PAGE],
          ["src/styles/site.css", "body { background: papayawhip; }"],
        ]),
      ),
    );

    const html = await (await host.fetch(new Request("https://example.test/"))).text();

    expect(html).toContain("rebeccapurple");
    expect(html).not.toContain("papayawhip");
    expect(html).not.toContain('<link rel="stylesheet"');
  });

  test.skipIf(tailwindDir() === null)(
    "resolves host-embedded Tailwind from a live workspace for paths and rendering",
    async () => {
      const workspace = new FakeWorkspace();
      workspace.write(
        "/src/pages/index.astro",
        `---\nimport "../styles/global.css";\n---\n<html><body><p class="p-special">home</p></body></html>\n`,
      );
      workspace.write(
        "/src/styles/global.css",
        '@import "tailwindcss";\n@import "./tokens.css";\n.entry-sentinel { --entry: 1; }\n',
      );
      workspace.write(
        "/src/styles/tokens.css",
        "@theme { --spacing-special: 3rem; }\n.dep-sentinel { --dep: 1; }\n",
      );
      const host = createProjectHost({
        store: createWorkspaceProjectStore(workspace, { revision: () => workspace.revision }),
        loader,
        compiler,
        tailwind: await tailwindStylesheets(),
      });

      expect((await host.paths()).map((path) => path.pathname)).toEqual(["/"]);
      const response = await host.fetch(new Request("https://example.test/"));
      const html = await response.text();

      expect(response.status, html).toBe(200);
      expect(html).toContain(".p-special");
      expect(html).toContain("--spacing-special");
      expect(html).toContain("--dep: 1");
      expect(html).not.toContain('@import "tailwindcss"');
    },
  );

  test.skipIf(tailwindDir() === null)(
    "reads no @import out of a stylesheet's comments or strings",
    async () => {
      const host = createProjectHost({
        store: createMapProjectStore(
          new Map([
            [
              "src/pages/index.astro",
              `---\nimport "../styles/global.css";\nimport "../styles/notes.css";\n---\n<html><body><p class="p-4">home</p></body></html>\n`,
            ],
            [
              "src/styles/global.css",
              '/* Theme entry. Uses @import "tailwindcss" below; see also @import "./missing.css". */\n' +
                '@import "tailwindcss";\n.quote::before { content: \'@import "./also-missing.css";\'; }\n',
            ],
            ["src/styles/notes.css", '/* never @import "tailwindcss" here */\n.note { color: teal; }\n'],
          ]),
        ),
        loader,
        compiler,
        tailwind: TAILWIND,
      });

      const response = await host.fetch(new Request("https://example.test/"));
      const html = await response.text();

      expect(response.status, html).toBe(200);
      expect(html).toContain(".p-4");
      expect(html).toContain(".note { color: teal; }");
    },
  );

  test.skipIf(tailwindDir() === null)(
    "prefers host-embedded Tailwind over a copy the artifact vendored",
    async () => {
      const vendored = "npm:tailwind-copy/index.css";
      const host = createProjectHost({
        store: createMapProjectStore(
          new Map([
            [
              "src/pages/index.astro",
              `---\nimport "../styles/global.css";\n---\n<html><body><p class="p-4">home</p></body></html>\n`,
            ],
            ["src/styles/global.css", '@import "tailwindcss";\n'],
          ]),
        ),
        artifact: {
          artifact: {
            version: ARTIFACT_VERSION,
            config: {},
            scripts: { headInline: [], page: [] },
            modules: [{ id: vendored, kind: "css", source: "/* another Tailwind release */\n" }],
            resolutions: [
              {
                importer: "project:src/styles/global.css",
                specifier: "tailwindcss",
                target: { kind: "module", id: vendored },
              },
            ],
          },
        },
        loader,
        compiler,
        tailwind: await tailwindStylesheets(),
      });

      const response = await host.fetch(new Request("https://example.test/"));
      const html = await response.text();

      expect(response.status, html).toBe(200);
      expect(html).toContain(".p-4");
      expect(html).not.toContain("another Tailwind release");
    },
  );

  test("reports each render's console output to onRender", async () => {
    const events: RenderEvent[] = [];
    const host = createProjectHost({
      store: createMapProjectStore(
        new Map([
          ["src/pages/index.astro", `---\nconsole.info("rendering home");\n---\n<p>home</p>\n`],
          ["src/pages/broken.astro", `---\nconsole.warn("about to throw");\nthrow new Error("broken page");\n---\n`],
        ]),
      ),
      loader,
      compiler,
      onRender: (event) => events.push(event),
    });

    expect((await host.fetch(new Request("https://example.test/"))).status).toBe(200);
    expect((await host.fetch(new Request("https://example.test/broken"))).status).toBe(500);

    expect(events.map((event) => [event.pathname, event.file, event.logs.logs, event.error !== undefined])).toEqual([
      ["/", "src/pages/index.astro", [{ level: "info", message: "rendering home" }], false],
      ["/broken", undefined, [{ level: "warn", message: "about to throw" }], true],
    ]);
  });

  describe("routing config", () => {
    const LOCALE_PAGE = `---\nimport { getRelativeLocaleUrl } from "astro:i18n";\n---\n<p>locale={Astro.currentLocale} link={getRelativeLocaleUrl("es", "about")}</p>\n`;

    function routingHost(config: Record<string, unknown>, files: Record<string, string>) {
      return createProjectHost({
        store: createMapProjectStore(new Map(Object.entries(files))),
        artifact: {
          artifact: {
            version: ARTIFACT_VERSION,
            config,
            scripts: { headInline: [], page: [] },
            modules: [],
            resolutions: [],
          },
        },
        loader,
        compiler,
      });
    }

    async function get(host: ReturnType<typeof routingHost>, path: string) {
      const response = await host.fetch(new Request(`https://example.test${path}`));
      return { status: response.status, location: response.headers.get("location"), body: await response.text() };
    }

    test("passes the query string to Astro.url", async () => {
      const host = routingHost({}, { "src/pages/index.astro": "<p>search={Astro.url.search}</p>\n" });
      expect((await get(host, "/?q=1&lang=en")).body).toContain("search=?q=1&amp;lang=en");
    });

    test("redirects to the trailingSlash form, keeping the query, but not a file-like path", async () => {
      const always = routingHost({ trailingSlash: "always" }, { "src/pages/about.astro": "<p>about</p>\n" });
      expect(await get(always, "/about?x=1")).toMatchObject({ status: 301, location: "/about/?x=1" });
      expect((await get(always, "/about/")).body).toContain("about");
      expect((await get(always, "/feed.xml")).status).toBe(404);

      const never = routingHost({ trailingSlash: "never" }, { "src/pages/about.astro": "<p>about</p>\n" });
      expect(await get(never, "/about/")).toMatchObject({ status: 301, location: "/about" });
      expect((await get(never, "/")).status).toBe(404);
    });

    test("gives a .md page's layout the url in the trailingSlash form", async () => {
      const files = {
        "src/layouts/Post.astro": "---\nconst { url } = Astro.props;\n---\n<p>url={url}</p><slot />\n",
        "src/pages/post.md": "---\nlayout: ../layouts/Post.astro\n---\n\nx\n",
      };
      expect((await get(routingHost({ trailingSlash: "always" }, files), "/post/")).body).toContain("url=/post/");
      expect((await get(routingHost({}, files), "/post")).body).toContain("url=/post<");
    });

    test("answers config redirects, filling the destination's params", async () => {
      const host = routingHost(
        {
          redirects: [
            { source: "/old", destination: "/new", status: 301 },
            { source: "/blog/[slug]", destination: "/posts/[slug]", status: 302 },
          ],
        },
        { "src/pages/old.astro": "<p>shadowed by the redirect</p>\n" },
      );
      expect(await get(host, "/old")).toMatchObject({ status: 301, location: "/new" });
      expect(await get(host, "/blog/hello")).toMatchObject({ status: 302, location: "/posts/hello" });
    });

    const I18N = {
      defaultLocale: "en",
      locales: ["en", { path: "spanish", codes: ["es", "es-AR"] }],
      fallback: { es: "en" },
    };
    const LOCALIZED = {
      "src/pages/index.astro": LOCALE_PAGE,
      "src/pages/about.astro": LOCALE_PAGE,
      "src/pages/spanish/index.astro": LOCALE_PAGE,
    };

    test("sets Astro.currentLocale and installs the astro:i18n helpers", async () => {
      const host = routingHost({ i18n: I18N }, LOCALIZED);
      expect((await get(host, "/")).body).toContain("locale=en link=/spanish/about");
      expect((await get(host, "/spanish/")).body).toContain("locale=es link=/spanish/about");
    });

    test("renders a page a locale lacks from its fallback, or redirects to it", async () => {
      const rewrite = routingHost({ i18n: { ...I18N, routing: { fallbackType: "rewrite" } } }, LOCALIZED);
      const page = await get(rewrite, "/spanish/about");
      expect(page.status).toBe(200);
      expect(page.body).toContain("locale=es");

      const redirect = routingHost({ i18n: { ...I18N, routing: { fallbackType: "redirect" } } }, LOCALIZED);
      expect(await get(redirect, "/spanish/about")).toMatchObject({ status: 302, location: "/about" });
    });

    test("a warm-up imports a module that calls an i18n helper at top level, and the page still renders", async () => {
      const files = {
        "src/lib/links.ts": 'import { getAbsoluteLocaleUrl } from "astro:i18n";\nexport const aboutUrl = getAbsoluteLocaleUrl("es", "about");\n',
        "src/pages/index.astro": '---\nimport { aboutUrl } from "../lib/links";\n---\n<p>about={aboutUrl}</p>\n',
      };
      const host = routingHost({ i18n: I18N, site: "https://site.test" }, files);
      await host.warmUp();
      const page = await get(host, "/");
      expect(page.status, page.body).toBe(200);
      expect(page.body).toContain("about=https://site.test/spanish/about");
      expect(await host.paths()).toEqual([{ file: "src/pages/index.astro", pathname: "/", params: {} }]);
    });

    test("redirects the root to the default locale when it is prefixed, and no other path", async () => {
      const host = routingHost(
        { i18n: { defaultLocale: "en", locales: ["en", "de"], routing: { prefixDefaultLocale: true } } },
        {
          "src/pages/en/index.astro": LOCALE_PAGE.replace('"es"', '"de"'),
          "src/pages/en/about.astro": LOCALE_PAGE.replace('"es"', '"de"'),
        },
      );
      expect(await get(host, "/")).toMatchObject({ status: 302, location: "/en" });
      // As in Astro, which has no route for an unprefixed default-locale page.
      expect(await get(host, "/about")).toMatchObject({ status: 404, location: null });
    });
  });

  describe("SVG imports", () => {
    const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="16" viewBox="0 0 24 16"><rect width="24" height="16"/></svg>\n';
    const PAGE_WITH_SVG = `---
import logo from "../assets/logo.svg";
import logoMarkup from "../assets/logo.svg?raw";
---
<img src={logo.src} width={logo.width} height={logo.height} data-format={logo.format} />
<div set:html={logoMarkup} />
`;

    async function check(host: ReturnType<typeof createProjectHost>): Promise<void> {
      const html = await (await host.fetch(new Request("https://example.test/"))).text();
      const src = /<img src="([^"]+)"/.exec(html)?.[1];
      expect(src, html).toMatch(/^\/_astro\/logo\.[0-9a-f]{8}\.svg$/);
      expect(html).toContain('width="24" height="16" data-format="svg"');
      expect(html).toContain('<div><svg xmlns="http://www.w3.org/2000/svg"');

      const image = await host.fetch(new Request(`https://example.test${src}`));
      expect(image.status).toBe(200);
      expect(image.headers.get("content-type")).toBe("image/svg+xml");
      expect(await image.text()).toBe(SVG);
    }

    test("an import without a query is image metadata, ?raw stays the text (map store)", async () => {
      await check(
        hostOf(createMapProjectStore(new Map([["src/pages/index.astro", PAGE_WITH_SVG], ["src/assets/logo.svg", SVG]]))),
      );
    });

    test("an import without a query is image metadata, ?raw stays the text (workspace store)", async () => {
      const workspace = new FakeWorkspace();
      workspace.write("/src/pages/index.astro", PAGE_WITH_SVG);
      workspace.write("/src/assets/logo.svg", SVG);
      await check(hostOf(createWorkspaceProjectStore(workspace, { revision: () => workspace.revision })));
    });
  });

  describe("public files", () => {
    const PDF = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0xff, 0xfe, 0x00, 0x80, 0x0a]);

    function publicHost() {
      const workspace = new FakeWorkspace();
      workspace.write("/site/src/pages/index.astro", PAGE);
      workspace.write("/site/src/pages/about.astro", PAGE);
      workspace.write("/site/public/assets/brochure.pdf", PDF);
      workspace.write("/site/public/favicon.svg", "<svg xmlns=\"http://www.w3.org/2000/svg\"/>");
      workspace.write("/site/public/about", "a public file named like a page");
      workspace.write("/site/public/.env", "SECRET=1");
      workspace.write("/site/public/fonts/large.woff2", new Uint8Array(4096).fill(7));
      return createProjectHost({
        store: createWorkspaceProjectStore(workspace, {
          root: "/site",
          revision: () => workspace.revision,
          maxFileBytes: 1024,
        }),
        loader,
        compiler,
      });
    }

    test("serves the exact bytes with the file's type", async () => {
      const response = await publicHost().fetch(new Request("https://example.test/assets/brochure.pdf"));
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("application/pdf");
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(PDF);

      const svg = await publicHost().fetch(new Request("https://example.test/favicon.svg"));
      expect(svg.headers.get("content-type")).toBe("image/svg+xml");
      expect(await svg.text()).toContain("<svg");
    });

    test("serves a file over the listing's size limit", async () => {
      const response = await publicHost().fetch(new Request("https://example.test/fonts/large.woff2"));
      expect(response.headers.get("content-type")).toBe("font/woff2");
      expect((await response.arrayBuffer()).byteLength).toBe(4096);
    });

    test("answers HEAD with the headers and no body", async () => {
      const response = await publicHost().fetch(new Request("https://example.test/assets/brochure.pdf", { method: "HEAD" }));
      expect(response.status).toBe(200);
      expect(response.headers.get("content-length")).toBe(String(PDF.byteLength));
      expect(await response.text()).toBe("");
    });

    test("takes precedence over a page at the same path", async () => {
      const response = await publicHost().fetch(new Request("https://example.test/about"));
      expect(await response.text()).toBe("a public file named like a page");
      expect(response.headers.get("content-type")).toBe("application/octet-stream");
    });

    test("serves nothing outside public/ and no dotfile", async () => {
      const host = publicHost();
      for (const path of ["/..%2Fsrc%2Fpages%2Findex.astro", "/.env", "/%2e%2e/src/pages/index.astro", "/assets/"]) {
        const response = await host.fetch(new Request(`https://example.test${path}`));
        expect([path, response.status]).toEqual([path, 404]);
      }
    });
  });

  describe("relative url() targets in CSS", () => {
    const IMMUTABLE = "public, max-age=31536000, immutable";
    /** Over the 4096 B inline limit, so a file. */
    const BIG_SVG = `<svg xmlns="http://www.w3.org/2000/svg"><!--${"x".repeat(4200)}--></svg>\n`;
    const SMALL_SVG = '<svg xmlns="http://www.w3.org/2000/svg"><symbol id="icon"/></svg>\n';
    const SMALL_PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0x80]);

    /** The name `pletivo build` gives a file: Bun's md5 of its bytes, which this host does not use. */
    function builtName(stem: string, ext: string, bytes: string | Uint8Array): string {
      const hasher = new Bun.CryptoHasher("md5");
      hasher.update(bytes);
      return `/assets/${stem}.${hasher.digest("hex").slice(0, 8)}${ext}`;
    }

    function cssHost(site: string) {
      const workspace = new FakeWorkspace();
      workspace.write(
        "/src/pages/index.astro",
        '---\nimport "../../styles/site.css";\nimport "../styles/local.css";\n---\n' +
          "<html><head><title>t</title></head><body><p>x</p></body></html>\n",
      );
      // Outside srcDir: `pletivo build` bundles it, resolving its `@import`s and `url()`s.
      workspace.write("/styles/site.css", site);
      workspace.write("/styles/base.css", ".base { color: red; }\n");
      // Under srcDir: `pletivo build` emits it as written.
      workspace.write("/src/styles/local.css", '@import "./other.css";\n.local { background: url(./missing.svg); }\n');
      workspace.write("/src/styles/other.css", ".other { color: blue; }\n");
      workspace.write("/src/img/big.svg", BIG_SVG);
      workspace.write("/src/img/small.svg", SMALL_SVG);
      workspace.write("/src/img/small.png", SMALL_PNG);
      const host = createProjectHost({
        store: createWorkspaceProjectStore(workspace, { revision: () => workspace.revision }),
        loader,
        compiler,
      });
      return { workspace, host };
    }

    const SITE =
      '@import "./base.css";\n' +
      ".big { background: url(../src/img/big.svg); }\n" +
      '.small { background: url("../src/img/small.png"); }\n' +
      ".icon { background: url('../src/img/small.svg#icon'); }\n" +
      ".kept { background: url(/kept.png), url(https://example.test/remote.png); }\n";

    test("links the file the build writes, inlines a small one as Bun does, and serves the file", async () => {
      const { host } = cssHost(SITE);
      const page = await host.render("/");
      const big = builtName("big", ".svg", BIG_SVG);
      const icon = builtName("small", ".svg", SMALL_SVG);

      expect(page.html).toContain(`.big { background: url("${big}"); }`);
      expect(page.html).toContain(`.small { background: url("data:image/png;base64,${Buffer.from(SMALL_PNG).toString("base64")}"); }`);
      // A fragment cannot survive a `data:` URI, so a small target with one is a file too.
      expect(page.html).toContain(`.icon { background: url("${icon}#icon"); }`);
      expect(page.html).toContain(".kept { background: url(/kept.png), url(https://example.test/remote.png); }");
      expect(page.cssAssets.map((link) => link.url).sort()).toEqual([big, icon].sort());
      expect(page.assets).toEqual([]);
      expect(page.html).not.toContain('@import "./base.css"');

      const response = await host.fetch(new Request(`https://example.test${big}`));
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("image/svg+xml");
      expect(response.headers.get("cache-control")).toBe(IMMUTABLE);
      expect(await response.text()).toBe(BIG_SVG);
    });

    test("leaves a stylesheet under srcDir as written, as the build does", async () => {
      const { html } = await cssHost(SITE).host.render("/");
      expect(html).toContain('@import "./other.css";\n.local { background: url(./missing.svg); }');
    });

    test("answers 404 for a file changed after the render, and names a new file on the next", async () => {
      const { workspace, host } = cssHost(SITE);
      const before = builtName("big", ".svg", BIG_SVG);
      expect((await host.render("/")).html).toContain(before);

      const edited = BIG_SVG.replace("<!--", "<!-- edited ");
      workspace.write("/src/img/big.svg", edited);
      // The URL names the bytes it was rendered with; the project no longer has them.
      expect((await host.fetch(new Request(`https://example.test${before}`))).status).toBe(404);
      const after = builtName("big", ".svg", edited);
      const html = await (await host.fetch(new Request("https://example.test/"))).text();
      expect(after).not.toBe(before);
      expect(html).toContain(after);
      expect(html).not.toContain(before);
      expect(await (await host.fetch(new Request(`https://example.test${after}`))).text()).toBe(edited);
    });

    test("fails the page on a target the project does not have, as the build fails", async () => {
      const { host } = cssHost(".gone { background: url(./missing.svg); }\n");
      await expect(host.render("/")).rejects.toBeInstanceOf(CssAssetNotFoundError);
      const response = await host.fetch(new Request("https://example.test/"));
      expect(response.status).toBe(500);
      expect(await response.text()).toContain('Could not resolve: "./missing.svg" in styles/site.css');
    });

    test("leaves a url() in a comment or a string alone, as the build does", async () => {
      const site = '/* was url(./missing.svg) */\n.q::before { content: "url(./missing.svg)"; }\n' + SITE;
      const { html } = await cssHost(site).host.render("/");
      expect(html).toContain('/* was url(./missing.svg) */\n.q::before { content: "url(./missing.svg)"; }');
      expect(html).toContain(`.big { background: url("${builtName("big", ".svg", BIG_SVG)}"); }`);
    });

    test("names the stylesheet when a target's escapes do not decode", async () => {
      const { host } = cssHost(".bad { background: url(./100%.svg); }\n");
      const error = await host.render("/").catch((thrown: unknown) => thrown);
      expect(error).toBeInstanceOf(CssAssetUrlError);
      expect(error instanceof Error ? error.message : "").toContain('malformed URL "./100%.svg" in styles/site.css');
    });

    test("reads the durable store only for a path named like a generated file", async () => {
      const store = new MemoryGeneratedAssetStore();
      const reads: string[] = [];
      const get = store.get.bind(store);
      store.get = (path) => {
        reads.push(path);
        return get(path);
      };
      const getCssAsset = store.getCssAsset.bind(store);
      store.getCssAsset = (url) => {
        reads.push(url);
        return getCssAsset(url);
      };
      const { workspace } = cssHost(SITE);
      workspace.write("/public/assets/logo.png", SMALL_PNG);
      const host = createProjectHost({
        store: createWorkspaceProjectStore(workspace, { revision: () => workspace.revision }),
        loader,
        compiler,
        generatedAssetStore: store,
      });
      expect((await host.fetch(new Request("https://example.test/assets/logo.png"))).status).toBe(200);
      expect((await host.fetch(new Request("https://example.test/assets/big.0123abcd.svg"))).status).toBe(404);
      expect(reads).toEqual(["/assets/big.0123abcd.svg"]);
    });

    test("serves the file through the store's record to a host that never rendered the page", async () => {
      const store = new MemoryGeneratedAssetStore();
      const workspace = cssHost(SITE).workspace;
      const options = { store: createWorkspaceProjectStore(workspace, { revision: () => workspace.revision }), loader, compiler };
      const warm = createProjectHost({ ...options, generatedAssetStore: store });
      await warm.render("/");
      // Records only, written once: no bytes reach the store, and a second render adds nothing.
      expect(store.size).toBe(0);
      expect(store.cssAssetCount).toBe(2);
      let puts = 0;
      const putCssAssets = store.putCssAssets.bind(store);
      store.putCssAssets = (links) => {
        puts++;
        return putCssAssets(links);
      };
      await warm.render("/");
      expect(puts).toBe(0);

      const big = builtName("big", ".svg", BIG_SVG);
      const cold = createProjectHost({ ...options, generatedAssetStore: store });
      const response = await cold.fetch(new Request(`https://example.test${big}`));
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("image/svg+xml");
      expect(await response.text()).toBe(BIG_SVG);
    });

    test("keeps no asset bytes in the retention cache", async () => {
      const workspace = cssHost(SITE).workspace;
      // A cache that retains nothing fails a page that hands it any asset.
      const host = createProjectHost({
        store: createWorkspaceProjectStore(workspace, { revision: () => workspace.revision }),
        loader,
        compiler,
        generatedAssetCache: { maxEntries: 0, maxBytes: 0 },
      });
      const page = await host.render("/");
      expect(page.cssAssets).toHaveLength(2);
      const response = await host.fetch(new Request(`https://example.test${builtName("big", ".svg", BIG_SVG)}`));
      expect(await response.text()).toBe(BIG_SVG);
    });

    test("serves a font over the old 4 MiB retention budget, byte for byte", async () => {
      const font = new Uint8Array(4.5 * 1024 * 1024);
      for (let at = 0; at < font.length; at++) font[at] = (at * 31 + (at >> 9)) & 0xff;
      const { workspace, host } = cssHost('@font-face { font-family: "Big"; src: url(../src/fonts/big.woff2); }\n');
      workspace.write("/src/fonts/big.woff2", font);

      const page = await host.render("/");
      const url = builtName("big", ".woff2", font);
      expect(page.html).toContain(`src: url("${url}")`);
      const response = await host.fetch(new Request(`https://example.test${url}`));
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("font/woff2");
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(font);
    });

    test("hashes a file once per revision, and answers 404 at the first request after a change", async () => {
      const bytes = new Uint8Array(5000).fill(7);
      const { workspace, host } = cssHost(".blob { background: url(../src/img/blob.png); }\n");
      workspace.write("/src/img/blob.png", bytes);
      const url = builtName("blob", ".png", bytes);
      expect((await host.render("/")).html).toContain(url);
      // Bytes changed under an unchanged revision, which a store must never do: served
      // as they are now, so the host did not hash them again.
      bytes.fill(8);
      const same = await host.fetch(new Request(`https://example.test${url}`));
      expect(same.status).toBe(200);
      expect(new Uint8Array(await same.arrayBuffer())).toEqual(new Uint8Array(5000).fill(8));

      workspace.write("/src/img/blob.png", new Uint8Array(5000).fill(9));
      expect((await host.fetch(new Request(`https://example.test${url}`))).status).toBe(404);
    });

    test("serves a URL two paths share from whichever still has its bytes, in any isolate", async () => {
      const workspace = new FakeWorkspace();
      for (const name of ["a", "b"]) {
        workspace.write(
          `/src/pages/${name}.astro`,
          `---\nimport "../../styles/${name}.css";\n---\n<html><head><title>t</title></head><body></body></html>\n`,
        );
      }
      workspace.write("/styles/a.css", ".a { background: url(../one/logo.png); }\n");
      workspace.write("/styles/b.css", ".b { background: url(../two/logo.png); }\n");
      const logo = new Uint8Array(5000).fill(3);
      workspace.write("/one/logo.png", logo);
      workspace.write("/two/logo.png", logo);
      const store = new MemoryGeneratedAssetStore();
      const options = {
        store: createWorkspaceProjectStore(workspace, { revision: () => workspace.revision }),
        loader,
        compiler,
        generatedAssetStore: store,
      };
      const url = builtName("logo", ".png", logo);
      const first = createProjectHost(options);
      const second = createProjectHost(options);
      expect((await first.render("/a")).html).toContain(url);
      expect((await second.render("/b")).html).toContain(url);

      workspace.write("/two/logo.png", new Uint8Array(5000).fill(4));
      // `second` recorded only the changed path; a cold isolate has only the store's record.
      for (const host of [createProjectHost(options), second]) {
        const response = await host.fetch(new Request(`https://example.test${url}`));
        expect(response.status).toBe(200);
        expect(new Uint8Array(await response.arrayBuffer())).toEqual(logo);
      }
    });

    test("keeps the newest targets of one URL, up to the cap", async () => {
      const store = new MemoryGeneratedAssetStore();
      const url = "/assets/logo.0123abcd.png";
      const links = Array.from({ length: MAX_CSS_ASSET_TARGETS + 1 }, (_, index) => ({
        url,
        path: `dir${index}/logo.png`,
        md5: "0123abcd".padEnd(32, "0"),
      }));
      await store.putCssAssets(links);
      await store.putCssAssets([links[1]]);
      const paths = (await store.getCssAsset(url)).map((target) => target.path);
      expect(paths).toEqual([...links.slice(2), links[1]].map((link) => link.path));
    });

    test("serves nothing from a forged store record, and reads no file for it", async () => {
      const hasher = new Bun.CryptoHasher("md5");
      hasher.update(BIG_SVG);
      const md5 = hasher.digest("hex");
      const big = builtName("big", ".svg", BIG_SVG);
      const forgeries: [string, CssAssetTarget[]][] = [
        ["/assets/passwd.01234567", [{ path: "../../etc/passwd", md5: "01234567".padEnd(32, "0") }]],
        [big, [{ path: "src/img/small.svg", md5 }]],
        [big, [{ path: "src/./img/big.svg", md5 }]],
        [big, [{ path: "src/img/big.svg", md5: md5.toUpperCase() }]],
        [big, Array.from({ length: MAX_CSS_ASSET_TARGETS + 1 }, () => ({ path: "src/img/big.svg", md5 }))],
      ];
      for (const [url, targets] of forgeries) {
        const { workspace } = cssHost(SITE);
        const store: GeneratedAssetStore = {
          get: () => Promise.resolve(null),
          put: () => Promise.resolve(),
          getCssAsset: (asked) => Promise.resolve(asked === url ? targets : []),
          putCssAssets: () => Promise.resolve(),
        };
        const host = createProjectHost({
          store: createWorkspaceProjectStore(workspace, { revision: () => workspace.revision }),
          loader,
          compiler,
          generatedAssetStore: store,
        });
        workspace.reads.length = 0;
        const response = await host.fetch(new Request(`https://example.test${url}`));
        expect([url, targets[0].path, response.status]).toEqual([url, targets[0].path, 404]);
        expect(workspace.reads.filter((path) => path.includes("/img/") || path.includes("passwd"))).toEqual([]);
      }
    });

    test("answers only GET and HEAD, and HEAD without a body", async () => {
      const { host } = cssHost(SITE);
      await host.render("/");
      const url = `https://example.test${builtName("big", ".svg", BIG_SVG)}`;
      const head = await host.fetch(new Request(url, { method: "HEAD" }));
      expect(head.status).toBe(200);
      expect(head.headers.get("content-length")).toBe(String(new TextEncoder().encode(BIG_SVG).byteLength));
      expect(await head.text()).toBe("");
      const post = await host.fetch(new Request(url, { method: "POST" }));
      expect(post.status).toBe(404);
      expect(await post.text()).not.toContain(BIG_SVG);
    });

    test("fails a page that links more targets than the host keeps, unless a store holds them", async () => {
      const count = 4097;
      const bytes = new Uint8Array(4097).fill(1);
      const site = Array.from({ length: count }, (_, index) => `.i${index} { background: url(../src/many/i${index}.png); }\n`).join("");
      const { workspace, host } = cssHost(site);
      for (let index = 0; index < count; index++) workspace.write(`/src/many/i${index}.png`, bytes);

      const error = await host.render("/").catch((thrown: unknown) => thrown);
      expect(error).toBeInstanceOf(GeneratedAssetRetentionError);
      expect(error instanceof GeneratedAssetRetentionError ? [error.pathname, error.paths.length] : []).toEqual(["/", 1]);
      expect(error instanceof Error ? error.message : "").toContain('page "/"');

      const stored = createProjectHost({
        store: createWorkspaceProjectStore(workspace, { revision: () => workspace.revision }),
        loader,
        compiler,
        generatedAssetStore: new MemoryGeneratedAssetStore(),
      });
      expect((await stored.render("/")).cssAssets).toHaveLength(count);
    });

    test("serves every one of 45 images over the inline limit", async () => {
      const images = Array.from({ length: 45 }, (_, index) => new Uint8Array(5000).fill(index + 1));
      const site = images.map((_, index) => `.i${index} { background: url(../src/img/i${index}.png); }\n`).join("");
      const { workspace, host } = cssHost(site);
      images.forEach((bytes, index) => workspace.write(`/src/img/i${index}.png`, bytes));

      const page = await host.render("/");
      expect(page.cssAssets).toHaveLength(45);
      for (const [index, bytes] of images.entries()) {
        const response = await host.fetch(new Request(`https://example.test${builtName(`i${index}`, ".png", bytes)}`));
        expect([index, response.status, response.headers.get("content-type")]).toEqual([index, 200, "image/png"]);
        expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
      }
    });
  });

  describe("processed scripts", () => {
    const PAGE_WITH_SCRIPT = `---
import "../styles/global.css";
---
<html><body><button class="menu">menu</button></body></html>
<script>
  import { greet } from "browser-pkg";
  import { openMenu } from "../lib/menu";
  const button: HTMLElement | null = document.querySelector(".menu");
  button?.classList.add("translate-x-4");
  greet();
  openMenu();
</script>
`;
    const artifact = {
      artifact: {
        version: ARTIFACT_VERSION,
        config: {},
        scripts: { headInline: [], page: [] },
        modules: [
          { id: "npm:browser-pkg/browser.js", kind: "js", source: 'import { dep } from "./dep.js";\nexport function greet() { dep(); }\n' },
          { id: "npm:browser-pkg/dep.js", kind: "js", source: "export function dep() {}\n" },
          // Reached by no import here; each is served in its own format.
          { id: "npm:browser-pkg/typed.ts", kind: "ts", source: "export const typed: number = 1;\n" },
          { id: "npm:browser-pkg/style.css", kind: "css", source: ".menu { color: red; }\n" },
          { id: "npm:browser-pkg/data.json", kind: "json", source: '{ "a": 1 }\n' },
          { id: "npm:server-pkg/index.js", kind: "js", source: "export {};\n" },
        ],
        resolutions: [],
        browserResolutions: [
          { importer: "project:*", specifier: "browser-pkg", target: { kind: "module", id: "npm:browser-pkg/browser.js" } },
          { importer: "npm:browser-pkg/browser.js", specifier: "./dep.js", target: { kind: "module", id: "npm:browser-pkg/dep.js" } },
          { importer: "npm:browser-pkg/browser.js", specifier: "./typed", target: { kind: "module", id: "npm:browser-pkg/typed.ts" } },
          { importer: "npm:browser-pkg/browser.js", specifier: "./style.css", target: { kind: "module", id: "npm:browser-pkg/style.css" } },
          { importer: "npm:browser-pkg/browser.js", specifier: "./data.json", target: { kind: "module", id: "npm:browser-pkg/data.json" } },
        ],
      },
    };
    let VERSION = "";
    beforeAll(async () => {
      VERSION = (await browserGraphOf(loadProjectArtifact(artifact))).version;
    });

    function scriptHost(
      page = PAGE_WITH_SCRIPT,
      menu = 'export function openMenu(): void { document.body.classList.add("opacity-50"); }\n',
      onBrowserModuleError?: ProjectHostOptions["onBrowserModuleError"],
      modulePreload?: boolean,
    ) {
      return createProjectHost({
        store: createMapProjectStore(
          new Map([
            ["src/pages/index.astro", page],
            ["src/lib/menu.ts", menu],
            ["src/styles/global.css", '@import "tailwindcss";\n'],
          ]),
        ),
        artifact,
        loader,
        compiler,
        ...(TAILWIND === undefined ? {} : { tailwind: TAILWIND }),
        onBrowserModuleError,
        modulePreload,
      });
    }

    async function scriptSrc(host: ReturnType<typeof scriptHost>): Promise<string> {
      const html = await (await host.fetch(new Request("https://example.test/"))).text();
      const match = /<script type="module" src="([^"]+)"><\/script>/.exec(html);
      if (match === null) throw new Error(`no script tag in ${html}`);
      return match[1];
    }

    test("render a script tag the host serves as an unbundled module", async () => {
      const host = scriptHost();
      const src = await scriptSrc(host);
      expect(src).toStartWith("/_pletivo/script/0/project/src/pages/index.astro.js?v=");

      const script = await host.fetch(new Request(`https://example.test${src}`));
      const code = await script.text();
      expect(script.status, code).toBe(200);
      expect(script.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
      expect(code).toContain(`from "/_pletivo/module/npm/browser-pkg/browser.js?v=${VERSION}"`);
      expect(code).toContain('from "/_pletivo/module/project/src/lib/menu.ts"');
      expect(code).not.toContain("HTMLElement | null");
    });

    describe("scripts", () => {
      const cacheControl = async (host: ReturnType<typeof scriptHost>, url: string) =>
        (await host.fetch(new Request(`https://example.test${url}`))).headers.get("cache-control");
      const sha256Prefix = async (text: string) =>
        [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))]
          .slice(0, 8)
          .map((byte) => byte.toString(16).padStart(2, "0"))
          .join("");

      test("are named by the digest of the code they serve, cached for good at it and revalidated at any other", async () => {
        const host = scriptHost();
        const src = await scriptSrc(host);
        const path = src.slice(0, src.indexOf("?"));
        const served = await host.fetch(new Request(`https://example.test${src}`));

        expect(src).toBe(`${path}?v=${await sha256Prefix(await served.text())}`);
        expect(served.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
        expect(await cacheControl(host, path)).toBe("no-cache");
        expect(await cacheControl(host, `${path}?v=0000000000000000`)).toBe("no-cache");
      });

      test("change their URL with their own code, not with a project file they import", async () => {
        const src = await scriptSrc(scriptHost());
        expect(await scriptSrc(scriptHost(PAGE_WITH_SCRIPT, "export function openMenu() {}\n"))).toBe(src);
        expect(await scriptSrc(scriptHost(PAGE_WITH_SCRIPT.replace("greet();", "greet(); greet();")))).not.toBe(src);
      });

      test("move to a new URL when the code they serve changes with the same source, and the old URL is revalidated", async () => {
        const files = (menuPath: string) =>
          new Map([
            ["src/pages/index.astro", PAGE_WITH_SCRIPT],
            [menuPath, "export function openMenu() {}\n"],
            ["src/styles/global.css", '@import "tailwindcss";\n'],
          ]);
        let current = createMapProjectStore(files("src/lib/menu.ts"), new Map(), "before");
        const host = createProjectHost({
          store: { snapshot: () => current.snapshot() },
          artifact,
          loader,
          compiler,
          ...(TAILWIND === undefined ? {} : { tailwind: TAILWIND }),
        });
        const before = await scriptSrc(host);

        // The script's own source is unchanged; its import now resolves to another file.
        current = createMapProjectStore(files("src/lib/menu/index.ts"), new Map(), "after");
        const after = await scriptSrc(host);
        const script = await host.fetch(new Request(`https://example.test${after}`));

        expect(after).not.toBe(before);
        expect(await script.text()).toContain('from "/_pletivo/module/project/src/lib/menu/index.ts"');
        expect(script.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
        expect(await cacheControl(host, before)).toBe("no-cache");
      });

      test("are preloaded by the URL the page loads them by", async () => {
        const host = scriptHost();
        const html = await (await host.fetch(new Request("https://example.test/"))).text();
        const src = await scriptSrc(host);
        expect(html).toContain(`<link rel="modulepreload" href="${src}">`);
      });
    });

    test("serve project files and carried packages with their imports rewritten", async () => {
      const host = scriptHost();
      const menu = await (await host.fetch(new Request("https://example.test/_pletivo/module/project/src/lib/menu.ts"))).text();
      expect(menu).toContain("export function openMenu()");
      expect(menu).not.toContain(": void");

      const pkg = await (await host.fetch(new Request("https://example.test/_pletivo/module/npm/browser-pkg/browser.js"))).text();
      expect(pkg).toContain(`from "/_pletivo/module/npm/browser-pkg/dep.js?v=${VERSION}"`);
    });

    test("resolve a #… import live to a project file, and to the artifact's module for another package", async () => {
      const carried = structuredClone(artifact);
      carried.artifact.browserResolutions.push({
        importer: "project:*",
        specifier: "#pkg",
        target: { kind: "module", id: "npm:browser-pkg/browser.js" },
      });
      const host = createProjectHost({
        store: createMapProjectStore(
          new Map([
            ["package.json", JSON.stringify({ imports: { "#pkg": "browser-pkg", "#lib/*": { workerd: "./src/server/*.ts", browser: "./src/lib/*.ts" } } })],
            ["src/pages/index.astro", '<html><body>x</body></html>\n<script>\n  import { greet } from "#pkg";\n  import { openMenu } from "#lib/menu";\n  greet();\n  openMenu();\n</script>\n'],
            ["src/lib/menu.ts", 'export { openMenu } from "#lib/open";\n'],
            ["src/lib/open.ts", "export function openMenu(): void {}\n"],
          ]),
        ),
        artifact: carried,
        loader,
        compiler,
      });
      const script = await (await host.fetch(new Request(`https://example.test${await scriptSrc(host)}`))).text();
      expect(script).toMatch(/from "\/_pletivo\/module\/npm\/browser-pkg\/browser\.js\?v=[0-9a-f]+"/);
      expect(script).toContain('from "/_pletivo/module/project/src/lib/menu.ts"');
      const menu = await (await host.fetch(new Request("https://example.test/_pletivo/module/project/src/lib/menu.ts"))).text();
      expect(menu).toContain('from "/_pletivo/module/project/src/lib/open.ts"');
    });

    describe("carried package modules", () => {
      const cacheControl = async (host: ReturnType<typeof scriptHost>, url: string) =>
        (await host.fetch(new Request(`https://example.test${url}`))).headers.get("cache-control");

      test("are cached for good at the URL a page imports them by, and revalidated at any other", async () => {
        const host = scriptHost();
        const script = await (await host.fetch(new Request(`https://example.test${await scriptSrc(host)}`))).text();
        const imported = /from "(\/_pletivo\/module\/npm\/[^"]+)"/.exec(script)?.[1];
        expect(imported).toBe(`/_pletivo/module/npm/browser-pkg/browser.js?v=${VERSION}`);

        expect(await cacheControl(host, imported ?? "")).toBe("public, max-age=31536000, immutable");
        expect(await cacheControl(host, "/_pletivo/module/npm/browser-pkg/browser.js")).toBe("no-cache");
        expect(await cacheControl(host, "/_pletivo/module/npm/browser-pkg/browser.js?v=0000000000000000")).toBe("no-cache");
        expect(await cacheControl(host, `/_pletivo/module/project/src/lib/menu.ts?v=${VERSION}`)).toBe("no-cache");
        expect((await host.fetch(new Request(`https://example.test/_pletivo/module/npm/browser-pkg/missing.js?v=${VERSION}`))).status).toBe(404);
      });

      test("are the browser graph's only: an encoded project path and a server module are revalidated at the version", async () => {
        const host = scriptHost();
        expect(await cacheControl(host, `/_pletivo/module/%70roject/src/lib/menu.ts?v=${VERSION}`)).toBe("no-cache");
        expect(await cacheControl(host, `/_pletivo/module/npm/server-pkg/index.js?v=${VERSION}`)).toBe("no-cache");
      });

      test("change their version with any module or resolution of the browser graph, and only with those", async () => {
        interface Site {
          artifact: {
            modules: { id: string; kind: string; source: string; compilePath?: string }[];
            browserResolutions: { importer: string; specifier: string; target: { kind: string; id: string } }[];
          };
        }
        const versionOf = async (change: (site: Site) => void) => {
          const site = structuredClone(artifact);
          change(site);
          return (await browserGraphOf(loadProjectArtifact(site))).version;
        };
        const dep = (site: Site) => site.artifact.modules[1] ?? { id: "", kind: "", source: "" };
        expect(await versionOf(() => {})).toBe(VERSION);

        const changed = [
          await versionOf((site) => {
            dep(site).source = "export function dep() { return 1; }\n";
          }),
          await versionOf((site) => {
            dep(site).kind = "ts";
          }),
          await versionOf((site) => {
            dep(site).compilePath = "node_modules/browser-pkg/dep.js";
          }),
          await versionOf((site) => {
            const resolution = site.artifact.browserResolutions[1];
            if (resolution !== undefined) resolution.specifier = "./dep";
          }),
        ];
        for (const version of changed) expect(version).not.toBe(VERSION);
        expect(
          await versionOf((site) => {
            site.artifact.modules.push({ id: "npm:other-server-pkg/index.js", kind: "js", source: "export {};\n" });
          }),
        ).toBe(VERSION);
      });

      test("include a prepared bundle: its files are cached for good, the imports between them rewritten at the version", async () => {
        const entry = "browser-bundle:0123abcd/pletivo-browser-entry-0.js";
        const chunk = "browser-bundle:0123abcd/chunk-a1b2c3d4.js";
        const bundled = {
          artifact: {
            ...artifact.artifact,
            modules: [
              { id: entry, kind: "js", source: 'import{dep}from"./chunk-a1b2c3d4.js";function greet(){dep()}export{greet};\n' },
              { id: chunk, kind: "js", source: "function dep(){}\nexport{dep};\n" },
            ],
            browserResolutions: [
              { importer: "project:*", specifier: "browser-pkg", target: { kind: "module", id: entry } },
              { importer: entry, specifier: "./chunk-a1b2c3d4.js", target: { kind: "module", id: chunk } },
            ],
          },
        };
        const version = (await browserGraphOf(loadProjectArtifact(bundled))).version;
        const host = createProjectHost({
          store: createMapProjectStore(
            new Map([
              ["src/pages/index.astro", '<p>x</p>\n<script>\n  import { greet } from "browser-pkg";\n  greet();\n</script>\n'],
            ]),
          ),
          artifact: bundled,
          loader,
          compiler,
        });
        const script = await (await host.fetch(new Request(`https://example.test${await scriptSrc(host)}`))).text();
        const entryUrl = `/_pletivo/module/browser-bundle/0123abcd/pletivo-browser-entry-0.js?v=${version}`;
        expect(script).toContain(`from "${entryUrl}"`);

        const served = await host.fetch(new Request(`https://example.test${entryUrl}`));
        expect(served.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
        const chunkUrl = `/_pletivo/module/browser-bundle/0123abcd/chunk-a1b2c3d4.js?v=${version}`;
        expect(await served.text()).toContain(`from"${chunkUrl}"`);
        expect(await cacheControl(host, chunkUrl)).toBe("public, max-age=31536000, immutable");
      });

      test("are served in the format they are versioned by: a changed format needs BROWSER_MODULE_FORMAT bumped", async () => {
        const host = scriptHost();
        const served: Record<string, string> = {};
        for (const file of ["browser.js", "typed.ts", "style.css", "data.json"]) {
          const code = await (await host.fetch(new Request(`https://example.test/_pletivo/module/npm/browser-pkg/${file}`))).text();
          served[file] = code.replaceAll(VERSION, "<version>");
        }
        expect({ format: BROWSER_MODULE_FORMAT, served }).toEqual({
          format: 1,
          served: {
            "browser.js": 'import { dep } from "/_pletivo/module/npm/browser-pkg/dep.js?v=<version>";\nexport function greet() { dep(); }\n',
            "typed.ts": "export const typed = 1;\n",
            "style.css":
              'const style = document.createElement("style");\n' +
              'style.dataset.pletivoModule = "npm:browser-pkg/style.css";\n' +
              'style.textContent = ".menu { color: red; }\\n";\n' +
              "document.head.append(style);\n",
            "data.json": 'export default { "a": 1 };\n',
          },
        });
      });
    });

    test("an import the browser graph does not carry is a 500 that says to prepare again", async () => {
      const host = scriptHost(PAGE_WITH_SCRIPT, 'import "not-prepared";\nexport function openMenu() {}\n');
      const response = await host.fetch(new Request("https://example.test/_pletivo/module/project/src/lib/menu.ts"));
      expect(response.status).toBe(500);
      expect(await response.text()).toContain("re-run `pletivo prepare`");
      expect((await host.fetch(new Request("https://example.test/_pletivo/module/project/src/missing.ts"))).status).toBe(404);
    });

    test("reports a failed browser module to onBrowserModuleError, naming an unresolved import", async () => {
      const events: BrowserModuleErrorEvent[] = [];
      const host = scriptHost(PAGE_WITH_SCRIPT, 'import "not-prepared";\nexport function openMenu() {}\n', (event) => events.push(event));
      const response = await host.fetch(new Request("https://example.test/_pletivo/module/project/src/lib/menu.ts"));
      expect(response.status).toBe(500);
      expect(await response.text()).toBe(
        '[pletivo-workers] cannot serve "/_pletivo/module/project/src/lib/menu.ts" to the browser: ' +
          'project:src/lib/menu.ts imports "not-prepared", which the artifact\'s browser graph does not carry; ' +
          "re-run `pletivo prepare`",
      );
      expect((await host.fetch(new Request("https://example.test/_pletivo/module/project/src/missing.ts"))).status).toBe(404);

      expect(events.map((event) => event.pathname)).toEqual([
        "/_pletivo/module/project/src/lib/menu.ts",
        "/_pletivo/module/project/src/missing.ts",
      ]);
      const [unresolved, missing] = events.map((event) => event.error);
      if (!(unresolved instanceof UnresolvedBrowserImportError)) throw new Error(`not an unresolved import: ${unresolved}`);
      expect([unresolved.importer, unresolved.specifier, unresolved.status]).toEqual(["project:src/lib/menu.ts", "not-prepared", 500]);
      expect(missing).toBeInstanceOf(BrowserModuleError);
      expect(missing).not.toBeInstanceOf(UnresolvedBrowserImportError);
      expect(missing?.status).toBe(404);
    });

    test("a throwing onBrowserModuleError leaves the response as it is", async () => {
      const menu = 'import "not-prepared";\nexport function openMenu() {}\n';
      const url = "https://example.test/_pletivo/module/project/src/lib/menu.ts";
      const quiet = await scriptHost(PAGE_WITH_SCRIPT, menu).fetch(new Request(url));
      const throwing = await scriptHost(PAGE_WITH_SCRIPT, menu, () => {
        throw new Error("hook failed");
      }).fetch(new Request(url));
      expect(throwing.status).toBe(quiet.status);
      expect(await throwing.text()).toBe(await quiet.text());
    });

    describe("module preload hints", () => {
      function preloadHints(html: string): string[] {
        return [...html.matchAll(/<link rel="modulepreload" href="([^"]+)">/g)].map((match) => match[1]);
      }

      /** The served graph, crawled the way a browser loads it: static imports only. */
      async function servedStaticGraph(host: ReturnType<typeof scriptHost>, entry: string): Promise<Set<string>> {
        const reached = new Set<string>();
        const queue = [entry];
        for (let url = queue.pop(); url !== undefined; url = queue.pop()) {
          if (reached.has(url)) continue;
          reached.add(url);
          const response = await host.fetch(new Request(`https://example.test${url}`));
          const code = await response.text();
          expect(response.status, code).toBe(200);
          for (const match of code.matchAll(/(?:from|import)\s*"(\/_pletivo\/[^"]+)"/g)) queue.push(match[1]);
        }
        return reached;
      }

      test("name the page's static browser graph, dependencies first, as the host serves it", async () => {
        const host = scriptHost();
        const html = await (await host.fetch(new Request("https://example.test/"))).text();
        const src = /<script type="module" src="([^"]+)"><\/script>/.exec(html)?.[1];
        if (src === undefined) throw new Error(`no script tag in ${html}`);

        const hints = preloadHints(html);
        expect(hints).toEqual([
          `/_pletivo/module/npm/browser-pkg/dep.js?v=${VERSION}`,
          `/_pletivo/module/npm/browser-pkg/browser.js?v=${VERSION}`,
          "/_pletivo/module/project/src/lib/menu.ts",
          src,
        ]);
        expect(new Set(hints)).toEqual(await servedStaticGraph(host, src));
        expect(html.indexOf(hints[0] ?? "")).toBeLessThan(html.indexOf("<body"));
      });

      test("go in the document's head, not at a `</head>` a comment holds", async () => {
        const page = PAGE_WITH_SCRIPT.replace("<html><body>", "<html><head><!-- </head> --><title>t</title></head><body>");
        const html = await (await scriptHost(page).fetch(new Request("https://example.test/"))).text();
        const firstLink = html.indexOf('<link rel="modulepreload"');
        expect(firstLink).toBeGreaterThan(html.indexOf("<title>"));
        expect(firstLink).toBeLessThan(html.lastIndexOf("</head>"));
      });

      test("leave out what only a dynamic import reaches", async () => {
        const menu = 'export function openMenu(): Promise<unknown> { return import("browser-pkg"); }\n';
        const page = PAGE_WITH_SCRIPT.replace('import { greet } from "browser-pkg";\n', "").replace("greet();\n", "");
        const html = await (await scriptHost(page, menu).fetch(new Request("https://example.test/"))).text();
        const hints = preloadHints(html);
        expect(hints).toHaveLength(2);
        expect(hints[0]).toBe("/_pletivo/module/project/src/lib/menu.ts");
        expect(hints[1]).toStartWith("/_pletivo/script/0/project/src/pages/index.astro.js?v=");
      });

      describe("kept per snapshot revision", () => {
        const MENU = 'export function openMenu(): void {}\n';
        const MENU_WITH_EXTRA = 'import "./extra";\nexport function openMenu(): void {}\n';
        const EXTRA = "/_pletivo/module/project/src/lib/extra.ts";

        /** A store whose files can change with or without a new revision. */
        function swappableHost() {
          const filesOf = (menu: string) =>
            new Map([
              ["src/pages/index.astro", PAGE_WITH_SCRIPT],
              ["src/lib/menu.ts", menu],
              ["src/lib/extra.ts", "export {};\n"],
              ["src/styles/global.css", '@import "tailwindcss";\n'],
            ]);
          let current = createMapProjectStore(filesOf(MENU), new Map(), "1");
          const host = createProjectHost({
            store: { snapshot: () => current.snapshot() },
            artifact,
            loader,
            compiler,
            ...(TAILWIND === undefined ? {} : { tailwind: TAILWIND }),
          });
          const swapMenu = (menu: string, revision: string) => {
            current = createMapProjectStore(filesOf(menu), new Map(), revision);
          };
          const hints = async () => preloadHints(await (await host.fetch(new Request("https://example.test/"))).text());
          return { host, swapMenu, hints };
        }

        test("a render of an unchanged revision reads no module again", async () => {
          const { swapMenu, hints } = swappableHost();
          expect(await hints()).not.toContain(EXTRA);

          // The store's contract says a revision names its content, so the walk trusts it.
          swapMenu(MENU_WITH_EXTRA, "1");
          expect(await hints()).not.toContain(EXTRA);

          swapMenu(MENU_WITH_EXTRA, "2");
          expect(await hints()).toContain(EXTRA);
        });

        test("warmUp fills it in", async () => {
          const { host, swapMenu, hints } = swappableHost();
          await host.warmUp();
          swapMenu(MENU_WITH_EXTRA, "1");
          expect(await hints()).not.toContain(EXTRA);
        });
      });

      test("are off with modulePreload: false", async () => {
        const host = scriptHost(PAGE_WITH_SCRIPT, undefined, undefined, false);
        const html = await (await host.fetch(new Request("https://example.test/"))).text();
        expect(html).toContain('<script type="module" src="/_pletivo/script/');
        expect(preloadHints(html)).toEqual([]);
      });
    });

    test("a script-only edit changes the script URL", async () => {
      const before = await scriptSrc(scriptHost());
      const after = await scriptSrc(scriptHost(PAGE_WITH_SCRIPT.replace("greet();", "greet(); greet();")));
      expect(after).not.toBe(before);
    });

    test.skipIf(tailwindDir() === null)("builds the Tailwind classes only a script names", async () => {
      const html = await (await scriptHost().fetch(new Request("https://example.test/"))).text();
      expect(html).toContain(".translate-x-4");
      expect(html).toContain(".opacity-50");
    });
  });

  test("an unknown pathname renders the project's 404 page with status 404", async () => {
    const host = hostOf(
      createMapProjectStore(
        new Map([
          ["src/pages/index.astro", PAGE],
          ["src/pages/404.astro", "<html><body><h1>Lost</h1><p>{Astro.url.pathname}</p></body></html>\n"],
          ["src/pages/blog/[slug].astro", "---\nexport function getStaticPaths() { return [{ params: { slug: \"one\" } }]; }\n---\n<p>post</p>\n"],
        ]),
      ),
    );

    for (const path of ["/nope", "/blog/two"]) {
      const response = await host.fetch(new Request(`https://example.test${path}`));
      expect([path, response.status]).toEqual([path, 404]);
      expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8");
      expect(response.headers.get("x-pletivo-page")).toBe("src/pages/404.astro");
      expect(await response.text()).toContain("<h1>Lost</h1>");
    }
    expect((await host.fetch(new Request("https://example.test/404"))).status).toBe(404);
  });

  test("an unknown pathname is a 404, not a throw", async () => {
    const host = hostOf(createMapProjectStore(new Map([["src/pages/index.astro", PAGE]])));

    const response = await host.fetch(new Request("https://example.test/nope"));

    expect(response.status).toBe(404);
  });

  describe("configured artifacts", () => {
    const artifactPath = ".pletivo/site.json";

    function artifactHost(source?: string) {
      const project = new Map<string, string>([
        ["src/pages/index.md", "---\ntitle: Local\n---\n\nbody\n"],
      ]);
      if (source !== undefined) project.set(artifactPath, source);
      return createProjectHost({
        store: createMapProjectStore(project),
        artifactPath,
        loader,
        compiler,
      });
    }

    test("rejects a missing configured artifact before route handling", async () => {
      await expect(artifactHost().render("/missing")).rejects.toBeInstanceOf(
        ProjectArtifactError,
      );
    });

    test("rejects invalid JSON instead of falling back to local-only source", async () => {
      await expect(artifactHost("{").render("/")).rejects.toBeInstanceOf(ProjectArtifactError);
    });

    test("rejects wrong-version and malformed V2 envelopes", async () => {
      const wrongVersion = JSON.stringify({
        artifact: { version: 1, config: {}, scripts: {}, modules: [], resolutions: [] },
      });
      const malformed = JSON.stringify({ artifact: { version: 2 } });
      await expect(artifactHost(wrongVersion).render("/")).rejects.toBeInstanceOf(
        ProjectArtifactError,
      );
      await expect(artifactHost(malformed).render("/")).rejects.toBeInstanceOf(
        ProjectArtifactError,
      );
    });

    test("parses the artifact before taking the direct markdown path", async () => {
      await expect(artifactHost("null").render("/")).rejects.toBeInstanceOf(ProjectArtifactError);
    });

    function artifactMarking(marker: string, externals: readonly string[] = []): string {
      return JSON.stringify({
        artifact: {
          version: ARTIFACT_VERSION,
          config: {},
          scripts: { headInline: [`window.marker = "${marker}";`], page: [] },
          modules: [],
          resolutions: externals.map((specifier) => ({
            importer: "project:src/pages/index.md",
            specifier,
            target: { kind: "external", specifier },
          })),
        },
      });
    }

    test("loads the artifact again only when its source changes", async () => {
      const files = new Map<string, string>([
        ["src/pages/index.md", "---\ntitle: Local\n---\n\nbody\n"],
        [artifactPath, artifactMarking("first")],
      ]);
      const assets = createProjectAssetsView(new Map());
      const store: ProjectStore = {
        snapshot: () => Promise.resolve({ files: new Map(files), assets, revision: "constant" }),
      };
      const host = createProjectHost({ store, artifactPath, loader, compiler });
      const parse = spyOn(JSON, "parse");
      const parsesOf = (source: string) =>
        parse.mock.calls.filter(([text]) => text === source).length;
      try {
        expect((await host.render("/")).html).toContain(`window.marker = "first";`);
        // An equal source in a new string still reuses the loaded artifact.
        files.set(artifactPath, artifactMarking("first"));
        expect((await host.render("/")).html).toContain(`window.marker = "first";`);
        expect(parsesOf(artifactMarking("first"))).toBe(1);

        files.set(artifactPath, artifactMarking("second"));
        const reloaded = (await host.render("/")).html;
        expect(reloaded).toContain(`window.marker = "second";`);
        expect(reloaded).not.toContain(`window.marker = "first";`);
        expect(parsesOf(artifactMarking("second"))).toBe(1);
      } finally {
        parse.mockRestore();
      }
    });

    test("surfaces an unsupported external as itself, not as a malformed artifact", async () => {
      const source = artifactMarking("unused", ["node:fs"]);

      await expect(artifactHost(source).render("/")).rejects.toBeInstanceOf(
        UnsupportedArtifactExternalError,
      );
      const response = await artifactHost(source).fetch(new Request("https://example.test/"));
      expect(response.status).toBe(500);
      expect(await response.text()).toContain("UnsupportedArtifactExternalError");
    });

    test("rejects a wrong-version direct artifact when the host is created", () => {
      expect(() =>
        createProjectHost({
          store: createMapProjectStore(new Map()),
          artifact: {
            artifact: { version: 1, config: {}, scripts: {}, modules: [], resolutions: [] },
          },
          loader,
          compiler,
        }),
      ).toThrow(ArtifactVersionError);
    });
  });

  test("a workspace write shows up in the next render", async () => {
    const workspace = new FakeWorkspace();
    workspace.write("/src/pages/index.astro", PAGE);
    const host = hostOf(
      createWorkspaceProjectStore(workspace, { revision: () => workspace.revision }),
    );

    expect((await host.fetch(new Request("https://example.test/about"))).status).toBe(404);
    workspace.write("/src/pages/about.astro", "<html><body><p>about</p></body></html>\n");
    const response = await host.fetch(new Request("https://example.test/about"));

    expect(response.status).toBe(200);
    expect(await response.text()).toContain("about");
  });

  /**
   * The revision gate and the compile cache are only useful together — the gate hands
   * back the sources a hit is decided on, and nothing else tests the joint.
   */
  describe("the compile cache the host owns", () => {
    const LAYOUT = `---\nconst year = 2026;\n---\n<html><body><slot />{year}</body></html>\n<style>body { margin: 0; }</style>\n`;
    const HOME = `---\nimport Layout from "../components/Layout.astro";\n---\n<Layout><h1>home</h1></Layout>\n`;

    function workspaceHost() {
      const workspace = new FakeWorkspace();
      workspace.write("/src/pages/index.astro", HOME);
      workspace.write("/src/components/Layout.astro", LAYOUT);
      const counting = countingCompiler();
      const host = createProjectHost({
        store: createWorkspaceProjectStore(workspace, { revision: () => workspace.revision }),
        loader,
        compiler: counting.compiler,
      });
      return { workspace, host, transformed: counting.transformed };
    }

    test("a second render of an unchanged workspace transforms nothing", async () => {
      const { host, transformed } = workspaceHost();

      await host.fetch(new Request("https://example.test/"));
      expect(transformed).toEqual(["src/pages/index.astro", "src/components/Layout.astro"]);

      transformed.length = 0;
      const again = await host.fetch(new Request("https://example.test/"));

      expect(again.status).toBe(200);
      expect(transformed).toEqual([]);
    });

    test("a write re-transforms only the file written", async () => {
      const { workspace, host, transformed } = workspaceHost();
      await host.fetch(new Request("https://example.test/"));

      workspace.write(
        "/src/components/Layout.astro",
        `<html><body><slot /></body></html>\n<style>body { margin: 1px; }</style>\n`,
      );
      transformed.length = 0;
      const response = await host.fetch(new Request("https://example.test/"));

      expect(transformed).toEqual(["src/components/Layout.astro"]);
      expect(await response.text()).toContain("margin:1px");
    });
  });

  describe("warmUp", () => {
    const LAYOUT = `---\nconst year = 2026;\n---\n<html><head><title>warm</title></head><body><slot />{year}</body></html>\n`;
    const HOME = `---\nimport Layout from "../components/Layout.astro";\nimport { label } from "../lib/label";\n---\n<Layout><h1>{label}</h1></Layout>\n`;
    const loaders: FileLoader[] = [];
    afterAll(async () => {
      for (const each of loaders) await each.cleanup();
    });

    /** A Loader that holds every `warm` request until `release()`, passing the rest through. */
    class HeldWarmUpLoader implements WorkerLoaderBinding {
      release: () => void = () => {};
      readonly #held = new Promise<void>((resolve) => {
        this.release = resolve;
      });

      constructor(readonly inner: FileLoader) {}

      get(id: string, code: () => DynamicWorkerCode | Promise<DynamicWorkerCode>): DynamicWorkerStub {
        const stub = this.inner.get(id, code);
        const held = this.#held;
        return {
          getEntrypoint: () => ({
            async fetch(request: Request): Promise<Response> {
              if ((await request.clone().text()).includes('"op":"warm"')) await held;
              return stub.getEntrypoint().fetch(request);
            },
          }),
        };
      }
    }

    function warmHost({ hold = false, warmUpWaitMs }: { hold?: boolean; warmUpWaitMs?: number } = {}) {
      // Its own Loader, so no other test has created this program's isolate already.
      const isolates = new FileLoader();
      loaders.push(isolates);
      const held = new HeldWarmUpLoader(isolates);
      if (!hold) held.release();
      // Module scope runs once per isolate, and `FileLoader` runs the isolate in this process.
      const probe = `pletivoWarmUpProbe${loaders.length}`;
      const label = `globalThis.${probe} = (globalThis.${probe} ?? 0) + 1;\nexport const label = "home";\n`;
      const counting = countingCompiler();
      const host = createProjectHost({
        store: createMapProjectStore(
          new Map([
            ["src/pages/index.astro", HOME],
            ["src/components/Layout.astro", LAYOUT],
            ["src/lib/label.ts", label],
            ["src/pages/about.astro", "<p>about</p>\n"],
            ["public/robots.txt", "User-agent: *\n"],
          ]),
        ),
        loader: held,
        compiler: counting.compiler,
        warmUpWaitMs,
      });
      const isolatesCreated = () => [...isolates.factoryCounts.values()].reduce((sum, count) => sum + count, 0);
      const evaluations = () => {
        const count: unknown = Reflect.get(globalThis, probe);
        return typeof count === "number" ? count : 0;
      };
      return { host, transformed: counting.transformed, isolatesCreated, evaluations, release: () => held.release() };
    }

    /** Whether `promise` settles within `ms`. */
    async function settled(promise: Promise<unknown>, ms: number): Promise<boolean> {
      let done = false;
      promise.then(() => (done = true), () => (done = true));
      await new Promise((resolve) => setTimeout(resolve, ms));
      return done;
    }

    test("only a render of the pathname being warmed waits for it", async () => {
      const { host, release } = warmHost({ hold: true, warmUpWaitMs: 60_000 });
      const warming = host.warmUp();

      const about = await host.fetch(new Request("https://example.test/about"));
      expect(about.status).toBe(200);
      expect(await about.text()).toContain("about");
      const robots = await host.fetch(new Request("https://example.test/robots.txt"));
      expect(robots.status).toBe(200);
      expect(await host.paths()).toHaveLength(2);

      const home = host.fetch(new Request("https://example.test/"));
      // Long enough for a render of this warm, cached page that did not wait to finish.
      expect(await settled(home, 300)).toBe(false);
      release();
      await warming;
      expect((await home).status).toBe(200);
    });

    test("a render of the pathname goes ahead once warmUpWaitMs has passed", async () => {
      const { host, release } = warmHost({ hold: true, warmUpWaitMs: 20 });
      const warming = host.warmUp();

      const home = await host.fetch(new Request("https://example.test/"));
      expect(home.status).toBe(200);
      expect(await home.text()).toContain("home");
      expect(await settled(warming, 0)).toBe(false);

      release();
      await warming;
    });

    test("a render after it compiles nothing, creates no isolate and imports nothing", async () => {
      const { host, transformed, isolatesCreated, evaluations } = warmHost();

      await host.warmUp();
      expect(transformed).toEqual(["src/pages/index.astro", "src/components/Layout.astro"]);
      expect(isolatesCreated()).toBe(1);
      expect(evaluations()).toBe(1);

      transformed.length = 0;
      const response = await host.fetch(new Request("https://example.test/"));
      expect(response.status).toBe(200);
      expect(await response.text()).toContain("home");
      expect(transformed).toEqual([]);
      expect(isolatesCreated()).toBe(1);
      expect(evaluations()).toBe(1);

      await host.warmUp();
      expect(transformed).toEqual([]);
      expect(isolatesCreated()).toBe(1);
    });

    test("a request during it waits and reuses its work, and a second call shares it", async () => {
      const { host, transformed, isolatesCreated, evaluations } = warmHost();

      const warming = host.warmUp({ pathname: "/" });
      expect(host.warmUp()).toBe(warming);
      const response = await host.fetch(new Request("https://example.test/"));
      await warming;

      expect(response.status).toBe(200);
      expect(transformed).toEqual(["src/pages/index.astro", "src/components/Layout.astro"]);
      expect(isolatesCreated()).toBe(1);
      expect(evaluations()).toBe(1);
    });

    test("rejects for a pathname no route matches", async () => {
      const { host } = warmHost();
      await expect(host.warmUp({ pathname: "/missing" })).rejects.toBeInstanceOf(RouteNotFoundError);
    });
  });

  describe("a lazy workspace", () => {
    const LAYOUT = `<html><body><slot /></body></html>\n`;
    const HOME = `---\nimport Layout from "../components/Layout.astro";\n---\n<Layout><h1>home</h1></Layout>\n`;

    function workspaceWithPage(): FakeWorkspace {
      const workspace = new FakeWorkspace();
      workspace.write("/src/pages/index.astro", HOME);
      workspace.write("/src/components/Layout.astro", LAYOUT);
      return workspace;
    }

    test("a render reads only the files its page reaches", async () => {
      const workspace = workspaceWithPage();
      workspace.write("/src/data/unrelated.json", JSON.stringify("x".repeat(1024 * 1024)));
      workspace.write("/src/assets/photo.png", new Uint8Array(1024 * 1024));
      const host = hostOf(
        createWorkspaceProjectStore(workspace, { revision: () => workspace.revision }),
      );

      const response = await host.fetch(new Request("https://example.test/"));

      expect(response.status).toBe(200);
      expect([...workspace.reads].sort()).toEqual([
        "/src/components/Layout.astro",
        "/src/pages/index.astro",
      ]);
    });

    test("a write during the render is retried on a fresh snapshot", async () => {
      const workspace = workspaceWithPage();
      let writes = 0;
      workspace.onRead = (path) => {
        if (path !== "/src/pages/index.astro" || writes > 0) return;
        writes++;
        workspace.write("/src/components/Layout.astro", `<html><body><slot />v2</body></html>\n`);
      };
      const host = hostOf(
        createWorkspaceProjectStore(workspace, { revision: () => workspace.revision }),
      );

      const response = await host.fetch(new Request("https://example.test/"));

      expect(response.status).toBe(200);
      expect(await response.text()).toContain("v2");
      expect(workspace.reads.filter((path) => path === "/src/pages/index.astro")).toHaveLength(2);
    });

    test("a workspace that keeps moving is a 503, not a mixed render", async () => {
      const workspace = workspaceWithPage();
      workspace.onRead = () => workspace.write("/churn.txt", String(workspace.revision));
      const host = hostOf(
        createWorkspaceProjectStore(workspace, { revision: () => workspace.revision }),
      );

      await expect(host.render("/")).rejects.toBeInstanceOf(WorkspaceSnapshotChangedError);
      const response = await host.fetch(new Request("https://example.test/"));

      expect(response.status).toBe(503);
      expect(response.headers.get("retry-after")).toBe("1");
      expect(await response.text()).toContain("workspace changed");
    });
  });

  describe("content collections over a lazy workspace", () => {
    const CONFIG = `import { defineCollection, z } from "astro:content";
import { glob } from "astro/loaders";

export const collections = {
  notes: defineCollection({
    loader: glob({ base: "src/content/notes", pattern: "**/*.md" }),
    schema: ({ image }) => z.object({ title: z.string(), cover: image().optional() }),
  }),
};
`;
    const INDEX = `---
import { getCollection } from "astro:content";
const notes = await getCollection("notes");
---
<html><body><ul>{notes.map((note) => <li data-w={note.data.cover?.width}>{note.data.title}</li>)}</ul></body></html>
`;
    const GIF = Uint8Array.from(atob("R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw=="), (char) =>
      char.charCodeAt(0),
    );

    function collectionWorkspace(): FakeWorkspace {
      const workspace = new FakeWorkspace();
      workspace.write("/src/content.config.ts", CONFIG);
      workspace.write("/src/pages/index.astro", INDEX);
      workspace.write("/src/content/notes/a.md", "---\ntitle: Alpha\n---\n\nbody\n");
      workspace.write("/src/content/notes/b.md", "---\ntitle: Beta\n---\n\nbody\n");
      return workspace;
    }

    // One instance for every test: a Loader-cached isolate keeps the binding it started with.
    const content = new ContentFiles();

    function contentHost(workspace: FakeWorkspace, maxFileBytes?: number) {
      return createProjectHost({
        store: createWorkspaceProjectStore(workspace, {
          revision: () => workspace.revision,
          maxFileBytes,
        }),
        loader,
        compiler,
        content: { binding: content, store: content },
        executionNamespace: { tenant: "project-host-tests", capabilityGeneration: "content-v1" },
      });
    }

    /** Write once, right after the first read of `trigger`, so the next read sees a moved workspace. */
    function writeAfterFirstRead(workspace: FakeWorkspace, trigger: string, write: () => void) {
      let written = false;
      workspace.onRead = (path) => {
        if (written || path !== trigger) return;
        written = true;
        write();
      };
    }

    test("a write racing a content read is retried on a fresh snapshot", async () => {
      const workspace = collectionWorkspace();
      writeAfterFirstRead(workspace, "/src/content/notes/a.md", () =>
        workspace.write("/src/content/notes/b.md", "---\ntitle: Beta two\n---\n\nbody\n"),
      );

      const response = await contentHost(workspace).fetch(new Request("https://example.test/"));
      const html = await response.text();

      expect(response.status, html).toBe(200);
      expect(html).toContain("Beta two");
      expect(workspace.reads.filter((path) => path === "/src/content/notes/a.md")).toHaveLength(2);
    });

    test("a write racing an image read through the binding is retried", async () => {
      const workspace = collectionWorkspace();
      workspace.write("/src/content/notes/a.md", "---\ntitle: Alpha\ncover: ./cover.gif\n---\n\nbody\n");
      workspace.write("/src/content/notes/cover.gif", GIF);
      writeAfterFirstRead(workspace, "/src/content/notes/b.md", () =>
        workspace.write("/src/content/notes/b.md", "---\ntitle: Beta two\n---\n\nbody\n"),
      );

      const response = await contentHost(workspace).fetch(new Request("https://example.test/"));
      const html = await response.text();

      expect(response.status, html).toBe(200);
      expect(html).toContain('data-w="1"');
      expect(html).toContain("Beta two");
      expect(workspace.reads.filter((path) => path === "/src/content/notes/cover.gif")).toHaveLength(1);
    });

    test("an oversized entry is left out of the collection, not a broken render", async () => {
      const workspace = collectionWorkspace();
      workspace.write("/src/content/notes/huge.md", `---\ntitle: Huge\n---\n\n${"x".repeat(4096)}\n`);

      const response = await contentHost(workspace, 2048).fetch(new Request("https://example.test/"));
      const html = await response.text();

      expect(response.status, html).toBe(200);
      expect(html).toContain("Alpha");
      expect(html).toContain("Beta");
      expect(html).not.toContain("Huge");
      expect(workspace.reads).not.toContain("/src/content/notes/huge.md");
    });
  });

  describe("a stale workspace artifact", () => {
    const artifactPath = ".pletivo/site.json";
    const PACKAGE = `{"name":"demo","dependencies":{}}`;

    async function preparedWorkspace(): Promise<FakeWorkspace> {
      const workspace = new FakeWorkspace();
      workspace.write("/src/pages/index.md", "---\ntitle: Local\n---\n\nbody\n");
      workspace.write("/package.json", PACKAGE);
      workspace.write(
        `/${artifactPath}`,
        JSON.stringify({
          artifact: {
            version: ARTIFACT_VERSION,
            config: {},
            scripts: { headInline: [], page: [] },
            modules: [],
            resolutions: [],
          },
          inputs: [
            {
              path: "package.json",
              digest: await digestArtifactInput(new TextEncoder().encode(PACKAGE)),
            },
          ],
        }),
      );
      return workspace;
    }

    function artifactHost(workspace: FakeWorkspace) {
      return createProjectHost({
        store: createWorkspaceProjectStore(workspace, { revision: () => workspace.revision }),
        artifactPath,
        loader,
        compiler,
      });
    }

    test("an unchanged input sends no warning", async () => {
      const host = artifactHost(await preparedWorkspace());

      const response = await host.fetch(new Request("https://example.test/"));

      expect(response.status).toBe(200);
      expect(response.headers.has("x-pletivo-artifact-stale")).toBe(false);
      expect((await host.render("/")).staleArtifactInputs).toEqual([]);
    });

    test("a changed input is named on the page, which still renders", async () => {
      const workspace = await preparedWorkspace();
      const host = artifactHost(workspace);
      workspace.write("/package.json", `{"name":"demo","dependencies":{"preact":"^10"}}`);

      const response = await host.fetch(new Request("https://example.test/"));

      expect(response.status).toBe(200);
      expect(response.headers.get("x-pletivo-artifact-stale")).toBe("package.json");
      expect(await response.text()).toContain("body");
      expect((await host.render("/")).staleArtifactInputs).toEqual(["package.json"]);
    });

    const ROOT_MANIFEST = `{"private":true,"workspaces":["site"]}`;
    const ROOT_LOCKFILE = `{"lockfileVersion":1,"packages":{}}`;

    async function memberWorkspace(): Promise<FakeWorkspace> {
      const workspace = new FakeWorkspace();
      workspace.write("/package.json", ROOT_MANIFEST);
      workspace.write("/bun.lock", ROOT_LOCKFILE);
      workspace.write("/site/package.json", PACKAGE);
      workspace.write("/site/src/pages/index.md", "---\ntitle: Member\n---\n\nbody\n");
      const encode = (source: string) => new TextEncoder().encode(source);
      workspace.write(
        `/site/${artifactPath}`,
        JSON.stringify({
          artifact: {
            version: ARTIFACT_VERSION,
            config: {},
            scripts: { headInline: [], page: [] },
            modules: [],
            resolutions: [],
          },
          inputs: [
            { path: "package.json", digest: await digestArtifactInput(encode(PACKAGE)) },
            { path: "workspace:bun.lock", digest: await digestArtifactInput(encode(ROOT_LOCKFILE)) },
            { path: "workspace:package.json", digest: await digestArtifactInput(encode(ROOT_MANIFEST)) },
          ],
        }),
      );
      return workspace;
    }

    function memberHost(workspace: FakeWorkspace) {
      return createProjectHost({
        store: createWorkspaceProjectStore(workspace, { revision: () => workspace.revision }),
        artifactPath: `site/${artifactPath}`,
        pagesDir: "site/src/pages",
        loader,
        compiler,
      });
    }

    test("a workspace input is read from the workspace root that lists the project", async () => {
      const workspace = await memberWorkspace();
      const host = memberHost(workspace);

      expect((await host.render("/")).staleArtifactInputs).toEqual([]);

      workspace.write("/bun.lock", `{"lockfileVersion":1,"packages":{"preact":[]}}`);
      const response = await host.fetch(new Request("https://example.test/"));

      expect(response.status).toBe(200);
      expect(response.headers.get("x-pletivo-artifact-stale")).toBe("workspace:bun.lock");
    });

    test("workspace inputs are gone once no workspace root lists the project", async () => {
      const workspace = await memberWorkspace();
      workspace.write("/package.json", `{"private":true,"workspaces":["packages/*"]}`);

      expect((await memberHost(workspace).render("/")).staleArtifactInputs).toEqual([
        "workspace:bun.lock",
        "workspace:package.json",
      ]);
    });

    test("workspace inputs are gone once the project has its own lockfile", async () => {
      const workspace = await memberWorkspace();
      workspace.write("/site/bun.lock", ROOT_LOCKFILE);

      expect((await memberHost(workspace).render("/")).staleArtifactInputs).toEqual([
        "workspace:bun.lock",
        "workspace:package.json",
      ]);
    });

    test("an input over maxFileBytes is digested from its bytes and not kept", async () => {
      const LOCKFILE = `{"lockfileVersion":1,"packages":{${'"p":{},'.repeat(512)}"q":{}}}`;
      const workspace = new FakeWorkspace();
      workspace.write("/src/pages/index.md", "---\ntitle: Local\n---\n\nbody\n");
      workspace.write("/bun.lock", LOCKFILE);
      workspace.write(
        `/${artifactPath}`,
        JSON.stringify({
          artifact: {
            version: ARTIFACT_VERSION,
            config: {},
            scripts: { headInline: [], page: [] },
            modules: [],
            resolutions: [],
          },
          inputs: [
            {
              path: "bun.lock",
              digest: await digestArtifactInput(new TextEncoder().encode(LOCKFILE)),
            },
          ],
        }),
      );
      const host = createProjectHost({
        store: createWorkspaceProjectStore(workspace, {
          revision: () => workspace.revision,
          maxFileBytes: 1024,
        }),
        artifactPath,
        loader,
        compiler,
      });

      const response = await host.fetch(new Request("https://example.test/"));

      expect(response.status).toBe(200);
      expect(response.headers.has("x-pletivo-artifact-stale")).toBe(false);
      expect(workspace.reads.filter((path) => path === "/bun.lock")).toHaveLength(1);
      const snapshot = await host.snapshot();
      expect(snapshot.files.get("bun.lock")).toBeUndefined();
      expect(workspace.reads.filter((path) => path === "/bun.lock")).toHaveLength(1);
    });
  });

  test("paths() enumerates the project's pages", async () => {
    const host = hostOf(
      createMapProjectStore(
        new Map([
          ["src/pages/index.astro", PAGE],
          ["src/pages/about.astro", "<html><body><p>about</p></body></html>\n"],
        ]),
      ),
    );

    const paths = await host.paths();

    expect(paths.map((path) => path.pathname).sort()).toEqual(["/", "/about/"]);
  });
});
