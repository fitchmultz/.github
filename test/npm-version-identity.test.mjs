import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { sourceMarker } from "../scripts/npm-release-core.mjs";
import {
  isAncestor,
  manifestAt,
  treeFragments,
  versionOnly,
} from "../scripts/npm-version-files.mjs";
import { isVersionCommit } from "../scripts/npm-version.mjs";
import { fixture, git, read, success, write } from "./fixtures/npm-version-harness.mjs";

await test("only a verified expected Bot with a trusted committer and one Git parent can issue a bump", async (t) => {
  const f = fixture(t);
  const remote = f.writer;
  const message = `chore(release): 4.0.1\n\n${sourceMarker(f.first)}`;
  writeFileSync(join(remote, "CHANGELOG.md"), "only a changelog change\n");
  git(remote, "add", "CHANGELOG.md");
  git(remote, "commit", "-m", message);
  const sha = git(remote, "rev-parse", "HEAD");
  const tree = git(remote, "rev-parse", "HEAD^{tree}");
  const initial = git(remote, "rev-parse", "v4.0.0");
  const root = git(remote, "commit-tree", tree, "-m", message);
  const merge = git(remote, "commit-tree", tree, "-p", f.first, "-p", initial, "-m", message);
  const details = {
    sha,
    author: { login: "release-app[bot]", type: "Bot" },
    commit: { verification: { verified: true } },
    committer: { login: "web-flow", type: "User" },
  };
  const commit = { sha, message };
  assert.ok(await isVersionCommit(commit, f.first, () => details, remote, "release-app[bot]"));

  for (const [candidate, override] of /** @type {const} */ ([
    [{ sha, message: `feat: not a release\n\n${sourceMarker(f.first)}` }, details],
    [{ sha, message: "chore(release): 4.0.1\n\nNo source marker" }, details],
    [commit, { ...details, commit: { verification: { verified: false } } }],
    [commit, { ...details, author: { login: "other[bot]", type: "Bot" } }],
    [commit, { ...details, committer: { login: "human", type: "User" } }],
    [commit, { ...details, author: { login: "release-app[bot]", type: "User" } }],
  ])) {
    assert.equal(
      await isVersionCommit(candidate, f.first, () => override, remote, "release-app[bot]"),
      null,
    );
  }

  writeFileSync(join(remote, "unrelated.txt"), "not a version file\n");
  git(remote, "add", "unrelated.txt");
  git(remote, "commit", "-m", message);
  const unrelatedSha = git(remote, "rev-parse", "HEAD");
  assert.equal(
    await isVersionCommit(
      { sha: unrelatedSha, message },
      sha,
      () => ({ ...details, sha: unrelatedSha }),
      remote,
      "release-app[bot]",
    ),
    null,
  );
  git(remote, "reset", "--hard", sha);

  for (const [head, parent] of /** @type {const} */ ([
    [root, undefined],
    [merge, f.first],
  ])) {
    assert.equal(
      await isVersionCommit(
        { sha: head, message },
        parent,
        () => ({ ...details, sha: head, parents: [{ sha: f.first }] }),
        remote,
        "release-app[bot]",
      ),
      null,
    );
  }

  const manifestPath = join(remote, "package.json");
  write(manifestPath, { ...read(manifestPath), chord: { plugins: ["./roam"] } });
  mkdirSync(join(remote, "roam"));
  writeFileSync(join(remote, "roam/plugin.json"), "{");
  git(remote, "add", ".");
  git(remote, "commit", "-m", message);
  const broken = git(remote, "rev-parse", "HEAD");
  assert.equal(
    await isVersionCommit(
      { sha: broken, message },
      sha,
      () => ({ ...details, sha: broken, commit: { verification: { verified: false } } }),
      remote,
      "release-app[bot]",
    ),
    null,
  );
  assert.throws(() => versionOnly(remote, sha, broken), SyntaxError);
});

