// What `astro/client` declares for an SVG import: a component that is also its metadata.
declare module "*.svg" {
  const Component: ((props: Record<string, unknown>) => Promise<import("@pletivo/runtime/html-string").HtmlString>) & {
    src: string;
    width: number;
    height: number;
    format: string;
  };
  export default Component;
}
