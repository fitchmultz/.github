import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempDisposableSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { hermeticEnv, strictCompilerOptions } from "./baseline-fixture.mjs";

/** @import { TestContext } from "node:test" */

const automation = fileURLToPath(new URL("../../", import.meta.url));
const quality = "scripts/check-quality.mjs";

/**
 * @param {TestContext} t
 * @param {"caller" | "automation"} [kind]
 */
export function qualityCheckout(t, kind = "caller") {
  const temp = mkdtempDisposableSync(join(tmpdir(), "check-quality-"));
  t.after(() => temp.remove());
  const scratch = realpathSync.native(temp.path);
  const cwd = join(scratch, "checkout");
  mkdirSync(cwd);
  const env = hermeticEnv({
    GITHUB_ACTIONS: undefined,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    TMPDIR: scratch,
  });
  /** @param {...string} args */
  const git = (...args) => execFileSync("git", args, { cwd, env });
  git("init", "--quiet");

  /** @param {string} path @param {string} content */
  function write(path, content) {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), content);
  }

  /** @param {string} path @param {string} target @param {"dir" | "file"} [type] */
  function link(path, target, type) {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    if (type === undefined) {
      symlinkSync(target, join(cwd, path));
    } else {
      symlinkSync(target, join(cwd, path), type);
    }
  }

  /** @param {string} path @param {object} data */
  function json(path, data) {
    write(path, `${JSON.stringify(data, null, 2)}\n`);
  }

  /**
   * @param {string} path
   * @param {readonly string[]} files
   * @param {Record<string, unknown>} [options]
   */
  function project(path, files, options = {}) {
    json(path, { compilerOptions: { ...strictCompilerOptions, ...options }, files });
  }

  /** @param {...string} paths */
  function solution(...paths) {
    json("tsconfig.json", { files: [], references: paths.map((path) => ({ path })) });
  }

  if (kind === "automation") {
    const modules = [
      quality,
      "scripts/npm-registry.mjs",
      "scripts/oxlint-ts-comments.mjs",
      "scripts/process.mjs",
      "scripts/quality-compiler-sandbox.mjs",
      "scripts/validation.mjs",
      "scripts/workspace.mjs",
    ];
    for (const file of [
      ".oxlintrc.json",
      ".oxfmtrc.json",
      "package.json",
      "tsconfig.json",
      "scripts/observer/tsconfig.json",
      ...modules,
    ]) {
      mkdirSync(dirname(join(cwd, file)), { recursive: true });
      cpSync(join(automation, file), join(cwd, file));
    }
    write(".gitignore", ["node_modules/", ...modules.map((file) => `/${file}`), ""].join("\n"));
    link("node_modules", join(automation, "node_modules"), "dir");
  }

  /** @param {number} expected @param {...string} args */
  function run(expected, ...args) {
    const result = spawnSync(
      process.execPath,
      [join(kind === "automation" ? cwd : automation, quality), ...args],
      { cwd, env, encoding: "utf8", timeout: 60_000 },
    );
    assert.ifError(result.error);
    const log = result.stdout + result.stderr;
    assert.equal(result.status, expected, log);
    return { stdout: result.stdout, stderr: result.stderr, log };
  }

  return { cwd, scratch, git, write, link, json, project, solution, run };
}
