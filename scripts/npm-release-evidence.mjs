import assert from "node:assert/strict";
import { hash as digestBytes } from "node:crypto";
import { cpSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { gzipSync } from "node:zlib";
import {
  isRecord,
  readObject,
  readRecord,
  present,
  records,
  run,
  sha256,
  string,
  writeJson,
} from "./common.mjs";
import { verifyForkArtifact } from "./hosts.mjs";
import { pluginFiles } from "./npm-package.mjs";
import {
  identity as assertIdentity,
  parseReleaseMarker,
  versionParts,
} from "./npm-release-core.mjs";

/** @typedef {ReturnType<typeof import("./npm-release-core.mjs").githubRelease>} Release */
/** @typedef {(args:string[], options?:import("./common.mjs").RunOptions)=>string} Gh */

const sha40 = /^[a-f0-9]{40}$/;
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
  const runId = process.env.GITHUB_RUN_ID ?? "";
  const runAttempt = process.env.GITHUB_RUN_ATTEMPT ?? "";
  assert.match(runId, positiveInt, "Missing GitHub run identity");
  assert.match(runAttempt, positiveInt, "Missing GitHub run attempt");
  return { runId, runAttempt };
}

/** @param {unknown} value @param {string} [message] */
function validateReleaseFilename(value, message = "Invalid release filename") {
  const filename = string(value, message);
  assert.ok(
    filename !== "" &&
      basename(filename) === filename &&
      filename.endsWith(".tgz") &&
      !filename.startsWith("-") &&
      !filename.startsWith(".") &&
      !/[/\\*?[\]\x00-\x1f\x7f]/.test(filename) &&
      filename !== "release.json" &&
      filename !== "release-notes.md",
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
  return relative;
}

/** @param {string} path */
function validateExtractPath(path) {
  assert.ok(
    !/[*?[\]\\]/.test(path) && !path.split("/").includes(".."),
    `Unsafe archive extraction path: ${path}`,
  );
}

/** @param {string} rootDir @param {readonly string[]} members @returns {Buffer} */
export function deterministicTgz(rootDir, members) {
  const uniqueSorted = [...new Set(members)].sort((a, b) => {
    if (a < b) {
      return -1;
    }
    return a > b ? 1 : 0;
  });
  /** @type {Buffer[]} */
  const chunks = [];
  for (const member of uniqueSorted) {
    const content = readFileSync(join(rootDir, member));
    assert.ok(content.length < 0o100000000000, `Archive member exceeds ustar size: ${member}`);
    const header = Buffer.alloc(512);
    let name = member;
    let prefix = "";
    if (Buffer.byteLength(member, "utf8") > 100) {
      const split = member.lastIndexOf("/", 155);
      assert.ok(split > 0, `Archive path too long: ${member}`);
      prefix = member.slice(0, split);
      name = member.slice(split + 1);
      assert.ok(
        Buffer.byteLength(prefix, "utf8") <= 155 && Buffer.byteLength(name, "utf8") <= 100,
        `Archive path too long: ${member}`,
      );
    }
    header.write(name, 0, 100, "utf8");
    header.write("0000644\0", 100, 8, "ascii");
    header.write("0000000\0", 108, 8, "ascii");
    header.write("0000000\0", 116, 8, "ascii");
    header.write(`${content.length.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
    header.write("00000000000\0", 136, 12, "ascii");
    header.fill(0x20, 148, 156);
    header.write("0", 156, 1, "ascii");
    header.write("ustar\0", 257, 6, "ascii");
    header.write("00", 263, 2, "ascii");
    if (prefix !== "") {
      header.write(prefix, 345, 155, "utf8");
    }
    let checksum = 0;
    for (const byte of header) {
      checksum += byte;
    }
    header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
    chunks.push(header, content);
    const remainder = content.length % 512;
    if (remainder !== 0) {
      chunks.push(Buffer.alloc(512 - remainder));
    }
  }
  chunks.push(Buffer.alloc(1024));
  const compressed = gzipSync(Buffer.concat(chunks));
  compressed.writeUInt32LE(0, 4);
  compressed[9] = 0x03;
  return compressed;
}

/** @param {string} tarball @param {NodeJS.ProcessEnv} [env] */
export function packedManifest(tarball, env) {
  const options = { cwd: dirname(tarball), ...(env ? { env } : {}), quiet: true };
  const archive = `./${basename(tarball)}`;
  const rawEntries = run("tar", ["-tf", archive], options)
    .split(/\r?\n/)
    .filter((line) => line !== "");
  const seen = new Set();
  /** @type {string[]} */
  const entries = [];
  for (const entry of rawEntries) {
    const relative = validateArchiveEntry(entry);
    const normalized = relative
      .split("/")
      .filter((segment) => segment !== "" && segment !== ".")
      .join("/");
    assert.ok(!seen.has(normalized), `Duplicate archive entry: ${entry}`);
    seen.add(normalized);
    if (relative !== "" && !relative.endsWith("/")) {
      entries.push(relative);
    }
  }
  /** @param {string} path */
  const extract = (path) => {
    validateExtractPath(path);
    return readRecord(JSON.parse(run("tar", ["-xOf", archive, `package/${path}`], options)));
  };
  const manifest = extract("package.json");
  const plugins = pluginFiles(manifest, () => entries);
  for (const file of plugins) {
    const plugin = extract(file);
    if (typeof plugin.version === "string") {
      assert.equal(plugin.version, manifest.version, `${file} version differs from package.json`);
    }
  }
  return manifest;
}

/** @param {string} source @param {string} version */
export function releaseNotes(source, version) {
  const lines = readFileSync(join(source, "CHANGELOG.md"), "utf8").split(/\r?\n/);
  const heading = new RegExp(`^##\\s+\\[?v?${version.replaceAll(".", "\\.")}\\]?(?:\\s|$)`);
  const starts = lines.flatMap((line, index) => (heading.test(line) ? [index] : []));
  const [start] = starts;
  assert.ok(
    starts.length === 1 && start !== undefined,
    `CHANGELOG.md needs one versioned section for ${version}, not just Unreleased`,
  );
  const end = lines.findIndex((line, index) => index > start && /^##\s/.test(line));
  const notes = lines
    .slice(start + 1, end === -1 ? undefined : end)
    .join("\n")
    .trim();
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
  const startedAt = string(job.started_at, "Release qualification has no execution timestamps");
  const completedAt = string(job.completed_at, "Release qualification has no execution timestamps");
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
  const totalCounts = pages.map((page) => page.total_count).filter((count) => count !== undefined);
  if (totalCounts.length === 0) {
    return;
  }
  assert.ok(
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

/** @param {Record<string,unknown>} candidate @param {string|undefined} expected @param {boolean} legacy */
function verifyReleaseSource(candidate, expected, legacy) {
  if (!legacy || candidate.releaseSource !== undefined) {
    const releaseSource = string(
      candidate.releaseSource,
      "Artifact is missing a valid release source",
    );
    assert.match(releaseSource, sha40, "Artifact has an invalid release source");
    if (present(expected)) {
      assert.match(expected, sha40, "Invalid --release-source");
    }
    assert.equal(releaseSource, expected, "Artifact came from a different release source");
    return releaseSource;
  }
  if (present(expected)) {
    assert.match(expected, sha40, "Invalid --release-source");
  }
  return;
}

/** Bind artifact checks to one caller, its owned channel and the frozen workflow inputs.
 * @param {string} repository
 * @param {import("./common.mjs").FleetEntry|undefined} entry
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
    assert.match(ref, sha40);
    assert.equal(
      run("git", ["status", "--porcelain"], { cwd: source, quiet: true }).trim(),
      "",
      "Release source must be a clean commit",
    );
    if (values["source-ref"] !== undefined) {
      assert.match(values["source-ref"], sha40, "Invalid --source-ref");
      assert.ok(ref === values["source-ref"], "Release source changed");
    }
    return { manifest, ref };
  }

  /** @param {string} directory @param {NodeJS.ProcessEnv} [env] */
  function verifyArtifact(directory, env, currentHosts = true, legacy = false) {
    const releaseBytes = readFileSync(join(directory, "release.json"));
    const releaseSha256 = digestBytes("sha256", releaseBytes, "hex");
    const candidate = readRecord(JSON.parse(releaseBytes.toString("utf8")));
    assert.equal(candidate.repository, repository);
    assert.equal(candidate.name, entry?.npmPackage);
    versionParts(candidate.version);
    const source = string(candidate.source);
    assert.match(source, sha40);
    if (present(values["source-ref"])) {
      assert.match(values["source-ref"], sha40, "Invalid --source-ref");
    }
    assert.equal(
      candidate.source,
      values["source-ref"],
      "Artifact came from a different source commit",
    );
    const releaseSource = verifyReleaseSource(candidate, values["release-source"], legacy);
    const filename = validateReleaseFilename(candidate.filename, "Invalid release filename");
    const tarball = join(directory, filename);
    assert.ok(lstatSync(tarball).isFile(), "Release tarball must be a regular file");
    const tarballBytes = readFileSync(tarball);
    assert.equal(
      digestBytes("sha256", tarballBytes, "hex"),
      candidate.sha256,
      "Release tarball checksum changed",
    );
    assert.equal(
      `sha512-${digestBytes("sha512", tarballBytes, "base64")}`,
      candidate.integrity,
      "Release tarball integrity changed",
    );
    const manifest = packedManifest(tarball, env);
    identity(manifest);
    assert.ok(
      manifest.version === candidate.version,
      `Packed version ${string(manifest.version)} differs from the candidate ${string(candidate.version)}`,
    );
    const notes = string(candidate.notes);
    assert.ok(
      notes.trim() !== "" && notes === notes.trim(),
      "Release notes are empty or untrimmed",
    );
    assert.ok(
      readFileSync(join(directory, "release-notes.md"), "utf8").trim() === notes,
      "Release notes differ from the candidate",
    );
    const hosts = readRecord(candidate.hosts);
    verifyHosts(hosts, currentHosts, legacy);
    return {
      name: string(candidate.name),
      version: string(candidate.version),
      source,
      releaseSource,
      filename,
      sha256: string(candidate.sha256),
      integrity: string(candidate.integrity),
      notes,
      releaseSha256,
      releaseBytes,
      fork: readRecord(readRecord(hosts.fork).provenance),
    };
  }
  /** @param {Record<string,unknown>} hosts @param {boolean} currentHosts @param {boolean} legacy */
  function verifyHosts(hosts, currentHosts, legacy) {
    for (const flavor of ["official", "fork"]) {
      const host = readRecord(hosts[flavor] ?? {});
      assert.equal(host.flavor, flavor, `Missing ${flavor} artifact verification`);
      if (!legacy) {
        verifyObservation(flavor, host);
      }
    }
    /** @param {string} flavor @param {Record<string,unknown>} host */
    function verifyObservation(flavor, host) {
      for (const key of ["indexSha256", "cliSha256", "runtimeLockSha256", "runtimeGraphSha256"]) {
        assert.match(string(host[key] ?? ""), /^[a-f0-9]{64}$/, `Missing ${flavor} ${key}`);
      }
      const cohort = isRecord(host.cohort) ? Object.entries(host.cohort) : [];
      const typebox = isRecord(host.companions) ? host.companions.typebox : undefined;
      assert.ok(
        cohort.length > 0 &&
          cohort.every(
            ([pkg, version]) => pkg !== "" && typeof version === "string" && version !== "",
          ) &&
          typeof typebox === "string" &&
          typebox !== "" &&
          isRecord(host.provenance),
        `Missing ${flavor} host identity`,
      );
      for (const key of ["version", "indexSha256", "cliSha256"]) {
        assert.ok(
          readRecord(host.observation ?? {})[key] === host[key],
          `${flavor} consumer used a different ${key}`,
        );
      }
    }
    const official = readRecord(hosts.official);
    const fork = readRecord(readRecord(hosts.fork).provenance ?? {});
    assertOfficialVersion(official.version, "Missing exact official host identity");
    assert.match(string(fork.ref ?? ""), sha40, "Missing exact fork host identity");
    if (!legacy) {
      assert.ok(
        readRecord(official.provenance).version === official.version,
        "Official host provenance differs",
      );
      assert.ok(
        isDeepStrictEqual(readRecord(official.provenance).cohort, official.cohort),
        "Official host cohort differs",
      );
    }
    if (currentHosts) {
      verifySelectedHosts(official, fork);
    }
  }
  /** @param {Record<string,unknown>} official @param {Record<string,unknown>} fork */
  function verifySelectedHosts(official, fork) {
    if (present(values["official-version"])) {
      assert.equal(
        official.version,
        values["official-version"],
        "Official artifact differs from this run's resolved host",
      );
    }
    if (present(values["fork-ref"])) {
      assert.equal(
        fork.ref,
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
      process.env.GITHUB_REPOSITORY,
      repository,
      "Caller repository differs from GITHUB_REPOSITORY",
    );
    assert.ok(
      present(values.artifact) &&
        present(values.fork) &&
        present(values.output) &&
        present(values["source-ref"]) &&
        present(values["release-source"]),
      "qualify requires --artifact, --fork, --output, --source-ref and --release-source",
    );
    assert.match(values["source-ref"], sha40, "qualify requires exact --source-ref");
    assert.match(values["release-source"], sha40, "qualify requires exact --release-source");
    assertOfficialVersion(values["official-version"], "qualify requires exact --official-version");
    assert.match(values["fork-ref"] ?? "", sha40, "qualify requires exact --fork-ref");
    const { runId, runAttempt } = assertRunIdentity();
    const directory = resolve(values.artifact);
    const candidate = verifyArtifact(directory, env);
    assert.equal(
      process.env.GITHUB_SHA,
      candidate.source,
      "Caller commit differs from the verified artifact",
    );
    verifyFork(resolve(values.fork), candidate);
    const destination = resolve(values.output);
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
    const receipt = readObject(path);
    assert.equal(receipt.schema, 1, "Unexpected release qualification schema");
    assert.equal(
      receipt.head,
      candidate.source,
      "Qualification came from a different source commit",
    );
    assert.equal(
      receipt.run_id,
      process.env.GITHUB_RUN_ID,
      "Qualification came from a different workflow run",
    );
    assert.match(
      string(receipt.run_attempt ?? ""),
      positiveInt,
      "Qualification has no run attempt",
    );
    assert.ok(
      BigInt(string(receipt.run_attempt)) <= BigInt(string(process.env.GITHUB_RUN_ATTEMPT)),
      "Qualification came from a later run attempt",
    );
    assert.equal(receipt.sha256, candidate.sha256, "Qualification tested a different tarball");
    assert.equal(
      receipt.release_sha256,
      candidate.releaseSha256,
      "Qualification tested different host identities",
    );

    /** @param {string} attempt */
    function gate(attempt) {
      const pages = records(
        JSON.parse(
          gh([
            "api",
            `repos/${repository}/actions/runs/${string(process.env.GITHUB_RUN_ID)}/attempts/${attempt}/jobs?per_page=100`,
            "--paginate",
            "--slurp",
          ]),
        ),
      );
      const allJobs = pages.flatMap((page) => records(page.jobs));
      assertJobsTotalCount(pages, allJobs.length);
      const jobs = allJobs.filter((job) => job.name === "Release qualification");
      assert.equal(jobs.length, 1, "Expected one Release qualification job in the workflow run");
      const [job] = jobs;
      assert.ok(job);
      assert.equal(
        String(job.run_id),
        process.env.GITHUB_RUN_ID,
        "Qualification job came from a different run",
      );
      assert.ok(
        String(job.run_attempt) === attempt,
        "Qualification job came from a different attempt",
      );
      assert.equal(
        job.head_sha,
        candidate.source,
        "Qualification job came from a different source commit",
      );
      assert.equal(job.status, "completed", "Release qualification has not completed");
      assert.equal(job.conclusion, "success", "Release qualification did not succeed");
      assertJobTimestamps(job);
      return job;
    }
    const current = gate(string(process.env.GITHUB_RUN_ATTEMPT));
    if (receipt.run_attempt !== process.env.GITHUB_RUN_ATTEMPT) {
      const original = gate(string(receipt.run_attempt));
      assert.ok(
        current.started_at === original.started_at &&
          current.completed_at === original.completed_at &&
          current.runner_id === original.runner_id &&
          current.runner_name === original.runner_name,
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
      /^verification-\d+-\d+\.json$/.test(string(asset.name)),
    );
    for (const receipt of receipts) {
      assert.ok(
        typeof receipt.id === "number" && Number.isSafeInteger(receipt.id) && receipt.id > 0,
        "Invalid GitHub release receipt asset id",
      );
      const directory = join(root, `recovery-${String(receipt.id)}`);
      mkdirSync(directory);
      gh([
        "release",
        "download",
        release.tag_name,
        "--repo",
        repository,
        "--pattern",
        string(receipt.name),
        "--dir",
        directory,
      ]);
      const receiptPath = join(directory, string(receipt.name));
      assert.equal(
        receipt.digest,
        `sha256:${sha256(receiptPath)}`,
        "Saved release receipt checksum differs from GitHub",
      );
      const saved = readObject(receiptPath);
      if (
        saved.repository !== repository ||
        saved.name !== prepared.name ||
        saved.version !== prepared.version ||
        saved.source !== prepared.source ||
        (saved.releaseSource !== undefined && saved.releaseSource !== prepared.releaseSource) ||
        !ownsRelease(release, saved.source, string(saved.integrity))
      ) {
        continue;
      }
      const filename = validateReleaseFilename(saved.filename, "Invalid saved tarball name");
      const tarball = release.assets.find((asset) => asset.name === filename);
      assert.ok(tarball, "Saved release candidate tarball is missing");
      gh([
        "release",
        "download",
        release.tag_name,
        "--repo",
        repository,
        "--pattern",
        filename,
        "--dir",
        directory,
      ]);
      const tarballPath = join(directory, filename);
      assert.ok(lstatSync(tarballPath).isFile(), "Saved release tarball must be a regular file");
      assert.equal(
        tarball.digest,
        `sha256:${sha256(tarballPath)}`,
        "Saved release tarball checksum differs from GitHub",
      );
      cpSync(receiptPath, join(directory, "release.json"));
      writeFileSync(join(directory, "release-notes.md"), `${string(saved.notes)}\n`);
      const candidate = verifyArtifact(directory, env, false, true);
      console.log(
        `Recovered the originally verified ${candidate.name}@${candidate.version} tarball from its draft release`,
      );
      return { candidate, directory };
    }
    return null;
  }

  function publicationInputs() {
    assert.equal(process.env.GITHUB_ACTIONS, "true", "Publication only runs in GitHub Actions");
    assert.equal(process.env.GITHUB_REF, "refs/heads/main", "Publication only runs from main");
    assert.equal(
      process.env.GITHUB_REPOSITORY,
      repository,
      "Caller repository differs from GITHUB_REPOSITORY",
    );
    assert.equal(
      process.env.GITHUB_WORKFLOW_REF,
      `${repository}/.github/workflows/npm-release.yml@refs/heads/main`,
      "Unexpected trusted publisher caller",
    );
    assert.ok(
      entry?.releaseQualification !== true || present(values.qualification),
      `${repository} requires its package-specific exact-candidate release qualification before automatic publication`,
    );
    assert.ok(
      present(process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN) &&
        present(process.env.ACTIONS_ID_TOKEN_REQUEST_URL),
      "OIDC permission is missing",
    );
    assertRunIdentity();
    assert.ok(
      present(values.artifact) &&
        present(values.fork) &&
        present(values["source-ref"]) &&
        present(values["release-source"]),
      "publish requires --artifact, --fork, --source-ref and --release-source",
    );
    assert.match(values["source-ref"], sha40, "publish requires exact --source-ref");
    assert.match(values["release-source"], sha40, "publish requires exact --release-source");
    assertOfficialVersion(
      values["official-version"],
      "publish requires exact --official-version from this run's planner",
    );
    assert.match(
      values["fork-ref"] ?? "",
      sha40,
      "publish requires exact --fork-ref from this run's planner",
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
