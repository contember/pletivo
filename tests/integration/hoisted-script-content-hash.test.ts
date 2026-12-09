/**
 * A hoisted script's file is named by its bundled output, so a long-cached `/_astro/` URL
 * changes whenever anything the script imports changes, not only its inline source.
 * Each build runs in its own `pletivo build` process, as a user runs it.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const cli = path.resolve(import.meta.dir, "../../packages/pletivo/src/cli.ts");

let tmp: string;

beforeAll(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pletivo-hoisted-hash-")));
});

afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

/**
 * Two pages render one component whose script only imports a module. With `outside`, the module
 * sits outside the project root, where the incremental cache does not track it. With `dynamic`,
 * the pages load the component only when they render, so cached pages never load it. With
 * `respell`, a middleware adds an attribute to the script tag, and the build's inline limit is
 * left at its default, under which the bundle is small enough to inline. With `componentOutside`,
 * the component itself sits outside the project root next to the module.
 */
function createProject(
  name: string,
  { outside = false, dynamic = false, respell = false, componentOutside = false } = {},
): { root: string; motion: string; component: string } {
  const root = path.join(tmp, name, "project");
  const shared = path.join(tmp, name, "shared");
  const motion = outside || componentOutside ? path.join(shared, "motion.ts") : path.join(root, "src/scripts/motion.ts");
  const component = componentOutside ? path.join(shared, "Motion.astro") : path.join(root, "src/components/Motion.astro");
  const write = (file: string, content: string) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), content);
  };
  // No `astro/config` import: the project has no node_modules to resolve it from.
  write("astro.config.mjs", respell ? "export default {};\n" : "export default { vite: { build: { assetsInlineLimit: 0 } } };\n");
  if (respell) {
    write(
      "src/middleware.ts",
      `export async function onRequest(_context: unknown, next: () => Promise<Response>): Promise<Response> {
  const response = await next();
  const html = (await response.text()).replaceAll('<script type="module" src=', '<script type="module" crossorigin src=');
  return new Response(html, response);
}
`,
    );
  }
  const specifier = componentOutside ? "./motion" : outside ? "../../../shared/motion" : "../scripts/motion";
  fs.mkdirSync(path.dirname(component), { recursive: true });
  fs.writeFileSync(component, motionComponent(specifier));
  fs.mkdirSync(path.dirname(motion), { recursive: true });
  fs.writeFileSync(motion, motionModule("motion-v1"));
  const componentSpecifier = componentOutside ? "../../../shared/Motion.astro" : "../components/Motion.astro";
  for (const page of ["a", "b"]) {
    const load = dynamic
      ? `const { default: Motion } = await import("${componentSpecifier}");`
      : `import Motion from "${componentSpecifier}";`;
    write(`src/pages/${page}.astro`, `---\n${load}\n---\n<html><head></head><body><h1>${page}</h1><Motion /></body></html>\n`);
  }
  return { root, motion, component };
}

function motionComponent(specifier: string, extra = ""): string {
  return `<p>motion</p>\n<script>\n  import "${specifier}";${extra}\n</script>\n`;
}

function motionModule(marker: string): string {
  return `document.documentElement.dataset.motion = ${JSON.stringify(marker)};\n`;
}

