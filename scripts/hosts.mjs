import { isDeepStrictEqual } from "node:util";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import * as modules from "node:module";
import { pathToFileURL } from "node:url";
import {
  codingAgent,
  githubHeaders,
  isRecord,
  present,
  readArray,
  readJson,
  readMatch,
  readObject,
  readRecord,
  run,
  sha256,
  writeJson,
} from "./common.mjs";
import { releaseFetch } from "./release-fetch.mjs";

/**
 * Identity of one installed SDK/CLI graph.
 * @typedef {object} HostIdentity
 * @property {string} directory
 * @property {string} packageDir
 * @property {Record<string, string>} packageDirs
 * @property {string} version
 * @property {string} index
 * @property {string} cli
 * @property {string} indexSha256
 * @property {string} cliSha256
 * @property {Record<string, string>} cohort
 * @property {{ typebox: unknown }} companions
 * @property {string} runtimeLockSha256
 * @property {string} runtimeGraphSha256
 */

/** @returns {Promise<string>} */
async function maintainedForkMain() {
  const response = await releaseFetch(
    "GitHub",
    "https://api.github.com/repos/fitchmultz/pi/commits/main",
    {
      headers: githubHeaders(),
      attemptTimeoutMs: 30_000,
    },
  );
  assert.ok(response.ok, `GitHub maintained fork: HTTP ${response.status}`);
  const commit = await response.json();
  return readMatch(
    isRecord(commit) ? commit.sha : undefined,
    /^[a-f0-9]{40}$/,
    "Fork host must be pinned to a full commit SHA",
  );
}

/**
 * @param {{ host?: string | undefined, officialVersion?: string | undefined, forkRef?: string | undefined, officialInstallerCache?: string | undefined, officialInstallerSha256?: string | undefined }} [targets]
 * @returns {Promise<{ officialVersion: string, forkRef: string, officialInstallerSha256?: string }>}
 */
export async function resolveHostTargets({
  host = "both",
  officialVersion,
  forkRef,
  officialInstallerCache,
  officialInstallerSha256,
} = {}) {
  assert.ok(["both", "official", "fork"].includes(host), "Host must be both, official or fork");
  let ref = "";
  if (host !== "official") {
    ref =
      forkRef !== undefined && forkRef !== ""
        ? readMatch(forkRef, /^[a-f0-9]{40}$/, "Fork host must be pinned to a full commit SHA")
        : await maintainedForkMain();
  }
  if (host === "fork") {
    return present(officialInstallerCache)
      ? { officialVersion: "", forkRef: ref, officialInstallerSha256: "" }
      : { officialVersion: "", forkRef: ref };
  }
  // npm can publish before the matching GitHub installer. Fail before scheduling any lanes.
  const resolved = await resolveOfficialHost(officialVersion === "" ? "latest" : officialVersion, {
    cachePath: officialInstallerCache,
    cacheSha256: officialInstallerSha256,
  });
  return resolved.cacheSha256 !== undefined
    ? {
        officialVersion: resolved.release.version,
        forkRef: ref,
        officialInstallerSha256: resolved.cacheSha256,
      }
    : { officialVersion: resolved.release.version, forkRef: ref };
}

/**
 * Registry metadata of one published package. Every registry field is retained as provenance.
 * @typedef {Record<string, unknown> & { dist: Record<string, unknown> & { integrity: string } }} PublishedPackage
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
  assert.ok(isRecord(dist) && typeof dist.integrity === "string" && dist.integrity !== "", message);
}

/**
 * @param {string} name
 * @param {string} version
 * @returns {Promise<PublishedPackage>}
 */
async function cohortMember(name, version) {
  const response = await releaseFetch(
    "npm",
    `https://registry.npmjs.org/${encodeURIComponent(name)}/${version}`,
    { attemptTimeoutMs: 30_000 },
  );
  assert.ok(
    response.ok,
    `Pi ${version} cohort is not fully published: ${name} (HTTP ${response.status})`,
  );
  const published = readRecord(await response.json(), `Invalid cohort metadata: ${name}`);
  assert.equal(published.name, name);
  assert.equal(published.version, version, `Unexpected cohort release: ${name}`);
  assertPublishedIntegrity(published, `Missing cohort integrity: ${name}`);
  return published;
}

