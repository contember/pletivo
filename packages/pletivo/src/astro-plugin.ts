/**
 * Bun plugin that teaches the runtime how to import `.astro` files.
 *
 * On each `.astro` import:
 *  - reads the source
 *  - runs `@astrojs/compiler`'s `transform()` with `internalURL` pointing at
 *    our runtime shim (`./runtime/astro-shim.ts`)
 *  - returns the generated TS code to Bun, which compiles and caches it
 *    using its native TypeScript loader
 *
 * Also registers Astro's virtual modules (`astro:content`, `astro/loaders`,
 * `astro/zod`) so content collection configs written for Astro work unchanged.
 *
 * Call `registerAstroPlugin()` once at process start — before any `.astro`
 * file is imported via `await import(...)` or `Bun.build()`.
 */

import path from "path";
import { existsSync } from "fs";
import { fileURLToPath } from "url";
import type { BunPlugin } from "bun";
import { transform, parse } from "@astrojs/compiler";
import { is } from "@astrojs/compiler/utils";
import type { Node } from "@astrojs/compiler/types";
import { imageUrlFor, probeAndRegisterImage } from "./image";
import { registerUrlAsset } from "./url-asset";
import { stripQuery } from "@pletivo/core/dev-cache";
import { bustDevImports } from "./dev-imports";
import { stripTypes } from "./transpile";
import { minifyCss } from "./css-minify";
import { astroConfigModuleSource } from "./astro-config-module";
import type { AstroConfig } from "@pletivo/core/astro-host/types";
import { envModuleSource, parseEnvConfig, type EnvField } from "./astro-env";
import { substituteImportMetaEnv } from "./import-meta-env";
import { expandModuleGlobs } from "./import-meta-glob";
import { collectCssSideEffectImports } from "./js-imported-css";
import { rewriteSourceCssAssetUrls } from "./css-assets";
import { inlineStyleImports } from "./style-imports";
import { assertRenderableImports } from "./framework-components";
import { materializeViteVirtualImports } from "./astro-host/vite-plugins";
import { setScriptUrlResolver } from "@pletivo/runtime/script-registry";
import type { ScopedStyleStrategy } from "@pletivo/core/astro-host/scoped-style";
import { normalizeFilename, resolveCompressHTML } from "@pletivo/core/astro-host/compile-options";
import { SVG_WITHOUT_ROOT, svgComponentModuleSource } from "@pletivo/core/svg-component";
import { getHost } from "./astro-host/runner";
import {
  clearAstroImportGraph,
  moduleIdFor,
  moduleOrderForEntry,
  recordAstroImports,
} from "./astro-css-order";

let registered = false;

/** Set per project before any `.astro` file loads; see `resolveScopedStyleStrategy`. */
let scopedStyleStrategy: ScopedStyleStrategy | undefined;

export function configureScopedStyleStrategy(strategy: ScopedStyleStrategy | undefined): void {
  scopedStyleStrategy = strategy;
}

/**
 * CSS collected from `<style>` blocks in `.astro` files.
 *
 * Keyed by the component's module id (the relative path the Astro
 * compiler is given as `filename`, which matches the `moduleId` passed
 * to `$$createComponent`). Blocks keep the compiler's `result.css[]`
 * order, which is the order they were written in, and scoped and
 * `is:global` blocks share one list: a file's blocks cascade in source
 * order, and bucketing them by kind would silently reorder them.
 *
 * Emission is gated per block, because the two kinds are visible in
 * different ways:
 *  - scoped — the component's scope id is in the page HTML, as an
 *    `astro-{scope}` class or a `data-astro-cid-{scope}` attribute.
 *    Matching by scope rather than by CSS content is essential: some
 *    rules (`body`, `html`, `*`) are not scoped by the compiler even
 *    though the component's elements do carry the scope.
 *  - global — the component's render function ran during the page's
 *    render pass, tracked by the shim's rendered-module registry. An
 *    `is:global` block may emit no scoped DOM at all, so class presence
 *    cannot see it.
 */
export interface AstroStyleBlock {
  global: boolean;
  css: string;
}
interface AstroCssEntry {
  scope: string; // e.g. "jn3ixs4m" → `data-astro-cid-jn3ixs4m` or class "astro-jn3ixs4m"
  /** The component's absolute path, which its blocks' relative `url()`s resolve against. */
  file: string;
  blocks: AstroStyleBlock[];
}
const astroCssMap = new Map<string, AstroCssEntry>();
/** The stylesheets each component's `<style>` blocks inlined, by module id: dev re-renders on their edit. */
const astroStyleImports = new Map<string, readonly string[]>();

/** Whether a component's `<style>` inlined `file`, or looked for it, so its edit changes page HTML, not only the shared sheet. */
export function isAstroStyleImport(file: string): boolean {
  for (const files of astroStyleImports.values()) if (files.includes(file)) return true;
  return false;
}

