/**
 * Render one route of a virtual project to HTML inside a Cloudflare Worker.
 * Every page (`.astro`, `.tsx`, `.md`, `.mdx`) must execute, and workerd has no `eval`,
 * so it runs in a Worker Loader isolate built from `compileProject`'s map.
 *
 * A dynamic route renders in one isolate call (import, `getStaticPaths`, match,
 * render) because its props are not serializable and cannot leave the isolate.
 * `projectPaths` returns only params, the JSON-safe half.
 */

import { recordPhase, timePhase } from "./phase-timing.ts";
import {
  compareRoutes,
  findRoute,
  isRouteFile,
  parseRoute,
  routeToOutputPath,
  type Route,
  type RouteParams,
} from "@pletivo/core/router";
import type { ResolvedI18nConfig } from "@pletivo/core/i18n/config";
import { resolveFallbackRoute } from "@pletivo/core/i18n/fallback";
import { computeCurrentLocale } from "@pletivo/core/i18n/helpers";
import { RouteRedirect } from "./routing.ts";
import { projectModuleId, type ProjectArtifact } from "./artifact.ts";
import type { ProjectFiles } from "./project-store.ts";
import type { AstroCompiler } from "./astro-compiler.ts";
import type { CompileCache } from "./compile-cache.ts";
import { compileProject, isExecutableModule, type CompiledProject } from "./compile-project.ts";
import { scriptCandidateSources } from "./browser-modules.ts";
import { islandCandidateSources, pageIslandClients } from "./island-clients.ts";
import { attributeValue, htmlTags } from "./html-tags.ts";
import { DEFAULT_ASSETS_INLINE_LIMIT } from "@pletivo/core/assets-inline";
import { buildInlinesStylesheet, finalizeHtml, pageCss } from "./page-css.ts";
import { pageStylesheet, parentDir } from "./project-css.ts";
import { projectBytes, rewriteCssAssets, type CssAssetLink, type ReadProjectBytes } from "./css-assets.ts";
import type { TailwindStylesheets } from "./tailwind.ts";
import type { TailwindIsolateHost } from "./tailwind-isolate.ts";
import { createIsolateMdxCompiler } from "./mdx-isolate.ts";
import type { MdxCompiler } from "./compile/types.ts";
import type { ProjectAssetsView } from "./asset-port.ts";
import type { ContentBinding, ContentFiles, ContentHandle } from "./content-files.ts";
import {
  assertEnvFits,
  envModules,
  envPayload,
  ENV_BINDING,
  ENV_CLIENT_MODULE_NAME,
  ENV_INSTALL,
  ENV_SERVER_MODULE_NAME,
  importMetaEnvPayload,
  IMPORT_META_ENV_BINDING,
  type ProjectEnv,
} from "./env.ts";
import {
  outboundConfig,
  outboundKind,
  type OutboundAccess,
  type OutboundBinding,
} from "./outbound.ts";
import {
  ExecutionIdentityError,
  isolateKey,
  programHash,
  type ExecutionNamespace,
} from "./execution-identity.ts";
import {
  CONTENT_BINDING,
  decodeParams,
  encodeParams,
  IsolateProtocolError,
  parseIsolateReply,
  type IsolateProgramExport,
  type IsolateLogs,
  type IsolateRequest,
  type IsolateResponse,
} from "./isolate-protocol.ts";
import {
  CONTENT_MODULE_NAME,
  GENERATED_MODULES,
  I18N_MODULE_NAME,
  IMAGE_MODULE_NAME,
  ISOLATE_ENTRY_MODULE_NAME,
  ISOLATE_ENTRY_MODULES,
  ISOLATE_PROGRAM_MODULE_NAME,
} from "./generated/runtime-modules.ts";
import type { ExecutableProgram, ProgramMarkdownPlugin } from "./compiled-program.ts";

// Declared structurally rather than imported from `@cloudflare/workers-types`, so
// the package keeps working whichever typings the host app has installed.

/** What a dynamic Worker is: modules, and which one to start at. */
/** A Loader module: JavaScript source, or a wasm module's bytes. */
export type DynamicWorkerModule = string | { wasm: ArrayBuffer };

export interface DynamicWorkerCode {
  compatibilityDate: string;
  compatibilityFlags?: string[];
  mainModule: string;
  modules: Record<string, DynamicWorkerModule>;
  /**
   * `null` cuts the isolate off from the network, a binding proxies it, and *absent*
   * inherits the host worker's own access. See `outbound.ts`.
   */
  globalOutbound?: OutboundBinding | null;
  /**
   * Bindings the isolate gets, independent of `globalOutbound`. Set once at isolate
   * creation: `get()` calls the code factory only on a cache miss, so nothing
   * per-request can ride here.
   */
  env?: Record<string, unknown>;
}

export interface DynamicWorkerStub {
  getEntrypoint(): { fetch(request: Request): Promise<Response> };
}

export interface WorkerLoaderBinding {
  get(id: string, code: () => DynamicWorkerCode | Promise<DynamicWorkerCode>): DynamicWorkerStub;
}

/**
 * How the isolate reads content files, for a project that has collections.
 * Two halves because only the app has `ctx.exports`. See `content-files.ts`.
 */
