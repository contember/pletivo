/**
 * Astro compiler runtime shim for pletivo.
 *
 * Implements the exports that `@astrojs/compiler`'s generated code imports
 * from its `internalURL`. We set `internalURL` to this module when calling
 * `transform()` so that compiled `.astro` modules route their runtime calls
 * here instead of into `astro/runtime/server`.
 *
 * The shim maps Astro's tagged-template rendering model onto pletivo's
 * `HtmlString` convention (raw-HTML marker). Strings are HTML-escaped
 * by default; interpolations that return `HtmlString` (components, slots,
 * attributes, `unescapeHTML`) are inserted raw.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { HtmlString, createHtml, isHtmlString, type RawHtml } from "./html-string";
import { withBase } from "./base";
import { resolveScriptUrl } from "./script-registry";
import type { SvgComponentProps, SvgImageMetadata } from "./svg-component";
import { assertElementName, assertNotForeignElement, unrenderableComponent } from "./framework-components";
import { bindPageResult, bindRenderValue, renderFrameworkComponent } from "./astro-islands";
import { clsx, normalizeProps } from "./astro-islands/hydration";
import { isNativeComponent, markNativeComponent } from "./astro-islands/native";
import {
  getSlotArgs,
  recordRenderedModule,
  runWithSlotArgs,
} from "./render-context";
export { HtmlString };

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function escapeAttr(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
}

/**
 * Strip the outermost HTML element from a string, keeping its inner
 * content. Used to remove the slot="name" carrier element that the
 * compiler wraps around named slot content.
 *
 *   "<div>\n  <p>hi</p>\n</div>" → "\n  <p>hi</p>\n"
 */
function stripOuterElement(html: string): string {
  const trimmed = html.trim();
  const openEnd = trimmed.indexOf(">");
  if (openEnd === -1 || trimmed[0] !== "<") return html;
  const closeStart = trimmed.lastIndexOf("</");
  if (closeStart === -1) return html;
  return trimmed.slice(openEnd + 1, closeStart);
}

// ── Per-render context ──────────────────────────────────────────────

export interface AstroGlobal {
  props: Record<string, unknown>;
  slots: SlotsAccessor;
  self?: unknown;
  url?: URL;
  request?: Request;
  site?: URL;
  generator: string;
  params: Record<string, string | undefined>;
  /**
   * Canonical code of the locale that owns this page, as resolved from
   * the URL (or the default locale for non-prefixed routes). Undefined
   * when i18n is not configured or the route lives outside every
   * locale scope.
   */
  currentLocale?: string;
  /**
   * Best-matched configured locale from the request's `Accept-Language`
   * header. Always `undefined` during a static build — meaningful only
   * in dev mode where a real request is available.
   */
  preferredLocale?: string;
  /** Ordered list of every configured locale matched against Accept-Language. */
  preferredLocaleList: string[];
  /**
   * Mutable response init, shared by the page and every child component of
   * one render pass. SSR-only in Astro; here it exists so that pages doing
   * `Astro.response.headers.set(...)` render instead of crashing. In dev the
   * server merges it into the outgoing response; in a static build it is
   * collected and discarded (a file has no headers).
   */
  response: AstroResponse;
  /** Astro's deprecated `Astro.glob`; the compile step hands it `import.meta.glob(pattern)`. */
  glob: typeof astroGlob;
  /** Per-render scratch state. Always starts empty — no middleware runs. */
  locals: Record<string, unknown>;
  /**
   * Request cookies plus anything the render writes. Shared across the render
   * pass like `response`. Reads work wherever a request exists (dev); writes
   * are turned into `Set-Cookie` by the dev server and dropped by the build.
   */
  cookies: AstroCookies;
  /**
   * Returns a redirect `Response`. In dev it is served as a real redirect; in
   * a static build it becomes a meta-refresh HTML page, matching Astro's
   * static output. Must be `return`ed from the frontmatter to take effect.
   */
  redirect(path: string, status?: number): Response;
  /**
   * Renders another route's content at the current URL. Resolved by the host
   * (dev server / build), which re-runs routing for the target path. Must be
   * `return`ed from the frontmatter. Throws if the target matches no route,
   * or if the render context has no host to resolve against.
   */
  rewrite(payload: RewritePayload): Promise<Response>;
  /**
   * Requesting IP. Real in dev; reading it in a prerendered page throws, as
   * it does in Astro — a static file is served to everyone, so there is no
   * honest value to hand back.
   */
  readonly clientAddress: string;
  [key: string]: unknown;
}

export type RewritePayload = string | URL | Request;

/**
 * Resolves a rewrite target to a Response. Supplied by dev.ts / build.ts. `request` is the
 * payload when it was a `Request`, which Astro renders the target with as it is.
 */
export type RewriteHandler = (pathname: string, request?: Request) => Promise<Response | null>;

/** Hop limit before a chain of rewrites is treated as a cycle. */
export const MAX_REWRITE_DEPTH = 5;

export interface AstroResponse {
  status: number;
  statusText: string;
  headers: Headers;
}

interface SlotsAccessor {
  has(name: string): boolean;
  render(name: string, args?: unknown[]): Promise<HtmlString>;
}

