import { isDeepStrictEqual } from "node:util";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  readSync,
  realpathSync,
  renameSync,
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
  compareCodeUnits,
  FORK_INSTALL_FILES,
  FULL_SHA_PATTERN,
  githubHeaders,
  isRecord,
  NPM_REGISTRY,
  present,
  readArray,
  readJson,
  readMatch,
  readObject,
  readRecord,
  run,
  sha256,
  sha256Hex,
  SHA256_PATTERN,
  writeJson,
} from "./common.mjs";
import { releaseFetch } from "./release-fetch.mjs";

export const exactVersionPattern = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;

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
  const url = "https://api.github.com/repos/fitchmultz/pi/commits/main";
  const response = await releaseFetch("GitHub", url, {
    headers: githubHeaders(),
    attemptTimeoutMs: 30_000,
  });
  assert.ok(response.ok, `GitHub maintained fork: HTTP ${response.status}`);
  const commit = parseJson(await response.text(), url);
  return readMatch(
    isRecord(commit) ? commit.sha : undefined,
    FULL_SHA_PATTERN,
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
        ? readMatch(forkRef, FULL_SHA_PATTERN, "Fork host must be pinned to a full commit SHA")
        : await maintainedForkMain();
  }
  if (host === "fork") {
    return { officialVersion: "", forkRef: ref };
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
  assert.ok(isRecord(dist) && present(dist.integrity) && present(dist.tarball), message);
}

/**
 * @param {string} name
 * @param {string} version
 * @returns {Promise<PublishedPackage>}
 */
async function cohortMember(name, version) {
  const url = `${NPM_REGISTRY}${encodeURIComponent(name)}/${version}`;
  const response = await releaseFetch("npm", url, { attemptTimeoutMs: 30_000 });
  assert.ok(
    response.ok,
    `Pi ${version} cohort is not fully published: ${name} (HTTP ${response.status})`,
  );
  const published = readRecord(
    parseJson(await response.text(), url),
    `Invalid cohort metadata: ${name}`,
  );
  assert.equal(published.name, name, `Unexpected cohort package: ${name}`);
  assert.equal(published.version, version, `Unexpected cohort release: ${name}`);
  assertPublishedIntegrity(published, `Missing cohort integrity or tarball: ${name}`);
  return published;
}

/**
 * @param {string} [version]
 * @returns {Promise<OfficialRelease>}
 */
export async function officialRelease(version = "latest") {
  assert.ok(
    version === "latest" || exactVersionPattern.test(version),
    "Use an exact stable Pi version or latest",
  );
  const url = `${NPM_REGISTRY}${encodeURIComponent(codingAgent)}/${version}`;
  const response = await releaseFetch("npm", url, { attemptTimeoutMs: 30_000 });
  if (!response.ok) {
    throw new Error(`Official Pi metadata for ${codingAgent}@${version}: HTTP ${response.status}`);
  }
  const metadata = readRecord(
    parseJson(await response.text(), url),
    "Invalid official Pi metadata",
  );
  assert.equal(metadata.name, codingAgent);
  const release = readMatch(metadata.version, exactVersionPattern, "Invalid official Pi version");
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
      pkg.dependencies ?? {},
      `Invalid cohort dependencies: ${String(pkg.name)}`,
    );
    for (const name of Object.keys(dependencies)) {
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
    tarball: metadata.dist.tarball,
    gitHead: metadata.gitHead,
    cohort,
    packages,
  };
}

/**
 * @param {string} text
 * @param {string} label
 * @returns {unknown}
 */
function parseJson(text, label) {
  try {
    return JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new SyntaxError(`${label}: ${error.message}`, { cause: error });
    }
    throw error;
  }
}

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

/** @param {string} url @param {Record<string, string>} headers */
async function installerJson(url, headers) {
  return parseJson((await installerInput(url, headers)).toString("utf8"), url);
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
    installerJson(`${piApi}/releases/tags/${tag}`, headers),
    installerJson(`${piApi}/git/ref/tags/${tag}`, headers),
  ]);
  const publication = readRecord(release, `Invalid official release: ${tag}`);
  assert.equal(publication.tag_name, tag);
  assert.equal(publication.draft, false, `Official release is a draft: ${tag}`);
  assert.equal(publication.prerelease, false, `Official release is a prerelease: ${tag}`);
  let object = gitObject(ref);
  const seen = new Set();
  while (object.type === "tag") {
    const sha = readMatch(object.sha, FULL_SHA_PATTERN, sourceCommitMessage);
    assert.ok(!seen.has(sha), `${sourceCommitMessage}: annotated tag cycle at ${sha}`);
    seen.add(sha);
    object = gitObject(await installerJson(`${piApi}/git/tags/${sha}`, headers));
  }
  assert.equal(object.type, "commit", sourceCommitMessage);
  return { publication, sourceRef: readMatch(object.sha, FULL_SHA_PATTERN, sourceCommitMessage) };
}

