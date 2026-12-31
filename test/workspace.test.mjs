import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempDisposableSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import test from "node:test";
import { run } from "../scripts/process.mjs";
import { isolatedEnvironment, stageSource, worktreePaths } from "../scripts/workspace.mjs";

/** @param {string} cwd @param {readonly string[]} args @param {string} [input] */
function git(cwd, args, input) {
  return run("git", args, { cwd, quiet: true, ...(input === undefined ? {} : { input }) });
}

/** @param {string} cwd @param {string} message @param {boolean} [allowEmpty] */
function gitCommit(cwd, message, allowEmpty = false) {
  git(cwd, [
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "--quiet",
    ...(allowEmpty ? ["--allow-empty"] : []),
    "-m",
    message,
  ]);
}

await test("isolatedEnvironment canonicalizes paths, sanitizes PATH, resolves npm cache, and forwards proxies", (t) => {
  using root = mkdtempDisposableSync(join(tmpdir(), "pi-isolation-"));
  const proxyEntries = /** @type {const} */ ([
    ["HTTP_PROXY", "http://192.168.122.1:3128"],
    ["HTTPS_PROXY", "http://192.168.122.1:3128"],
    ["NO_PROXY", "localhost,127.0.0.1,::1"],
    ["http_proxy", "http://192.168.122.1:3128"],
    ["https_proxy", "http://192.168.122.1:3128"],
    ["no_proxy", "localhost,127.0.0.1,::1"],
    ["NODE_USE_ENV_PROXY", "1"],
  ]);
  t.mock.property(process, "env", {
    ...process.env,
    ...Object.fromEntries(proxyEntries),
    UNRELATED_SECRET: "must-not-leak",
    PATH: "",
    npm_config_cache: "",
  });

  const target = join(root.path, "target");
  const alias = join(root.path, "alias");
  mkdirSync(target);
  symlinkSync(target, alias, "dir");

  const env = isolatedEnvironment(join(alias, "new-root"));
  assert.ok(env["HOME"] !== undefined && env["TMPDIR"] !== undefined);
  assert.equal(env["HOME"], realpathSync.native(env["HOME"]));
  assert.equal(env["TMPDIR"], realpathSync.native(env["TMPDIR"]));
  assert.equal(env["USERPROFILE"], env["HOME"]);
  assert.equal(env["TMP"], env["TMPDIR"]);
  assert.equal(env["TEMP"], env["TMPDIR"]);
  assert.equal(env["PATH"], dirname(process.execPath));
  assert.equal(
    env["npm_config_cache"],
    join(realpathSync.native(join(alias, "new-root")), "npm-cache"),
  );
  assert.equal(env["npm_config_registry"], "https://registry.npmjs.org");
  for (const [key, value] of proxyEntries) {
    assert.equal(env[key], value);
  }
  assert.equal(env["UNRELATED_SECRET"], undefined);

  const bin = join(root.path, "bin");
  const tools = join(root.path, "tools");
  process.env["PATH"] = ["", bin, ".", "relative/bin", "", tools, ""].join(delimiter);
  process.env["https_proxy"] = "";
  const sanitized = isolatedEnvironment(join(root.path, "sanitized"));
  assert.equal(sanitized["PATH"], [dirname(process.execPath), bin, tools].join(delimiter));
  assert.equal(sanitized["https_proxy"], undefined);

  delete process.env["PATH"];
  process.env["npm_config_cache"] = "shared-cache";
  const shared = isolatedEnvironment(join(root.path, "shared"));
  assert.equal(shared["PATH"], dirname(process.execPath));
  assert.equal(shared["npm_config_cache"], resolve("shared-cache"));
});

