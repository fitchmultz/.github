import fleet from "../fleet.json" with { type: "json" };
import assert from "node:assert/strict";
import { hash as digestBytes } from "node:crypto";
import {
  appendFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { checkResources, probeCli } from "./cli-probe.mjs";
import {
  awaitsFirstPublication,
  isolatedEnvironment,
  readObject,
  readRecord,
  present,
  readArray,
  records,
  string,
  githubHeaders,
  errorMessage,
  run,
  sha256,
  writeJson,
} from "./common.mjs";
import { prepareHost, resolveHostTargets } from "./hosts.mjs";
import { buildPackage, packPackage } from "./npm-package.mjs";
import {
  registryData,
  githubRelease,
  publishedIntegrity,
  newer,
  registry,
  sourceMarker,
} from "./npm-release-core.mjs";
import { history, isVersionCommit } from "./npm-version.mjs";
import { releaseFetch } from "./release-fetch.mjs";

/** @typedef {ReturnType<typeof githubRelease>} Release */
/** @typedef {ReturnType<typeof verifyArtifact>} Candidate */
/** @typedef {(args:string[], options?:import("./common.mjs").RunOptions)=>string} Gh */
/** @typedef {(path:string,body?:object,options?:import("./common.mjs").RunOptions)=>unknown} Api */
import {
  releaseEvidence,
  packedManifest,
  releaseNotes,
  ownsRelease,
} from "./npm-release-evidence.mjs";
const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    source: { type: "string" },
    repository: { type: "string" },
    output: { type: "string" },
    fork: { type: "string" },
    artifact: { type: "string" },
    "source-ref": { type: "string" },
    "release-source": { type: "string" },
    recovered: { type: "string" },
    "recovered-sha256": { type: "string" },
    "recovered-receipt-sha256": { type: "string" },
    qualification: { type: "string" },
    "official-version": { type: "string" },
    "fork-ref": { type: "string" },
    help: { type: "boolean", short: "h" },
  },
});
const [command] = positionals;
const repository = values.repository ?? process.env.GITHUB_REPOSITORY ?? "";
const entry = fleet.find((item) => `fitchmultz/${item.repo}` === repository);
const {
  sourceIdentity,
  publicationInputs,
  identity,
  verifyArtifact,
  verifyFork,
  verifyQualification,
  recoverDraft,
  qualify,
} = releaseEvidence(repository, entry, values);
const VISIBILITY_BUDGET_MS = 900_000;
const MIN_VISIBILITY_ATTEMPT_MS = 5_000;

/** @param {Record<string,string>} fields */
function output(fields) {
  for (const [key, value] of Object.entries(fields)) {
    if (present(process.env.GITHUB_OUTPUT)) {
      appendFileSync(process.env.GITHUB_OUTPUT, `${key}=${value}\n`);
    }
  }
}

/** @param {number} deadline */
function visibilityRemaining(deadline) {
  const remaining = deadline - Date.now();
  assert.ok(
    remaining > 0,
    "Published npm registry visibility timed out; retain the candidate and retry, never unpublish",
  );
  return remaining;
}