await test("version-only changes cannot disguise type or mode changes or unrelated manifest fields", (t) => {
  const f = fixture(t);
  const { writer } = f;
  const project = join(writer, "package.json");
  const lock = join(writer, "package-lock.json");
  write(project, {
    ...read(project),
    chord: { plugins: ["roam"] },
    packages: { "": { version: "nested" } },
  });
  mkdirSync(join(writer, "changelog.d"));
  writeFileSync(join(writer, "changelog.d", "note.md"), "pending\n");
  mkdirSync(join(writer, "roam"));
  write(join(writer, "roam/plugin.json"), { version: "4.0.0" });
  const base = f.advance("Add regular version-managed files");
  const baseLock = read(lock);

  /** @param {string} label @param {() => void} mutate @param {boolean} [expected] */
  const check = (label, mutate, expected = false) => {
    mutate();
    git(writer, "commit", "-m", label);
    assert.equal(versionOnly(writer, base, "HEAD"), expected, label);
    git(writer, "reset", "--hard", base);
  };

  for (const file of ["package.json", "changelog.d/note.md", "roam/plugin.json"]) {
    check(`chmod ${file}`, () => {
      chmodSync(join(writer, file), 0o755);
      git(writer, "update-index", "--chmod=+x", file);
    });
  }

  const link = join(writer, "changelog.d", "note.md");
  rmSync(link);
  symlinkSync("../CHANGELOG.md", link);
  git(writer, "add", ".");
  git(writer, "commit", "-m", "Replace fragment with symlink");
  assert.equal(versionOnly(writer, base, "HEAD"), false);
  const symlink = git(writer, "rev-parse", "HEAD");
  rmSync(link);
  symlinkSync("../package.json", link);
  git(writer, "add", ".");
  git(writer, "commit", "-m", "Retarget fragment symlink");
  assert.equal(versionOnly(writer, symlink, "HEAD"), false);
  git(writer, "reset", "--hard", base);

  git(writer, "update-index", "--add", "--cacheinfo", `160000,${base},changelog.d/link.md`);
  git(writer, "commit", "-m", "Add submodule with fragment name");
  assert.equal(versionOnly(writer, base, "HEAD"), false);
  assert.equal(versionOnly(writer, "HEAD", base), false);
  git(writer, "reset", "--hard", base);

  write(join(writer, "roam/package.json"), { version: "4.0.0" });
  git(writer, "add", "roam/package.json");
  git(writer, "commit", "-m", "Add declared plugin package manifest");
  assert.equal(versionOnly(writer, base, "HEAD"), false);
  assert.equal(versionOnly(writer, "HEAD", base), false);
  git(writer, "reset", "--hard", base);

  check("nested manifest field", () => {
    write(project, { ...read(project), packages: { "": { version: "changed" } } });
    git(writer, "add", "package.json");
  });

  const bumpManifestAndPlugin = () => {
    write(project, { ...read(project), version: "4.0.1" });
    write(join(writer, "roam/plugin.json"), { version: "4.0.1" });
  };
  for (const [label, mutatedLock] of /** @type {const} */ ([
    [
      "non-version lockfile diff",
      {
        ...baseLock,
        version: "4.0.1",
        requires: false,
        packages: { "": { name: "pi-oracle", version: "4.0.1" } },
      },
    ],
    [
      "mismatched lockfile top-level version",
      {
        ...baseLock,
        version: "4.0.0",
        packages: { "": { name: "pi-oracle", version: "4.0.1" } },
      },
    ],
    [
      "mismatched lockfile root package version",
      {
        ...baseLock,
        version: "4.0.1",
        packages: { "": { name: "pi-oracle", version: "4.0.0" } },
      },
    ],
    ["missing lockfile root package entry", { ...baseLock, version: "4.0.1", packages: {} }],
  ])) {
    check(label, () => {
      bumpManifestAndPlugin();
      write(lock, mutatedLock);
      git(writer, "add", "package.json", "package-lock.json", "roam/plugin.json");
    });
  }

  check("unchanged stale lockfile", () => {
    bumpManifestAndPlugin();
    git(writer, "add", "package.json", "roam/plugin.json");
  });

  check(
    "matching version bump",
    () => {
      bumpManifestAndPlugin();
      write(lock, {
        ...baseLock,
        version: "4.0.1",
        packages: { "": { name: "pi-oracle", version: "4.0.1" } },
      });
      git(writer, "add", "package.json", "package-lock.json", "roam/plugin.json");
    },
    true,
  );

  check("remove package.json", () => {
    rmSync(project);
    git(writer, "add", "package.json");
  });
});

await test("version-only checks accept large note-only ranges with literal Git paths", (t) => {
  const { writer, first } = fixture(t);
  const blob = git(writer, "rev-parse", `${first}:CHANGELOG.md`);
  const name = `${"note".repeat(34)}-[1]\t\n.md`;
  const entries = Array.from(
    { length: 16_384 },
    (_, index) => `100644 blob ${blob}\t${index}-${name}\0`,
  ).join("");
  /** @param {string} input */
  const tree = (input) => {
    const result = spawnSync("git", ["mktree", "-z"], { cwd: writer, input, encoding: "utf8" });
    success(result);
    return result.stdout.trim();
  };
  const fragments = tree(entries);
  const root = tree(
    `${git(writer, "ls-tree", "-z", first)}040000 tree ${fragments}\tchangelog.d\0`,
  );
  const next = git(writer, "commit-tree", root, "-p", first, "-m", "Add release-note fragments");
  t.mock.method(console, "log", () => {});
  assert.equal(versionOnly(writer, first, next), true);
  assert.equal(versionOnly(writer, next, first), true);
});

