// The project's middleware runs for every route Astro runs it for: endpoints, config redirects,
// rewrites to a path no route matches, the dev 404 page and the i18n fallback routes. The
// expected builds are Astro 5.16.11's own builds of the fixtures, byte for byte; the dev
// expectations are its dev server's answers.
import { afterAll, expect, test } from "bun:test";
import fs from "fs/promises";
import path from "path";
import { startDevServer } from "../support/dev-server";

const cli = path.resolve(import.meta.dir, "../../packages/pletivo/src/cli.ts");
const routesFixture = path.join(import.meta.dir, "../fixture-astro-middleware-routes");
const fallbackFixture = path.join(import.meta.dir, "../fixture-astro-i18n-fallback-middleware");

const doctype = "<!DOCTYPE html>";
/** Astro's redirect page; it waits 2 s before following a 302, none for a 301. */
const redirectPage = (from: string, to: string, status = 301) =>
  `<!doctype html><title>Redirecting to: ${to}</title><meta http-equiv="refresh" content="${status === 302 ? 2 : 0};url=${to}">` +
  `<meta name="robots" content="noindex"><link rel="canonical" href="${to}"><body>\t` +
  `<a href="${to}">Redirecting from <code>${from}</code> to <code>${to}</code></a></body>`;
const target = (path: string, origin: string, seen: string) =>
  `${doctype}<p>target ${path} origin=${origin} seen=${seen} later=/target from ${origin} helpers=/target/ {&quot;made&quot;:true}</p>`;
const custom404 = (path: string, origin: string, seen: string) =>
  `<p>custom 404 ${path} origin=${origin} seen=${seen} later=/404 from ${origin}</p>`;

const ASTRO_BUILD: Record<string, string> = {
  "404.html": doctype + custom404("/404/", "/404/", "/404/ as /404"),
  // An endpoint's response goes through the middleware, an injected one's too.
  "api/data.json": '{"body":"endpoint via middleware","seen":"/api/data.json as /api/data.json"}',
  "feed.json": '{"body":"feed via middleware as /feed.json"}',
  // An endpoint is written as Astro writes any route: a redirect as its page, a page it rewrites to
  // as that page, and nothing for a response without a body (`api/none.json`).
  "api/moved.json": redirectPage("/api/moved.json", "/target/", 302),
  "api/page.json": target("/target/", "/api/page.json/", "/api/page.json as /api/page.json"),
  // A rewrite to a path no route matches renders the 404 route at the rewriting page's URL.
  "astro-missing/index.html": doctype + custom404("/missing/", "/astro-missing/", "/missing/ as /404"),
  "context-missing/index.html": doctype + custom404("/missing/", "/context-missing/", "/missing/ as /404"),
  "next-missing/index.html": doctype + custom404("/missing/", "/next-missing/", "/next-missing/ as /next-missing"),
  // The middleware sees the 404 route's status.
  "status-missing/index.html": doctype + custom404("/missing/", "/status-missing/", "/missing/ as /404").replace("</p>", " status=404</p>"),
  // `Astro.originPathname` is decoded, `Astro.url` is not.
  "café/index.html": `${doctype}<p>/caf%C3%A9/ origin=/café/</p>`,
  "astro-target/index.html": target("/target/", "/astro-target/", "/target/ as /target"),
  "next-target/index.html": target("/target/", "/next-target/", "/next-target/ as /next-target"),
  "target/index.html": target("/target/", "/target/", "/target/ as /target"),
  "index.html": `${doctype}<p>index origin=/ seen=/ as /</p>`,
  // A config redirect to a path runs the middleware; one to another site does not.
  "old/index.html": redirectPage("/old/", "/target?via=middleware"),
  "away/index.html": redirectPage("/away/", "https://example.com/"),
  // An empty page is an empty file; a middleware's empty 404 (`gone`) is no file.
  "empty/index.html": "",
};

