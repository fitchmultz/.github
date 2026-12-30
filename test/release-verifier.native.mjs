import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { sha256Hex, sha512Sri, writeJson } from "../scripts/json-io.mjs";
import { codingAgent } from "../scripts/npm-registry.mjs";

const verifier = fileURLToPath(new URL("../scripts/npm-release.mjs", import.meta.url));
const source = "a".repeat(40);
const forkRef = "b".repeat(40);
const officialVersion = "1.4.0";

/** @param {string} directory */
function packNativeTarball(directory) {
  const packed = spawnSync("tar", ["-czf", "candidate.tgz", "package"], {
    cwd: directory,
    encoding: "utf8",
  });
  assert.equal(packed.status, 0, packed.stderr !== "" ? packed.stderr : packed.error?.message);
  return join(directory, "candidate.tgz");
}

/** @param {import("node:test").TestContext} t */
function createNativeCandidate(t) {
  const root = mkdtempSync(join(tmpdir(), "npm-release-native-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const directory = join(root, "artifact");
  mkdirSync(join(directory, "package"), { recursive: true });
  const manifest = {
    name: "pi-oracle",
    version: "4.0.1",
    repository: { url: "git+https://github.com/fitchmultz/pi-oracle.git" },
  };
  writeJson(join(directory, "package/package.json"), manifest);
  const tarball = packNativeTarball(directory);
  const bytes = readFileSync(tarball);
  const cohort = { [codingAgent]: officialVersion };
  /** @param {string} flavor @param {object} provenance */
  const host = (flavor, provenance) => {
    const observation = {
      version: officialVersion,
      indexSha256: "c".repeat(64),
      cliSha256: "d".repeat(64),
    };
    return {
      flavor,
      ...observation,
      observation,
      runtimeLockSha256: "e".repeat(64),
      runtimeGraphSha256: "f".repeat(64),
      cohort,
      companions: { typebox: "1.0.0" },
      provenance,
    };
  };
  const candidate = {
    repository: "fitchmultz/pi-oracle",
    source,
    releaseSource: source,
    name: manifest.name,
    version: manifest.version,
    filename: "candidate.tgz",
    sha256: sha256Hex(bytes),
    integrity: sha512Sri(bytes),
    notes: "Native release verifier test.",
    hosts: {
      official: host("official", { version: officialVersion, cohort }),
      fork: host("fork", { ref: forkRef }),
    },
  };
  writeJson(join(directory, "release.json"), candidate);
  writeFileSync(join(directory, "release-notes.md"), `${candidate.notes}\n`);
  return { root, directory, tarball, candidate, manifest };
}

/** @param {string} root @param {string} directory @param {string} repository @param {string} [official] @param {string} [fork] */
function runVerifier(root, directory, repository, official = officialVersion, fork = forkRef) {
  return spawnSync(
    process.execPath,
    [
      verifier,
      "verify",
      "--artifact",
      directory,
      "--source-ref",
      source,
      "--release-source",
      source,
      "--official-version",
      official,
      "--fork-ref",
      fork,
    ],
    {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, GITHUB_REPOSITORY: repository },
    },
  );
}

await test("the real release verifier reads a retained candidate from a native absolute path", (t) => {
  const { root, directory, candidate } = createNativeCandidate(t);
  const result = runVerifier(root, directory, candidate.repository);
  assert.equal(result.status, 0, result.stderr !== "" ? result.stderr : result.error?.message);
});

await test("the real release verifier exits nonzero with a diagnostic when an artifact is tampered", (t) => {
  const { root, directory, tarball, candidate } = createNativeCandidate(t);
  appendFileSync(tarball, "tampered");
  const result = runVerifier(root, directory, candidate.repository);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Release tarball checksum changed/);
});

await test("the native verifier rejects a repacked manifest version even when both digests match", (t) => {
  const { root, directory, candidate, manifest } = createNativeCandidate(t);
  writeJson(join(directory, "package/package.json"), { ...manifest, version: "4.0.2" });
  const bytes = readFileSync(packNativeTarball(directory));
  writeJson(join(directory, "release.json"), {
    ...candidate,
    sha256: sha256Hex(bytes),
    integrity: sha512Sri(bytes),
  });
  const result = runVerifier(root, directory, candidate.repository);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Packed version 4\.0\.2 differs from the candidate 4\.0\.1/);
});

await test("the native verifier rejects either mismatched selected host", (t) => {
  const { root, directory, candidate } = createNativeCandidate(t);
  for (const [official, fork, reason] of /** @type {const} */ ([
    ["1.4.1", forkRef, /Official artifact differs from this run's resolved host/],
    [officialVersion, "c".repeat(40), /Fork artifact differs from this run's resolved host/],
  ])) {
    const result = runVerifier(root, directory, candidate.repository, official, fork);
    assert.equal(result.status, 1);
    assert.match(result.stderr, reason);
  }
});
