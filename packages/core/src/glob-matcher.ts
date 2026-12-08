/**
 * A `Bun.Glob` re-implementation covering `**`, `*`, `?` and `{a,b}`; extglob, character
 * classes and escapes match differently. Dotfiles are excluded, like `Bun.Glob.scan`.
 */
export function globMatcher(pattern: string): (entry: string) => boolean {
  const source = globToRegExpSource(pattern);
  const regexp = new RegExp(`^${source}$`);
  return (entry) =>
    !entry.split("/").some((segment) => segment.startsWith(".")) && regexp.test(entry);
}

function globToRegExpSource(pattern: string): string {
  let out = "";
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i];
    if (char === "*") {
      if (pattern[i + 1] === "*") {
        // `**/` spans zero or more directories, so `**\/*.md` matches a file in the base.
        i++;
        if (pattern[i + 1] === "/") {
          i++;
          out += "(?:[^/]+/)*";
        } else {
          out += ".*";
        }
      } else {
        out += "[^/]*";
      }
      continue;
    }
    if (char === "?") {
      out += "[^/]";
      continue;
    }
    if (char === "{") {
      const end = pattern.indexOf("}", i);
      if (end !== -1) {
        const alternatives = pattern.slice(i + 1, end).split(",");
        out += `(?:${alternatives.map(globToRegExpSource).join("|")})`;
        i = end;
        continue;
      }
    }
    out += char.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  return out;
}
