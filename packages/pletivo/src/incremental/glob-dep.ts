import path from "node:path";
import { globMatches } from "../import-meta-glob";

/**
 * An `import.meta.glob` as a page's dependency, fingerprinted by the files it matches rather
 * than by a listing of its base: a root-based glob (`/*.json`) would otherwise list
 * `node_modules`, `.git` and the build output. Each match is a file dep of its own as well,
 * so the fingerprint only has to catch a match that appears or goes away.
 */
export interface GlobDep {
  projectRoot: string;
  /** The module that calls `import.meta.glob`, absolute. */
  importer: string;
  /** The patterns as written. */
  patterns: string[];
}

const PREFIX = "import.meta.glob:";

/** The dep key of a glob; never an absolute path, so no file dep can share it. */
export function globDepKey(dep: GlobDep): string {
  return PREFIX + JSON.stringify([dep.projectRoot, dep.importer, dep.patterns]);
}

/** The glob a dep key names; null for a file dep, or a glob key the cache holds damaged. */
export function parseGlobDepKey(key: string): GlobDep | "damaged" | null {
  if (!key.startsWith(PREFIX)) return null;
  let value: unknown;
  try {
    value = JSON.parse(key.slice(PREFIX.length));
  } catch {
    return "damaged";
  }
  if (!Array.isArray(value) || value.length !== 3) return "damaged";
  const [projectRoot, importer, patterns] = value;
  if (typeof projectRoot !== "string" || typeof importer !== "string" || !Array.isArray(patterns)) return "damaged";
  const strings = patterns.filter((pattern) => typeof pattern === "string");
  if (strings.length !== patterns.length) return "damaged";
  return { projectRoot, importer, patterns: strings };
}

/** What a glob dep's fingerprint hashes: the files it matches, as project paths in path order. */
export function globDepListing(dep: GlobDep): string {
  try {
    return globMatches(dep.projectRoot, dep.importer, dep.patterns)
      .map((file) => path.relative(dep.projectRoot, file))
      .join("\n");
  } catch {
    // A pattern the loader refuses: the page failed to render, so any listing keeps it failing.
    return "__refused__";
  }
}