/** `Astro.rewrite` (and middleware's `context.rewrite`) over the host's resolver. */
export function pageRewrite(pageContext: PageContext): (payload: RewritePayload) => Promise<Response> {
  return async (payload) => {
    const target = rewriteTarget(payload);
    if (!pageContext.rewrite) {
      throw new Error(
        `Astro.rewrite("${target}") is unavailable in this render context: ` +
          `no route resolver was provided.`,
      );
    }
    const out = await pageContext.rewrite(target, payload instanceof Request ? payload : undefined);
    if (!out) {
      throw new Error(`Astro.rewrite("${target}") matched no route.`);
    }
    return out;
  };
}

/**
 * Normalize an `Astro.rewrite` payload to a path. Astro accepts a string, a
 * URL, or a Request; only the path (plus query) is meaningful to routing.
 */
export function rewriteTarget(payload: RewritePayload): string {
  if (typeof payload === "string") return payload;
  const url = payload instanceof URL ? payload : new URL(payload.url);
  return url.pathname + url.search;
}

// ── Cookies ─────────────────────────────────────────────────────────

export interface AstroCookieSetOptions {
  domain?: string;
  expires?: Date;
  httpOnly?: boolean;
  maxAge?: number;
  path?: string;
  sameSite?: boolean | "lax" | "none" | "strict";
  secure?: boolean;
  encode?: (value: string) => string;
}

export interface AstroCookieGetOptions {
  decode?: (value: string) => string;
}

/** A single cookie value with Astro's coercion helpers. */
export class AstroCookie {
  constructor(readonly value: string) {}
  json(): unknown {
    return JSON.parse(this.value);
  }
  number(): number {
    return Number(this.value);
  }
  boolean(): boolean {
    if (this.value === "false") return false;
    if (this.value === "0") return false;
    return Boolean(this.value);
  }
}

function serializeCookie(
  name: string,
  value: string,
  opts: AstroCookieSetOptions = {},
): string {
  const encode = opts.encode ?? encodeURIComponent;
  const parts = [`${name}=${encode(value)}`];
  if (opts.maxAge !== undefined) parts.push(`Max-Age=${Math.floor(opts.maxAge)}`);
  if (opts.domain) parts.push(`Domain=${opts.domain}`);
  if (opts.path) parts.push(`Path=${opts.path}`);
  if (opts.expires) parts.push(`Expires=${opts.expires.toUTCString()}`);
  if (opts.httpOnly) parts.push("HttpOnly");
  if (opts.secure) parts.push("Secure");
  if (opts.sameSite !== undefined) {
    const v = opts.sameSite === true ? "Strict" : opts.sameSite;
    if (v) parts.push(`SameSite=${v.charAt(0).toUpperCase()}${v.slice(1)}`);
  }
  return parts.join("; ");
}

function parseCookieHeader(header: string | null): Map<string, string> {
  const out = new Map<string, string>();
  if (!header) return out;
  for (const pair of header.split(";")) {
    const eq = pair.indexOf("=");
    if (eq === -1) continue;
    const name = pair.slice(0, eq).trim();
    if (!name || out.has(name)) continue;
    try {
      out.set(name, decodeURIComponent(pair.slice(eq + 1).trim()));
    } catch {
      out.set(name, pair.slice(eq + 1).trim());
    }
  }
  return out;
}

/**
 * Astro's `Astro.cookies` API. Reads are seeded from the request's `Cookie`
 * header (dev only — a static build has no request, so reads come back
 * empty). Writes accumulate here and are surfaced through `headers()`; the
 * dev server attaches them as `Set-Cookie`, the build discards them.
 */
export class AstroCookies {
  #incoming: Map<string, string>;
  /** Writes made during this render, in insertion order. null = deleted. */
  #outgoing = new Map<string, { value: string | null; serialized: string }>();

  constructor(request?: Request) {
    this.#incoming = parseCookieHeader(request?.headers.get("cookie") ?? null);
  }

  has(key: string, _options?: AstroCookieGetOptions): boolean {
    const written = this.#outgoing.get(key);
    if (written) return written.value !== null;
    return this.#incoming.has(key);
  }

  get(key: string, options?: AstroCookieGetOptions): AstroCookie | undefined {
    const written = this.#outgoing.get(key);
    if (written) {
      return written.value === null ? undefined : new AstroCookie(written.value);
    }
    const raw = this.#incoming.get(key);
    if (raw === undefined) return undefined;
    return new AstroCookie(options?.decode ? options.decode(raw) : raw);
  }

