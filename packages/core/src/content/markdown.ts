/**
 * Markdown rendering for `.md` content, built on the unified/remark pipeline
 * so user-configured remark/rehype plugins actually run (Astro parity):
 *
 *   remark-parse → [remark-gfm] → remarkPlugins → remark-rehype
 *     → heading-id slugs → rehypePlugins → rehype-raw → rehype-stringify
 *
 * Plugins come from the Astro config's top-level `markdown` options and are
 * installed once via `configureMarkdown()` (see dev.ts / build.ts) before any
 * `.md` is rendered. `.mdx` is handled separately by mdx-plugin.ts.
 */

import yaml from "js-yaml";
import { splitFrontmatter } from "./frontmatter";
import { assertBoundedAliases } from "./yaml-expansion";
import { rehypeMdxHeadingIds, type MarkdownHeading, type MdxHeadingIdsOptions } from "./mdx-heading-ids";
import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import remarkRehype from "remark-rehype";
import rehypeRaw from "rehype-raw";
import rehypeStringify from "rehype-stringify";
import type { CompileOptions } from "@mdx-js/mdx";

export { splitFrontmatter } from "./frontmatter";

// `unified`'s `PluggableList` — derived from the published `CompileOptions`
// (the bare `unified` specifier isn't directly resolvable here; see config.ts).
type PluggableList = NonNullable<CompileOptions["remarkPlugins"]>;

export interface ParsedMarkdown {
  frontmatter: Record<string, unknown>;
  body: string;
  html: string;
}

export interface MarkdownOptions {
  remarkPlugins?: PluggableList;
  rehypePlugins?: PluggableList;
  /** Options forwarded to `remark-rehype` (e.g. `allowDangerousHtml`). */
  remarkRehype?: Record<string, unknown>;
  /** GitHub Flavored Markdown — on by default, matching Astro. */
  gfm?: boolean;
  /** Run right after `remark-rehype`, where Astro runs its syntax highlighter. */
  afterRemarkRehype?: PluggableList;
  /**
   * Astro's heading ids: github-slugger slugs, given after the user's rehype plugins. Absent:
   * pletivo's own slugs, given before them, which a pletivo-native site's anchors rely on.
   */
  astroHeadingIds?: Pick<MdxHeadingIdsOptions, "experimentalHeadingIdCompat">;
}

let markdownOptions: MarkdownOptions = {};

/** Install the markdown plugin set used by `parseMarkdown`. */
export function configureMarkdown(options: MarkdownOptions): void {
  markdownOptions = options;
}

/** The keys of an Astro `markdown` config that pletivo renders with. */
export interface AstroMarkdownSettings {
  remarkPlugins?: PluggableList;
  rehypePlugins?: PluggableList;
  remarkRehype?: Record<string, unknown>;
  gfm?: boolean;
}

export interface AstroMarkdownConfig extends AstroMarkdownSettings {
  /** Astro 7: `unified({...})` from `@astrojs/markdown-remark` carries its settings in `options`. */
  processor?: { name: string; options?: AstroMarkdownSettings };
  /** Unparsed: MDX parses them as Astro's schema does (`mdx-syntax-highlight.ts`). */
  syntaxHighlight?: unknown;
  shikiConfig?: unknown;
}

/**
 * What Astro 7 renders `.md`/`.mdx` with: a `unified()` processor's plugins, then the deprecated top-level ones,
 * whose `remarkRehype` keys override the processor's. Under another processor Astro skips the top level;
 * pletivo keeps rendering it, as it did before processors existed.
 */
export function astroMarkdownSettings(
  astroConfig?: { markdown?: AstroMarkdownConfig; [key: string]: unknown } | null,
): AstroMarkdownSettings | undefined {
  const md = astroConfig?.markdown;
  const unified = md?.processor?.name === "unified" ? md.processor.options : undefined;
  if (!md || !unified) return md;
  return {
    remarkPlugins: [...(unified.remarkPlugins ?? []), ...(md.remarkPlugins ?? [])],
    rehypePlugins: [...(unified.rehypePlugins ?? []), ...(md.rehypePlugins ?? [])],
    remarkRehype: { ...unified.remarkRehype, ...md.remarkRehype },
    gfm: unified.gfm ?? md.gfm,
  };
}

/**
 * Extract the `markdown` plugin config from an Astro config (see astroMarkdownSettings).
 * The `mdx()` integration plugins are MDX-only, handled by resolveMdxOptions.
 */
export function resolveMarkdownOptions(
  astroConfig?: { markdown?: AstroMarkdownConfig; [key: string]: unknown } | null,
): MarkdownOptions {
  const md = astroMarkdownSettings(astroConfig);
  return {
    remarkPlugins: md?.remarkPlugins ?? [],
    rehypePlugins: md?.rehypePlugins ?? [],
    remarkRehype: md?.remarkRehype ?? {},
    gfm: md?.gfm ?? true,
  };
}

/**
 * Parse a YAML string and narrow it to a plain object — anything else
 * (string, array, null) becomes `{}`. Uses js-yaml's default schema so
 * ISO timestamps parse to Date objects, matching Astro's frontmatter
 * behavior. Throws on invalid YAML and on aliases that multiply its size.
 */
