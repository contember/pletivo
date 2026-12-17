/**
 * What both hosts have to agree on about an image: its size, its name, and its URL.
 *
 * The Bun host can open a file and hand it to sharp; a Worker Loader isolate can do
 * neither. What is left when you take the filesystem away is still most of the work —
 * reading a PNG header, naming `_astro/hero.<hash>.png`, deciding what `<Image>`
 * renders — and none of it is host-specific, so it lives here and runs on both.
 *
 * The seam is `ImageHost`, the same shape `ContentHost` has for collections: it
 * answers *what this host can do about the bytes*, never *what an image means*. The
 * Bun host installs one that queues a sharp transform; the Workers host installs
 * nothing, because an isolate cannot transform an image and says so by choosing a
 * passthrough service instead of pretending.
 */

import { withBase } from "@pletivo/runtime/base";
import { md5Hex } from "./md5";
import {
  resolveImageService,
  type ImageMetadata,
  type ImageProcessing,
  type ImageService,
  type ImageServiceConfig,
} from "./image-service";

export type { ImageMetadata };

// ── Types ──────────────────────────────────────────────────────────────

export interface GetImageResult {
  rawOptions: Record<string, unknown>;
  options: Record<string, unknown>;
  src: string;
  srcSet: { values: SrcSetValue[]; attribute: string };
  attributes: Record<string, unknown>;
}

export interface SrcSetValue {
  url: string;
  descriptor: string;
}

export interface ImageTransformEntry {
  sourcePath: string;
  outputPath: string;
  width?: number;
  height?: number;
  format: string;
  quality?: number | string;
  processing?: ImageProcessing;
}

export interface ImageDimensions {
  width: number;
  height: number;
  format: string;
}

/**
 * The part of an image pipeline only a host can perform.
 *
 * One method, because there is only one thing a host does that this module cannot:
 * remember that a file has to be produced. A host with no way to produce one — an
 * isolate — installs nothing and pairs that with a passthrough image service, so the
 * URL it emits names bytes that already exist.
 */
export interface ImageHost {
  registerTransform(entry: ImageTransformEntry): void;
}

let imageHost: ImageHost = { registerTransform: () => {} };

export function setImageHost(host: ImageHost): void {
  imageHost = host;
}

// ── Runtime state ──────────────────────────────────────────────────────

let imageMode: "dev" | "build" = "dev";

export function setImageMode(mode: "dev" | "build"): void {
  imageMode = mode;
}

export function getImageMode(): "dev" | "build" {
  return imageMode;
}

let imageService: ImageService = resolveImageService(undefined);

export function setImageService(service: ImageServiceConfig | undefined): void {
  imageService = resolveImageService(service);
}

export function getImageService(): ImageService {
  return imageService;
}

/** What `astro:assets` exports under this name. Read by user code, not by this module. */
export const imageConfig: Record<string, unknown> = {
  experimentalLayout: undefined,
  experimentalResponsiveImages: false,
  service: { entrypoint: "" },
  domains: [],
  remotePatterns: [],
};

// ── Paths, without a path module ───────────────────────────────────────
//
// `node:path` would resolve here, but the same code is bundled into the render
// isolate, where a Node shim is a dependency this does not need for two string
// operations. Both separators are handled so a Windows host names a file the way a
// POSIX one does.

/** The last segment of a path, with `extensionOf` removed when `stripExtension`. */
export function baseNameOf(file: string, stripExtension = false): string {
  const at = Math.max(file.lastIndexOf("/"), file.lastIndexOf("\\"));
  const name = at === -1 ? file : file.slice(at + 1);
  if (!stripExtension) return name;
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? name : name.slice(0, dot);
}

/** A path's extension, dot included, or `""`. */
export function extensionOf(file: string): string {
  const name = baseNameOf(file);
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? "" : name.slice(dot);
}

/**
 * Where an image is emitted, given its source path and the hash of its bytes.
 *
 * Content-addressed and therefore identical on both hosts for identical bytes, which
 * is what lets a page rendered in an isolate link to a file a Bun build wrote.
 */
export function imageOutputPath(sourcePath: string, contentHash: string): string {
  return `_astro/${baseNameOf(sourcePath, true)}.${contentHash}${extensionOf(sourcePath)}`;
}

const IMAGE_CONTENT_TYPES: Record<string, string> = {
  webp: "image/webp",
  avif: "image/avif",
  heic: "image/heic",
  heif: "image/heif",
  jpeg: "image/jpeg",
  jpg: "image/jpeg",
  png: "image/png",
  gif: "image/gif",
  svg: "image/svg+xml",
};