/**
 * A block's CSS with its relative `url()`s rewritten: it lands in the page, not beside the component.
 * Done when a page first takes the block, not at compile: a build sets up its asset output only after
 * config and content may already have compiled components.
 */
const rewrittenAstroCss = new WeakMap<AstroStyleBlock, Promise<string>>();

function astroBlockCss(entry: AstroCssEntry, block: AstroStyleBlock): Promise<string> {
  let css = rewrittenAstroCss.get(block);
  if (css === undefined) {
    css = rewriteSourceCssAssetUrls(entry.file, block.css);
    rewrittenAstroCss.set(block, css);
  }
  return css;
}

/**
 * Hoisted scripts collected from `<script>` tags (non-inline) in `.astro`
 * files. The Astro compiler emits `$$renderScript(result, "<rel>?astro&type=script&index=N&lang.ts")`
 * calls and we key entries by that virtual id. `sourceFile` is needed
 * because the body may contain relative imports that must resolve
 * against the originating directory; `hash` is the public URL slug.
 */
export interface HoistedScriptEntry {
  code: string;
  sourceFile: string;
  hash: string;
}
const hoistedScriptMap = new Map<string, HoistedScriptEntry>();
const hoistedScriptByHash = new Map<string, HoistedScriptEntry>();
/**
 * Dev Bun.build outputs by hash, with the dev version they were built at. The hash covers only
 * the script body, so an edit of a module it imports leaves the hash and must drop the bundle.
 */
const hoistedBundleCache = new Map<string, { version: number; bytes: Uint8Array<ArrayBuffer> }>();

/** Specifier used as the Bun.build entrypoint for hoisted scripts. */
const HOISTED_PREFIX = "pletivo:hoisted:";
/**
 * What the compiler writes as a hydrated component's `client:component-path`: a relative
 * specifier made absolute against the importing file, `.jsx` falling back to `.tsx`, as
 * Astro's `resolvePath` does. The island's uid hashes this string.
 */
export function resolveComponentPath(specifier: string, importer: string): string {
  // The compiler also passes its `$$renderScript` ids here; they must stay keyed as `hoistedScriptId` built them.
  if (!specifier.startsWith(".") || specifier.includes("?astro&type=script")) return specifier;
  const absolute = path.resolve(path.dirname(importer), specifier).replaceAll("\\", "/");
  if (absolute.endsWith(".jsx") && !existsSync(absolute)) {
    const tsx = absolute.slice(0, -4) + ".tsx";
    if (existsSync(tsx)) return tsx;
  }
  return absolute;
}

/** Public URL path prefix for hoisted-script bundles. */
export const HOISTED_URL_PATH = "/_astro/hoisted-";
/** Capture group is the hex hash. Not anchored — works under any base prefix. */
export const HOISTED_URL_RE = /\/_astro\/hoisted-([a-f0-9]+)\.js/g;

/** A hoisted-script tag as the astro shim's `renderScript` writes it, under any base prefix. */
const HOISTED_TAG_RE = /<script type="module" src="[^"]*\/_astro\/hoisted-([a-f0-9]+)\.js"><\/script>/g;

/** What the build made of a hoisted script, keyed by the script's hash in the rendered HTML. */
export interface HoistedBundle {
  /** Hash of the bundled output, which names `_astro/hoisted-<file>.js`. */
  file: string;
  /** Code pages inline instead of linking the file; empty drops the tag. */
  inline?: string;
}

/**
 * Keeps the first tag per script, as Astro emits each once per page, and inlines it or points
 * it at its bundled file. Dedupes the written HTML, not render calls: pletivo also renders slot
 * fallbacks and children it may discard.
 */
export function writeHoistedScripts(html: string, bundles: ReadonlyMap<string, HoistedBundle>): string {
  const emitted = new Set<string>();
  const tagged = html.replace(HOISTED_TAG_RE, (tag, hash: string) => {
    if (emitted.has(hash)) return "";
    emitted.add(hash);
    const bundle = bundles.get(hash);
    // Its source-hash URL names no file in a build.
    if (bundle === undefined) throw new Error(`[pletivo] hoisted script ${hash} was linked but not bundled`);
    if (bundle.inline !== undefined) return bundle.inline === "" ? "" : `<script type="module">${bundle.inline}</script>`;
    return tag.replace(hoistedUrl(hash), hoistedUrl(bundle.file));
  });
  // A tag a middleware respelled is left as written, but must still name the renamed file.
  return renameHoistedUrls(tagged, bundles);
}

/** Scripts `html` links other than by the tag the shim writes; those keep their file even when pages inline them. */
export function hoistedHashesLinkedAsWritten(html: string): string[] {
  return [...html.replace(HOISTED_TAG_RE, "").matchAll(HOISTED_URL_RE)].map((match) => match[1]);
}

