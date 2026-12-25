// Node subpath imports (`#…`, the `imports` map of package.json) on the Bun host: Bun resolves them,
// and what pletivo works out itself (which page a stylesheet belongs to, an `@import`'s place, the
// incremental cache) follows them too. Build and dev run in their own processes, as users run them.
import { afterAll, beforeAll, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { startDevServer } from "../support/dev-server";

const cli = path.resolve(import.meta.dir, "../../packages/pletivo/src/cli.ts");

const manifest = (label: string): string =>
  JSON.stringify({
    type: "module",
    imports: {
      "#label": `./src/lib/${label}.ts`,
      "#lib/*": "./src/lib/*.ts",
      "#styles/*": "./src/styles/*",
      "#outside/*": "./styles/*",
      "#components/*": "./src/components/*.astro",
    },
  });

const FILES: Record<string, string> = {
  "package.json": manifest("one"),
  "astro.config.mjs": "export default {};\n",
  "src/lib/one.ts": 'export const label = "label one";\n',
  "src/lib/two.ts": 'export const label = "label two";\n',
  "src/lib/widget.ts": 'import "#outside/widget.css";\nexport const widget = "widget";\n',
  "src/lib/text.txt": "raw text\n",
  "src/styles/site.css": '@import "#styles/base.css";\n.site { color: teal; }\n',
  "src/styles/base.css": ".base { color: navy; }\n",
  "styles/widget.css": ".widget { color: olive; }\n",
  "src/components/Card.astro": "<article><slot /></article>\n",
  "src/pages/index.astro": `---
import { label } from "#label";
import { widget } from "#lib/widget";
import Card from "#components/Card";
import "#styles/site.css";
---
<html><head><title>index</title></head><body><Card>{label}, {widget}</Card></body></html>
`,
  "src/pages/plain.astro": "<html><head><title>plain</title></head><body><p>plain</p></body></html>\n",
};

let root = "";

beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "pletivo-subpath-imports-"));
  for (const [file, source] of Object.entries(FILES)) {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), source);
  }
});

afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

async function build(...args: string[]): Promise<void> {
  const child = Bun.spawn(["bun", cli, "build", ...args], { cwd: root, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) throw new Error(`build failed:\n${stdout}${stderr}`);
}

const page = (name: string): Promise<string> => Bun.file(path.join(root, "dist", name)).text();

test("build follows #… imports in modules, components and stylesheets", async () => {
  await build();
  const html = await page("index.html");
  expect(html).toContain("<article>label one, widget</article>");
  // The @import is replaced by its file, placed before its importer.
  expect(html).toMatch(/\.base\{color:navy\}\s*\.site\{color:teal\}/);
  expect(html).not.toContain("@import");
  // A stylesheet a #… module imports belongs to the pages that reach the module.
  expect(html).toContain(".widget{color:olive}");
  expect(await page("plain/index.html")).not.toContain(".widget");
}, 60_000);

test("an incremental build renders again when the imports map changes", async () => {
  await build("--incremental");
  await fs.writeFile(path.join(root, "package.json"), manifest("two"));
  await build("--incremental");
  expect(await page("index.html")).toContain("label two");
}, 60_000);

/** The page at `url` of a dev server once it contains `text`, or as it is after ten seconds. */
async function pageWith(url: string, text: string): Promise<string> {
  const deadline = Date.now() + 10_000;
  let html = "";
  while (!html.includes(text) && Date.now() < deadline) {
    await Bun.sleep(100);
    html = await (await fetch(url)).text();
  }
  return html;
}

test("dev keeps one instance of a workspace package a #… import and a plain one name, after an edit", async () => {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "pletivo-subpath-workspace-"));
  const site = path.join(workspace, "site");
  const files = {
    "ui/package.json": JSON.stringify({ name: "@demo/ui", type: "module", exports: "./index.ts" }),
    "ui/index.ts": "export const token = {};\n",
    "site/package.json": JSON.stringify({ type: "module", imports: { "#ui": "@demo/ui", "#note": "./src/note.ts" } }),
    "site/astro.config.mjs": "export default {};\n",
    "site/src/note.ts": 'export const note = "first note";\n',
    "site/src/pages/index.astro": `---
import { token as mapped } from "#ui";
import { token as plain } from "@demo/ui";
import { note } from "#note";
---
<html><head><title>x</title></head><body><p>{note}, {String(mapped === plain)}</p></body></html>
`,
  };
  try {
    for (const [file, source] of Object.entries(files)) {
      await fs.mkdir(path.dirname(path.join(workspace, file)), { recursive: true });
      await fs.writeFile(path.join(workspace, file), source);
    }
    await fs.mkdir(path.join(site, "node_modules/@demo"), { recursive: true });
    await fs.symlink(path.join(workspace, "ui"), path.join(site, "node_modules/@demo/ui"));
    const server = await startDevServer({ cwd: site, args: ["--no-restart"] });
    try {
      expect(await pageWith(`${server.url}/`, "first note")).toContain("first note, true");
      await fs.writeFile(path.join(site, "src/note.ts"), 'export const note = "second note";\n');
      expect(await pageWith(`${server.url}/`, "second note")).toContain("second note, true");
    } finally {
      await server.stop();
    }
  } finally {
    await fs.rm(workspace, { recursive: true, force: true });
  }
}, 60_000);

test("dev follows #… imports, and an edit of the file one names", async () => {
  await fs.writeFile(path.join(root, "package.json"), manifest("one"));
  const server = await startDevServer({ cwd: root, args: ["--no-restart"] });
  try {
    expect(await (await fetch(`${server.url}/`)).text()).toContain("<article>label one, widget</article>");
    const css = await (await fetch(`${server.url}/__styles.css`)).text();
    for (const selector of [".base", ".site", ".widget"]) expect(css).toContain(selector);
    expect(css).not.toContain("@import");

    await fs.writeFile(path.join(root, "src/lib/one.ts"), 'export const label = "label edited";\n');
    expect(await pageWith(`${server.url}/`, "label edited")).toContain("label edited, widget");
  } finally {
    await server.stop();
  }
}, 60_000);
