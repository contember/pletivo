import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startDevServer, type DevServer } from "../support/dev-server";

/**
 * A data file a client module imports reaches the browser only inside that module's bundle, not
 * in the page HTML, so an `html` morph would not apply its edit. It must be a full `reload`, and
 * the reloaded page must get a bundle with the new data.
 */

let tmp: string;
let root: string;
let server: DevServer;

beforeAll(async () => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pletivo-dev-client-data-")));
  root = path.join(tmp, "project");
  fs.mkdirSync(path.join(root, "src/pages"), { recursive: true });
  fs.mkdirSync(path.join(root, "src/data"));
  // No `astro/config` import: the project has no node_modules to resolve it from.
  fs.writeFileSync(path.join(root, "astro.config.mjs"), "export default {};\n");
  fs.writeFileSync(
    path.join(root, "src/pages/index.astro"),
    `<html><body><h1>home</h1></body></html>
<script>
  import json from "../data/message.json";
  import yaml from "../data/message.yaml";
  console.log(json.message, yaml.message);
</script>
`,
  );
  fs.writeFileSync(path.join(root, "src/data/message.json"), '{ "message": "json-before" }\n');
  fs.writeFileSync(path.join(root, "src/data/message.yaml"), "message: yaml-before\n");
  server = await startDevServer({ cwd: root, args: ["--no-restart"] });
});

afterAll(async () => {
  await server?.stop();
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** Load the page as a reload does and fetch the client bundle of its script. */
async function loadClientBundle(): Promise<string> {
  const html = await fetch(`${server.url}/`).then((r) => r.text());
  const src = html.match(/<script type="module" src="([^"]*\/_astro\/hoisted-[a-f0-9]+\.js)"><\/script>/)?.[1];
  if (!src) throw new Error(`page links no client bundle:\n${html}`);
  const response = await fetch(new URL(src, server.url));
  expect(response.status).toBe(200);
  return response.text();
}

function poll(timeoutMs: number): Promise<unknown> {
  return fetch(`${server.url}/__hmr_poll`, { signal: AbortSignal.timeout(timeoutMs) }).then((r) => r.json());
}

/**
 * Every HMR message the server sends for writing `file`, read through the long-poll transport.
 * The file is rewritten until a waiting poll answers, so no fixed delay has to cover the poll
 * reaching the server; then polls drain the further watcher events of those writes until quiet.
 */
async function messagesFor(file: string, content: string): Promise<Set<string>> {
  let answered = false;
  const first = poll(15_000).finally(() => {
    answered = true;
  });
  while (!answered) {
    fs.writeFileSync(path.join(root, file), content);
    await Promise.race([first.catch(() => {}), Bun.sleep(200)]);
  }
  const messages = [await first];
  for (;;) {
    const next = await poll(1_000).catch(() => null);
    if (next === null) return new Set(messages.map((m) => JSON.stringify(m)));
    messages.push(next);
  }
}

const RELOAD = new Set([JSON.stringify({ type: "reload" })]);

describe("pletivo dev: data a client module imports", () => {
  test("a .json edit reloads and the reloaded bundle carries it", async () => {
    expect(await loadClientBundle()).toContain("json-before");
    expect(await messagesFor("src/data/message.json", '{ "message": "json-after" }\n')).toEqual(RELOAD);
    const code = await loadClientBundle();
    expect(code).toContain("json-after");
    expect(code).not.toContain("json-before");
  });

  test("a .yaml edit reloads and the reloaded bundle carries it", async () => {
    expect(await loadClientBundle()).toContain("yaml-before");
    expect(await messagesFor("src/data/message.yaml", "message: yaml-after\n")).toEqual(RELOAD);
    const code = await loadClientBundle();
    expect(code).toContain("yaml-after");
    expect(code).not.toContain("yaml-before");
  });
});
