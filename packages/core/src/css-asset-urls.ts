/**
 * Relative `url()` targets in CSS, as `pletivo build` emits them: a content-hashed file,
 * or, below the inline limit, left for the bundler to inline as a `data:` URI. Shared so
 * the Workers host names the same file the Bun host writes. Reading the bytes and hashing
 * them stay with each host.
 */

import { shouldInlineAsset, type AssetsInlineLimit } from "./assets-inline";
import { cssPreludeRules, cssUrlTokens, type CssUrlToken } from "./css-imports";

/** The distinct relative `url()` targets in `css`, as written and trimmed, in source order. */
export function relativeCssAssetRefs(css: string): string[] {
  const refs = new Set<string>();
  for (const token of assetUrlTokens(css)) {
    const raw = token.target.trim();
    if (raw && isRelativeAssetRef(raw)) refs.add(raw);
  }
  return [...refs];
}

/** `css` with every `url()` whose trimmed target is a key of `urls` pointing at its value instead. */
export function replaceCssAssetUrls(css: string, urls: ReadonlyMap<string, string>): string {
  let out = "";
  let from = 0;
  for (const token of assetUrlTokens(css)) {
    const url = urls.get(token.target.trim());
    if (url === undefined) continue;
    out += `${css.slice(from, token.start)}url("${url}")`;
    from = token.end;
  }
  return out + css.slice(from);
}

/** The `url()` tokens that name an asset: an `@import url(…)` names a stylesheet, which the CSS pipeline resolves. */
function assetUrlTokens(css: string): CssUrlToken[] {
  const imports = cssPreludeRules(css).filter((rule) => rule.name === "import");
  const tokens = cssUrlTokens(css);
  if (imports.length === 0) return tokens;
  return tokens.filter((token) => !imports.some((rule) => token.start >= rule.start && token.start < rule.end));
}

function isRelativeAssetRef(ref: string): boolean {
  // `/…` is already a site-absolute URL; `#…` is an in-document fragment.
  return !/^(?:[a-z][a-z0-9+.-]*:|\/\/|\/|#)/i.test(ref);
}

export interface CssAssetRef {
  /** The URI-decoded path, relative to the stylesheet. */
  file: string;
  /** `?query` and `#fragment` as written, kept on the rewritten URL. */
  suffix: string;
}

/** Splits a relative target. A fragment selects a sub-resource inside an SVG and the browser still needs it. */
export function splitCssAssetRef(ref: string): CssAssetRef {
  const suffix = ref.match(/[?#].*$/)?.[0] ?? "";
  const target = suffix ? ref.slice(0, -suffix.length) : ref;
  return { file: decodeURI(target), suffix };
}

/**
 * Whether a reference is a file whatever its size: an SVG with a fragment, which selects a
 * sub-resource a `data:` URI cannot address. Vite's exception, before the limit; a font's
 * `?#iefix` is still inlined. Decided per reference: the same target without a fragment may be.
 */
export function needsCssAssetFile(ref: CssAssetRef): boolean {
  // Also after a query: `?v=2#i`.
  return ref.file.toLowerCase().endsWith(".svg") && ref.suffix.includes("#");
}

/** Whether a target is left for the bundler to inline. */
export function inlinesCssAsset(
  ref: CssAssetRef,
  bytes: Uint8Array,
  filePath: string,
  limit: AssetsInlineLimit,
): boolean {
  return !needsCssAssetFile(ref) && shouldInlineAsset(bytes, filePath, limit);
}

/** The emitted file name: `<stem>.<hash><ext>`, the stem reduced to URL-safe characters. */
export function cssAssetFileName(filePath: string, hash: string): string {
  const name = filePath.slice(Math.max(filePath.lastIndexOf("/"), filePath.lastIndexOf("\\")) + 1);
  const dot = name.lastIndexOf(".");
  const ext = dot <= 0 ? "" : name.slice(dot);
  const stem = (ext ? name.slice(0, -ext.length) : name).replace(/[^a-zA-Z0-9_-]+/g, "-") || "asset";
  return `${stem}.${hash}${ext}`;
}

/**
 * The media type Bun 1.4 writes into a `data:` URI it inlines for the listed extensions,
 * matched case-insensitively; others get application/octet-stream.
 * `packages/workers/test/css-data-uri-types.test.ts` checks every entry against `Bun.build`.
 */
export const DATA_URI_TYPES: Readonly<Record<string, string>> = {
  ".svg": "image/svg+xml",
  ".svgz": "image/svg+xml",
  ".png": "image/png",
  ".apng": "image/apng",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".jpe": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".bmp": "image/x-ms-bmp",
  ".tiff": "image/tiff",
  ".tif": "image/tiff",
  ".heic": "image/heic",
  ".heif": "image/heif",
  ".jp2": "image/jp2",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".ttc": "font/collection",
  ".eot": "application/vnd.ms-fontobject",
  ".mp4": "video/mp4",
  ".m4v": "video/x-m4v",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".ogv": "video/ogg",
  ".mp3": "audio/mpeg",
  ".wav": "audio/x-wav",
  ".ogg": "audio/ogg",
  ".oga": "audio/ogg",
  ".opus": "audio/ogg",
  ".m4a": "audio/x-m4a",
  ".aac": "audio/x-aac",
  ".flac": "audio/x-flac",
  ".weba": "audio/webm",
  ".mid": "audio/midi",
  ".midi": "audio/midi",
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".csv": "text/csv",
  ".wasm": "application/wasm",
  ".zip": "application/zip",
};

/** The `data:` URI Bun inlines a `url()` target below the limit as, in bundled CSS. */
export function cssAssetDataUri(filePath: string, bytes: Uint8Array): string {
  return `data:${dataUriType(filePath)};base64,${base64(bytes)}`;
}

function dataUriType(path: string): string {
  const slash = path.lastIndexOf("/");
  const dot = path.lastIndexOf(".");
  const extension = dot > slash ? path.slice(dot).toLowerCase() : "";
  return DATA_URI_TYPES[extension] ?? "application/octet-stream";
}

function base64(bytes: Uint8Array): string {
  let binary = "";
  // Chunked: spreading a whole file into one call overflows the argument limit.
  for (let at = 0; at < bytes.length; at += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  }
  return btoa(binary);
}
