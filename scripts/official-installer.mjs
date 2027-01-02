import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { githubHeaders } from "./github-actions.mjs";
import { parseJson, sha256Hex, writeAtomicFile } from "./json-io.mjs";
import { codingAgent, NPM_REGISTRY } from "./npm-registry.mjs";
import { spawnCapture } from "./process.mjs";
import {
  createReleaseRetryBudget,
  isTransientReleaseStatus,
  releaseFetch,
  waitForReleaseBackoff,
} from "./release-fetch.mjs";
import {
  FULL_SHA_PATTERN,
  isRecord,
  present,
  readArray,
  readMatch,
  readRecord,
  SHA256_PATTERN,
} from "./validation.mjs";

export const exactVersionPattern = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;

/**
 * Registry metadata of one published package. Every registry field is retained as provenance.
 * @typedef {Record<string, unknown> & { dist: Record<string, unknown> & { integrity: string, tarball: string } }} PublishedPackage
 */

/**
 * @typedef {object} OfficialRelease
 * @property {string} version
 * @property {string} integrity
 * @property {string} tarball
 * @property {unknown} gitHead
 * @property {Record<string, string>} cohort
 * @property {Record<string, PublishedPackage>} packages
 */

/**
 * @param {Record<string, unknown>} metadata
 * @param {string} message
 * @returns {asserts metadata is PublishedPackage}
 */
function assertPublishedIntegrity(metadata, message) {
  const { dist } = metadata;
  assert.ok(isRecord(dist) && present(dist["integrity"]) && present(dist["tarball"]), message);
}

/**
 * @param {string} name
 * @param {string} version
 * @param {AbortSignal | null} signal
 * @returns {Promise<PublishedPackage>}
 */
async function cohortMember(name, version, signal) {
  const url = `${NPM_REGISTRY}${encodeURIComponent(name)}/${version}`;
  const response = await releaseFetch("npm", url, { attemptTimeoutMs: 30_000, signal });
  assert.ok(
    response.ok,
    `Pi ${version} cohort is not fully published: ${name} (HTTP ${response.status})`,
  );
  const published = readRecord(
    parseJson(await response.text(), url),
    `Invalid cohort metadata: ${name}`,
  );
  assert.equal(published["name"], name, `Unexpected cohort package: ${name}`);
  assert.equal(published["version"], version, `Unexpected cohort release: ${name}`);
  assertPublishedIntegrity(published, `Missing cohort integrity or tarball: ${name}`);
  return published;
}

/**
 * @param {string} [version]
 * @param {AbortSignal | null} [signal]
 * @returns {Promise<OfficialRelease>}
 */
export async function officialRelease(version = "latest", signal = null) {
  assert.ok(
    version === "latest" || exactVersionPattern.test(version),
    "Use an exact stable Pi version or latest",
  );
  const url = `${NPM_REGISTRY}${encodeURIComponent(codingAgent)}/${version}`;
  const response = await releaseFetch("npm", url, { attemptTimeoutMs: 30_000, signal });
  if (!response.ok) {
    throw new Error(`Official Pi metadata for ${codingAgent}@${version}: HTTP ${response.status}`);
  }
  const metadata = readRecord(
    parseJson(await response.text(), url),
    "Invalid official Pi metadata",
  );
  assert.equal(metadata["name"], codingAgent);
  const release = readMatch(
    metadata["version"],
    exactVersionPattern,
    "Invalid official Pi version",
  );
  if (version !== "latest") {
    assert.ok(
      release === version,
      `Unexpected official release: ${codingAgent}@${version} returned ${release}`,
    );
  }
  assertPublishedIntegrity(metadata, "Missing npm provenance");
  // Pi publishes its workspace cohort together. Check publication before scheduling consumers,
  // and pin the cohort so a later caret-compatible package cannot change this host's identity.
  /** @type {Record<string, string>} */
  const cohort = { [codingAgent]: release };
  /** @type {Record<string, PublishedPackage>} */
  const packages = { [codingAgent]: metadata };
  const pending = [metadata];
  for (const pkg of pending) {
    const dependencies = readRecord(
      pkg["dependencies"] ?? {},
      `Invalid cohort dependencies: ${String(pkg["name"])}`,
    );
    for (const name of Object.keys(dependencies)) {
      if (!name.startsWith("@earendil-works/") || cohort[name] !== undefined) {
        continue;
      }
      const published = await cohortMember(name, release, signal);
      cohort[name] = release;
      packages[name] = published;
      pending.push(published);
    }
  }
  return {
    version: release,
    integrity: metadata.dist.integrity,
    tarball: metadata.dist.tarball,
    gitHead: metadata["gitHead"],
    cohort,
    packages,
  };
}

