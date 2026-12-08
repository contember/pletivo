import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

// Spawns full `pletivo build` subprocesses; give them room under CI load.
setDefaultTimeout(30_000);

/**
 * Real-process test: each `pletivo build` invocation is a fresh Bun
 * process, which is the only way to exercise the actual incremental
 * flow end-to-end. Tests that call `build()` directly in-process can't
 * verify "edit file → re-render with new content" because Bun's
 * module cache hangs on to the first-loaded page module.
 */

const cliPath = path.resolve(import.meta.dir, "../../packages/pletivo/src/cli.ts");

let projectRoot = "";

beforeEach(async () => {
	projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "pletivo-inc-e2e-"));
	// Minimal project — plain function components returning {__html},
	// avoids needing a tsconfig with the pletivo JSX paths.
	await write("src/components/Layout.ts", `
		export default function Layout(opts: { title: string; body: string }) {
			return { __html: '<!DOCTYPE html><html><head><title>' + opts.title + '</title></head><body><main>' + opts.body + '</main></body></html>' };
		}
	`);
	await write("src/pages/index.ts", `
		import Layout from "../components/Layout";
		export default function Home() {
			return Layout({ title: "Home", body: "<h1>Home v1</h1>" });
		}
	`);
	await write("src/pages/about.ts", `
		import Layout from "../components/Layout";
		export default function About() {
			return Layout({ title: "About", body: "<h1>About v1</h1>" });
		}
	`);
});

afterEach(async () => {
	await fs.rm(projectRoot, { recursive: true, force: true });
});

async function write(rel: string, content: string): Promise<void> {
	const abs = path.join(projectRoot, rel);
	await fs.mkdir(path.dirname(abs), { recursive: true });
	await fs.writeFile(abs, content);
}

function runBuild(args: string[] = []): { stdout: string; stderr: string; status: number } {
	// Incremental is opt-in; these tests exercise the cache flow, so pass it always.
	const result = spawnSync("bun", ["run", cliPath, "build", "--incremental", ...args], {
		cwd: projectRoot,
		encoding: "utf8",
		env: { ...process.env, NODE_ENV: "production" },
	});
	return { stdout: result.stdout, stderr: result.stderr, status: result.status ?? -1 };
}

/** Inline `<style>` blocks plus every stylesheet the page links from dist/. */
async function linkedCss(html: string): Promise<string> {
	const inline = [...html.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].map((m) => m[1]);
	const linked = await Promise.all(
		[...html.matchAll(/<link[^>]+href="(\/[^"]+\.css)"/g)].map((m) => fs.readFile(path.join(projectRoot, "dist", m[1]), "utf8")),
	);
	return [...inline, ...linked].join("\n");
}

