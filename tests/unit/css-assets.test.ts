import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { configureCssAssets, rewriteCssAssetUrls, rewriteSourceCssAssetUrls } from "../../packages/pletivo/src/css-assets";
import { devAssetUrl } from "../../packages/pletivo/src/url-asset";

afterEach(() => configureCssAssets(null));

describe("rewriteCssAssetUrls", () => {
  test("rewrites a real url() and writes no file for one in a comment or a string", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pletivo-css-assets-"));
    try {
      const big = "x".repeat(5000);
      await fs.writeFile(path.join(dir, "big.svg"), big);
      await fs.writeFile(path.join(dir, "commented.svg"), big);
      await fs.writeFile(path.join(dir, "quoted.svg"), big);
      const outDir = path.join(dir, "out");
      const options = { outDir, publicPath: "/assets/" };
      configureCssAssets(options);

      const css =
        "/* was url(./commented.svg) */\n" +
        '.a { background: url(./big.svg); content: "url(./quoted.svg)"; }\n';
      const rewritten = await rewriteCssAssetUrls(path.join(dir, "site.css"), css, options);

      const hasher = new Bun.CryptoHasher("md5");
      hasher.update(big);
      const name = `big.${hasher.digest("hex").slice(0, 8)}.svg`;
      expect(rewritten).toBe(
        "/* was url(./commented.svg) */\n" +
          `.a { background: url("https://pletivo-asset-placeholder.invalid/assets/${name}"); content: "url(./quoted.svg)"; }\n`,
      );
      expect(await fs.readdir(outDir)).toEqual([name]);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe("a #fragment reference", () => {
  const small = '<svg xmlns="http://www.w3.org/2000/svg"><symbol id="i"/></svg>';

  async function rewrite(css: string): Promise<{ rewritten: string; files: string[]; name: string }> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pletivo-css-assets-"));
    try {
      await fs.writeFile(path.join(dir, "icons.svg"), small);
      const outDir = path.join(dir, "out");
      const options = { outDir, publicPath: "/assets/" };
      configureCssAssets(options);
      const rewritten = await rewriteCssAssetUrls(path.join(dir, "site.css"), css, options);
      const files = await fs.readdir(outDir).catch(() => []);
      const hasher = new Bun.CryptoHasher("md5");
      hasher.update(small);
      return { rewritten, files, name: `icons.${hasher.digest("hex").slice(0, 8)}.svg` };
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }

  test("is a file even after the same small target was left inline", async () => {
    const { rewritten, files, name } = await rewrite(".a { background: url(./icons.svg); }\n.b { mask: url(./icons.svg#i); }\n");
    expect(rewritten).toBe(
      ".a { background: url(./icons.svg); }\n" +
        `.b { mask: url("https://pletivo-asset-placeholder.invalid/assets/${name}#i"); }\n`,
    );
    expect(files).toEqual([name]);
  });

  test("is a file after a query too, keeping both", async () => {
    const { rewritten, name } = await rewrite(".b { mask: url(./icons.svg?v=2#i); }\n");
    expect(rewritten).toBe(`.b { mask: url("https://pletivo-asset-placeholder.invalid/assets/${name}?v=2#i"); }\n`);
  });

  test("leaves a small non-SVG target inline, as Vite does: a font's ?#iefix", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pletivo-css-assets-"));
    try {
      await fs.writeFile(path.join(dir, "f.eot"), "eot");
      const options = { outDir: path.join(dir, "out"), publicPath: "/assets/" };
      configureCssAssets(options);
      const css = "@font-face { src: url(./f.eot?#iefix); }";
      expect(await rewriteCssAssetUrls(path.join(dir, "site.css"), css, options)).toBe(css);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test("does not turn a later plain reference to the same small target into a file", async () => {
    const { rewritten, name } = await rewrite(".b { mask: url(./icons.svg#i); }\n.a { background: url(./icons.svg); }\n");
    expect(rewritten).toBe(
      `.b { mask: url("https://pletivo-asset-placeholder.invalid/assets/${name}#i"); }\n` +
        ".a { background: url(./icons.svg); }\n",
    );
  });
});

describe("rewriteSourceCssAssetUrls", () => {
  test("leaves CSS alone until a build or the dev server sets up asset output", async () => {
    // A component compiled before the build configures must not get a dev URL baked into its page.
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pletivo-css-assets-"));
    try {
      await fs.writeFile(path.join(dir, "bg.svg"), "<svg/>");
      const css = ".a { background: url(./bg.svg); }";
      expect(await rewriteSourceCssAssetUrls(path.join(dir, "C.astro"), css)).toBe(css);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe("devAssetUrl", () => {
  test("encodes the path, so the dev route reads back the same file", () => {
    const file = "/site/src/a+b&c #1%.svg";
    const url = new URL(devAssetUrl(file), "http://localhost");
    expect(url.searchParams.get("f")).toBe(file);
    // Under whatever base another test file left set: the module keeps one per process.
    expect(decodeURIComponent(url.pathname)).toEndWith("/@asset/a+b&c #1%.svg");
  });
});