/**
 * @param {string} [version]
 * @returns {Promise<OfficialRelease>}
 */
export async function officialRelease(version = "latest") {
  assert.match(version, /^(latest|\d+\.\d+\.\d+)$/, "Use an exact stable Pi version or latest");
  const response = await releaseFetch(
    "npm",
    `https://registry.npmjs.org/${encodeURIComponent(codingAgent)}/${version}`,
    { attemptTimeoutMs: 30_000 },
  );
  if (!response.ok) {
    throw new Error(`Official Pi metadata: HTTP ${response.status}`);
  }
  const metadata = readRecord(await response.json(), "Invalid official Pi metadata");
  assert.equal(metadata.name, codingAgent);
  const release = readMatch(metadata.version, /^\d+\.\d+\.\d+$/);
  const { dist } = metadata;
  assert.ok(
    isRecord(dist) && typeof dist.tarball === "string" && dist.tarball !== "",
    "Missing npm provenance",
  );
  assertPublishedIntegrity(metadata, "Missing npm provenance");
  // Pi publishes its workspace cohort together. Check publication before scheduling consumers,
  // and pin the cohort so a later caret-compatible package cannot change this host's identity.
  /** @type {Record<string, string>} */
  const cohort = { [codingAgent]: release };
  /** @type {Record<string, PublishedPackage>} */
  const packages = { [codingAgent]: metadata };
  const pending = [metadata];
  for (const pkg of pending) {
    for (const name of Object.keys(pkg.dependencies ?? {})) {
      if (!name.startsWith("@earendil-works/") || cohort[name] !== undefined) {
        continue;
      }
      const published = await cohortMember(name, release);
      cohort[name] = release;
      packages[name] = published;
      pending.push(published);
    }
  }
  return {
    version: release,
    integrity: metadata.dist.integrity,
    tarball: dist.tarball,
    gitHead: metadata.gitHead,
    cohort,
    packages,
  };
}

/** @param {Buffer} bytes */
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

/**
 * @param {Buffer} bytes
 * @returns {unknown}
 */
const parseJson = (bytes) => JSON.parse(bytes.toString("utf8"));

const piApi = "https://api.github.com/repos/earendil-works/pi";
const installerManifestAsset = "pi-coding-agent-install-package.json";
const installerLockAsset = "pi-coding-agent-install-package-lock.json";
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
 * @returns {Promise<Buffer>}
 */
async function installerInput(url, headers) {
  const response = await releaseFetch("GitHub", url, {
    headers,
    attemptTimeoutMs: 30_000,
  });
  assert.ok(response.ok, `Official installer input: ${url} (HTTP ${response.status})`);
  return Buffer.from(await response.arrayBuffer());
}

/** @param {unknown} value */
const gitObject = (value) =>
  readRecord(readRecord(value, sourceCommitMessage).object, sourceCommitMessage);

/**
 * Confirms the stable GitHub release of `tag` and resolves the source commit it identifies.
 * @param {string} tag
 * @returns {Promise<{ publication: Record<string, unknown>, sourceRef: string }>}
 */
async function officialPublication(tag) {
  const headers = githubHeaders();
  const [release, ref] = await Promise.all([
    installerInput(`${piApi}/releases/tags/${tag}`, headers).then(parseJson),
    installerInput(`${piApi}/git/ref/tags/${tag}`, headers).then(parseJson),
  ]);
  const publication = readRecord(release, `Invalid official release: ${tag}`);
  assert.equal(publication.tag_name, tag);
  assert.equal(publication.draft, false);
  assert.equal(publication.prerelease, false);
  let object = gitObject(ref);
  if (object.type === "tag") {
    const { sha } = object;
    assert.ok(typeof sha === "string", sourceCommitMessage);
    object = gitObject(parseJson(await installerInput(`${piApi}/git/tags/${sha}`, headers)));
  }
  assert.equal(object.type, "commit", sourceCommitMessage);
  return { publication, sourceRef: readMatch(object.sha, /^[a-f0-9]{40}$/) };
}

/**
 * Downloads one official installer asset after checking its release URL and published digest.
 * @param {readonly Record<string, unknown>[]} assets
 * @param {string} tag
 * @param {string} name
 * @returns {Promise<Buffer>}
 */
