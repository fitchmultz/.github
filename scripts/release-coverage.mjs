import fleet from "../fleet.json" with { type: "json" };
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createWriteStream, mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { isDeepStrictEqual, stripVTControlCharacters } from "node:util";
import { fleetLanes } from "./fleet.mjs";
import {
  appendGitHubOutput,
  GITHUB_API_VERSION,
  githubHeaders,
  parseJsonResponse,
} from "./github-actions.mjs";
import {
  FULL_SHA_PATTERN,
  isPositiveSafeInteger,
  isRecord,
  present,
  readRecord,
  records,
} from "./validation.mjs";
import { isStableVersion, newer, versionParts } from "./npm-release-core.mjs";
import { git } from "./npm-version-files.mjs";
import { isVersionCommit } from "./npm-version.mjs";
import { releaseFetch } from "./release-fetch.mjs";

const defaultWorkflow = ".github/workflows/pi-compatibility.yml";
const defaultReceiptName = "qualification-receipt";
const receiptFile = "qualification-receipt.json";
const pageSize = 100;
const maxPages = 10;
const maxZipBytes = 8 * 1024 * 1024;
const timeout = 30_000;

/** @typedef {{source:string,repository:string,sourceRef:string,releaseSource:string,officialVersion:string,forkRef:string,automationRef:string,workflowPath?:string|undefined,requiredLanes?:string|undefined,receiptName?:string|undefined,extraJson?:string|undefined}} Plan */
/** @template T @typedef {T | Promise<T>} CallbackResult */
/** @typedef {(path:string)=>CallbackResult<unknown>} Api */
/** @typedef {(id:number)=>CallbackResult<unknown>} Receipt */
/** @typedef {{covered:boolean,reason:string}} Coverage */
/** @typedef {{os:string,host:string,node:string}} Lane */
/** @typedef {{workflowPath:string,lanes:Lane[],extra:Record<string,unknown>}} Inputs */
/** @typedef {{testedTree:string,officialVersion:string,forkRef:string,automationRef:string,extra:Record<string,unknown>}} Evidence */
/** @typedef {{heads:Set<string>,truncated:boolean}} MergedHeads */
/** @typedef {{mismatched:Set<string>,artifactErrors:boolean,truncated:boolean}} Inspection */
/** @typedef {(path:string, redirect?: "manual" | "follow")=>Promise<Response>} GitHubRequest */
/** @typedef {{id:number,createdAt:number}} Artifact */

/** @param {string} value @returns {string} */
function oneLine(value) {
  return value.replaceAll(/[\r\n]+/g, " ");
}

/** @param {string|undefined} value @param {string} fallback @returns {string} */
function defaulted(value, fallback) {
  return present(value) ? value : fallback;
}

/** @param {string} reason @param {unknown} error @returns {Coverage} */
function failed(reason, error) {
  const cause = error instanceof Error ? error.cause : undefined;
  const detail = error instanceof Error ? error.message : "Unknown error";
  const context =
    (cause instanceof Error || isRecord(cause)) && present(cause.name)
      ? ` (cause: ${cause.name}${"code" in cause && present(cause["code"]) ? `, ${cause["code"]}` : ""})`
      : "";
  const message = stripVTControlCharacters(`${detail}${context}`);
  const token = process.env["GH_TOKEN"];
  const safe = present(token) ? message.replaceAll(token, "[redacted]") : message;
  console.error(`${reason}: ${oneLine(safe)}`);
  return { covered: false, reason };
}

