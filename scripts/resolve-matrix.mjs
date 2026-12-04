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
  selected = fleet.filter((entry) => host !== "fork" || entry.kind !== "cli");
} else {
  const names = requested.split(",").filter(Boolean);
  assert.ok(names.length && names.join(",") === requested, `No applicable fleet repository: ${requested} (host: ${host})`);
  const byName = new Map(fleet.map((entry) => [`fitchmultz/${entry.repo}`, entry]));
  const allowUnlisted = process.env.ALLOW_UNLISTED === "true" && names.length === 1;
  selected = [...new Set(names)].map((name) => {
    const entry = byName.get(name);
    if (entry) {
      assert.ok(host !== "fork" || entry.kind !== "cli", `No applicable fleet repository: ${name} (host: ${host})`);
      return entry;
    }
    if (allowUnlisted && /^fitchmultz\/[A-Za-z0-9._-]+$/.test(name)) {
      return { repo: name.slice("fitchmultz/".length), unlisted: true };
    }
    assert.fail(`No applicable fleet repository: ${name} (host: ${host})`);
  });
}
assert.ok(selected.length, `No applicable fleet repository: ${requested} (host: ${host})`);
const needsFork = selected.some((entry) => entry.kind !== "cli");
const targets = needsFork ? await resolveHostTargets({ host, officialVersion: process.env.OFFICIAL_VERSION, forkRef: process.env.FORK_REF })
  : { officialVersion: "", forkRef: process.env.FORK_REF ?? "" };
const { forkRef } = targets;
if (forkRef) assert.match(forkRef, /^[a-f0-9]{40}$/, "Fork host must be pinned to a full commit SHA");
async function github(path) {
  const headers = { Accept: "application/vnd.github+json" };
  if (process.env.GH_TOKEN) headers.Authorization = `Bearer ${process.env.GH_TOKEN}`;
  const response = await fetch(`https://api.github.com/repos/${path}`, { headers });
  if (!response.ok) throw new Error(`GitHub ${path}: HTTP ${response.status}`);
  return response.json();
}
const include = [];
for (const rawEntry of selected) {
  const repository = `fitchmultz/${rawEntry.repo}`;
  const requestedRef = process.env.SOURCE_REF || "main";
  const commit = await github(`${repository}/commits/${encodeURIComponent(requestedRef)}`);
  const ref = commit.sha;
  assert.match(ref, /^[a-f0-9]{40}$/);
  let entry = rawEntry;
  if (rawEntry.unlisted) {
    const file = await github(`${repository}/contents/package.json?ref=${ref}`);
    assert.ok(typeof file.content === "string", `Missing package.json content for ${repository}`);
    const manifest = JSON.parse(Buffer.from(file.content, "base64").toString("utf8"));
    entry = entryFromManifest(rawEntry.repo, manifest);
  }
  for (const lane of fleetLanes(entry, host)) {
    include.push({
      repository,
      repo: entry.repo,
      ref,
      ...lane,
      version: lane.host === "official" ? targets.officialVersion : "",
    });
  }
}
const outputs = { matrix: JSON.stringify({ include }), forkRef, needsFork: String(include.some((lane) => lane.host === "fork")) };
for (const [name, value] of Object.entries(outputs)) {
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
}
console.log(JSON.stringify({ targets: outputs, lanes: include.length }, null, 2));
