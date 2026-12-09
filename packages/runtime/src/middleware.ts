/**
 * Astro middleware at render time: `defineMiddleware`, `sequence` and the call around a page,
 * with Astro's semantics and error messages. The host renders the page.
 */

import { AstroCookies, pageRewrite, type PageContext, type RewritePayload } from "./astro-shim";
import { REROUTE_DIRECTIVE_HEADER, ROUTE_TYPE_HEADER } from "./route-headers";

export type { RewritePayload };

/** What middleware sees: Astro's `APIContext`, as much of it as the host provides. */
export interface MiddlewareContext {
  request: Request;
  url: URL;
  params: Record<string, string | undefined>;
  locals: Record<string, unknown>;
  currentLocale: string | undefined;
  redirect(path: string, status?: number): Response;
  rewrite(payload: RewritePayload): Promise<Response>;
  [key: string]: unknown;
}

/**
 * A page's response as Astro's render gives it to middleware: marked as a page, and an error
 * page's as one i18n routing lets through. A response the page returned is copied, its headers may
 * be immutable.
 */
export function pageRouteResponse(response: Response, routePattern: string, owned: boolean): Response {
  const marked = owned
    ? response
    : new Response(response.body, { status: response.status, statusText: response.statusText, headers: response.headers });
  marked.headers.set(ROUTE_TYPE_HEADER, "page");
  if (routePattern === "/404" || routePattern === "/500") marked.headers.set(REROUTE_DIRECTIVE_HEADER, "no");
  return marked;
}

export type MiddlewareNext = (payload?: RewritePayload) => Promise<Response>;

export type MiddlewareHandler = (
  context: MiddlewareContext,
  next: MiddlewareNext,
) => Promise<Response | undefined | void> | Response | undefined | void;

/**
 * Set by the host on the context: the route a rewritten URL renders, whose params and pattern a
 * `sequence` step passes on to the next one, as Astro's does: the 404 route's when none matches.
 */
export const REWRITE_ROUTE = Symbol.for("pletivo.middleware.rewriteRoute");

export interface RewrittenRoute {
  params: Record<string, string | undefined>;
  routePattern: string;
}

type RewriteRoute = (url: URL) => RewrittenRoute;

/**
 * The context Astro gives middleware for a page. Its request, locals and cookies are set on
 * `pageContext` too, so what middleware writes there is what the page reads.
 */
export function createMiddlewareContext(
  pageContext: PageContext,
  props: Record<string, unknown>,
  routePattern: string,
  rewriteRoute: RewriteRoute,
): MiddlewareContext {
  const url = pageContext.url ?? new URL("http://localhost/");
  const request = (pageContext.request ??= new Request(url));
  const locals = (pageContext.locals ??= {});
  const cookies = (pageContext.cookies ??= new AstroCookies(request));
  const context: MiddlewareContext = {
    request,
    url: new URL(url),
    params: pageContext.params ?? {},
    props,
    get locals() {
      return locals;
    },
    // As Astro: a reassigned `locals` would no longer be the object the page reads.
    set locals(_value: Record<string, unknown>) {
      throw new Error("`locals` can not be assigned directly. Set a `locals` property instead.");
    },
    cookies,
    site: pageContext.site,
    generator: "pletivo",
    originPathname: pageContext.originPathname ?? new URL(request.url).pathname,
    currentLocale: pageContext.currentLocale,
    preferredLocale: pageContext.preferredLocale,
    preferredLocaleList: pageContext.preferredLocaleList ?? [],
    // Every pletivo route is prerendered, in dev too.
    isPrerendered: true,
    routePattern,
    redirect: (path: string, status = 302) => new Response(null, { status, headers: { Location: path } }),
    rewrite: pageRewrite(pageContext),
  };
  Object.defineProperty(context, "clientAddress", {
    enumerable: true,
    get(): string {
      if (pageContext.clientAddress === undefined) {
        throw new Error("`context.clientAddress` is not available in a static build: there is no request.");
      }
      return pageContext.clientAddress;
    },
  });
  Reflect.set(context, REWRITE_ROUTE, rewriteRoute);
  return context;
}

export function defineMiddleware(fn: MiddlewareHandler): MiddlewareHandler {
  return fn;
}

