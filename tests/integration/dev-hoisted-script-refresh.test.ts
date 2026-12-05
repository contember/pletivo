import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startDevServer, type DevServer } from "../support/dev-server";

/**
 * A hoisted `<script>` keeps its URL while only a module it imports changes, so the dev server
 * must not serve the bundle it built before that edit. The component is imported through a
 * tsconfig alias: a relative import is cache-busted, which recompiles it and hid the stale bundle.
 */

let tmp: string;
let root: string;
let server: DevServer;

beforeAll(async () => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pletivo-dev-hoisted-")));
  root = path.join(tmp, "project");
  fs.mkdirSync(path.join(root, "src/pages"), { recursive: true });
  fs.mkdirSync(path.join(root, "src/scripts"));
  fs.mkdirSync(path.join(root, "src/components"));
  fs.writeFileSync(path.join(root, "tsconfig.json"), JSON.stringify({ compilerOptions: { paths: { "@/*": ["./src/*"] } } }));
  // No `astro/config` import: the project has no node_modules to resolve it from.
  fs.writeFileSync(path.join(root, "astro.config.mjs"), "export default {};\n");
  fs.writeFileSync(
    path.join(root, "src/pages/index.astro"),
    `---
import Widget from "@/components/Widget.astro";
---
<html><body><Widget /></body></html>
`,
  );
  fs.writeFileSync(
    path.join(root, "src/components/Widget.astro"),
    `<p>widget</p>
<script>
  import { MESSAGE } from "../scripts/message.ts";
  console.log(MESSAGE);
</script>
`,
  );
  fs.writeFileSync(path.join(root, "src/scripts/message.ts"), 'export const MESSAGE = "before-edit";\n');
  server = await startDevServer({ cwd: root, args: ["--no-restart"] });
});

afterAll(async () => {
  await server?.stop();
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** Load the page as a reload does and fetch the hoisted bundle it links. */
async function loadHoistedBundle(): Promise<{ src: string; code: string }> {
  const html = await fetch(`${server.url}/`).then((r) => r.text());
  const src = html.match(/<script type="module" src="([^"]*\/_astro\/hoisted-[a-f0-9]+\.js)"><\/script>/)?.[1];
  if (!src) throw new Error(`page links no hoisted bundle:\n${html}`);
  const response = await fetch(new URL(src, server.url));
  expect(response.status).toBe(200);
  return { src, code: await response.text() };
}

function poll(timeoutMs: number): Promise<unknown> {
  return fetch(`${server.url}/__hmr_poll`, { signal: AbortSignal.timeout(timeoutMs) }).then((r) => r.json());
}

/** Rewrite `file` until the server announces the change, so no fixed delay has to cover the watcher. */
async function editAndWaitForHmr(file: string, content: string): Promise<void> {
  let answered = false;
  const first = poll(15_000).finally(() => {
    answered = true;
  });
  while (!answered) {
    fs.writeFileSync(path.join(root, file), content);
    await Promise.race([first.catch(() => {}), Bun.sleep(200)]);
  }
  await first;
  while ((await poll(1_000).catch(() => null)) !== null) {
    // drain the further watcher events of those writes
  }
}

describe("pletivo dev hoisted <script> bundle", () => {
  test("is rebuilt after a module the script imports is edited", async () => {
    const before = await loadHoistedBundle();
    expect(before.code).toContain("before-edit");

    await editAndWaitForHmr("src/scripts/message.ts", 'export const MESSAGE = "after-edit";\n');

    const after = await loadHoistedBundle();
    expect(after.src).toBe(before.src);
    expect(after.code).toContain("after-edit");
    expect(after.code).not.toContain("before-edit");
  });
});
