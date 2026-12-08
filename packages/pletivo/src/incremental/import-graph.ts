import path from "node:path";
import fs from "node:fs/promises";
import { transform as astroTransform } from "@astrojs/compiler";
import { relativeCssAssetRefs, splitCssAssetRef } from "@pletivo/core/css-asset-urls";
import { inlineStyleImports } from "../style-imports";
import { offeredSuffix, type FrameworkCompiler } from "@pletivo/core/framework-compile/types";
import { compileMdModule } from "../md-plugin";
import type { SourceLoader } from "../code-occurrences";
import { expandGlobs } from "../import-meta-glob";
import { globDepKey } from "./glob-dep";
import { tsconfigAliasTargets } from "../tsconfig";

/**
 * Build the per-file static-import graph by parsing each source file's
 * own text rather than relying on Bun's loader to fire plugin hooks
 * for nested imports (which it doesn't, for transitive imports of
 * cached `.tsx` modules).
 *
 * For each visited file we:
 *   1. Read it
 *   2. Transform `.astro` to JS via @astrojs/compiler (the result is
 *      still TS, but Bun.Transpiler.scanImports handles that), and a
 *      `.svelte`/`.vue` file through the project's framework compiler
 *   3. Run `Bun.Transpiler.scanImports` to extract every static
 *      and dynamic import specifier
 *   4. Resolve each specifier against the file's directory
 *   5. Recurse on every resolved file inside the project root
 *
 * Resolution is intentionally limited to project sources — anything
 * under `node_modules` is skipped (its content is pinned by the
 * lockfile, which the cache's `configHash` already covers) and any
 * bare specifier that doesn't resolve to a project file is dropped.
 *
 * The graph is process-global and cached by absolute file path —
 * subsequent queries for the same entry reuse the previous walk.
 */

const importsCache = new Map<string, Promise<Set<string>>>();
let projectRoot: string | null = null;

const tsTranspiler = new Bun.Transpiler({ loader: "ts" });
const tsxTranspiler = new Bun.Transpiler({ loader: "tsx" });
const jsTranspiler = new Bun.Transpiler({ loader: "js" });
const jsxTranspiler = new Bun.Transpiler({ loader: "jsx" });

export function configureImportGraph(rootDir: string): void {
	projectRoot = rootDir;
}

/** The project's framework compilers, without side effects: a file only they read (`.svelte`, `.vue`) is walked through its compiled module. */
let frameworkCompilers: readonly FrameworkCompiler[] = [];

export function configureImportGraphCompilers(compilers: readonly FrameworkCompiler[]): void {
	frameworkCompilers = compilers;
}

const WALKABLE_SOURCE_EXTS = new Set([".md", ".mdx", ".astro", ".tsx", ".ts", ".mts", ".cts", ".jsx", ".js", ".mjs", ".cjs"]);

/**
 * True for file extensions whose contents can pull in further static
 * imports — i.e. extensions `collectStaticDeps` knows how to walk
 * through. Caller sites use this to decide whether to enqueue an
 * extra-dep (a runtime-captured or per-slug-attributed file) for a
 * transitive walk on top of just fingerprinting the file itself.
 */
export function isWalkableSourceFile(p: string): boolean {
	const i = p.lastIndexOf(".");
	if (i < 0) return false;
	return WALKABLE_SOURCE_EXTS.has(p.slice(i).toLowerCase());
}

/**
 * Return the transitive closure of static + dynamic imports starting at
 * `entry`. Includes `entry` itself.
 */
export async function collectStaticDeps(entry: string): Promise<Set<string>> {
	const root = stripQuery(entry);
	const visited = new Set<string>([root]);
	const queue: string[] = [root];
	while (queue.length > 0) {
		const file = queue.shift()!;
		let imports: Set<string>;
		try {
			imports = await importsForFile(file);
		} catch {
			continue;
		}
		for (const imp of imports) {
			if (!visited.has(imp)) {
				visited.add(imp);
				queue.push(imp);
			}
		}
	}
	return visited;
}

