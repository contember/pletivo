/**
 * Runtime backing for the `astro:i18n` virtual module. Every helper a
 * user might import from `astro:i18n` is exported from here; the
 * virtual-module registration in `astro-plugin.ts` just re-exports
 * everything in this file under the `astro:i18n` specifier.
 *
 * This module owns the mutable runtime state (resolved config + base +
 * site) because the virtual module has to look identical across all
 * importers — we cannot pass config down per-call. Dev and build each
 * call `setI18nRuntimeState()` once after `initAstroHost()` resolves
 * the user's Astro config, which is strictly before any `.astro` file
 * (and therefore any `astro:i18n` import) is loaded.
 *
 * Helpers throw when called without state set — users see that as
 * `astro:i18n: i18n is not configured in astro.config.*` rather than a
 * silently wrong URL.
 */

import type { ResolvedI18nConfig } from "./config";
import {
  getPathByLocale as _getPathByLocale,
  getLocaleByPath as _getLocaleByPath,
  getRelativeLocaleUrl as _getRelativeLocaleUrl,
  getAbsoluteLocaleUrl as _getAbsoluteLocaleUrl,
  getRelativeLocaleUrlList as _getRelativeLocaleUrlList,
  getAbsoluteLocaleUrlList as _getAbsoluteLocaleUrlList,
  shouldAppendForwardSlash,
  type LocaleUrlOptions,
} from "./helpers";
import type { MiddlewareContext, MiddlewareHandler } from "@pletivo/runtime/middleware";
import { REROUTE_DIRECTIVE_HEADER, ROUTE_TYPE_HEADER } from "@pletivo/runtime/route-headers";

type Locales = ResolvedI18nConfig["rawLocales"];

/** What the manual-routing helpers read of Astro's `APIContext`. */
type I18nContext = Pick<MiddlewareContext, "url" | "request" | "redirect" | "rewrite">;

type I18nMiddleware = MiddlewareHandler;

/** Astro's routing strategies without domains, which pletivo does not support. */
type RoutingStrategy =
  | "manual"
  | "pathname-prefix-always"
  | "pathname-prefix-other-locales"
  | "pathname-prefix-always-no-redirect";

interface I18nRuntimeState {
  config: ResolvedI18nConfig;
  base: string;
  site: string | undefined;
  /** What every helper's URL ending follows unless its own options say otherwise, as in Astro. */
  urlOptions: LocaleUrlOptions;
}

/** The routing an i18n middleware applies: Astro's strategy and fallback type. */
interface Routing {
  strategy: RoutingStrategy;
  fallbackType: "redirect" | "rewrite";
}

/** What Astro's exported helpers were built with: the strategy of manual routing, whose fallback rewrites. */
const MANUAL: Routing = { strategy: "manual", fallbackType: "rewrite" };

let state: I18nRuntimeState | null = null;

/**
 * Install the resolved i18n config that every `astro:i18n` helper will
 * read from. Called once per process from dev / build after the Astro
 * config has been loaded. Safe to call multiple times — later calls
 * replace earlier state.
 */
export function setI18nRuntimeState(
  config: ResolvedI18nConfig | null,
  base: string,
  site: string | undefined,
  urlOptions: LocaleUrlOptions = {},
): void {
  state = config ? { config, base: astroBase(base, urlOptions.trailingSlash), site, urlOptions } : null;
}

/** `base` as Astro's config schema leaves it, which its `astro:i18n` reads: slashed by `trailingSlash`. */
function astroBase(base: string, trailingSlash: string | undefined): string {
  const slashed = base.startsWith("/") ? base : `/${base}`;
  if (trailingSlash === "never") return slashed.length > 1 ? slashed.replace(/\/+$/, "") || "/" : slashed;
  if (trailingSlash === "always") return slashed.endsWith("/") ? slashed : `${slashed}/`;
  return slashed;
}

/** For tests — reset to a clean slate. */
export function __resetI18nRuntimeState(): void {
  state = null;
}

function requireState(fn: string): I18nRuntimeState {
  if (!state) {
    throw new Error(
      `astro:i18n.${fn}() was called but i18n is not configured. ` +
        `Add an \`i18n\` field to your astro.config.*.`,
    );
  }
  return state;
}

// ── Public astro:i18n surface ───────────────────────────────────────

export function getPathByLocale(locale: string): string {
  const { config } = requireState("getPathByLocale");
  return _getPathByLocale(config, locale);
}

export function getLocaleByPath(path: string): string {
  const { config } = requireState("getLocaleByPath");
  return _getLocaleByPath(config, path);
}

export function getRelativeLocaleUrl(
  locale: string,
  path: string = "",
  opts: LocaleUrlOptions = {},
): string {
  const { config, base, urlOptions } = requireState("getRelativeLocaleUrl");
  return _getRelativeLocaleUrl(config, base, locale, path, { ...urlOptions, ...opts });
}

