import { isDeepStrictEqual } from "node:util";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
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
  rmSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import * as modules from "node:module";
import { constants as osConstants } from "node:os";
import { pathToFileURL } from "node:url";
import { githubHeaders } from "./github-actions.mjs";
import { parseJson, readJson, readObject, sha256, writeAtomicFile, writeJson } from "./json-io.mjs";
import { codingAgent } from "./npm-registry.mjs";
import { resolveOfficialHost } from "./official-installer.mjs";
import { run, runAsync } from "./process.mjs";
import {
  compareCodeUnits,
  FULL_SHA_PATTERN,
  isRecord,
  present,
  readArray,
  readMatch,
  readRecord,
} from "./validation.mjs";
import { FORK_INSTALL_FILES } from "./workspace.mjs";
import { releaseFetch } from "./release-fetch.mjs";

/** @import { OfficialInstallerOptions } from "./official-installer.mjs" */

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
    isRecord(commit) ? commit["sha"] : undefined,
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
    yield* cohortVersions(dependency["dependencies"]);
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
  assert.ok(isRecord(bin) && typeof bin["pi"] === "string" && typeof version === "string", message);
  const index = join(packageDir, "dist", "index.js");
  const cli = join(packageDir, bin["pi"]);
  const tree = parseJson(
    run("npm", ["ls", "--all", "--json"], { cwd: root, env, quiet: true }),
    "npm ls --all --json",
  );
  /** @type {Record<string, string>} */
  const cohort = {};
  const dependencies = readRecord(tree, "Invalid npm dependency tree")["dependencies"];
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
  assert.ok(present(typebox["version"]), `Invalid typebox version: ${typeboxManifest}`);
  const companions = { typebox: typebox["version"] };
  /** @type {Record<string, string>} */
  const packageDirs = {};
  for (const name of Object.keys(cohort)) {
    packageDirs[name] = realpathSync.native(join(root, "node_modules", name));
  }
  packageDirs["typebox"] = realpathSync.native(dirname(typeboxManifest));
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
  assert.equal(sha256Hash.digest("hex"), pkg["sha256"], `Changed fork artifact: ${name}`);
  assert.deepEqual(
    artifacts.find((artifact) => isRecord(artifact) && artifact["name"] === name),
    { name, version: pkg["version"], tarball: file, integrity: pkg["integrity"] },
    "Fork receipt differs from native artifact identity",
  );
  assert.equal(
    `sha512-${sha512Hash.digest("base64")}`,
    pkg["integrity"],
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
  const ref = readMatch(receipt["ref"], FULL_SHA_PATTERN, "Invalid fork artifact receipt ref");
  assert.equal(
    sha256(join(target, "manifest.json")),
    receipt["artifactManifestSha256"],
    "Changed fork artifact manifest",
  );
  const artifacts = readRecord(
    readJson(join(target, "manifest.json")),
    "Invalid fork artifact manifest",
  );
  assert.deepEqual(
    artifacts["source"],
    { commit: ref, dirty: false },
    "Fork artifacts do not identify the exact clean source",
  );
  const installFiles = readRecord(
    receipt["installFiles"],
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
  const packages = readArray(receipt["packages"], "Invalid fork artifact receipt").map((pkg) =>
    readRecord(pkg, "Invalid fork artifact receipt"),
  );
  const artifactPackages = readArray(artifacts["packages"], "Invalid fork artifact manifest");
  const seen = new Set();
  for (const pkg of packages) {
    assert.ok(!seen.has(pkg["name"]), `Duplicate fork artifact package: ${String(pkg["name"])}`);
    seen.add(pkg["name"]);
    verifyForkPackage(target, pkg, artifactPackages);
  }
  assert.ok(
    artifactPackages.length === packages.length,
    "Fork package count differs from manifest",
  );
  assert.ok(
    packages.some((pkg) => pkg["name"] === codingAgent),
    "Fork artifact does not contain coding-agent",
  );
  return receipt;
}

/**
 * @param {string} directory
 * @param {NodeJS.ProcessEnv} env
 * @param {AbortSignal | undefined} signal
 * @returns {Promise<HostIdentity>}
 */
async function installHost(directory, env, signal) {
  await runAsync("npm", ["ci", "--ignore-scripts", "--omit=dev", "--include=optional"], {
    cwd: directory,
    env,
    ...(signal === undefined ? {} : { signal }),
  });
  signal?.throwIfAborted();
  return hostIdentity(directory, env);
}

/**
 * Installs the exact official release or verified fork artifact `target` in `directory`.
 * @param {string} directory
 * @param {"official" | "fork"} flavor
 * @param {string} target
 * @param {NodeJS.ProcessEnv} env
 * @param {OfficialInstallerOptions} [installerOptions]
 */
export async function prepareHost(
  directory,
  flavor,
  target,
  env,
  installerOptions = {
    cachePath: process.env["PI_OFFICIAL_INSTALLER_CACHE"],
    cacheSha256: process.env["PI_OFFICIAL_INSTALLER_SHA256"],
  },
) {
  const { signal } = installerOptions;
  signal?.throwIfAborted();
  if (flavor === "official") {
    const { release, installer } = await resolveOfficialHost(target, installerOptions);
    signal?.throwIfAborted();
    const provenance = { ...release, installer: installer.provenance };
    mkdirSync(directory, { recursive: true });
    writeJson(join(directory, "package.json"), installer.manifest);
    writeJson(join(directory, "package-lock.json"), installer.lock);
    const identity = await installHost(directory, env, signal);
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
    const installed = readRecord(lock["packages"], "Invalid installed lock")[
      `node_modules/${codingAgent}`
    ];
    assert.equal(
      readRecord(installed, "Invalid installed lock")["integrity"],
      provenance.integrity,
    );
    return { flavor, ...identity, provenance };
  }
  assert.equal(flavor, "fork", "Host flavor must be official or fork");
  const provenance = verifyForkArtifact(target);
  signal?.throwIfAborted();
  mkdirSync(directory, { recursive: true });
  cpSync(target, directory, { recursive: true });
  return { flavor, ...(await installHost(directory, env, signal)), provenance };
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
  const peers = readRecord(manifest["peerDependencies"] ?? {}, message);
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
  manifest["devDependencies"] ??= {};
  const dependencies = readRecord(manifest["dependencies"] ?? {}, message);
  const devDependencies = readRecord(manifest["devDependencies"], message);
  const optionalDependencies = readRecord(manifest["optionalDependencies"] ?? {}, message);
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
  manifest["overrides"] = hostOverrides(manifest["overrides"], specifiers);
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
      ...readRecord(manifest["dependencies"] ?? {}),
      ...readRecord(manifest["optionalDependencies"] ?? {}),
      ...readRecord(manifest["peerDependencies"] ?? {}),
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
 * Uses the caller's signal when provided, or traps SIGINT/SIGTERM locally for standalone calls.
 * @param {AbortSignal | undefined} outerSignal
 * @returns {{ signal: AbortSignal, release: () => void }}
 */
function selectionSignal(outerSignal) {
  if (outerSignal !== undefined) {
    return { signal: outerSignal, release: () => undefined };
  }
  const controller = new AbortController();
  /** @param {"SIGINT" | "SIGTERM"} name */
  const interrupt = (name) => {
    if (!controller.signal.aborted) {
      process.exitCode = 128 + osConstants.signals[name];
      controller.abort();
    }
  };
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  return {
    signal: controller.signal,
    release: () => {
      process.off("SIGINT", interrupt);
      process.off("SIGTERM", interrupt);
    },
  };
}

/**
 * Resolves the development checkout's imports and types from the prepared host graph.
 * @param {string} directory
 * @param {HostIdentity} host
 * @param {NodeJS.ProcessEnv} env
 * @param {{ signal?: AbortSignal | undefined }} [options]
 * @returns {Promise<HostIdentity>}
 */
export async function selectDevelopmentHost(directory, host, env, options = {}) {
  options.signal?.throwIfAborted();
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
  const { signal, release } = selectionSignal(options.signal);
  try {
    writeDevelopmentManifest(file, specifiers);
    // npm links external directories without reinstalling the prepared host's dependencies.
    await runAsync("npm", ["install", "--ignore-scripts", "--install-links=false"], {
      cwd: directory,
      env,
      signal,
    });
    signal.throwIfAborted();
  } finally {
    try {
      // Test distribution metadata unchanged while imports/types use the selected installed graph.
      try {
        writeAtomicFile(file, original);
      } finally {
        if (originalLock === null) {
          rmSync(lockFile, { force: true });
        } else {
          writeAtomicFile(lockFile, originalLock);
        }
      }
    } finally {
      release();
    }
  }
  installDevelopmentCohort(directory, host);
  const selected = hostIdentity(directory, env);
  for (const key of preservedIdentity) {
    assert.ok(
      isDeepStrictEqual(selected[key], host[key]),
      `Development selection changed the prepared host's ${key}`,
    );
  }
  return selected;
}
