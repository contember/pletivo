# 016 — Workers host: known divergences from the Bun host

**Priority:** A-tier
**Status:** Open (documented, foundation landed)
**Area:** `@pletivo/workers`

`@pletivo/workers` renders the same sources as the Bun host inside a Cloudflare
Worker isolate, where there is no filesystem, no native addon, and no `eval`.
The compiler and the CSS engine had to be re-hosted, and re-hosting is where
divergence hides. These are the places the two hosts can disagree. Each was
measured, not estimated.

## Current host contracts

These contracts landed after the measurements below. They are the current baseline:

- Prepared sites use Artifact V2: a closed module graph with importer-aware
  resolutions. The parser rejects malformed, duplicate, dangling, unknown-version,
  and unsupported inputs. Fatal prepare diagnostics prevent emission; diagnostics
  stay outside the executable artifact and its canonical identity.
- The host parses an artifact once, at its boundary. `loadProjectArtifact`
  (`src/artifact.ts`) is the only parser: it validates the untrusted value and
  binds it to the host externals it may use, so a binding error surfaces when the
  artifact is loaded, not at the first executable route. `renderPage`, `projectPaths`
  and `compileProject` take the bound `ProjectArtifact`. With `artifactPath` the parse
  is reused while the file's source is unchanged.
- `PreparedSite.inputs` records the files `prepare` read — `package.json`, the
  lockfiles, the loaded astro and pletivo config, and for a workspace member the
  workspace root's `package.json`, lockfiles and `pnpm-workspace.yaml` as
  `workspace:<file>` — as `sha256` digests. A host older than the release that added
  the `workspace:` prefix rejects such an artifact as malformed at `$.inputs[i].path`;
  the artifact version did not change, so a flat site's artifact stays readable by both. `@pletivo/core/prepare-inputs` computes them, so a host that reads the project
  through another filesystem gets the same list. They are provenance, never program
  identity. With `artifactPath` the host compares them with
  the workspace and names changed ones in `x-pletivo-artifact-stale`: a warning, never a
  failure ([023 §10.4](023-live-workspace-architecture.md)).