export function getAbsoluteLocaleUrl(
  locale: string,
  path: string = "",
  opts: LocaleUrlOptions = {},
): string {
  const { config, base, site, urlOptions } = requireState("getAbsoluteLocaleUrl");
  return _getAbsoluteLocaleUrl(config, base, site, locale, path, { ...urlOptions, ...opts });
}

export function getRelativeLocaleUrlList(
  path: string = "",
  opts: LocaleUrlOptions = {},
): string[] {
  const { config, base, urlOptions } = requireState("getRelativeLocaleUrlList");
  return _getRelativeLocaleUrlList(config, base, path, { ...urlOptions, ...opts });
}

export function getAbsoluteLocaleUrlList(
  path: string = "",
  opts: LocaleUrlOptions = {},
): string[] {
  const { config, base, site, urlOptions } = requireState("getAbsoluteLocaleUrlList");
  return _getAbsoluteLocaleUrlList(config, base, site, path, { ...urlOptions, ...opts });
}

// ── Manual routing (`routing: "manual"`), as Astro's `astro:i18n` ───

/** Astro's error for a manual-routing helper called under another strategy. */
function requireManual(fn: string): I18nRuntimeState {
  const current = requireState(fn);
  if (!current.config.routing.manual) {
    throw new Error(`The function \`${fn}\` can only be used when the \`i18n.routing.strategy\` is set to \`"manual"\`.`);
  }
  return current;
}

export function normalizeTheLocale(locale: string): string {
  return locale.replaceAll("_", "-").toLowerCase();
}

function normalizeThePath(path: string): string {
  return path.endsWith(".html") ? path.slice(0, -5) : path;
}

/** The first locale code of each configured locale. */
export function toCodes(locales: Locales): string[] {
  return locales.map((locale) => (typeof locale === "string" ? locale : locale.codes[0]!));
}

/** The path of each configured locale. */
export function toPaths(locales: Locales): string[] {
  return locales.map((locale) => (typeof locale === "string" ? locale : locale.path));
}

/** Whether a segment of `path` is a configured locale: a string one normalized, an object one by its `path`. */
export function pathHasLocale(path: string): boolean {
  const { config } = requireState("pathHasLocale");
  return localeInPath(path, config.rawLocales);
}

function localeInPath(path: string, locales: Locales): boolean {
  for (const segment of path.split("/").map(normalizeThePath)) {
    for (const locale of locales) {
      if (typeof locale === "string" ? normalizeTheLocale(segment) === normalizeTheLocale(locale) : segment === locale.path) {
        return true;
      }
    }
  }
  return false;
}

export function requestHasLocale(context: I18nContext): boolean {
  requireManual("requestHasLocale");
  return pathHasLocale(context.url.pathname);
}

export function redirectToDefaultLocale(context: I18nContext, statusCode?: number): Response {
  const current = requireManual("redirectToDefaultLocale");
  return defaultLocaleRedirect(current, context, statusCode);
}

function defaultLocaleRedirect(current: I18nRuntimeState, context: I18nContext, statusCode?: number): Response {
  const target = joinPaths(current.base, current.config.rawDefaultLocale);
  const { trailingSlash, format } = current.urlOptions;
  const append = shouldAppendForwardSlash(trailingSlash ?? "ignore", format ?? "directory");
  return context.redirect(append && !target.endsWith("/") ? `${target}/` : target, statusCode);
}

/** A 404 for a path that is neither the root nor carries a locale; `undefined` otherwise. */
export function notFound(context: I18nContext, response?: Response): Response | undefined {
  return notFoundFor(requireManual("notFound"), context, response);
}

function notFoundFor(current: I18nRuntimeState, context: I18nContext, response?: Response): Response | undefined {
  if (response?.headers.get(REROUTE_DIRECTIVE_HEADER) === "no" && current.config.rawFallback === undefined) {
    return response;
  }
  const { pathname } = context.url;
  const isRoot = pathname === current.base + "/" || pathname === current.base;
  if (isRoot || localeInPath(pathname, current.config.rawLocales)) return undefined;
  if (response) {
    response.headers.set(REROUTE_DIRECTIVE_HEADER, "no");
    return new Response(response.body, { status: 404, headers: response.headers });
  }
  return new Response(null, { status: 404, headers: { [REROUTE_DIRECTIVE_HEADER]: "no" } });
}

/** Astro's fallback: a response of 300 or more for a locale with a fallback redirects, or rewrites, to it. */
export async function redirectToFallback(context: I18nContext, response: Response): Promise<Response> {
  return fallbackFor(requireManual("useFallback"), MANUAL, context, response);
}