/**
 * Downloads one official installer asset after checking its release URL and published digest.
 * @param {readonly Record<string, unknown>[]} assets
 * @param {string} tag
 * @param {string} name
 * @returns {Promise<{ bytes: Buffer, sha256: string }>}
 */
async function installerAsset(assets, tag, name) {
  const [asset, ...others] = assets.filter((candidate) => candidate.name === name);
  assert.ok(
    asset !== undefined && others.length === 0,
    `Missing/ambiguous official installer asset: ${name}`,
  );
  const url = `https://github.com/earendil-works/pi/releases/download/${tag}/${name}`;
  assert.equal(asset.browser_download_url, url, `Official installer asset URL mismatch: ${name}`);
  const message = `Invalid official installer asset digest: ${name}`;
  assert.ok(typeof asset.digest === "string" && asset.digest.startsWith("sha256:"), message);
  const expected = readMatch(asset.digest.slice("sha256:".length), SHA256_PATTERN, message);
  const bytes = await installerInput(url, {});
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
        resolved.startsWith(NPM_REGISTRY),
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
  const [manifestAsset, lockAsset, sumsAsset] = await Promise.all([
    installerAsset(assets, tag, installerManifestAsset),
    installerAsset(assets, tag, installerLockAsset),
    installerAsset(assets, tag, "SHA256SUMS"),
  ]);
  const sums = sumsAsset.bytes.toString("utf8").trim().split(/\r?\n/);
  for (const { name, hash, source } of [
    { name: installerManifestAsset, hash: manifestAsset.sha256, source: "package.json" },
    { name: installerLockAsset, hash: lockAsset.sha256, source: "package-lock.json" },
  ]) {
    assert.ok(sums.includes(`${hash}  ${name}`), `Official SHA256SUMS mismatch: ${name}`);
    const locked = await installerInput(
      `https://raw.githubusercontent.com/earendil-works/pi/${sourceRef}/packages/coding-agent/install-lock/${source}`,
      {},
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
      manifestSha256: manifestAsset.sha256,
      lockSha256: lockAsset.sha256,
      sumsSha256: sumsAsset.sha256,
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
  const version = readMatch(
    release.version,
    exactVersionPattern,
    "Invalid cached official version",
  );
  assert.ok(version === expectedVersion, "Cached official installer version mismatch");
  const integrity = readMatch(release.integrity, /^.+$/, "Invalid cached official integrity");
  const tarball = readMatch(release.tarball, /^.+$/, "Invalid cached official tarball");
  const rawCohort = readRecord(release.cohort, "Invalid cached official cohort");
  /** @type {Record<string, string>} */
  const cohort = {};
  for (const [name, member] of Object.entries(rawCohort)) {
    cohort[name] = readMatch(member, exactVersionPattern, `Invalid cached cohort version: ${name}`);
  }
  const rawPackages = readRecord(release.packages, "Invalid cached official packages");
  /** @type {Record<string, PublishedPackage>} */
  const packages = {};
  for (const [name, pkg] of Object.entries(rawPackages)) {
    const record = readRecord(pkg, `Invalid cached cohort package: ${name}`);
    assertPublishedIntegrity(record, `Missing cached cohort integrity or tarball: ${name}`);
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
      sourceRef: readMatch(
        rawProvenance.sourceRef,
        FULL_SHA_PATTERN,
        "Invalid cached official sourceRef",
      ),
      releaseUrl: rawProvenance.releaseUrl,
      manifestSha256: readMatch(
        rawProvenance.manifestSha256,
        SHA256_PATTERN,
        "Invalid cached official manifestSha256",
      ),
      lockSha256: readMatch(
        rawProvenance.lockSha256,
        SHA256_PATTERN,
        "Invalid cached official lockSha256",
      ),
      sumsSha256: readMatch(
        rawProvenance.sumsSha256,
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
  assert.equal(bundle.schema, 1, "Unsupported cached official installer schema");
  return {
    release: readCachedRelease(bundle.release, expectedVersion),
    installer: readCachedInstaller(bundle.installer, expectedVersion),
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
  const temporary = join(dirname(cachePath), `.official-installer-${randomUUID()}.tmp`);
  try {
    writeFileSync(temporary, bytes, { flag: "wx" });
    renameSync(temporary, cachePath);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
  return sha256Hex(bytes);
}

/**
 * Resolves and verifies the official release and installer, reusing a digest-verified cache file when available.
 * @param {string} [version]
 * @param {OfficialInstallerCache} [cache]
 */
async function resolveOfficialHost(version = "latest", cache = {}) {
  const cached = readOfficialInstallerCache(cache.cachePath, version, cache.cacheSha256);
  if (cached !== null) {
    return cached;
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
 * @param {string} path
 * @param {Buffer} buffer
 * @returns {Generator<Buffer, void, undefined>}
 */
function* fileChunks(path, buffer) {
  const fd = openSync(path, "r");
  try {
    let bytes = readSync(fd, buffer);
    while (bytes > 0) {
      yield buffer.subarray(0, bytes);
      bytes = readSync(fd, buffer);
    }
  } finally {
    closeSync(fd);
  }
}

/**
 * Entry names, file contents and symlink targets beneath `root`, in the order hashed into the
 * runtime graph identity.
 * @param {string} root
 * @param {string} [prefix]
 * @param {Buffer} [buffer]
 * @returns {Generator<string | Buffer, void, undefined>}
 */
function* graphEntries(root, prefix = "", buffer = Buffer.allocUnsafe(64 * 1024)) {
  const entries = readdirSync(root, { withFileTypes: true }).sort((a, b) =>
    compareCodeUnits(a.name, b.name),
  );
  for (const entry of entries) {
    const path = join(root, entry.name);
    yield `${prefix}${entry.name}\0`;
    if (entry.isDirectory()) {
      yield "d\0";
      yield* graphEntries(path, `${prefix}${entry.name}/`, buffer);
    } else if (entry.isSymbolicLink()) {
      const target = readlinkSync(path);
      yield `l\0${Buffer.byteLength(target)}\0${target}`;
    } else {
      assert.ok(entry.isFile(), `Unsupported host graph entry: ${path}`);
      const fileHash = createHash("sha256");
      for (const chunk of fileChunks(path, buffer)) {
        fileHash.update(chunk);
      }
      yield `f\0${fileHash.digest("hex")}`;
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
  const tree = parseJson(
    run("npm", ["ls", "--all", "--json"], { cwd: root, env, quiet: true }),
    "npm ls --all --json",
  );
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
  assert.ok(present(typebox.version), `Invalid typebox version: ${typeboxManifest}`);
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

const forkInstallFiles = new Set(FORK_INSTALL_FILES);

/**
 * @param {string} target
 * @param {Record<string, unknown>} pkg
 * @param {readonly unknown[]} artifacts
 */
function verifyForkPackage(target, pkg, artifacts) {
  const { file, name } = pkg;
  assert.ok(typeof file === "string" && typeof name === "string", "Invalid fork artifact receipt");
  assert.match(
    file,
    /^tarballs\/[^/\\]+\.tgz$/,
    "Fork archive must stay in its artifact directory",
  );
  const tarball = resolve(target, file);
  const sha256Hash = createHash("sha256");
  const sha512Hash = createHash("sha512");
  for (const chunk of fileChunks(tarball, Buffer.allocUnsafe(64 * 1024))) {
    sha256Hash.update(chunk);
    sha512Hash.update(chunk);
  }
  assert.equal(sha256Hash.digest("hex"), pkg.sha256, `Changed fork artifact: ${name}`);
  assert.deepEqual(
    artifacts.find((artifact) => isRecord(artifact) && artifact.name === name),
    { name, version: pkg.version, tarball: file, integrity: pkg.integrity },
    "Fork receipt differs from native artifact identity",
  );
  assert.equal(
    `sha512-${sha512Hash.digest("base64")}`,
    pkg.integrity,
    `Changed fork artifact integrity: ${name}`,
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
  const ref = readMatch(receipt.ref, FULL_SHA_PATTERN, "Invalid fork artifact receipt ref");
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
  assert.ok(
    Object.keys(installFiles).length === forkInstallFiles.size,
    "Fork artifact must carry source and consumer installer inputs",
  );
  const packages = readArray(receipt.packages, "Invalid fork artifact receipt").map((pkg) =>
    readRecord(pkg, "Invalid fork artifact receipt"),
  );
  const artifactPackages = readArray(artifacts.packages, "Invalid fork artifact manifest");
  const seen = new Set();
  for (const pkg of packages) {
    assert.ok(!seen.has(pkg.name), `Duplicate fork artifact package: ${String(pkg.name)}`);
    seen.add(pkg.name);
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
  if (flavor === "official") {
    const { release, installer } = await resolveOfficialHost(target, installerCache);
    const provenance = { ...release, installer: installer.provenance };
    mkdirSync(directory, { recursive: true });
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
  assert.equal(flavor, "fork", "Host flavor must be official or fork");
  const provenance = verifyForkArtifact(target);
  mkdirSync(directory, { recursive: true });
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
    .toSorted(([left], [right]) => compareCodeUnits(left, right))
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
    assert.ok(lstatSync(target).isSymbolicLink(), `Development package is not a link: ${name}`);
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
      const candidate = existsSync(local)
        ? local
        : join(host.directory, "node_modules", dependency);
      if (!existsSync(candidate)) {
        continue;
      }
      const from = realpathSync.native(candidate);
      const root = join(installed, dependency);
      if (from === host.packageDirs[dependency]) {
        continue;
      }
      if (existsSync(root) && realpathSync.native(root) === from) {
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
  assert.notEqual(
    realpathSync.native(directory),
    realpathSync.native(host.directory),
    "--source and --directory must be different directories",
  );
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
