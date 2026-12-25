import {
  ARTIFACT_BUILTIN_EXTERNALS,
  ISLAND_STYLESHEET_PREFIX,
  ISLANDS_BUNDLE_MODULE_PREFIX,
  TAILWIND_MODULE_PREFIX,
  TAILWIND_RUNTIME_MODULE_ID,
  TAILWIND_RUNTIME_MODULE_PREFIX,
  tailwindModuleSpecifier,
  type ModuleId,
} from "@pletivo/core/artifact";
import type { TailwindModuleRef } from "@pletivo/core/css-imports";
import { imageOutputPath } from "@pletivo/core/image";
import { md5Hex } from "@pletivo/core/md5";
import { isPackageImport, STYLESHEET_CONDITIONS, WORKER_CONDITIONS } from "@pletivo/core/package-imports";
import { SVG_WITHOUT_ROOT, svgComponentModuleSource } from "@pletivo/core/svg-component";
import type { SvgImageMetadata } from "@pletivo/runtime/svg-component";
import { FRAMEWORK_RENDERERS_UNSUPPORTED, frameworkOfFile } from "@pletivo/runtime/framework-components";
import { projectModuleId, type ArtifactResolver } from "../artifact.ts";
import type { ProjectAssetInfo, ProjectAssetsView } from "../asset-port.ts";
import { ASSETS_DIR } from "../astro-assets.ts";
import { CONTENT_MODULE_NAME, I18N_MODULE_NAME, IMAGE_MODULE_NAME, RUNTIME_MODULE_NAME } from "../generated/runtime-modules.ts";
import { HOST_ALIASES } from "../host-aliases.ts";
import { resolveSpecifier } from "../rewrite-imports.ts";
import {
  isTailwindStylesheetSpecifier,
  TailwindNotConfiguredError,
  type TailwindStylesheets,
} from "../tailwind.ts";
import { extensionOf } from "./module-kind.ts";
import { unresolvedImport, type ResolutionUse, type SourceModule } from "./source-module.ts";
import type { CompileWalk } from "./walk-state.ts";

const UNSUPPORTED_PACKAGE_ROOTS = new Set(["pletivo", "@pletivo/runtime", "@pletivo/core"]);

/**
 * Whether a path rule of the project stylesheet at `importerPath` names a file outside any
 * `node_modules`, as `pletivo prepare` refuses it. A path may climb above the project root
 * (a monorepo's hoisted `node_modules`). A bare specifier names a package.
 */
// The path as written: `prepare` resolves symlinks, so a project file linked into
// `node_modules` is a package there and not-a-package here.
function namesProjectFile(importerPath: string, specifier: string): boolean {
  const absolute = specifier.startsWith("/");
  if (!absolute && !specifier.startsWith(".")) return false;
  const segments = absolute ? [] : importerPath.split("/").slice(0, -1);
  for (const segment of specifier.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment !== "..") segments.push(segment);
    else if (segments.length > 0 && segments[segments.length - 1] !== "..") segments.pop();
    else if (!absolute) segments.push("..");
  }
  return !segments.includes("node_modules");
}

/**
 * The content API reached by relative path into pletivo's own source, as this repo's
 * fixtures import it; such a path is never in a virtual file map.
 */
const PLETIVO_CONTENT_PATH = /(?:^|\/)pletivo\/src\/content\/(?:collection|index)(?:\.ts)?$/;

/**
 * Vite's import suffixes: `?raw` and `?inline` mean the file's text, as on the Bun
 * host; `?url` means the URL of the emitted file.
 */
function importQuery(resolved: string): { file: string; kind: "text" | "url" } | null {
  const mark = resolved.indexOf("?");
  if (mark === -1) return null;
  const query = resolved.slice(mark + 1);
  const file = resolved.slice(0, mark);
  if (/(^|&)(raw|inline)(&|=|$)/.test(query)) return { file, kind: "text" };
  if (/(^|&)url(&|=|$)/.test(query)) return { file, kind: "url" };
  return null;
}

export interface ImportResolverOptions {
  artifact: ArtifactResolver;
  tailwind?: TailwindStylesheets;
  assets?: ProjectAssetsView;
}

/**
 * Decides what one specifier of one importer names, and claims the target in the walk.
 * Side effects on the walk live here because a compile cache hit still resolves.
 */
export class ImportResolver {
  readonly #walk: CompileWalk;
  readonly #options: ImportResolverOptions;
  readonly #assetInfos = new Map<string, Promise<ProjectAssetInfo | null>>();

