/**
 * `import.meta.env` as Astro defines it. Bun aliases `import.meta.env` to `process.env`,
 * which lacks Astro's built-in keys (`BASE_URL`, `MODE`, `DEV`, …), so the host rewrites
 * `import.meta.env` in the modules it loads to a global holding both.
 */

import type { AstroConfig } from "@pletivo/core/astro-host/types";
import { IMPORT_META_ENV_GLOBAL } from "@pletivo/core/import-meta-env";
import { codeOccurrences, type SourceLoader } from "./code-occurrences";

/** Falls back to Bun's own value where nothing installed it, e.g. a container render. */
const REPLACEMENT = `(globalThis.${IMPORT_META_ENV_GLOBAL} ?? process.env)`;

const OCCURRENCE = /\bimport\s*\.\s*meta\s*\.\s*env\b/g;

/** Rewrites the `import.meta.env` expressions in `code`, leaving strings, templates, comments and JSX text alone. */
export function substituteImportMetaEnv(code: string, loader: SourceLoader): string {
  const occurrences = codeOccurrences(code, OCCURRENCE, loader);
  if (occurrences === null || occurrences.length === 0) return code;
  let result = "";
  let last = 0;
  for (const match of occurrences) {
    result += code.slice(last, match.index) + REPLACEMENT;
    last = match.index + match[0].length;
  }
  return result + code.slice(last);
}

export interface ImportMetaEnvOptions {
  mode: "dev" | "build";
  /** pletivo's own `base`, used when there is no Astro config. */
  base: string;
  astroConfig?: AstroConfig;
}

export type ImportMetaEnvBuiltins = Record<string, unknown>;

/** Astro's built-in `import.meta.env` keys, from `create-vite.ts` and Vite's own. */
export function importMetaEnvBuiltins(options: ImportMetaEnvOptions): ImportMetaEnvBuiltins {
  const dev = options.mode === "dev";
  const astro = options.astroConfig;
  return {
    BASE_URL: astro ? astroBaseUrl(astro.base, astro.trailingSlash) : withLeadingSlash(options.base),
    MODE: dev ? "development" : "production",
    DEV: dev,
    PROD: !dev,
    SSR: true,
    SITE: astro?.site,
    ASSETS_PREFIX: astro?.build.assetsPrefix,
  };
}

/**
 * Installs what a rewritten `import.meta.env` reads: Astro's built-ins over the live
 * `process.env`, so a variable set later (an integration hook, project code) is seen and
 * a write lands in `process.env`, as with Bun's own `import.meta.env`. `.env` files are
 * Bun's: read at process start by `NODE_ENV` (`.env.development` when unset), not by
 * `MODE` as Vite reads them. Call before any project module is imported.
 *
 * Being a Proxy, it is not structured-cloneable; spread it first (`{ ...import.meta.env }`).
 */
export function installImportMetaEnv(options: ImportMetaEnvOptions): void {
  Reflect.set(globalThis, IMPORT_META_ENV_GLOBAL, liveEnv(importMetaEnvBuiltins(options)));
}

/**
 * Built-in keys live on the target, other string keys in `process.env`. `defineProperty` on
 * an env key takes only what `process.env` itself accepts: a writable, enumerable,
 * configurable data property, stored as a string.
 */
function liveEnv(builtins: ImportMetaEnvBuiltins): ImportMetaEnvBuiltins {
  const onTarget = (key: string | symbol): boolean => typeof key === "symbol" || Object.hasOwn(builtins, key);
  const inEnv = (key: string | symbol): key is string =>
    typeof key === "string" && !Object.hasOwn(builtins, key) && Object.hasOwn(process.env, key);
  return new Proxy(builtins, {
    get: (target, key) => (onTarget(key) ? Reflect.get(target, key) : process.env[String(key)]),
    set: (target, key, value) => {
      if (onTarget(key)) return Reflect.set(target, key, value);
      process.env[String(key)] = String(value);
      return true;
    },
    has: (target, key) => onTarget(key) ? Reflect.has(target, key) : inEnv(key),
    deleteProperty: (target, key) => {
      if (onTarget(key)) return Reflect.deleteProperty(target, key);
      delete process.env[String(key)];
      return true;
    },
    defineProperty: (target, key, descriptor) => {
      if (onTarget(key)) return Reflect.defineProperty(target, key, descriptor);
      const plain =
        "value" in descriptor &&
        descriptor.writable !== false &&
        descriptor.enumerable !== false &&
        descriptor.configurable !== false;
      if (!plain) return false;
      process.env[String(key)] = String(descriptor.value);
      return true;
    },
    ownKeys: (target) => [...new Set([...Reflect.ownKeys(target), ...Object.keys(process.env)])],
    getOwnPropertyDescriptor: (target, key) => {
      if (onTarget(key)) return Reflect.getOwnPropertyDescriptor(target, key);
      if (!inEnv(key)) return undefined;
      return { value: process.env[key], writable: true, enumerable: true, configurable: true };
    },
  });
}

/** Astro normalizes `base` by `trailingSlash` before it becomes `BASE_URL`. */
function astroBaseUrl(base: string, trailingSlash: string): string {
  if (trailingSlash === "never") return withLeadingSlash(base.replace(/\/+$/, ""));
  if (trailingSlash === "always") return withLeadingSlash(base.endsWith("/") ? base : `${base}/`);
  return withLeadingSlash(base);
}

function withLeadingSlash(path: string): string {
  return path.startsWith("/") ? path : `/${path}`;
}
