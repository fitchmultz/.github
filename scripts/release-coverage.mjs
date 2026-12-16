import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { fleetLanes, isRecord, readJson } from "./common.mjs";
import { isVersionCommit } from "./npm-version.mjs";

const sha = /^[a-f0-9]{40}$/;
const defaultWorkflow = ".github/workflows/pi-compatibility.yml";

function expectedLanes(repository, requiredLanes) {
  if (requiredLanes) return JSON.parse(requiredLanes);
  const entry = readJson(new URL("../fleet.json", import.meta.url)).find((item) => `fitchmultz/${item.repo}` === repository);
  assert.ok(entry);
  return fleetLanes(entry).map(({ os, host, node }) => ({ os, host, node }));
}

function matches(receipt, expected, lanes) {
  return isRecord(receipt) && [receipt.testedSha, receipt.prBase].every((value) => typeof value === "string" && sha.test(value))
    && Object.entries(expected).every(([key, value]) => isDeepStrictEqual(receipt[key], value))
    && Array.isArray(receipt.lanes) && lanes.every((lane) => receipt.lanes.some((actual) => isDeepStrictEqual(actual, lane)));
}

// A batch of merged PRs can point pi-npm-source at the first change. The tree
// actually packaged by the versioner is always the bump's immediate parent.
export async function releaseCoverage(plan, api, receiptFor) {
  try {
    const { source, repository, sourceRef, releaseSource, officialVersion, forkRef, automationRef,
      workflowPath = defaultWorkflow, requiredLanes, extraJson = "{}" } = plan;
    for (const ref of [sourceRef, releaseSource, forkRef, automationRef]) assert.match(ref, sha);
    assert.match(officialVersion, /^\d+\.\d+\.\d+$/);
    const git = (...args) => execFileSync("git", args, { cwd: source, encoding: "utf8" }).trim();
    const parent = git("rev-parse", `${sourceRef}^`);
    const commit = { sha: sourceRef, message: git("show", "-s", "--format=%B", sourceRef) };
    const bump = await isVersionCommit(commit, parent, (ref) => api(`commits/${ref}`), source);
    if (bump?.source !== releaseSource || git("rev-list", "--parents", "-1", sourceRef) !== `${sourceRef} ${parent}`) {
      return { covered: false, reason: "Not a verified version-only commit for this release source" };
    }
    const version = (ref) => JSON.parse(git("show", `${ref}:package.json`)).version;
    const lock = JSON.parse(git("show", `${sourceRef}:package-lock.json`));
    const current = version(sourceRef);
    assert.match(current, /^\d+\.\d+\.\d+$/);
    assert.ok(current !== version(parent) && lock.version === current && lock.packages[""].version === current);
    const testedTree = git("rev-parse", `${parent}^{tree}`);
    const pulls = api(`commits/${parent}/pulls?per_page=100`);
    const prHead = pulls.find((pr) => pr.merged_at && pr.merge_commit_sha === parent && pr.base.ref === "main")?.head.sha;
    if (!prHead) return { covered: false, reason: "No merged main PR for the bump parent" };
    assert.match(prHead, sha);
    const lanes = expectedLanes(repository, requiredLanes);
    assert.ok(Array.isArray(lanes) && lanes.length && lanes.every((lane) =>
      isRecord(lane) && ["os", "host", "node"].every((key) => typeof lane[key] === "string" && lane[key])));
    const extra = JSON.parse(extraJson);
    assert.ok(isRecord(extra));
    const expected = { prHead, testedTree, officialVersion, forkRef, automationRef, extra };
    const workflow = encodeURIComponent(workflowPath.split("/").at(-1));
    const runs = api(`actions/workflows/${workflow}/runs?event=pull_request&status=success&head_sha=${prHead}&per_page=100`);
    for (const run of runs.workflow_runs) {
      if (run.event !== "pull_request" || run.conclusion !== "success" || run.path !== workflowPath || run.head_sha !== prHead) continue;
      try {
        if (matches(receiptFor(run.id), expected, lanes)) {
          return { covered: true, reason: `PR run ${run.id} qualified the same tree, hosts and tooling` };
        }
      } catch {
        // A missing or expired artifact does not rule out another green run of this head.
      }
    }
    return { covered: false, reason: "No retained successful PR receipt matches the release inputs and lanes" };
  } catch {
    return { covered: false, reason: "Release inputs or qualification evidence unavailable or invalid" };
  }
}

if (import.meta.main) {
  const env = process.env;
  const repository = env.GITHUB_REPOSITORY;
  const api = (path) => JSON.parse(execFileSync("gh", ["api", `repos/${repository}/${path}`], { encoding: "utf8" }));
  const result = await releaseCoverage({
    source: "extension", repository, sourceRef: env.SOURCE_REF, releaseSource: env.RELEASE_SOURCE,
    officialVersion: env.OFFICIAL_VERSION, forkRef: env.FORK_REF, automationRef: env.AUTOMATION_REF,
    workflowPath: env.WORKFLOW_PATH, requiredLanes: env.REQUIRED_LANES, extraJson: env.EXTRA_JSON,
  }, api, (id) => {
    const dir = mkdtempSync(join(tmpdir(), "pi-coverage-"));
    try {
      execFileSync("gh", ["run", "download", String(id), "--repo", repository,
        "--name", env.RECEIPT_NAME || "qualification-receipt", "--dir", dir], { stdio: "pipe" });
      return readJson(join(dir, "qualification-receipt.json"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  console.log(result.reason);
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `covered=${result.covered}\nreason=${result.reason}\n`);
}
