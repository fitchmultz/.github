import fleet from "../fleet.json" with { type: "json" };
import { minimatch } from "minimatch";
import assert from "node:assert/strict";
import { entryFromManifest, fleetLanes, runnerPlatform } from "./fleet.mjs";
import { appendGitHubOutput, githubHeaders } from "./github-actions.mjs";
import {
  FULL_SHA_PATTERN,
  isRecord,
  present,
  readArray,
  readMatch,
  readRecord,
  REPO_SLUG_PATTERN,
} from "./validation.mjs";
import { resolveHostTargets } from "./hosts.mjs";
import { releaseFetch } from "./release-fetch.mjs";

/** @import { FleetEntry } from "./fleet.mjs" */
/** @typedef {"auto" | "all" | "linux" | "fleet-pr"} Platforms */

/** @param {readonly FleetEntry[]} inventory @param {string} requested @param {string} host */
function selectEntries(inventory, requested, host) {
  if (requested === "all") {
    return inventory;
  }
  const names = requested.split(",").filter(Boolean);
  assert.ok(
    names.length > 0 && names.join(",") === requested,
    `No applicable fleet repository: ${requested} (host: ${host})`,
  );
  const byName = new Map(inventory.map((entry) => [`fitchmultz/${entry.repo}`, entry]));
  const allowUnlisted = process.env["ALLOW_UNLISTED"] === "true" && names.length === 1;
  return [...new Set(names)].map((name) => {
    const entry = byName.get(name);
    if (entry) {
      return entry;
    }
    const repo = name.slice("fitchmultz/".length);
    if (allowUnlisted && name.startsWith("fitchmultz/") && REPO_SLUG_PATTERN.test(repo)) {
      return { repo, unlisted: true };
    }
    throw new Error(`No applicable fleet repository: ${name} (host: ${host})`);
  });
}

/** @param {string} path */
async function githubResponse(path) {
  const response = await releaseFetch("GitHub", `https://api.github.com/repos/${path}`, {
    headers: githubHeaders(),
    attemptTimeoutMs: 30_000,
  });
  if (!response.ok) {
    throw new Error(`GitHub ${path}: HTTP ${response.status}`);
  }
  return response;
}
/** @param {string} path */
async function github(path) {
  return readRecord(await (await githubResponse(path)).json());
}

/** @param {unknown} file @param {readonly string[]} patterns */
function matchesDarwinPath(file, patterns) {
  const { filename, previous_filename: previous, status } = readRecord(file);
  assert.ok(typeof filename === "string" && filename !== "", "Missing PR file name");
  assert.ok(
    typeof previous === "string" ? previous !== "" : previous === undefined && status !== "renamed",
    "Missing or invalid previous PR file name",
  );
  return [filename, previous].some(
    (path) =>
      typeof path === "string" &&
      patterns.some((pattern) =>
        minimatch(path, pattern, { dot: true, platform: "linux", nocomment: true, nonegate: true }),
      ),
  );
}

/** @param {FleetEntry} entry @param {string} repository @param {string} ref */
async function includeDarwin(entry, repository, ref) {
  const { darwinPaths } = entry;
  if (
    process.env["EVENT"] !== "pull_request" ||
    process.env["FLEET_RUN"] === "true" ||
    darwinPaths === undefined
  ) {
    return true;
  }
  const pull = process.env["PR_NUMBER"] ?? "";
  if (!/^[1-9]\d*$/.test(pull)) {
    return true;
  }
  try {
    return await pullNeedsDarwin(`${repository}/pulls/${pull}`, ref, darwinPaths);
  } catch (error) {
    console.warn(`Could not scope macOS for ${repository}#${pull}: ${String(error)}`);
    return true;
  }
}

/** @param {string} path @param {string} ref @param {readonly string[]} darwinPaths */
async function pullNeedsDarwin(path, ref, darwinPaths) {
  const pageSize = 100;
  const fileLimit = 3000; // GitHub caps the pull request files endpoint at 3,000 files.
  let count = 0;
  for (let page = 1; page <= fileLimit / pageSize; page++) {
    const response = await githubResponse(`${path}/files?per_page=${pageSize}&page=${page}`);
    const files = readArray(await response.json());
    count += files.length;
    if (
      files.length === 0 ||
      count >= fileLimit ||
      files.some((file) => matchesDarwinPath(file, darwinPaths))
    ) {
      return true;
    }
    if (response.headers.get("link")?.includes('rel="next"') !== true) {
      // The files endpoint is live. Never omit lanes based on an incomplete list or a newer PR.
      const pr = await github(path);
      return (
        pr["changed_files"] !== count ||
        (pr["merge_commit_sha"] !== ref && readRecord(pr["head"])["sha"] !== ref)
      );
    }
  }
  return true;
}

/** @param {string} os */
const isLinux = (os) => runnerPlatform(os) === "linux";

/**
 * @param {FleetEntry} entry
 * @param {NonNullable<Parameters<typeof fleetLanes>[1]>} host
 * @param {Platforms} platforms
 * @param {string} repository
 * @param {string} ref
 * @param {boolean} hasStatic
 */
async function platformLanes(entry, host, platforms, repository, ref, hasStatic) {
  const lanes = fleetLanes(
    platforms === "fleet-pr"
      ? { ...entry, extraPlatforms: (entry.extraPlatforms ?? []).filter(isLinux) }
      : entry,
    host,
  );
  const linux = lanes.filter(({ os }) => isLinux(os));
  if (platforms === "all" || platforms === "fleet-pr") {
    return lanes;
  }
  if (platforms === "linux") {
    return linux;
  }
  if (linux.length === lanes.length || (linux.length === 0 && !hasStatic)) {
    return lanes;
  }
  return (await includeDarwin(entry, repository, ref)) ? lanes : linux;
}

