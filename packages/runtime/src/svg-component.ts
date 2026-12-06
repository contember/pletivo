/**
 * The contract between an imported `.svg` module, which a host generates, and
 * `createSvgComponent` in the shim. Kept free of imports, so a host can name it
 * without pulling the shim into its program.
 */

/** An imported image's public metadata: what `import logo from "./logo.svg"` exposes. */
export interface SvgImageMetadata {
  src: string;
  width: number;
  height: number;
  format: string;
}

/** What an imported `.svg` module hands `createSvgComponent`, as in astro/src/assets/runtime.ts. */
export interface SvgComponentProps {
  meta: SvgImageMetadata;
  /** The root `<svg>` element's attributes. */
  attributes: Record<string, string>;
  /** The root element's content, as HTML. */
  children: string;
}
