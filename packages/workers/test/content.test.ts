import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { ANY_PROJECT_IMPORTER, ARTIFACT_VERSION } from "@pletivo/core/artifact";
import { loadProjectArtifact } from "../src/artifact.ts";
import { createAstroCompiler } from "../src/astro-compiler.ts";
import { compileProject } from "../src/compile-project.ts";
import { globMatcher } from "@pletivo/core/glob-matcher";
import { imageOutputPath } from "@pletivo/core/image";
import {
  ContentFiles,
  ContentRefClosedError,
  createLazyProjectAssetsView,
  ProjectAssetOutputAmbiguityError,
  probeImage,
  type ContentBinding,
  type ContentFileRef,
  type ImageInfo,
} from "../src/content-files.ts";
import { CONTENT_MODULE_NAME } from "../src/generated/runtime-modules.ts";
import type { ProjectFiles } from "../src/project-store.ts";
import {
  ContentLayoutError,
  ContentUnavailableError,
  projectPaths,
  renderPage,
  type ContentAccess,
} from "../src/render.ts";
import { astroWasmModule } from "./astro-wasm.ts";
import { FileLoader } from "./file-loader.ts";
import { codeOf, nameOf } from "./compiled.ts";

/**
 * Content collections on the Workers host.
 *
 * `test/fixture-parity.test.ts` is where the bytes are compared against
 * `pletivo build`. What is here is the part parity cannot show: that content stays
 * out of the module map, and what that costs.
 */

const compiler = createAstroCompiler(await astroWasmModule());
const loader = new FileLoader();
afterAll(() => loader.cleanup());
const EXECUTION_NAMESPACE = { tenant: "content-tests", capabilityGeneration: "content-v1" };

const CONFIG = `import { defineCollection, z } from "astro:content";
import { glob } from "astro/loaders";

export const collections = {
  notes: defineCollection({
    // \`./\` on purpose: \`path.resolve\` drops it on the Bun host, and a scan that
    // joined it verbatim would look under a prefix no file-map key starts with —
    // an empty collection and a page that renders fine and is wrong.
    loader: glob({ base: "./src/content/notes" }),
    schema: z.object({ title: z.string() }),
  }),
};
`;

const INDEX = `---
import { getCollection } from "astro:content";
const notes = await getCollection("notes");
---
<html><body><ul>{notes.map((note) => <li>{note.data.title}</li>)}</ul></body></html>
`;

/** A minimal project with one collection, so a test can edit its content in place. */
function project(notes: Record<string, string>): Map<string, string> {
  const files = new Map<string, string>([
    ["src/content.config.ts", CONFIG],
    ["src/pages/index.astro", INDEX],
  ]);
  for (const [name, source] of Object.entries(notes)) {
    files.set(`src/content/notes/${name}`, source);
  }
  return files;
}

function note(title: string, body = "body"): string {
  return `---\ntitle: ${title}\n---\n\n${body}\n`;
}

const CONTENT_FILES = new ContentFiles();

function contentAccess(): { binding: ContentFiles; store: ContentFiles } {
  // On Bun the binding and the store are the same object; in workerd the binding is
  // a loopback stub and the store lives in the host worker.
  return { binding: CONTENT_FILES, store: CONTENT_FILES };
}

async function render(
  files: Map<string, string>,
  content: ContentAccess = contentAccess(),
  executionNamespace = EXECUTION_NAMESPACE,
) {
  return renderPage({
    files,
    pathname: "/",
    loader,
    compiler,
    content,
    executionNamespace,
  });
}

class ScanBarrier implements ContentBinding {
  readonly #waiting: Promise<void>;
  #release: () => void = () => {};
  #arrivals = 0;

  constructor(
    readonly inner: ContentFiles,
    readonly parties: number,
    readonly rejectedText: string,
  ) {
    this.#waiting = new Promise((resolve) => {
      this.#release = resolve;
    });
  }

  async scan(ref: string, dir: string, pattern: string): Promise<ContentFileRef[]> {
    const found = this.inner.scan(ref, dir, pattern);
    this.#arrivals++;
    if (this.#arrivals >= this.parties) this.#release();
    await this.#waiting;
    return found;
  }

  read(ref: string, path: string): string | null {
    return this.#rejecting(this.inner.read(ref, path));
  }

  readMany(ref: string, paths: readonly string[]): (string | null)[] {
    return this.inner.readMany(ref, paths).map((source) => this.#rejecting(source));
  }

  #rejecting(source: string | null): string | null {
    if (source?.includes(this.rejectedText)) throw new Error("forced content read failure");
    return source;
  }

  image(ref: string, path: string): ImageInfo | null {
    return this.inner.image(ref, path);
  }
}

