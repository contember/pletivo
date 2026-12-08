import { describe, test, expect, beforeEach } from "bun:test";
import { resolveI18nConfig } from "@pletivo/core/i18n/config";
import {
  setI18nRuntimeState,
  __resetI18nRuntimeState,
  getPathByLocale,
  getLocaleByPath,
  getRelativeLocaleUrl,
  getAbsoluteLocaleUrl,
  getRelativeLocaleUrlList,
  getAbsoluteLocaleUrlList,
  middleware,
  redirectToDefaultLocale,
  redirectToFallback,
  notFound,
  normalizeTheLocale,
  pathHasLocale,
  requestHasLocale,
  toCodes,
  toPaths,
} from "@pletivo/core/i18n/virtual-module";
import { createMiddlewareContext } from "@pletivo/runtime/middleware";
import { ROUTE_TYPE_HEADER } from "@pletivo/runtime/route-headers";

describe("astro:i18n virtual module", () => {
  beforeEach(() => {
    __resetI18nRuntimeState();
  });

  test("throws before setI18nRuntimeState is called", () => {
    expect(() => getPathByLocale("en")).toThrow(/i18n is not configured/);
    expect(() => getLocaleByPath("en")).toThrow(/i18n is not configured/);
    expect(() => getRelativeLocaleUrl("en", "about")).toThrow(
      /i18n is not configured/,
    );
  });

  test("becomes functional after setI18nRuntimeState with config", () => {
    const cfg = resolveI18nConfig({
      defaultLocale: "en",
      locales: ["en", "pt", { path: "spanish", codes: ["es", "es-SP"] }],
    })!;
    setI18nRuntimeState(cfg, "/", undefined);

    expect(getPathByLocale("es")).toBe("spanish");
    expect(getPathByLocale("pt")).toBe("pt");
    expect(getLocaleByPath("spanish")).toBe("es");
    expect(getRelativeLocaleUrl("pt", "about")).toBe("/pt/about");
    expect(getRelativeLocaleUrl("en", "about")).toBe("/about");
    expect(getRelativeLocaleUrl("es", "about")).toBe("/spanish/about");
  });

  test("the configured URL ending applies unless a helper's options override it", () => {
    const cfg = resolveI18nConfig({ defaultLocale: "en", locales: ["en", "pt"] })!;
    setI18nRuntimeState(cfg, "/", "https://example.com", { trailingSlash: "ignore", format: "directory" });
    expect(getRelativeLocaleUrl("pt", "about")).toBe("/pt/about/");
    expect(getAbsoluteLocaleUrl("pt", "about")).toBe("https://example.com/pt/about/");
    expect(getRelativeLocaleUrlList("about")).toEqual(["/about/", "/pt/about/"]);
    expect(getRelativeLocaleUrl("pt", "about", { trailingSlash: "never" })).toBe("/pt/about");
  });

  test("absolute URLs use the configured site", () => {
    const cfg = resolveI18nConfig({
      defaultLocale: "en",
      locales: ["en", "pt"],
    })!;
    setI18nRuntimeState(cfg, "/", "https://example.com");
    expect(getAbsoluteLocaleUrl("pt", "about")).toBe(
      "https://example.com/pt/about",
    );
  });

  test("base path is honored in relative URLs", () => {
    const cfg = resolveI18nConfig({
      defaultLocale: "en",
      locales: ["en", "pt"],
    })!;
    setI18nRuntimeState(cfg, "/new-site", undefined);
    expect(getRelativeLocaleUrl("pt", "about")).toBe("/new-site/pt/about");
  });

  test("list helpers enumerate every configured locale", () => {
    const cfg = resolveI18nConfig({
      defaultLocale: "en",
      locales: ["en", "pt", "it"],
    })!;
    setI18nRuntimeState(cfg, "/", "https://example.com");
    expect(getRelativeLocaleUrlList("about")).toEqual([
      "/about",
      "/pt/about",
      "/it/about",
    ]);
    expect(getAbsoluteLocaleUrlList("about")).toEqual([
      "https://example.com/about",
      "https://example.com/pt/about",
      "https://example.com/it/about",
    ]);
  });

  test("setI18nRuntimeState(null, ...) disables helpers again", () => {
    const cfg = resolveI18nConfig({
      defaultLocale: "en",
      locales: ["en", "pt"],
    })!;
    setI18nRuntimeState(cfg, "/", undefined);
    expect(getPathByLocale("pt")).toBe("pt");
    setI18nRuntimeState(null, "/", undefined);
    expect(() => getPathByLocale("pt")).toThrow();
  });

  test("manual-routing helpers throw under any other strategy, with Astro's message", () => {
    setI18nRuntimeState(resolveI18nConfig({ defaultLocale: "en", locales: ["en"] })!, "/", undefined);
    const context = middlewareContext("/en/");
    expect(() => requestHasLocale(context)).toThrow(
      'The function `requestHasLocale` can only be used when the `i18n.routing.strategy` is set to `"manual"`.',
    );
    expect(() => redirectToDefaultLocale(context)).toThrow(/`redirectToDefaultLocale` can only be used/);
    expect(() => notFound(context)).toThrow(/`notFound` can only be used/);
    expect(() => redirectToFallback(context, new Response(null))).toThrow(/`useFallback` can only be used/);
    expect(() => middleware({})).toThrow(/`middleware` can only be used/);
  });

  describe("manual routing", () => {
    const manual = {
      defaultLocale: "en",
      locales: ["en", "pt_BR", { path: "spanish", codes: ["es", "es-ar"] }],
      routing: "manual",
      fallback: { pt_BR: "en" },
    };

    test("pathHasLocale matches a string locale normalized and an object one by its path", () => {
      setI18nRuntimeState(resolveI18nConfig(manual)!, "/", undefined);
      expect(pathHasLocale("/pt-br/start")).toBe(true);
      expect(pathHasLocale("/spanish.html")).toBe(true);
      expect(pathHasLocale("/es/start")).toBe(false);
      expect(requestHasLocale(middlewareContext("/help"))).toBe(false);
      expect(toCodes(manual.locales as never)).toEqual(["en", "pt_BR", "es"]);
      expect(toPaths(manual.locales as never)).toEqual(["en", "pt_BR", "spanish"]);
      expect(normalizeTheLocale("pt_BR")).toBe("pt-br");
    });

    test("redirectToDefaultLocale follows the base and trailingSlash", () => {
      setI18nRuntimeState(resolveI18nConfig(manual)!, "/docs", undefined, { trailingSlash: "never", format: "directory" });
      const response = redirectToDefaultLocale(middlewareContext("/docs"), 301);
      expect({ status: response.status, location: response.headers.get("location") }).toEqual({ status: 301, location: "/docs/en" });
    });

    test("notFound answers 404 outside the root and the locales, keeping the response's headers", () => {
      setI18nRuntimeState(resolveI18nConfig(manual)!, "/", undefined);
      expect(notFound(middlewareContext("/"))).toBeUndefined();
      expect(notFound(middlewareContext("/spanish/"))).toBeUndefined();
      const response = notFound(middlewareContext("/help"), new Response("body", { headers: { "x-page": "1" } }))!;
      expect({ status: response.status, page: response.headers.get("x-page") }).toEqual({ status: 404, page: "1" });
    });

    test("redirectToFallback rewrites a failed localized request to its fallback locale, as manual routing does", async () => {
      setI18nRuntimeState(resolveI18nConfig(manual)!, "/", undefined);
      const context = middlewareContext("/pt_BR/start?x=1");
      expect((await redirectToFallback(context, new Response(null, { status: 200 }))).status).toBe(200);
      const response = await redirectToFallback(context, new Response(null, { status: 404 }));
      expect(await response.text()).toBe("rewritten to /en/start?x=1");
    });

    test("middleware() with fallbackType redirect redirects to the unprefixed default locale", async () => {
      setI18nRuntimeState(resolveI18nConfig(manual)!, "/", undefined);
      const handler = middleware({ fallbackType: "redirect" });
      const missing = () => Promise.resolve(new Response(null, { status: 404, headers: { [ROUTE_TYPE_HEADER]: "page" } }));
      const response = await handler(middlewareContext("/pt_BR/start"), missing);
      expect(response?.headers.get("location")).toBe("/start");
      // Astro built the exported helper before middleware() ran: it still rewrites, as manual routing does.
      const exported = await redirectToFallback(middlewareContext("/pt_BR/start"), new Response(null, { status: 404 }));
      expect(await exported.text()).toBe("rewritten to /en/start");
    });

    test("middleware() routes by its options and sets the strategy the URL helpers follow", async () => {
      setI18nRuntimeState(resolveI18nConfig(manual)!, "/", undefined);
      expect(getRelativeLocaleUrl("en", "start")).toBe("/start");
      const handler = middleware({ prefixDefaultLocale: true, redirectToDefaultLocale: true });
      expect(getRelativeLocaleUrl("en", "start")).toBe("/en/start");
      const page = () => Promise.resolve(new Response("page", { headers: { [ROUTE_TYPE_HEADER]: "page" } }));
      const root = await handler(middlewareContext("/"), page);
      expect(root?.headers.get("location")).toBe("/en/");
      const unlocalized = await handler(middlewareContext("/about"), page);
      expect(unlocalized?.status).toBe(404);
      const localized = await handler(middlewareContext("/en/start"), page);
      expect(localized?.status).toBe(200);
      // Not a page: left alone.
      const endpoint = await handler(middlewareContext("/about"), () => Promise.resolve(new Response("data")));
      expect(endpoint?.status).toBe(200);
    });
  });
});

function middlewareContext(pathname: string) {
  const url = new URL(pathname, "http://localhost:4321");
  const rewrite = (target: string) => Promise.resolve(new Response(`rewritten to ${target}`));
  return createMiddlewareContext({ url, rewrite }, {}, pathname, () => null);
}
