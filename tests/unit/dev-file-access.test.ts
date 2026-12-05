import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createDevFileServer } from "../../packages/pletivo/src/dev-file-access";

// A project root and, beside it, a directory standing in for the rest of the machine.
let tmp: string;
let root: string;
let serve: Awaited<ReturnType<typeof createDevFileServer>>;

beforeAll(async () => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pletivo-dev-file-access-")));
  root = path.join(tmp, "project");
  const outside = path.join(tmp, "outside");
  fs.mkdirSync(path.join(root, "src/assets"), { recursive: true });
  fs.mkdirSync(path.join(root, ".git"), { recursive: true });
  fs.mkdirSync(path.join(root, "node_modules/pkg"), { recursive: true });
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(root, "src/assets/hero.png"), "hero");
  fs.writeFileSync(path.join(root, "src/assets/form.js"), "form");
  fs.writeFileSync(path.join(root, "src/assets/..notes.txt"), "notes");
  fs.writeFileSync(path.join(root, "node_modules/pkg/logo.svg"), "logo");
  fs.writeFileSync(path.join(root, ".git/config"), "git config");
  fs.writeFileSync(path.join(root, ".env"), "SECRET=1");
  fs.writeFileSync(path.join(root, ".env.local"), "SECRET=2");
  fs.writeFileSync(path.join(outside, "secret.txt"), "outside");
  fs.symlinkSync(path.join(outside, "secret.txt"), path.join(root, "src/assets/leak.png"));
  fs.symlinkSync(outside, path.join(root, "src/linked-dir"));
  fs.symlinkSync(path.join(root, ".env"), path.join(root, "src/assets/env.png"));
  fs.symlinkSync(path.join(root, "src/assets/hero.png"), path.join(root, "src/assets/alias.png"));
  fs.mkdirSync(path.join(root, "config"));
  fs.writeFileSync(path.join(root, "config/credentials"), "credentials");
  fs.mkdirSync(path.join(root, "packages/web"), { recursive: true });
  fs.symlinkSync(path.join(root, "config/credentials"), path.join(root, "packages/web/.env"));
  fs.symlinkSync(path.join(root, "config"), path.join(root, "packages/web/.git"));
  fs.writeFileSync(path.join(root, "src/assets/script.txt"), "script");
  fs.symlinkSync(path.join(root, "src/assets/script.txt"), path.join(root, "src/assets/script.js"));
  serve = await createDevFileServer(root);
});

afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

async function get(kind: "image" | "asset", f: string | null) {
  const response = await serve(kind, f);
  return { status: response.status, body: await response.text() };
}

