/**
 * Astro middleware in a project: its `src/middleware` module, and what integrations register
 * through `addMiddleware`. Pletivo runs none of it, so each is named where it would be skipped.
 */

import { statSync } from "fs";
import path from "path";
import type { AstroHost } from "./runner";

/** The extensions Astro resolves `src/middleware` and `src/middleware/index` with. */
const MIDDLEWARE_EXTENSIONS = [".ts", ".mts", ".cts", ".js", ".mjs", ".cjs"];

export interface ProjectMiddleware {
  /** The project file, or the integration that added it. */
  source: string;
  /** `src/middleware`, or `addMiddleware` with its entrypoint. */
  kind: "file" | "integration";
  entrypoint: string;
}

/** Every middleware the project declares, its own file first. Empty outside an Astro project. */
export function projectMiddleware(projectRoot: string, srcDir: string, host: AstroHost | null): ProjectMiddleware[] {
  if (host === null) return [];
  const found: ProjectMiddleware[] = [];
  const file = middlewareFile(path.resolve(projectRoot, srcDir));
  if (file !== null) {
    const relative = path.relative(projectRoot, file).split(path.sep).join("/");
    found.push({ source: relative, kind: "file", entrypoint: relative });
  }
  for (const added of host.addedMiddleware) {
    found.push({ source: added.integration, kind: "integration", entrypoint: added.entrypoint });
  }
  return found;
}

/** What `pletivo build` and `pletivo dev` print for each: the middleware is skipped, not run. */
export function warnUnrunMiddleware(middleware: readonly ProjectMiddleware[]): void {
  for (const entry of middleware) {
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
