import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempDisposableSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../scripts/resolve-node-version.mjs", import.meta.url));

/** @param {string} content */
function runResolver(content) {
  using root = mkdtempDisposableSync(join(tmpdir(), "resolve-node-"));
  writeFileSync(join(root.path, "package.json"), content);
  return spawnSync(process.execPath, [script], { cwd: root.path, encoding: "utf8" });
}

await test("resolve-node-version applies BOM, trimming, and volta > devEngines.runtime > engines precedence", () => {
  /** @type {readonly [string, string, string][]} */
  const cases = [
    ["BOM + engines.node", `\uFEFF${JSON.stringify({ engines: { node: "22" } })}`, "22"],
    [
      "volta > devEngines > engines",
      JSON.stringify({
        volta: { node: "24.1.0" },
        devEngines: { runtime: [{ name: "node", version: "22.0.0" }] },
        engines: { node: "20.0.0" },
      }),
      "24.1.0",
    ],
    [
      "whitespace volta falls through",
      JSON.stringify({ volta: { node: "   " }, engines: { node: "20" } }),
      "20",
    ],
    [
      "whitespace runtime array falls through",
      JSON.stringify({
        devEngines: { runtime: [{ name: "node", version: "   " }] },
        engines: { node: "24" },
      }),
      "24",
    ],
    [
      "runtime object trims",
      JSON.stringify({
        devEngines: { runtime: { name: "Node", version: " 22 " } },
        engines: { node: "24" },
      }),
      "22",
    ],
    [
      "whitespace runtime object falls through",
      JSON.stringify({
        devEngines: { runtime: { name: "node", version: "   " } },
        engines: { node: "20" },
      }),
      "20",
    ],
    ["absent version", JSON.stringify({ name: "fixture" }), ""],
  ];
  for (const [label, content, expected] of cases) {
    const result = runResolver(content);
    assert.equal(result.status, 0, `${label}: ${result.stderr}`);
    assert.equal(result.stdout, expected, label);
  }
});

await test("resolve-node-version rejects invalid JSON and multiline or CR values", () => {
  /** @type {readonly [string, string, RegExp][]} */
  const cases = [
    ["malformed JSON", '{"engines":', /Invalid package\.json/],
    ["trailing LF", JSON.stringify({ engines: { node: "24\n\n" } }), /Invalid multiline Node\.js/],
    ["embedded CR", JSON.stringify({ engines: { node: "24\r26" } }), /Invalid multiline Node\.js/],
    ["multiline", JSON.stringify({ engines: { node: "24\n26" } }), /Invalid multiline Node\.js/],
  ];
  for (const [label, content, pattern] of cases) {
    const result = runResolver(content);
    assert.notEqual(result.status, 0, label);
    assert.equal(result.stdout, "", label);
    assert.match(result.stderr, pattern, label);
  }
});
