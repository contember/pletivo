import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startDevServer, type DevServer } from "../support/dev-server";

/**
 * The HMR client morphs an `html` update into the page, and morphdom runs no new code: an edited
 * island or client module would keep running its old version. So a change to client code must be
 * sent as a full `reload`, while a change that only reaches the page as HTML is an `html` update.
 */

const runtime = path.resolve(import.meta.dir, "../../packages/runtime/src");

let tmp: string;
let root: string;
let server: DevServer;

beforeAll(async () => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pletivo-dev-hmr-type-")));
  root = path.join(tmp, "project");
  fs.mkdirSync(path.join(root, "src/pages"), { recursive: true });
  fs.mkdirSync(path.join(root, "src/islands"));
  fs.writeFileSync(
    path.join(root, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        jsx: "react-jsx",
        jsxImportSource: "pletivo",
        paths: {
          "pletivo/jsx-runtime": [path.join(runtime, "jsx-runtime.ts")],
          "pletivo/jsx-dev-runtime": [path.join(runtime, "jsx-runtime.ts")],
        },
      },
    }),
  );
  fs.writeFileSync(
    path.join(root, "src/pages/index.tsx"),
    "export default function Page() { return <html><body>home</body></html>; }\n",
  );
  fs.writeFileSync(path.join(root, "src/pages/about.md"), "# About\n");
  fs.writeFileSync(path.join(root, "src/islands/Counter.tsx"), "export default function Counter() { return <b>0</b>; }\n");
  server = await startDevServer({ cwd: root, args: ["--no-restart"] });
});

afterAll(async () => {
  await server?.stop();
  fs.rmSync(tmp, { recursive: true, force: true });
});

function poll(timeoutMs: number): Promise<unknown> {
  return fetch(`${server.url}/__hmr_poll`, { signal: AbortSignal.timeout(timeoutMs) }).then((r) => r.json());
}

/**
 * Every HMR message the server sends for writing `file`, read through the long-poll transport.
 * The file is rewritten until a waiting poll answers, so no fixed delay has to cover the poll
 * reaching the server; then polls drain the further watcher events of those writes until quiet.
 */
async function messagesFor(file: string, content: string): Promise<unknown[]> {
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
    if (next === null) return messages;
    messages.push(next);
  }
}

describe("pletivo dev HMR update type", () => {
  test("a Markdown page edit is an html update", async () => {
    const messages = await messagesFor("src/pages/about.md", "# About, edited\n");
    expect(new Set(messages.map((m) => JSON.stringify(m)))).toEqual(new Set([JSON.stringify({ type: "html" })]));
  });

  test("an island edit is a full reload", async () => {
    const messages = await messagesFor("src/islands/Counter.tsx", "export default function Counter() { return <b>1</b>; }\n");
    expect(new Set(messages.map((m) => JSON.stringify(m)))).toEqual(new Set([JSON.stringify({ type: "reload" })]));
  });
});
