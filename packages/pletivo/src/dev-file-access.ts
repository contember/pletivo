import fs from "node:fs";
import path from "node:path";

/**
 * Guards the dev server's `/@image/` and `/@asset/` routes, which serve a source file named
 * by the `?f=` query parameter. That parameter is request input, so without a check any file
 * the dev server can read is one URL away from anyone who can reach the server.
 *
 * A file is served only when its real path (symlinks and `..` resolved) lies inside the real
 * project root, and no segment of the real path, nor of the path as requested, is `.git` or
 * starts with `.env`. Everything else answers the same 404 as a missing file, so the route does
 * not tell which paths exist.
 */

const NOT_FOUND_TEXT = { image: "Image not found", asset: "Asset not found" } as const;

export type DevFileKind = keyof typeof NOT_FOUND_TEXT;

/** The project root as configured (absolute) and as a real path; a symlinked root differs. */
interface DevFileRoot {
  root: string;
  realRoot: string;
}

function isRefusedSegment(segment: string): boolean {
  // Lower-cased: on a case-insensitive filesystem `.GIT/config` is `.git/config`.
  const name = segment.toLowerCase();
  return name === ".git" || name.startsWith(".env");
}

/** The segments of `file` below `root`, or null when `file` is not below it. */
function segmentsBelow(root: string, file: string): string[] | null {
  const relative = path.relative(root, file);
  if (relative === "" || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return null;
  return relative.split(path.sep);
}

function devFileRoot(projectRoot: string): DevFileRoot {
  const root = path.resolve(projectRoot);
  return { root, realRoot: fs.realpathSync(root) };
}

/** The real path of `requested` if the dev server may serve it, otherwise null. */
async function resolveDevFile({ root, realRoot }: DevFileRoot, requested: string): Promise<string | null> {
  const lexical = path.resolve(root, requested);
  // A `.env` or `.git` that is itself a symlink is refused by the name it was asked for.
  const asked = segmentsBelow(root, lexical) ?? segmentsBelow(realRoot, lexical) ?? [];
  if (asked.some(isRefusedSegment)) return null;
  let real: string;
  try {
    real = await fs.promises.realpath(lexical);
  } catch {
    return null;
  }
  const segments = segmentsBelow(realRoot, real);
  if (segments === null || segments.some(isRefusedSegment)) return null;
  const stat = await fs.promises.stat(real).catch(() => null);
  return stat?.isFile() ? real : null;
}

/** Serves the `?f=` file of a `/@image/` or `/@asset/` request, confined to `projectRoot`. */
export function createDevFileServer(projectRoot: string) {
  const root = devFileRoot(projectRoot);
  return async function serveDevFile(kind: DevFileKind, requested: string | null): Promise<Response> {
    const file = requested ? await resolveDevFile(root, requested) : null;
    if (!requested || !file) return new Response(NOT_FOUND_TEXT[kind], { status: 404 });
    // The content type of the name the page asked for, as before, not of a symlink's target.
    const type = Bun.file(path.resolve(root.root, requested)).type;
    return new Response(Bun.file(file, { type }));
  };
}