await test("stageSource overlays modes, symlinks, kind transitions, and only Git-visible changes", (t) => {
  t.mock.method(console, "log", () => undefined);
  using directory = mkdtempDisposableSync(join(tmpdir(), "pi-stage-"));
  const source = join(directory.path, "source");
  mkdirSync(source);
  git(source, ["init", "--quiet"]);
  writeFileSync(join(source, ".gitignore"), "*.ignored\n");
  for (const name of ["flat", "mode", "deleted", "staged-deleted"]) {
    writeFileSync(join(source, name), "old");
  }
  chmodSync(join(source, "mode"), 0o755);
  mkdirSync(join(source, "nested"));
  writeFileSync(join(source, "nested/old"), "old");
  symlinkSync("missing-before", join(source, "dangling"));
  symlinkSync("nested", join(source, "ancestor-link"));
  git(source, ["add", "."]);
  gitCommit(source, "Initial");

  for (const name of ["flat", "nested", "deleted", "dangling", "ancestor-link"]) {
    rmSync(join(source, name), { recursive: true });
  }
  git(source, ["rm", "--quiet", "staged-deleted"]);
  mkdirSync(join(source, "flat/child"), { recursive: true });
  writeFileSync(join(source, "flat/child/new"), "new");
  writeFileSync(join(source, "flat/child/private.ignored"), "private");
  writeFileSync(join(source, "nested"), "directory to file");
  writeFileSync(join(source, "untracked"), "untracked");
  writeFileSync(join(source, "root.ignored"), "private");
  writeFileSync(join(source, "mode"), "updated");
  chmodSync(join(source, "mode"), 0o644);
  symlinkSync("missing-after", join(source, "dangling"));
  mkdirSync(join(source, "ancestor-link"));
  writeFileSync(join(source, "ancestor-link/entry"), "symlink to directory");

  const target = join(directory.path, "target");
  stageSource(source, target);
  assert.equal(readlinkSync(join(target, "dangling")), "missing-after");
  assert.equal(readFileSync(join(target, "flat/child/new"), "utf8"), "new");
  assert.equal(readFileSync(join(target, "nested"), "utf8"), "directory to file");
  assert.equal(readFileSync(join(target, "ancestor-link/entry"), "utf8"), "symlink to directory");
  assert.equal(readFileSync(join(target, "mode"), "utf8"), "updated");
  assert.equal(lstatSync(join(target, "mode")).mode & 0o777, 0o644);
  assert.equal(readFileSync(join(target, "untracked"), "utf8"), "untracked");
  for (const path of ["deleted", "staged-deleted", "root.ignored", "flat/child/private.ignored"]) {
    assert.equal(existsSync(join(target, path)), false, path);
  }
});

await test("stageSource rejects unsafe symlinks and preserves valid internal and dangling chains", (t) => {
  t.mock.method(console, "log", () => undefined);
  using root = mkdtempDisposableSync(join(tmpdir(), "pi-stage-links-"));
  const source = join(root.path, "source");
  const target = join(root.path, "target");
  mkdirSync(join(source, "sub"), { recursive: true });
  writeFileSync(join(source, "sub/known.txt"), "internal");
  git(source, ["init", "--quiet"]);
  git(source, ["add", "."]);
  gitCommit(source, "Base fixture");

  /** @param {readonly (readonly [string, string])[]} links @param {() => void} runCase */
  const withLinks = (links, runCase) => {
    const roots = new Set(links.map(([path]) => path.split("/")[0] ?? path));
    try {
      for (const [path, destination] of links) {
        const link = join(source, path);
        mkdirSync(dirname(link), { recursive: true });
        symlinkSync(destination, link);
      }
      runCase();
    } finally {
      for (const entry of roots) {
        rmSync(join(source, entry), { recursive: true, force: true });
      }
    }
  };

  for (const [links, error] of /** @type {const} */ ([
    [[["link", "/outside-checkout"]], /absolute target/],
    [[["link", "../target/sub/known.txt"]], /escapes the staged checkout/],
    [
      [
        ["a/alias", "../sub"],
        ["a/link", "alias/../../outside"],
      ],
      /escapes the staged checkout/,
    ],
    [
      [
        ["first", "second"],
        ["second", "first"],
      ],
      /symlink cycle/,
    ],
    [[["root", "."]], /resolves to the checkout root/],
  ])) {
    withLinks(links, () => {
      assert.throws(() => stageSource(source, target), error);
      assert.equal(lstatSync(target, { throwIfNoEntry: false }), undefined);
    });
  }

  const validLinks = /** @type {const} */ ([
    ["docs/link", "missing.md"],
    ["a/b", "../c/missing.md"],
    ["a/alias", "../sub"],
    ["a/revisited", "alias/../a/alias/known.txt"],
    ["a/non-directory", "../sub/known.txt/missing.md"],
  ]);
  withLinks(validLinks, () => {
    stageSource(source, target);
    for (const [path, destination] of validLinks) {
      assert.equal(readlinkSync(join(target, path)), destination);
    }
    assert.equal(readFileSync(join(target, "a/revisited"), "utf8"), "internal");
    for (const dangling of ["docs/link", "a/b", "a/non-directory"]) {
      assert.equal(existsSync(join(target, dangling)), false);
    }
  });
});