/** Files with versions: `1` unless `overrides` names another. */
class VersionedFiles implements ProjectFiles {
  constructor(
    readonly files: ReadonlyMap<string, string>,
    readonly overrides: Readonly<Record<string, string>> = {},
  ) {}

  keys(): Iterable<string> {
    return this.files.keys();
  }

  get(path: string): string | undefined {
    return this.files.get(path);
  }

  has(path: string): boolean {
    return this.files.has(path);
  }

  versions(paths: readonly string[]): (string | null)[] {
    return paths.map((path) => (this.files.has(path) ? (this.overrides[path] ?? "1") : null));
  }
}

/** Counts the calls a render makes, which over a remote binding are round trips. */
class CountingBinding implements ContentBinding {
  readonly calls: string[] = [];

  constructor(readonly inner: ContentFiles) {}

  scan(ref: string, dir: string, pattern: string): ContentFileRef[] {
    this.calls.push("scan");
    return this.inner.scan(ref, dir, pattern);
  }

  read(ref: string, path: string): string | null {
    this.calls.push("read");
    return this.inner.read(ref, path);
  }

  readMany(ref: string, paths: readonly string[]): (string | null)[] {
    this.calls.push(`readMany:${paths.length}`);
    return this.inner.readMany(ref, paths);
  }

  image(ref: string, path: string): ImageInfo | null {
    this.calls.push("image");
    return this.inner.image(ref, path);
  }
}