export interface ContentAccess {
  /** The loopback stub the isolate calls, e.g. `ctx.exports.PletivoContent({})`. */
  binding: ContentBinding;
  /** Where the bytes come from. A handle is opened per render and closed after it. */
  store: ContentFiles;
  /**
   * Who this render's ref belongs to, e.g. a session id. The binding's entrypoint must
   * answer through `store.forOwner(owner)`; see `ContentFiles`.
   */
  owner?: string;
}

/** What every entrypoint here needs: the project, and somewhere to run it. */
export interface ProjectOptions {
  /** The project: path (no leading slash, `/` separators) -> source text. */
  files: ProjectFiles;
  /**
   * The project's binary files (images), keyed like `files`. A render reads only
   * their metadata; the bytes never enter the isolate. See `ProjectAsset`.
   */
  assets?: ProjectAssetsView;
  /**
   * A project file's raw bytes, as `ProjectSnapshot.readBytes` reads them: the `url()`
   * targets of the CSS a page inlines. Absent, a target is read from `files` as UTF-8,
   * so a binary one is not found.
   */
  readBytes?: ReadProjectBytes;
  loader: WorkerLoaderBinding;
  executionNamespace?: ExecutionNamespace;
  /** Where pages live in `files`. */
  pagesDir?: string;
  /** Where the source tree starts in `files`. Defaults to the parent of `pagesDir`. */
  srcDir?: string;
  /** Where the project root starts in `files`. Defaults to the parent of `srcDir`. */
  rootDir?: string;
  /** `compatibility_date` for the render isolate. */
  compatibilityDate?: string;
  compatibilityFlags?: readonly string[];
  /** `bundledAstroCompiler()` in a Worker that embeds `astro.wasm`; see `astro-compiler.ts`. */
  compiler: AstroCompiler;
  /**
   * Compiled files kept between renders, keyed by path and checked by `source ===`.
   * Absent, every file the page reaches is compiled. See `compile-cache.ts`.
   */
  compileCache?: CompileCache;
  /** Tailwind's stylesheets, embedded by the host worker for CSS `@import`s. */
  tailwind?: TailwindStylesheets;
  /** Required when the project has content collections, else `ContentUnavailableError`. */
  content?: ContentAccess;
  /** What the isolate may reach over the network. Omitted, it reaches nothing. See `outbound.ts`. */
  outbound?: OutboundAccess;
  /**
   * What `astro:env/client` and `astro:env/server` export inside the isolate: the
   * host's own configuration. A missing name reads as `undefined`. Capped; see `env.ts`.
   */
  env?: ProjectEnv;
  /** What `import.meta.env` is inside the isolate. A missing name reads as `undefined`. */
  importMetaEnv?: Readonly<Record<string, string>>;
  /**
   * What `pletivo prepare` froze out of `astro:config:setup`. Its modules go into the
   * map, so they are part of the program hash. See `artifact.ts`.
   */
  artifact?: ProjectArtifact;
  /**
   * Origin of `Astro.url` and of the `astro:i18n` helpers' absolute URLs. Outranks the
   * artifact's `site`: it names the origin actually reached.
   */
  site?: string;
  /**
   * Compile `.astro` with the Astro compiler's `annotateSourceFile`, as `astro dev` does:
   * every element carries `data-astro-source-file` (the project path) and
   * `data-astro-source-loc` (`line:column`), so a visual editor can map it to source.
   */
  annotateSourceFile?: boolean;
}

export interface RenderPageOptions extends ProjectOptions {
  /** URL pathname to render, e.g. `/` or `/blog/hello`. */
  pathname: string;
  /** The request's query string, `?` included, for `Astro.url.search`. */
  search?: string;
}

/** A file the rendered HTML references, which the host has to serve for the page to work. */
export interface RenderedAsset {
  /** Root-absolute URL path, exactly as the HTML spells it. */
  path: string;
  contentType: string;
  body: string;
}

export interface RenderedPage {
  html: string;
  /** Project path of the page that produced it. */
  file: string;
  /**
   * Content address of the exact Loader program. Not a project identity: the bundle
   * holds only the requested page's import graph. See docs/todos/023 §10.
   */
  bundleId: string;
  /**
   * Generated files the HTML links to (`?url` imports), content-hashed so a host can
   * cache them forever. The page's CSS is inlined, not listed here.
   */
  assets: RenderedAsset[];
  /**
   * The files the inlined CSS links to by `url()`, by project path and md5. Not copies: a
   * host serves each from the project, while its bytes still have that md5.
   */
  cssAssets: CssAssetLink[];
  /** The processed-script URLs (`/_pletivo/script/…`) the HTML loads, in document order. */
  scriptUrls: string[];
  /**
   * Prepare inputs of a workspace artifact that changed since `pletivo prepare`, sorted.
   * Always empty from `renderPage`; `createProjectHost` fills it.
   */
  staleArtifactInputs: string[];
  /** What the page's code wrote to `console` in the isolate, bounded. */
  logs: IsolateLogs;
}

/** No route in the project matches the pathname. */
export class RouteNotFoundError extends Error {
  constructor(
    readonly pathname: string,
    message = `[pletivo-workers] no route matches ${JSON.stringify(pathname)}`,
  ) {
    super(message);
    this.name = "RouteNotFoundError";
  }
}

/** Why a dynamic route that matched the pathname still renders no page. */
export type UnresolvedReason = "no-static-path" | "not-enumerable";

