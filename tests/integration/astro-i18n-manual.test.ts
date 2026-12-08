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

test("dev serves the manual routing the middleware does", async () => {
  const project = await fs.mkdtemp(path.join(import.meta.dir, "tmp-astro-i18n-manual-dev-"));
  await fs.cp(root, project, { recursive: true, filter: (source) => !source.includes(`${path.sep}dist`) });
  const server = await startDevServer({ cwd: project, args: ["--no-restart"] });
  try {
    const get = (pathname: string) => fetch(new URL(pathname, server.url), { redirect: "manual" });
    const redirect = await get("/");
    expect({ status: redirect.status, location: redirect.headers.get("location") }).toEqual({ status: 302, location: "/en/" });
    expect(await (await get("/en/")).text()).toContain("<p>en /en/start/ true false");
    const other = await get("/other/");
    expect(other.status).toBe(404);
    expect(await other.text()).toContain("<p>other, outside the locales</p>");
    // Astro's internal headers do not reach the browser.
    const page = await get("/en/start/");
    expect([page.headers.get("x-astro-route-type"), page.headers.get("x-astro-reroute")]).toEqual([null, null]);
  } finally {
    await server.stop();
    await fs.rm(project, { recursive: true, force: true });
  }
}, 30_000);
