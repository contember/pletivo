// A relative `url()` in SCSS output and in a CSS Module names what the build emits, as in any
// CSS pletivo emits unbundled, not a path the browser resolves against the page. Built in its
// own process: the loader plugins register once per process.
import { afterAll, beforeAll, expect, test } from "bun:test";
import fs from "fs/promises";
import path from "path";

const cli = path.resolve(import.meta.dir, "../../packages/pletivo/src/cli.ts");
// Over the 4096 B inline limit, so the build emits it as a file.
const BIG_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><!-- ${"x".repeat(5000)} --></svg>\n`;
const SMALL_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>\n`;

const FILES: Record<string, string> = {
  "astro.config.mjs": "export default {};\n",
  // sass leaves `url()` as written; the stub stands in for it, so the test needs no sass install.
  "node_modules/sass/package.json": `{ "name": "sass", "main": "index.js" }\n`,
  "node_modules/sass/index.js": `const fs = require("fs");\nexports.compile = (file) => ({ css: fs.readFileSync(file, "utf8") });\n`,
  "src/styles/site.scss": ".scss-big { background: url(./img/big.svg); }\n.scss-small { background: url(./img/small.svg); }\n",
  "src/styles/card.module.css": ".card { background: url(./img/big.svg); }\n.icon { mask: url(\"./img/small.svg#dot\"); }\n",
  "src/styles/img/big.svg": BIG_SVG,
  "src/styles/img/small.svg": SMALL_SVG,
  "src/pages/blog/post.astro": `---
import "../../styles/site.scss";
import styles from "../../styles/card.module.css";
---
<html>
  <head><title>post</title></head>
  <body><p class={styles.card}><span class={styles.icon}></span></p></body>
</html>
`,
};

let root = "";
let output = "";
let exitCode = -1;

beforeAll(async () => {
  // Inside the repo, so the project resolves pletivo's dependencies as a fixture does.
  root = await fs.mkdtemp(path.join(import.meta.dir, "tmp-css-modules-scss-urls-"));
  for (const [file, source] of Object.entries(FILES)) {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), source);
  }
  const child = Bun.spawn(["bun", cli, "build"], { cwd: root, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  output = stdout + stderr;
  exitCode = await child.exited;
}, 60_000);

function md5(bytes: Uint8Array): string {
  const hasher = new Bun.CryptoHasher("md5");
  hasher.update(bytes);
  return hasher.digest("hex").slice(0, 8);
}

afterAll(async () => {
  if (root) await fs.rm(root, { recursive: true, force: true });
});

test("SCSS output and a CSS Module rewrite a relative url() to the emitted file or a data: URI", async () => {
  if (exitCode !== 0) throw new Error(`build failed:\n${output}`);
  const html = await Bun.file(path.join(root, "dist", "blog", "post", "index.html")).text();
  const bigName = `big.${md5(new TextEncoder().encode(BIG_SVG))}.svg`;
  const smallName = `small.${md5(new TextEncoder().encode(SMALL_SVG))}.svg`;
  const small = `data:image/svg+xml;base64,${Buffer.from(SMALL_SVG).toString("base64")}`;

  expect(html).toContain(`.scss-big{background:url(/assets/${bigName})}`);
  expect(html).toContain(`.scss-small{background:url(${small})}`);
  // The CSS Module's classes are scoped, its url()s are not. A fragment keeps a small file a file.
  expect(html).toMatch(/\.card_card_[0-9a-f]+ \{ background: url\("[^"]+"\); \}/);
  expect(html).toContain(`background: url("/assets/${bigName}")`);
  expect(html).toContain(`mask: url("/assets/${smallName}#dot")`);
  expect(html).not.toContain("./img/");
  expect(await fs.readdir(path.join(root, "dist", "assets"))).toEqual(expect.arrayContaining([bigName, smallName]));
});
