import assert from "node:assert/strict";
import { isRecord, readRecord } from "./validation.mjs";

/**
 * Fleet entry fields read by the shared helpers.
 * @typedef {object} FleetEntry
 * @property {string} repo
 * @property {string} [kind]
 * @property {string} [npmPackage]
 * @property {string} [npmRelease]
 * @property {string} [os]
 * @property {string} [staticOs]
 * @property {readonly string[]} [nodes]
 * @property {readonly string[]} [extraPlatforms]
 * @property {readonly string[]} [darwinPaths]
 * @property {Record<string,number>} [contractTimeoutMs]
 * @property {boolean} [releaseQualification]
 */

/**
 * @typedef {{ os: string, node: string, host: "official" | "fork", label: "official" | "fork" }} FleetLane
 */

const defaultNode = "26";

/** @param {unknown} os */
export const darwinRunner = (os) =>
  typeof os === "string" && (os.startsWith("macos-") || os === "xcode-27");

/**
 * @param {string} os
 * @returns {"darwin" | "linux"}
 */
export const runnerPlatform = (os) => {
  if (darwinRunner(os)) {
    return "darwin";
  }
  if (os.startsWith("ubuntu-")) {
    return "linux";
  }
  throw new Error(`Unsupported runner OS: ${os}`);
};

/**
 * @param {string} os
 * @param {string} node
 * @returns {FleetLane[]}
 */
function hostLanes(os, node) {
  return [
    { os, node, host: "official", label: "official" },
    { os, node, host: "fork", label: "fork" },
  ];
}

/**
 * Resolves the required (os, node, host) matrix lanes for one repository entry.
 * Entries without an explicit `nodes` array use the default Node major; entries with `nodes`
 * run the full host x node cross-product.
 * @param {FleetEntry} entry
 * @param {"both" | "official" | "fork"} [hostMode]
 * @returns {FleetLane[]}
 */
export function fleetLanes(entry, hostMode = "both") {
  assert.ok(entry.nodes === undefined || entry.nodes.length > 0, `${entry.repo}: nodes is empty`);
  const primaryOs = entry.os ?? "ubuntu-latest";
  const primary = (entry.nodes ?? [defaultNode]).flatMap((node) => hostLanes(primaryOs, node));
  const extra = (entry.extraPlatforms ?? []).flatMap((os) => hostLanes(os, defaultNode));
  /** @type {Map<string, FleetLane>} */
  const lanes = new Map();
  for (const lane of [...primary, ...extra]) {
    if (hostMode === "both" || lane.host === hostMode) {
      lanes.set(`${lane.os}\0${lane.node}\0${lane.host}`, lane);
    }
  }
  return [...lanes.values()];
}

/**
 * Derives a compatibility entry from a package.json manifest for repositories outside fleet.json.
 * @param {string} repo
 * @param {unknown} manifest
 * @returns {FleetEntry}
 */
export function entryFromManifest(repo, manifest) {
  const record = readRecord(manifest, `Invalid package.json manifest for ${repo}`);
  const pi = isRecord(record["pi"]) ? record["pi"] : {};
  const hasExtensions = Array.isArray(pi["extensions"]) && pi["extensions"].length > 0;
  const osList = Array.isArray(record["os"]) ? record["os"] : [];
  const macOnly = osList.length > 0 && osList.every((value) => value === "darwin");
  return {
    repo,
    kind: hasExtensions ? "extension" : "assets",
    ...(macOnly ? { os: "macos-latest" } : {}),
  };
}
