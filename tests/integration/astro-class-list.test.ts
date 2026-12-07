import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import path from "path";
import fs from "fs/promises";
import { build } from "../../packages/pletivo/src/build";
import { __resetForTests } from "../../packages/pletivo/src/astro-host/runner";
import type { PletivoConfig } from "../../packages/pletivo/src/config";

// `expected/index.html` is the fixture as `astro build` (astro 5.16.11) writes it.
// Astro folds a component's `class:list` into `class` and moves it after the other
// props, so the attribute order differs from the source. Regenerate it with
// `astro build` in the fixture and copy `dist/index.html` over.
const fixtureRoot = path.join(import.meta.dir, "../fixture-astro-class-list");
const distDir = path.join(fixtureRoot, "dist");

const config: PletivoConfig = {
  host: "localhost",
  outDir: "dist",
  port: 3000,
  base: "/",
  srcDir: "src",
  publicDir: "public",
};

describe("class:list on a component", () => {
  let html = "";
  let expected = "";

  beforeAll(async () => {
    __resetForTests();
    await build(fixtureRoot, config);
    html = await Bun.file(path.join(distDir, "index.html")).text();
    expected = await Bun.file(path.join(fixtureRoot, "expected/index.html")).text();
  });

  afterAll(async () => {
    __resetForTests();
    await fs.rm(distDir, { recursive: true, force: true });
  });

  test("renders the page byte for byte as astro build does", () => {
    expect(html).toBe(expected);
  });

  test("puts class after the other props, merged with a passed class", () => {
    expect(html).toContain(`<div id="list-first" data-x="1" aria-hidden="true" class="a b">`);
    expect(html).toContain(`<div id="list-and-class" data-x="1" title="t" class="base a b">`);
    expect(html).toContain(`<div id="list-empty" data-x="1">`);
    expect(html).toContain(`<p id="string-tag" data-x="1" class="a b">`);
    expect(html).toContain(`<svg width="8" height="8" viewBox="0 0 8 8" aria-hidden="true" class="icon on">`);
  });

  test("keeps class:list in place on a plain element", () => {
    expect(html).toContain(`<span id="element" class="a b" data-x="1">`);
  });
});
