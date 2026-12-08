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
 */

import { parse, parseExpressionAt, type Options } from "acorn";
import { globMatcher } from "./glob-matcher";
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
/** Where an `Astro.glob(` call may start, as Astro's own check spells it (`Astro2` too). */
export const ASTRO_GLOB_PATTERN = /\bAstro2?\s*\.\s*glob(?=\s*\()/g;

const MENTION = /\bimport\s*\.\s*meta\s*\.\s*glob\b/;
const ASTRO_MENTION = /\bAstro2?\s*\.\s*glob\s*\(/;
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
    calls = starts.map((start) => callAt(code, start, IMPORT_META_GLOB_PATTERN, file));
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
    calls = starts.map((start) => callAt(code, start, ASTRO_GLOB_PATTERN, file));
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
    const matches = matchGlob(glob, files, importerDir, importer);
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
    out = out.split(glob.placeholder).join(`{${entries.join(", ")}}`);
  }
  return { code: declarations.length === 0 ? out : `${declarations.join("\n")}\n${out}`, specifiers };
}

/**
 * The project directories a glob's matches lie under: the static part of each pattern it
 * includes. A host lists candidates there, and a file added there may change the expansion.
 */
export function importMetaGlobBases(glob: ImportMetaGlob, importer: string): string[] {
  const bases = new Set<string>();
  for (const { pattern, negated } of projectPatterns(glob, importer)) {
    if (negated) continue;
    const segments = pattern.split("/");
    const literal: string[] = [];
    // The last segment names files; a literal one is a file, so its directory is the base.
    for (const segment of segments.slice(0, -1)) {
      if (/[*?{[]/.test(segment)) break;
      literal.push(segment);
    }
    bases.add(literal.join("/"));
  }
  return [...bases];
}

function matchGlob(
  glob: ImportMetaGlob,
  files: readonly string[],
  importerDir: string,
  importer: string,
): { key: string; file: string }[] {
  const include: ((file: string) => boolean)[] = [];
  const exclude: ((file: string) => boolean)[] = [];
  let relative: boolean | null = null;
  for (const { pattern, negated, written } of projectPatterns(glob, importer)) {
    if (!negated) relative ??= !written.startsWith("/");
    (negated ? exclude : include).push(globMatcher(pattern));
  }
  return files
    .filter((file) => include.some((match) => match(file)) && !exclude.some((match) => match(file)))
    .map((file) => ({ key: relative === true ? relativeSpecifier(importerDir, file) : `/${file}`, file }))
    .sort((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0));
}

/** Each pattern as a project path, refusing one without a root or relative prefix. */
function projectPatterns(
  glob: ImportMetaGlob,
  importer: string,
): { pattern: string; negated: boolean; written: string }[] {
  const importerDir = directoryOf(importer);
  return glob.patterns.map((entry) => {
    const negated = entry.startsWith("!");
    const written = negated ? entry.slice(1) : entry;
    if (written.startsWith("/")) return { pattern: written.slice(1), negated, written };
    if (written.startsWith("./") || written.startsWith("../")) {
      return { pattern: normalizeProjectPath(importerDir === "" ? written : `${importerDir}/${written}`), negated, written };
    }
    throw new ImportMetaGlobError(
      importer,
      `import.meta.glob pattern ${JSON.stringify(entry)} must start with "/", "./" or "../"`,
    );
  });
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

/**
 * The call whose callee `pattern` matches at `start`, in code that need not be JavaScript
 * around it: TypeScript type arguments after the callee are skipped, and only the argument
 * list is parsed.
 */
function callAt(code: string, start: number, pattern: RegExp, file: string): Call {
  const callee = new RegExp(pattern.source, "y");
  callee.lastIndex = start;
  const match = callee.exec(code);
  if (match === null) throw new Error(`[pletivo] no call starts at offset ${start} of ${file}`);
  let at = skipSpace(code, start + match[0].length);
  if (code[at] === "<") at = skipSpace(code, skipTypeArguments(code, at));
  if (code[at] !== "(") throw new ImportMetaGlobError(file, `${match[0]} must be called directly`);
  const close = closingParen(code, at);
  if (close === -1) throw new ImportMetaGlobError(file, `${match[0]}(…) is not closed`);
  // `f` stands in for the callee, so the argument list parses as a call on its own.
  let call: unknown;
  try {
    call = parseExpressionAt(`f${code.slice(at, close + 1)}`, 0, PARSE_OPTIONS);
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

function skipSpace(code: string, at: number): number {
  while (at < code.length && /\s/.test(code[at] ?? "")) at++;
  return at;
}

/** Past the `>` closing the type arguments that open at `at`; a `=>` inside is not one. */
function skipTypeArguments(code: string, at: number): number {
  let depth = 0;
  for (let i = at; i < code.length; i++) {
    const char = code[i];
    if (char === "<") depth++;
    else if (char === ">" && code[i - 1] !== "=") {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return code.length;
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
        query = `?${stringLiteral(value)}`;
      } else if (key === "exhaustive" && literalValue(value) === false) {
        // The default; node_modules and dotfiles are never listed here anyway.
      } else {
        throw unsupported(`option ${key === null ? "(computed)" : JSON.stringify(key)} must be a supported literal (eager, import, query, as)`);
      }
    }
  }
  return { patterns, eager, importName, query };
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
