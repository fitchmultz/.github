import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { formatVersion, stageVersion } from "../scripts/npm-version-files.mjs";
import { crossDeviceModules, fixture, git, read, write } from "./fixtures/npm-version-harness.mjs";

const releaseNotes = {
  version: "4.0.1",
  notes: "## Generated\n\n```md\n## Generated example\n```",
  date: "2026-12-29",
  supersededVersion: undefined,
  fragmentNotes: ["## Fragment section\n\n~~~md\n## Fragment example\n~~~"],
};

await test("formatting reuses the comparison install without importing build output or unrelated edits", (t) => {
  const f = fixture(t);
  const modules = join(f.root, "development", "node_modules");
  mkdirSync(join(modules, "formatter"), { recursive: true });
  writeFileSync(join(modules, "formatter", "index.js"), 'module.exports = "Formatted notes";');
  writeFileSync(join(f.root, "development", "generated.txt"), "build output");
  const manifest = read(join(f.writer, "package.json"));
  manifest["scripts"] = { format: "node format.cjs" };
  write(join(f.writer, "package.json"), manifest);
  writeFileSync(
    join(f.writer, "format.cjs"),
    `const fs = require("node:fs");
if (fs.existsSync("generated.txt")) throw new Error("Build output leaked");
fs.writeFileSync("CHANGELOG.md", require("formatter"));
fs.writeFileSync("integration.txt", "unrelated edit");
`,
  );
  formatVersion(f.writer, modules);
  assert.equal(readFileSync(join(f.writer, "CHANGELOG.md"), "utf8"), "Formatted notes");
  assert.equal(readFileSync(join(f.writer, "integration.txt"), "utf8"), "Release integration\n");
});

await test("staging and formatting reject symlinks without changing release metadata or external targets", (t) => {
  const f = fixture(t);
  const { writer } = f;
  const path = join(writer, "CHANGELOG.md");
  const outside = join(f.root, "outside.md");
  const manifest = join(writer, "package.json");
  writeFileSync(outside, "outside\n");
  rmSync(path);
  symlinkSync(outside, path);
  const before = readFileSync(manifest, "utf8");
  assert.throws(
    () => stageVersion(writer, releaseNotes),
    /Expected CHANGELOG.md to be a regular file/,
  );
  assert.equal(readFileSync(manifest, "utf8"), before);
  assert.equal(readFileSync(outside, "utf8"), "outside\n");

  rmSync(path);
  writeFileSync(path, "Original changelog\n");
  for (const file of ["package.json", "package-lock.json"]) {
    const target = join(writer, file);
    const saved = readFileSync(target, "utf8");
    const external = join(f.root, `outside-${file}`);
    writeFileSync(external, saved);
    rmSync(target);
    symlinkSync(external, target);
    assert.throws(
      () => stageVersion(writer, releaseNotes),
      new RegExp(`Expected ${file.replaceAll(".", "\\.")} to be a regular file`),
    );
    assert.equal(readFileSync(path, "utf8"), "Original changelog\n");
    assert.equal(readFileSync(external, "utf8"), saved);
    rmSync(target);
    writeFileSync(target, saved);
  }
  const original = { ...read(manifest), scripts: { format: "node format.cjs" } };
  write(manifest, original);
  writeFileSync(
    join(writer, "format.cjs"),
    `
    const fs = require("node:fs");
    fs.writeFileSync("package.json", "{}");
    fs.unlinkSync("CHANGELOG.md");
    fs.symlinkSync(${JSON.stringify(outside)}, "CHANGELOG.md");
  `,
  );
  const localModules = join(writer, "node_modules");
  const comparisonModules = join(f.root, "comparison", "node_modules");
  mkdirSync(localModules, { recursive: true });
  mkdirSync(comparisonModules, { recursive: true });
  writeFileSync(join(localModules, "sentinel"), "keep\n");
  writeFileSync(join(comparisonModules, "sentinel"), "keep\n");
  git(writer, "add", "-f", "node_modules/sentinel");
  assert.throws(
    () => formatVersion(writer, comparisonModules),
    /Expected CHANGELOG.md to be a regular file/,
  );
  assert.deepEqual(read(manifest), original);
  assert.equal(readFileSync(path, "utf8"), "Original changelog\n");
  assert.equal(readFileSync(join(localModules, "sentinel"), "utf8"), "keep\n");
  git(writer, "rm", "--cached", "-f", "node_modules/sentinel");
  rmSync(localModules, { recursive: true });
  const rename = crossDeviceModules(t, comparisonModules);
  assert.throws(
    () => formatVersion(writer, comparisonModules),
    /Expected CHANGELOG.md to be a regular file/,
  );
  assert.equal(rename.mock.callCount(), 1);
  assert.equal(readFileSync(join(comparisonModules, "sentinel"), "utf8"), "keep\n");
  assert.equal(readFileSync(outside, "utf8"), "outside\n");
});

await test("reconciliation aborts if the project formatter reverts package-lock.json to the prior version", (t) => {
  const f = fixture(t);
  const originalLock = readFileSync(join(f.writer, "package-lock.json"), "utf8");
  const manifest = read(join(f.writer, "package.json"));
  manifest["scripts"] = { format: "node format.cjs" };
  write(join(f.writer, "package.json"), manifest);
  writeFileSync(
    join(f.writer, "format.cjs"),
    `require("node:fs").writeFileSync("package-lock.json", ${JSON.stringify(originalLock)});\n`,
  );
  const main = f.advance("Add formatter that reverts lockfile");
  const result = f.reconcile();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Automatic version commit changed non-version files/);
  assert.equal(f.ref("main"), main);
  assert.equal(f.state().botCommits.length, 0);
  assert.doesNotMatch(readFileSync(f.log, "utf8"), /PATCH/);
});
