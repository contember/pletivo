import { describe, expect, test } from "bun:test";
import { getImage, makeImageMetadata, setImageMode } from "@pletivo/core/image";
import { imageUrlFor } from "../../packages/pletivo/src/image";

// `&`, `+`, `#` and `%` each cut or change the query when left raw.
const file = "/site/src/a+b&c #1%.png";

function readBack(href: string): { f: string | null; pathname: string } {
  const url = new URL(href, "http://localhost");
  return { f: url.searchParams.get("f"), pathname: decodeURIComponent(url.pathname) };
}

describe("dev /@image/ URLs", () => {
  test("getImage encodes the path, so the dev route reads back the same file", async () => {
    setImageMode("dev");
    const src = makeImageMetadata({ src: "/x.png", width: 4, height: 4, format: "png", fsPath: file });
    const { f, pathname } = readBack((await getImage({ src })).src);
    expect(f).toBe(file);
    // Under whatever base another test file left set: the module keeps one per process.
    expect(pathname).toEndWith("/@image/a+b&c #1%.png");
  });

  test("an imported image's dev URL encodes the path too", () => {
    setImageMode("dev");
    const { f, pathname } = readBack(imageUrlFor(file, "_astro/a.png"));
    expect(f).toBe(file);
    expect(pathname).toEndWith("/@image/a+b&c #1%.png");
  });
});