describe("e2e incremental rebuild", () => {
	it("second build skips every cached page", async () => {
		const first = runBuild();
		expect(first.status).toBe(0);
		expect(first.stdout).toContain("0 cached");

		const second = runBuild();
		expect(second.status).toBe(0);
		// Two static pages — both should be cached on the second run.
		expect(second.stdout).toMatch(/2 cached/);
	});

	it("rebuilds only the changed page", async () => {
		expect(runBuild().status).toBe(0);

		await write("src/pages/index.ts", `
			import Layout from "../components/Layout";
			export default function Home() {
				return Layout({ title: "Home", body: "<h1>Home v2</h1>" });
			}
		`);

		const second = runBuild();
		expect(second.status).toBe(0);
		// index.ts changed (1 rendered) + about.ts cached (1 cached).
		expect(second.stdout).toMatch(/1 rendered \+ 1 cached/);

		const indexHtml = await fs.readFile(path.join(projectRoot, "dist", "index.html"), "utf8");
		const aboutHtml = await fs.readFile(path.join(projectRoot, "dist", "about", "index.html"), "utf8");
		expect(indexHtml).toContain("Home v2");
		expect(aboutHtml).toContain("About v1");
	});

	it("invalidates every page when a shared component changes", async () => {
		expect(runBuild().status).toBe(0);

		await write("src/components/Layout.ts", `
			export default function Layout(opts: { title: string; body: string }) {
				return { __html: '<!DOCTYPE html><html><head><title>' + opts.title + '</title></head><body><main data-layout="v2">' + opts.body + '</main></body></html>' };
			}
		`);

		const second = runBuild();
		expect(second.status).toBe(0);
		expect(second.stdout).toMatch(/2 rendered \+ 0 cached/);

		for (const rel of ["index.html", "about/index.html"]) {
			const html = await fs.readFile(path.join(projectRoot, "dist", rel), "utf8");
			expect(html).toContain('data-layout="v2"');
		}
	});

	// A script page with a default export writes `about/index.html`; with only
	// GET() it is an endpoint and writes a file named `about`. dist/ survives an
	// incremental build, so each switch finds the other kind at its path.
	const aboutEndpoint = `
		export function GET() {
			return new Response(JSON.stringify({ about: "endpoint" }));
		}
	`;

	it("replaces a page's output when the route becomes an endpoint", async () => {
		expect(runBuild().status).toBe(0);

		await write("src/pages/about.ts", aboutEndpoint);
		const second = runBuild();
		expect(second.stderr).not.toContain("EISDIR");
		expect(second.status).toBe(0);

		const raw = await fs.readFile(path.join(projectRoot, "dist", "about"), "utf8");
		expect(JSON.parse(raw)).toEqual({ about: "endpoint" });
	});

	it("replaces an endpoint's output when the route becomes a page", async () => {
		await write("src/pages/about.ts", aboutEndpoint);
		expect(runBuild().status).toBe(0);

		await write("src/pages/about.ts", `
			import Layout from "../components/Layout";
			export default function About() {
				return Layout({ title: "About", body: "<h1>About v2</h1>" });
			}
		`);
		const second = runBuild();
		expect(second.stderr).not.toContain("EEXIST");
		expect(second.status).toBe(0);

		const html = await fs.readFile(path.join(projectRoot, "dist", "about", "index.html"), "utf8");
		expect(html).toContain("About v2");
	});

	// `../blocks` names both `blocks.ts` and the `blocks/` directory beside it.
	// Like Bun, the dep graph must take the file, or no block is a dep of the page.
	it("re-renders a page when a block behind a registry file beside its directory changes", async () => {
		const hero = (version: string) =>
			`<section class="hero-${version}">Hero ${version}</section>\n<style>.hero-${version} { color: rgb(1, 2, 3); }</style>\n`;
		await write("src/blocks.ts", `export { default as Hero } from "./blocks/Hero.astro";\n`);
		await write("src/blocks/Hero.astro", hero("v1"));
		await write(
			"src/pages/landing.astro",
			`---\nimport { Hero } from "../blocks";\n---\n<html><head><title>Landing</title></head><body><Hero /></body></html>\n`,
		);
		expect(runBuild().status).toBe(0);

		await write("src/blocks/Hero.astro", hero("v2"));
		const second = runBuild();
		expect(second.status).toBe(0);
		expect(second.stdout).toMatch(/1 rendered \+ 2 cached/);

		const html = await fs.readFile(path.join(projectRoot, "dist", "landing", "index.html"), "utf8");
		expect(html).toContain("Hero v2");
		expect(await linkedCss(html)).toContain(".hero-v2");
		expect(await linkedCss(html)).not.toContain(".hero-v1");
	});

	// The component's `<style>` lands in the page with the target's hashed URL, so the target is a dep of the page.
	it("re-renders a page when a file its component's <style> names through url() changes", async () => {
		const big = (fill: string) => `<svg xmlns="http://www.w3.org/2000/svg"><!-- ${fill.repeat(5000)} --></svg>\n`;
		await write("src/components/bg.svg", big("a"));
		await write("src/components/Banner.astro", `<div class="banner">b</div>\n<style>.banner { background: url(./bg.svg); }</style>\n`);
		await write(
			"src/pages/banner.astro",
			`---\nimport Banner from "../components/Banner.astro";\n---\n<html><head><title>Banner</title></head><body><Banner /></body></html>\n`,
		);
		expect(runBuild().status).toBe(0);
		const before = await fs.readFile(path.join(projectRoot, "dist", "banner", "index.html"), "utf8");

		await write("src/components/bg.svg", big("b"));
		const second = runBuild();
		expect(second.status).toBe(0);
		expect(second.stdout).toMatch(/1 rendered \+ 2 cached/);

		const html = await fs.readFile(path.join(projectRoot, "dist", "banner", "index.html"), "utf8");
		const url = html.match(/url\("?(\/assets\/bg\.[0-9a-f]{8}\.svg)"?\)/)?.[1];
		expect(url).toBeDefined();
		expect(before).not.toContain(url!);
		expect(await fs.readFile(path.join(projectRoot, "dist", url!), "utf8")).toBe(big("b"));
	});

	it("keeps a page whose <style> names a missing url() target cached, and re-renders it once the file appears", async () => {
		await write("src/components/Later.astro", `<div class="later">l</div>\n<style>.later { background: url(./later.svg); }</style>\n`);
		await write(
			"src/pages/later.astro",
			`---\nimport Later from "../components/Later.astro";\n---\n<html><head><title>Later</title></head><body><Later /></body></html>\n`,
		);
		expect(runBuild().status).toBe(0);
		expect(runBuild().stdout).toMatch(/0 rendered \+ 3 cached/);

		await write("src/components/later.svg", `<svg xmlns="http://www.w3.org/2000/svg"><!-- ${"x".repeat(5000)} --></svg>\n`);
		const third = runBuild();
		expect(third.status).toBe(0);
		expect(third.stdout).toMatch(/1 rendered \+ 2 cached/);
		const html = await fs.readFile(path.join(projectRoot, "dist", "later", "index.html"), "utf8");
		expect(html).toMatch(/url\("?\/assets\/later\.[0-9a-f]{8}\.svg"?\)/);
	});

	it("re-renders a page when a stylesheet its <style> @imports changes", async () => {
		await write("styles/tone.css", `.tone { color: red; }\n`);
		await write("src/components/Tone.astro", `<p class="tone">t</p>\n<style>@import "../../styles/tone.css";</style>\n`);
		await write(
			"src/pages/tone.astro",
			`---\nimport Tone from "../components/Tone.astro";\n---\n<html><head><title>Tone</title></head><body><Tone /></body></html>\n`,
		);
		expect(runBuild().status).toBe(0);
		expect(await fs.readFile(path.join(projectRoot, "dist", "tone", "index.html"), "utf8")).toMatch(/\.tone:where\(\.astro-\w+\)\{color:red\}/);

		await write("styles/tone.css", `.tone { color: blue; }\n`);
		const second = runBuild();
		expect(second.status).toBe(0);
		expect(second.stdout).toMatch(/1 rendered \+ 2 cached/);
		expect(await fs.readFile(path.join(projectRoot, "dist", "tone", "index.html"), "utf8")).toMatch(/\.tone:where\(\.astro-\w+\)\{color:blue\}/);
	});

	it("re-renders a page once a stylesheet its <style> @imports appears", async () => {
		await write("src/components/Soon.astro", `<p class="soon">s</p>\n<style>@import "../../styles/soon";</style>\n`);
		await write(
			"src/pages/soon.astro",
			`---\nimport Soon from "../components/Soon.astro";\n---\n<html><head><title>Soon</title></head><body><Soon /></body></html>\n`,
		);
		expect(runBuild().status).toBe(0);
		expect(runBuild().stdout).toMatch(/0 rendered \+ 3 cached/);

		await write("styles/soon.css", `.soon { color: red; }\n`);
		const third = runBuild();
		expect(third.status).toBe(0);
		expect(third.stdout).toMatch(/1 rendered \+ 2 cached/);
		expect(await fs.readFile(path.join(projectRoot, "dist", "soon", "index.html"), "utf8")).toMatch(/\.soon:where\(\.astro-\w+\)\{color:red\}/);
	});

	it("re-renders a page whose import.meta.glob gains, loses or changes a match, and only it", async () => {
		await write("src/notes/a.ts", `export default "note A";\n`);
		await write(
			"src/pages/notes.astro",
			`---\nconst notes = Object.values(import.meta.glob("../notes/*.ts", { eager: true, import: "default" }));\n---\n<html><head><title>Notes</title></head><body><p>{notes.join("|")}</p></body></html>\n`,
		);
		expect(runBuild().status).toBe(0);
		expect(runBuild().stdout).toMatch(/0 rendered \+ 3 cached/);
		const notes = () => fs.readFile(path.join(projectRoot, "dist", "notes", "index.html"), "utf8");

		await write("src/notes/b.ts", `export default "note B";\n`);
		const added = runBuild();
		expect(added.status).toBe(0);
		expect(added.stdout).toMatch(/1 rendered \+ 2 cached/);
		expect(await notes()).toContain("<p>note A|note B</p>");

		await write("src/notes/a.ts", `export default "note A2";\n`);
		expect(runBuild().stdout).toMatch(/1 rendered \+ 2 cached/);
		expect(await notes()).toContain("<p>note A2|note B</p>");

		await fs.rm(path.join(projectRoot, "src/notes/b.ts"));
		expect(runBuild().stdout).toMatch(/1 rendered \+ 2 cached/);
		expect(await notes()).toContain("<p>note A2</p>");
	});

	it("a root-based import.meta.glob re-renders its page only when a match appears or goes away", async () => {
		await write("a.json", `{"name":"A"}`);
		await write(
			"src/pages/data.astro",
			`---\nconst data = Object.values(import.meta.glob("/*.json", { eager: true, import: "name" }));\n---\n<html><head><title>Data</title></head><body><p>{data.join("|")}</p></body></html>\n`,
		);
		expect(runBuild().status).toBe(0);
		// The first build wrote dist/ and the cache under the root, which the glob cannot match.
		expect(runBuild().stdout).toMatch(/0 rendered \+ 3 cached/);

		await write("notes.md", "# not JSON\n");
		await write("node_modules/pkg/b.json", `{"name":"B"}`);
		expect(runBuild().stdout).toMatch(/0 rendered \+ 3 cached/);

		await write("c.json", `{"name":"C"}`);
		const added = runBuild();
		expect(added.stdout).toMatch(/1 rendered \+ 2 cached/);
		expect(await fs.readFile(path.join(projectRoot, "dist", "data", "index.html"), "utf8")).toContain("<p>A|C</p>");

		await fs.rm(path.join(projectRoot, "c.json"));
		expect(runBuild().stdout).toMatch(/1 rendered \+ 2 cached/);
		expect(await fs.readFile(path.join(projectRoot, "dist", "data", "index.html"), "utf8")).toContain("<p>A</p>");
	});

	it("--clean wipes the cache and forces every page to re-render", async () => {
		expect(runBuild().status).toBe(0);
		expect(runBuild().stdout).toMatch(/2 cached/);

		const cleaned = runBuild(["--clean"]);
		expect(cleaned.status).toBe(0);
		expect(cleaned.stdout).toMatch(/2 rendered \+ 0 cached/);
	});
});
