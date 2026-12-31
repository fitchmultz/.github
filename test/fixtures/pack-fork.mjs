import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { writeJson } from "../../scripts/json-io.mjs";
import { codingAgent } from "../../scripts/npm-registry.mjs";
import { isolatedEnvironment } from "../../scripts/workspace.mjs";

/** @import { SpawnSyncReturns } from "node:child_process" */
/** @import { TestContext } from "node:test" */

export const repoRoot = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
export const packForkCli = fileURLToPath(new URL("../../scripts/pack-fork.mjs", import.meta.url));
export const cleanDeclaration =
  'export type Telemetry = import("@earendil-works/pi-telemetry").Telemetry;';
export const optionalDependency = Object.freeze({
  version: "1.0.0",
  resolved: "https://registry.npmjs.org/fixture-optional/-/fixture-optional-1.0.0.tgz",
  integrity: "sha512-optional-fixture",
  optional: true,
  os: ["darwin"],
  cpu: ["arm64"],
});

/** @param {string} command @param {readonly string[]} args @param {{ cwd: string, env: NodeJS.ProcessEnv }} options @returns {string} */
export function execFixture(command, args, options) {
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    env: options.env,
    encoding: "utf8",
    timeout: 60_000,
  });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  return result.stdout.trim();
}

/** @param {readonly string[]} args @param {{ cwd: string, env: NodeJS.ProcessEnv, cli?: string | undefined, nodeArgs?: readonly string[] | undefined }} options @returns {SpawnSyncReturns<string>} */
export function runPackFork(args, options) {
  return spawnSync(
    process.execPath,
    [...(options.nodeArgs ?? []), options.cli ?? packForkCli, ...args],
    { cwd: options.cwd, env: options.env, encoding: "utf8", timeout: 60_000 },
  );
}

/** @param {string} source @param {NodeJS.ProcessEnv} env @param {string} message @param {readonly string[]} [paths] @returns {string} */
export function commitForkSource(source, env, message, paths = ["."]) {
  const identity = [
    "-c",
    "user.name=Pack test",
    "-c",
    "user.email=pack@example.invalid",
    "-c",
    "core.hooksPath=/dev/null",
  ];
  execFixture("git", [...identity, "add", ...paths], { cwd: source, env });
  execFixture("git", [...identity, "commit", "--quiet", "-m", message], { cwd: source, env });
  return execFixture("git", ["rev-parse", "HEAD"], { cwd: source, env });
}

/** @param {string} publicDir @param {string} file @param {string} text @param {() => void} check @returns {void} */
export function withDeclaration(publicDir, file, text, check) {
  const target = join(publicDir, file);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, `${text}\n`);
  try {
    check();
  } finally {
    rmSync(target, { force: true });
  }
}

/**
 * @param {TestContext} t
 * @param {{ linkYaml?: boolean | undefined, linkTypeScript?: boolean | undefined, extraDeclarations?: Readonly<Record<string, string>> | undefined }} [options]
 */
export function createForkFixture(t, options = {}) {
  const { linkYaml = true, linkTypeScript = true, extraDeclarations = {} } = options;
  const root = mkdtempSync(join(tmpdir(), "pack-fork-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, "fork");
  const output = join(root, "artifacts");
  /** @type {NodeJS.ProcessEnv} */
  const env = {
    ...isolatedEnvironment(root),
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_NO_LAZY_FETCH: "1",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "core.fsmonitor",
    GIT_CONFIG_VALUE_0: "false",
    npm_config_offline: "true",
    ...(process.env["npm_execpath"] !== undefined
      ? { npm_execpath: process.env["npm_execpath"] }
      : {}),
  };

  cpSync(new URL("./fork-pack", import.meta.url), source, { recursive: true });
  writeJson(join(source, "package.json"), {
    private: true,
    type: "module",
    devDependencies: { yaml: "2.9.1" },
  });
  writeFileSync(join(source, ".gitignore"), "node_modules/\ndist/\ntypes.d.ts\n");
  writeJson(join(source, "package-lock.json"), { lockfileVersion: 3, packages: {} });

  const dataDir = join(source, "packages/ai/src/providers/data");
  mkdirSync(dataDir, { recursive: true });
  writeJson(join(dataDir, ".manifest.json"), { source: "packing contract" });
  writeJson(join(source, "packages/ai/package.json"), {
    name: "@pack-fork-test/private",
    version: "1.2.3",
    private: true,
  });

  const publicDir = join(source, "packages/nested/public");
  const dist = join(publicDir, "dist");
  mkdirSync(join(dist, "nested"), { recursive: true });
  writeJson(join(publicDir, "package.json"), {
    name: codingAgent,
    version: "1.2.3",
    files: ["payload.txt", "dist", "types.d.ts"],
    scripts: { prepack: 'node -e "process.exit(1)"' },
  });
  writeFileSync(join(publicDir, "payload.txt"), "built bytes from the pinned source\n");
  writeFileSync(join(dist, "index.d.ts"), `${cleanDeclaration}\n`);
  writeFileSync(join(dist, "internal.d.ts"), "export type Internal = string;\n");
  writeFileSync(
    join(dist, "nested/index.d.ts"),
    'export type { Internal } from "../../dist/internal.js";\n',
  );
  for (const [file, content] of Object.entries(extraDeclarations)) {
    const target = join(publicDir, file);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, `${content}\n`);
  }

  const installSource = join(source, "packages/coding-agent/install-lock");
  mkdirSync(installSource, { recursive: true });
  const installManifest = { private: true, dependencies: { [codingAgent]: "1.2.3" } };
  writeJson(join(installSource, "package.json"), installManifest);
  const sourceLock = join(installSource, "package-lock.json");
  writeJson(sourceLock, {
    lockfileVersion: 3,
    packages: {
      "": installManifest,
      [`node_modules/${codingAgent}`]: { version: "1.2.3" },
      "node_modules/fixture-optional": optionalDependency,
    },
  });
  const sourceLockBytes = readFileSync(sourceLock);

  const callerDir = join(root, "packages/unrelated");
  mkdirSync(callerDir, { recursive: true });
  writeJson(join(callerDir, "package.json"), {
    name: "@pack-fork-test/unrelated",
    version: "9.9.9",
  });
  writeFileSync(join(callerDir, "payload.txt"), "must not be packed\n");

  if (linkYaml || linkTypeScript) {
    mkdirSync(join(source, "node_modules"), { recursive: true });
    if (linkYaml) {
      symlinkSync(join(repoRoot, "node_modules/yaml"), join(source, "node_modules/yaml"), "dir");
    }
    if (linkTypeScript) {
      symlinkSync(
        join(repoRoot, "node_modules/typescript"),
        join(source, "node_modules/typescript"),
        "dir",
      );
    }
  }

  execFixture("git", ["init", "--quiet", "--initial-branch=main"], { cwd: source, env });
  const ref = commitForkSource(source, env, "Packing contract");
  return {
    root,
    source,
    output,
    env,
    ref,
    dataDir,
    publicDir,
    callerDir,
    installManifest,
    sourceLock,
    sourceLockBytes,
  };
}
