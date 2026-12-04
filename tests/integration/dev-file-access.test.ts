import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startDevServer, type DevServer } from "../support/dev-server";

const runtime = path.resolve(import.meta.dir, "../../packages/runtime/src");
const png = path.resolve(import.meta.dir, "../fixture-image/src/assets/test.png");

// A project, and beside it a directory standing in for the rest of the machine.
let tmp: string;
let root: string;
let server: DevServer;

beforeAll(async () => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pletivo-dev-file-routes-")));
  root = path.join(tmp, "project");
  fs.mkdirSync(path.join(root, "src/pages"), { recursive: true });
  fs.mkdirSync(path.join(root, "src/assets"));
  fs.mkdirSync(path.join(root, ".git"));
  fs.mkdirSync(path.join(tmp, "outside"));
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
    `import image from "../assets/test.png";
import script from "../assets/form.js?url";

export default function Page() {
  return (
    <html>
      <head><script src={script}></script></head>
      <body><img src={image.src} /></body>
    </html>
  );
}
`,
  );
  fs.copyFileSync(png, path.join(root, "src/assets/test.png"));
  fs.writeFileSync(path.join(root, "src/assets/form.js"), "form");
  fs.writeFileSync(path.join(root, ".git/config"), "git config");
  fs.writeFileSync(path.join(root, ".env"), "SECRET=1");
  fs.writeFileSync(path.join(tmp, "outside/secret.txt"), "outside");
  fs.symlinkSync(path.join(tmp, "outside/secret.txt"), path.join(root, "src/assets/leak.png"));
  server = await startDevServer({ cwd: root, args: ["--no-restart"] });
});

afterAll(async () => {
  await server?.stop();
  fs.rmSync(tmp, { recursive: true, force: true });
});

function get(pathAndQuery: string): Promise<Response> {
  return fetch(`${server.url}${pathAndQuery}`);
}

describe("pletivo dev /@image/ and /@asset/", () => {
  test("serve the image and the ?url asset the page links to", async () => {
    const html = await (await get("/")).text();
    const urls = [...html.matchAll(/"(\/@(?:image|asset)\/[^"]+)"/g)].map((match) => match[1].replaceAll("&amp;", "&"));
    expect(urls).toHaveLength(2);
    for (const url of urls) {
      const response = await get(url);
      expect({ url, status: response.status }).toEqual({ url, status: 200 });
    }
  });

  test("answer 404 for a file outside the project, .git and .env", async () => {
    const refused = [
      `/@asset/x.js?f=${path.join(tmp, "outside/secret.txt")}`,
      `/@image/x.png?f=${path.join(tmp, "outside/secret.txt")}`,
      `/@asset/x.js?f=${root}/../outside/secret.txt`,
      `/@asset/x.js?f=../outside/secret.txt`,
      `/@image/leak.png?f=${path.join(root, "src/assets/leak.png")}`,
      `/@asset/x.js?f=${path.join(root, ".git/config")}`,
      `/@asset/x.js?f=${root}/src/../.env`,
      `/@asset/x.js?f=/etc/hostname`,
    ];
    for (const url of refused) {
      const response = await get(url);
      expect({ url, status: response.status }).toEqual({ url, status: 404 });
    }
  });
});