/** Astro's default 404 page for `/missing/`, as its build writes it. */
const ASTRO_DEFAULT_404_MISSING_SHA256 = "e3d3be3e6747db2bb04b504dd711843d28910739dadef56f875d7f63d31e15f9";

const projects: string[] = [];

afterAll(async () => {
  for (const project of projects) await fs.rm(project, { recursive: true, force: true });
});

async function copyFixture(fixture: string, prefix: string): Promise<string> {
  const project = await fs.mkdtemp(path.join(import.meta.dir, prefix));
  projects.push(project);
  await fs.cp(fixture, project, { recursive: true, filter: (source) => !source.includes(`${path.sep}dist`) });
  return project;
}

async function build(cwd: string, env: Record<string, string> = {}): Promise<Record<string, string>> {
  const child = Bun.spawn(["bun", cli, "build"], { cwd, env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  expect({ code: await child.exited, output: stdout + stderr }).toMatchObject({ code: 0 });
  const written: Record<string, string> = {};
  for (const file of new Bun.Glob("**/*").scanSync(path.join(cwd, "dist"))) {
    written[file] = await Bun.file(path.join(cwd, "dist", file)).text();
  }
  return written;
}

function sha256(text: string): string {
  return new Bun.CryptoHasher("sha256").update(text).digest("hex");
}

async function fetchAll(origin: string, paths: string[]): Promise<Record<string, { status: number; location: string | null; body: string }>> {
  const answers: Record<string, { status: number; location: string | null; body: string }> = {};
  for (const pathname of paths) {
    const response = await fetch(new URL(pathname, origin), { redirect: "manual" });
    answers[pathname] = { status: response.status, location: response.headers.get("location"), body: await response.text() };
  }
  return answers;
}

test("the build runs the middleware for every route, as Astro's does", async () => {
  const project = await copyFixture(routesFixture, "tmp-astro-mw-routes-");
  expect(await build(project)).toEqual(ASTRO_BUILD);
}, 60_000);

test("without a 404 page, a rewrite to an unmatched path renders Astro's default 404 page", async () => {
  const project = await copyFixture(routesFixture, "tmp-astro-mw-routes-no404-");
  await fs.rm(path.join(project, "src/pages/404.astro"));
  const written = await build(project);
  const missing = ["astro-missing/index.html", "context-missing/index.html", "next-missing/index.html", "status-missing/index.html"];
  expect(missing.map((file) => sha256(written[file] ?? ""))).toEqual(missing.map(() => ASTRO_DEFAULT_404_MISSING_SHA256));
  const rest = Object.fromEntries(Object.entries(written).filter(([file]) => !missing.includes(file)));
  const expected = Object.fromEntries(
    Object.entries(ASTRO_BUILD).filter(([file]) => file !== "404.html" && !missing.includes(file)),
  );
  expect(rest).toEqual(expected);
}, 60_000);

test("astro:middleware exports createContext and trySerializeLocals", async () => {
  const project = await copyFixture(routesFixture, "tmp-astro-mw-routes-virtual-");
  const middleware = path.join(project, "src/middleware.mjs");
  await fs.writeFile(middleware, (await fs.readFile(middleware, "utf8")).replace('from "astro/middleware"', 'from "astro:middleware"'));
  expect((await build(project))["target/index.html"]).toBe(ASTRO_BUILD["target/index.html"]);
}, 60_000);

test("dev runs the middleware for endpoints, redirects, rewrites and the 404 page, as Astro's does", async () => {
  const project = await copyFixture(routesFixture, "tmp-astro-mw-routes-dev-");
  // An endpoint that throws, and one that fails to load: Astro's dev server answers 500.
  await fs.writeFile(path.join(project, "src/pages/api/broken.json.ts"), 'export function GET() {\n  throw new Error("broken");\n}\n');
  await fs.writeFile(path.join(project, "src/pages/api/unloadable.json.ts"), 'throw new Error("unloadable");\nexport function GET() {}\n');
  // A script route without its own extension is an endpoint by its exports, also when it fails to load.
  await fs.writeFile(path.join(project, "src/pages/api/unloadable.ts"), 'throw new Error("unloadable");\nexport function GET() {}\n');
  // A relative target resolves against the origin, not the rewriting page's URL, as Astro's does.
  await fs.mkdir(path.join(project, "src/pages/nested"));
  await fs.writeFile(path.join(project, "src/pages/nested/relative.astro"), '---\nreturn Astro.rewrite("target/");\n---\n');
  // An encoded target routes on its decoded path, as Astro's does.
  await fs.writeFile(path.join(project, "src/pages/nested/encoded.astro"), '---\nreturn Astro.rewrite("/caf%C3%A9/");\n---\n');
  const server = await startDevServer({ cwd: project, args: ["--no-restart"] });
  try {
    const answers = await fetchAll(server.url, [
      "/api/data.json",
      "/feed.json",
      "/api/moved.json",
      "/api/page.json",
      "/api/broken.json",
      "/api/unloadable.json",
      "/api/unloadable",
      "/status-missing/",
      "/old",
      "/away",
      "/nope/",
      "/gone/",
      "/next-missing/",
      "/context-missing/",
      "/astro-missing/",
      "/next-target/",
      "/empty/",
      "/caf%C3%A9/",
      "/nested/relative/",
      "/nested/encoded/",
    ]);
    expect(answers["/api/data.json"]).toEqual({ status: 200, location: null, body: ASTRO_BUILD["api/data.json"]! });
    expect(answers["/feed.json"]).toEqual({ status: 200, location: null, body: ASTRO_BUILD["feed.json"]! });
    expect(answers["/api/moved.json"]).toMatchObject({ status: 302, location: "/target/" });
    expect([answers["/api/broken.json"]?.status, answers["/api/unloadable.json"]?.status, answers["/api/unloadable"]?.status]).toEqual([500, 500, 500]);
    expect(answers["/old"]).toMatchObject({ status: 301, location: "/target?via=middleware" });
    expect(answers["/away"]).toMatchObject({ status: 301, location: "https://example.com/" });
    const page = (status: number, html: string) => ({ status, body: expect.stringContaining(html) });
    expect(answers).toMatchObject({
      // The 404 page renders through the middleware at the requested URL; so does a middleware's empty 404.
      "/nope/": page(404, custom404("/nope/", "/nope/", "/nope/ as /404")),
      "/gone/": page(404, custom404("/gone/", "/gone/", "/gone/ as /404")),
      "/next-missing/": page(404, custom404("/missing/", "/next-missing/", "/next-missing/ as /next-missing")),
      "/context-missing/": page(404, custom404("/missing/", "/context-missing/", "/missing/ as /404")),
      "/astro-missing/": page(404, custom404("/missing/", "/astro-missing/", "/missing/ as /404")),
      "/next-target/": page(200, target("/target/", "/next-target/", "/next-target/ as /next-target").slice(doctype.length)),
      "/api/page.json": page(200, target("/target/", "/api/page.json/", "/api/page.json as /api/page.json").slice(doctype.length)),
      "/status-missing/": page(404, "status=404</p>"),
      // The route matches the decoded path, as Astro's dev server matches it.
      "/caf%C3%A9/": page(200, ASTRO_BUILD["café/index.html"]!.slice(doctype.length)),
      "/nested/relative/": page(200, target("/target/", "/nested/relative/", "/target/ as /target").slice(doctype.length)),
      "/nested/encoded/": page(200, "<p>/caf%C3%A9/ origin=/nested/encoded/</p>"),
    });
    expect(answers["/empty/"]?.status).toBe(200);
  } finally {
    await server.stop();
  }
}, 30_000);

test("dev without a 404 page answers with Astro's default one, through the middleware", async () => {
  const project = await copyFixture(routesFixture, "tmp-astro-mw-routes-dev-no404-");
  await fs.rm(path.join(project, "src/pages/404.astro"));
  const server = await startDevServer({ cwd: project, args: ["--no-restart"] });
  try {
    const answers = await fetchAll(server.url, ["/nope/", "/gone/", "/next-missing/"]);
    expect(answers).toMatchObject({
      "/nope/": { status: 404, body: expect.stringContaining("<pre>Path: /nope/</pre>") },
      "/gone/": { status: 404, body: expect.stringContaining("<pre>Path: /gone/</pre>") },
      "/next-missing/": { status: 404, body: expect.stringContaining("<pre>Path: /missing/</pre>") },
    });
  } finally {
    await server.stop();
  }
}, 30_000);

const fallbackPage = (h1: string, info: string, runs: string, count: number) =>
  `<html><body><h1>${h1}</h1><p>${info}</p><p>${runs}</p><p>middleware ${count}</p></body></html>`;
const FALLBACK_COMMON: Record<string, string> = {
  // An empty page is an empty file; so is its rewrite fallback (below).
  "empty/index.html": "",
  // `next("/start/")` from `hop`: the target, without the middleware again.
  "hop/index.html": doctype + fallbackPage("en", "/start/ en /hop/", "/hop/ as /hop", 1),
  "index.html": doctype + fallbackPage("en", "/ en /", "/ as /", 1),
  "it/index.html": doctype + fallbackPage("it", "/it/ it /it/", "/it/ as /it", 1),
  "start/index.html": doctype + fallbackPage("en", "/start/ en /start/", "/start/ as /start", 1),
};

test("the build runs the middleware for an i18n fallback route, then for the page it rewrites to", async () => {
  const project = await copyFixture(fallbackFixture, "tmp-astro-mw-fallback-");
  expect(await build(project)).toEqual({
    ...FALLBACK_COMMON,
    "it/start/index.html":
      doctype + fallbackPage("en", "/start/ it /it/start/", "/it/start/ as /it/start | /start/ as /start", 2),
    "it/empty/index.html": "",
    // The fallback's locale survives the page's own `next(path)`.
    "it/hop/index.html": doctype + fallbackPage("en", "/start/ it /hop/", "/it/hop/ as /it/hop | /hop/ as /hop", 2),
  });
}, 60_000);

test("the build runs the middleware for an i18n fallback route that redirects", async () => {
  const project = await copyFixture(fallbackFixture, "tmp-astro-mw-fallback-redirect-");
  expect(await build(project, { FALLBACK_TYPE: "redirect" })).toEqual({
    ...FALLBACK_COMMON,
    "it/start/index.html": redirectPage("/it/start/", "/start/", 302),
    "it/empty/index.html": redirectPage("/it/empty/", "/empty/", 302),
    "it/hop/index.html": redirectPage("/it/hop/", "/hop/", 302),
  });
}, 60_000);

test("dev reaches an i18n fallback through the 404 route and the middleware, as Astro's dev server does", async () => {
  const project = await copyFixture(fallbackFixture, "tmp-astro-mw-fallback-dev-");
  const server = await startDevServer({ cwd: project, args: ["--no-restart"] });
  try {
    const answers = await fetchAll(server.url, ["/it/start/", "/it/start", "/it/hop/"]);
    // Dev adds its stylesheet and client before the middleware sees the page, as Astro's does.
    const page = (info: string) => ({
      status: 200,
      body: expect.stringMatching(new RegExp(`${info}[^]*<p>middleware 2</p>`)),
    });
    expect(answers).toMatchObject({
      "/it/start/": page("<p>/start/ it /it/start/</p><p>/it/start/ as /404 \\| /start/ as /start</p>"),
      "/it/start": page("<p>/start it /it/start/</p><p>/it/start as /404 \\| /start as /start</p>"),
      "/it/hop/": page("<p>/start/ it /hop/</p><p>/it/hop/ as /404 \\| /hop/ as /hop</p>"),
    });
  } finally {
    await server.stop();
  }
}, 30_000);

test("dev redirects an i18n fallback after the middleware, keeping the path's slash and query", async () => {
  const project = await copyFixture(fallbackFixture, "tmp-astro-mw-fallback-dev-redirect-");
  // A route an integration injects under the fallback locale answers itself, as in Astro.
  await fs.writeFile(path.join(project, "feed.json.ts"), 'export function GET() {\n  return new Response("FEED");\n}\n');
  const config = await fs.readFile(path.join(project, "astro.config.mjs"), "utf8");
  await fs.writeFile(
    path.join(project, "astro.config.mjs"),
    config.replace(
      "i18n: {",
      'integrations: [{ name: "inject", hooks: { "astro:config:setup": ({ injectRoute }) => injectRoute({ pattern: "/it/feed.json", entrypoint: "./feed.json.ts" }) } }],\n  i18n: {',
    ),
  );
  const server = await startDevServer({ cwd: project, args: ["--no-restart"], env: { ...process.env, FALLBACK_TYPE: "redirect" } });
  try {
    const answers = await fetchAll(server.url, ["/it/start/", "/it/start", "/it/start/?q=1", "/it/nope/", "/it/nope?q=1", "/it/日本/", "/it/a%3Fb%25/", "/it/feed.json"]);
    expect(Object.fromEntries(Object.entries(answers).map(([key, { status, location }]) => [key, { status, location }]))).toEqual({
      "/it/start/": { status: 302, location: "/start/" },
      "/it/start": { status: 302, location: "/start" },
      "/it/start/?q=1": { status: 302, location: "/start/?q=1" },
      // Astro's i18n middleware redirects the 404 route too, whether or not a page exists there.
      "/it/nope/": { status: 302, location: "/nope/" },
      "/it/nope?q=1": { status: 302, location: "/nope?q=1" },
      // The location is encoded, as Astro builds it from the request's URL.
      "/it/日本/": { status: 302, location: "/%E6%97%A5%E6%9C%AC/" },
      "/it/a%3Fb%25/": { status: 302, location: "/a%3Fb%25/" },
      "/it/feed.json": { status: 200, location: null },
    });
  } finally {
    await server.stop();
  }
}, 30_000);

test("dev serves an i18n fallback without middleware, through the 404 route", async () => {
  const project = await copyFixture(path.join(import.meta.dir, "../fixture-i18n-fallback"), "tmp-i18n-fallback-dev-");
  const server = await startDevServer({ cwd: project, args: ["--no-restart"] });
  try {
    const answers = await fetchAll(server.url, ["/it/start/", "/it/start", "/pt/blog/", "/it/blog"]);
    const page = (h1: string, locale: string) => ({
      status: 200,
      body: expect.stringMatching(new RegExp(`<h1>${h1}</h1>[^]*data-test="current-locale">${locale}<`)),
    });
    expect(answers).toMatchObject({
      "/it/start/": page("Start", "it"),
      "/it/start": page("Start", "it"),
      "/pt/blog/": page("Blog", "pt"),
      "/it/blog": page("Blog", "it"),
    });
  } finally {
    await server.stop();
  }
}, 30_000);

test("--incremental renders a rewrite to an unmatched path again once a page matches it", async () => {
  const project = await copyFixture(routesFixture, "tmp-astro-mw-routes-incremental-");
  const run = async () => {
    const child = Bun.spawn(["bun", cli, "build", "--incremental"], { cwd: project, stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect({ code: await child.exited, output: stdout + stderr }).toMatchObject({ code: 0 });
    return await Bun.file(path.join(project, "dist/astro-missing/index.html")).text();
  };
  expect(await run()).toBe(ASTRO_BUILD["astro-missing/index.html"]!);
  await fs.writeFile(path.join(project, "src/pages/missing.astro"), "<p>missing now exists</p>\n");
  expect(await run()).toBe(`${doctype}<p>missing now exists</p>`);
}, 60_000);
