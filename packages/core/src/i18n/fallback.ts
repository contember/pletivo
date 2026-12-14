/**
 * Synthesize the *extra* routes that i18n needs beyond the ones the
 * filesystem gives us. Two kinds of synthetic routes are generated:
 *
 *   1. **Fallback routes** — for every (source-route, target-locale)
 *      where the target locale has no own copy of the route but a
 *      fallback chain leads to a locale that does. With
 *      `fallbackType: "rewrite"` the target URL renders the source
 *      component but with `Astro.currentLocale` set to the target;
 *      with `fallbackType: "redirect"` the target URL serves a
 *      meta-refresh redirect document.
 *
 *   2. **The default-locale redirect** — when
 *      `prefixDefaultLocale: true && redirectToDefaultLocale: true`,
 *      the root redirects to the default locale, as Astro's i18n
 *      middleware does.
 *
 * Both kinds are produced as `FallbackEmission` records consumed by
 * build.ts (write static files) and dev.ts (match synthetic URLs).
 * The generator is pure — it reads the pletivo route list + i18n
 * config + dynamic `getStaticPaths` results and returns the
 * emissions without touching the filesystem.
 */

import { findRoute, routePath, type Route, type StaticPath, type RouteParams } from "../router";
import type { ResolvedI18nConfig, ResolvedI18nLocale } from "./config";
import { detectRouteLocale } from "./route-expansion";
import { fallbackChain, shouldAppendForwardSlash } from "./helpers";
export interface FallbackEmission {
  /** Source route whose component gets rendered for rewrite mode. */
  sourceRoute: Route;
  /**
   * Resolved params for the source route. Empty object for static
   * routes; for dynamic routes, one emission per `getStaticPaths` entry.
   */
  sourceParams: RouteParams;
  /** Resolved props matching `sourceParams`, when provided. */
  sourceProps: Record<string, unknown>;
  /** Relative URL pathname (no leading slash) where this emission renders. */
  targetPathname: string;
  /** Astro's fallback route at `targetPathname`, as a route pattern (`/it/[slug]`); what its middleware sees. */
  routePattern: string;
  /** The source page's own URL pathname, no leading slash: what Astro's i18n middleware rewrites to. */
  sourcePathname: string;
  /**
   * `Astro.currentLocale` override for rewrite mode. Undefined for
   * pure redirect emissions where the destination page provides its
   * own locale context.
   */
  targetLocale: string | undefined;
  /** `"rewrite"` → render source; `"redirect"` → emit meta-refresh HTML. */
  mode: "rewrite" | "redirect";
  /** For redirect mode: absolute-from-root URL of the destination. */
  redirectTo?: string;
}

export interface FallbackGeneratorInput {
  routes: Route[];
  i18n: ResolvedI18nConfig;
  dynamicPaths: Map<string, StaticPath[]>;
  /** Astro `base` URL prefix (e.g. `"/new-site"`), stripped of trailing slash. */
  base: string;
  /** Astro's `trailingSlash` and `build.format`, which decide whether a redirect's target ends with `/`. */
  trailingSlash?: string;
  format?: string;
}

/**
 * The URL a static build redirects to: `pathname` under `base`, ending with `/` where Astro's
 * `shouldAppendForwardSlash` says so, as the request path it is derived from does.
 */
function redirectUrl(input: FallbackGeneratorInput, pathname: string): string {
  const path = [input.base, pathname].map((part) => part.replace(/^\/+|\/+$/g, "")).filter(Boolean).join("/");
  if (!path) return "/";
  const append = shouldAppendForwardSlash(input.trailingSlash ?? "ignore", input.format ?? "directory");
  return append ? `/${path}/` : `/${path}`;
}

export function generateFallbackEmissions(
  input: FallbackGeneratorInput,
): FallbackEmission[] {
  const out: FallbackEmission[] = [];
  out.push(...generateLocaleFallbacks(input));
  out.push(...generateDefaultLocaleRedirects(input));
  return out;
}

// ── Locale fallback chains ──────────────────────────────────────────

interface LocalelessGroup {
  /**
   * Pathname with the leading locale path segment stripped. `""` for
   * the locale index (e.g. `spanish/index.astro` → `""`).
   */
  key: string;
  /** All pletivo routes contributing to this group, keyed by locale code. */
  byLocale: Map<string, Route>;
}

