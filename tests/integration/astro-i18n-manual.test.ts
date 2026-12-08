// `i18n.routing: "manual"`: a middleware that routes with astro:i18n's manual-routing helpers
// builds, and writes what Astro 5.16.11's own build of the fixture writes.
import { afterAll, expect, test } from "bun:test";
import fs from "fs/promises";
import path from "path";
import { startDevServer } from "../support/dev-server";

const cli = path.resolve(import.meta.dir, "../../packages/pletivo/src/cli.ts");
const root = path.join(import.meta.dir, "../fixture-astro-i18n-manual");

const EN_INDEX = "<!DOCTYPE html><p>en /en/start/ true false en,pt,it,es en,pt,it,spanish es-ar</p>";

const ASTRO_BUILD: Record<string, string> = {
  // `redirectToDefaultLocale`, as Astro's static redirect page.
  "index.html":
    '<!doctype html><title>Redirecting to: /en/</title><meta http-equiv="refresh" content="2;url=/en/">' +
    '<meta name="robots" content="noindex"><link rel="canonical" href="/en/"><body>\t' +
    '<a href="/en/">Redirecting from <code>/</code> to <code>/en/</code></a></body>',
  // `middleware()` set the strategy the URL helpers follow: the default locale is prefixed.
  "en/index.html": EN_INDEX,
  "en/start/index.html": "<!DOCTYPE html><p>start en</p>",
  "pt/start/index.html": "<!DOCTYPE html><p>início pt</p>",
  // `next("/other/")`: Astro's i18n middleware sees the target, a page without a locale: 404, body kept.
  "pt/to-other/index.html": "<!DOCTYPE html><p>other, outside the locales</p>",
  "spanish/index.html": "<!DOCTYPE html><p>hola es</p>",
  "help/index.html": "<!DOCTYPE html><p>help en</p>",
  // `notFound(context, response)` keeps the page's body; `notFound(context)` has none, so no gone/.
  "other/index.html": "<!DOCTYPE html><p>other, outside the locales</p>",
  // Fallbacks of the pages under en/ only: a page without a locale segment is no source.
  "it/index.html": EN_INDEX,
  "it/start/index.html": "<!DOCTYPE html><p>start it</p>",
};

async function build(cwd: string): Promise<{ code: number; output: string }> {
  const child = Bun.spawn(["bun", cli, "build"], { cwd, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { code: await child.exited, output: stdout + stderr };
}

afterAll(async () => {
  await fs.rm(path.join(root, "dist"), { recursive: true, force: true });
});

test("a middleware using the manual-routing helpers builds what Astro builds", async () => {
  const { code, output } = await build(root);
  expect({ code, output }).toMatchObject({ code: 0 });
  const written: Record<string, string> = {};
  for (const file of new Bun.Glob("**/*").scanSync(path.join(root, "dist"))) {
    written[file] = await Bun.file(path.join(root, "dist", file)).text();
  }
  expect(written).toEqual(ASTRO_BUILD);
}, 60_000);

async function copyFixture(prefix: string): Promise<string> {
  const project = await fs.mkdtemp(path.join(import.meta.dir, prefix));
  await fs.cp(root, project, { recursive: true, filter: (source) => !source.includes(`${path.sep}dist`) });
  return project;
}

test("dev serves the manual routing the middleware does", async () => {
  const project = await copyFixture("tmp-astro-i18n-manual-dev-");
  const server = await startDevServer({ cwd: project, args: ["--no-restart"] });
  try {
    const get = (pathname: string) => fetch(new URL(pathname, server.url), { redirect: "manual" });
    const redirect = await get("/");
    expect({ status: redirect.status, location: redirect.headers.get("location") }).toEqual({ status: 302, location: "/en/" });
    expect(await (await get("/en/")).text()).toContain("<p>en /en/start/ true false");
    const other = await get("/other/");
    expect(other.status).toBe(404);
    expect(await other.text()).toContain("<p>other, outside the locales</p>");
    // The target of `next(path)` is a page to the i18n middleware, as in Astro.
    const rewritten = await get("/pt/to-other/");
    expect(rewritten.status).toBe(404);
    expect(await rewritten.text()).toContain("<p>other, outside the locales</p>");
    // Astro's internal headers do not reach the browser.
    for (const response of [other, rewritten, await get("/en/start/")]) {
      expect([response.headers.get("x-astro-route-type"), response.headers.get("x-astro-reroute")]).toEqual([null, null]);
    }
    // A page without a locale segment has no fallback, as in the build.
    expect((await get("/it/help/")).status).toBe(404);
    expect(await (await get("/it/start/")).text()).toContain("<p>start it</p>");
  } finally {
    await server.stop();
    await fs.rm(project, { recursive: true, force: true });
  }
}, 30_000);

test("under a base, dev's middleware sees the path with it, as Astro's does", async () => {
  const project = await copyFixture("tmp-astro-i18n-manual-base-");
  const configFile = path.join(project, "astro.config.mjs");
  await fs.writeFile(configFile, (await fs.readFile(configFile, "utf8")).replace("i18n: {", 'base: "/docs",\n  i18n: {'));
  await fs.writeFile(
    path.join(project, "src/middleware.mjs"),
    'import { middleware } from "astro:i18n";\nexport const onRequest = middleware({ prefixDefaultLocale: true, redirectToDefaultLocale: true });\n',
  );
  const server = await startDevServer({ cwd: project, args: ["--no-restart"] });
  try {
    const response = await fetch(new URL("/docs/", server.url), { redirect: "manual" });
    expect({ status: response.status, location: response.headers.get("location") }).toEqual({ status: 302, location: "/docs/en/" });
  } finally {
    await server.stop();
    await fs.rm(project, { recursive: true, force: true });
  }
}, 30_000);
