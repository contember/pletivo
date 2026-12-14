/**
 * Vite's `import.meta.glob`, and Astro's deprecated `Astro.glob` on top of it, for every host.
 *
 * Extraction replaces each call with a placeholder and keeps its literal arguments. Expansion
 * turns a placeholder into the object Vite would produce, against a host's list of project files,
 * so a host that caches compiled code (the Workers host) can expand again when files change.
 * The matches become ordinary imports, which resolve like any other.
 *
 * Compiled JavaScript is parsed whole. A host that only has the source as written (TypeScript,
 * JSX) passes the offsets where a call starts instead: only the call's own arguments are parsed,
 * and they must be literals either way.
 *
 * Patterns match as Vite's tinyglobby matches them, with picomatch and `dot: false`: `*` and `**`
 * skip dot entries, a pattern segment that names one (`./.hidden.ts`) matches it.
 */

import { parse, parseExpressionAt, type Options } from "acorn";
import picomatch from "picomatch/posix";
import { normalizeProjectPath } from "./project-path";

export interface ImportMetaGlob {
  /** The identifier the call was replaced with. */
  placeholder: string;
  /** As written: root-relative (`/src/…`) or importer-relative (`./…`); `!` excludes. */
  patterns: readonly string[];
  eager: boolean;
  /** The `import` option: one export of each match instead of its namespace. */
  importName: string | null;
  /** The `query` option (or the legacy `as`), appended to every match's specifier. */
  query: string | null;
}

/** A call a host cannot expand: a non-literal argument, an unknown option, a bare pattern. */
export class ImportMetaGlobError extends Error {
  constructor(
    readonly file: string,
    readonly reason: string,
  ) {
    super(`${file}: ${reason}`);
    this.name = "ImportMetaGlobError";
  }
}

/** Where `import.meta.glob` may start; a host that cannot parse the file checks each match is code. */
export const IMPORT_META_GLOB_PATTERN = /\bimport\s*\.\s*meta\s*\.\s*glob\b/g;
/** Where an `Astro.glob` call may start (`Astro2` too); type arguments may follow it. */
export const ASTRO_GLOB_PATTERN = /\bAstro2?\s*\.\s*glob\b/g;

const MENTION = /\bimport\s*\.\s*meta\s*\.\s*glob\b/;
const ASTRO_MENTION = /\bAstro2?\s*\.\s*glob\b/;
const PARSE_OPTIONS: Options = { ecmaVersion: "latest", sourceType: "module", allowAwaitOutsideFunction: true };

/** A call found in the code: its span and its arguments, with offsets into that code. */
interface Call {
  start: number;
  end: number;
  args: unknown[];
  /** Each argument's `[start, end)` in the code. */
  argSpans: [number, number][];
}

/**
 * Replace each `import.meta.glob(…)` call in `code` with a placeholder. `starts`, when given,
 * are the offsets where a call's `import.meta.glob` begins; without it `code` must be JavaScript.
 */
export function extractImportMetaGlobs(
  code: string,
  file: string,
  starts?: readonly number[],
): { code: string; globs: ImportMetaGlob[] } {
  if (!MENTION.test(code)) return { code, globs: [] };
  let calls: Call[];
  if (starts === undefined) {
    const program = parseProgram(code);
    // Not ours to report: the import scan parses the same code and names the error.
    if (program === null) return { code, globs: [] };
    calls = [];
    findCalls(program, isImportMetaGlob, calls);
  } else {
    calls = callsAt(code, starts, IMPORT_META_GLOB_PATTERN, file);
  }

  const globs: ImportMetaGlob[] = [];
  let out = code;
  calls.sort((left, right) => right.start - left.start);
  for (const [index, call] of calls.entries()) {
    const placeholder = `__pletivo_import_meta_glob_${calls.length - 1 - index}__`;
    globs.push({ placeholder, ...globArguments(call.args, file) });
    out = out.slice(0, call.start) + placeholder + out.slice(call.end);
  }
  return { code: out, globs: globs.reverse() };
}

/**
 * Astro's `astro:postprocess`: `Astro.glob(p)` becomes `Astro.glob(import.meta.glob(p), () => p)`,
 * which the `Astro.glob` of the runtime shim then loads. `starts` as for `extractImportMetaGlobs`.
 */
