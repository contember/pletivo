import { expect, test } from "bun:test";
import {
  callMiddleware,
  createMiddlewareContext,
  sequence,
  type MiddlewareHandler,
} from "@pletivo/runtime/middleware";

function context(pathname = "/", params: Record<string, string | undefined> = {}) {
  return createMiddlewareContext(
    { url: new URL(pathname, "http://localhost"), params },
    {},
    "/",
    // As the hosts: a path no route matches renders the 404 route.
    (url) => (url.pathname.startsWith("/item/") ? { params: { id: url.pathname.split("/")[2] }, routePattern: "/item/[id]" } : { params: {}, routePattern: "/404" }),
  );
}

const page = (payload?: unknown) => Promise.resolve(new Response(`page${payload === undefined ? "" : ` ${String(payload)}`}`));

test("a handler that neither returns a Response nor calls next fails with Astro's message", async () => {
  await expect(callMiddleware(() => undefined, context(), page)).rejects.toThrow("The middleware didn't return a `Response`.");
});

test("a handler returning something that is not a Response fails with Astro's message", async () => {
  // User middleware is untyped JavaScript; JSON stands in for any non-Response value.
  const value: MiddlewareHandler = () => JSON.parse('{"not":"a response"}');
  await expect(callMiddleware(value, context(), page)).rejects.toThrow(
    "The middleware returned something that is not a `Response` object.",
  );
});

test("a handler that calls next and returns nothing ends in the page, as in Astro", async () => {
  const response = await callMiddleware(async (_c, next) => void (await next()), context(), page);
  expect(await response.text()).toBe("page");
});

test("sequence runs in order, shares locals, and a step that returns nothing still ends in the page", async () => {
  const trail: string[] = [];
  const onRequest = sequence(
    (c, next) => {
      trail.push("a");
      c.locals.seen = true;
      return next();
    },
    async (c, next) => {
      trail.push(`b:${String(c.locals.seen)}`);
      await next();
    },
  );
  const response = await callMiddleware(onRequest, context(), page);
  expect(trail).toEqual(["a", "b:true"]);
  expect(await response.text()).toBe("page");
});

test("a rewrite in an earlier step moves the context and carries to the page", async () => {
  let seen = "";
  const onRequest = sequence(
    (_c, next) => next("/item/42"),
    (c, next) => {
      seen = `${c.url.pathname} ${c.params.id} ${String(c.routePattern)}`;
      return next();
    },
  );
  const response = await callMiddleware(onRequest, context(), page);
  expect(seen).toBe("/item/42 42 /item/[id]");
  expect(await response.text()).toBe("page /item/42");
});

test("the context shares request, locals and cookies with the page context", () => {
  const pageContext = { url: new URL("http://localhost/a") };
  const c = createMiddlewareContext(pageContext, {}, "/a", () => ({ params: {}, routePattern: "/404" }));
  c.locals.x = 1;
  expect(Reflect.get(pageContext, "locals")).toEqual({ x: 1 });
  expect(Reflect.get(pageContext, "request")).toBe(c.request);
  expect(c.isPrerendered).toBe(true);
  expect(() => c.clientAddress).toThrow("not available in a static build");
});

test("reassigning locals fails with Astro's message, as the page would not see the new object", () => {
  const c = context();
  expect(() => {
    c.locals = {};
  }).toThrow("`locals` can not be assigned directly.");
});