describe("content collections", () => {
  test("name a file whose aliases multiply, and render the pages that do not use it", async () => {
    let yaml = 'title: Nested\nl0: &l0 "xxxxxxxxxx"\n';
    for (let level = 1; level <= 7; level++) yaml += `l${level}: &l${level} [${Array(10).fill(`*l${level - 1}`).join(", ")}]\n`;
    const nested = `---\n${yaml}---\n\nbody\n`;
    const files = project({ "a.md": note("Alpha"), "nested.md": nested });
    files.set("src/pages/nested.md", nested);
    files.set("src/pages/plain.md", note("Plain", "A plain page."));
    const at = (pathname: string) =>
      renderPage({ files, pathname, loader, compiler, content: contentAccess(), executionNamespace: EXECUTION_NAMESPACE });

    await expect(at("/")).rejects.toThrow(/src\/content\/notes\/nested\.md: invalid frontmatter: YAML aliases expand/);
    await expect(at("/nested")).rejects.toThrow(/src\/pages\/nested\.md: invalid frontmatter: YAML aliases expand/);
    expect((await at("/plain")).html).toContain("A plain page.");
  });

  test("render a collection into a page", async () => {
    const page = await render(project({ "a.md": note("Alpha"), "b.md": note("Beta") }));
    expect(page.html).toContain("<li>Alpha</li><li>Beta</li>");
  });

  test("read a collection's files in one binding call, not one per file", async () => {
    const store = new ContentFiles();
    const binding = new CountingBinding(store);
    const notes = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`n${i}.md`, note(`Note ${i}`)]));
    const namespace = { tenant: "content-tests", capabilityGeneration: "counting-v1" };
    const page = await render(project(notes), { binding, store }, namespace);
    expect(page.html).toContain("<li>Note 0</li>");
    expect(binding.calls).toEqual(["scan", "readMany:20"]);
  });

  test("read again only the files whose version changed since the last render", async () => {
    const store = new ContentFiles();
    const binding = new CountingBinding(store);
    const namespace = { tenant: "content-tests", capabilityGeneration: "versioned-v1" };
    const notes = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`n${i}.md`, note(`Note ${i}`)]));
    const renderAt = (files: VersionedFiles) =>
      renderPage({ files, pathname: "/", loader, compiler, content: { binding, store }, executionNamespace: namespace });

    const first = await renderAt(new VersionedFiles(project(notes)));
    const edited = new VersionedFiles(project({ ...notes, "n3.md": note("Edited") }), { "src/content/notes/n3.md": "2" });
    const second = await renderAt(edited);
    const third = await renderAt(edited);

    expect(first.html).toContain("<li>Note 3</li>");
    expect(second.html).toContain("<li>Edited</li>");
    expect(second.html).not.toContain("Note 3");
    expect(third.html).toBe(second.html);
    expect(binding.calls).toEqual(["scan", "readMany:20", "scan", "readMany:1", "scan"]);
  });

  test("enumerate in scan order, not in file-map order", async () => {
    // The file map is built in insertion order; the scan has to sort regardless, or
    // the same sources render differently depending on how they were collected.
    const files = new Map<string, string>([
      ["src/content.config.ts", CONFIG],
      ["src/pages/index.astro", INDEX],
      ["src/content/notes/zulu.md", note("Zulu")],
      ["src/content/notes/alpha.md", note("Alpha")],
      ["src/content/notes/nested/mike.md", note("Mike")],
    ]);
    const page = await render(files);
    expect(page.html).toContain("<li>Alpha</li><li>Mike</li><li>Zulu</li>");
  });

  test("keep content out of the module map, so an edit reuses the isolate", async () => {
    // The whole reason the isolate reads files over a binding. If the markdown were a
    // module, editing one word would mint a new dynamic Worker — on every keystroke
    // of the exact workflow this package exists for.
    const before = await render(project({ "a.md": note("Before") }));
    const after = await render(project({ "a.md": note("After") }));

    expect(after.bundleId).toBe(before.bundleId);
    expect(before.html).toContain("<li>Before</li>");
    expect(after.html).toContain("<li>After</li>");
  });

  test("drop the collection store between renders", async () => {
    // The failure the design above invites: the isolate outlives the request, so a
    // module-global store would answer the second render with the first one's
    // entries — and the bundle id being identical is exactly why nothing else would
    // catch it. `initCollections` runs per request for this reason.
    const content = contentAccess();
    const first = await render(project({ "a.md": note("First") }), content);
    const second = await render(project({ "a.md": note("Second") }), content);

    expect(second.bundleId).toBe(first.bundleId);
    expect(second.html).toContain("<li>Second</li>");
    expect(second.html).not.toContain("First");
  });

  test("see a file that appeared since the last render", async () => {
    const content = contentAccess();
    const first = await render(project({ "a.md": note("Alpha") }), content);
    const second = await render(
      project({ "a.md": note("Alpha"), "b.md": note("Beta") }),
      content,
    );
    expect(first.html).not.toContain("Beta");
    expect(second.html).toContain("<li>Alpha</li><li>Beta</li>");
    expect(second.bundleId).toBe(first.bundleId);
  });

  test("keep two concurrent renders of different sources apart", async () => {
    // Why every binding call carries a ref rather than reading a "current project".
    // Measured in workerd: with a mutable module global, the slower of two overlapping
    // requests read the faster one's content.
    const content = contentAccess();
    const [left, right] = await Promise.all([
      render(project({ "a.md": note("Left") }), content),
      render(project({ "a.md": note("Right") }), content),
    ]);
    expect(left.html).toContain("<li>Left</li>");
    expect(right.html).toContain("<li>Right</li>");
  });

  test("isolates overlapping cached-module content state and recovers after one throws", async () => {
    const store = new ContentFiles();
    const binding = new ScanBarrier(store, 2, "Explode");
    const content = { binding, store };
    const namespace = { tenant: "content-tests", capabilityGeneration: "barrier-v1" };

    const results = await Promise.allSettled([
      render(project({ "a.md": note("Left") }), content, namespace),
      render(project({ "a.md": note("Explode") }), content, namespace),
    ]);

    expect(results[0].status).toBe("fulfilled");
    if (results[0].status === "fulfilled") expect(results[0].value.html).toContain("Left");
    expect(results[1].status).toBe("rejected");
    expect(store.openCount).toBe(0);

    const recovered = await render(project({ "a.md": note("Recovered") }), content, namespace);
    expect(recovered.html).toContain("Recovered");
    expect(store.openCount).toBe(0);
  });

  test("close every handle the renders opened", async () => {
    const content = contentAccess();
    await render(project({ "a.md": note("Alpha") }), content);
    expect(content.store.openCount).toBe(0);
  });

  test("close the handle even when the render throws", async () => {
    const content = contentAccess();
    const files = project({ "a.md": "---\nnotitle: true\n---\n" });
    files.set("src/pages/index.astro", `---\nthrow new Error("boom");\n---\n<html></html>\n`);
    await expect(render(files, content)).rejects.toThrow();
    expect(content.store.openCount).toBe(0);
  });

  test("resolve a collection through getStaticPaths, out here as well", async () => {
    const files = project({ "a.md": note("Alpha"), "b.md": note("Beta") });
    files.set(
      "src/pages/notes/[slug].astro",
      `---
import { getCollection } from "astro:content";
export async function getStaticPaths() {
  const notes = await getCollection("notes");
  return notes.map((note) => ({ params: { slug: note.id }, props: { note } }));
}
const { note } = Astro.props;
---
<html><body><h1>{note.data.title}</h1></body></html>
`,
    );
    const paths = await projectPaths({
      files,
      loader,
      compiler,
      content: contentAccess(),
      executionNamespace: EXECUTION_NAMESPACE,
    });
    expect(paths.map((path) => path.pathname).sort()).toEqual(["/", "/notes/a/", "/notes/b/"]);
  });

  test("an entry names its collection, from a query and from getStaticPaths props", async () => {
    const files = project({ "a.md": note("Alpha") });
    files.set(
      "src/pages/notes/[slug].astro",
      `---
import { getCollection, getEntry } from "astro:content";
export async function getStaticPaths() {
  const notes = await getCollection("notes");
  return notes.map((note) => ({ params: { slug: note.id }, props: { note } }));
}
const { note } = Astro.props;
const queried = await getEntry("notes", "a");
---
<html><body><p>{note.collection}/{note.id}</p><p>{queried.collection}/{queried.id}</p></body></html>
`,
    );
    const page = await renderPage({
      files,
      pathname: "/notes/a/",
      loader,
      compiler,
      content: contentAccess(),
      executionNamespace: EXECUTION_NAMESPACE,
    });
    expect(page.html).toContain("<p>notes/a</p><p>notes/a</p>");
  });

  test("read a collection without a loader from src/content/<name>, and warn when it is empty", async () => {
    const files = new Map<string, string>([
      [
        "src/content.config.ts",
        `import { defineCollection } from "astro:content";
export const collections = { docs: defineCollection({}), missing: defineCollection({}) };
`,
      ],
      [
        "src/pages/index.astro",
        `---
import { getCollection, getEntry } from "astro:content";
const missing = await getCollection("missing");
const intro = await getEntry("docs", "intro");
const { Content } = await intro.render();
---
<html><body><h1>{intro.data.title}</h1><p>{missing.length}</p><Content /></body></html>
`,
      ],
      ["src/content/docs/intro.md", note("Intro", "Hello from **intro**.")],
    ]);
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const page = await render(files);
      expect(page.html).toContain("<h1>Intro</h1><p>0</p>");
      expect(page.html).toContain("Hello from <strong>intro</strong>.");
      expect(warn.mock.calls.map((args) => args.join(" "))).toEqual([
        'No files found matching "**/*.{md,markdown,mdown,mkdn,mkd,mdwn,mdx,mdoc}" in directory ' +
          '"src/content/missing". Collection "missing" has no loader, so it is read from there.',
      ]);
    } finally {
      warn.mockRestore();
    }
  });

  test("read a collection without a loader from <srcDir>/content/<name>", async () => {
    const files = new Map<string, string>([
      [
        "app/content.config.ts",
        `import { defineCollection } from "astro:content";
export const collections = { docs: defineCollection({}) };
`,
      ],
      [
        "app/pages/index.astro",
        `---
import { getCollection } from "astro:content";
const docs = await getCollection("docs");
---
<html><body><ul>{docs.map((doc) => <li>{doc.data.title}</li>)}</ul></body></html>
`,
      ],
      ["app/content/docs/intro.md", note("Intro")],
      // What the old hardcoded `src/` would have read.
      ["src/content/docs/stray.md", note("Stray")],
    ]);
    const page = await renderPage({
      files,
      pagesDir: "app/pages",
      srcDir: "app",
      pathname: "/",
      loader,
      compiler,
      content: contentAccess(),
      executionNamespace: EXECUTION_NAMESPACE,
    });
    expect(page.html).toContain("<ul><li>Intro</li></ul>");
  });

  test("read a legacy collection under a nested project root's srcDir", async () => {
    const files = new Map<string, string>([
      ["site/app/content.config.ts", `import { defineCollection } from "astro:content";
export const collections = { docs: defineCollection({}) };
`],
      ["site/app/pages/index.astro", `---
import { getCollection } from "astro:content";
const docs = await getCollection("docs");
---
<html><body><ul>{docs.map((doc) => <li>{doc.data.title}</li>)}</ul></body></html>
`],
      ["site/app/content/docs/intro.md", note("Intro")],
      ["site/src/content/docs/stray.md", note("Stray")],
    ]);
    const page = await renderPage({
      files,
      pagesDir: "site/app/pages",
      srcDir: "site/app",
      rootDir: "site",
      pathname: "/",
      loader,
      compiler,
      content: contentAccess(),
      executionNamespace: EXECUTION_NAMESPACE,
    });
    expect(page.html).toContain("<ul><li>Intro</li></ul>");
  });

  test("refuse a content project whose srcDir is outside its rootDir, opening no content handle", async () => {
    const access = contentAccess();
    const opened = spyOn(access.store, "open");
    try {
      await expect(
        renderPage({
          files: project({ "a.md": note("Alpha") }),
          srcDir: "src",
          rootDir: "site",
          pathname: "/",
          loader,
          compiler,
          content: access,
          executionNamespace: EXECUTION_NAMESPACE,
        }),
      ).rejects.toThrow(ContentLayoutError);
      expect(opened).not.toHaveBeenCalled();
    } finally {
      opened.mockRestore();
    }
  });

  test("refuse to render a content project with nothing to read content with", async () => {
    // Rendering it anyway would give an empty collection and a page that looks fine.
    await expect(
      renderPage({ files: project({ "a.md": note("Alpha") }), pathname: "/", loader, compiler }),
    ).rejects.toThrow(ContentUnavailableError);
  });

  test("rejects missing execution identity before asking the Loader", async () => {
    const isolatedLoader = new FileLoader();
    await expect(
      renderPage({
        files: project({ "a.md": note("Alpha") }),
        pathname: "/",
        loader: isolatedLoader,
        compiler,
        content: contentAccess(),
      }),
    ).rejects.toThrow(/executionNamespace/);
    expect(isolatedLoader.getCounts.size).toBe(0);
    await isolatedLoader.cleanup();
  });
});