  constructor(walk: CompileWalk, options: ImportResolverOptions) {
    this.#walk = walk;
    this.#options = options;
  }

  async resolve(importer: SourceModule, rawSpecifier: string): Promise<ResolutionUse> {
    if (importer.origin === "project") {
      const local = await this.#resolveFromProject(importer, rawSpecifier);
      if (local !== null) return local;
    }
    if (rawSpecifier.startsWith(ISLAND_STYLESHEET_PREFIX) && importer.id.startsWith(ISLANDS_BUNDLE_MODULE_PREFIX)) {
      return this.#islandStylesheet(importer, rawSpecifier);
    }

    const directAlias = HOST_ALIASES.get(rawSpecifier);
    if (directAlias !== undefined) return this.#externalUse(importer, rawSpecifier, rawSpecifier);

    // Before the artifact: Tailwind compiles against the host-embedded stylesheets, and a
    // vendored copy of another version would leave its import unmatched by any of them.
    const tailwindImport = importer.kind === "css" && isTailwindStylesheetSpecifier(rawSpecifier);
    const embedded = tailwindImport ? this.#embeddedTailwind(rawSpecifier) : null;
    if (embedded !== null) return moduleResolution(embedded);

    const frozen = this.#options.artifact.resolve(importer.id, rawSpecifier);
    if (frozen !== null) {
      if (frozen.kind === "external") {
        return this.#externalUse(importer, rawSpecifier, frozen.specifier);
      }
      return moduleResolution(this.#walk.artifactModule(frozen.id));
    }

    if (tailwindImport) throw new TailwindNotConfiguredError(importer.id);

    if (UNSUPPORTED_PACKAGE_ROOTS.has(rawSpecifier)) {
      throw unresolvedImport(importer, rawSpecifier, "unsupported-package-root", "unsupported package root export");
    }
    throw unresolvedImport(
      importer,
      rawSpecifier,
      "missing",
      "no project file, Artifact V2 resolution, or supported host alias answers it",
    );
  }

  /**
   * The bundled module a stylesheet's `@plugin` or `@config` rule names. Only prepare
   * writes one, so a rule it did not see (a stylesheet added since) is missing; the error
   * names the rule's resolution specifier, `@plugin x`, which the next artifact answers.
   * A project stylesheet's rule naming a project file outside any `node_modules` is one no
   * prepare answers. The rule also needs the artifact's Tailwind, which the isolate runs it in:
   * none is `missing`, one made for another contract is a pletivo this host cannot run.
   */
  resolveTailwindModule(importer: SourceModule, ref: TailwindModuleRef): ModuleId {
    const specifier = tailwindModuleSpecifier(ref.hint, ref.specifier);
    const frozen = this.#options.artifact.resolve(importer.id, specifier);
    if (frozen === null || frozen.kind !== "module" || !frozen.id.startsWith(TAILWIND_MODULE_PREFIX)) {
      if (importer.id.startsWith("project:") && namesProjectFile(importer.id.slice("project:".length), ref.specifier)) {
        throw unresolvedImport(
          importer,
          specifier,
          "tailwind-module-not-a-package",
          "the Workers host loads Tailwind plugins and configs only from installed packages",
        );
      }
      throw unresolvedImport(
        importer,
        specifier,
        "missing",
        "the artifact has no bundled module for this rule, which is newer than its `pletivo prepare`",
      );
    }
    if (this.#options.artifact.module(frozen.id) === null) {
      throw unresolvedImport(importer, specifier, "missing", "the bundled Tailwind module is not in the artifact");
    }
    if (this.#options.artifact.module(TAILWIND_RUNTIME_MODULE_ID) === null) {
      const other = this.#options.artifact.modules().find((module) => module.id.startsWith(TAILWIND_RUNTIME_MODULE_PREFIX));
      if (other !== undefined) {
        throw unresolvedImport(
          importer,
          specifier,
          "tailwind-runtime-unsupported",
          `the artifact's Tailwind is ${JSON.stringify(other.id)} and this host runs ${JSON.stringify(TAILWIND_RUNTIME_MODULE_ID)}: ` +
            "prepare the project with a pletivo released together with this host",
        );
      }
      throw unresolvedImport(
        importer,
        specifier,
        "missing",
        `the artifact has no ${JSON.stringify(TAILWIND_RUNTIME_MODULE_ID)} module, the Tailwind this rule compiles with: ` +
          "it was prepared by a pletivo that does not write one",
      );
    }
    return frozen.id;
  }

  /** The one way a carried module reaches a project file: a framework component's stylesheet, which stays live. */
  #islandStylesheet(importer: SourceModule, rawSpecifier: string): ResolutionUse {
    const target = this.#walk.islandStylesheet(rawSpecifier.slice(ISLAND_STYLESHEET_PREFIX.length));
    if (target === null) {
      throw unresolvedImport(
        importer,
        rawSpecifier,
        "missing",
        "a framework component imports this stylesheet and the project has no such CSS file; re-run `pletivo prepare`",
      );
    }
    return moduleResolution(target);
  }

