import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

await test("qualification help is available without required arguments; ordinary invocations still require them", () => {
  /** @param {...string} args */
  const invoke = (...args) =>
    spawnSync(process.execPath, ["scripts/qualify.mjs", ...args], { encoding: "utf8" });
  for (const flag of ["-h", "--help"]) {
    const result = invoke(flag);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Usage:.*--repo.*--source.*--host.*--output/);
    assert.match(result.stdout, /Examples?:/);
    assert.match(result.stdout, /Exit codes:/);
    assert.doesNotMatch(result.stdout, /\$ npm/);
  }
  const missing = invoke();
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /Required: --repo/);
});

/** @param {import("node:test").TestContext} t */
function failedSetup(t, failCleanup = false) {
  const fixture = mkdtempSync(join(tmpdir(), "qualify-"));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  // Record only this process's root, never scan a shared temp directory.
  const preload = join(fixture, "temp-root.mjs");
  const receipt = join(fixture, "allocated");
  writeFileSync(
    preload,
    `import fs from "node:fs";
     import { syncBuiltinESMExports } from "node:module";
     const { mkdtempSync } = fs;
     fs.mkdtempSync = () => {
       const root = mkdtempSync(${JSON.stringify(join(fixture, "pc-"))});
       fs.writeFileSync(${JSON.stringify(receipt)}, root);
       return root;
     };
     if (${failCleanup}) fs.rmSync = () => { throw new Error("fixture removal denied"); };
     syncBuiltinESMExports();`,
  );
  const result = spawnSync(
    process.execPath,
    [
      "--import",
      preload,
      "scripts/qualify.mjs",
      "--repo",
      "pi-fitch-kit",
      "--host",
      "official",
      "--source",
      fixture,
      "--output",
      join(fixture, "output"),
    ],
    { encoding: "utf8", env: { ...process.env, GIT_DIR: join(fixture, "missing.git") } },
  );
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /\$ git rev-parse HEAD/);
  assert.match(result.stderr, /Error: git exited/);
  return { root: readFileSync(receipt, "utf8"), stderr: result.stderr };
}

await test("qualification removes the isolated profile when Git cannot resolve HEAD", (t) => {
  assert.equal(existsSync(failedSetup(t).root), false);
});

await test("failed cleanup reports the root without masking the Git setup error", (t) => {
  const { root, stderr } = failedSetup(t, true);
  assert.ok(stderr.includes(`Qualification cleanup failed for ${root}:`));
  assert.match(stderr, /fixture removal denied/);
});
