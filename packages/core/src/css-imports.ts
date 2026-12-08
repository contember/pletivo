/** CSS `@import` discovery shared by `pletivo prepare` and the Workers host. */

/** `<style lang>` values whose `@import`s pletivo does not inline: a preprocessor's, and SugarSS. */
const PREPROCESSED_STYLE_LANGS = new Set(["scss", "sass", "less", "styl", "stylus", "sss"]);

/**
 * Whether a `<style>` block's `@import`s are inlined as Vite's `preprocessCSS` inlines them for
 * plain CSS: any `lang` but a preprocessor's, an empty one included (Astro reads it as `css`).
 */
export function stylesInlineImports(lang: string | undefined): boolean {
  return !PREPROCESSED_STYLE_LANGS.has((lang || "css").toLowerCase());
}

/**
 * The targets of a stylesheet's `@import` rules, in source order. A tokenizer, not a
 * search: an `@import` inside a comment or a string is no import. `url()` references
 * elsewhere in the sheet are assets, not imports, and are not returned.
 */
export function cssImports(source: string): string[] {
  return atRules(source, { import: readCssImportTarget }).map((rule) => rule.target);
}

/** `source` without the `@import` rules `cssImports` finds, each through its `;`. */
export function withoutCssImports(source: string): string {
  let out = "";
  let from = 0;
  for (const rule of cssImportRules(source)) {
    out += source.slice(from, rule.start);
    from = rule.end;
  }
  return out + source.slice(from);
}

/** One `@import` or `@charset` rule of a stylesheet. */
export interface CssPreludeRule {
  name: "import" | "charset";
  target: string;
  /** Where the `@` is. */
  start: number;
  /** Just past the rule's `;`. */
  end: number;
  /** What follows the target before the `;`: an `@import`'s `layer()`, `supports()` or media query. Trimmed. */
  conditions: string;
}

/** The `@import` rules `cssImports` finds, each through its `;`. */
function cssImportRules(source: string): CssPreludeRule[] {
  return preludeRules(source, { import: readCssImportTarget });
}

/** The `@import` and `@charset` rules, in source order: the at-rules CSS allows only before every other rule. */
export function cssPreludeRules(source: string): CssPreludeRule[] {
  return preludeRules(source, { import: readCssImportTarget, charset: readQuotedTarget });
}

function preludeRules(source: string, readers: Readonly<Record<string, TargetReader>>): CssPreludeRule[] {
  return atRules(source, readers).map((rule) => {
    const end = ruleEnd(source, rule.end);
    const conditions = source.slice(rule.end, source[end - 1] === ";" ? end - 1 : end).trim();
    return { name: rule.name === "charset" ? "charset" : "import", target: rule.target, start: rule.start, end, conditions };
  });
}

/** A Tailwind `@plugin` or `@config` rule: a JavaScript module the stylesheet loads. */
export interface TailwindModuleRef {
  hint: "plugin" | "config";
  specifier: string;
}

/**
 * The JavaScript modules a stylesheet loads through Tailwind's `@plugin` and `@config`,
 * in source order. Tailwind accepts only a quoted target, so `url()` is no target here.
 * A rule inside a comment or a string is skipped, as for `@import`.
 */
export function tailwindModuleRefs(source: string): TailwindModuleRef[] {
  return atRules(source, { plugin: readQuotedTarget, config: readQuotedTarget }).map((rule) => ({
    hint: rule.name === "plugin" ? "plugin" : "config",
    specifier: rule.target,
  }));
}

/** One `url(…)` token: where it is, and its target as written, quotes stripped. */
export interface CssUrlToken {
  start: number;
  end: number;
  target: string;
}

