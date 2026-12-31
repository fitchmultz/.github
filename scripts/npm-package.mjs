import assert from "node:assert/strict";
import { lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  matchesGlob,
  normalize,
  relative,
  resolve,
  sep,
} from "node:path";
import { readObject, sha512Sri } from "./json-io.mjs";
import { run, runAsync } from "./process.mjs";
import { isRecord, readArray, readRecord, string } from "./validation.mjs";
import { stageSource } from "./workspace.mjs";
import { selectDevelopmentHost } from "./hosts.mjs";
import { releaseFetch } from "./release-fetch.mjs";

// The lifecycle scripts npm runs for an installed package ("npm ci", "npm install" and "npm rebuild" in npm's scripts
// reference). npm runs every other script only for a command given in the package's own directory.
const installScripts = new Set([
  "preinstall",
  "install",
  "postinstall",
  "prepublish",
  "preprepare",
  "prepare",
  "postprepare",
]);

// Pending release-note fragment path under changelog.d/ (excluding README.md).
/** @param {string} path */
export function changelogFragment(path) {
  return /^changelog\.d\/[^/]+\.md$/.test(path) && !/^changelog\.d\/readme\.md$/i.test(path);
}

// Match only paths supplied by the checkout, Git tree, or archive. Never use a declaration as a filesystem path.
/** @param {Record<string,unknown>} manifest @param {()=>Iterable<string>} paths */
export function pluginFiles(manifest, paths) {
  const plugins = isRecord(manifest["chord"]) ? manifest["chord"]["plugins"] : undefined;
  if (!Array.isArray(plugins)) {
    return [];
  }
  const patterns = readArray(plugins).flatMap((path) =>
    typeof path === "string" && path !== "" && !isAbsolute(path) && !path.split("/").includes("..")
      ? [normalize(path).replace(/\/$/, "")]
      : [],
  );
  const allPaths = [...paths()];
  const pluginPaths = allPaths.filter((path) => basename(path) === "plugin.json");
  const literalDirs = new Set(pluginPaths.map((path) => dirname(path)));
  // Brackets and braces were previously literal. Prefer an existing exact declaration.
  const declarations = patterns.map((pattern) => ({
    pattern,
    glob: /[*?[{]/.test(pattern) && (!literalDirs.has(pattern) || /[*?]/.test(pattern)),
  }));
  const manifests = new Set(
    pluginPaths.filter((path) =>
      declarations.some(({ pattern, glob }) =>
        glob ? matchesGlob(dirname(path), pattern) : dirname(path) === pattern,
      ),
    ),
  );
  const pluginDirs = new Set(
    [...manifests].map((path) => dirname(path)).filter((dir) => dir !== "."),
  );
  return allPaths.filter(
    (path) =>
      manifests.has(path) || (basename(path) === "package.json" && pluginDirs.has(dirname(path))),
  );
}

// Split only at the top-level version token. Preserve all other bytes, including
// integers outside JavaScript's safe range and nested copies of the same version.
/** @param {string} text */
export function pluginVersion(text) {
  const { version } = readRecord(JSON.parse(text));
  if (typeof version !== "string") {
    return null;
  }
  const probe = `${version}_`;
  for (const { 0: token, index } of text.matchAll(/"(?:[^"\\]|\\.)*"/g)) {
    if (JSON.parse(token) === version) {
      const prefix = text.slice(0, index);
      const suffix = text.slice(index + token.length);
      if (readRecord(JSON.parse(prefix + JSON.stringify(probe) + suffix))["version"] === probe) {
        return { version, prefix, suffix };
      }
    }
  }
  throw new Error("Could not locate the plugin version");
}

// A broken historical manifest is a substantive change, not a reason to block its repair.
/** @param {string} text */
export function previousPluginVersion(text) {
  try {
    return pluginVersion(text);
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof assert.AssertionError) {
      return;
    }
    throw error;
  }
}

/** @param {string} root */
export function packageBuildPaths(root) {
  // Bundlers can embed paths relative to the source checkout in packed output.
  return {
    development: join(root, "development"),
    officialHost: join(root, "official", "host"),
  };
}

/**
 * Stages `source`, a clean checkout of the commit to release, in `development` and builds it the way every release
 * candidate is built: imports and types resolve from the prepared `official` host, and the locked dependencies
 * that `npm pack` bundles are installed after the build. Package commands receive only `env`.
 * @param {string} source
 * @param {string} development
 * @param {import("./hosts.mjs").HostIdentity} official
 * @param {NodeJS.ProcessEnv} env
 * @param {{ signal?: AbortSignal | undefined }} [options]
 */