/** What to serve an image as. Unknown formats stay bytes rather than claiming a type. */
export function imageContentType(format: string): string {
  return IMAGE_CONTENT_TYPES[format] ?? "application/octet-stream";
}

/** The content hash an output path carries: `md5(bytes)`, first 8 hex characters. */
export function imageContentHash(bytes: Uint8Array): string {
  return md5Hex(bytes).slice(0, 8);
}

/** Build an ImageMetadata with `fsPath` non-enumerable so it doesn't leak through JSON.stringify. */
export function makeImageMetadata(parts: {
  src: string;
  width: number;
  height: number;
  format: string;
  fsPath: string;
}): ImageMetadata {
  const { fsPath, ...visible } = parts;
  const meta = { ...visible } as ImageMetadata;
  Object.defineProperty(meta, "fsPath", { value: fsPath, enumerable: false });
  return meta;
}

// ── Pure JS image dimension reader ─────────────────────────────────────

/**
 * Width, height and format straight out of an image's header.
 *
 * Pure: it takes bytes, not a path. That is what lets the same reader serve a Bun
 * build reading a file and a Worker holding an upload it has never written down.
 * `label` only names the input in the error.
 */
export function readImageDimensions(
  input: ArrayBuffer | Uint8Array,
  label: string,
): ImageDimensions {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  // PNG: 8-byte signature, IHDR width at 16, height at 20 (BE uint32)
  if (
    bytes.length > 24 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    return {
      width: view.getUint32(16),
      height: view.getUint32(20),
      format: "png",
    };
  }

  // GIF: "GIF87a" or "GIF89a", width at 6 (LE uint16), height at 8
  if (
    bytes.length > 10 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46
  ) {
    return {
      width: view.getUint16(6, true),
      height: view.getUint16(8, true),
      format: "gif",
    };
  }

  // JPEG: scan markers for SOF0, SOF1 or SOF2, as image-size does
  if (bytes.length > 2 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    let offset = 2;
    let orientation = 0;
    while (offset < bytes.length - 9) {
      if (bytes[offset] !== 0xff) break;
      const marker = bytes[offset + 1];
      // SOF0, SOF1 or SOF2 — frame header with dimensions
      if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
        const height = view.getUint16(offset + 5);
        const width = view.getUint16(offset + 7);
        // As Astro's imageMetadata: an EXIF orientation of 5-8 turns the image a quarter.
        return orientation >= 5
          ? { width: height, height: width, format: "jpeg" }
          : { width, height, format: "jpeg" };
      }
      // Skip segment
      if (marker === 0xd9) break; // EOI
      if (marker === 0xda) break; // SOS — no more metadata
      const segLen = view.getUint16(offset + 2);
      if (marker === 0xe1 && offset + 2 + segLen <= bytes.length) {
        orientation = exifOrientation(view, offset + 4, offset + 2 + segLen) ?? orientation;
      }
      offset += 2 + segLen;
    }
    // Fallback: JPEG without findable SOF
    return { width: 0, height: 0, format: "jpeg" };
  }

  // WebP: "RIFF" + "WEBP" container
  if (
    bytes.length > 30 &&
    view.getUint32(0) === 0x52494646 && // RIFF
    view.getUint32(8) === 0x57454250 // WEBP
  ) {
    const chunkFourCC = String.fromCharCode(
      bytes[12],
      bytes[13],
      bytes[14],
      bytes[15],
    );
    if (chunkFourCC === "VP8 " && bytes.length > 29) {
      return {
        width: view.getUint16(26, true) & 0x3fff,
        height: view.getUint16(28, true) & 0x3fff,
        format: "webp",
      };
    }
    if (chunkFourCC === "VP8L" && bytes.length > 24) {
      const bits = view.getUint32(21, true);
      return {
        width: (bits & 0x3fff) + 1,
        height: ((bits >> 14) & 0x3fff) + 1,
        format: "webp",
      };
    }
    if (chunkFourCC === "VP8X" && bytes.length > 29) {
      return {
        width:
          (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16)) + 1,
        height:
          (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16)) + 1,
        format: "webp",
      };
    }
    return { width: 0, height: 0, format: "webp" };
  }

  // HEIF/AVIF: an ISO BMFF file whose `ftyp` names one of image-size's HEIF brands.
  if (bytes.length > 12 && ascii(bytes, 4, 8) === "ftyp") {
    const format = heifFormat(bytes);
    if (format !== undefined) return { ...heifDimensions(bytes, view), format };
  }

  // SVG: an `<svg` within the first kilobyte, where image-size looks for one.
  const head = new TextDecoder().decode(
    bytes.slice(0, Math.min(1000, bytes.length)),
  );
  if (head.includes("<svg") || head.trimStart().startsWith("<?xml")) {
    return { ...svgDimensions(new TextDecoder().decode(bytes)), format: "svg" };
  }

  throw new Error(`Unsupported image format: ${label}`);
}

