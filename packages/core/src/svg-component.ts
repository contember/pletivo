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

/** The root `<svg>` element's attributes and its content as HTML. Throws when the file has none. */
export function parseSvg(contents: string, file: string): Omit<SvgComponentProps, "meta"> {
  const root: DocumentNode = parse(contents);
  const nodes: ChildNode[] = root.children;
  const svg = nodes.find((node): node is ElementNode => node.type === ELEMENT_NODE && node.name === "svg");
  if (svg === undefined) throw new Error(`SVG file does not contain an <svg> element: ${file}`);
  // Only the root element's children: a comment or `<?xml?>` beside it is dropped.
  return { attributes: { ...svg.attributes }, children: renderSync({ ...root, children: svg.children }) };
}

/**
 * Source of the module: `createSvgComponent` imported from `runtimeSpecifier`, the
 * host's spelling of `@pletivo/runtime/astro-shim`. `fsPath` is the host's key for the file.
 */
export function svgComponentModuleSource(options: {
  runtimeSpecifier: string;
  meta: SvgImageMetadata;
  fsPath: string;
  contents: string;
}): string {
  const props: SvgComponentProps = { meta: options.meta, ...parseSvg(options.contents, options.fsPath) };
  return (
    `import { createSvgComponent } from ${JSON.stringify(options.runtimeSpecifier)};\n` +
    `export default createSvgComponent(${JSON.stringify(props)}, ${JSON.stringify(options.fsPath)});\n`
  );
}
