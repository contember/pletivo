import { is } from "@astrojs/compiler/utils";
import type { Node } from "@astrojs/compiler/types";
import type { ScopedStyleStrategy } from "@pletivo/core/astro-host/scoped-style";
import type { ArtifactTrailingSlash } from "@pletivo/core/artifact";
import { normalizeRootRelativeFilename } from "@pletivo/core/astro-host/compile-options";
import { stylesInlineImports } from "@pletivo/core/css-imports";
import { inlineCssImports } from "@pletivo/core/css-inline-imports";
import { extractImportMetaGlobs, ImportMetaGlobError, rewriteAstroGlobs } from "@pletivo/core/import-meta-glob";
import { markdownModule } from "@pletivo/core/content/markdown-module";
import { foreignJsxMessage, frameworkOfJsxImportSource, jsxImportSourcePragma } from "@pletivo/core/framework-jsx";
import { isPackageImport, STYLESHEET_CONDITIONS } from "@pletivo/core/package-imports";
import { FRAMEWORK_RENDERERS_UNSUPPORTED } from "@pletivo/runtime/framework-components";
import type { AstroCompiler, PreprocessedStyles } from "../astro-compiler.ts";
import type { CompileCache, CompiledFile } from "../compile-cache.ts";
import { IMPORT_META_ENV_GLOBAL } from "../env.ts";
import type { ProjectFiles } from "../project-store.ts";
import { collectImports, resolveSpecifier } from "../rewrite-imports.ts";
import { stripTypes, TranspileError } from "../transpile.ts";
import { COMPILED, type ModuleKind } from "./module-kind.ts";
import { packageImportInFiles } from "./resolve-in-files.ts";
import { MARKDOWN_SPECIFIER } from "../host-aliases.ts";
import { UnsupportedFileError, type SourceModule } from "./source-module.ts";
import type { AstroStyles, MdxCompiler, StyleBlock } from "./types.ts";

/** The compile options a project sets; all are part of a cached file's identity. */
export interface AstroCompileOptions {
  /** See `ProjectOptions.annotateSourceFile`. */
  annotateSourceFile: boolean;
  /** The artifact's `config.scopedStyleStrategy`; absent leaves the compiler's default. */
  scopedStyleStrategy: ScopedStyleStrategy | undefined;
  /** The artifact's `config.compressHTML`, passed as `compact`; absent leaves the compiler's default. */
  compressHTML: boolean | undefined;
  /** The artifact's `config.trailingSlash`, which a `.md` page's `url` follows; absent is `"ignore"`. */
  trailingSlash?: ArtifactTrailingSlash;
  /** What `.mdx` compiles with. */
  mdx?: MdxCompiler;
}

/**
 * One module's compile, from the cache when it holds this exact source and kind, and the
 * stylesheets its `<style>` blocks `@import` from `files` are unchanged.
 * Cached only after a full compile, so a failure never poisons an entry.
 */
export async function compileCached(
  module: SourceModule,
  compiler: AstroCompiler,
  cache: CompileCache | undefined,
  options: AstroCompileOptions,
  files: ProjectFiles,
): Promise<CompiledFile> {
  // Only the Astro compiler reads these; any other kind compiles the same either way.
  const astro = module.kind === "astro";
  const annotate = options.annotateSourceFile && astro;
  const scopedStyleStrategy = astro ? options.scopedStyleStrategy : undefined;
  // A `.md` page renders as Astro's when the project is one, which `compressHTML` marks.
  const compressHTML = astro || module.kind === "md" ? options.compressHTML : undefined;
  const trailingSlash = module.kind === "md" ? options.trailingSlash : undefined;
  const mdx = module.kind === "mdx" ? mdxCompiler(module, options.mdx) : null;
  const mdxIdentity = mdx === null ? undefined : await mdx.identity();
  const held = await cache?.get(module.compilePath);
  if (
    held !== undefined &&
    held.source === module.source &&
    held.kind === module.kind &&
    held.annotated === annotate &&
    held.scopedStyleStrategy === scopedStyleStrategy &&
    held.compressHTML === compressHTML &&
    held.trailingSlash === trailingSlash &&
    held.mdx === mdxIdentity &&
    Object.entries(held.styleImports).every(([file, text]) => (files.get(file) ?? null) === text)
  ) {
    return held;
  }
  const entry = mdx === null
    ? await compileFile(module, compiler, { annotateSourceFile: annotate, scopedStyleStrategy, compressHTML, trailingSlash }, files)
    : await compileMdx(module, mdx);
  // Two compiles of one file can both miss an async store and both set; the source check keeps either entry correct.
  await cache?.set(module.compilePath, entry);
  return entry;
}

