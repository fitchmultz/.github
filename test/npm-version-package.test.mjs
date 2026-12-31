import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { packageDifference } from "../scripts/npm-package.mjs";
import { packFixture, read, write } from "./fixtures/npm-version-harness.mjs";

await test("packageDifference ignores version and tooling metadata and detects installed or plugin drift", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "npm-package-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  /** @typedef {(directory: string, manifest: (patch: object) => void) => void} Edit */
  /** @param {string} name @param {Edit} [edit] */
  const pack = (name, edit) => {
    const directory = join(root, name);
    const tarDir = join(root, `${name}-tar`);
    mkdirSync(join(directory, "bin"), { recursive: true });
    mkdirSync(tarDir, { recursive: true });
    write(join(directory, "package.json"), {
      name: "pi-oracle",
      version: "4.0.0",
      scripts: { test: "node --test", postinstall: "node index.js" },
      dependencies: { typebox: "1.0.0" },
      devDependencies: { oxlint: "1.0.0" },
      overrides: { minimatch: "10.2.1" },
    });
    writeFileSync(join(directory, "index.js"), "export const copied = true;\n");
    writeFileSync(join(directory, "bin", "copy.sh"), "#!/bin/sh\n");
    writeFileSync(join(directory, "CHANGELOG.md"), "## 4.0.0\n");
    edit?.(directory, (change) => {
      write(join(directory, "package.json"), {
        ...read(join(directory, "package.json")),
        ...change,
      });
    });
    return packFixture(tarDir, directory);
  };

  const published = pack("published");
  for (const [name, edit, expected] of /** @type {[string, Edit, string | null][]} */ ([
    [
      "ignored version, tooling, overrides, and changelog metadata",
      (directory, manifest) => {
        manifest({
          version: "4.0.1",
          devDependencies: { oxlint: "2.0.0" },
          overrides: { minimatch: "10.2.2" },
          packageManager: "npm@12.2.3",
          devEngines: { runtime: { name: "node" } },
          scripts: { test: "node --test test/", postinstall: "node index.js", lint: "oxlint" },
        });
        writeFileSync(join(directory, "CHANGELOG.md"), "## 4.0.1\n\n## 4.0.0\n");
        mkdirSync(join(directory, "changelog.d"), { recursive: true });
        writeFileSync(join(directory, "changelog.d", "note.md"), "- Ignored fragment.\n");
      },
      null,
    ],
    [
      "changed file",
      (directory) => writeFileSync(join(directory, "index.js"), "export const copied = false;\n"),
      "index.js differs",
    ],
    ["new file", (directory) => writeFileSync(join(directory, "extra.js"), ""), "extra.js is new"],
    [
      "removed file",
      (directory) => rmSync(join(directory, "bin", "copy.sh")),
      "bin/copy.sh is no longer packed",
    ],
    [
      "runtime dependency and engine",
      (_directory, manifest) =>
        manifest({ dependencies: { typebox: "1.0.1" }, engines: { node: ">=24" } }),
      "package.json differs",
    ],
  ])) {
    await t.test(name, () => {
      assert.equal(
        packageDifference(pack(name, edit), published, join(root, `${name}-files`), process.env),
        expected,
      );
    });
  }

  await t.test("packed Roam versions are metadata only when they agree with the release", () => {
    /** @param {string} label @param {string} version */
    const plugin = (
      label,
      version,
      id = "9007199254740992",
      pluginVersion = version,
      pluginPkgVersion = version,
    ) =>
      pack(label, (directory, manifest) => {
        manifest({ version, chord: { plugins: ["./roam"] } });
        mkdirSync(join(directory, "roam"));
        writeFileSync(
          join(directory, "roam/plugin.json"),
          `{"id":${id},"version":"${pluginVersion}"}\n`,
        );
        writeFileSync(
          join(directory, "roam/package.json"),
          `{"name":"pi-oracle-roam","version":"${pluginPkgVersion}"}\n`,
        );
      });
    const old = plugin("old", "4.0.0");
    const next = plugin("next", "4.0.1");
    const changed = plugin("changed", "4.0.1", "9007199254740993");
    const stale = plugin("stale", "4.0.1", undefined, "4.0.0");
    const stalePkg = plugin("stale-pkg", "4.0.1", undefined, "4.0.1", "1.0.0");
    for (const [label, candidate, baseline, expected] of /** @type {const} */ ([
      ["bump", next, old, null],
      ["repair-plugin", next, stale, "roam/plugin.json differs"],
      ["repair-pkg", next, stalePkg, "roam/package.json differs"],
      ["regress", stale, next, "roam/plugin.json differs"],
      ["drift", stale, old, "roam/plugin.json differs"],
      ["edit", changed, old, "roam/plugin.json differs"],
    ])) {
      assert.equal(
        packageDifference(candidate, baseline, join(root, label), process.env),
        expected,
        label,
      );
    }
    for (const [label, text] of Object.entries({ syntax: "{", shape: "[]" })) {
      const malformed = pack(label, (directory, manifest) => {
        manifest({ version: "4.0.0", chord: { plugins: ["./roam"] } });
        mkdirSync(join(directory, "roam"));
        writeFileSync(join(directory, "roam/plugin.json"), text);
        writeFileSync(
          join(directory, "roam/package.json"),
          '{"name":"pi-oracle-roam","version":"4.0.0"}\n',
        );
      });
      assert.equal(
        packageDifference(next, malformed, join(root, `${label}-repair`), process.env),
        "roam/plugin.json differs",
      );
      assert.throws(
        () => packageDifference(malformed, next, join(root, `${label}-broken`), process.env),
        /JSON|property name/i,
      );
    }
  });
});
