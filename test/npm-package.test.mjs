import assert from "node:assert/strict";
import { createHash } from "node:crypto";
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
import { delimiter, join, relative } from "node:path";
import test from "node:test";
import timers from "node:timers/promises";
import { writeJson } from "../scripts/json-io.mjs";
import { codingAgent } from "../scripts/npm-registry.mjs";
import { run } from "../scripts/process.mjs";
import { hostIdentity } from "../scripts/hosts.mjs";
import {
  buildPackage,
  packageDifference,
  packPackage,
  packResult,
  pluginFiles,
  pluginVersion,
  previousPluginVersion,
  publishedTarball,
} from "../scripts/npm-package.mjs";

/** @param {import("node:test").TestContext} t */
function workspace(t) {
  const root = mkdtempSync(join(tmpdir(), "pi-npm-package-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

/** @param {string} root */
function archiveFixture(root) {
  let sequence = 0;
  return {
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
    diff: (first, second) => {
      return packageDifference(
        relative(process.cwd(), first),
        relative(process.cwd(), second),
        relative(process.cwd(), join(root, "extracted")),
        process.env,
      );
    },
  };
}

await test("package comparison preflights archive paths and types before extracting any file", (t) => {
  const root = workspace(t);
  const { pack, diff } = archiveFixture(root);
  const populate = (/** @type {string} */ pkg) =>
    writeJson(join(pkg, "package.json"), { name: "fixture" });
  const valid = pack(populate);
  const misplaced = pack(
    (_pkg, input) => writeFileSync(join(input, "outside"), ""),
    ["package", "outside"],
  );
  const absolute = pack(populate, [join(root, "contents-1/package/package.json")]);
  const parent = pack(
    (_pkg, input) => writeFileSync(join(input, "outside"), ""),
    ["package/../outside"],
  );
  const duplicate = pack(populate, ["package", "package"]);
  const backslash = pack((pkg) => writeFileSync(join(pkg, "invalid\\name"), ""));
  const fileRoot = pack((pkg) => {
    rmSync(pkg, { recursive: true });
    writeFileSync(pkg, "");
  });
  const symbolic = pack((pkg) => {
    populate(pkg);
    symlinkSync("package.json", join(pkg, "link"));
  });
  const hard = pack((pkg) => {
    populate(pkg);
    linkSync(join(pkg, "package.json"), join(pkg, "hard"));
  });
  const fifo = pack((pkg) => run("mkfifo", [join(pkg, "fifo")], { quiet: true }));
  for (const [invalid, failure] of /** @type {const} */ ([
    [misplaced, /Invalid tar entry path/],
    [absolute, /Invalid tar entry path/],
    [parent, /Invalid tar entry path/],
    [duplicate, /Duplicate tar entry/],
    [backslash, /Invalid tar entry path/],
    [fileRoot, /package root must be a directory/],
    [symbolic, /unsupported tar entry/],
    [hard, /unsupported tar entry/],
    [fifo, /unsupported tar entry/],
  ])) {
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

await test("package comparison uses fresh extraction directories and preserves regular filenames", (t) => {
  const root = workspace(t);
  const { pack, diff } = archiveFixture(root);
  const archive = pack((pkg) => {
    writeFileSync(join(pkg, " spaced 👋.txt "), "data");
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
  assert.equal(readFileSync(join(old, " spaced 👋.txt "), "utf8"), "data");
  assert.equal(readFileSync(join(unrelated, "untouched"), "utf8"), "still here");
});

await test("package comparison rejects tar paths with escaped newline, tab, octal controls, and DEL", (t) => {
  const root = workspace(t);
  const { pack, diff } = archiveFixture(root);
  const valid = pack((pkg) => writeJson(join(pkg, "package.json"), { name: "fixture" }));
  for (const character of ["\n", "\t", "\u001b", "\u007f"]) {
    const invalid = pack((pkg) => writeFileSync(join(pkg, `before${character}after`), "data"));
    assert.throws(() => diff(invalid, valid), /Invalid tar entry path/, JSON.stringify(character));
    assert.equal(existsSync(join(root, "extracted/candidate/package")), false);
  }
});

await test("manifest comparison canonicalizes object keys without reordering export/import conditions or arrays", (t) => {
  const { pack, diff } = archiveFixture(workspace(t));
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

await test("package comparison observes manifest kind and executable bits and excludes only top-level changelog Markdown", (t) => {
  const { pack, diff } = archiveFixture(workspace(t));
  const base = pack((pkg) => writeJson(join(pkg, "package.json"), { name: "fixture" }));
  const exec = pack((pkg) => {
    writeJson(join(pkg, "package.json"), { name: "fixture" });
    chmodSync(join(pkg, "package.json"), 0o755);
  });
  const dir = pack((pkg) => mkdirSync(join(pkg, "package.json")));
  const missing = pack(() => undefined);
  assert.equal(diff(exec, base), "package.json differs");
  assert.equal(diff(base, exec), "package.json differs");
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

await test("package comparison preserves group and other executable bits under a restrictive umask", (t) => {
  const root = workspace(t);
  const { pack, diff } = archiveFixture(root);
  const name = " script 👋 ";
  const archiveWithMode = (/** @type {number} */ mode) =>
    pack((pkg) => {
      writeJson(join(pkg, "package.json"), { name: "fixture" });
      const script = join(pkg, name);
      writeFileSync(script, "same bytes");
      chmodSync(script, mode);
    });
  const candidate = archiveWithMode(0o755);
  const published = archiveWithMode(0o744);
  const previous = process.umask(0o077);
  try {
    assert.equal(diff(candidate, published), `${name} differs`);
    for (const side of ["candidate", "published"]) {
      assert.equal(lstatSync(join(root, "extracted", side, "package", name)).mode & 0o7777, 0o700);
    }
  } finally {
    process.umask(previous);
  }
});

await test("tar metadata contributes only execute bits without restoring unsafe file permissions", (t) => {
  const root = workspace(t);
  const { pack, diff } = archiveFixture(root);
  const modes = /** @type {const} */ ([
    ["setuid", 0o4755, 0o755],
    ["setuid-without-execute", 0o4644, 0o644],
    ["setgid", 0o2755, 0o755],
    ["setgid-without-execute", 0o2644, 0o644],
    ["sticky", 0o1755, 0o755],
    ["sticky-without-execute", 0o1744, 0o744],
    ["world-writable", 0o777, 0o755],
  ]);
  const archive = (/** @type {1 | 2} */ column) =>
    pack((pkg) => {
      for (const entry of modes) {
        const file = join(pkg, entry[0]);
        writeFileSync(file, "same bytes");
        chmodSync(file, entry[column]);
      }
    });
  const candidate = archive(1);
  const published = archive(2);
  const previous = process.umask(0o077);
  try {
    assert.equal(diff(candidate, published), null);
    for (const [name, , mode] of modes) {
      const extracted = join(root, "extracted/candidate/package", name);
      assert.equal(lstatSync(extracted).mode & 0o7777, mode & 0o700, name);
    }
  } finally {
    process.umask(previous);
  }
});

const packRecord = {
  name: "fixture",
  version: "1.0.0",
  filename: "fixture.tgz",
  integrity: "sha512-fixture",
  files: [{ path: "package.json", size: 99 }],
};

await test("packResult validates npm report shape, safe basenames, and case-insensitive private state", () => {
  assert.deepEqual(packResult([packRecord]), packRecord);
  assert.deepEqual(packResult({ fixture: packRecord }), packRecord);
  for (const value of [null, true, "invalid", [], {}, [packRecord, packRecord]]) {
    assert.throws(() => packResult(value), /npm pack must report exactly one tarball/);
  }
  assert.throws(() => packResult([null]), /Expected a JSON object/);
  for (const change of [
    { name: null },
    { version: 1 },
    { files: {} },
    { files: [null] },
    { files: [{ path: 3 }] },
    { integrity: 1 },
  ]) {
    assert.throws(() => packResult([{ ...packRecord, ...change }]));
  }
  for (const filename of [
    "",
    ".",
    "..",
    "/absolute.tgz",
    "nested/path.tgz",
    "nested\\path.tgz",
    "invalid\0.tgz",
  ]) {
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

/** @param {string} root @param {string} script @returns {NodeJS.ProcessEnv} */
function fakeNpm(root, script) {
  const npm = join(root, "npm");
  writeFileSync(npm, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  return { ...process.env, PATH: [root, process.env["PATH"] ?? ""].join(delimiter) };
}

await test("packPackage deletes rejected tarballs without following reported paths out of the destination", (t) => {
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
});

await test("packPackage forwards invalid npm JSON and names the checkout without losing the syntax cause", (t) => {
  const root = workspace(t);
  const stdout = t.mock.method(process.stdout, "write", () => true);
  const env = fakeNpm(root, "echo '{not json}'");
  assert.throws(
    () => packPackage(root, root, env),
    (error) => {
      assert.ok(error instanceof SyntaxError && error.cause instanceof SyntaxError);
      assert.equal(error.message, `${root}: Invalid JSON from npm pack`);
      return true;
    },
  );
  assert.ok(stdout.mock.calls.some((call) => call.arguments[0] === "{not json}\n"));
});

await test("buildPackage checks npm configuration and runs the required build and install commands", async (t) => {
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
  for (const [label, userinfo] of /** @type {const} */ ([
    ["both", "test:secret"],
    ["opaque", "abc123"],
    ["password-only", ":secret"],
    ["username-only", "test:"],
  ])) {
    writeFileSync(npmrc, `registry=https://${userinfo}@example.invalid/npm\n`);
    await assert.rejects(
      () => buildPackage(source, join(root, `userinfo-${label}`), host, env),
      /must not contain credentials/,
      label,
    );
  }
  for (const key of ["_authToken", "password", "certfile", "TOKEN"]) {
    writeFileSync(npmrc, `${key}=fixture\n`);
    await assert.rejects(
      () => buildPackage(source, join(root, `credential-${key}`), host, env),
      /must not contain credentials/,
      key,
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

await test("publishedTarball requires HTTPS and canonical SRI before fetching, verifies bytes, and creates its target", async (t) => {
  const root = workspace(t);
  const output = join(root, "nested/cache");
  const bytes = Buffer.from("published tarball bytes");
  const integrity = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
  const tarball = "https://example.invalid/fixture.tgz";
  const fetch = t.mock.method(globalThis, "fetch", async (/** @type {string} */ url) => {
    assert.equal(url, tarball);
    return new Response(bytes);
  });
  const timeout = t.mock.method(AbortSignal, "timeout", () => new AbortController().signal);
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
  const file = await publishedTarball({ dist: { tarball, integrity } }, output);
  assert.deepEqual(readFileSync(file), bytes);
  assert.deepEqual(
    timeout.mock.calls.map((call) => call.arguments),
    [[60_000]],
  );
  fetch.mock.mockImplementation(async () => new Response("incorrect"));
  await assert.rejects(
    publishedTarball({ dist: { tarball, integrity } }, output),
    /differs from its registry integrity/,
  );
  t.mock.method(timers, "setTimeout", async () => undefined);
  for (const status of [404, 503]) {
    fetch.mock.mockImplementation(async () => new Response(null, { status }));
    await assert.rejects(publishedTarball({ dist: { tarball, integrity } }, output), {
      message: `Published tarball: HTTP ${String(status)}`,
    });
  }
  assert.deepEqual(readFileSync(file), bytes);
});

await test("pluginFiles expands braces and bracket classes and returns only matched manifests", () => {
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
});

await test("pluginFiles prefers existing literal bracket directories and normalizes declarations", () => {
  const paths = () => [
    "plugin.json",
    "package.json",
    "tool/[12]/plugin.json",
    "tool/[12]/package.json",
    "tool/2/plugin.json",
    "other/plugin.json",
  ];
  assert.deepEqual(pluginFiles({ chord: { plugins: ["./", "tool/[12]", "other/"] } }, paths), [
    "plugin.json",
    "tool/[12]/plugin.json",
    "tool/[12]/package.json",
    "other/plugin.json",
  ]);
  assert.deepEqual(pluginFiles({ chord: { plugins: "tool/[12]" } }, paths), []);
});

await test("pluginVersion isolates the top-level token without changing any other JSON bytes", () => {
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
