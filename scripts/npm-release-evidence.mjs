import assert from "node:assert/strict";
import { cpSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, posix, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { readObject, sha256, sha256Hex, sha512Sri, writeJson } from "./json-io.mjs";
import { run } from "./process.mjs";
import { FULL_SHA_PATTERN, isRecord, present, readRecord, records, string } from "./validation.mjs";
import { verifyForkArtifact } from "./hosts.mjs";
import { pluginFiles } from "./npm-package.mjs";
import {
  identity as assertIdentity,
  parseReleaseMarker,
  versionParts,
} from "./npm-release-core.mjs";
import {
  changelogHeadings,
  changelogSection,
  versionHeadingPattern,
} from "./npm-version-files.mjs";

/** @typedef {ReturnType<typeof import("./npm-release-core.mjs").githubRelease>} Release */
/** @typedef {(args:string[], options?:import("./process.mjs").RunOptions)=>string} Gh */

const positiveInt = /^[1-9]\d*$/;
const isoTimestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

/** @param {unknown} value @param {string} message */
function assertOfficialVersion(value, message) {
  try {
    versionParts(value);
  } catch {
    assert.fail(message);
  }
}

function assertRunIdentity() {
  const runId = process.env["GITHUB_RUN_ID"] ?? "";
  const runAttempt = process.env["GITHUB_RUN_ATTEMPT"] ?? "";
  assert.match(runId, positiveInt, "Missing GitHub run identity");
  assert.match(runAttempt, positiveInt, "Missing GitHub run attempt");
  return { runId, runAttempt };
}

/** @param {unknown} value @param {string} [message] */
function validateReleaseFilename(value, message = "Invalid release filename") {
  const filename = string(value, message);
  assert.ok(
    basename(filename) === filename &&
      filename.endsWith(".tgz") &&
      !filename.startsWith("-") &&
      !filename.startsWith(".") &&
      !/[/\\*?[\]\x00-\x1f\x7f]/.test(filename),
    message,
  );
  return filename;
}

/** @param {string} entry */
function validateArchiveEntry(entry) {
  assert.ok(entry.startsWith("package/"), `Unexpected archive entry outside package/: ${entry}`);
  const relative = entry.slice("package/".length);
  const segments = relative.split("/");
  assert.ok(!segments.includes(".."), `Archive entry contains parent traversal: ${entry}`);
  return segments.filter((segment) => segment !== "" && segment !== ".").join("/");
}

/** @param {string} path */
function validateExtractPath(path) {
  assert.ok(
    !/[*?[\]\\]/.test(path) && !path.split("/").includes(".."),
    `Unsafe archive extraction path: ${path}`,
  );
}

/** @param {string} member */
function validateDeterministicMember(member) {
  assert.ok(
    member !== "" &&
      !isAbsolute(member) &&
      !member.startsWith("-") &&
      !member.split("/").includes("..") &&
      !/[\\\x00-\x1f\x7f]/.test(member),
    `Unsafe archive member path: ${member}`,
  );
}

/** @param {string} path @param {string} message */
function assertRegularFile(path, message) {
  assert.ok(lstatSync(path).isFile(), message);
}

/** @param {NodeJS.ProcessEnv} [env] */
function withoutTarOptions(env) {
  const next = { ...(env ?? process.env) };
  delete next["TAR_OPTIONS"];
  return next;
}

/** @param {string} rootDir @param {readonly string[]} members @param {string} destination @param {NodeJS.ProcessEnv} env */
export function deterministicTgz(rootDir, members, destination, env) {
  const uniqueSorted = [
    ...new Set(
      members.map((member) => {
        validateDeterministicMember(member);
        return posix.normalize(member);
      }),
    ),
  ].sort((a, b) => {
    if (a < b) {
      return -1;
    }
    return a > b ? 1 : 0;
  });
  assert.ok(uniqueSorted.length > 0, "Archive must include at least one member");
  for (const member of uniqueSorted) {
    assertRegularFile(join(rootDir, member), `Archive member must be a regular file: ${member}`);
  }
  run(
    "tar",
    [
      "--force-local",
      "--format=ustar",
      "--mtime=@0",
      "--owner=0",
      "--group=0",
      "--numeric-owner",
      "--mode=0644",
      "-I",
      "gzip -n",
      "-cf",
      `./${basename(destination)}`,
      "-C",
      rootDir,
      "--",
      ...uniqueSorted,
    ],
    { cwd: dirname(destination), env: withoutTarOptions(env), quiet: true },
  );
}

/** @param {string} tarball @param {NodeJS.ProcessEnv} [env] */
export function packedManifest(tarball, env) {
  const options = { cwd: dirname(tarball), env: withoutTarOptions(env), quiet: true };
  const archive = `./${basename(tarball)}`;
  const rawEntries = run("tar", ["-tf", archive], options)
    .split(/\r?\n/)
    .filter((line) => line !== "");
  /** @type {Map<string, string>} */
  const members = new Map();
  /** @type {string[]} */
  const entries = [];
  for (const entry of rawEntries) {
    const normalized = validateArchiveEntry(entry);
    assert.ok(!members.has(normalized), `Duplicate archive entry: ${entry}`);
    members.set(normalized, entry);
    if (normalized !== "" && !entry.endsWith("/")) {
      entries.push(normalized);
    }
  }
  /** @param {string} path */
  const extract = (path) => {
    validateExtractPath(path);
    const member = members.get(path);
    assert.ok(member !== undefined, `Missing archive entry: package/${path}`);
    return readRecord(JSON.parse(run("tar", ["-xOf", archive, member], options)));
  };
  const manifest = extract("package.json");
  const plugins = pluginFiles(manifest, () => entries);
  for (const file of plugins) {
    const plugin = extract(file);
    if (typeof plugin["version"] === "string") {
      assert.equal(
        plugin["version"],
        manifest["version"],
        `${file} version differs from package.json`,
      );
    }
  }
  return manifest;
}

/** @param {string} source @param {string} version */
export function releaseNotes(source, version) {
  const path = join(source, "CHANGELOG.md");
  assertRegularFile(path, "CHANGELOG.md must be a regular file");
  const text = readFileSync(path, "utf8");
  const headings = changelogHeadings(text);
  const heading = versionHeadingPattern(version);
  assert.ok(
    headings.filter(({ line }) => heading.test(line)).length === 1,
    `CHANGELOG.md needs one versioned section for ${version}, not just Unreleased`,
  );
  const notes = changelogSection(text, headings, heading)?.body.trim() ?? "";
  assert.ok(notes !== "", "Release notes are empty");
  return notes;
}

/** @param {Release} release @param {string} ref @param {string} integrity */
export function ownsRelease(release, ref, integrity) {
  const marker = parseReleaseMarker(release.body);
  return marker !== undefined && marker.source === ref && marker.integrity === integrity;
}

/** @param {Record<string,unknown>} job */
function assertJobTimestamps(job) {
  const startedAt = string(job["started_at"], "Release qualification has no execution timestamps");
  const completedAt = string(
    job["completed_at"],
    "Release qualification has no execution timestamps",
  );
  const startedMs = Date.parse(startedAt);
  const completedMs = Date.parse(completedAt);
  assert.ok(
    isoTimestamp.test(startedAt) &&
      isoTimestamp.test(completedAt) &&
      Number.isFinite(startedMs) &&
      Number.isFinite(completedMs) &&
      completedMs >= startedMs,
    "Release qualification has invalid execution timestamps",
  );
}

/** @param {Record<string,unknown>[]} pages @param {number} totalJobs */
function assertJobsTotalCount(pages, totalJobs) {
  const totalCounts = pages.map((page) => page["total_count"]);
  assert.ok(
    pages.length > 0 &&
      totalCounts.every(
        (count) => typeof count === "number" && Number.isSafeInteger(count) && count >= 0,
      ),
    "Invalid workflow jobs total_count",
  );
  assert.ok(
    totalCounts.every((count) => count === totalJobs),
    "Paginated workflow jobs count does not match total_count",
  );
}

/** @param {Record<string,unknown>} candidate @param {string|undefined} expected */
function verifyReleaseSource(candidate, expected) {
  if (expected !== undefined) {
    assert.match(expected, FULL_SHA_PATTERN, "Invalid --release-source");
  }
  const releaseSource = string(
    candidate["releaseSource"],
    "Artifact is missing a valid release source",
  );
  assert.match(releaseSource, FULL_SHA_PATTERN, "Artifact has an invalid release source");
  assert.equal(releaseSource, expected, "Artifact came from a different release source");
  return releaseSource;
}

/** Bind artifact checks to one caller, its owned channel and the frozen workflow inputs.
 * @param {string} repository
 * @param {import("./fleet.mjs").FleetEntry|undefined} entry
 * @param {{qualification?:string,artifact?:string,fork?:string,output?:string,"source-ref"?:string,"release-source"?:string,"official-version"?:string,"fork-ref"?:string}} values
 */
export function releaseEvidence(repository, entry, values) {
  /** @typedef {ReturnType<typeof verifyArtifact>} Candidate */
  /** @param {unknown} manifest */
  const identity = (manifest) => assertIdentity(entry, repository, readRecord(manifest));
  /** @param {string} source */
  function sourceIdentity(source) {
    const manifest = identity(readObject(join(source, "package.json")));
    const ref = run("git", ["rev-parse", "HEAD"], { cwd: source, quiet: true }).trim();
    assert.match(ref, FULL_SHA_PATTERN);
    assert.equal(
      run("git", ["status", "--porcelain"], { cwd: source, quiet: true }).trim(),
      "",
      "Release source must be a clean commit",
    );
    if (values["source-ref"] !== undefined) {
      assert.match(values["source-ref"], FULL_SHA_PATTERN, "Invalid --source-ref");
      assert.ok(ref === values["source-ref"], "Release source changed");
    }
    return { manifest, ref };
  }

  /** @param {string} directory @param {NodeJS.ProcessEnv} [env] */
  function verifyArtifact(directory, env, currentHosts = true) {
    const releasePath = join(directory, "release.json");
    assertRegularFile(releasePath, "Release receipt must be a regular file");
    const releaseBytes = readFileSync(releasePath);
    const releaseSha256 = sha256Hex(releaseBytes);
    const candidate = readRecord(JSON.parse(releaseBytes.toString("utf8")));
    assert.equal(candidate["repository"], repository);
    assert.equal(candidate["name"], entry?.npmPackage);
    versionParts(candidate["version"]);
    const source = string(candidate["source"]);
    assert.match(source, FULL_SHA_PATTERN);
    if (values["source-ref"] !== undefined) {
      assert.match(values["source-ref"], FULL_SHA_PATTERN, "Invalid --source-ref");
    }
    assert.equal(
      candidate["source"],
      values["source-ref"],
      "Artifact came from a different source commit",
    );
    const releaseSource = verifyReleaseSource(candidate, values["release-source"]);
    const filename = validateReleaseFilename(candidate["filename"], "Invalid release filename");
    const tarball = join(directory, filename);
    assertRegularFile(tarball, "Release tarball must be a regular file");
    const tarballBytes = readFileSync(tarball);
    assert.equal(sha256Hex(tarballBytes), candidate["sha256"], "Release tarball checksum changed");
    assert.equal(
      sha512Sri(tarballBytes),
      candidate["integrity"],
      "Release tarball integrity changed",
    );
    const manifest = packedManifest(tarball, env);
    identity(manifest);
    assert.ok(
      manifest["version"] === candidate["version"],
      `Packed version ${string(manifest["version"])} differs from the candidate ${string(candidate["version"])}`,
    );
    const notes = string(candidate["notes"]);
    assert.ok(
      notes.trim() !== "" && notes === notes.trim(),
      "Release notes are empty or untrimmed",
    );
    const notesPath = join(directory, "release-notes.md");
    assertRegularFile(notesPath, "Release notes must be a regular file");
    assert.ok(
      readFileSync(notesPath, "utf8").trim() === notes,
      "Release notes differ from the candidate",
    );
    const hosts = readRecord(candidate["hosts"]);
    verifyHosts(hosts, currentHosts);
    return {
      name: string(candidate["name"]),
      version: string(candidate["version"]),
      source,
      releaseSource,
      filename,
      sha256: string(candidate["sha256"]),
      integrity: string(candidate["integrity"]),
      notes,
      releaseSha256,
      releaseBytes,
      fork: readRecord(readRecord(hosts["fork"])["provenance"]),
    };
  }
  /** @param {Record<string,unknown>} hosts @param {boolean} currentHosts */
  function verifyHosts(hosts, currentHosts) {
    for (const flavor of ["official", "fork"]) {
      const host = readRecord(hosts[flavor] ?? {});
      assert.equal(host["flavor"], flavor, `Missing ${flavor} artifact verification`);
      verifyObservation(flavor, host);
    }
    /** @param {string} flavor @param {Record<string,unknown>} host */
    function verifyObservation(flavor, host) {
      assert.ok(present(host["version"]), `Missing ${flavor} host version`);
      for (const key of ["indexSha256", "cliSha256", "runtimeLockSha256", "runtimeGraphSha256"]) {
        assert.match(string(host[key] ?? ""), /^[a-f0-9]{64}$/, `Missing ${flavor} ${key}`);
      }
      const cohort = isRecord(host["cohort"]) ? Object.entries(host["cohort"]) : [];
      const typebox = isRecord(host["companions"]) ? host["companions"]["typebox"] : undefined;
      assert.ok(
        cohort.length > 0 &&
          cohort.every(
            ([pkg, version]) => pkg !== "" && typeof version === "string" && version !== "",
          ) &&
          typeof typebox === "string" &&
          typebox !== "" &&
          isRecord(host["provenance"]),
        `Missing ${flavor} host identity`,
      );
      for (const key of ["version", "indexSha256", "cliSha256"]) {
        assert.ok(
          readRecord(host["observation"] ?? {})[key] === host[key],
          `${flavor} consumer used a different ${key}`,
        );
      }
    }
    const official = readRecord(hosts["official"]);
    const fork = readRecord(readRecord(hosts["fork"])["provenance"] ?? {});
    assertOfficialVersion(official["version"], "Missing exact official host identity");
    assert.match(string(fork["ref"] ?? ""), FULL_SHA_PATTERN, "Missing exact fork host identity");
    assert.ok(
      readRecord(official["provenance"])["version"] === official["version"],
      "Official host provenance differs",
    );
    assert.ok(
      isDeepStrictEqual(readRecord(official["provenance"])["cohort"], official["cohort"]),
      "Official host cohort differs",
    );
    if (currentHosts) {
      verifySelectedHosts(official, fork);
    }
  }
  /** @param {Record<string,unknown>} official @param {Record<string,unknown>} fork */
  function verifySelectedHosts(official, fork) {
    if (values["official-version"] !== undefined) {
      assert.equal(
        official["version"],
        values["official-version"],
        "Official artifact differs from this run's resolved host",
      );
    }
    if (values["fork-ref"] !== undefined) {
      assert.equal(
        fork["ref"],
        values["fork-ref"],
        "Fork artifact differs from this run's resolved host",
      );
    }
  }

  /** @param {string} directory @param {Candidate} candidate */
  function verifyFork(directory, candidate) {
    const receipt = verifyForkArtifact(directory);
    assert.ok(
      isDeepStrictEqual(receipt, candidate.fork),
      "Fork artifact differs from the qualified host",
    );
    return receipt;
  }

  /** @param {NodeJS.ProcessEnv} [env] */
  function qualify(env) {
    assert.equal(
      process.env["GITHUB_REPOSITORY"],
      repository,
      "Caller repository differs from GITHUB_REPOSITORY",
    );
    const { directory, forkDirectory } = candidateInputs("qualify");
    const destination = resolve(string(values.output));
    const { runId, runAttempt } = assertRunIdentity();
    const candidate = verifyArtifact(directory, env);
    assert.equal(
      process.env["GITHUB_SHA"],
      candidate.source,
      "Caller commit differs from the verified artifact",
    );
    verifyFork(forkDirectory, candidate);
    mkdirSync(destination, { recursive: true });
    writeJson(join(destination, "qualification.json"), {
      schema: 1,
      head: candidate.source,
      run_id: runId,
      run_attempt: runAttempt,
      sha256: candidate.sha256,
      release_sha256: candidate.releaseSha256,
    });
  }

  /** @param {string} path @param {Candidate} candidate @param {Gh} gh */
  function verifyQualification(path, candidate, gh) {
    const { runId, runAttempt } = assertRunIdentity();
    const receipt = readObject(path);
    assert.equal(receipt["schema"], 1, "Unexpected release qualification schema");
    assert.equal(
      receipt["head"],
      candidate.source,
      "Qualification came from a different source commit",
    );
    assert.equal(receipt["run_id"], runId, "Qualification came from a different workflow run");
    assert.match(
      string(receipt["run_attempt"] ?? ""),
      positiveInt,
      "Qualification has no run attempt",
    );
    assert.ok(
      BigInt(string(receipt["run_attempt"])) <= BigInt(runAttempt),
      "Qualification came from a later run attempt",
    );
    assert.equal(receipt["sha256"], candidate.sha256, "Qualification tested a different tarball");
    assert.equal(
      receipt["release_sha256"],
      candidate.releaseSha256,
      "Qualification tested different host identities",
    );

    /** @param {string} attempt */
    function gate(attempt) {
      const pages = records(
        JSON.parse(
          gh([
            "api",
            `repos/${repository}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100`,
            "--paginate",
            "--slurp",
          ]),
        ),
      );
      const allJobs = pages.flatMap((page) => records(page["jobs"]));
      assertJobsTotalCount(pages, allJobs.length);
      const jobs = allJobs.filter((job) => job["name"] === "Release qualification");
      assert.equal(jobs.length, 1, "Expected one Release qualification job in the workflow run");
      const [job] = jobs;
      assert.ok(job);
      assert.ok(String(job["run_id"]) === runId, "Qualification job came from a different run");
      assert.ok(
        String(job["run_attempt"]) === attempt,
        "Qualification job came from a different attempt",
      );
      assert.equal(
        job["head_sha"],
        candidate.source,
        "Qualification job came from a different source commit",
      );
      assert.equal(job["status"], "completed", "Release qualification has not completed");
      assert.equal(job["conclusion"], "success", "Release qualification did not succeed");
      assertJobTimestamps(job);
      return job;
    }
    const current = gate(runAttempt);
    if (receipt["run_attempt"] !== runAttempt) {
      const original = gate(string(receipt["run_attempt"]));
      assert.ok(
        typeof original["runner_id"] === "number" &&
          Number.isSafeInteger(original["runner_id"]) &&
          original["runner_id"] > 0 &&
          typeof original["runner_name"] === "string" &&
          original["runner_name"].trim() !== "",
        "Release qualification job has no runner identity",
      );
      assert.ok(
        current["started_at"] === original["started_at"] &&
          current["completed_at"] === original["completed_at"] &&
          current["runner_id"] === original["runner_id"] &&
          current["runner_name"] === original["runner_name"],
        "Current attempt did not reuse the qualified job",
      );
    }
  }

  /** @param {Release} release @param {{name:string,version:string,source:string,releaseSource:string}} prepared @param {string} root @param {Gh} gh @param {NodeJS.ProcessEnv} env */
  function recoverDraft(release, prepared, root, gh, env) {
    if (!release.draft || release.prerelease) {
      return null;
    }
    const receipts = release.assets.filter((asset) =>
      /^verification-\d+-\d+\.json$/.test(string(asset["name"])),
    );
    /** @param {string} name @param {string} directory */
    function downloadAsset(name, directory) {
      gh([
        "release",
        "download",
        release.tag_name,
        "--repo",
        repository,
        "--pattern",
        name,
        "--dir",
        directory,
      ]);
      return join(directory, name);
    }
    for (const receipt of receipts) {
      assert.ok(
        typeof receipt["id"] === "number" &&
          Number.isSafeInteger(receipt["id"]) &&
          receipt["id"] > 0,
        "Invalid GitHub release receipt asset id",
      );
      const directory = join(root, `recovery-${String(receipt["id"])}`);
      mkdirSync(directory);
      const receiptPath = downloadAsset(string(receipt["name"]), directory);
      assertRegularFile(receiptPath, "Saved release receipt must be a regular file");
      assert.equal(
        receipt["digest"],
        `sha256:${sha256(receiptPath)}`,
        "Saved release receipt checksum differs from GitHub",
      );
      const saved = readObject(receiptPath);
      if (
        saved["repository"] !== repository ||
        saved["name"] !== prepared.name ||
        saved["version"] !== prepared.version ||
        saved["source"] !== prepared.source ||
        saved["releaseSource"] !== prepared.releaseSource ||
        typeof saved["integrity"] !== "string" ||
        !ownsRelease(release, saved["source"], saved["integrity"])
      ) {
        continue;
      }
      const filename = validateReleaseFilename(saved["filename"], "Invalid saved tarball name");
      const tarball = release.assets.find((asset) => asset["name"] === filename);
      assert.ok(tarball, "Saved release candidate tarball is missing");
      const tarballPath = downloadAsset(filename, directory);
      assertRegularFile(tarballPath, "Saved release tarball must be a regular file");
      assert.equal(
        tarball["digest"],
        `sha256:${sha256(tarballPath)}`,
        "Saved release tarball checksum differs from GitHub",
      );
      cpSync(receiptPath, join(directory, "release.json"));
      writeFileSync(join(directory, "release-notes.md"), `${string(saved["notes"])}\n`);
      const candidate = verifyArtifact(directory, env, false);
      console.log(
        `Recovered the originally verified ${candidate.name}@${candidate.version} tarball from its draft release`,
      );
      return { candidate, directory };
    }
    return null;
  }

  function publicationInputs() {
    assert.equal(process.env["GITHUB_ACTIONS"], "true", "Publication only runs in GitHub Actions");
    assert.equal(process.env["GITHUB_REF"], "refs/heads/main", "Publication only runs from main");
    assert.equal(
      process.env["GITHUB_REPOSITORY"],
      repository,
      "Caller repository differs from GITHUB_REPOSITORY",
    );
    assert.equal(
      process.env["GITHUB_WORKFLOW_REF"],
      `${repository}/.github/workflows/npm-release.yml@refs/heads/main`,
      "Unexpected trusted publisher caller",
    );
    assert.ok(
      entry?.releaseQualification !== true || present(values.qualification),
      `${repository} requires its package-specific exact-candidate release qualification before automatic publication`,
    );
    assert.ok(
      present(process.env["ACTIONS_ID_TOKEN_REQUEST_TOKEN"]) &&
        present(process.env["ACTIONS_ID_TOKEN_REQUEST_URL"]),
      "OIDC permission is missing",
    );
    assertRunIdentity();
    return candidateInputs("publish");
  }

  /** @param {"qualify" | "publish"} command */
  function candidateInputs(command) {
    const qualifies = command === "qualify";
    assert.ok(
      present(values.artifact) &&
        present(values.fork) &&
        (!qualifies || present(values.output)) &&
        present(values["source-ref"]) &&
        present(values["release-source"]),
      `${command} requires --artifact, --fork, ${qualifies ? "--output, " : ""}--source-ref and --release-source`,
    );
    const planner = qualifies ? "" : " from this run's planner";
    assert.match(values["source-ref"], FULL_SHA_PATTERN, `${command} requires exact --source-ref`);
    assert.match(
      values["release-source"],
      FULL_SHA_PATTERN,
      `${command} requires exact --release-source`,
    );
    assertOfficialVersion(
      values["official-version"],
      `${command} requires exact --official-version${planner}`,
    );
    assert.match(
      values["fork-ref"] ?? "",
      FULL_SHA_PATTERN,
      `${command} requires exact --fork-ref${planner}`,
    );
    return { directory: resolve(values.artifact), forkDirectory: resolve(values.fork) };
  }

  return {
    sourceIdentity,
    publicationInputs,
    identity,
    verifyArtifact,
    verifyFork,
    verifyQualification,
    recoverDraft,
    qualify,
  };
}