async function importsForFile(file: string): Promise<Set<string>> {
	let promise = importsCache.get(file);
	if (!promise) {
		promise = scanImportsOf(file);
		importsCache.set(file, promise);
	}
	return await promise;
}

async function scanImportsOf(file: string): Promise<Set<string>> {
	// An image, a font, a stylesheet: no module imports to scan, and not worth reading.
	if (!isWalkableSourceFile(file) && offeredSuffix(file, frameworkCompilers.flatMap((compiler) => compiler.extensions)) === null) {
		return new Set();
	}
	let source: string;
	try {
		source = await fs.readFile(file, "utf8");
	} catch {
		return new Set();
	}

	const ext = path.extname(file).toLowerCase();
	let scanSource = source;
	let scanExt = ext;
	/** Files the module's own CSS names through `url()`: an `.astro` `<style>` lands in the cached page. */
	let cssAssets: string[] = [];
	/** Stylesheets an `.astro` `<style>` inlined, which land in the cached page too. */
	const styleImports: string[] = [];
	/** The module's `import.meta.glob`s, as dep keys: a file that comes to match one joins the page. */
	const globDeps: string[] = [];

	if (ext === ".astro") {
		try {
			const result = await astroTransform(source, {
				filename: file,
				sourcemap: false,
				resolvePath: async (s) => s,
				// As the loader compiles it: what a `<style>` `@import`s lands in the page too.
				preprocessStyle: inlineStyleImports(file, styleImports),
			});
			const scriptSources = result.scripts.map((script) =>
				script.type === "inline"
					? script.code
					: `import ${JSON.stringify(script.src)};`
			);
			const globbed = globbedSource(result.code, file, "ts", true);
			globDeps.push(...globbed.globDeps);
			scanSource = [globbed.code, ...scriptSources].join("\n");
			cssAssets = result.css.flatMap((css) => cssAssetFiles(css, file));
		} catch {
			// If the compiler can't parse the file (mid-edit, syntax
			// error, etc.) we drop dep tracking for it — the cache
			// will skip on the next valid build.
			return new Set();
		}
	} else if (ext === ".mdx") {
		try {
			// Strip YAML frontmatter so it doesn't trip the MDX parser
			// (mirrors what `mdx-plugin.ts` does at load time).
			const body = stripMdxFrontmatter(source);
			const { compile } = await import("@mdx-js/mdx");
			const result = await compile(body, { jsxImportSource: "pletivo" });
			scanSource = String(result);
		} catch {
			return new Set();
		}
	} else if (ext === ".md") {
		try {
			// The module the loader makes of it: its imports are the `layout:` and pletivo's own.
			scanSource = compileMdModule(source, file);
			scanExt = ".js";
		} catch {
			return new Set();
		}
	} else if (!WALKABLE_SOURCE_EXTS.has(ext)) {
		let compiled: { code: string; loader: string } | null;
		try {
			compiled = await compileFrameworkSource(source, file);
		} catch {
			// Mid-edit or invalid: as with `.astro`, the cache skips on the next valid build.
			return new Set();
		}
		if (!compiled) return new Set();
		scanSource = compiled.code;
		scanExt = `.${compiled.loader}`;
	}

	if (ext !== ".astro" && ext !== ".md") {
		const globbed = globbedSource(scanSource, file, globLoader(scanExt), false);
		globDeps.push(...globbed.globDeps);
		scanSource = globbed.code;
	}

	let raw: { path: string; kind?: string }[];
	try {
		raw = pickTranspiler(scanExt).scanImports(scanSource);
	} catch {
		return new Set();
	}

	const out = new Set<string>();
	// Missing ones too: their fingerprint changes when the file appears, and the page must render it.
	for (const asset of cssAssets) {
		if (!(await isDirectory(asset))) out.add(asset);
	}
	for (const glob of globDeps) out.add(glob);
	for (const stylesheet of styleImports) {
		if (!stylesheet.includes("/node_modules/") && (!projectRoot || stylesheet.startsWith(projectRoot))) out.add(stylesheet);
	}
	for (const { path: spec } of raw) {
		for (const resolved of await resolveSpecifier(spec, file)) out.add(resolved);
	}
	return out;
}

