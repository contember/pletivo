import fs from "node:fs";
import path from "node:path";

/**
 * Guards the dev server's `/@image/` and `/@asset/` routes, which serve a source file named
 * by the `?f=` query parameter. That parameter is request input, so without a check any file
 * the dev server can read is one URL away from anyone who can reach the server.
 *
 * A file is served only when its real path (symlinks and `..` resolved) lies inside the real
 * project root, and no segment of that path is `.git` or starts with `.env`. Everything else
 * answers the same 404 as a missing file, so the route does not tell which paths exist.
 */

const NOT_FOUND_TEXT = { image: "Image not found", asset: "Asset not found" } as const;

export type DevFileKind = keyof typeof NOT_FOUND_TEXT;

function isRefusedSegment(segment: string): boolean {
  // Lower-cased: on a case-insensitive filesystem `.GIT/config` is `.git/config`.
  const name = segment.toLowerCase();
  return name === ".git" || name.startsWith(".env");
}

/**
 * The real path of `requested` if the dev server may serve it, otherwise null. `realRoot`
 * must already be a real path (see `createDevFileServer`), or every file would be refused
 * when the project root itself sits behind a symlink.
 */
export async function resolveDevFile(realRoot: string, requested: string): Promise<string | null> {
  let real: string;
  try {
    real = await fs.promises.realpath(path.resolve(realRoot, requested));
  } catch {
    return null;
  }
  const relative = path.relative(realRoot, real);
  const outside = relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
  if (relative === "" || outside) return null;
  if (relative.split(path.sep).some(isRefusedSegment)) return null;
  const stat = await fs.promises.stat(real).catch(() => null);
  return stat?.isFile() ? real : null;
}

/** Serves the `?f=` file of a `/@image/` or `/@asset/` request, confined to `projectRoot`. */
export function createDevFileServer(projectRoot: string) {
  const realRoot = fs.realpathSync(path.resolve(projectRoot));
  return async function serveDevFile(kind: DevFileKind, requested: string | null): Promise<Response> {
    const file = requested ? await resolveDevFile(realRoot, requested) : null;
    if (!file) return new Response(NOT_FOUND_TEXT[kind], { status: 404 });
    return new Response(Bun.file(file));
  };
}
