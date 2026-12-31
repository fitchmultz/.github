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

/** @import { TestContext } from "node:test" */

const verifier = fileURLToPath(new URL("../scripts/npm-release.mjs", import.meta.url));
const source = "a".repeat(40);
const forkRef = "b".repeat(40);
const officialVersion = "1.4.0";

/** @param {string} directory */
function packTarball(directory) {
  const packed = spawnSync("tar", ["-czf", "candidate.tgz", "package"], {
    cwd: directory,
    encoding: "utf8",
  });
  assert.equal(packed.status, 0, packed.stderr !== "" ? packed.stderr : packed.error?.message);
  return join(directory, "candidate.tgz");
}

/** @param {TestContext} t */
function createCandidate(t) {
  const root = mkdtempSync(join(tmpdir(), "npm-release-verifier-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const directory = join(root, "artifact");
  mkdirSync(join(directory, "package"), { recursive: true });
  const manifest = {
    name: "pi-oracle",
    version: "4.0.1",
    repository: { url: "git+https://github.com/fitchmultz/pi-oracle.git" },
  };
  writeJson(join(directory, "package/package.json"), manifest);
  const tarball = packTarball(directory);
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
    notes: "Release verifier test.",
    hosts: {
      official: host("official", { version: officialVersion, cohort }),
      fork: host("fork", { ref: forkRef }),
    },
  };
  writeJson(join(directory, "release.json"), candidate);
  writeFileSync(join(directory, "release-notes.md"), `${candidate.notes}\n`);
  /** @param {string} [official] @param {string} [fork] */
  const verify = (official = officialVersion, fork = forkRef) =>
    spawnSync(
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
        env: { ...process.env, GITHUB_REPOSITORY: candidate.repository },
      },
    );
  return { directory, tarball, candidate, manifest, verify };
}

await test("release verifier accepts a valid retained candidate from an absolute path", (t) => {
  const result = createCandidate(t).verify();
  assert.equal(result.status, 0, result.stderr !== "" ? result.stderr : result.error?.message);
});

await test("release verifier rejects tampered bytes, repacked version drift, and mismatched hosts", (t) => {
  const tampered = createCandidate(t);
  appendFileSync(tampered.tarball, "tampered");
  const tamperedResult = tampered.verify();
  assert.equal(tamperedResult.status, 1);
  assert.match(tamperedResult.stderr, /Release tarball checksum changed/);

  const repacked = createCandidate(t);
  writeJson(join(repacked.directory, "package/package.json"), {
    ...repacked.manifest,
    version: "4.0.2",
  });
  const bytes = readFileSync(packTarball(repacked.directory));
  writeJson(join(repacked.directory, "release.json"), {
    ...repacked.candidate,
    sha256: sha256Hex(bytes),
    integrity: sha512Sri(bytes),
  });
  const repackedResult = repacked.verify();
  assert.equal(repackedResult.status, 1);
  assert.match(repackedResult.stderr, /Packed version 4\.0\.2 differs from the candidate 4\.0\.1/);

  const hostCheck = createCandidate(t);
  for (const [official, fork, reason] of /** @type {const} */ ([
    ["1.4.1", forkRef, /Official artifact differs from this run's resolved host/],
    [officialVersion, "c".repeat(40), /Fork artifact differs from this run's resolved host/],
  ])) {
    const result = hostCheck.verify(official, fork);
    assert.equal(result.status, 1);
    assert.match(result.stderr, reason);
  }
});
