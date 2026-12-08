import { afterAll, describe, expect, test } from "bun:test";
import { imageContentHash } from "@pletivo/core/image";
import { createAstroCompiler } from "../src/astro-compiler.ts";
import { createCompileCache } from "../src/compile-cache.ts";
import { ContentFiles, createProjectAssetsView } from "../src/content-files.ts";
import { renderPage } from "../src/render.ts";
import { astroWasmModule } from "./astro-wasm.ts";
import { FileLoader } from "./file-loader.ts";

// ── End to end, on Bun ──────────────────────────────────────────────

const compiler = createAstroCompiler(await astroWasmModule());
const loader = new FileLoader();
afterAll(() => loader.cleanup());

/** A 4×4 PNG, as in `images.test.ts`. */
const PNG_4x4 = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAYAAACp8Z5+AAAAFElEQVR4nGP8z4A" +
      "AjEwMDAwMDAwMDAAOKgIBIfBvXQAAAABJRU5ErkJggg==",
  ),
  (character) => character.charCodeAt(0),
);

const CONTENT_FILES = new ContentFiles();
const EXECUTION_NAMESPACE = { tenant: "glob-tests", capabilityGeneration: "content-v1" };

describe("import.meta.glob in the isolate", () => {
  test("eager image globs resolve to the same metadata an import does", async () => {
    const page = await renderPage({
      files: new Map([
        [
          "src/pages/index.astro",
          `---
const photos = import.meta.glob("/src/assets/*.png", { eager: true });
---
<ul>{Object.entries(photos).map(([key, module]) => <li data-key={key}>{module.default.src} {module.default.width}</li>)}</ul>
`,
        ],
      ]),
      assets: createProjectAssetsView(new Map([["src/assets/a.png", PNG_4x4], ["src/assets/b.png", PNG_4x4]])),
      pathname: "/",
      loader,
      compiler,
      content: { binding: CONTENT_FILES, store: CONTENT_FILES },
      executionNamespace: EXECUTION_NAMESPACE,
    });
    const hash = imageContentHash(PNG_4x4);
    expect(page.html).toContain(`<li data-key="/src/assets/a.png">/_astro/a.${hash}.png 4</li>`);
    expect(page.html).toContain(`<li data-key="/src/assets/b.png">/_astro/b.${hash}.png 4</li>`);
  });

  test("character classes and an explicitly named dot entry match, as in Vite", async () => {
    const page = await renderPage({
      files: new Map([
        [
          "src/pages/index.astro",
          `---
const picked = import.meta.glob(["../data/[ab].ts", "../data/.hidden.ts", "../data/.cfg/*.ts"], { eager: true, import: "default" });
const all = import.meta.glob("../data/**/*.ts", { eager: true, import: "default" });
---
<p>{Object.keys(picked).join(",")}</p><p>{Object.keys(all).join(",")}</p>
`,
        ],
        ["src/data/a.ts", `export default "a";\n`],
        ["src/data/b.ts", `export default "b";\n`],
        ["src/data/c.ts", `export default "c";\n`],
        ["src/data/.hidden.ts", `export default "hidden";\n`],
        ["src/data/.cfg/d.ts", `export default "d";\n`],
      ]),
      pathname: "/",
      loader,
      compiler,
      content: { binding: CONTENT_FILES, store: CONTENT_FILES },
      executionNamespace: EXECUTION_NAMESPACE,
    });
    expect(page.html).toContain("<p>../data/.cfg/d.ts,../data/.hidden.ts,../data/a.ts,../data/b.ts</p>");
    expect(page.html).toContain("<p>../data/a.ts,../data/b.ts,../data/c.ts</p>");
  });

  test("a file added between renders joins the glob without a recompile", async () => {
    const cache = createCompileCache();
    const page = `---
const notes = import.meta.glob("../notes/*.ts", { import: "default" });
const loaded = await Promise.all(Object.values(notes).map((load) => load()));
---
<p>{Object.keys(notes).join(",")}={loaded.join(",")}</p>
`;
    const render = (files: Map<string, string>) =>
      renderPage({
        files,
        pathname: "/",
        loader,
        compiler,
        compileCache: cache,
        content: { binding: CONTENT_FILES, store: CONTENT_FILES },
        executionNamespace: EXECUTION_NAMESPACE,
      });
    const first = new Map([["src/pages/index.astro", page], ["src/notes/a.ts", `export default "A";\n`]]);
    expect((await render(first)).html).toContain("<p>../notes/a.ts=A</p>");

    const cached = cache.get("src/pages/index.astro");
    const second = new Map([...first, ["src/notes/b.ts", `export default "B";\n`]]);
    expect((await render(second)).html).toContain("<p>../notes/a.ts,../notes/b.ts=A,B</p>");
    expect(cache.get("src/pages/index.astro")).toBe(cached);
  });
});
