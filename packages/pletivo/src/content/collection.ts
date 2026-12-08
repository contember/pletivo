/**
 * The Bun host's half of content collections.
 *
 * Everything that is the same on any host — schemas, the store, the loader
 * protocol, `getCollection`, `render`, `reference` — lives in
 * `@pletivo/core/content/collection`. What is left here is the part that needs a
 * machine: `Bun.Glob` to enumerate, `Bun.file` to read, a dynamic `import()` to
 * execute `content.config.*` and `.mdx` bodies, and the image probe. It is
 * owned by one runtime instance for the Bun process. Build and dev enter that
 * runtime around their coherent lifecycle, so every page sees the same intentional
 * cache without making it process-global.
 */

import path from "path";
import fs from "fs";
import { pathToFileURL } from "url";
import { Glob } from "bun";
import { z } from "zod";
import type { AstroConfig } from "@pletivo/core/astro-host/types";
import {
  createContentRuntime,
  imageSchemaFor,
  runWithContentRuntime,
  type CollectionsOptions,
  type ContentHost,
  type ContentScan,
} from "@pletivo/core/content/collection";
import {
  imageUrlFor,
  makeImageMetadata,
  probeAndRegisterImage,
  type ImageMetadata,
} from "../image";
import { recordRuntimeDep } from "../incremental/dep-tracker";

/** Relative to `srcDir`, in the order Astro looks for them. */
export const CONTENT_CONFIG_CANDIDATES = [
  "content.config.ts",
  "content.config.mts",
  "content.config.mjs",
  "content.config.js",
  "content/config.ts",
  "content/config.mts",
  "content/config.mjs",
  "content/config.js",
];

async function findContentConfigPath(projectRoot: string, srcDir: string): Promise<string | null> {
  for (const candidate of CONTENT_CONFIG_CANDIDATES) {
    const configPath = path.join(projectRoot, srcDir, candidate);
    if (await Bun.file(configPath).exists()) return configPath;
  }
  return null;
}

/**
 * The Bun host's half of `image()`: a path becomes bytes by opening the file.
 *
 * Everything a schema author can get wrong is decided by `imageSchemaWith` in
 * `@pletivo/core`, so both hosts refuse the same frontmatter with the same words.
 */
async function resolveImage(dir: string, relPath: string): Promise<ImageMetadata> {
  const fsPath = path.resolve(dir, relPath);
  try {
    const probe = await probeAndRegisterImage(fsPath);
    return makeImageMetadata({
      src: imageUrlFor(fsPath, probe.outputPath),
      width: probe.width,
      height: probe.height,
      format: probe.format,
      fsPath,
    });
  } catch (e) {
    const notFound = e instanceof Error && "code" in e && e.code === "ENOENT";
    throw new Error(
      notFound
        ? `image not found: ${relPath} (resolved to ${fsPath})`
        : `could not read image ${relPath}: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
}

function makeImageSchema(entryDir: string | null): z.ZodType<ImageMetadata, unknown> {
  return imageSchemaFor(entryDir, resolveImage);
}

const bunContentHost: ContentHost = {
  async scan(projectRoot: string, base: string, pattern: string): Promise<ContentScan> {
    const dir = path.resolve(projectRoot, base);
    const root = { root: dir, rootUrl: pathToFileURL(dir + path.sep) };
    if (!fs.existsSync(dir)) return { ...root, files: [] };

    // Sort the scan. `Bun.Glob.scan()` yields in filesystem order, which on
    // ext4 is a per-volume filename hash — so an unsorted `getCollection()`
    // returns entries in a different order on a different machine, and any
    // page listing a collection renders differently. Sorting also lets a
    // second runtime enumerating from a virtual file map agree with Bun.
    const files: string[] = [];
    for await (const file of new Glob(pattern).scan(dir)) files.push(file);
    files.sort();

    return { ...root, files: files.map((entry) => ({ entry, path: path.join(dir, entry) })) };
  },

  readFile: (filePath) => Bun.file(filePath).text(),

  dirname: (filePath) => path.dirname(filePath),

  resolveDir: (projectRoot, base) => path.resolve(projectRoot, base),

  async loadConfig(projectRoot, version, srcDir) {
    const configPath = await findContentConfigPath(projectRoot, srcDir);
    if (!configPath) return {};
    const mod = await import(configPath + `?v=${version}`);
    return mod.collections || {};
  },

  recordDep: recordRuntimeDep,

  image: makeImageSchema,

  resolveImage,

  async renderMdx(filePath, components, version) {
    const mod = await import(filePath + `?v=${version}`);
    let rendered = mod.default(components ? { components } : {});
    if (rendered instanceof Promise) rendered = await rendered;
    return typeof rendered === "object" && rendered !== null && "__html" in rendered
      ? (rendered as { __html: string }).__html
      : String(rendered);
  },

  async loaderConfig() {
    // Provide Astro config if host is available.
    try {
      const { getHost } = await import("../astro-host");
      const host = getHost();
      if (host) return host.config as unknown as Record<string, unknown>;
    } catch {
      // No astro host — config stays empty
    }
    return {};
  },
};

const bunContentRuntime = createContentRuntime(bunContentHost);

/** Enter the Bun host's single content lifecycle. */
export function runWithBunContentRuntime<T>(fn: () => T): T {
  return runWithContentRuntime(bunContentRuntime, fn);
}

/** What an Astro project's config (null for a pletivo-native project) tells `initCollections`. */
export function collectionsOptionsFor(config: AstroConfig | null | undefined): CollectionsOptions {
  if (!config) return {};
  const legacy = config.legacy;
  const flag = typeof legacy === "object" && legacy !== null ? Reflect.get(legacy, "collections") : undefined;
  // Astro's config schema rejects anything but a boolean; reading it as false would hide the typo.
  if (flag !== undefined && typeof flag !== "boolean") {
    throw new Error(`astro.config: legacy.collections must be a boolean, got ${JSON.stringify(flag)}`);
  }
  return { astro: { legacyCollections: flag === true } };
}

export * from "@pletivo/core/content/collection";
