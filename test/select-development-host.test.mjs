import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempDisposableSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

await test("host selection help needs no arguments; invalid invocations fail before installing a host", () => {
  using root = mkdtempDisposableSync(join(tmpdir(), "pi-select-host-cli-"));
  const directory = join(root.path, "host");
  const alias = join(root.path, "alias");
  symlinkSync(root.path, alias, "dir");
  /** @param {...string} args */
  const invoke = (...args) =>
    spawnSync(process.execPath, ["scripts/select-development-host.mjs", ...args], {
      encoding: "utf8",
    });

  const help = invoke("--help");
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /Usage:.*--source.*--directory.*--version/);

  /** @type {[string[], RegExp][]} */
  const failures = [
    [
      ["--directory", directory, "--version", "0.86.1"],
      /Required: --source PATH --directory PATH --version X\.Y\.Z/,
    ],
    [
      ["--source", root.path, "--version", "0.86.1"],
      /Required: --source PATH --directory PATH --version X\.Y\.Z/,
    ],
    [
      ["--source", root.path, "--directory", directory, "--version", "latest"],
      /--version must be the exact official X\.Y\.Z release/,
    ],
    [
      ["--source", root.path, "--directory", alias, "--version", "0.86.1"],
      /--source and --directory must be different directories/,
    ],
  ];
  for (const [args, expected] of failures) {
    const result = invoke(...args);
    assert.equal(result.status, 1, args.join(" "));
    assert.match(result.stderr, expected);
  }
  assert.equal(existsSync(directory), false);
});
