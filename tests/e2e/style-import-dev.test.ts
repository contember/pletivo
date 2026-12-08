import { afterAll, beforeAll, expect, test } from "bun:test";
import fs from "fs/promises";
import os from "os";
import path from "path";
import { startDevServer, type DevServer } from "../support/dev-server";

// A sheet a component's <style> @imports is inlined into the page HTML, so its edit must re-render
// the page: a CSS-only update refetches /__styles.css and leaves the page's <style> as it was.
let root = "";
let server: DevServer | undefined;

beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "pletivo-style-import-dev-"));
  await fs.mkdir(path.join(root, "src/pages"), { recursive: true });
  await fs.mkdir(path.join(root, "src/styles"), { recursive: true });
  await fs.writeFile(path.join(root, "src/styles/tone.css"), ".tone { color: red; }\n");
  await fs.writeFile(
    path.join(root, "src/pages/index.astro"),
    `<html><head><title>t</title><style>@import "../styles/tone.css";</style></head><body><p class="tone">t</p></body></html>\n`,
  );
  server = await startDevServer({ cwd: root, args: ["--no-restart"] });
}, 30_000);

afterAll(async () => {
  await server?.stop();
  await fs.rm(root, { recursive: true, force: true });
});

test("dev reloads the page when a sheet its <style> @imports changes, and serves the new rules", async () => {
  const before = await (await fetch(`${server!.url}/`)).text();
  expect(before).toMatch(/\.tone:where\(\.astro-\w+\)\s*\{\s*color:\s*red/);

  await fs.writeFile(path.join(root, "src/styles/tone.css"), ".tone { color: blue; }\n");
  const deadline = Date.now() + 10_000;
  while (!server!.output().includes("styles/tone.css changed") && Date.now() < deadline) await Bun.sleep(50);
  expect(server!.output()).toContain("src/styles/tone.css changed → reload update");

  const after = await (await fetch(`${server!.url}/`)).text();
  expect(after).toMatch(/\.tone:where\(\.astro-\w+\)\s*\{\s*color:\s*blue/);
});
