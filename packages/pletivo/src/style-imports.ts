/** Where an `.astro` `<style>` `@import` resolves on the Bun host: the loader and the incremental graph agree. */

import { statSync } from "fs";
import path from "path";
import type { TransformOptions } from "@astrojs/compiler";
import { stylesInlineImports } from "@pletivo/core/css-imports";
import { inlineCssImports, type CssImportHost } from "@pletivo/core/css-inline-imports";

/**
 * The compiler's `preprocessStyle` for `file`: a CSS block's `@import`s inlined before
 * scoping, as Astro's Vite `preprocessCSS` does. Pushes onto `files` every file read, and every
 * file an import looked for and did not find: the block changes when one appears.
 */
export function inlineStyleImports(file: string, files: string[]): NonNullable<TransformOptions["preprocessStyle"]> {
  const host = styleImportHost(files);
  // A promise every time: the Go program awaits the answer, and panics on a `null` one.
  return async (content, attrs) => {
    if (!stylesInlineImports(attrs.lang)) return { code: content };
    const inlined = await inlineCssImports(content, file, host);
    files.push(...inlined.files);
    return { code: inlined.css };
  };
}

/**
 * As Vite's CSS resolver: the file next to the importer, or that name plus `.css`; for a bare
 * specifier then a package's stylesheet. A root-relative one stays as written.
 */
function styleImportHost(missing: string[]): CssImportHost {
  return {
    async resolve(specifier, importer) {
      if (specifier.startsWith("/")) return null;
      const dir = path.dirname(importer);
      const local = path.resolve(dir, specifier);
      const candidates = local.endsWith(".css") ? [local] : [local, `${local}.css`];
      const found = candidates.find(isFile);
      if (found !== undefined) return found;
      missing.push(...candidates);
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
}

function isFile(file: string): boolean {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}
