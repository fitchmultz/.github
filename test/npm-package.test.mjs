import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";
import timers from "node:timers/promises";
import { hostIdentity } from "../scripts/hosts.mjs";
import { writeJson } from "../scripts/json-io.mjs";
import {
  buildPackage,
  packPackage,
  packResult,
  pluginFiles,
  pluginVersion,
  previousPluginVersion,
  publishedTarball,
} from "../scripts/npm-package.mjs";
import { codingAgent } from "../scripts/npm-registry.mjs";
import { run } from "../scripts/process.mjs";

/** @param {import("node:test").TestContext} t */
function workspace(t) {
  const root = mkdtempSync(join(tmpdir(), "pi-npm-package-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

/** @param {string} root @param {string} script @returns {NodeJS.ProcessEnv} */
function fakeNpm(root, script) {
  const npm = join(root, "npm");
  writeFileSync(npm, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  return { ...process.env, PATH: [root, process.env["PATH"] ?? ""].join(delimiter) };
}

const packRecord = {
  name: "fixture",
  version: "1.0.0",
  filename: "fixture.tgz",
  integrity: "sha512-fixture",
  files: [{ path: "package.json", size: 99 }],
};

await test("packResult validates report shape, safe basenames, and case-insensitive private state", () => {
  assert.deepEqual(packResult([packRecord]), packRecord);
  assert.deepEqual(packResult({ fixture: packRecord }), packRecord);
  for (const value of [null, [], [packRecord, packRecord]]) {
    assert.throws(() => packResult(value), /npm pack must report exactly one tarball/);
  }
  assert.throws(() => packResult([null]), /Expected a JSON object/);
  for (const change of [{ files: {} }, { integrity: 1 }]) {
    assert.throws(() => packResult([{ ...packRecord, ...change }]));
  }
  for (const filename of ["", ".", "..", "nested/path.tgz", "nested\\path.tgz", "invalid\0.tgz"]) {
    assert.throws(() => packResult([{ ...packRecord, filename }]), /tarball basename/);
  }
  for (const path of [
    "nested/.Git/config",
    ".PI/settings",
    "nested/.ENV.local",
    ".NpmRc",
    ".ARTIFACTS/file",
    ".Debug",
    ".Dogfood/file",
    ".DS_store",
  ]) {
    assert.throws(
      () => packResult([{ ...packRecord, files: [{ path }] }]),
      /Private\/repository state/,
    );
  }
});

await test("packPackage deletes rejected tarballs safely, toggles scripts, and preserves JSON syntax errors", (t) => {
  const root = workspace(t);
  const destination = join(root, "output");
  mkdirSync(destination);
  const outside = join(root, "outside.tgz");
  writeFileSync(outside, "unrelated");
  const rejected = { ...packRecord, files: [{ path: ".PI/settings" }] };
  let env = fakeNpm(root, `touch "$5/fixture.tgz"; printf '%s\\n' '${JSON.stringify([rejected])}'`);
  assert.throws(() => packPackage(root, "output", env), /Private\/repository state/);
  assert.equal(existsSync(join(destination, "fixture.tgz")), false);

  const badName = { ...packRecord, filename: "../outside.tgz" };
  env = fakeNpm(root, `printf '%s\\n' '${JSON.stringify([badName])}'`);
  assert.throws(() => packPackage(root, destination, env), /tarball basename/);
  assert.equal(readFileSync(outside, "utf8"), "unrelated");

  env = fakeNpm(
    root,
    `touch "$5/fixture.tgz" "$5/other.tgz"; printf '%s\\n' '${JSON.stringify([
      packRecord,
      { ...packRecord, filename: "other.tgz" },
      badName,
    ])}'`,
  );
  assert.throws(
    () => packPackage(root, destination, env),
    /npm pack must report exactly one tarball/,
  );
  assert.equal(existsSync(join(destination, "fixture.tgz")), false);
  assert.equal(existsSync(join(destination, "other.tgz")), false);
  assert.equal(readFileSync(outside, "utf8"), "unrelated");

  const argv = join(root, "argv");
  env = {
    ...fakeNpm(
      root,
      `printf '%s\\n' "$@" > "$ARGV_LOG"; for last; do :; done; touch "$last/fixture.tgz"; printf '%s\\n' '${JSON.stringify([packRecord])}'`,
    ),
    ARGV_LOG: argv,
  };
  assert.deepEqual(packPackage(root, destination, env), packRecord);
  assert.equal(existsSync(join(destination, "fixture.tgz")), true);
  assert.deepEqual(readFileSync(argv, "utf8").trimEnd().split("\n"), [
    "pack",
    "--json",
    "--ignore-scripts",
    "--pack-destination",
    destination,
  ]);
  assert.deepEqual(packPackage(root, "output", env, { ignoreScripts: false }), packRecord);
  assert.deepEqual(readFileSync(argv, "utf8").trimEnd().split("\n"), [
    "pack",
    "--json",
    "--pack-destination",
    "output",
  ]);

  const stdout = t.mock.method(process.stdout, "write", () => true);
  const badJsonEnv = fakeNpm(root, "echo '{not json}'");
  assert.throws(
    () => packPackage(root, root, badJsonEnv),
    (error) => {
      assert.ok(error instanceof SyntaxError && error.cause instanceof SyntaxError);
      assert.equal(error.message, `${root}: Invalid JSON from npm pack`);
      return true;
    },
  );
  assert.ok(stdout.mock.calls.some((call) => call.arguments[0] === "{not json}\n"));
});

await test("buildPackage validates .npmrc and runs the required build and install sequence", async (t) => {
  const root = workspace(t);
  const source = join(root, "source");
  mkdirSync(source);
  run("git", ["init", "--quiet"], { cwd: source });
  run(
    "git",
    [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "--quiet",
      "--allow-empty",
      "-m",
      "Fixture",
    ],
    { cwd: source },
  );
  const env = fakeNpm(root, "exit 42");
  const npmrc = join(source, ".npmrc");
  /** @type {import("../scripts/hosts.mjs").HostIdentity} */
  const host = {
    directory: root,
    packageDir: root,
    packageDirs: {},
    version: "1.0.0",
    index: "",
    cli: "",
    indexSha256: "",
    cliSha256: "",
    cohort: {},
    companions: { typebox: null },
    runtimeLockSha256: "",
    runtimeGraphSha256: "",
  };
  for (const [label, content] of /** @type {const} */ ([
    ["userinfo-pair", "registry=https://test:secret@example.invalid/npm\n"],
    ["userinfo-opaque", "registry=https://abc123@example.invalid/npm\n"],
    ["auth-token", "_authToken=fixture\n"],
    ["password", "password=fixture\n"],
    ["client-certificate", "certfile=client.pem\n"],
    ["uppercase-token", "TOKEN=fixture\n"],
  ])) {
    writeFileSync(npmrc, content);
    await assert.rejects(
      () => buildPackage(source, join(root, label), host, env),
      /must not contain credentials/,
      label,
    );
  }
  rmSync(npmrc);
  symlinkSync("missing-npmrc", npmrc);
  await assert.rejects(
    () => buildPackage(source, join(root, "symbolic"), host, env),
    /must be a regular file/,
  );
  rmSync(npmrc);
  mkdirSync(npmrc);
  // Git omits empty directories when staging the build.
  writeFileSync(join(npmrc, "nested"), "");
  await assert.rejects(
    () => buildPackage(source, join(root, "directory"), host, env),
    /must be a regular file/,
  );
  rmSync(npmrc, { recursive: true });
  writeFileSync(npmrc, "registry=https://example.invalid:8443/@scope\n");
  await assert.rejects(
    () => buildPackage(source, join(root, "anonymous"), host, env),
    /npm exited 42/,
  );

  writeJson(join(source, "package.json"), { name: "fixture" });
  const hostRoot = join(root, "host");
  const modules = join(hostRoot, "node_modules");
  const sdk = join(modules, codingAgent);
  mkdirSync(join(sdk, "dist"), { recursive: true });
  mkdirSync(join(modules, "typebox"));
  writeFileSync(join(sdk, "dist/index.js"), "");
  writeJson(join(sdk, "package.json"), { version: "1.0.0", bin: { pi: "dist/index.js" } });
  writeJson(join(modules, "typebox/package.json"), { name: "typebox", version: "1.0.0" });
  writeJson(join(hostRoot, "package-lock.json"), {});
  const argv = join(root, "argv");
  const buildEnv = {
    ...fakeNpm(
      root,
      `
      printf '%s\\n' "$@" >> "$ARGV_LOG"
      case "$1" in
        install) ln -s "$HOST_MODULES" node_modules ;;
        ls) echo '{"dependencies":{"${codingAgent}":{"version":"1.0.0"}}}' ;;
      esac
    `,
    ),
    ARGV_LOG: argv,
    HOST_MODULES: modules,
  };
  const official = hostIdentity(hostRoot, buildEnv);
  rmSync(argv);
  await buildPackage(source, join(root, "built"), official, buildEnv);
  assert.deepEqual(readFileSync(argv, "utf8").trimEnd().split("\n"), [
    "ci",
    "--ignore-scripts",
    "--dry-run",
    "install",
    "--ignore-scripts",
    "--install-links=false",
    "ls",
    "--all",
    "--json",
    "run",
    "build",
    "--if-present",
    "ci",
    "--ignore-scripts",
  ]);
});

await test("publishedTarball validates HTTPS and SRI before fetching, verifies bytes, and preserves existing file on HTTP error", async (t) => {
  const root = workspace(t);
  const output = join(root, "nested/cache");
  const bytes = Buffer.from("published tarball bytes");
  const integrity = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
  const tarball = "https://example.invalid/fixture.tgz";
  const timeout = t.mock.method(AbortSignal, "timeout");
  const fetch = t.mock.method(
    globalThis,
    "fetch",
    async (/** @type {string} */ url, /** @type {RequestInit} */ options) => {
      assert.equal(url, tarball);
      const deadline = timeout.mock.calls.find(({ result }) => result === options.signal);
      assert.equal(deadline?.arguments[0], 60_000);
      return new Response(bytes);
    },
  );
  for (const invalid of ["sha512-abc", "sha256-abc", `${integrity}\n`]) {
    await assert.rejects(
      publishedTarball({ dist: { tarball, integrity: invalid } }, output),
      /sha512 integrity/,
    );
  }
  for (const invalid of ["http://example.invalid/file.tgz", "https://[bad"]) {
    await assert.rejects(
      publishedTarball({ dist: { tarball: invalid, integrity } }, output),
      /must use HTTPS/,
    );
  }
  await assert.rejects(publishedTarball({}, output), /no tarball URL/);
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(existsSync(output), false);

  t.mock.method(timers, "setTimeout", async () => undefined);
  fetch.mock.mockImplementationOnce(async () => new Response(null, { status: 503 }));
  const file = await publishedTarball({ dist: { tarball, integrity } }, output);
  assert.deepEqual(readFileSync(file), bytes);

  fetch.mock.mockImplementation(async () => new Response("incorrect"));
  await assert.rejects(
    publishedTarball({ dist: { tarball, integrity } }, output),
    /differs from its registry integrity/,
  );
  fetch.mock.mockImplementation(async () => new Response(null, { status: 404 }));
  await assert.rejects(publishedTarball({ dist: { tarball, integrity } }, output), {
    message: "Published tarball: HTTP 404",
  });
  assert.deepEqual(readFileSync(file), bytes);
});

await test("pluginFiles expands globs, prefers existing literal bracket directories, and normalizes declarations", () => {
  assert.deepEqual(
    pluginFiles(
      { chord: { plugins: ["./roam/{a,b}", "tool/[12]", "literal", "../outside", "/absolute"] } },
      () => [
        "roam/a/plugin.json",
        "roam/a/package.json",
        "roam/b/plugin.json",
        "roam/c/plugin.json",
        "tool/1/package.json",
        "tool/2/plugin.json",
        "tool/2/package.json",
        "tool/3/plugin.json",
        "literal/plugin.json",
        "literal/unrelated.json",
        "outside/plugin.json",
        "absolute/plugin.json",
      ],
    ),
    [
      "roam/a/plugin.json",
      "roam/a/package.json",
      "roam/b/plugin.json",
      "tool/2/plugin.json",
      "tool/2/package.json",
      "literal/plugin.json",
    ],
  );
  const literalPaths = () => [
    "plugin.json",
    "package.json",
    "tool/[12]/plugin.json",
    "tool/[12]/package.json",
    "tool/2/plugin.json",
    "other/plugin.json",
  ];
  assert.deepEqual(
    pluginFiles({ chord: { plugins: ["./", "tool/[12]", "other/"] } }, literalPaths),
    ["plugin.json", "tool/[12]/plugin.json", "tool/[12]/package.json", "other/plugin.json"],
  );
  assert.deepEqual(pluginFiles({ chord: { plugins: "tool/[12]" } }, literalPaths), []);
});

await test("pluginVersion isolates the top-level token without changing other JSON bytes", () => {
  const prefix = '{"nested":{"version":"release-1"},"large":9007199254740993, "version": ';
  const suffix = ', "another":"release-1"}\n';
  const text = `${prefix}"release\\u002d1"${suffix}`;
  const expected = { version: "release-1", prefix, suffix };
  assert.deepEqual(pluginVersion(text), expected);
  assert.deepEqual(previousPluginVersion(text), expected);
  assert.equal(pluginVersion('{"version":3}'), null);
  assert.equal(previousPluginVersion("{}"), null);
  assert.throws(() => pluginVersion("{"), SyntaxError);
  assert.throws(() => pluginVersion("[]"), /Expected a JSON object/);
  assert.equal(previousPluginVersion("{"), undefined);
  assert.equal(previousPluginVersion("[]"), undefined);
});