export async function buildPackage(source, development, official, env, options = {}) {
  const { signal } = options;
  signal?.throwIfAborted();
  stageSource(source, development);
  const npmrc = join(development, ".npmrc");
  const npmrcStat = lstatSync(npmrc, { throwIfNoEntry: false });
  if (npmrcStat !== undefined) {
    assert.ok(npmrcStat.isFile(), "Project .npmrc must be a regular file");
    assert.ok(
      !/auth|password|username|token|otp|certfile|keyfile|:\/\/[^/\s@]+@/i.test(
        readFileSync(npmrc, "utf8"),
      ),
      "Project npm configuration must not contain credentials",
    );
  }
  const runOptions = { cwd: development, env, ...(signal === undefined ? {} : { signal }) };
  await runAsync("npm", ["ci", "--ignore-scripts", "--dry-run"], runOptions);
  await selectDevelopmentHost(development, official, env, options);
  await runAsync("npm", ["run", "build", "--if-present"], runOptions);
  // Pack reviewed bundled dependencies, retaining the output compiled against the selected latest SDK.
  await runAsync("npm", ["ci", "--ignore-scripts"], runOptions);
}

/** Packs the built `development` directory into `destination` and returns npm's record of the one tarball. */
/**
 * @param {string} development
 * @param {string} destination
 * @param {NodeJS.ProcessEnv} env
 * @param {{ ignoreScripts?: boolean }} [options]
 * @returns {{ name: unknown, version: unknown, files: readonly unknown[], filename: string, integrity: string }}
 */
export function packPackage(development, destination, env, { ignoreScripts = true } = {}) {
  const args = ["pack", "--json", ...(ignoreScripts ? ["--ignore-scripts"] : [])];
  const stdout = run("npm", [...args, "--pack-destination", destination], {
    cwd: development,
    env,
    quiet: true,
  });
  /** @type {unknown} */
  let packedJson;
  try {
    packedJson = JSON.parse(stdout);
  } catch (error) {
    if (error instanceof SyntaxError) {
      if (stdout !== "") {
        process.stdout.write(stdout);
      }
      throw new SyntaxError(`${development}: Invalid JSON from npm pack`, { cause: error });
    }
    throw error;
  }
  try {
    return packResult(packedJson);
  } catch (error) {
    for (const rejected of packEntries(packedJson)) {
      if (isRecord(rejected) && isTarballBasename(rejected["filename"])) {
        rmSync(resolve(development, destination, rejected["filename"]), { force: true });
      }
    }
    throw error;
  }
}

/** @param {unknown} value @returns {readonly unknown[]} */
function packEntries(value) {
  if (Array.isArray(value)) {
    return value;
  }
  return isRecord(value) ? Object.values(value) : [];
}

/** @param {unknown} value @returns {value is string} */
function isTarballBasename(value) {
  return (
    typeof value === "string" &&
    value !== "" &&
    value !== "." &&
    value !== ".." &&
    !/[/\\\0]/.test(value)
  );
}

/** @param {unknown} value @returns {{ name: string, version: string, files: readonly unknown[], filename: string, integrity: string }} */
export function packResult(value) {
  const results = packEntries(value);
  assert.equal(results.length, 1, "npm pack must report exactly one tarball");
  const result = readRecord(results[0]);
  const { filename } = result;
  assert.ok(isTarballBasename(filename), "Expected a tarball basename");
  const files = readArray(result["files"]);
  for (const file of files) {
    const path = string(readRecord(file)["path"]);
    assert.ok(
      !/(^|\/)(\.git|\.pi|\.env[^/]*|\.npmrc|\.artifacts|\.debug|\.dogfood|\.DS_Store)(\/|$)/i.test(
        path,
      ),
      `Private/repository state in tarball: ${path}`,
    );
  }
  return {
    name: string(result["name"]),
    version: string(result["version"]),
    files,
    filename,
    integrity: string(result["integrity"]),
  };
}

/**
 * Downloads the tarball of `published`, one version's registry metadata, into `directory` and returns its path.
 * The bytes must match the integrity the registry records for that version.
 */
