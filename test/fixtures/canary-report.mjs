import fleet from "../../fleet.json" with { type: "json" };
import { fleetLanes, runnerPlatform } from "../../scripts/fleet.mjs";
import { readJson } from "../../scripts/json-io.mjs";
import { readRecord, records, string } from "../../scripts/validation.mjs";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** @typedef {import("../../scripts/report-canary.mjs").Evidence} Evidence */
/** @typedef {{ status: number, statusText?: string, headers?: Record<string, string>, bodyText?: string, json?: unknown }} MockResponse */
/** @typedef {{ method: string, url: string, path: string, headers: Record<string, string>, body: Record<string, unknown> }} RecordedRequest */
/**
 * @typedef {{
 *   artifacts?: unknown[],
 *   conclusion?: string,
 *   argv?: string[],
 *   ref?: string,
 *   defaultBranch?: string,
 *   selection?: string,
 *   repository?: string,
 *   runId?: string | null,
 *   issues?: unknown[],
 *   issuePages?: unknown[][],
 *   runPages?: unknown[],
 *   overrides?: Record<string, MockResponse>,
 * }} CanaryOptions
 */

const script = fileURLToPath(new URL("../../scripts/report-canary.mjs", import.meta.url));
const github = fileURLToPath(new URL("./canary-github.mjs", import.meta.url));
export const repo = "pi-fitch-kit";
export const runUrl = "https://github.com/fitchmultz/.github/actions/runs/123";
export const official = {
  repo,
  flavor: "official",
  lane: "official",
  host: { version: "0.86.1" },
  platform: "linux",
  node: "v26.15.1",
  source: "a".repeat(40),
  result: "passed",
};
export const fork = {
  ...official,
  flavor: "fork",
  lane: "fork",
  host: { version: "0.86.1", provenance: { ref: "b".repeat(40) } },
};
export const staticPass = { repo, lane: "static", source: official.source, result: "passed" };
export const failure = { ...official, result: "failed", error: "SDK probe failed" };

/**
 * Builds complete qualification artifacts for every repository in `fleet.json`.
 * @param {string} [failedRepo]
 * @returns {Evidence[]}
 */
export function fleetEvidence(failedRepo) {
  /** @type {Evidence[]} */
  const artifacts = [];
  for (const entry of fleet) {
    const runtimeOnly = "staticOs" in entry;
    for (const [index, { host, os, node }] of fleetLanes(entry).entries()) {
      const failed = entry.repo === failedRepo && index === 0;
      artifacts.push({
        ...(host === "fork" ? fork : official),
        ...(failed ? { result: "failed", error: failure.error } : {}),
        repo: entry.repo,
        platform: runnerPlatform(os),
        node: `v${node}.15.1`,
        runtimeOnly,
      });
    }
    if (runtimeOnly) {
      artifacts.push({ ...staticPass, repo: entry.repo });
    }
  }
  return artifacts;
}

/**
 * Builds a synthetic GitHub issue object for canary tracker tests.
 * @param {number} number
 * @param {string} [repository]
 * @param {{ state?: string, body?: string | null, updated_at?: string | null, pull_request?: object, runId?: string | number }} [fields]
 * @returns {{ number: number, state: string, body: string | null, updated_at?: string | null, pull_request?: object }}
 */
export function issue(number, repository = repo, fields = {}) {
  const { runId, body, ...rest } = fields;
  const defaultBody =
    runId === undefined
      ? `<!-- pi-compatibility:${repository} -->`
      : `<!-- pi-compatibility:${repository} -->\nLatest qualification: https://github.com/fitchmultz/.github/actions/runs/${String(runId)}`;
  return {
    number,
    state: "open",
    body: body !== undefined ? body : defaultBody,
    ...rest,
  };
}

/**
 * Builds a synthetic completed GitHub Actions workflow run record.
 * @param {number} id
 * @param {{ event?: string, status?: string, conclusion?: string }} [fields]
 * @returns {{ id: number, event: string, status: string, conclusion: string }}
 */
export function completedRun(id, fields = {}) {
  return { id, event: "schedule", status: "completed", conclusion: "success", ...fields };
}

/**
 * Runs `scripts/report-canary.mjs` in an isolated subprocess with mocked GitHub REST responses.
 * @param {CanaryOptions} [options]
 * @returns {{ status: number | null, stdout: string, stderr: string, requests: RecordedRequest[], writes: RecordedRequest[] }}
 */
export function runCanary(options = {}) {
  const {
    artifacts = [official, fork],
    conclusion = "success",
    argv,
    ref = "refs/heads/main",
    defaultBranch = "main",
    selection = `fitchmultz/${repo}`,
    repository = "fitchmultz/.github",
    runId = "123",
    issues = [],
    issuePages = [issues],
    runPages = [],
    overrides = {},
  } = options;
  const root = mkdtempSync(join(tmpdir(), "pi-canary-harness-"));
  try {
    const evidenceDir = join(root, "evidence");
    mkdirSync(evidenceDir);
    for (const [index, data] of artifacts.entries()) {
      const directory = join(evidenceDir, String(index));
      mkdirSync(directory);
      writeFileSync(join(directory, "qualification.json"), JSON.stringify(data));
    }
    writeFileSync(
      join(root, "github.json"),
      JSON.stringify({ defaultBranch, issuePages, runPages, overrides }),
    );
    /** @type {NodeJS.ProcessEnv} */
    const env = {
      ...process.env,
      GITHUB_REPOSITORY: repository,
      GH_TOKEN: "fixture-only",
      GITHUB_REF: ref,
      CANARY_REPOSITORY: selection,
    };
    if (runId === null) {
      delete env["GITHUB_RUN_ID"];
    } else {
      env["GITHUB_RUN_ID"] = runId;
    }
    const { error, status, stdout, stderr } = spawnSync(
      process.execPath,
      ["--import", github, script, ...(argv ?? [evidenceDir, conclusion])],
      { cwd: root, encoding: "utf8", env },
    );
    if (error !== undefined) {
      throw error;
    }
    /** @type {RecordedRequest[]} */
    const requests = records(readJson(join(root, "requests.json"))).map((request) => {
      const rawHeaders = readRecord(request["headers"]);
      /** @type {Record<string, string>} */
      const headers = {};
      for (const [key, value] of Object.entries(rawHeaders)) {
        headers[key] = string(value);
      }
      return {
        method: string(request["method"]),
        url: string(request["url"]),
        path: string(request["path"]),
        headers,
        body: readRecord(request["body"] ?? {}),
      };
    });
    return {
      status,
      stdout,
      stderr,
      requests,
      writes: requests.filter(({ method }) => method !== "GET"),
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
