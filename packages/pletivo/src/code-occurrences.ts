export type SourceLoader = "ts" | "tsx" | "js" | "jsx";

const PLACEHOLDER_PREFIX = "__pletivo_occurrence_";

/**
 * The matches of the global `pattern` in `code` that are code, not text in a string, a
 * template, a comment or JSX. Each match is swapped for a numbered placeholder identifier,
 * and Bun's transpiler `define` renames only the ones that are expressions. The caller patches
 * the source in place, so JSX, types and line numbers stay for the loader that compiles it next.
 * Null when Bun cannot parse `code`: the loader reports that against the real file.
 */
export function codeOccurrences(code: string, pattern: RegExp, loader: SourceLoader): RegExpExecArray[] | null {
  const occurrences = [...code.matchAll(pattern)];
  if (occurrences.length === 0) return [];

  // Salted when the source already holds the prefix, so its own text cannot match a placeholder.
  const prefix = code.includes(PLACEHOLDER_PREFIX)
    ? `${PLACEHOLDER_PREFIX}${crypto.randomUUID().replaceAll("-", "")}_`
    : PLACEHOLDER_PREFIX;
  const placeholder = (i: number) => `${prefix}${i}__`;
  const definedPlaceholder = (i: number) => `${prefix}code_${i}__`;

  let marked = "";
  let last = 0;
  const define: Record<string, string> = {};
  occurrences.forEach((match, i) => {
    marked += code.slice(last, match.index) + placeholder(i);
    last = match.index + match[0].length;
    define[placeholder(i)] = definedPlaceholder(i);
  });
  marked += code.slice(last);

  let compiled: string;
  try {
    compiled = new Bun.Transpiler({ loader, define }).transformSync(marked);
  } catch {
    return null;
  }
  return occurrences.filter((_match, i) => compiled.includes(definedPlaceholder(i)));
}