describe("the content module in the bundle", () => {
  /**
   * Pruned to the page, which is what makes these tests about the *seed*.
   *
   * Nothing in a project imports `src/content.config.ts` — the isolate's prelude reaches
   * it through a thunk — so under a walk from the page it is only in the bundle because
   * `compileProject` puts it there on seeing the content API. Compiled whole, it would
   * be there whether that worked or not.
   */
  const ENTRIES = ["src/pages/index.astro"];

  test("is added only when a project reaches for the API", async () => {
    const bare = await compileProject({
      files: new Map([["src/pages/index.astro", "<html><body>hi</body></html>\n"]]),
      entries: ENTRIES,
      compiler,
    });
    expect(bare.program.requirements.content).toBeNull();
    expect(bare.program.modules[CONTENT_MODULE_NAME]).toBeUndefined();

    const withContent = await compileProject({
      files: project({ "a.md": note("Alpha") }),
      entries: ENTRIES,
      compiler,
    });
    expect(withContent.program.requirements.content).not.toBeNull();
    expect(withContent.program.modules[CONTENT_MODULE_NAME]).toBeString();
  });

  test("names the config module for the isolate to execute", async () => {
    const compiled = await compileProject({
      files: project({ "a.md": note("Alpha") }),
      entries: ENTRIES,
      compiler,
    });
    const configModule = compiled.program.requirements.content?.configExecutionName;
    expect(configModule).toBe(nameOf("src/content.config.ts"));
    // The isolate imports it behind a thunk, so a throw at its module scope fails the
    // render rather than the isolate.
    expect(compiled.program.modules[configModule ?? ""]).toContain("defineCollection");
  });

  test("finds the config under the srcDir the caller named", async () => {
    // Eight `has()` probes instead of a scan of every key, which is what a lazy file
    // store needs. The suffix scan stays for a caller that names no srcDir.
    const files = new Map<string, string>();
    for (const [file, source] of project({ "a.md": note("Alpha") })) files.set(`site/${file}`, source);
    const compiled = await compileProject({
      files,
      entries: ["site/src/pages/index.astro"],
      srcDir: "site/src",
      compiler,
    });
    expect(compiled.program.requirements.content?.configExecutionName).toBe(nameOf("site/src/content.config.ts"));
  });

  test("is reached from a page and from the config through one specifier", async () => {
    const compiled = await compileProject({
      files: project({ "a.md": note("Alpha") }),
      entries: ENTRIES,
      compiler,
    });
    const config = codeOf(compiled, "src/content.config.ts");
    const page = codeOf(compiled, "src/pages/index.astro");
    // Two compilers (`@astrojs/compiler` and sucrase) and two specifiers
    // (`astro:content`, `astro/loaders`), one module — otherwise `initCollections`
    // would fill a store the page never reads.
    expect(config).toContain(`"./${CONTENT_MODULE_NAME}"`);
    expect(page).toContain(`"./${CONTENT_MODULE_NAME}"`);
  });

  test("recognises the shapes a project reaches the API by", async () => {
    // This repo's own fixtures reach in by relative path; `resolveSpecifier` lands
    // every one of them on a `pletivo/src/content/…` key, whatever depth the importer sits at.
    const reaches = [
      "astro:content",
      "astro/loaders",
      "pletivo/content",
      "../../packages/pletivo/src/content/collection",
      "../../node_modules/pletivo/src/content/index.ts",
    ];
    for (const specifier of reaches) {
      const compiled = await compileProject({
        files: new Map([["src/lib/use.ts", `import * as api from ${JSON.stringify(specifier)};\nexport { api };\n`]]),
        compiler,
      });
      expect([specifier, compiled.program.requirements.content]).toEqual([specifier, { configExecutionName: null }]);
    }

    const local = await compileProject({
      files: new Map([
        ["src/lib/use.ts", `import * as api from "../content/collection.ts";\nexport { api };\n`],
        ["src/content/collection.ts", "export const own = true;\n"],
      ]),
      compiler,
    });
    expect(local.program.requirements.content).toBeNull();
  });
});