  set(
    key: string,
    value: string | number | boolean | Record<string, unknown> | unknown[],
    options?: AstroCookieSetOptions,
  ): void {
    const serializedValue =
      typeof value === "string" ? value : JSON.stringify(value);
    this.#outgoing.set(key, {
      value: serializedValue,
      serialized: serializeCookie(key, serializedValue, options),
    });
  }

  delete(key: string, options?: AstroCookieSetOptions): void {
    this.#outgoing.set(key, {
      value: null,
      serialized: serializeCookie(key, "", {
        ...options,
        expires: new Date(0),
        maxAge: 0,
      }),
    });
  }

  /** Merge another render's writes into this one (Astro 5 parity). */
  merge(other: AstroCookies): void {
    for (const [key, entry] of other.#outgoing) this.#outgoing.set(key, entry);
  }

  /** Serialized `Set-Cookie` values for every write made this render. */
  *headers(): Generator<string> {
    for (const { serialized } of this.#outgoing.values()) yield serialized;
  }
}

export interface AstroResult {
  createAstro(
    props: Record<string, unknown>,
    slots: SlotsRecord,
  ): AstroGlobal;
  /** Inherited page-level state (url, request, params) forwarded to all child components */
  pageContext: PageContext;
}

export interface PageContext {
  url?: URL;
  request?: Request;
  site?: URL;
  params?: Record<string, string | undefined>;
  /** Canonical locale code for `Astro.currentLocale`. */
  currentLocale?: string;
  /** Best Accept-Language match for `Astro.preferredLocale`. */
  preferredLocale?: string;
  /** All matched Accept-Language locales in priority order. */
  preferredLocaleList?: string[];
  /**
   * Response init backing `Astro.response`. Pass one in to observe what the
   * page wrote (dev server does this); omitted, a throwaway is created.
   */
  response?: AstroResponse;
  /** Seed for `Astro.locals`. Defaults to an empty object. */
  locals?: Record<string, unknown>;
  /**
   * Cookie jar backing `Astro.cookies`. Pass one in to read back what the
   * page wrote (dev server does this); omitted, one is built from `request`.
   */
  cookies?: AstroCookies;
  /**
   * Host resolver backing `Astro.rewrite`. Omitted (container renders, unit
   * tests), calling `Astro.rewrite` throws rather than silently no-opping.
   */
  rewrite?: RewriteHandler;
  /**
   * Seed for `Astro.clientAddress`. Dev only — a build has no request, and
   * reading it there throws instead.
   */
  clientAddress?: string;
  /** The project's `compressHTML`, for the page `Astro.redirect` turns into. Default true, as Astro's. */
  compressHTML?: boolean;
  /** `Astro.originPathname`: the path before any rewrite, without the base. Defaults to `url`'s path. */
  originPathname?: string;
}

type SlotFn = (...args: unknown[]) => unknown;
type SlotsRecord = Record<string, SlotFn>;

function makeResult(pageContext: PageContext = {}): AstroResult {
  const request =
    pageContext.request ??
    new Request(pageContext.url ?? "http://localhost/");
  const normalizedPageContext: PageContext = {
    ...pageContext,
    request,
  };

  // One response/locals pair per render pass — created here (not per
  // `createAstro` call) so a header set by a child component is visible to
  // the page and to the dev server, matching Astro's shared-response model.
  const response: AstroResponse = normalizedPageContext.response ?? {
    status: 200,
    statusText: "OK",
    headers: new Headers(),
  };
  const locals = normalizedPageContext.locals ?? {};
  // `request` is synthesized when the host didn't supply one (static build),
  // and a synthesized request carries no Cookie header — reads come back
  // empty there, which is the intent.
  const cookies = normalizedPageContext.cookies ?? new AstroCookies(request);
  // Astro copies the accumulated response headers and cookies onto the
  // redirect, so a redirect can still set a session cookie.
  const redirect = (path: string, status = 302): Response => {
    const headers = new Headers(response.headers);
    for (const cookie of cookies.headers()) headers.append("set-cookie", cookie);
    headers.set("location", path);
    return new Response(null, { status, headers });
  };
  const rewrite = pageRewrite(normalizedPageContext);
  return {
    pageContext: normalizedPageContext,
    createAstro(props, slots) {
      // Proxy so that `'slotName' in Astro.slots` works (compiled code
      // uses the `in` operator to check for filled slots).
      const slotsAccessor: SlotsAccessor = new Proxy(
        {
          has(name: string) {
            return typeof slots?.[name] === "function";
          },
          async render(name: string, args?: unknown[]) {
            const fn = slots?.[name];
            if (typeof fn !== "function") return createHtml("");
            return runWithSlotArgs(args, async () => {
              let html = await renderValue(fn());
              // For named slots with args, the compiler wraps the slot
              // content in the element that carried slot="name" (e.g.
              // <div slot="before">fn</div>). Astro strips that
              // wrapper so only the function's output remains.
              if (args && args.length > 0 && name !== "default") {
                html = stripOuterElement(html);
              }
              // Return an HtmlString so the result can be used with
              // set:html or interpolated without double-escaping.
              return createHtml(html);
            });
          },
        },
        {
          has(_target, prop) {
            if (prop === "has" || prop === "render") return true;
            return typeof prop === "string" && typeof slots?.[prop] === "function";
          },
        },
      );
      return {
        props: props || {},
        slots: slotsAccessor,
        url: normalizedPageContext.url,
        request: normalizedPageContext.request,
        site: normalizedPageContext.site,
        params: normalizedPageContext.params || {},
        generator: "pletivo",
        originPathname: normalizedPageContext.originPathname ?? new URL(request.url).pathname,
        currentLocale: normalizedPageContext.currentLocale,
        preferredLocale: normalizedPageContext.preferredLocale,
        preferredLocaleList: normalizedPageContext.preferredLocaleList ?? [],
        response,
        locals,
        cookies,
        redirect,
        rewrite,
        glob: astroGlob,
        // Astro errors when a prerendered page reads this, and pletivo
        // prerenders everything — so it only resolves in dev, where a real
        // request exists. A getter, so merely rendering a page that never
        // touches it stays fine.
        get clientAddress(): string {
          const address = normalizedPageContext.clientAddress;
          if (address === undefined) {
            throw new Error(
              "`Astro.clientAddress` is not available in a static build — " +
                "the same file is served to every visitor, so there is no " +
                "client address to report. Move this to client-side code or " +
                "an endpoint fronted by your host.",
            );
          }
          return address;
        },
      };
    },
  };
}

// ── $$render tagged template ────────────────────────────────────────

/**
 * Convert any interpolation value to a raw HTML string.
 * - HtmlString → raw
 * - Promise → awaited
 * - Array → joined
 * - a falsy value other than 0 → empty; `true` → "true", as Astro's `renderChild`
 * - number → stringified
 * - string → HTML-escaped (text content default)
 */
async function renderValue(value: unknown): Promise<string> {
  if (!value && value !== 0) return "";
  if (typeof value === "string") return escapeHtml(value);
  if (typeof value === "number" || typeof value === "bigint") return String(value);
  if (isHtmlString(value)) return value.__html;
  if (value instanceof Promise) {
    return renderValue(await value);
  }
  if (Array.isArray(value)) {
    const parts = await Promise.all(value.map(renderValue));
    return parts.join("");
  }
  // Functions (e.g. slot functions passed as values) — call and recurse
  if (typeof value === "function") {
    const slotArgs = getSlotArgs();
    return renderValue(slotArgs ? value(...slotArgs) : value());
  }
  // As Astro's `renderToString`: a component's returned Response writes nothing.
  if (value instanceof Response) return "";
  if (value instanceof Uint8Array) return new TextDecoder().decode(value);
  if (isIterable(value)) return (await Promise.all(Array.from(value, renderValue))).join("");
  if (isAsyncIterable(value)) {
    let out = "";
    for await (const chunk of value) out += await renderValue(chunk);
    return out;
  }
  assertNotForeignElement(value);
  // Fallback: stringify + escape
  return escapeHtml(String(value));
}

export function render(
  strings: TemplateStringsArray,
  ...values: unknown[]
): Promise<HtmlString> {
  return (async () => {
    let out = "";
    for (let i = 0; i < strings.length; i++) {
      out += strings[i];
      if (i < values.length) {
        out += await renderValue(values[i]);
      }
    }
    return createHtml(out);
  })();
}

// ── Component factory ───────────────────────────────────────────────

export type AstroComponentFactory = {
  (
    resultOrProps?: AstroResult | Record<string, unknown>,
    props?: Record<string, unknown>,
    slots?: SlotsRecord,
  ): Promise<HtmlString>;
  isAstroComponentFactory: true;
  moduleId: string;
};

// Render-pass tracking lives in ./render-context so the JSX runtime can
// reach it without importing this module. Re-exported for existing callers.
export { runWithRenderTracking, pushTsxStyle } from "./render-context";

/**
 * The page being rendered. A component called with props alone, from MDX content or
 * JSX, joins its result: under Astro, content renders inside the page's request.
 * Not in ./render-context, which must not depend on this module (jsx-runtime imports it).
 */
interface PageScope {
  pageContext: PageContext | undefined;
  result: AstroResult;
}
const pageScopeStorage = new AsyncLocalStorage<PageScope>();
bindPageResult(() => pageScopeStorage.getStore()?.result);
bindRenderValue((value) => renderValue(value));

/**
 * Render a page inside its request: every Astro component reached from `fn`
 * without a page context of its own, `.astro` or `.tsx` page alike, shares the
 * result for `pageContext`. Hosts call this once per page render.
 */
export function runInPage<T>(pageContext: PageContext, fn: () => T): T {
  return pageScopeStorage.run({ pageContext, result: makeResult(pageContext) }, fn);
}

/** The enclosing page's scope when `pageContext` is its own or absent, else a new one. */
function pageScopeFor(pageContext: PageContext | undefined): { scope: PageScope; opens: boolean } {
  const enclosing = pageScopeStorage.getStore();
  if (enclosing && (pageContext === undefined || pageContext === enclosing.pageContext)) {
    return { scope: enclosing, opens: false };
  }
  return { scope: { pageContext, result: makeResult(pageContext) }, opens: true };
}

function inPageScope<T>(page: { scope: PageScope; opens: boolean }, fn: () => T): T {
  return page.opens ? pageScopeStorage.run(page.scope, fn) : fn();
}

export function createComponent(
  fn: (
    result: AstroResult,
    props: Record<string, unknown>,
    slots: SlotsRecord,
    // `RawHtml`, not `HtmlString`: compiled .astro modules and hand-written
    // factories return plain `{ __html }` objects, which the shim normalizes
    // below. Requiring the class here would reject the output pletivo's own
    // astro compiler emits.
  ) => RawHtml | Promise<RawHtml>,
  moduleId: string = "",
  _propagation?: unknown,
): AstroComponentFactory {
  const wrapped = async (
    resultOrProps?: AstroResult | Record<string, unknown>,
    propsArg?: Record<string, unknown>,
    slotsArg?: SlotsRecord,
  ): Promise<HtmlString> => {
    if (moduleId) recordRenderedModule(moduleId);
    let result: AstroResult;
    let props: Record<string, unknown>;
    let slots: SlotsRecord;
    let page: { scope: PageScope; opens: boolean } | undefined;

    if (
      resultOrProps &&
      typeof (resultOrProps as AstroResult).createAstro === "function"
    ) {
      // Called as child component: (result, props, slots)
      result = resultOrProps as AstroResult;
      props = propsArg || {};
      slots = slotsArg || {};
    } else {
      // Called as top-level page or from JSX/MDX context: (props). Without a
      // page context of its own it joins the page being rendered.
      const pageContext = (resultOrProps as Record<string, unknown> | undefined)?.[
        "__pageContext"
      ] as PageContext | undefined;
      page = pageScopeFor(pageContext);
      result = page.scope.result;
      // Strip __pageContext from props
      const raw = (resultOrProps as Record<string, unknown>) || {};
      const { __pageContext, children, ...userProps } = raw;
      props = userProps;
      // Bridge JSX children to Astro's default slot so that Astro
      // components work when called from MDX or JSX contexts.
      slots = children != null ? { default: () => children } : {};
    }

    const out = page
      ? inPageScope(page, () => fn(result, props, slots))
      : fn(result, props, slots);
    const rendered = out instanceof Promise ? await out : out;
    // Normalize a plain `{ __html }` carrier into an HtmlString. Anything else
    // passes through untouched — a frontmatter `Astro.redirect()` returns a
    // Response, which callers detect further up.
    if (rendered instanceof HtmlString || !isHtmlString(rendered)) {
      return rendered as HtmlString;
    }
    return createHtml(rendered.__html);
  };
  (wrapped as AstroComponentFactory).isAstroComponentFactory = true;
  (wrapped as AstroComponentFactory).moduleId = moduleId;
  return wrapped as AstroComponentFactory;
}

// ── SVG components ──────────────────────────────────────────────────

/** Required for `image/svg+xml`, irrelevant inline in `text/html`; Astro drops them. */
const SVG_ATTRIBUTES_TO_DROP = ["xmlns", "xmlns:xlink", "version"];

/**
 * An imported SVG: a component rendering the file inline, its attributes overridden
 * by the props it is given, that also carries the image metadata (`.src`, `.width`, …).
 * `fsPath` stays non-enumerable, as on any image import, for `getImage()`.
 */
export function createSvgComponent(
  { meta, attributes, children }: SvgComponentProps,
  fsPath: string,
): AstroComponentFactory & SvgImageMetadata {
  const Component = createComponent((_result, props) => {
    const merged: Record<string, unknown> = { ...attributes, ...props };
    for (const name of SVG_ATTRIBUTES_TO_DROP) delete merged[name];
    return createHtml(`<svg${spreadAttributes(merged).__html}>${children}</svg>`);
  });
  Object.defineProperty(Component, "toJSON", { value: () => meta, enumerable: false });
  Object.defineProperty(Component, "fsPath", { value: fsPath, enumerable: false });
  return Object.assign(Component, meta);
}

/** The module-level `$$Astro`, which `getStaticPaths` sees as `Astro`: only `Astro.glob` is on it. */
export function createAstro(_site?: string): { glob: typeof astroGlob } {
  return { glob: astroGlob };
}

/**
 * Astro's `Astro.glob`: the compile step rewrote `Astro.glob(pattern)` to
 * `Astro.glob(import.meta.glob(pattern), () => pattern)`, so every match loads here.
 * A string means the rewrite did not run: the call is outside an `.astro` file.
 */
export function astroGlob(matches: unknown, pattern?: () => string): Promise<unknown[]> {
  console.warn(
    "Astro.glob is deprecated and will be removed in a future major version of Astro.\n" +
      "Use import.meta.glob instead: https://vitejs.dev/guide/features.html#glob-import",
  );
  if (typeof matches === "string") {
    const written = JSON.stringify(matches);
    throw new Error(
      `\`Astro.glob(${written})\` can only be used in \`.astro\` files. ` +
        `\`import.meta.glob(${written})\` can be used instead to achieve a similar result.`,
    );
  }
  const loaders = typeof matches === "object" && matches !== null ? Object.values(matches) : [];
  if (loaders.length === 0) {
    const written = pattern === undefined ? JSON.stringify(matches) : JSON.stringify(pattern());
    throw new Error(`\`Astro.glob(${written})\` did not return any matching files.`);
  }
  return Promise.all(loaders.map((load) => (typeof load === "function" ? load() : load)));
}

// ── renderComponent ─────────────────────────────────────────────────

const voidElements = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input",
  "link", "meta", "param", "source", "track", "wbr",
]);

