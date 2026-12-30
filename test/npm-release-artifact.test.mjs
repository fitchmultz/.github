import assert from "node:assert/strict";
import childProcess, { spawn } from "node:child_process";
import { once } from "node:events";
import fs, {
  appendFileSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { constants as osConstants } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import { setTimeout } from "node:timers/promises";
import { readObject, writeJson } from "../scripts/json-io.mjs";
import { codingAgent } from "../scripts/npm-registry.mjs";
import { readRecord, string } from "../scripts/validation.mjs";
import {
  artifact,
  assertIsolatedTarEnv,
  cliPath,
  exec,
  fileSha256Hex,
  fixture,
  invoke,
  refused,
} from "./fixtures/npm-release-fixture.mjs";
import { publicationFixture } from "./fixtures/npm-release-publication-fixture.mjs";

await test("downloaded artifact checksum, commit and manifest mismatches fail before credentials or publication", async (t) => {
  for (const kind of /** @type {const} */ (["bytes", "commit", "version"])) {
    const f = fixture(t);
    const { directory, tarball, candidate } = artifact(f);
    // This transport receipt is never accepted as qualification proof.
    // Each corruption must fail at its own earlier transport/identity guard.
    if (kind === "bytes") {
      appendFileSync(tarball, "corruption");
    }
    if (kind === "commit") {
      candidate.source = "a".repeat(40);
    }
    if (kind === "version") {
      candidate.version = "4.0.2";
    }
    writeJson(join(directory, "release.json"), candidate);
    writeFileSync(join(directory, "release-notes.md"), `${candidate.notes}\n`);
    const result = await invoke(t, f, "verify", {
      args: ["--artifact", directory, "--source-ref", f.ref, "--release-source", f.ref],
    });
    refused(
      result,
      {
        bytes: /checksum changed/,
        commit: /different source commit/,
        version: /4\.0\.1.*4\.0\.2/s,
      }[kind],
    );
    assert.deepEqual(result.requests, []);
  }
});

await test("release commands remove their temporary roots on isolated profile setup failure", async (t) => {
  const f = publicationFixture(t);
  const allocate = fs.mkdtempSync;
  const mock = t.mock.method(fs, "mkdtempSync", () => {
    const path = allocate(join(f.root, "isolated-"));
    writeFileSync(join(path, "home"), "blocks profile creation");
    return path;
  });
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
  });
  for (const command of ["select", "prepare", "publish"]) {
    const result = await invoke(t, f, command, {
      environment: f.environment,
      args: [...f.args, "--output", join(f.root, "candidate"), "--qualification", f.qualification],
    });
    refused(result, /ENOTDIR/);
    assert.equal(existsSync(string(mock.mock.calls.at(-1)?.result)), false, command);
  }
});

