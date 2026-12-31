import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseSync } from "oxc-parser";

/** @param {URL} root @param {string} path */
export function localModuleEdges(root, path) {
  const source = readFileSync(new URL(path, root), "utf8");
  const { staticImports, staticExports, dynamicImports } = parseSync(path, source).module;
  return [
    ...staticImports
      .filter(({ entries }) => entries.length === 0 || entries.some(({ isType }) => !isType))
      .map(({ moduleRequest }) => moduleRequest.value),
    ...staticExports.flatMap(({ entries }) =>
      entries
        .filter(({ isType }) => !isType)
        .map(({ moduleRequest }) => moduleRequest?.value ?? ""),
    ),
    ...dynamicImports.map(
      ({ moduleRequest: { start, end } }) =>
        source.slice(start, end).match(/^(['"])(.*)\1$/)?.[2] ?? "",
    ),
  ]
    .filter((specifier) => specifier.startsWith("./") || specifier.startsWith("../"))
    .map((specifier) => join(dirname(path), specifier));
}
