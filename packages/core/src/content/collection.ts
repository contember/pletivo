/**
 * Content collections: schemas, the store, the loader protocol, and the query API.
 *
 * Everything here is host-agnostic. What is not — walking a directory, reading a
 * file, importing the project's `content.config.*`, probing an image — goes through
 * `ContentHost`, owned by an explicit `ContentRuntime`. The Bun host backs it with
 * `Bun.Glob` and `Bun.file`; the Workers host backs it with a binding to whoever
 * holds the sources, since an isolate has no filesystem at all.
 *
 * The seam is deliberately narrow: it answers *where the bytes are*, never *what
 * they mean*. Frontmatter parsing, Zod validation, id generation, reference
 * resolution, `render()` memoization and entry ordering are the same code on both
 * hosts, which is the only way the two can agree byte for byte.
 */

import { z } from "zod";
import { slug as githubSlug } from "github-slugger";
import { AsyncLocalStorage } from "node:async_hooks";
import { markNativeComponent } from "@pletivo/runtime/astro-islands/native";
import { renderMarkdownWithHeadings, parseFrontmatter, parseYamlObject } from "./markdown";
import type { MarkdownHeading } from "./mdx-heading-ids";
import type { ImageMetadata } from "../image-service";

// ── Types ──

export interface RawEntry {
  id: string;
  body: string;
  data: Record<string, unknown>;
  /** Legacy content collections only: what `getEntry()` looks the entry up by. */
  slug?: string;
}

/** Legacy pletivo loader — returns entries directly. */
export interface Loader {
  load(projectRoot: string): Promise<RawEntry[]>;
  /** Internal: raw base dir of a glob() loader, read to watch content outside `src/`. */
  __globBase?: string;
}

/**
 * Astro Content Layer loader — pushes entries into a store.
 * Compatible with CMS integration loaders (Sanity, Contentful, etc.).
 */
export interface AstroLoader {
  name: string;
  load(context: LoaderContext): Promise<void>;
  schema?: ContentSchema<Record<string, unknown>>;
}

/** Entry shape for DataStore.set() */
export interface DataStoreEntry {
  id: string;
  data: Record<string, unknown>;
  body?: string;
  rendered?: { html: string };
}

export interface DataStore {
  set(entry: DataStoreEntry): void;
  get(id: string): DataStoreEntry | undefined;
  has(id: string): boolean;
  delete(id: string): boolean;
  clear(): void;
  keys(): IterableIterator<string>;
  values(): IterableIterator<DataStoreEntry>;
  entries(): IterableIterator<[string, DataStoreEntry]>;
}

export interface MetaStore {
  get(key: string): unknown;
  set(key: string, value: unknown): void;
  has(key: string): boolean;
  delete(key: string): boolean;
}

export interface LoaderContext {
  /** Collection name */
  collection: string;
  /** Key-value store to push entries into */
  store: DataStore;
  /** Persistent metadata (in-memory for SSG builds) */
  meta: MetaStore;
  /** Logger scoped to the loader */
  logger: { info(msg: string): void; warn(msg: string): void; error(msg: string): void };
  /** Astro config reference (if available) */
  config: Record<string, unknown>;
  /** Validate entry data against the collection's Zod schema */
  parseData(props: {
    id: string;
    data: Record<string, unknown>;
  }): Promise<Record<string, unknown>>;
}

/**
 * Function loader — simplest form: returns array of entry objects.
 * Each object must have `id`; remaining keys become `data`.
 */
export type FunctionLoader = () => Promise<Array<Record<string, unknown> & { id: string }>>;

/** Any supported loader type */
export type AnyLoader = Loader | AstroLoader | FunctionLoader;

/**
 * Reference marker returned by `reference(collectionName)`. Passed through
 * Zod as a pass-through schema — validation stores the id string, and
 * `getEntry(ref)` resolves it to the actual entry at runtime.
 */
export interface Reference {
  collection: string;
  id: string;
  /** Set when the reference was given as `{ slug, collection }`, as Astro keeps it. */
  slug?: string;
  __pletivoReference: true;
}

// ── Schemas, independent of the Zod major ──
//
// An Astro project's schemas are built with the Zod its Astro ships (3 in Astro 5,
// 4 from Astro 6), and a Zod 3 `z.object()` cannot hold a Zod 4 schema or the
// reverse. So the content layer never assumes a major: it only calls the members
// below, which both majors have, and builds `image()` / `reference()` with the
// same Zod the schema around them uses.

/** The outcome of `safeParseAsync`, in the shape Zod 3 and Zod 4 share. */
export type ContentParseResult<Out> =
  | { success: true; data: Out }
  | {
      success: false;
      error: { issues: ReadonlyArray<{ path: ReadonlyArray<PropertyKey>; message: string }> };
    };

/** What the content layer calls on a schema. Any Zod 3 or Zod 4 schema is one. */
export interface ContentSchema<Out> {
  safeParseAsync(data: unknown): Promise<ContentParseResult<Out>>;
}

/** Reporting a validation issue from inside a transform, in both majors. */
export interface IssueContext {
  addIssue(issue: { code: "custom"; message: string }): void;
}

/** The part of a Zod namespace `image()` is built from. `I` is that Zod's schema type. */
export interface ImageZod<I> {
  string(): { transform(fn: (value: string, ctx: IssueContext) => Promise<ImageMetadata>): I };
  NEVER: never;
}

/** The part of a Zod namespace `reference()` is built from. `R` is that Zod's schema type. */
export interface ReferenceZod<R> {
  unknown(): { transform(fn: (value: unknown, ctx: IssueContext) => Reference): R };
  NEVER: never;
}

/** How a host turns an `image()` path into metadata. Throwing means it could not read the file. */
export type ImageResolver = (entryDir: string, relativePath: string) => Promise<ImageMetadata>;

/**
 * Astro-compatible `reference()` built with `z`. Accepts a string id, an object
 * with `{ id, collection }`, or a legacy content entry's `{ slug, collection }`,
 * and stores it as a Reference marker. `getEntry(ref)` resolves the marker to
 * the target entry.
 */
export function referenceWith<R>(z: ReferenceZod<R>, collectionName: string): R {
  return z.unknown().transform((value, ctx): Reference => {
    if (typeof value === "string") {
      return { collection: collectionName, id: value, __pletivoReference: true };
    }
    if (typeof value === "object" && value !== null && "collection" in value && typeof value.collection === "string") {
      if ("id" in value && typeof value.id === "string") {
        return { collection: value.collection, id: value.id, __pletivoReference: true };
      }
      // A legacy content entry is looked up by its slug, which `getEntry` matches in place of the id.
      if ("slug" in value && typeof value.slug === "string") {
        return { collection: value.collection, id: value.slug, slug: value.slug, __pletivoReference: true };
      }
    }
    ctx.addIssue({
      code: "custom",
      message: `Expected an entry id of collection "${collectionName}", { id, collection } or { slug, collection }`,
    });
    return z.NEVER;
  });
}

/** `reference()` for pletivo's own Zod. */
export function reference(collectionName: string): z.ZodType<Reference> {
  return referenceWith<z.ZodType<Reference>>(z, collectionName);
}