describe("ContentFiles", () => {
  const files = new Map([
    ["site/src/content/posts/a.md", "a"],
    ["site/src/content/posts/nested/b.md", "b"],
    ["site/src/content/posts/c.txt", "c"],
    ["site/src/content/posts/.hidden.md", "h"],
    ["site/src/pages/index.astro", "page"],
  ]);

  test("scan only the directory asked for, sorted", () => {
    const store = new ContentFiles();
    const { ref } = store.open(files);
    expect(store.scan(ref, "site/src/content/posts", "**/*.{md,mdx}")).toEqual([
      { entry: "a.md", path: "site/src/content/posts/a.md" },
      { entry: "nested/b.md", path: "site/src/content/posts/nested/b.md" },
    ]);
  });

  test("read a file by the path a scan reported, and only while it is open", () => {
    const store = new ContentFiles();
    const handle = store.open(files);
    expect(store.read(handle.ref, "site/src/content/posts/a.md")).toBe("a");
    expect(store.read(handle.ref, "site/src/content/posts/missing.md")).toBeNull();
    handle.close();
    expect(() => store.read(handle.ref, "site/src/content/posts/a.md")).toThrow(ContentRefClosedError);
  });

  test("read several files in one call, in the order asked", () => {
    const store = new ContentFiles();
    const handle = store.open(files);
    expect(
      store.readMany(handle.ref, ["site/src/content/posts/nested/b.md", "site/src/content/posts/missing.md", "site/src/content/posts/a.md"]),
    ).toEqual(["b", null, "a"]);
    handle.close();
    expect(() => store.readMany(handle.ref, ["site/src/content/posts/a.md"])).toThrow(ContentRefClosedError);
  });

  test("read several files through the store's batched read when it has one", () => {
    const asked: string[][] = [];
    const batched: ProjectFiles = {
      keys: () => files.keys(),
      get: (path) => files.get(path),
      has: (path) => files.has(path),
      getMany: (paths) => {
        asked.push([...paths]);
        return paths.map((path) => files.get(path));
      },
    };
    const store = new ContentFiles();
    const handle = store.open(batched);

    expect(store.readMany(handle.ref, ["site/src/content/posts/a.md", "site/src/content/posts/missing.md"])).toEqual(["a", null]);
    expect(asked).toEqual([["site/src/content/posts/a.md", "site/src/content/posts/missing.md"]]);
    handle.close();
  });

  test("name a call for a ref that is not open, so a host can tell it from a failed read", () => {
    const store = new ContentFiles();
    const handle = store.open(files, undefined, "session-a");
    handle.close();
    const closed = (() => {
      try {
        store.forOwner("session-a").read(handle.ref, "site/src/content/posts/a.md");
      } catch (error) {
        return error;
      }
    })();
    expect(closed).toBeInstanceOf(ContentRefClosedError);
    expect(closed).toHaveProperty("name", "ContentRefClosedError");
  });

  test("keep two open projects apart", () => {
    const store = new ContentFiles();
    const left = store.open(new Map([["x.md", "left"]]));
    const right = store.open(new Map([["x.md", "right"]]));
    expect(store.read(left.ref, "x.md")).toBe("left");
    expect(store.read(right.ref, "x.md")).toBe("right");
    expect(store.openCount).toBe(2);
    left.close();
    right.close();
    expect(store.openCount).toBe(0);
  });

  test("hand out refs no render can derive from another's", () => {
    const store = new ContentFiles();
    const refs = Array.from({ length: 3 }, () => store.open(files).ref);
    for (const ref of refs) expect(ref).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(new Set(refs).size).toBe(3);
  });

  test("answer an owner only for refs opened for that owner", async () => {
    const store = new ContentFiles();
    const mine = store.open(new Map([["x.md", "mine"]]), undefined, "session-a");
    const theirs = store.open(new Map([["x.md", "theirs"]]), undefined, "session-b");
    const binding = store.forOwner("session-a");
    expect(await binding.read(mine.ref, "x.md")).toBe("mine");
    expect(() => binding.read(theirs.ref, "x.md")).toThrow(/no open project/);
    expect(() => binding.readMany(theirs.ref, ["x.md"])).toThrow(ContentRefClosedError);
    expect(() => binding.scan(theirs.ref, "", "*.md")).toThrow(/no open project/);
    expect(() => binding.image(theirs.ref, "x.png")).toThrow(/no open project/);
  });

  test("an owner-bound render reads its content through its owner's binding", async () => {
    // The isolate keeps the binding it was created with, so each owner has its own namespace.
    const namespace = (tenant: string) => ({ tenant, capabilityGeneration: "content-v1" });
    const store = new ContentFiles();
    const page = await renderPage({
      files: project({ "a.md": note("Alpha") }),
      pathname: "/",
      loader,
      compiler,
      content: { binding: store.forOwner("session-a"), store, owner: "session-a" },
      executionNamespace: namespace("owner-tests:a"),
    });
    expect(page.html).toContain("<li>Alpha</li>");
    await expect(
      renderPage({
        files: project({ "a.md": note("Alpha") }),
        pathname: "/",
        loader,
        compiler,
        content: { binding: store.forOwner("session-a"), store, owner: "session-b" },
        executionNamespace: namespace("owner-tests:mismatch"),
      }),
    ).rejects.toThrow(/no open project/);
  });
});