async function installerAsset(assets, tag, name) {
  const [asset, ...others] = assets.filter((candidate) => candidate.name === name);
  assert.ok(
    asset !== undefined && others.length === 0,
    `Missing/ambiguous official installer asset: ${name}`,
  );
  const url = `https://github.com/earendil-works/pi/releases/download/${tag}/${name}`;
  assert.equal(asset.browser_download_url, url);
  const bytes = await installerInput(url, {});
  assert.equal(
    asset.digest,
    `sha256:${digest(bytes)}`,
    `Changed official installer asset: ${name}`,
  );
  return bytes;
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
  assert.equal(entry.version, release.version, `Official lock version mismatch: ${name}`);
  assert.ok(entry.resolved === published.dist.tarball, `Official lock artifact mismatch: ${name}`);
  for (const key of cohortDeclarations) {
    assert.ok(
      isDeepStrictEqual(entry[key] ?? {}, published[key] ?? {}),
      `Official lock declaration mismatch: ${name}/${key}`,
    );
  }
  if (entry.integrity !== undefined) {
    assert.equal(
      entry.integrity,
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
      entry.integrity = publishedIntegrity(entry, name, release);
      cohort[name] = release.version;
    }
    const { integrity, resolved } = entry;
    assert.ok(
      typeof integrity === "string" &&
        integrity !== "" &&
        typeof resolved === "string" &&
        resolved.startsWith("https://registry.npmjs.org/"),
      `Unfrozen official runtime package: ${path}`,
    );
  }
  return cohort;
}

/**
 * Downloads the vendor installer of `release` and verifies its provenance before installation.
 * @param {OfficialRelease} release
 */
async function officialInstaller(release) {
  const tag = `v${release.version}`;
  const { publication, sourceRef } = await officialPublication(tag);
  const assets = readArray(publication.assets, `Invalid official release: ${tag}`).map((asset) =>
    readRecord(asset, `Invalid official release asset: ${tag}`),
  );
  const [manifestBytes, lockBytes, sumsBytes] = await Promise.all([
    installerAsset(assets, tag, installerManifestAsset),
    installerAsset(assets, tag, installerLockAsset),
    installerAsset(assets, tag, "SHA256SUMS"),
  ]);
  const sums = sumsBytes.toString("utf8").trim().split("\n");
  for (const { asset, bytes, source } of [
    { asset: installerManifestAsset, bytes: manifestBytes, source: "package.json" },
    { asset: installerLockAsset, bytes: lockBytes, source: "package-lock.json" },
  ]) {
    assert.ok(
      sums.includes(`${digest(bytes)}  ${asset}`),
      `Official SHA256SUMS mismatch: ${asset}`,
    );
    const locked = await installerInput(
      `https://raw.githubusercontent.com/earendil-works/pi/${sourceRef}/packages/coding-agent/install-lock/${source}`,
      {},
    );
    assert.ok(
      digest(locked) === digest(bytes),
      "Official installer differs from its release's source lock",
    );
  }
  const manifest = readRecord(parseJson(manifestBytes), "Invalid official installer manifest");
  const lock = readRecord(parseJson(lockBytes), "Invalid official installer lock");
  assert.equal(manifest.name, `${codingAgent}-install`);
  assert.equal(manifest.version, release.version);
  assert.deepEqual(manifest.dependencies, { [codingAgent]: release.version });
  assert.equal(lock.lockfileVersion, 3);
  const packages = readRecord(lock.packages, "Invalid official installer lock");
  const root = readRecord(packages[""], "Invalid official installer lock");
  assert.equal(root.version, release.version);
  assert.deepEqual(root.dependencies, manifest.dependencies);
  assert.ok(
    isDeepStrictEqual(freezeOfficialLock(packages, release), release.cohort),
    "Official installer cohort differs from the resolved release",
  );
  return {
    manifest,
    lock,
    provenance: {
      sourceRef,
      releaseUrl: publication.html_url,
      manifestSha256: digest(manifestBytes),
      lockSha256: digest(lockBytes),
      sumsSha256: digest(sumsBytes),
    },
  };
}

/**
 * @typedef {Awaited<ReturnType<typeof officialInstaller>>} OfficialInstaller
 * @typedef {{ cachePath?: string | undefined, cacheSha256?: string | undefined }} OfficialInstallerCache
 */