function groupByLocalelessKey(
  routes: Route[],
  i18n: ResolvedI18nConfig,
): Map<string, LocalelessGroup> {
  const groups = new Map<string, LocalelessGroup>();

  for (const r of routes) {
    const detection = detectRouteLocale(r, i18n);
    if (!detection.locale) continue; // non-localized — skip fallback synthesis
    // Under manual routing Astro keeps a path without a locale segment (`replaceOrKeep`): its
    // fallback would be the page itself, so it is no source.
    if (i18n.routing.manual && !detection.hasLocaleInPath) continue;

    const key = localelessPathname(r, detection.locale, detection.hasLocaleInPath);
    let group = groups.get(key);
    if (!group) {
      group = { key, byLocale: new Map() };
      groups.set(key, group);
    }
    // First-wins if the same (key, locale) is contributed by multiple
    // source files (e.g. both `src/pages/start.astro` and
    // `src/pages/en/start.astro` map to en/start). This matches Astro's
    // documented convention of preferring the explicit locale-dir file
    // only when `prefixDefaultLocale: true`.
    if (!group.byLocale.has(detection.locale.code)) {
      group.byLocale.set(detection.locale.code, r);
    }
  }

  return groups;
}

/**
 * Pathname of `route` with the leading locale directory segment
 * removed. Used to align routes across locales so fallback emissions
 * can match them up.
 */
function localelessPathname(
  route: Route,
  locale: ResolvedI18nLocale,
  hasLocaleInPath: boolean,
): string {
  const parts: string[] = [];
  for (let i = 0; i < route.segments.length; i++) {
    if (i === 0 && hasLocaleInPath && route.segments[i]!.value === locale.path) {
      continue;
    }
    parts.push(route.segments[i]!.value);
  }
  return parts.join("/");
}

function generateLocaleFallbacks(
  input: FallbackGeneratorInput,
): FallbackEmission[] {
  const { routes, i18n, dynamicPaths } = input;
  if (Object.keys(i18n.fallback).length === 0) return [];

  const groups = groupByLocalelessKey(routes, i18n);
  const out: FallbackEmission[] = [];

  for (const group of groups.values()) {
    for (const targetLocale of i18n.locales) {
      if (group.byLocale.has(targetLocale.code)) continue;

      // Walk the fallback chain until we hit a locale that DOES have
      // a source for this key. The chain always starts with the
      // target itself — skip that and look at the rest.
      const chain = fallbackChain(i18n, targetLocale.code);
      let sourceRoute: Route | undefined;
      for (let i = 1; i < chain.length; i++) {
        const candidate = chain[i]!;
        const found = group.byLocale.get(candidate);
        if (found) {
          sourceRoute = found;
          break;
        }
      }
      if (!sourceRoute) continue;

      // Where the synthesized URL lives. For non-default locales it's
      // `<locale.path>/<key>`; for the default locale under
      // `prefixDefaultLocale: false`, it's just `<key>` (no prefix).
      const includePrefix =
        targetLocale.code !== i18n.defaultLocale.code ||
        i18n.routing.prefixDefaultLocale;
      const pathnameSegments: string[] = [];
      if (includePrefix) pathnameSegments.push(targetLocale.path);
      if (group.key) pathnameSegments.push(group.key);
      const targetPathname = pathnameSegments.join("/");

      const newPrefix = includePrefix ? targetLocale.path : "";

      const { hasLocaleInPath } = detectRouteLocale(sourceRoute, i18n);
      const routePattern = `/${rewriteRouteWithPrefix(sourceRoute, newPrefix, patternParams(sourceRoute), hasLocaleInPath)}`;
      if (sourceRoute.isDynamic) {
        const paths = dynamicPaths.get(sourceRoute.file) ?? [];
        for (const sp of paths) {
          out.push(
            makeFallbackEmission(
              sourceRoute,
              sp.params,
              sp.props ?? {},
              rewriteRouteWithPrefix(sourceRoute, newPrefix, sp.params, hasLocaleInPath),
              routePattern,
              targetLocale.code,
              i18n.routing.fallbackType,
              input,
            ),
          );
        }
      } else {
        out.push(
          makeFallbackEmission(
            sourceRoute,
            {},
            {},
            targetPathname,
            routePattern,
            targetLocale.code,
            i18n.routing.fallbackType,
            input,
          ),
        );
      }
    }
  }

  return out;
}

function makeFallbackEmission(
  sourceRoute: Route,
  sourceParams: RouteParams,
  sourceProps: Record<string, unknown>,
  targetPathname: string,
  routePattern: string,
  targetLocaleCode: string,
  mode: "rewrite" | "redirect",
  input: FallbackGeneratorInput,
): FallbackEmission {
  // Both modes point at the source route's *actual* URL, materialized
  // with the same params the source would emit to.
  const sourcePathname = materializeRoute(sourceRoute, sourceParams);
  if (mode === "rewrite") {
    return {
      sourceRoute,
      sourceParams,
      sourceProps,
      targetPathname,
      routePattern,
      sourcePathname,
      targetLocale: targetLocaleCode,
      mode,
    };
  }
  return {
    sourceRoute,
    sourceParams,
    sourceProps,
    targetPathname,
    routePattern,
    sourcePathname,
    targetLocale: undefined,
    mode,
    redirectTo: redirectUrl(input, sourcePathname),
  };
}

