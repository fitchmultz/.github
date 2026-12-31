import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { createForkFixture, packForkCli, repoRoot, runPackFork } from "./fixtures/pack-fork.mjs";

await test("pack-fork prints usage for help flags and rejects invalid argument counts", () => {
  for (const flag of ["-h", "--help"]) {
    const result = spawnSync(process.execPath, [packForkCli, flag], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Usage: node scripts\/pack-fork\.mjs SOURCE OUTPUT EXPECTED_SHA/);
    assert.match(result.stdout, /Exit codes:/);
  }
  for (const args of [[], ["fork", "artifacts", "0".repeat(40), "--force"]]) {
    const result = spawnSync(process.execPath, [packForkCli, ...args], { encoding: "utf8" });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Usage: node scripts\/pack-fork\.mjs SOURCE OUTPUT EXPECTED_SHA/);
  }
});

await test("fork packing fixtures match the upstream Git blobs in their documented revisions", () => {
  const blobs = {
    "local-package-install.mjs": "f1dc3b8726de58c23193b51f249248737b16fd71",
    "npm-command.mjs": "df06d52749b305971707cb65ecc8e003d06b7625",
    "package-artifacts.mjs": "879a2a6ad3a91259ef9bc25b5c2fe7af24b14214",
    "package-workspaces.mjs": "745ce818448e18974cfe5d98c3ae3846bbb4f094",
    "release-packages.mjs": "cc1c77dfe7290e48b58c6fc6dbdbf06beedc1592",
  };
  for (const [name, blob] of Object.entries(blobs)) {
    const file = join(repoRoot, "test/fixtures/fork-pack/scripts", name);
    const result = spawnSync("git", ["hash-object", "--no-filters", file], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), blob, name);
  }
});

await test("pack-fork refuses mismatched expected SHA or modified install-lock before packing", (t) => {
  const { root, env, ref, sourceLock } = createForkFixture(t, {
    linkYaml: false,
    linkTypeScript: false,
  });

  const wrongSha = runPackFork(["fork", "refused-sha", "0".repeat(40)], { cwd: root, env });
  assert.notEqual(wrongSha.status, 0);
  assert.match(wrongSha.stderr, /Unexpected source commit/);
  assert.equal(existsSync(join(root, "refused-sha")), false);

  writeFileSync(sourceLock, "{}\n");
  const changedLock = runPackFork(["fork", "refused-lock", ref], { cwd: root, env });
  assert.notEqual(changedLock.status, 0);
  assert.match(changedLock.stderr, /Installer input differs from exact source/);
  assert.equal(existsSync(join(root, "refused-lock")), false);
});
