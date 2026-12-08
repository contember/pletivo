import { defineMiddleware } from "astro:middleware";

// Runs for pages and for the i18n fallback routes; Astro sequences its own i18n middleware first.
export const onRequest = defineMiddleware(async (context, next) => {
  context.locals.runs = [...(context.locals.runs ?? []), `${context.url.pathname} as ${context.routePattern}`];
  const response = await next();
  if (response.status !== 200) return response;
  const html = await response.text();
  return new Response(html.replace("</body>", `<p>middleware ${context.locals.runs.length}</p></body>`), response);
});