// ── Default-locale redirects (prefixDefaultLocale + redirectToDefault) ──

function generateDefaultLocaleRedirects(
  input: FallbackGeneratorInput,
): FallbackEmission[] {
  const { routes, i18n } = input;
  const source = rootRedirectSource(routes, i18n);
  if (source === null) return [];
  return [
    {
      sourceRoute: source,
      sourceParams: {},
      sourceProps: {},
      targetPathname: "",
      routePattern: "/",
      sourcePathname: materializeRoute(source, {}),
      targetLocale: undefined,
      mode: "redirect",
      redirectTo: redirectUrl(input, i18n.rawDefaultLocale),
    },
  ];
}

/**
 * The page Astro's i18n middleware turns into the redirect to the default locale. It redirects
 * only the root: a page there (which `prefixDefaultLocale` requires; pletivo also takes the
 * default locale's index), under `redirectToDefaultLocale`. Any other path without a locale has no
 * route, as in Astro.
 */
function rootRedirectSource(routes: Route[], i18n: ResolvedI18nConfig): Route | null {
  if (!i18n.routing.prefixDefaultLocale || !i18n.routing.redirectToDefaultLocale) return null;
  const root = routes.find((route) => !route.isDynamic && routePath(route) === "/");
  return root ?? routes.find((route) => !route.isDynamic && routePath(route) === `/${i18n.defaultLocale.path}`) ?? null;
}

// ── Path utilities ──────────────────────────────────────────────────

/** A route's params as their pattern placeholders (`[slug]`, `[...rest]`), to print the route's pattern. */
function patternParams(route: Route): RouteParams {
  const params: RouteParams = {};
  for (const segment of route.segments) {
    if (segment.type === "param") params[segment.value] = `[${segment.value}]`;
    else if (segment.type === "rest") params[segment.value] = `[...${segment.value}]`;
  }
  return params;
}

function materializeRoute(
  route: Route,
  params: RouteParams,
): string {
  return rewriteRouteWithPrefix(route, "", params, false);
}

/**
 * Materialize a route's URL pathname with dynamic params substituted, prefixed with
 * `newPrefix` (none when `""`). A route with its locale in its path (`hasLocaleInPath`)
 * loses that leading locale segment, which the prefix replaces; any other keeps every segment.
 */
function rewriteRouteWithPrefix(
  route: Route,
  newPrefix: string,
  params: RouteParams,
  hasLocaleInPath: boolean,
): string {
  const parts: string[] = [];
  if (newPrefix) parts.push(newPrefix);
  for (let i = 0; i < route.segments.length; i++) {
    const seg = route.segments[i]!;
    if (i === 0 && seg.type === "static" && hasLocaleInPath) continue;
    if (seg.type === "static") {
      parts.push(seg.value);
    } else if (seg.type === "param") {
      const v = params[seg.value];
      if (v !== undefined) parts.push(v);
    } else if (seg.type === "rest") {
      const v = params[seg.value];
      if (v !== undefined) parts.push(...v.split("/"));
    }
  }
  return parts.join("/");
}