const piApi = "https://api.github.com/repos/earendil-works/pi";
const piRepo = "https://github.com/earendil-works/pi";
const installerManifestAsset = "pi-coding-agent-install-package.json";
const installerLockAsset = "pi-coding-agent-install-package-lock.json";
const installerSumsAsset = "SHA256SUMS";
const sourceCommitMessage = "Official release tag must identify a source commit";
const cohortDeclarations = [
  "dependencies",
  "optionalDependencies",
  "peerDependencies",
  "peerDependenciesMeta",
  "engines",
  "bin",
];

/**
 * @param {string} url
 * @param {Record<string, string>} headers
 * @param {AbortSignal | null} signal
 * @returns {Promise<Buffer>}
 */
async function installerInput(url, headers, signal) {
  const response = await releaseFetch("GitHub", url, {
    headers,
    attemptTimeoutMs: 30_000,
    signal,
  });
  assert.ok(response.ok, `Official installer input: ${url} (HTTP ${response.status})`);
  return Buffer.from(await response.arrayBuffer());
}

/** @param {string} url @param {Record<string, string>} headers @param {AbortSignal | null} signal */
async function installerJson(url, headers, signal) {
  return parseJson((await installerInput(url, headers, signal)).toString("utf8"), url);
}

/** @param {unknown} value */
const gitObject = (value) =>
  readRecord(readRecord(value, sourceCommitMessage)["object"], sourceCommitMessage);

/**
 * Confirms the stable GitHub release of `tag` and resolves the source commit it identifies.
 * @param {string} tag
 * @param {AbortSignal | null} signal
 * @returns {Promise<{ publication: Record<string, unknown>, sourceRef: string }>}
 */
async function officialPublication(tag, signal) {
  const headers = githubHeaders();
  const [release, ref] = await Promise.all([
    installerJson(`${piApi}/releases/tags/${tag}`, headers, signal),
    installerJson(`${piApi}/git/ref/tags/${tag}`, headers, signal),
  ]);
  const publication = readRecord(release, `Invalid official release: ${tag}`);
  assert.equal(publication["tag_name"], tag);
  assert.equal(publication["draft"], false, `Official release is a draft: ${tag}`);
  assert.equal(publication["prerelease"], false, `Official release is a prerelease: ${tag}`);
  let object = gitObject(ref);
  const seen = new Set();
  while (object["type"] === "tag") {
    const sha = readMatch(object["sha"], FULL_SHA_PATTERN, sourceCommitMessage);
    assert.ok(!seen.has(sha), `${sourceCommitMessage}: annotated tag cycle at ${sha}`);
    seen.add(sha);
    object = gitObject(await installerJson(`${piApi}/git/tags/${sha}`, headers, signal));
  }
  assert.equal(object["type"], "commit", sourceCommitMessage);
  return {
    publication,
    sourceRef: readMatch(object["sha"], FULL_SHA_PATTERN, sourceCommitMessage),
  };
}

/** @param {string} stdout @param {string} ref @param {string} peeled */
function readRemoteTag(stdout, ref, peeled) {
  /** @type {Map<string, string>} */
  const refs = new Map();
  for (const line of stdout.trimEnd().split(/\r?\n/)) {
    const [sha, name, ...extra] = line.split("\t");
    assert.ok(
      (name === ref || name === peeled) && extra.length === 0 && !refs.has(name),
      sourceCommitMessage,
    );
    refs.set(name, readMatch(sha, FULL_SHA_PATTERN, sourceCommitMessage));
  }
  return readMatch(refs.get(peeled) ?? refs.get(ref), FULL_SHA_PATTERN, sourceCommitMessage);
}