/** @param {string} url @param {number|undefined} deadline */
async function visibilityFetch(url, deadline) {
  const timeoutMs =
    deadline === undefined
      ? 30_000
      : Math.min(30_000, Math.max(MIN_VISIBILITY_ATTEMPT_MS, visibilityRemaining(deadline)));
  try {
    return await releaseFetch("npm", url, { signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    if (!(error instanceof Error && error.cause instanceof Error)) {
      throw error;
    }
    if (deadline !== undefined && error.cause.name === "TimeoutError") {
      visibilityRemaining(deadline);
    }
    throw error.cause;
  }
}

/** @param {ReturnType<typeof registryData>} data */
function nativeStagingLatest(data) {
  const stub = data.versions["0.0.0-stage"];
  if (data.latest !== "0.0.0-stage" || stub === undefined) {
    return false;
  }
  // npm exposes a repository-less stub before latest catches up with verified publication.
  const latest = readRecord(stub);
  return (
    typeof latest.name === "string" &&
    awaitsFirstPublication(entry, latest.name) &&
    latest.version === "0.0.0-stage" &&
    latest.stub === true
  );
}

/** @param {string} name @param {number} [deadline] */
async function metadata(name, deadline) {
  const response = await visibilityFetch(`${registry}${encodeURIComponent(name)}`, deadline);
  if (response.status === 404 && (deadline !== undefined || awaitsFirstPublication(entry, name))) {
    return null;
  }
  assert.ok(response.ok, `Owned npm package metadata: HTTP ${response.status}`);
  const data = registryData(await response.json(), name);
  const latest = data.latest === undefined ? undefined : data.versions[data.latest];
  if (deadline === undefined) {
    assert.ok(Boolean(latest), "npm latest metadata is missing");
  }
  if (Boolean(latest) && !(deadline !== undefined && nativeStagingLatest(data))) {
    identity(latest);
  }
  return data;
}

/** @param {Candidate} candidate @param {unknown} published */
function verifyPublishedBytes(candidate, published) {
  identity(published);
  assert.equal(readRecord(published).version, candidate.version);
  assert.equal(
    publishedIntegrity(published),
    candidate.integrity,
    "Published bytes differ from the verified tarball",
  );
}
/** @param {Candidate} candidate @param {number} deadline */
async function verifyExact(candidate, deadline) {
  const response = await visibilityFetch(
    `${registry}${encodeURIComponent(candidate.name)}/${candidate.version}`,
    deadline,
  );
  if (response.status === 404) {
    return false;
  }
  assert.ok(
    response.ok,
    `Published exact-version verification: HTTP ${response.status}; retain the candidate and retry, never unpublish`,
  );
  verifyPublishedBytes(candidate, await response.json());
  return true;
}
/** @param {Candidate} candidate @param {number} deadline */
async function pendingVisibility(candidate, deadline) {
  const data = await metadata(candidate.name, deadline);
  if (!data) {
    return "package metadata HTTP 404";
  }
  const published = data.versions[candidate.version];
  if (published === undefined) {
    return "package version entry missing";
  }
  verifyPublishedBytes(candidate, published);
  const { latest } = data;
  if (
    latest !== undefined &&
    Boolean(data.versions[latest]) &&
    !nativeStagingLatest(data) &&
    (latest === candidate.version || newer(latest, candidate.version))
  ) {
    return null;
  }
  return `latest=${latest ?? "missing"}`;
}
/** @param {Candidate} candidate */
async function verifyPublication(candidate) {
  // npm processing has taken over seven minutes in production; allow fifteen minutes inside the twenty-five-minute job.
  const deadline = Date.now() + VISIBILITY_BUDGET_MS;
  let exactVerified = false;
  while (true) {
    if (!exactVerified) {
      exactVerified = await verifyExact(candidate, deadline);
    }
    const pending = exactVerified
      ? await pendingVisibility(candidate, deadline)
      : "exact version HTTP 404";
    if (pending === null) {
      visibilityRemaining(deadline);
      return;
    }
    console.log(
      `Waiting for npm registry visibility: ${candidate.name}@${candidate.version} (${pending})`,
    );
    // Keep globalThis.setTimeout so test/npm-release.test.mjs can advance virtual elapsed time synchronously.
    await new Promise((done) => {
      setTimeout(done, Math.min(10_000, visibilityRemaining(deadline)));
    });
  }
}

const headers = githubHeaders();
/** @param {string} path */
const github = async (path) => {
  const response = await releaseFetch(
    "GitHub",
    `https://api.github.com/repos/${repository}/${path}`,
    {
      headers,
      signal: AbortSignal.timeout(30_000),
    },
  );
  assert.ok(response.ok, `GitHub ${path}: HTTP ${response.status}`);
  return response.json();
};
async function releaseList() {
  const releases = [];
  for (let page = 1; ; page++) {
    const items = readArray(await github(`releases?per_page=100&page=${page}`)).map(githubRelease);
    releases.push(...items);
    if (items.length < 100) {
      break;
    }
  }
  return releases;
}
/** @param {Release|undefined} draft @param {string} ref @param {unknown} existing */
function resumable(draft, ref, existing) {
  const draftMarker = /<!-- pi-npm-release: ([a-f0-9]{40}) (sha512-[^\s]+) -->/.exec(
    draft?.body ?? "",
  );
  return (
    draft?.draft === true &&
    draftMarker?.[1] === ref &&
    (existing === undefined || draftMarker[2] === publishedIntegrity(existing))
  );
}
async function plan() {
  const source = resolve(values.source ?? ".");
  const { manifest, ref } = sourceIdentity(source);
  const data = await metadata(manifest.name);
  const existing = data?.versions[manifest.version];
  const releases = await releaseList();
  const draft = releases.find((item) => item.tag_name === `v${manifest.version}`);
  const matchingDraft = resumable(draft, ref, existing);
  const bump = await verifiedBump(source);
  /** @param {string} directory */
  async function verifiedBump(directory) {
    const [head, parent] = history(directory);
    assert.ok(head);
    return isVersionCommit(head, parent?.sha, (sha) => github(`commits/${sha}`), directory);
  }
  const candidate = { source: ref, version: manifest.version };
  if (!bump || (!matchingDraft && (existing !== undefined || draft))) {
    output({ release: "false", ...candidate });
    console.log(`${manifest.name}@${manifest.version}: no release candidate at ${ref}`);
    return;
  }
  if (existing === undefined && data) {
    assert.ok(newer(manifest.version, string(data.latest)), "Refusing to move latest backwards");
  }
  releaseNotes(source, manifest.version);
  const hosts = await resolveHostTargets();
  output({
    release: "true",
    ...candidate,
    "release-source": bump.source,
    "official-version": hosts.officialVersion,
    "fork-ref": hosts.forkRef,
  });
  const action = matchingDraft ? "unfinished GitHub release" : "automatic version candidate";
  console.log(`${manifest.name}@${manifest.version}: ${action} ${ref}`);
}

/** @param {string} prefix @param {(root: string, env: NodeJS.ProcessEnv) => Promise<void>} execute */
async function isolatedRelease(prefix, execute) {
  let root;
  try {
    root = mkdtempSync(join(tmpdir(), prefix));
    await execute(root, isolatedEnvironment(root));
  } finally {
    if (root !== undefined) {
      rmSync(root, { recursive: true, force: true, maxRetries: 2, retryDelay: 1000 });
    }
  }
}

async function select() {
  assert.ok(
    present(values.source) && present(values.output) && present(values["source-ref"]),
    "select requires --source, --source-ref and --output",
  );
  const source = resolve(values.source);
  const { manifest, ref } = sourceIdentity(source);
  assert.match(
    values["release-source"] ?? "",
    /^[a-f0-9]{40}$/,
    "select requires an exact --release-source",
  );
  run("git", ["merge-base", "--is-ancestor", string(values["release-source"]), ref], {
    cwd: source,
    quiet: true,
  });
  const notes = releaseNotes(source, manifest.version);
  assert.ok(
    present(process.env.GH_TOKEN),
    "Selecting a release candidate requires GitHub access to drafts",
  );
  const destination = resolve(values.output);
  await isolatedRelease("npm-select-", async (root, env) => {
    /** @type {Gh} */
    const gh = (args, options = {}) =>
      run("gh", args, {
        cwd: root,
        env: { ...env, GH_TOKEN: process.env.GH_TOKEN },
        quiet: true,
        ...options,
      });
    const releases = readArray(
      JSON.parse(gh(["api", `repos/${repository}/releases?per_page=100`, "--paginate", "--slurp"])),
    ).flatMap((page) => readArray(page).map(githubRelease));
    const release = releases.find((item) => item.tag_name === `v${manifest.version}`);
    const data = await metadata(manifest.name);
    const existing = data?.versions[manifest.version];
    if (!release) {
      assert.ok(
        existing === undefined,
        "This version is already published without a matching draft; do not rebuild or republish it",
      );
      output({ recovered: "false" });
      console.log(`${manifest.name}@${manifest.version}: preparing a new candidate`);
      return;
    }
    const recovered = recoverDraft(
      release,
      {
        name: manifest.name,
        version: manifest.version,
        source: ref,
        releaseSource: string(values["release-source"]),
      },
      root,
      gh,
      env,
    );
    assert.ok(
      recovered,
      "Existing GitHub release is not this exact automation candidate; leave it untouched",
    );
    assert.ok(
      recovered.candidate.notes === notes,
      "Saved release notes differ from the exact source",
    );
    if (existing !== undefined) {
      assert.equal(
        publishedIntegrity(existing),
        recovered.candidate.integrity,
        "Published bytes differ from the saved draft",
      );
    }
    mkdirSync(destination, { recursive: true });
    for (const file of ["release.json", "release-notes.md", recovered.candidate.filename]) {
      cpSync(join(recovered.directory, file), join(destination, file));
    }
    output({
      recovered: "true",
      sha256: recovered.candidate.sha256,
      "receipt-sha256": sha256(join(destination, "release.json")),
    });
  });
}

async function prepare() {
  assert.ok(
    present(values.source) && present(values.output) && present(values.fork),
    "prepare requires --source, --output and --fork",
  );
  const source = resolve(values.source);
  const destination = resolve(values.output);
  const fork = resolve(values.fork);
  const { manifest, ref } = sourceIdentity(source);
  const releaseSource = values["release-source"] ?? "";
  assert.match(releaseSource, /^[a-f0-9]{40}$/, "prepare requires an exact release source");
  run("git", ["merge-base", "--is-ancestor", releaseSource, ref], { cwd: source, quiet: true });
  const notes = releaseNotes(source, manifest.version);
  mkdirSync(destination, { recursive: true });
  await isolatedRelease("npm-release-", async (root, env) => {
    const official = await prepareHost(
      join(root, "official", "host"),
      "official",
      present(values["official-version"]) ? values["official-version"] : "latest",
      env,
    );
    const { filename, hash, integrity } = prepareTarball();
    function prepareTarball() {
      if (present(values.recovered)) {
        assert.match(
          values["recovered-sha256"] ?? "",
          /^[a-f0-9]{64}$/,
          "Missing selected draft tarball checksum",
        );
        assert.match(
          values["recovered-receipt-sha256"] ?? "",
          /^[a-f0-9]{64}$/,
          "Missing selected draft receipt checksum",
        );
        const recovered = resolve(values.recovered);
        assert.equal(
          sha256(join(recovered, "release.json")),
          values["recovered-receipt-sha256"],
          "Selected draft receipt changed",
        );
        const saved = verifyArtifact(recovered, env, false, true);
        assert.equal(saved.sha256, values["recovered-sha256"], "Selected draft tarball changed");
        assert.ok(saved.notes === notes, "Saved release notes differ from the exact source");
        const { filename: file, sha256: digest, integrity: sri } = saved;
        cpSync(join(recovered, file), join(destination, file));
        return { filename: file, hash: digest, integrity: sri };
      }
      const development = join(root, "development");
      buildPackage(source, development, official, env);
      run("npm", ["run", "release:dry-run", "--if-present"], { cwd: development, env });
      run("git", ["diff", "--exit-code"], { cwd: development, env });
      const packed = packPackage(development, destination, env);
      assert.equal(packed.name, manifest.name);
      assert.equal(packed.version, manifest.version);
      const file = packed.filename;
      const packedTarball = join(destination, file);
      const digest = sha256(packedTarball);
      const sri = `sha512-${digestBytes("sha512", readFileSync(packedTarball), "base64")}`;
      assert.ok(sri === packed.integrity, "Packed tarball integrity differs");
      return { filename: file, hash: digest, integrity: sri };
    }
    const tarball = join(destination, filename);
    identity(packedManifest(tarball, env));
    /** @type {Record<string,unknown>} */
    const hosts = {};
    for (const flavor of ["official", "fork"]) {
      /** @type {Awaited<ReturnType<typeof prepareHost>>} */
      const host =
        flavor === "official"
          ? official
          : await prepareHost(join(root, "fork", "host"), "fork", fork, env);
      if (flavor === "fork" && present(values["fork-ref"])) {
        assert.equal(
          readRecord(host.provenance).ref,
          values["fork-ref"],
          "Fork artifact differs from this run's resolved host",
        );
      }
      const consumer = join(root, flavor, "consumer");
      mkdirSync(consumer, { recursive: true });
      writeJson(join(consumer, "package.json"), {
        private: true,
        dependencies: { [manifest.name]: `file:${tarball}` },
      });
      run("npm", ["install", "--omit=dev"], { cwd: consumer, env });
      const installed = join(consumer, "node_modules", manifest.name);
      identity(readObject(join(installed, "package.json")));
      assert.equal(readObject(join(installed, "package.json")).version, manifest.version);
      checkResources(installed);
      hosts[flavor] = {
        ...host,
        observation: probeCli(host, installed, join(root, flavor, "probe"), env),
      };
    }
    assert.ok(sha256(tarball) === hash, "Release tarball changed during consumer verification");
    writeJson(join(destination, "release.json"), {
      repository,
      source: ref,
      releaseSource,
      name: manifest.name,
      version: manifest.version,
      filename,
      sha256: hash,
      integrity,
      notes,
      hosts,
    });
    writeFileSync(join(destination, "release-notes.md"), `${notes}\n`);
    output({ sha256: hash, "receipt-sha256": sha256(join(destination, "release.json")) });
    if (present(process.env.GITHUB_STEP_SUMMARY)) {
      appendFileSync(
        process.env.GITHUB_STEP_SUMMARY,
        `## npm release candidate\n\n${manifest.name}@${manifest.version}\n\nCommit: \`${ref}\`\n\nTarball SHA-256: \`${hash}\`\n\nThe **same tarball** loaded through both official and fork bundled Pi CLIs. Package-specific release qualification and publication are separate steps.\n`,
      );
    }
  });
}

/** @param {NodeJS.ProcessEnv} isolated */
function publicationEnvironment(isolated) {
  const forwarded = { ...isolated };
  for (const [name, value] of Object.entries(process.env)) {
    if (name.startsWith("GITHUB_") || name.startsWith("ACTIONS_ID_TOKEN_REQUEST_")) {
      forwarded[name] = value;
    }
  }
  return forwarded;
}
/** @param {Api} githubApi */
function verifyEnvironment(githubApi) {
  const environment = readRecord(githubApi("environments/npm"));
  assert.equal(
    readRecord(environment.deployment_branch_policy ?? {}).custom_branch_policies,
    true,
    "npm environment must restrict publication to main",
  );
  const branches = records(
    readRecord(githubApi("environments/npm/deployment-branch-policies")).branch_policies,
  );
  assert.deepEqual(
    branches.map(({ name, type }) => ({ name, type })),
    [{ name: "main", type: "branch" }],
    "npm environment permits an unexpected branch or tag",
  );
}
/** @param {Api} request @param {string} versionTag @param {string} source */
function existingRef(request, versionTag, source) {
  const refs = request(`git/matching-refs/tags/${versionTag}`);
  const found = records(refs).find((item) => item.ref === `refs/tags/${versionTag}`);
  if (found) {
    let object = readRecord(found.object);
    while (object.type === "tag") {
      object = readRecord(readRecord(request(`git/tags/${string(object.sha)}`)).object);
    }
    assert.equal(object.type, "commit");
    assert.equal(object.sha, source, "Existing release tag points to a different commit");
  }
  return found;
}
async function publish() {
  const { directory, forkDirectory } = publicationInputs();
  await isolatedRelease("npm-publish-", async (root, env) => {
    const candidate = verifyArtifact(directory, env);
    assert.equal(
      process.env.GITHUB_SHA,
      candidate.source,
      "Caller commit differs from the verified artifact",
    );
    const forkReceipt = verifyFork(forkDirectory, candidate);
    const runnerEnv = publicationEnvironment(env);

    const githubEnv = { ...runnerEnv, GH_TOKEN: process.env.GH_TOKEN };
    /** @type {Gh} */
    const gh = (args, options = {}) =>
      run("gh", args, { cwd: root, env: githubEnv, quiet: true, ...options });
    /** @type {Api} */
    const api = (path, body, options) =>
      JSON.parse(
        gh(
          [
            "api",
            `repos/${repository}/${path}`,
            ...(body ? ["--method", "POST", "--input", "-"] : []),
          ],
          { ...(body && { input: JSON.stringify(body) }), ...options },
        ),
      );
    if (present(values.qualification)) {
      verifyQualification(resolve(values.qualification), directory, candidate, gh);
    }
    verifyEnvironment(api);
    const tag = `v${candidate.version}`;

    const releases = readArray(
      JSON.parse(gh(["api", `repos/${repository}/releases?per_page=100`, "--paginate", "--slurp"])),
    ).flatMap((page) => readArray(page).map(githubRelease));
    let release = releases.find((item) => item.tag_name === tag);
    if (release) {
      assert.ok(
        ownsRelease(release, candidate.source, candidate.integrity),
        "Existing GitHub release is not this exact automation candidate; leave it untouched",
      );
    }
    const data = await metadata(candidate.name);
    const existing = checkRegistry(data);
    /** @param {Awaited<ReturnType<typeof metadata>>} registryEntry */
    function checkRegistry(registryEntry) {
      const published = registryEntry?.versions[candidate.version];
      if (published !== undefined) {
        assert.equal(
          publishedIntegrity(published),
          candidate.integrity,
          "This version was published with different bytes; never overwrite it",
        );
      } else {
        const comparison = api(`compare/${candidate.source}...main`);
        assert.ok(
          ["ahead", "identical"].includes(string(readRecord(comparison).status)),
          "Release source is no longer an ancestor of main",
        );
        if (registryEntry) {
          assert.ok(
            newer(candidate.version, string(registryEntry.latest)),
            "Refusing to move latest backwards",
          );
        }
      }
      return published;
    }
    const ref = existingRef(api, tag, candidate.source);

    /** @type {NodeJS.ProcessEnv} */
    const npmEnv = { ...runnerEnv };
    if (!data) {
      assert.ok(
        present(process.env.NPM_BOOTSTRAP_TOKEN?.trim()),
        "First owned scoped publication requires NPM_BOOTSTRAP_TOKEN before creating a tag or release",
      );
      // ponytail: direct-token first publication is supported only until January 2027; recheck npm's native first-publish path then.
      npmEnv.npm_config_userconfig = join(root, "bootstrap.npmrc");
      writeFileSync(
        npmEnv.npm_config_userconfig,
        "//registry.npmjs.org/:_authToken=${NODE_AUTH_TOKEN}\n",
        { mode: 0o600 },
      );
      npmEnv.NODE_AUTH_TOKEN = process.env.NPM_BOOTSTRAP_TOKEN;
      assert.equal(
        run("npm", ["whoami", `--registry=${registry}`], {
          cwd: root,
          env: npmEnv,
          quiet: true,
        }).trim(),
        "fitchmultz",
        "Bootstrap publication must authenticate as fitchmultz",
      );
    }
    const forkArchive = join(root, "fork-host.tgz");
    run(
      "tar",
      [
        "-czf",
        basename(forkArchive),
        "-C",
        forkDirectory,
        "receipt.json",
        "manifest.json",
        ...Object.keys(readRecord(forkReceipt.installFiles)),
        ...records(forkReceipt.packages).map((pkg) => string(pkg.file)),
      ],
      { cwd: root, env, quiet: true },
    );
    const forkAsset = `fork-host-${sha256(forkArchive)}.tgz`;
    cpSync(forkArchive, join(root, forkAsset));
    if (!ref) {
      const object = api("git/tags", {
        tag,
        message: `${candidate.name} ${candidate.version}`,
        object: candidate.source,
        type: "commit",
      });
      api(
        "git/refs",
        { ref: `refs/tags/${tag}`, sha: readRecord(object).sha },
        { env: { ...githubEnv, GH_TOKEN: process.env.RELEASE_TAG_TOKEN } },
      );
    }
    if (!release) {
      release = githubRelease(
        api("releases", {
          tag_name: tag,
          name: `${candidate.name} ${candidate.version}`,
          draft: true,
          body: `${candidate.notes}\n\n${sourceMarker(candidate.releaseSource ?? candidate.source)}\n<!-- pi-npm-release: ${candidate.source} ${candidate.integrity} -->\n\n[Release verification](https://github.com/${repository}/actions/runs/${string(process.env.GITHUB_RUN_ID)})\n`,
        }),
      );
    }
    uploadAssets(release);
    /** @param {Release} target */
    function uploadAssets(target) {
      const receipt = `verification-${string(process.env.GITHUB_RUN_ID)}-${string(process.env.GITHUB_RUN_ATTEMPT)}.json`;
      cpSync(join(directory, "release.json"), join(root, receipt));
      const qualification = present(values.qualification)
        ? `qualification-${string(process.env.GITHUB_RUN_ID)}-${string(process.env.GITHUB_RUN_ATTEMPT)}.json`
        : undefined;
      if (qualification !== undefined) {
        cpSync(resolve(string(values.qualification)), join(root, qualification));
      }
      for (const file of [
        candidate.filename,
        receipt,
        forkAsset,
        ...(qualification !== undefined ? [qualification] : []),
      ]) {
        const path = file === candidate.filename ? join(directory, file) : join(root, file);
        const asset = target.assets.find((item) => item.name === file);
        if (asset) {
          assert.equal(
            asset.digest,
            `sha256:${sha256(path)}`,
            `Existing GitHub release asset differs: ${file}`,
          );
        } else {
          gh(["release", "upload", tag, path, "--repo", repository]);
        }
      }
    }
    if (existing === undefined) {
      run(
        "npm",
        [
          "publish",
          join(directory, candidate.filename),
          "--ignore-scripts",
          `--registry=${registry}`,
          "--access=public",
          "--tag=latest",
          "--provenance",
        ],
        { cwd: root, env: { ...npmEnv, RUNNER_ENVIRONMENT: process.env.RUNNER_ENVIRONMENT } },
      );
    }
    await verifyPublication(candidate);
    if (release.draft) {
      gh(["release", "edit", tag, "--repo", repository, "--draft=false"]);
    }
    reportPublication(candidate, tag);
    /** @param {Candidate} published @param {string} versionTag */
    function reportPublication(published, versionTag) {
      if (present(process.env.GITHUB_STEP_SUMMARY)) {
        appendFileSync(
          process.env.GITHUB_STEP_SUMMARY,
          `## Released\n\n[${published.name}@${published.version}](https://www.npmjs.com/package/${published.name}/v/${published.version}) — [GitHub release](https://github.com/${repository}/releases/tag/${versionTag})\n\nExact registry integrity matches the tested tarball.\n`,
        );
      }
    }
  });
}

try {
  if (values.help === true) {
    console.log(`Usage: node scripts/npm-release.mjs <plan|select|prepare|verify|qualify|publish> [options]

Options:
  --repository OWNER/REPO    Owned channel (defaults to GITHUB_REPOSITORY)
  --source PATH              Clean source checkout for plan/select/prepare
  --source-ref SHA           Exact caller commit
  --release-source SHA       Original main commit covered by the version
  --fork PATH                Verified fork host artifact directory
  --official-version X.Y.Z   Frozen official host identity
  --fork-ref SHA             Frozen fork host identity
  --output PATH              Output directory for select/prepare/qualify
  --artifact PATH            Candidate directory for verify/qualify/publish
  --recovered PATH           Draft candidate selected before preparation
  --recovered-sha256 HASH    Selected draft tarball checksum
  --recovered-receipt-sha256 HASH  Selected draft receipt checksum
  --qualification PATH       Same-run qualification.json for publish
  -h, --help                 Show this help

plan and select are read-only; select needs GitHub access to drafts. prepare builds or requalifies the selected tarball without publication credentials. qualify writes a run-bound receipt after package gates. publish runs only in GitHub Actions and creates npm/GitHub releases. Existing packages use OIDC only; a new scoped channel needs npmBootstrap in fleet.json and NPM_BOOTSTRAP_TOKEN for its first publication.
Exit codes: 0 = success, 1 = invalid input, failed gate, or release failure.`);
  } else {
    assert.equal(
      positionals.length,
      1,
      "Choose plan, select, prepare, verify, qualify, or publish; use --help",
    );
    assert.ok(present(entry?.npmRelease), "Repository has no enabled npm release channel");
    if (command === "verify") {
      assert.match(
        values["release-source"] ?? "",
        /^[a-f0-9]{40}$/,
        "verify requires exact --release-source",
      );
    }
    if (command === "plan") {
      await plan();
    } else if (command === "select") {
      await select();
    } else if (command === "prepare") {
      await prepare();
    } else if (command === "verify") {
      assert.ok(
        present(values.artifact) && present(values["source-ref"]),
        "verify requires --artifact and --source-ref",
      );
      verifyArtifact(resolve(values.artifact));
    } else if (command === "qualify") {
      qualify();
    } else if (command === "publish") {
      await publish();
    } else {
      throw new Error("Unknown command; use --help");
    }
  }
} catch (error) {
  console.error(errorMessage(error));
  process.exitCode = 1;
}
