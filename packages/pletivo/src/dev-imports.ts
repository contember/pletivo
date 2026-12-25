/** Dev cache busting of one module's imports on the Bun host; see `@pletivo/core/dev-cache`. */

import { existsSync, readFileSync } from "fs";
import path from "path";
import { applyDevCacheBust, getDevVersion } from "@pletivo/core/dev-cache";
import { resolvePackageImport } from "@pletivo/core/package-imports";

/** The conditions Bun resolves a module of the dev server by. */
const BUN_CONDITIONS = ["bun", "node", "import", "default"];

/** `code` of the module at `file`, its relative and `#…` imports of project files at the current dev version. */
export function bustDevImports(code: string, file: string): string {
  return applyDevCacheBust(code, getDevVersion(), (specifier) => packageImportFile(specifier, file));
}

/**
 * The file of the importer's own package a `#…` import names, or null: a query cannot be put on the
 * specifier itself, where it would be part of the `imports` key. An import mapped to another package
 * stays as written, as that package's plain import does: at another URL it would be a second instance.
 * The map's target tells, not the path, which for a workspace package has no `node_modules` in it.
 */
export function packageImportFile(specifier: string, importer: string): string | null {
  const directory = path.dirname(importer);
  try {
    if (resolvePackageImport(nearestManifest(directory), specifier, BUN_CONDITIONS).kind !== "file") return null;
    const file = Bun.resolveSync(specifier, directory);
    // An installed package's own file does not change in dev.
    return path.isAbsolute(file) && !file.includes(`${path.sep}node_modules${path.sep}`) ? file : null;
  } catch {
    return null;
  }
}

/** The `package.json` a module in `from` belongs to; it is not looked for past a `node_modules`. */
function nearestManifest(from: string): unknown {
  for (let directory = from; path.basename(directory) !== "node_modules"; directory = path.dirname(directory)) {
    const file = path.join(directory, "package.json");
    if (existsSync(file)) return JSON.parse(readFileSync(file, "utf8"));
    if (path.dirname(directory) === directory) break;
  }
  return null;
}
