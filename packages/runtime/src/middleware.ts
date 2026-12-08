/**
 * Astro middleware at render time: `defineMiddleware`, `sequence` and the call around a page,
 * with Astro's semantics and error messages. The host renders the page.
 */

import { AstroCookies, pageRewrite, type PageContext, type RewritePayload } from "./astro-shim";

export type { RewritePayload };

/** What middleware sees: Astro's `APIContext`, as much of it as the host provides. */
export interface MiddlewareContext {
  request: Request;
  url: URL;
  params: Record<string, string | undefined>;
  locals: Record<string, unknown>;
  rewrite(payload: RewritePayload): Promise<Response>;
  [key: string]: unknown;
}

export type MiddlewareNext = (payload?: RewritePayload) => Promise<Response>;

export type MiddlewareHandler = (
  context: MiddlewareContext,
  next: MiddlewareNext,
) => Promise<Response | undefined | void> | Response | undefined | void;

/**
 * Set by the host on the context: the params of the route a rewritten URL renders, which a
 * `sequence` step passes on to the next one, as Astro's does.
 */
export const REWRITE_PARAMS = Symbol.for("pletivo.middleware.rewriteParams");

type RewriteParams = (url: URL) => Record<string, string | undefined>;

/**
 * The context Astro gives middleware for a page. Its request, locals and cookies are set on
 * `pageContext` too, so what middleware writes there is what the page reads.
 */
export function createMiddlewareContext(
  pageContext: PageContext,
  props: Record<string, unknown>,
  routePattern: string,
  rewriteParams: RewriteParams,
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
    locals,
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
  Reflect.set(context, REWRITE_PARAMS, rewriteParams);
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
          const params = Reflect.get(current, REWRITE_PARAMS);
          if (isRewriteParams(params)) current.params = params(current.url);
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

function isRewriteParams(value: unknown): value is RewriteParams {
  return typeof value === "function";
}
