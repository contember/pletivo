/**
 * `@import` inlining for an `.astro` `<style>` body, as Vite's `preprocessCSS` does it
 * through postcss-import before the Astro compiler scopes the block: imported rules are
 * scoped like the block's own. Reading and resolving files stay with each host.
 */

import path from "node:path";
import { cssPreludeRules, cssUrlTokens, type CssPreludeRule } from "./css-imports";

export interface CssImportHost {
  /** The file `specifier` names from `importer`, or null when it names none. */
  resolve(specifier: string, importer: string): Promise<string | null>;
  /** The file's text, or null when it cannot be read. */
  read(file: string): Promise<string | null>;
}

export interface InlinedCss {
  css: string;
  /** Every file read, in first-read order: the block changes when one does. */
  files: string[];
}

/**
 * `css` with each leading `@import` of a file inlined, recursively, conditions kept as
 * wrapping `@media`, `@supports` and `@layer` blocks. Only the `@import`s before the first
 * rule count, as for postcss-import; a later one stays as written, and the browser drops it.
 * A URL import, and one that names no file, stay as written, moved to the top with the
 * conditions of the imports that led to it. `@charset` rules go: a `<style>` element has no
 * encoding of its own to declare. A file imported twice under the same conditions is inlined
 * once, the first time, as postcss-import's `skipDuplicates` does. A file importing one it is
 * imported from is not inlined again, and that `@import` goes.
 *
 * Unlike Vite's `preprocessCSS`, relative `url()`s of an imported file are rebased onto `file`,
 * where the block's CSS is resolved, so they name the file the imported sheet names.
 */
export async function inlineCssImports(css: string, file: string, host: CssImportHost): Promise<InlinedCss> {
  if (leadingRules(css).every((rule) => rule.name !== "import")) return { css, files: [] };
  const state: InlineState = { root: file, host, seen: new Set(), files: [], hoisted: [] };
  const body = await inlineInto(css, file, [], state, [file]);
  return { css: state.hoisted.length === 0 ? body : `${state.hoisted.join("\n")}\n${body}`, files: state.files };
}

interface InlineState {
  root: string;
  host: CssImportHost;
  /** `file` plus its non-empty conditions, outermost first, already inlined. */
  seen: Set<string>;
  files: string[];
  hoisted: string[];
}

async function inlineInto(
  css: string,
  file: string,
  /** The non-empty conditions of the imports that led here, outermost first. */
  conditions: readonly string[],
  state: InlineState,
  stack: readonly string[],
): Promise<string> {
  let out = "";
  let from = 0;
  for (const rule of leadingRules(css)) {
    out += css.slice(from, rule.start);
    from = rule.end;
    if (rule.name === "charset") continue;
    const target = isUrl(rule.target) ? null : await state.host.resolve(rule.target, file);
    if (target !== null && stack.includes(target)) continue;
    const source = target === null ? null : await state.host.read(target);
    const nested = rule.conditions === "" ? conditions : [...conditions, rule.conditions];
    if (target === null || source === null) {
      state.hoisted.push(conditions.length === 0 ? css.slice(rule.start, rule.end) : hoistedImport(rule.target, nested));
      continue;
    }
    const key = JSON.stringify([target, ...nested]);
    if (state.seen.has(key)) continue;
    state.seen.add(key);
    if (!state.files.includes(target)) state.files.push(target);
    const inlined = await inlineInto(rebaseUrls(source, target, state.root), target, nested, state, [...stack, target]);
    out += wrapInConditions(inlined, rule);
  }
  return out + css.slice(from);
}

