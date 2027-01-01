import { describe, expect, test } from "bun:test";
import { parseYamlObject } from "@pletivo/core/content/markdown";
import { markdownModule } from "@pletivo/core/content/markdown-module";

const REFUSED = "YAML aliases expand the document by more than 100000 characters";

/** Each level repeats the one below ten times: 11 characters, then ten times more per level. */
function nestedAliases(levels: number): string {
  let yaml = 'l0: &l0 "xxxxxxxxxx"\n';
  for (let level = 1; level <= levels; level++) {
    yaml += `l${level}: &l${level} [${Array(10).fill(`*l${level - 1}`).join(", ")}]\n`;
  }
  return yaml;
}

function moduleOf(yaml: string): string {
  return markdownModule({
    source: `---\n${yaml}---\n\nBody.\n`,
    file: "src/pages/nested.md",
    label: "src/pages/nested.md",
    root: "",
    base: "/",
    runtime: "./runtime.js",
    markdown: "./markdown.js",
  });
}

describe("YAML aliases", () => {
  test("nested ones are refused before the page's module is written, naming the page", () => {
    expect(() => moduleOf(nestedAliases(7))).toThrow(`src/pages/nested.md: invalid frontmatter: ${REFUSED}`);
  });

  test("a long value repeated without nesting is refused too", () => {
    const yaml = `long: &long "${"x".repeat(10_000)}"\nlist: [${Array(2_000).fill("*long").join(", ")}]\n`;
    expect(() => parseYamlObject(yaml)).toThrow(REFUSED);
  });

  test("one that contains itself is refused", () => {
    expect(() => parseYamlObject("loop: &loop [*loop]\n")).toThrow(REFUSED);
  });

  test("ordinary ones are kept: shared values, merged defaults, three levels", () => {
    expect(parseYamlObject("base: &base { host: a, port: 1 }\ndev: { <<: *base, port: 2 }\nsame: *base\n")).toEqual({
      base: { host: "a", port: 1 },
      dev: { host: "a", port: 2 },
      same: { host: "a", port: 1 },
    });
    expect(moduleOf(nestedAliases(3)).length).toBeLessThan(20_000);
  });

  test("a large file without aliases is never refused", () => {
    const yaml = Array.from({ length: 50_000 }, (_, index) => `k${index}: "value ${index}"\n`).join("");
    expect(Object.keys(parseYamlObject(yaml))).toHaveLength(50_000);
  });
});
