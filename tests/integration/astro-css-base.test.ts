// An Astro project's `base`, set only in astro.config, prefixes the build's `/assets/` URLs:
// the stylesheet link and a `url()` target. The files stay in dist/assets/. So does pagination. Built in its own
// process: the Astro loader plugins register once per process.
import { afterAll, beforeAll, expect, test } from "bun:test";
import fs from "fs/promises";
import path from "path";
import { startDevServer } from "../support/dev-server";

const cli = path.resolve(import.meta.dir, "../../packages/pletivo/src/cli.ts");
const root = path.join(import.meta.dir, "../fixture-astro-css-base");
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

test("the stylesheet link and a url() target carry Astro's base", async () => {
  if (exitCode !== 0) throw new Error(`build failed:\n${output}`);
  const html = await Bun.file(path.join(root, "dist", "index.html")).text();
  const href = html.match(/<link rel="stylesheet" href="([^"]+)">/)?.[1];
  expect(href).toMatch(/^\/docs\/assets\/[^/]+\.css$/);

  const hasher = new Bun.CryptoHasher("md5");
  hasher.update(await Bun.file(path.join(root, "src/styles/img/big.svg")).bytes());
  const big = `big.${hasher.digest("hex").slice(0, 8)}.svg`;
  const css = await Bun.file(path.join(root, "dist", href!.slice("/docs/".length))).text();
  expect(css).toContain(`.big{background:url(/docs/assets/${big})}`);
  expect(await fs.readdir(path.join(root, "dist", "assets"))).toContain(big);
});

test("pagination URLs carry Astro's base, as Astro's paginate adds it", async () => {
  if (exitCode !== 0) throw new Error(`build failed:\n${output}`);
  const html = await Bun.file(path.join(root, "dist", "list", "1", "index.html")).text();
  expect(html).toContain('href="/docs/list/2"');
});

test("dev pagination URLs carry Astro's base too", async () => {
  const server = await startDevServer({ cwd: root, args: ["--no-restart"] });
  try {
    const response = await fetch(`${server.url}/docs/list/1`);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('href="/docs/list/2"');
  } finally {
    await server.stop();
  }
}, 30_000);
