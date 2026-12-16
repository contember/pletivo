import { afterAll, describe, expect, test } from "bun:test";
import { inferRemoteSize } from "@pletivo/core/image";

/** A 4×4 PNG, the same one `tests/fixture-image` uses. */
const PNG_4x4 = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAYAAACp8Z5+AAAAFElEQVR4nGP8z4A" +
      "AjEwMDAwMDAwMDAAOKgIBIfBvXQAAAABJRU5ErkJggg==",
  ),
  (character) => character.charCodeAt(0),
);

/** A JPEG whose SOF0 frame header comes after an APP0 segment: 300 wide, 200 high. */
const JPEG_300x200 = Uint8Array.from([
  0xff, 0xd8,
  0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
  0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0xc8, 0x01, 0x2c, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
  0xff, 0xd9,
]);

/** A stream of `bytes` cut into `size`-byte chunks. */
function chunked(bytes: Uint8Array, size: number): ReadableStream<Uint8Array> {
  let offset = 0;
  return new ReadableStream({
    pull(controller) {
      if (offset >= bytes.length) return controller.close();
      controller.enqueue(bytes.slice(offset, offset + size));
      offset += size;
    },
  });
}

const server = Bun.serve({
  port: 0,
  fetch(request) {
    switch (new URL(request.url).pathname) {
      case "/chunked.png":
        return new Response(chunked(PNG_4x4, 3));
      case "/chunked.jpg":
        return new Response(chunked(JPEG_300x200, 5));
      case "/endless.png":
        // The header, then a body that never ends: a reader that waits for the end never returns.
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(PNG_4x4.slice(0, 32));
            },
          }),
        );
      case "/text.txt":
        return new Response("not an image");
      default:
        return new Response("missing", { status: 404 });
    }
  },
});
afterAll(() => server.stop(true));

const url = (path: string): string => new URL(path, server.url).href;

describe("inferRemoteSize()", () => {
  test("reads a PNG's size from a body that arrives a few bytes at a time", async () => {
    expect(await inferRemoteSize(url("/chunked.png"))).toEqual({ width: 4, height: 4, format: "png" });
  });

  test("keeps reading a JPEG until its frame header arrives", async () => {
    expect(await inferRemoteSize(url("/chunked.jpg"))).toEqual({ width: 300, height: 200, format: "jpeg" });
  });

  test("stops reading once the header gave the size", async () => {
    expect(await inferRemoteSize(url("/endless.png"))).toEqual({ width: 4, height: 4, format: "png" });
  });

  test("a response that is not OK fails with Astro's message", async () => {
    const missing = url("/missing.png");
    await expect(inferRemoteSize(missing)).rejects.toThrow(`Failed to get the dimensions for ${missing}.`);
  });

  test("a body that is not an image fails with Astro's message", async () => {
    const text = url("/text.txt");
    await expect(inferRemoteSize(text)).rejects.toThrow(`Could not process image metadata for \`${text}\`.`);
  });
});
