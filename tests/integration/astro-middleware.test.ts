// Astro middleware on the Bun host: src/middleware and addMiddleware() entries run around every
// page, in build and dev. The expected files are Astro 5.16.11's own build of the fixture.
import { afterAll, expect, test } from "bun:test";
import fs from "fs/promises";
import path from "path";
import { startDevServer } from "../support/dev-server";

const cli = path.resolve(import.meta.dir, "../../packages/pletivo/src/cli.ts");
const root = path.join(import.meta.dir, "../fixture-astro-middleware");

const ASTRO_BUILD: Record<string, string> = {
  "index.html": "<!DOCTYPE html><p>index: pre,user,post id=none</p>",
  "target/index.html": "<!DOCTYPE html><p>target: pre,user,post id=none</p>",
  // `context.rewrite()` runs the middleware again for the target.
  "context-rewrite/index.html": "<!DOCTYPE html><p>target: pre,user,post id=none</p>",
  // `next(path)` in the first step: the second step sees the target route's params.
  "next-rewrite/index.html": "<!DOCTYPE html><p>item 42: pre,user,post id=42</p>",
  "item/42/index.html": "<!DOCTYPE html><p>item 42: pre,user,post id=42</p>",
  "plain/index.html": "PLAIN TEXT",
  "redirect/index.html":
    '<!doctype html><title>Redirecting to: /target/</title><meta http-equiv="refresh" content="0;url=/target/">' +
    '<meta name="robots" content="noindex"><link rel="canonical" href="/target/"><body>\t' +
    '<a href="/target/">Redirecting from <code>/redirect/</code> to <code>/target/</code></a></body>',
  "transformed/index.html": "<!DOCTYPE html><p>transformed by middleware transformed: pre,user,post id=none</p>",
};

async function build(cwd: string, args: string[] = []): Promise<{ code: number; output: string }> {
  const child = Bun.spawn(["bun", cli, "build", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { code: await child.exited, output: stdout + stderr };
}

/** A copy inside the repo, so the project resolves pletivo's dependencies as the fixture does. */
async function copyFixture(prefix: string): Promise<string> {
  const project = await fs.mkdtemp(path.join(import.meta.dir, prefix));
  await fs.cp(root, project, { recursive: true, filter: (source) => !source.includes(`${path.sep}dist`) });
  return project;
}

afterAll(async () => {
  await fs.rm(path.join(root, "dist"), { recursive: true, force: true });
});

test("build runs the middleware around every page and writes what Astro writes", async () => {
  const { code, output } = await build(root);
  expect({ code, output }).toMatchObject({ code: 0 });
  const written: Record<string, string> = {};
  for (const file of new Bun.Glob("**/*").scanSync(path.join(root, "dist"))) {
    written[file] = await Bun.file(path.join(root, "dist", file)).text();
  }
  // No file for a response without a body, as in Astro.
  expect(written).toEqual(ASTRO_BUILD);
  expect(output).toContain("empty.astro: no file written, the middleware's response has no body");
}, 60_000);

test("dev serves each page through the middleware, and an edit to it applies without a restart", async () => {
  const project = await copyFixture("tmp-astro-middleware-dev-");
  const server = await startDevServer({ cwd: project, args: ["--no-restart"] });
  try {
    const get = (pathname: string) => fetch(new URL(pathname, server.url), { redirect: "manual" });
    expect(await (await get("/")).text()).toContain("<p>index: pre,user,post id=none</p>");
    expect(await (await get("/next-rewrite/")).text()).toContain("<p>item 42: pre,user,post id=42</p>");
    expect(await (await get("/context-rewrite/")).text()).toContain("<p>target: pre,user,post id=none</p>");
    expect(await (await get("/transformed/")).text()).toContain("<p>transformed by middleware transformed:");
    expect(await (await get("/plain/")).text()).toBe("PLAIN TEXT");
    const redirect = await get("/redirect/");
    expect({ status: redirect.status, location: redirect.headers.get("location") }).toEqual({ status: 301, location: "/target/" });
    expect((await get("/empty/")).status).toBe(404);

    await fs.writeFile(path.join(project, "src/lib/trail.ts"), 'export const USER = "edited";\n');
    const deadline = Date.now() + 10_000;
    let html = await (await get("/")).text();
    while (!html.includes("pre,edited,post") && Date.now() < deadline) {
      await Bun.sleep(100);
      html = await (await get("/")).text();
    }
    expect(html).toContain("<p>index: pre,edited,post id=none</p>");
  } finally {
    await server.stop();
    await fs.rm(project, { recursive: true, force: true });
  }
}, 30_000);

test("an edit to a module the middleware imports re-renders every page of an incremental build", async () => {
  const project = await copyFixture("tmp-astro-middleware-incremental-");
  try {
    expect((await build(project, ["--incremental"])).code).toBe(0);
    expect((await build(project, ["--incremental"])).output).toContain("0 rendered + 8 cached");
    await fs.writeFile(path.join(project, "src/lib/trail.ts"), 'export const USER = "edited";\n');
    const warm = await build(project, ["--incremental"]);
    expect(warm.output).toContain("8 rendered + 0 cached");
    expect(await Bun.file(path.join(project, "dist/index.html")).text()).toBe("<!DOCTYPE html><p>index: pre,edited,post id=none</p>");
  } finally {
    await fs.rm(project, { recursive: true, force: true });
  }
}, 60_000);

test("addMiddleware() without an order fails with Astro's message", async () => {
  const project = await fs.mkdtemp(path.join(import.meta.dir, "tmp-astro-middleware-order-"));
  try {
    await fs.mkdir(path.join(project, "src/pages"), { recursive: true });
    await fs.writeFile(path.join(project, "src/pages/index.astro"), "<p>x</p>\n");
    await fs.writeFile(
      path.join(project, "astro.config.mjs"),
      'export default { integrations: [{ name: "no-order", hooks: { "astro:config:setup": ({ addMiddleware }) => addMiddleware({ entrypoint: "./m.ts" }) } }] };\n',
    );
    const { output } = await build(project);
    expect(output).toContain('The "no-order" integration is trying to add middleware but did not specify an order.');
  } finally {
    await fs.rm(project, { recursive: true, force: true });
  }
}, 60_000);