/** @param {string} stderr */
function isTransientGitFailure(stderr) {
  if (
    /repository not found|authentication failed|permission denied|not a git repository|^\s*usage:|\bcertificate\b/im.test(
      stderr,
    )
  ) {
    return false;
  }
  const status = /(?:requested URL returned error:|\bHTTP(?:\/[\d.]+)?)\s+(\d{3})\b/i.exec(
    stderr,
  )?.[1];
  if (status !== undefined) {
    // Retry Git's HTTP 500 without changing which responses releaseFetch retries.
    return status === "500" || isTransientReleaseStatus(Number(status));
  }
  return /could not resolve (?:host|proxy)|failed to connect|connection (?:reset|timed out)|operation timed out|unexpected eof|gnutls_handshake\(\) failed|TLS connection was non-properly terminated|(?:SSL|TLS) handshake (?:failed|timed out|timeout)/i.test(
    stderr,
  );
}

/**
 * @param {string} tag
 * @param {import("./process.mjs").CapturedResult} result
 * @param {boolean} timedOut
 */
function tagLookupFailure(tag, result, timedOut) {
  const status = result.status ?? result.signal ?? "unknown status";
  const reason = timedOut ? "timed out" : `exited ${status}`;
  const stderr = result.stderr.trim();
  const detail = (stderr === "" ? (result.error?.message.trim() ?? "") : stderr).replace(
    /\s+/g,
    " ",
  );
  return new Error(
    `Official release tag lookup failed: ${tag} (git ls-remote ${reason})${detail === "" ? "" : `: ${detail}`}`,
    { cause: result.error },
  );
}

/** @param {string} tag @param {AbortSignal | null} signal */
async function tokenlessSourceRef(tag, signal) {
  const ref = `refs/tags/${tag}`;
  const peeled = `${ref}^{}`;
  const args = ["ls-remote", "--tags", `${piRepo}.git`, ref, peeled];
  const options = {
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
    ...(signal === null ? {} : { signal }),
  };
  const retry = createReleaseRetryBudget({ includeAttemptTime: true });
  let failure;
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    const timeout = retry.remainingMs();
    if (timeout === 0) {
      throw failure ?? new Error(`Official release tag lookup timed out: ${tag}`);
    }
    const result = await spawnCapture("git", args, { ...options, timeout });
    signal?.throwIfAborted();
    if (result.status === 0) {
      return readRemoteTag(result.stdout, ref, peeled);
    }
    failure = tagLookupFailure(tag, result, result.status === null && retry.remainingMs() === 0);
    if (
      result.status === null ||
      !isTransientGitFailure(result.stderr) ||
      !(await waitForReleaseBackoff(retry.claimDelay(attempt), signal))
    ) {
      signal?.throwIfAborted();
      throw failure;
    }
  }
}

/** @param {string} tag @param {string} name */
const installerAssetUrl = (tag, name) => `${piRepo}/releases/download/${tag}/${name}`;

/** @param {Buffer} bytes @returns {Map<string, string>} */
function installerSums(bytes) {
  /** @type {Map<string, string>} */
  const sums = new Map();
  for (const line of bytes
    .toString("utf8")
    .replace(/\r?\n$/, "")
    .split(/\r?\n/)) {
    const [, digest, name] = /^(\S+)  (.+)$/.exec(line) ?? [];
    assert.ok(name !== undefined, "Invalid official SHA256SUMS line");
    assert.ok(!sums.has(name), `Duplicate official SHA256SUMS filename: ${name}`);
    sums.set(
      name,
      readMatch(digest, SHA256_PATTERN, `Invalid official SHA256SUMS digest: ${name}`),
    );
  }
  return sums;
}

/** @param {string} tag @param {AbortSignal | null} signal */
async function tokenlessPublication(tag, signal) {
  const sourceRef = await tokenlessSourceRef(tag, signal);
  const bytes = await installerInput(installerAssetUrl(tag, installerSumsAsset), {}, signal);
  const sums = installerSums(bytes);
  const assets = [installerManifestAsset, installerLockAsset].map((name) => {
    const digest = sums.get(name);
    assert.ok(digest !== undefined, `Official SHA256SUMS missing installer asset: ${name}`);
    return { name, browser_download_url: installerAssetUrl(tag, name), digest: `sha256:${digest}` };
  });
  return {
    publication: { html_url: `${piRepo}/releases/tag/${tag}`, assets },
    sourceRef,
    sumsAsset: { bytes, sha256: sha256Hex(bytes) },
  };
}