describe("createLazyProjectAssetsView", () => {
  const GIF = Uint8Array.of(0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 3, 0, 2, 0, 0);

  function lazyView(sources: string[]) {
    const reads: string[] = [];
    const view = createLazyProjectAssetsView(sources, (source) => {
      reads.push(source);
      return sources.includes(source) ? new Uint8Array(GIF) : null;
    });
    return { view, reads };
  }

  test("reads an image for its metadata once, and again only to serve it", async () => {
    const { view, reads } = lazyView(["src/hero.gif"]);
    expect(reads).toEqual([]);

    const info = await view.info("src/hero.gif");
    await view.info("src/hero.gif");
    expect(info?.width).toBe(3);
    expect(reads).toEqual(["src/hero.gif"]);

    const output = `/${imageOutputPath("src/hero.gif", info?.hash ?? "")}`;
    const served = await view.resolveOutput(`/cdn-cgi/image/width=3${output}`);
    expect(served?.source).toBe("src/hero.gif");
    expect(served?.bytes).toEqual(GIF);
    expect(reads).toEqual(["src/hero.gif", "src/hero.gif"]);
  });

  test("keeps the map view's ambiguity error for one output name", async () => {
    // Different bytes whose truncated hashes collide.
    const view = createLazyProjectAssetsView(
      ["a/hero.gif", "b/hero.gif"],
      (source) => Uint8Array.from([...GIF, source === "a/hero.gif" ? 0 : 1]),
      (bytes, path) => ({ ...probeImage(bytes, path), hash: "12345678" }),
    );
    const output = `/${imageOutputPath("a/hero.gif", "12345678")}`;

    expect(() => view.resolveOutput(output)).toThrow(ProjectAssetOutputAmbiguityError);
  });

  test("serves copies of one image under one output name from the first source", async () => {
    const { view, reads } = lazyView(["b/hero.gif", "a/hero.gif"]);
    const info = await view.info("a/hero.gif");
    const output = `/${imageOutputPath("a/hero.gif", info?.hash ?? "")}`;

    const served = await view.resolveOutput(output);
    expect(served?.source).toBe("a/hero.gif");
    expect(served?.bytes).toEqual(new Uint8Array(GIF));
    expect(reads.length).toBeGreaterThan(0);
  });
});