export function rewriteAstroGlobs(code: string, file: string, starts?: readonly number[]): string {
  if (!ASTRO_MENTION.test(code)) return code;
  let calls: Call[];
  if (starts === undefined) {
    const program = parseProgram(code);
    if (program === null) return code;
    calls = [];
    findCalls(program, isAstroGlob, calls);
  } else {
    calls = callsAt(code, starts, ASTRO_GLOB_PATTERN, file);
  }
  let out = code;
  calls.sort((left, right) => right.start - left.start);
  for (const call of calls) {
    const first = call.argSpans[0];
    const last = call.argSpans[call.argSpans.length - 1];
    if (first === undefined || last === undefined) continue;
    const pattern = code.slice(first[0], first[1]);
    out = out.slice(0, first[0]) + `import.meta.glob(${pattern}), () => ${pattern}` + out.slice(last[1]);
  }
  return out;
}

/** Expand every placeholder into the object Vite would produce, plus the imports it needs. */
export function expandImportMetaGlobs(
  code: string,
  globs: readonly ImportMetaGlob[],
  importer: string,
  candidates: Iterable<string>,
): { code: string; specifiers: string[] } {
  const files = [...new Set(candidates)].map(normalizeProjectPath).filter((path) => path !== importer);
  const importerDir = directoryOf(importer);
  const declarations: string[] = [];
  const specifiers: string[] = [];
  let out = code;

  for (const [globIndex, glob] of globs.entries()) {
    const matches = matchGlob(glob, files, importer);
    const entries = matches.map(({ key, file }, matchIndex) => {
      const specifier = relativeSpecifier(importerDir, file) + (glob.query ?? "");
      specifiers.push(specifier);
      const literal = JSON.stringify(specifier);
      const pick = glob.importName === null ? "" : `[${JSON.stringify(glob.importName)}]`;
      if (glob.eager) {
        const local = `__pletivo_glob_${globIndex}_${matchIndex}`;
        declarations.push(`import * as ${local} from ${literal};`);
        return `${JSON.stringify(key)}: ${local}${pick}`;
      }
      const loaded = pick === "" ? `import(${literal})` : `import(${literal}).then((module) => module${pick})`;
      return `${JSON.stringify(key)}: () => ${loaded}`;
    });
    // Vite's form: an arrow body returns the object rather than opening a block, and a line
    // without a semicolon before it is not called with it.
    out = out.split(glob.placeholder).join(`/* #__PURE__ */ Object.assign({${entries.join(", ")}})`);
  }
  return { code: declarations.length === 0 ? out : `${declarations.join("\n")}\n${out}`, specifiers };
}

/**
 * The project directories a glob's matches lie under: the static part of each pattern it
 * includes. A host lists candidates there, and a file added there may change the expansion.
 */
export function importMetaGlobBases(glob: Pick<ImportMetaGlob, "patterns">, importer: string): string[] {
  const bases = new Set<string>();
  for (const { pattern, negated } of projectPatterns(glob, importer)) {
    if (!negated) bases.add(patternBase(pattern));
  }
  return [...bases];
}

/**
 * The bases of the included patterns that can match below their base directory (`**`, or a
 * `/` after the first glob segment). A host watching for added files watches these recursively.
 */
export function importMetaGlobDeepBases(glob: Pick<ImportMetaGlob, "patterns">, importer: string): string[] {
  const bases = new Set<string>();
  for (const { pattern, negated } of projectPatterns(glob, importer)) {
    if (negated) continue;
    const base = patternBase(pattern);
    const rest = base === "" ? pattern : pattern.slice(base.length + 1);
    if (rest.includes("/") || rest.includes("**")) bases.add(base);
  }
  return [...bases];
}

/**
 * Whether a dot entry named `name` can lie on a match's path. Vite enters no other: `*` and `**`
 * skip them, so only a pattern segment that names one (`.hidden.ts`, `.*`) reaches it.
 */
export function importMetaGlobNamesDotEntry(glob: Pick<ImportMetaGlob, "patterns">, importer: string): (name: string) => boolean {
  // A brace holding a `/` (`{.cfg/a,b}`) is expanded first, so its alternatives split into segments.
  const included = projectPatterns(glob, importer)
    .filter(({ negated }) => !negated)
    .flatMap(({ pattern }) => expandBraceAlternatives(pattern));
  // One that does not expand (`{a/b}`) has no segments to split; listing every dot entry is a
  // superset, which the match itself narrows down.
  if (included.some((pattern) => /\{[^}]*\/[^}]*\}/.test(pattern))) return () => true;
  const segments = included
    .flatMap((pattern) => pattern.split("/"))
    .filter((segment) => segment !== "" && segment !== "**")
    .map((segment) => picomatch(segment, MATCH_OPTIONS));
  return (name) => segments.some((match) => match(name));
}

