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

  test("a tag without a value is not taken for an alias", () => {
    expect(parseYamlObject("a: !!map\nb: &b !!seq\nc: *b\n")).toEqual({ a: {}, b: [], c: [] });
  });

  test("a large file without aliases is never refused", () => {
    const yaml = Array.from({ length: 50_000 }, (_, index) => `k${index}: "value ${index}"\n`).join("");
    expect(Object.keys(parseYamlObject(yaml))).toHaveLength(50_000);
  });

  // js-yaml writes a date used as a key as `String(date)`, six times its length in the file.
  test("nor is one whose keys are dates, a stray asterisk in it or not", () => {
    const day = (index: number) => new Date(Date.UTC(2015, 0, 1 + index)).toISOString().slice(0, 10);
    const rates = Array.from({ length: 5_000 }, (_, index) => `${day(index)}: 24.5\n`).join("");
    expect(Object.keys(parseYamlObject(rates))).toHaveLength(5_000);
    expect(Object.keys(parseYamlObject(`note: "*** daily"\n${rates}`))).toHaveLength(5_001);
    const weeks = Array.from({ length: 5_000 }, (_, index) => `? [${day(index)}, ${day(index + 6)}]\n: 24.5\n`).join("");
    expect(Object.keys(parseYamlObject(`note: "*** weekly"\n${weeks}`))).toHaveLength(5_001);
  });

  test("repeated keys count, merged or aliased", () => {
    const key = (index: number) => `"${index}${"\\x01".repeat(97)}"`;
    const keys = Array.from({ length: 10 }, (_, index) => `${key(index)}: 1`).join(", ");
    expect(() => parseYamlObject(`b: &b {${keys}}\nl: [${Array(900).fill("{<<: *b}").join(", ")}]\n`)).toThrow(REFUSED);
    expect(() => parseYamlObject(`k: &k ${key(0)}\nl: [${Array(2_000).fill("{*k : 1}").join(", ")}]\n`)).toThrow(REFUSED);
  });

  test("a long comment does not pay for repeated strings", () => {
    const yaml = `# ${"x".repeat(1_000_000)}\ns: &s ${"y".repeat(1_000)}\nl: [${Array(200).fill("*s").join(", ")}]\n`;
    expect(() => parseYamlObject(yaml)).toThrow(REFUSED);
  });

  test("each alias counts once, as a block value, a list item or a key", () => {
    const text = "x".repeat(9_000);
    const block = `s: &s ${text}\n${Array.from({ length: 5 }, (_, index) => `v${index}: *s\n`).join("")}l:\n${"  - *s\n".repeat(5)}`;
    expect(parseYamlObject(block).l).toHaveLength(5);
    expect(() => parseYamlObject(`${block}m:\n${"  - *s\n".repeat(2)}`)).toThrow(REFUSED);
  });

  test("dates, numbers and binary values count as long as they are written", () => {
    const levels = (value: string) => nestedAliases(4).replace('"xxxxxxxxxx"', value);
    for (const value of ["2020-01-01", "1e20", `!!binary ${"AAAA".repeat(50)}`]) expect(() => parseYamlObject(levels(value))).toThrow(REFUSED);
  });
});