function ascii(bytes: Uint8Array, start: number, end: number): string {
  return String.fromCharCode(...bytes.subarray(start, end));
}

/**
 * The EXIF orientation tag (0x0112) of IFD0 in a JPEG APP1 segment whose data spans
 * [start, end), or undefined. Every read is bounds-checked: a corrupt block is ignored.
 */
function exifOrientation(view: DataView, start: number, end: number): number | undefined {
  // "Exif\0\0", then a TIFF header: byte order, 42, the IFD0 offset.
  if (end - start < 14 || view.getUint32(start) !== 0x45786966 || view.getUint16(start + 4) !== 0) return undefined;
  const tiff = start + 6;
  const order = view.getUint16(tiff);
  if (order !== 0x4949 && order !== 0x4d4d) return undefined;
  const little = order === 0x4949;
  const ifd = tiff + view.getUint32(tiff + 4, little);
  if (ifd + 2 > end) return undefined;
  const count = view.getUint16(ifd, little);
  for (let i = 0; i < count; i++) {
    const entry = ifd + 2 + i * 12;
    if (entry + 12 > end) return undefined;
    if (view.getUint16(entry, little) !== 0x0112) continue;
    // A SHORT with one value, as image-size reads it; anything else is not a usable orientation.
    if (view.getUint16(entry + 2, little) !== 3 || view.getUint32(entry + 4, little) !== 1) return undefined;
    return view.getUint16(entry + 8, little);
  }
  return undefined;
}

// image-size's HEIF reader, which Astro vendors (astro/src/assets/utils/vendor/image-size/types/heif.ts).
const HEIF_BRANDS: Record<string, string> = {
  avif: "avif",
  avis: "avif",
  mif1: "heif",
  msf1: "heif",
  heic: "heic",
  heix: "heic",
  hevc: "heic",
  hevx: "heic",
};

interface IsoBox {
  offset: number;
  size: number;
}

/** The first box named `name` among siblings in [offset, end); undefined once one runs past the bytes. */
function findIsoBox(bytes: Uint8Array, view: DataView, name: string, offset: number, end = bytes.length): IsoBox | undefined {
  while (offset + 8 <= Math.min(end, bytes.length)) {
    const size = view.getUint32(offset);
    if (bytes.length - offset < size) return undefined;
    if (ascii(bytes, offset + 4, offset + 8) === name) return { offset, size };
    offset += size > 0 ? size : 8;
  }
  return undefined;
}

/** The format a HEIF `ftyp` names: AVIF over HEIC over HEIF among its brands, as image-size picks. */
function heifFormat(bytes: Uint8Array): string | undefined {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const size = view.getUint32(0);
  if (size < 12 || size > bytes.length || !(ascii(bytes, 8, 12) in HEIF_BRANDS)) return undefined;
  const brands = new Set<string>();
  for (let at = 8; at + 4 <= size; at += 4) brands.add(HEIF_BRANDS[ascii(bytes, at, at + 4)] ?? "");
  if (brands.has("avif")) return "avif";
  if (brands.has("heic")) return "heic";
  return "heif";
}

/**
 * The first `ispe` (image spatial extents) in meta/iprp/ipco. image-size also subtracts a `clap`'s
 * width denominator, which is not a crop; pletivo reports the uncropped size instead.
 */
function heifDimensions(bytes: Uint8Array, view: DataView): { width: number; height: number } {
  const meta = findIsoBox(bytes, view, "meta", 0);
  const iprp = meta && findIsoBox(bytes, view, "iprp", meta.offset + 12);
  const ipco = iprp && findIsoBox(bytes, view, "ipco", iprp.offset + 8);
  const ispe = ipco && findIsoBox(bytes, view, "ispe", ipco.offset + 8, ipco.offset + ipco.size);
  // Too few bytes yet, or no size: 0 lets inferRemoteSize read on.
  if (!ipco || !ispe || ispe.offset + 20 > ipco.offset + ipco.size) return { width: 0, height: 0 };
  return { width: view.getUint32(ispe.offset + 12), height: view.getUint32(ispe.offset + 16) };
}

