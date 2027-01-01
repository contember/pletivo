/** What a document's aliases may add, in characters, once every alias is written out. */
const MAX_ALIAS_GROWTH = 100_000;

/**
 * Throws when `parsed` written out is much larger than `source`, the YAML it was parsed from.
 *
 * An alias shares its node, so the parsed value is small, but a compiled page's module, a schema's copy
 * or printed JSON writes each use out, and nested aliases multiply. Without aliases a value is never
 * larger than its source, so the size of a file alone is never refused.
 */
export function assertBoundedAliases(parsed: unknown, source: string): void {
  const limit = source.length + MAX_ALIAS_GROWTH;
  if (writtenSize(parsed, new Map()) <= limit) return;
  throw new Error(`YAML aliases expand the document by more than ${MAX_ALIAS_GROWTH} characters; write fewer or smaller aliased values`);
}

/** Characters of the strings and keys in `value` plus one per node. Each shared node is measured once; a cycle has no end. */
function writtenSize(value: unknown, sizes: Map<object, number>): number {
  if (typeof value === "string") return value.length + 1;
  if (value instanceof Uint8Array) return value.byteLength + 1;
  if (typeof value !== "object" || value === null) return 1;
  const known = sizes.get(value);
  if (known !== undefined) return known;
  sizes.set(value, Infinity);
  let size = 1;
  if (Array.isArray(value)) {
    for (const item of value) size += writtenSize(item, sizes);
  } else {
    for (const [key, item] of Object.entries(value)) size += key.length + writtenSize(item, sizes);
  }
  sizes.set(value, size);
  return size;
}