export function parseYamlObject(input: string): Record<string, unknown> {
  const parsed = yaml.load(input);
  assertBoundedAliases(parsed, input);
  return (parsed && typeof parsed === "object" && !Array.isArray(parsed))
    ? parsed as Record<string, unknown>
    : {};
}


export function parseFrontmatter(content: string): { frontmatter: Record<string, unknown>; body: string } {
  const { yaml, body } = splitFrontmatter(content);
  return { frontmatter: yaml === null ? {} : parseYamlObject(yaml), body };
}

/**
 * GitHub-style heading slugifier.
 * Lowercases, strips inline HTML tags, keeps alphanumerics + dashes,
 * collapses whitespace to single dashes.
 */
function slugify(text: string): string {
  return text
    .replace(/<[^>]+>/g, "") // strip any embedded HTML
    .toLowerCase()
    .trim()
    .replace(/[^\p{Letter}\p{Number}\s-]+/gu, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

/** Produce a unique slug within a single document (GitHub-style: suffix -1, -2…) */
function uniqueSlug(base: string, seen: Map<string, number>): string {
  const count = seen.get(base) ?? 0;
  seen.set(base, count + 1);
  return count === 0 ? base : `${base}-${count}`;
}

/** Concatenate the text content of a hast node subtree. */
function hastTextContent(node: any): string {
  if (node.type === "text") return typeof node.value === "string" ? node.value : "";
  return (node.children ?? []).map(hastTextContent).join("");
}

/**
 * Rehype plugin: give every heading a GitHub-style `id` (unique per document),
 * preserving pletivo's prior heading-anchor behavior. Skips headings that
 * already carry an explicit id.
 */
function rehypeHeadingIds(options: { heading: (heading: MarkdownHeading) => void }) {
  return (tree: any) => {
    const seen = new Map<string, number>();
    const visit = (node: any) => {
      if (node?.type === "element" && /^h[1-6]$/.test(node.tagName)) {
        // Skip headings with no sluggable text (e.g. a bare `#`) — they'd
        // otherwise pick up a meaningless uniquified id like `-1`.
        const text = hastTextContent(node);
        const base = slugify(text);
        if (base) {
          node.properties = node.properties ?? {};
          if (node.properties.id == null) node.properties.id = uniqueSlug(base, seen);
        }
        const id = node.properties?.id;
        options.heading({ depth: Number(node.tagName[1]), slug: id == null ? "" : String(id), text });
      }
      (node?.children ?? []).forEach(visit);
    };
    visit(tree);
  };
}

/** A Markdown body rendered: its HTML and its headings, as Astro's `getHeadings()` lists them. */
export interface RenderedMarkdown {
  html: string;
  headings: MarkdownHeading[];
}

/**
 * Render a markdown body (frontmatter already stripped) to HTML, running the
 * configured remark/rehype plugins. A fresh processor is built per call so
 * plugin config changes take effect and processors are never reused frozen.
 * The plugins see `frontmatter` as `file.data.astro.frontmatter`, as in Astro, and may change it.
 */
export async function renderMarkdown(body: string, frontmatter: Record<string, unknown> = {}): Promise<string> {
  return (await renderMarkdownWithHeadings(body, frontmatter)).html;
}

/** `renderMarkdown`, with the headings the heading-id plugin saw. */
export async function renderMarkdownWithHeadings(body: string, frontmatter: Record<string, unknown> = {}): Promise<RenderedMarkdown> {
  const headings: MarkdownHeading[] = [];
  const heading = (found: MarkdownHeading): void => {
    headings.push(found);
  };
  const processor = unified().use(remarkParse);
  if (markdownOptions.gfm !== false) processor.use(remarkGfm);
  if (markdownOptions.remarkPlugins?.length) processor.use(markdownOptions.remarkPlugins);
  processor.use(remarkRehype, { allowDangerousHtml: true, ...markdownOptions.remarkRehype });
  if (markdownOptions.afterRemarkRehype?.length) processor.use(markdownOptions.afterRemarkRehype);
  if (!markdownOptions.astroHeadingIds) processor.use(rehypeHeadingIds, { heading });
  if (markdownOptions.rehypePlugins?.length) processor.use(markdownOptions.rehypePlugins);
  if (markdownOptions.astroHeadingIds) processor.use(rehypeMdxHeadingIds, { ...markdownOptions.astroHeadingIds, heading });
  // Last, as in Astro: raw HTML is re-serialized like the rest (`<a\n href>` → `<a href>`).
  processor.use(rehypeRaw);
  processor.use(rehypeStringify, { allowDangerousHtml: true });

  const file = await processor.process({ value: body.trim(), data: { astro: { frontmatter } } });
  return { html: String(file), headings };
}

/**
 * Parse a markdown file's content into frontmatter + rendered HTML. Kept for
 * callers that need both up front; the content-collection loader parses
 * frontmatter eagerly and defers `renderMarkdown` to `entry.render()`.
 */
export async function parseMarkdown(content: string): Promise<ParsedMarkdown> {
  const { frontmatter, body } = parseFrontmatter(content);
  const html = await renderMarkdown(body);
  return { frontmatter, body, html };
}