// The SVG reader of image-size, which Astro vendors (astro/src/assets/utils/vendor/image-size/types/svg.ts).
const SVG_ROOT = /<svg\s([^>"']|"[^"]*"|'[^']*')*>/;
const SVG_WIDTH = /\swidth=(['"])([^%]+?)\1/;
const SVG_HEIGHT = /\sheight=(['"])([^%]+?)\1/;
const SVG_VIEWBOX = /\sviewBox=(['"])(.+?)\1/i;
const SVG_UNITS: Record<string, number> = {
  in: 96,
  cm: 96 / 2.54,
  em: 16,
  ex: 8,
  m: (96 / 2.54) * 100,
  mm: 96 / 2.54 / 10,
  pc: 96 / 72 / 12,
  pt: 96 / 72,
  px: 1,
};
const SVG_LENGTH = new RegExp(`^([0-9.]+(?:e\\d+)?)(${Object.keys(SVG_UNITS).join("|")})?$`);

function svgLength(value: string | undefined): number {
  const match = value === undefined ? null : SVG_LENGTH.exec(value);
  if (!match) return 0;
  return Math.round(Number(match[1]) * (match[2] === undefined ? 1 : SVG_UNITS[match[2]]));
}

/**
 * The root `<svg>`'s `width` and `height`; one of them, or both, from its `viewBox`.
 * 0 where the file gives neither, where image-size throws and Astro fails the import:
 * pletivo keeps such an SVG importable.
 */
function svgDimensions(text: string): { width: number; height: number } {
  const root = SVG_ROOT.exec(text)?.[0];
  if (root === undefined) return { width: 0, height: 0 };
  const width = svgLength(SVG_WIDTH.exec(root)?.[2]);
  const height = svgLength(SVG_HEIGHT.exec(root)?.[2]);
  if (width && height) return { width, height };
  const viewBox = SVG_VIEWBOX.exec(root)?.[2].split(" ");
  if (viewBox === undefined) return { width, height };
  const boxWidth = svgLength(viewBox[2]);
  const boxHeight = svgLength(viewBox[3]);
  // A zero-sized viewBox has no ratio; image-size answers NaN or Infinity there.
  if (!boxWidth || !boxHeight) return { width, height };
  const ratio = boxWidth / boxHeight;
  if (width) return { width, height: Math.floor(width / ratio) };
  if (height) return { width: Math.floor(height * ratio), height };
  return { width: boxWidth, height: boxHeight };
}

// ── inferRemoteSize() ──────────────────────────────────────────────────

/**
 * `astro:assets`' `inferRemoteSize`: the size of a remote image, read from as few of
 * its bytes as the header needs (astro/src/assets/utils/remoteProbe.ts).
 */
export async function inferRemoteSize(url: string): Promise<ImageDimensions> {
  const response = await fetch(url);
  if (!response.body || !response.ok) {
    throw new Error(`Failed to get the dimensions for ${url}.`);
  }

  const reader = response.body.getReader();
  let received = new Uint8Array();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const joined = new Uint8Array(received.length + value.length);
    joined.set(received, 0);
    joined.set(value, received.length);
    received = joined;

    let dimensions: ImageDimensions | undefined;
    try {
      dimensions = readImageDimensions(received, url);
    } catch {
      // Too few bytes yet to recognise the format.
    }
    // A reader that recognised the format but found no size has not seen the header yet.
    if (dimensions?.width && dimensions.height) {
      await reader.cancel();
      return dimensions;
    }
  }
  throw new Error(`Could not process image metadata for \`${url}\`.`);
}

// ── getImage() ─────────────────────────────────────────────────────────

function computeHash(...parts: (string | number | undefined)[]): string {
  return md5Hex(parts.map(String).join("|")).slice(0, 8);
}

/** An imported image; an SVG import is a component function carrying the same fields. */
function isImageMetadata(src: unknown): src is ImageMetadata {
  return (
    (typeof src === "object" || typeof src === "function") &&
    src !== null &&
    "src" in src &&
    "width" in src &&
    "height" in src &&
    "format" in src
  );
}

function parseOptionalNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = parseInt(value, 10);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function parseOptionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function parseQualityOption(value: unknown): number | string | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") return value;
  return undefined;
}

function parseWidths(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  const widths: number[] = [];
  for (const item of value) {
    const width = parseOptionalNumber(item);
    if (width && width > 0) widths.push(width);
  }
  return widths;
}

function getDefaultExport(value: unknown): unknown {
  if (typeof value === "object" && value !== null && "default" in value) {
    return value.default;
  }
  return value;
}

/** The dev server's URL for an original file. Build mode never reaches it. */
export function devImageUrl(fsPath: string): string {
  // Encoded: `&`, `+`, `#` or `%` in a path would cut the query short. `/` stays readable.
  const f = encodeURIComponent(fsPath).replaceAll("%2F", "/");
  return withBase(`/@image/${encodeURIComponent(baseNameOf(fsPath))}?f=${f}`);
}

export async function getImage(
  options: Record<string, unknown>,
): Promise<GetImageResult> {
  const src = getDefaultExport(await options.src);

  const metadata = isImageMetadata(src) ? src : null;
  const srcPath = metadata ? metadata.src : String(src ?? "");
  const fsPath = metadata?.fsPath;

  // Compute dimensions
  const origW = metadata?.width;
  const origH = metadata?.height;
  let width = parseOptionalNumber(options.width);
  let height = parseOptionalNumber(options.height);

  if (origW && origH) {
    const ratio = origW / origH;
    if (width && !height) height = Math.round(width / ratio);
    else if (height && !width) width = Math.round(height * ratio);
    else if (!width && !height) {
      width = origW;
      height = origH;
    }
  }

  // Output format — SVG stays SVG, otherwise default to webp
  const sourceFormat = metadata?.format ?? "png";
  const requestedFormat = parseOptionalString(options.format);
  const format =
    requestedFormat ?? (sourceFormat === "svg" ? "svg" : "webp");
  const quality = parseQualityOption(options.quality);
  const fit = parseOptionalString(options.fit);

  // Compute deterministic output path
  const hash = computeHash(srcPath, width, height, format, quality);
  const outputFile = `_astro/${baseNameOf(srcPath, true)}.${hash}.${format}`;

  let finalSrc: string;
  let srcSet: { values: SrcSetValue[]; attribute: string } = {
    values: [],
    attribute: "",
  };

  if (imageMode === "build") {
    if (fsPath) {
      if (imageService.processing === "transform") {
        // On-disk source: optimize/copy it into _astro/ after render.
        imageHost.registerTransform({
          sourcePath: fsPath,
          outputPath: outputFile,
          width,
          height,
          format,
          quality,
          processing: "transform",
        });
      }
      finalSrc = imageService.getURL({
        src: srcPath,
        outputPath: outputFile,
        width,
        height,
        sourceFormat,
        outputFormat: format,
        requestedFormat,
        quality,
        fit,
      });
      if (imageService.supportsResponsive && sourceFormat !== "svg") {
        const widths = parseWidths(options.widths);
        if (widths.length) {
          const values = widths.map((responsiveWidth) => ({
            url: imageService.getURL({
              src: srcPath,
              outputPath: outputFile,
              width: responsiveWidth,
              sourceFormat,
              outputFormat: format,
              requestedFormat,
              quality,
              fit,
            }),
            descriptor: `${responsiveWidth}w`,
          }));
          srcSet = {
            values,
            attribute: values.map((v) => `${v.url} ${v.descriptor}`).join(", "),
          };
        }
      }
    } else {
      // Bare string src with no on-disk source: a public-root path
      // (e.g. "/uploads/foo.jpg") or a remote URL. Astro does not run
      // these through the asset pipeline, so pass the reference through
      // unchanged. Public files are emitted and hashed separately — the
      // rendered HTML is rewritten against the public manifest — and
      // remote URLs are fetched by the browser.
      finalSrc = srcPath;
    }
  } else {
    // Dev mode — serve original file
    finalSrc = fsPath ? devImageUrl(fsPath) : srcPath;
  }

  // Build HTML attributes — only include image-relevant ones
  const attributes: Record<string, unknown> = {};
  if (width) attributes.width = width;
  if (height) attributes.height = height;
  attributes.loading = options.loading ?? "lazy";
  attributes.decoding = options.decoding ?? "async";
  if (options.alt !== undefined) attributes.alt = options.alt;

  // Pass through data-* and common HTML attributes.
  for (const [k, v] of Object.entries(options)) {
    if (
      k.startsWith("data-") ||
      k === "class" ||
      k === "style" ||
      k === "id" ||
      k === "role" ||
      k === "sizes" ||
      k === "fetchpriority"
    ) {
      attributes[k] = v;
    }
  }

  return {
    rawOptions: { ...options, src },
    options: { ...options, src, width, height, format },
    src: finalSrc,
    srcSet,
    attributes,
  };
}
