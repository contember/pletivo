// import.meta.glob and Astro's deprecated Astro.glob on the Bun host. The expected page is Astro
// 5.16.11's own build of the fixture.
import { afterAll, expect, test } from "bun:test";
import fs from "fs/promises";
import path from "path";
import { startDevServer } from "../support/dev-server";

const cli = path.resolve(import.meta.dir, "../../packages/pletivo/src/cli.ts");
const root = path.join(import.meta.dir, "../fixture-astro-import-meta-glob");

const ASTRO_PAGE =
  "<!DOCTYPE html><p>titles: Alpha,Beta,Gamma</p> <p>lazy: /src/posts/a.md,/src/posts/b.md Alpha</p> " +
  "<p>values: {&quot;../data/one.ts&quot;:1,&quot;../data/two.ts&quot;:2}</p> <p>names: /src/data/one.ts</p> " +
  '<p>text: import.meta.glob("./x") stays text</p>';

afterAll(async () => {
  await fs.rm(path.join(root, "dist"), { recursive: true, force: true });
});

test("build expands globs in .astro and TypeScript modules as Astro does", async () => {
  const child = Bun.spawn(["bun", cli, "build"], { cwd: root, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  expect(await child.exited).toBe(0);
  expect(await Bun.file(path.join(root, "dist/index.html")).text()).toBe(ASTRO_PAGE);
  expect(stdout + stderr).toContain("Astro.glob is deprecated and will be removed in a future major version of Astro.");
}, 60_000);

test("dev expands them too, and a file added while it runs joins the glob", async () => {
  // A copy inside the repo, so the project resolves pletivo's dependencies as the fixture does.
  const project = await fs.mkdtemp(path.join(import.meta.dir, "tmp-astro-import-meta-glob-"));
  await fs.cp(root, project, { recursive: true, filter: (source) => !source.includes(`${path.sep}dist`) });
  const server = await startDevServer({ cwd: project, args: ["--no-restart"] });
  try {
    const page = async () => (await fetch(server.url)).text();
    expect(await page()).toContain("<p>titles: Alpha,Beta,Gamma</p>");

    await fs.writeFile(path.join(project, "src/posts/d.md"), "---\ntitle: Delta\n---\nD.\n");
    const deadline = Date.now() + 10_000;
    let html = await page();
    while (!html.includes("Delta") && Date.now() < deadline) {
      await Bun.sleep(100);
      html = await page();
    }
    expect(html).toContain("<p>titles: Alpha,Beta,Delta,Gamma</p>");
    expect(html).toContain("/src/posts/a.md,/src/posts/b.md,/src/posts/d.md");
  } finally {
    await server.stop();
    await fs.rm(project, { recursive: true, force: true });
  }
}, 30_000);