  #embeddedTailwind(specifier: string): SourceModule | null {
    const { tailwind } = this.#options;
    if (tailwind === undefined || !isTailwindStylesheetSpecifier(specifier)) return null;
    return this.#walk.hostStylesheet(specifier, tailwind[specifier]);
  }

  /** What only a project importer can reach: its query imports, files, images and the content path. */
  async #resolveFromProject(
    importer: SourceModule,
    rawSpecifier: string,
  ): Promise<ResolutionUse | null> {
    // A `#…` import of another package is the artifact's to answer, by the specifier as written.
    const resolved = isPackageImport(rawSpecifier)
      ? this.#walk.projectPackageImport(importer.compilePath, rawSpecifier, importer.kind === "css" ? STYLESHEET_CONDITIONS : WORKER_CONDITIONS)
      : resolveSpecifier(importer.compilePath, rawSpecifier);
    if (resolved === null) return null;

    const query = importQuery(resolved);
    if (query !== null) {
      const target = this.#walk.resolveProjectFile(query.file);
      const source = target === null ? undefined : this.#walk.readProjectFile(target);
      if (target === null || source === undefined) {
        throw unresolvedImport(importer, rawSpecifier, "query-target-not-found", "query target does not exist");
      }
      const value = query.kind === "text" ? source : urlAssetHref(target, source, this.#walk.urlAssets);
      const code = `export default ${JSON.stringify(value)};\n`;
      return moduleResolution(
        this.#walk.generatedModule(`generated:query:${projectModuleId(target)}:${query.kind}`, code),
      );
    }

    // Before project modules: an SVG is also a text file, yet importing one without a
    // query means its metadata, as with any image, on a component rendering it inline.
    if (isImageSource(resolved)) {
      const info = await this.#readAssetInfo(resolved);
      if (info === null) {
        throw unresolvedImport(
          importer,
          rawSpecifier,
          "image-metadata-unavailable",
          "the image metadata is missing or unreadable",
        );
      }
      const svgSource = info.format === "svg" ? this.#walk.readProjectFile(resolved) : null;
      if (svgSource === undefined) {
        throw unresolvedImport(importer, rawSpecifier, "image-metadata-unavailable", "the SVG source is missing");
      }
      const code = svgSource === null ? imageModule(resolved, info) : svgComponentModule(resolved, info, svgSource);
      if (code === null) throw unresolvedImport(importer, rawSpecifier, "image-metadata-unavailable", SVG_WITHOUT_ROOT);
      this.#walk.usesImages = true;
      return moduleResolution(this.#walk.generatedModule(`generated:image:${projectModuleId(resolved)}`, code));
    }

    const local = this.#walk.resolveProjectFile(resolved);
    if (local !== null) {
      // Before the file's own compile: its framework's compiler claimed it at prepare.
      const component = this.#walk.islandComponent(local);
      if (component !== null) return moduleResolution(component);
      const target = this.#walk.projectModule(local);
      if (target === null) {
        const framework = frameworkOfFile(local);
        throw unresolvedImport(
          importer,
          rawSpecifier,
          "unsupported-target-kind",
          framework === null
            ? "the target kind is unsupported"
            : `pletivo cannot render ${framework} components: ${local}. ${FRAMEWORK_RENDERERS_UNSUPPORTED}`,
        );
      }
      return moduleResolution(target);
    }

    if (PLETIVO_CONTENT_PATH.test(resolved)) {
      return this.#externalUse(importer, rawSpecifier, "pletivo/content");
    }
    return null;
  }

  #externalUse(importer: SourceModule, rawSpecifier: string, external: string): ResolutionUse {
    // Only an artifact resolution names one; the isolate imports it as written.
    if (ARTIFACT_BUILTIN_EXTERNALS.has(external)) return { kind: "external", specifier: external, rewritten: external };
    this.#walk.usesHostModules = true;
    const alias = HOST_ALIASES.get(external);
    if (alias === undefined) {
      throw unresolvedImport(
        importer,
        rawSpecifier,
        "unsupported-host-external",
        `unsupported host external ${JSON.stringify(external)}`,
      );
    }
    if (alias.kind === "content") {
      this.#walk.useContent();
      return externalResolution(external, CONTENT_MODULE_NAME);
    }
    if (alias.kind === "markdown") {
      this.#walk.usesMarkdown = true;
      return externalResolution(external, CONTENT_MODULE_NAME);
    }
    if (alias.kind === "assets") {
      this.#walk.usesImages = true;
      this.#walk.addAssetSources();
      const target = this.#walk.projectModule(`${ASSETS_DIR}/index.ts`);
      if (target === null) {
        throw unresolvedImport(importer, rawSpecifier, "asset-entry-not-generated", "generated asset entry is missing");
      }
      return moduleResolution(target);
    }
    if (alias.kind === "image") {
      this.#walk.usesImages = true;
      return externalResolution(external, IMAGE_MODULE_NAME);
    }
    if (alias.kind === "i18n") {
      this.#walk.usesI18n = true;
      return externalResolution(external, I18N_MODULE_NAME);
    }
    return externalResolution(external, alias.executionName);
  }

  /** Every binary asset of the project, for `import.meta.glob`; text files are the walk's. */
  assetSources(): Iterable<string> {
    return this.#options.assets?.sources() ?? [];
  }

  #readAssetInfo(source: string): Promise<ProjectAssetInfo | null> {
    let pending = this.#assetInfos.get(source);
    if (pending === undefined) {
      const { assets } = this.#options;
      pending = assets === undefined ? Promise.resolve(null) : Promise.resolve(assets.info(source));
      this.#assetInfos.set(source, pending);
    }
    return pending;
  }
}