/** The `@import` and `@charset` rules before the first other rule; `@layer` statements may sit between them. */
function leadingRules(css: string): CssPreludeRule[] {
  const rules: CssPreludeRule[] = [];
  let from = 0;
  for (const rule of cssPreludeRules(css)) {
    const gap = css.slice(from, rule.start).replace(/\/\*[\s\S]*?\*\//g, "").replace(/@layer\s[^{};]*;/gi, "");
    if (gap.trim() !== "") break;
    rules.push(rule);
    from = rule.end;
  }
  return rules;
}

/** An `@import` of `target` under every condition in `conditions`, outermost first, combined. */
function hoistedImport(target: string, conditions: readonly string[]): string {
  const parts = conditions.map(splitConditions);
  const layers = parts.flatMap((part) => (part.layer === null ? [] : [part.layer]));
  const supports = parts.flatMap((part) => (part.supports === null ? [] : [part.supports]));
  const media = parts.map((part) => part.media).filter((query) => query !== "");
  const out = [`@import ${JSON.stringify(target)}`];
  if (layers.length > 0) out.push(layers.some((name) => name === "") ? "layer" : `layer(${layers.join(".")})`);
  if (supports.length > 0) out.push(`supports(${supports.join(" and ")})`);
  if (media.length > 0) out.push(combineMedia(media));
  return `${out.join(" ")};`;
}

/** Media query lists that must all match: every combination of one query from each, joined by `and`. */
function combineMedia(lists: readonly string[]): string {
  let combined = [""];
  for (const list of lists) {
    const queries = list.split(",").map((query) => query.trim());
    combined = combined.flatMap((prefix) => queries.map((query) => (prefix === "" ? query : `${prefix} and ${query}`)));
  }
  return combined.join(", ");
}

/** Matches postcss-import: `@media` outermost, then `@supports`, then `@layer`. */
function wrapInConditions(css: string, rule: CssPreludeRule): string {
  const { layer, supports, media } = splitConditions(rule.conditions);
  let out = css;
  if (layer !== null) out = `@layer${layer === "" ? "" : ` ${layer}`} {\n${out}\n}`;
  if (supports !== null) out = `@supports ${supports} {\n${out}\n}`;
  if (media !== "") out = `@media ${media} {\n${out}\n}`;
  return out;
}

/** An `@import`'s conditions: `layer` or `layer(name)`, then `supports(…)`, then a media query list. */
function splitConditions(conditions: string): { layer: string | null; supports: string | null; media: string } {
  let rest = conditions.trim();
  let layer: string | null = null;
  const layerMatch = /^layer(?:\(\s*([^)]*?)\s*\))?(?=\s|$|supports\()/i.exec(rest);
  if (layerMatch) {
    layer = layerMatch[1] ?? "";
    rest = rest.slice(layerMatch[0].length).trim();
  }
  let supports: string | null = null;
  if (/^supports\(/i.test(rest)) {
    const end = closingParen(rest, "supports".length);
    if (end !== -1) {
      const inner = rest.slice("supports(".length, end).trim();
      // `supports(display: grid)` is a declaration, which `@supports` wants in parentheses.
      supports = /^[\w-]+\s*:/.test(inner) ? `(${inner})` : inner;
      rest = rest.slice(end + 1).trim();
    }
  }
  return { layer, supports, media: rest };
}

function closingParen(text: string, open: number): number {
  let depth = 0;
  for (let at = open; at < text.length; at++) {
    if (text[at] === "(") depth++;
    else if (text[at] === ")" && --depth === 0) return at;
  }
  return -1;
}

/** A remote or `data:` stylesheet: the browser loads it, nothing is inlined. */
function isUrl(target: string): boolean {
  return /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(target);
}

/** `css` read from `file`, with its relative `url()`s pointing at the same files from `root`'s directory. */
function rebaseUrls(css: string, file: string, root: string): string {
  const from = path.dirname(file);
  const to = path.dirname(root);
  if (from === to) return css;
  const prefix = path.relative(to, from).split(path.sep).join("/");
  const imports = cssPreludeRules(css).filter((rule) => rule.name === "import");
  let out = "";
  let cursor = 0;
  for (const token of cssUrlTokens(css)) {
    const target = token.target.trim();
    if (!isRelativeUrl(target)) continue;
    // An `@import url(…)` is rebased by the recursive inline, not here.
    if (imports.some((rule) => token.start >= rule.start && token.start < rule.end)) continue;
    const rebased = path.posix.join(prefix, target);
    out += `${css.slice(cursor, token.start)}url("${rebased.startsWith(".") ? rebased : `./${rebased}`}")`;
    cursor = token.end;
  }
  return out + css.slice(cursor);
}

function isRelativeUrl(target: string): boolean {
  // `/…` is site-absolute, `#…` an in-document fragment.
  return target !== "" && !/^(?:[a-z][a-z0-9+.-]*:|\/|#)/i.test(target);
}
