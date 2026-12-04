import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { startDevServer, type DevServer } from "../support/dev-server";

const png = fs.readFileSync(path.resolve(import.meta.dir, "../fixture-image/src/assets/test.png"));

// A project, and beside it a directory standing in for the rest of the machine.
let tmp: string;
let root: string;
let server: DevServer;
// A service on this machine that the dev server must not be made to fetch.
let upstream: ReturnType<typeof Bun.serve>;
let upstreamHits = 0;

beforeAll(async () => {
  upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => {
      upstreamHits++;
      return new Response(png, { headers: { "Content-Type": "image/png" } });
    },
  });
  // Inside the repo, so the project has node_modules above it as a real one does. Outside any
  // node_modules tree Bun auto-installs `sharp` on require, and the build it fetches hangs.
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(import.meta.dir, "tmp-dev-public-cdn-image-")));
  root = path.join(tmp, "project");
  const publicDir = path.join(root, "public");
  fs.mkdirSync(path.join(root, "src/pages"), { recursive: true });
  fs.mkdirSync(path.join(publicDir, "img"), { recursive: true });
  fs.mkdirSync(path.join(tmp, "outside"));
  // The allowlist names the loopback hosts outright: the address check must refuse them anyway.
  fs.writeFileSync(
    path.join(root, "astro.config.mjs"),
    `export default { image: { domains: ["127.0.0.1", "localhost"] } };\n`,
  );
  fs.writeFileSync(path.join(root, "src/pages/index.astro"), "<html><body>home</body></html>\n");
  fs.writeFileSync(path.join(publicDir, "img/real.png"), png);
  fs.writeFileSync(path.join(tmp, "outside/secret.txt"), "outside");
  fs.symlinkSync(path.join(publicDir, "img/real.png"), path.join(publicDir, "inside-link.png"));
  fs.symlinkSync(path.join(tmp, "outside/secret.txt"), path.join(publicDir, "outside-link.txt"));
  fs.symlinkSync(path.join(tmp, "outside"), path.join(publicDir, "outside-dir"));
  server = await startDevServer({ cwd: root, args: ["--no-restart"] });
});

afterAll(async () => {
  await server?.stop();
  upstream?.stop(true);
  fs.rmSync(tmp, { recursive: true, force: true });
});

function get(pathname: string): Promise<Response> {
  return fetch(`${server.url}${pathname}`);
}

describe("pletivo dev public/", () => {
  test("serves a file through a symlink that stays inside public/", async () => {
    const response = await get("/inside-link.png");
    expect(response.status).toBe(200);
    expect(Buffer.from(await response.arrayBuffer()).equals(png)).toBe(true);
  });

  test("refuses a symlink whose real path is outside public/", async () => {
    for (const url of ["/outside-link.txt", "/outside-dir/secret.txt"]) {
      const response = await get(url);
      const body = await response.text();
      expect({ url, status: response.status, leaked: body.includes("outside") }).toEqual({
        url,
        status: 404,
        leaked: false,
      });
    }
  });
});

describe("pletivo dev /cdn-cgi/image", () => {
  test("refuses a local source symlinked out of public/", async () => {
    expect((await get("/cdn-cgi/image/width=10/outside-link.txt")).status).toBe(404);
    expect((await get("/cdn-cgi/image/width=10/inside-link.png")).status).toBe(200);
  });

  test("refuses a private address even when the image config lists it, without fetching it", async () => {
    for (const host of [`127.0.0.1:${upstream.port}`, `localhost:${upstream.port}`]) {
      const response = await get(`/cdn-cgi/image/width=10/http://${host}/a.png`);
      expect({ host, status: response.status }).toEqual({ host, status: 403 });
    }
    expect(upstreamHits).toBe(0);
  });

  test("refuses a host the image config does not list", async () => {
    const response = await get("/cdn-cgi/image/width=10/https://unlisted.invalid/a.png");
    expect(response.status).toBe(403);
  });
});