function moduleResolution(module: SourceModule): ResolutionUse {
  return { kind: "module", module, rewritten: `./${module.executionName}` };
}

function externalResolution(specifier: string, executionName: string): ResolutionUse {
  return { kind: "external", specifier, rewritten: `./${executionName}` };
}

/** The URL a `?url` import resolves to, registering the file; matches the Bun host's `url-asset.ts`. */
function urlAssetHref(
  file: string,
  source: string,
  urlAssets: Map<string, string>,
): string {
  const slash = file.lastIndexOf("/");
  const name = file.slice(slash + 1);
  const dot = name.lastIndexOf(".");
  const base = dot === -1 ? name : name.slice(0, dot);
  const extension = dot === -1 ? "" : name.slice(dot);
  const href = `/_astro/${base}.${md5Hex(source).slice(0, 8)}${extension}`;
  urlAssets.set(href, source);
  return href;
}

const IMAGE_SOURCE_EXTENSIONS = new Set([
  ".avif",
  ".gif",
  ".jpeg",
  ".jpg",
  ".png",
  ".svg",
  ".webp",
]);

function isImageSource(file: string): boolean {
  return IMAGE_SOURCE_EXTENSIONS.has(extensionOf(file));
}

/** The metadata an image module exposes; the Bun host's loader computes the same. */
function imageMetadata(file: string, info: ProjectAssetInfo): SvgImageMetadata {
  return {
    src: `/${imageOutputPath(file, info.hash)}`,
    width: info.width,
    height: info.height,
    format: info.format,
  };
}

/** An imported SVG: a component rendering itself inline, as the Bun host's loader emits it. */
function svgComponentModule(file: string, info: ProjectAssetInfo, contents: string): string | null {
  return svgComponentModuleSource({
    runtimeSpecifier: `./${RUNTIME_MODULE_NAME}`,
    meta: imageMetadata(file, info),
    fsPath: file,
    contents,
  });
}

/**
 * One image's module, as the Bun host's loader emits it. `fsPath` is the file-map key
 * `getImage()` checks for; non-enumerable so `JSON.stringify` does not leak it.
 */
function imageModule(file: string, info: ProjectAssetInfo): string {
  return (
    `const meta = ${JSON.stringify(imageMetadata(file, info))};\n` +
    `Object.defineProperty(meta, "fsPath", { value: ${JSON.stringify(file)}, enumerable: false });\n` +
    "export default meta;\n"
  );
}
