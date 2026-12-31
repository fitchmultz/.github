import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { readObject, writeJson } from "../scripts/json-io.mjs";
import { codingAgent } from "../scripts/npm-registry.mjs";
import { readRecord, records } from "../scripts/validation.mjs";
import { FORK_INSTALL_FILES, isolatedEnvironment } from "../scripts/workspace.mjs";
import { prepareHost, verifyForkArtifact } from "../scripts/hosts.mjs";

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const hasDevDependencies =
  existsSync(join(repoRoot, "node_modules/typescript/package.json")) &&
  existsSync(join(repoRoot, "node_modules/yaml/package.json"));
const testOptions = { skip: !hasDevDependencies && "Requires npm ci devDependencies" };

await test("pack-fork help prints usage without requiring arguments", () => {
  const cli = fileURLToPath(new URL("../scripts/pack-fork.mjs", import.meta.url));
  for (const flag of ["-h", "--help"]) {
    const result = spawnSync(process.execPath, [cli, flag], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Usage: node scripts\/pack-fork\.mjs SOURCE OUTPUT EXPECTED_SHA/);
    assert.match(result.stdout, /Exit codes:/);
  }
});

await test("fork packing fixtures match the upstream Git blobs in their documented revisions", () => {
  const blobs = {
    "local-package-install.mjs": "f1dc3b8726de58c23193b51f249248737b16fd71",
    "npm-command.mjs": "df06d52749b305971707cb65ecc8e003d06b7625",
    "package-artifacts.mjs": "879a2a6ad3a91259ef9bc25b5c2fe7af24b14214",
    "package-workspaces.mjs": "745ce818448e18974cfe5d98c3ae3846bbb4f094",
    "release-packages.mjs": "cc1c77dfe7290e48b58c6fc6dbdbf06beedc1592",
  };
  for (const [name, blob] of Object.entries(blobs)) {
    const file = join(repoRoot, "test/fixtures/fork-pack/scripts", name);
    const result = spawnSync("git", ["hash-object", "--no-filters", file], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), blob, name);
  }
});