/** Points every hoisted-script URL in `text` at its bundled file; the rest stays byte for byte. */
export function renameHoistedUrls(text: string, bundles: ReadonlyMap<string, HoistedBundle>): string {
  return text.replace(HOISTED_URL_RE, (url, hash: string) => {
    const bundle = bundles.get(hash);
    return bundle === undefined ? url : hoistedUrl(bundle.file);
  });
}

export function hoistedEntrypoint(hash: string): string {
  return HOISTED_PREFIX + hash;
}
export function hoistedUrl(hash: string): string {
  return `${HOISTED_URL_PATH}${hash}.js`;
}

/** Registers a script a cached page links, whose component this build may never load; a live entry wins. */
export function restoreHoistedScript(entry: HoistedScriptEntry): void {
  if (!hoistedScriptByHash.has(entry.hash)) hoistedScriptByHash.set(entry.hash, entry);
}

function setHoistedScript(id: string, entry: HoistedScriptEntry): void {
  hoistedScriptMap.set(id, entry);
  hoistedScriptByHash.set(entry.hash, entry);
}

function deleteHoistedScript(id: string): void {
  const entry = hoistedScriptMap.get(id);
  if (entry) {
    hoistedScriptByHash.delete(entry.hash);
    hoistedBundleCache.delete(entry.hash);
  }
  hoistedScriptMap.delete(id);
}

/**
 * Build the virtual id under which a `<script>` block from `rel` (relative
 * `.astro` path) at the given index is stored. Mirrors the format the
 * Astro compiler emits inside `$$renderScript()` calls.
 */
export function hoistedScriptId(rel: string, index: number): string {
  return `${rel}?astro&type=script&index=${index}&lang.ts`;
}

export function getHoistedScript(id: string): HoistedScriptEntry | undefined {
  return hoistedScriptMap.get(id);
}

export function getHoistedScriptByHash(hash: string): HoistedScriptEntry | undefined {
  return hoistedScriptByHash.get(hash);
}

export function getAllHoistedScripts(): HoistedScriptEntry[] {
  return Array.from(hoistedScriptMap.values());
}

export function clearHoistedScripts(): void {
  hoistedScriptMap.clear();
  hoistedScriptByHash.clear();
  hoistedBundleCache.clear();
}

/** The bundle built at `version`; one built before a later source change is stale. */
export function getHoistedBundleCache(hash: string, version: number): Uint8Array<ArrayBuffer> | undefined {
  const entry = hoistedBundleCache.get(hash);
  return entry?.version === version ? entry.bytes : undefined;
}

/** `version` is the dev version read before the build started, so a change during it is not masked. */
export function setHoistedBundleCache(hash: string, version: number, bytes: Uint8Array<ArrayBuffer>): void {
  // Overlapping builds may finish out of order; an older one must not replace a newer entry.
  if ((hoistedBundleCache.get(hash)?.version ?? -1) > version) return;
  hoistedBundleCache.set(hash, { version, bytes });
}

/**
 * Bun.build plugin that resolves `pletivo:hoisted:<hash>` entrypoints
 * to a virtual file inside the originating `.astro` file's directory,
 * so relative imports in the script body (`import '../scripts/x.js'`)
 * resolve against the right base. The virtual path never exists on
 * disk — `onLoad` short-circuits the read. Bun derives the output
 * basename from the entrypoint specifier (not the resolved path), so
 * callers must rename `pletivo:hoisted:<hash>.js` outputs themselves.
 */
export function hoistedScriptBunPlugin(mode: "dev" | "build"): BunPlugin {
  const resolveFilter = new RegExp(`^${HOISTED_PREFIX}[a-f0-9]+$`);
  // 16-hex-char filename (matches our `Bun.hash().padStart(16,"0")` output).
  const loadFilter = /\/[a-f0-9]{16}\.js$/;
  return {
    name: "pletivo-hoisted",
    setup(build) {
      build.onResolve({ filter: resolveFilter }, (args) => {
        const hash = args.path.slice(HOISTED_PREFIX.length);
        const entry = hoistedScriptByHash.get(hash);
        if (!entry) return undefined;
        return {
          path: path.join(path.dirname(entry.sourceFile), `${hash}.js`),
        };
      });
      build.onLoad({ filter: loadFilter }, (args) => {
        const m = args.path.match(/\/([a-f0-9]{16})\.js$/);
        if (!m) return undefined;
        const entry = hoistedScriptByHash.get(m[1]);
        if (!entry) return undefined;
        return { contents: entry.code, loader: "js" };
      });
      // As Astro's client build: a component imported in browser code is an empty module, and in dev
      // a function that says so when called; the server component never reaches the browser.
      // A page script reads its public client variables, as Astro's client build inlines them.
      build.onResolve({ filter: /^astro:env\/client$/ }, () => ({ path: "astro:env/client", namespace: "pletivo-astro-env" }));
      build.onLoad({ filter: /.*/, namespace: "pletivo-astro-env" }, () => ({ contents: envModule("client"), loader: "js" }));
      build.onLoad({ filter: /\.astro$/ }, (args) => {
        const message = `Astro components cannot be used in the browser.\nTried to render "${args.path}".`;
        const contents = mode === "dev" ? `export default () => { throw new Error(${JSON.stringify(message)}); };` : "export default {};";
        return { contents, loader: "js" };
      });
    },
  };
}