describe("globMatcher", () => {
  test("matches the default content pattern at any depth, including none", () => {
    const match = globMatcher("**/*.{md,mdx}");
    expect(match("post.md")).toBe(true);
    expect(match("post.mdx")).toBe(true);
    expect(match("a/b/post.md")).toBe(true);
    expect(match("post.txt")).toBe(false);
  });

  test("keeps `*` inside one segment", () => {
    const match = globMatcher("*.json");
    expect(match("a.json")).toBe(true);
    expect(match("nested/a.json")).toBe(false);
  });

  test("skips dotfiles, as Bun.Glob.scan does by default", () => {
    // Otherwise an editor's `.backup.md` would be a collection entry on one host and
    // not on the other.
    const match = globMatcher("**/*.md");
    expect(match(".backup.md")).toBe(false);
    expect(match(".git/x.md")).toBe(false);
  });

  test("treats a regex metacharacter as a literal", () => {
    const match = globMatcher("**/*.md");
    expect(match("a+b.md")).toBe(true);
    expect(globMatcher("v1.0/*.md")("v1x0/a.md")).toBe(false);
  });
});

describe("portable Markdown plugins", () => {
  const PLUGINS = `const PORTABLE = Symbol.for("pletivo.portableModule");
function visit(node, fn) {
  fn(node);
  for (const child of node.children ?? []) visit(child, fn);
}
export function remarkShout(options = {}) {
  return (tree) => visit(tree, (node) => { if (node.type === "text") node.value += options.suffix ?? ""; });
}
export function rehypeMark() {
  return (tree) => visit(tree, (node) => {
    if (node.type === "element" && node.tagName === "p") node.properties = { ...node.properties, className: ["marked"] };
  });
}
export const notAFunction = 1;
`;

  function artifact(remarkExport = "remarkShout") {
    return loadProjectArtifact({
      artifact: {
        version: ARTIFACT_VERSION,
        config: {
          markdown: {
            remarkPlugins: [{ module: "portable-markdown", export: remarkExport, options: { suffix: "!" } }],
            rehypePlugins: [{ module: "portable-markdown", export: "rehypeMark" }],
          },
        },
        scripts: { headInline: [], page: [] },
        modules: [{ id: "npm:portable-markdown/index.js", kind: "js", source: PLUGINS }],
        resolutions: [
          {
            importer: ANY_PROJECT_IMPORTER,
            specifier: "portable-markdown",
            target: { kind: "module", id: "npm:portable-markdown/index.js" },
          },
        ],
      },
    });
  }

  test("a collection entry renders through the configured plugins, in order", async () => {
    const files = project({ "a.md": note("Alpha", "Hello") });
    files.set(
      "src/pages/index.astro",
      `---\nimport { getEntry, render } from "astro:content";\nconst entry = await getEntry("notes", "a");\nconst { Content } = await render(entry);\n---\n<html><body><Content /></body></html>\n`,
    );
    const page = await renderPage({
      files,
      pathname: "/",
      loader,
      compiler,
      content: contentAccess(),
      executionNamespace: EXECUTION_NAMESPACE,
      artifact: artifact(),
    });
    expect(page.html).toContain('<p class="marked">Hello!</p>');
  });

  test("a .md page renders in the isolate with the same plugins", async () => {
    const page = await renderPage({
      files: new Map([["src/pages/index.md", "---\ntitle: Plugins\n---\n\nHello\n"]]),
      pathname: "/",
      loader,
      compiler,
      artifact: artifact(),
    });
    expect(page.html).toContain("<title>Plugins</title>");
    expect(page.html).toContain('<p class="marked">Hello!</p>');
    expect(page.bundleId).not.toBe("");
  });

  test("names an export that is not a plugin function", async () => {
    await expect(
      renderPage({
        files: new Map([["src/pages/index.md", "Hello\n"]]),
        pathname: "/",
        loader,
        compiler,
        artifact: artifact("notAFunction"),
      }),
    ).rejects.toThrow('Markdown plugin export "notAFunction" is not a function');
  });
});
