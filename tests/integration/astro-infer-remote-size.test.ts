import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import path from "path";
import fs from "fs/promises";
import { build } from "../../packages/pletivo/src/build";
import { __resetForTests } from "../../packages/pletivo/src/astro-host/runner";
import type { PletivoConfig } from "../../packages/pletivo/src/config";

// A page that imports `inferRemoteSize` from `astro:assets`, as Astro's docs show it.
const fixtureRoot = path.join(import.meta.dir, "../fixture-astro-infer-remote-size");
const distDir = path.join(fixtureRoot, "dist");

const config: PletivoConfig = {
  host: "localhost",
  outDir: "dist",
  port: 3000,
  base: "/",
  srcDir: "src",
  publicDir: "public",
};

const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80"></svg>';

describe("inferRemoteSize from astro:assets", () => {
  let server: ReturnType<typeof Bun.serve>;
  let imageUrl = "";
  let html = "";

  beforeAll(async () => {
    server = Bun.serve({ port: 0, fetch: () => new Response(SVG) });
    imageUrl = new URL("/remote.svg", server.url).href;
    process.env.PLETIVO_TEST_REMOTE_IMAGE = imageUrl;
    __resetForTests();
    await build(fixtureRoot, config);
    html = await Bun.file(path.join(distDir, "index.html")).text();
  });

  afterAll(async () => {
    server.stop(true);
    delete process.env.PLETIVO_TEST_REMOTE_IMAGE;
    __resetForTests();
    await fs.rm(distDir, { recursive: true, force: true });
  });

  test("the page builds with the remote image's size", () => {
    expect(html).toContain(`<img src="${imageUrl}" width="120" height="80" data-format="svg" alt="">`);
  });
});
