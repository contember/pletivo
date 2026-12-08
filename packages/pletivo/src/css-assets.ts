import path from "path";
import fs from "fs/promises";
import type { BunPlugin } from "bun";
import { DEFAULT_ASSETS_INLINE_LIMIT, shouldInlineAsset, type AssetsInlineLimit } from "@pletivo/core/assets-inline";
import {
  cssAssetDataUri,
  cssAssetFileName,
  needsCssAssetFile,
  relativeCssAssetRefs,
  replaceCssAssetUrls,
  splitCssAssetRef,
  type CssAssetRef,
} from "@pletivo/core/css-asset-urls";
import { devAssetUrl } from "./url-asset";

/**
 * Assets referenced from CSS with `url()` — fonts, background images.
 *
 * Bun 1.3.14 inlines every `url()` target up to 131,071 B as a base64
 * `data:` URI and offers no threshold to change it, so a build that leans
 * on Bun alone ships whole webfonts inside the stylesheet with 33.5%
 * base64 overhead (and trips a `font-src 'self'` CSP, which does not
 * cover `data:`).
 *
 * The fix is to take the decision away from Bun: rewrite `url()` in the
 * CSS *before* Bun loads it, emitting anything at or above the inline
 * limit as a content-hashed file. The limit is Vite's `build.assetsInlineLimit`,
 * 4096 B unless the Astro config sets `vite.build.assetsInlineLimit`.
 *
 * The rewritten URL is a placeholder origin rather than the final `/…`
 * path: Bun tries to resolve absolute `url()` targets from disk and fails
 * the build, but leaves `http(s):` URLs alone. `stripCssAssetPlaceholders`
 * removes the origin from the built CSS, leaving the real path.
 */

const PLACEHOLDER_ORIGIN = "https://pletivo-asset-placeholder.invalid";

export interface CssAssetOptions {
  /** Directory the extracted files are written to. */
  outDir: string;
  /** URL prefix the rewritten `url()` points at, e.g. `/assets/`. */
  publicPath: string;
  /** Vite's `build.assetsInlineLimit`: assets strictly below it stay inline. */
  inlineLimit?: AssetsInlineLimit;
}

interface EmittedAsset {
  /** Public URL, without the placeholder origin. */
  url: string;
  bytes: number;
}

let options: CssAssetOptions | null = null;
/** Set by the dev server only, so a build never writes a `/@asset/` URL, whatever compiles before it configures. */
let devSourceAssets = false;
/**
 * Absolute source path → whether it is below the inline limit and the file written for it, so one
 * font is written once; `null` when it cannot be read. The inline decision is per reference: a
 * `#fragment` one needs the file even when a plain one to the same target is inlined.
 */
const sources = new Map<string, { inline: boolean; asset: EmittedAsset | null } | null>();

/**
 * Enable extraction and point it at a directory. Left unconfigured (dev,
 * unit tests) the CSS is untouched and Bun keeps inlining, which is what
 * a dev server wants anyway.
 */
export function configureCssAssets(next: CssAssetOptions | null): void {
  options = next;
  sources.clear();
}

/** Dev: a relative `url()` in unbundled CSS names the file through `/@asset/`. */
export function serveSourceCssAssetsInDev(): void {
  devSourceAssets = true;
}

/** Files written this build, for the build summary. */
export function emittedCssAssets(): EmittedAsset[] {
  const out: EmittedAsset[] = [];
  for (const source of sources.values()) {
    if (source?.asset) out.push(source.asset);
  }
  return out;
}

/** Turn placeholder origins in built CSS back into real URLs. */
export function stripCssAssetPlaceholders(css: string): string {
  return css.includes(PLACEHOLDER_ORIGIN) ? css.replaceAll(PLACEHOLDER_ORIGIN, "") : css;
}

/**
 * Rewrites `url()` targets in every `.css` file Bun loads. Registered
 * *after* `cssSideEffectBunPlugin`, which short-circuits source CSS —
 * that is emitted verbatim by the main pipeline, not through Bun.
 */
export function cssAssetBunPlugin(): BunPlugin {
  return {
    name: "pletivo-css-assets",
    setup(build) {
      build.onLoad({ filter: /\.css(\?.*)?$/ }, async (args) => {
        const active = options;
        if (!active) return undefined;
        const file = args.path.split("?", 1)[0];
        let source: string;
        try {
          source = await fs.readFile(file, "utf8");
        } catch {
          return undefined;
        }
        const rewritten = await rewriteCssAssetUrls(file, source, active);
        // Handing back the untouched text would work, but letting Bun
        // read the file itself keeps the no-asset case free.
        return rewritten === source ? undefined : { contents: rewritten, loader: "css" };
      });
    },
  };
}

