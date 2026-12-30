import fleet from "../fleet.json" with { type: "json" };
import assert from "node:assert/strict";
import { globSync } from "node:fs";
import { resolve } from "node:path";
import { fleetLanes, runnerPlatform } from "./fleet.mjs";
import { GITHUB_API_VERSION, githubHeaders, parseJsonResponse } from "./github-actions.mjs";
import { readJson } from "./json-io.mjs";
import {
  compareCodeUnits,
  FULL_SHA_PATTERN,
  isPositiveSafeInteger,
  isRecord,
  present,
  readArray,
  readMatch,
  readRecord,
  records,
  RUN_ID_PATTERN,
  string,
} from "./validation.mjs";
import { releaseFetch } from "./release-fetch.mjs";

const MAX_ERROR_LENGTH = 5000;
const SECONDARY_ERROR_RESERVE = 1000;
const REPO_PATTERN = /^[A-Za-z0-9_.-]+$/;
const MARKER_LINE = /^<!-- pi-compatibility:([A-Za-z0-9_.-]+) -->$/;
const RUN_LINE =
  /^Latest (?:qualification|run): https:\/\/github\.com\/fitchmultz\/\.github\/actions\/runs\/([1-9]\d*)$/;
const SHELL_SAFE = /^[A-Za-z0-9_./:+@-]+$/;
const VALID_CONCLUSIONS = new Set([
  "success",
  "failure",
  "cancelled",
  "skipped",
  "download-failed",
]);

/** @typedef {import("./fleet.mjs").FleetEntry} FleetEntry */
/** @typedef {{key:string,repo?:string,title:string,body:string,failed:boolean,complete:boolean}} Report */
/** @typedef {{body?:string|null,state:string,number?:number,updated_at?:string|null,pull_request?:unknown}} Issue */
/** @typedef {Issue & {number: number}} NumberedIssue */
/** @typedef {{phase:string,error:string}} SecondaryError */
/** @typedef {{version?:string|undefined,provenance?:{ref?:string|undefined,version?:string|undefined}|undefined}} HostEvidence */
/**
 * @typedef {{
 *   repo: string,
 *   lane: string,
 *   source: string,
 *   result: string,
 *   flavor?: string | undefined,
 *   node?: string | undefined,
 *   platform?: string | undefined,
 *   runtimeOnly?: boolean | undefined,
 *   sourceDirty?: boolean | undefined,
 *   phase?: string | undefined,
 *   error?: string | undefined,
 *   secondaryErrors?: SecondaryError[] | undefined,
 *   target?: string | undefined,
 *   host?: HostEvidence | undefined,
 * }} Evidence
 */
/** @typedef {(path: string, method?: string, body?: object) => Promise<unknown>} GitHubClient */

/**
 * Returns a Markdown backtick fence strictly longer than any backtick run in `text` (min 3).
 * @param {string} text
 * @returns {string}
 */
