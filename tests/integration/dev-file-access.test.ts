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
  writeTsconfig(root);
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

function writeTsconfig(directory: string) {
  fs.writeFileSync(
    path.join(directory, "tsconfig.json"),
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
}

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

// The dev server runs from the web app's folder; its image comes from a sibling package.
describe("pletivo dev /@image/ in a workspace member", () => {
  let workspace: string;
  let site: DevServer;

  beforeAll(async () => {
    workspace = path.join(tmp, "workspace");
    const web = path.join(workspace, "packages/web");
    fs.mkdirSync(path.join(workspace, ".git"), { recursive: true });
    fs.mkdirSync(path.join(workspace, "packages/ui"), { recursive: true });
    fs.mkdirSync(path.join(web, "src/pages"), { recursive: true });
    fs.writeFileSync(path.join(workspace, "package.json"), JSON.stringify({ private: true, workspaces: ["packages/*"] }));
    fs.writeFileSync(path.join(workspace, ".env"), "SECRET=1");
    fs.copyFileSync(png, path.join(workspace, "packages/ui/logo.png"));
    fs.writeFileSync(path.join(web, "package.json"), JSON.stringify({ name: "web", private: true }));
    writeTsconfig(web);
    fs.writeFileSync(
      path.join(web, "src/pages/index.tsx"),
      `import logo from "../../../ui/logo.png";

export default function Page() {
  return <html><body><img src={logo.src} /></body></html>;
}
`,
    );
    site = await startDevServer({ cwd: web, args: ["--no-restart"] });
  });

  afterAll(async () => {
    await site?.stop();
  });

  test("serves the sibling package's image and refuses the workspace's .env", async () => {
    const html = await (await fetch(`${site.url}/`)).text();
    const urls = [...html.matchAll(/"(\/@image\/[^"]+)"/g)].map((match) => match[1].replaceAll("&amp;", "&"));
    expect(urls).toHaveLength(1);
    expect((await fetch(`${site.url}${urls[0]}`)).status).toBe(200);
    expect((await fetch(`${site.url}/@asset/x.js?f=${path.join(workspace, ".env")}`)).status).toBe(404);
    expect((await fetch(`${site.url}/@asset/x.js?f=${path.join(tmp, "outside/secret.txt")}`)).status).toBe(404);
  });
});

// Without a .git the workspace search runs up to /; a workspace holding the home directory is not served.
describe("pletivo dev /@image/ in a workspace that contains the home directory", () => {
  let home: string;
  let site: DevServer;

  beforeAll(async () => {
    home = path.join(tmp, "home");
    const web = path.join(home, "packages/web");
    fs.mkdirSync(path.join(home, "packages/ui"), { recursive: true });
    fs.mkdirSync(path.join(web, "src/pages"), { recursive: true });
    fs.writeFileSync(path.join(home, "package.json"), JSON.stringify({ private: true, workspaces: ["packages/*"] }));
    fs.writeFileSync(path.join(home, "packages/ui/logo.png"), "ui logo");
    fs.writeFileSync(path.join(web, "package.json"), JSON.stringify({ name: "web", private: true }));
    fs.writeFileSync(path.join(web, "hero.png"), "hero");
    writeTsconfig(web);
    fs.writeFileSync(path.join(web, "src/pages/index.tsx"), "export default function Page() {\n  return <html><body /></html>;\n}\n");
    site = await startDevServer({ cwd: web, args: ["--no-restart"], env: { ...process.env, HOME: home } });
  });

  afterAll(async () => {
    await site?.stop();
  });

  test("serves the project's own files and refuses the sibling package", async () => {
    expect((await fetch(`${site.url}/@image/x.png?f=${path.join(home, "packages/web/hero.png")}`)).status).toBe(200);
    expect((await fetch(`${site.url}/@image/x.png?f=${path.join(home, "packages/ui/logo.png")}`)).status).toBe(404);
  });
});