export async function renderComponent(
  result: AstroResult,
  displayName: string,
  Component: unknown,
  props: Record<string, unknown> = {},
  slots: SlotsRecord = {},
): Promise<HtmlString> {
  // Astro awaits a component given as a promise, e.g. `import("./G.astro").then((m) => m.default)`.
  if (Component instanceof Promise) Component = await Component;

  // As Astro: `class:list` merges into `class`, which moves to the end unless `class` was passed.
  const cleanProps = normalizeProps(props || {});

  // Astro component (wrapped with createComponent)
  if (
    typeof Component === "function" &&
    (Component as AstroComponentFactory).isAstroComponentFactory
  ) {
    const rendered = await (Component as AstroComponentFactory)(
      result,
      cleanProps,
      slots,
    );
    return rendered;
  }

  // A framework component, or `client:only` (a null component), once the host registered renderers.
  const framework = isNativeComponent(Component)
    ? null
    : renderFrameworkComponent({ source: "astro", result, displayName, Component, props, slots });
  if (framework) {
    const rendered = await framework;
    if (rendered) return rendered;
  }

  if (Component == null) {
    return createHtml("");
  }

  // Plain function component (pletivo JSX, or shim Fragment)
  if (typeof Component === "function") {
    // Bridge Astro slots to pletivo's `children` convention
    const childrenHtml = slots.default
      ? createHtml(await renderValue(slots.default()))
      : undefined;
    const propsWithChildren: Record<string, unknown> = { ...cleanProps };
    if (childrenHtml) propsWithChildren.children = childrenHtml;
    const out = (Component as (p: Record<string, unknown>) => unknown)(
      propsWithChildren,
    );
    const awaited = out instanceof Promise ? await out : out;
    if (isHtmlString(awaited)) return awaited;
    if (typeof awaited === "string") return createHtml(escapeHtml(awaited));
    assertNotForeignElement(awaited, displayName);
    return createHtml(await renderValue(awaited));
  }

  // String tag — dynamic HTML element (e.g. Control = 'input')
  if (typeof Component === "string") {
    const tag = Component;
    assertElementName(tag);
    let attrs = "";
    for (const [k, v] of Object.entries(cleanProps)) {
      attrs += addAttribute(v, k, true, tag).__html;
    }
    const childHtml = slots.default
      ? await renderValue(slots.default())
      : "";
    if (voidElements.has(tag) && !childHtml) {
      return createHtml(`<${tag}${attrs}>`);
    }
    return createHtml(`<${tag}${attrs}>${childHtml}</${tag}>`);
  }

  throw unrenderableComponent(displayName, Component);
}