/** Runs `pletivo build` and returns its output. */
async function build(root: string, args: string[] = []): Promise<string> {
  const child = Bun.spawn([process.execPath, cli, "build", ...args], { cwd: root, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  expect({ exit: await child.exited, output: stdout + stderr }).toMatchObject({ exit: 0 });
  return stdout + stderr;
}

/** Whether the build restored `page` from the cache rather than rendering it. */
function servedFromCache(output: string, page: string): boolean {
  return new RegExp(`\\b${page}\\.astro → .*\\[cached\\]`).test(output);
}

/** The hoisted script URL `page` links, and the code the file at that URL holds. */
function linkedScript(root: string, page: string): { url: string; code: string } {
  const html = fs.readFileSync(path.join(root, "dist", page, "index.html"), "utf8");
  const urls = [...html.matchAll(/<script type="module" (?:crossorigin )?src="(\/_astro\/hoisted-[a-f0-9]{16}\.js)"><\/script>/g)].map((m) => m[1]);
  expect(urls).toHaveLength(1);
  return { url: urls[0], code: fs.readFileSync(path.join(root, "dist", urls[0]), "utf8") };
}

/** Every stylesheet `page` links or inlines, joined. */
function pageCss(root: string, page: string): string {
  const html = fs.readFileSync(path.join(root, "dist", page, "index.html"), "utf8");
  const linked = [...html.matchAll(/<link rel="stylesheet" href="([^"]+\.css)"/g)].map((m) => fs.readFileSync(path.join(root, "dist", m[1]), "utf8"));
  const inline = [...html.matchAll(/<style>([\s\S]*?)<\/style>/g)].map((m) => m[1]);
  return [...linked, ...inline].join("\n");
}

function hoistedFiles(root: string): string[] {
  return fs.readdirSync(path.join(root, "dist", "_astro")).filter((name) => name.startsWith("hoisted-"));
}

describe("hoisted script file name", () => {
  test("changes when only an imported module changes, and is shared by the pages that use it", async () => {
    const { root, motion } = createProject("full");
    await build(root);
    const before = linkedScript(root, "a");
    expect(before.code).toContain("motion-v1");
    expect(linkedScript(root, "b").url).toBe(before.url);
    expect(hoistedFiles(root)).toEqual([path.basename(before.url)]);

    fs.writeFileSync(motion, motionModule("motion-v2"));
    await build(root);
    const after = linkedScript(root, "a");
    expect(after.code).toContain("motion-v2");
    expect(after.url).not.toBe(before.url);
    expect(linkedScript(root, "b").url).toBe(after.url);
    expect(hoistedFiles(root)).toEqual([path.basename(after.url)]);
  }, 60_000);

  test("an incremental build renames it, and a cached page keeps a file it links", async () => {
    const { root, motion } = createProject("incremental");
    await build(root, ["--incremental"]);
    const before = linkedScript(root, "a");

    fs.writeFileSync(motion, motionModule("motion-v2"));
    await build(root, ["--incremental"]);
    const after = linkedScript(root, "a");
    expect(after.code).toContain("motion-v2");
    expect(after.url).not.toBe(before.url);
    expect(linkedScript(root, "b")).toEqual(after);

    // Only page b renders again; page a is restored from the cache and must still resolve.
    fs.writeFileSync(
      path.join(root, "src/pages/b.astro"),
      `---\nimport Motion from "../components/Motion.astro";\n---\n<html><head></head><body><h1>b, edited</h1><Motion /></body></html>\n`,
    );
    const output = await build(root, ["--incremental"]);
    expect(servedFromCache(output, "a")).toBe(true);
    expect(servedFromCache(output, "b")).toBe(false);
    expect(linkedScript(root, "a")).toEqual(after);
    expect(linkedScript(root, "b")).toEqual(after);
  }, 90_000);

  test("an incremental build renders a cached page again when a module its deps do not track changes", async () => {
    const { root, motion } = createProject("untracked", { outside: true });
    await build(root, ["--incremental"]);
    const before = linkedScript(root, "a");
    expect(before.code).toContain("motion-v1");

    fs.writeFileSync(motion, motionModule("motion-v2"));
    const output = await build(root, ["--incremental"]);
    expect(servedFromCache(output, "a")).toBe(false);
    const after = linkedScript(root, "a");
    expect(after.code).toContain("motion-v2");
    expect(after.url).not.toBe(before.url);
    expect(linkedScript(root, "b")).toEqual(after);
  }, 90_000);

  test("a cached page that loads its component only at render time still links a bundled file", async () => {
    const { root } = createProject("dynamic", { dynamic: true });
    await build(root, ["--incremental"]);
    const first = linkedScript(root, "a");
    expect(first.code).toContain("motion-v1");

    for (let i = 0; i < 2; i++) {
      const output = await build(root, ["--incremental"]);
      expect(servedFromCache(output, "a")).toBe(true);
      expect(servedFromCache(output, "b")).toBe(true);
      expect(linkedScript(root, "a")).toEqual(first);
      expect(linkedScript(root, "b")).toEqual(first);
    }
  }, 90_000);

  test("a script tag a middleware respelled links the renamed file, which is kept", async () => {
    const { root, motion } = createProject("respelled", { respell: true });
    await build(root);
    expect(fs.readFileSync(path.join(root, "dist/a/index.html"), "utf8")).toContain('<script type="module" crossorigin src=');
    const before = linkedScript(root, "a");
    expect(before.code).toContain("motion-v1");

    fs.writeFileSync(motion, motionModule("motion-v2"));
    await build(root);
    const after = linkedScript(root, "a");
    expect(after.code).toContain("motion-v2");
    expect(after.url).not.toBe(before.url);
  }, 60_000);

  test("a warm build re-renders a cached page with a respelled tag and keeps the file it links", async () => {
    const { root, motion } = createProject("respelled-warm", { respell: true, outside: true });
    await build(root, ["--incremental"]);
    const before = linkedScript(root, "a");

    fs.writeFileSync(motion, motionModule("motion-v2"));
    const output = await build(root, ["--incremental"]);
    expect(servedFromCache(output, "a")).toBe(false);
    const after = linkedScript(root, "a");
    expect(after.code).toContain("motion-v2");
    expect(after.url).not.toBe(before.url);
    expect(linkedScript(root, "b")).toEqual(after);
  }, 90_000);

  test("a warm build bundles a script that changed in a component outside the project root", async () => {
    const { root, motion, component } = createProject("component-outside", { componentOutside: true });
    await build(root, ["--incremental"]);
    const before = linkedScript(root, "a");
    expect(before.code).toContain("motion-v1");

    fs.writeFileSync(component, motionComponent("./motion", "\n  document.documentElement.dataset.edited = 'script-v2';"));
    fs.writeFileSync(motion, motionModule("motion-v2"));
    await build(root, ["--incremental"]);
    const after = linkedScript(root, "a");
    expect(after.code).toContain("motion-v2");
    expect(after.code).toContain("script-v2");
    expect(linkedScript(root, "b")).toEqual(after);
  }, 90_000);

  test("a warm build puts the CSS of a script it bundles for a late render in the stylesheet", async () => {
    const { root, motion, component } = createProject("late-css", { componentOutside: true });
    // A page whose own script's CSS was bundled by the first pass, which a later pass must not drop.
    fs.mkdirSync(path.join(root, "vendor"));
    fs.writeFileSync(path.join(root, "vendor/keep.css"), ".keep-vendor-css { color: blue; }\n");
    fs.writeFileSync(
      path.join(root, "src/pages/c.astro"),
      `<html><head></head><body><h1>c</h1><script>\n  import "../../vendor/keep.css";\n</script></body></html>\n`,
    );
    await build(root, ["--incremental"]);
    expect(pageCss(root, "c")).toContain(".keep-vendor-css");

    fs.writeFileSync(path.join(path.dirname(component), "extra.css"), ".late-hoisted-css { color: red; }\n");
    fs.writeFileSync(component, motionComponent("./motion", '\n  import "./extra.css";'));
    fs.writeFileSync(motion, motionModule("motion-v2"));
    await build(root, ["--incremental"]);
    expect(linkedScript(root, "a").code).toContain("motion-v2");
    expect(pageCss(root, "a")).toContain(".late-hoisted-css");
    expect(pageCss(root, "a")).toContain(".keep-vendor-css");
    expect(pageCss(root, "c")).toContain(".keep-vendor-css");
  }, 90_000);
});
