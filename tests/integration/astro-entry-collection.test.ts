// A content entry carries the name of its collection however it reaches the page, as in Astro 5.16
// (`collection` in every entry astro/dist/content/runtime.js returns).
import { afterAll, beforeAll, expect, test } from "bun:test";
import fs from "fs/promises";
import path from "path";

const cli = path.resolve(import.meta.dir, "../../packages/pletivo/src/cli.ts");
const fixture = path.join(import.meta.dir, "../fixture-astro-entry-collection");
let project = "";

beforeAll(async () => {
  // A copy inside the repo, so the project resolves pletivo's dependencies as the fixture does.
  project = await fs.mkdtemp(path.join(import.meta.dir, "tmp-astro-entry-collection-"));
  await fs.cp(fixture, project, { recursive: true });
});

afterAll(async () => {
  await fs.rm(project, { recursive: true, force: true });
});

async function build(...flags: string[]): Promise<void> {
  const child = Bun.spawn(["bun", cli, "build", ...flags], { cwd: project, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  if ((await child.exited) !== 0) throw new Error(`pletivo build failed:\n${stdout}${stderr}`);
}

const page = (file: string) => Bun.file(path.join(project, "dist", file)).text();

test("queried entries and getStaticPaths props name their collection", async () => {
  await build();
  expect(await page("index.html")).toBe(
    "<!DOCTYPE html><p>authors/jane, authors/john</p> <p>posts/hello, authors/jane, authors/jane</p> " +
      "<p>inline/one: own field</p>",
  );
  expect(await page("posts/hello/index.html")).toBe("<!DOCTYPE html><p>posts/hello#title: Hello</p>");
}, 60_000);

test("so does an entry a warm incremental build renders again", async () => {
  await build("--incremental");
  const post = path.join(project, "src/data/posts/hello.md");
  await fs.writeFile(post, (await fs.readFile(post, "utf8")).replace("title: Hello", "title: Edited"));
  await build("--incremental");
  expect(await page("posts/hello/index.html")).toContain("<p>posts/hello#title: Edited</p>");
}, 60_000);