// ── Slot rendering ──────────────────────────────────────────────────

export async function renderSlot(
  _result: AstroResult,
  slot: SlotFn | undefined,
  fallback?: unknown,
): Promise<HtmlString> {
  if (typeof slot === "function") {
    const value = slot();
    return createHtml(await renderValue(value));
  }
  if (fallback !== undefined) {
    return createHtml(await renderValue(fallback));
  }
  return createHtml("");
}

/** A piece of an `.html` component: its text verbatim, or a `<slot>` with the trimmed text it falls back to. */
export type HtmlComponentPart = string | { slot: string; fallback: string };

/**
 * Astro's `.html` component (`vite-plugin-html`): the file's text, each slot the content
 * passed for it or the fallback. Props are ignored, as in Astro.
 */
export function htmlComponent(parts: HtmlComponentPart[]): AstroComponentFactory {
  return createComponent(async (result, _props, slots) => {
    let html = "";
    for (const part of parts) {
      if (typeof part === "string") html += part;
      else html += slots[part.slot] ? (await renderSlot(result, slots[part.slot])).__html : part.fallback;
    }
    return createHtml(html);
  });
}

export function mergeSlots(...args: SlotsRecord[]): SlotsRecord {
  return Object.assign({}, ...args);
}

// ── Attributes ──────────────────────────────────────────────────────