/**
 * `pattern` with each brace that holds a comma expanded into its alternatives, nested ones too. A
 * pattern with a bracket class (`[,.]`) is left whole: a comma there does not split alternatives.
 */
function expandBraceAlternatives(pattern: string): string[] {
  if (pattern.includes("[")) return [pattern];
  let depth = 0;
  let open = -1;
  let commas: number[] = [];
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i];
    if (char === "\\") {
      i++;
    } else if (char === "{") {
      if (depth++ === 0) {
        open = i;
        commas = [];
      }
    } else if (char === "," && depth === 1) {
      commas.push(i);
    } else if (char === "}" && depth > 0 && --depth === 0 && commas.length > 0) {
      const bounds = [open, ...commas, i];
      const head = pattern.slice(0, open);
      const tail = pattern.slice(i + 1);
      return bounds.slice(1).flatMap((end, k) => expandBraceAlternatives(head + pattern.slice(bounds[k]! + 1, end) + tail));
    }
  }
  return [pattern];
}

/**
 * The project files among `candidates` that a glob matches, in path order as Vite lists them.
 * The importer is a candidate too here; the expansion leaves it out.
 */
export function importMetaGlobMatches(
  glob: Pick<ImportMetaGlob, "patterns">,
  importer: string,
  candidates: Iterable<string>,
): string[] {
  const files = [...new Set(candidates)].map(normalizeProjectPath);
  return matchGlob(glob, files, importer).map(({ file }) => file);
}

function commonBase(bases: readonly string[]): string {
  const [first, ...rest] = bases.map((base) => (base === "" ? [] : base.split("/")));
  if (first === undefined) return "";
  let length = first.length;
  for (const segments of rest) {
    let shared = 0;
    while (shared < length && shared < segments.length && segments[shared] === first[shared]) shared++;
    length = shared;
  }
  return first.slice(0, length).join("/");
}

/** picomatch's base, as Vite takes it; a pattern without a glob names a file, so its directory. */
function patternBase(pattern: string): string {
  const scan = picomatch.scan(pattern);
  return scan.isGlob ? scan.base : directoryOf(pattern);
}

/** tinyglobby's options as Vite's `import.meta.glob` sets them, without `exhaustive`. */
const MATCH_OPTIONS: picomatch.PicomatchOptions = { dot: false };

/** The files a glob matches, in path order as Vite lists them, each with its key. */
function matchGlob(
  glob: Pick<ImportMetaGlob, "patterns">,
  files: readonly string[],
  importer: string,
): { key: string; file: string }[] {
  const patterns = projectPatterns(glob, importer);
  const include = patterns.filter(({ negated }) => !negated).map(({ pattern }) => picomatch(pattern, MATCH_OPTIONS));
  const exclude = patterns.filter(({ negated }) => negated).map(({ pattern }) => picomatch(pattern, MATCH_OPTIONS));
  // Vite ignores `node_modules` below the common base of the included patterns; they may start inside one.
  const base = commonBase(patterns.filter(({ negated }) => !negated).map(({ pattern }) => patternBase(pattern)));
  const below = base === "" ? 0 : base.length + 1;
  const ignored = (file: string) => file.slice(below).split("/").includes("node_modules");
  // As Vite decides it: keys are importer-relative only when no pattern is root-relative.
  const relative = glob.patterns.every((pattern) => pattern.startsWith(".") || pattern.startsWith("!"));
  const importerDir = directoryOf(importer);
  return files
    .filter((file) => include.some((match) => match(file)) && !exclude.some((match) => match(file)) && !ignored(file))
    .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
    .map((file) => ({ key: relative ? relativeSpecifier(importerDir, file) : `/${file}`, file }));
}

