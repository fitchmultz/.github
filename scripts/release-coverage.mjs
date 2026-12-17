import fleet from "../fleet.json" with { type: "json" };
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  fleetLanes,
  isRecord,
  readArray,
  readRecord,
  records,
  string,
  readJson,
} from "./common.mjs";
import { isVersionCommit } from "./npm-version.mjs";

const sha = /^[a-f0-9]{40}$/;
const defaultWorkflow = ".github/workflows/pi-compatibility.yml";

/** @param {string} repository @param {string|undefined} requiredLanes */
function expectedLanes(repository, requiredLanes) {
  if (requiredLanes !== undefined && requiredLanes !== "") {
    return records(JSON.parse(requiredLanes));
  }
  const entry = fleet.find((item) => `fitchmultz/${item.repo}` === repository);
  assert.ok(entry);
  return fleetLanes(entry).map(({ os, host, node }) => ({ os, host, node }));
}

/** @param {unknown} receipt @param {Record<string,unknown>} expected @param {unknown[]} lanes */
function matches(receipt, expected, lanes) {
  if (!isRecord(receipt) || !Array.isArray(receipt.lanes)) {
    return false;
  }
  const actualLanes = readArray(receipt.lanes);
  return (
    [receipt.testedSha, receipt.prBase].every(
      (value) => typeof value === "string" && sha.test(value),
    ) &&
    Object.entries(expected).every(([key, value]) => isDeepStrictEqual(receipt[key], value)) &&
    lanes.every((lane) => actualLanes.some((actual) => isDeepStrictEqual(actual, lane)))
  );
}

// A batch of merged PRs can point pi-npm-source at the first change. The tree
// actually packaged by the versioner is always the bump's immediate parent.
/** @typedef {{source:string, repository:string,sourceRef:string,releaseSource:string,officialVersion:string,forkRef:string,automationRef:string,workflowPath?:string|undefined,requiredLanes?:string|undefined,extraJson?:string|undefined}} Plan */
/** @typedef {(path:string)=>unknown} Api */
/** @typedef {(id:number)=>unknown} Receipt */
/** @param {Plan} plan @param {Api} api @param {Receipt} receiptFor */
export async function releaseCoverage(plan, api, receiptFor) {
  try {
    const {
      source,
      repository,
      sourceRef,
      releaseSource,
      officialVersion,
      forkRef,
      automationRef,
      workflowPath = defaultWorkflow,
      requiredLanes,
      extraJson = "{}",
    } = plan;
    for (const ref of [sourceRef, releaseSource, forkRef, automationRef]) {
      assert.match(ref, sha);
    }
    assert.match(officialVersion, /^\d+\.\d+\.\d+$/);
    /** @param {...string} args */
    const git = (...args) => execFileSync("git", args, { cwd: source, encoding: "utf8" }).trim();
    const parent = git("rev-parse", `${sourceRef}^`);
    const commit = { sha: sourceRef, message: git("show", "-s", "--format=%B", sourceRef) };
    const bump = await isVersionCommit(commit, parent, (ref) => api(`commits/${ref}`), source);
    if (
      ![
        bump?.source === releaseSource,
        git("rev-list", "--parents", "-1", sourceRef) === `${sourceRef} ${parent}`,
      ].every(Boolean)
    ) {
      return {
        covered: false,
        reason: "Not a verified version-only commit for this release source",
      };
    }
    /** @param {string} ref */
    const version = (ref) =>
      string(readRecord(JSON.parse(git("show", `${ref}:package.json`))).version);
    const lock = readRecord(JSON.parse(git("show", `${sourceRef}:package-lock.json`)));
    const current = version(sourceRef);
    assert.match(current, /^\d+\.\d+\.\d+$/);
    assert.ok(
      current !== version(parent) &&
        lock.version === current &&
        readRecord(readRecord(lock.packages)[""]).version === current,
    );
    const testedTree = git("rev-parse", `${parent}^{tree}`);
    const prHead = mergedHead(api, parent);
    if (prHead === undefined) {
      return { covered: false, reason: "No merged main PR for the bump parent" };
    }
    assert.match(prHead, sha);
    const lanes = expectedLanes(repository, requiredLanes);
    validateLanes(lanes);
    const extra = readRecord(JSON.parse(extraJson));
    const expected = { prHead, testedTree, officialVersion, forkRef, automationRef, extra };
    return findReceipt(workflowPath, expected, lanes, api, receiptFor);
  } catch {
    return {
      covered: false,
      reason: "Release inputs or qualification evidence unavailable or invalid",
    };
  }
}
/** @param {unknown[]} lanes */
function validateLanes(lanes) {
  assert.ok(
    lanes.length > 0 &&
      lanes.every((lane) =>
        ["os", "host", "node"].every((key) => string(readRecord(lane)[key]) !== ""),
      ),
  );
}
/** @param {Api} api @param {string} parent */
function mergedHead(api, parent) {
  const pulls = api(`commits/${parent}/pulls?per_page=100`);
  const pull = records(pulls).find(
    (pr) =>
      Boolean(pr.merged_at) && pr.merge_commit_sha === parent && readRecord(pr.base).ref === "main",
  );
  return pull ? string(readRecord(pull.head).sha) : undefined;
}
/** @param {string} workflowPath @param {Record<string,unknown>&{prHead:string}} expected @param {unknown[]} lanes @param {Api} api @param {Receipt} receiptFor */
function findReceipt(workflowPath, expected, lanes, api, receiptFor) {
  const { prHead } = expected;
  const workflow = encodeURIComponent(string(workflowPath.split("/").at(-1)));
  const runs = api(
    `actions/workflows/${workflow}/runs?event=pull_request&status=success&head_sha=${prHead}&per_page=100`,
  );
  for (const run of records(readRecord(runs).workflow_runs)) {
    if (
      run.event !== "pull_request" ||
      run.conclusion !== "success" ||
      run.path !== workflowPath ||
      run.head_sha !== prHead
    ) {
      continue;
    }
    if (typeof run.id === "number" && matchingRun(receiptFor, run.id, expected, lanes)) {
      return {
        covered: true,
        reason: `PR run ${run.id} qualified the same tree, hosts and tooling`,
      };
    }
  }
  return {
    covered: false,
    reason: "No retained successful PR receipt matches the release inputs and lanes",
  };
}
/** @param {Receipt} receiptFor @param {number} id @param {Record<string,unknown>} expected @param {unknown[]} lanes */
function matchingRun(receiptFor, id, expected, lanes) {
  try {
    return matches(receiptFor(id), expected, lanes);
  } catch {
    return false;
  } // A missing or expired artifact does not rule out another green run.
}