/** The project files a stylesheet's relative `url()`s name, resolved against `file`. */
function cssAssetFiles(css: string, file: string): string[] {
	const files: string[] = [];
	for (const raw of relativeCssAssetRefs(css)) {
		try {
			const resolved = path.resolve(path.dirname(file), splitCssAssetRef(raw).file);
			if (!resolved.includes("/node_modules/") && (!projectRoot || resolved.startsWith(projectRoot))) files.push(resolved);
		} catch {
			// A `%` escape that does not decode names no file; the rewrite leaves it as written too.
		}
	}
	return files;
}

/** The server module a framework compiler makes of `file`, or null when none is offered it. */
async function compileFrameworkSource(source: string, file: string): Promise<{ code: string; loader: string } | null> {
	const suffix = offeredSuffix(file, frameworkCompilers.flatMap((compiler) => compiler.extensions));
	if (suffix === null) return null;
	for (const compiler of frameworkCompilers) {
		if (!compiler.extensions.includes(suffix)) continue;
		const output = await compiler.compile({ source, filename: file, target: "server" });
		if (output !== null) return output;
	}
	return null;
}

/**
 * `code` with its globs expanded as the loader expands them, so their matches are imports here
 * too. Without a project root, or when a glob is invalid, nothing is expanded: the loader names it.
 */
function globbedSource(code: string, file: string, loader: SourceLoader, astro: boolean): { code: string; globDeps: string[] } {
	if (!projectRoot) return { code, globDeps: [] };
	const root = projectRoot;
	try {
		const globbed = expandGlobs(code, file, loader, root, astro);
		if (globbed === null) return { code, globDeps: [] };
		const globDeps = globbed.patterns.map((patterns) => globDepKey({ projectRoot: root, importer: file, patterns }));
		return { code: globbed.code, globDeps };
	} catch {
		return { code, globDeps: [] };
	}
}

/** The loader a Bun plugin parses a file of this extension with; `.js` takes JSX there too. */
function globLoader(ext: string): SourceLoader {
	if (ext === ".tsx") return "tsx";
	if (ext === ".ts" || ext === ".mts" || ext === ".cts") return "ts";
	if (ext === ".mdx") return "js";
	return "jsx";
}

function pickTranspiler(ext: string): Bun.Transpiler {
	if (ext === ".tsx" || ext === ".astro" || ext === ".mdx") return tsxTranspiler;
	if (ext === ".jsx") return jsxTranspiler;
	if (ext === ".js" || ext === ".mjs" || ext === ".cjs") return jsTranspiler;
	return tsTranspiler;
}

function stripMdxFrontmatter(source: string): string {
	const m = source.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
	return m ? m[2] : source;
}

/**
 * The project files `specifier` makes a dependency of `importer`: the module it names and, when
 * a directory's package.json chose it, that package.json, whose edit can change the choice.
 */
async function resolveSpecifier(specifier: string, importer: string): Promise<string[]> {
	const clean = stripQuery(specifier);
	if (!clean) return [];
	// node:/bun: builtins, virtual modules (`astro:content`), etc.
	if (isVirtualOrBuiltin(clean)) return [];

	const importerDir = path.dirname(importer);
	let candidate = clean;
	if (clean.startsWith(".") || clean.startsWith("/")) {
		candidate = path.isAbsolute(clean) ? clean : path.resolve(importerDir, clean);
	} else {
		// A tsconfig alias first, spelled out here: Bun's resolver returns the real path, which
		// for a file reached through a symlink to outside the project leaves the project.
		for (const target of tsconfigAliasTargets(clean, importerDir)) {
			const aliased = await resolveFile(target, true);
			if (aliased.length > 0) return inProject(aliased);
		}
		try {
			candidate = Bun.resolveSync(clean, importerDir);
		} catch {
			return [];
		}
	}

	if (!path.isAbsolute(candidate)) return [];
	return inProject(await resolveFile(candidate, true));
}

