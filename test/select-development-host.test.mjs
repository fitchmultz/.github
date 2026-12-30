import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

await test("host selection help needs no arguments; invalid invocations fail before installing a host", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-select-host-cli-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const directory = join(root, "host");
  /** @param {...string} args */
  const invoke = (...args) =>
    spawnSync(process.execPath, ["scripts/select-development-host.mjs", ...args], {
      encoding: "utf8",
    });
  for (const flag of ["-h", "--help"]) {
    const result = invoke(flag);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Usage:.*--source.*--directory.*--version/);
    assert.match(result.stdout, /Example:/);
    assert.match(result.stdout, /Exit codes:/);
  }
  for (const args of [
    ["--directory", directory, "--version", "0.86.1"],
    ["--source", root, "--version", "0.86.1"],
  ]) {
    const missing = invoke(...args);
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /Required: --source PATH --directory PATH --version X\.Y\.Z/);
  }
  for (const version of [undefined, "latest", "", "00.86.1", "0.86", "0.87.0-beta.1"]) {
    const versionArgs = version === undefined ? [] : ["--version", version];
    const invalid = invoke("--source", root, "--directory", directory, ...versionArgs);
    assert.equal(invalid.status, 1, version);
    assert.match(invalid.stderr, /--version must be the exact official X\.Y\.Z release/);
  }
  const unknown = invoke("--unknown");
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /Unknown option '--unknown'/);
  const alias = join(root, "alias");
  symlinkSync(root, alias, "dir");
  for (const destination of [root, alias]) {
    const same = invoke("--source", root, "--directory", destination, "--version", "0.86.1");
    assert.equal(same.status, 1);
    assert.match(same.stderr, /--source and --directory must be different directories/);
  }
  assert.equal(existsSync(directory), false);
});
