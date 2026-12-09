// Apart from fallback.ts, which the Workers host reaches: this module reaches the runtime's
// middleware, whose `new Request(url)` does not type-check against Cloudflare's `Request`.
import type { MiddlewareHandler } from "@pletivo/runtime/middleware";
import { ROUTE_TYPE_HEADER } from "@pletivo/runtime/route-headers";

/** Where Astro's i18n middleware sends a request its fallback answers: a redirect, or a rewrite to the source page. */
export interface FallbackTarget {
  mode: "rewrite" | "redirect";
  to: string;
}

/**
 * Astro's i18n middleware for a fallback, which runs before the project's: an answer of 300 or
 * more from a page or a fallback route becomes a 302 to, or a rewrite to, the source page.
 */
export function fallbackStep(target: FallbackTarget): MiddlewareHandler {
  return async (context, next) => {
    const response = await next();
    const type = response.headers.get(ROUTE_TYPE_HEADER);
    if (response.status < 300 || (type !== "page" && type !== "fallback")) return response;
    if (target.mode === "redirect") return new Response(null, { status: 302, headers: { Location: target.to } });
    return await context.rewrite(target.to);
  };
}