/**
 * The `.astro` CSS a page needs, concatenated in cascade order.
 *
 * A component contributes when the page shows it: its scope id is in
 * the HTML, or its render function ran (see `astroCssMap`). Which of its
 * blocks come along is decided per block by the same two gates.
 *
 * Components are ordered by the page's static import graph rather than by
 * the order Bun's loader happened to compile them in — see
 * `astro-css-order.ts` for why that is the order the cascade requires.
 * `entryFile` is the page module the walk starts from; without it (a
 * route with no module of its own) only the fallback ordering is left.
 */
export async function getAstroCssForPage(opts: {
  entryFile?: string;
  /** Scope ids the page HTML shows; see `extractAstroScopes`. */
  astroScopes: Set<string>;
  renderedModules: Set<string>;
}): Promise<string> {
  const { entryFile, astroScopes, renderedModules } = opts;
  const contributions = new Map<string, string[]>();
  for (const [moduleId, entry] of astroCssMap) {
    const scoped = astroScopes.has(entry.scope);
    const rendered = renderedModules.has(moduleId);
    if (!scoped && !rendered) continue;
    const css = await Promise.all(
      entry.blocks.filter((block) => (block.global ? rendered : scoped)).map((block) => astroBlockCss(entry, block)),
    );
    if (css.length > 0) contributions.set(moduleId, css);
  }
  if (contributions.size === 0) return "";

  const parts: string[] = [];
  for (const moduleId of await orderContributors([...contributions.keys()], entryFile, renderedModules)) {
    parts.push(...contributions.get(moduleId)!);
  }
  return parts.join("\n");
}

async function orderContributors(
  moduleIds: string[],
  entryFile: string | undefined,
  renderedModules: Set<string>,
): Promise<string[]> {
  if (moduleIds.length < 2) return moduleIds;
  const remaining = new Set(moduleIds);
  const ordered: string[] = [];
  if (entryFile) {
    for (const moduleId of await moduleOrderForEntry(entryFile)) {
      if (remaining.delete(moduleId)) ordered.push(moduleId);
    }
    if (remaining.size === 0) return ordered;
  }
  // Whatever the walk could not reach — a component imported from `.mdx`, or
  // through a specifier that does not resolve statically. Fall back to the
  // order the components rendered in, which is at least a real property of
  // this page, then to the module id, so the result never depends on the
  // order the loader happened to compile them in.
  const rendered = [...renderedModules].filter((moduleId) => remaining.has(moduleId));
  const rest = [...remaining].filter((moduleId) => !renderedModules.has(moduleId)).sort();
  return [...ordered, ...rendered, ...rest];
}


export function clearAstroCss(): void {
  astroCssMap.clear();
  astroStyleImports.clear();
  clearAstroImportGraph();
}

/**
 * Classify each entry in the compiler's `result.css[]` as scoped or
 * global by matching it to its originating `<style>` block in the
 * source. The compiler emits one entry per `<style>` block in source
 * order, so we walk the source's style tags and read each one's
 * `is:global` attribute.
 *
 * Source-based classification is more robust than inspecting the CSS
 * text for a `:where(.astro-{scope})` marker: the compiler omits that
 * marker for selectors it can't scope (e.g. `body`, `html`, `:root`),
 * which would otherwise misclassify non-global rules as global.
 *
 * `blocks` is the classification the emitter uses — every block in
 * source order, each tagged with its kind. `scoped` and `global` are the
 * same data split by kind, for callers that only care about one.
 */
