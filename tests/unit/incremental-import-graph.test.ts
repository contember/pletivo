import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import type { FrameworkCompiler } from "../../packages/core/src/framework-compile/types";
import {
	collectStaticDeps,
	configureImportGraph,
	configureImportGraphCompilers,
	_resetImportGraphForTests,
} from "../../packages/pletivo/src/incremental/import-graph";

let tmp = "";

beforeEach(async () => {
	tmp = await fs.mkdtemp(path.join(os.tmpdir(), "pletivo-graph-"));
	configureImportGraph(tmp);
	configureImportGraphCompilers([]);
	_resetImportGraphForTests();
});

afterEach(async () => {
	await fs.rm(tmp, { recursive: true, force: true });
});

async function write(rel: string, content: string): Promise<string> {
	const abs = path.join(tmp, rel);
	await fs.mkdir(path.dirname(abs), { recursive: true });
	await fs.writeFile(abs, content);
	return abs;
}

describe("collectStaticDeps", () => {
	it("returns just the entry when it has no imports", async () => {
		const entry = await write("a.ts", `export const x = 1;`);
		const deps = await collectStaticDeps(entry);
		expect([...deps]).toEqual([entry]);
	});

	it("walks named relative imports across .ts files", async () => {
		const helper = await write("helper.ts", `export const h = 1;`);
		const entry = await write("entry.ts", `import { h } from "./helper.ts"; export const x = h;`);
		const deps = await collectStaticDeps(entry);
		expect([...deps].sort()).toEqual([entry, helper].sort());
	});

	it("resolves extensionless relative imports against common extensions", async () => {
		const layout = await write("Layout.tsx", `export default () => null;`);
		const entry = await write("page.tsx", `import Layout from "./Layout"; export default () => Layout();`);
		const deps = await collectStaticDeps(entry);
		expect([...deps].sort()).toEqual([entry, layout].sort());
	});

	it("resolves an extensionless import to the file when a directory of that name sits beside it", async () => {
		const block = await write("blocks/Hero.ts", `export const hero = 1;`);
		const registry = await write("blocks.ts", `export { hero } from "./blocks/Hero.ts";`);
		const entry = await write("page.ts", `import { hero } from "./blocks"; export const x = hero;`);
		const deps = await collectStaticDeps(entry);
		expect([...deps].sort()).toEqual([entry, registry, block].sort());
	});

	it("resolves an extensionless import of a directory to its index file", async () => {
		const index = await write("blocks/index.ts", `export const hero = 1;`);
		const entry = await write("page.ts", `import { hero } from "./blocks"; export const x = hero;`);
		const deps = await collectStaticDeps(entry);
		expect([...deps].sort()).toEqual([entry, index].sort());
	});

	it("resolves a .js specifier to its TypeScript source, and .mjs to .mts, as Bun does", async () => {
		const util = await write("util.ts", `import "./helper.mjs"; export const u = 1;`);
		const helper = await write("helper.mts", `export const h = 1;`);
		const entry = await write("page.ts", `import { u } from "./util.js"; export const x = u;`);
		const deps = await collectStaticDeps(entry);
		expect([...deps].sort()).toEqual([entry, util, helper].sort());
	});

	it("resolves a .js specifier to a .mts source when no .ts or .tsx is there", async () => {
		const util = await write("util.mts", `export const u = 1;`);
		const entry = await write("page.ts", `import { u } from "./util.js"; export const x = u;`);
		expect([...(await collectStaticDeps(entry))].sort()).toEqual([entry, util].sort());
	});

	it("takes .tsx before .ts for an extensionless import, in Bun's order", async () => {
		await write("Card.ts", `export const c = 1;`);
		const tsx = await write("Card.tsx", `export const c = 2;`);
		const entry = await write("page.ts", `import { c } from "./Card"; export const x = c;`);
		const deps = await collectStaticDeps(entry);
		expect([...deps].sort()).toEqual([entry, tsx].sort());
	});

	it("resolves an extensionless import to a .json file, as Bun does", async () => {
		const data = await write("data.json", `{"title":"x"}`);
		const entry = await write("page.ts", `import data from "./data"; export const x = data;`);
		const deps = await collectStaticDeps(entry);
		expect([...deps].sort()).toEqual([entry, data].sort());
	});

	it("resolves a directory through its package.json main, which is a dep too", async () => {
		const manifest = await write("lib/package.json", `{"main":"src/main"}`);
		const main = await write("lib/src/main.js", `export const m = 1;`);
		const entry = await write("page.ts", `import { m } from "./lib"; export const x = m;`);
		const deps = await collectStaticDeps(entry);
		expect([...deps].sort()).toEqual([entry, main, manifest].sort());
	});

	it("keeps an extensionless import through a symlink to outside the project at its path inside", async () => {
		const outside = await fs.mkdtemp(path.join(os.tmpdir(), "pletivo-out-"));
		try {
			await fs.writeFile(path.join(outside, "util.ts"), `export const u = 1;`);
			await fs.mkdir(path.join(tmp, "src"), { recursive: true });
			await fs.symlink(outside, path.join(tmp, "src/shared"));
			const entry = await write("src/page.ts", `import { u } from "./shared/util"; export const x = u;`);
			const deps = await collectStaticDeps(entry);
			expect([...deps].sort()).toEqual([entry, path.join(tmp, "src/shared/util.ts")].sort());
		} finally {
			await fs.rm(outside, { recursive: true, force: true });
		}
	});

	it("keeps a tsconfig-alias import through a symlink to outside the project at its path inside", async () => {
		const outside = await fs.mkdtemp(path.join(os.tmpdir(), "pletivo-out-"));
		try {
			await fs.writeFile(path.join(outside, "util.ts"), `export const u = 1;`);
			await fs.mkdir(path.join(tmp, "src"), { recursive: true });
			await fs.symlink(outside, path.join(tmp, "src/shared"));
			await write("tsconfig.base.json", JSON.stringify({ compilerOptions: { paths: { "@/*": ["./src/*"] } } }));
			// JSONC, as tsconfig is: comments and a trailing comma.
			await write("tsconfig.json", `{\n  // the aliases\n  "extends": "./tsconfig.base.json",\n}\n`);
			const entry = await write("src/page.ts", `import { u } from "@/shared/util"; export const x = u;`);
			const deps = await collectStaticDeps(entry);
			expect([...deps].sort()).toEqual([entry, path.join(tmp, "src/shared/util.ts")].sort());
		} finally {
			await fs.rm(outside, { recursive: true, force: true });
		}
	});

	it("resolves a tsconfig alias by the longest matching prefix, then baseUrl", async () => {
		const specific = await write("lib/special/a.ts", `export const a = 1;`);
		const viaBase = await write("root/b.ts", `export const b = 1;`);
		await write(
			"tsconfig.json",
			JSON.stringify({ compilerOptions: { baseUrl: "./root", paths: { "~/*": ["../lib/*"], "~/x/*": ["../lib/special/*"] } } }),
		);
		const entry = await write("page.ts", `import { a } from "~/x/a"; import { b } from "b"; export const x = [a, b];`);
		const deps = await collectStaticDeps(entry);
		expect([...deps].sort()).toEqual([entry, specific, viaBase].sort());
	});

	it("breaks a tsconfig alias prefix tie by the longer suffix, as Bun does", async () => {
		await write("first/foo/end.ts", `export const f = 1;`);
		const second = await write("second/foo.ts", `export const f = 2;`);
		await write("tsconfig.json", JSON.stringify({ compilerOptions: { paths: { "@/*": ["./first/*"], "@/*/end": ["./second/*"] } } }));
		const entry = await write("page.ts", `import { f } from "@/foo/end"; export const x = f;`);
		expect([...(await collectStaticDeps(entry))].sort()).toEqual([entry, second].sort());
	});

	it("falls back to baseUrl after an exact tsconfig alias that names no file", async () => {
		const viaBase = await write("root/lib.ts", `export const l = 1;`);
		await write("tsconfig.json", JSON.stringify({ compilerOptions: { baseUrl: "./root", paths: { lib: ["./missing/lib"] } } }));
		const entry = await write("page.ts", `import { l } from "lib"; export const x = l;`);
		expect([...(await collectStaticDeps(entry))].sort()).toEqual([entry, viaBase].sort());
	});

	it("resolves a directory to index.mjs or index.cjs", async () => {
		const esm = await write("esm/index.mjs", `export const e = 1;`);
		const cjs = await write("cjs/index.cjs", `module.exports = 1;`);
		const entry = await write("page.ts", `import { e } from "./esm"; import c from "./cjs"; export const x = [e, c];`);
		const deps = await collectStaticDeps(entry);
		expect([...deps].sort()).toEqual([entry, esm, cjs].sort());
	});

	it("walks .astro files (transformed via @astrojs/compiler)", async () => {
		const dep = await write("Heading.astro", `<h1>hi</h1>`);
		const entry = await write("Page.astro", `---\nimport Heading from "./Heading.astro";\n---\n<Heading />`);
		const deps = await collectStaticDeps(entry);
		expect(deps.has(dep)).toBe(true);
	});

	it("lists what an .astro <style> names through url(), a file not there yet included", async () => {
		const bg = await write("img/bg.svg", `<svg/>`);
		const entry = await write(
			"Page.astro",
			`<p class="a">a</p>\n<style>.a { background: url(./img/bg.svg); } .b { background: url(./img/later.svg#i); }</style>\n`,
		);
		const deps = await collectStaticDeps(entry);
		expect([...deps].sort()).toEqual([entry, bg, path.join(tmp, "img/later.svg")].sort());
	});

	it("walks transitive imports across multiple hops", async () => {
		const grandchild = await write("c.ts", `export const c = 3;`);
		const child = await write("b.ts", `import { c } from "./c.ts"; export const b = c;`);
		const entry = await write("a.ts", `import { b } from "./b.ts"; export const a = b;`);
		const deps = await collectStaticDeps(entry);
		expect([...deps].sort()).toEqual([entry, child, grandchild].sort());
	});

	it("survives cycles without infinite loops", async () => {
		const a = path.join(tmp, "a.ts");
		const b = path.join(tmp, "b.ts");
		await fs.writeFile(a, `import "./b.ts"; export const v = 1;`);
		await fs.writeFile(b, `import "./a.ts"; export const w = 2;`);
		const deps = await collectStaticDeps(a);
		expect([...deps].sort()).toEqual([a, b].sort());
	});

	it("skips node_modules entries", async () => {
		const nm = await write("node_modules/pkg/index.js", `export const x = 1;`);
		const entry = await write("page.ts", `import "pkg"; export const y = 1;`);
		// Bun.resolveSync may or may not find the package depending on env;
		// the test asserts the negative — node_modules paths are excluded
		// even if Bun does resolve them.
		const deps = await collectStaticDeps(entry);
		for (const d of deps) expect(d.includes("/node_modules/")).toBe(false);
		void nm;
	});

	it("skips virtual/built-in specifiers (astro:content, node:fs, …)", async () => {
		const entry = await write(
			"page.ts",
			`import "astro:content"; import "node:fs"; import "bun:test"; export const x = 1;`,
		);
		const deps = await collectStaticDeps(entry);
		expect([...deps]).toEqual([entry]);
	});

	it("ignores paths outside the configured project root", async () => {
		const outside = await fs.mkdtemp(path.join(os.tmpdir(), "pletivo-out-"));
		try {
			const external = path.join(outside, "ext.ts");
			await fs.writeFile(external, `export const e = 1;`);
			const entry = await write("page.ts", `import "${external}"; export const x = 1;`);
			const deps = await collectStaticDeps(entry);
			expect(deps.has(external)).toBe(false);
		} finally {
			await fs.rm(outside, { recursive: true, force: true });
		}
	});

	describe("a file only a framework compiler reads", () => {
		// Stands in for Svelte's: its server module keeps the component's own `<script>` imports.
		const scriptCompiler: FrameworkCompiler = {
			framework: "Test",
			extensions: [".comp"],
			async compile({ source }) {
				if (source.includes("BROKEN")) throw new Error("syntax error");
				const script = source.match(/<script>([\s\S]*?)<\/script>/)?.[1] ?? "";
				return { code: `${script}\nexport default {};`, loader: "ts", css: null };
			},
		};

		it("is walked through its compiled module", async () => {
			const css = await write("child.css", `.c{}`);
			const child = await write("Child.comp", `<script>import "./child.css";</script><p>c</p>`);
			const parent = await write("Parent.comp", `<script>import Child from "./Child.comp";</script><Child />`);
			const entry = await write("page.ts", `export const load = () => import("./Parent.comp");`);
			configureImportGraphCompilers([scriptCompiler]);
			const deps = await collectStaticDeps(entry);
			expect([...deps].sort()).toEqual([entry, parent, child, css].sort());
		});

		it("adds no dependency of its own without a compiler, or when it does not compile", async () => {
			const child = await write("Child.comp", `<script>import "./other.ts";</script>`);
			await write("other.ts", `export const o = 1;`);
			const onlyBroken = await write("only-broken.ts", `export const b = 1;`);
			const broken = await write("Broken.comp", `<script>import "./only-broken.ts"; BROKEN</script>`);
			const entry = await write("page.ts", `import "./Child.comp"; import "./Broken.comp";`);
			expect([...(await collectStaticDeps(entry))].sort()).toEqual([entry, child, broken].sort());

			_resetImportGraphForTests();
			configureImportGraphCompilers([scriptCompiler]);
			const deps = await collectStaticDeps(entry);
			expect(deps.has(path.join(tmp, "other.ts"))).toBe(true);
			expect(deps.has(broken)).toBe(true);
			expect(deps.has(onlyBroken)).toBe(false);
		});
	});

	it("returns just the entry when the file is unreadable", async () => {
		const ghost = path.join(tmp, "ghost.ts");
		// Don't create — collectStaticDeps must not throw.
		const deps = await collectStaticDeps(ghost);
		expect([...deps]).toEqual([ghost]);
	});
});
