import fleet from "../fleet.json" with { type: "json" };
import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";
import { entryFromManifest, fleetLanes, githubHeaders, readRecord, string } from "./common.mjs";
import { resolveHostTargets } from "./hosts.mjs";
import { releaseFetch } from "./release-fetch.mjs";

const requested = process.env.REPOSITORY ?? "";
const docsOnly = process.env.DOCS_ONLY === "true";
const host = process.env.HOST ?? "both";
assert.ok(
  host === "both" || host === "official" || host === "fork",
  "Host must be both, official or fork",
);
let selected;
if (requested === "all") {
  selected = fleet;
} else {
  const names = requested.split(",").filter(Boolean);
  assert.ok(
    names.length > 0 && names.join(",") === requested,
    `No applicable fleet repository: ${requested} (host: ${host})`,
  );
  const byName = new Map(fleet.map((entry) => [`fitchmultz/${entry.repo}`, entry]));
  const allowUnlisted = process.env.ALLOW_UNLISTED === "true" && names.length === 1;
  selected = [...new Set(names)].map((name) => {
    const entry = byName.get(name);
    if (entry) {
      return entry;
    }
    if (allowUnlisted && /^fitchmultz\/[A-Za-z0-9._-]+$/.test(name)) {
      return { repo: name.slice("fitchmultz/".length), unlisted: true };
    }
    throw new Error(`No applicable fleet repository: ${name} (host: ${host})`);
  });
}
assert.ok(selected.length > 0, `No applicable fleet repository: ${requested} (host: ${host})`);
const { officialVersion, forkRef, officialInstallerSha256 } = docsOnly
  ? { officialVersion: "", forkRef: "", officialInstallerSha256: "" }
  : await resolveHostTargets({
      host,
      officialVersion: process.env.OFFICIAL_VERSION,
      forkRef: process.env.FORK_REF,
      officialInstallerCache: process.env.PI_OFFICIAL_INSTALLER_CACHE,
      officialInstallerSha256: process.env.PI_OFFICIAL_INSTALLER_SHA256,
    });
if (forkRef !== "") {
  assert.match(forkRef, /^[a-f0-9]{40}$/, "Fork host must be pinned to a full commit SHA");
}
/** @param {string} path */
async function github(path) {
  const headers = githubHeaders();
  const response = await releaseFetch("GitHub", `https://api.github.com/repos/${path}`, {
    headers,
  });
  if (!response.ok) {
    throw new Error(`GitHub ${path}: HTTP ${response.status}`);
  }
  return readRecord(await response.json());
}
const targets = await Promise.all(
  selected.map(async (rawEntry) => {
    const repository = `fitchmultz/${rawEntry.repo}`;
    const requestedRef =
      process.env.SOURCE_REF === "" ? "main" : (process.env.SOURCE_REF ?? "main");
    const commit = await github(`${repository}/commits/${encodeURIComponent(requestedRef)}`);
    const ref = string(commit.sha);
    assert.match(ref, /^[a-f0-9]{40}$/);
    const file = await github(`${repository}/contents/package.json?ref=${ref}`);
    assert.ok(typeof file.content === "string", `Missing package.json content for ${repository}`);
    const manifest = readRecord(JSON.parse(Buffer.from(file.content, "base64").toString("utf8")));
    const scripts = readRecord(manifest.scripts ?? {});
    const entry = "unlisted" in rawEntry ? entryFromManifest(rawEntry.repo, manifest) : rawEntry;
    const hasStatic = ["check:static", "check:runtime"].every(
      (name) => typeof scripts[name] === "string" && scripts[name].trim() !== "",
    );
    assert.ok(
      !docsOnly || hasStatic,
      `${repository} needs check:static and check:runtime for docs-only qualification`,
    );
    const source = { repository, repo: entry.repo, ref };
    return {
      tree: readRecord(readRecord(commit.commit).tree).sha,
      staticJob: hasStatic
        ? { ...source, os: entry.staticOs ?? entry.os ?? "ubuntu-latest" }
        : null,
      lanes: (docsOnly ? [] : fleetLanes(entry, host)).map((lane) => ({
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
const outputs = {
  matrix: JSON.stringify({ include }),
  "static-matrix": JSON.stringify({ include: staticJobs }),
  forkRef,
  officialVersion,
  officialInstallerSha256: officialInstallerSha256 ?? "",
  testedTree: targets.length === 1 ? targets[0]?.tree : "",
};
for (const [name, value] of Object.entries(outputs)) {
  if (process.env.GITHUB_OUTPUT !== undefined && process.env.GITHUB_OUTPUT !== "") {
    appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${String(value)}\n`);
  }
}
console.log(JSON.stringify({ targets: outputs, lanes: include.length }, null, 2));