await test("packs the pinned fork and install lock from a parent cwd", testOptions, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pack-fork-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, "fork");
  const output = join(root, "artifacts");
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
  /** @param {string} command @param {string[]} args */
  const exec = (command, args, cwd = root) => {
    const result = spawnSync(command, args, { cwd, env, encoding: "utf8", timeout: 60_000 });
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    return result.stdout.trim();
  };
  /** @param {string} file */
  const hash = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");
  cpSync(new URL("./fixtures/fork-pack", import.meta.url), source, { recursive: true });
  writeJson(join(source, "package.json"), {
    private: true,
    type: "module",
    devDependencies: { yaml: "2.9.1" },
  });
  writeFileSync(join(source, ".gitignore"), "node_modules/\ndist/\ntypes.d.ts\n");
  writeJson(join(source, "package-lock.json"), { lockfileVersion: 3, packages: {} });
  const data = join(source, "packages/ai/src/providers/data");
  mkdirSync(data, { recursive: true });
  writeJson(join(data, ".manifest.json"), { source: "packing contract" });
  writeJson(join(source, "packages/ai/package.json"), {
    name: "@pack-fork-test/private",
    version: "1.2.3",
    private: true,
  });
  const publicDirectory = join(source, "packages/nested/public");
  mkdirSync(publicDirectory, { recursive: true });
  writeJson(join(publicDirectory, "package.json"), {
    name: codingAgent,
    version: "1.2.3",
    files: ["payload.txt", "dist", "types.d.ts"],
    scripts: { prepack: 'node -e "process.exit(1)"' },
  });
  writeFileSync(join(publicDirectory, "payload.txt"), "built bytes from the pinned source\n");
  const dist = join(publicDirectory, "dist");
  mkdirSync(join(dist, "nested"), { recursive: true });
  const cleanDeclaration =
    'export type Telemetry = import("@earendil-works/pi-telemetry").Telemetry;';
  writeFileSync(join(dist, "index.d.ts"), `${cleanDeclaration}\n`);
  writeFileSync(join(dist, "internal.d.ts"), "export type Internal = string;\n");
  writeFileSync(
    join(dist, "nested/index.d.ts"),
    'export type { Internal } from "../../dist/internal.js";\n',
  );
  const installSource = join(source, "packages/coding-agent/install-lock");
  mkdirSync(installSource, { recursive: true });
  const installManifest = { private: true, dependencies: { [codingAgent]: "1.2.3" } };
  const optional = {
    version: "1.0.0",
    resolved: "https://registry.npmjs.org/fixture-optional/-/fixture-optional-1.0.0.tgz",
    integrity: "sha512-optional-fixture",
    optional: true,
    os: ["darwin"],
    cpu: ["arm64"],
  };
  writeJson(join(installSource, "package.json"), installManifest);
  writeJson(join(installSource, "package-lock.json"), {
    lockfileVersion: 3,
    packages: {
      "": installManifest,
      [`node_modules/${codingAgent}`]: { version: "1.2.3" },
      "node_modules/fixture-optional": optional,
    },
  });
  const callerDirectory = join(root, "packages/unrelated");
  mkdirSync(callerDirectory, { recursive: true });
  writeJson(join(callerDirectory, "package.json"), {
    name: "@pack-fork-test/unrelated",
    version: "9.9.9",
  });
  writeFileSync(join(callerDirectory, "payload.txt"), "must not be packed\n");
  mkdirSync(join(source, "node_modules"), { recursive: true });
  symlinkSync(join(repoRoot, "node_modules/yaml"), join(source, "node_modules/yaml"), "dir");

  exec("git", ["init", "--quiet", "--initial-branch=main"], source);
  exec(
    "git",
    [
      "-c",
      "user.name=Pack test",
      "-c",
      "user.email=pack@example.invalid",
      "-c",
      "core.hooksPath=/dev/null",
      "add",
      ".",
    ],
    source,
  );
  exec(
    "git",
    [
      "-c",
      "user.name=Pack test",
      "-c",
      "user.email=pack@example.invalid",
      "-c",
      "core.hooksPath=/dev/null",
      "commit",
      "--quiet",
      "-m",
      "Packing contract",
    ],
    source,
  );
  const ref = exec("git", ["rev-parse", "HEAD"], source);
  const cli = fileURLToPath(new URL("../scripts/pack-fork.mjs", import.meta.url));
  const refused = spawnSync(process.execPath, [cli, "fork", "refused", "0".repeat(40)], {
    cwd: root,
    env,
    encoding: "utf8",
  });
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /AssertionError/);
  assert.equal(existsSync(join(root, "refused")), false);
  const sourceLock = join(installSource, "package-lock.json");
  const sourceLockBytes = readFileSync(sourceLock);
  writeFileSync(sourceLock, "{}\n");
  const changedLock = spawnSync(process.execPath, [cli, "fork", "refused", ref], {
    cwd: root,
    env,
    encoding: "utf8",
  });
  assert.notEqual(changedLock.status, 0);
  assert.match(changedLock.stderr, /Installer input differs from exact source/);
  assert.equal(existsSync(join(root, "refused")), false);
  writeFileSync(sourceLock, sourceLockBytes);

  await t.test("requires TypeScript to be installed in the fork itself", () => {
    const missingCompiler = spawnSync(process.execPath, [cli, "fork", "no-compiler", ref], {
      cwd: root,
      env,
      encoding: "utf8",
    });
    assert.equal(missingCompiler.status, 1);
    assert.match(missingCompiler.stderr, /node_modules\/typescript\/package\.json/);
    assert.equal(existsSync(join(root, "no-compiler")), false);
  });
  symlinkSync(
    join(repoRoot, "node_modules/typescript"),
    join(source, "node_modules/typescript"),
    "dir",
  );

  exec(process.execPath, [cli, "fork", "artifacts", ref]);
  const receipt = readObject(join(output, "receipt.json"));
  assert.deepEqual(verifyForkArtifact(output), receipt);
  assert.equal(receipt["ref"], ref);
  assert.equal(receipt["node"], process.version);
  assert.equal(receipt["npm"], exec("npm", ["--version"], source));
  assert.equal(receipt["lockSha256"], hash(join(source, "package-lock.json")));
  assert.equal(receipt["modelDataManifestSha256"], hash(join(data, ".manifest.json")));
  assert.deepEqual(
    records(receipt["packages"]).map(({ name, version }) => ({ name, version })),
    [{ name: codingAgent, version: "1.2.3" }],
  );
  const [pkg] = records(receipt["packages"]);
  assert.ok(pkg && typeof pkg["file"] === "string");
  assert.match(pkg["file"], /^tarballs\/earendil-works-pi-coding-agent-1\.2\.3-[a-f0-9]{12}\.tgz$/);
  const tarball = join(output, pkg["file"]);
  const expectedIntegrity = `sha512-${createHash("sha512").update(readFileSync(tarball)).digest("base64")}`;
  assert.equal(pkg["sha256"], hash(tarball));
  assert.equal(pkg["integrity"], expectedIntegrity);
  const manifest = readObject(join(output, "manifest.json"));
  assert.deepEqual(manifest["source"], { commit: ref, dirty: false });
  assert.deepEqual(manifest["packages"], [
    {
      name: codingAgent,
      version: "1.2.3",
      tarball: pkg["file"],
      integrity: expectedIntegrity,
    },
  ]);
  assert.deepEqual(readdirSync(output).sort(), [
    "install-lock",
    "manifest.json",
    "package-lock.json",
    "package.json",
    "receipt.json",
    "tarballs",
  ]);
  assert.deepEqual(readFileSync(join(output, "install-lock/package-lock.json")), sourceLockBytes);
  assert.equal(receipt["artifactManifestSha256"], hash(join(output, "manifest.json")));
  assert.deepEqual(
    Object.keys(readRecord(receipt["installFiles"])).sort(),
    [...FORK_INSTALL_FILES].sort(),
  );
  for (const [file, digest] of Object.entries(readRecord(receipt["installFiles"]))) {
    assert.equal(hash(join(output, file)), digest);
  }
  const consumerLock = readObject(join(output, "package-lock.json"));
  const installed = readRecord(consumerLock["packages"]);
  assert.deepEqual(installed["node_modules/fixture-optional"], optional);
  assert.equal(
    readRecord(installed[`node_modules/${codingAgent}`])["integrity"],
    readRecord(records(manifest["packages"])[0])["integrity"],
  );
  assert.equal(
    readRecord(installed[`node_modules/${codingAgent}`])["resolved"],
    `file:./${pkg["file"]}`,
  );
  assert.equal(readdirSync(join(output, "tarballs")).length, 1);
  assert.equal(
    exec("tar", ["-xOf", tarball, "package/payload.txt"]),
    "built bytes from the pinned source",
  );
  assert.equal(exec("tar", ["-xOf", tarball, "package/dist/index.d.ts"]), cleanDeclaration);
  const packedManifest = readRecord(
    JSON.parse(exec("tar", ["-xOf", tarball, "package/package.json"])),
  );
  assert.equal(packedManifest["name"], codingAgent);
  assert.equal(packedManifest["version"], "1.2.3");
  assert.equal(exec("git", ["status", "--porcelain"], source), "");
  assert.deepEqual(readdirSync(callerDirectory).sort(), ["package.json", "payload.txt"]);

  const receiptBytes = readFileSync(join(output, "receipt.json"));
  const manifestBytes = readFileSync(join(output, "manifest.json"));
  const reused = spawnSync(process.execPath, [cli, "fork", "artifacts", ref], {
    cwd: root,
    env,
    encoding: "utf8",
  });
  assert.notEqual(reused.status, 0);
  assert.match(reused.stderr, /Output directory already exists/);
  const unsupported = spawnSync(process.execPath, [cli, "fork", "artifacts", ref, "--force"], {
    cwd: root,
    env,
    encoding: "utf8",
  });
  assert.notEqual(unsupported.status, 0);
  assert.match(
    unsupported.stderr,
    /Usage: node scripts\/pack-fork\.mjs SOURCE OUTPUT EXPECTED_SHA/,
  );
  assert.deepEqual(readFileSync(join(output, "receipt.json")), receiptBytes);
  assert.deepEqual(readFileSync(join(output, "manifest.json")), manifestBytes);
  assert.equal(hash(tarball), pkg["sha256"]);
  const installedLock = join(output, "package-lock.json");
  const installedLockBytes = readFileSync(installedLock);
  writeFileSync(installedLock, "{}\n");
  await assert.rejects(
    prepareHost(join(root, "host"), "fork", output, env),
    /Changed fork install input: package-lock.json/,
  );
  writeFileSync(installedLock, installedLockBytes);

  const unsafe = spawnSync(process.execPath, [cli, "fork", "fork/unsafe-output", ref], {
    cwd: root,
    env,
    encoding: "utf8",
  });
  assert.notEqual(unsafe.status, 0);
  assert.match(unsafe.stderr, /Repository-local output directory must be inside/);
  assert.equal(existsSync(join(source, "unsafe-output")), false);

  /** @param {string} file @param {string} text @param {() => void} check */
  function withDeclaration(file, text, check) {
    const path = join(publicDirectory, file);
    writeFileSync(path, `${text}\n`);
    try {
      check();
    } finally {
      rmSync(path);
    }
  }

  await t.test("cleans up partial output on dirty-source or post-pack failure", () => {
    const dirtyFile = join(source, "untracked.txt");
    writeFileSync(dirtyFile, "dirty\n");
    try {
      const dirty = spawnSync(process.execPath, [cli, "fork", "dirty-output", ref], {
        cwd: root,
        env,
        encoding: "utf8",
      });
      assert.notEqual(dirty.status, 0);
      assert.match(dirty.stderr, /AssertionError/);
      assert.equal(existsSync(join(root, "dirty-output")), false);
    } finally {
      rmSync(dirtyFile, { force: true });
    }

    const postPackOutput = join(root, "post-pack-failure");
    const preload = join(root, "fail-install-lock.mjs");
    writeFileSync(
      preload,
      `import fs from "node:fs";
       import { syncBuiltinESMExports } from "node:module";
       const { mkdirSync } = fs;
       fs.mkdirSync = (target, opts) => {
         if (typeof target === "string" && target.endsWith("/post-pack-failure/install-lock")) {
           throw new Error("fixture install-lock denied");
         }
         return mkdirSync(target, opts);
       };
       syncBuiltinESMExports();`,
    );
    const postPack = spawnSync(
      process.execPath,
      ["--import", preload, cli, "fork", "post-pack-failure", ref],
      { cwd: root, env, encoding: "utf8" },
    );
    assert.notEqual(postPack.status, 0);
    assert.match(postPack.stderr, /fixture install-lock denied/);
    assert.equal(existsSync(postPackOutput), false);
  });

  await t.test("preserves a pre-existing dangling symlink output on failure", () => {
    const dangling = join(root, "dangling-output");
    symlinkSync(join(root, "missing-target"), dangling);
    const result = spawnSync(process.execPath, [cli, "fork", "dangling-output", ref], {
      cwd: root,
      env,
      encoding: "utf8",
    });
    assert.notEqual(result.status, 0);
    assert.equal(lstatSync(dangling).isSymbolicLink(), true);
  });

  await t.test("rejects an install lock with only a nested coding-agent entry", () => {
    writeJson(sourceLock, {
      lockfileVersion: 3,
      packages: {
        "": installManifest,
        [`node_modules/foo/node_modules/${codingAgent}`]: { version: "1.2.3" },
        "node_modules/fixture-optional": optional,
      },
    });
    try {
      exec("git", ["-c", "core.hooksPath=/dev/null", "add", sourceLock], source);
      exec(
        "git",
        [
          "-c",
          "user.name=Pack test",
          "-c",
          "user.email=pack@example.invalid",
          "-c",
          "core.hooksPath=/dev/null",
          "commit",
          "--quiet",
          "-m",
          "Nested-only coding-agent lock",
        ],
        source,
      );
      const nestedRef = exec("git", ["rev-parse", "HEAD"], source);
      const result = spawnSync(process.execPath, [cli, "fork", "nested-only-out", nestedRef], {
        cwd: root,
        env,
        encoding: "utf8",
      });
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /Source installer lock is missing top-level node_modules\//);
      assert.equal(existsSync(join(root, "nested-only-out")), false);
    } finally {
      exec("git", ["reset", "--hard", ref], source);
    }
  });

  await t.test("packs using the fork's TypeScript without automation dependencies", () => {
    const workflowScripts = join(root, "automation/scripts");
    mkdirSync(workflowScripts, { recursive: true });
    cpSync(cli, join(workflowScripts, "pack-fork.mjs"));
    for (const file of [
      "fleet.mjs",
      "json-io.mjs",
      "npm-registry.mjs",
      "process.mjs",
      "validation.mjs",
      "workspace.mjs",
    ]) {
      cpSync(new URL(`../scripts/${file}`, import.meta.url), join(workflowScripts, file));
    }
    exec(process.execPath, [join(workflowScripts, "pack-fork.mjs"), "fork", "sparse", ref]);
    assert.ok(existsSync(join(root, "sparse/receipt.json")));
  });

  await t.test("accepts a packed declaration with a bracketed filename", () => {
    withDeclaration("dist/[id].d.ts", "export type Id = string;", () => {
      exec(process.execPath, [cli, "fork", "bracketed", ref]);
      const [entry] = records(readObject(join(root, "bracketed", "receipt.json"))["packages"]);
      assert.ok(entry !== undefined && typeof entry["file"] === "string");
      const archive = exec("tar", ["-tf", join(root, "bracketed", entry["file"])]);
      assert.ok(archive.split("\n").includes("package/dist/[id].d.ts"));
    });
  });
  await t.test("ignores comments, quoted examples, and template text", () => {
    withDeclaration(
      "dist/examples.d.ts",
      [
        '// import("../../telemetry/dist/index.js")',
        '/* export { Telemetry } from "../../telemetry/dist/index.js"; */',
        "export type Example = 'from \"../../telemetry/dist/index.js\"';",
        'export type Template = `import("../../telemetry/dist/index.js")`;',
        '/// <reference path="../../telemetry/dist/index.d.ts" />',
      ].join("\n"),
      () => exec(process.execPath, [cli, "fork", "examples", ref]),
    );
  });

  await t.test("allows newline-separated properties named from, module, and import", () => {
    const properties = [
      '  template: `prefix-${"label"}`',
      "  from",
      '  "../../example/from": string',
      "  module",
      '  "../../example/module": string',
      "  import",
      '  "../../example/import": string',
    ].join("\n");
    withDeclaration(
      "dist/keyword-properties.d.ts",
      `export interface Options {\n${properties}\n}\nexport type Settings = {\n${properties}\n};`,
      () => exec(process.execPath, [cli, "fork", "keyword-properties", ref]),
    );
  });

  for (const [index, { kind, file, declaration, specifier }] of [
    {
      kind: "an import type with comment trivia",
      file: "dist/commented-import.d.ts",
      declaration:
        'export type Telemetry = import /* generated */ ("../../telemetry/dist/index.js").Telemetry;',
      specifier: "../../telemetry/dist/index.js",
    },
    {
      kind: "a re-export",
      file: "dist/nested/[id].d.ts",
      declaration: "export type { Telemetry }\nfrom\n'../../../telemetry/dist/types.js';",
      specifier: "../../../telemetry/dist/types.js",
    },
    {
      kind: "a side-effect import in an arbitrary-extension declaration",
      file: "dist/side-effect.d.css.ts",
      declaration: 'import\n"../../telemetry/dist/index.js";',
      specifier: "../../telemetry/dist/index.js",
    },
    {
      kind: "a source-phase import",
      file: "dist/source.d.mts",
      declaration: 'import source binary from "../../other/module.wasm";\nexport { binary };',
      specifier: "../../other/module.wasm",
    },
    {
      kind: "an import assignment targeting a directory",
      file: "types.d.ts",
      declaration:
        'import \\u0074elemetry = require("../telemetry/dist");\nexport { \\u0074elemetry };',
      specifier: "../telemetry/dist",
    },
    {
      kind: "a triple-slash file reference",
      file: "dist/reference.d.ts",
      declaration:
        '#!/usr/bin/env node\n/// <reference path="../../telemetry/dist/index.d.ts" preserve="true" />',
      specifier: "../../telemetry/dist/index.d.ts",
    },
    {
      kind: "a triple-slash type reference directive",
      file: "types.d.ts",
      declaration: '/// <reference types="../other.d.ts" />',
      specifier: "../other.d.ts",
    },
    {
      kind: "an absolute triple-slash file reference",
      file: "dist/absolute-reference.d.ts",
      declaration: '/// <reference path="/etc/hosts" />',
      specifier: "/etc/hosts",
    },
    {
      kind: "a UNC triple-slash file reference",
      file: "dist/unc-reference.d.ts",
      declaration: '/// <reference path="//server/share/types.d.ts" />',
      specifier: "//server/share/types.d.ts",
    },
    {
      kind: "a Windows drive triple-slash file reference",
      file: "dist/win-reference.d.ts",
      declaration: '/// <reference path="C:\\secret\\types.d.ts" />',
      specifier: "C:\\secret\\types.d.ts",
    },
    {
      kind: "an absolute triple-slash type reference",
      file: "dist/absolute-types.d.ts",
      declaration: '/// <reference types="/etc/hosts" />',
      specifier: "/etc/hosts",
    },
    {
      kind: "a UNC triple-slash type reference",
      file: "dist/unc-types.d.ts",
      declaration: '/// <reference types="//server/share/types.d.ts" />',
      specifier: "//server/share/types.d.ts",
    },
    {
      kind: "a Windows drive triple-slash type reference",
      file: "dist/win-types.d.ts",
      declaration: '/// <reference types="C:/secret/types.d.ts" />',
      specifier: "C:/secret/types.d.ts",
    },
    {
      kind: "a module augmentation",
      file: "dist/augmentation.d.ts",
      declaration:
        'export {};\ndeclare module "../../telemetry/dist" { interface Telemetry { extra: string } }',
      specifier: "../../telemetry/dist",
    },
    {
      kind: "an import type in a template interpolation with an escaped specifier",
      file: "dist/template.d.mts",
      declaration: 'export type Trace = `prefix-${import("\\x2e\\x2e/../telemetry/dist").Token}`;',
      specifier: "../../telemetry/dist",
    },
    {
      kind: "an import outside dist",
      file: "dist/consumer.d.cts",
      declaration: 'import type { Value } from "../../other/src/index.ts";\nexport { Value };',
      specifier: "../../other/src/index.ts",
    },
    {
      kind: "a target that normalizes to the parent directory",
      file: "dist/parent.d.ts",
      declaration: 'export type Parent = import("../..").Parent;',
      specifier: "../..",
    },
  ].entries()) {
    await t.test(`rejects ${kind} that escapes the packed package`, () => {
      const corruptOutput = `corrupt-${index}`;
      withDeclaration(file, declaration, () => {
        const corrupt = spawnSync(process.execPath, [cli, "fork", corruptOutput, ref], {
          cwd: root,
          env,
          encoding: "utf8",
        });
        assert.notEqual(corrupt.status, 0);
        assert.match(corrupt.stderr, /Declaration specifier escapes package/);
        assert.ok(corrupt.stderr.includes(`${codingAgent}/${file}`));
        assert.ok(corrupt.stderr.includes(specifier));
        assert.equal(existsSync(join(root, corruptOutput)), false);
      });
    });
  }
});