await test("nothing is released when main matches the published release apart from version metadata", (t) => {
  const f = fixture(t, {
    exports: { ".": { types: "./index.d.ts", import: "./index.js", default: "./index.cjs" } },
  });
  git(f.writer, "pull", "--quiet", "--ff-only", "origin", "main");
  git(f.writer, "revert", "--no-edit", f.first);
  git(f.writer, "push", "--quiet", "origin", "main");
  const reverted = f.ref("main");
  const idle = f.reconcile();
  success(idle);
  assert.match(idle.stdout, /Main has nothing to release since v4\.0\.0/);
  assert.doesNotMatch(idle.stdout, /published package/);
  assert.equal(f.ref("main"), reverted);

  const manifest = read(join(f.writer, "package.json"));
  manifest["exports"] = {
    ".": { default: "./index.cjs", import: "./index.js", types: "./index.d.ts" },
  };
  write(join(f.writer, "package.json"), manifest);
  git(f.writer, "add", "package.json");
  git(f.writer, "commit", "--quiet", "-m", "Reorder export conditions");
  git(f.writer, "push", "--quiet", "origin", "main");
  success(f.reconcile());
  assert.notEqual(f.ref("main"), reverted);
  assert.equal(f.version(), "4.0.1");
});

await test("Git inspection preserves stderr and signals rather than classifying failures as absent", (t) => {
  const f = fixture(t);
  assert.throws(() => treeFragments(f.writer, "missing-ref"), /ls-tree.*missing-ref.*fatal/);
  assert.throws(
    () => isAncestor(f.writer, f.first, "missing-ref"),
    /merge-base.*missing-ref.*fatal/,
  );
  const path = process.env["PATH"] ?? "";
  const bin = join(f.root, "bin");
  mkdirSync(bin);
  writeFileSync(
    join(bin, "git"),
    `#!/bin/sh
if [ "$1" = show ]; then
  case "$2" in
    *:package.json) echo "could not read object" >&2; kill -TERM $$ ;;
  esac
fi
PATH="$ORIGINAL_PATH" exec git "$@"
`,
    { mode: 0o755 },
  );
  process.env["ORIGINAL_PATH"] = path;
  process.env["PATH"] = `${bin}:${path}`;
  try {
    assert.throws(
      () => versionOnly(f.writer, f.first, f.first),
      /git show .*: SIGTERM: could not read object/,
    );
  } finally {
    process.env["PATH"] = path;
    delete process.env["ORIGINAL_PATH"];
  }
});

await test("manifestAt strips a leading UTF-8 BOM on historical published tags and wraps syntax errors", (t) => {
  const f = fixture(t);
  const manifestPath = join(f.writer, "package.json");
  const original = readFileSync(manifestPath, "utf8");
  writeFileSync(manifestPath, `\uFEFF${original}`);
  git(f.writer, "add", "package.json");
  git(f.writer, "commit", "--quiet", "-m", "Historical tag with UTF-8 BOM");
  const bomTagCommit = git(f.writer, "rev-parse", "HEAD");
  git(f.source, "tag", "-d", "v4.0.0");
  git(f.writer, "tag", "-f", "v4.0.0", bomTagCommit);
  git(f.writer, "push", "--quiet", "origin", "main");
  git(f.writer, "push", "--quiet", "-f", "origin", "v4.0.0");
  writeFileSync(manifestPath, original);
  f.advance("Post-BOM change");

  assert.equal(manifestAt(f.writer, "v4.0.0", "package.json")?.["version"], "4.0.0");
  success(f.reconcile());
  assert.equal(f.version(), "4.0.1");

  writeFileSync(manifestPath, "{");
  git(f.writer, "add", "package.json");
  git(f.writer, "commit", "--quiet", "-m", "Broken manifest JSON");
  const broken = git(f.writer, "rev-parse", "HEAD");
  assert.throws(
    () => manifestAt(f.writer, broken, "package.json"),
    (error) => {
      assert.ok(error instanceof SyntaxError && error.cause instanceof SyntaxError);
      assert.match(error.message, new RegExp(`^${broken}:package\\.json: `));
      return true;
    },
  );
});
