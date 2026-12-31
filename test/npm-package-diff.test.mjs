import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import test from "node:test";
import { writeJson } from "../scripts/json-io.mjs";
import { packageDifference } from "../scripts/npm-package.mjs";
import { run } from "../scripts/process.mjs";

/** @param {import("node:test").TestContext} t */
function archiveFixture(t) {
  const root = mkdtempSync(join(tmpdir(), "pi-npm-package-diff-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let sequence = 0;
  return {
    root,
    /** @param {(pkg: string, contents: string) => void} populate @param {string[]} [entries] */
    pack: (populate, entries = ["package"]) => {
      const input = join(root, `contents-${String(++sequence)}`);
      const pkg = join(input, "package");
      const archive = join(root, `-pack ${String(sequence)}.tgz`);
      mkdirSync(pkg, { recursive: true });
      populate(pkg, input);
      run("tar", ["-P", "-czf", archive, "-C", input, ...entries], { quiet: true });
      return archive;
    },
    /** @param {string} first @param {string} second */
    diff: (first, second) =>
      packageDifference(
        relative(process.cwd(), first),
        relative(process.cwd(), second),
        relative(process.cwd(), join(root, "extracted")),
        process.env,
      ),
  };
}

await test("packageDifference preflights archive paths, controls, and entry types before extracting", (t) => {
  const { root, pack, diff } = archiveFixture(t);
  const populate = (/** @type {string} */ pkg) =>
    writeJson(join(pkg, "package.json"), { name: "fixture" });
  const valid = pack(populate);
  const misplaced = pack(
    (_pkg, input) => writeFileSync(join(input, "outside"), ""),
    ["package", "outside"],
  );
  const cases = /** @type {const} */ ([
    [misplaced, /Invalid tar entry path/],
    [pack(populate, [join(root, "contents-1/package/package.json")]), /Invalid tar entry path/],
    [
      pack((_pkg, input) => writeFileSync(join(input, "outside"), ""), ["package/../outside"]),
      /Invalid tar entry path/,
    ],
    [pack(populate, ["package", "package"]), /Duplicate tar entry/],
    [pack((pkg) => writeFileSync(join(pkg, "invalid\\name"), "")), /Invalid tar entry path/],
    [pack((pkg) => writeFileSync(join(pkg, "before\nafter"), "data")), /Invalid tar entry path/],
    [
      pack((pkg) => writeFileSync(join(pkg, "before\u001bafter"), "data")),
      /Invalid tar entry path/,
    ],
    [
      pack((pkg) => writeFileSync(join(pkg, "before\u007fafter"), "data")),
      /Invalid tar entry path/,
    ],
    [
      pack((pkg) => {
        rmSync(pkg, { recursive: true });
        writeFileSync(pkg, "");
      }),
      /package root must be a directory/,
    ],
    [
      pack((pkg) => {
        populate(pkg);
        symlinkSync("package.json", join(pkg, "link"));
      }),
      /unsupported tar entry/,
    ],
    [
      pack((pkg) => {
        populate(pkg);
        linkSync(join(pkg, "package.json"), join(pkg, "hard"));
      }),
      /unsupported tar entry/,
    ],
    [pack((pkg) => run("mkfifo", [join(pkg, "fifo")], { quiet: true })), /unsupported tar entry/],
  ]);
  for (const [invalid, failure] of cases) {
    assert.throws(
      () => diff(invalid, valid),
      (error) => {
        assert.ok(error instanceof Error && error.cause instanceof Error);
        assert.ok(error.message.startsWith(`${relative(process.cwd(), invalid)}: `));
        assert.match(error.cause.message, failure);
        return true;
      },
      invalid,
    );
    assert.equal(existsSync(join(root, "extracted/candidate/package")), false);
  }
  assert.throws(() => diff(valid, misplaced), {
    message: `${relative(process.cwd(), misplaced)}: Invalid tar entry path: outside`,
  });
});

await test("packageDifference uses fresh extraction directories and preserves regular filenames", (t) => {
  const { root, pack, diff } = archiveFixture(t);
  const archive = pack((pkg) => {
    writeFileSync(join(pkg, " spaced 窓.txt "), "data");
    writeJson(join(pkg, "package.json"), { name: "fixture" });
  });
  const old = join(root, "extracted/candidate/package");
  const unrelated = join(root, "unrelated");
  mkdirSync(old, { recursive: true });
  mkdirSync(unrelated);
  writeFileSync(join(old, "stale"), "removed");
  writeFileSync(join(unrelated, "untouched"), "still here");
  mkdirSync(join(root, "extracted/published"), { recursive: true });
  symlinkSync(unrelated, join(root, "extracted/published/package"));
  assert.equal(diff(archive, archive), null);
  assert.equal(existsSync(join(old, "stale")), false);
  assert.equal(readFileSync(join(old, " spaced 窓.txt "), "utf8"), "data");
  assert.equal(readFileSync(join(unrelated, "untouched"), "utf8"), "still here");
});

await test("packageDifference canonicalizes manifest keys without reordering exports, imports, or arrays", (t) => {
  const { pack, diff } = archiveFixture(t);
  const exports = { ".": { node: "./node.js", default: "./main.js" } };
  const imports = { "#entry": [{ node: "./node.js", default: "./main.js" }, "./fallback.js"] };
  const published = {
    name: "fixture",
    version: "1.0.0",
    exports,
    imports,
    nested: { z: 2, a: [{ c: 3, b: 4 }, "keep-array-position"] },
    scripts: { lint: "old", install: "run" },
  };
  const candidate = {
    nested: { a: [{ b: 4, c: 3 }, "keep-array-position"], z: 2 },
    imports,
    exports,
    version: "2.0.0",
    name: "fixture",
    scripts: { install: "run", lint: "new" },
  };
  const wrap = (/** @type {unknown} */ manifest) =>
    pack((pkg) => writeJson(join(pkg, "package.json"), manifest));
  const base = wrap(published);
  assert.equal(diff(wrap(candidate), base), null);
  for (const change of [
    { exports: { ".": { default: "./main.js", node: "./node.js" } } },
    { imports: { "#entry": [{ default: "./main.js", node: "./node.js" }, "./fallback.js"] } },
    { nested: { a: ["keep-array-position", { b: 4, c: 3 }], z: 2 } },
    { scripts: { install: "different" } },
  ]) {
    assert.equal(diff(wrap({ ...candidate, ...change }), base), "package.json differs");
  }
  assert.equal(
    diff(wrap({ ...candidate, scripts: [] }), wrap({ ...candidate, scripts: undefined })),
    "package.json differs",
  );
});

await test("packageDifference observes manifest kind and execute bits and excludes only top-level changelog Markdown", (t) => {
  const { pack, diff } = archiveFixture(t);
  const base = pack((pkg) => writeJson(join(pkg, "package.json"), { name: "fixture" }));
  const execPkg = pack((pkg) => {
    writeJson(join(pkg, "package.json"), { name: "fixture" });
    chmodSync(join(pkg, "package.json"), 0o755);
  });
  const dir = pack((pkg) => mkdirSync(join(pkg, "package.json")));
  const missing = pack(() => undefined);
  assert.equal(diff(execPkg, base), "package.json differs");
  assert.equal(diff(dir, base), "package.json differs");
  assert.equal(diff(base, dir), "package.json differs");
  assert.equal(diff(missing, base), "package.json is no longer packed");
  assert.equal(diff(base, missing), "package.json is new");
  const withChangelog = (/** @type {string} */ entry) =>
    pack((pkg) => {
      writeJson(join(pkg, "package.json"), { name: "fixture" });
      mkdirSync(join(pkg, "changelog.d/subdir"), { recursive: true });
      writeFileSync(join(pkg, entry), "changed");
    });
  assert.equal(diff(withChangelog("CHANGELOG.md"), base), null);
  assert.equal(diff(withChangelog("changelog.d/123.MD"), base), null);
  for (const name of ["changelog.d/data.txt", "changelog.d/subdir/123.md"]) {
    assert.equal(diff(withChangelog(name), base), `${name} is new`);
  }
});

await test("packageDifference compares execute bits under restrictive umask without restoring unsafe permissions", (t) => {
  const { root, pack, diff } = archiveFixture(t);
  const scriptName = " script 窓 ";
  const archiveWithMode = (/** @type {number} */ mode) =>
    pack((pkg) => {
      writeJson(join(pkg, "package.json"), { name: "fixture" });
      const script = join(pkg, scriptName);
      writeFileSync(script, "same bytes");
      chmodSync(script, mode);
    });
  const modes = /** @type {const} */ ([
    ["setuid", 0o4755, 0o755],
    ["setuid-no-exec", 0o4644, 0o644],
    ["setgid", 0o2755, 0o755],
    ["setgid-no-exec", 0o2644, 0o644],
    ["sticky", 0o1755, 0o755],
    ["sticky-no-exec", 0o1744, 0o744],
    ["world-writable", 0o777, 0o755],
  ]);
  const packModes = (/** @type {1 | 2} */ column) =>
    pack((pkg) => {
      for (const entry of modes) {
        const file = join(pkg, entry[0]);
        writeFileSync(file, "same bytes");
        chmodSync(file, entry[column]);
      }
    });
  const execCandidate = archiveWithMode(0o755);
  const execPublished = archiveWithMode(0o744);
  const unsafeCandidate = packModes(1);
  const safePublished = packModes(2);
  const previous = process.umask(0o077);
  try {
    assert.equal(diff(execCandidate, execPublished), `${scriptName} differs`);
    for (const side of ["candidate", "published"]) {
      assert.equal(
        lstatSync(join(root, "extracted", side, "package", scriptName)).mode & 0o7777,
        0o700,
      );
    }
    assert.equal(diff(unsafeCandidate, safePublished), null);
    for (const [name, , mode] of modes) {
      assert.equal(
        lstatSync(join(root, "extracted/candidate/package", name)).mode & 0o7777,
        mode & 0o700,
        name,
      );
    }
  } finally {
    process.umask(previous);
  }
});