/**
 * Downloads one official installer asset after checking its release URL and published digest.
 * @param {readonly Record<string, unknown>[]} assets
 * @param {string} tag
 * @param {string} name
 * @param {AbortSignal | null} signal
 * @returns {Promise<{ bytes: Buffer, sha256: string }>}
 */
async function installerAsset(assets, tag, name, signal) {
  const [asset, ...others] = assets.filter((candidate) => candidate["name"] === name);
  assert.ok(
    asset !== undefined && others.length === 0,
    `Missing/ambiguous official installer asset: ${name}`,
  );
  const url = installerAssetUrl(tag, name);
  assert.equal(
    asset["browser_download_url"],
    url,
    `Official installer asset URL mismatch: ${name}`,
  );
  const message = `Invalid official installer asset digest: ${name}`;
  assert.ok(typeof asset["digest"] === "string" && asset["digest"].startsWith("sha256:"), message);
  const expected = readMatch(asset["digest"].slice("sha256:".length), SHA256_PATTERN, message);
  const bytes = await installerInput(url, {}, signal);
  const hash = sha256Hex(bytes);
  assert.ok(hash === expected, `Changed official installer asset: ${name}`);
  return { bytes, sha256: hash };
}

/**
 * Checks one Pi package in the vendor lock against its registry publication and returns the
 * published integrity.
 * @param {Record<string, unknown>} entry
 * @param {string} name
 * @param {OfficialRelease} release
 * @returns {string}
 */
function publishedIntegrity(entry, name, release) {
  const published = release.packages[name];
  assert.ok(published, `Official lock contains an unpublished cohort member: ${name}`);
  assert.equal(entry["version"], release.version, `Official lock version mismatch: ${name}`);
  assert.ok(
    entry["resolved"] === published.dist.tarball,
    `Official lock artifact mismatch: ${name}`,
  );
  for (const key of cohortDeclarations) {
    assert.ok(
      isDeepStrictEqual(entry[key] ?? {}, published[key] ?? {}),
      `Official lock declaration mismatch: ${name}/${key}`,
    );
  }
  if (entry["integrity"] !== undefined) {
    assert.equal(
      entry["integrity"],
      published.dist.integrity,
      `Official lock integrity mismatch: ${name}`,
    );
  }
  return published.dist.integrity;
}

/**
 * Completes the vendor lock with the published Pi integrities and returns its locked Pi cohort.
 * @param {Record<string, unknown>} packages
 * @param {OfficialRelease} release
 * @returns {Record<string, string>}
 */