/** HTML attributes whose presence is the value; Astro's list. */
const HTML_BOOLEAN_ATTRIBUTES =
  /^(?:allowfullscreen|async|autofocus|autoplay|checked|controls|default|defer|disabled|disablepictureinpicture|disableremoteplayback|formnovalidate|hidden|inert|loop|muted|nomodule|novalidate|open|playsinline|readonly|required|reversed|scoped|seamless|selected|itemscope)$/i;

/** Astro's attribute escape: `&` and `"` as numeric references. */
function toAttributeString(value: unknown, escape = true): string {
  const text = String(value);
  return escape ? text.replace(/&/g, "&#38;").replace(/"/g, "&#34;") : text;
}

function kebab(key: string): string {
  return key.toLowerCase() === key ? key : key.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);
}

/** A style object as CSS text: non-empty strings and numbers, camelCase keys in kebab-case. */
function toStyleString(style: object): string {
  return Object.entries(style)
    .filter(([, v]) => (typeof v === "string" && v.trim()) || typeof v === "number")
    .map(([k, v]) => (k[0] !== "-" && k[1] !== "-" ? `${kebab(k)}:${v}` : `${k}:${v}`))
    .join(";");
}

function isHttpUrl(value: string): boolean {
  try {
    const { protocol } = new URL(value);
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}

function booleanAttribute(key: string, value: unknown, tagName: string): HtmlString {
  // A custom element gets the value as a string: its own code decides what it means.
  if (tagName.includes("-")) return createHtml(` ${key}="${toAttributeString(value)}"`);
  return createHtml(value ? ` ${key}` : "");
}

/**
 * Render a single attribute as an HTML fragment, for interpolation inside
 * a tag: `<meta${$$addAttribute(value, "content")}>`. Astro's rules: `false`
 * and `true` are written as strings except on boolean attributes, a style
 * object becomes CSS text, an empty string a bare attribute.
 */
export function addAttribute(value: unknown, key: string, shouldEscape = true, tagName = ""): HtmlString {
  if (value == null) return createHtml("");
  if (key === "set:html" || key === "set:text") {
    console.warn(`[pletivo] The "${key}" directive cannot be applied dynamically at runtime; it is not rendered as an attribute.`);
    return createHtml("");
  }
  if (key === "class:list") {
    const cls = toAttributeString(clsx(value), shouldEscape);
    if (!cls) return createHtml("");
    return createHtml(` class="${cls}"`);
  }
  // An HtmlString (e.g. from defineStyleVars) is written as its text, like any other value.
  if (key === "style" && !isHtmlString(value)) {
    if (Array.isArray(value) && value.length === 2) {
      return createHtml(` ${key}="${toAttributeString(`${toStyleString(value[0])};${value[1]}`, shouldEscape)}"`);
    }
    if (typeof value === "object") return createHtml(` ${key}="${toAttributeString(toStyleString(value), shouldEscape)}"`);
  }
  if (key === "className") return createHtml(` class="${toAttributeString(value, shouldEscape)}"`);
  // An http(s) URL with a query keeps its `&`, as Astro writes it.
  if (typeof value === "string" && value.includes("&") && isHttpUrl(value)) return createHtml(` ${key}="${value}"`);
  if (HTML_BOOLEAN_ATTRIBUTES.test(key)) return booleanAttribute(key, value, tagName);
  if (value === "") return createHtml(` ${key}`);
  if ((key === "popover" || key === "download") && typeof value === "boolean") return booleanAttribute(key, value, tagName);
  return createHtml(` ${key}="${toAttributeString(value, shouldEscape)}"`);
}

/** Render an object of attributes. */
export function spreadAttributes(
  values: Record<string, unknown> | null | undefined,
  _name?: string,
  { class: scopedClassName }: { class?: string } = {},
): HtmlString {
  if (!values) return createHtml("");
  // Merge the compiler-provided scope class into a copy: Astro writes it into the
  // caller's object, which leaks the class into every later spread of it.
  if (scopedClassName) {
    if (typeof values.class !== "undefined") {
      values = { ...values, class: `${values.class} ${scopedClassName}` };
    } else if (typeof values["class:list"] !== "undefined") {
      values = { ...values, "class:list": [values["class:list"], scopedClassName] };
    } else {
      values = { ...values, class: scopedClassName };
    }
  }
  let out = "";
  for (const [k, v] of Object.entries(values)) {
    out += addAttribute(v, k, true, _name ?? "").__html;
  }
  return createHtml(out);
}

// ── Head / scripts / transitions ────────────────────────────────────

/**
 * Intentional no-op. Scoped CSS is injected post-render by build.ts
 * and dev.ts via `getAstroCssForPage()`, which matches scope ids
 * in the rendered HTML to include only relevant entries (per-page CSS
 * tree-shaking). This can't be done inline during render because the
 * full set of rendered components isn't known until the template
 * finishes evaluating.
 */
export function renderHead(_result: AstroResult): HtmlString {
  return createHtml("");
}

export function maybeRenderHead(_result: AstroResult): HtmlString {
  return createHtml("");
}

export function renderScript(_result: AstroResult, id: string): HtmlString {
  const src = resolveScriptUrl(id);
  if (!src) return createHtml("");
  return createHtml(
    `<script type="module" src="${withBase(src)}"></script>`,
  );
}

/**
 * Compile `define:vars={{ color, size }}` on `<style>` into inline CSS
 * custom properties. The Astro compiler generates:
 *   `$$addAttribute($$defineStyleVars([{ color, size }]), "style")`
 * so the output becomes the value of a `style` attribute.
 */
export function defineStyleVars(defs: Record<string, unknown> | Record<string, unknown>[]): HtmlString {
  let output = "";
  const arr = Array.isArray(defs) ? defs : [defs];
  for (const vars of arr) {
    for (const [key, value] of Object.entries(vars)) {
      if (value || value === 0) {
        output += `--${key}: ${value};`;
      }
    }
  }
  return createHtml(output);
}

/**
 * Compile `define:vars={{ foo }}` on inline `<script>` into const
 * declarations injected at the top of the script body.
 */
export function defineScriptVars(vars: Record<string, unknown>): HtmlString {
  let output = "";
  for (const [key, value] of Object.entries(vars)) {
    output += `const ${toIdent(key)} = ${JSON.stringify(value)?.replace(/<\/script>/g, "\\x3C/script>")};\n`;
  }
  return createHtml(output);
}

/** A `define:vars` key as a JavaScript identifier, as Astro makes it: `dash-case` → `dashCase`. */
function toIdent(key: string): string {
  return key.trim().replace(/(?!^)\b\w|\s+|\W+/g, (match: string, index: number) => {
    if (/\W/.test(match)) return "";
    return index === 0 ? match : match.toUpperCase();
  });
}

export function renderTransition(
  _result: AstroResult,
  _hash: string,
  _animationName?: string,
  _transitionName?: string,
): HtmlString {
  return createHtml("");
}

export function createTransitionScope(
  _result: AstroResult,
  _hash: string,
): string {
  return "";
}

// ── unescapeHTML ────────────────────────────────────────────────────

/** Marker that tells `$$render` not to escape the value. */
export function unescapeHTML(value: unknown): HtmlString | Promise<HtmlString> {
  if (isHtmlString(value)) return value;
  if (value instanceof Promise) {
    return value.then((v) => unescapeHTML(v));
  }
  // As Astro: bytes, a Response's body, and each chunk of an iterable or a stream are HTML.
  if (value instanceof Uint8Array) return createHtml(new TextDecoder().decode(value));
  if (value instanceof Response && value.body) return value.text().then(createHtml);
  if (isIterable(value)) {
    return Promise.all(Array.from(value, unescapeHTML)).then((chunks) => createHtml(chunks.map((chunk) => chunk.__html).join("")));
  }
  if (isAsyncIterable(value)) return unescapeChunks(value);
  // As Astro, which leaves a non-string primitive as is: `false` renders nothing, `true` its text.
  return createHtml(value == null || value === false ? "" : String(value));
}

async function unescapeChunks(chunks: AsyncIterable<unknown>): Promise<HtmlString> {
  let html = "";
  for await (const chunk of chunks) html += (await unescapeHTML(chunk)).__html;
  return createHtml(html);
}

/** An iterable object other than a string, an array, or an `HtmlString` (callers check those first). */
function isIterable(value: unknown): value is Iterable<unknown> {
  return typeof value === "object" && value !== null && Symbol.iterator in value;
}

/** An async iterable, a `ReadableStream` among them. */
function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return typeof value === "object" && value !== null && Symbol.asyncIterator in value;
}

