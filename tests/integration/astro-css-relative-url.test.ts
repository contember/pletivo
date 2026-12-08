// A relative `url()` in CSS pletivo emits unbundled (a source sheet under srcDir, an `.astro` `<style>`)
// points at what Astro would emit, not at a path the browser resolves against the page. Built in its
// own process: the Astro loader plugins register once per process.
import { afterAll, beforeAll, expect, test } from "bun:test";
import fs from "fs/promises";
import path from "path";

const cli = path.resolve(import.meta.dir, "../../packages/pletivo/src/cli.ts");
const root = path.join(import.meta.dir, "../fixture-astro-css-relative-url");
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

async function hashedName(rel: string): Promise<string> {
  const hasher = new Bun.CryptoHasher("md5");
  hasher.update(await Bun.file(path.join(root, rel)).bytes());
  const name = path.basename(rel, ".svg");
  return `${name}.${hasher.digest("hex").slice(0, 8)}.svg`;
}

test("a source sheet's and a component <style>'s relative url() name the emitted file or a data: URI", async () => {
  if (exitCode !== 0) throw new Error(`build failed:\n${output}`);
  const html = await Bun.file(path.join(root, "dist", "blog", "post", "index.html")).text();
  const big = await hashedName("src/styles/img/big.svg");
  const icons = await hashedName("src/components/icons.svg");

  // site.css, minified into the page's sheet.
  expect(html).toContain(`.big{background:url(/assets/${big})}`);
  const small = Buffer.from(await Bun.file(path.join(root, "src/styles/img/small.svg")).bytes()).toString("base64");
  expect(html).toContain(`.small{background:url(data:image/svg+xml;base64,${small})}`);
  // No such file: left as written, as Vite leaves it.
  expect(html).toContain(".missing{background:url(./img/missing.png)}");
  // Card.astro's <style>: resolved against the component, a fragment kept on a file.
  expect(html).toContain(`.card[data-astro-cid-dohjnao5]{background:url("/assets/${big}")}`);
  expect(html).toContain(`.icon[data-astro-cid-dohjnao5]{mask:url("/assets/${icons}#dot")}`);
  expect(html).not.toContain("url(../styles/");

  expect(await fs.readdir(path.join(root, "dist", "assets"))).toEqual(expect.arrayContaining([big, icons]));
});