/**
 * The `image()` schema, built with `z`, which is the same on every host.
 *
 * What differs is only how a path becomes bytes: the Bun host opens the file, the
 * Workers host asks the content binding. Everything a *schema author* can get wrong —
 * a remote URL, a root-absolute path, an entry with no file behind it — is decided
 * here, so both hosts refuse the same frontmatter with the same words. `resolve`
 * throwing is the "could not read it" case; its message becomes the issue's.
 * A null `resolve` is a host that cannot read image files at all.
 *
 * Accepted path forms:
 *  - Relative (`./logo.png`, `../assets/foo.png`) — against the entry file's directory.
 *  - Root-absolute (`/uploads/foo.png`) — rejected; use plain `z.string()`.
 *  - Remote URLs (`https://...`) — rejected; use `z.string().url()`.
 */
export function imageSchemaWith<I>(
  z: ImageZod<I>,
  /** Null for an entry with no source file (a function loader): `image()` then fails. */
  entryDir: string | null,
  resolve: ImageResolver | null,
): I {
  return z.string().transform(async (relPath, ctx) => {
    const fail = (message: string) => {
      ctx.addIssue({ code: "custom", message });
      return z.NEVER;
    };

    if (!resolve) {
      return fail(
        "image() schemas need a host that can read image files, and this one cannot. " +
          "Use plain z.string() for a URL you already know.",
      );
    }
    if (!entryDir) {
      return fail(
        "image() schema can only be used with file-backed entries (e.g. glob() loader)",
      );
    }
    if (/^https?:\/\//i.test(relPath)) {
      return fail(
        `image() does not support remote URLs (got "${relPath}"). ` +
          `Use z.string().url() for remote images.`,
      );
    }
    if (relPath.startsWith("/")) {
      return fail(
        `image() resolves paths relative to the entry file (got "${relPath}"). ` +
          `For files in public/, use plain z.string() and reference them by absolute URL.`,
      );
    }

    try {
      return await resolve(entryDir, relPath);
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }
  });
}

/** `image()` for pletivo's own Zod. */
export function imageSchemaFor(
  entryDir: string | null,
  resolve: ImageResolver,
): z.ZodType<ImageMetadata, unknown> {
  return imageSchemaWith<z.ZodType<ImageMetadata, unknown>>(z, entryDir, resolve);
}

/**
 * Schema-context helpers passed to the function form of `schema`. Mirrors
 * Astro's API: `schema: ({ image }) => z.object({ logo: image() })`.
 *
 * The `image()` factory must be obtained from this context (not imported)
 * because it closes over the entry's source directory so that relative
 * frontmatter paths resolve against the entry file's location.
 */
export interface SchemaContext {
  image: () => z.ZodType<ImageMetadata, unknown>;
}

export type SchemaFn = (
  ctx: SchemaContext,
) => ContentSchema<Record<string, unknown>>;

/**
 * A schema function already bound to the Zod it was written against, so the
 * content layer can hand it an `image()` of that Zod. Made by `defineCollectionWith`.
 */
export interface BoundSchemaFn {
  bound(resolveImage: ImageResolver | null, entryDir: string | null): ContentSchema<Record<string, unknown>>;
}

export interface CollectionConfig {
  /**
   * Loader that provides raw entries. Accepts glob(), Astro Content Layer loaders, or inline functions.
   * Without a loader (and without `directory`) the collection is an Astro legacy
   * collection, read from `<srcDir>/content/<name>/` — see `legacyCollectionLoader`.
   */
  loader?: AnyLoader;
  /** Shorthand for loader: glob({ base: directory }) */
  directory?: string;
  /** Astro legacy collections: `data` reads JSON/YAML entries, anything else reads content entries. */
  type?: "content" | "data";
  /**
   * Zod schema for frontmatter validation. Either a static Zod schema, or a
   * function form `({ image }) => z.object({...})` that receives schema
   * helpers — match Astro's content-collection API. Absent: data is not validated.
   */
  schema?: ContentSchema<Record<string, unknown>> | SchemaFn | BoundSchemaFn;
  /** Optional HTML transform applied after markdown rendering */
  transform?: (html: string, data: Record<string, unknown>) => string;
}

/** What Astro's `render(entry)` returns. Only a Markdown entry's `headings` and `remarkPluginFrontmatter` are filled. */
export interface AstroRenderResult {
  Content: (props?: { components?: Record<string, unknown> }) =>
    | { __html: string }
    | Promise<{ __html: string }>;
  headings: MarkdownHeading[];
  remarkPluginFrontmatter: Record<string, unknown>;
}

/** What rendering a Markdown entry tells beyond its HTML. */
interface MarkdownMetadata {
  headings: MarkdownHeading[];
  remarkPluginFrontmatter: Record<string, unknown>;
}

/** `entry.render()`. A legacy content entry (one with a `slug`) also returns Astro's fields. */
export interface RenderResult extends Partial<AstroRenderResult> {
  html: string;
}

export interface CollectionEntry<T = Record<string, unknown>> {
  /** In a legacy content collection, the file path relative to the collection, with its extension. */
  id: string;
  /** Legacy content collections only (Astro's `entry.slug`); `getEntry()` matches it instead of `id`. */
  slug?: string;
  /** The name of the collection the entry belongs to. */
  collection: string;
  data: T;
  body: string;
  /**
   * Render the entry's body to HTML. For MDX entries, `components` maps
   * MDX element names to components (Astro's `<Content components={...} />`),
   * e.g. so a bare `<Youtube />` in the body resolves without an import.
   */
  render(components?: Record<string, unknown>): Promise<RenderResult>;
}

interface InternalCollectionEntry extends CollectionEntry {
  _filePath?: string;
  _mdxFilePath?: string;
}

// ── The host seam ──

/** One file a scan found. */
export interface ContentFile {
  /**
   * Path relative to the scan root, `/`-separated. This is what `generateId`
   * receives as `entry`, and what the default id generator strips an extension
   * from — so it is part of the observable output, not an implementation detail.
   */
  entry: string;
  /** Whatever `readFile` takes. Recorded on the entry as `_filePath`. */
  path: string;
}

export interface ContentScan {
  /**
   * The directory that was walked. Recorded as a dep of the collection so that a
   * file appearing or disappearing invalidates it — a per-file check cannot see
   * a file that is not there yet.
   */
  root: string;
  /** `file://` URL of `root` (trailing separator), which `generateId` receives as `base`. */
  rootUrl: URL;
  /**
   * Sorted by `entry`.
   *
   * Sorting is the host's job because it is the host that enumerates, and it is
   * not optional: `Bun.Glob.scan()` yields in filesystem order, which on ext4 is a
   * per-volume filename hash — so an unsorted `getCollection()` returns entries in
   * a different order on a different machine, and any page listing a collection
   * renders differently. It is also what lets a second host enumerating from a
   * virtual file map agree with Bun.
   */
  files: ContentFile[];
}

