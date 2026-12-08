/**
 * Astro's internal response headers between a page's render and middleware. Its own module, so the
 * `astro:i18n` module reads them without the render runtime.
 */

/** On a page's response, which Astro's i18n middleware acts on; removed after the middleware. */
export const ROUTE_TYPE_HEADER = "X-Astro-Route-Type";

/** On an error page's response, which i18n routing lets through. */
export const REROUTE_DIRECTIVE_HEADER = "X-Astro-Reroute";
