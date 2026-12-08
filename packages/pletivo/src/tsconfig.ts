import fs from "fs";
import path from "path";

/** The config files Bun reads for a directory, in its order. */
export const TSCONFIG_NAMES = ["tsconfig.json", "jsconfig.json"];

/** The file an `extends` entry names, relative to the config's directory or a package; null when none. */
export function resolveExtends(specifier: string, fromDir: string): string | null {
  const candidates = specifier.endsWith(".json") ? [specifier] : [specifier, `${specifier}.json`];
  for (const candidate of candidates) {
    if (candidate.startsWith(".") || path.isAbsolute(candidate)) {
      const file = path.resolve(fromDir, candidate);
      if (fs.existsSync(file) && fs.statSync(file).isFile()) return file;
      continue;
    }
    try {
      return Bun.resolveSync(candidate, fromDir);
    } catch {
      // try the next spelling
    }
  }
  return null;
}

/** A tsconfig's `paths` and `baseUrl`, with the directories their targets resolve from. */
interface PathAliases {
  /** Pattern → targets, each target already absolute, a `*` kept where the match goes. */
  paths: ReadonlyMap<string, readonly string[]>;
  /** `baseUrl`, absolute: a bare specifier no pattern takes may name a file under it. */
  baseUrl: string | null;
}

const aliasesByDir = new Map<string, PathAliases | null>();

/**
 * The paths a bare specifier names through the nearest tsconfig's `paths` (then `baseUrl`), in
 * the order TypeScript and Bun try them, spelled as written: a symlink on the way is not resolved,
 * so a file reached through one keeps its path inside the project. Empty when no alias takes it.
 */
export function tsconfigAliasTargets(specifier: string, fromDir: string): string[] {
  const aliases = nearestAliases(fromDir);
  if (aliases === null) return [];
  const viaBaseUrl = aliases.baseUrl === null ? [] : [path.join(aliases.baseUrl, specifier)];
  const exact = aliases.paths.get(specifier);
  if (exact !== undefined) return [...exact, ...viaBaseUrl];
  let best: { prefix: string; suffix: string; star: string; targets: readonly string[] } | null = null;
  for (const [pattern, targets] of aliases.paths) {
    const star = pattern.indexOf("*");
    if (star === -1 || pattern.indexOf("*", star + 1) !== -1) continue;
    const prefix = pattern.slice(0, star);
    const suffix = pattern.slice(star + 1);
    if (specifier.length < prefix.length + suffix.length) continue;
    if (!specifier.startsWith(prefix) || !specifier.endsWith(suffix)) continue;
    // The longest prefix wins, then the longest suffix, as Bun picks at run time.
    if (best !== null) {
      if (best.prefix.length > prefix.length) continue;
      if (best.prefix.length === prefix.length && best.suffix.length >= suffix.length) continue;
    }
    best = { prefix, suffix, star: specifier.slice(prefix.length, specifier.length - suffix.length), targets };
  }
  const matched = best;
  const aliased = matched === null ? [] : matched.targets.map((target) => target.replace("*", matched.star));
  return [...aliased, ...viaBaseUrl];
}

function nearestAliases(dir: string): PathAliases | null {
  const memo = aliasesByDir.get(dir);
  if (memo !== undefined) return memo;
  let found: PathAliases | null = null;
  const config = TSCONFIG_NAMES.map((name) => path.join(dir, name)).find((candidate) => fs.existsSync(candidate));
  if (config !== undefined) {
    const options = aliasOptions(config, new Set());
    const baseUrl = options.baseUrl ?? null;
    const paths = new Map<string, string[]>();
    if (options.paths !== undefined) {
      // Targets resolve from `baseUrl` when one is set, else from the config that wrote them.
      const from = baseUrl ?? options.paths.dir;
      for (const [pattern, targets] of Object.entries(options.paths.map)) {
        paths.set(pattern, targets.map((target) => path.resolve(from, target)));
      }
    }
    found = paths.size === 0 && baseUrl === null ? null : { paths, baseUrl };
  } else if (path.dirname(dir) !== dir) {
    found = nearestAliases(path.dirname(dir));
  }
  aliasesByDir.set(dir, found);
  return found;
}

interface AliasOptions {
  baseUrl?: string;
  paths?: { map: Record<string, string[]>; dir: string };
}

/** `baseUrl` and `paths` through the `extends` chain, each from the nearest config that sets it. */
function aliasOptions(file: string, seen: Set<string>): AliasOptions {
  if (seen.has(file)) return {};
  seen.add(file);
  let config: unknown;
  try {
    config = Bun.JSONC.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return {};
  }
  if (!isRecord(config)) return {};
  const options: AliasOptions = {};
  // A later entry of an `extends` array overrides an earlier one.
  const parents = typeof config.extends === "string" ? [config.extends] : Array.isArray(config.extends) ? config.extends : [];
  for (const parent of parents) {
    if (typeof parent !== "string") continue;
    const parentFile = resolveExtends(parent, path.dirname(file));
    if (parentFile !== null) Object.assign(options, aliasOptions(parentFile, seen));
  }
  const compilerOptions = config.compilerOptions;
  if (!isRecord(compilerOptions)) return options;
  if (typeof compilerOptions.baseUrl === "string") options.baseUrl = path.resolve(path.dirname(file), compilerOptions.baseUrl);
  if (isRecord(compilerOptions.paths)) {
    const map: Record<string, string[]> = {};
    for (const [pattern, targets] of Object.entries(compilerOptions.paths)) {
      if (Array.isArray(targets)) map[pattern] = targets.filter((target) => typeof target === "string");
    }
    options.paths = { map, dir: path.dirname(file) };
  }
  return options;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