/**
 * What a collection needs that only a host can answer.
 *
 * Required: enumerate, read, locate. Optional: the capabilities a host may simply
 * not have — an isolate cannot probe an image off disk or import an `.mdx` module,
 * and each absent hook turns into a clear validation error rather than a crash.
 */
export interface ContentHost {
  /** Files under `base` (project-root-relative) matching `pattern`. Empty when the directory does not exist. */
  scan(projectRoot: string, base: string, pattern: string): Promise<ContentScan>;
  /** A file's text, by the `path` a scan reported. */
  readFile(path: string): Promise<string>;
  /** The directory a file sits in — where a relative `image()` path resolves from. */
  dirname(path: string): string;
  /** Absolute (host-shaped) form of a project-root-relative directory, for `getContentBaseDirs`. */
  resolveDir(projectRoot: string, base: string): string;
  /**
   * The project's collection definitions, by executing its content config under `srcDir`
   * (project-root-relative), the first of `contentConfigCandidates(legacyCollections)`.
   * `version` increments on every `initCollections()` so a host that caches modules can bust its cache.
   */
  loadConfig(
    projectRoot: string,
    version: number,
    srcDir: string,
    legacyCollections: boolean,
  ): Promise<Record<string, CollectionConfig>>;
  /** Record a file the current render depends on. Bun host: the incremental cache. */
  recordDep?(path: string): void;
  /** `image()` bound to an entry's directory. Absent: image() schemas fail with a clear message. */
  image?(entryDir: string | null): z.ZodType<ImageMetadata, unknown>;
  /**
   * How `image()` paths become metadata, for a schema built with another Zod than
   * pletivo's (`defineCollectionWith`). Absent: those image() schemas fail with a clear message.
   */
  resolveImage?: ImageResolver;
  /** Render an `.mdx` entry's body to HTML. Absent: `.mdx` entries fail with a clear message. */
  renderMdx?(
    filePath: string,
    components: Record<string, unknown> | undefined,
    version: number,
  ): Promise<string>;
  /** Astro config surfaced to a Content Layer loader as `context.config`. */
  loaderConfig?(): Record<string, unknown> | Promise<Record<string, unknown>>;
  /**
   * Keeps frontmatter parses across runtimes, for a host that builds one per request. It only
   * stores: the parse is still this module's. Absent: a load parses every file it reads.
   */
  frontmatterCache?: FrontmatterCache;
}

/** A Markdown file's frontmatter and body, as `parseFrontmatter` split them. */
export interface ParsedFrontmatter {
  frontmatter: Record<string, unknown>;
  body: string;
}

/** Parses by the file text they came from; a text always parses the same. */
export interface FrontmatterCache {
  get(text: string): ParsedFrontmatter | undefined;
  set(text: string, parsed: ParsedFrontmatter): void;
}

/** One host plus all collection state that belongs to one coherent lifecycle. */
export interface ContentRuntime {
  readonly host: ContentHost;
}

interface ContentGeneration {
  collectionCache: Map<string, InternalCollectionEntry[]>;
  collectionInflight: Map<string, Promise<InternalCollectionEntry[]>>;
  collectionDeps: Map<string, Set<string>>;
  collectionsConfig: Record<string, CollectionConfig> | null;
  /** Settles once `initCollections` has loaded (or dropped) this generation's config. */
  configLoad: Promise<void>;
  configProjectRoot: string;
  /** The project's source directory, relative to `configProjectRoot`. */
  configSrcDir: string;
  configVersion: number;
  /** Astro's semantics for an unknown collection: a warning and no entries, instead of an error. */
  astro: boolean;
  validationFailures: Array<{ collection: string; id: string; errors: string }>;
}

interface ContentRuntimeState {
  nextConfigVersion: number;
  current: ContentGeneration;
}

const runtimeStorage = new AsyncLocalStorage<ContentRuntime>();
const collectionLoadStorage = new AsyncLocalStorage<Set<string>>();
const runtimeStates = new WeakMap<ContentRuntime, ContentRuntimeState>();

/** Create one independently cached collection runtime for a host. */
export function createContentRuntime(host: ContentHost): ContentRuntime {
  const runtime = { host };
  runtimeStates.set(runtime, {
    nextConfigVersion: 0,
    current: createGeneration("", "src", 0, false),
  });
  return runtime;
}

function createGeneration(projectRoot: string, srcDir: string, configVersion: number, astro: boolean): ContentGeneration {
  return {
    collectionCache: new Map(),
    collectionInflight: new Map(),
    collectionDeps: new Map(),
    collectionsConfig: null,
    configLoad: Promise.resolve(),
    configProjectRoot: projectRoot,
    configSrcDir: srcDir,
    configVersion,
    astro,
    validationFailures: [],
  };
}

/** Make `runtime` active for every content API reached from `fn`. */
export function runWithContentRuntime<T>(runtime: ContentRuntime, fn: () => T): T {
  if (!runtimeStates.has(runtime)) {
    throw new Error("Content runtime was not created by createContentRuntime().");
  }
  return runtimeStorage.run(runtime, fn);
}

function requireRuntime(): ContentRuntime {
  const runtime = runtimeStorage.getStore();
  if (!runtime) {
    throw new Error(
      "Content collections have no active runtime. Enter one with " +
        "runWithContentRuntime() before using a content API.",
    );
  }
  return runtime;
}

function requireState(): ContentRuntimeState {
  const state = runtimeStates.get(requireRuntime());
  if (!state) throw new Error("Active content runtime has no state.");
  return state;
}

function requireGeneration(): ContentGeneration {
  return requireState().current;
}

function requireHost(): ContentHost {
  return requireRuntime().host;
}

// ── Built-in loaders ──

export interface GlobOptions {
  /** Glob pattern (default: "**\/*.md") */
  pattern?: string;
  /** Base directory: a path relative to the project root, or a `file:` URL, as Astro takes it. */
  base: string | URL;
  /**
   * Astro-compatible ID generator. Receives the file's path relative to
   * `base`, the absolute base URL, and the parsed frontmatter data, and
   * returns the entry ID. Defaults to stripping the extension while
   * preserving subdirectory structure (e.g. `cs/praha-2.md` → `cs/praha-2`).
   *
   * Common use case: collapse `index` files to their parent directory:
   *   generateId: ({ entry }) => entry.replace(/\/index\.md$/, "").replace(/\.md$/, "")
   */
  generateId?: (params: {
    entry: string;
    base: URL;
    data: Record<string, unknown>;
  }) => string;
}

/**
 * File-based loader — scans a directory for content files.
 * Compatible with Astro's glob() loader pattern.
 *
 * Supported extensions:
 *  - `.md` → markdown parse (built-in parser)
 *  - `.mdx` → frontmatter extracted, body compiled by the host (see `renderMdx`)
 *  - `.json` → JSON.parse as frontmatter, empty body
 *  - `.yaml`, `.yml` → YAML parse as frontmatter, empty body
 */