if (import.meta.main) {
  const env = process.env;
  const repository = env.GITHUB_REPOSITORY ?? "";
  /** @type {Api} */
  const api = (path) =>
    JSON.parse(execFileSync("gh", ["api", `repos/${repository}/${path}`], { encoding: "utf8" }));
  const result = await releaseCoverage(
    {
      source: "extension",
      repository,
      sourceRef: env.SOURCE_REF ?? "",
      releaseSource: env.RELEASE_SOURCE ?? "",
      officialVersion: env.OFFICIAL_VERSION ?? "",
      forkRef: env.FORK_REF ?? "",
      automationRef: env.AUTOMATION_REF ?? "",
      workflowPath: env.WORKFLOW_PATH,
      requiredLanes: env.REQUIRED_LANES,
      extraJson: env.EXTRA_JSON,
    },
    api,
    (id) => {
      const dir = mkdtempSync(join(tmpdir(), "pi-coverage-"));
      try {
        execFileSync(
          "gh",
          [
            "run",
            "download",
            String(id),
            "--repo",
            repository,
            "--name",
            env.RECEIPT_NAME === ""
              ? "qualification-receipt"
              : (env.RECEIPT_NAME ?? "qualification-receipt"),
            "--dir",
            dir,
          ],
          { stdio: "pipe" },
        );
        return readJson(join(dir, "qualification-receipt.json"));
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
  console.log(result.reason);
  if (env.GITHUB_OUTPUT !== undefined && env.GITHUB_OUTPUT !== "") {
    appendFileSync(env.GITHUB_OUTPUT, `covered=${result.covered}\nreason=${result.reason}\n`);
  }
}