function freezeOfficialLock(packages, release) {
  /** @type {Record<string, string>} */
  const cohort = {};
  for (const [path, value] of Object.entries(packages)) {
    if (path === "") {
      continue;
    }
    const entry = readRecord(value, `Unfrozen official runtime package: ${path}`);
    const name = path.replace(/^.*node_modules\//, "");
    if (name.startsWith("@earendil-works/")) {
      // The vendor generates its lock before publishing Pi. Fill only the now-published Pi SRIs.
      entry["integrity"] = publishedIntegrity(entry, name, release);
      cohort[name] = release.version;
    }
    const { integrity, resolved } = entry;
    assert.ok(
      typeof integrity === "string" &&
        integrity !== "" &&
        typeof resolved === "string" &&
        resolved.startsWith(NPM_REGISTRY),
      `Unfrozen official runtime package: ${path}`,
    );
  }
  return cohort;
}

/**
 * Downloads the vendor installer of `release` and verifies its provenance before installation.
 * @param {OfficialRelease} release
 * @param {AbortSignal | null} signal
 * @param {boolean} tokenless
 */
async function officialInstaller(release, signal, tokenless) {
  const tag = `v${release.version}`;
  const {
    publication,
    sourceRef,
    sumsAsset: publicSums,
  } = tokenless
    ? await tokenlessPublication(tag, signal)
    : { ...(await officialPublication(tag, signal)), sumsAsset: null };
  const assets = readArray(publication["assets"], `Invalid official release: ${tag}`).map((asset) =>
    readRecord(asset, `Invalid official release asset: ${tag}`),
  );
  const [manifestAsset, lockAsset, sumsAsset] = await Promise.all([
    installerAsset(assets, tag, installerManifestAsset, signal),
    installerAsset(assets, tag, installerLockAsset, signal),
    publicSums ?? installerAsset(assets, tag, installerSumsAsset, signal),
  ]);
  // The tokenless asset digests already came from SHA256SUMS.
  const sums = publicSums === null ? sumsAsset.bytes.toString("utf8").trim().split(/\r?\n/) : null;
  for (const { name, hash, source } of [
    { name: installerManifestAsset, hash: manifestAsset.sha256, source: "package.json" },
    { name: installerLockAsset, hash: lockAsset.sha256, source: "package-lock.json" },
  ]) {
    assert.ok(
      sums === null || sums.includes(`${hash}  ${name}`),
      `Official SHA256SUMS mismatch: ${name}`,
    );
    const locked = await installerInput(
      `https://raw.githubusercontent.com/earendil-works/pi/${sourceRef}/packages/coding-agent/install-lock/${source}`,
      {},
      signal,
    );
    assert.ok(
      sha256Hex(locked) === hash,
      `Official installer differs from its release's source lock: ${source} at ${sourceRef}`,
    );
  }
  const manifest = readRecord(
    parseJson(manifestAsset.bytes.toString("utf8"), installerManifestAsset),
    "Invalid official installer manifest",
  );
  const lock = readRecord(
    parseJson(lockAsset.bytes.toString("utf8"), installerLockAsset),
    "Invalid official installer lock",
  );
  assert.equal(manifest["name"], `${codingAgent}-install`);
  assert.equal(manifest["version"], release.version);
  assert.deepEqual(manifest["dependencies"], { [codingAgent]: release.version });
  assert.equal(lock["lockfileVersion"], 3);
  const packages = readRecord(lock["packages"], "Invalid official installer lock");
  const root = readRecord(packages[""], "Invalid official installer lock");
  assert.equal(root["version"], release.version);
  assert.deepEqual(root["dependencies"], manifest["dependencies"]);
  assert.ok(
    isDeepStrictEqual(freezeOfficialLock(packages, release), release.cohort),
    "Official installer cohort differs from the resolved release",
  );
  return {
    manifest,
    lock,
    provenance: {
      sourceRef,
      releaseUrl: publication["html_url"],
      manifestSha256: manifestAsset.sha256,
      lockSha256: lockAsset.sha256,
      sumsSha256: sumsAsset.sha256,
    },
  };
}

/** @typedef {Awaited<ReturnType<typeof officialInstaller>>} OfficialInstaller */

/**
 * @typedef {object} OfficialInstallerOptions
 * @property {string | undefined} [cachePath]
 * @property {string | undefined} [cacheSha256]
 * @property {AbortSignal} [signal]
 * @property {boolean} [tokenless] For isolated credential-free VMs caching an already-qualified, exact release version.
 * Anonymous release asset downloads are unavailable for drafts. Only the GitHub REST path checks the prerelease flag.
 */

/** @param {unknown} value @param {string} expectedVersion @returns {OfficialRelease} */
function readCachedRelease(value, expectedVersion) {
  const release = readRecord(value, "Invalid cached official release");
  const version = readMatch(
    release["version"],
    exactVersionPattern,
    "Invalid cached official version",
  );
  assert.ok(version === expectedVersion, "Cached official installer version mismatch");
  const integrity = readMatch(release["integrity"], /^.+$/, "Invalid cached official integrity");
  const tarball = readMatch(release["tarball"], /^.+$/, "Invalid cached official tarball");
  const rawCohort = readRecord(release["cohort"], "Invalid cached official cohort");
  /** @type {Record<string, string>} */
  const cohort = {};
  for (const [name, member] of Object.entries(rawCohort)) {
    cohort[name] = readMatch(member, exactVersionPattern, `Invalid cached cohort version: ${name}`);
  }
  const rawPackages = readRecord(release["packages"], "Invalid cached official packages");
  /** @type {Record<string, PublishedPackage>} */
  const packages = {};
  for (const [name, pkg] of Object.entries(rawPackages)) {
    const record = readRecord(pkg, `Invalid cached cohort package: ${name}`);
    assertPublishedIntegrity(record, `Missing cached cohort integrity or tarball: ${name}`);
    packages[name] = record;
  }
  return { version, integrity, tarball, gitHead: release["gitHead"], cohort, packages };
}

/** @param {unknown} value @param {string} expectedVersion @returns {OfficialInstaller} */
function readCachedInstaller(value, expectedVersion) {
  const installer = readRecord(value, "Invalid cached official installer");
  const manifest = readRecord(installer["manifest"], "Invalid cached official installer manifest");
  const lock = readRecord(installer["lock"], "Invalid cached official installer lock");
  const rawProvenance = readRecord(
    installer["provenance"],
    "Invalid cached official installer provenance",
  );
  assert.equal(manifest["version"], expectedVersion, "Cached official installer manifest mismatch");
  assert.equal(lock["lockfileVersion"], 3, "Invalid cached official installer lock");
  return {
    manifest,
    lock,
    provenance: {
      sourceRef: readMatch(
        rawProvenance["sourceRef"],
        FULL_SHA_PATTERN,
        "Invalid cached official sourceRef",
      ),
      releaseUrl: rawProvenance["releaseUrl"],
      manifestSha256: readMatch(
        rawProvenance["manifestSha256"],
        SHA256_PATTERN,
        "Invalid cached official manifestSha256",
      ),
      lockSha256: readMatch(
        rawProvenance["lockSha256"],
        SHA256_PATTERN,
        "Invalid cached official lockSha256",
      ),
      sumsSha256: readMatch(
        rawProvenance["sumsSha256"],
        SHA256_PATTERN,
        "Invalid cached official sumsSha256",
      ),
    },
  };
}

/**
 * Reads a digest-verified official installer bundle written earlier in the same workflow run.
 * @param {string | undefined} cachePath
 * @param {string} expectedVersion
 * @param {string | undefined} expectedSha256
 * @returns {{ release: OfficialRelease, installer: OfficialInstaller, cacheSha256: string } | null}
 */
function readOfficialInstallerCache(cachePath, expectedVersion, expectedSha256) {
  if (
    !present(cachePath) ||
    !present(expectedSha256) ||
    !exactVersionPattern.test(expectedVersion)
  ) {
    return null;
  }
  const expected = readMatch(
    expectedSha256,
    SHA256_PATTERN,
    "Invalid official installer cache digest",
  );
  let bytes;
  try {
    bytes = readFileSync(cachePath);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return null;
    }
    throw error;
  }
  assert.ok(sha256Hex(bytes) === expected, "Cached official installer digest mismatch");
  const bundle = readRecord(
    parseJson(bytes.toString("utf8"), cachePath),
    "Invalid cached official installer bundle",
  );
  assert.equal(bundle["schema"], 1, "Unsupported cached official installer schema");
  return {
    release: readCachedRelease(bundle["release"], expectedVersion),
    installer: readCachedInstaller(bundle["installer"], expectedVersion),
    cacheSha256: expected,
  };
}

