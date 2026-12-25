// Reached only from the page's script, so what it imports is in the browser graph alone.
import { extra } from "subpath-pkg/extra";

export function openMenu(...labels: string[]): void {
  document.title = [...labels, extra].join(" ");
}