/** Each pattern as a project path, refusing one without a root or relative prefix. */
function projectPatterns(
  glob: Pick<ImportMetaGlob, "patterns">,
  importer: string,
): { pattern: string; negated: boolean }[] {
  const importerDir = directoryOf(importer);
  return glob.patterns.map((entry) => {
    const negated = entry.startsWith("!");
    const written = negated ? entry.slice(1) : entry;
    let joined: string;
    if (written.startsWith("/")) {
      joined = written.slice(1);
    } else if (written.startsWith("./") || written.startsWith("../")) {
      joined = importerDir === "" ? written : `${importerDir}/${written}`;
    } else {
      throw new ImportMetaGlobError(
        importer,
        `import.meta.glob pattern ${JSON.stringify(entry)} must start with "/", "./" or "../"`,
      );
    }
    // An exclusion out there can never apply, so only an included pattern is refused.
    if (!negated && climbsAboveRoot(joined)) {
      throw new ImportMetaGlobError(importer, `import.meta.glob pattern ${JSON.stringify(entry)} leaves the project root`);
    }
    return { pattern: normalizeProjectPath(joined), negated };
  });
}

function climbsAboveRoot(path: string): boolean {
  let depth = 0;
  for (const segment of path.split("/")) {
    if (segment === "..") depth--;
    else if (segment !== "" && segment !== ".") depth++;
    if (depth < 0) return true;
  }
  return false;
}

function directoryOf(file: string): string {
  return file.includes("/") ? file.slice(0, file.lastIndexOf("/")) : "";
}

/** `./x` or `../x` from `fromDir` to `file`, both project paths. */
function relativeSpecifier(fromDir: string, file: string): string {
  const from = fromDir === "" ? [] : fromDir.split("/");
  const to = file.split("/");
  let common = 0;
  while (common < from.length && common < to.length - 1 && from[common] === to[common]) common++;
  const up = from.length - common;
  const rest = to.slice(common).join("/");
  return up === 0 ? `./${rest}` : `${"../".repeat(up)}${rest}`;
}

function parseProgram(code: string): unknown {
  try {
    return parse(code, PARSE_OPTIONS);
  } catch {
    return null;
  }
}

function findCalls(node: unknown, matches: (callee: unknown) => boolean, calls: Call[]): void {
  if (typeof node !== "object" || node === null) return;
  if (Array.isArray(node)) {
    for (const child of node) findCalls(child, matches, calls);
    return;
  }
  if (nodeType(node) === "CallExpression" && matches(property(node, "callee"))) {
    const args = arrayProperty(node, "arguments");
    calls.push({
      start: numberProperty(node, "start"),
      end: numberProperty(node, "end"),
      args,
      argSpans: args.map((arg): [number, number] => [numberProperty(arg, "start"), numberProperty(arg, "end")]),
    });
    return;
  }
  for (const key of Reflect.ownKeys(node)) {
    if (key === "type" || key === "start" || key === "end") continue;
    findCalls(Reflect.get(node, key), matches, calls);
  }
}

function callsAt(code: string, starts: readonly number[], pattern: RegExp, file: string): Call[] {
  return starts.flatMap((start) => callAt(code, start, pattern, file) ?? []);
}

/**
 * The call whose callee `pattern` matches at `start`, in code that need not be JavaScript
 * around it: TypeScript type arguments after the callee are skipped, and only the argument
 * list is parsed. Null when the callee is not called there (`typeof import.meta.glob`), which
 * Vite and Astro leave alone too.
 */
function callAt(code: string, start: number, pattern: RegExp, file: string): Call | null {
  const callee = new RegExp(pattern.source, "y");
  callee.lastIndex = start;
  const match = callee.exec(code);
  if (match === null) throw new Error(`[pletivo] no call starts at offset ${start} of ${file}`);
  let at = skipTrivia(code, start + match[0].length);
  if (code[at] === "<") {
    const end = skipTypeArguments(code, at);
    // Unclosed means the scan misread them; skipping the call would leave it to fail at run time.
    if (end === -1) throw new ImportMetaGlobError(file, `${match[0]}: its type arguments could not be read`);
    at = skipTrivia(code, end);
  }
  if (code[at] !== "(") return null;
  const close = closingParen(code, at);
  if (close === -1) throw new ImportMetaGlobError(file, `${match[0]}(…) is not closed`);
  // `f` stands in for the callee, so the argument list parses as a call on its own.
  let call: unknown;
  try {
    call = parseExpressionAt(`f${withoutConstAssertions(code.slice(at, close + 1))}`, 0, PARSE_OPTIONS);
  } catch {
    throw new ImportMetaGlobError(file, `${match[0]}: the arguments must be literals`);
  }
  if (nodeType(call) !== "CallExpression" || numberProperty(call, "end") !== close - at + 2) {
    throw new ImportMetaGlobError(file, `${match[0]}: the arguments must be literals`);
  }
  const offset = at - 1;
  const args = arrayProperty(call, "arguments");
  return {
    start,
    end: close + 1,
    args,
    argSpans: args.map((arg): [number, number] => [numberProperty(arg, "start") + offset, numberProperty(arg, "end") + offset]),
  };
}