async function fallbackFor(
  current: I18nRuntimeState,
  routing: Routing,
  context: I18nContext,
  response: Response,
): Promise<Response> {
  const { config, base } = current;
  const fallback = config.rawFallback;
  if (response.status < 300 || fallback === undefined) return response;
  const { pathname, search } = context.url;
  const urlLocale = pathname
    .split("/")
    .find((segment) => config.rawLocales.some((locale) => (typeof locale === "string" ? locale : locale.path) === segment));
  const fallbackLocale = urlLocale === undefined || !Object.hasOwn(fallback, urlLocale) ? undefined : fallback[urlLocale];
  if (urlLocale === undefined || fallbackLocale === undefined) return response;
  const pathFallbackLocale = pathOfLocale(fallbackLocale, config.rawLocales);
  let newPathname: string;
  if (pathFallbackLocale === config.rawDefaultLocale && routing.strategy === "pathname-prefix-other-locales") {
    if (pathname.includes(base)) {
      // An empty `Location` would redirect in a loop.
      newPathname = pathname.replace(`/${urlLocale}`, "") || "/";
    } else {
      newPathname = pathname.replace(`/${urlLocale}`, "/");
    }
  } else {
    newPathname = pathname.replace(`/${urlLocale}`, `/${pathFallbackLocale}`);
  }
  return routing.fallbackType === "rewrite"
    ? await context.rewrite(newPathname + search)
    : context.redirect(newPathname + search);
}

/** Astro's `getPathByLocale` over the configured locales: a code's locale path, or the string as given. */
function pathOfLocale(locale: string, locales: Locales): string {
  for (const entry of locales) {
    if (typeof entry === "string") {
      if (entry === locale) return entry;
    } else if (entry.codes.includes(locale)) {
      return entry.path;
    }
  }
  throw new Error(`Astro: getPathByLocale: unknown locale "${locale}"`);
}

/** The routing options `middleware()` takes: Astro's `i18n.routing` object. */
export interface I18nMiddlewareOptions {
  prefixDefaultLocale?: boolean;
  redirectToDefaultLocale?: boolean;
  fallbackType?: "redirect" | "rewrite";
}

/**
 * Astro's i18n middleware with the given routing, for a project whose routing is manual. As in
 * Astro, the URL helpers follow its strategy from then on; the other manual-routing helpers keep
 * manual routing's.
 */
export function middleware(options: I18nMiddlewareOptions): I18nMiddleware {
  const current = requireManual("middleware");
  const strategy: RoutingStrategy =
    options.prefixDefaultLocale === true
      ? options.redirectToDefaultLocale
        ? "pathname-prefix-always"
        : "pathname-prefix-always-no-redirect"
      : "pathname-prefix-other-locales";
  current.config = {
    ...current.config,
    routing: { ...current.config.routing, prefixDefaultLocale: strategy !== "pathname-prefix-other-locales" },
  };
  return createI18nMiddleware(current, { strategy, fallbackType: options.fallbackType ?? "redirect" });
}

function createI18nMiddleware(current: I18nRuntimeState, routing: Routing): I18nMiddleware {
  const { config, base } = current;
  const defaultLocale = config.rawDefaultLocale;
  return async (context, next) => {
    const response = await next();
    const type = response.headers.get(ROUTE_TYPE_HEADER);
    // An error page rendered on the way: the checks already ran.
    if (response.headers.get(REROUTE_DIRECTIVE_HEADER) === "no" && config.rawFallback === undefined) return response;
    if (type !== "page" && type !== "fallback") return response;
    if (/^\/(404|500)\/?$/.test(new URL(context.request.url).pathname.slice(base.length))) return response;
    if (isServerIslandRequest(context.request, base)) return response;
    const { pathname } = context.url;
    switch (routing.strategy) {
      case "pathname-prefix-other-locales": {
        if (pathname.split("/").some((segment) => normalizeTheLocale(segment) === normalizeTheLocale(defaultLocale))) {
          response.headers.set("Location", pathname.replace(`/${defaultLocale}`, ""));
          const result = notFoundFor(current, context);
          if (result) return result;
        }
        break;
      }
      case "pathname-prefix-always-no-redirect": {
        const result = notFoundFor(current, context, response);
        if (result) return result;
        break;
      }
      case "pathname-prefix-always": {
        if (pathname === base + "/" || pathname === base) return defaultLocaleRedirect(current, context);
        if (!localeInPath(pathname, config.rawLocales)) {
          const result = notFoundFor(current, context, response);
          if (result) return result;
        }
        break;
      }
    }
    return fallbackFor(current, routing, context, response);
  };
}

function isServerIslandRequest(request: Request, base: string): boolean {
  const { pathname } = new URL(request.url);
  return (base === "/" ? pathname.slice(1) : pathname.slice(base.length + 1)).startsWith("_server-islands");
}

/** Astro's `joinPaths`: the first part without its trailing slash, the last without its leading one. */
function joinPaths(...paths: string[]): string {
  return paths
    .map((part, index) => {
      if (index === 0) return part.replace(/\/+$/, "");
      if (index === paths.length - 1) return part.replace(/^\/+/, "");
      return part.replace(/^\/+|\/+$/g, "");
    })
    .join("/");
}
