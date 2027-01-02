/**
 * Reads the next URI reference without treating commas inside URLs or quotes as separators.
 * @param {string | null} link
 * @returns {string | null}
 */
export function parseNextLink(link) {
  for (const [, href, parameters] of (link ?? "").matchAll(
    /<([^>]*)>((?:[^,"<]|"(?:\\.|[^"\\])*")*)/g,
  )) {
    for (const [, name, value] of (parameters ?? "").matchAll(
      /;\s*([^\s;=]+)(?:\s*=\s*("(?:\\.|[^"\\])*"|[^\s;]+))?/g,
    )) {
      if (name?.toLowerCase() === "rel") {
        if ((value ?? "").replace(/^"|"$/g, "").toLowerCase().split(/\s+/).includes("next")) {
          return href ?? null;
        }
        break;
      }
    }
  }
  return null;
}