/**
 * `rewriteCssAssetUrls` with the configured options, for CSS a plugin serves from memory
 * (this plugin reads only files on disk). Unchanged while extraction is off.
 */
export async function rewriteConfiguredCssAssetUrls(cssFile: string, css: string): Promise<string> {
  const active = options;
  return active ? await rewriteCssAssetUrls(cssFile, css, active) : css;
}

export async function rewriteCssAssetUrls(
  cssFile: string,
  css: string,
  active: CssAssetOptions,
): Promise<string> {
  const replacements = new Map<string, string>();
  for (const raw of relativeCssAssetRefs(css)) {
    const url = await emitCssAsset(cssFile, raw, active);
    if (url) replacements.set(raw, PLACEHOLDER_ORIGIN + url);
  }
  return replacements.size === 0 ? css : replaceCssAssetUrls(css, replacements);
}

async function emitCssAsset(
  cssFile: string,
  ref: string,
  active: CssAssetOptions,
): Promise<string | null> {
  const parsed = splitCssAssetRef(ref);
  const resolved = await resolveCssAsset(path.resolve(path.dirname(cssFile), parsed.file), parsed, active);
  return resolved.type === "file" ? resolved.url + parsed.suffix : null;
}

type ResolvedCssAsset = { type: "missing" } | { type: "inline" } | { type: "file"; url: string };

/** How one reference to `file` ships: inline below the limit, else the file written once per build. */
async function resolveCssAsset(file: string, ref: CssAssetRef, active: CssAssetOptions): Promise<ResolvedCssAsset> {
  let source = sources.get(file);
  if (source === undefined) {
    let bytes: Buffer;
    try {
      bytes = await fs.readFile(file);
    } catch {
      sources.set(file, null);
      return { type: "missing" };
    }
    const inline = shouldInlineAsset(bytes, file, active.inlineLimit ?? DEFAULT_ASSETS_INLINE_LIMIT);
    source = { inline, asset: null };
    sources.set(file, source);
    if (inline && !needsCssAssetFile(ref)) return { type: "inline" };
    source.asset = await writeCssAsset(file, bytes, active);
  }
  if (source === null) return { type: "missing" };
  if (source.inline && !needsCssAssetFile(ref)) return { type: "inline" };
  source.asset ??= await writeCssAsset(file, await fs.readFile(file), active);
  return { type: "file", url: source.asset.url };
}

/**
 * Relative `url()`s in CSS pletivo emits without bundling it (a source sheet under `srcDir`,
 * Tailwind's output, an `.astro` `<style>`), which is not served from beside its source. As Vite
 * rewrites them: in a build the file under `assets/`, or below the inline limit the `data:` URI
 * Bun writes for a bundled sheet; in dev the file from `/@asset/`; before either is set up, not
 * at all. A target that is not a file,
 * or whose `%` escapes do not decode, is left as written, as Vite leaves it.
 */
export async function rewriteSourceCssAssetUrls(cssFile: string, css: string): Promise<string> {
  const active = options;
  if (!active && !devSourceAssets) return css;
  const replacements = new Map<string, string>();
  for (const raw of relativeCssAssetRefs(css)) {
    let ref: CssAssetRef;
    try {
      ref = splitCssAssetRef(raw);
    } catch {
      continue;
    }
    const file = path.resolve(path.dirname(cssFile), ref.file);
    const url = active ? await builtSourceCssAssetUrl(file, ref, active) : await devSourceCssAssetUrl(file, ref);
    if (url !== null) replacements.set(raw, url);
  }
  return replacements.size === 0 ? css : replaceCssAssetUrls(css, replacements);
}

async function builtSourceCssAssetUrl(file: string, ref: CssAssetRef, active: CssAssetOptions): Promise<string | null> {
  const resolved = await resolveCssAsset(file, ref, active);
  if (resolved.type === "missing") return null;
  if (resolved.type === "file") return resolved.url + ref.suffix;
  return cssAssetDataUri(file, await fs.readFile(file));
}

async function devSourceCssAssetUrl(file: string, ref: CssAssetRef): Promise<string | null> {
  const stat = await fs.stat(file).catch(() => null);
  if (!stat?.isFile()) return null;
  // The query is the dev route's own; only a fragment carries over.
  const fragment = ref.suffix.match(/#.*$/)?.[0] ?? "";
  return devAssetUrl(file) + fragment;
}

async function writeCssAsset(file: string, bytes: Buffer, active: CssAssetOptions): Promise<EmittedAsset> {
  const hasher = new Bun.CryptoHasher("md5");
  hasher.update(bytes);
  const name = cssAssetFileName(file, hasher.digest("hex").slice(0, 8));

  await fs.mkdir(active.outDir, { recursive: true });
  await fs.writeFile(path.join(active.outDir, name), bytes);

  return { url: active.publicPath + name, bytes: bytes.byteLength };
}