function joinUrl(base: string, pathname: string): string {
  const b = base.replace(/\/$/, "");
  const p = pathname.replace(/^\//, "");
  return `${b}/${p}`;
}

// ── Dev-server on-demand fallback resolution ─────────────────────────

export interface FallbackMatch {
  /** Source route whose component should be rendered. */
  route: Route;
  /** Params resolved against the source route. */
  params: RouteParams;
  /** Locale override for `Astro.currentLocale` (rewrite mode). */
  targetLocale: string;
  /** How the dev server should handle the match. */
  mode: "rewrite" | "redirect";
  /** For redirect mode: destination URL the dev server should 302 to. */
  redirectTo?: string;
  /** The source page's path, no leading slash: what Astro's i18n middleware rewrites to. */
  sourcePathname: string;
}

/**
 * On-demand lookup used by the dev server when `findRoute` misses.
 * Given a request pathname like `/it/blog/hello`, tries to resolve it
 * against the fallback chain: strip the locale prefix, walk to each
 * fallback locale in turn, and attempt to match the remainder against
 * the known routes under that locale's source directory. Returns the
 * resolved route + params + locale override, or `null` when no
 * fallback applies.
 *
 * Accepts both rewrite and redirect modes — the caller decides how to
 * respond based on `match.mode`.
 */
export function resolveFallbackRoute(
  pathname: string,
  routes: Route[],
  i18n: ResolvedI18nConfig,
  base: string,
): FallbackMatch | null {
  const cleaned = pathname.replace(/^\/+|\/+$/g, "");
  const firstSlash = cleaned.indexOf("/");
  const firstSegment = firstSlash === -1 ? cleaned : cleaned.slice(0, firstSlash);
  const rest = firstSlash === -1 ? "" : cleaned.slice(firstSlash + 1);

  // The first URL segment must map to a known locale path — otherwise
  // this isn't something fallback logic should touch.
  const targetLocale = i18n.byPath.get(firstSegment);
  if (!targetLocale) return null;

  // If fallback chain is empty (just the target), nothing to do.
  const chain = fallbackChain(i18n, targetLocale.code);
  if (chain.length <= 1) return null;

  for (let i = 1; i < chain.length; i++) {
    const sourceCode = chain[i]!;
    const sourceLocale = i18n.byCode.get(sourceCode);
    if (!sourceLocale) continue;

    // Try the locale's prefixed form first (`src/pages/en/start.astro`
    // → `/en/start`). For the default locale under
    // `prefixDefaultLocale: false`, also try the unprefixed form
    // (`src/pages/start.astro` → `/start`). The first one that
    // findRoute accepts AND resolves back to the source locale wins.
    const isDefault = sourceLocale.code === i18n.defaultLocale.code;
    // Under manual routing a page without a locale segment is no source, as in the build.
    const allowUnprefixed = isDefault && !i18n.routing.prefixDefaultLocale && !i18n.routing.manual;

    const candidatePathnames: string[] = [];
    // Prefixed candidate — always try it first so subdir conventions
    // take precedence over root-level conventions when both exist.
    candidatePathnames.push(
      rest ? `${sourceLocale.path}/${rest}` : sourceLocale.path,
    );
    if (allowUnprefixed) {
      candidatePathnames.push(rest);
    }

    for (const sourcePathname of candidatePathnames) {
      const match = findRoute(routes, `/${sourcePathname}`);
      if (!match) continue;

      // Sanity-check: the matched route really should be in the
      // source locale's scope. Skip otherwise (prevents false
      // positives when an unrelated root file matches).
      const detection = detectRouteLocale(match.route, i18n);
      if (!detection.locale || detection.locale.code !== sourceLocale.code) {
        continue;
      }

      if (i18n.routing.fallbackType === "redirect") {
        return {
          route: match.route,
          params: match.params,
          targetLocale: targetLocale.code,
          mode: "redirect",
          redirectTo: joinUrl(base, sourcePathname),
          sourcePathname,
        };
      }
      return {
        route: match.route,
        params: match.params,
        targetLocale: targetLocale.code,
        mode: "rewrite",
        sourcePathname,
      };
    }
  }

  return null;
}

/** A redirect-mode fallback for a path no page answers, with or without a source page. */
export interface FallbackRedirect {
  targetLocale: string;
  mode: "redirect";
  redirectTo: string;
  /** The path under the fallback locale, no leading slash. */
  sourcePathname: string;
}

/**
 * Where Astro's i18n middleware redirects a path under a fallback locale that the 404 route
 * answers: the same path under the locale it falls back to, whether or not a page is there.
 */
export function resolveFallbackRedirect(
  pathname: string,
  i18n: ResolvedI18nConfig,
  base: string,
): FallbackRedirect | null {
  if (i18n.routing.fallbackType !== "redirect" || i18n.routing.manual) return null;
  const cleaned = pathname.replace(/^\/+|\/+$/g, "");
  const firstSlash = cleaned.indexOf("/");
  const firstSegment = firstSlash === -1 ? cleaned : cleaned.slice(0, firstSlash);
  const rest = firstSlash === -1 ? "" : cleaned.slice(firstSlash + 1);
  const targetLocale = i18n.byPath.get(firstSegment);
  const sourceCode = targetLocale && i18n.fallback[targetLocale.code];
  const sourceLocale = sourceCode ? i18n.byCode.get(sourceCode) : undefined;
  if (!targetLocale || !sourceLocale) return null;
  const unprefixed = sourceLocale.code === i18n.defaultLocale.code && !i18n.routing.prefixDefaultLocale;
  const sourcePathname = unprefixed ? rest : rest ? `${sourceLocale.path}/${rest}` : sourceLocale.path;
  return { targetLocale: targetLocale.code, mode: "redirect", redirectTo: joinUrl(base, sourcePathname), sourcePathname };
}

/**
 * The redirect a request for the root gets under `redirectToDefaultLocale`, as the static
 * build's: to the default locale's index. Any other path is not redirected.
 */
export function resolveDefaultLocaleRedirect(
  pathname: string,
  routes: Route[],
  i18n: ResolvedI18nConfig,
  base: string,
): string | null {
  if (pathname.replace(/^\/+|\/+$/g, "") !== "") return null;
  if (rootRedirectSource(routes, i18n) === null) return null;
  return joinUrl(base, i18n.defaultLocale.path);
}