await test("verifyArtifact rejects tampered notes, integrity, releaseSource, filenames, symlinks, and malformed host identities", async (t) => {
  const baseFixture = fixture(t);
  const baseArtifact = artifact(baseFixture);
  const cases = /** @type {const} */ ([
    "notes-mismatch",
    "empty-notes",
    "untrimmed-notes",
    "sha512-mismatch",
    "missing-release-source",
    "invalid-release-source",
    "wrong-release-source",
    "filename-dash",
    "filename-dot",
    "filename-slash",
    "filename-glob",
    "filename-control",
    "filename-reserved",
    "filename-ext",
    "symlink-tarball",
    "symlink-receipt",
    "symlink-notes",
    "missing-flavor",
    "missing-fork-version",
    "empty-fork-version",
    "missing-runtime-lock",
    "cohort-array",
    "cohort-empty-value",
    "typebox-non-string",
    "provenance-non-record",
    "observation-mismatch",
    "observation-version-mismatch",
    "fork-ref-invalid",
    "official-leading-zero",
    "official-provenance-version",
    "official-cohort-mismatch",
  ]);
  for (const kind of cases) {
    await t.test(kind, async (subtest) => {
      const f = baseFixture;
      const directory = join(f.root, `tamper-${kind}`);
      cpSync(baseArtifact.directory, directory, { recursive: true });
      const tarball = join(directory, baseArtifact.candidate.filename);
      const candidate = structuredClone(baseArtifact.candidate);
      const receiptPath = join(directory, "release.json");
      const notesPath = join(directory, "release-notes.md");
      /** @param {string} path */
      const replaceWithSymlink = (path) => {
        const external = join(directory, `external-${basename(path)}`);
        copyFileSync(path, external);
        rmSync(path);
        symlinkSync(external, path);
      };
      /** @type {Record<typeof kind, () => void>} */
      const mutations = {
        "notes-mismatch": () => {
          writeFileSync(join(directory, "release-notes.md"), "Tampered notes\n");
        },
        "empty-notes": () => {
          candidate.notes = "   ";
          writeFileSync(join(directory, "release-notes.md"), "\n");
        },
        "untrimmed-notes": () => {
          candidate.notes = " leading space";
          writeFileSync(join(directory, "release-notes.md"), "leading space\n");
        },
        "sha512-mismatch": () => {
          candidate.integrity = "sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==";
        },
        "missing-release-source": () => {
          delete (/** @type {Record<string,unknown>} */ (candidate)["releaseSource"]);
        },
        "invalid-release-source": () => {
          candidate.releaseSource = "not-a-sha";
        },
        "wrong-release-source": () => {
          candidate.releaseSource = "9".repeat(40);
        },
        "filename-dash": () => {
          candidate.filename = "-evil.tgz";
        },
        "filename-dot": () => {
          candidate.filename = ".hidden.tgz";
        },
        "filename-slash": () => {
          candidate.filename = "sub/pkg.tgz";
        },
        "filename-glob": () => {
          candidate.filename = "pkg-*.tgz";
        },
        "filename-control": () => {
          candidate.filename = "pkg\n.tgz";
        },
        "filename-reserved": () => {
          candidate.filename = "release.json";
        },
        "filename-ext": () => {
          candidate.filename = "candidate.tar.gz";
        },
        "symlink-tarball": () => replaceWithSymlink(tarball),
        "symlink-receipt": () => replaceWithSymlink(receiptPath),
        "symlink-notes": () => replaceWithSymlink(notesPath),
        "missing-flavor": () => {
          delete (/** @type {Record<string,unknown>} */ (candidate.hosts)["fork"]);
        },
        "missing-fork-version": () => {
          delete (/** @type {Record<string,unknown>} */ (candidate.hosts.fork)["version"]);
          delete (
            /** @type {Record<string,unknown>} */ (candidate.hosts.fork.observation)["version"]
          );
        },
        "empty-fork-version": () => {
          candidate.hosts.fork.version = "";
          candidate.hosts.fork.observation.version = "";
        },
        "missing-runtime-lock": () => {
          delete (
            /** @type {Record<string,unknown>} */ (candidate.hosts.official)["runtimeLockSha256"]
          );
        },
        "cohort-array": () => {
          /** @type {Record<string,unknown>} */ (candidate.hosts.official)["cohort"] = ["9.8.7"];
        },
        "cohort-empty-value": () => {
          /** @type {Record<string,unknown>} */ (candidate.hosts.official)["cohort"] = {
            [codingAgent]: "",
          };
        },
        "typebox-non-string": () => {
          /** @type {Record<string,unknown>} */ (candidate.hosts.official)["companions"] = {
            typebox: true,
          };
        },
        "provenance-non-record": () => {
          /** @type {Record<string,unknown>} */ (candidate.hosts.official)["provenance"] = true;
        },
        "observation-mismatch": () => {
          candidate.hosts.official.observation = {
            ...candidate.hosts.official.observation,
            cliSha256: "0".repeat(64),
          };
        },
        "observation-version-mismatch": () => {
          candidate.hosts.fork.observation.version = "9.8.8";
        },
        "fork-ref-invalid": () => {
          readRecord(candidate.hosts.fork.provenance)["ref"] = "main";
        },
        "official-leading-zero": () => {
          candidate.hosts.official.version = "09.8.7";
          candidate.hosts.official.observation = {
            ...candidate.hosts.official.observation,
            version: "09.8.7",
          };
          candidate.hosts.official.provenance = {
            ...candidate.hosts.official.provenance,
            version: "09.8.7",
          };
        },
        "official-provenance-version": () => {
          readRecord(candidate.hosts.official.provenance)["version"] = "9.8.8";
        },
        "official-cohort-mismatch": () => {
          readRecord(candidate.hosts.official.provenance)["cohort"] = {
            [codingAgent]: "9.8.8",
          };
        },
      };
      if (kind !== "symlink-receipt" && kind !== "symlink-notes") {
        mutations[kind]();
      }
      writeJson(receiptPath, candidate);
      if (!["notes-mismatch", "empty-notes", "untrimmed-notes"].includes(kind)) {
        writeFileSync(notesPath, `${candidate.notes}\n`);
      }
      if (kind === "symlink-receipt" || kind === "symlink-notes") {
        mutations[kind]();
      }
      const nativeSpawnSync = childProcess.spawnSync;
      const mock = subtest.mock.method(
        childProcess,
        "spawnSync",
        (
          /** @type {string} */ command,
          /** @type {string[]} */ args,
          /** @type {import("node:child_process").SpawnSyncOptionsWithStringEncoding} */ options,
        ) => {
          if (command === "tar") {
            assertIsolatedTarEnv(options.env);
          }
          return nativeSpawnSync(command, args, options);
        },
      );
      syncBuiltinESMExports();
      subtest.after(() => {
        mock.mock.restore();
        syncBuiltinESMExports();
      });
      const result = await invoke(subtest, f, "verify", {
        environment: { AWS_SECRET_ACCESS_KEY: "ambient-secret" },
        args: ["--artifact", directory, "--source-ref", f.ref, "--release-source", f.ref],
      });
      const patterns = {
        "notes-mismatch": /Release notes differ from the candidate/,
        "empty-notes": /Release notes are empty or untrimmed/,
        "untrimmed-notes": /Release notes are empty or untrimmed/,
        "sha512-mismatch": /tarball integrity changed/,
        "missing-release-source": /missing a valid release source/,
        "invalid-release-source": /invalid release source/,
        "wrong-release-source": /different release source/,
        "filename-dash": /Invalid release filename/,
        "filename-dot": /Invalid release filename/,
        "filename-slash": /Invalid release filename/,
        "filename-glob": /Invalid release filename/,
        "filename-control": /Invalid release filename/,
        "filename-reserved": /Invalid release filename/,
        "filename-ext": /Invalid release filename/,
        "symlink-tarball": /must be a regular file/,
        "symlink-receipt": /Release receipt must be a regular file/,
        "symlink-notes": /Release notes must be a regular file/,
        "missing-flavor": /Missing fork artifact verification/,
        "missing-fork-version": /Missing fork host version/,
        "empty-fork-version": /Missing fork host version/,
        "missing-runtime-lock": /Missing official runtimeLockSha256/,
        "cohort-array": /Missing official host identity/,
        "cohort-empty-value": /Missing official host identity/,
        "typebox-non-string": /Missing official host identity/,
        "provenance-non-record": /Missing official host identity/,
        "observation-mismatch": /consumer used a different cliSha256/,
        "observation-version-mismatch": /consumer used a different version/,
        "fork-ref-invalid": /Missing exact fork host identity/,
        "official-leading-zero": /Missing exact official host identity/,
        "official-provenance-version": /Official host provenance differs/,
        "official-cohort-mismatch": /Official host cohort differs/,
      };
      refused(result, patterns[kind]);
    });
  }
});

