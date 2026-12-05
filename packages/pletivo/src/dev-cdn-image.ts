import fs from "node:fs";
import { resolvePublicFile } from "./dev-file-access";
import { fetchRemoteImage, type RemoteImageIo, type RemoteImagePolicy } from "./dev-remote-image";
import {
  formatFromContentType,
  formatFromPath,
  imageContentType,
  parseCdnCgiImageUrl,
  resolveCfTargetFormat,
  sharpUnavailableReason,
  transformCfImage,
} from "./image";

/**
 * The dev server's stand-in for Cloudflare's `/cdn-cgi/image/<options>/<source>` resizing.
 * In production these URLs are served by Cloudflare's edge; in dev the common subset is
 * reimplemented with sharp so the same markup renders locally.
 *
 * A local source is read from `public/` (`resolvePublicFile`); a remote one only as
 * `fetchRemoteImage` allows. A transform that fails answers an error and never the source
 * bytes, which for a remote source would make this route a proxy for whatever the URL holds.
 */
export interface CdnImageServerOptions {
  publicDir: string;
  remotePolicy: RemoteImagePolicy;
  /** Test seams; production uses sharp and the network. */
  transform?: typeof transformCfImage;
  remoteIo?: RemoteImageIo;
}

// Avoids re-encoding the same transform on every page load (e.g. a logo repeated across
// pages). Local sources are invalidated by mtime; remote sources are cached for the
// server's lifetime.
const CACHE_MAX = 256;

export function createCdnImageServer({ publicDir, remotePolicy, transform = transformCfImage, remoteIo }: CdnImageServerOptions) {
  const cache = new Map<string, { data: Uint8Array<ArrayBuffer>; contentType: string; mtimeMs: number }>();
  let warnedNoSharp = false;

  return async function serveCdnImage(req: Request, url: URL): Promise<Response> {
    const parsed = parseCdnCgiImageUrl(url.pathname);
    if (!parsed) return new Response("Bad image request", { status: 400 });
    const { options, source } = parsed;

    const isRemote = /^https?:\/\//.test(source);
    let sourceFormat = formatFromPath(source);
    let mtimeMs = 0;
    let localPath: string | null = null;
    if (!isRemote) {
      localPath = await resolvePublicFile(publicDir, source);
      if (localPath === null) return new Response("Image source not found", { status: 404 });
      mtimeMs = fs.statSync(localPath).mtimeMs;
    }

    const accept = req.headers.get("accept") ?? undefined;
    const targetFormat = resolveCfTargetFormat(options.format, sourceFormat, accept);
    const cacheKey = `${url.pathname}|${targetFormat}`;
    const cached = cache.get(cacheKey);
    if (cached && cached.mtimeMs === mtimeMs) {
      return new Response(cached.data, {
        headers: { "Content-Type": cached.contentType, "Cache-Control": "no-cache" },
      });
    }

    let bytes: Uint8Array<ArrayBuffer>;
    if (localPath === null) {
      const fetched = await fetchRemoteImage(source, remotePolicy, remoteIo);
      if (!fetched.ok) return new Response(fetched.message, { status: fetched.status });
      bytes = fetched.bytes;
      sourceFormat = formatFromContentType(fetched.contentType) ?? sourceFormat;
    } else {
      bytes = new Uint8Array(await Bun.file(localPath).arrayBuffer());
    }

    let data = bytes;
    let contentType = imageContentType(sourceFormat);
    try {
      const out = await transform(bytes, sourceFormat, options, accept);
      if (out) {
        data = out.data;
        contentType = out.contentType;
      } else if (sourceFormat !== "svg" && !warnedNoSharp) {
        // out === null → sharp unavailable or SVG: the original is served as it is. For a
        // non-SVG source that means sharp is unusable; say why once.
        warnedNoSharp = true;
        const reason = sharpUnavailableReason() ?? "sharp is unavailable";
        console.warn(`  /cdn-cgi/image requested but ${reason} — serving originals without resizing.`);
        console.warn("  Install native sharp for dev image resizing: bun add sharp");
      }
    } catch (e) {
      console.error(`cdn-cgi image transform failed for ${source}:`, e);
      return new Response("Image transform failed", { status: 415 });
    }

    cache.set(cacheKey, { data, contentType, mtimeMs });
    if (cache.size > CACHE_MAX) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    return new Response(data, {
      headers: { "Content-Type": contentType, "Cache-Control": "no-cache" },
    });
  };
}
