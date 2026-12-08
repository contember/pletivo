// Pletivo does not run Astro middleware yet. A project's src/middleware and an addMiddleware()
// registration are named in a warning, in build and dev, instead of being skipped silently.
import { afterAll, expect, test } from "bun:test";
import fs from "fs/promises";
import path from "path";
import { startDevServer } from "../support/dev-server";

const cli = path.resolve(import.meta.dir, "../../packages/pletivo/src/cli.ts");
const root = path.join(import.meta.dir, "../fixture-prepare/fatal-middleware");

const FILE_WARNING = "[pletivo] src/middleware.ts: Astro middleware is not run; pages render as if it were absent";
const ADDED_WARNING =
  "[pletivo] adds-middleware: middleware ./src/added-middleware.ts added through addMiddleware() is not run; pages render as if it were absent";

afterAll(async () => {
  await fs.rm(path.join(root, "dist"), { recursive: true, force: true });
});

test("build warns by name for src/middleware and addMiddleware(), and still builds", async () => {
  const child = Bun.spawn(["bun", cli, "build"], { cwd: root, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  const output = stdout + stderr;
  expect(await child.exited).toBe(0);
  expect(output).toContain(FILE_WARNING);
  expect(output).toContain(ADDED_WARNING);
}, 60_000);

test("dev warns by name at startup", async () => {
  const server = await startDevServer({ cwd: root, args: ["--no-restart"] });
  try {
    expect(server.output()).toContain(FILE_WARNING);
    expect(server.output()).toContain(ADDED_WARNING);
  } finally {
    await server.stop();
  }
}, 30_000);