/** `url(x)`, `url("x")`, `url('x')`, with optional surrounding space; tried only where a token starts. */
const URL_TOKEN = /url\(\s*(["']?)([^"'()]+)\1\s*\)/y;

/**
 * The `url(…)` tokens of a stylesheet, in source order. A tokenizer, not a search: a
 * `url(` inside a comment or a string is no token.
 */
export function cssUrlTokens(source: string): CssUrlToken[] {
  const tokens: CssUrlToken[] = [];
  let cursor = 0;
  while (cursor < source.length) {
    if (source.startsWith("url(", cursor) && !/[A-Za-z0-9_]/.test(source[cursor - 1] ?? "")) {
      URL_TOKEN.lastIndex = cursor;
      const match = URL_TOKEN.exec(source);
      if (match) {
        tokens.push({ start: cursor, end: cursor + match[0].length, target: match[2] });
        cursor += match[0].length;
        continue;
      }
    }
    const quote = source[cursor];
    if ((quote === "\"" || quote === "'") && readCssString(source, cursor, quote) === null) {
      // A string a newline breaks ends there, as CSS reads it.
      const newline = source.slice(cursor).search(/[\r\n]/);
      cursor = newline === -1 ? source.length : cursor + newline;
      continue;
    }
    cursor = skipCssToken(source, cursor);
  }
  return tokens;
}

type TargetReader = (source: string, cursor: number) => CssValue | null;

interface AtRule {
  name: string;
  target: string;
  /** Where the `@` is. */
  start: number;
  /** Just past the target. */
  end: number;
}

/** The at-rules named in `readers` whose prelude starts with a target, in source order. */
function atRules(
  source: string,
  readers: Readonly<Record<string, TargetReader>>,
): AtRule[] {
  const rules: AtRule[] = [];
  let cursor = 0;
  while (cursor < source.length) {
    cursor = skipCssTrivia(source, cursor);
    if (cursor >= source.length) break;
    const name = source[cursor] === "@" ? atRuleName(source, cursor + 1) : "";
    const read = Object.hasOwn(readers, name) ? readers[name] : undefined;
    if (read === undefined) {
      cursor = name === "" ? skipCssToken(source, cursor) : cursor + 1 + name.length;
      continue;
    }
    const start = cursor;
    cursor = skipCssTrivia(source, cursor + 1 + name.length);
    const parsed = read(source, cursor);
    if (parsed) {
      rules.push({ name, target: parsed.value, start, end: parsed.end });
      cursor = parsed.end;
    } else {
      cursor = skipCssToken(source, cursor);
    }
  }
  return rules;
}

/** Just past the `;` that ends the rule whose prelude continues at `cursor`; before a block it runs into. */
function ruleEnd(source: string, cursor: number): number {
  let depth = 0;
  let at = cursor;
  while (at < source.length) {
    const char = source[at];
    if (char === "(") depth++;
    else if (char === ")") depth = Math.max(0, depth - 1);
    else if (depth === 0 && char === ";") return at + 1;
    else if (depth === 0 && (char === "{" || char === "}")) return at;
    at = skipCssToken(source, at);
  }
  return at;
}

/** The lowercased identifier after an `@`. */
function atRuleName(source: string, cursor: number): string {
  let at = cursor;
  while (at < source.length && /[A-Za-z0-9_-]/.test(source[at])) at++;
  return source.slice(cursor, at).toLowerCase();
}

function readQuotedTarget(source: string, cursor: number): CssValue | null {
  const quote = source[cursor];
  return quote === "\"" || quote === "'" ? readCssString(source, cursor, quote) : null;
}

interface CssValue {
  value: string;
  end: number;
}

function readCssImportTarget(source: string, cursor: number): CssValue | null {
  const quote = source[cursor];
  if (quote === "\"" || quote === "'") return readCssString(source, cursor, quote);
  if (source.slice(cursor, cursor + 3).toLowerCase() !== "url") return null;
  let at = skipCssTrivia(source, cursor + 3);
  if (source[at] !== "(") return null;
  at = skipCssTrivia(source, at + 1);
  const innerQuote = source[at];
  if (innerQuote === "\"" || innerQuote === "'") {
    const parsed = readCssString(source, at, innerQuote);
    if (!parsed) return null;
    const closing = skipCssTrivia(source, parsed.end);
    return source[closing] === ")" ? { value: parsed.value, end: closing + 1 } : null;
  }
  let raw = "";
  while (at < source.length && source[at] !== ")") {
    if (source.startsWith("/*", at)) return null;
    if (/\s/.test(source[at])) {
      const closing = skipCssTrivia(source, at);
      return source[closing] === ")"
        ? { value: decodeCssEscapes(raw), end: closing + 1 }
        : null;
    }
    if (source[at] === "\\" && at + 1 < source.length) {
      const hex = /^[0-9a-fA-F]{1,6}/.exec(source.slice(at + 1));
      if (!hex) {
        raw += source.slice(at, at + 2);
        at += 2;
        continue;
      }
      const whitespace = /\s/.test(source[at + 1 + hex[0].length] ?? "") ? 1 : 0;
      const end = at + 1 + hex[0].length + whitespace;
      raw += source.slice(at, end);
      at = end;
      continue;
    }
    raw += source[at];
    at++;
  }
  return source[at] === ")" && raw.length > 0
    ? { value: decodeCssEscapes(raw), end: at + 1 }
    : null;
}

function readCssString(source: string, cursor: number, quote: string): CssValue | null {
  let raw = "";
  for (let at = cursor + 1; at < source.length; at++) {
    const char = source[at];
    if (char === quote) return { value: decodeCssEscapes(raw), end: at + 1 };
    if (char === "\n" || char === "\r") return null;
    if (char === "\\" && at + 1 < source.length) {
      raw += source.slice(at, at + 2);
      at++;
      continue;
    }
    raw += char;
  }
  return null;
}

function skipCssTrivia(source: string, cursor: number): number {
  let at = cursor;
  while (at < source.length) {
    if (/\s/.test(source[at])) {
      at++;
      continue;
    }
    if (source.startsWith("/*", at)) {
      const end = source.indexOf("*/", at + 2);
      return end === -1 ? source.length : skipCssTrivia(source, end + 2);
    }
    break;
  }
  return at;
}

function skipCssToken(source: string, cursor: number): number {
  if (source.startsWith("/*", cursor)) return skipCssTrivia(source, cursor);
  const quote = source[cursor];
  if (quote === "\"" || quote === "'") return readCssString(source, cursor, quote)?.end ?? source.length;
  if (source[cursor] === "\\") return Math.min(cursor + 2, source.length);
  return cursor + 1;
}

function decodeCssEscapes(value: string): string {
  let decoded = "";
  for (let at = 0; at < value.length; at++) {
    if (value[at] !== "\\") {
      decoded += value[at];
      continue;
    }
    at++;
    if (at >= value.length) break;
    if (value[at] === "\n") continue;
    if (value[at] === "\r") {
      if (value[at + 1] === "\n") at++;
      continue;
    }
    const hex = /^[0-9a-fA-F]{1,6}/.exec(value.slice(at));
    if (!hex) {
      decoded += value[at];
      continue;
    }
    const codePoint = Number.parseInt(hex[0], 16);
    decoded += String.fromCodePoint(codePoint === 0 || codePoint > 0x10ffff ? 0xfffd : codePoint);
    at += hex[0].length - 1;
    if (/\s/.test(value[at + 1] ?? "")) at++;
  }
  return decoded;
}
