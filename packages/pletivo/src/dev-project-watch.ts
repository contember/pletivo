import { watch, type FSWatcher } from "fs";
import fs from "fs";
import path from "path";
import { stripQuery } from "@pletivo/core/dev-cache";
import { loadedGlobBases } from "./import-meta-glob";

/**
 * Dev's watch of the project files outside srcDir that the loaded module graph reaches: a module
 * imported from outside srcDir, and the base of an `import.meta.glob` there, where an added file
 * joins the glob. Each is watched through its top-level project directory, recursively; a file in
 * the project root itself through a watch of the root alone, so `node_modules` is never watched.
 */
export interface ProjectWatchOptions {
  projectRoot: string;
  /** Directories another watcher already covers: srcDir, publicDir, collection roots. */
  covered: readonly string[];
  /** Directories whose changes are not the project's sources: the build output. */
  ignored: readonly string[];
  onChange(file: string): void;
}

export interface ProjectWatch {
  /** Watch what the modules loaded since the last call reach. */
  sync(): void;
  close(): void;
}

export function createProjectWatch(options: ProjectWatchOptions): ProjectWatch {
  const { projectRoot } = options;
  const watchers = new Map<string, FSWatcher>();
  /** Root-level files a loaded module is. */
  const rootFiles = new Set<string>();
  /** A glob based at the root: any root-level file may join it. */
  let rootGlob = false;
  let seen = { modules: -1, bases: -1 };

  const skipped = (file: string): boolean =>
    [...options.covered, ...options.ignored].some((dir) => file === dir || isUnder(file, dir)) ||
    path.relative(projectRoot, file).split(path.sep).includes("node_modules");

  const watchDir = (dir: string, recursive: boolean, react: (file: string) => boolean): void => {
    const key = `${dir}\0${recursive}`;
    if (watchers.has(key) || !fs.existsSync(dir)) return;
    try {
      const watcher = watch(dir, { recursive }, (_event, filename) => {
        if (!filename || filename.includes("_tmp_")) return;
        const file = path.join(dir, filename);
        if (!skipped(file) && react(file)) options.onChange(file);
      });
      watchers.set(key, watcher);
    } catch {
      // Vanished since the check: the next sync tries again.
    }
  };

  const watchTop = (top: string): void => watchDir(path.join(projectRoot, top), true, () => true);
  const watchRoot = (): void => watchDir(projectRoot, false, (file) => rootGlob || rootFiles.has(file));

  const reach = (file: string, glob: boolean): void => {
    const rel = path.relative(projectRoot, file);
    if (rel.startsWith("..") || path.isAbsolute(rel)) return;
    if (rel === "") {
      if (!glob) return;
      rootGlob = true;
      watchRoot();
      // A glob may match below the root too; Vite enters neither node_modules nor a dot entry.
      for (const entry of fs.readdirSync(projectRoot, { withFileTypes: true })) {
        const dir = path.join(projectRoot, entry.name);
        if (entry.isDirectory() && !entry.name.startsWith(".") && !skipped(dir)) watchTop(entry.name);
      }
      return;
    }
    if (skipped(file)) return;
    const [top, ...rest] = rel.split(path.sep);
    if (top === undefined) return;
    if (rest.length === 0 && !glob) {
      rootFiles.add(file);
      watchRoot();
      return;
    }
    // A collection root or srcDir nested in it stays covered: its events are skipped here.
    watchTop(top);
  };

  return {
    sync() {
      const modules = Object.keys(require.cache);
      const bases = loadedGlobBases();
      if (modules.length === seen.modules && bases.size === seen.bases) return;
      seen = { modules: modules.length, bases: bases.size };
      for (const module of modules) reach(stripQuery(module), false);
      for (const base of bases) reach(base, true);
    },
    close() {
      for (const watcher of watchers.values()) watcher.close();
      watchers.clear();
    },
  };
}

function isUnder(file: string, dir: string): boolean {
  const rel = path.relative(dir, file);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}
