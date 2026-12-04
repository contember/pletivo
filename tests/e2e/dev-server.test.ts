import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import path from "path";
import { dev } from "../../packages/pletivo/src/dev";
import { startDevServer, type DevServer } from "../support/dev-server";

const fixtureRoot = path.join(import.meta.dir, "../fixture");

let server: DevServer | undefined;
let BASE: string;

beforeAll(async () => {
  server = await startDevServer({ cwd: fixtureRoot });
  BASE = server.url;
}, 30_000);

afterAll(async () => {
  await server?.stop();
});

describe("dev server - pages", () => {
  test("GET / returns 200 with home page", async () => {
    const res = await fetch(BASE + "/");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    const html = await res.text();
    expect(html).toContain("<h1>Home Page</h1>");
    expect(html).toContain("<!DOCTYPE html>");
  });

  test("GET /about returns 200", async () => {
    const res = await fetch(BASE + "/about");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("<h1>About Page</h1>");
  });

  test("GET /blog returns 200 with post listing", async () => {
    const res = await fetch(BASE + "/blog");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("<h1>Blog</h1>");
    expect(html).toContain("First Post");
  });

  test("GET /blog/post-one returns dynamic page", async () => {
    const res = await fetch(BASE + "/blog/post-one");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("<h1>First Post</h1>");
  });

  test("GET /nonexistent returns custom 404", async () => {
    const res = await fetch(BASE + "/nonexistent");
    expect(res.status).toBe(404);
    const html = await res.text();
    expect(html).toContain("404 - Page Not Found");
  });
});

describe("dev server - static files", () => {
  test("GET /style.css returns CSS", async () => {
    const res = await fetch(BASE + "/style.css");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/css");
    const css = await res.text();
    expect(css).toContain("font-family");
  });
});

describe("dev server - islands", () => {
  test("homepage contains island with SSR", async () => {
    const res = await fetch(BASE + "/");
    const html = await res.text();
    expect(html).toContain("<pletivo-island");
    expect(html).toContain('data-component="Counter"');
    expect(html).toContain("<button>Count: 5</button>");
  });

  test("GET /_islands/Counter.js returns island bundle", async () => {
    const res = await fetch(BASE + "/_islands/Counter.js");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/javascript");
    const js = await res.text();
    expect(js).toContain("mount");
  });

  test("GET /_islands/NonExistent.js returns 404", async () => {
    const res = await fetch(BASE + "/_islands/NonExistent.js");
    expect(res.status).toBe(404);
  });
});

describe("dev server - cdn-cgi image resizing", () => {
  test("serves a transformed/passthrough image for a valid source", async () => {
    const res = await fetch(
      BASE + "/cdn-cgi/image/width=100,format=png/test.png",
    );
    expect(res.status).toBe(200);
    // With sharp the PNG is re-encoded; without it the original is served.
    // Either way it stays a PNG and has a body.
    expect(res.headers.get("content-type")).toBe("image/png");
    const bytes = new Uint8Array(await res.arrayBuffer());
    expect(bytes.length).toBeGreaterThan(0);
  });

  test("404s a missing source", async () => {
    const res = await fetch(
      BASE + "/cdn-cgi/image/width=100/uploads/does-not-exist.jpg",
    );
    expect(res.status).toBe(404);
  });

  test("404s a path-traversal source, like a missing one", async () => {
    const res = await fetch(
      BASE + "/cdn-cgi/image/width=100/..%2f..%2f..%2fetc%2fpasswd",
    );
    expect(res.status).toBe(404);
  });

  test("400s a request missing the source segment", async () => {
    const res = await fetch(BASE + "/cdn-cgi/image/width=100");
    expect(res.status).toBe(400);
  });
});

describe("dev server - HMR", () => {
  test("pages include HMR client script", async () => {
    const res = await fetch(BASE + "/");
    const html = await res.text();
    expect(html).toContain("/__hmr");
    expect(html).toContain("WebSocket");
  });

  test("WebSocket connection to /__hmr opens", async () => {
    const ws = new WebSocket(`${BASE.replace(/^http/, "ws")}/__hmr`);

    const opened = await new Promise<boolean>((resolve) => {
      ws.onopen = () => resolve(true);
      ws.onerror = () => resolve(false);
      setTimeout(() => resolve(false), 2000);
    });

    expect(opened).toBe(true);
    ws.close();
  });
});

describe("dev server - hydration script", () => {
  test("pages with islands include hydration script", async () => {
    const res = await fetch(BASE + "/");
    const html = await res.text();
    expect(html).toContain("pletivo-island");
    expect(html).toContain("IntersectionObserver");
  });

  test("pages without islands do not include hydration script", async () => {
    const res = await fetch(BASE + "/about");
    const html = await res.text();
    expect(html).not.toContain("IntersectionObserver");
  });
});