/** @param {Record<string,unknown>} published @param {string} directory */
export async function publishedTarball(published, directory) {
  const { tarball, integrity } = readRecord(published["dist"] ?? {});
  assert.ok(
    typeof tarball === "string" &&
      typeof integrity === "string" &&
      /^sha512-[A-Za-z0-9+/]{86}==$/.test(integrity),
    "Published version has no tarball URL with a sha512 integrity",
  );
  const url = URL.parse(tarball);
  assert.ok(url?.protocol === "https:", "Published tarball URL must use HTTPS");
  const response = await releaseFetch("npm", url, { attemptTimeoutMs: 60_000 });
  assert.ok(response.ok, `Published tarball: HTTP ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  assert.ok(
    sha512Sri(bytes) === integrity,
    "Published tarball differs from its registry integrity",
  );
  mkdirSync(directory, { recursive: true });
  const file = join(directory, "published.tgz");
  writeFileSync(file, bytes);
  return file;
}

/** @param {string} inventory @returns {Map<string, number>} */
function validateTarInventory(inventory) {
  const seen = new Set();
  /** @type {Map<string, number>} */
  const executeBits = new Map();
  for (const line of inventory.split("\n").filter(Boolean)) {
    // bsdtar can append "+" for ACLs. Numeric ownership and timestamps also differ from GNU tar.
    const [, mode, path] =
      /^([-d][rwxstST-]{9})\+?\s+(?:\d+\/\d+\s+\d+\s+\d{4}-\d\d-\d\d \d\d:\d\d|\d+\s+\d+\s+\d+\s+\d+\s+[A-Za-z]{3} +\d+ +(?:\d\d:\d\d|\d{4})) (.+)$/.exec(
        line,
      ) ?? [];
    assert.ok(mode !== undefined && path !== undefined, "Unexpected or unsupported tar entry");
    // Reject literal backslashes and escaped ASCII controls before decoding escaped UTF-8.
    assert.ok(
      (path === "package" || path.startsWith("package/")) &&
        !/\\(?:[abfnrtv\\]|0[0-3][0-7]|177)/.test(path) &&
        !path.split("/").includes(".."),
      `Invalid tar entry path: ${path}`,
    );
    const key = path
      .replace(/(?:\\[23][0-7]{2})+/g, (escaped) =>
        Buffer.from(
          escaped
            .slice(1)
            .split("\\")
            .map((byte) => Number.parseInt(byte, 8)),
        ).toString("utf8"),
      )
      .split("/")
      .filter((part) => part !== "" && part !== ".")
      .join("/");
    assert.ok(
      key !== "package" || mode.startsWith("d"),
      "Tarball package root must be a directory",
    );
    assert.ok(!seen.has(key), `Duplicate tar entry: ${path}`);
    seen.add(key);
    if (mode.startsWith("-")) {
      executeBits.set(
        key.slice("package/".length),
        (/[xst]/.test(mode.charAt(3)) ? 0o100 : 0) |
          (/[xst]/.test(mode.charAt(6)) ? 0o010 : 0) |
          (/[xst]/.test(mode.charAt(9)) ? 0o001 : 0),
      );
    }
  }
  return executeBits;
}

/** @typedef {{ file: string, executeBits: number | undefined }} PackedFile */

/** @param {string} tarball @param {string} directory @param {NodeJS.ProcessEnv} env @returns {Map<string, PackedFile>} */
function packedFiles(tarball, directory, env) {
  const archive = resolve(tarball);
  const target = resolve(directory);
  const root = join(target, "package");
  const archiveName = `./${basename(archive)}`;
  const options = {
    cwd: dirname(archive),
    env: { ...env, LC_ALL: "C", TAR_OPTIONS: undefined, QUOTING_STYLE: "escape" },
    quiet: true,
  };
  try {
    mkdirSync(target, { recursive: true });
    rmSync(root, { recursive: true, force: true });
    const modes = validateTarInventory(
      run("tar", ["--numeric-owner", "-tvzf", archiveName], options),
    );
    // Compare archived execute bits without restoring unsafe modes or bypassing the umask.
    run(
      "tar",
      ["--no-same-owner", "--no-same-permissions", "-xzf", archiveName, "-C", target],
      options,
    );
    assert.ok(
      lstatSync(root, { throwIfNoEntry: false })?.isDirectory() === true,
      "Tarball has no package directory",
    );
    return new Map(
      readdirSync(root, { recursive: true, withFileTypes: true })
        .filter(
          (entry) =>
            !entry.isDirectory() || (entry.parentPath === root && entry.name === "package.json"),
        )
        .map((entry) => {
          const file = join(entry.parentPath, entry.name);
          const path = relative(root, file).split(sep).join("/");
          const isDirectory = entry.isDirectory();
          const executeBits = isDirectory ? undefined : modes.get(path);
          assert.ok(
            isDirectory || (entry.isFile() && executeBits !== undefined),
            `No regular tar entry for ${path}`,
          );
          return [path, { file, executeBits }];
        }),
    );
  } catch (cause) {
    throw new Error(`${tarball}: ${cause instanceof Error ? cause.message : String(cause)}`, {
      cause,
    });
  }
}

/** @param {unknown} value @returns {unknown} */
function canonicalManifestValue(value) {
  if (Array.isArray(value)) {
    return value.map(canonicalManifestValue);
  }
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonicalManifestValue(value[key])]),
    );
  }
  return value;
}

// Ignore project tooling and root-only dependency settings, but keep install hooks.
/** @param {string} file */
function installedManifest(file) {
  const manifest = readObject(file);
  delete manifest["version"];
  delete manifest["devDependencies"];
  delete manifest["overrides"];
  delete manifest["packageManager"];
  delete manifest["devEngines"];
  if (isRecord(manifest["scripts"])) {
    const scripts = Object.fromEntries(
      Object.entries(manifest["scripts"]).filter(([name]) => installScripts.has(name)),
    );
    if (Object.keys(scripts).length === 0) {
      delete manifest["scripts"];
    } else {
      manifest["scripts"] = scripts;
    }
  }
  return JSON.stringify(
    Object.fromEntries(
      Object.keys(manifest)
        .sort()
        .map((key) => [
          key,
          key === "exports" || key === "imports"
            ? manifest[key]
            : canonicalManifestValue(manifest[key]),
        ]),
    ),
  );
}

/** @param {string} candidate @param {string} published @param {{candidate:unknown,published:unknown}|undefined} versions */
function sameFile(candidate, published, versions) {
  const candidateBytes = readFileSync(candidate);
  const publishedBytes = readFileSync(published);
  if (versions) {
    const now = pluginVersion(candidateBytes.toString("utf8"));
    const before = previousPluginVersion(publishedBytes.toString("utf8"));
    if (before === undefined) {
      return false;
    }
    if (now && before) {
      if (now.version === versions.candidate && before.version === versions.published) {
        return now.prefix === before.prefix && now.suffix === before.suffix;
      }
      // The same plugin bytes can become stale when only the package version changes.
      if (versions.candidate !== versions.published) {
        return false;
      }
    }
  }
  return candidateBytes.equals(publishedBytes);
}

/** @param {PackedFile | undefined} file */
const nonFileManifest = (file) => file !== undefined && file.executeBits === undefined;

/** @param {PackedFile} candidate @param {PackedFile} published @param {string} path @param {{candidate:unknown,published:unknown}|undefined} versions */
function samePackedFile(candidate, published, path, versions) {
  return (
    candidate.executeBits === published.executeBits &&
    (path === "package.json"
      ? installedManifest(candidate.file) === installedManifest(published.file)
      : sameFile(candidate.file, published.file, versions))
  );
}

/**
 * Names the first packed file that differs between the `candidate` and `published` tarballs, or returns null when
 * an installation of either is the same package: every file has the same bytes and executable bits, apart from
 * `CHANGELOG.md`, top-level changelog fragments, and the manifest fields excluded by installedManifest.
 * Both tarballs are extracted beneath `directory`.
 */
/** @param {string} candidate @param {string} published @param {string} directory @param {NodeJS.ProcessEnv} env */
export function packageDifference(candidate, published, directory, env) {
  const built = packedFiles(candidate, join(directory, "candidate"), env);
  const released = packedFiles(published, join(directory, "published"), env);
  const manifest = built.get("package.json");
  const previous = released.get("package.json");
  if (nonFileManifest(manifest) || nonFileManifest(previous)) {
    return "package.json differs";
  }
  const current = manifest === undefined ? {} : readObject(manifest.file);
  const plugins = new Set(pluginFiles(current, () => built.keys()));
  const versions =
    plugins.size > 0 && previous !== undefined
      ? { candidate: current["version"], published: readObject(previous.file)["version"] }
      : undefined;
  for (const path of [...new Set([...built.keys(), ...released.keys()])].sort()) {
    if (path === "CHANGELOG.md" || /^changelog\.d\/[^/]+\.md$/i.test(path)) {
      continue;
    }
    const [now, before] = [built.get(path), released.get(path)];
    if (now === undefined || before === undefined) {
      return `${path} is ${now !== undefined ? "new" : "no longer packed"}`;
    }
    if (!samePackedFile(now, before, path, plugins.has(path) ? versions : undefined)) {
      return `${path} differs`;
    }
  }
  return null;
}