- Node subpath imports (`#…`) resolve through the `imports` map of the importer's nearest
  `package.json`, by one resolver both `prepare` and this host use
  (`@pletivo/core/package-imports`); the Bun host leaves them to Bun. A package's own are
  closed into the artifact under the specifier as written. A project file's that names a
  project file stays live, like a relative import, so **the host's file map must hold the
  project's `package.json`**; one that names another package is the artifact's to answer. A
  map above the project root (a workspace's) can name files outside the project, which
  `prepare` carries, but not the project's own, which it refuses. It also refuses a query
  (`#x?raw`) on an import that leaves the project, since the artifact carries only modules;
  the Bun host answers it. Conditions are the ones
  carried packages get (`workerd`, `worker`, `browser`, `import`, plus `style` for an
  `@import`; `browser` and `import` in a `<script>`), so a map that tells hosts apart can
  answer them differently. Bun is looser than Node where this resolver is not: it accepts
  a `node:` target.
- `.astro` compiles with the artifact's `config.scopedStyleStrategy`, which `prepare`
  sets for every Astro project (its configured value, else Astro's `attribute`), as the
  Bun host does. Without an artifact the Workers host compiles with the compiler
  default `where`, while the Bun host gives a project with any `astro.config.*` the
  `attribute` strategy: the hosts agree only once the project is prepared. The field
  did not bump the artifact version: a host older than this field rejects an Astro
  project's new artifact as malformed at `$.artifact.config`, and an artifact prepared
  before it renders with `where` until it is prepared again.
- `.astro` also compiles with Astro's `compact` and `normalizedFilename`. `prepare`
  freezes `config.compressHTML` for every Astro project (its configured value, else
  Astro's `true`); the Workers host passes it as `compact`, and only when it is present
  passes `normalizedFilename`, the module's root-relative path with a leading `/`, as
  the Bun host does for a project with an `astro.config.*`. Both hosts then hash the
  same `data-astro-cid-*` scope ids as Astro, independent of the cwd. Like
  `scopedStyleStrategy`, the field did not bump the artifact version: a host older than
  it rejects the new artifact as malformed at `$.artifact.config`, and an artifact
  prepared before it compiles as it did (no `compact`, scope ids hashed from the compile
  path) until it is prepared again. For a carried `.astro` file outside the project root
  (`compilePath` starting `../`, e.g. a workspace's hoisted `node_modules`) both hosts
  deliberately diverge from Astro: Astro hashes the absolute path, which the Workers host
  does not know, so both pass the root-relative `../` path instead. The hosts agree with
  each other, and the scope id no longer depends on where the checkout lives
  (`test/fixture-outside-root`).
- Astro middleware runs on the Bun host only. `pletivo build` and `pletivo dev` run a
  project's `src/middleware.*` or `src/middleware/index.*` and each `addMiddleware()` entry
  around every page, in Astro's order (`pre`, the project's own, `post`). `prepare` refuses
  each by name for this host. On the Bun host, endpoints, i18n fallback pages and the dev
  server's 404 page still render without middleware.
- The isolate's logic is a typed module, `src/isolate-entry.ts`, bundled by
  `scripts/build-runtime.ts` into the committed `src/generated/runtime-modules.ts` with
  the runtime and protocol kept external; `test/runtime-modules.test.ts` fails when the
  committed output drifts. Per program the host emits only `pletivo-program.js`, a data
  module whose export names are type-checked against `IsolateProgram`.
- A `ProjectSnapshot` is a listing plus on-demand reads (`ProjectFiles`), not a copy of
  the project. The workspace store reads a text file on first use and an image when it
  is probed or served. Every lazy read is checked against the snapshot's revision; a
  write mid-render throws `WorkspaceSnapshotChangedError`, content reads carry it back
  across the isolate, and the host retries once before answering `503`
  ([023 §10.3](023-live-workspace-architecture.md)).
- `ProgramHash` identifies the exact executable module set. `IsolateKey` separately
  includes tenant, capability generation, host ABI, compatibility date and flags,
  outbound policy, and immutable environment inputs. Request data is not isolate identity.
- Content state belongs to an explicit `ContentRuntime`. Bun enters its long-lived
  runtime with `runWithBunContentRuntime()`; each Loader request enters the Worker
  runtime scope. Hosts do not install or mutate a process-global content host.
- Assets belong to the outer host through `ProjectAssetsView`. `info(source)` and
  `resolveOutput(path)` are demand-driven; an unrelated request does not scan or hash
  the project asset set. `sources()` lists the asset paths without reading them.
- `import.meta.glob` (`@pletivo/core/import-meta-glob`, shared with the Bun host) takes
  literal patterns rooted at `/` or relative to the importer, `!` exclusions, and the
  `eager`, `import`, `query` and legacy `as` options. Compiling replaces each call with a
  placeholder; linking expands it against the render's text files and asset paths, so a
  matching file added or removed needs no recompile. Aliased patterns, a pattern that
  leaves the project root, `base` and a `query` object are refused by name. Patterns match
  with picomatch, as Vite's tinyglobby does (`dot: false`): character classes and extglobs
  work, and a dot entry matches where a pattern segment names it. `Astro.glob(p)` in an `.astro` file is rewritten to
  `Astro.glob(import.meta.glob(p), () => p)` first, as Astro does. The Bun host expands
  the same calls from the source as written, over the files on disk, and `prepare`
  follows them, so a `.md` reached only through a glob has its package layout vendored.
- This is a static host. A page that exports `prerender = false` is rejected explicitly;
  the host does not pretend that an HTML-only return value implements HTTP SSR.
- Only `pletivo` is published. Release builds a self-contained staged tarball containing
  its private core/runtime source copies. `@pletivo/workers` remains private source for
  applications to bundle.
- Hosted-preview behaviour that differs from a static build, by design:
  - Processed `<script>` blocks are served unbundled, one ES module per file, as a Vite
    dev server serves them; bare imports resolve through the artifact's browser graph
    (`browserResolutions`). Packages are pre-bundled by `pletivo prepare`, as Vite's
    dependency optimizer does, with `process.env.NODE_ENV` as `"development"`. A CSS import
    from a script is applied as a `<style>` when it runs, with no Tailwind or `@import`
    processing.
  - `trailingSlash`, config `redirects` and i18n's default-locale and fallback redirects
    are HTTP 301/302 responses, where a static build writes meta-refresh pages.
  - Tailwind always compiles against the host-embedded release, not the project's
    vendored one.
  - `Astro.preferredLocale` stays unset: the isolate does not see request headers.
- `injectScript("page")` scripts reach the host already bundled. `pletivo prepare` bundles
  them on Bun into one browser module, packages and Vite virtual modules included, and
  stores it in `scripts.page`. The Workers host and `pletivo build` both write that module
  inline on every page, so the two agree byte for byte. The bundle is frozen at prepare
  time. If a page script reaches a project file, the artifact's `inputs` do not record
  that file, so an edit to it neither shows in the bundle nor marks the artifact stale
  until `prepare` runs again. A project file is reached by a relative import, or by a Vite
  plugin whose `load()` returns one. Example: `@astrojs/alpinejs` with an `entrypoint`
  option. That integration cannot reach this limit yet: pletivo calls no plugin's
  `configResolved`, so its `entrypoint` is never set. Recording the files after the
  bundle reads them would leave a window in which a racing edit reads as current, which
  is the race `inputs` are digested before loading to avoid.
- `example-playground/` is the sole live-workspace reference: the Durable Object owns
  the workspace, `ContentFiles`, and DO-self content binding. `example/` is an
  intentionally request-scoped, content-free preview.

## 1. The Tailwind candidate scanner is a re-implementation

`@tailwindcss/oxide` is a native scanner that walks the filesystem — it cannot
run in an isolate. The candidate extractor is a JS re-implementation of oxide's
boundary rules (`crates/oxide/src/extractor/boundary.rs`).

Measured against `@tailwindcss/oxide` 4.3.3 over 7569 files from this repo:

- oxide reports 1039 candidates; **80 are missed**
- of those 80, **2 compile to CSS** under the default design system:
  - `border` — from CSS text inside a `<style>` block
  - `table` — from the word in markdown prose
- of the 7178 *extra* spans the JS scanner reports, **0 compile to anything**

Neither of the two is a class any page applies, so no page in the corpus renders
differently. But the two hosts *can* emit different CSS, and this is the seam it
would come through. Over-extraction is safe (Tailwind only builds candidates
that resolve); under-extraction is the risk.

## 2. `@source` globs are not applied

The current page pipeline supplies candidates from rendered class attributes and
injected scripts; it does not evaluate filesystem globs. `@source` therefore cannot add
or remove candidate files. This is an explicit unsupported difference, not a guaranteed
superset: a class named only in an `@source` file would be missing.

## 3. Tailwind JS plugins and configs compile in their own isolate

Tailwind calls a `@plugin` or `@config` module synchronously during `compile()`, and the
host worker cannot evaluate one. `pletivo prepare` bundles each target into one ES module
(`tailwind-module:<digest>`, resolved from the stylesheet that names it), and Tailwind
itself into `tailwind-runtime:v1`; a page whose Tailwind closure has such a rule compiles
in a Loader isolate holding that Tailwind, the compile entry and those modules. The
divergences that remain:

- Only installed packages: a project-local plugin file is refused by `prepare`, because
  the artifact records no input that would mark it stale when that file changes. That
  includes the usual `@config "./tailwind.config.js"`, so `@config` works only for a
  config shipped in a package, and a workspace package linked into `node_modules` (its
  real path is outside it). An unanswered rule's path is classified by the host as
  written but by `prepare` after symlinks: a project file linked into `node_modules`
  reads as `tailwind-module-not-a-package` though `prepare` would bundle it.
- Only through `@import`: a rule in a stylesheet a page reaches only by `@reference` fails
  the render naming that limit; `prepare` does not scan `@reference` targets.
- No Node built-ins: a plugin that needs one is refused by `prepare`. On Bun it would run.
- No file paths: the module id is the digest of the bundle, so it must not depend on the
  machine. `__dirname` is `"/"` and `__filename` `"/index.js"` in every bundled module,
  ES modules included, where a `typeof __dirname === "undefined"` guard now reads a
  string. A CommonJS module reading `module.id` or `module.path`, which Bun inlines as a
  working-directory-relative path, is refused by `prepare`.
- The target resolves with `node`, `import`, `require` conditions; dependencies are
  bundled for the browser target, so a dependency with a distinct `browser` entry gets
  that one. A CommonJS module compiled from ESM (`__esModule`) gives its `default`, as
  Bun's import does; Node's would give the `exports` object.
- Two Tailwinds: a page without such a rule compiles with the host's `tailwindcss` (a peer
  dependency), a page with one with pletivo's own, which `prepare` bundles into the
  artifact (about 300 KB) only for a project with such a rule, so the host bundle carries
  no copy of it. Both compile against the stylesheets the host passes as `tailwind`. The
  `v1` in the module id is its contract with the host's isolate entry. An artifact with no
  such module fails the rule as `missing`, which `prepare` fixes; one whose module has
  another contract fails as `tailwind-runtime-unsupported`, which only a `prepare` by a
  pletivo released with the host fixes.

## 4. `wasm_exec` is vendored, and it used to clobber `process`

`@astrojs/compiler` is a Go wasm binary and needs Go's `wasm_exec` glue. The
package's *browser* chunk does an unconditional
`Object.defineProperties(globalThis, {fs, process})` — under Bun that replaced
`globalThis.process` outright and `process.env` became `undefined`.

The vendored copy guards both installs the way `@astrojs/compiler`'s own *node*
build does. `test/vendor-wasm-exec.test.ts` re-derives the file from the
installed package, so an upgrade that moves that chunk or that line fails loudly
instead of silently reintroducing the clobber.

Related constraint: the Go program owns a single `globalThis` slot, so **two
compilers cannot coexist in one process**. Parity tests run the two hosts in
separate processes for that reason.

## 5. Import rewriting is bounded by the module prologue

`@astrojs/compiler` leaves user imports exactly as written (`resolvePath` is
only consulted for client-directive component paths), so the Workers host
rewrites specifiers itself. It rewrites static imports **only inside the run of
import statements the module opens with**.

This is not conservatism for its own sake. The compiler puts the page body in a
template literal, so a page whose visible copy contains

```astro
import Layout from "../components/Layout.astro";
```

emits that line at column 0 — indistinguishable from a real import to any
line-anchored pattern. The original spike rewrote it and corrupted the page.
Verified fixed: the same input now leaves the body text untouched.

Consequences:

- an import placed *after* other statements is left alone — a missing module at
  bundle time, which is loud, rather than silently rewritten page copy
- dynamic `import()` is still matched anywhere, since it can legitimately sit in
  a function body; page copy containing a literal `import("./x")` would be
  rewritten

## 6. `resolveSpecifier` normalises away a leading `/`

Module-graph keys are root-relative without a leading slash
(`src/components/Layout.astro`). `resolveSpecifier` drops empty and `.` segments, so an
importer passed as `/src/pages/index.astro` resolves to the same key; a `..` that
climbs past the root is dropped too. File-map keys get the same treatment on the way in
(`normalizeProjectPath`, applied by `src/compile/project-files.ts`), and two keys that
normalize to one path are a `ModuleIdentityCollisionError`. Forgiving rather than
wrong.

## 7. Where the MVP stops

The Workers host renders `.astro`, `.tsx`/`.ts` and `.md` for static routes, end
to end, in real workerd. Measured HTML parity against `pletivo build` on the same
sources — nothing normalised on either side, but for the one named exception below:

| fixture | pages | byte-identical | before the transpiler |
|---|---|---|---|
| `tests/fixture-astro-styles` | 4 | **4** | 0 |
| `tests/conformance/fixtures/css-cascade-order` | 4 | **4** | 3 |
| `packages/workers/test/fixture-tailwind` | 2 | **2**, CSS delivery excepted | — |
| `packages/workers/test/fixture-dynamic-routes` | 8 | **8** | — |
| `packages/workers/test/fixture-content` | 5 | **5** | — |
| `packages/workers/test/fixture-vendor` | 1 | **1** | — |
| `packages/workers/test/fixture-images` | 2 | **2** | — |
| `tests/fixture-astro-hoisted-imports` | 1 | 0 | 0 |

Only `fixture-tailwind` holds a `.css` file at all, so it is the only row the CSS
fork touches: one node is removed from each side (the `<link>` there, the leading
`<style>` here) and the rest of both pages still matches byte for byte. Everything
else is unnormalised on both sides.

The Tailwind fixture no longer compares an emitted `assets/styles.*.css`, because
this host emits none. It compares the engine instead: the same entry compiled with
the same project-wide candidate set is **8744 bytes, byte-identical** to the
Tailwind portion of what a `pletivo build` running the real `@tailwindcss/node` +
`@tailwindcss/oxide` wrote. All 16 utilities compile on both sides, so the JS
candidate scanner and oxide agree here — see §1 for where they provably do not.
Plus two checks the file comparison never made: every class the rendered page
applies is found by the scanner, and every one of those that is a utility is in the
CSS that page carries. All of it gated in `bun test` rather than run by hand.

### The transpiler seam

`@astrojs/compiler` copies `.astro` frontmatter into its output verbatim and the
Worker Loader takes JavaScript, so `export interface Props` — the documented
Astro idiom, in 15 of this repo's own 142 `.astro` files — used to arrive as
unparseable JavaScript. `src/transpile.ts` now runs sucrase over every generated
module in the **host** worker, ahead of the Loader. The same seam compiles JSX,
which is what put `.tsx` pages in reach.

Sizes, measured rather than guessed — `bun build --target=node --minify`, gzipped:

| candidate | minified | gzipped |
|---|---|---|
| `ts-blank-space` | 3.65 MB | 1.01 MB |
| `sucrase` | 298 KB | **62 KB** |

`ts-blank-space` looks like the minimal choice — it only blanks out type syntax —
but it depends on the whole `typescript` package for the parse, so it is 16×
larger on the wire, and it cannot do JSX. Its Node-only CLI deps (`mz`,
`pirates`, `commander`, `tinyglobby`) stay out of the bundle: esbuild takes
sucrase's `module` field, and `test/transpile.test.ts` fails if any of them or a
>150 KB gzip ever appears.

**`keepUnusedImports: true` is load-bearing, not a preference.** Sucrase's
default TypeScript transform elides unused imports, including the
`import * as $$module1` the Astro compiler emits and never references by name.
Dropping it would silently move the CSS cascade, since `collectSpecifiers` reads
the same prologue. With the flag, a module containing no TypeScript comes back
**byte-identical**, so the transform cannot disturb anything that already
rendered. Explicit `import type` is still removed.

**Sucrase compiles every `.tsx`/`.jsx` for pletivo's runtime and ignores a
tsconfig's `jsxImportSource`.** The Bun host honours it, and refuses a `.astro`
import of JSX compiled for React, Preact, Solid or Vue
(`packages/pletivo/src/framework-components.ts`), because that JSX never renders
under pletivo. Here a file whose `@jsxImportSource` pragma names one of those is
refused the same way, when it is compiled (`compile/compile-file.ts`), whoever
imports it. A file that gets one only from the tsconfig compiles as pletivo JSX:
one using only JSX renders, one importing its framework fails on the import unless
the artifact vendors that package. Reading the tsconfig here would need its
`extends` chain, which reaches into `node_modules`, inside the host worker.
A `.svelte` or `.vue` import fails the same way on both hosts, by framework name,
and so does a React, Preact or Vue element reaching the shared runtime's renderer.

### The CSS pipeline: the hosts fork here, on purpose

**This is the one divergence that is a decision rather than a limitation.** The
Bun host builds one stylesheet for the whole site and links it from every page.
The Workers host builds the CSS of **the page it just rendered** and inlines it
in a `<style>`; it links nothing and returns no stylesheet asset. Taken in
[023 §5](023-live-workspace-architecture.md), and permanent.

The reason is not aesthetics. One project-wide sheet needs every route's CSS
imports, which needs every module compiled — measured on the static dogfood site, **109 modules
per request where the page reaches 14**. The CSS model and the compile cost were
one decision, so the CSS had to move first. What it buys, same project, five
pages through this host:

| candidates from | count | CSS | build |
|---|---|---|---|
| `src/` scan (the old model) | 22 657 | 83.8 kB | 190 ms |
| the rendered page | 961–1 275 | 39.5–50.1 kB | 19–30 ms |

Tailwind's primary content is the rendered HTML, the way the Tailwind CDN works.
`pageStylesheet` extracts candidates only from decoded `class` attributes, then adds
candidates from both injected-script categories because those scripts can create
classes. Two consequences worth naming:

- The scoped `<style>` blocks are **not** scanned — `finalizeHtml` injects them
  after the render, so they are not in the HTML that is read. That sidesteps
  `border`, one of the two false candidates in §1, which comes from CSS text
  inside a `<style>`.
- **Island client bundles** (027): a class only an island's client code applies is
  found in the project files the page's island modules were bundled from, read as they
  are now. Not the bundle text: the Bun host scans the project's sources, not the
  frameworks' runtimes.

Stylesheet ownership is now the compiler's `ResolvedStyleGraph`, shared with executable
resolution. Project and Artifact V2 package CSS use the same logical module edges; the
CSS pipeline does not resolve imports independently or scan every source stylesheet.
Assembly follows canonical graph order, substitutes one Tailwind result at the consumed
`@import` closure's position, and emits every stylesheet at most once. This preserves
equal-specificity cascade order before and after the Tailwind entry.

Each stylesheet is emitted as `pletivo build` emits it. The build bundles a sheet outside
`srcDir`, or a compiled component's, through Bun; one under `srcDir` it emits as written.
For a bundled sheet this host drops the `@import`s, whose targets the graph already
emitted, and rewrites each relative `url()` the way `css-assets.ts` does: the file under
`/assets/<stem>.<md5>.<ext>`, or below the artifact's `assetsInlineLimit` (Vite's
`build.assetsInlineLimit`, 4096 B by default; the build reads the same value) the `data:` URI Bun would inline. The host
keeps no copy of the file: a render records the URL with the project paths and md5 it
names (in a bounded in-memory map, and in the `GeneratedAssetStore` for other isolates),
and a request reads the file from the project, serving it immutable while its md5 still
matches and 404 once it changed. The md5 is checked once per snapshot revision. The naming and the inline
rule are shared through `@pletivo/core/css-asset-urls`. The target is read on every
render, so an edit names a new file. A missing target fails the page, as it fails the
build. Not covered: a
`url()` in a package sheet the artifact vendored (its target is not in the project), and
a base path other than `/`. CSS the build emits unbundled (a sheet under `srcDir`, the
Tailwind entry's closure, an `.astro` `<style>`) keeps its `@import`s, `<style>` aside (below), but both hosts
rewrite its relative `url()`s the same way, as Vite does: it lands in a page or under
`/assets/`, never beside its source. There a target that names no file, or whose `%`
escapes do not decode, stays as written, as Vite leaves it; it does not fail. An `@import
url(…)` is never an asset. One spelling differs: in a sheet the Tailwind entry imports,
an unresolved target is rebased onto the entry by `@tailwindcss/node` in the build and
kept as written here; and a package sheet in that closure, or a package `.astro`
component's `<style>`, keeps its relative `url()`s here, while the build rewrites them:
the artifact carries no package asset bytes. The build also rewrites SCSS output and CSS
Modules, which this host does not support (below). In SCSS, a `url()` is resolved against
the entry file, not against the partial that wrote it, which Vite's sass importer rebases
onto. A `url()` inside a comment
or a string is left alone, as Bun leaves it. A small `.xml`, `.json`, `.js`, `.html` or
`.md` target fails `Bun.build` ("Cannot import a … file into a CSS file"), but is inlined
here as an `application/octet-stream` `data:` URI.

An `@import` with a condition (`layer()`, a media query, `supports()`) loses it here: the
graph emits the imported sheet unwrapped and the rule is dropped, where Bun wraps the
imported rules in the condition.

An `@import` in an `.astro` `<style>` whose `lang` names no preprocessor (none, an empty one,
`css`, `postcss`, `pcss` or any other but `scss`, `sass`, `less`, `styl`, `stylus` and `sss`)
is inlined before the compiler
scopes the block, on both hosts, by `@pletivo/core/css-inline-imports`, as Astro's Vite
`preprocessCSS` does through postcss-import: only the `@import`s before the first rule, the
imported rules scoped, a condition kept as a wrapping `@media`, `@supports` or `@layer`, a file
reached twice under the same conditions inlined once, and so a file with the text of one inlined
before under them, unless that text has an `@import`. An extensionless specifier names the file
or that name plus `.css`. The Bun host passes it as the compiler's `preprocessStyle`; this host
inlines the bodies before the compile and hands them over as `preprocessedStyles`, data that
crosses to the compiler isolate, and the cache entry keeps the text of every file an import
looked for, absent ones included.

Where both hosts differ from Astro:
- An imported file's relative `url()`s are rebased onto the component, so they name the file
  the imported sheet names. Vite's `preprocessCSS` leaves them as written, to be resolved
  against the component.
- A URL import, or one naming no file, moves to the top; Astro fails the build on the second.
  Reached through a conditional import, it keeps those conditions, each level a `data:`
  stylesheet importing the next, as postcss-import nests them.
- A root-relative `@import "/…"` stays as written.
- A `.scss` or `.less` file imported from a plain `<style>` is inlined as written; Vite
  compiles it first.

Where this host differs from the Bun host: a bare specifier that names no file next to the
component resolves to a package's stylesheet on the Bun host and stays as written here; and a
package component's `<style>` keeps its `@import`s here.

A `GeneratedAssetStore` now also holds those records (`getCssAsset`, `putCssAssets`); an
implementation outside this repository has to add both methods. A record is a list of up
to 8 path and md5 pairs per URL, merged by the store, because files with the same name and
bytes at different paths share one URL.

Both hosts decide inlining per reference: `url(a.svg)` below the limit is inlined while
`url(a.svg#i)` to the same file is written as a file and keeps its fragment. Known Bun-host
bug, not fixed here: a target below the limit is left for Bun to resolve undecoded, so
`url("./a%20b.png")` does not find `a b.png`. The Workers host decodes, so it diverges there.

**What the fork cost, and what replaced it.** `fixture-tailwind` used to be the
only assertion anywhere that this host's JS candidate scanner plus Tailwind over a
virtual file map emits the **same bytes** as the real `@tailwindcss/node` +
`@tailwindcss/oxide` — and it made that claim by comparing the linked stylesheet
file, which no longer exists. `local-parity.ts` re-makes it one level down:
compile the same entry with the **old project-wide candidate set** and assert byte
equality against the Tailwind portion of what `pletivo build` wrote. **8744 B,
byte-identical.** Same claim about the engine, independent of delivery.

That comparison never covered the thing the new model actually risks, so two
per-page checks were added beside it: every class the rendered page applies is
found by the scanner, and every one of those that compiles to a utility survives
into the CSS that page carries. HTML parity on the fixture is still asserted, with
exactly one node removed from each side — the `<link>` cluster there, the first
`<style>` here — named as a single-purpose exception rather than a normalizer. That
`<style>` holds the sheet alone where this host decides the build links the sheet
(below), and the sheet with the page's scoped CSS where it decides the build inlines it.
In an Astro project the build inlines a sheet small enough for
`build.inlineStylesheets` as a minified `<style>` instead of linking it, merged with the page's
own CSS (Astro's `mergeInlineCss`). The artifact carries `inlineStylesheets` and a numeric
`assetsInlineLimit`, present exactly in an Astro project; prepare refuses a function limit by name,
since this host decides every inline itself and cannot run config code. This host inlines every sheet
and merges it with the page CSS where the build would: always under `"always"`, never under `"never"`
or in a pletivo-native project. Under `"auto"` it measures its own per-page sheet, as written and
labelled per file, against the limit; the build measures its minified sheet of each page-set group.
Near the limit the two can disagree: a sheet over the limit here and under it once minified is two
blocks here and one there. `tests/fixture-astro-stylesheet-{linked,never,always,limit}` pin the four
clear cases. There the
harness pairs the head `<style>` blocks of both sides in order, passes the first
pair whose texts differ through the Bun host's `minifyCss`, and compares the whole
page, that CSS included, byte for byte (`test/inlined-style.ts`, 027).

`finalizeHtml` now takes the CSS as an **ordered list and makes one insertion**.
That is forced: two insertions before the same anchor keep their order in `<head>`
and reverse it in the fallback that prepends. It also fixes an old asymmetry — the
`<link>` had no fallback at all, so a page with no `</head>` used to get its scoped
rules and no stylesheet; both now follow the same head → body → prepend ladder.

A `.md` page compiles as a module, as an `.astro` page does (PR #94): `compileProject`
walks from the page to its `layout:` and what that imports, and the page renders in the
isolate. The walk compiles only what the page reaches, so the wasm compiler runs for a
markdown page only when its layout or something under it is an `.astro` file.

**The hash is gone with the file, and the reason it was not a divergence is worth
keeping.** It looked like one: `js-imported-css.ts:147` names the bundle with
`Bun.hash`, which is wyhash and has no workerd equivalent. That token turns out to
name a *virtual entrypoint* that never reaches the output. The real filename came
from `css.ts:33-40` — `Bun.CryptoHasher("md5")` over the bundle text, first 8 hex
chars — which is reproducible. `@pletivo/core/md5` is a pure-JS MD5 held to
`Bun.CryptoHasher` across every padding boundary and the RFC 1321 vectors, and it
is still what names `?url` assets. (`crypto.subtle` was not an option: workerd
accepts `"MD5"` as a non-standard extension, Bun rejects it, so the two hosts
could not share it.)

What also still differs on `fixture-astro-hoisted-imports` is the stylesheet's
**content**. The Bun host pushes CSS imported from *outside* `src/` through
`Bun.build`, a lightningcss-shaped parse-and-reprint, and leaves CSS from inside
`src/` verbatim. In one bundle from that fixture:

```css
/* styles/local.css      — inside src/  */  color: rgb(4, 5, 6);
/* vendor/frontmatter.css — outside src/ */  color: #0a141e;
```

Identical CSS, different output, decided by where the file lives. The isolate has
no CSS parser to reprint with, so it emits every file verbatim. The framing —
`/* path */` labels, file order, separators — is byte-identical to Bun's; only
the declarations inside the reprinted files differ, plus the still-missing
hoisted-script CSS block. Recorded in `project-css.ts`, not normalised away.
(Since the fork above, that fixture's bundles also no longer line up one-to-one:
per-root chunks are gone, so a page's out-of-tree CSS is one bundle in import-graph
order rather than several keyed by root.)

That asymmetry in the Bun host looks worth questioning on its own terms: both
forms are valid CSS with identical semantics, but the same file yields different
bytes depending on which directory it sits in.

### Dynamic routes

All three kinds render. `tests/fixture-on-demand-routes` encodes the distinction
and its comments explain why it matters:

| kind | behaviour | reference for parity |
|---|---|---|
| `getStaticPaths()` | only the paths it returns; anything else 404s | `pletivo build` |
| `export const prerender = false` | rejected: the host has no HTTP SSR response contract | **none exists** |
| neither | stays a 404 | — |

**One constraint decided the shape.** `build.ts:355-385` calls
`mod.getStaticPaths({ paginate })` on the imported page module, and its own
comment explains that param sets are JSON-safe *because* props are not:
collection-backed routes carry `render()` methods in props. Params can cross the
isolate boundary; props can never. So it is one call — the host asks for
*pathname X of route file Y* and the isolate does import → `getStaticPaths` →
match → render internally. `projectPaths()` is the separate enumeration call for
a preview index or a sitemap, returning params only, which is exactly the
JSON-safe half. `createPaginate` went into the runtime bundle.

**Params cross as `[name, value|null]` pairs, not as an object.** `undefined` is a
real param value — `matchRoute` returns `{page: undefined}` for the first page of
a `[...page]` route — and `JSON.stringify` drops the key outright, so an object
would arrive as `{}` and match the wrong `getStaticPaths` entry. Verified:
`JSON.parse(JSON.stringify({page: undefined}))` has no `page` key at all.

`packages/workers/test/fixture-dynamic-routes` is collection-free (a plain data
module) and its props carry a function, so the byte comparison covers the exact
non-serializable shape that forced this design. 8/8 byte-identical against
`pletivo build`, in workerd and on Bun.

Isolate reuse survives: route and params ride in the request, never in the module
map, and a test asserts one bundle across a static route, three dynamic ones and
an enumeration call.

**Current decision:** `prerender = false` is rejected before rendering or path
enumeration. Supporting it would require a versioned request/response protocol for
status, headers, cookies, body, and request context. The current static protocol has
none of those semantics, so returning HTML would be a false success.

### Content collections

`content/collection.ts` was 817 lines in the Bun host. The host-agnostic 859 —
types, the loader protocol, `glob()`, `defineCollection`, `initCollections`,
`getCollection`/`getEntry`/`render`/`reference`, schema validation, the store —
now live in `@pletivo/core/content/collection` behind an explicit `ContentRuntime`
created from a `ContentHost`. 167 lines stayed on the Bun side: `Bun.Glob`,
`Bun.file`, `fs`, the config-file lookup, the `image()` probe, the `.mdx` import.
One implementation, two hosts.

The scan **sort** moved into the seam's contract rather than staying an
implementation detail: `Bun.Glob.scan()` yields in filesystem order, which
differs between ext4 and tmpfs, so a virtual-map host has to match it. That is
now stated on `ContentScan.files`.

**Config modules need no rewriting.** `astro:content`, `astro/loaders` and
`pletivo/content` all already resolve on the Bun host, and the Workers host
accepts the same three. Nothing new is forced on a project written for Bun.

**An Astro project's collections follow Astro's semantics on both hosts.** An unknown
collection warns and reads as empty, and under `legacy.collections` a config-less
folder of `src/content/` is a collection of the kind its files are. Core cannot tell an
Astro project from its files, so `initCollections` takes it as an option: the Bun host
reads it from the Astro config, the Workers host from the artifact's `astroCollections`,
which `prepare` writes and the render request carries into the isolate.

**Files reach the isolate over a loopback binding, not in the module map.**
`globalOutbound: null` stays — the two are independent, so the isolate is still
cut off from the network while `env.PLETIVO_CONTENT` answers `scan`/`read`.

That choice buys isolate reuse and invites exactly one failure, so both are
tested. Editing content can re-render with the same `ProgramHash`; request-local
content bytes do not identify executable code. The collection state is owned by
the request's `ContentRuntime`, while the host-controlled capability generation
invalidates isolates when the binding authority changes.

And every binding call carries a per-render ref rather than reading a "current
project", closed in a `finally`. Not defensive coding: measured in workerd, a
mutable module global handed the slower of two overlapping requests the faster
one's bytes.

### MDX pages

An `.mdx` page compiles through `@pletivo/core/content/mdx` on both hosts: the same
pipeline, plugin order and `@astrojs/mdx` additions (heading ids, page charset,
`components`, island metadata). The Workers host runs it in an MDX isolate of its own
(`src/mdx-isolate.ts`), a Loader program built from the MDX entry, the artifact's frozen
`config.mdx` and its plugins' modules, cut off from the network. The compiled module joins
the render program like any other; its `client:component-path` values are rewritten at link,
as `.astro` ones are. Editing the page stays live: its compile is cached per source and per
MDX program.

- **Plugins travel as portable references.** `prepare` freezes the resolved MDX pipeline
  (Astro `markdown.*` unless `mdx({ extendMarkdownConfig: false })`, the plugins and `gfm`
  given to `mdx({...})`, `pletivo.config` `mdx.*`) the way it freezes Markdown's, and refuses
  an untagged plugin by name and config. `mdx({...})` reaches prepare only because pletivo's
  stub replaces `@astrojs/mdx` before the Astro config loads, as in `pletivo build`; the
  `tests/fixture-astro-mdx-plugins` parity case checks it. A project prepared before it had
  an `.mdx` file holds no `config.mdx`; such a render fails with `MdxNotPreparedError`.
- **Hydrations are read at prepare.** Every project `.mdx` file compiles there with the Bun
  host's compiler. Those under `srcDir` are sources: their imports join the vendor graph and
  their hydrations get island clients. Those outside it (`docs/*.mdx`, which a page may
  import) are read for hydrations, as `.astro` files outside `srcDir` are: their hydrations
  get clients and their presence freezes the pipeline. Their own imports do not join the
  vendor graph, and one that does not compile is skipped (a page that reaches it fails on
  either host). A new hydration
  without a new prepare fails with `MissingIslandClientError`.
- **No syntax highlighting, by decision: code blocks stay unhighlighted here.** The Bun host runs Shiki from the project's
  `@astrojs/markdown-remark`. Its Oniguruma engine compiles wasm from bytes, which workerd
  forbids, and its grammars are about 9.9 MB, so a fenced block renders as
  `<pre><code class="language-…">`. Astro's `with-mdx` example differs from `pletivo build`
  only there, and that page stays a recorded parity exception; `tests/fixture-astro-mdx-example`
  sets `syntaxHighlight: false` and matches.
- **The MDX entry is about 617 kB, 194 kB gzipped** (`@mdx-js/mdx`, acorn, parse5,
  micromark), the one minified bundle. acorn is resolved to its ES module build from every
  importer, so `acorn-jsx`'s `require` does not bundle a second copy. Only the MDX isolate
  loads it, but it is in `runtime-modules.ts`, so every host Worker ships it, MDX or not.
  Leaving it out of a host that renders no MDX would make the entry an optional import of
  `@pletivo/workers`, a change to the package's design that is not made here.
- **`.mdx` entries in a content collection still fail.** Content stays out of the module map,
  and an entry's compiled module would have to join the render program.

### Runtime bundle build and module-level constraints

`scripts/build-runtime.ts` bundles what runs in the isolate, and the targets are forced:

- **`browser` for every bundle but one.** A `bun` target leaves `debug` on
  its Node entry, which calls `__require("tty")` at start-up. A `node` target's CJS
  interop opens the module with `createRequire(import.meta.url)`, and a Loader module
  has no `import.meta.url`. Only `pletivo-runtime.js` stays `node`, to keep
  `node:async_hooks` external; the content bundle, which also needs it, marks it
  external explicitly so the browser target does not stub it.
- **The content bundle adds the `workerd` export condition**, because
  `decode-named-character-reference`'s `browser` entry calls `document.createElement`
  at module scope.
- **The content collection runtime is about 1.25 MB** (Zod, unified/remark and parse5
  for `rehype-raw`), so it enters a program only when the walk reaches the content API.

Two compile-time constraints sit beside it:

- **`import.meta.env` is substituted textually.** V8 hands `import.meta` to the host,
  so no module can assign to it. The host rewrites `import.meta.env` to a global, the
  way Vite's `define` works, and like `define` it also rewrites occurrences inside
  string literals.
- **Only imported images are read at compile time.** A photo site can hold thousands;
  a page imports a handful. Images a collection names are answered over the content
  binding, one entry at a time.
- **`astro:env` values ride in the isolate's `env`, names in the module map**
  (`src/env.ts`), because ESM exports are static. A generated module exports the union
  of the names the project imports and the names the host provides. A rotated secret
  changes no `ProgramHash`, only the `IsolateKey`; adding or removing a provided name
  changes both. A program that reaches no env module carries no env in its isolate key.
  The `astro:env` and `import.meta.env` payloads together are capped at 1 MiB
  (`MAX_ENV_BYTES`); a larger one fails the render with `EnvTooLargeError`.

Recorded in [020](020-workers-integration-phase.md), not repeated here: why the image
service is `cloudflare` rather than sharp, and why it is the only one that emits
`srcset` ("How images reach the isolate"); why image bytes never cross the content
binding, only `{width, height, format, hash}` (same section); and why candidate
extraction bounds a span at 2 KiB, `MAX_SPAN` in `src/tailwind.ts` ("Three
pre-existing bugs the real site exposed", item 1).

### What is left

Endpoints, islands, hoisted-script bundling, and real HTTP SSR. **Islands specifically: this host
ships no client bundle and emits no hydration script.** A `client:*` directive
renders the `<pletivo-island>` wrapper and its serialized props and stops there —
the runtime bundle does not even export the island registry, so the host cannot
learn which islands a page used. That is what makes the CSS model's known hole
theoretical for now, and what will end it.

Vite's import suffixes are no longer among them: `?raw`, `?inline` and `?url` are
answered as of the second dogfood run, which is where they turned up — 28 of that
site's 29 routes stopped on `?raw` alone. `?inline` here is the file's text, where
Vite gives a data: URI. For a `.css` file the Bun host now follows Vite's build (the
minified stylesheet text, [028](028-astro-fixtures.md)) and this host does not; for any
other file both hosts give the text. Both are divergences, not oversights. See
[022](022-dogfood-ssr-workers.md) items 3 and 4.

`tests/fixture` still cannot run here, and collections are no longer the reason:
its pages use islands. `content-formats` needs `.mdx` collection entries, which the
isolate does not render and says so by name (MDX pages do, see above). Also absent from collections: `image()` schemas
(no filesystem), and the glob matcher is a re-implementation — `**`, `*`, `?`,
`{a,b}` and dotfile exclusion only, so extglob and character classes can match
differently than `Bun.Glob`. `generateId`'s `base` URL is rooted at the file map
rather than at the machine.

Still missing from CSS specifically: the out-of-`src/` reprint above,
hoisted-script CSS, `.scss`/`.sass`, and CSS modules. And the browser cache a linked stylesheet
would have given across pages — given up knowingly, because in a workspace an agent
writes to continuously that cache is invalidated on every write anyway
([023 §5](023-live-workspace-architecture.md)).

One smaller edge: a `.js`/`.mjs` file in the map is carried verbatim, so a mis-named
TypeScript file still reaches the isolate; that is the one path `typescriptSuspects`
can still fire on. Extensionless imports and `./x.js` naming `x.ts` are no longer
edges: `resolveInFiles` tries the extensions in Bun's order, then a directory index.

A render compiles only what its page's import graph reaches, and a per-file compile
cache in `ProjectHost` skips unchanged sources
([023 §10](023-live-workspace-architecture.md) steps 1 and 2). The isolate is keyed by
`IsolateKey`, which includes the `ProgramHash` of that pruned program, so there is up
to one isolate per page rather than one per project.

Known follow-ups:

1. `packages/pletivo/src/dev-config-watch.ts` watches `pletivo.config.mjs`, which
   `loadConfig` / `findPletivoConfig` never load, and its private finder duplicates
   `findPletivoConfig`.
2. An image that `resolveOutput` is asked for before `info` is read twice: once to
   probe it, once to serve it.
3. Extensionless script endpoints. The Bun host makes `api.ts` with `GET()` and no
   default export an endpoint once the module is loaded (`resolveScriptRoute`,
   [012](012-endpoint-routes.md)). This host classifies by filename only:
   `detectProjectFeatures` does not list it under `endpoints`, `projectPaths`
   enumerates `/api` as a page, and rendering it fails with `has no default export`.

## Astro behaviour only the Bun host has (028)

The fixture run of [028](028-astro-fixtures.md) changed the Bun host where it differed
from Astro's build. These changes did not reach this host. Each is a divergence
between the hosts until it is ported:

- `paginate()` URLs in an Astro project follow `trailingSlash` and `build.format`.
- A `.md` page or entry in an Astro project renders with Astro's markdown defaults:
  smartypants, the Shiki highlighter and Astro's heading ids
  (`experimentalHeadingIdCompat` included). The artifact carries no field for them.
- An `.html` file in `src/pages` is a page, and an imported `.html` file is a
  component, as Astro's Vite plugin has them.
- `astro:i18n` URL helpers end a URL with `/` where `trailingSlash` and
  `build.format` say so. This host gives the helpers neither, so its URLs have no
  trailing slash.
- `astro:env`: the Bun host validates public variables and applies the schema's
  default and type (`packages/pletivo/src/astro-env.ts`); this host passes the
  strings the outer host gives it.
- An Astro project's page is built from Astro's request origin: `site`, else
  `http://localhost:<server.port>`. This host still uses `http://localhost/` without
  a `site` (`render.ts`).
- An Astro project's page is requested under its `base` (`Astro.url` carries it), and
  an `Astro.rewrite` target under the base routes without it. This host renders paths
  without the base.
- Output files are named by `build.format` (`about.html` under `"file"`); this host
  serves routes, not files, so only the URL form matters there.
- A page that returns `Astro.redirect` is written with the project's `compressHTML`;
  this host's page context does not carry it, so it is always compressed.
- `astro:config/client` and `astro:config/server` exist only in the Bun host
  (`packages/pletivo/src/astro-config-module.ts`).
- Config redirects: the Bun host builds and serves them with Astro's status rule
  (a destination that names a route gets the configured status, any other a 301,
  `packages/core/src/astro-host/redirects.ts`). This host answers every match with
  the configured status.

## Parity that does hold

- **compiler, Bun-side:** 114/114 `.astro` files across every fixture in this
  repo, byte-identical on `code`, `css`, `scope`, `scripts`, `containsHead`,
  `propagation` and `diagnostics`
- **compiler, in workerd:** 32/32 byte-identical against the Bun host
- **Tailwind output, in workerd:** identical bytes (4979 B) for the same input
- **a full page, in workerd:** `.astro` layout + component + slots + scoped CSS,
  and a `.md` route rendered on the host, both served from an in-memory file map

## Isolate start diagnostics

The isolate boundary hides the real start error. `IsolateStartError` names
TypeScript as the cause only when a generated module actually carries
statement-level TypeScript, and names which. A file map with `..` in its keys
fails the same way for a different reason. Do not add a diagnostic that guesses:
a confident wrong cause costs more than none.

## Files

- `packages/workers/src/tailwind.ts` — scanner and the measured divergence note
- `packages/workers/src/astro-compiler.ts`, `src/vendor/wasm_exec.js`
- `packages/workers/src/rewrite-imports.ts`
