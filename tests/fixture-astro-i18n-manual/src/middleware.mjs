import { middleware, notFound, redirectToDefaultLocale, requestHasLocale } from "astro:i18n";
import { defineMiddleware, sequence } from "astro:middleware";

const manual = defineMiddleware(async (context, next) => {
  const path = context.url.pathname;
  if (path === "/help/") return next();
  if (path === "/") return redirectToDefaultLocale(context);
  // A rewrite to a page without a locale: Astro's i18n middleware sees the target, and answers 404.
  if (path === "/pt/to-other/") return next("/other/");
  if (requestHasLocale(context)) return next();
  // No locale: a 404 with no body, for which no file is written.
  if (path === "/gone/") return notFound(context);
  // No locale: a 404 that keeps the page's body.
  return notFound(context, await next());
});

// Astro's i18n middleware with its own routing; from here on the URL helpers prefix the default locale.
export const onRequest = sequence(manual, middleware({ prefixDefaultLocale: true, fallbackType: "rewrite" }));