const UNRESOLVED_REASONS: Readonly<Record<UnresolvedReason, string>> = {
  "no-static-path": "getStaticPaths() returned no entry for these params",
  "not-enumerable":
    "the route declares neither getStaticPaths() nor `prerender = false`, so nothing " +
    "says what its paths are",
};

/**
 * A dynamic route matched the pathname and then produced no page. A 404 like any
 * `RouteNotFoundError`; `reason` lets a preview server tell the two causes apart.
 */
export class RoutePathNotFoundError extends RouteNotFoundError {
  constructor(
    pathname: string,
    readonly file: string,
    readonly reason: UnresolvedReason,
  ) {
    super(
      pathname,
      `[pletivo-workers] ${JSON.stringify(file)} matched ${JSON.stringify(pathname)} ` +
        `but renders no page: ${UNRESOLVED_REASONS[reason]}`,
    );
    this.name = "RoutePathNotFoundError";
  }
}

/**
 * The project has content collections and nothing was given to read them with.
 * Thrown rather than rendering empty collections, which would look fine and be wrong.
 */
export class ContentUnavailableError extends Error {
  constructor() {
    super(
      "[pletivo-workers] this project imports the content API, so the render isolate " +
        "needs a binding to read content files with. Pass `content: { binding, store }` " +
        "— see ContentFiles in content-files.ts.",
    );
    this.name = "ContentUnavailableError";
  }
}

/** A content project whose `srcDir` is not inside its `rootDir`: collections could not be located. */
export class ContentLayoutError extends Error {
  constructor(readonly srcDir: string, readonly rootDir: string) {
    super(
      `[pletivo-workers] srcDir ${JSON.stringify(srcDir)} is not inside rootDir ${JSON.stringify(rootDir)}, ` +
        "so a collection's directory under srcDir has no path from the project root",
    );
    this.name = "ContentLayoutError";
  }
}

/** The route matched, but this host cannot render that kind of page. */
export class UnsupportedRouteError extends Error {
  constructor(readonly file: string, reason: string) {
    super(`[pletivo-workers] cannot render ${JSON.stringify(file)}: ${reason}`);
    this.name = "UnsupportedRouteError";
  }
}

/**
 * TypeScript-only syntax at statement level, which the Loader cannot parse.
 * Line-anchored, because these words are ordinary inside a string or a comment.
 * Catches a mis-named `.js` / `.mjs` file, which is carried into the bundle verbatim.
 */
const TYPESCRIPT_SYNTAX = [
  /^\s*(?:export\s+)?interface\s+[A-Za-z_$]/m,
  /^\s*(?:export\s+)?type\s+[A-Za-z_$][\w$]*\s*=/m,
  /^\s*(?:export\s+)?(?:declare|abstract\s+class)\b/m,
  /^\s*(?:export\s+)?(?:const\s+)?enum\s+[A-Za-z_$]/m,
];

/**
 * Modules carrying TypeScript the isolate cannot run. Pre-bundled modules are skipped:
 * they are Bun output, and vendored JavaScript can contain a line that matches anyway.
 */
export function typescriptSuspects(
  modules: Record<string, string>,
  /** Names the artifact supplied — Bun's own bundler output, for the same reason. */
  vendored: ReadonlySet<string> = new Set(),
): string[] {
  return Object.keys(modules)
    .filter((name) => !(name in GENERATED_MODULES) && !vendored.has(name))
    .filter((name) => TYPESCRIPT_SYNTAX.some((pattern) => pattern.test(modules[name] ?? "")))
    .sort();
}

/**
 * The isolate refused the module bundle before running a page. The TypeScript note
 * appears only when a module carries some, since an unresolvable specifier fails the
 * same way. A page that throws while rendering is an `IsolateExecutionError` instead.
 */
export class IsolateStartError extends Error {
  constructor(
    readonly reason: unknown,
    readonly suspects: string[] = [],
  ) {
    super(
      "[pletivo-workers] the render isolate could not run the module bundle." +
        (suspects.length
          ? " TypeScript syntax needs a transpiler inside the isolate and there is " +
            `none; it appears in ${suspects.join(", ")}.`
          : "") +
        `\n\n${reason instanceof Error ? (reason.stack ?? reason.message) : String(reason)}`,
    );
    this.name = "IsolateStartError";
  }
}

const DEFAULT_PAGES_DIR = "src/pages";
/** Recent enough for `Response.json` and the modern module registry in the isolate. */
const DEFAULT_COMPATIBILITY_DATE = "2026-01-01";
const DEFAULT_COMPATIBILITY_FLAGS = ["nodejs_compat"];
/** Bumped when the isolate protocol changes, so a stale isolate is never reused. v4: warm. v5: `partial`. */
const WORKER_HOST_ABI = "pletivo-workers-v5";
const SHARED_NAMESPACE: ExecutionNamespace = {
  tenant: "pletivo-workers-stateless",
  capabilityGeneration: "none",
};

/** Extensions `parseRoute` turns into routes. */
const PAGE_EXTENSIONS = [".astro", ".md", ".mdx", ".tsx", ".jsx", ".ts", ".js"];

/**
 * The project's routes, ordered the way `scanRoutes` orders them on the Bun host:
 * static before dynamic, then by specificity, then in Astro's order.
 */
