import assert from "node:assert/strict";
import { hash as digestBytes } from "node:crypto";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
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
import { identity as assertIdentity, versionParts } from "./npm-release-core.mjs";
/** @typedef {ReturnType<typeof import("./npm-release-core.mjs").githubRelease>} Release */
/** @typedef {(args:string[], options?:import("./common.mjs").RunOptions)=>string} Gh */

/** @param {string} tarball @param {NodeJS.ProcessEnv} [env] */
export function packedManifest(tarball, env) {
  const options = { cwd: dirname(tarball), ...(env ? { env } : {}), quiet: true };
  /** @param {string} path */
  const extract = (path) =>
    readRecord(JSON.parse(run("tar", ["-xOf", basename(tarball), `package/${path}`], options)));
  const manifest = extract("package.json");
  const plugins = pluginFiles(manifest, () =>
    run("tar", ["-tf", basename(tarball)], options)
      .split("\n")
      .filter((path) => path.startsWith("package/"))
      .map((path) => path.slice("package/".length)),
  );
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
  const lines = readFileSync(join(source, "CHANGELOG.md"), "utf8").split("\n");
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
  return release.body.includes(`<!-- pi-npm-release: ${ref} ${integrity} -->`);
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
    assert.match(ref, /^[a-f0-9]{40}$/);
    assert.equal(
      run("git", ["status", "--porcelain"], { cwd: source, quiet: true }).trim(),
      "",
      "Release source must be a clean commit",
    );
    if (present(values["source-ref"])) {
      assert.ok(ref === values["source-ref"], "Release source changed");
    }
    return { manifest, ref };
  }

  /** @param {string} directory @param {NodeJS.ProcessEnv} [env] */
  function verifyArtifact(directory, env, currentHosts = true, legacy = false) {
    const candidate = readObject(join(directory, "release.json"));
    assert.equal(candidate.repository, repository);
    assert.equal(candidate.name, entry?.npmPackage);
    versionParts(candidate.version);
    const source = string(candidate.source);
    assert.match(source, /^[a-f0-9]{40}$/);
    assert.equal(
      candidate.source,
      values["source-ref"],
      "Artifact came from a different source commit",
    );
    if (!legacy || candidate.releaseSource !== undefined) {
      assert.equal(
        candidate.releaseSource,
        values["release-source"],
        "Artifact came from a different release source",
      );
    }
    const filename = string(candidate.filename);
    assert.ok(basename(filename) === filename, "Invalid release filename");
    const tarball = join(directory, filename);
    assert.equal(sha256(tarball), candidate.sha256, "Release tarball checksum changed");
    assert.equal(
      `sha512-${digestBytes("sha512", readFileSync(tarball), "base64")}`,
      candidate.integrity,
      "Release tarball integrity changed",
    );
    const manifest = packedManifest(tarball, env);
    identity(manifest);
    assert.ok(
      manifest.version === candidate.version,
      `Packed version ${string(manifest.version)} differs from the candidate ${string(candidate.version)}`,
    );
    assert.equal(readFileSync(join(directory, "release-notes.md"), "utf8").trim(), candidate.notes);
    const hosts = readRecord(candidate.hosts);
    verifyHosts(hosts, currentHosts, legacy);
    return {
      name: string(candidate.name),
      version: string(candidate.version),
      source,
      releaseSource:
        candidate.releaseSource === undefined ? undefined : string(candidate.releaseSource),
      filename,
      sha256: string(candidate.sha256),
      integrity: string(candidate.integrity),
      notes: string(candidate.notes),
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
      assert.ok(
        Object.keys(host.cohort ?? {}).length > 0 &&
          Boolean(readRecord(host.companions ?? {}).typebox) &&
          Boolean(host.provenance),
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
    assert.match(
      string(official.version ?? ""),
      /^\d+\.\d+\.\d+$/,
      "Missing exact official host identity",
    );
    assert.match(string(fork.ref ?? ""), /^[a-f0-9]{40}$/, "Missing exact fork host identity");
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

  function qualify() {
    assert.ok(
      present(values.artifact) &&
        present(values.fork) &&
        present(values.output) &&
        present(values["source-ref"]) &&
        present(values["release-source"]),
      "qualify requires --artifact, --fork, --output, --source-ref and --release-source",
    );
    assert.match(
      values["official-version"] ?? "",
      /^\d+\.\d+\.\d+$/,
      "qualify requires exact --official-version",
    );
    assert.match(values["fork-ref"] ?? "", /^[a-f0-9]{40}$/, "qualify requires exact --fork-ref");
    assert.match(process.env.GITHUB_RUN_ID ?? "", /^[1-9]\d*$/, "Missing GitHub run identity");
    assert.match(process.env.GITHUB_RUN_ATTEMPT ?? "", /^[1-9]\d*$/, "Missing GitHub run attempt");
    const directory = resolve(values.artifact);
    const candidate = verifyArtifact(directory);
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
      run_id: process.env.GITHUB_RUN_ID,
      run_attempt: process.env.GITHUB_RUN_ATTEMPT,
      sha256: candidate.sha256,
      release_sha256: sha256(join(directory, "release.json")),
    });
  }

  /** @param {string} path @param {string} directory @param {Candidate} candidate @param {Gh} gh */
  function verifyQualification(path, directory, candidate, gh) {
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
      /^[1-9]\d*$/,
      "Qualification has no run attempt",
    );
    assert.ok(
      BigInt(string(receipt.run_attempt)) <= BigInt(string(process.env.GITHUB_RUN_ATTEMPT)),
      "Qualification came from a later run attempt",
    );
    assert.equal(receipt.sha256, candidate.sha256, "Qualification tested a different tarball");
    assert.equal(
      receipt.release_sha256,
      sha256(join(directory, "release.json")),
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
      const jobs = pages
        .flatMap((page) => records(page.jobs))
        .filter((job) => job.name === "Release qualification");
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
      assert.ok(
        Boolean(job.started_at) && Boolean(job.completed_at),
        "Release qualification has no execution timestamps",
      );
      return job;
    }
    const current = gate(string(process.env.GITHUB_RUN_ATTEMPT));
    if (receipt.run_attempt !== process.env.GITHUB_RUN_ATTEMPT) {
      const original = gate(string(receipt.run_attempt));
      assert.ok(
        current.started_at === original.started_at,
        "Current attempt did not reuse the qualified job",
      );
      assert.ok(
        current.completed_at === original.completed_at,
        "Current attempt did not reuse the qualified job",
      );
    }
  }

  /** @param {Release} release @param {{name:string,version:string,source:string,releaseSource:string}} prepared @param {string} root @param {Gh} gh @param {NodeJS.ProcessEnv} env */
  function recoverDraft(release, prepared, root, gh, env) {
    if (!release.draft) {
      return null;
    }
    const receipts = release.assets.filter((asset) =>
      /^verification-\d+-\d+\.json$/.test(string(asset.name)),
    );
    for (const receipt of receipts) {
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
      const filename = string(saved.filename);
      assert.ok(basename(filename) === filename, "Invalid saved tarball name");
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
      assert.equal(
        tarball.digest,
        `sha256:${sha256(join(directory, filename))}`,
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
    verifyRun();
    function verifyRun() {
      assert.match(process.env.GITHUB_RUN_ID ?? "", /^\d+$/, "Missing GitHub run identity");
      assert.match(process.env.GITHUB_RUN_ATTEMPT ?? "", /^\d+$/, "Missing GitHub run attempt");
    }
    assert.ok(
      present(values.artifact) &&
        present(values.fork) &&
        present(values["source-ref"]) &&
        present(values["release-source"]),
      "publish requires --artifact, --fork, --source-ref and --release-source",
    );
    assert.match(
      values["official-version"] ?? "",
      /^\d+\.\d+\.\d+$/,
      "publish requires exact --official-version from this run's planner",
    );
    assert.match(
      values["fork-ref"] ?? "",
      /^[a-f0-9]{40}$/,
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
