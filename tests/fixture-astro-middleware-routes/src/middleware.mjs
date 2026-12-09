import { createContext, defineMiddleware, sequence, trySerializeLocals } from "astro/middleware";

const answers = defineMiddleware(async (context, next) => {
  context.locals.seen = `${context.url.pathname} as ${context.routePattern}`;
  const path = context.url.pathname;
  // An endpoint's response goes through the middleware too.
  if (path === "/api/data.json") {
    const response = await next();
    return new Response((await response.text()).replace("ENDPOINT", "endpoint via middleware"), response);
  }
  // An injected endpoint too.
  if (path === "/feed.json") {
    const response = await next();
    return new Response((await response.text()).replace("FEED", `feed via middleware as ${context.routePattern}`), response);
  }
  // What Astro writes for an endpoint the middleware redirects, or rewrites to a page.
  if (path === "/api/moved.json") return context.redirect("/target/", 302);
  if (path === "/api/page.json") return next("/target/");
  // The status of a rewrite to an unmatched path: the 404 route's.
  if (path.startsWith("/status-missing")) {
    const response = await context.rewrite("/missing/");
    return new Response((await response.text()).replace("</p>", ` status=${response.status}</p>`), response);
  }
  // A config redirect to a page runs the middleware; one to another site does not.
  if (path.startsWith("/old") || path.startsWith("/away")) {
    const response = await next();
    return new Response(null, { status: response.status, headers: { Location: `${response.headers.get("location")}?via=middleware` } });
  }
  // A 404 without a body: the dev server answers it with the 404 page, through the middleware again;
  // the build writes no file.
  if (path.startsWith("/gone") && context.routePattern !== "/404") return new Response(null, { status: 404 });
  if (path.startsWith("/next-missing")) return next("/missing/");
  if (path.startsWith("/context-missing")) return context.rewrite("/missing/");
  if (path.startsWith("/next-target")) return next("/target/");
  return next();
});

// What a later step sees after an earlier one rewrote: the target's route.
const later = defineMiddleware((context, next) => {
  context.locals.later = `${context.routePattern} from ${context.originPathname}`;
  return next();
});

// Astro's createContext and trySerializeLocals, from astro/middleware.
const helpers = defineMiddleware((context, next) => {
  const created = createContext({ request: context.request, defaultLocale: "en", locals: { made: true } });
  context.locals.helpers = `${created.url.pathname} ${trySerializeLocals(created.locals)}`;
  return next();
});

export const onRequest = sequence(answers, later, helpers);
