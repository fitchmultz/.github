import assert from "node:assert/strict";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  deterministicTgz,
  packedManifest,
  releaseNotes,
} from "../scripts/npm-release-evidence.mjs";
import { isolatedEnvironment } from "../scripts/workspace.mjs";
import { exec, gnuTarPath } from "./fixtures/npm-release-fixture.mjs";

/** @param {readonly (readonly [string, string])[]} entries @param {string} outFile */
function writeRawTar(entries, outFile) {
  /** @type {Buffer[]} */
  const chunks = [];
  for (const [entryName, body] of entries) {
    const content = Buffer.from(body, "utf8");
    const header = Buffer.alloc(512);
    header.write(entryName, 0, 100, "utf8");
    header.write("0000644\0", 100, 8, "ascii");
    header.write("0000000\0", 108, 8, "ascii");
    header.write("0000000\0", 116, 8, "ascii");
    header.write(`${content.length.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
    header.write("00000000000\0", 136, 12, "ascii");
    header.fill(0x20, 148, 156);
    header.write("0", 156, 1, "ascii");
    header.write("ustar\0", 257, 6, "ascii");
    header.write("00", 263, 2, "ascii");
    let checksum = 0;
    for (const byte of header) {
      checksum += byte;
    }
    header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
    chunks.push(header, content);
    const rem = content.length % 512;
    if (rem !== 0) {
      chunks.push(Buffer.alloc(512 - rem));
    }
  }
  chunks.push(Buffer.alloc(1024));
  writeFileSync(outFile, Buffer.concat(chunks));
}

await test("releaseNotes normalizes CRLF, ignores fenced/commented headings, and rejects missing, empty, duplicate, or symlinked changelogs", (t) => {
  const root = mkdtempSync(join(tmpdir(), "npm-release-notes-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const notes = [
    "First line.",
    "",
    "```markdown",
    "## 1.0.0",
    "## Not a section",
    "```",
    "",
    "<!--",
    "## 1.0.0",
    "## Also not a section",
    "-->",
    "",
    "Last line.",
  ];
  const changelog = join(root, "CHANGELOG.md");
  writeFileSync(
    changelog,
    ["## 1.0.0", "", ...notes, "", "## 0.9.0", "", "Older.", ""].join("\r\n"),
  );
  assert.equal(releaseNotes(root, "1.0.0"), notes.join("\n"));

  for (const [text, pattern] of /** @type {const} */ ([
    ["## Unreleased\n\nPending changes.\n", /versioned section/],
    ["## 1.0.0\n\n## 0.9.0\n\nOlder.\n", /notes are empty/],
    ["## 1.0.0\n\nOne.\n\n## [1.0.0]\n\nTwo.\n", /versioned section/],
  ])) {
    writeFileSync(changelog, text);
    assert.throws(() => releaseNotes(root, "1.0.0"), pattern);
  }

  const linked = join(root, "linked.md");
  copyFileSync(changelog, linked);
  rmSync(changelog);
  symlinkSync(linked, changelog);
  assert.throws(() => releaseNotes(root, "1.0.0"), /CHANGELOG\.md must be a regular file/);
});

