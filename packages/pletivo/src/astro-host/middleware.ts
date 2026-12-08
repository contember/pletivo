/**
 * Astro middleware in a project: its `src/middleware` module, and what integrations register
 * through `addMiddleware`. Pletivo runs none of it, so each is named where it would be skipped.
 */

import { statSync } from "fs";
import path from "path";
import type { AddedMiddleware } from "./runner";

/**
 * Vite's default `resolve.extensions`, in its order, which Astro resolves `src/middleware` and
 * `src/middleware/index` with. `.json` is left out: Astro picks it up, and its build then fails.
 */
const MIDDLEWARE_EXTENSIONS = [".mjs", ".js", ".mts", ".ts", ".jsx", ".tsx"];

export interface ProjectMiddleware {
  /** The project file, or the integration that added it. */
  source: string;
  /** `src/middleware`, or `addMiddleware` with its entrypoint. */
  kind: "file" | "integration";
  entrypoint: string;
}

/**
 * Every middleware the project declares, its own file first. `added` is the Astro host's
 * `addedMiddleware`; `null` outside an Astro project, which has no middleware.
 */
export function projectMiddleware(
  projectRoot: string,
  srcDir: string,
  added: readonly AddedMiddleware[] | null,
): ProjectMiddleware[] {
  if (added === null) return [];
  const found: ProjectMiddleware[] = [];
  const file = middlewareFile(path.resolve(projectRoot, srcDir));
  if (file !== null) {
    const relative = path.relative(projectRoot, file).split(path.sep).join("/");
    found.push({ source: relative, kind: "file", entrypoint: relative });
  }
  for (const entry of added) {
    found.push({ source: entry.integration, kind: "integration", entrypoint: entry.entrypoint });
  }
  return found;
}

/** Middleware already named in this process. */
const warned = new Set<string>();

/**
 * What `pletivo build` and `pletivo dev` print for each: the middleware is skipped, not run.
 * Each is named once per process, so dev can call this again whenever the set may have grown.
 */
export function warnUnrunMiddleware(projectRoot: string, middleware: readonly ProjectMiddleware[]): void {
  for (const entry of middleware) {
    // Keyed by project too: one process may build several, and each names its own.
    const key = JSON.stringify([projectRoot, entry.kind, entry.source, entry.entrypoint]);
    if (warned.has(key)) continue;
    warned.add(key);
    const what = entry.kind === "file"
      ? `${entry.source}: Astro middleware`
      : `${entry.source}: middleware ${entry.entrypoint} added through addMiddleware()`;
    console.warn(`  [pletivo] ${what} is not run; pages render as if it were absent`);
  }
}

function middlewareFile(srcPath: string): string | null {
  for (const base of [path.join(srcPath, "middleware"), path.join(srcPath, "middleware", "index")]) {
    for (const extension of MIDDLEWARE_EXTENSIONS) {
      if (isFile(base + extension)) return base + extension;
    }
  }
  return null;
}

function isFile(file: string): boolean {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}