await test("verify and qualify check frozen host identities against the artifact and fork", async (t) => {
  const f = publicationFixture(t);
  for (const [flag, value, reason] of /** @type {const} */ ([
    ["--official-version", "9.8.8", /Official artifact differs from this run's resolved host/],
    ["--fork-ref", "a".repeat(40), /Fork artifact differs from this run's resolved host/],
    ["--official-version", "", /stable x\.y\.z/],
    ["--fork-ref", "", /verify requires exact --fork-ref/],
  ])) {
    const result = await invoke(t, f, "verify", { args: [...f.args, flag, value] });
    refused(result, reason);
    assert.deepEqual(result.requests, []);
  }
  const qualified = join(f.root, "qualified");
  const args = [...f.args, "--output", qualified];
  const environment = { ...f.environment, GH_TOKEN: "\nmalformed" };
  const result = await invoke(t, f, "qualify", { args, environment });
  assert.equal(result.failed, false, result.errors);
  assert.deepEqual(readObject(join(qualified, "qualification.json")), readObject(f.qualification));
  const wrongFork = join(f.root, "other-fork");
  cpSync(f.fork, wrongFork, { recursive: true });
  const manifest = join(wrongFork, "manifest.json");
  const ref = "a".repeat(40);
  writeJson(manifest, { ...readObject(manifest), source: { commit: ref, dirty: false } });
  const receipt = join(wrongFork, "receipt.json");
  writeJson(receipt, {
    ...readObject(receipt),
    ref,
    artifactManifestSha256: fileSha256Hex(manifest),
  });
  const rejected = join(f.root, "not-qualified");
  const mismatch = await invoke(t, f, "qualify", {
    args: [...args, "--fork", wrongFork, "--output", rejected],
    environment,
  });
  refused(mismatch, /Fork artifact differs from the qualified host/);
  assert.equal(existsSync(rejected), false);
});

await test("prepare validates --recovered and exact host/source options before calling prepareHost", async (t) => {
  const f = publicationFixture(t);
  const output = join(f.root, "not-prepared");
  const later = exec(
    "git",
    ["commit-tree", "HEAD^{tree}", "-p", f.ref, "-m", "Later commit"],
    f.source,
  );
  for (const [options, reason] of /** @type {const} */ ([
    [
      [
        "--recovered",
        f.directory,
        "--recovered-sha256",
        f.candidate.sha256,
        "--recovered-receipt-sha256",
        "0".repeat(64),
      ],
      /Selected draft receipt changed/,
    ],
    [["--official-version", "09.8.7"], /stable x\.y\.z/],
    [["--fork-ref", "main"], /prepare requires exact --fork-ref/],
    [["--source-ref", ""], /Invalid --source-ref/],
    [["--release-source", later], /not an ancestor of the candidate commit/],
    [["--recovered-sha256", f.candidate.sha256], /Invalid --recovered directory/],
    [
      ["--recovered-receipt-sha256", fileSha256Hex(join(f.directory, "release.json"))],
      /Invalid --recovered directory/,
    ],
  ])) {
    const result = await invoke(t, f, "prepare", {
      args: [...f.args, "--output", output, ...options],
      environment: { GH_TOKEN: "" },
    });
    refused(result, reason);
    assert.deepEqual(result.requests, []);
    assert.equal(existsSync(output), false);
  }
});

await test("a failed consumer install cannot leave partial prepare output or change recovered bytes", async (t) => {
  const f = publicationFixture(t);
  const releasePath = join(f.directory, "release.json");
  const original = new Map(
    readdirSync(f.directory).map((file) => [file, fileSha256Hex(join(f.directory, file))]),
  );
  const nativeSpawnSync = childProcess.spawnSync;
  const nativeExecFile = childProcess.execFile;
  const ai = "@earendil-works/pi-ai";
  const version = "9.8.7";
  /** @type {string[]} */
  const staged = [];
  /** @param {readonly string[]} args @param {string} cwd */
  const handleNpm = (args, cwd) => {
    if (args[0] === "ci") {
      for (const pkg of [codingAgent, ai, "typebox"]) {
        const directory = join(cwd, "node_modules", pkg);
        mkdirSync(join(directory, "dist"), { recursive: true });
        writeJson(join(directory, "package.json"), {
          name: pkg,
          version,
          bin: { pi: "dist/cli.js" },
        });
        writeFileSync(join(directory, "dist/index.js"), "");
        writeFileSync(join(directory, "dist/cli.js"), "");
      }
      const lockPath = join(cwd, "package-lock.json");
      const lock = readObject(lockPath);
      readRecord(readRecord(lock["packages"])[`node_modules/${codingAgent}`])["integrity"] =
        "sha512-fixture";
      writeJson(lockPath, lock);
      return { status: 0, stdout: "", stderr: "" };
    }
    if (args[0] === "ls") {
      const dependencies = { [codingAgent]: { version }, [ai]: { version } };
      return { status: 0, stdout: JSON.stringify({ dependencies }), stderr: "" };
    }
    assert.deepEqual(args, ["install", "--omit=dev"]);
    const file = string(readRecord(readObject(join(cwd, "package.json"))["dependencies"])[f.name]);
    assert.match(file, /^file:/);
    const tarball = file.slice("file:".length);
    assert.equal(fileSha256Hex(tarball), f.candidate.sha256);
    staged.push(tarball);
    return { status: 42, stdout: "", stderr: "" };
  };
  const mock = t.mock.method(
    childProcess,
    "spawnSync",
    (
      /** @type {string} */ command,
      /** @type {string[]} */ args,
      /** @type {import("node:child_process").SpawnSyncOptionsWithStringEncoding} */ options,
    ) => {
      if (command !== "npm") {
        return nativeSpawnSync(command, args, options);
      }
      return handleNpm(args, string(options.cwd));
    },
  );
  const mockExecFile = t.mock.method(
    childProcess,
    "execFile",
    (
      /** @type {string} */ command,
      /** @type {readonly string[]} */ args,
      /** @type {import("node:child_process").ExecFileOptionsWithStringEncoding} */ options,
      /** @type {(error: import("node:child_process").ExecFileException | null, stdout: string, stderr: string) => void} */ callback,
    ) => {
      if (command !== "npm") {
        return nativeExecFile(command, args, options, callback);
      }
      const result = handleNpm(args, string(options.cwd));
      const stub = { exitCode: result.status, signalCode: null, pid: undefined, stdin: null };
      queueMicrotask(() => {
        callback(
          result.status === 0
            ? null
            : Object.assign(new Error("npm failed"), { code: result.status }),
          result.stdout,
          result.stderr,
        );
      });
      return stub;
    },
  );
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    mockExecFile.mock.restore();
    syncBuiltinESMExports();
  });
  for (const output of [join(f.root, "uncreated"), f.directory]) {
    const result = await invoke(t, f, "prepare", {
      args: [
        ...f.args,
        "--output",
        output,
        "--recovered",
        f.directory,
        "--recovered-sha256",
        f.candidate.sha256,
        "--recovered-receipt-sha256",
        fileSha256Hex(releasePath),
      ],
    });
    refused(result, /npm exited 42/);
    const tarball = staged.at(-1);
    assert.ok(tarball?.endsWith(`/candidate/${f.candidate.filename}`) === true);
    assert.equal(existsSync(tarball), false);
    if (output !== f.directory) {
      assert.equal(existsSync(output), false);
    }
    assert.deepEqual(
      new Map(
        readdirSync(f.directory).map((file) => [file, fileSha256Hex(join(f.directory, file))]),
      ),
      original,
    );
  }
  assert.equal(staged.length, 2);
});