function codeFence(text) {
  let longest = 0;
  for (const match of text.matchAll(/`+/g)) {
    if (match[0].length > longest) {
      longest = match[0].length;
    }
  }
  return "`".repeat(Math.max(3, longest + 1));
}

/**
 * Minimal POSIX shell quoting: preserves unquoted safe values and single-quotes anything else.
 * @param {string} value
 * @returns {string}
 */
function shellArg(value) {
  if (SHELL_SAFE.test(value)) {
    return value;
  }
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * Resolves the host identity from provenance/host metadata with fallback.
 * @param {HostEvidence | undefined} host
 * @param {string | undefined} fallback
 * @returns {string}
 */
function resolveTarget(host, fallback) {
  for (const candidate of [
    host?.provenance?.ref,
    host?.version,
    host?.provenance?.version,
    fallback,
  ]) {
    if (present(candidate)) {
      return candidate;
    }
  }
  return "unresolved";
}

/**
 * Extracts the automation-owned marker repository from line 1 of an issue body.
 * @param {string | null | undefined} body
 * @returns {string | undefined}
 */
function markerRepo(body) {
  if (!present(body)) {
    return;
  }
  const [firstLine] = body.split(/\r?\n/, 1);
  return firstLine === undefined ? undefined : MARKER_LINE.exec(firstLine)?.[1];
}

/**
 * Extracts the recorded GitHub run ID from the header line immediately following the marker.
 * @param {string | null | undefined} body
 * @returns {bigint | undefined}
 */
function recordedRunId(body) {
  if (!present(body)) {
    return;
  }
  const lines = body.split(/\r?\n/);
  for (let index = 1; index < lines.length; index++) {
    const line = lines[index];
    if (line === undefined || line === "") {
      continue;
    }
    const match = RUN_LINE.exec(line);
    return match?.[1] === undefined ? undefined : BigInt(match[1]);
  }
  return;
}

/**
 * Returns the maximum defined BigInt run ID, or undefined when none are recorded.
 * @param {...(bigint | undefined)} values
 * @returns {bigint | undefined}
 */
function maxRunId(...values) {
  /** @type {bigint | undefined} */
  let highest;
  for (const value of values) {
    if (value !== undefined && (highest === undefined || value > highest)) {
      highest = value;
    }
  }
  return highest;
}

/** @param {unknown} value @param {string} name @returns {string} */
function requiredSingleLine(value, name) {
  const text = string(value, `${name} must be a string`);
  assert.ok(text !== "" && !/[\r\n]/.test(text), `${name} must be a non-empty single-line string`);
  return text;
}

/** @param {unknown} value @param {string} name @returns {string | undefined} */
function optionalSingleLine(value, name) {
  if (value === undefined) {
    return;
  }
  const text = string(value, `${name} must be a string`);
  assert.ok(!/[\r\n]/.test(text), `${name} must not contain CR or LF`);
  return text;
}

/** @param {unknown} value @param {string} name @returns {boolean | undefined} */
function optionalBoolean(value, name) {
  if (value === undefined) {
    return;
  }
  assert.ok(typeof value === "boolean", `${name} must be a boolean`);
  return value;
}

/** @param {unknown} value @returns {"official" | "fork" | undefined} */
function optionalFlavor(value) {
  if (value === undefined) {
    return;
  }
  assert.ok(
    value === "official" || value === "fork",
    `Invalid qualification flavor: ${JSON.stringify(value)}`,
  );
  return value;
}

/** @param {unknown} value @returns {HostEvidence | undefined} */
function optionalHost(value) {
  if (value === undefined) {
    return;
  }
  const record = readRecord(value, "host must be a JSON object");
  const version = optionalSingleLine(record["version"], "host.version");
  /** @type {{ ref?: string | undefined, version?: string | undefined } | undefined} */
  let provenance;
  if (record["provenance"] !== undefined) {
    const prov = readRecord(record["provenance"], "host.provenance must be a JSON object");
    const ref = optionalSingleLine(prov["ref"], "host.provenance.ref");
    const provVersion = optionalSingleLine(prov["version"], "host.provenance.version");
    provenance = {
      ...(ref !== undefined ? { ref } : {}),
      ...(provVersion !== undefined ? { version: provVersion } : {}),
    };
  }
  return {
    ...(version !== undefined ? { version } : {}),
    ...(provenance !== undefined ? { provenance } : {}),
  };
}

/** @param {unknown} value @returns {SecondaryError[] | undefined} */
function optionalSecondaryErrors(value) {
  if (value === undefined) {
    return;
  }
  return readArray(value, "secondaryErrors must be an array").map((item) => {
    const entry = readRecord(item, "secondaryErrors entries must be JSON objects");
    return {
      phase: requiredSingleLine(entry["phase"], "secondaryErrors[].phase"),
      error: string(entry["error"], "secondaryErrors[].error must be a string"),
    };
  });
}

/**
 * Validates and normalizes one qualification.json artifact at the parsing boundary.
 * @param {unknown} value
 * @returns {Evidence}
 */
export function evidence(value) {
  const item = readRecord(value, "Qualification artifact must be a JSON object");
  const repo = readMatch(item["repo"], REPO_PATTERN, "Invalid qualification repository");
  assert.notEqual(repo, "infrastructure", "Qualification repository cannot be infrastructure");
  const result = string(item["result"], "Qualification result must be a string");
  assert.ok(result === "passed" || result === "failed", `Invalid qualification result: ${result}`);
  const source = readMatch(item["source"], FULL_SHA_PATTERN, "Invalid qualification source commit");
  const lane = requiredSingleLine(item["lane"], "lane");
  const flavor = optionalFlavor(item["flavor"]);
  const isStatic = lane === "static";
  if (isStatic) {
    assert.ok(flavor === undefined, "Static qualification artifact must not specify flavor");
    assert.ok(
      item["platform"] === undefined,
      "Static qualification artifact must not specify platform",
    );
    assert.ok(item["node"] === undefined, "Static qualification artifact must not specify node");
  } else {
    assert.ok(flavor !== undefined, "Runtime qualification artifact must specify flavor");
  }
  const platform = isStatic ? undefined : requiredSingleLine(item["platform"], "platform");
  const node = isStatic ? undefined : requiredSingleLine(item["node"], "node");
  const phase = optionalSingleLine(item["phase"], "phase");
  const rawTarget = optionalSingleLine(item["target"], "target");
  const error =
    item["error"] === undefined ? undefined : string(item["error"], "error must be a string");
  const runtimeOnly = optionalBoolean(item["runtimeOnly"], "runtimeOnly") ?? false;
  const sourceDirty = optionalBoolean(item["sourceDirty"], "sourceDirty") ?? false;
  const host = optionalHost(item["host"]);
  const secondaryErrors = optionalSecondaryErrors(item["secondaryErrors"]);
  return {
    repo,
    lane,
    source,
    result,
    ...(flavor !== undefined ? { flavor } : {}),
    ...(node !== undefined ? { node } : {}),
    ...(platform !== undefined ? { platform } : {}),
    ...(phase !== undefined ? { phase } : {}),
    ...(error !== undefined ? { error } : {}),
    ...(secondaryErrors !== undefined ? { secondaryErrors } : {}),
    ...(host !== undefined ? { host } : {}),
    runtimeOnly,
    sourceDirty,
    target: resolveTarget(host, rawTarget),
  };
}

/**
 * @param {string} repo
 * @returns {string}
 */
export const reportKey = (repo) => `<!-- pi-compatibility:${repo} -->`;

/** @param {Evidence} result @returns {string} */
function laneLabel(result) {
  if (result.lane === "static") {
    return "static";
  }
  return `${String(result.flavor)} ${resolveTarget(result.host, result.target)} / ${String(result.platform)} / ${String(result.node)}`;
}

/** @param {Evidence} result @returns {string} */
function laneSortKey(result) {
  return [
    result.lane,
    result.flavor ?? "",
    result.platform ?? "",
    result.node ?? "",
    resolveTarget(result.host, result.target),
    result.source,
    result.result,
    result.phase ?? "",
  ].join("\0");
}

/** @param {Evidence} result @returns {string} */
function formatErrorText(result) {
  const primary = present(result.error) ? result.error : "See the failing job log";
  const secondary = result.secondaryErrors;
  if (secondary === undefined || secondary.length === 0) {
    return primary.slice(0, MAX_ERROR_LENGTH);
  }
  const secondaryBlock = secondary
    .map(
      ({ phase, error }) =>
        `Secondary error (${phase}):\n${error !== "" ? error : "See the failing job log"}`,
    )
    .join("\n\n");
  if (primary.length + 2 + secondaryBlock.length <= MAX_ERROR_LENGTH) {
    return `${primary}\n\n${secondaryBlock}`;
  }
  const secondaryBudget = Math.min(secondaryBlock.length, SECONDARY_ERROR_RESERVE);
  const primaryPart = primary.slice(0, Math.max(MAX_ERROR_LENGTH - 2 - secondaryBudget, 0));
  const remaining = MAX_ERROR_LENGTH - primaryPart.length - 2;
  return `${primaryPart}\n\n${secondaryBlock.slice(0, remaining)}`;
}

/** @param {Evidence} result @returns {string[]} */
function formatFailureSection(result) {
  const errorText = formatErrorText(result);
  const fence = codeFence(errorText);
  return [`${laneLabel(result)}:`, `${fence}text`, errorText, fence, ""];
}

/** @param {string} repo @param {Evidence} result @returns {string} */
function reproCommand(repo, result) {
  if (result.lane === "static") {
    return "npm ci --ignore-scripts && npm run check:static";
  }
  const target =
    result.flavor === "fork"
      ? "/path/to/downloaded/fork-host-artifact"
      : resolveTarget(result.host, result.target);
  return `node scripts/qualify.mjs --repo ${shellArg(repo)} --source /path/to/checkout --host ${shellArg(String(result.flavor))} --target ${shellArg(target)} --output /tmp/pi-qualification --published${result.runtimeOnly === true ? " --runtime-only" : ""}`;
}

/** @param {Evidence[]} results @returns {boolean} */
function hasConsistentHostIdentities(results) {
  /** @type {Map<string, string>} */
  const byFlavor = new Map();
  for (const result of results) {
    if (result.lane === "static") {
      continue;
    }
    if (!present(result.flavor)) {
      return false;
    }
    const target = resolveTarget(result.host, result.target);
    if (target === "unresolved") {
      return false;
    }
    const recorded = byFlavor.get(result.flavor);
    if (recorded !== undefined && recorded !== target) {
      return false;
    }
    byFlavor.set(result.flavor, target);
  }
  return true;
}

/** @param {Evidence[]} results @param {FleetEntry | undefined} entry @returns {boolean} */
function isReportComplete(results, entry) {
  const source = results[0]?.source;
  if (
    entry === undefined ||
    source === undefined ||
    !FULL_SHA_PATTERN.test(source) ||
    !results.every((result) => result.source === source && result.sourceDirty !== true) ||
    !hasConsistentHostIdentities(results)
  ) {
    return false;
  }
  const splitReady =
    !results.some((lane) => lane.runtimeOnly === true) ||
    results.some((lane) => lane.lane === "static");
  if (!splitReady) {
    return false;
  }
  return fleetLanes(entry).every(({ host, os, node }) =>
    results.some(
      (result) =>
        result.lane !== "static" &&
        result.flavor === host &&
        result.platform === runnerPlatform(os) &&
        result.node?.startsWith(`v${node}.`) === true,
    ),
  );
}

/**
 * @param {string} repo
 * @param {Evidence[]} results
 * @param {Evidence[]} failures
 * @param {string} runUrl
 * @returns {string}
 */
function buildReportBody(repo, results, failures, runUrl) {
  const hosts = [
    ...new Set(
      results
        .filter((result) => result.lane !== "static" && present(result.flavor))
        .map((result) => `${String(result.flavor)} ${resolveTarget(result.host, result.target)}`),
    ),
  ].sort(compareCodeUnits);
  const reproCommands = [
    ...new Set(
      (failures.length > 0 ? failures : results).map((result) => reproCommand(repo, result)),
    ),
  ];
  const reproFence = codeFence(reproCommands.join("\n"));
  return [
    reportKey(repo),
    `Latest qualification: ${runUrl}`,
    "",
    `Repository: fitchmultz/${repo}. Hosts: ${hosts.length > 0 ? hosts.join(", ") : "not yet available"}.`,
    "",
    ...results.map(
      (result) =>
        `- ${laneLabel(result)}: **${result.result}**${present(result.phase) ? ` (${result.phase})` : ""}; source \`${result.source}\`.`,
    ),
    "",
    ...failures.flatMap(formatFailureSection),
    "Reproduce by checking out the recorded source commit and this run's automation revision, then running:",
    "",
    `${reproFence}sh`,
    ...reproCommands,
    reproFence,
    "",
    "This single issue tracks the repository across official and fork hosts; each canary run updates it and closes it once every required lane passes. Supported and tested platforms are Apple Silicon macOS and Linux. The run's qualification artifacts include the selected SDK/CLI paths and hashes, host provenance, packed npm artifact, and native probe output. Repair through the repository's normal PR and compatibility checks; this canary never creates a repair PR or promotes a release.",
  ].join("\n");
}

// One report per repository: the latest run's lanes across both hosts. Only required lanes keep it failing,
// and only complete required evidence may close it (a failed runner can omit an artifact).
/**
 * @param {Evidence[]} qualifications
 * @param {string} runUrl
 * @param {FleetEntry[]} [inventory]
 * @returns {Report[]}
 */
export function failureReports(qualifications, runUrl, inventory = fleet) {
  const groups = Map.groupBy(qualifications, (result) => result.repo);
  return [...groups]
    .sort(([a], [b]) => compareCodeUnits(a, b))
    .map(([repo, groupResults]) => {
      const results = [...groupResults].sort((a, b) =>
        compareCodeUnits(laneSortKey(a), laneSortKey(b)),
      );
      const failures = results.filter((result) => result.result !== "passed");
      const entry = inventory.find((item) => item.repo === repo);
      return {
        key: reportKey(repo),
        repo,
        failed: failures.length > 0,
        complete: isReportComplete(results, entry),
        title: `Pi compatibility: ${repo}`,
        body: buildReportBody(repo, results, failures, runUrl),
      };
    });
}

/** @param {string | null | undefined} timestamp @returns {number} */
function parseTimestamp(timestamp) {
  if (!present(timestamp)) {
    return Number.NEGATIVE_INFINITY;
  }
  const parsed = Date.parse(timestamp);
  return Number.isNaN(parsed) ? Number.NEGATIVE_INFINITY : parsed;
}

/** @param {Issue} a @param {Issue} b @returns {number} */
function compareIssuesByRecency(a, b) {
  const aTime = parseTimestamp(a.updated_at);
  const bTime = parseTimestamp(b.updated_at);
  if (aTime !== bTime) {
    return aTime < bTime ? 1 : -1;
  }
  return (a.number ?? 0) - (b.number ?? 0);
}

// Choose the issue that carries a repository's report and every older duplicate that it supersedes.
/**
 * @template {Issue} T
 * @param {T[]} issues
 * @param {{key:string}} report
 * @returns {{canonical: T | undefined, duplicates: T[]}}
 */
export function matchIssues(issues, report) {
  const targetRepo = markerRepo(report.key);
  const related = issues
    .filter(
      (issue) =>
        issue.pull_request === undefined &&
        targetRepo !== undefined &&
        markerRepo(issue.body) === targetRepo,
    )
    .sort(compareIssuesByRecency);
  const canonical = related.find((issue) => issue.state === "open") ?? related[0];
  return {
    canonical,
    duplicates: related.filter((issue) => issue !== canonical && issue.state === "open"),
  };
}

// Removed fleet entries produce no new qualification artifacts. Retire only open, marker-owned
// issues for those entries, separately from passing qualification (which still needs full evidence).
/**
 * @template {Issue} T
 * @param {T[]} issues
 * @param {FleetEntry[]} [inventory]
 * @returns {{repo: string, issue: T}[]}
 */
export function retiredIssues(issues, inventory = fleet) {
  const active = new Set(inventory.map((entry) => entry.repo));
  return issues.flatMap((issue) => {
    if (issue.state !== "open" || issue.pull_request !== undefined) {
      return [];
    }
    const repo = markerRepo(issue.body);
    return repo !== undefined && repo !== "infrastructure" && !active.has(repo)
      ? [{ repo, issue }]
      : [];
  });
}

/** @param {Report} report @returns {string} */
function statusLabel(report) {
  if (report.failed) {
    return "FAIL";
  }
  return report.complete ? "PASS" : "INCOMPLETE";
}

/** @param {string} selection @returns {FleetEntry[]} */
function selectInventory(selection) {
  if (selection === "all") {
    return fleet;
  }
  const names = new Set(selection.split(","));
  const inventory = fleet.filter(({ repo }) => names.has(`fitchmultz/${repo}`));
  assert.ok(inventory.length === names.size, `Unknown fleet selection: ${selection}`);
  return inventory;
}

/** @param {string} directory @param {string} conclusion @param {string} runUrl @param {string} selection */
function canaryReports(directory, conclusion, runUrl, selection) {
  const inventory = selectInventory(selection);
  const selectedRepos = new Set(inventory.map(({ repo }) => repo));
  const artifacts =
    conclusion === "download-failed"
      ? []
      : globSync("**/qualification.json", { cwd: directory }).sort(compareCodeUnits);
  const qualifications = artifacts.map((file) => {
    const artifact = readJson(resolve(directory, file));
    /** @type {Evidence} */
    let parsed;
    try {
      parsed = evidence(artifact);
    } catch (cause) {
      throw new Error(`${file}: ${cause instanceof Error ? cause.message : String(cause)}`, {
        cause,
      });
    }
    assert.ok(
      selectedRepos.has(parsed.repo),
      `Qualification artifact ${file} references repository not in selected fleet inventory: ${parsed.repo}`,
    );
    return parsed;
  });
  /** @type {Report[]} */
  const reports = failureReports(qualifications, runUrl, inventory);
  const incomplete = inventory
    .filter((entry) => !reports.some((report) => report.repo === entry.repo && report.complete))
    .map((entry) => entry.repo)
    .sort(compareCodeUnits);
  const missing = qualifications.length === 0;
  const invalid = missing || (conclusion === "success" && incomplete.length > 0);
  const diagnostic = missing
    ? "No qualification evidence was downloaded."
    : `Incomplete or inconsistent source evidence: ${incomplete.join(", ")}.`;
  const error = invalid ? diagnostic : undefined;
  // A targeted rerun cannot establish the state of fleet-wide infrastructure.
  if (selection !== "all") {
    return { reports, error };
  }
  // Resolver/build/runner failures can happen before any per-repository evidence exists.
  const infraFailed =
    invalid ||
    incomplete.length > 0 ||
    (conclusion !== "success" && !reports.some((report) => report.failed));
  const showDiagnostic = missing || incomplete.length > 0;
  const infrastructureKey = reportKey("infrastructure");
  reports.push({
    key: infrastructureKey,
    failed: infraFailed,
    complete: !infraFailed,
    title: "Pi compatibility: fleet qualification infrastructure",
    body: `${infrastructureKey}\n\nLatest run: ${runUrl}\n\nQualification result: ${conclusion}.${showDiagnostic ? ` ${diagnostic}` : ""} A failed run without a package failure needs investigation in the resolver, fork build or runner jobs. Incomplete publication is infrastructure; it is not an extension incompatibility.`,
  });
  return { reports, error };
}

/** @param {string} repository @returns {GitHubClient} */
function createGitHubClient(repository) {
  return async function github(path, method = "GET", body) {
    const displayPath = path === "" ? "/" : path;
    const url = new URL(
      `https://api.github.com/repos/${repository}${path !== "" ? `/${path}` : ""}`,
    );
    const headers = {
      ...githubHeaders(),
      "X-GitHub-Api-Version": GITHUB_API_VERSION,
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    };
    const response = await releaseFetch("GitHub", url, {
      method,
      headers,
      attemptTimeoutMs: 30_000,
      preserveErrorBody: true,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await response.text();
    if (!response.ok) {
      const statusText = response.statusText !== "" ? ` ${response.statusText}` : "";
      const requestId = response.headers.get("x-github-request-id");
      const requestDetail = present(requestId) ? ` (request ${requestId})` : "";
      let detail = "";
      try {
        const payload = parseJsonResponse(
          "GitHub canary report",
          method,
          url,
          response.status,
          text,
        );
        if (isRecord(payload) && present(payload["message"])) {
          const message = payload["message"].replaceAll(/[\r\n]+/g, " ").trim();
          detail = message === "" ? "" : `: ${message}`;
        }
      } catch {
        // Non-JSON error bodies do not add to the HTTP diagnosis.
      }
      throw new Error(
        `GitHub canary report ${method} ${displayPath}: HTTP ${String(response.status)}${statusText}${requestDetail}${detail}`,
      );
    }
    return parseJsonResponse("GitHub canary report", method, url, response.status, text);
  };
}

/** @param {GitHubClient} github @returns {Promise<NumberedIssue[]>} */
async function listIssues(github) {
  /** @type {NumberedIssue[]} */
  const entries = [];
  for (let page = 1; ; page++) {
    const batch = await github(`issues?state=all&per_page=100&page=${String(page)}`);
    const items = records(batch);
    for (const issue of items) {
      if (issue["pull_request"] !== undefined) {
        continue;
      }
      assert.ok(
        isPositiveSafeInteger(issue["number"]),
        `Invalid GitHub issue number: ${String(issue["number"])}`,
      );
      entries.push({
        number: issue["number"],
        body: string(issue["body"] ?? ""),
        state: string(issue["state"]),
        updated_at: string(issue["updated_at"] ?? ""),
      });
    }
    if (items.length < 100) {
      break;
    }
  }
  return entries;
}

/** @param {unknown} value @returns {bigint} */
function parseWorkflowRunId(value) {
  assert.ok(
    isPositiveSafeInteger(value),
    `Invalid GitHub workflow run id: ${JSON.stringify(value)}`,
  );
  return BigInt(value);
}

/** @param {Record<string, unknown>} run @returns {boolean} */
function isCompletedFullFleetRun(run) {
  return (
    run["status"] === "completed" &&
    (run["conclusion"] === "success" || run["conclusion"] === "failure") &&
    (run["event"] === "schedule" || run["event"] === "push")
  );
}

/**
 * Resolves the highest completed default-branch full-fleet canary run ID so clean green runs
 * still establish a monotonic watermark when no issues exist.
 * @param {GitHubClient} github
 * @param {unknown} defaultBranch
 * @returns {Promise<bigint | undefined>}
 */
async function latestFleetRunId(github, defaultBranch) {
  if (!present(defaultBranch)) {
    return;
  }
  for (let page = 1; ; page++) {
    const payload = readRecord(
      await github(
        `actions/workflows/pi-canary.yml/runs?branch=${encodeURIComponent(defaultBranch)}&status=completed&per_page=100&page=${String(page)}`,
      ),
      "Invalid GitHub workflow runs response",
    );
    const runs = records(payload["workflow_runs"]);
    /** @type {bigint | undefined} */
    let highest;
    for (const run of runs) {
      const id = parseWorkflowRunId(run["id"]);
      if (isCompletedFullFleetRun(run)) {
        highest = maxRunId(highest, id);
      }
    }
    if (highest !== undefined || runs.length < 100) {
      return highest;
    }
  }
}

/**
 * @param {GitHubClient} github
 * @param {Report} report
 * @param {NumberedIssue | undefined} canonical
 */
async function syncTracker(github, report, canonical) {
  if (!report.failed && !report.complete) {
    return;
  }
  if (canonical) {
    await github(`issues/${String(canonical.number)}`, "PATCH", {
      title: report.title,
      body: report.body,
      state: report.failed ? "open" : "closed",
      ...(report.failed ? {} : { state_reason: "completed" }),
    });
    return;
  }
  if (report.failed) {
    await github("issues", "POST", { title: report.title, body: report.body });
  }
}

/** @param {GitHubClient} github @param {number} number @param {string} body */
async function closeAsNotPlanned(github, number, body) {
  await github(`issues/${String(number)}/comments`, "POST", { body });
  await github(`issues/${String(number)}`, "PATCH", {
    state: "closed",
    state_reason: "not_planned",
  });
}

/**
 * @param {GitHubClient} github
 * @param {NumberedIssue[]} issues
 * @param {Report} report
 * @param {string} runUrl
 * @param {bigint} currentRunId
 * @param {bigint | undefined} recorded
 */
async function updateReport(github, issues, report, runUrl, currentRunId, recorded) {
  if (recorded !== undefined && currentRunId < recorded) {
    console.log(`STALE ${report.title} (run ${String(currentRunId)} < ${String(recorded)})`);
    return;
  }
  const { canonical, duplicates } = matchIssues(issues, report);
  await syncTracker(github, report, canonical);
  const superseded = report.complete ? duplicates : [];
  if (canonical !== undefined) {
    for (const duplicate of superseded) {
      await closeAsNotPlanned(
        github,
        duplicate.number,
        `Superseded by #${String(canonical.number)}, which now tracks ${report.repo ?? "this report"} across all hosts. Latest run: ${runUrl}`,
      );
    }
  }
  const canonicalNote = canonical ? ` (#${String(canonical.number)})` : "";
  const supersededNote =
    superseded.length > 0
      ? `; superseded ${superseded.map((issue) => `#${String(issue.number)}`).join(", ")}`
      : "";
  console.log(`${statusLabel(report)} ${report.title}${canonicalNote}${supersededNote}`);
}

/**
 * @param {GitHubClient} github
 * @param {NumberedIssue[]} issues
 * @param {string} runUrl
 * @param {bigint} currentRunId
 * @param {bigint | undefined} fleetWatermark
 * @param {ReadonlyMap<string, bigint>} repoWatermarks
 */
async function retireRemovedIssues(
  github,
  issues,
  runUrl,
  currentRunId,
  fleetWatermark,
  repoWatermarks,
) {
  for (const { repo, issue } of retiredIssues(issues)) {
    const recorded = maxRunId(fleetWatermark, repoWatermarks.get(repo));
    if (recorded !== undefined && currentRunId < recorded) {
      console.log(
        `STALE RETIREMENT Pi compatibility: ${repo} (#${String(issue.number)}) (run ${String(currentRunId)} < ${String(recorded)})`,
      );
      continue;
    }
    await closeAsNotPlanned(
      github,
      issue.number,
      `fitchmultz/${repo} is no longer in this canary revision's fleet.json. Closing this automation-owned tracking issue as not planned, not as a passing compatibility check. The last qualification evidence above is retained. Latest canary: ${runUrl}`,
    );
    console.log(`RETIRED Pi compatibility: ${repo} (#${String(issue.number)})`);
  }
}

async function main() {
  const args = process.argv.slice(2);
  assert.equal(args.length, 2, "Usage: report-canary.mjs ARTIFACT_DIRECTORY QUALIFICATION_RESULT");
  const [directory, conclusion] = args;
  assert.ok(
    present(directory) && present(conclusion),
    "Usage: report-canary.mjs ARTIFACT_DIRECTORY QUALIFICATION_RESULT",
  );
  assert.ok(VALID_CONCLUSIONS.has(conclusion), `Invalid qualification result: ${conclusion}`);
  const repository = process.env["GITHUB_REPOSITORY"] ?? "";
  assert.equal(
    repository,
    "fitchmultz/.github",
    "Canary reports belong in the automation repository",
  );
  const runId = readMatch(
    process.env["GITHUB_RUN_ID"],
    RUN_ID_PATTERN,
    "GITHUB_RUN_ID must be a positive integer",
  );
  const currentRunId = BigInt(runId);
  const runUrl = `https://github.com/${repository}/actions/runs/${runId}`;
  const selection = process.env["CANARY_REPOSITORY"] ?? "all";
  const { reports, error } = canaryReports(directory, conclusion, runUrl, selection);
  if (error !== undefined) {
    console.error(error);
    process.exitCode = 1;
  }
  const github = createGitHubClient(repository);
  // Resolve the current default branch independently of the trigger's webhook payload.
  const defaultBranch = readRecord(await github(""))["default_branch"];
  const issues = await listIssues(github);
  /** @type {Map<string, bigint>} */
  const repoWatermarks = new Map();
  for (const issue of issues) {
    const repo = markerRepo(issue.body);
    if (repo === undefined) {
      continue;
    }
    const recorded = maxRunId(repoWatermarks.get(repo), recordedRunId(issue.body));
    if (recorded !== undefined) {
      repoWatermarks.set(repo, recorded);
    }
  }
  const workflowHighWater = await latestFleetRunId(github, defaultBranch);
  const fleetWatermark = maxRunId(repoWatermarks.get("infrastructure"), workflowHighWater);
  for (const report of reports) {
    const recorded = maxRunId(fleetWatermark, repoWatermarks.get(report.repo ?? "infrastructure"));
    await updateReport(github, issues, report, runUrl, currentRunId, recorded);
  }
  const canRetire =
    selection === "all" &&
    error === undefined &&
    present(defaultBranch) &&
    process.env["GITHUB_REF"] === `refs/heads/${defaultBranch}`;
  if (canRetire) {
    await retireRemovedIssues(github, issues, runUrl, currentRunId, fleetWatermark, repoWatermarks);
  }
}

if (import.meta.main) {
  await main();
}
