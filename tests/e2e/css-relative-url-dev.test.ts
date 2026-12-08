import { afterAll, beforeAll, expect, test } from "bun:test";
import path from "path";
import { startDevServer, type DevServer } from "../support/dev-server";

// `pletivo dev` serves a source sheet from /__styles.css and a component's <style> inside the page,
// neither beside its source: a relative url() in them points at the file through /@asset/.
const fixtureRoot = path.join(import.meta.dir, "../fixture-astro-css-relative-url");

let server: DevServer | undefined;
let BASE: string;

beforeAll(async () => {
  server = await startDevServer({ cwd: fixtureRoot, args: ["--no-restart"] });
  BASE = server.url;
}, 30_000);

afterAll(async () => {
  await server?.stop();
});

/** The `url()` targets of `css` that go through the dev asset route. */
function assetUrls(css: string): string[] {
  return [...css.matchAll(/url\("?(\/@asset\/[^")]+)"?\)/g)].map((match) => match[1]);
}

test("dev rewrites a relative url() in a source sheet and a component <style> to a served file", async () => {
  const html = await (await fetch(`${BASE}/blog/post/`)).text();
  const css = await (await fetch(`${BASE}/__styles.css`)).text();

  const fromSheet = assetUrls(css);
  const fromComponent = assetUrls(html);
  expect(fromSheet.map((url) => url.split("?")[0])).toEqual(["/@asset/big.svg", "/@asset/small.svg"]);
  expect(fromComponent.map((url) => url.split("?")[0])).toEqual(["/@asset/big.svg", "/@asset/icons.svg"]);
  expect(fromComponent[1]).toEndWith("#dot");
  expect(css).toContain("url(./img/missing.png)");

  for (const url of [...fromSheet, ...fromComponent]) {
    const response = await fetch(`${BASE}${url.split("#")[0]}`);
    expect(response.status).toBe(200);
    expect(await response.text()).toStartWith("<svg");
  }
});
