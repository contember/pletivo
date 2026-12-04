import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createCdnImageServer } from "../../packages/pletivo/src/dev-cdn-image";
import { parseRemoteImagePolicy, type RemoteImageIo } from "../../packages/pletivo/src/dev-remote-image";

// The bytes a source holds, distinct from anything a transform returns.
const SOURCE = new TextEncoder().encode("SOURCE-BYTES-not-an-image");
const TRANSFORMED = new TextEncoder().encode("TRANSFORMED");

let tmp: string;
let publicDir: string;

beforeAll(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pletivo-dev-cdn-image-")));
  publicDir = path.join(tmp, "project/public");
  fs.mkdirSync(path.join(publicDir, "img"), { recursive: true });
  fs.mkdirSync(path.join(tmp, "outside"));
  fs.writeFileSync(path.join(publicDir, "img/photo.png"), SOURCE);
  fs.writeFileSync(path.join(tmp, "outside/secret.png"), "outside");
  fs.symlinkSync(path.join(publicDir, "img/photo.png"), path.join(publicDir, "alias.png"));
  fs.symlinkSync(path.join(tmp, "outside/secret.png"), path.join(publicDir, "leak.png"));
});

afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

const remoteIo: RemoteImageIo = {
  lookup: async (hostname) => (hostname === "img.example.com" ? ["93.184.215.14"] : ["10.0.0.5"]),
  fetch: async () => new Response(SOURCE, { headers: { "Content-Type": "image/png" } }),
};

function server(transform: () => Promise<{ data: Uint8Array<ArrayBuffer>; format: string; contentType: string } | null>) {
  return createCdnImageServer({
    publicDir,
    remotePolicy: parseRemoteImagePolicy({ domains: ["img.example.com", "internal.example.com"] }),
    transform,
    remoteIo,
  });
}

const transforms = async () => ({ data: TRANSFORMED, format: "webp", contentType: "image/webp" });
const fails = async (): Promise<never> => {
  throw new Error("Input buffer contains unsupported image format");
};

async function get(serve: ReturnType<typeof server>, pathname: string) {
  const url = new URL(pathname, "http://localhost:3000");
  const response = await serve(new Request(url, { headers: { Accept: "image/webp" } }), url);
  return { status: response.status, body: new Uint8Array(await response.arrayBuffer()) };
}

function contains(haystack: Uint8Array, needle: Uint8Array): boolean {
  return Buffer.from(haystack).includes(Buffer.from(needle));
}

describe("/cdn-cgi/image in dev", () => {
  test("transforms an allowed remote image", async () => {
    const response = await get(server(transforms), "/cdn-cgi/image/width=100/https://img.example.com/photo.png");
    expect(response).toEqual({ status: 200, body: TRANSFORMED });
  });

  test("refuses an allowed host that resolves to a private address", async () => {
    const response = await get(server(transforms), "/cdn-cgi/image/width=100/http://internal.example.com/a.png");
    expect(response.status).toBe(403);
  });

  test("refuses a host the image config does not list", async () => {
    const response = await get(server(transforms), "/cdn-cgi/image/width=100/https://other.test/a.png");
    expect(response.status).toBe(403);
  });

  test("a failed transform answers an error, not the remote bytes", async () => {
    const response = await get(server(fails), "/cdn-cgi/image/width=100/https://img.example.com/photo.png");
    expect(response.status).toBe(415);
    expect(contains(response.body, SOURCE)).toBe(false);
  });

  test("a failed transform answers an error, not the local bytes", async () => {
    const response = await get(server(fails), "/cdn-cgi/image/width=100/img/photo.png");
    expect(response.status).toBe(415);
    expect(contains(response.body, SOURCE)).toBe(false);
  });

  test("a local source is read through a symlink inside public/, not one pointing out of it", async () => {
    expect(await get(server(transforms), "/cdn-cgi/image/width=100/alias.png")).toEqual({ status: 200, body: TRANSFORMED });
    expect((await get(server(transforms), "/cdn-cgi/image/width=100/leak.png")).status).toBe(404);
    expect((await get(server(transforms), "/cdn-cgi/image/width=100/../outside/secret.png")).status).toBe(404);
  });
});
