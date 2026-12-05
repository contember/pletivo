import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { findProjectWorkspaceRoot } from "./prepare/inputs";

/**
 * Guards the dev server's `/@image/` and `/@asset/` routes, which serve a source file named
 * by the `?f=` query parameter. That parameter is request input, so without a check any file
 * the dev server can read is one URL away from anyone who can reach the server.
 *
 * A file is served only when its real path (symlinks and `..` resolved) lies inside the real
 * served root, and no segment of that real path is `.git` or starts with `.env`. The served root
 * is the workspace the project is a member of (as `pletivo prepare` finds it), else the project:
 * a monorepo site imports images from sibling packages and the root `node_modules`. Both rules
 * apply to the file that is read, not to the spelling of the request: a symlink named `.env`
 * that points at another project file serves that file, which its own path serves anyway.
 * Everything else answers the same 404 as a missing file, so the route does not tell which
 * paths exist.
 *
 * Files under `public/` (static requests and local `/cdn-cgi/image/` sources) are confined
 * the same way to the real `public/` directory, by `resolvePublicFile`.
 */

const NOT_FOUND_TEXT = { image: "Image not found", asset: "Asset not found" } as const;

export type DevFileKind = keyof typeof NOT_FOUND_TEXT;

/** The project root as configured (absolute), and the real directory files may be served from. */
interface DevFileRoot {
  root: string;
  servedRoot: string;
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

async function devFileRoot(projectRoot: string): Promise<DevFileRoot> {
  const root = path.resolve(projectRoot);
  const realProject = await fs.promises.realpath(root);
  return { root, servedRoot: (await servedWorkspace(realProject)) ?? realProject };
}

/**
 * The workspace to serve from, or null to serve the project alone. Without a `.git` the search
 * runs up to `/`, so a workspace that would expose the home directory or the filesystem is not
 * taken, and an ancestor that cannot be read does not stop the dev server from starting.
 */
async function servedWorkspace(realProject: string): Promise<string | null> {
  let workspace: string | null;
  try {
    workspace = await findProjectWorkspaceRoot(realProject);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.error(`  /@image/ and /@asset/ serve only the project: its workspace could not be read (${reason})`);
    return null;
  }
  if (workspace === null) return null;
  const home = await fs.promises.realpath(os.homedir()).catch(() => null);
  const exposesHome = home !== null && (workspace === home || segmentsBelow(workspace, home) !== null);
  if (exposesHome || workspace === path.parse(workspace).root) {
    console.error(`  /@image/ and /@asset/ serve only the project: its workspace ${workspace} contains the home directory or is /`);
    return null;
  }
  return workspace;
}

/** The real path of `requested` if the dev server may serve it, otherwise null. */
async function resolveDevFile({ root, servedRoot }: DevFileRoot, requested: string): Promise<string | null> {
  let real: string;
  try {
    real = await fs.promises.realpath(path.resolve(root, requested));
  } catch {
    return null;
  }
  const segments = segmentsBelow(servedRoot, real);
  if (segments === null || segments.some(isRefusedSegment)) return null;
  const stat = await fs.promises.stat(real).catch(() => null);
  return stat?.isFile() ? real : null;
}

/** Serves the `?f=` file of a `/@image/` or `/@asset/` request, confined to `projectRoot` or its workspace. */
export async function createDevFileServer(projectRoot: string) {
  const root = await devFileRoot(projectRoot);
  return async function serveDevFile(kind: DevFileKind, requested: string | null): Promise<Response> {
    const file = requested ? await resolveDevFile(root, requested) : null;
    if (!requested || !file) return new Response(NOT_FOUND_TEXT[kind], { status: 404 });
    // The content type of the name the page asked for, as before, not of a symlink's target.
    const type = Bun.file(path.resolve(root.root, requested)).type;
    return new Response(Bun.file(file, { type }));
  };
}

/**
 * The real path of the file `requestPath` (a URL pathname) names under `publicDir`, or null.
 * A symlink inside `publicDir` is followed only while its target stays inside the real
 * `publicDir`; one that points elsewhere answers like a missing file.
 */
export async function resolvePublicFile(publicDir: string, requestPath: string): Promise<string | null> {
  const realPublic = await fs.promises.realpath(publicDir).catch(() => null);
  if (realPublic === null) return null;
  const real = await fs.promises
    .realpath(path.resolve(publicDir, `.${path.sep}${requestPath.replace(/^[/\\]+/, "")}`))
    .catch(() => null);
  if (real === null || segmentsBelow(realPublic, real) === null) return null;
  const stat = await fs.promises.stat(real).catch(() => null);
  return stat?.isFile() ? real : null;
}