export function sequence(...handlers: (MiddlewareHandler | undefined | null)[]): MiddlewareHandler {
  const filtered = handlers.filter((handler): handler is MiddlewareHandler => typeof handler === "function");
  if (filtered.length === 0) return defineMiddleware((_context, next) => next());
  return defineMiddleware((context, next) => {
    // A rewrite one step asks for is carried to the page when no later step asks for another.
    let carried: RewritePayload | undefined;
    let rendered: Promise<Response> | undefined;
    const apply = (index: number, current: MiddlewareContext): ReturnType<MiddlewareHandler> => {
      const handler = filtered[index];
      if (handler === undefined) return next(carried);
      return handler(current, async (payload) => {
        if (index === filtered.length - 1) {
          rendered = next(payload ?? carried);
          return rendered;
        }
        if (payload !== undefined) {
          const request = payload instanceof Request
            ? payload
            : new Request(payload instanceof URL ? payload : new URL(payload, current.url.origin), current.request.clone());
          carried = payload;
          current.request = request;
          current.url = new URL(request.url);
          const routeAt = Reflect.get(current, REWRITE_ROUTE);
          const route = isRewriteRoute(routeAt) ? routeAt(current.url) : undefined;
          current.params = route?.params ?? {};
          if (route !== undefined) current.routePattern = route.routePattern;
        }
        const response = await apply(index + 1, current);
        if (response instanceof Response) return response;
        if (response !== undefined) throw middlewareNotAResponse();
        // A later step called `next()` and returned nothing: Astro still ends in the page it rendered.
        if (rendered !== undefined) return await rendered;
        throw middlewareNoResponse();
      });
    };
    return apply(0, context);
  });
}

/**
 * Astro's `callMiddleware`: run `onRequest` with `render` as the last `next`, and check that it
 * ends in a `Response`.
 */
export async function callMiddleware(
  onRequest: MiddlewareHandler,
  context: MiddlewareContext,
  render: (payload?: RewritePayload) => Promise<Response>,
): Promise<Response> {
  let nextCalled = false;
  let rendered: Promise<Response> | undefined;
  const next: MiddlewareNext = (payload) => {
    nextCalled = true;
    rendered = render(payload);
    return rendered;
  };
  const value = await onRequest(context, next);
  if (value instanceof Response) return value;
  if (value !== undefined) throw middlewareNotAResponse();
  if (nextCalled && rendered !== undefined) return await rendered;
  throw middlewareNoResponse();
}

function middlewareNoResponse(): Error {
  return new Error(
    "The middleware didn't return a `Response`. Make sure your middleware returns a `Response` object, " +
      "either directly or by returning the `Response` from calling the `next` function.",
  );
}

function middlewareNotAResponse(): Error {
  return new Error(
    "The middleware returned something that is not a `Response` object. " +
      "Any data returned from middleware must be a valid `Response` object.",
  );
}

function isRewriteRoute(value: unknown): value is RewriteRoute {
  return typeof value === "function";
}

/** Astro's `CreateContext`: what `createContext` builds a middleware context from. */
export interface CreateContext {
  request: Request;
  params?: Record<string, string | undefined>;
  userDefinedLocales?: string[];
  defaultLocale: string;
  locals?: Record<string, unknown>;
}

/** Where Astro's adapters leave a request's locals for `createContext` to find. */
const CLIENT_LOCALS = Symbol.for("astro.locals");

/** Where Astro keeps the path a rewritten request was first made for. */
const ORIGIN_PATHNAME = Symbol.for("astro.originPathname");

/** Astro's `getOriginPathname`: the path before any rewrite, else the request's own. */
function originPathnameOf(request: Request): string {
  const origin = Reflect.get(request, ORIGIN_PATHNAME);
  return typeof origin === "string" && origin !== "" ? decodeURIComponent(origin) : new URL(request.url).pathname;
}

/**
 * Astro's `createContext` from `astro/middleware`: a middleware context for a request outside a
 * render, as an edge middleware gets it. Its `rewrite` answers an empty response.
 */
