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
 * sits outside the project root, where the incremental cache does not track it.
 */
function createProject(name: string, outside = false): { root: string; motion: string } {
  const root = path.join(tmp, name, "project");
  const motion = outside ? path.join(tmp, name, "shared/motion.ts") : path.join(root, "src/scripts/motion.ts");
  const write = (file: string, content: string) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), content);
  };
  // No `astro/config` import: the project has no node_modules to resolve it from.
  write("astro.config.mjs", "export default { vite: { build: { assetsInlineLimit: 0 } } };\n");
  const specifier = outside ? "../../../shared/motion" : "../scripts/motion";
  write("src/components/Motion.astro", `<p>motion</p>\n<script>\n  import "${specifier}";\n</script>\n`);
  fs.mkdirSync(path.dirname(motion), { recursive: true });
  fs.writeFileSync(motion, motionModule("motion-v1"));
  for (const page of ["a", "b"]) {
    write(
      `src/pages/${page}.astro`,
      `---\nimport Motion from "../components/Motion.astro";\n---\n<html><body><h1>${page}</h1><Motion /></body></html>\n`,
    );
  }
  return { root, motion };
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
  const urls = [...html.matchAll(/<script type="module" src="(\/_astro\/hoisted-[a-f0-9]{16}\.js)"><\/script>/g)].map((m) => m[1]);
  expect(urls).toHaveLength(1);
  return { url: urls[0], code: fs.readFileSync(path.join(root, "dist", urls[0]), "utf8") };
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
      `---\nimport Motion from "../components/Motion.astro";\n---\n<html><body><h1>b, edited</h1><Motion /></body></html>\n`,
    );
    const output = await build(root, ["--incremental"]);
    expect(servedFromCache(output, "a")).toBe(true);
    expect(servedFromCache(output, "b")).toBe(false);
    expect(linkedScript(root, "a")).toEqual(after);
    expect(linkedScript(root, "b")).toEqual(after);
  }, 90_000);

  test("an incremental build renders a cached page again when a module its deps do not track changes", async () => {
    const { root, motion } = createProject("untracked", true);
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
});
