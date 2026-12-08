import { describe, expect, test } from "bun:test";
import path from "node:path";
import { inlineCssImports, type CssImportHost } from "@pletivo/core/css-inline-imports";

/** Files by absolute path; relative specifiers only, as the hosts resolve the common case. */
function hostOf(files: Record<string, string>): CssImportHost {
  return {
    resolve: async (specifier, importer) => {
      if (/^(?:[a-z]+:|\/)/i.test(specifier)) return null;
      const file = path.posix.resolve(path.posix.dirname(importer), specifier);
      return Object.hasOwn(files, file) ? file : null;
    },
    read: async (file) => (Object.hasOwn(files, file) ? files[file] : null),
  };
}

const PAGE = "/p/src/pages/index.astro";

describe("inlineCssImports", () => {
  test("inlines a relative @import in place, recursively, and lists every file read", async () => {
    const host = hostOf({
      "/p/src/styles/a.css": `@import "./b.css";\n.a{color:red}`,
      "/p/src/styles/b.css": ".b{color:blue}",
    });
    const result = await inlineCssImports(`@import "../styles/a.css";\nh1{margin:0}`, PAGE, host);
    expect(result.css).toBe(".b{color:blue}\n.a{color:red}\nh1{margin:0}");
    expect(result.files).toEqual(["/p/src/styles/a.css", "/p/src/styles/b.css"]);
  });

  test("wraps a conditional import as postcss-import does: @media, then @supports, then @layer", async () => {
    const host = hostOf({ "/p/src/pages/x.css": ".x{color:red}" });
    const media = await inlineCssImports(`@import url("./x.css") print;`, PAGE, host);
    expect(media.css).toBe("@media print {\n.x{color:red}\n}");
    const all = await inlineCssImports(`@import "./x.css" layer(base) supports(display: grid) screen;`, PAGE, host);
    expect(all.css).toBe("@media screen {\n@supports (display: grid) {\n@layer base {\n.x{color:red}\n}\n}\n}");
    const anonymous = await inlineCssImports(`@import "./x.css" layer;`, PAGE, host);
    expect(anonymous.css).toBe("@layer {\n.x{color:red}\n}");
  });

  test("keeps a URL import and one that names no file as written, at the top", async () => {
    const host = hostOf({ "/p/src/pages/x.css": ".x{color:red}" });
    const result = await inlineCssImports(
      `@import "./x.css";\n@import "https://example.com/a.css";\n@import "./missing.css";\nh1{margin:0}`,
      PAGE,
      host,
    );
    expect(result.css).toBe(`@import "https://example.com/a.css";\n@import "./missing.css";\n.x{color:red}\n\n\nh1{margin:0}`);
  });

  test("inlines a file imported twice under the same conditions once, and drops an import cycle", async () => {
    const host = hostOf({
      "/p/src/pages/a.css": `@import "./b.css";\n.a{}`,
      "/p/src/pages/b.css": `@import "./a.css";\n.b{}`,
    });
    const result = await inlineCssImports(`@import "./a.css";\n@import "./a.css";\n@import "./a.css" print;`, PAGE, host);
    expect(result.css).toBe("\n.b{}\n.a{}\n\n@media print {\n\n.b{}\n.a{}\n}");
  });

  test("inlines a file reached at two depths once, where it is first reached, as postcss-import does", async () => {
    const host = hostOf({
      "/p/src/pages/a.css": ".x{color:red}",
      "/p/src/pages/b.css": `@import "./a.css";\n.x{color:blue}`,
    });
    const result = await inlineCssImports(`@import "./b.css";\n@import "./a.css";`, PAGE, host);
    // Vite gives a, b: blue wins. A second copy of a after b would make it red.
    expect(result.css).toBe(".x{color:red}\n.x{color:blue}\n");
  });

  test("skips a file with the text of one inlined before under the same conditions, as postcss-import does", async () => {
    const host = hostOf({
      "/p/src/pages/a.css": ".x{color:red}",
      "/p/src/pages/b.css": ".x{color:blue}",
      "/p/src/pages/copy.css": ".x{color:red}",
    });
    const result = await inlineCssImports(
      `@import "./a.css";\n@import "./b.css";\n@import "./copy.css";\n@import "./copy.css" print;`,
      PAGE,
      host,
    );
    // Vite gives a, b: blue wins. The copy after b would make it red.
    expect(result.css).toBe(".x{color:red}\n.x{color:blue}\n\n@media print {\n.x{color:red}\n}");
    // Still read, so the block changes when the copy does.
    expect(result.files).toEqual(["/p/src/pages/a.css", "/p/src/pages/b.css", "/p/src/pages/copy.css"]);
  });

  test("inlines again a file with the text of one before when that text has an @import", async () => {
    const host = hostOf({
      "/p/src/pages/one/a.css": `@import "./x.css";`,
      "/p/src/pages/one/x.css": ".one{}",
      "/p/src/pages/two/a.css": `@import "./x.css";`,
      "/p/src/pages/two/x.css": ".two{}",
    });
    const result = await inlineCssImports(`@import "./one/a.css";\n@import "./two/a.css";`, PAGE, host);
    expect(result.css).toBe(".one{}\n.two{}");
  });

  test("inlines again a file with the text of one before when that text has an @import after a rule", async () => {
    const host = hostOf({
      "/p/src/pages/a.css": `.a{}\n@import "./late.css";`,
      "/p/src/pages/copy.css": `.a{}\n@import "./late.css";`,
    });
    const result = await inlineCssImports(`@import "./a.css";\n@import "./copy.css";`, PAGE, host);
    // postcss-import keys the skip on any top-level @import, not only the leading ones.
    expect(result.css).toBe(`.a{}\n@import "./late.css";\n.a{}\n@import "./late.css";`);
  });

  test("stops at a @layer statement after the first @import, as the browser does", async () => {
    const host = hostOf({ "/p/src/pages/a.css": ".a{}", "/p/src/pages/b.css": ".b{}" });
    const result = await inlineCssImports(`@import "./a.css";\n@layer x;\n@import "./b.css";`, PAGE, host);
    expect(result.css).toBe(`.a{}\n@layer x;\n@import "./b.css";`);
  });

  test("inlines only the @imports before the first rule; a later one, or one inside a block, stays", async () => {
    const host = hostOf({ "/p/src/pages/e.css": ".e{}", "/p/src/pages/f.css": ".f{}" });
    const later = `@layer base;\n/* c */ @import "./e.css";\nh1{margin:0}\n@import "./f.css";\n@media print{@import "./f.css";}`;
    const result = await inlineCssImports(later, PAGE, host);
    expect(result.css).toBe(`@layer base;\n/* c */ .e{}\nh1{margin:0}\n@import "./f.css";\n@media print{@import "./f.css";}`);
    expect(result.files).toEqual(["/p/src/pages/e.css"]);
  });

  test("keeps the conditions of the imports that led to a URL import it hoists", async () => {
    const host = hostOf({
      "/p/src/pages/c.css": `@import "https://example.com/r.css" screen;\n.c{}`,
      "/p/src/pages/d.css": `@import "./c.css" layer(x) supports(display: grid);`,
    });
    const result = await inlineCssImports(`@import "./d.css" print;`, PAGE, host);
    // Nested as postcss-import does: `print and screen` in one list is no valid media query.
    const inner = `@import "https://example.com/r.css" screen;`;
    const middle = `@import url("data:text/css;base64,${btoa(inner)}") layer(x) supports(display: grid);`;
    expect(result.css.split("\n")[0]).toBe(`@import url("data:text/css;base64,${btoa(middle)}") print;`);
  });

  test("rebases an imported file's relative url()s onto the component, and drops its @charset", async () => {
    const host = hostOf({
      "/p/styles/theme/a.css": `@charset "utf-8";\n.a{background:url(./img/a.svg#i)}\n.b{background:url("/abs.svg")}\n.c{background:url(data:image/png;base64,AA)}`,
    });
    const result = await inlineCssImports(`@import "../../styles/theme/a.css";`, PAGE, host);
    expect(result.css).toBe(
      `\n.a{background:url("../../styles/theme/img/a.svg#i")}\n.b{background:url("/abs.svg")}\n.c{background:url(data:image/png;base64,AA)}`,
    );
  });

  test("returns a block without imports as it is, without reading anything", async () => {
    const css = `@charset "utf-8";\n.a{background:url(./x.svg)}`;
    const result = await inlineCssImports(css, PAGE, {
      resolve: async () => {
        throw new Error("resolved");
      },
      read: async () => {
        throw new Error("read");
      },
    });
    expect(result).toEqual({ css, files: [] });
  });
});
