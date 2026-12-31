import assert from "node:assert/strict";
import test from "node:test";
import { chmodSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readRecord } from "../scripts/validation.mjs";
import { stageVersion, versionOnly } from "../scripts/npm-version-files.mjs";
import {
  fixture,
  git,
  rawChangelog,
  read,
  success,
  write,
} from "./fixtures/npm-version-harness.mjs";

await test("the signed version commit synchronizes the declared Roam plugin with npm metadata", (t) => {
  const f = fixture(t);
  const path = join(f.writer, "package.json");
  write(path, {
    ...read(path),
    chord: { plugins: ["./roam"] },
    scripts: { format: `node -e "require('node:fs').appendFileSync('roam/plugin.json', '\\n')"` },
  });
  mkdirSync(join(f.writer, "roam"));
  const plugin = "roam/plugin.json";
  const pluginPackage = "roam/package.json";
  const original =
    '{\n\t"nested": { "version": "4.0.0" },\n\t"id": 9007199254740992,\n\t"version" : "4.0.0"\n}\n';
  const originalPackage =
    '{\n\t"name": "pi-oracle-roam",\n\t"version": "1.0.0",\n\t"private": true\n}\n';
  writeFileSync(join(f.writer, plugin), original);
  writeFileSync(join(f.writer, pluginPackage), originalPackage);
  chmodSync(join(f.writer, plugin), 0o755);
  const parent = f.advance("Add a Roam plugin");
  success(f.reconcile());
  const bump = f.ref();
  assert.equal(git(f.source, "ls-tree", "--format=%(objectmode)", bump, "--", plugin), "100755");
  assert.equal(versionOnly(f.source, parent, bump), true);
  assert.equal(
    git(f.source, "diff", "--name-only", parent, bump),
    "CHANGELOG.md\npackage-lock.json\npackage.json\nroam/package.json\nroam/plugin.json",
  );
  for (const file of ["package.json", "package-lock.json", plugin, pluginPackage]) {
    assert.equal(
      readRecord(JSON.parse(git(f.source, "show", `${bump}:${file}`)))["version"],
      "4.0.1",
    );
  }
  assert.equal(
    readFileSync(join(f.source, plugin), "utf8"),
    original.replace(': "4.0.0"\n', ': "4.0.1"\n'),
  );
  assert.equal(
    readFileSync(join(f.source, pluginPackage), "utf8"),
    originalPackage.replace('"1.0.0"', '"4.0.1"'),
  );
  assert.match(rawChangelog(f), /## 4\.0\.1 /);
  const bumped = readFileSync(join(f.source, plugin), "utf8");
  writeFileSync(join(f.source, plugin), bumped.replace("9007199254740992", "9007199254740993"));
  git(f.source, "commit", "-am", "Change plugin identity");
  assert.equal(versionOnly(f.source, parent, "HEAD"), false);
  writeFileSync(join(f.source, plugin), original);
  git(f.source, "commit", "-am", "Leave the plugin at its old version");
  assert.equal(versionOnly(f.source, parent, "HEAD"), false);
  assert.equal(versionOnly(f.source, "HEAD", bump), true, "the bot can repair a stale version");
  assert.equal(
    versionOnly(f.source, "HEAD", bump, "4.0.1"),
    false,
    "a published mismatch needs a release",
  );
  assert.equal(versionOnly(f.source, parent, bump), true);
});

await test("fixing a malformed plugin is a release change, but a malformed target is invalid", (t) => {
  const f = fixture(t);
  const path = join(f.writer, "package.json");
  write(path, { ...read(path), chord: { plugins: ["./roam"] } });
  mkdirSync(join(f.writer, "roam"));
  const plugin = join(f.writer, "roam/plugin.json");
  write(plugin, { version: "4.0.0" });
  const valid = f.advance("Add a valid plugin");
  for (const text of ["{", "[]"]) {
    writeFileSync(plugin, text);
    git(f.writer, "commit", "-am", "Malformed plugin");
    assert.equal(versionOnly(f.writer, "HEAD", valid, "4.0.0"), false);
    assert.throws(() => versionOnly(f.writer, valid, "HEAD"), /JSON|property name/i);
  }
});

await test("only declared, versioned plugin files inside the checkout are updated", (t) => {
  const f = fixture(t);
  const path = join(f.writer, "package.json");
  const plugins = [
    ".",
    "roam",
    "./plugins/*",
    "./literal/widget[1]",
    "../outside",
    "linked",
    "alias",
  ];
  write(path, { ...read(path), chord: { plugins } });
  write(join(f.writer, "plugin.json"), { version: "4.0.0" });
  for (const dir of [
    "roam",
    "plugins/one",
    "plugins/two",
    "plugins/helper",
    "literal/widget[1]",
    "literal/widget1",
    "other",
    "../outside",
    "alias",
  ]) {
    mkdirSync(join(f.writer, dir), { recursive: true });
    if (dir !== "alias" && dir !== "plugins/helper") {
      write(join(f.writer, dir, "plugin.json"), { version: "4.0.0" });
    }
  }
  write(join(f.writer, "roam/package.json"), { name: "roam-pkg", version: "1.0.0" });
  write(join(f.writer, "plugins/two/package.json"), { name: "unversioned-pkg" });
  write(join(f.writer, "plugins/helper/package.json"), { name: "helper-pkg", version: "1.0.0" });
  symlinkSync("../outside", join(f.writer, "linked"));
  symlinkSync("../../outside/plugin.json", join(f.writer, "alias/plugin.json"));
  write(join(f.writer, "plugins/two/plugin.json"), { name: "unversioned" });
  const staged = stageVersion(f.writer, {
    version: "4.0.1",
    date: "2026-10-01",
    notes: "Update",
    supersededVersion: undefined,
    fragmentNotes: [],
  });
  assert.equal(staged.filter((file) => file === "package.json").length, 1);
  assert.equal(read(join(f.writer, "plugin.json"))["version"], "4.0.1");
  for (const dir of ["roam", "plugins/one", "literal/widget[1]"]) {
    assert.equal(read(join(f.writer, dir, "plugin.json"))["version"], "4.0.1");
  }
  assert.equal(read(join(f.writer, "roam/package.json"))["version"], "4.0.1");
  assert.deepEqual(read(join(f.writer, "plugins/two/package.json")), { name: "unversioned-pkg" });
  assert.equal(read(join(f.writer, "plugins/helper/package.json"))["version"], "1.0.0");
  assert.deepEqual(read(join(f.writer, "plugins/two/plugin.json")), { name: "unversioned" });
  for (const dir of ["literal/widget1", "other", "../outside"]) {
    assert.equal(read(join(f.writer, dir, "plugin.json"))["version"], "4.0.0");
  }
});

await test("an undeclared plugin.json is ordinary package content", (t) => {
  const f = fixture(t);
  const plugin = join(f.writer, "plugin.json");
  write(plugin, { version: "4.0.0" });
  const parent = f.advance("Add unrelated manifest");
  success(f.reconcile());
  assert.equal(read(join(f.source, "plugin.json"))["version"], "4.0.0");
  write(plugin, { version: "4.0.1" });
  git(f.writer, "commit", "-am", "Change unrelated manifest");
  assert.equal(versionOnly(f.writer, parent, "HEAD"), false);
});
