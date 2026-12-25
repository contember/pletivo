import { describe, expect, test } from "bun:test";
import {
  BROWSER_CONDITIONS,
  PackageImportError,
  resolvePackageImport,
  WORKER_CONDITIONS,
} from "@pletivo/core/package-imports";

function resolve(imports: unknown, specifier: string, conditions = WORKER_CONDITIONS): string {
  const target = resolvePackageImport({ imports }, specifier, conditions);
  return target.kind === "file" ? target.path : `package ${target.specifier}`;
}

function refusal(imports: unknown, specifier: string): string {
  try {
    resolvePackageImport({ imports }, specifier, WORKER_CONDITIONS);
  } catch (error) {
    if (error instanceof PackageImportError) return error.message;
    throw error;
  }
  throw new Error(`${specifier} resolved`);
}

// Expected values follow Node's PACKAGE_IMPORTS_RESOLVE, unless a test says otherwise.
describe("resolvePackageImport", () => {
  test("an exact key wins over a pattern", () => {
    const imports = { "#lib/*": "./lib/*.js", "#lib/a": "./exact.js" };
    expect(resolve(imports, "#lib/a")).toBe("./exact.js");
    expect(resolve(imports, "#lib/b")).toBe("./lib/b.js");
  });

  test("the pattern with the longest prefix wins, whatever the order, and every * is replaced", () => {
    const imports = { "#*": "./any/*.js", "#lib/deep/*": "./deep/*/*.js", "#lib/*": "./lib/*.js", "#lib/*.css": "./css/*.css" };
    expect(resolve(imports, "#lib/deep/x")).toBe("./deep/x/x.js");
    expect(resolve(imports, "#lib/x/y")).toBe("./lib/x/y.js");
    // Same prefix: the longer key.
    expect(resolve(imports, "#lib/x.css")).toBe("./css/x.css");
    expect(resolve(imports, "#other")).toBe("./any/other.js");
  });

  test("a * is replaced as text, not as a replacement pattern", () => {
    expect(resolve({ "#lib/*": "./lib/*.js" }, "#lib/$&")).toBe("./lib/$&.js");
  });

  test("a pattern needs something for its *", () => {
    expect(refusal({ "#lib/*": "./lib/*.js" }, "#lib/")).toContain("does not define it");
  });

  test("the best match is final: null excludes what a shorter pattern would answer", () => {
    const imports = { "#lib/*": "./lib/*.js", "#lib/private/*": null };
    expect(refusal(imports, "#lib/private/x")).toContain('"#lib/private/*"');
  });

  test("conditions are tried in the map's order, nested ones falling through to the next", () => {
    expect(resolve({ "#x": { default: "./default.js", workerd: "./workerd.js" } }, "#x")).toBe("./default.js");
    expect(resolve({ "#x": { node: "./node.js", workerd: { require: "./cjs.js" }, default: "./default.js" } }, "#x")).toBe("./default.js");
    expect(resolve({ "#x": { workerd: "./workerd.js", browser: "./browser.js" } }, "#x", BROWSER_CONDITIONS)).toBe("./browser.js");
    expect(refusal({ "#x": { workerd: null, default: "./default.js" } }, "#x")).toContain("no target");
    expect(refusal({ "#x": { node: "./node.js" } }, "#x")).toContain("no target for conditions workerd");
  });

  test("Astro's own map (7.2.3 to 7.5.3) follows default, not types", () => {
    const imports = {
      "#astro-internal/ambient-manifest": {
        types: "./src/core/manifest/ambient-source.ts",
        default: "./dist/core/manifest/ambient-source.js",
      },
    };
    expect(resolve(imports, "#astro-internal/ambient-manifest")).toBe("./dist/core/manifest/ambient-source.js");
  });

  test("an array gives its first usable target", () => {
    expect(resolve({ "#x": ["../outside.js", { node: "./node.js" }, "./x.js"] }, "#x")).toBe("./x.js");
    expect(refusal({ "#x": ["../outside.js"] }, "#x")).toContain("invalid target");
  });

  test("a bare target is another package", () => {
    expect(resolve({ "#dep/*": "@scope/dep/*" }, "#dep/x")).toBe("package @scope/dep/x");
  });

  test("refuses a target outside the package, a URL and another # import", () => {
    for (const target of ["../x.js", "/x.js", "./../x.js", "./a/%2e%2E/x.js", "./node_modules/dep/x.js", "node:fs", "https://example.com/x.js", "#y", "", 1]) {
      expect(refusal({ "#x": target }, "#x")).toContain("invalid target");
    }
    expect(refusal({ "#lib/*": "./lib/*" }, "#lib/../../x.js")).toContain("invalid target");
  });

  // Vite, not Node: the query is no part of the key.
  test("keeps a query on a file target", () => {
    expect(resolve({ "#x": "./x.txt", "#lib/*": "./lib/*" }, "#x?raw")).toBe("./x.txt?raw");
    expect(resolve({ "#x": "./x.txt", "#lib/*": "./lib/*" }, "#lib/a.svg?url")).toBe("./lib/a.svg?url");
  });

  test("a specifier ending in a slash names nothing", () => {
    expect(refusal({ "#lib/*": "./lib/*", "#dir/": "./dir/" }, "#lib/foo/")).toContain("does not define it");
    expect(refusal({ "#lib/*": "./lib/*", "#dir/": "./dir/" }, "#dir/")).toContain("does not define it");
  });

  test("names what is missing", () => {
    expect(refusal(undefined, "#x")).toContain('no "imports"');
    expect(refusal({}, "#x")).toContain("does not define it");
    expect(refusal({ "#toString": "./x.js" }, "#constructor")).toContain("does not define it");
  });
});
