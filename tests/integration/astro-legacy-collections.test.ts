// An Astro project's content collections follow Astro 5.16's semantics: an unknown collection
// warns and reads as empty, and under `legacy.collections` every folder of src/content/ is a
// collection of the kind its files are. The expected page is Astro's own build of the fixture.
import { afterAll, expect, test } from "bun:test";
import fs from "fs/promises";
import path from "path";

const cli = path.resolve(import.meta.dir, "../../packages/pletivo/src/cli.ts");
const root = path.join(import.meta.dir, "../fixture-astro-legacy-collections");

afterAll(async () => {
  await fs.rm(path.join(root, "dist"), { recursive: true, force: true });
});

test("build reads config-less folders by kind and treats an unknown collection as Astro does", async () => {
  const child = Bun.spawn(["bun", cli, "build"], { cwd: root, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  const output = stdout + stderr;
  expect(await child.exited).toBe(0);
  expect(await Bun.file(path.join(root, "dist/index.html")).text()).toBe(
    "<!DOCTYPE html><ul><li>Ada Lovelace: Ada Lovelace</li><li>team/Grace Hopper: Grace Hopper</li></ul> " +
      "<p>notes: First Note.md → first-note</p> <p>ada: Ada Lovelace</p> <p>missing: 0, undefined, 0</p>",
  );
  expect(output).toContain(
    'The collection "missing" does not exist or is empty. Please check your content config file for errors.',
  );
  expect(output).toContain('The collection "missing" does not exist. Please ensure it is defined in your content config.');
  expect(output).toContain('The collection "_drafts" does not exist or is empty.');
  // Astro does not auto-generate (or warn about it) under the flag.
  expect(output).not.toContain("Auto-generating collections");
}, 60_000);
