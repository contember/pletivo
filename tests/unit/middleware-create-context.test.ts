// `createContext` and `trySerializeLocals` from `astro/middleware` and `astro:middleware`,
// against Astro 5.16.11's `core/middleware/index.ts`.
import { describe, expect, test } from "bun:test";
import { createContext, trySerializeLocals } from "@pletivo/runtime/middleware";

const locales = ["en", "it", "pt-BR"];

function request(pathname: string, headers: Record<string, string> = {}): Request {
  return new Request(new URL(pathname, "https://example.com"), { headers });
}

describe("createContext", () => {
  test("builds a context for the request, with the given params and locals", async () => {
    const context = createContext({ request: request("/it/page?q=1"), params: { slug: "page" }, defaultLocale: "en", locals: { user: "a" } });
    expect({
      url: context.url.href,
      params: context.params,
      locals: context.locals,
      routePattern: context.routePattern,
      originPathname: context.originPathname,
      isPrerendered: context.isPrerendered,
    }).toEqual({
      url: "https://example.com/it/page?q=1",
      params: { slug: "page" },
      locals: { user: "a" },
      routePattern: "",
      originPathname: "/it/page",
      isPrerendered: false,
    });
    // Outside a render there is nothing to rewrite to: Astro answers an empty response.
    const rewritten = await context.rewrite("/elsewhere/");
    expect({ status: rewritten.status, body: rewritten.body }).toEqual({ status: 200, body: null });
    const redirect = context.redirect("/login/");
    expect({ status: redirect.status, location: redirect.headers.get("location") }).toEqual({ status: 302, location: "/login/" });
    expect(context.redirect("/moved/", 301).status).toBe(301);
  });

  test("takes the locals an adapter left on the request, and refuses to replace them", () => {
    const withLocals = request("/");
    Reflect.set(withLocals, Symbol.for("astro.locals"), { fromAdapter: true });
    const context = createContext({ request: withLocals, defaultLocale: "en" });
    expect(context.locals).toEqual({ fromAdapter: true });
    expect(() => {
      context.locals = {};
    }).toThrow("`locals` can not be assigned directly.");
    expect(createContext({ request: request("/"), defaultLocale: "en" }).locals).toEqual({});
    const badLocals = request("/");
    Reflect.set(badLocals, Symbol.for("astro.locals"), "not an object");
    expect(() => createContext({ request: badLocals, defaultLocale: "en" }).locals).toThrow("`locals` can only be assigned to an object");
  });

  test("computes the locales from the path and Accept-Language, as Astro does", () => {
    const context = createContext({
      request: request("/pt-BR/page", { "Accept-Language": "it;q=0.5, en;q=0.9, de" }),
      userDefinedLocales: locales,
      defaultLocale: "en",
    });
    expect([context.currentLocale, context.preferredLocale, context.preferredLocaleList]).toEqual(["pt-BR", "en", ["en", "it"]]);
    const plain = createContext({ request: request("/page", { "Accept-Language": "*" }), userDefinedLocales: locales, defaultLocale: "en" });
    expect([plain.currentLocale, plain.preferredLocale, plain.preferredLocaleList]).toEqual(["en", undefined, locales]);
  });

  test("reads the client address from X-Forwarded-For only", () => {
    const forwarded = createContext({ request: request("/", { "X-Forwarded-For": "203.0.113.7, 10.0.0.1" }), defaultLocale: "en" });
    expect(forwarded.clientAddress).toBe("203.0.113.7");
    expect(() => createContext({ request: request("/"), defaultLocale: "en" }).clientAddress).toThrow();
  });

  test("reads the origin path a rewrite left on the request", () => {
    const rewritten = request("/target/");
    Reflect.set(rewritten, Symbol.for("astro.originPathname"), encodeURIComponent("/før/"));
    expect(createContext({ request: rewritten, defaultLocale: "en" }).originPathname).toBe("/før/");
  });
});

describe("trySerializeLocals", () => {
  test("serializes plain values, nested plain objects and arrays", () => {
    const value = { name: "a", count: 1, ok: true, none: null, list: [1, "two"], nested: { deep: { x: 1 } }, bare: Object.create(null) };
    expect(trySerializeLocals(value)).toBe(JSON.stringify(value));
  });

  test("refuses functions, class instances, maps and dates, at any depth", () => {
    for (const value of [{ fn: () => 1 }, { at: new Date(0) }, { map: new Map() }, { nested: { set: new Set() } }, new (class Box {})()]) {
      expect(() => trySerializeLocals(value)).toThrow("The passed value can't be serialized.");
    }
  });
});
