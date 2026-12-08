/**
 * `import.meta.glob` and `Astro.glob` on the Bun host, over the project's files on disk.
 *
 * Bun has neither, so the loaders rewrite each call to the object Vite would produce
 * (`@pletivo/core/import-meta-glob`), its matches imported by relative specifier. The source is
 * patched in place, so types and JSX stay for the loader that compiles it next.
 */

import fs from "node:fs";
import path from "node:path";
import {
  ASTRO_GLOB_PATTERN,
  expandImportMetaGlobs,
  extractImportMetaGlobs,
  IMPORT_META_GLOB_PATTERN,
  importMetaGlobBases,
  importMetaGlobDeepBases,
  importMetaGlobMatches,
  importMetaGlobNamesDotEntry,
  rewriteAstroGlobs,
  type ImportMetaGlob,
} from "@pletivo/core/import-meta-glob";
import { normalizeProjectPath } from "@pletivo/core/project-path";
import { codeOccurrences, type SourceLoader } from "./code-occurrences";

export interface GlobbedSource {
  code: string;
  /** The specifiers the expanded code imports the matches by, relative to the file and with any query. */
  specifiers: string[];
  /** The files the globs matched, absolute: each is imported. */
  files: string[];
  /** The directories the globs list, absolute: a file added there may join a glob. */
  bases: string[];
  /** Those of `bases` a glob can match below, not only in: a file added deeper may join it. */
  deepBases: string[];
  /** Each glob's patterns as written, which `globMatches` lists the matches of again. */
  patterns: string[][];
}

const MENTION = /\bimport\s*\.\s*meta\s*\.\s*glob\b|\bAstro2?\s*\.\s*glob\b/;

/** Where the loaders' globs resolve; the working directory until a build or dev server sets it. */
let loaderProjectRoot: string | null = null;

export function configureImportMetaGlob(projectRoot: string): void {
  loaderProjectRoot = projectRoot;
}

/** Every glob base a loaded module listed, absolute, and whether a glob matches below it. */
const loadedBases = new Map<string, boolean>();

/** What dev watches for files joining a glob. */
export function loadedGlobBases(): ReadonlyMap<string, boolean> {
  return loadedBases;
}

/** `expandGlobs` for a module a Bun loader is returning. */
export function expandModuleGlobs(code: string, file: string, loader: SourceLoader, astro: boolean): GlobbedSource | null {
  const globbed = expandGlobs(code, file, loader, loaderProjectRoot ?? process.cwd(), astro);
  for (const base of globbed?.bases ?? []) {
    loadedBases.set(base, loadedBases.get(base) === true || globbed?.deepBases.includes(base) === true);
  }
  return globbed;
}

/**
 * Expand the globs in `code`, the source of `file` as `loader` parses it. `astro`: `file` is a
 * compiled `.astro` module, whose `Astro.glob(…)` calls Astro rewrites first. Null when there is
 * nothing to expand. Patterns resolve against `projectRoot`, as Vite's do against its root.
 */
export function expandGlobs(
  code: string,
  file: string,
  loader: SourceLoader,
  projectRoot: string,
  astro: boolean,
): GlobbedSource | null {
  if (!MENTION.test(code)) return null;
  // Errors name the file as the user sees it; only a real call needs it inside the project.
  const label = isInside(projectRoot, file) ? projectPath(projectRoot, file) : file;
  let source = code;
  if (astro) {
    const astroCalls = codeOccurrences(source, ASTRO_GLOB_PATTERN, loader);
    if (astroCalls === null) return null;
    source = rewriteAstroGlobs(source, label, astroCalls.map((match) => match.index));
  }
  const calls = codeOccurrences(source, IMPORT_META_GLOB_PATTERN, loader);
  if (calls === null) return null;
  const extracted = extractImportMetaGlobs(source, label, calls.map((match) => match.index));
  if (extracted.globs.length === 0) {
    return source === code ? null : { code: source, specifiers: [], files: [], bases: [], deepBases: [], patterns: [] };
  }

  if (!isInside(projectRoot, file)) {
    throw new Error(`${file}: import.meta.glob is only supported in files inside the project root ${projectRoot}`);
  }
  const importer = label;
  const candidates = extracted.globs.flatMap((glob) => globCandidates(projectRoot, glob, importer));
  const expanded = expandImportMetaGlobs(extracted.code, extracted.globs, importer, candidates);
  const dir = path.dirname(file);
  const bases = new Set(extracted.globs.flatMap((glob) => importMetaGlobBases(glob, importer)));
  const deepBases = new Set(extracted.globs.flatMap((glob) => importMetaGlobDeepBases(glob, importer)));
  return {
    code: expanded.code,
    specifiers: expanded.specifiers,
    files: [...new Set(expanded.specifiers.map((specifier) => path.resolve(dir, stripQuery(specifier))))],
    bases: [...bases].map((base) => path.join(projectRoot, base)),
    deepBases: [...deepBases].map((base) => path.join(projectRoot, base)),
    patterns: extracted.globs.map((glob) => [...glob.patterns]),
  };
}

/**
 * The files on disk a glob of `file` written as `patterns` matches, absolute and in path order,
 * the importer among them when it matches. Throws as the expansion does for a pattern it refuses.
 */
export function globMatches(projectRoot: string, file: string, patterns: readonly string[]): string[] {
  const importer = projectPath(projectRoot, file);
  const glob = { patterns };
  return importMetaGlobMatches(glob, importer, globCandidates(projectRoot, glob, importer)).map((match) =>
    path.join(projectRoot, match),
  );
}

/** Project paths of the files a glob may match: everything under its bases that Vite lists. */
function globCandidates(projectRoot: string, glob: Pick<ImportMetaGlob, "patterns">, importer: string): string[] {
  const namesDotEntry = importMetaGlobNamesDotEntry(glob, importer);
  return importMetaGlobBases(glob, importer).flatMap((base) => filesUnder(projectRoot, base, namesDotEntry));
}

function isInside(projectRoot: string, file: string): boolean {
  const relative = path.relative(projectRoot, file);
  return !relative.startsWith("..") && !path.isAbsolute(relative);
}

/** `file`, inside the project, as a project path, which glob keys and candidates are. */
function projectPath(projectRoot: string, file: string): string {
  return normalizeProjectPath(path.relative(projectRoot, file));
}

/**
 * Project paths of the files under `base`, as Vite lists them by default: `node_modules` below
 * the base is not entered, nor a dot entry no pattern names. A missing base lists nothing.
 */
function filesUnder(projectRoot: string, base: string, namesDotEntry: (name: string) => boolean): string[] {
  const files: string[] = [];
  const walk = (dir: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(path.join(projectRoot, dir), { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if ((entry.name.startsWith(".") && !namesDotEntry(entry.name)) || entry.name === "node_modules") continue;
      const child = dir === "" ? entry.name : `${dir}/${entry.name}`;
      if (entry.isDirectory()) walk(child);
      else if (entry.isFile()) files.push(child);
    }
  };
  walk(base);
  return files;
}

function stripQuery(specifier: string): string {
  const query = specifier.indexOf("?");
  return query === -1 ? specifier : specifier.slice(0, query);
}