/** @param {unknown} value @param {string} expectedVersion @returns {OfficialRelease} */
function readCachedRelease(value, expectedVersion) {
  const release = readRecord(value, "Invalid cached official release");
  const version = readMatch(release.version, /^\d+\.\d+\.\d+$/, "Invalid cached official version");
  assert.ok(version === expectedVersion, "Cached official installer version mismatch");
  const integrity = readMatch(release.integrity, /^.+$/, "Invalid cached official integrity");
  const tarball = readMatch(release.tarball, /^.+$/, "Invalid cached official tarball");
  const rawCohort = readRecord(release.cohort, "Invalid cached official cohort");
  /** @type {Record<string, string>} */
  const cohort = {};
  for (const [name, member] of Object.entries(rawCohort)) {
    cohort[name] = readMatch(member, /^\d+\.\d+\.\d+$/, `Invalid cached cohort version: ${name}`);
  }
  const rawPackages = readRecord(release.packages, "Invalid cached official packages");
  /** @type {Record<string, PublishedPackage>} */
  const packages = {};
  for (const [name, pkg] of Object.entries(rawPackages)) {
    const record = readRecord(pkg, `Invalid cached cohort package: ${name}`);
    assertPublishedIntegrity(record, `Missing cached cohort integrity: ${name}`);
    packages[name] = record;
  }
  return { version, integrity, tarball, gitHead: release.gitHead, cohort, packages };
}

/** @param {unknown} value @param {string} expectedVersion @returns {OfficialInstaller} */
function readCachedInstaller(value, expectedVersion) {
  const installer = readRecord(value, "Invalid cached official installer");
  const manifest = readRecord(installer.manifest, "Invalid cached official installer manifest");
  const lock = readRecord(installer.lock, "Invalid cached official installer lock");
  const rawProvenance = readRecord(
    installer.provenance,
    "Invalid cached official installer provenance",
  );
  assert.equal(manifest.version, expectedVersion, "Cached official installer manifest mismatch");
  assert.equal(lock.lockfileVersion, 3, "Invalid cached official installer lock");
  return {
    manifest,
    lock,
    provenance: {
      sourceRef: readMatch(rawProvenance.sourceRef, /^[a-f0-9]{40}$/),
      releaseUrl: rawProvenance.releaseUrl,
      manifestSha256: readMatch(rawProvenance.manifestSha256, /^[a-f0-9]{64}$/),
      lockSha256: readMatch(rawProvenance.lockSha256, /^[a-f0-9]{64}$/),
      sumsSha256: readMatch(rawProvenance.sumsSha256, /^[a-f0-9]{64}$/),
    },
  };
}

/**
 * Reads a digest-verified official installer bundle written earlier in the same workflow run.
 * @param {string | undefined} cachePath
 * @param {string} expectedVersion
 * @param {string | undefined} expectedSha256
 * @returns {{ release: OfficialRelease, installer: OfficialInstaller } | null}
 */