export function glob(options: GlobOptions): Loader {
  const base = typeof options.base === "string" ? options.base : filePath(options.base);
  const loader: Loader = {
    // Raw base dir — read at dev-server startup (see getContentBaseDirs) to watch
    // content that lives outside `src/`, without having to load the collection first.
    __globBase: base,
    async load(projectRoot: string): Promise<RawEntry[]> {
      const host = requireHost();
      const scan = await host.scan(projectRoot, base, options.pattern ?? "**/*.{md,mdx}");
      collectionLoadStorage.getStore()?.add(scan.root);
      const entries: RawEntry[] = [];

      for (const { entry: file, path: fullPath } of scan.files) {
        const parsed = await readContentFile(host, joinRelative(base, file), fullPath);
        if (!parsed) continue;

        const id = options.generateId
          ? options.generateId({ entry: file, base: scan.rootUrl, data: parsed.data })
          : file.replace(/\.(md|mdx|json|ya?ml)$/i, "");

        entries.push({ id, body: parsed.body, data: { ...parsed.data, ...parsed.extras } });
      }

      return entries;
    },
  };
  return loader;
}

/** A `file:` URL's path, as `fileURLToPath` gives it; core cannot import it (`node:url` has none in a Worker). */
function filePath(url: URL): string {
  if (url.protocol !== "file:") throw new Error(`glob(): base must be a path or a file: URL, got ${url.href}`);
  const pathname = decodeURIComponent(url.pathname);
  return /^\/[A-Za-z]:\//.test(pathname) ? pathname.slice(1) : pathname;
}

/**
 * One content file's data and body, parsed by extension. `extras` hold internal
 * hints (_filePath, _mdxFilePath) that `buildEntries` strips before validation.
 * Null when a data file does not parse; the reason is logged. Throws, naming the file,
 * on invalid frontmatter.
 */
async function readContentFile(
  host: ContentHost,
  file: string,
  fullPath: string,
): Promise<{ data: Record<string, unknown>; body: string; extras: Record<string, unknown> } | null> {
  const content = await host.readFile(fullPath);
  const ext = extensionOf(file);

  if (ext === ".json") {
    try {
      return { data: JSON.parse(content), body: "", extras: { _filePath: fullPath } };
    } catch (e) {
      console.error(`  JSON parse error in ${file}: ${errorMessage(e)}`);
      return null;
    }
  }
  if (ext === ".yaml" || ext === ".yml") {
    try {
      return { data: parseYamlObject(content), body: "", extras: { _filePath: fullPath } };
    } catch (e) {
      console.error(`  YAML parse error in ${file}: ${errorMessage(e)}`);
      return null;
    }
  }
  // Parse frontmatter eagerly, but defer rendering the markdown body
  // to HTML until `entry.render()` is called. Listing pages read only
  // frontmatter, so rendering every entry's body up front is wasted
  // work (dominant cost of loading a large collection).
  let parsed: ParsedFrontmatter;
  try {
    parsed = frontmatterOf(host, content);
  } catch (e) {
    throw new Error(`${file}: invalid frontmatter: ${errorMessage(e)}`, { cause: e });
  }
  const extras = ext === ".mdx" ? { _filePath: fullPath, _mdxFilePath: fullPath } : { _filePath: fullPath };
  return { data: parsed.frontmatter, body: parsed.body, extras };
}

/**
 * Astro's content entry extensions: Markdown's spellings, MDX and Markdoc. Markdoc
 * is read so its entries' data is there, but `render()` refuses it by name.
 */
const LEGACY_CONTENT_PATTERN = "**/*.{md,markdown,mdown,mkdn,mkd,mdwn,mdx,mdoc}";
const LEGACY_DATA_PATTERN = "**/*.{json,yaml,yml}";

/**
 * Astro 5's stand-in for a collection defined without a loader: a glob over
 * `<srcDir>/content/<name>/` that skips any path segment starting with `_`.
 *
 * A data collection's id is its path without the extension. A content collection
 * is emulated the way Astro emulates its legacy API: `id` is the path with its
 * extension and `slug` (frontmatter `slug`, else the slugified path without the
 * extension or a trailing `/index`) is what `getEntry()` finds it by. The
 * frontmatter `slug` is not part of `data`, as in Astro.
 *
 * Entries are keyed like Astro's store (slug, or a data entry's id): a repeated
 * key warns and the later file replaces the earlier one in its place.
 */
function legacyCollectionLoader(name: string, type: CollectionConfig["type"], srcDir: string): Loader {
  const base = joinRelative(srcDir, `content/${name}`);
  const isData = type === "data";
  const pattern = isData ? LEGACY_DATA_PATTERN : LEGACY_CONTENT_PATTERN;
  return {
    __globBase: base,
    async load(projectRoot: string): Promise<RawEntry[]> {
      const host = requireHost();
      const scan = await host.scan(projectRoot, base, pattern);
      collectionLoadStorage.getStore()?.add(scan.root);
      const files = scan.files.filter(({ entry }) => !entry.split("/").some((segment) => segment.startsWith("_")));
      if (files.length === 0) {
        // A host cannot always tell a missing directory from an empty one, so one warning covers both.
        console.warn(
          `No files found matching "${pattern}" in directory "${base}". ` +
            `Collection "${name}" has no loader, so it is read from there.`,
        );
        return [];
      }

      const entries = new Map<string, RawEntry>();
      for (const { entry: file, path: fullPath } of files) {
        const parsed = await readContentFile(host, joinRelative(base, file), fullPath);
        if (!parsed) continue;
        const withoutExt = file.slice(0, file.length - extensionOf(file).length);

        let entry: RawEntry;
        if (isData) {
          entry = { id: withoutExt, body: parsed.body, data: { ...parsed.data, ...parsed.extras } };
        } else {
          const { slug: frontmatterSlug, ...data } = parsed.data;
          const slug = typeof frontmatterSlug === "string" && frontmatterSlug !== ""
            ? frontmatterSlug
            : withoutExt.split("/").map((segment) => githubSlug(segment)).join("/").replace(/\/index$/, "");
          entry = { id: file, slug, body: parsed.body, data: { ...data, ...parsed.extras } };
        }

        const key = entry.slug ?? entry.id;
        if (entries.has(key)) {
          console.warn(
            `Duplicate id "${key}" found in ${base}/${file}. Later items with the same id will overwrite earlier ones.`,
          );
        }
        entries.set(key, entry);
      }

      return [...entries.values()];
    },
  };
}

/**
 * `parseFrontmatter` through the host's cache. A kept parse is handed out as a copy, so a page
 * that changes an entry's data changes it for its own render only.
 */
function frontmatterOf(host: ContentHost, content: string): ParsedFrontmatter {
  const cache = host.frontmatterCache;
  if (!cache) return parseFrontmatter(content);
  let parsed = cache.get(content);
  if (parsed === undefined) {
    parsed = parseFrontmatter(content);
    cache.set(content, parsed);
  }
  return { frontmatter: structuredClone(parsed.frontmatter), body: parsed.body };
}

/**
 * A path's lowercased extension, `path.extname` semantics (a leading dot in the
 * basename is not one). Written out rather than imported so this module needs no
 * `node:path`, which is what keeps it runnable inside a Worker isolate.
 */