/** @param {string} text @param {string} label @returns {unknown} */
function parseJson(text, label) {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${label} is not valid JSON`);
  }
}

/** @param {unknown} lane @returns {lane is Lane} */
function isLane(lane) {
  return isRecord(lane) && present(lane["os"]) && present(lane["host"]) && present(lane["node"]);
}

/** @param {string} repository @param {string|undefined} requiredLanes @returns {Lane[]} */
function expectedLanes(repository, requiredLanes) {
  /** @type {unknown[]} */
  let lanes;
  if (present(requiredLanes)) {
    lanes = records(parseJson(requiredLanes, "Required lanes"));
  } else {
    const entry = fleet.find((item) => `fitchmultz/${item.repo}` === repository.toLowerCase());
    assert.ok(entry, "No fleet lanes for this repository; provide required lanes");
    lanes = fleetLanes(entry);
  }
  assert.ok(lanes.length > 0 && lanes.every(isLane), "Required lanes must have os, host, and node");
  return lanes.map(({ os, host, node }) => ({ os, host, node }));
}

/** @param {Plan} plan @returns {Inputs} */
function coverageInputs(plan) {
  assert.match(plan.repository, /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/, "Invalid repository");
  const source = /** @type {unknown} */ (plan.source);
  assert.ok(present(source), "Source directory is required");
  for (const key of /** @type {const} */ ([
    "sourceRef",
    "releaseSource",
    "forkRef",
    "automationRef",
  ])) {
    assert.match(plan[key], FULL_SHA_PATTERN, `${key} must be a full lowercase commit SHA`);
  }
  versionParts(plan.officialVersion);
  const workflowPath = defaulted(plan.workflowPath, defaultWorkflow);
  assert.match(workflowPath, /^\.github\/workflows\/[^/]+\.ya?ml$/, "Invalid workflow path");
  const name = defaulted(plan.receiptName, defaultReceiptName);
  assert.ok(
    name.trim() !== "" &&
      name !== "." &&
      name !== ".." &&
      !name.startsWith("-") &&
      !/[/\\]/u.test(name),
    "Invalid receipt name",
  );
  return {
    workflowPath,
    lanes: expectedLanes(plan.repository, plan.requiredLanes),
    extra: readRecord(parseJson(defaulted(plan.extraJson, "{}"), "Extra inputs")),
  };
}

/** @param {unknown} value @returns {value is string} */
function isSha(value) {
  return typeof value === "string" && FULL_SHA_PATTERN.test(value);
}

/** @param {string} source @param {string} at @param {string} file @returns {Record<string,unknown>} */
function manifest(source, at, file) {
  return readRecord(parseJson(git(source, ["show", `${at}:${file}`], { timeout }), file));
}

/** @param {Plan} plan @param {string} parent @param {Api} api @returns {Promise<boolean>} */
async function verifiedBump({ source, sourceRef, releaseSource }, parent, api) {
  const current = manifest(source, sourceRef, "package.json")["version"];
  assert.ok(isStableVersion(current), "The bump version must be a stable x.y.z version");
  const previous = manifest(source, parent, "package.json")["version"];
  const lock = manifest(source, sourceRef, "package-lock.json");
  if (current === previous || (isStableVersion(previous) && !newer(current, previous))) {
    return false;
  }
  if (
    lock["version"] !== current ||
    readRecord(readRecord(lock["packages"])[""])["version"] !== current
  ) {
    return false;
  }
  const commit = {
    sha: sourceRef,
    message: git(source, ["show", "-s", "--format=%B", sourceRef], { timeout }),
  };
  const bump = await isVersionCommit(commit, parent, (ref) => api(`commits/${ref}`), source);
  return bump?.source === releaseSource;
}

// The marker can name the first of several merges; the immediate parent is the tree actually packaged.
/** @param {Plan} plan @param {Api} api @param {Receipt} receiptFor @returns {Promise<Coverage>} */
export async function releaseCoverage(plan, api, receiptFor) {
  let inputs;
  try {
    inputs = coverageInputs(plan);
  } catch (error) {
    return failed("Invalid release coverage inputs", error);
  }
  const { source, sourceRef, repository, officialVersion, forkRef, automationRef } = plan;
  const notVersion = "Not a verified version-only commit for this release source";
  let parent;
  try {
    const [commit, base, ...otherParents] = git(
      source,
      ["rev-list", "--parents", "-1", sourceRef],
      { timeout },
    ).split(" ");
    if (commit !== sourceRef || !isSha(base) || otherParents.length !== 0) {
      return { covered: false, reason: "Release commit does not have exactly one parent" };
    }
    parent = base;
    if (!(await verifiedBump(plan, parent, api))) {
      return { covered: false, reason: notVersion };
    }
  } catch (error) {
    return failed(notVersion, error);
  }
  try {
    const testedTree = git(source, ["rev-parse", `${parent}^{tree}`], { timeout });
    const merged = await mergedHeads(api, repository, parent);
    if (merged.heads.size === 0 && !merged.truncated) {
      return { covered: false, reason: "No merged main PR for the bump parent" };
    }
    const evidence = { testedTree, officialVersion, forkRef, automationRef, extra: inputs.extra };
    return await findReceipt(inputs, merged, evidence, api, receiptFor);
  } catch (error) {
    return failed("Could not inspect PR qualification evidence", error);
  }
}

/** @param {Record<string,unknown>} pr @param {string} repository @param {string} parent @returns {string|undefined} */
function mergedHead(pr, repository, parent) {
  if (
    !present(pr["merged_at"]) ||
    pr["merge_commit_sha"] !== parent ||
    !isRecord(pr["base"]) ||
    pr["base"]["ref"] !== "main"
  ) {
    return;
  }
  const fullName = isRecord(pr["base"]["repo"]) ? pr["base"]["repo"]["full_name"] : undefined;
  if (!present(fullName) || fullName.toLowerCase() !== repository.toLowerCase()) {
    return;
  }
  const head = isRecord(pr["head"]) ? pr["head"]["sha"] : undefined;
  return isSha(head) ? head : undefined;
}

/** @param {string} query @param {number} page @returns {string} */
function pageQuery(query, page) {
  return `${query}${query.includes("?") ? "&" : "?"}per_page=${pageSize}${page === 1 ? "" : `&page=${page}`}`;
}

/** @param {Api} api @param {string} repository @param {string} parent @returns {Promise<MergedHeads>} */
async function mergedHeads(api, repository, parent) {
  /** @type {Set<string>} */
  const heads = new Set();
  for (let page = 1; page <= maxPages; page++) {
    const pulls = records(await api(pageQuery(`commits/${parent}/pulls`, page)));
    for (const pull of pulls) {
      const head = mergedHead(pull, repository, parent);
      if (head !== undefined) {
        heads.add(head);
      }
    }
    if (pulls.length < pageSize) {
      return { heads, truncated: false };
    }
  }
  return { heads, truncated: true };
}

/** @param {unknown} receipt @param {Evidence & {prHead:string}} expected @param {Lane[]} lanes @returns {string[]} */
function mismatches(receipt, expected, lanes) {
  if (!isRecord(receipt)) {
    return ["receipt"];
  }
  const fields = Object.entries(expected)
    .filter(([key, value]) => !isDeepStrictEqual(receipt[key], value))
    .map(([key]) => key);
  for (const key of ["testedSha", "prBase"]) {
    if (!isSha(receipt[key])) {
      fields.push(key);
    }
  }
  const actual = receipt["lanes"];
  if (
    !Array.isArray(actual) ||
    !actual.every(isLane) ||
    !lanes.every((lane) => actual.some((value) => isDeepStrictEqual(value, lane)))
  ) {
    fields.push("lanes");
  }
  return fields;
}

/** @param {Record<string,unknown>} run @param {string} workflowPath @param {string} prHead @returns {run is Record<string,unknown> & {id:number}} */
function isMatchingRun(run, workflowPath, prHead) {
  return (
    run["event"] === "pull_request" &&
    run["status"] === "completed" &&
    run["conclusion"] === "success" &&
    run["path"] === workflowPath &&
    run["head_sha"] === prHead &&
    isPositiveSafeInteger(run["id"])
  );
}

/** @param {unknown} value @returns {number} */
function totalCount(value) {
  if (value === undefined) {
    return 0;
  }
  assert.ok(value === 0 || isPositiveSafeInteger(value), "Invalid GitHub total_count");
  return value;
}

/** @param {Receipt} receiptFor @param {number} id @param {Evidence & {prHead:string}} expected @param {Lane[]} lanes @param {Inspection} inspection @returns {Promise<boolean>} */
async function inspectReceipt(receiptFor, id, expected, lanes, inspection) {
  try {
    const fields = mismatches(await receiptFor(id), expected, lanes);
    for (const field of fields) {
      inspection.mismatched.add(field);
    }
    return fields.length === 0;
  } catch (error) {
    failed(`Could not retrieve qualification receipt for PR run ${id}`, error);
    inspection.artifactErrors = true;
    return false;
  }
}

/** @param {Inputs} inputs @param {Evidence & {prHead:string}} expected @param {Api} api @param {Receipt} receiptFor @param {Inspection} inspection @returns {Promise<number|undefined>} */
async function findHeadReceipt({ workflowPath, lanes }, expected, api, receiptFor, inspection) {
  const { prHead } = expected;
  const workflow = encodeURIComponent(workflowPath.slice(workflowPath.lastIndexOf("/") + 1));
  const query = `actions/workflows/${workflow}/runs?event=pull_request&status=success&head_sha=${prHead}`;
  let inspected = 0;
  let total = 0;
  for (let page = 1; page <= maxPages; page++) {
    const response = readRecord(await api(pageQuery(query, page)));
    const runs = records(response["workflow_runs"]);
    total = Math.max(total, totalCount(response["total_count"]));
    inspected += runs.length;
    for (const run of runs) {
      if (
        isMatchingRun(run, workflowPath, prHead) &&
        (await inspectReceipt(receiptFor, run.id, expected, lanes, inspection))
      ) {
        return run.id;
      }
    }
    if (runs.length < pageSize || (total > 0 && inspected === total)) {
      inspection.truncated ||= total > inspected;
      return;
    }
  }
  inspection.truncated ||= total === 0 || total > inspected;
  return;
}

/** @param {Inputs} inputs @param {MergedHeads} merged @param {Evidence} evidence @param {Api} api @param {Receipt} receiptFor @returns {Promise<Coverage>} */
async function findReceipt(inputs, merged, evidence, api, receiptFor) {
  /** @type {Inspection} */
  const inspection = { mismatched: new Set(), artifactErrors: false, truncated: merged.truncated };
  for (const prHead of merged.heads) {
    const id = await findHeadReceipt(inputs, { ...evidence, prHead }, api, receiptFor, inspection);
    if (id !== undefined) {
      return { covered: true, reason: `PR run ${id} qualified the same tree, hosts and tooling` };
    }
  }
  if (inspection.truncated) {
    return {
      covered: false,
      reason: `${merged.truncated ? "Merged PR" : "Workflow run"} search truncated before a matching qualification receipt was found`,
    };
  }
  if (inspection.mismatched.size > 0) {
    return {
      covered: false,
      reason: `Qualification receipt mismatch: ${[...inspection.mismatched].sort().join(", ")}`,
    };
  }
  if (inspection.artifactErrors) {
    return {
      covered: false,
      reason: "Could not retrieve a qualification receipt from a matching PR run",
    };
  }
  return { covered: false, reason: "No matching successful PR run" };
}

/** @param {string} repository */
function githubApi(repository) {
  const base = defaulted(process.env["GITHUB_API_URL"], "https://api.github.com").replace(
    /\/+$/,
    "",
  );
  const parsedBase = URL.parse(base);
  assert.ok(
    parsedBase !== null &&
      parsedBase.protocol === "https:" &&
      parsedBase.username === "" &&
      parsedBase.password === "" &&
      parsedBase.search === "" &&
      parsedBase.hash === "",
    "GITHUB_API_URL must be an HTTPS URL without credentials",
  );
  const headers = { ...githubHeaders(), "X-GitHub-Api-Version": GITHUB_API_VERSION };
  const url = (/** @type {string} */ path) => `${base}/repos/${repository}/${path}`;
  /** @type {GitHubRequest} */
  const request = (path, redirect = "follow") =>
    releaseFetch("GitHub", url(path), {
      headers,
      redirect,
      ...(redirect === "manual"
        ? { signal: AbortSignal.timeout(timeout) }
        : { attemptTimeoutMs: timeout }),
    });
  /** @type {Api} */
  const api = async (path) => {
    const response = await request(path);
    assert.ok(response.ok, `GitHub GET ${path}: HTTP ${response.status}`);
    return parseJsonResponse(
      "GitHub",
      "GET",
      new URL(url(path)),
      response.status,
      await response.text(),
    );
  };
  return { request, api };
}

/** @param {Api} api @param {number} runId @param {string} name @returns {Promise<number>} */
async function latestArtifact(api, runId, name) {
  const query = `actions/runs/${runId}/artifacts?name=${encodeURIComponent(name)}`;
  /** @type {Artifact|undefined} */
  let newest;
  let inspected = 0;
  let total = 0;
  let complete = false;
  for (let page = 1; page <= maxPages; page++) {
    const response = readRecord(await api(pageQuery(query, page)));
    const artifacts = records(response["artifacts"]);
    total = Math.max(total, totalCount(response["total_count"]));
    inspected += artifacts.length;
    for (const artifact of artifacts) {
      if (artifact["name"] !== name || artifact["expired"] === true) {
        continue;
      }
      const createdAt = present(artifact["created_at"]) ? Date.parse(artifact["created_at"]) : NaN;
      assert.ok(
        isPositiveSafeInteger(artifact["id"]) && Number.isFinite(createdAt),
        "Invalid qualification artifact metadata",
      );
      if (
        newest === undefined ||
        createdAt > newest.createdAt ||
        (createdAt === newest.createdAt && artifact["id"] > newest.id)
      ) {
        newest = { id: artifact["id"], createdAt };
      }
    }
    if (artifacts.length < pageSize || (total > 0 && inspected === total)) {
      assert.ok(inspected >= total, "Qualification artifact listing is incomplete");
      complete = true;
      break;
    }
  }
  if (!complete) {
    throw new Error("Qualification artifact listing exceeded pagination limit");
  }
  assert.ok(newest, "No retained qualification artifact with the requested name");
  return newest.id;
}

/** @param {string[]} args @returns {string} */
function unzip(args) {
  const result = spawnSync("unzip", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout,
    maxBuffer: maxZipBytes,
  });
  assert.ok(
    result.status === 0 && result.error === undefined,
    `Could not read qualification receipt from the zip archive (status: ${String(result.status)}, signal: ${String(result.signal)}${result.error === undefined ? "" : `, ${result.error.message}`})`,
  );
  return result.stdout;
}

/** @param {GitHubRequest} request @param {number} artifactId @param {string} zip @returns {Promise<void>} */
async function downloadZip(request, artifactId, zip) {
  const redirect = await request(`actions/artifacts/${artifactId}/zip`, "manual");
  const { status } = redirect;
  const location = redirect.headers.get("location");
  await redirect.body?.cancel().catch(() => undefined);
  assert.ok(
    status === 302 && present(location),
    `Expected an artifact download redirect; GitHub returned HTTP ${status}`,
  );
  // The signed storage URL is its own credential. Do not send GitHub headers or log the URL.
  const response = await releaseFetch("Artifact storage", location, {
    signal: AbortSignal.timeout(timeout),
  }).catch(() => {
    throw new Error("Could not reach qualification artifact storage");
  });
  assert.ok(
    response.ok && response.body !== null,
    `Artifact storage returned HTTP ${response.status}`,
  );
  const sizeError = new Error("Qualification artifact zip exceeds the 8 MiB download limit");
  if (Number(response.headers.get("content-length")) > maxZipBytes) {
    await response.body.cancel().catch(() => {
      // Preserve the size diagnostic if the body already failed.
    });
    throw sizeError;
  }
  let bytes = 0;
  const limit = new Transform({
    transform(/** @type {Buffer} */ chunk, _encoding, done) {
      bytes += chunk.length;
      if (bytes > maxZipBytes) {
        done(sizeError);
      } else {
        done(null, chunk);
      }
    },
  });
  try {
    await pipeline(Readable.fromWeb(response.body), limit, createWriteStream(zip));
  } catch (error) {
    if (error === sizeError) {
      throw sizeError;
    }
    throw new Error("Could not save the qualification artifact from storage", { cause: error });
  }
}

/** @param {GitHubRequest} request @param {Api} api @param {number} id @param {string} name @returns {Promise<unknown>} */
async function downloadReceipt(request, api, id, name) {
  const artifactId = await latestArtifact(api, id, name);
  using dir = mkdtempDisposableSync(join(tmpdir(), "pi-coverage-"));
  const zip = join(dir.path, "receipt.zip");
  await downloadZip(request, artifactId, zip);
  const listing = unzip(["-Z", "-l", zip, receiptFile]).trim();
  assert.match(
    listing,
    /^-[^\r\n]* qualification-receipt\.json$/,
    "The qualification receipt must be a single regular file",
  );
  return parseJson(unzip(["-p", zip, receiptFile]), "Qualification receipt");
}

async function main() {
  const env = process.env;
  const repository = env["GITHUB_REPOSITORY"] ?? "";
  const receiptName = defaulted(env["RECEIPT_NAME"], defaultReceiptName);
  const { request, api } = githubApi(repository);
  const result = await releaseCoverage(
    {
      source: "extension",
      repository,
      sourceRef: env["SOURCE_REF"] ?? "",
      releaseSource: env["RELEASE_SOURCE"] ?? "",
      officialVersion: env["OFFICIAL_VERSION"] ?? "",
      forkRef: env["FORK_REF"] ?? "",
      automationRef: env["AUTOMATION_REF"] ?? "",
      workflowPath: env["WORKFLOW_PATH"],
      requiredLanes: env["REQUIRED_LANES"],
      receiptName,
      extraJson: env["EXTRA_JSON"],
    },
    api,
    (id) => downloadReceipt(request, api, id, receiptName),
  );
  const reason = oneLine(result.reason);
  console.log(reason);
  appendGitHubOutput({ covered: result.covered, reason }, env);
}

if (import.meta.main) {
  try {
    await main();
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    const token = process.env["GH_TOKEN"];
    const safe = present(token) ? detail.replaceAll(token, "[redacted]") : detail;
    console.error(oneLine(stripVTControlCharacters(safe)));
    process.exitCode = 1;
  }
}
