/** Dev cache busting of one module's imports on the Bun host; see `@pletivo/core/dev-cache`. */

import path from "path";
import { applyDevCacheBust, getDevVersion } from "@pletivo/core/dev-cache";

/** `code` of the module at `file`, its relative and `#…` imports of project files at the current dev version. */
export function bustDevImports(code: string, file: string): string {
  return applyDevCacheBust(code, getDevVersion(), (specifier) => packageImportFile(specifier, file));
}

/**
 * The project file a `#…` import names, or null: a query cannot be put on the specifier itself, where
 * it would be part of the `imports` key. A package's file stays as written: it does not change in dev,
 * and at another URL it would be a second instance.
 */
export function packageImportFile(specifier: string, importer: string): string | null {
  try {
    const file = Bun.resolveSync(specifier, path.dirname(importer));
    return path.isAbsolute(file) && !file.includes(`${path.sep}node_modules${path.sep}`) ? file : null;
  } catch {
    return null;
  }
}
