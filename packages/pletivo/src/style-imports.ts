/** Where an `.astro` `<style>` `@import` resolves on the Bun host: the loader and the incremental graph agree. */

import { statSync } from "fs";
import path from "path";
import type { TransformOptions } from "@astrojs/compiler";
import { inlineCssImports, type CssImportHost } from "@pletivo/core/css-inline-imports";

/**
 * The compiler's `preprocessStyle` for `file`: a plain-CSS block's `@import`s inlined before
 * scoping, as Astro's Vite `preprocessCSS` does. Every file read is pushed onto `files`.
 */
export function inlineStyleImports(file: string, files: string[]): NonNullable<TransformOptions["preprocessStyle"]> {
  // A promise every time: the Go program awaits the answer, and panics on a `null` one.
  return async (content, attrs) => {
    if ((attrs.lang ?? "css").toLowerCase() !== "css") return { code: content };
    const inlined = await inlineCssImports(content, file, styleImportHost);
    files.push(...inlined.files);
    return { code: inlined.css };
  };
}

/**
 * Where a `<style>` `@import` resolves, as Vite's CSS resolver: a bare specifier names a file
 * next to the importer first, then a package's. A root-relative one stays as written.
 */
const styleImportHost: CssImportHost = {
  async resolve(specifier, importer) {
    if (specifier.startsWith("/")) return null;
    const dir = path.dirname(importer);
    const local = path.resolve(dir, specifier);
    if (isFile(local)) return local;
    if (specifier.startsWith(".")) return null;
    try {
      const resolved = Bun.resolveSync(specifier, dir);
      return resolved.endsWith(".css") ? resolved : null;
    } catch {
      return null;
    }
  },
  async read(file) {
    try {
      return await Bun.file(file).text();
    } catch {
      return null;
    }
  },
};

function isFile(file: string): boolean {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}
