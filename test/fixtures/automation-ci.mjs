import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempDisposableSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { devNull, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../../scripts/ci.mjs", import.meta.url));

/** @param {import("node:test").TestContext} t */
export function tempDir(t) {
  const directory = mkdtempDisposableSync(join(tmpdir(), "automation-ci-"));
  t.after(() => directory.remove());
  return directory.path;
}

/** @param {import("node:test").TestContext} t */
export function gitRepo(t) {
  const root = tempDir(t);
  const env = {
    PATH: process.env["PATH"],
    GIT_CONFIG_GLOBAL: devNull,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "CI fixture",
    GIT_AUTHOR_EMAIL: "ci@example.invalid",
    GIT_COMMITTER_NAME: "CI fixture",
    GIT_COMMITTER_EMAIL: "ci@example.invalid",
  };
  /** @param {...string} args */
  const git = (...args) => execFileSync("git", args, { cwd: root, env, encoding: "utf8" }).trim();
  /** @param {string} path @param {string} content */
  const write = (path, content) => {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  };
  const commit = () => {
    git("add", "--all");
    git("commit", "--quiet", "-m", "fixture");
    return git("rev-parse", "HEAD");
  };
  git("init", "--quiet");
  return { root, env, git, write, commit };
}

/** @param {string} root @param {NodeJS.ProcessEnv} [env] @param {string} [receipts] */
export function ciCommand(root, env = {}, receipts = root) {
  const output = join(receipts, "output");
  const summary = join(receipts, "summary");
  /** @param {string[]} args @param {NodeJS.ProcessEnv} [environment] */
  return (args, environment = {}) => {
    for (const path of [output, summary]) {
      rmSync(path, { force: true });
    }
    const { status, stdout, stderr } = spawnSync(process.execPath, [cli, ...args], {
      cwd: root,
      encoding: "utf8",
      env: {
        PATH: process.env["PATH"],
        ...env,
        ...environment,
        GITHUB_OUTPUT: output,
        GITHUB_STEP_SUMMARY: summary,
      },
    });
    const lines = existsSync(output) ? readFileSync(output, "utf8").trimEnd().split("\n") : [];
    return {
      status,
      stdout,
      stderr,
      outputs: Object.fromEntries(
        lines.map((line) => {
          const separator = line.indexOf("=");
          return /** @type {const} */ ([line.slice(0, separator), line.slice(separator + 1)]);
        }),
      ),
      summary: existsSync(summary) ? readFileSync(summary, "utf8") : "",
    };
  };
}

/** @param {ReturnType<ReturnType<typeof ciCommand>>} result */
export function noDecision(result) {
  assert.equal(result.status, 1, result.stdout === "" ? result.stderr : result.stdout);
  assert.deepEqual(result.outputs, {});
  assert.equal(result.summary, "");
}
