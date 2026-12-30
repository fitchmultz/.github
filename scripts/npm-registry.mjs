import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { isRecord } from "./validation.mjs";

/** @import { FleetEntry } from "./fleet.mjs" */

export const codingAgent = "@earendil-works/pi-coding-agent";
export const NPM_REGISTRY = "https://registry.npmjs.org/";

/**
 * @param {string} url
 * @returns {string}
 */
export const normalizeRepoUrl = (url) =>
  url
    .replace(/^git\+/, "")
    .replace(/\.git\/?$/, "")
    .replace(/\/$/, "");

/**
 * Published `latest` fields that qualification reads; every other registry field is retained.
 * @typedef {Record<string, unknown> & {
 *   version: string,
 *   repository: Record<string, unknown> & { url: string },
 *   dist: Record<string, unknown> & { integrity: string },
 * }} PublishedMetadata
 */

/**
 * @param {unknown} value
 * @returns {value is PublishedMetadata}
 */
function isPublishedMetadata(value) {
  if (!isRecord(value)) {
    return false;
  }
  const { version, repository, dist } = value;
  return (
    typeof version === "string" &&
    /^\d+\.\d+\.\d+$/.test(version) &&
    isRecord(repository) &&
    typeof repository["url"] === "string" &&
    repository["url"].length > 0 &&
    isRecord(dist) &&
    typeof dist["integrity"] === "string" &&
    dist["integrity"].startsWith("sha512-")
  );
}

/**
 * npm 11 prints one package record; npm 12.2.0 prints the same record in a singleton array.
 * @param {string} stdout
 * @param {string} name
 * @returns {PublishedMetadata}
 */
function parsePublishedMetadata(stdout, name) {
  /** @type {unknown} */
  const parsed = JSON.parse(stdout);
  /** @type {unknown} */
  const metadata = Array.isArray(parsed) && parsed.length === 1 ? parsed[0] : parsed;
  assert.ok(
    isPublishedMetadata(metadata) && metadata["name"] === name,
    `Invalid published npm metadata for ${name}: expected one package record with exact version, source and integrity`,
  );
  return metadata;
}

/**
 * spawnSync leaves stdout/stderr undefined when the process cannot start, although its
 * declarations promise strings.
 * @param {string | null | undefined} text
 * @param {NodeJS.WriteStream} stream
 */
function forwardOutput(text, stream) {
  if (typeof text === "string" && text !== "") {
    stream.write(text);
  }
}

/**
 * Reads published `latest` metadata; fails on registry 404 or any other npm error.
 * @param {FleetEntry & { npmPackage: string }} entry
 * @param {readonly string[]} args
 * @param {{ env?: NodeJS.ProcessEnv | undefined, timeout?: number | undefined }} [options]
 * @returns {PublishedMetadata}
 */
export function publishedMetadata(entry, args, { env, timeout } = {}) {
  const command = ["view", `${entry.npmPackage}@latest`, "--json", ...args];
  console.log(`$ npm ${command.join(" ")}`);
  const result = spawnSync("npm", command, {
    encoding: "utf8",
    env,
    timeout,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error === undefined && result.status === 0) {
    try {
      return parsePublishedMetadata(result.stdout, entry.npmPackage);
    } catch (error) {
      if (error instanceof SyntaxError) {
        forwardOutput(result.stdout, process.stdout);
        forwardOutput(result.stderr, process.stderr);
        throw new SyntaxError(`Invalid JSON from npm view ${entry.npmPackage}@latest`, {
          cause: error,
        });
      }
      throw error;
    }
  }
  forwardOutput(result.stdout, process.stdout);
  forwardOutput(result.stderr, process.stderr);
  if (result.error) {
    throw result.error;
  }
  throw new Error(`npm exited ${String(result.status)} (${result.signal ?? "no signal"})`);
}