function extensionOf(file: string): string {
  const slash = Math.max(file.lastIndexOf("/"), file.lastIndexOf("\\"));
  const dot = file.lastIndexOf(".");
  return dot > slash + 1 ? file.slice(dot).toLowerCase() : "";
}

/** `rest` under a project-root-relative `dir` (`./app/` → `app/<rest>`), without `node:path`. */
function joinRelative(dir: string, rest: string): string {
  const trimmed = dir.replace(/^(\.\/)+/, "").replace(/\/+$/, "");
  return trimmed === "" || trimmed === "." ? rest : `${trimmed}/${rest}`;
}

// ── defineCollection ──

export function defineCollection(config: CollectionConfig): CollectionConfig {
  // Sugar: directory → glob loader
  if (config.directory && !config.loader) {
    config.loader = glob({ base: config.directory });
  }
  return config;
}

/** A collection config whose schema function receives an `image()` of the Zod `I` belongs to. */
export interface ZodCollectionConfig<I> extends Omit<CollectionConfig, "schema"> {
  schema:
    | ContentSchema<Record<string, unknown>>
    | ((ctx: { image: () => I }) => ContentSchema<Record<string, unknown>>);
}

/**
 * `defineCollection` for schemas written with `z`, a Zod that need not be pletivo's:
 * an Astro project's `astro:content` is backed by this with the Zod its Astro ships.
 */
export function defineCollectionWith<I>(z: ImageZod<I>): (config: ZodCollectionConfig<I>) => CollectionConfig {
  return (config) => {
    const schema = config.schema;
    if (typeof schema !== "function") return defineCollection({ ...config, schema });
    return defineCollection({
      ...config,
      schema: {
        bound: (resolveImage, entryDir) => {
          let built: ContentSchema<Record<string, unknown>>;
          try {
            built = schema({ image: () => imageSchemaWith(z, entryDir, resolveImage) });
          } catch (error) {
            throw withZodMixHint(error);
          }
          return {
            safeParseAsync: (data) => built.safeParseAsync(data).catch((error: unknown) => {
              throw withZodMixHint(error);
            }),
          };
        },
      },
    });
  };
}

/**
 * A schema that throws instead of reporting issues is typically one mixing Zod
 * installs: Zod 3 and Zod 4 schemas do not nest, and their errors name Zod internals.
 */
function withZodMixHint(error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error);
  return new Error(
    `${message}\n  If the schema mixes Zod installs: image() and reference() from astro:content use ` +
      "Astro's own Zod, so build the schema with z from astro:content or astro/zod.",
    { cause: error },
  );
}

// ── Runtime state ──

/**
 * Entries that failed schema validation since the last `initCollections()`.
 * Build.ts reads this after rendering and exits non-zero if non-empty,
 * so a typo in a frontmatter image path doesn't ship a "successful"
 * build with silently dropped entries.
 */
export function getValidationFailures(): ReadonlyArray<{ collection: string; id: string; errors: string }> {
  return requireGeneration().validationFailures;
}

/** What `initCollections` needs to know about a project that its files do not say. */
export interface CollectionsOptions {
  /**
   * Present exactly in an Astro project: an unknown collection then warns and reads as
   * empty, as in Astro, instead of failing. `legacyCollections` is `legacy.collections`.
   */
  astro?: { legacyCollections: boolean };
}

/**
 * Load the project's collection definitions and drop every cached entry.
 *
 * The cache reset is the load-bearing half on a long-lived runtime. A host chooses
 * the runtime lifetime: Workers use a request-owned runtime, while Bun keeps one
 * runtime for a coherent build or dev-server lifecycle. Call this whenever that
 * runtime must observe a new project snapshot.
 */
export async function initCollections(
  projectRoot: string,
  srcDir = "src",
  options: CollectionsOptions = {},
): Promise<void> {
  const runtime = requireRuntime();
  const state = requireState();
  const astro = options.astro !== undefined;
  const generation = createGeneration(projectRoot, srcDir, ++state.nextConfigVersion, astro);
  state.current = generation;
  const legacy = options.astro?.legacyCollections === true;

  generation.configLoad = runtime.host
    .loadConfig(projectRoot, generation.configVersion, srcDir, legacy)
    .then((config) => withOrphanCollections(runtime.host, projectRoot, srcDir, config, legacy))
    .then((config) => {
      if (state.current === generation) generation.collectionsConfig = config;
    });
  // A later call may have superseded this one; return only once the generation
  // getCollection() reads has its config, or a caller would find none.
  let awaited = generation;
  await awaited.configLoad;
  while (state.current !== awaited) {
    awaited = state.current;
    await awaited.configLoad;
  }
}

/**
 * Astro 5's `autogenerateCollections`: unless a collection has a loader, every
 * top-level folder of `<srcDir>/content/` not starting with `_` or `.` and not
 * defined becomes a legacy content collection, with Astro's deprecation warning.
 * Only folders holding a content file are seen: a host scans files, and the
 * Workers host reads every file a scan reports.
 *
 * Under `legacy.collections` Astro skips that step and reads every folder by the
 * kind of its files, loaders or not and without a warning: a folder of JSON/YAML
 * only is a data collection. A folder holding both kinds, which Astro rejects, is
 * read as content here.
 */
async function withOrphanCollections(
  host: ContentHost,
  projectRoot: string,
  srcDir: string,
  config: Record<string, CollectionConfig>,
  legacy: boolean,
): Promise<Record<string, CollectionConfig>> {
  if (!legacy && Object.values(config).some((collection) => collection.loader !== undefined || collection.directory !== undefined)) {
    return config;
  }
  const contentDir = joinRelative(srcDir, "content");
  const undefinedFolders = async (pattern: string): Promise<Set<string>> => {
    const scan = await host.scan(projectRoot, contentDir, `*/${pattern}`);
    const names = new Set<string>();
    for (const { entry } of scan.files) {
      const segments = entry.split("/");
      const name = segments[0] ?? "";
      // Astro's legacy collections ignore a `_`-prefixed path anywhere below the folder too.
      if (legacy && segments.some((segment) => segment.startsWith("_"))) continue;
      if (!name.startsWith("_") && !name.startsWith(".") && !Object.hasOwn(config, name)) names.add(name);
    }
    return names;
  };
  const content = await undefinedFolders(LEGACY_CONTENT_PATTERN);
  const data = legacy ? await undefinedFolders(LEGACY_DATA_PATTERN) : new Set<string>();
  for (const name of content) data.delete(name);
  if (content.size === 0 && data.size === 0) return config;
  if (!legacy) {
    console.warn(
      `Auto-generating collections for folders in "${joinRelative(srcDir, "content/")}" that are not defined as collections.\n` +
        `This is deprecated, so you should define these collections yourself in "${joinRelative(srcDir, "content.config.ts")}".\n` +
        `The following collections have been auto-generated: ${[...content].join(", ")}`,
    );
  }
  const collections = { ...config };
  for (const name of content) collections[name] = {};
  for (const name of data) collections[name] = { type: "data" };
  return collections;
}

/**
 * Absolute base directories of every glob-backed collection, read from `collectionsConfig`
 * (so available right after `initCollections`, without loading any collection). The dev
 * server watches these for content that lives outside `src/` — e.g. a project-root
 * `content/` dir — which its `srcDir` watcher can't see, so a CMS/external write there
 * still invalidates the collection cache and reloads the preview.
 */
