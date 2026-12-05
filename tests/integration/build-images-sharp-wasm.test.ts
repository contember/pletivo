import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { processImages, setSharpResolveBase } from "../../packages/pletivo/src/image";

/**
 * The build resizes images through the same sharp loader as dev, so it must refuse sharp's
 * WebAssembly build too: under Bun its first call blocks the process. The stand-in here records
 * a call and throws instead of blocking, so a regression fails this test rather than hanging it.
 */

const png = fs.readFileSync(path.resolve(import.meta.dir, "../fixture-image/src/assets/test.png"));
const CALLED = "__pletivoWasmSharpCalled";

let tmp: string;

beforeAll(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pletivo-build-sharp-wasm-")));
  fs.mkdirSync(path.join(tmp, "node_modules/sharp"), { recursive: true });
  fs.writeFileSync(
    path.join(tmp, "node_modules/sharp/package.json"),
    JSON.stringify({ name: "sharp", version: "0.0.0-wasm-stand-in", main: "index.js" }),
  );
  fs.writeFileSync(
    path.join(tmp, "node_modules/sharp/index.js"),
    `function sharp() { globalThis.${CALLED} = true; throw new Error("WebAssembly sharp was called"); }
sharp.versions = { emscripten: "0.0.0", vips: "0.0.0", sharp: "0.0.0" };
module.exports = sharp;
`,
  );
  fs.writeFileSync(path.join(tmp, "test.png"), png);
});

afterEach(() => {
  // Back to resolving from the repo, as the other image tests expect.
  setSharpResolveBase(process.cwd());
});

afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("processImages with sharp's WebAssembly build", () => {
  test("copies the original without calling sharp and says why", async () => {
    setSharpResolveBase(tmp);
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const distDir = path.join(tmp, "dist");
      const count = await processImages(
        new Map([
          [
            "_astro/test.10x10.webp",
            {
              sourcePath: path.join(tmp, "test.png"),
              outputPath: "_astro/test.10x10.webp",
              width: 10,
              height: 10,
              format: "webp",
              processing: "transform",
            },
          ],
        ]),
        distDir,
      );
      expect(count).toBe(1);
      expect(Reflect.get(globalThis, CALLED)).toBeUndefined();
      expect(fs.readFileSync(path.join(distDir, "_astro/test.10x10.webp")).equals(png)).toBe(true);
      const warnings = warn.mock.calls.map((args) => String(args[0])).join("\n");
      expect(warnings).toContain("the sharp found is its WebAssembly build");
      expect(warnings).toContain("bun add sharp");
    } finally {
      warn.mockRestore();
    }
  });
});
