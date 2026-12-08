import { defineMiddleware } from "astro/middleware";
import { sequence } from "astro:middleware";
import { USER } from "./lib/trail";

const answers = defineMiddleware(async (context, next) => {
  context.locals.trail.push(USER);
  const path = context.url.pathname;
  if (path.startsWith("/redirect")) return context.redirect("/target/", 301);
  if (path.startsWith("/plain")) return new Response("PLAIN TEXT");
  if (path.startsWith("/empty")) return new Response(null, { status: 404 });
  if (path.startsWith("/context-rewrite")) return context.rewrite("/target/");
  if (path.startsWith("/next-rewrite")) return next("/item/42/");
  if (path.startsWith("/transformed")) {
    const response = await next();
    const html = await response.text();
    return new Response(html.replace("TRANSFORM_ME", "transformed by middleware"), response);
  }
  // Rewrapped without a content-type: still the page, with its CSS.
  if (path.startsWith("/rewrapped")) {
    const response = await next();
    return new Response((await response.text()).replace("REWRAP_ME", "rewrapped by middleware"));
  }
  if (path.startsWith("/rewrite-empty")) return context.rewrite("/empty/");
  if (path.startsWith("/rewrite-plain")) return context.rewrite("/plain/");
  // The page set its own content-type, which the middleware sees.
  if (path.startsWith("/typed")) {
    const response = await next();
    return new Response((await response.text()).replace("MEDIA", response.headers.get("content-type")));
  }
  if (path.startsWith("/request-rewrite")) {
    return next(new Request(new URL("/item/42/", context.url), { headers: { "x-from": "middleware" } }));
  }
  if (path.startsWith("/loop")) return context.rewrite("/loop/");
  // Served by dev with the header and the cookie's last value; a build writes the page.
  if (path.startsWith("/headers")) {
    context.cookies.set("middleware", "early");
    const response = await next();
    response.headers.set("x-middleware", "set");
    context.cookies.set("middleware", "set");
    return response;
  }
  // The page rendered, but the middleware answers with its own text: written as it is.
  if (path.startsWith("/custom-text")) {
    await next();
    return new Response("CUSTOM TEXT");
  }
  if (path.startsWith("/next-redirect")) return next("/redir/");
  // A loop through next() and the target's Astro.rewrite.
  if (path.startsWith("/next-loop")) return next("/self-rewrite/");
  if (path.startsWith("/post-rewrite")) return context.rewrite("/echo/");
  // Comments stripped, the page marker with them: still the page.
  if (path.startsWith("/comment-stripped")) {
    const response = await next();
    return new Response((await response.text()).replace(/<!--[\s\S]*?-->/g, ""), response);
  }
  if (path.startsWith("/uppercased")) {
    const response = await next();
    return new Response((await response.text()).toUpperCase(), response);
  }
  return next();
});

// After a rewrite in an earlier step, a later one sees the rewritten route's params.
const params = defineMiddleware((context, next) => {
  context.locals.id = context.params.id ?? "none";
  return next();
});

export const onRequest = sequence(answers, params);