function selectedPlatforms() {
  const platforms = process.env["PLATFORMS"] ?? "auto";
  assert.ok(
    platforms === "auto" ||
      platforms === "all" ||
      platforms === "linux" ||
      platforms === "fleet-pr",
    "Platforms must be auto, all, linux or fleet-pr",
  );
  return platforms;
}

/** @param {Record<string, unknown>} file @param {string} source */
function readManifest(file, source) {
  assert.ok(
    typeof file["content"] === "string" &&
      file["content"].trim() !== "" &&
      (file["encoding"] === undefined || file["encoding"] === "base64"),
    `Invalid package.json content for ${source}`,
  );
  const message = `Invalid package.json for ${source}`;
  /** @type {unknown} */
  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(file["content"], "base64").toString("utf8"));
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new SyntaxError(`${message}: ${error.message}`, { cause: error });
    }
    throw error;
  }
  return readRecord(parsed, message);
}

/** @param {readonly FleetEntry[]} [inventory] */
export async function resolveMatrix(inventory = fleet) {
  const requested = process.env["REPOSITORY"] ?? "";
  const docsOnly = process.env["DOCS_ONLY"] === "true";
  const host = process.env["HOST"] ?? "both";
  assert.ok(
    host === "both" || host === "official" || host === "fork",
    "Host must be both, official or fork",
  );
  const platforms = selectedPlatforms();
  const seen = new Set();
  for (const entry of inventory) {
    assert.ok(isRecord(entry), "Invalid fleet.json inventory entry");
    const repo = readMatch(entry.repo, REPO_SLUG_PATTERN, "Invalid fleet.json repository slug");
    assert.ok(!seen.has(repo), `Duplicate fleet.json repository: ${repo}`);
    seen.add(repo);
  }
  const selected = selectEntries(inventory, requested, host);
  assert.ok(selected.length > 0, `No applicable fleet repository: ${requested} (host: ${host})`);
  const { officialVersion, forkRef, officialInstallerSha256 } = docsOnly
    ? { officialVersion: "", forkRef: "", officialInstallerSha256: "" }
    : await resolveHostTargets({
        host,
        officialVersion: process.env["OFFICIAL_VERSION"],
        forkRef: process.env["FORK_REF"],
        officialInstallerCache: process.env["PI_OFFICIAL_INSTALLER_CACHE"],
        officialInstallerSha256: process.env["PI_OFFICIAL_INSTALLER_SHA256"],
      });
  const sourceRef = process.env["SOURCE_REF"];
  const requestedRef = present(sourceRef) ? sourceRef : "main";
  const targets = await Promise.all(
    selected.map(async (rawEntry) => {
      const repository = `fitchmultz/${rawEntry.repo}`;
      const commit = await github(`${repository}/commits/${encodeURIComponent(requestedRef)}`);
      const ref = readMatch(
        commit["sha"],
        FULL_SHA_PATTERN,
        `Invalid commit SHA for ${repository}@${requestedRef}`,
      );
      const treeMessage = `Invalid tree SHA for ${repository}@${requestedRef}`;
      const tree = readMatch(
        readRecord(readRecord(commit["commit"], treeMessage)["tree"], treeMessage)["sha"],
        FULL_SHA_PATTERN,
        treeMessage,
      );
      const file = await github(`${repository}/contents/package.json?ref=${ref}`);
      const manifest = readManifest(file, `${repository}@${ref}`);
      const scripts = readRecord(
        manifest["scripts"] ?? {},
        `Invalid package.json scripts for ${repository}@${ref}`,
      );
      const entry = "unlisted" in rawEntry ? entryFromManifest(rawEntry.repo, manifest) : rawEntry;
      const hasStatic = ["check:static", "check:runtime"].every(
        (name) => typeof scripts[name] === "string" && scripts[name].trim() !== "",
      );
      assert.ok(
        !docsOnly || hasStatic,
        `${repository} needs check:static and check:runtime for docs-only qualification`,
      );
      const source = { repository, repo: entry.repo, ref };
      const lanes = docsOnly
        ? []
        : await platformLanes(entry, host, platforms, repository, ref, hasStatic);
      const staticOs = entry.staticOs ?? entry.os ?? "ubuntu-latest";
      if (hasStatic) {
        runnerPlatform(staticOs);
      }
      return {
        tree,
        staticJob: hasStatic ? { ...source, os: staticOs } : null,
        lanes: lanes.map((lane) => ({
          repository,
          repo: entry.repo,
          ref,
          os: lane.os,
          node: lane.node,
          host: lane.host,
          label: lane.label,
          hasStatic,
          version: lane.host === "official" ? officialVersion : "",
        })),
      };
    }),
  );
  const include = targets.flatMap((target) => target.lanes);
  const staticJobs = targets.map((target) => target.staticJob).filter(Boolean);
  assert.ok(
    include.length > 0 || staticJobs.length > 0,
    `No qualification jobs for ${requested} with platforms: ${platforms}`,
  );
  const outputs = {
    matrix: JSON.stringify({ include }),
    "static-matrix": JSON.stringify({ include: staticJobs }),
    forkRef,
    officialVersion,
    officialInstallerSha256: officialInstallerSha256 ?? "",
    testedTree: targets.length === 1 ? (targets[0]?.tree ?? "") : "",
  };
  appendGitHubOutput(outputs);
  console.log(JSON.stringify({ targets: outputs, lanes: include.length }, null, 2));
}

if (import.meta.main) {
  await resolveMatrix();
}