/**
 * @param {string} cachePath
 * @param {OfficialRelease} release
 * @param {OfficialInstaller} installer
 * @returns {string}
 */
function writeOfficialInstallerCache(cachePath, release, installer) {
  const bytes = Buffer.from(`${JSON.stringify({ schema: 1, release, installer })}\n`, "utf8");
  mkdirSync(dirname(cachePath), { recursive: true });
  writeAtomicFile(cachePath, bytes, ".official-installer-");
  return sha256Hex(bytes);
}

/**
 * Resolves and verifies the official release and installer, reusing a digest-verified cache file when available.
 * With `tokenless`, use public Git tags and release checksums instead of the GitHub REST API.
 * @param {string} [version]
 * @param {OfficialInstallerOptions} [options]
 */
export async function resolveOfficialHost(
  version = "latest",
  { cachePath, cacheSha256, signal, tokenless = false } = {},
) {
  signal?.throwIfAborted();
  if (tokenless) {
    readMatch(
      version,
      exactVersionPattern,
      "Tokenless official installer resolution requires an exact stable Pi version",
    );
  }
  const cached = readOfficialInstallerCache(cachePath, version, cacheSha256);
  if (cached !== null) {
    return cached;
  }
  const release = await officialRelease(version, signal);
  const installer = await officialInstaller(release, signal ?? null, tokenless);
  return {
    release,
    installer,
    cacheSha256: present(cachePath)
      ? writeOfficialInstallerCache(cachePath, release, installer)
      : undefined,
  };
}
