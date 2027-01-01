/** What a document's aliases may add, in characters, once every use is written out. */
const MAX_ALIAS_GROWTH = 100_000;

/** js-yaml writes a date or number used as a key as a string longer than its source, up to about 80 characters. */
const LONGEST_CONVERTED_KEY = 100;

/**
 * Throws when the aliases of `source`, parsed as `parsed`, multiply its size.
 *
 * An alias shares its node, so the parsed value is small, but a compiled page's module, a schema's copy
 * or printed JSON writes each use out, and nested aliases multiply. Only what aliases repeat counts:
 * a document without them is never refused, however large.
 */
export function assertBoundedAliases(parsed: unknown, source: string): void {
  if (!source.includes("*")) return;
  const walk: Walk = { sizes: new Map(), once: 0, text: 0 };
  const written = writtenSize(parsed, walk);
  // A shared string is not an object to recognize; without aliases the strings together fit in the source.
  const repeatedText = Math.max(0, walk.text - source.length);
  if (written - walk.once + repeatedText <= MAX_ALIAS_GROWTH) return;
  throw new Error(`YAML aliases expand the document by more than ${MAX_ALIAS_GROWTH} characters; write fewer or smaller aliased values`);
}

interface Walk {
  /** The written size of each object met; Infinity while inside it, so one that contains itself has no end. */
  sizes: Map<object, number>;
  /** The written size with each object counted at its first use only. */
  once: number;
  /** Characters of the strings, each object's at its first use only. */
  text: number;
}

/** About the length of `value` as compact JSON. */
function writtenSize(value: unknown, walk: Walk): number {
  if (typeof value !== "object" || value === null) {
    const size = String(value).length + 3;
    if (typeof value === "string") walk.text += value.length;
    walk.once += size;
    return size;
  }
  const known = walk.sizes.get(value);
  if (known !== undefined) return known;
  walk.sizes.set(value, Infinity);
  let own = 3;
  let inner = 0;
  if (value instanceof Date) {
    own = 27;
  } else if (value instanceof Uint8Array) {
    // JSON writes `"12":255,` for each byte.
    own += value.byteLength * 12;
  } else if (Array.isArray(value)) {
    for (const item of value) inner += writtenSize(item, walk);
  } else {
    for (const [key, item] of Object.entries(value)) {
      own += key.length + 3;
      if (key.length > LONGEST_CONVERTED_KEY) walk.text += key.length;
      inner += writtenSize(item, walk);
    }
  }
  walk.once += own;
  walk.sizes.set(value, own + inner);
  return own + inner;
}