describe("dev /@image/ and /@asset/ file access", () => {
  test("serves a file inside the project root", async () => {
    expect(await get("image", path.join(root, "src/assets/hero.png"))).toEqual({ status: 200, body: "hero" });
    expect(await get("asset", path.join(root, "src/assets/form.js"))).toEqual({ status: 200, body: "form" });
    expect(await get("image", path.join(root, "node_modules/pkg/logo.svg"))).toEqual({ status: 200, body: "logo" });
  });

  test("a name that merely starts with two dots is still inside the root", async () => {
    expect(await get("asset", path.join(root, "src/assets/..notes.txt"))).toEqual({ status: 200, body: "notes" });
  });

  test("a symlink that stays inside the root is served", async () => {
    expect(await get("image", path.join(root, "src/assets/alias.png"))).toEqual({ status: 200, body: "hero" });
  });

  test("refuses an absolute path outside the root", async () => {
    expect(await get("asset", "/etc/hostname")).toEqual({ status: 404, body: "Asset not found" });
    expect(await get("image", path.join(tmp, "outside/secret.txt"))).toEqual({ status: 404, body: "Image not found" });
  });

  test("refuses .. traversal out of the root", async () => {
    expect((await get("asset", `${root}/src/assets/../../../outside/secret.txt`)).status).toBe(404);
    expect((await get("asset", `${root}/../outside/secret.txt`)).status).toBe(404);
    expect((await get("asset", "../outside/secret.txt")).status).toBe(404);
    expect((await get("asset", "../../../../../../../../etc/hostname")).status).toBe(404);
  });

  test("a relative path is resolved against the root, not the process cwd", async () => {
    expect(await get("asset", "src/assets/form.js")).toEqual({ status: 200, body: "form" });
  });

  test("refuses a symlink that leads out of the root", async () => {
    expect((await get("image", path.join(root, "src/assets/leak.png"))).status).toBe(404);
    expect((await get("asset", path.join(root, "src/linked-dir/secret.txt"))).status).toBe(404);
  });

  test("refuses .git and .env files inside the root", async () => {
    expect((await get("asset", path.join(root, ".git/config"))).status).toBe(404);
    expect((await get("asset", path.join(root, "src/../.git/config"))).status).toBe(404);
    expect((await get("asset", "../../.git/config")).status).toBe(404);
    expect((await get("asset", path.join(root, ".env"))).status).toBe(404);
    expect((await get("asset", path.join(root, ".env.local"))).status).toBe(404);
    expect((await get("image", path.join(root, "src/assets/env.png"))).status).toBe(404);
  });

  test("refuses .git and .env however the path to them is spelled", async () => {
    const aliasRoot = path.join(tmp, "alias-root");
    fs.symlinkSync(root, aliasRoot);
    expect((await get("asset", path.join(aliasRoot, ".env"))).status).toBe(404);
    expect((await get("asset", path.join(aliasRoot, ".git/config"))).status).toBe(404);
    if (fs.existsSync("/proc/self/root")) {
      expect((await get("asset", `/proc/self/root${root}/.env`)).status).toBe(404);
    }
  });

  // The rules apply to the file that is read. An alias grants nothing its target's own path does not.
  test("a symlink named .env, or a .git symlink, serves the project file it points at", async () => {
    expect(await get("asset", path.join(root, "config/credentials"))).toEqual({ status: 200, body: "credentials" });
    expect(await get("asset", path.join(root, "packages/web/.env"))).toEqual({ status: 200, body: "credentials" });
    expect(await get("asset", path.join(root, "packages/web/.git/credentials"))).toEqual({ status: 200, body: "credentials" });
  });

  test("a symlink is served with the content type of the name the page asked for", async () => {
    const response = await serve("asset", path.join(root, "src/assets/script.js"));
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toStartWith("text/javascript");
    expect(await response.text()).toBe("script");
  });

  test("refuses the root itself, a directory, a missing file and an empty parameter", async () => {
    expect((await get("asset", root)).status).toBe(404);
    expect((await get("asset", path.join(root, "src"))).status).toBe(404);
    expect((await get("asset", path.join(root, "src/assets/missing.png"))).status).toBe(404);
    expect((await get("asset", "")).status).toBe(404);
    expect((await get("asset", null)).status).toBe(404);
  });

  test("a root reached through a symlink still serves its own files", async () => {
    const linkedRoot = path.join(tmp, "linked-project");
    fs.symlinkSync(root, linkedRoot);
    const viaLink = await createDevFileServer(linkedRoot);
    const response = await viaLink("image", path.join(linkedRoot, "src/assets/hero.png"));
    expect(response.status).toBe(200);
    expect((await viaLink("image", path.join(linkedRoot, "src/assets/leak.png"))).status).toBe(404);
  });
});

