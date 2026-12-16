import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";
import { entryFromManifest, fleetLanes, readJson } from "./common.mjs";
import { resolveHostTargets } from "./hosts.mjs";

const fleet = readJson(new URL("../fleet.json", import.meta.url));
const requested = process.env.REPOSITORY ?? "";
const host = process.env.HOST ?? "both";
assert.ok(["both", "fork"].includes(host), "Host must be both or fork");
let selected;
if (requested === "all") {
  selected = fleet;
} else {
  const names = requested.split(",").filter(Boolean);
  assert.ok(names.length && names.join(",") === requested, `No applicable fleet repository: ${requested} (host: ${host})`);
  const byName = new Map(fleet.map((entry) => [`fitchmultz/${entry.repo}`, entry]));
  const allowUnlisted = process.env.ALLOW_UNLISTED === "true" && names.length === 1;
  selected = [...new Set(names)].map((name) => {
    const entry = byName.get(name);
    if (entry) return entry;
    if (allowUnlisted && /^fitchmultz\/[A-Za-z0-9._-]+$/.test(name)) {
      return { repo: name.slice("fitchmultz/".length), unlisted: true };
    }
    assert.fail(`No applicable fleet repository: ${name} (host: ${host})`);
  });
}
assert.ok(selected.length, `No applicable fleet repository: ${requested} (host: ${host})`);
const { officialVersion, forkRef } = await resolveHostTargets({
  host, officialVersion: process.env.OFFICIAL_VERSION, forkRef: process.env.FORK_REF,
});
if (forkRef) assert.match(forkRef, /^[a-f0-9]{40}$/, "Fork host must be pinned to a full commit SHA");
async function github(path) {
  const headers = { Accept: "application/vnd.github+json" };
  if (process.env.GH_TOKEN) headers.Authorization = `Bearer ${process.env.GH_TOKEN}`;
  const response = await fetch(`https://api.github.com/repos/${path}`, { headers });
  if (!response.ok) throw new Error(`GitHub ${path}: HTTP ${response.status}`);
  return response.json();
}
const targets = await Promise.all(selected.map(async (rawEntry) => {
  const repository = `fitchmultz/${rawEntry.repo}`;
  const requestedRef = process.env.SOURCE_REF || "main";
  const commit = await github(`${repository}/commits/${encodeURIComponent(requestedRef)}`);
  const ref = commit.sha;
  assert.match(ref, /^[a-f0-9]{40}$/);
  const file = await github(`${repository}/contents/package.json?ref=${ref}`);
  assert.ok(typeof file.content === "string", `Missing package.json content for ${repository}`);
  const manifest = JSON.parse(Buffer.from(file.content, "base64").toString("utf8"));
  const entry = rawEntry.unlisted ? entryFromManifest(rawEntry.repo, manifest) : rawEntry;
  const hasStatic = ["check:static", "check:runtime"].every((name) =>
    typeof manifest.scripts?.[name] === "string" && manifest.scripts[name].trim() !== "");
  const source = { repository, repo: entry.repo, ref };
  return {
    tree: commit.commit.tree.sha,
    staticJob: hasStatic ? { ...source, os: entry.os ?? "ubuntu-latest" } : null,
    lanes: fleetLanes(entry, host).map((lane) => ({
      ...source, ...lane, hasStatic, version: lane.host === "official" ? officialVersion : "",
    })),
  };
}));
const include = targets.flatMap((target) => target.lanes);
const staticJobs = targets.map((target) => target.staticJob).filter(Boolean);
const outputs = {
  matrix: JSON.stringify({ include }),
  "static-matrix": JSON.stringify({ include: staticJobs }),
  forkRef, officialVersion,
  testedTree: targets.length === 1 ? targets[0].tree : "",
};
for (const [name, value] of Object.entries(outputs)) {
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
}
console.log(JSON.stringify({ targets: outputs, lanes: include.length }, null, 2));
