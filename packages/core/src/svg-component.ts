/**
 * The module an imported `.svg` evaluates to on the server: a component that renders
 * the file inline and carries its image metadata. Mirrors Astro's `makeSvgComponent`
 * (astro/src/assets/utils/svg.ts), parsing with the same parser so the markup matches.
 */

import {
  ELEMENT_NODE,
  parse,
  renderSync,
  type CommentNode,
  type DoctypeNode,
  type DocumentNode,
  type ElementNode,
  type TextNode,
} from "ultrahtml";
import type { SvgComponentProps, SvgImageMetadata } from "@pletivo/runtime/svg-component";

/** A node under the document; ultrahtml's `DocumentNode` types its children loosely. */
type ChildNode = ElementNode | TextNode | CommentNode | DoctypeNode;

/** The root `<svg>` element's attributes and its content as HTML; `null` when the file has none. */
export function parseSvg(contents: string): Omit<SvgComponentProps, "meta"> | null {
  const root: DocumentNode = parse(contents);
  const nodes: ChildNode[] = root.children;
  const svg = nodes.find((node): node is ElementNode => node.type === ELEMENT_NODE && node.name === "svg");
  if (svg === undefined) return null;
  // Only the root element's children: a comment or `<?xml?>` beside it is dropped.
  return { attributes: { ...svg.attributes }, children: renderSync({ ...root, children: svg.children }) };
}

/** Why an SVG cannot be imported, as Astro words it; each host throws it in its own error. */
export const SVG_WITHOUT_ROOT = "SVG file does not contain an <svg> element";

/**
 * Source of the module: `createSvgComponent` imported from `runtimeSpecifier`, the
 * host's spelling of `@pletivo/runtime/astro-shim`. `fsPath` is the host's key for the file.
 * `null` for a file without an `<svg>` element, which Astro refuses to import.
 */
export function svgComponentModuleSource(options: {
  runtimeSpecifier: string;
  meta: SvgImageMetadata;
  fsPath: string;
  contents: string;
}): string | null {
  const parsed = parseSvg(options.contents);
  if (parsed === null) return null;
  const props: SvgComponentProps = { meta: options.meta, ...parsed };
  return (
    `import { createSvgComponent } from ${JSON.stringify(options.runtimeSpecifier)};\n` +
    `export default createSvgComponent(${JSON.stringify(props)}, ${JSON.stringify(options.fsPath)});\n`
  );
}
