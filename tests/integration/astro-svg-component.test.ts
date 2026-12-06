import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import path from "path";
import fs from "fs/promises";
import { build } from "../../packages/pletivo/src/build";
import { __resetForTests } from "../../packages/pletivo/src/astro-host/runner";
import type { PletivoConfig } from "../../packages/pletivo/src/config";

// An imported `.svg` used as a component renders inline, as Astro's
// `createSvgComponent` (astro/src/assets/runtime.ts) does.
const fixtureRoot = path.join(import.meta.dir, "../fixture-astro-svg-component");
const distDir = path.join(fixtureRoot, "dist");

const config: PletivoConfig = {
  host: "localhost",
  outDir: "dist",
  port: 3000,
  base: "/",
  srcDir: "src",
  publicDir: "public",
};

// ultrahtml's serialization, the parser Astro uses: ` />` on an empty element.
const SVG_BODY = '<path d="M0 0h24v16H0z" fill="currentColor" /><use xlink:href="#a" />';

describe("an imported SVG used as a component", () => {
  let html = "";
  let jsxHtml = "";
  let srcFile = "";

  beforeAll(async () => {
    __resetForTests();
    await build(fixtureRoot, config);
    html = await Bun.file(path.join(distDir, "index.html")).text();
    jsxHtml = await Bun.file(path.join(distDir, "jsx/index.html")).text();
    srcFile = (await fs.readdir(path.join(distDir, "_astro"))).find((f) => /^logo\.[0-9a-f]{8}\.svg$/.test(f)) ?? "";
  });

  afterAll(async () => {
    __resetForTests();
    await fs.rm(distDir, { recursive: true, force: true });
  });

  test("renders the file inline, without the attributes an inline SVG does not need", () => {
    expect(html).toContain(
      `<a id="plain" href="/"><svg width="24" height="16" viewBox="0 0 24 16" fill="none">${SVG_BODY}</svg></a>`,
    );
  });

  test("passed props override and extend the file's attributes", () => {
    expect(html).toContain(
      `<a id="props" href="/"><svg width="48" height="16" viewBox="0 0 24 16" fill="none" class="logo" aria-hidden="true" style="color:red">${SVG_BODY}</svg></a>`,
    );
  });

  test("size and title are plain attributes, as in Astro 5", () => {
    expect(html).toContain(
      `<a id="not-special" href="/"><svg width="24" height="16" viewBox="0 0 24 16" fill="none" size="32" title="Home">${SVG_BODY}</svg></a>`,
    );
  });

  test("keeps src, width and height as image metadata", () => {
    expect(srcFile).not.toBe("");
    expect(html).toContain(`<img id="metadata" src="/_astro/${srcFile}" width="24" height="16" alt="">`);
  });

  test("serializes to its metadata", () => {
    const json = html.match(/<pre id="json">(.*?)<\/pre>/)?.[1] ?? "";
    expect(JSON.parse(json.replaceAll("&quot;", '"'))).toEqual({
      src: `/_astro/${srcFile}`,
      width: 24,
      height: 16,
      format: "svg",
    });
  });

  test("renders from JSX too", () => {
    expect(jsxHtml).toContain(
      `<div id="jsx"><svg width="24" height="16" viewBox="0 0 24 16" fill="none" class="from-jsx">${SVG_BODY}</svg></div>`,
    );
  });
});