export function getContentBaseDirs(projectRoot: string): string[] {
  const generation = requireGeneration();
  if (!generation.collectionsConfig) return [];
  const host = requireHost();
  const dirs = new Set<string>();
  for (const config of Object.values(generation.collectionsConfig)) {
    const loader = config.loader;
    const base = (loader && "__globBase" in loader ? loader.__globBase : undefined) ?? config.directory;
    if (typeof base === "string") dirs.add(host.resolveDir(projectRoot, base));
  }
  return [...dirs];
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// ── Query API ──

export function getCollection<T = Record<string, unknown>>(
  name: string,
  filter?: (entry: CollectionEntry<T>) => boolean,
): Promise<CollectionEntry<T>[]>;
export async function getCollection(
  name: string,
  filter?: (entry: CollectionEntry) => boolean,
): Promise<CollectionEntry[]> {
  const entries = await entriesOf(
    name,
    `The collection ${JSON.stringify(name)} does not exist or is empty. Please check your content config file for errors.`,
  );
  if (!entries) return [];
  // A new array on each call, as Astro's: a page that sorts or splices it leaves the cache alone.
  return filter ? entries.filter(filter) : [...entries];
}

/**
 * A collection's cached entries, loading them on first use. An unknown collection fails,
 * except in an Astro project, which warns `unknownWarning` (each caller's Astro message) and gets null.
 */
async function entriesOf(name: string, unknownWarning: string): Promise<CollectionEntry[] | null> {
  const runtime = requireRuntime();
  const generation = requireGeneration();
  if (!generation.collectionsConfig) {
    throw new Error("Collections not initialized. Call initCollections() first.");
  }

  const config = generation.collectionsConfig[name];
  if (!config) {
    if (generation.astro) {
      console.warn(unknownWarning);
      return null;
    }
    throw new Error(
      `Collection "${name}" not found. Define it in ` +
        `${joinRelative(generation.configSrcDir, "content.config.ts")} or ${joinRelative(generation.configSrcDir, "content/config.ts")}`,
    );
  }

  let entries = generation.collectionCache.get(name);
  if (!entries) {
    let inflight = generation.collectionInflight.get(name);
    if (!inflight) {
      inflight = (async () => {
        const loaded = await loadCollection(runtime, generation, config, name);
        generation.collectionCache.set(name, loaded);
        return loaded;
      })();
      generation.collectionInflight.set(name, inflight);
      try {
        entries = await inflight;
      } finally {
        generation.collectionInflight.delete(name);
      }
    } else {
      entries = await inflight;
    }
  }
  // Re-fire the collection's deps into the current capture scope so
  // every page that reads the collection (not just the first one)
  // ends up with the entry source files in its dep set. Without this,
  // pages that hit the warm `collectionCache` would record nothing
  // and would happily serve stale HTML after a content edit.
  republishCollectionDeps(runtime, generation, name);
  return entries;
}

function republishCollectionDeps(
  runtime: ContentRuntime,
  generation: ContentGeneration,
  name: string,
): void {
  const deps = generation.collectionDeps.get(name);
  if (!deps) return;
  const record = runtime.host.recordDep;
  if (!record) return;
  for (const p of deps) record(p);
}

/**
 * Astro-compatible `render(entry)` helper. Returns `{ Content }` where
 * `Content` is a component that emits the entry's HTML body.
 *
 * Rendering is deferred until `Content` is invoked so the `components` prop
 * from `<Content components={...} />` can be threaded into the (MDX) body —
 * imports in the body (JSX and .astro components) plus any passed components
 * are resolved at render time.
 */
export async function render(entry: CollectionEntry | null | undefined): Promise<AstroRenderResult> {
  return astroRenderResult(entry ? (components) => entry.render(components) : null, await markdownMetadata(entry));
}

/**
 * A Markdown entry's headings and its frontmatter after the plugins ran over it, rendering it first,
 * as Astro's glob loader does. Absent for an MDX, Markdoc or pre-rendered entry: both are empty.
 */
const markdownMetadataOf = new WeakMap<CollectionEntry, () => Promise<MarkdownMetadata>>();

async function markdownMetadata(entry: CollectionEntry | null | undefined): Promise<MarkdownMetadata> {
  const metadata = entry ? markdownMetadataOf.get(entry) : undefined;
  return metadata ? await metadata() : { headings: [], remarkPluginFrontmatter: {} };
}

function astroRenderResult(renderHtml: CollectionEntry["render"] | null, metadata: MarkdownMetadata): AstroRenderResult {
  const Content = markNativeComponent((props?: { components?: Record<string, unknown> }) => {
    if (!renderHtml) return { __html: "" };
    return renderHtml(props?.components).then((result) => ({ __html: result.html }));
  });
  return { Content, ...metadata };
}

type SettledRender = { ok: true; result: RenderResult } | { ok: false; error: unknown };

/**
 * Astro's legacy `entry.render()` returns what `render(entry)` does; `html` stays for pletivo's callers.
 *
 * `html` is a string, so the body is rendered here. An MDX body may use a component that only
 * `<Content components={…} />` supplies: its render error is kept for whoever reads `html`, and
 * `Content` renders again with its components. `Content` without components reuses this render.
 */
function withLegacyRender(entry: InternalCollectionEntry, isMdx: boolean): void {
  const renderHtml = entry.render;
  entry.render = async (components) => {
    if (!isMdx) {
      const result = await renderHtml(components);
      return { ...astroRenderResult(renderHtml, await markdownMetadata(entry)), ...result };
    }
    const settled: SettledRender = await renderHtml(components).then(
      (result): SettledRender => ({ ok: true, result }),
      (error: unknown): SettledRender => ({ ok: false, error }),
    );
    const html = (): string => {
      if (!settled.ok) throw settled.error;
      return settled.result.html;
    };
    const rendered = astroRenderResult(renderHtml, await markdownMetadata(entry));
    return {
      ...rendered,
      Content: markNativeComponent((props?: { components?: Record<string, unknown> }) =>
        props?.components === undefined ? { __html: html() } : rendered.Content(props),
      ),
      get html() {
        return html();
      },
    };
  };
}

type EntryLookup =
  | string
  | Reference
  | { collection: string; id: string }
  | { collection: string; slug: string }
  | undefined
  | null;

export function getEntry<T = Record<string, unknown>>(
  nameOrRef: EntryLookup,
  id?: string,
): Promise<CollectionEntry<T> | undefined>;
export async function getEntry(nameOrRef: EntryLookup, id?: string): Promise<CollectionEntry | undefined> {
  if (nameOrRef == null) return undefined;
  let collectionName: string;
  let entryId: string;
  if (typeof nameOrRef === "string") {
    if (id === undefined) return undefined;
    collectionName = nameOrRef;
    entryId = id;
  } else {
    collectionName = nameOrRef.collection;
    entryId = "id" in nameOrRef ? nameOrRef.id : nameOrRef.slug;
  }
  const entries = await entriesOf(collectionName, unknownCollectionWarning(collectionName));
  return entries?.find((e) => (e.slug ?? e.id) === entryId);
}

/** What Astro's `getEntry`, `getEntryBySlug` and `getDataEntryById` warn for an unknown collection. */
function unknownCollectionWarning(name: string): string {
  return `The collection ${JSON.stringify(name)} does not exist. Please ensure it is defined in your content config.`;
}

/** Astro 5's deprecated `getEntryBySlug(collection, slug)`: a content entry by its slug. */
export function getEntryBySlug<T = Record<string, unknown>>(
  collection: string,
  slug: string,
): Promise<CollectionEntry<T> | undefined>;
export async function getEntryBySlug(collection: string, slug: string): Promise<CollectionEntry | undefined> {
  const entries = await entriesOf(collection, unknownCollectionWarning(collection));
  return entries?.find((e) => e.slug === slug);
}

/** Astro 5's deprecated `getDataEntryById(collection, id)`: an entry by its id. */
export function getDataEntryById<T = Record<string, unknown>>(
  collection: string,
  id: string,
): Promise<CollectionEntry<T> | undefined>;
export async function getDataEntryById(collection: string, id: string): Promise<CollectionEntry | undefined> {
  const entries = await entriesOf(collection, unknownCollectionWarning(collection));
  return entries?.find((e) => e.id === id);
}

// ── Internal ──

/**
 * Detect loader type and load entries accordingly:
 *  1. Function loader — `() => Promise<Entry[]>`
 *  2. Astro Content Layer loader — `{ name, load(ctx) }`
 *  3. Legacy pletivo loader — `{ load(root) }` (glob, etc.)
 */
async function loadCollection(
  runtime: ContentRuntime,
  generation: ContentGeneration,
  config: CollectionConfig,
  name: string,
): Promise<InternalCollectionEntry[]> {
  const loader = config.loader ?? legacyCollectionLoader(name, config.type, generation.configSrcDir);

  let rawEntries: RawEntry[];

  if (typeof loader === "function") {
    // Function loader — returns array of entry objects
    rawEntries = await loadFromFunctionLoader(loader);
  } else if (isAstroLoader(loader)) {
    // Astro Content Layer loader
    rawEntries = await loadFromAstroLoader(runtime.host, loader, config, name);
  } else {
    // Legacy pletivo loader (glob, etc.)
    const deps = new Set<string>();
    rawEntries = await collectionLoadStorage.run(
      deps,
      () => loader.load(generation.configProjectRoot),
    );
    generation.collectionDeps.set(name, deps);
  }

  const entries = await buildEntries(runtime.host, generation, rawEntries, config, name);

  // Harvest the per-entry source paths + the loader's scan roots so
  // subsequent `getCollection` calls (cache hits) can re-fire them as
  // runtime deps. A glob records its scan root in the active load scope.
  const deps = generation.collectionDeps.get(name) ?? new Set<string>();
  for (const e of entries) {
    const fp = e._filePath;
    if (typeof fp === "string") deps.add(fp);
    const mfp = e._mdxFilePath;
    if (typeof mfp === "string") deps.add(mfp);
  }
  generation.collectionDeps.set(name, deps);
  // Fire once now into the active scope — the call that triggered
  // this load should also get the deps attributed.
  republishCollectionDeps(runtime, generation, name);

  return entries;
}

function isAstroLoader(loader: Loader | AstroLoader): loader is AstroLoader {
  return "name" in loader && typeof loader.name === "string";
}

/** Run a function loader and normalize its output to RawEntry[]. */
async function loadFromFunctionLoader(loader: FunctionLoader): Promise<RawEntry[]> {
  const results = await loader();
  return results.map((item) => {
    const { id, body, ...data } = item;
    return { id, body: typeof body === "string" ? body : "", data };
  });
}

/** Run an Astro Content Layer loader with a full LoaderContext. */
async function loadFromAstroLoader(
  host: ContentHost,
  loader: AstroLoader,
  config: CollectionConfig,
  name: string,
): Promise<RawEntry[]> {
  const storeMap = new Map<string, DataStoreEntry>();
  const metaMap = new Map<string, unknown>();

  const store: DataStore = {
    set(entry) { storeMap.set(entry.id, entry); },
    get(id) { return storeMap.get(id); },
    has(id) { return storeMap.has(id); },
    delete(id) { return storeMap.delete(id); },
    clear() { storeMap.clear(); },
    keys() { return storeMap.keys(); },
    values() { return storeMap.values(); },
    entries() { return storeMap.entries(); },
  };

  const meta: MetaStore = {
    get(key) { return metaMap.get(key); },
    set(key, value) { metaMap.set(key, value); },
    has(key) { return metaMap.has(key); },
    delete(key) { return metaMap.delete(key); },
  };

  const logger = {
    info(msg: string) { console.log(`[${loader.name}] ${msg}`); },
    warn(msg: string) { console.warn(`[${loader.name}] ${msg}`); },
    error(msg: string) { console.error(`[${loader.name}] ${msg}`); },
  };

  // The loader's own schema (if provided) takes precedence over the
  // collection's schema. Either form may be a function — `image()` is
  // not meaningful for entries without an `_filePath`, so the factory
  // resolves with `null` here and any image() call surfaces a clear
  // error.
  const schemaSpec = loader.schema ?? config.schema;
  const resolveForDir = makeSchemaResolver(schemaSpec, host);

  const context: LoaderContext = {
    collection: name,
    store,
    meta,
    logger,
    config: {},
    async parseData({ id, data }) {
      const filePath = data._filePath;
      const entryDir = typeof filePath === "string" ? host.dirname(filePath) : null;
      const schema = resolveForDir(entryDir);
      const result = await schema.safeParseAsync(data);
      if (!result.success) {
        const errors = result.error.issues.map((i) => `${i.path.map(String).join(".")}: ${i.message}`).join(", ");
        throw new Error(`Validation error in ${name}/${id}: ${errors}`);
      }
      return result.data;
    },
  };

  // Provide the host's config if it has one to give.
  const loaderConfig = host.loaderConfig;
  if (loaderConfig) {
    context.config = await loaderConfig.call(host);
  }

  await loader.load(context);

  // Convert store entries to RawEntry[]
  const rawEntries: RawEntry[] = [];
  for (const entry of storeMap.values()) {
    rawEntries.push({
      id: entry.id,
      body: entry.body ?? "",
      data: {
        ...entry.data,
        ...(entry.rendered ? { _html: entry.rendered.html } : {}),
      },
    });
  }
  return rawEntries;
}

/**
 * The `image()` factory for entries in `entryDir`, or one that fails with the
 * reason this host cannot provide it. Resolving an image needs the bytes of a file
 * that is not content — a Worker isolate has no way to reach it, so it says so at
 * the point of use instead of producing a broken `src`.
 */
function resolveImageFactory(
  host: ContentHost,
  entryDir: string | null,
): () => z.ZodType<ImageMetadata, unknown> {
  const factory = host.image;
  if (!factory) {
    return () => imageSchemaWith<z.ZodType<ImageMetadata, unknown>>(z, entryDir, null);
  }
  return () => factory.call(host, entryDir);
}

/**
 * Build a per-load resolver for a CollectionConfig.schema. Static schemas
 * pass through unchanged. Function schemas are evaluated once per
 * entryDir and cached, so a collection of N entries in M directories
 * produces M Zod schemas instead of N.
 */
function makeSchemaResolver(
  schema: CollectionConfig["schema"],
  host: ContentHost,
): (entryDir: string | null) => ContentSchema<Record<string, unknown>> {
  if (schema === undefined) {
    const passThrough = z.record(z.string(), z.unknown());
    return () => passThrough;
  }
  if (typeof schema !== "function" && !("bound" in schema)) {
    return () => schema;
  }
  const build = typeof schema === "function"
    ? (entryDir: string | null) => schema({ image: resolveImageFactory(host, entryDir) })
    : (entryDir: string | null) => schema.bound(host.resolveImage ?? null, entryDir);
  const cache = new Map<string, ContentSchema<Record<string, unknown>>>();
  return (entryDir) => {
    const key = entryDir ?? "";
    let resolved = cache.get(key);
    if (!resolved) {
      resolved = build(entryDir);
      cache.set(key, resolved);
    }
    return resolved;
  };
}

/**
 * Validate raw entries against the schema and build CollectionEntry
 * objects. Validation runs in parallel — image()-bearing schemas read
 * files asynchronously, so a sequential loop serialises N file probes.
 * Results are sorted back into source order before being returned so
 * entry order, error logs, and `validationFailures` stay deterministic.
 */
type EntryOutcome =
  | { kind: "ok"; entry: InternalCollectionEntry }
  | { kind: "fail"; id: string; errors: string };

async function buildEntries(
  host: ContentHost,
  generation: ContentGeneration,
  rawEntries: RawEntry[],
  config: CollectionConfig,
  name: string,
): Promise<InternalCollectionEntry[]> {
  const configVersion = generation.configVersion;
  const resolveForDir = makeSchemaResolver(config.schema, host);

  const outcomes = await Promise.all(
    rawEntries.map(async (raw): Promise<EntryOutcome> => {
      const { _html, _mdxFilePath, _filePath, ...userData } = raw.data;
      const entryDir = typeof _filePath === "string" ? host.dirname(_filePath) : null;
      const schema = resolveForDir(entryDir);
      const result = await schema.safeParseAsync(userData);

      if (!result.success) {
        const errors = result.error.issues.map((i) => `  ${i.path.map(String).join(".")}: ${i.message}`).join("\n");
        return { kind: "fail", id: raw.id, errors };
      }

      if (typeof _mdxFilePath === "string") {
        const mdxPath = _mdxFilePath;
        const validatedData = result.data;
        const entry: InternalCollectionEntry = {
          id: raw.id,
          ...(raw.slug !== undefined ? { slug: raw.slug } : {}),
          collection: name,
          data: validatedData,
          body: raw.body,
          render: async (components) => {
            const renderMdx = host.renderMdx;
            if (!renderMdx) {
              throw new Error(
                `Cannot render ${mdxPath}: .mdx entries need a host that can compile and ` +
                  "import a module, and this one cannot.",
              );
            }
            // Pass `components` so bare MDX element references (e.g. a
            // `<Youtube />` with no import) resolve, mirroring Astro's
            // `<Content components={...} />`.
            let html = await renderMdx.call(host, mdxPath, components, configVersion);
            if (config.transform) {
              html = config.transform(html, validatedData);
            }
            return { html };
          },
        };
        attachSourcePath(entry, _filePath, _mdxFilePath);
        if (raw.slug !== undefined) withLegacyRender(entry, true);
        return { kind: "ok", entry };
      }

      const validatedData = result.data;
      // Pre-rendered HTML from an Astro Content Layer loader (entry.rendered)
      // is used as-is; a glob() `.md` entry has no `_html` and renders its
      // body lazily on first `render()`. Either way the result is memoized so
      // repeated renders don't re-run the markdown pipeline.
      const preRendered = typeof _html === "string" ? _html : undefined;
      // A Markdoc body is not Markdown: rendering it as such would print its tags as text.
      const markdocPath =
        preRendered === undefined && typeof _filePath === "string" && extensionOf(_filePath) === ".mdoc"
          ? _filePath
          : null;
      let renderedHtml: string | null = null;
      // As Astro's glob loader: the plugins get the raw frontmatter, and what they leave is `remarkPluginFrontmatter`.
      const pluginFrontmatter: Record<string, unknown> = { ...userData };
      let headings: MarkdownHeading[] = [];
      const entry: InternalCollectionEntry = {
        id: raw.id,
        ...(raw.slug !== undefined ? { slug: raw.slug } : {}),
        collection: name,
        data: validatedData,
        body: raw.body,
        render: async () => {
          if (markdocPath !== null) {
            throw new Error(
              `Cannot render ${markdocPath}: pletivo has no Markdoc renderer for .mdoc entries. ` +
                "Rename it to .md if it is plain Markdown, or keep .mdoc files out of the collection.",
            );
          }
          if (renderedHtml === null) {
            let html = preRendered;
            if (html === undefined) {
              const rendered = await renderMarkdownWithHeadings(raw.body, pluginFrontmatter);
              html = rendered.html;
              headings = rendered.headings;
            }
            if (config.transform) html = config.transform(html, validatedData);
            renderedHtml = html;
          }
          return { html: renderedHtml };
        },
      };
      attachSourcePath(entry, _filePath, _mdxFilePath);
      if (preRendered === undefined && markdocPath === null) {
        const renderBody = entry.render;
        markdownMetadataOf.set(entry, async () => {
          await renderBody();
          return { headings, remarkPluginFrontmatter: pluginFrontmatter };
        });
      }
      if (raw.slug !== undefined) withLegacyRender(entry, false);
      return { kind: "ok", entry };
    }),
  );

  const entries: InternalCollectionEntry[] = [];
  for (const outcome of outcomes) {
    if (outcome.kind === "fail") {
      console.error(`Validation error in ${name}/${outcome.id}:\n${outcome.errors}`);
      generation.validationFailures.push({ collection: name, id: outcome.id, errors: outcome.errors });
    } else {
      entries.push(outcome.entry);
    }
  }
  return entries;
}

export { z } from "zod";

/**
 * Re-stamp the entry with its source file path AFTER user-schema
 * validation strips it from `data`. Pletivo's incremental cache walks
 * `pathProps` looking for `_filePath` / `_mdxFilePath` markers to know
 * which content file backs each slug (since the read happens in
 * `getStaticPaths`, outside any per-slug capture scope). We attach it
 * at the entry level rather than under `data` so the user's schema
 * doesn't see it as a foreign field.
 */
function attachSourcePath(
  entry: InternalCollectionEntry,
  filePath: unknown,
  mdxFilePath: unknown,
): void {
  if (typeof filePath === "string") {
    entry._filePath = filePath;
  }
  if (typeof mdxFilePath === "string") {
    entry._mdxFilePath = mdxFilePath;
  }
}