function readOfficialInstallerCache(cachePath, expectedVersion, expectedSha256) {
  if (
    !present(cachePath) ||
    !present(expectedSha256) ||
    !/^\d+\.\d+\.\d+$/.test(expectedVersion) ||
    !existsSync(cachePath)
  ) {
    return null;
  }
  const expected = readMatch(
    expectedSha256,
    /^[a-f0-9]{64}$/,
    "Invalid official installer cache digest",
  );
  const bytes = readFileSync(cachePath);
  assert.ok(digest(bytes) === expected, "Cached official installer digest mismatch");
  const bundle = readRecord(parseJson(bytes), "Invalid cached official installer bundle");
  assert.equal(bundle.schema, 1, "Unsupported cached official installer schema");
  return {
    release: readCachedRelease(bundle.release, expectedVersion),
    installer: readCachedInstaller(bundle.installer, expectedVersion),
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
  writeFileSync(cachePath, bytes);
  return digest(bytes);
}

/**
 * Resolves and verifies the official release and installer, reusing a digest-verified cache file when available.
 * @param {string} [version]
 * @param {OfficialInstallerCache} [cache]
 */
async function resolveOfficialHost(version = "latest", cache = {}) {
  const cached = readOfficialInstallerCache(cache.cachePath, version, cache.cacheSha256);
  if (cached !== null) {
    return {
      ...cached,
      cacheSha256: readMatch(cache.cacheSha256, /^[a-f0-9]{64}$/),
    };
  }
  const release = await officialRelease(version);
  const installer = await officialInstaller(release);
  const cacheSha256 = present(cache.cachePath)
    ? writeOfficialInstallerCache(cache.cachePath, release, installer)
    : undefined;
  return { release, installer, cacheSha256 };
}

/**
 * Pi package versions in an `npm ls --all --json` dependency tree, in traversal order.
 * @param {unknown} [dependencies]
 * @returns {Generator<[string, string], void, undefined>}
 */
function* cohortVersions(dependencies = {}) {
  for (const [name, value] of Object.entries(
    readRecord(dependencies, "Invalid npm dependency tree"),
  )) {
    const dependency = readRecord(value, `Invalid npm dependency tree: ${name}`);
    const { version } = dependency;
    if (name.startsWith("@earendil-works/") && version !== undefined) {
      assert.ok(
        typeof version === "string" && version !== "",
        `Invalid npm dependency tree: ${name}`,
      );
      yield [name, version];
    }
    yield* cohortVersions(dependency.dependencies);
  }
}

/**
 * Entry names, file contents and symlink targets beneath `root`, in the order hashed into the
 * runtime graph identity.
 * @param {string} root
 * @param {string} [prefix]
 * @returns {Generator<string | Buffer, void, undefined>}
 */
function* graphEntries(root, prefix = "") {
  const entries = readdirSync(root, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  for (const entry of entries) {
    const path = join(root, entry.name);
    yield `${prefix}${entry.name}\0`;
    if (entry.isDirectory()) {
      yield* graphEntries(path, `${prefix}${entry.name}/`);
    } else {
      yield entry.isSymbolicLink() ? `link:${readlinkSync(path)}` : readFileSync(path);
    }
    yield "\0";
  }
}

/**
 * @param {string} directory
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {HostIdentity}
 */
export function hostIdentity(directory, env = process.env) {
  const packageDir = realpathSync.native(join(directory, "node_modules", codingAgent));
  const root = resolve(packageDir, "../../..");
  const message = `Invalid package manifest: ${packageDir}`;
  const manifest = readRecord(readJson(join(packageDir, "package.json")), message);
  const { bin, version } = manifest;
  assert.ok(isRecord(bin) && typeof bin.pi === "string" && typeof version === "string", message);
  const index = join(packageDir, "dist", "index.js");
  const cli = join(packageDir, bin.pi);
  /** @type {unknown} */
  const tree = JSON.parse(run("npm", ["ls", "--all", "--json"], { cwd: root, env, quiet: true }));
  /** @type {Record<string, string>} */
  const cohort = {};
  const dependencies = readRecord(tree, "Invalid npm dependency tree").dependencies;
  for (const [name, member] of cohortVersions(dependencies)) {
    const previous = cohort[name];
    if (previous !== undefined) {
      assert.ok(previous === member, `Mixed host versions of ${name}`);
    }
    cohort[name] = member;
  }
  const typeboxManifest = modules.findPackageJSON("typebox", pathToFileURL(index));
  assert.ok(typeboxManifest !== undefined, `Host does not supply typebox: ${root}`);
  const typebox = readRecord(
    readJson(typeboxManifest),
    `Invalid package manifest: ${typeboxManifest}`,
  );
  const companions = { typebox: typebox.version };
  /** @type {Record<string, string>} */
  const packageDirs = {};
  for (const name of Object.keys(cohort)) {
    packageDirs[name] = realpathSync.native(join(root, "node_modules", name));
  }
  packageDirs.typebox = realpathSync.native(dirname(typeboxManifest));
  const graph = createHash("sha256");
  for (const chunk of graphEntries(join(root, "node_modules"))) {
    graph.update(chunk);
  }
  return {
    directory: root,
    packageDir,
    packageDirs,
    version,
    index,
    cli,
    indexSha256: sha256(index),
    cliSha256: sha256(cli),
    cohort,
    companions,
    runtimeLockSha256: sha256(join(root, "package-lock.json")),
    runtimeGraphSha256: graph.digest("hex"),
  };
}

const forkInstallFiles = new Set([
  "package.json",
  "package-lock.json",
  "install-lock/package.json",
  "install-lock/package-lock.json",
]);

/**
 * @param {string} target
 * @param {Record<string, unknown>} pkg
 * @param {readonly unknown[]} artifacts
 */
function verifyForkPackage(target, pkg, artifacts) {
  const { file, name } = pkg;
  assert.ok(typeof file === "string" && typeof name === "string", "Invalid fork artifact receipt");
  const tarball = resolve(target, file);
  assert.match(
    file,
    /^tarballs\/[^/\\]+\.tgz$/,
    "Fork archive must stay in its artifact directory",
  );
  assert.equal(sha256(tarball), pkg.sha256, `Changed fork artifact: ${name}`);
  assert.deepEqual(
    artifacts.find((artifact) => isRecord(artifact) && artifact.name === name),
    { name, version: pkg.version, tarball: file, integrity: pkg.integrity },
    "Fork receipt differs from native artifact identity",
  );
  assert.equal(
    `sha512-${createHash("sha512").update(readFileSync(tarball)).digest("base64")}`,
    pkg.integrity,
  );
}

/**
 * @param {string} target
 * @returns {Record<string, unknown>}
 */
export function verifyForkArtifact(target) {
  const receipt = readRecord(
    readJson(join(target, "receipt.json")),
    "Invalid fork artifact receipt",
  );
  const ref = readMatch(receipt.ref, /^[a-f0-9]{40}$/);
  assert.equal(
    sha256(join(target, "manifest.json")),
    receipt.artifactManifestSha256,
    "Changed fork artifact manifest",
  );
  const artifacts = readRecord(
    readJson(join(target, "manifest.json")),
    "Invalid fork artifact manifest",
  );
  assert.deepEqual(
    artifacts.source,
    { commit: ref, dirty: false },
    "Fork artifacts do not identify the exact clean source",
  );
  const installFiles = readRecord(
    receipt.installFiles,
    "Fork artifact must carry source and consumer installer inputs",
  );
  for (const [file, hash] of Object.entries(installFiles)) {
    assert.ok(forkInstallFiles.has(file), "Unexpected fork install input");
    assert.equal(sha256(join(target, file)), hash, `Changed fork install input: ${file}`);
  }
  assert.equal(
    Object.keys(installFiles).length,
    4,
    "Fork artifact must carry source and consumer installer inputs",
  );
  const packages = readArray(receipt.packages, "Invalid fork artifact receipt").map((pkg) =>
    readRecord(pkg, "Invalid fork artifact receipt"),
  );
  const artifactPackages = readArray(artifacts.packages, "Invalid fork artifact manifest");
  for (const pkg of packages) {
    verifyForkPackage(target, pkg, artifactPackages);
  }
  assert.ok(
    artifactPackages.length === packages.length,
    "Fork package count differs from manifest",
  );
  assert.ok(
    packages.some((pkg) => pkg.name === codingAgent),
    "Fork artifact does not contain coding-agent",
  );
  return receipt;
}

/**
 * @param {string} directory
 * @param {NodeJS.ProcessEnv} env
 * @returns {HostIdentity}
 */
function installHost(directory, env) {
  run("npm", ["ci", "--ignore-scripts", "--omit=dev", "--include=optional"], {
    cwd: directory,
    env,
  });
  return hostIdentity(directory, env);
}

/**
 * Installs the exact official release or verified fork artifact `target` in `directory`.
 * @param {string} directory
 * @param {"official" | "fork"} flavor
 * @param {string} target
 * @param {NodeJS.ProcessEnv} env
 * @param {OfficialInstallerCache} [installerCache]
 */
export async function prepareHost(
  directory,
  flavor,
  target,
  env,
  installerCache = {
    cachePath: process.env.PI_OFFICIAL_INSTALLER_CACHE,
    cacheSha256: process.env.PI_OFFICIAL_INSTALLER_SHA256,
  },
) {
  mkdirSync(directory, { recursive: true });
  if (flavor === "official") {
    const { release, installer } = await resolveOfficialHost(target, installerCache);
    const provenance = { ...release, installer: installer.provenance };
    writeJson(join(directory, "package.json"), installer.manifest);
    writeJson(join(directory, "package-lock.json"), installer.lock);
    const identity = installHost(directory, env);
    assert.ok(
      identity.version === provenance.version,
      "Installed official version differs from release",
    );
    assert.ok(
      isDeepStrictEqual(identity.cohort, provenance.cohort),
      "Installed official cohort differs from the resolved release",
    );
    const lock = readRecord(
      readJson(join(directory, "package-lock.json")),
      "Invalid installed lock",
    );
    const installed = readRecord(lock.packages, "Invalid installed lock")[
      `node_modules/${codingAgent}`
    ];
    assert.equal(readRecord(installed, "Invalid installed lock").integrity, provenance.integrity);
    return { flavor, ...identity, provenance };
  }
  assert.equal(flavor, "fork");
  const provenance = verifyForkArtifact(target);
  cpSync(target, directory, { recursive: true });
  return { flavor, ...installHost(directory, env), provenance };
}

/** @type {readonly (keyof HostIdentity)[]} */
const preservedIdentity = [
  "directory",
  "packageDir",
  "packageDirs",
  "runtimeLockSha256",
  "runtimeGraphSha256",
];

/** @param {string} name */
const suppliedByHost = (name) => name.startsWith("@earendil-works/") || name === "typebox";

// Exact match for Pi's HOST_PROVIDED_EXTENSION_PACKAGES (resource-loader.ts / docs/packages.md);
// other cohort packages (pi-schema, pi-codemode, pi-mcp, pi-telemetry) are not loader-aliased.
const hostProvidedExtensionPackages = new Set([
  "@earendil-works/pi-agent-core",
  "@earendil-works/pi-ai",
  "@earendil-works/pi-coding-agent",
  "@earendil-works/pi-tui",
  "@mariozechner/pi-agent-core",
  "@mariozechner/pi-ai",
  "@mariozechner/pi-coding-agent",
  "@mariozechner/pi-tui",
  "@sinclair/typebox",
  "typebox",
]);

/**
 * Ensures host-provided Pi extension packages are never installed in runtime
 * dependencies and always use wildcard `"*"` ranges in `peerDependencies`.
 * @param {Readonly<Record<string, unknown>>} manifest
 * @param {string} file
 */
export function assertHostProvidedPackages(manifest, file) {
  const message = `Invalid package manifest: ${file}`;
  for (const field of ["dependencies", "optionalDependencies"]) {
    const group = readRecord(manifest[field] ?? {}, message);
    const forbidden = Object.keys(group)
      .filter((name) => hostProvidedExtensionPackages.has(name))
      .toSorted();
    assert.deepEqual(
      forbidden,
      [],
      `Host-provided Pi packages must not appear in ${file} ${field} (${forbidden.join(", ")}); move exact baseline pins to devDependencies and declare runtime host imports in peerDependencies with "*"`,
    );
  }
  const peers = readRecord(manifest.peerDependencies ?? {}, message);
  const nonWildcard = Object.entries(peers)
    .filter(([name, range]) => hostProvidedExtensionPackages.has(name) && range !== "*")
    .toSorted(([left], [right]) => left.localeCompare(right))
    .map(([name, range]) => `${name}: ${JSON.stringify(range)}`);
  assert.deepEqual(
    nonWildcard,
    [],
    `Host-provided Pi packages in ${file} peerDependencies must use "*" (${nonWildcard.join(", ")}); put exact version floors in devDependencies, not peerDependencies`,
  );
}

/**
 * @param {unknown} overrides
 * @param {Record<string, string>} specifiers
 * @returns {Record<string, unknown>}
 */
function hostOverrides(overrides, specifiers) {
  const names = Object.keys(specifiers);
  const retained = Object.entries(
    readRecord(overrides ?? {}, "Invalid development overrides"),
  ).filter(([key]) => !names.some((name) => key.startsWith(`${name}@`)));
  return { ...Object.fromEntries(retained), ...specifiers };
}

/**
 * Points the development manifest's Pi and typebox dependencies at the selected host.
 * @param {string} file
 * @param {Record<string, string>} specifiers
 */
export function writeDevelopmentManifest(file, specifiers) {
  const message = `Invalid development manifest: ${file}`;
  const manifest = readRecord(readJson(file), message);
  assertHostProvidedPackages(manifest, file);
  manifest.devDependencies ??= {};
  const dependencies = readRecord(manifest.dependencies ?? {}, message);
  const devDependencies = readRecord(manifest.devDependencies, message);
  const optionalDependencies = readRecord(manifest.optionalDependencies ?? {}, message);
  for (const group of [dependencies, devDependencies, optionalDependencies]) {
    for (const name of Object.keys(group).filter(suppliedByHost)) {
      const specifier = specifiers[name];
      if (
        specifier === undefined &&
        group === devDependencies &&
        !hostProvidedExtensionPackages.has(name)
      ) {
        continue;
      }
      assert.ok(specifier !== undefined, `Selected host does not supply ${name}`);
      group[name] = specifier;
    }
  }
  for (const [name, specifier] of Object.entries(specifiers)) {
    if (dependencies[name] === undefined && optionalDependencies[name] === undefined) {
      devDependencies[name] = specifier;
    }
  }
  // Exact development overrides must not conflict with the selected host's file: dependencies.
  manifest.overrides = hostOverrides(manifest.overrides, specifiers);
  writeJson(file, manifest);
}

/**
 * Node resolves imports from a package's real path. Only loader aliases are host
 * singletons; ordinary cohort packages belong beside the checkout's peers.
 * @param {string} directory
 * @param {HostIdentity} host
 */
function installDevelopmentCohort(directory, host) {
  const installed = join(directory, "node_modules");
  for (const [name, source] of Object.entries(host.packageDirs)) {
    const target = join(installed, name);
    assert.ok(
      realpathSync.native(target) === source,
      `Development imports resolved a different ${name}`,
    );
    if (hostProvidedExtensionPackages.has(name)) {
      continue;
    }
    const manifest = readObject(join(source, "package.json"));
    const nested = join(source, "node_modules");
    unlinkSync(target);
    cpSync(source, target, {
      recursive: true,
      verbatimSymlinks: true,
      filter: (path) => path !== nested,
    });
    assert.ok(
      isDeepStrictEqual(readObject(join(target, "package.json")), manifest),
      `Development copy differs from the selected ${name}`,
    );

    // Share the checkout's selected cohort. Keep every other host resolution
    // intact and let Node find peers the host omits in the checkout.
    const dependencies = {
      ...readRecord(manifest.dependencies ?? {}),
      ...readRecord(manifest.optionalDependencies ?? {}),
      ...readRecord(manifest.peerDependencies ?? {}),
    };
    for (const dependency of Object.keys(dependencies)) {
      const local = join(nested, dependency);
      const from = existsSync(local) ? local : join(host.directory, "node_modules", dependency);
      const root = join(installed, dependency);
      if (!existsSync(from) || from === host.packageDirs[dependency]) {
        continue;
      }
      if (existsSync(root) && realpathSync.native(root) === realpathSync.native(from)) {
        continue;
      }
      const link = join(target, "node_modules", dependency);
      mkdirSync(dirname(link), { recursive: true });
      symlinkSync(from, link, "dir");
    }
  }
}

/**
 * Resolves the development checkout's imports and types from the prepared host graph.
 * @param {string} directory
 * @param {HostIdentity} host
 * @param {NodeJS.ProcessEnv} env
 * @returns {HostIdentity}
 */
export function selectDevelopmentHost(directory, host, env) {
  const file = join(directory, "package.json");
  const original = readFileSync(file);
  const lockFile = join(directory, "package-lock.json");
  const originalLock = existsSync(lockFile) ? readFileSync(lockFile) : null;
  /** @type {Record<string, string>} */
  const specifiers = {};
  for (const [name, path] of Object.entries(host.packageDirs)) {
    specifiers[name] = `file:${path.replaceAll("\\", "/")}`;
  }
  writeDevelopmentManifest(file, specifiers);
  try {
    // npm links external directories without reinstalling the prepared host's dependencies.
    run("npm", ["install", "--ignore-scripts", "--install-links=false"], { cwd: directory, env });
    installDevelopmentCohort(directory, host);
    const selected = hostIdentity(directory, env);
    for (const key of preservedIdentity) {
      assert.ok(
        isDeepStrictEqual(selected[key], host[key]),
        `Development selection changed the prepared host's ${key}`,
      );
    }
    return selected;
  } finally {
    // Test distribution metadata unchanged while imports/types use the selected installed graph.
    writeFileSync(file, original);
    if (originalLock) {
      writeFileSync(lockFile, originalLock);
    } else {
      rmSync(lockFile, { force: true });
    }
  }
}