export function createContext({
  request,
  params = {},
  userDefinedLocales = [],
  defaultLocale = "",
  locals,
}: CreateContext): MiddlewareContext {
  const url = new URL(request.url);
  let preferredLocale: string | undefined;
  let preferredLocaleList: string[] | undefined;
  let currentLocale: string | undefined;
  const context: MiddlewareContext = {
    cookies: new AstroCookies(request),
    request,
    params,
    site: undefined,
    generator: "pletivo",
    props: {},
    rewrite: () => Promise.resolve(new Response(null)),
    routePattern: "",
    redirect: (path: string, status?: number) => new Response(null, { status: status || 302, headers: { Location: path } }),
    isPrerendered: false,
    get preferredLocale() {
      if (preferredLocale !== undefined) return preferredLocale;
      const first = acceptedEntries(request, userDefinedLocales)[0];
      return (preferredLocale = first === undefined || first === "*" ? undefined : matchingLocales(first, userDefinedLocales)[0]);
    },
    get preferredLocaleList() {
      return (preferredLocaleList ??= acceptedLocales(request, userDefinedLocales));
    },
    get currentLocale() {
      return (currentLocale ??= localeInPath(url.pathname, userDefinedLocales, defaultLocale));
    },
    url,
    get originPathname() {
      return originPathnameOf(request);
    },
    get clientAddress(): string {
      const forwarded = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
      if (!forwarded) throw new Error("`Astro.clientAddress` is only available on pages that are server-rendered.");
      return forwarded;
    },
    get locals(): Record<string, unknown> {
      const value: unknown = locals ?? Reflect.get(request, CLIENT_LOCALS);
      if (value === undefined) return {};
      if (!isRecord(value)) {
        throw new Error("`locals` can only be assigned to an object. Other values like numbers, strings, etc. are not accepted.");
      }
      return value;
    },
    set locals(_value: Record<string, unknown>) {
      throw new Error("`locals` can not be assigned directly.");
    },
  };
  return context;
}

/**
 * Astro's `trySerializeLocals`: `locals` as JSON, refused when anything in it is not a plain value,
 * such as a function, a `Map` or a `Date`.
 */
export function trySerializeLocals(value: unknown): string {
  if (isLocalsSerializable(value)) return JSON.stringify(value);
  throw new Error("The passed value can't be serialized.");
}

function isLocalsSerializable(value: unknown): boolean {
  if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") return true;
  if (Array.isArray(value)) return true;
  return isPlainObject(value) && Object.values(value).every(isLocalsSerializable);
}

/** An object whose prototype is the root prototype of its realm, or none. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const proto: object | null = Object.getPrototypeOf(value);
  if (proto === null) return true;
  let base: object = proto;
  for (let next: object | null = Object.getPrototypeOf(base); next !== null; next = Object.getPrototypeOf(base)) {
    base = next;
  }
  return proto === base;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function normalizeLocale(locale: string): string {
  return locale.replaceAll("_", "-").toLowerCase();
}

/** Astro's `computePreferredLocaleList` over string locales: `Accept-Language` by quality, configured ones only. */
function acceptedLocales(request: Request, locales: string[]): string[] {
  const entries = acceptedEntries(request, locales);
  if (entries.length === 1 && entries[0] === "*") return [...locales];
  return entries.flatMap((entry) => matchingLocales(entry, locales));
}

function matchingLocales(entry: string, locales: string[]): string[] {
  return locales.filter((locale) => normalizeLocale(locale) === normalizeLocale(entry));
}

/** `Accept-Language` entries that are a configured locale or `*`, by quality, as Astro sorts them. */
function acceptedEntries(request: Request, locales: string[]): string[] {
  const header = request.headers.get("Accept-Language");
  if (!header) return [];
  const normalized = locales.map(normalizeLocale);
  const accepted = (header === "*" ? ["*"] : header.split(",")).map((entry) => {
    const [name = "", quality] = entry.split(";").map((part) => part.trim());
    const value = quality?.startsWith("q=") ? Number.parseFloat(quality.slice(2)) : undefined;
    return { locale: name, quality: value === undefined || Number.isNaN(value) || value > 1 ? undefined : value };
  });
  return accepted
    .filter((entry) => entry.locale === "*" || normalized.includes(normalizeLocale(entry.locale)))
    .sort((a, b) => (a.quality && b.quality ? Math.sign(b.quality - a.quality) : 0))
    .map((entry) => entry.locale);
}

/** Astro's `computeCurrentLocale` over string locales: the first path segment that is one, else the default. */
function localeInPath(pathname: string, locales: string[], defaultLocale: string): string | undefined {
  for (const part of pathname.split("/")) {
    const segment = part.endsWith(".html") ? part.slice(0, -5) : part;
    const found = locales.find((locale) => segment.includes(locale) && normalizeLocale(locale) === normalizeLocale(segment));
    if (found !== undefined) return found;
  }
  return locales.find((locale) => locale === defaultLocale);
}
