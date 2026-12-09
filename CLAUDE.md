# Pletivo

Bun-powered static site generator with JSX/TSX pages, file-based routing, content collections (Zod), and Preact islands. Also runs inside Astro as an integration.

## Commands

```bash
bun install                              # Install dependencies (Bun workspaces)

# Dev & build (run from an example project)
bun run --cwd examples/basic dev         # Dev server with HMR (port 3000)
bun run --cwd examples/basic build       # Static build → dist/

# Tests
bun test                                 # All tests
bun test tests/unit/router.test.ts       # Single test file
bun test tests/unit/                     # Test directory
bun test packages/workers/test           # Workers host (its own CI step)

# Astro's official examples: build with Astro and pletivo, compare (docs/todos/024)
bun tests/astro-examples/run.ts [--astro <checkout>] [--only basics,blog]

# Astro's own test fixtures (a fixed subset): build with Astro and pletivo, compare (docs/todos/028)
bun tests/astro-fixtures/run.ts --astro <checkout> [--only a,b] [--pletivo <checkout>]

# Benchmark (pletivo vs native Astro build)
scripts/benchmark.sh                     # 5 runs (default)
RUNS=10 scripts/benchmark.sh
ONLY=pletivo scripts/benchmark.sh
```

The workers playground consumes published `@kompjutr/do@0.1.2`; `bun install` needs no sibling checkout.

`@pletivo/astro-jsx-pages` uses Node (not Bun) and has its own scripts:
```bash
cd packages/astro-jsx-pages
bun run build     # tsc → dist/
bun run test      # node --test
```

No linter or formatter is configured.

## Project Structure

Bun workspace monorepo. The engine is split by *what host it can run on*, so a
second host (a Cloudflare Worker isolate) can reuse everything that is not Bun:

- **`packages/runtime`** — `@pletivo/runtime`. What ships into the output and runs at render time: JSX runtime (SSR), astro shim, islands, hydration, base-path. Zero host dependencies; the only import outside itself is `node:async_hooks`.
- **`packages/core`** — `@pletivo/core`. Host-agnostic logic: router, i18n, markdown pipeline, content collections, astro-host types, routes adapter, paginate, image service. May use `node:path`/`url`/`events`/`crypto` and pure-JS npm deps, but never `Bun.*`, `node:fs`, or `node:child_process`.
- **`packages/pletivo`** — the Bun host, published to npm as `pletivo`: CLI, build, dev server with HMR, Bun loader plugins, CSS pipeline (Tailwind v4), incremental cache, astro-host runner, and the Bun `ContentHost` implementation. `runWithBunContentRuntime()` enters the explicit `ContentRuntime`; collection state is not a process-global host singleton.
- **`packages/workers`** — `@pletivo/workers`, published to npm as source for a host Worker's bundler to compile (`packages/workers/README.md`). The Cloudflare Worker host: `@astrojs/compiler` as Go wasm in-isolate, import rewriting against a virtual module graph, Tailwind v4 from a virtual file map. `compileProject` orchestrates `src/compile/` (walk, resolve, compile, link, emit). The isolate's logic is the typed `src/isolate-entry.ts`, bundled into the committed `src/generated/runtime-modules.ts` by `scripts/build-runtime.ts`. `bun run typecheck` covers the host, its tests and both examples, including the Durable Object playground. See `docs/todos/016` for where it diverges from Bun and `docs/todos/023` for the live workspace.
- **`packages/astro-jsx-pages`** — Babel+Vite plugin enabling TSX pages inside Astro. Built with tsc.
- **`examples/`** — `basic` (pletivo-native), `basic-astro`, `basic-astro-native`.

Neither `runtime` nor `core` has a build step. Both are published as source for
`@pletivo/workers`. The `pletivo` tarball does not depend on them: the release
packager copies their source under `pletivo/src/_internal/` and rewrites real
module specifiers to package-private `#pletivo/*` imports. This keeps one
runtime module record while producing a self-contained `pletivo` tarball.

`tests/unit/package-boundaries.test.ts` enforces the split. If it fires, the
layering is broken — do not weaken it.

A handful of re-export stubs remain in `packages/pletivo/src/` on purpose:
`runtime/{jsx-runtime,hooks,astro-shim}.ts` and `content/index.ts` are named in
the package's `exports`, and Node forbids an `exports` target outside the package
directory. `runtime/astro-container.ts`, `runtime/middleware.ts` and
`i18n/virtual-module.ts` are pinned by `pletivoSrcDir` string paths in
`astro-plugin.ts`, and `mdx-content.ts` likewise in `mdx-plugin.ts`.

## Release

One tag publishes four packages at the tag's version: `@pletivo/runtime`,
`@pletivo/core`, `@pletivo/workers`, then `pletivo`, in that dependency order.
Astro JSX pages stays private. The package.json `version` fields are not read.