// ── Fragment ────────────────────────────────────────────────────────

/**
 * `<Fragment>` component. Used by Astro compiler for both explicit
 * `<Fragment>` usage and `<Fragment set:html>` patterns.
 *
 * Treated as a regular function component by `renderComponent`: it receives
 * `children` (bridged from slots.default) and returns them raw.
 */
export const Fragment = markNativeComponent(async function Fragment(
  props: { children?: unknown; "set:html"?: unknown },
): Promise<HtmlString> {
  if (props["set:html"] !== undefined) {
    return createHtml(String(props["set:html"]));
  }
  if (isHtmlString(props.children)) return props.children;
  return createHtml(await renderValue(props.children));
});

// ── Page entrypoint helper ──────────────────────────────────────────

/**
 * Render a top-level Astro page component to a raw HTML string. Used by
 * pletivo's `dev.ts` and `build.ts` when the page module is a `.astro` file.
 */
export async function renderAstroPage(
  Component: AstroComponentFactory,
  props: Record<string, unknown>,
  pageContext: PageContext = {},
): Promise<string> {
  const page = pageScopeFor(pageContext);
  const out = (await inPageScope(page, () => Component(page.scope.result, props, {}))) as unknown;
  // The page returned a Response: a redirect folds into a meta-refresh page,
  // a rewrite's HTML body is the page's content (same rules as build.ts).
  if (out instanceof Response) {
    return out.headers.get("location") ? redirectPageHtml(out, pageContext) : await out.text();
  }
  return (out as HtmlString).__html;
}

