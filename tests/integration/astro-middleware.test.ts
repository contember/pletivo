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
  "next-rewrite/index.html": "<!DOCTYPE html><p>item 42: pre,user,post id=42 from=none</p>",
  // A `Request` payload is the target's request as it is, headers included.
  "request-rewrite/index.html": "<!DOCTYPE html><p>item 42: pre,user,post id=42 from=middleware</p>",
  "item/42/index.html": "<!DOCTYPE html><p>item 42: pre,user,post id=42 from=none</p>",
  "plain/index.html": "PLAIN TEXT",
  // A rewrite keeps the target's response: plain text stays plain, an empty one writes no file.
  "rewrite-plain/index.html": "PLAIN TEXT",
  // Rewrapped by the middleware as `text/plain`, the body is still the page and written as one.
  "rewrapped/index.html": "<!DOCTYPE html><p>rewrapped by middleware rewrapped: pre,user,post id=none</p>",
  // The middleware sees the content-type the page set.
  "typed/index.html": "<!DOCTYPE html><p>typed text/plain; charset=utf-8: pre,user,post id=none</p>",
  "headers/index.html": "<!DOCTYPE html><p>headers: pre,user,post id=none</p>",
  "loop/index.html": "Loop Detected",
  "redirect/index.html": redirectPage("/redirect/", 301),
  "transformed/index.html": "<!DOCTYPE html><p>transformed by middleware transformed: pre,user,post id=none</p>",
  // A loop through `next(path)` and the target's own `Astro.rewrite`.
  "next-loop/index.html": "Loop Detected",
  "self-rewrite/index.html": "Loop Detected",
  // The page rendered, but the middleware answered with its own text.
  "custom-text/index.html": "CUSTOM TEXT",
  // The middleware stripped every comment, pletivo's page marker too: still written as the page.
  "comment-stripped/index.html": "<!DOCTYPE html><p>comment-stripped: pre,user,post id=none</p>",
  // The page's own response is the page, whatever content-type it set.
  "svg/index.html": '<!DOCTYPE html><svg xmlns="http://www.w3.org/2000/svg"><title>svg</title></svg>',
  "redir/index.html": redirectPage("/redir/", 302),
  // `next(path)` to a page that redirects: the redirect is the rewriting page's.
  "next-redirect/index.html": redirectPage("/next-redirect/", 302),
  "echo/index.html": "<!DOCTYPE html><p>echo: </p>",
  "post-rewrite/index.html": "<!DOCTYPE html><p>echo: </p>",
};

/** Astro's static redirect page: a 301 refreshes at once, any other status after two seconds. */
function redirectPage(from: string, status: number): string {
  return (
    `<!doctype html><title>Redirecting to: /target/</title><meta http-equiv="refresh" content="${status === 301 ? 0 : 2};url=/target/">` +
    '<meta name="robots" content="noindex"><link rel="canonical" href="/target/"><body>\t' +
    `<a href="/target/">Redirecting from <code>${from}</code> to <code>/target/</code></a></body>`
  );
}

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
  // Astro places a scoped `<style>`'s trailing newline differently, with or without middleware. And
  // its middleware sees the doctype, which pletivo adds after it: uppercased, Astro's reads `HTML`.
  const { "rewrapped-styled/index.html": styled, "uppercased/index.html": uppercased, ...rest } = written;
  // No file for a response without a body, as in Astro.
  expect(rest).toEqual(ASTRO_BUILD);
  // Rewrapped as `text/plain`, the page still gets its CSS.
  expect(styled).toContain("<style>.note[data-astro-cid-");
  expect(styled).toContain("rewrapped by middleware styled:");
  // The page marker is matched in any case, so a transformed one does not leak.
  expect(uppercased).toBe("<!DOCTYPE html><P>UPPERCASED: PRE,USER,POST ID=NONE</P>");
  expect(output).toContain("  empty.astro: no file written, the middleware's response has no body");
  expect(output).toContain("  rewrite-empty.astro: no file written, the middleware's response has no body");
  expect(output).toContain('Astro.rewrite("/loop/") exceeded 5 hops (a cycle?): answered 508 Loop Detected, as Astro does');
}, 60_000);

