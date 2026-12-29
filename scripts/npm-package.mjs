import assert from "node:assert/strict";
import { hash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  matchesGlob,
  normalize,
  relative,
  sep,
} from "node:path";
import {
  isRecord,
  readObject,
  readRecord,
  readArray,
  string,
  run,
  stageSource,
} from "./common.mjs";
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
  const plugins = isRecord(manifest.chord) ? manifest.chord.plugins : undefined;
  if (!Array.isArray(plugins)) {
    return [];
  }
  const patterns = readArray(plugins).flatMap((path) =>
    typeof path === "string" && path !== "" && !isAbsolute(path) && !path.split("/").includes("..")
      ? [normalize(path).replace(/\/$/, "")]
      : [],
  );
  const allPaths = [...paths()];
  const manifests = new Set(
    allPaths.filter(
      (path) =>
        basename(path) === "plugin.json" &&
        patterns.some((pattern) =>
          /[*?]/.test(pattern) ? matchesGlob(dirname(path), pattern) : dirname(path) === pattern,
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
      if (readRecord(JSON.parse(prefix + JSON.stringify(probe) + suffix)).version === probe) {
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

/**
 * Stages `source`, a clean checkout of the commit to release, in `development` and builds it the way every release
 * candidate is built: imports and types resolve from the prepared `official` host, and the locked dependencies
 * that `npm pack` bundles are installed after the build. Package commands receive only `env`.
 */
/** @param {string} source @param {string} development @param {import("./hosts.mjs").HostIdentity} official @param {NodeJS.ProcessEnv} env */
export function buildPackage(source, development, official, env) {
  stageSource(source, development);
  if (existsSync(join(development, ".npmrc"))) {
    assert.ok(
      !/auth|password|username|token|otp|certfile|keyfile/i.test(
        readFileSync(join(development, ".npmrc"), "utf8"),
      ),
      "Project npm configuration must not contain credentials",
    );
  }
  run("npm", ["ci", "--ignore-scripts", "--dry-run"], { cwd: development, env });
  selectDevelopmentHost(development, official, env);
  run("npm", ["run", "build", "--if-present"], { cwd: development, env });
  // Pack reviewed bundled dependencies, retaining the output compiled against the selected latest SDK.
  run("npm", ["ci", "--ignore-scripts"], { cwd: development, env });
}

/** Packs the built `development` directory into `destination` and returns npm's record of the one tarball. */
/** @param {string} development @param {string} destination @param {NodeJS.ProcessEnv} env */
export function packPackage(development, destination, env) {
  /** @type {unknown} */
  const packedJson = JSON.parse(
    run("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", destination], {
      cwd: development,
      env,
      quiet: true,
    }),
  );
  const packed = packResult(packedJson);
  assert.ok(basename(packed.filename) === packed.filename, "Expected a tarball basename");
  for (const file of readArray(packed.files)) {
    const path = string(readRecord(file).path);
    assert.ok(
      !/(^|\/)(\.git|\.pi|\.env[^/]*|\.npmrc|\.artifacts|\.debug|\.dogfood|\.DS_Store)(\/|$)/.test(
        path,
      ),
      `Private/repository state in tarball: ${path}`,
    );
  }
  return packed;
}

/** @param {unknown} value */
export function packResult(value) {
  const results = Array.isArray(value) ? readArray(value) : Object.values(readRecord(value));
  assert.equal(results.length, 1);
  const result = readRecord(results[0]);
  return {
    name: result.name,
    version: result.version,
    files: result.files,
    filename: string(result.filename),
    integrity: string(result.integrity),
  };
}

/**
 * Downloads the tarball of `published`, one version's registry metadata, into `directory` and returns its path.
 * The bytes must match the integrity the registry records for that version.
 */
/** @param {Record<string,unknown>} published @param {string} directory */
export async function publishedTarball(published, directory) {
  const { tarball, integrity } = readRecord(published.dist ?? {});
  assert.ok(
    typeof tarball === "string" && typeof integrity === "string" && integrity.startsWith("sha512-"),
    "Published version has no tarball URL with a sha512 integrity",
  );
  const response = await releaseFetch("npm", tarball);
  assert.ok(response.ok, `Published tarball: HTTP ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  assert.ok(
    `sha512-${hash("sha512", bytes, "base64")}` === integrity,
    "Published tarball differs from its registry integrity",
  );
  const file = join(directory, "published.tgz");
  writeFileSync(file, bytes);
  return file;
}

// Each packed file's path within the package, mapped to where it was extracted.
/** @param {string} tarball @param {string} directory @param {NodeJS.ProcessEnv} env */
function packedFiles(tarball, directory, env) {
  mkdirSync(directory, { recursive: true });
  run("tar", ["-xzf", basename(tarball), "-C", directory], {
    cwd: dirname(tarball),
    env,
    quiet: true,
  });
  const root = join(directory, "package");
  assert.ok(existsSync(root), "Tarball has no package directory");
  return new Map(
    readdirSync(root, { recursive: true, withFileTypes: true })
      .filter((entry) => !entry.isDirectory())
      .map((entry) => {
        const file = join(entry.parentPath, entry.name);
        return [relative(root, file).split(sep).join("/"), file];
      }),
  );
}

// Ignore project tooling and root-only dependency settings, but keep install hooks.
/** @param {string} file */
function installedManifest(file) {
  const manifest = readObject(file);
  delete manifest.version;
  delete manifest.devDependencies;
  delete manifest.overrides;
  delete manifest.packageManager;
  delete manifest.devEngines;
  if (manifest.scripts !== null && typeof manifest.scripts === "object") {
    const scripts = Object.fromEntries(
      Object.entries(manifest.scripts).filter(([name]) => installScripts.has(name)),
    );
    if (Object.keys(scripts).length === 0) {
      delete manifest.scripts;
    } else {
      manifest.scripts = scripts;
    }
  }
  return JSON.stringify(manifest);
}

/** @param {string} candidate @param {string} published @param {{candidate:unknown,published:unknown}|undefined} versions */
function sameFile(candidate, published, versions) {
  const [left, right] = [lstatSync(candidate), lstatSync(published)];
  if (!left.isFile() || !right.isFile() || (left.mode & 0o111) !== (right.mode & 0o111)) {
    return false;
  }
  if (versions) {
    const now = pluginVersion(readFileSync(candidate, "utf8"));
    const before = previousPluginVersion(readFileSync(published, "utf8"));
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
  return readFileSync(candidate).equals(readFileSync(published));
}

/**
 * Names the first packed file that differs between the `candidate` and `published` tarballs, or returns null when
 * an installation of either is the same package: every file has the same bytes and executable bits, apart from
 * `CHANGELOG.md`, `changelog.d/` and the manifest fields excluded by installedManifest.
 * Both tarballs are extracted beneath `directory`.
 */
/** @param {string} candidate @param {string} published @param {string} directory @param {NodeJS.ProcessEnv} env */
export function packageDifference(candidate, published, directory, env) {
  const built = packedFiles(candidate, join(directory, "candidate"), env);
  const released = packedFiles(published, join(directory, "published"), env);
  const manifest = built.get("package.json");
  const previous = released.get("package.json");
  const current = manifest === undefined ? {} : readObject(manifest);
  const plugins = new Set(pluginFiles(current, () => built.keys()));
  const versions =
    plugins.size > 0 && previous !== undefined
      ? { candidate: current.version, published: readObject(previous).version }
      : undefined;
  for (const path of [...new Set([...built.keys(), ...released.keys()])].sort()) {
    if (path === "CHANGELOG.md" || path.startsWith("changelog.d/")) {
      continue;
    }
    const [now, before] = [built.get(path), released.get(path)];
    if (now === undefined || before === undefined) {
      return `${path} is ${now !== undefined ? "new" : "no longer packed"}`;
    }
    if (
      path === "package.json"
        ? installedManifest(now) !== installedManifest(before)
        : !sameFile(now, before, plugins.has(path) ? versions : undefined)
    ) {
      return `${path} differs`;
    }
  }
  return null;
}