export function projectRoutes(
  files: ProjectFiles,
  pagesDir: string = DEFAULT_PAGES_DIR,
): Route[] {
  const prefix = pagesDir.endsWith("/") ? pagesDir : `${pagesDir}/`;
  const routes: Route[] = [];
  for (const file of files.keys()) {
    if (!file.startsWith(prefix)) continue;
    if (!PAGE_EXTENSIONS.some((extension) => file.endsWith(extension))) continue;
    const page = file.slice(prefix.length);
    if (!isRouteFile(page)) continue;
    routes.push(parseRoute(page));
  }
  routes.sort((a, b) => {
    if (a.isDynamic !== b.isDynamic) return (a.isDynamic ? 1 : 0) - (b.isDynamic ? 1 : 0);
    return a.priority - b.priority || compareRoutes(a, b);
  });
  return routes;
}

/** One page the project can render, named the way `renderPage` wants to be asked. */
export interface RoutePath {
  /** Project path of the page file. */
  file: string;
  /** URL pathname — pass this straight back to `renderPage`. */
  pathname: string;
  params: RouteParams;
}

/**
 * Every page the project can enumerate: static routes, plus one entry per param set
 * each `getStaticPaths()` returns. Params only; omits `prerender = false` routes,
 * routes that declare neither, and endpoints.
 */
export async function projectPaths(options: ProjectOptions): Promise<RoutePath[]> {
  const pagesDir = options.pagesDir ?? DEFAULT_PAGES_DIR;
  const prefix = pagesDir.endsWith("/") ? pagesDir : `${pagesDir}/`;
  const routes = projectRoutes(options.files, pagesDir).filter((route) => !route.isEndpoint);
  const executable = routes.filter((route) => isExecutableModule(prefix + route.file));

  const paramSets = executable.length === 0 ? new Map<string, RouteParams[]>() :
    await isolatePaths(executable, prefix, options);

  const paths: RoutePath[] = [];
  for (const route of routes) {
    const file = prefix + route.file;
    if (!route.isDynamic) {
      paths.push({ file, pathname: routePathname(route, {}), params: {} });
      continue;
    }
    for (const params of paramSets.get(file) ?? []) {
      paths.push({ file, pathname: routePathname(route, params), params });
    }
  }
  return paths;
}

/**
 * The URL a route with these params is served at. Derived from `routeToOutputPath`,
 * as `paginate` does, so this list agrees with a page's own links.
 */
function routePathname(route: Route, params: RouteParams): string {
  const output = routeToOutputPath(route, params);
  return "/" + (output.endsWith(INDEX_HTML) ? output.slice(0, -INDEX_HTML.length) : output);
}

const INDEX_HTML = "index.html";

/** Ask the isolate for each route's param sets. One call, however many routes. */
async function isolatePaths(
  routes: Route[],
  prefix: string,
  options: ProjectOptions,
): Promise<Map<string, RouteParams[]>> {
  const project = await compileProject({
    files: options.files,
    // Static routes are included so the isolate can reject unsupported SSR exports.
    entries: routes.map((route) => prefix + route.file),
    srcDir: srcDirOf(options),
    rootDir: projectRoot(options),
    compiler: options.compiler,
    artifact: options.artifact,
    assets: options.assets,
    cache: options.compileCache,
    annotateSourceFile: options.annotateSourceFile,
    mdx: mdxCompiler(options),
    tailwind: options.tailwind,
  });
  const { payload } = await callIsolate({
    project,
    options,
    label: "resolving getStaticPaths",
    body: {
      op: "paths",
      routes: routes.map((route) => ({ file: prefix + route.file, route })),
      site: siteOf(options),
    },
  });
  if (payload.status !== "paths") {
    throw new Error("[pletivo-workers] the isolate returned an unexpected getStaticPaths payload");
  }
  return new Map(
    Object.entries(payload.paths).map(([file, sets]) => [file, sets.map(decodeParams)]),
  );
}

