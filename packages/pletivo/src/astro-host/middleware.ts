/**
 * Astro middleware in a project: its `src/middleware` module, and what integrations register
 * through `addMiddleware`. The Bun host runs it around every page; `prepare` refuses it by name.
 */

import { statSync } from "fs";
import path from "path";
import { sequence, type MiddlewareHandler } from "@pletivo/runtime/middleware";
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

/**
 * The project's middleware as one handler, in Astro's order: integrations' `pre` entries, the
 * project's own `src/middleware`, then their `post` entries. Null when there is none. `version`
 * is dev's module version, so an edited middleware loads again.
 */
export async function loadProjectMiddleware(
  projectRoot: string,
  srcDir: string,
  added: readonly AddedMiddleware[] | null,
  version?: number,
): Promise<MiddlewareHandler | null> {
  if (added === null) return null;
  const entrypoints = runOrder(projectRoot, srcDir, added);
  if (entrypoints.length === 0) return null;
  const handlers: MiddlewareHandler[] = [];
  for (const entrypoint of entrypoints) {
    const specifier = path.isAbsolute(entrypoint) ? entrypoint : Bun.resolveSync(entrypoint, projectRoot);
    const module: Record<string, unknown> = await import(version === undefined ? specifier : `${specifier}?v=${version}`);
    const onRequest = module.onRequest;
    if (!isMiddlewareHandler(onRequest)) {
      throw new Error(`${displayPath(projectRoot, specifier)}: Astro middleware must export an \`onRequest\` function`);
    }
    handlers.push(onRequest);
  }
  return sequence(...handlers);
}

/**
 * The project's middleware modules, absolute and in the order they run: the roots of the graph
 * every page renders through. The order is part of what a page renders, so the cache key hashes it.
 */
export function middlewareEntrypoints(
  projectRoot: string,
  srcDir: string,
  added: readonly AddedMiddleware[] | null,
): string[] {
  if (added === null) return [];
  return runOrder(projectRoot, srcDir, added).map((entrypoint) =>
    path.isAbsolute(entrypoint) ? entrypoint : resolveFrom(entrypoint, projectRoot),
  );
}

/** Astro's order: integrations' `pre` entries, the project's own `src/middleware`, then their `post` entries. */
function runOrder(projectRoot: string, srcDir: string, added: readonly AddedMiddleware[]): string[] {
  const file = middlewareFile(path.resolve(projectRoot, srcDir));
  return [
    ...added.filter((entry) => entry.order === "pre").map((entry) => entry.entrypoint),
    ...(file === null ? [] : [file]),
    ...added.filter((entry) => entry.order === "post").map((entry) => entry.entrypoint),
  ];
}

function resolveFrom(entrypoint: string, projectRoot: string): string {
  try {
    return Bun.resolveSync(entrypoint, projectRoot);
  } catch {
    return path.resolve(projectRoot, entrypoint);
  }
}

function isMiddlewareHandler(value: unknown): value is MiddlewareHandler {
  return typeof value === "function";
}

function displayPath(projectRoot: string, file: string): string {
  const relative = path.relative(projectRoot, file);
  return relative.startsWith("..") || path.isAbsolute(relative) ? file : relative.split(path.sep).join("/");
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
