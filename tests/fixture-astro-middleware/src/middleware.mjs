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
  return next();
});

// After a rewrite in an earlier step, a later one sees the rewritten route's params.
const params = defineMiddleware((context, next) => {
  context.locals.id = context.params.id ?? "none";
  return next();
});

export const onRequest = sequence(answers, params);
