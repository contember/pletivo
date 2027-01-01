import yaml from "js-yaml";

/** What a document's aliases may add, in characters of JSON, once every use is written out. */
const MAX_ALIAS_GROWTH = 100_000;

/**
 * `yaml.load`, refusing a document whose aliases multiply its size.
 *
 * An alias shares its node, so the parsed value is small, but a compiled page's module, a schema's copy
 * or printed JSON writes each use out, and nested aliases multiply. Each alias adds its target as written
 * out, so their sum is exactly the growth; a document without aliases is never refused, however large.
 */
export function loadYaml(source: string): unknown {
  const sizes = new Map<object, number>();
  const finished = new WeakSet<object>();
  const counted = new Set<number>();
  let growth = 0;

  return yaml.load(source, {
    listener(event, state) {
      if (event !== "close") return;
      const value: unknown = state.result;
      // An alias is the one node with a value and neither a kind nor a tag (`!!map` alone has no kind). The types leave `tag` out.
      if (state.kind !== null || Reflect.get(state, "tag") !== null) {
        if (typeof value === "object" && value !== null) finished.add(value);
        return;
      }
      // One alias closes more than once: as a possible key, then as the value it is.
      if (value === null || counted.has(state.position)) return;
      counted.add(state.position);
      // An alias inside its own target has no end.
      growth += typeof value === "object" && !finished.has(value) ? Infinity : writtenSize(value, sizes);
      if (growth > MAX_ALIAS_GROWTH) {
        throw new Error(`YAML aliases expand the document by more than ${MAX_ALIAS_GROWTH} characters; write fewer or smaller aliased values`);
      }
    },
  });
}

/** The length of `value` as compact JSON with a separator, each shared object measured once. */
function writtenSize(value: unknown, sizes: Map<object, number>): number {
  if (typeof value !== "object" || value === null || value instanceof Date) return JSON.stringify(value).length + 1;
  // JSON writes `"12":255,` for each byte.
  if (value instanceof Uint8Array) return value.byteLength * 12;
  const known = sizes.get(value);
  if (known !== undefined) return known;
  let size = 3;
  if (Array.isArray(value)) {
    for (const item of value) size += writtenSize(item, sizes);
  } else {
    for (const [key, item] of Object.entries(value)) size += JSON.stringify(key).length + 1 + writtenSize(item, sizes);
  }
  sizes.set(value, size);
  return size;
}
