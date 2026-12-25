/**
 * Node's subpath imports: what a `#…` specifier names in the `imports` map of the nearest
 * `package.json`. `pletivo prepare` and the Workers host resolve without a Node or Bun
 * resolver, so both ask here; the Bun host's build and dev go through Bun's own.
 */

/** Export and import conditions of a module the Workers host runs. */
export const WORKER_CONDITIONS: readonly string[] = ["workerd", "worker", "browser", "import", "default"];
/** Conditions of a stylesheet's `@import` on the Workers host. */
export const STYLESHEET_CONDITIONS: readonly string[] = ["style", ...WORKER_CONDITIONS];
/** Conditions of a module a processed `<script>` loads in the browser. */
export const BROWSER_CONDITIONS: readonly string[] = ["browser", "import", "default"];

export type PackageImportTarget =
  /** A file of the package itself: `./` and a path from the package root, the query kept. */
  | { kind: "file"; path: string }
  /** Another package, resolved from the package root, without the query: `prepare` refuses one. */
  | { kind: "package"; specifier: string };

/** The `imports` map does not answer the specifier, or answers it with something Node refuses. */
export class PackageImportError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "PackageImportError";
  }
}

export function isPackageImport(specifier: string): boolean {
  return specifier.startsWith("#");
}

/**
 * `specifier` in `manifest`'s `imports`, as Node's PACKAGE_IMPORTS_RESOLVE: an exact key first,
 * then the pattern with the longest prefix, and that match is final. A Vite query (`#x?raw`) is not
 * part of the key and stays on a file target. `#/…` keys are allowed, as in current Node.
 */
export function resolvePackageImport(
  manifest: unknown,
  specifier: string,
  conditions: readonly string[],
): PackageImportTarget {
  const mark = specifier.indexOf("?");
  const name = mark === -1 ? specifier : specifier.slice(0, mark);
  const query = mark === -1 ? "" : specifier.slice(mark);
  const imports = property(manifest, "imports");
  if (!isObject(imports)) throw new PackageImportError(`its package.json has no "imports"`);

  const match = matchKey(imports, name);
  if (match === null) throw new PackageImportError(`"imports" in its package.json does not define it`);
  const target = resolveTarget(imports[match.key], match.star, conditions);
  if (target === undefined || target === null) {
    throw new PackageImportError(
      `"imports" key ${JSON.stringify(match.key)} in its package.json has no target for conditions ${conditions.join(", ")}`,
    );
  }
  return target.kind === "file" ? { kind: "file", path: target.path + query } : target;
}

interface KeyMatch {
  key: string;
  /** What the key's `*` stands for; `null` for an exact key. */
  star: string | null;
}

function matchKey(imports: Record<string, unknown>, name: string): KeyMatch | null {
  if (name === "#" || name.endsWith("/")) return null;
  if (!name.includes("*") && Object.hasOwn(imports, name)) return { key: name, star: null };
  let best: KeyMatch | null = null;
  let bestPrefix = -1;
  for (const key of Object.keys(imports)) {
    const at = key.indexOf("*");
    if (at === -1 || at !== key.lastIndexOf("*")) continue;
    const suffix = key.slice(at + 1);
    if (name.length < key.length || !name.startsWith(key.slice(0, at)) || !name.endsWith(suffix)) continue;
    // The longest prefix, then the longest key.
    if (at < bestPrefix || (at === bestPrefix && best !== null && key.length <= best.key.length)) continue;
    best = { key, star: name.slice(at, name.length - suffix.length) };
    bestPrefix = at;
  }
  return best;
}

/** `undefined`: no condition matched, so the caller goes on; `null`: the map excludes the specifier. */
function resolveTarget(
  target: unknown,
  star: string | null,
  conditions: readonly string[],
): PackageImportTarget | null | undefined {
  if (typeof target === "string") return stringTarget(target, star);
  if (Array.isArray(target)) {
    let last: PackageImportError | null | undefined;
    for (const candidate of target) {
      try {
        const resolved = resolveTarget(candidate, star, conditions);
        if (resolved) return resolved;
        if (resolved === null) last = null;
      } catch (error) {
        if (!(error instanceof PackageImportError)) throw error;
        last = error;
      }
    }
    if (last instanceof PackageImportError) throw last;
    return last;
  }
  if (isObject(target)) {
    // In the map's own order, unlike a priority list: the first key that applies wins.
    for (const [condition, value] of Object.entries(target)) {
      if (condition !== "default" && !conditions.includes(condition)) continue;
      const resolved = resolveTarget(value, star, conditions);
      if (resolved !== undefined) return resolved;
    }
    return undefined;
  }
  if (target === null) return null;
  throw new PackageImportError(`"imports" in its package.json has an invalid target ${JSON.stringify(target)}`);
}

function stringTarget(target: string, star: string | null): PackageImportTarget {
  const filled = star === null ? target : target.replaceAll("*", () => star);
  if (!target.startsWith("./")) {
    // `../`, `/` and a URL (`node:fs`, `astro:content`) are no package names.
    if (/^(?:\.|\/|#|[a-z][a-z0-9+.-]*:)/i.test(target) || target === "") throw invalidTarget(target);
    return { kind: "package", specifier: filled };
  }
  if (leavesPackage(target.slice(2)) || (star !== null && leavesPackage(star))) throw invalidTarget(filled);
  return { kind: "file", path: filled };
}

/** A `.`, `..` or `node_modules` segment, percent-encoded ones included, which Node refuses. */
function leavesPackage(value: string): boolean {
  return value
    .replace(/%2e/gi, ".")
    .split(/[\\/]|%2f|%5c/i)
    .some((segment) => segment === "." || segment === ".." || segment.toLowerCase() === "node_modules");
}

function invalidTarget(target: string): PackageImportError {
  return new PackageImportError(`"imports" in its package.json has an invalid target ${JSON.stringify(target)}`);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function property(value: unknown, key: string): unknown {
  return isObject(value) ? value[key] : undefined;
}