// A monorepo site imports images from sibling packages and the root node_modules, so the
// served root widens to the workspace the site is a member of, and no further.
describe("dev /@image/ and /@asset/ file access in a workspace", () => {
  let workspace: string;
  let site: string;

  function write(file: string, content: string) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }

  beforeAll(() => {
    workspace = path.join(tmp, "workspace");
    site = path.join(workspace, "packages/web");
    write(path.join(workspace, "package.json"), JSON.stringify({ workspaces: ["packages/*"] }));
    write(path.join(workspace, ".git/config"), "git config");
    write(path.join(workspace, ".env"), "SECRET=1");
    write(path.join(workspace, "packages/ui/logo.png"), "ui logo");
    write(path.join(workspace, "node_modules/.bun/icons@1.0.0/node_modules/icons/star.svg"), "star");
    write(path.join(site, "package.json"), JSON.stringify({ name: "web" }));
    write(path.join(site, "src/assets/hero.png"), "hero");
    write(path.join(tmp, "workspace-neighbour/secret.txt"), "neighbour");
  });

  test("serves the site's files, a sibling package's and the root node_modules'", async () => {
    const serveSite = await createDevFileServer(site);
    expect(await (await serveSite("image", path.join(site, "src/assets/hero.png"))).text()).toBe("hero");
    expect(await (await serveSite("image", path.join(workspace, "packages/ui/logo.png"))).text()).toBe("ui logo");
    expect(await (await serveSite("image", "../ui/logo.png")).text()).toBe("ui logo");
    const star = path.join(workspace, "node_modules/.bun/icons@1.0.0/node_modules/icons/star.svg");
    expect(await (await serveSite("image", star)).text()).toBe("star");
  });

  test("still refuses .git, .env and anything outside the workspace", async () => {
    const serveSite = await createDevFileServer(site);
    for (const requested of [
      path.join(workspace, ".git/config"),
      path.join(workspace, ".env"),
      "../../.git/config",
      "../../.env",
      "../../../workspace-neighbour/secret.txt",
      path.join(tmp, "workspace-neighbour/secret.txt"),
      "/etc/hostname",
    ]) {
      const response = await serveSite("asset", requested);
      expect({ requested, status: response.status }).toEqual({ requested, status: 404 });
    }
  });

  test("an ancestor whose workspaces do not list the site does not widen the root", async () => {
    const other = path.join(tmp, "unlisted");
    write(path.join(other, "package.json"), JSON.stringify({ workspaces: ["apps/*"] }));
    write(path.join(other, "packages/ui/logo.png"), "ui logo");
    write(path.join(other, "packages/web/package.json"), JSON.stringify({ name: "web" }));
    write(path.join(other, "packages/web/hero.png"), "hero");
    const serveSite = await createDevFileServer(path.join(other, "packages/web"));
    expect((await serveSite("image", path.join(other, "packages/web/hero.png"))).status).toBe(200);
    expect((await serveSite("image", path.join(other, "packages/ui/logo.png"))).status).toBe(404);
  });

  test("an ancestor that cannot be read leaves the project as the root instead of failing", async () => {
    const broken = path.join(tmp, "broken");
    write(path.join(broken, "packages/ui/logo.png"), "ui logo");
    write(path.join(broken, "packages/web/package.json"), JSON.stringify({ name: "web" }));
    write(path.join(broken, "packages/web/hero.png"), "hero");
    // A symlink to itself: reading it fails with ELOOP, not as a missing file, even as root.
    fs.symlinkSync(path.join(broken, "packages/package.json"), path.join(broken, "packages/package.json"));
    const serveSite = await createDevFileServer(path.join(broken, "packages/web"));
    expect((await serveSite("image", path.join(broken, "packages/web/hero.png"))).status).toBe(200);
    expect((await serveSite("image", path.join(broken, "packages/ui/logo.png"))).status).toBe(404);
  });

  test("a workspace above the site's own repository does not widen the root", async () => {
    const above = path.join(tmp, "above");
    write(path.join(above, "package.json"), JSON.stringify({ workspaces: ["site"] }));
    write(path.join(above, "other.txt"), "other");
    write(path.join(above, "site/package.json"), JSON.stringify({ name: "site" }));
    write(path.join(above, "site/.git/HEAD"), "ref: refs/heads/main");
    write(path.join(above, "site/hero.png"), "hero");
    const serveSite = await createDevFileServer(path.join(above, "site"));
    expect((await serveSite("image", path.join(above, "site/hero.png"))).status).toBe(200);
    expect((await serveSite("asset", path.join(above, "other.txt"))).status).toBe(404);
  });
});
