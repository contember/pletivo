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
  /** Directories another watcher already handles as a source change: srcDir, publicDir. */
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
  /** Top-level directories reached but missing: the root watch adds each once it appears. */
  const pendingTops = new Set<string>();
  /** A glob based at the root: any root-level file may join it. */
  let rootGlob = false;
  let seen = "";

  const skipped = (file: string): boolean =>
    [...options.covered, ...options.ignored].some((dir) => file === dir || isUnder(file, dir)) ||
    path.relative(projectRoot, file).split(path.sep).includes("node_modules");

  const watchDir = (dir: string, recursive: boolean, react: (file: string) => boolean): boolean => {
    const key = `${dir}\0${recursive}`;
    if (watchers.has(key)) return true;
    try {
      const watcher = watch(dir, { recursive }, (_event, filename) => {
        if (!filename || filename.includes("_tmp_")) return;
        const file = path.join(dir, filename);
        if (!skipped(file) && react(file)) options.onChange(file);
      });
      watchers.set(key, watcher);
      return true;
    } catch {
      // Missing: the caller decides who notices it appear.
      return false;
    }
  };

  const watchRoot = (): void => {
    watchDir(projectRoot, false, (file) => {
      const name = path.basename(file);
      if (pendingTops.has(name) && fs.existsSync(file)) {
        // Whatever it holds now was added before this watch saw it.
        watchTop(name);
        return true;
      }
      return rootGlob || rootFiles.has(file);
    });
  };

  function watchTop(top: string): void {
    if (watchDir(path.join(projectRoot, top), true, () => true)) {
      pendingTops.delete(top);
    } else {
      pendingTops.add(top);
      watchRoot();
    }
  }

  const reach = (file: string, glob: "shallow" | "deep" | null): void => {
    const rel = path.relative(projectRoot, file);
    if (rel.startsWith("..") || path.isAbsolute(rel)) return;
    if (rel === "") {
      if (glob === null) return;
      rootGlob = true;
      watchRoot();
      if (glob === "shallow") return;
      // It may match below the root too; Vite enters neither node_modules nor a dot entry.
      for (const entry of fs.readdirSync(projectRoot, { withFileTypes: true })) {
        const dir = path.join(projectRoot, entry.name);
        if (entry.isDirectory() && !entry.name.startsWith(".") && !skipped(dir)) watchTop(entry.name);
      }
      return;
    }
    if (skipped(file)) return;
    const [top, ...rest] = rel.split(path.sep);
    if (top === undefined) return;
    if (rest.length === 0 && glob === null) {
      rootFiles.add(file);
      watchRoot();
      return;
    }
    // srcDir or publicDir nested in it stays with its own watcher: its events are skipped here.
    watchTop(top);
  };

  return {
    sync() {
      const modules = Object.keys(require.cache);
      const bases = loadedGlobBases();
      const deep = [...bases.values()].filter(Boolean).length;
      const state = `${modules.length}/${bases.size}/${deep}`;
      if (state === seen) return;
      seen = state;
      for (const module of modules) reach(stripQuery(module), null);
      for (const [base, isDeep] of bases) reach(base, isDeep ? "deep" : "shallow");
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
