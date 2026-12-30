import { normalizeRepoUrl, NPM_REGISTRY } from "./npm-registry.mjs";
import { isRecord, readArray, readRecord, records, string } from "./validation.mjs";
import assert from "node:assert/strict";

/** @param {unknown} value @param {string} name */
export function registryData(value, name) {
  const data = readRecord(value);
  assert.equal(data["name"], name);
  assert.ok(
    records(data["maintainers"] ?? []).some((maintainer) => maintainer["name"] === "fitchmultz"),
    "npm package is not maintained by fitchmultz",
  );
  const versions = readRecord(data["versions"] ?? {});
  const tag = readRecord(data["dist-tags"] ?? {})["latest"];
  const latest = typeof tag === "string" && Object.hasOwn(versions, tag) ? tag : undefined;
  return { versions, latest };
}

/** @param {unknown} value @returns {string | undefined} */
export function publishedIntegrity(value) {
  return isRecord(value) &&
    isRecord(value["dist"]) &&
    typeof value["dist"]["integrity"] === "string"
    ? value["dist"]["integrity"]
    : undefined;
}

/** @param {unknown} value @param {string} field */
function optionalBoolean(value, field) {
  if (value === undefined) {
    return false;
  }
  assert.ok(typeof value === "boolean", `GitHub release ${field} must be a boolean`);
  return value;
}

/** @param {unknown} value */
export function githubRelease(value) {
  const release = readRecord(value);
  return {
    tag_name: string(release["tag_name"]),
    draft: optionalBoolean(release["draft"], "draft"),
    prerelease: optionalBoolean(release["prerelease"], "prerelease"),
    body: string(release["body"] ?? ""),
    assets: records(release["assets"] ?? []),
  };
}

export const registry = NPM_REGISTRY;

const stableVersionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

/** @param {unknown} value @returns {value is string} */
export function isStableVersion(value) {
  return (
    typeof value === "string" &&
    stableVersionPattern.test(value) &&
    value.split(".").every((part) => Number.isSafeInteger(Number(part)))
  );
}

/** @param {unknown} version @returns {[number,number,number]} */
export function versionParts(version) {
  if (!isStableVersion(version)) {
    assert.fail(
      typeof version === "string" && stableVersionPattern.test(version)
        ? "Version components exceed the safe integer range"
        : "Automatic releases require a stable x.y.z version",
    );
  }
  const [major, minor, patch] = version.split(".").map(Number);
  assert.ok(major !== undefined && minor !== undefined && patch !== undefined);
  return [major, minor, patch];
}

/** @param {string} candidate @param {string} latest */
export function newer(candidate, latest) {
  const left = versionParts(candidate);
  const right = versionParts(latest);
  for (const index of /** @type {const} */ ([0, 1, 2])) {
    if (left[index] !== right[index]) {
      return left[index] > right[index];
    }
  }
  return false;
}

const forbiddenPublishKeys = new Set([
  "provenance-file",
  "dry-run",
  "strict-ssl",
  "proxy",
  "https-proxy",
  "http-proxy",
  "noproxy",
  "ca",
  "cafile",
  "cert",
  "key",
  "userconfig",
  "globalconfig",
  "replace-registry-host",
  "ignore-scripts",
]);

/** @param {import("./fleet.mjs").FleetEntry|undefined} entry @param {string} repository @param {Record<string,unknown>} manifest */
export function identity(entry, repository, manifest) {
  assert.ok(
    entry?.npmPackage !== undefined && entry.npmPackage !== "" && entry.npmRelease === "automatic",
    "Repository has no enabled, owned npm release channel",
  );
  assert.equal(
    manifest["name"],
    entry.npmPackage,
    "Package name differs from the owned npm channel",
  );
  assert.ok(
    manifest["private"] === undefined || manifest["private"] === false,
    "Private packages cannot be released",
  );
  versionParts(manifest["version"]);
  const url =
    typeof manifest["repository"] === "string"
      ? manifest["repository"]
      : readRecord(manifest["repository"] ?? {})["url"];
  assert.ok(
    normalizeRepoUrl(string(url, "Package repository identity differs from its caller")) ===
      `https://github.com/${repository}`,
    "Package repository identity differs from its caller",
  );
  const config = readRecord(manifest["publishConfig"] ?? {});
  /** @param {Record<string,unknown>|readonly unknown[]} object */
  function inspect(object) {
    for (const [key, value] of Object.entries(object)) {
      assert.ok(
        !/auth|password|username|token|otp|certfile|keyfile/i.test(key),
        "Credential-shaped publishConfig is forbidden",
      );
      assert.ok(
        !forbiddenPublishKeys.has(key.toLowerCase()),
        `Forbidden publishConfig key: ${key}`,
      );
      if (value !== null && typeof value === "object") {
        inspect(Array.isArray(value) ? readArray(value) : readRecord(value));
      }
      if (/registry$/i.test(key)) {
        assert.ok(
          string(value, "Only the public npm registry is allowed").replace(/\/$/, "") ===
            registry.replace(/\/$/, ""),
          "Only the public npm registry is allowed",
        );
      }
    }
  }
  inspect(config);
  assert.ok(
    config["tag"] === undefined || config["tag"] === "latest",
    "Only the latest channel is automated",
  );
  assert.ok(
    config["access"] === undefined || config["access"] === "public",
    "Only public publishing is allowed",
  );
  assert.ok(
    config["provenance"] === undefined || config["provenance"] === true,
    "Automatic releases require npm provenance",
  );
  return { name: entry.npmPackage, version: string(manifest["version"]) };
}

/** @param {string} source */
export const sourceMarker = (source) => `<!-- pi-npm-source: ${source} -->`;
/** @param {unknown} text @returns {string | undefined} */
export function markedSource(text) {
  if (typeof text !== "string") {
    return;
  }
  const matches = [...text.matchAll(/^<!-- pi-npm-source: ([a-f0-9]{40}) -->\r?$/gm)];
  return matches.length === 1 ? matches[0]?.[1] : undefined;
}

/** @param {string} source @param {string} integrity */
export const releaseMarker = (source, integrity) =>
  `<!-- pi-npm-release: ${source} ${integrity} -->`;

/** @param {unknown} text @returns {{ source: string, integrity: string } | undefined} */
export function parseReleaseMarker(text) {
  if (typeof text !== "string") {
    return;
  }
  const matches = [...text.matchAll(/^<!-- pi-npm-release: ([a-f0-9]{40}) (sha512-\S+) -->\r?$/gm)];
  if (matches.length !== 1) {
    return;
  }
  const [, source, integrity] = matches[0] ?? [];
  return source !== undefined && integrity !== undefined ? { source, integrity } : undefined;
}
