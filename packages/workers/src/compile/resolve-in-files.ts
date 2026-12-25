import { PackageImportError, resolvePackageImport } from "@pletivo/core/package-imports";
import type { ProjectFiles } from "../project-store.ts";
import { extensionOf } from "./module-kind.ts";

/**
 * The project path a project file's `#…` import names through the nearest `package.json` of the file
 * map, its query kept: still to be looked up, as a relative specifier's path is. `null` when the map
 * names another package, which only the artifact answers, or does not answer at all.
 */
export function packageImportInFiles(
  importer: string,
  specifier: string,
  conditions: readonly string[],
  files: Pick<ProjectFiles, "get">,
): string | null {
  const segments = importer.split("/").slice(0, -1);
  while (true) {
    const directory = segments.length === 0 ? "" : `${segments.join("/")}/`;
    const source = files.get(`${directory}package.json`);
    if (source !== undefined) {
      try {
        const target = resolvePackageImport(JSON.parse(source), specifier, conditions);
        // `./` and a path with no `..`: `resolvePackageImport` refuses one.
        return target.kind === "file" ? directory + target.path.slice(2) : null;
      } catch (error) {
        // Left to the artifact, whose missing answer names the import. Prepare names the reason.
        if (error instanceof PackageImportError || error instanceof SyntaxError) return null;
        throw error;
      }
    }
    if (segments.pop() === undefined) return null;
  }
}

/** Extensions tried when a specifier names no key, in Bun's resolver order so both hosts agree. */
const IMPLIED_EXTENSIONS = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".astro", ".mts", ".cts"];

/**
 * What a resolved specifier names in the file map: extensionless and `./x.js`-for-`x.ts`
 * specifiers included. Every graph walker uses this so they agree on the file.
 */
export function resolveInFiles(
  resolved: string,
  files: ProjectFiles,
): string | null {
  if (files.has(resolved)) return resolved;
  const extension = extensionOf(resolved);
  // Before the implied-extension pass, or `util.js.ts` would be looked for first.
  if (extension === ".js" || extension === ".mjs" || extension === ".cjs") {
    const stem = resolved.slice(0, -extension.length);
    for (const candidate of [".ts", ".tsx", ".mts", ".cts"]) {
      if (files.has(stem + candidate)) return stem + candidate;
    }
  }
  if (extension === "") {
    for (const candidate of IMPLIED_EXTENSIONS) {
      if (files.has(resolved + candidate)) return resolved + candidate;
    }
    for (const candidate of IMPLIED_EXTENSIONS) {
      if (files.has(`${resolved}/index${candidate}`)) return `${resolved}/index${candidate}`;
    }
  }
  return null;
}
