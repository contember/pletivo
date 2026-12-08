// An `@import` in an `.astro` `<style>` is inlined before the compiler scopes the block, as Astro's
// Vite `preprocessCSS` does: the imported rules are scoped too. Built in its own process: the Astro
// loader plugins register once per process.
import { afterAll, beforeAll, expect, test } from "bun:test";
import fs from "fs/promises";
import path from "path";

const cli = path.resolve(import.meta.dir, "../../packages/pletivo/src/cli.ts");
const root = path.join(import.meta.dir, "../fixture-astro-style-import");
let output = "";
let exitCode = -1;

beforeAll(async () => {
  const child = Bun.spawn(["bun", cli, "build"], { cwd: root, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  output = stdout + stderr;
  exitCode = await child.exited;
}, 60_000);

afterAll(async () => {
  await fs.rm(path.join(root, "dist"), { recursive: true, force: true });
});

test("a <style> @import is inlined and scoped, conditions kept, url()s rebased", async () => {
  if (exitCode !== 0) throw new Error(`build failed:\n${output}`);
  const html = await Bun.file(path.join(root, "dist", "index.html")).text();
  const dot = Buffer.from(await Bun.file(path.join(root, "styles/nested/dot.svg")).bytes()).toString("base64");

  // index.astro: base.css, and nested/type.css through it, scoped to the page.
  expect(html).toContain(".title[data-astro-cid-j7pv25f6]{font-weight:700}p[data-astro-cid-j7pv25f6]{margin:0}");
  // base.css's `url(./nested/dot.svg)`, resolved from base.css, not from the page.
  expect(html).toContain(`.lead[data-astro-cid-j7pv25f6]{background:url("data:image/svg+xml;base64,${dot}")}`);
  expect(html).toContain("@media print{.lead[data-astro-cid-j7pv25f6]{display:none}}");
  expect(html).toContain("@layer theme{.title[data-astro-cid-j7pv25f6]{color:blue}}");
  // A URL import, and one naming no file, stay as written.
  expect(html).toContain(`@import"https://example.com/remote.css";@import"../../styles/missing.css";`);
  // Card.astro: the same base.css under the card's own scope, and an is:global block unscoped.
  expect(html).toContain(".title[data-astro-cid-dohjnao5]{font-weight:700}");
  expect(html).toContain(".card[data-astro-cid-dohjnao5]{padding:1rem}");
  expect(html).toMatch(/body\s*\{\s*margin:\s*0;?\s*\}/);
  expect(html).not.toContain("@charset");
  expect(html).not.toContain("base.css");
});

test("a <style lang> naming no preprocessor inlines its @import too: postcss, pcss, another, an empty one", async () => {
  if (exitCode !== 0) throw new Error(`build failed:\n${output}`);
  const html = await Bun.file(path.join(root, "dist", "index.html")).text();
  expect(html).toContain(".postcss[data-astro-cid-hgfnyelu]{color:green}");
  expect(html).toContain(".pcss[data-astro-cid-hgfnyelu]{color:olive}");
  expect(html).toContain(".other-lang[data-astro-cid-hgfnyelu]{color:navy}");
  // Unscoped: the compiler reads `lang=""` as a `global` attribute, under Astro as well.
  expect(html).toMatch(/\.empty-lang\s*\{\s*color:\s*teal;?\s*\}/);
  expect(html).not.toContain("styles/langs/");
});
