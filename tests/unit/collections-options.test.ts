import { describe, expect, test } from "bun:test";
import type { AstroConfig } from "@pletivo/core/astro-host/types";
import { collectionsOptionsFor } from "../../packages/pletivo/src/content/collection";

function astroConfig(extra: Record<string, unknown>): AstroConfig {
  const root = new URL("file:///site/");
  return {
    root,
    srcDir: root,
    publicDir: root,
    outDir: root,
    base: "/",
    trailingSlash: "ignore",
    server: { port: 4321 },
    build: { format: "directory", client: root, server: root, assets: "_astro" },
    integrations: [],
    vite: {},
    redirects: {},
    ...extra,
  };
}

describe("collectionsOptionsFor", () => {
  test("a pletivo-native project gets no Astro semantics, so an unknown collection still fails", () => {
    expect(collectionsOptionsFor(null)).toEqual({});
    expect(collectionsOptionsFor(undefined)).toEqual({});
  });

  test("an Astro project gets them, with legacy.collections as configured", () => {
    expect(collectionsOptionsFor(astroConfig({}))).toEqual({ astro: { legacyCollections: false } });
    expect(collectionsOptionsFor(astroConfig({ legacy: {} }))).toEqual({ astro: { legacyCollections: false } });
    expect(collectionsOptionsFor(astroConfig({ legacy: { collections: true } }))).toEqual({
      astro: { legacyCollections: true },
    });
  });

  test("a legacy.collections that is not a boolean fails by name, as Astro's config schema does", () => {
    expect(() => collectionsOptionsFor(astroConfig({ legacy: { collections: "true" } }))).toThrow(
      'astro.config: legacy.collections must be a boolean, got "true"',
    );
  });
});
