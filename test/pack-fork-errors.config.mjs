import assert from "node:assert/strict";
import { existsSync, lstatSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { writeJson } from "../scripts/json-io.mjs";
import { codingAgent } from "../scripts/npm-registry.mjs";
import {
  commitForkSource,
  createForkFixture,
  optionalDependency,
  runPackFork,
} from "./fixtures/pack-fork.mjs";

await test("requires TypeScript to be installed in the fork itself", (t) => {
  const { root, env, ref } = createForkFixture(t, { linkTypeScript: false });
  const missingCompiler = runPackFork(["fork", "no-compiler", ref], { cwd: root, env });
  assert.equal(missingCompiler.status, 1);
  assert.match(missingCompiler.stderr, /node_modules\/typescript\/package\.json/);
  assert.equal(existsSync(join(root, "no-compiler")), false);
});

await test("refuses repository-local output outside .artifacts and preserves dangling symlinks", (t) => {
  const { root, source, env, ref } = createForkFixture(t);

  const unsafe = runPackFork(["fork", "fork/unsafe-output", ref], { cwd: root, env });
  assert.notEqual(unsafe.status, 0);
  assert.match(unsafe.stderr, /Repository-local output directory must be inside/);
  assert.equal(existsSync(join(source, "unsafe-output")), false);

  const dangling = join(root, "dangling-output");
  symlinkSync(join(root, "missing-target"), dangling);
  const result = runPackFork(["fork", "dangling-output", ref], { cwd: root, env });
  assert.notEqual(result.status, 0);
  assert.equal(lstatSync(dangling).isSymbolicLink(), true);
});

await test("cleans up partial output on dirty-source or post-pack failure", (t) => {
  const { root, source, env, ref } = createForkFixture(t);

  const preload = join(root, "fail-install-lock.mjs");
  writeFileSync(
    preload,
    `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const { mkdirSync } = fs;
fs.mkdirSync = (target, opts) => {
  if (typeof target === "string" && target.endsWith("/post-pack-failure/install-lock")) {
    throw new Error("fixture install-lock denied");
  }
  return mkdirSync(target, opts);
};
syncBuiltinESMExports();`,
  );
  const postPack = runPackFork(["fork", "post-pack-failure", ref], {
    cwd: root,
    env,
    nodeArgs: ["--import", preload],
  });
  assert.notEqual(postPack.status, 0);
  assert.match(postPack.stderr, /fixture install-lock denied/);
  assert.equal(existsSync(join(root, "post-pack-failure")), false);

  writeFileSync(join(source, "untracked.txt"), "dirty\n");
  const dirty = runPackFork(["fork", "dirty-output", ref], { cwd: root, env });
  assert.notEqual(dirty.status, 0);
  assert.match(dirty.stderr, /AssertionError/);
  assert.equal(existsSync(join(root, "dirty-output")), false);
});

await test("rejects an install lock with only a nested coding-agent entry", (t) => {
  const { root, source, env, installManifest, sourceLock } = createForkFixture(t);
  writeJson(sourceLock, {
    lockfileVersion: 3,
    packages: {
      "": installManifest,
      [`node_modules/foo/node_modules/${codingAgent}`]: { version: "1.2.3" },
      "node_modules/fixture-optional": optionalDependency,
    },
  });
  const nestedRef = commitForkSource(source, env, "Nested-only coding-agent lock", [sourceLock]);
  const result = runPackFork(["fork", "nested-only-out", nestedRef], { cwd: root, env });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Source installer lock is missing top-level node_modules\//);
  assert.equal(existsSync(join(root, "nested-only-out")), false);
});