await test("packedManifest rejects invalid archive paths, duplicates, unsafe plugin globs, and plugin version drift", (t) => {
  const root = mkdtempSync(join(tmpdir(), "npm-release-manifest-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const validPkg = JSON.stringify({ name: "pi-oracle", version: "1.0.0" });

  for (const [name, entries, pattern] of /** @type {const} */ ([
    [
      "outside.tar",
      [
        ["package/package.json", validPkg],
        ["evil.txt", "nope"],
      ],
      /Unexpected archive entry outside package\//,
    ],
    [
      "traversal.tar",
      [
        ["package/package.json", validPkg],
        ["package/sub/../escape.txt", "nope"],
      ],
      /parent traversal/,
    ],
    [
      "duplicate.tar",
      [
        ["package/package.json", validPkg],
        ["package/package.json", JSON.stringify({ name: "pi-oracle", version: "9.9.9" })],
      ],
      /Duplicate archive entry/,
    ],
    [
      "glob-plugin.tar",
      [
        [
          "package/package.json",
          JSON.stringify({
            name: "pi-oracle",
            version: "1.0.0",
            chord: { plugins: ["plugins/*"] },
          }),
        ],
        ["package/plugins/[a]/plugin.json", JSON.stringify({ version: "1.0.0" })],
      ],
      /Unsafe archive extraction path/,
    ],
  ])) {
    const archive = join(root, name);
    writeRawTar(entries, archive);
    assert.throws(() => packedManifest(archive), pattern, name);
  }

  const dottedPlugin = join(root, "dotted-plugin.tar");
  writeRawTar(
    [
      [
        "package/package.json",
        JSON.stringify({ name: "pi-oracle", version: "1.0.0", chord: { plugins: ["roam"] } }),
      ],
      ["package/./roam/plugin.json", JSON.stringify({ version: "9.9.9" })],
    ],
    dottedPlugin,
  );
  for (const PATH of new Set([process.env["PATH"], gnuTarPath()])) {
    assert.throws(
      () => packedManifest(dottedPlugin, { ...process.env, PATH, TAR_OPTIONS: "--no-such-option" }),
      /roam\/plugin\.json version differs from package\.json/,
    );
  }
});

await test("deterministicTgz emits each canonical member once, strips TAR_OPTIONS, and rejects unsafe members", (t) => {
  const root = mkdtempSync(join(tmpdir(), "npm-release-det-tgz-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sourceDir = join(root, "src");
  mkdirSync(join(sourceDir, "tarballs"), { recursive: true });
  writeFileSync(join(sourceDir, "receipt.json"), '{"ref":"aaa"}\n');
  writeFileSync(join(sourceDir, "package.json"), '{"packages":[]}\n');
  writeFileSync(join(sourceDir, "tarballs/pkg.tgz"), "tarball-bytes");

  const baseEnv = {
    ...isolatedEnvironment(join(root, "isolated")),
    PATH: gnuTarPath(),
    TAR_OPTIONS: "--nonexistent-tar-option",
  };
  const firstPath = join(root, "first.tgz");
  const secondPath = join(root, "second.tgz");
  deterministicTgz(
    sourceDir,
    ["tarballs/pkg.tgz", "receipt.json", "package.json"],
    firstPath,
    baseEnv,
  );
  utimesSync(join(sourceDir, "receipt.json"), 1_700_000_000, 1_700_000_000);
  utimesSync(join(sourceDir, "package.json"), 1_800_000_000, 1_800_000_000);
  deterministicTgz(
    sourceDir,
    ["package.json", "./package.json", "receipt.json", "tarballs/pkg.tgz", "receipt.json"],
    secondPath,
    baseEnv,
  );
  assert.deepEqual(readFileSync(firstPath), readFileSync(secondPath));

  assert.deepEqual(exec("tar", ["-tzf", firstPath], root).split("\n"), [
    "package.json",
    "receipt.json",
    "tarballs/pkg.tgz",
  ]);
  const extracted = join(root, "extracted");
  mkdirSync(extracted);
  exec("tar", ["-xzf", firstPath, "-C", extracted], root);
  assert.equal(readFileSync(join(extracted, "receipt.json"), "utf8"), '{"ref":"aaa"}\n');
  assert.equal(readFileSync(join(extracted, "package.json"), "utf8"), '{"packages":[]}\n');
  assert.equal(readFileSync(join(extracted, "tarballs/pkg.tgz"), "utf8"), "tarball-bytes");

  assert.throws(
    () => deterministicTgz(sourceDir, [], join(root, "empty.tgz"), baseEnv),
    /at least one member/,
  );
  for (const badMember of ["", "/etc/passwd", "-bad", "../escape", "sub/../escape", "bad\\path"]) {
    assert.throws(
      () => deterministicTgz(sourceDir, [badMember], join(root, "bad.tgz"), baseEnv),
      /Unsafe archive member path/,
      badMember,
    );
  }
  symlinkSync(join(sourceDir, "receipt.json"), join(sourceDir, "link.json"));
  assert.throws(
    () => deterministicTgz(sourceDir, ["link.json"], join(root, "symlink.tgz"), baseEnv),
    /must be a regular file/,
  );
  assert.throws(
    () => deterministicTgz(sourceDir, ["tarballs"], join(root, "dir.tgz"), baseEnv),
    /must be a regular file/,
  );
  const colonArchive = join(root, "host:archive.tgz");
  deterministicTgz(sourceDir, ["receipt.json"], colonArchive, baseEnv);
  assert.ok(existsSync(colonArchive));
});