test("dev serves each page through the middleware, and an edit to it applies without a restart", async () => {
  const project = await copyFixture("tmp-astro-middleware-dev-");
  const server = await startDevServer({ cwd: project, args: ["--no-restart"] });
  try {
    const get = (pathname: string) => fetch(new URL(pathname, server.url), { redirect: "manual" });
    expect(await (await get("/")).text()).toContain("<p>index: pre,user,post id=none</p>");
    expect(await (await get("/next-rewrite/")).text()).toContain("<p>item 42: pre,user,post id=42 from=none</p>");
    expect(await (await get("/request-rewrite/")).text()).toContain("<p>item 42: pre,user,post id=42 from=middleware</p>");
    expect(await (await get("/rewrapped/")).text()).toContain("<p>rewrapped by middleware rewrapped:");
    expect(await (await get("/rewrite-plain/")).text()).toBe("PLAIN TEXT");
    expect((await get("/rewrite-empty/")).status).toBe(404);
    const loop = await get("/loop/");
    expect({ status: loop.status, body: await loop.text() }).toEqual({ status: 508, body: "Loop Detected" });
    // What the middleware set on the page's response, and through `context.cookies`, is served.
    const headers = await get("/headers/");
    expect({ header: headers.headers.get("x-middleware"), cookies: headers.headers.getSetCookie() }).toEqual({
      header: "set",
      cookies: ["middleware=set"],
    });
    expect(await (await get("/custom-text/")).text()).toBe("CUSTOM TEXT");
    // A rewrite by path carries the request body, as Astro's `copyRequest` does.
    const posted = await fetch(new URL("/post-rewrite/", server.url), { method: "POST", body: "hello" });
    expect(await posted.text()).toContain("<p>echo: hello</p>");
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
    expect((await build(project, ["--incremental"])).output).toContain("0 rendered + 25 cached");
    await fs.writeFile(path.join(project, "src/lib/trail.ts"), 'export const USER = "edited";\n');
    const warm = await build(project, ["--incremental"]);
    expect(warm.output).toContain("25 rendered + 0 cached");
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

test("a middleware body that is not UTF-8 fails by name instead of being written decoded", async () => {
  const project = await fs.mkdtemp(path.join(import.meta.dir, "tmp-astro-middleware-binary-"));
  try {
    await fs.mkdir(path.join(project, "src/pages"), { recursive: true });
    await fs.writeFile(path.join(project, "src/pages/index.astro"), "<p>x</p>\n");
    await fs.writeFile(path.join(project, "astro.config.mjs"), "export default {};\n");
    await fs.writeFile(
      path.join(project, "src/middleware.mjs"),
      'export const onRequest = () => new Response(new Uint8Array([0, 255, 128, 65]), { headers: { "content-type": "application/octet-stream" } });\n',
    );
    const { code, output } = await build(project);
    expect(code).not.toBe(0);
    expect(output).toContain("/: the middleware's response is not UTF-8 text; pletivo writes pages as text");
  } finally {
    await fs.rm(project, { recursive: true, force: true });
  }
}, 60_000);

test("without middleware, Astro.rewrite to a page that sets its own content-type writes that page", async () => {
  const project = await fs.mkdtemp(path.join(import.meta.dir, "tmp-astro-rewrite-typed-"));
  try {
    await fs.mkdir(path.join(project, "src/pages"), { recursive: true });
    await fs.writeFile(path.join(project, "astro.config.mjs"), "export default {};\n");
    await fs.writeFile(path.join(project, "src/pages/index.astro"), '---\nreturn Astro.rewrite("/target/");\n---\n');
    await fs.writeFile(
      path.join(project, "src/pages/target.astro"),
      '---\nAstro.response.headers.set("content-type", "text/plain");\n---\n<p>target</p>\n',
    );
    expect((await build(project)).code).toBe(0);
    // As Astro's build of the same project.
    expect(await Bun.file(path.join(project, "dist/index.html")).text()).toBe("<!DOCTYPE html><p>target</p>");
  } finally {
    await fs.rm(project, { recursive: true, force: true });
  }
}, 60_000);