await test("SIGTERM during isolatedRelease aborts and reaps the live child before cleaning up the isolated root", async (t) => {
  const f = publicationFixture(t);
  const preload = join(f.root, "interrupt-preload.mjs");
  const fakeNpm = join(f.root, "fake-npm.mjs");
  const receipt = join(f.root, "allocated");
  const ready = join(f.root, "ready");
  const exited = join(f.root, "exited");
  const officialHostUrl = new URL("./fixtures/official-host.mjs", import.meta.url).href;
  const ai = "@earendil-works/pi-ai";
  writeFileSync(
    fakeNpm,
    `import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const [subcommand] = process.argv.slice(2);
const cwd = process.cwd();
if (subcommand === "ci" && !process.argv.includes("--dry-run")) {
  for (const pkg of [${JSON.stringify(codingAgent)}, ${JSON.stringify(ai)}, "typebox"]) {
    const dir = join(cwd, "node_modules", pkg);
    mkdirSync(join(dir, "dist"), { recursive: true });
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ name: pkg, version: "9.8.7", bin: { pi: "dist/cli.js" } }),
    );
    writeFileSync(join(dir, "dist/index.js"), "");
    writeFileSync(join(dir, "dist/cli.js"), "");
  }
  const lockPath = join(cwd, "package-lock.json");
  const lock = JSON.parse(readFileSync(lockPath, "utf8"));
  lock.packages[${JSON.stringify(`node_modules/${codingAgent}`)}].integrity = "sha512-fixture";
  writeFileSync(lockPath, JSON.stringify(lock));
  process.exit(0);
}
if (subcommand === "ci") {
  process.exit(0);
}
if (subcommand === "ls") {
  process.stdout.write(
    JSON.stringify({
      dependencies: {
        ${JSON.stringify(codingAgent)}: { version: "9.8.7" },
        ${JSON.stringify(ai)}: { version: "9.8.7" },
      },
    }),
  );
  process.exit(0);
}
if (subcommand === "install") {
  process.once("SIGTERM", () => {
    globalThis.setTimeout(() => {
      try {
        writeFileSync(join(cwd, "child-finished"), "ok");
        writeFileSync(${JSON.stringify(exited)}, "ok");
      } catch (error) {
        writeFileSync(${JSON.stringify(exited)}, String(error));
      }
      process.exit(0);
    }, 40);
  });
  writeFileSync(${JSON.stringify(ready)}, cwd);
  globalThis.setTimeout(() => process.exit(1), 10_000);
}
`,
  );
  writeFileSync(
    preload,
    `import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { officialHost } from ${JSON.stringify(officialHostUrl)};
globalThis.fetch = officialHost("9.8.7");
const { execFile, spawnSync } = childProcess;
const { mkdtempSync } = fs;
childProcess.execFile = (command, args, ...rest) =>
  command === "npm"
    ? execFile(process.execPath, [${JSON.stringify(fakeNpm)}, ...args], ...rest)
    : execFile(command, args, ...rest);
childProcess.spawnSync = (command, args, ...rest) =>
  command === "npm"
    ? spawnSync(process.execPath, [${JSON.stringify(fakeNpm)}, ...args], ...rest)
    : spawnSync(command, args, ...rest);
fs.mkdtempSync = (prefix, options) => {
  const root = mkdtempSync(prefix, options);
  fs.writeFileSync(${JSON.stringify(receipt)}, root);
  return root;
};
syncBuiltinESMExports();
`,
  );
  const output = join(f.root, "prepared-interrupted");
  const childEnv = { ...process.env };
  delete childEnv["GH_TOKEN"];
  delete childEnv["PI_OFFICIAL_INSTALLER_CACHE"];
  delete childEnv["PI_OFFICIAL_INSTALLER_SHA256"];
  const child = spawn(
    process.execPath,
    [
      "--import",
      preload,
      cliPath,
      "prepare",
      "--repository",
      f.repository,
      "--source",
      f.source,
      "--source-ref",
      f.ref,
      "--release-source",
      f.ref,
      "--fork",
      f.fork,
      "--official-version",
      "9.8.7",
      "--output",
      output,
    ],
    {
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderr += string(chunk);
  });
  const closed = once(child, "close");
  t.after(async () => {
    child.kill("SIGKILL");
    await closed;
  });
  const deadline = Date.now() + 10_000;
  while (!existsSync(ready) && child.exitCode === null && Date.now() < deadline) {
    await setTimeout(10);
  }
  assert.ok(existsSync(ready), `npm install did not start: ${stderr}`);
  const isolatedRoot = readFileSync(receipt, "utf8");
  assert.ok(existsSync(isolatedRoot));
  const developmentDir = readFileSync(ready, "utf8");
  assert.match(readFileSync(join(developmentDir, "package.json"), "utf8"), /file:/);
  assert.ok(child.kill("SIGTERM"));
  assert.deepEqual(await closed, [128 + osConstants.signals.SIGTERM, null], stderr);
  assert.equal(existsSync(exited), true, "live child did not finish before parent exited");
  assert.equal(readFileSync(exited, "utf8"), "ok", "child saw ENOENT writing inside isolated root");
  assert.equal(existsSync(isolatedRoot), false, "isolated root was not cleaned up");
  assert.equal(existsSync(output), false, "interrupted prepare must not create output");
  assert.doesNotMatch(stderr, /ENOENT/);
});
