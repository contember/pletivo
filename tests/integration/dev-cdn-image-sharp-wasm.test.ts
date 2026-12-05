import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startDevServer, type DevServer } from "../support/dev-server";

/**
 * Where no node_modules exists above a project, Bun auto-installs sharp's WebAssembly build, and
 * under Bun its first call never returns and blocks the whole process. The project here carries a
 * stand-in with the same signature (`versions.emscripten`) and the same blocking first call, so the
 * test does not depend on the network or on what sits above the temp directory.
 */

const png = fs.readFileSync(path.resolve(import.meta.dir, "../fixture-image/src/assets/test.png"));

let tmp: string;
let root: string;
let server: DevServer;

beforeAll(async () => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pletivo-dev-sharp-wasm-")));
  root = path.join(tmp, "project");
  fs.mkdirSync(path.join(root, "src/pages"), { recursive: true });
  fs.mkdirSync(path.join(root, "public"));
  fs.mkdirSync(path.join(root, "node_modules/sharp"), { recursive: true });
  fs.writeFileSync(path.join(root, "astro.config.mjs"), "export default {};\n");
  fs.writeFileSync(path.join(root, "src/pages/index.astro"), "<html><body>home</body></html>\n");
  fs.writeFileSync(path.join(root, "public/real.png"), png);
  fs.writeFileSync(
    path.join(root, "node_modules/sharp/package.json"),
    JSON.stringify({ name: "sharp", version: "0.0.0-wasm-stand-in", main: "index.js" }),
  );
  fs.writeFileSync(
    path.join(root, "node_modules/sharp/index.js"),
    `function sharp() { for (;;) {} }
sharp.versions = { emscripten: "0.0.0", vips: "0.0.0", sharp: "0.0.0" };
module.exports = sharp;
`,
  );
  server = await startDevServer({ cwd: root, args: ["--no-restart"] });
});

afterAll(async () => {
  await server?.stop();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("pletivo dev /cdn-cgi/image with sharp's WebAssembly build", () => {
  test("answers within a bounded time and says why it did not resize", async () => {
    const started = performance.now();
    const response = await fetch(`${server.url}/cdn-cgi/image/width=10/real.png`, {
      signal: AbortSignal.timeout(4_000),
    });
    expect(response.status).toBe(200);
    expect(Buffer.from(await response.arrayBuffer()).equals(png)).toBe(true);
    expect(performance.now() - started).toBeLessThan(4_000);
    expect(server.output()).toContain("the sharp found is its WebAssembly build");
    expect(server.output()).toContain("bun add sharp");
  }, 15_000);

  test("the server keeps answering", async () => {
    const response = await fetch(`${server.url}/`, { signal: AbortSignal.timeout(4_000) });
    expect(response.status).toBe(200);
  }, 15_000);
});