/**
 * `text` with each TypeScript `as const` blanked out, so a literal written with one parses as
 * JavaScript. Blanked to spaces, so every offset into `text` still holds.
 */
function withoutConstAssertions(text: string): string {
  let out = "";
  let from = 0;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (char === "'" || char === '"' || char === "`") {
      i = endOfQuoted(text, i, char);
    } else if (char === "/" && (text[i + 1] === "/" || text[i + 1] === "*")) {
      i = skipTrivia(text, i) - 1;
    } else if (char === "a" && !/[\w$]/.test(text[i - 1] ?? "")) {
      const assertion = /^as(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\n\r\u2028\u2029]*)+const(?![\w$])/.exec(text.slice(i));
      if (assertion === null) continue;
      out += text.slice(from, i) + " ".repeat(assertion[0].length);
      i += assertion[0].length - 1;
      from = i + 1;
    }
  }
  return out + text.slice(from);
}

function skipTrivia(code: string, at: number): number {
  while (at < code.length) {
    if (/\s/.test(code[at] ?? "")) {
      at++;
    } else if (code.startsWith("//", at)) {
      const newline = code.slice(at).search(/[\n\r\u2028\u2029]/);
      at = newline === -1 ? code.length : at + newline;
    } else if (code.startsWith("/*", at)) {
      const end = code.indexOf("*/", at + 2);
      at = end === -1 ? code.length : end + 2;
    } else {
      break;
    }
  }
  return at;
}

/**
 * Past the `>` closing the type arguments that open at `at`; a `=>`, a string or a comment
 * inside is not one. -1 if they do not close.
 */