`bun run package:pletivo --version X --output DIR` stages and packs all four and
prints one `<package>=<tarball>` line each. The three libraries ship their `src/`
as it is, with `workspace:*` siblings pinned to `X`. `pletivo` is self-contained —
core and runtime source copied under `pletivo/src/_internal/`, their specifiers
rewritten to package-private `#pletivo/*` imports. `tests/consumer-typecheck.ts`
and `tests/workers-consumer-check.ts` install the exact tarballs into an empty
npm project before anything is published via npm OIDC. Release never publishes a
live workspace directory; each source manifest's `prepublishOnly` refuses it.

Release is triggered by pushing a `v*` tag (`.github/workflows/release.yml`).

```bash
# 1. Check existing tags to determine the next version
git tag -l 'v*' --sort=-v:refname | head -5

# 2. Push all commits to main
git push origin main

# 3. Create and push the tag (triggers the release workflow)
git tag v<version> && git push origin v<version>

# 4. Watch the pipeline
gh run watch $(gh run list --workflow=release.yml --limit=1 --json databaseId -q '.[0].databaseId') --exit-status
```

## Critical Invariants

- Island registry tracks islands per render pass — call `resetIslandRegistry()` between page renders or islands leak across pages.
- Island props must be JSON-serializable.
- Every host renders a page inside `runInPage(pageContext, …)` from the runtime shim. A render path that skips it leaves components reached from MDX content or a `.tsx` page without the page's `Astro.url`, `locals` and `response`, and nothing fails loudly.
- **Bun applies tsconfig `paths` at run time, not just in `tsc`.** `preact/hooks` is mapped to the SSR no-op stub, which is correct for SSR and wrong for anything building a client bundle. Re-rooting a resolve does not escape it — Bun walks up from the resolve base to find a tsconfig, and node_modules sits under the repo root. `islandPlugin()` therefore resolves preact subpaths through preact's own `exports` map. See `docs/todos/013`; this shipped broken for months because the build stayed green.
- On the Bun host, a page renders through the project's Astro middleware (`renderPage` in `build.ts` and in `dev.ts`), and so does every other route Astro runs it for: endpoints, config redirects to a path (not to another site), i18n fallback routes (with Astro's i18n step first) and dev's 404 page. A render path that calls the component directly skips it, and the page renders without the `locals`, redirects and rewrites the middleware sets. A rewrite target shares the rewriting page's `locals`, as in Astro. The middleware's module graph is part of the incremental cache key. In a build, the middleware runs before the CSS plan, so it sees a page without the CSS, hoisted scripts and doctype `writeHtml` adds; dev injects them first, as Astro does. So a page component's render carries a marker comment through the middleware (`PAGE_RENDER`, removed before writing). Written as a page, even when the middleware rewrapped it: the page's own response, a text body that still contains the marker, or (a comment-stripping middleware drops it) a text body with HTML tags after a page rendered. Any other body is written byte for byte. Never decide this by content-type alone. The known miss, a middleware's own HTML after `next()` getting the page's doctype and CSS, goes away only when middleware runs after the CSS plan.
- Hoisted `.astro` CSS is emitted in **import-graph order** (depth-first post-order from the page module), not in loader or render order. That order is what the cascade resolves ties by. See `docs/todos/014`.
- A thrown `astro:config:setup` does not disable the integration for the process. The failure lands in `host.setupErrors`, rides on the dev error overlay, and the hook is re-run on every file change (rate-limited on requests) until it passes. Hooks are therefore re-entrant: the retry context dedupes `injectRoute` / `injectScript` / `updateConfig` so a partially-applied hook does not register its side effects twice.
- Build CSS is chunked by *the set of page entries that reach a CSS module* (`planJsImportedCss`), one stylesheet per set plus a shared sheet. A page whose module graph wasn't collected this build — restored from the incremental cache, or a dynamic route whose module was never imported — has unknown reach and must link **every** group; dropping that fallback silently loses CSS. The walk follows static imports and `import()` with a string specifier. On a full build, anything it can't attribute (hoisted-script CSS, a computed `import()`, a bare or aliased specifier) goes in the shared sheet, never nowhere; on a warm build some of it is lost, see `docs/todos/026`. A cached page is not rendered, so a module its render imports dynamically does not load: the cache entry lists the graph modules the page reaches only through `import()` (`dynamicModules`; their nodes once per cache in `dynamicNodes`, a framework component's in-memory `<style>` text in `virtualCss`), and the build puts them back before the plan where no module loaded, dropping a stylesheet deleted since. The warm walk then equals a full build's.
- Without a Tailwind entry, every `src/**/*.css` except CSS Modules ships in the shared sheet (`concatSourceCss`). Per page, that is Astro's import order. Across pages, it is a topological merge of the page walks into one sheet (`importOrderedCss`); files two pages order differently keep first-seen order. A file another source file `@import`s is emitted just before its importer, and that `@import` dropped. Other `@import`s and the first `@charset` move to the top of the sheet. Files no page imports come first, in path order; Astro drops them. Dev uses the same walk, but only over the pages rendered so far in the process (`collectPageModuleCss` registers each as an entry): the served page's own imports are in build's order, while a file only unvisited pages import counts as unimported and comes first, so the sheet can change as pages are visited. See `docs/todos/014`.
- In an Astro project each finished sheet is inlined as `<style>` or linked, decided once per sheet as Astro does (`build.inlineStylesheets`, `vite.build.assetsInlineLimit`, `assets-inline.ts`); an inlined sheet is not written to `dist/`. Adjacent inline CSS merges with the page's own block. A page restored from the incremental cache is not read unless its CSS head markup (`cssHead`) changed; then the markup is swapped in place (whitespace between tags may differ, for HTML minifiers). If it is not found, or the page had `</head>` but empty markup, the page is rendered again after `bundleCss`; a page without `</head>` is left untouched. A plain build deletes the cache, and one that does not reach `persist()` leaves it loading empty.
- `url()` targets in CSS are rewritten to hashed files by `css-assets.ts` *before* Bun loads the stylesheet, because Bun inlines everything up to 131,071 B as base64 and exposes no threshold. The rewritten URL carries a placeholder origin (`https://pletivo-asset-placeholder.invalid`) — Bun fails the build on an absolute `url(/…)` it cannot resolve but leaves `http(s):` alone — which `stripCssAssetPlaceholders` removes from the built CSS. Extraction is off unless `configureCssAssets` ran, so dev keeps inlining. CSS pletivo emits without Bun (source sheets under `srcDir`, Tailwind's output, `.astro` `<style>`, SCSS output, CSS Modules) is rewritten by `rewriteSourceCssAssetUrls` instead, with the real URL or a `data:` URI, and in dev with a `/@asset/` URL; a target that is not a file stays as written. The Workers host does the same (`rewriteCssAssets(…, "as-written")`).
- Build stylesheets are minified (`css-minify.ts`), dev ones are not. The minify pass marks every `@import` and `url()` external, so it is a pure text transform: nothing is resolved, inlined or expanded. Tests that assert on emitted CSS must anchor on minified output (`.sel{prop:value}`).
- `pletivo dev` is two processes: a supervisor parent and the server child (`PLETIVO_DEV_CHILD=1`). The child exits with `RESTART_EXIT_CODE` (75) when `astro.config.*`, `pletivo.config.*` or any project module they import changes — the astro host is built once per process and Bun plugins cannot be unregistered, so a new process is the only way to apply a new config. The parent also restarts a crashed child with backoff, up to a small budget, then exits with the child's code so an external supervisor can take over. `--no-restart` turns both off, which also switches the config watcher off.

## Incremental build — dep tracking limits

`build` is a full rebuild by default; pass `--incremental` to opt into the cache (which lives in `node_modules/.pletivo/cache/`). Two layers feed the dep tracker:

1. **Static ESM graph** (`incremental/import-graph.ts`) — parses page source with Bun's transpiler + `@astrojs/compiler` for `.astro` + `@mdx-js/mdx` for `.mdx` + the compiled module for `.md` (its `layout:`) + the project's framework compiler for `.svelte`/`.vue` (the server module, so nested components and their imports are deps). Catches any module reachable through a static `import` / `import()`, and through `import.meta.glob` / `Astro.glob`: their matches are deps, and so is each glob, fingerprinted by the files it matches (not a listing of its base), so a file that comes to match re-renders the page. Bare specifiers go through the nearest tsconfig's `paths`/`baseUrl` first, spelled as written, so a file reached through a symlink keeps its path inside the project.
2. **Runtime capture** (`incremental/dep-tracker.ts`) — AsyncLocalStorage-scoped `recordRuntimeDep(path)` calls fired from `getCollection`, `probeAndRegisterImage`, and the `glob()` loader.

**What is NOT tracked (known limitation, only relevant under `--incremental`):** direct `Bun.file()` / `fs.readFile()` / `import()` calls in user components that read an arbitrary data file. There is no general-purpose way to intercept these without monkey-patching globals. Nor are modules outside the project root, which the static graph stops at (a page's import or a middleware's), and package files, which count only through `bun.lock`. Workarounds:

- Route the read through a content collection (`getCollection` is tracked).
- Use static ESM `import` for JSON / data modules (`import data from "./data.json"` is in the static graph).
- For one-off external data changes, run a plain `pletivo build` (full rebuild) or `pletivo build --incremental --clean`.

Run `--incremental --clean` after upgrading pletivo or after any environment change you suspect the cache isn't catching. It clears `dist/` as well as the cache and renders everything, as a plain build does, then leaves a fresh cache behind.
