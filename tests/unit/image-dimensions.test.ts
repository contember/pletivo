// The header reader against Astro's (image-size, then imageMetadata's orientation swap):
// the expected sizes are what Astro 5.16.11 reports for the same bytes.
import { afterAll, describe, expect, test } from "bun:test";
import { inferRemoteSize, readImageDimensions } from "@pletivo/core/image";

/** A 30×20 AVIF as ImageMagick writes it: ftyp avif, meta/iprp/ipco/ispe, mdat. */
const AVIF_30x20 = Uint8Array.from(
  atob(
    "AAAAHGZ0eXBhdmlmAAAAAG1pZjFhdmlmbWlhZgAAANZtZXRhAAAAAAAAACFoZGxyAAAAAAAAAABwaWN0AAAAAAAAAAAAAAAAAAAAAA5waXRtAAAAAAAB" +
      "AAAAImlsb2MAAAAAREAAAQABAAAAAAD6AAEAAAAAAAAAIQAAACNpaW5mAAAAAAABAAAAFWluZmUCAAAAAAEAAGF2MDEAAAAAVmlwcnAAAAA4aXBjbwAA" +
      "AAxhdjFDgUBsAAAAABRpc3BlAAAAAAAAAB4AAAAUAAAAEHBpeGkAAAAAAwwMDAAAABZpcG1hAAAAAAAAAAEAAQOBAgMAAAApbWRhdBIACglYETs2NAQ0" +
      "G4QyEhgADjjjhAAC5ddPq/bAbDheCA==",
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

/** `jpeg` with an EXIF APP1 segment after SOI whose IFD0 holds one Orientation entry. */
function withExifOrientation(jpeg: Uint8Array, orientation: number, littleEndian: boolean, type = 3): Uint8Array {
  const tiff = new DataView(new ArrayBuffer(26));
  tiff.setUint16(0, littleEndian ? 0x4949 : 0x4d4d);
  tiff.setUint16(2, 42, littleEndian);
  tiff.setUint32(4, 8, littleEndian);
  tiff.setUint16(8, 1, littleEndian);
  tiff.setUint16(10, 0x0112, littleEndian);
  tiff.setUint16(12, type, littleEndian);
  tiff.setUint32(14, 1, littleEndian);
  tiff.setUint16(18, orientation, littleEndian);
  const data = [...new TextEncoder().encode("Exif"), 0, 0, ...new Uint8Array(tiff.buffer)];
  const length = data.length + 2;
  return Uint8Array.from([0xff, 0xd8, 0xff, 0xe1, length >> 8, length & 0xff, ...data, ...jpeg.subarray(2)]);
}

describe("readImageDimensions()", () => {
  test("reads an AVIF's size from its ispe box", () => {
    expect(readImageDimensions(AVIF_30x20, "a.avif")).toEqual({ width: 30, height: 20, format: "avif" });
  });

  test("a truncated AVIF has no size yet, so inferRemoteSize reads on", () => {
    expect(readImageDimensions(AVIF_30x20.subarray(0, 120), "a.avif")).toEqual({ width: 0, height: 0, format: "avif" });
  });

  test("an ISO BMFF file of another brand is not an image", () => {
    const mp4 = AVIF_30x20.slice();
    mp4.set(new TextEncoder().encode("isom"), 8);
    expect(() => readImageDimensions(mp4, "a.mp4")).toThrow("Unsupported image format: a.mp4");
  });

  test("an EXIF orientation of 5-8 swaps a JPEG's width and height, in either byte order", () => {
    for (const littleEndian of [true, false]) {
      for (const orientation of [5, 6, 7, 8]) {
        expect(readImageDimensions(withExifOrientation(JPEG_300x200, orientation, littleEndian), "photo.jpg")).toEqual({
          width: 200,
          height: 300,
          format: "jpeg",
        });
      }
      for (const orientation of [1, 2, 3, 4]) {
        expect(readImageDimensions(withExifOrientation(JPEG_300x200, orientation, littleEndian), "photo.jpg")).toEqual({
          width: 300,
          height: 200,
          format: "jpeg",
        });
      }
    }
  });

  test("an orientation entry that is not one SHORT is ignored, as image-size ignores it", () => {
    expect(readImageDimensions(withExifOrientation(JPEG_300x200, 6, true, 4), "photo.jpg")).toEqual({
      width: 300,
      height: 200,
      format: "jpeg",
    });
  });

  test("a corrupt EXIF block is ignored, not thrown", () => {
    const corrupt = withExifOrientation(JPEG_300x200, 6, true);
    // The IFD0 offset points past the segment.
    new DataView(corrupt.buffer).setUint32(4 + 2 + 6 + 4, 0xffff, true);
    expect(readImageDimensions(corrupt, "photo.jpg")).toEqual({ width: 300, height: 200, format: "jpeg" });
  });
});

describe("inferRemoteSize()", () => {
  // Each body arrives a few bytes at a time, so the reader sees every truncated prefix.
  const bodies: Record<string, Uint8Array> = {
    "/photo.avif": AVIF_30x20,
    "/rotated.jpg": withExifOrientation(JPEG_300x200, 6, false),
  };
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      const bytes = bodies[new URL(request.url).pathname];
      if (bytes === undefined) return new Response("missing", { status: 404 });
      let offset = 0;
      return new Response(
        new ReadableStream({
          pull(controller) {
            if (offset >= bytes.length) return controller.close();
            controller.enqueue(bytes.slice(offset, offset + 7));
            offset += 7;
          },
        }),
      );
    },
  });
  afterAll(() => server.stop(true));

  test("reads a remote AVIF's size", async () => {
    expect(await inferRemoteSize(new URL("/photo.avif", server.url).href)).toEqual({ width: 30, height: 20, format: "avif" });
  });

  test("reads a remote rotated JPEG as Astro does, portrait", async () => {
    expect(await inferRemoteSize(new URL("/rotated.jpg", server.url).href)).toEqual({ width: 200, height: 300, format: "jpeg" });
  });
});