export interface RedirectTemplate {
  /** The response status: a 302 waits 2 s before the refresh, so search engines read it as temporary. */
  status: number;
  /** Where to, as the page wrote it. */
  location: string;
  /** The redirecting page's path, base included. */
  from?: string;
  /** Astro's `site`: the canonical link is absolute against it. */
  site?: URL;
  /** Astro's `compressHTML`, true unless configured: the template's newlines are dropped. */
  compressHTML?: boolean;
}

/**
 * The page a static build writes for a redirect, as Astro's `redirectTemplate`
 * writes it. The location is escaped, which Astro does not do.
 */
export function redirectTemplate({ status, location, from, site, compressHTML = true }: RedirectTemplate): string {
  const delay = status === 302 ? 2 : 0;
  const relative = escapeAttr(location);
  const absolute = escapeAttr(site ? new URL(location, site).href : location);
  const html = `<!doctype html>
<title>Redirecting to: ${relative}</title>
<meta http-equiv="refresh" content="${delay};url=${relative}">
<meta name="robots" content="noindex">
<link rel="canonical" href="${absolute}">
<body>
	<a href="${relative}">Redirecting ${from ? `from <code>${escapeHtml(from)}</code> ` : ""}to <code>${relative}</code></a>
</body>`;
  return compressHTML ? html.replaceAll("\n", "") : html;
}

/**
 * Astro's static-output rendering of `return Astro.redirect(...)`: a
 * prerendered page can't send a 3xx, so it emits a meta-refresh document.
 * Returns "" for a Response that isn't a redirect — the caller decides what
 * to do with it.
 */
export function redirectPageHtml(response: Response, page: Pick<PageContext, "url" | "site" | "compressHTML"> = {}): string {
  const location = response.headers.get("location");
  if (!location) return "";
  return redirectTemplate({ status: response.status, location, from: page.url?.pathname, site: page.site, compressHTML: page.compressHTML });
}

// ── Markdown modules ────────────────────────────────────────────────

/** What a compiled `.md` module exports about itself; see `@pletivo/core/content/markdown-module`. */
export interface MarkdownPage {
  frontmatter: Record<string, unknown>;
  file: string;
  url: string | undefined;
  rawContent(): string;
  compiledContent(): Promise<string>;
  getHeadings(): unknown[];
}

/**
 * A `.md` module's `Content`: its HTML, inside `Layout` when the frontmatter names one,
 * with the props Astro gives a Markdown layout. `charset` starts it with
 * `<meta charset="utf-8">`, as Astro does for a page without a layout.
 */
export function markdownContent(page: MarkdownPage, Layout: unknown, charset = false): AstroComponentFactory {
  return createComponent(async (result) => {
    const compiled = await page.compiledContent();
    const html = createHtml(charset ? `<meta charset="utf-8">${compiled}` : compiled);
    if (Layout === null) return html;
    const { layout: _layout, ...content } = page.frontmatter;
    content.file = page.file;
    content.url = page.url;
    const props = {
      file: page.file,
      url: page.url,
      content,
      frontmatter: content,
      headings: page.getHeadings(),
      rawContent: page.rawContent,
      compiledContent: page.compiledContent,
    };
    return renderComponent(result, "Layout", Layout, props, { default: () => html });
  });
}

/** A `.md` page without a layout: its HTML in a minimal document titled by `frontmatter.title`. */
export function markdownDocument(page: MarkdownPage): AstroComponentFactory {
  return createComponent(async () => {
    const html = await page.compiledContent();
    const title = page.frontmatter.title ? String(page.frontmatter.title) : "";
    return createHtml(
      `<!DOCTYPE html><html><head><meta charset="utf-8">${title ? `<title>${title}</title>` : ""}</head>` +
        `<body>${html}</body></html>`,
    );
  });
}

export function isAstroComponent(x: unknown): x is AstroComponentFactory {
  return (
    typeof x === "function" &&
    (x as AstroComponentFactory).isAstroComponentFactory === true
  );
}