await test("stageSource handles nested gitfiles, .git symlinks, and nested repositories safely", (t) => {
  t.mock.method(console, "log", () => undefined);
  using root = mkdtempDisposableSync(join(tmpdir(), "pi-stage-nested-"));
  const source = join(root.path, "source");
  const sub = join(source, "sub");
  const outside = join(root.path, "outside");
  const gitfile = join(sub, ".git");
  mkdirSync(sub, { recursive: true });
  git(source, ["init", "--quiet"]);
  git(sub, ["init", "--quiet", "--separate-git-dir", outside]);
  gitCommit(sub, "Nested gitfile fixture", true);
  git(source, ["add", "sub"]);
  gitCommit(source, "Add gitlink", true);
  assert.match(git(source, ["ls-files", "--stage", "sub"]), /^160000 /);

  // Enclosing checkout still enumerates its gitlink even when nested Git would fail.
  writeFileSync(join(outside, "config"), "[broken\n");
  writeFileSync(join(sub, "sibling"), "local content");
  const copied = join(root.path, "gitfile-target");
  stageSource(source, copied);
  assert.equal(readFileSync(join(copied, "sub/.git"), "utf8"), readFileSync(gitfile, "utf8"));
  assert.equal(readFileSync(join(copied, "sub/sibling"), "utf8"), "local content");

  rmSync(gitfile);
  symlinkSync("../../outside", gitfile);
  const newTarget = join(root.path, "new-target");
  assert.throws(
    () => stageSource(source, newTarget),
    /Staged symlink sub\/\.git escapes the staged checkout/,
  );
  assert.equal(lstatSync(newTarget, { throwIfNoEntry: false }), undefined);

  // Pre-existing target directory is not deleted on failure.
  rmSync(outside, { recursive: true });
  const existingTarget = join(root.path, "existing-target");
  mkdirSync(existingTarget);
  assert.throws(
    () => stageSource(source, existingTarget),
    /Staged symlink sub\/\.git escapes the staged checkout/,
  );
  assert.equal(readlinkSync(join(existingTarget, "sub/.git")), "../../outside");
  assert.equal(readFileSync(join(existingTarget, "sub/sibling"), "utf8"), "local content");

  // Nested .git/ repository stages tracked/untracked changes, skips ignored files, and validates .git symlinks.
  rmSync(sub, { recursive: true });
  const nested = join(source, "nested");
  mkdirSync(nested);
  git(nested, ["init", "--quiet"]);
  writeFileSync(join(nested, ".gitignore"), "private\n");
  writeFileSync(join(nested, "tracked"), "tracked content");
  git(nested, ["add", "."]);
  gitCommit(nested, "Nested repo");
  git(source, ["add", "nested"]);
  writeFileSync(join(nested, "tracked"), "updated");
  writeFileSync(join(nested, "visible"), "untracked content");
  writeFileSync(join(nested, "private"), "ignored content");

  const nestedTarget = join(root.path, "nested-target");
  stageSource(source, nestedTarget);
  const staged = join(nestedTarget, "nested");
  assert.equal(git(staged, ["rev-parse", "HEAD"]), git(nested, ["rev-parse", "HEAD"]));
  assert.equal(readFileSync(join(staged, "tracked"), "utf8"), "updated");
  assert.equal(readFileSync(join(staged, "visible"), "utf8"), "untracked content");
  assert.equal(existsSync(join(staged, "private")), false);

  const externalConfig = join(root.path, "external-config");
  writeFileSync(externalConfig, "[broken\n");
  rmSync(join(nested, ".git/config"));
  symlinkSync("../../../external-config", join(nested, ".git/config"));
  const rejectedTarget = join(root.path, "rejected-nested");
  assert.throws(
    () => stageSource(source, rejectedTarget),
    /Staged symlink \.git\/config escapes the staged checkout/,
  );
  assert.equal(existsSync(rejectedTarget), false);
});

await test("worktreePaths deduplicates unmerged entries and stageSource refuses to clone them", (t) => {
  t.mock.method(console, "log", () => undefined);
  using root = mkdtempDisposableSync(join(tmpdir(), "pi-stage-conflict-"));
  const source = join(root.path, "source");
  const target = join(root.path, "target");
  mkdirSync(source);
  git(source, ["init", "--quiet"]);
  gitCommit(source, "Initial", true);
  const blob = git(source, ["hash-object", "-w", "--stdin"], "conflict\n").trim();
  git(
    source,
    ["update-index", "--index-info"],
    [1, 2, 3].map((stage) => `100644 ${blob} ${String(stage)}\tconflict\n`).join(""),
  );
  writeFileSync(join(source, "untracked"), "");
  assert.deepEqual(worktreePaths(source, true), ["conflict"]);
  assert.deepEqual(worktreePaths(source).sort(), ["conflict", "untracked"]);
  assert.throws(() => stageSource(source, target), /Git index has unmerged entries/);
  assert.equal(existsSync(target), false);
});