export async function renderPage(options: RenderPageOptions): Promise<RenderedPage> {
  const { files, pathname, pagesDir = DEFAULT_PAGES_DIR } = options;
  const prefix = pagesDir.endsWith("/") ? pagesDir : `${pagesDir}/`;
  const site = siteOf(options);
  const scripts = options.artifact?.prepared.artifact.scripts;
  const config = options.artifact?.prepared.artifact.config;
  const compressHTML = config?.compressHTML;
  const srcDir = srcDirOf(options);
  const rootDir = projectRoot(options);

  const { match, currentLocale } = matchPage(projectRoutes(files, pagesDir), pathname, options.artifact?.i18n ?? null);
  const file = prefix + match.route.file;

  if (match.route.isEndpoint) {
    throw new UnsupportedRouteError(file, "endpoint routes are not implemented");
  }

  if (files.get(file) === undefined) throw new RouteNotFoundError(pathname);

  if (!isExecutableModule(file)) {
    throw new UnsupportedRouteError(file, "only .astro, .tsx, .md and .mdx pages render here");
  }

  const project = await timePhase("compile", () => compilePage(file, options));
  const rendered = await renderModule({
    project,
    file,
    params: match.params,
    // The isolate treats a page without a route as static.
    route: match.route.isDynamic ? match.route : null,
    site,
    currentLocale,
    options,
  });
  const readBytes = projectBytes(files, options.readBytes);
  const assetsInlineLimit = config?.assetsInlineLimit ?? DEFAULT_ASSETS_INLINE_LIMIT;
  const componentCssAssets = new Map<string, CssAssetLink>();
  const css = pageCss({
    entry: projectModuleId(file),
    graph: project.styleGraph,
    html: rendered.html,
    renderedModules: new Set(rendered.renderedModules),
    // `pletivo build` rewrites a component `<style>` as unbundled source CSS: the page holds it, not a file beside the component.
    rewriteUrls: (moduleId, blockCss) =>
      moduleId.startsWith("project:")
        ? rewriteCssAssets(moduleId.slice("project:".length), blockCss, readBytes, componentCssAssets, assetsInlineLimit, "as-written")
        : blockCss,
  });
  // A `.tsx` `<style>` is page-global, so it goes after the component CSS, as on Bun.
  const styles = [css, rendered.tsxStyles.join("\n")].filter(Boolean).join("\n");
  const islands = options.artifact?.islands ?? null;
  const islandSources = islands === null ? [] : islandCandidateSources(pageIslandClients(rendered.html, islands), files, rootDir);
  // After the render: the page's HTML is Tailwind's content.
  const stylesheet = await timePhase("stylesheet", () => pageStylesheet({
    // `project.sources`: only the artifact-merged map holds `node_modules` stylesheets.
    files: project.sources,
    readBytes,
    islandStylesheets: islandStylesheetIds(options.artifact, rootDir),
    srcDir,
    rootDir,
    styleGraph: project.styleGraph,
    entry: projectModuleId(file),
    html: rendered.html,
    scripts,
    browserSources: [...scriptCandidateSources(project.scripts, files), ...islandSources],
    tailwind: options.tailwind,
    tailwindIsolate: tailwindIsolateHost(options),
    assetsInlineLimit,
  }));
  const sheet = stylesheet?.css ?? "";
  return {
    html: finalizeHtml(
      rendered.html,
      { compressHTML, partial: rendered.partial },
      { stylesheet: sheet, pageCss: styles, inlined: buildInlinesStylesheet(sheet, config) },
      scripts,
    ),
    file,
    bundleId: rendered.bundleId,
    assets: assetsOf(project.urlAssets),
    cssAssets: uniqueCssAssets([...componentCssAssets.values(), ...(stylesheet?.cssAssets ?? [])]),
    scriptUrls: loadedScriptUrls(rendered.html, project.program.scripts),
    staleArtifactInputs: [],
    logs: rendered.logs,
  };
}

/** One entry per URL and path: two paths can share a URL. */
function uniqueCssAssets(links: readonly CssAssetLink[]): CssAssetLink[] {
  const unique = new Map<string, CssAssetLink>();
  for (const link of links) unique.set(`${link.url}\n${link.path}`, link);
  return [...unique.values()];
}

/** Just this page: `getStaticPaths` is in its import graph too. See docs/todos/023 §4. */
function compilePage(file: string, options: ProjectOptions): Promise<CompiledProject> {
  return compileProject({
    files: options.files,
    entries: [file],
    srcDir: srcDirOf(options),
    rootDir: projectRoot(options),
    compiler: options.compiler,
    artifact: options.artifact,
    assets: options.assets,
    cache: options.compileCache,
    annotateSourceFile: options.annotateSourceFile,
    mdx: mdxCompiler(options),
    tailwind: options.tailwind,
  });
}

export interface WarmPageOptions extends ProjectOptions {
  /** The URL pathname whose page to warm, as `renderPage` would be asked for it. */
  pathname: string;
}

/**
 * The cold half of `renderPage`: compile the page's module graph and import the page in
 * the isolate its render will use, rendering nothing.
 * Returns the URLs of every processed script the page's program can load.
 */
export async function warmPage(options: WarmPageOptions): Promise<string[]> {
  const { files, pathname, pagesDir = DEFAULT_PAGES_DIR } = options;
  const prefix = pagesDir.endsWith("/") ? pagesDir : `${pagesDir}/`;
  const { match } = matchPage(projectRoutes(files, pagesDir), pathname, options.artifact?.i18n ?? null);
  const file = prefix + match.route.file;
  if (match.route.isEndpoint || !isExecutableModule(file)) return [];
  const project = await timePhase("compile", () => compilePage(file, options));
  const { payload } = await callIsolate({
    project,
    options,
    label: `warming ${file}`,
    body: { op: "warm", file, site: siteOf(options) },
  });
  if (payload.status !== "warmed") {
    throw new Error("[pletivo-workers] the render isolate returned an unexpected warm-up payload");
  }
  return [...new Set(Object.values(project.program.scripts))];
}

/** The program's script URLs a `<script src>` in `html` loads, in document order. */
function loadedScriptUrls(html: string, scripts: Readonly<Record<string, string>>): string[] {
  const known = new Set(Object.values(scripts));
  const loaded = new Set<string>();
  for (const tag of htmlTags(html)) {
    if (tag.name !== "script" || tag.closing) continue;
    const src = attributeValue(tag, "src");
    if (src !== null && known.has(src)) loaded.add(src);
  }
  return [...loaded];
}

/** The compiled component stylesheets the artifact places beside their components. */
function islandStylesheetIds(artifact: ProjectArtifact | undefined, rootDir: string): Set<string> {
  const ids = new Set<string>();
  for (const file of artifact?.islands?.stylesheets.keys() ?? []) {
    ids.add(projectModuleId(rootDir === "" ? file : `${rootDir}/${file}`));
  }
  return ids;
}