function skipTypeArguments(code: string, at: number): number {
  let depth = 0;
  for (let i = at; i < code.length; i++) {
    const char = code[i];
    if (char === "'" || char === '"' || char === "`") i = endOfQuoted(code, i, char);
    else if (char === "/" && (code[i + 1] === "/" || code[i + 1] === "*")) i = skipTrivia(code, i) - 1;
    else if (char === "<") depth++;
    else if (char === ">" && code[i - 1] !== "=") {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

/** The `)` closing the `(` at `open`, skipping strings, templates and comments; -1 if none. */
function closingParen(code: string, open: number): number {
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    const char = code[i];
    if (char === "'" || char === '"' || char === "`") {
      i = endOfQuoted(code, i, char);
      continue;
    }
    if (char === "/" && code[i + 1] === "/") {
      const newline = code.indexOf("\n", i);
      i = newline === -1 ? code.length : newline;
      continue;
    }
    if (char === "/" && code[i + 1] === "*") {
      const end = code.indexOf("*/", i + 2);
      i = end === -1 ? code.length : end + 1;
      continue;
    }
    if (char === "(" || char === "[" || char === "{") depth++;
    else if (char === ")" || char === "]" || char === "}") {
      depth--;
      if (depth === 0) return char === ")" ? i : -1;
    }
  }
  return -1;
}

function endOfQuoted(code: string, open: number, quote: string): number {
  for (let i = open + 1; i < code.length; i++) {
    if (code[i] === "\\") i++;
    else if (code[i] === quote) return i;
  }
  return code.length;
}

function isImportMetaGlob(callee: unknown): boolean {
  if (nodeType(callee) !== "MemberExpression" || property(callee, "computed") === true) return false;
  const object = property(callee, "object");
  return (
    nodeType(object) === "MetaProperty" &&
    identifierName(property(object, "meta")) === "import" &&
    identifierName(property(object, "property")) === "meta" &&
    identifierName(property(callee, "property")) === "glob"
  );
}

/** As Astro matches it: `Astro.glob` or `Astro2.glob`, with at least one argument checked by the caller. */
function isAstroGlob(callee: unknown): boolean {
  if (nodeType(callee) !== "MemberExpression" || property(callee, "computed") === true) return false;
  const object = identifierName(property(callee, "object"));
  return (object === "Astro" || object === "Astro2") && identifierName(property(callee, "property")) === "glob";
}

function globArguments(args: unknown[], file: string): Omit<ImportMetaGlob, "placeholder"> {
  const unsupported = (reason: string) => new ImportMetaGlobError(file, `import.meta.glob: ${reason}`);
  const [patternsNode, optionsNode, ...rest] = args;
  if (rest.length > 0) throw unsupported("takes at most two arguments");
  const single = stringLiteral(patternsNode);
  let patterns: string[];
  if (single !== null) {
    patterns = [single];
  } else if (nodeType(patternsNode) === "ArrayExpression") {
    patterns = arrayProperty(patternsNode, "elements").map((element) => {
      const value = stringLiteral(element);
      if (value === null) throw unsupported("every pattern must be a string literal");
      return value;
    });
  } else {
    throw unsupported("the pattern must be a string literal or an array of them");
  }

  let eager = false;
  let importName: string | null = null;
  let query: string | null = null;
  let as: string | null = null;
  if (optionsNode !== undefined) {
    if (nodeType(optionsNode) !== "ObjectExpression") throw unsupported("the options must be an object literal");
    for (const option of arrayProperty(optionsNode, "properties")) {
      const key = nodeType(option) === "Property" && property(option, "computed") !== true
        ? (identifierName(property(option, "key")) ?? stringLiteral(property(option, "key")))
        : null;
      const value = property(option, "value");
      if (key === "eager" && typeof literalValue(value) === "boolean") {
        eager = literalValue(value) === true;
      } else if (key === "import" && stringLiteral(value) !== null) {
        importName = stringLiteral(value);
      } else if (key === "query" && stringLiteral(value) !== null) {
        const written = stringLiteral(value) ?? "";
        query = written.startsWith("?") ? written : `?${written}`;
      } else if (key === "as" && stringLiteral(value) !== null) {
        as = stringLiteral(value);
      } else if (key === "exhaustive" && literalValue(value) === false) {
        // The default: dot entries only where a pattern names them, no node_modules below the base.
      } else {
        throw unsupported(`option ${key === null ? "(computed)" : JSON.stringify(key)} must be a supported literal (eager, import, query, as)`);
      }
    }
  }
  if (as !== null) {
    if (query !== null) throw unsupported('options "as" and "query" cannot be used together');
    query = `?${as}`;
    // Vite's legacy `as: "raw" | "url"` gives each file's default export, its text or URL.
    if (as === "raw" || as === "url") {
      if (importName !== null && importName !== "default" && importName !== "*") {
        throw unsupported(`option "import" can only be "default" or "*" when "as" is ${JSON.stringify(as)}`);
      }
      importName ??= "default";
    }
  }
  // `*` is the whole module, as no `import` at all.
  return { patterns, eager, importName: importName === "*" ? null : importName, query };
}

function stringLiteral(node: unknown): string | null {
  if (nodeType(node) === "Literal") {
    const value = property(node, "value");
    return typeof value === "string" ? value : null;
  }
  if (nodeType(node) === "TemplateLiteral") {
    const expressions = property(node, "expressions");
    const quasis = property(node, "quasis");
    if (!Array.isArray(expressions) || expressions.length > 0 || !Array.isArray(quasis) || quasis.length !== 1) return null;
    const cooked = property(property(quasis[0], "value"), "cooked");
    return typeof cooked === "string" ? cooked : null;
  }
  return null;
}

function literalValue(node: unknown): unknown {
  return nodeType(node) === "Literal" ? property(node, "value") : undefined;
}

function identifierName(node: unknown): string | null {
  if (nodeType(node) !== "Identifier") return null;
  const name = property(node, "name");
  return typeof name === "string" ? name : null;
}

function nodeType(node: unknown): string | null {
  const type = property(node, "type");
  return typeof type === "string" ? type : null;
}

function numberProperty(node: unknown, key: string): number {
  const value = property(node, key);
  if (typeof value !== "number") throw new Error(`[pletivo] acorn node without a numeric ${key}`);
  return value;
}

function arrayProperty(node: unknown, key: string): unknown[] {
  const value = property(node, key);
  return Array.isArray(value) ? value : [];
}

function property(node: unknown, key: string): unknown {
  return typeof node === "object" && node !== null ? Reflect.get(node, key) : undefined;
}
