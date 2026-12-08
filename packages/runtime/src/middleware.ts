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
 * `sequence` step passes on to the next one, as Astro's does. Null when no route matches.
 */
export const REWRITE_ROUTE = Symbol.for("pletivo.middleware.rewriteRoute");

export interface RewrittenRoute {
  params: Record<string, string | undefined>;
  routePattern: string;
}

type RewriteRoute = (url: URL) => RewrittenRoute | null;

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
          const route = isRewriteRoute(routeAt) ? routeAt(current.url) : null;
          current.params = route?.params ?? {};
          if (route !== null) current.routePattern = route.routePattern;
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