function assetsOf(urlAssets: ReadonlyMap<string, string>): RenderedAsset[] {
  const assets: RenderedAsset[] = [];
  for (const [path, body] of urlAssets) {
    assets.push({ path, contentType: urlAssetContentType(path), body });
  }
  return assets;
}

/**
 * What a `?url`-emitted file is served as. Unknown types are an octet stream rather
 * than a guess: a wrong `content-type` on a script silently stops it running.
 */
function urlAssetContentType(path: string): string {
  const dot = path.lastIndexOf(".");
  const extension = dot === -1 ? "" : path.slice(dot).toLowerCase();
  const known: Record<string, string> = {
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".txt": "text/plain; charset=utf-8",
    ".xml": "application/xml; charset=utf-8",
  };
  return known[extension] ?? "application/octet-stream";
}

interface IsolateRender {
  status: "rendered";
  html: string;
  renderedModules: string[];
  tsxStyles: string[];
  partial: boolean;
  bundleId: string;
  logs: IsolateLogs;
}

export class IsolateExecutionError extends Error {
  constructor(
    readonly detail: string,
    readonly isolateStack?: string,
    /** What the failed request logged before it failed. */
    readonly logs: IsolateLogs = { logs: [], droppedLogs: 0 },
  ) {
    super(`[pletivo-workers] render isolate execution failed: ${detail}`);
    this.name = "IsolateExecutionError";
  }
}

/**
 * One round trip to the render isolate. The module map stays content-addressed:
 * every per-request value rides in the request body.
 */