function inProject(files: readonly string[]): string[] {
	return files.filter((file) => !file.includes("/node_modules/") && (!projectRoot || file.startsWith(projectRoot)));
}

/** Bun's extensions in Bun's order, then the ones only pletivo's loaders resolve. */
const RESOLVE_EXTENSIONS = [".tsx", ".jsx", ".mts", ".ts", ".mjs", ".js", ".cts", ".cjs", ".json", ".astro", ".css", ".scss", ".sass"];

/** The TypeScript sources Bun tries for a missing `.js`-family file, in its order: `./util.js` → `util.ts`. */
const TS_TWINS: Readonly<Record<string, readonly string[]>> = {
	".js": [".ts", ".tsx", ".mts"],
	".jsx": [".ts", ".tsx", ".mts"],
	".mjs": [".mts"],
	".cjs": [".cts"],
};

/**
 * The file an absolute candidate names, as Bun resolves it: the file, then extensions, then a
 * directory's package.json `main`, then its index (`./blocks` → `blocks.ts` beside `blocks/`).
 * Paths stay as spelled: a symlink is not resolved, so one into the project stays in it.
 */
async function resolveFile(candidate: string, followMain: boolean): Promise<string[]> {
	if (await isFile(candidate)) return [candidate];
	for (const ext of RESOLVE_EXTENSIONS) {
		if (await isFile(candidate + ext)) return [candidate + ext];
	}
	const spelled = path.extname(candidate);
	for (const twin of TS_TWINS[spelled] ?? []) {
		const source = candidate.slice(0, -spelled.length) + twin;
		if (await isFile(source)) return [source];
	}
	const manifest = path.join(candidate, "package.json");
	const hasManifest = await isFile(manifest);
	const main = followMain && hasManifest ? await packageMain(manifest) : null;
	let found = main === null ? [] : await resolveFile(path.resolve(candidate, main), false);
	for (const ext of RESOLVE_EXTENSIONS) {
		if (found.length > 0) break;
		if (await isFile(path.join(candidate, `index${ext}`))) found = [path.join(candidate, `index${ext}`)];
	}
	return found.length > 0 && hasManifest ? [...found, manifest] : found;
}

/** A package.json's string `main`, or null without one or when it does not parse. */
async function packageMain(manifest: string): Promise<string | null> {
	try {
		const main: unknown = Reflect.get(JSON.parse(await fs.readFile(manifest, "utf8")), "main");
		return typeof main === "string" && main !== "" ? main : null;
	} catch {
		return null;
	}
}

async function isDirectory(p: string): Promise<boolean> {
	try {
		return (await fs.stat(p)).isDirectory();
	} catch {
		return false;
	}
}

async function isFile(p: string): Promise<boolean> {
	try {
		return (await fs.stat(p)).isFile();
	} catch {
		return false;
	}
}

function isVirtualOrBuiltin(spec: string): boolean {
	if (spec.startsWith("node:") || spec.startsWith("bun:")) return true;
	// `astro:content`, `astro:assets`, `pletivo:hoisted:…`, etc.
	if (/^[a-z][a-z0-9-]*:/.test(spec) && !path.isAbsolute(spec)) return true;
	return false;
}

function stripQuery(p: string): string {
	const q = p.indexOf("?");
	return q === -1 ? p : p.slice(0, q);
}

/** For tests. */
export function _resetImportGraphForTests(): void {
	importsCache.clear();
}
