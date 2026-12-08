/**
 * The content config paths relative to `srcDir`, in the order the hosts look for them. Under
 * `legacy.collections`, Astro 5 reads only `content/config.*` and ignores `content.config.*`.
 */
export function contentConfigCandidates(legacyCollections: boolean): readonly string[] {
  return legacyCollections ? LEGACY_CANDIDATES : CANDIDATES;
}

const LEGACY_CANDIDATES = ["content/config.ts", "content/config.mts", "content/config.mjs", "content/config.js"];

const CANDIDATES = [
  "content.config.ts",
  "content.config.mts",
  "content.config.mjs",
  "content.config.js",
  ...LEGACY_CANDIDATES,
];
