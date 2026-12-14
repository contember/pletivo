import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startDevServer, type DevServer } from "../support/dev-server";

/**
 * Dev watches srcDir, and outside it whatever the loaded modules reach: a module imported from
 * another project directory or from the root, and an `import.meta.glob` base there. An edit or
 * an added file there re-renders the page, as one under srcDir does.
 */

// Past the 10 s a page is polled for, so a miss fails on the page it read.
setDefaultTimeout(20_000);

const runtime = path.resolve(import.meta.dir, "../../packages/runtime/src");
const collection = path.resolve(import.meta.dir, "../../packages/pletivo/src/content/collection");

let tmp: string;
let root: string;
let server: DevServer;

beforeAll(async () => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pletivo-dev-project-watch-")));
  root = path.join(tmp, "project");
  fs.mkdirSync(path.join(root, "src/pages"), { recursive: true });
  fs.mkdirSync(path.join(root, "lib"));
  fs.mkdirSync(path.join(root, "data"));
  fs.writeFileSync(
    path.join(root, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        jsx: "react-jsx",
        jsxImportSource: "pletivo",
        paths: {
          "pletivo/jsx-runtime": [path.join(runtime, "jsx-runtime.ts")],
          "pletivo/jsx-dev-runtime": [path.join(runtime, "jsx-runtime.ts")],
        },
      },
    }),
  );
  fs.writeFileSync(path.join(root, "lib/label.ts"), `export const label = "lib v1";\n`);
  fs.writeFileSync(path.join(root, "site.ts"), `export const site = "site v1";\n`);
  fs.writeFileSync(path.join(root, "data/a.json"), `{"name":"A"}`);
  // data/ also holds a collection root, whose own watcher only reloads collections.
  fs.mkdirSync(path.join(root, "data/posts"));
  fs.writeFileSync(path.join(root, "data/posts/p.md"), "# P\n");
  fs.writeFileSync(
    path.join(root, "src/content.config.ts"),
    `import { defineCollection, glob } from ${JSON.stringify(collection)};\n` +
      `export const collections = { posts: defineCollection({ loader: glob({ pattern: "*.md", base: "data/posts" }) }) };\n`,
  );
  fs.writeFileSync(
    path.join(root, "src/pages/index.tsx"),
    `import { label } from "../../lib/label.ts";\n` +
      `import { site } from "../../site.ts";\n` +
      `const data = Object.values(import.meta.glob("/data/*.json", { eager: true, import: "name" }));\n` +
      `// later/ does not exist when dev starts.\n` +
      `const later = Object.values(import.meta.glob("/later/*.json", { eager: true, import: "name" }));\n` +
      `export default function Page() { return <html><body><p>{label}|{site}|{data.join(",")}|{later.join(",")}</p></body></html>; }\n`,
  );
  server = await startDevServer({ cwd: root, args: ["--no-restart"] });
});

afterAll(async () => {
  await server?.stop();
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** Write `file`, then read the page until it shows `expected`; the last page read when it never does. */
async function pageAfter(file: string, content: string, expected: string): Promise<string> {
  fs.writeFileSync(path.join(root, file), content);
  const deadline = Date.now() + 10_000;
  let html = await (await fetch(server.url)).text();
  while (!html.includes(expected) && Date.now() < deadline) {
    await Bun.sleep(100);
    html = await (await fetch(server.url)).text();
  }
  return html;
}

describe("pletivo dev, project files outside srcDir", () => {
  test("the first render reads them", async () => {
    expect(await (await fetch(server.url)).text()).toContain("<p>lib v1|site v1|A|</p>");
  });

  test("an edit to a module imported from another project directory re-renders the page", async () => {
    expect(await pageAfter("lib/label.ts", `export const label = "lib v2";\n`, "lib v2")).toContain("<p>lib v2|site v1|A|</p>");
  });

  test("an edit to a module in the project root re-renders the page", async () => {
    expect(await pageAfter("site.ts", `export const site = "site v2";\n`, "site v2")).toContain("<p>lib v2|site v2|A|</p>");
  });

  test("a file added under a glob base outside srcDir joins the glob, a collection root beside it", async () => {
    expect(await pageAfter("data/b.json", `{"name":"B"}`, "A,B")).toContain("<p>lib v2|site v2|A,B|</p>");
  });

  test("an edit to a collection file in a watched directory is one update, not one per watcher", async () => {
    const controller = new AbortController();
    const response = await fetch(new URL("/__hmr_sse", server.url), { signal: controller.signal });
    const reader = response.body!.getReader();
    const messages: string[] = [];
    const reading = (async () => {
      const decoder = new TextDecoder();
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) return;
          messages.push(...[...decoder.decode(value).matchAll(/^data: (.*)$/gm)].map((match) => match[1]!));
        }
      } catch {
        // aborted
      }
    })();
    // One rename, so each watcher sees one event; a `_tmp_` name is skipped by both.
    fs.writeFileSync(path.join(root, "data/posts/p_tmp_.md"), "# P2\n");
    fs.renameSync(path.join(root, "data/posts/p_tmp_.md"), path.join(root, "data/posts/p.md"));
    await Bun.sleep(1_500);
    controller.abort();
    await reading;
    expect(messages).toEqual(['{"type":"html"}']);
  });

  test("a glob base created after dev started is watched once it appears", async () => {
    fs.mkdirSync(path.join(root, "later"));
    expect(await pageAfter("later/x.json", `{"name":"X"}`, "|X</p>")).toContain("<p>lib v2|site v2|A,B|X</p>");
    expect(await pageAfter("later/y.json", `{"name":"Y"}`, "X,Y")).toContain("<p>lib v2|site v2|A,B|X,Y</p>");
  });
});
