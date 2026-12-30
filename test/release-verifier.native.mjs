import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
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
import { codingAgent, writeJson } from "../scripts/common.mjs";

const verifier = fileURLToPath(new URL("../scripts/npm-release.mjs", import.meta.url));
const source = "a".repeat(40);
const forkRef = "b".repeat(40);
const officialVersion = "1.4.0";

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
  const packed = spawnSync("tar", ["-czf", "candidate.tgz", "package"], {
    cwd: directory,
    encoding: "utf8",
  });
  assert.equal(packed.status, 0, packed.stderr !== "" ? packed.stderr : packed.error?.message);
  const tarball = join(directory, "candidate.tgz");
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
    sha256: createHash("sha256").update(bytes).digest("hex"),
    integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}`,
    notes: "Native release verifier test.",
    hosts: {
      official: host("official", { version: officialVersion, cohort }),
      fork: host("fork", { ref: forkRef }),
    },
  };
  writeJson(join(directory, "release.json"), candidate);
  writeFileSync(join(directory, "release-notes.md"), `${candidate.notes}\n`);
  return { root, directory, tarball, candidate };
}

/** @param {string} root @param {string} directory @param {string} repository */
function runVerifier(root, directory, repository) {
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
      officialVersion,
      "--fork-ref",
      forkRef,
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