function mdxCompiler(module: SourceModule, mdx: MdxCompiler | undefined): MdxCompiler {
  if (mdx === undefined) throw new UnsupportedFileError(module.compilePath, "this compile has no MDX compiler");
  return mdx;
}

/** An `.mdx` module, compiled where the project's remark and rehype plugins run. */
async function compileMdx(module: SourceModule, mdx: MdxCompiler): Promise<CompiledFile> {
  const { source, compilePath, kind } = module;
  const compiled = await mdx.compile(compilePath, source);
  const identity = await mdx.identity();
  return { ...fileEntry(source, compiled.code, null, kind, [], compilePath), mdx: identity, componentPaths: compiled.componentPaths };
}

/**
 * What depends only on the file's path, bytes, the compiler and its options;
 * the file set's part is `linkModule`.
 */
async function compileFile(
  module: SourceModule,
  compiler: AstroCompiler,
  { annotateSourceFile, scopedStyleStrategy, compressHTML, trailingSlash }: AstroCompileOptions,
  files: ProjectFiles,
): Promise<CompiledFile> {
  const { source, compilePath, kind } = module;
  if (kind === "js") return fileEntry(source, source, null, kind, [], compilePath);
  if (kind === "json") {
    let value: unknown;
    try {
      value = JSON.parse(source);
    } catch (error) {
      throw new UnsupportedFileError(
        compilePath,
        `invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return fileEntry(source, `export default ${JSON.stringify(value)};\n`, null, kind, [], compilePath);
  }
  if (kind === "md") {
    const code = compileMarkdown(source, compilePath, trailingSlash, compressHTML !== undefined);
    return { ...fileEntry(source, code, null, kind, [], compilePath), trailingSlash, compressHTML };
  }
  if (kind === "tsx" || kind === "jsx") assertPletivoJsx(source, compilePath);
  if (kind === "ts" || kind === "tsx" || kind === "jsx") {
    return fileEntry(
      source,
      transpile(source, { file: compilePath, jsx: kind === "tsx" || kind === "jsx" }),
      null,
      kind,
      [],
      compilePath,
    );
  }

  // A package component's `<style>` keeps its `@import`s: its files are not keyed by `compilePath`.
  const styles = module.origin === "project"
    ? await preprocessStyles(source, compilePath, compiler, files)
    : { preprocessed: {}, imports: {} };
  const result = await compiler.transform(source, {
    filename: compilePath,
    // `compressHTML` is present exactly for an Astro project, the only kind the Bun host normalizes.
    normalizedFilename: compressHTML === undefined ? undefined : normalizeRootRelativeFilename(compilePath),
    compact: compressHTML,
    internalURL: "pletivo/astro-shim",
    sourcemap: false,
    resolvePath: async (specifier) => specifier,
    // `data-astro-source-file` / `-loc` on every element, for a visual editor.
    annotateSourceFile,
    scopedStyleStrategy,
    preprocessedStyles: styles.preprocessed,
  });
  const errors = (result.diagnostics ?? []).filter((diagnostic) => diagnostic.severity === 1);
  if (errors.length > 0) {
    throw new UnsupportedFileError(
      compilePath,
      `the Astro compiler reported\n${errors.map((error) => `  ${error.text}`).join("\n")}`,
    );
  }

  let declared: AstroStyles | null = null;
  if (result.css.length > 0) {
    const blocks = await classifyStyles(result.css, source, compiler);
    if (blocks.length > 0) declared = { scope: result.scope, blocks };
  }

  // Types out before the graph is read: `import type` is not an edge, and with
  // `keepUnusedImports` nothing else in the prologue moves.
  return {
    ...fileEntry(
      source,
      transpile(stripStyleImports(result.code), { file: compilePath }),
      declared,
      kind,
      result.scripts.map((script) => (script.type === "inline" ? script.code : null)),
      compilePath,
    ),
    annotated: annotateSourceFile,
    scopedStyleStrategy,
    compressHTML,
    styleImports: styles.imports,
  };
}

/**
 * Each plain-CSS `<style>` body with its `@import`s of project files inlined, as Astro's
 * `preprocessStyle` does through Vite, so the compiler scopes the imported rules too.
 * A relative specifier, or a bare one naming a file next to the importer as Vite tries
 * first, or a `#…` one `package.json` maps to a file; anything else stays as written.
 * Every file looked for is recorded, found or not.
 */
async function preprocessStyles(
  source: string,
  compilePath: string,
  compiler: AstroCompiler,
  files: ProjectFiles,
): Promise<{ preprocessed: PreprocessedStyles; imports: Record<string, string | null> }> {
  const preprocessed: Record<string, string> = {};
  const imports: Record<string, string | null> = {};
  if (!source.includes("@import")) return { preprocessed, imports };
  const bodies: string[] = [];
  const visit = (node: Node): void => {
    if (is.element(node) && node.name === "style") {
      const lang = node.attributes.find((attribute) => attribute.name === "lang")?.value;
      if (stylesInlineImports(lang)) bodies.push(node.children.filter(is.text).map((child) => child.value).join(""));
      return;
    }
    if (is.parent(node)) for (const child of node.children) visit(child);
  };
  visit((await compiler.parse(source)).ast);
  // Every `package.json` a `#…` import looked at is recorded too: its edit can name another file.
  const manifests = {
    get(file: string): string | undefined {
      const text = files.get(file);
      imports[file] = text ?? null;
      return text;
    },
  };
  const host = {
    // The file next to the importer, or that name plus `.css`, as Vite's CSS resolver tries first.
    resolve: async (specifier: string, importer: string) => {
      if (specifier.startsWith("/")) return null;
      const local = isPackageImport(specifier)
        ? packageImportInFiles(importer, specifier, STYLESHEET_CONDITIONS, manifests)
        : resolveSpecifier(importer, specifier.startsWith(".") ? specifier : `./${specifier}`);
      if (local === null) return null;
      const candidates = local.endsWith(".css") ? [local] : [local, `${local}.css`];
      const found = candidates.find((candidate) => files.has(candidate));
      if (found !== undefined) return found;
      // Recorded absent: the entry is stale once one appears.
      for (const candidate of candidates) imports[candidate] = null;
      return null;
    },
    read: async (file: string) => {
      const text = files.get(file) ?? null;
      imports[file] = text;
      return text;
    },
  };
  for (const body of bodies) {
    const inlined = await inlineCssImports(body, compilePath, host);
    if (inlined.css !== body) preprocessed[body] = inlined.css;
  }
  return { preprocessed, imports };
}

/**
 * Pair each `result.css[]` entry with its `<style>` block to tell `is:global` apart.
 * Read off the source, not the compiled CSS: a scoped block of only `body`/`html`/`:root`
 * rules compiles unscoped yet is not global.
 */
async function classifyStyles(
  css: string[],
  source: string,
  compiler: AstroCompiler,
): Promise<StyleBlock[]> {
  const { ast } = await compiler.parse(source);
  const blocks: StyleBlock[] = [];
  let index = 0;

  const visit = (node: Node): void => {
    if (is.element(node) && node.name === "style") {
      // The compiler drops empty blocks; skip them too or the pairing slips by one.
      const text = node.children.filter(is.text).map((child) => child.value).join("");
      if (text.replace(/\/\*[\s\S]*?\*\//g, "").trim().length === 0) return;
      if (index >= css.length) {
        throw new Error(
          "[pletivo-workers] more non-empty <style> blocks than css entries " +
            `(${css.length}); the @astrojs/compiler output contract may have changed`,
        );
      }
      blocks.push({
        global: node.attributes.some((attribute) => attribute.name === "is:global"),
        css: css[index++],
      });
      return;
    }
    if (is.parent(node)) for (const child of node.children) visit(child);
  };
  visit(ast);

  if (index !== css.length) {
    throw new Error(
      `[pletivo-workers] ${index} non-empty <style> block(s) but ${css.length} css entries; ` +
        "the @astrojs/compiler output contract may have changed",
    );
  }
  return blocks;
}

/** Drops the compiler's per-`<style>` `?astro&type=style` imports; the CSS is already in `result.css`. */
function stripStyleImports(code: string): string {
  return code.replace(/import\s+['"][^'"]*\?astro&type=style[^'"]*['"];?/g, "");
}

/**
 * `import.meta.env`, which a Loader module cannot be given, substituted with a global
 * so a rotated secret does not recompile. Textual: it rewrites inside strings too.
 */
const IMPORT_META_ENV = /\bimport\s*\.\s*meta\s*\.\s*env\b/g;

function substituteImportMetaEnv(code: string): { code: string; used: boolean } {
  if (!IMPORT_META_ENV.test(code)) return { code, used: false };
  IMPORT_META_ENV.lastIndex = 0;
  return { code: code.replace(IMPORT_META_ENV, `globalThis.${IMPORT_META_ENV_GLOBAL}`), used: true };
}

/**
 * One cache entry. Specifiers and `astro:env` names are read off `text`, the JavaScript
 * before `import.meta.env` substitution, which must not see the rewrite. `import.meta.glob`
 * calls go first: their imports depend on the file set, so linking adds them.
 */
function fileEntry(
  source: string,
  compiled: string,
  styles: AstroStyles | null,
  kind: ModuleKind,
  scripts: readonly (string | null)[],
  file: string,
): CompiledFile {
  const { code: text, globs } = importMetaGlobs(kind === "astro" ? rewriteAstroGlobs(compiled, file) : compiled, file);
  const substituted = substituteImportMetaEnv(text);
  const { specifiers, importedNames } = collectImports(text);
  return {
    source,
    kind,
    code: substituted.code === source ? null : substituted.code,
    importMetaEnv: substituted.used,
    specifiers,
    // Carried per file so a cache hit keeps them: a dropped `astro:env` export stops the isolate.
    envNames: importedNames.size === 0 ? null : importedNames,
    styles,
    scripts,
    annotated: false,
    scopedStyleStrategy: undefined,
    compressHTML: undefined,
    trailingSlash: undefined,
    globs,
    mdx: undefined,
    componentPaths: [],
    styleImports: {},
  };
}

function importMetaGlobs(code: string, file: string): ReturnType<typeof extractImportMetaGlobs> {
  try {
    return extractImportMetaGlobs(code, file);
  } catch (error) {
    if (error instanceof ImportMetaGlobError) throw new UnsupportedFileError(error.file, error.reason);
    throw error;
  }
}

/**
 * A `.md` file as the module the Bun host loads; its Markdown renders in the isolate,
 * where the project's plugins run. Paths are project paths: the root is `""`, `base` is `/`.
 */
function compileMarkdown(source: string, file: string, trailingSlash: ArtifactTrailingSlash | undefined, astro: boolean): string {
  try {
    return markdownModule({
      source,
      file,
      label: file,
      root: "",
      base: "/",
      trailingSlash,
      astro,
      runtime: "pletivo/astro-shim",
      markdown: MARKDOWN_SPECIFIER,
    });
  } catch (error) {
    throw new UnsupportedFileError(file, error instanceof Error ? error.message : String(error));
  }
}

/** `stripTypes`, reported as an unsupported file; for `.astro` the position is in the compiled output. */
function transpile(code: string, options: { file: string; jsx?: boolean }): string {
  try {
    return stripTypes(code, options);
  } catch (error) {
    if (!(error instanceof TranspileError)) throw error;
    const detail = error.cause instanceof Error ? error.cause.message : String(error.cause);
    const where = options.file.endsWith(COMPILED)
      ? " (position is in the compiled output, not the .astro source)"
      : "";
    throw new UnsupportedFileError(options.file, detail + where);
  }
}

/**
 * Sucrase compiles every JSX file for pletivo's runtime, so a pragma naming another
 * framework is refused here as the Bun host refuses it. A tsconfig's
 * `jsxImportSource` is not read: its `extends` chain reaches into `node_modules`.
 */
function assertPletivoJsx(source: string, file: string): void {
  const pragma = jsxImportSourcePragma(source);
  if (pragma.kind !== "leading") return;
  const framework = frameworkOfJsxImportSource(pragma.importSource);
  if (framework === null) return;
  throw new UnsupportedFileError(
    file,
    `${foreignJsxMessage(framework, file, pragma.importSource, "its @jsxImportSource pragma")}. ${FRAMEWORK_RENDERERS_UNSUPPORTED}`,
  );
}