async function callIsolate(input: {
  project: CompiledProject;
  options: ProjectOptions;
  /** Names the operation in an error, e.g. `rendering src/pages/index.astro`. */
  label: string;
  body: IsolateRequest;
}): Promise<{ bundleId: string; payload: IsolateResponse; logs: IsolateLogs }> {
  const { project, options, label, body } = input;
  const { requirements } = project.program;
  // Only env names are in the map (ESM exports are static); values ride in bindings,
  // so rotating a secret keeps the bundle.
  const env = requirements.env === null ? null : envPayload(options.env);
  // Only for a project that reads it, so other bundles stay unchanged.
  const importMetaEnv = requirements.importMetaEnv ? importMetaEnvPayload(options.importMetaEnv) : null;
  assertEnvFits(env, importMetaEnv);
  const modules = {
    ...project.program.modules,
    ...(requirements.env === null ? {} : envModules(requirements.env, env)),
    ...ISOLATE_ENTRY_MODULES,
    [ISOLATE_PROGRAM_MODULE_NAME]: programModule(project.program),
  };
  const keyStarted = Date.now();
  const bundleId = await programHash({ mainModule: ISOLATE_ENTRY_MODULE_NAME, modules });

  const content = requirements.content === null ? null : options.content;
  if (requirements.content !== null && !content) throw new ContentUnavailableError();
  const stateful = content !== null || outboundKind(options.outbound) === "proxy";
  if (stateful && options.executionNamespace === undefined) {
    throw new ExecutionIdentityError(
      "isolate.namespace",
      "content and proxy outbound capabilities require executionNamespace",
    );
  }
  const namespace = options.executionNamespace ?? SHARED_NAMESPACE;
  const compatibilityDate = options.compatibilityDate ?? DEFAULT_COMPATIBILITY_DATE;
  const compatibilityFlags = options.compatibilityFlags ?? DEFAULT_COMPATIBILITY_FLAGS;
  const key = await isolateKey({
    programHash: bundleId,
    namespace,
    platform: { hostAbi: WORKER_HOST_ABI, compatibilityDate, compatibilityFlags },
    policy: { outbound: outboundKind(options.outbound), env, importMetaEnv },
  });
  recordPhase({ name: "isolate-key", ms: Date.now() - keyStarted, count: Object.keys(modules).length });

  const isolateEnv = {
    ...(content ? { [CONTENT_BINDING]: content.binding } : {}),
    ...(env ? { [ENV_BINDING]: env } : {}),
    ...(importMetaEnv ? { [IMPORT_META_ENV_BINDING]: importMetaEnv } : {}),
  };

  const workerCode: DynamicWorkerCode = {
    compatibilityDate,
    compatibilityFlags: [...compatibilityFlags],
    mainModule: ISOLATE_ENTRY_MODULE_NAME,
    modules,
    // Cut off unless the caller said otherwise; bindings are unaffected either way.
    ...outboundConfig(options.outbound),
    ...(Object.keys(isolateEnv).length > 0 ? { env: isolateEnv } : {}),
  };
  // Loader serializes the callback closure; only this immutable DTO may cross.
  const stub = options.loader.get(key, immutableCodeFactory(workerCode));

  // Before the handle opens: a layout it cannot read must not leave one open.
  const astroCollections = options.artifact?.prepared.artifact.config.astroCollections;
  const contentLayout = content
    ? { rootDir: projectRoot(options), srcDir: srcDirInRoot(options), ...(astroCollections ? { astroCollections } : {}) }
    : null;
  // Opened per render: the isolate outlives the request, so the ref travels with it.
  const handle = content ? content.store.open(options.files, options.assets, content.owner) : null;
  const requestBody: IsolateRequest = handle ? { ...body, contentRef: handle.ref, ...contentLayout } : body;
  const request = new Request("http://pletivo.invalid/render", {
    method: "POST",
    body: JSON.stringify(requestBody),
  });
  let response: Response | null = null;
  const fetchStarted = Date.now();
  try {
    response = await stub.getEntrypoint().fetch(request);
  } catch (error) {
    throwContentFailure(handle);
    throw new IsolateStartError(error, typescriptSuspects(modules, options.artifact?.moduleNames));
  } finally {
    handle?.close();
    // Also for an isolate that failed to start; `count` is how many requests it has served, 1 for a fresh one.
    const served = Number(response?.headers.get("x-pletivo-isolate-served"));
    recordPhase({ name: `isolate-${body.op}`, ms: Date.now() - fetchStarted, ...(Number.isFinite(served) && served > 0 ? { count: served } : {}) });
  }
  // Before the response: a failed content read is the cause of whatever the isolate says.
  throwContentFailure(handle);
  if (!response.ok) throw new IsolateExecutionError(`${label} failed: ${await response.text()}`);
  let responseValue: unknown;
  try {
    responseValue = await response.json();
  } catch (error) {
    throw new IsolateProtocolError(
      "$",
      `expected a JSON response: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const payload = parseIsolateReply(responseValue);
  const logs: IsolateLogs = { logs: payload.logs, droppedLogs: payload.droppedLogs };
  if (payload.status === "error") throw new IsolateExecutionError(payload.message, payload.stack, logs);
  return { bundleId, payload, logs };
}

/** Rethrow a content read's own error, which reaches the isolate only as a message. */
function throwContentFailure(handle: ContentHandle | null): void {
  const failure = handle?.failure();
  if (failure !== undefined) throw failure;
}

/** `.mdx` compiles in an isolate of its own, beside the project's plugins. */
function mdxCompiler(options: ProjectOptions): MdxCompiler {
  return createIsolateMdxCompiler({
    host: tailwindIsolateHost(options),
    artifact: options.artifact,
    pagesDir: options.pagesDir ?? DEFAULT_PAGES_DIR,
    compiler: options.compiler,
  });
}

/** The Tailwind and MDX isolates run where the render isolate does, cut off from the network. */
function tailwindIsolateHost(options: ProjectOptions): TailwindIsolateHost {
  return {
    loader: options.loader,
    namespace: options.executionNamespace ?? SHARED_NAMESPACE,
    compatibilityDate: options.compatibilityDate ?? DEFAULT_COMPATIBILITY_DATE,
    compatibilityFlags: options.compatibilityFlags ?? DEFAULT_COMPATIBILITY_FLAGS,
  };
}

/** Create the Loader callback outside request-owned call frames. */
function immutableCodeFactory(code: DynamicWorkerCode): () => DynamicWorkerCode {
  return () => code;
}

function siteOf(options: Pick<ProjectOptions, "site" | "artifact">): string | undefined {
  return options.site ?? options.artifact?.prepared.artifact.config.site;
}

type ProjectLayout = Pick<ProjectOptions, "pagesDir" | "srcDir" | "rootDir">;

/** Where the source tree sits in `files`. `compileProject` probes it for the content config. */
function srcDirOf(options: ProjectLayout): string {
  return options.srcDir ?? parentDir(options.pagesDir ?? DEFAULT_PAGES_DIR);
}

/**
 * Where the project root sits in `files`: what a collection base and an artifact's
 * prepare inputs resolve against.
 */
export function projectRoot(options: ProjectLayout): string {
  return options.rootDir ?? parentDir(srcDirOf(options));
}

/** `srcDir` relative to the project root. */
function srcDirInRoot(options: ProjectLayout): string {
  const root = projectRoot(options);
  const src = srcDirOf(options);
  if (root === "") return src;
  if (src === root) return ".";
  if (src.startsWith(root + "/")) return src.slice(root.length + 1);
  throw new ContentLayoutError(src, root);
}

async function renderModule(input: {
  project: CompiledProject;
  file: string;
  params: RouteParams;
  /** The matched route when it is dynamic, `null` when it is static. */
  route: Route | null;
  site: string | undefined;
  currentLocale: string | undefined;
  options: RenderPageOptions;
}): Promise<IsolateRender> {
  const { project, file, params, route, site, currentLocale, options } = input;

  // `Astro.url`'s origin: the configured site, or a localhost stand-in. The Bun build uses
  // Astro's `http://localhost:<server.port>` for an Astro project (docs/todos/016).
  const origin = site ? new URL(site).origin : "http://localhost/";
  const { bundleId, payload, logs } = await callIsolate({
    project,
    options,
    label: `rendering ${file}`,
    body: {
      op: "render",
      file,
      params: encodeParams(params),
      route,
      url: pageUrl(options.pathname, options.search ?? "", origin),
      site,
      ...(currentLocale === undefined ? {} : { currentLocale }),
    },
  });
  if (payload.status === "unresolved") {
    throw new RoutePathNotFoundError(options.pathname, file, payload.reason);
  }
  if (payload.status !== "rendered") {
    throw new Error(`[pletivo-workers] the render isolate returned an unexpected payload`);
  }
  return { ...payload, bundleId, logs };
}

function pageUrl(pathname: string, search: string, origin: string): string {
  return new URL("/" + pathname.replace(/^\//, "") + search, origin).href;
}

/**
 * The route a pathname renders, and `Astro.currentLocale` for it. Under i18n, a page a
 * locale lacks renders from its fallback locale (rewrite), or redirects to it.
 */
function matchPage(
  routes: Route[],
  pathname: string,
  i18n: ResolvedI18nConfig | null,
): { match: { route: Route; params: RouteParams }; currentLocale: string | undefined } {
  const match = findRoute(routes, pathname);
  if (match !== null) {
    return { match, currentLocale: i18n === null ? undefined : computeCurrentLocale(i18n, pathname) };
  }
  const fallback = i18n === null ? null : resolveFallbackRoute(pathname, routes, i18n, "/");
  if (fallback === null) throw new RouteNotFoundError(pathname);
  if (fallback.mode === "redirect" && fallback.redirectTo !== undefined) {
    throw new RouteRedirect(fallback.redirectTo, 302);
  }
  return { match: { route: fallback.route, params: fallback.params }, currentLocale: fallback.targetLocale };
}

/**
 * The per-program half of the isolate entry; `IsolateProgram` is its contract. Sorted,
 * because this text is in the Loader program. Optional modules are imported only when reached.
 */
function programModule(program: ExecutableProgram): string {
  const { content, markdown, env, importMetaEnv } = program.requirements;
  const imports: string[] = [];
  const pages = [...program.entries]
    .sort((left, right) => left.moduleId < right.moduleId ? -1 : left.moduleId > right.moduleId ? 1 : 0)
    .map(({ moduleId, executionName }) => {
      const file = moduleId.startsWith("project:") ? moduleId.slice("project:".length) : moduleId;
      return `  ${JSON.stringify(file)}: () => import(${moduleSpecifier(executionName)}),`;
    });

  if (content !== null || markdown !== null) {
    imports.push(`import * as $$content from ${moduleSpecifier(CONTENT_MODULE_NAME)};`);
  }
  let contentModules = "null";
  let contentConfig = "null";
  if (content !== null) {
    imports.push(`import * as $$images from ${moduleSpecifier(IMAGE_MODULE_NAME)};`);
    contentModules = "{ collections: $$content, images: $$images }";
    if (content.configExecutionName !== null) {
      contentConfig = `() => import(${moduleSpecifier(content.configExecutionName)})`;
    }
  }

  let markdownPipeline = "null";
  if (markdown !== null) {
    const pluginModules = new Map<string, string>();
    const plugins = (entries: readonly ProgramMarkdownPlugin[]): string =>
      `[${entries.map((entry) => {
        let local = pluginModules.get(entry.executionName);
        if (local === undefined) {
          local = `$$markdownPlugin${pluginModules.size}`;
          pluginModules.set(entry.executionName, local);
          imports.push(`import * as ${local} from ${moduleSpecifier(entry.executionName)};`);
        }
        const options = entry.options === undefined ? "" : `, options: ${JSON.stringify(entry.options)}`;
        return `{ module: ${local}, exportName: ${JSON.stringify(entry.exportName)}${options} }`;
      }).join(", ")}]`;
    markdownPipeline = `{ module: $$content, remarkPlugins: ${plugins(markdown.remarkPlugins)}, ` +
      `rehypePlugins: ${plugins(markdown.rehypePlugins)}, ` +
      `remarkRehype: ${JSON.stringify(markdown.remarkRehype ?? null)}, gfm: ${JSON.stringify(markdown.gfm ?? null)} }`;
  }

  let i18nModule = "null";
  if (program.requirements.i18n !== null) {
    imports.push(`import * as $$i18n from ${moduleSpecifier(I18N_MODULE_NAME)};`);
    i18nModule = `{ module: $$i18n, config: ${JSON.stringify(program.requirements.i18n.config)} }`;
  }

  const installers: string[] = [];
  const useEnv = (names: string[] | null, local: string, module: string): void => {
    if (names === null) return;
    imports.push(`import * as ${local} from ${moduleSpecifier(module)};`);
    installers.push(`${local}.${ENV_INSTALL}`);
  };
  useEnv(env?.client ?? null, "$$envClient", ENV_CLIENT_MODULE_NAME);
  useEnv(env?.server ?? null, "$$envServer", ENV_SERVER_MODULE_NAME);

  let islands = "null";
  if (program.requirements.islands !== null) {
    const { projectRoot, renderers, scripts } = program.requirements.islands;
    const servers = renderers.map((renderer, index) => {
      imports.push(`import * as $$renderer${index} from ${moduleSpecifier(renderer.executionName)};`);
      return `{ name: ${JSON.stringify(renderer.name)}, clientEntrypoint: ${JSON.stringify(renderer.clientEntrypoint)}, ` +
        `server: $$renderer${index} }`;
    });
    islands = `{ projectRoot: ${JSON.stringify(projectRoot)}, renderers: [${servers.join(", ")}], scripts: ${JSON.stringify(scripts)} }`;
  }

  // Keyed by the protocol's export names, which `IsolateProgram` is checked against.
  const exports: Record<IsolateProgramExport, string> = {
    pages: `{\n${pages.join("\n")}\n}`,
    contentConfig,
    content: contentModules,
    markdown: markdownPipeline,
    islands,
    scripts: JSON.stringify(program.scripts),
    i18n: i18nModule,
    envInstallers: `[${installers.join(", ")}]`,
    importMetaEnv: String(importMetaEnv),
  };
  return [
    ...imports,
    ...Object.entries(exports).map(([name, value]) => `export const ${name} = ${value};`),
    "",
  ].join("\n");
}

function moduleSpecifier(name: string): string {
  return JSON.stringify(`./${name}`);
}