export async function classifyCompilerCss(
  css: string[],
  source: string,
): Promise<{ scoped: string[]; global: string[]; blocks: AstroStyleBlock[] }> {
  const { ast } = await parse(source);
  const blocks: AstroStyleBlock[] = [];
  const scoped: string[] = [];
  const global: string[] = [];
  let i = 0;

  const visit = (node: Node): void => {
    if (is.element(node) && node.name === "style") {
      // The compiler omits `result.css[]` entries for blocks that compile
      // to nothing (empty, whitespace-only, or comment-only). Skip those
      // so our 1:1 pairing with `css[i]` stays aligned.
      const text = node.children.filter(is.text).map((c) => c.value).join("");
      if (text.replace(/\/\*[\s\S]*?\*\//g, "").trim().length === 0) return;
      if (i >= css.length) {
        throw new Error(
          `[pletivo-astro] classifyCompilerCss: more non-empty <style> blocks than css entries (${css.length}). ` +
            `The @astrojs/compiler output contract may have changed.`,
        );
      }
      const isGlobal = node.attributes.some((a) => a.name === "is:global");
      const block = css[i++];
      blocks.push({ global: isGlobal, css: block });
      (isGlobal ? global : scoped).push(block);
      return;
    }
    if (is.parent(node)) for (const child of node.children) visit(child);
  };
  visit(ast);

  if (i !== css.length) {
    throw new Error(
      `[pletivo-astro] classifyCompilerCss: ${i} non-empty <style> block(s) but ${css.length} css entries. ` +
        `The @astrojs/compiler output contract may have changed.`,
    );
  }
  return { scoped, global, blocks };
}

function resolvesFrom(specifier: string, dir: string): boolean {
  try {
    Bun.resolveSync(specifier, dir);
    return true;
  } catch {
    return false;
  }
}

export async function registerAstroPlugin(): Promise<void> {
  if (registered) return;
  registered = true;

  // The shim resolves hoisted-script ids through this, rather than importing
  // the map from here — see @pletivo/runtime/script-registry.
  setScriptUrlResolver((id) => {
    const entry = getHoistedScript(id);
    return entry ? hoistedUrl(entry.hash) : null;
  });

  const pletivoSrcDir = path.dirname(fileURLToPath(import.meta.url));
  const shimPath = path.resolve(pletivoSrcDir, "runtime/astro-shim.ts");
  const containerPath = path.resolve(pletivoSrcDir, "runtime/astro-container.ts");
  const contentPath = path.resolve(pletivoSrcDir, "content/index.ts");
  // The content module itself, for helpers that stay out of the public `pletivo/content`.
  const contentCollectionPath = path.resolve(pletivoSrcDir, "content/collection.ts");
  const i18nVirtualPath = path.resolve(pletivoSrcDir, "i18n/virtual-module.ts");
  const middlewarePath = path.resolve(pletivoSrcDir, "runtime/middleware.ts");
  const imagePath = path.resolve(pletivoSrcDir, "image.ts");
  // Zod is a dep of pletivo; resolve from pletivo's package context. The
  // fallback for `astro/zod` when the project has no astro.
  // `Bun.resolveSync` picks the ESM entry, the module core imports; `require.resolve`
  // would pick `index.cjs`, a second Zod instance without a `z` default export.
  const zodPath = Bun.resolveSync("zod", pletivoSrcDir);

  if (process.env.PLETIVO_DEBUG) console.log("[pletivo-astro] registering plugin, shim:", shimPath);

  await Bun.plugin({
    name: "pletivo-astro",
    setup(build) {
      if (process.env.PLETIVO_DEBUG) console.log("[pletivo-astro] plugin setup running");

      // ── .astro loader ──
      // Filter needs to allow dev-mode cache-buster query strings (?v=N)
      // that pletivo's dev server appends to force module re-import.
      build.onLoad({ filter: /\.astro(\?.*)?$/ }, async (args) => {
        if (process.env.PLETIVO_DEBUG) console.log("[pletivo-astro] onLoad:", args.path);
        const cleanPath = stripQuery(args.path);
        const source = await Bun.file(cleanPath).text();
        const rel = moduleIdFor(cleanPath);
        // Read per compile: `astro:config:setup` may have changed it through `updateConfig`.
        const astroConfig = getHost()?.config;

        const styleImports: string[] = [];
        const result = await transform(source, {
          filename: rel,
          normalizedFilename: astroConfig ? normalizeFilename(cleanPath, astroConfig.root) : undefined,
          compact: resolveCompressHTML(astroConfig),
          internalURL: shimPath,
          sourcemap: false,
          scopedStyleStrategy,
          resolvePath: async (specifier) => resolveComponentPath(specifier, cleanPath),
          preprocessStyle: inlineStyleImports(cleanPath, styleImports),
        });

        if (result.diagnostics?.some((d) => d.severity === 1)) {
          const errors = result.diagnostics
            .filter((d) => d.severity === 1)
            .map((d) => `  ${d.text}`)
            .join("\n");
          throw new Error(`Astro compiler errors in ${rel}:\n${errors}`);
        }

        // Clear this file's previous contributions before re-populating.
        // Without this, entries linger across dev recompiles when the
        // user removes a `<style>` or `<script>` block: the compiler
        // stops emitting it but our maps still hold the old entry, so
        // stale CSS/scripts keep landing on pages until restart.
        astroCssMap.delete(rel);
        if (styleImports.length > 0) astroStyleImports.set(rel, styleImports);
        else astroStyleImports.delete(rel);
        const scriptPrefix = `${rel}?astro&type=script&index=`;
        for (const id of hoistedScriptMap.keys()) {
          if (id.startsWith(scriptPrefix)) deleteHoistedScript(id);
        }

        // The module's imports, taken from the compiler's own output so the
        // list is the one Bun will execute. Feeds the cascade ordering of the
        // CSS collected below (astro-css-order.ts) and the refusal of framework
        // components pletivo cannot render (framework-components.ts).
        // First, so the imports a glob adds are the module's imports everywhere below.
        const compiledCode = expandModuleGlobs(result.code, cleanPath, "ts", true)?.code ?? result.code;
        const imports = recordAstroImports(cleanPath, compiledCode);
        assertRenderableImports(cleanPath, imports);

        // Collect CSS emitted by the Astro compiler. Each `result.css[]`
        // entry is the compiled output of one `<style>` block, in source
        // order. Scoped blocks carry the scope in their selectors (`:where(.astro-{scope})`
        // or `[data-astro-cid-{scope}]`, per the strategy);
        // `is:global` blocks are emitted as-is (no scope selector), and the
        // two are gated differently at emission time (see `astroCssMap`).
        if (result.css && result.css.length > 0) {
          const scope = (result as unknown as { scope?: string }).scope ?? "";
          const { blocks } = await classifyCompilerCss(result.css, source);
          if (blocks.length > 0) {
            astroCssMap.set(rel, { scope, file: cleanPath, blocks });
          }
        }

        if (result.scripts && result.scripts.length > 0) {
          // Project-relative and POSIX, so a checkout's location does not change the script's URL.
          const hashPath = rel.split(path.sep).join(path.posix.sep);
          for (let i = 0; i < result.scripts.length; i++) {
            const s = result.scripts[i];
            if (s.type === "inline") {
              const code = stripTypes(s.code);
              const hash = Bun.hash(`${hashPath}\0${i}\0${code}`)
                .toString(16)
                .padStart(16, "0");
              setHoistedScript(hoistedScriptId(rel, i), {
                code,
                sourceFile: cleanPath,
                hash,
              });
            }
          }
        }

        // Strip the virtual style imports that the compiler emits:
        //   import '/abs/path/File.astro?astro&type=style&index=0&lang.css';
        // Bun has no resolver for that query-suffixed specifier. The actual
        // CSS content is already captured above via `result.css`. Multiple
        // <style> blocks produce back-to-back imports on a single line, so
        // the regex must not require each to be on its own line.
        let cleanedCode = compiledCode.replace(
          /import\s+['"][^'"]*\?astro&type=style[^'"]*['"];?/g,
          "",
        );
        cleanedCode = substituteImportMetaEnv(cleanedCode, "ts");
        cleanedCode = await materializeViteVirtualImports(cleanedCode, cleanPath);
        await collectCssSideEffectImports(cleanPath, cleanedCode, `astro:${rel}`);

        // In dev mode, append a version query to .astro/.scss/.sass/.json
        // import specifiers so that Bun's module cache is busted for
        // transitive imports (not just the top-level page). Without this,
        // editing a child component, stylesheet, or translation dictionary
        // doesn't cause it to be re-loaded.
        cleanedCode = bustDevImports(cleanedCode, cleanPath);

        return {
          contents: cleanedCode,
          loader: "ts",
        };
      });

      // ── `?url` imports ──
      // `import href from "./foo.js?url"` resolves to the asset's URL string
      // (Astro/Vite semantics) — the file is served/emitted as-is, not loaded as
      // a module. Without this Bun loads `foo.js?url` as JS and throws on the
      // missing default export. Registered before the image loader so `?url`
      // wins for every file type, including images.
      build.onLoad({ filter: /\?url$/ }, async (args) => {
        const cleanPath = stripQuery(args.path);
        const href = await registerUrlAsset(cleanPath);
        return {
          contents: `export default ${JSON.stringify(href)};`,
          loader: "js",
        };
      });

      // ── Virtual modules ──
      // Bun's default resolver rejects colon-containing specifiers (`astro:content`)
      // before our `onResolve` hook runs, so we register them via `build.module`,
      // which is Bun's dedicated virtual-module primitive and bypasses the
      // URL-scheme validation.
      const mod = (build as unknown as {
        module: (
          specifier: string,
          callback: () => { contents: string; loader: string },
        ) => void;
      }).module;

      // Under Astro every schema helper comes from one Zod: the one its Astro
      // ships (3 in Astro 5, 4 from Astro 6), which integrations import as
      // `astro/zod` and call with that major's API. Zod 3 and Zod 4 schemas do
      // not nest in each other, so `z`, `defineCollection`'s `image()` and
      // `reference()` are all built from that same Zod. Without astro installed
      // it is pletivo's own.
      let projectZod: string | undefined;
      const projectZodPath = (): string => {
        if (projectZod === undefined) {
          try {
            projectZod = Bun.resolveSync("astro/zod", process.cwd());
          } catch {
            projectZod = zodPath;
            if (resolvesFrom("astro/package.json", process.cwd())) {
              console.warn(
                "[pletivo] astro is installed but astro/zod does not resolve; using pletivo's Zod 4. " +
                  "Integrations written for Astro's Zod may fail. Check the astro install.",
              );
            }
          }
        }
        return projectZod;
      };

      mod("astro:content", () => ({
        loader: "ts",
        contents: `
          import { z } from ${JSON.stringify(projectZodPath())};
          import { defineCollectionWith, referenceWith } from ${JSON.stringify(contentCollectionPath)};
          export { getCollection, getEntry, getEntryBySlug, getDataEntryById, render } from ${JSON.stringify(contentPath)};
          export { z };
          export const defineCollection = defineCollectionWith(z);
          export const reference = (collection) => referenceWith(z, collection);
        `,
      }));

      mod("astro/loaders", () => ({
        loader: "ts",
        contents: `export { glob } from ${JSON.stringify(contentPath)};`,
      }));

      mod("astro/zod", () => ({
        loader: "ts",
        contents: `
          export { z, default } from ${JSON.stringify(projectZodPath())};
          export * from ${JSON.stringify(projectZodPath())};
        `,
      }));

      // `astro:components` — re-export the batch of .astro components
      // that ship with Astro itself (<Code>, <Debug>, <Font>, <Image>,
      // <Picture>, <ClientRouter>, …). These are real .astro files in
      // `astro/components/` and our .astro loader above compiles them
      // the same as user components. The re-export is resolved lazily
      // from the project's own `node_modules/astro` so pletivo doesn't
      // need Astro as a dep.
      mod("astro:components", () => ({
        loader: "ts",
        contents: `export * from "astro/components";`,
      }));

      // `astro:i18n` — re-export from the pletivo runtime module. The
      // backing module reads from runtime state that dev/build install
      // after loading the user's astro.config.*, so all .astro pages
      // that `import { ... } from "astro:i18n"` share the same view.
      mod("astro:i18n", () => ({
        loader: "ts",
        contents: `export * from ${JSON.stringify(i18nVirtualPath)};`,
      }));

      // `astro/middleware` too: Astro's own module pulls in its render core.
      for (const id of ["astro:middleware", "astro/middleware"]) {
        mod(id, () => ({
          loader: "ts",
          contents: `export { createContext, defineMiddleware, sequence, trySerializeLocals } from ${JSON.stringify(middlewarePath)};`,
        }));
      }

      // `astro:assets` — image optimization pipeline. Provides
      // `getImage()` and `imageConfig` that Astro's `<Image>` and
      // `<Picture>` components import, `inferRemoteSize()`, plus
      // re-exports the components themselves for convenience.
      mod("astro:assets", () => ({
        loader: "ts",
        contents: `
          export { getImage, imageConfig, inferRemoteSize } from ${JSON.stringify(imagePath)};
          export { default as Image } from "astro/components/Image.astro";
          export { default as Picture } from "astro/components/Picture.astro";
          export type LocalImageProps = Record<string, unknown>;
          export type RemoteImageProps = Record<string, unknown>;
        `,
      }));

      // `mrmime` — MIME type lookup. Astro's `Picture.astro` imports
      // this to map image formats to MIME types. Provide a shim so
      // the package doesn't need to be installed.
      mod("mrmime", () => ({
        loader: "js",
        contents: `
          const types = {
            '.avif': 'image/avif',
            '.gif': 'image/gif',
            '.heic': 'image/heic',
            '.heif': 'image/heif',
            '.jpeg': 'image/jpeg',
            '.jpg': 'image/jpeg',
            '.png': 'image/png',
            '.svg': 'image/svg+xml',
            '.tiff': 'image/tiff',
            '.webp': 'image/webp',
          };
          export function lookup(path) {
            if (!path) return undefined;
            const dot = path.lastIndexOf('.');
            if (dot === -1) return undefined;
            return types[path.slice(dot).toLowerCase()];
          }
        `,
      }));

      // ── Image file loader ──
      // Intercept ESM imports of image files (e.g. `import hero from
      // './hero.png'`) and return an ImageMetadata object with
      // dimensions read from the file header.
      // Vite-style `?raw` / `?inline` imports return the file content
      // as a default-exported string instead of image metadata.
      build.onLoad(
        { filter: /\.(png|jpe?g|webp|avif|gif|tiff|svg)(\?.*)?$/i },
        async (args) => {
          const cleanPath = stripQuery(args.path);

          // ?raw or ?inline → return file content as string
          if (/\?(raw|inline)\b/.test(args.path)) {
            const text = await Bun.file(cleanPath).text();
            return {
              contents: `export default ${JSON.stringify(text)};`,
              loader: "js",
            };
          }

          const probe = await probeAndRegisterImage(cleanPath);
          const src = imageUrlFor(cleanPath, probe.outputPath);
          const visible = { src, width: probe.width, height: probe.height, format: probe.format };
          // An SVG is also a component rendering itself inline, as under Astro.
          if (probe.format === "svg") {
            const contents = svgComponentModuleSource({
              runtimeSpecifier: shimPath,
              meta: visible,
              fsPath: cleanPath,
              contents: await Bun.file(cleanPath).text(),
            });
            if (contents === null) throw new Error(`${SVG_WITHOUT_ROOT}: ${cleanPath}`);
            return { contents, loader: "js" };
          }
          return {
            contents: `
              const meta = ${JSON.stringify(visible)};
              Object.defineProperty(meta, 'fsPath', { value: ${JSON.stringify(cleanPath)}, enumerable: false });
              export default meta;
            `,
            loader: "js",
          };
        },
      );

      // Vite's `?inline` CSS: the stylesheet as a string, minified as Vite's build minifies it,
      // and not a stylesheet of the page (`isCssSpecifier`). Bun's own `?raw` is the text.
      build.onLoad({ filter: /\.css\?(?:.*&)?inline(?:&|$)/ }, async (args) => {
        const css = (await minifyCss(await Bun.file(stripQuery(args.path)).text())).trimEnd();
        return { contents: `export default ${JSON.stringify(css)};`, loader: "js" };
      });

      mod("astro:config/client", () => ({ loader: "js", contents: astroConfigModuleSource(requireHostConfig(), "client") }));
      mod("astro:config/server", () => ({ loader: "js", contents: astroConfigModuleSource(requireHostConfig(), "server") }));
      mod("astro:env/client", () => ({ loader: "js", contents: envModule("client") }));
      mod("astro:env/server", () => ({ loader: "js", contents: envModule("server") }));

      // `astro/container` — experimental Container API shim. Lets
      // integrations render `.astro` components directly (typically
      // from `astro:build:done` hooks for post-build artifacts).
      // Backed by the renderer in `runtime/astro-container.ts`.
      mod("astro/container", () => ({
        loader: "ts",
        contents: `export { experimental_AstroContainer } from ${JSON.stringify(containerPath)};`,
      }));

      // `astro/config` — this Bun plugin is global, so the registration below
      // also shadows `astro/config` for the `await import()` that loads the
      // user's astro.config.*. Adapters/integrations pulled in there import a
      // growing surface from `astro/config` (e.g. `@astrojs/cloudflare` imports
      // `sessionDrivers`), which a hand-written shim can't keep up with. So when
      // astro is installed in the project, re-export the *real* `astro/config`
      // — the config then loads exactly as it would under Astro. The minimal
      // shim remains a fallback for projects without astro as a dependency
      // (`defineConfig`/`getViteConfig` are identity helpers; `envField` a noop
      // collector; the image-service helpers return empty descriptors).
      mod("astro/config", () => {
        let realConfig: string | null = null;
        try {
          realConfig = Bun.resolveSync("astro/config", process.cwd());
        } catch {
          realConfig = null;
        }
        if (realConfig) {
          return {
            loader: "ts",
            contents: `export * from ${JSON.stringify(realConfig)};`,
          };
        }
        return {
          loader: "ts",
          contents: `
            export function defineConfig(config) { return config; }
            export function getViteConfig(config) { return config; }
            export const envField = new Proxy({}, {
              get(_target, type) {
                // envField.string({...}), envField.number({...}), envField.boolean({...}), envField.enum({...})
                return (opts = {}) => ({ ...opts, type: String(type) });
              },
            });
            export function sharpImageService() { return {}; }
            export function squooshImageService() { return {}; }
            export function passthroughImageService() { return {}; }
          `,
        };
      });
    },
  });
}

function requireHostConfig(): AstroConfig {
  const config = getHost()?.config;
  if (config === undefined) throw new Error("astro:config is only available in an Astro project");
  return config;
}

// ── astro:env support ──────────────────────────────────────────────

let envFields: EnvField[] = [];

/** Parse the Astro config's `env` for `astro:env/*`; throws on a malformed schema. */
export function setEnvConfig(env: unknown): void {
  envFields = parseEnvConfig(env);
}

/** `astro:env/client` or `astro:env/server`, from the schema and `process.env` (Bun loads `.env`). */
function envModule(context: "client" | "server"): string {
  return envModuleSource(envFields, context, process.env);
}
