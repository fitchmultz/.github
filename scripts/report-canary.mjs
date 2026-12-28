import fleet from "../fleet.json" with { type: "json" };
import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { fleetLanes, present, readRecord, records, string, runnerPlatform } from "./common.mjs";
import { releaseFetch } from "./release-fetch.mjs";

/** @typedef {import("./common.mjs").FleetEntry} FleetEntry */
/** @typedef {{key:string,repo?:string,title:string,body:string,failed:boolean,complete:boolean}} Report */
/** @typedef {{body?:string|null,state:string,number?:number,updated_at?:string,pull_request?:unknown}} Issue */
/** @typedef {{startedAt:string,id:string,attempt:number}} CanaryRun */
/** @typedef {{repo:string,lane:string,source:string,result:string,flavor?:string,node?:string,platform?:string,runtimeOnly?:boolean,phase?:string,error?:string,target?:string,host?:{version?:string,provenance?:{ref?:string,version?:string}}|undefined}} Evidence */
/** @param {unknown} value */
function evidence(value) {
  const item = readRecord(value);
  const { repo, lane, source, result, host } = item;
  const fields = ["flavor", "node", "platform", "phase", "error", "target"];
  const details = Object.fromEntries(
    fields.flatMap((key) => (typeof item[key] === "string" ? [[key, item[key]]] : [])),
  );
  const identityFields = readRecord(host ?? {});
  const provenance = readRecord(identityFields.provenance ?? {});
  return {
    repo: string(repo),
    lane: string(lane),
    source: string(source),
    result: string(result),
    ...details,
    runtimeOnly: item.runtimeOnly === true,
    target: string(provenance.ref ?? identityFields.version ?? item.target ?? "unresolved"),
  };
}
/** @param {string} repo */
export const reportKey = (repo) => `<!-- pi-compatibility:${repo} -->`;
/** @param {Evidence} result */
const identity = (result) =>
  result.host?.provenance?.ref ?? result.host?.version ?? result.target ?? "unresolved";

// One report per repository: the latest run's lanes across both hosts. Only required lanes keep it failing,
// and only complete required evidence may close it (a failed runner can omit an artifact).
/** @param {Evidence[]} qualifications @param {string} runUrl @param {FleetEntry[]} [inventory] */
export function failureReports(qualifications, runUrl, inventory = fleet) {
  const groups = Map.groupBy(qualifications, (result) => result.repo);
  return [...groups].map(([repo, results]) => {
    results.sort((a, b) =>
      `${String(a.flavor)}/${String(a.platform)}/${String(a.node)}`.localeCompare(
        `${String(b.flavor)}/${String(b.platform)}/${String(b.node)}`,
      ),
    );
    const failures = results.filter((result) => result.result !== "passed");
    const entry = inventory.find((item) => item.repo === repo);
    const source = results[0]?.source;
    const complete =
      entry !== undefined &&
      source !== undefined &&
      /^[a-f0-9]{40}$/.test(source) &&
      results.every((result) => result.source === source) &&
      (!results.some((lane) => lane.runtimeOnly === true) ||
        results.some((lane) => lane.lane === "static")) &&
      fleetLanes(entry).every(({ host, os, node }) =>
        results.some(
          (result) =>
            result.flavor === host &&
            result.platform === runnerPlatform(os) &&
            result.node?.startsWith(`v${node}.`) === true,
        ),
      );
    const hosts = [
      ...new Set(
        results
          .filter((result) => present(result.flavor))
          .map((result) => `${String(result.flavor)} ${identity(result)}`),
      ),
    ];
    /** @param {Evidence} result */
    const label = (result) =>
      result.lane === "static"
        ? "static"
        : `${String(result.flavor)} ${identity(result)} / ${String(result.platform)} / ${String(result.node)}`;
    const body = [
      reportKey(repo),
      `Latest qualification: ${runUrl}`,
      "",
      `Repository: fitchmultz/${repo}. Hosts: ${hosts.length > 0 ? hosts.join(", ") : "not yet available"}.`,
      "",
      ...results.map(
        (result) =>
          `- ${label(result)}: **${result.result}**${present(result.phase) ? ` (${result.phase})` : ""}; source \`${result.source}\`.`,
      ),
      "",
      ...failures.flatMap((result) => [
        `${label(result)}:`,
        "```text",
        (result.error ?? "See the failing job log").slice(0, 5000),
        "```",
        "",
      ]),
      "Reproduce by checking out the recorded source commit and this run's automation revision, then running:",
      "",
      "```sh",
      ...new Set(
        (failures.length > 0 ? failures : results).map((result) =>
          result.lane === "static"
            ? "npm ci --ignore-scripts && npm run check:static"
            : `node scripts/qualify.mjs --repo ${repo} --source /path/to/checkout --host ${String(result.flavor)} --target ${result.flavor === "fork" ? "/path/to/downloaded/fork-host-artifact" : identity(result)} --output /tmp/pi-qualification --published${result.runtimeOnly === true ? " --runtime-only" : ""}`,
        ),
      ),
      "```",
      "",
      "This single issue tracks the repository across official and fork hosts; each canary run updates it and closes it once every required lane passes. Supported and tested platforms are Apple Silicon macOS and Linux. The run's qualification artifacts include the selected SDK/CLI paths and hashes, host provenance, packed npm artifact, and native probe output. Repair through the repository's normal PR and compatibility checks; this canary never creates a repair PR or promotes a release.",
    ].join("\n");
    return {
      key: reportKey(repo),
      repo,
      failed: failures.length > 0,
      complete,
      title: `Pi compatibility: ${repo}`,
      body,
    };
  });
}

// Choose the issue that carries a repository's report and every older duplicate that it supersedes.
/** @param {Issue[]} issues @param {{key:string}} report */
export function matchIssues(issues, report) {
  const related = issues
    .filter((issue) => issue.body?.includes(report.key) === true)
    .sort((a, b) => Date.parse(b.updated_at ?? "0") - Date.parse(a.updated_at ?? "0"));
  const canonical = related.find((issue) => issue.state === "open") ?? related[0];
  return {
    canonical,
    duplicates: related.filter((issue) => issue !== canonical && issue.state === "open"),
  };
}

// Removed fleet entries produce no new qualification artifacts. Retire only open, marker-owned
// issues for those entries, separately from passing qualification (which still needs full evidence).
/** @param {Issue[]} issues @param {FleetEntry[]} [inventory] */
export function retiredIssues(issues, inventory = fleet) {
  const active = new Set(inventory.map((entry) => entry.repo));
  return issues.flatMap((issue) => {
    if (issue.state !== "open" || issue.pull_request !== undefined) {
      return [];
    }
    const repo = issue.body?.match(/^<!-- pi-compatibility:([A-Za-z0-9_.-]+) -->$/m)?.[1];
    return repo !== undefined && repo !== "infrastructure" && !active.has(repo)
      ? [{ repo, issue }]
      : [];
  });
}

/** @param {Report} report */
function statusLabel(report) {
  if (report.failed) {
    return "FAIL";
  }
  return report.complete ? "PASS" : "INCOMPLETE";
}

/** @param {CanaryRun} recorded @param {CanaryRun} current */
function newerRun(recorded, current) {
  const recordedStart = Date.parse(recorded.startedAt);
  const currentStart = Date.parse(current.startedAt);
  if (recordedStart !== currentStart) {
    return recordedStart > currentStart;
  }
  return recorded.id === current.id
    ? recorded.attempt > current.attempt
    : BigInt(recorded.id) > BigInt(current.id);
}

/** @param {string} directory @param {string} conclusion @param {string} runUrl @param {string} selection */
function canaryReports(directory, conclusion, runUrl, selection) {
  const names = new Set(selection.split(","));
  const inventory =
    selection === "all" ? fleet : fleet.filter(({ repo }) => names.has(`fitchmultz/${repo}`));
  assert.ok(
    selection === "all" || inventory.length === names.size,
    `Unknown fleet selection: ${selection}`,
  );
  const artifacts =
    conclusion === "download-failed" ? [] : globSync("**/qualification.json", { cwd: directory });
  const qualifications = artifacts
    .map((file) => evidence(JSON.parse(readFileSync(resolve(directory, file), "utf8"))))
    .filter(({ repo }) => selection === "all" || names.has(`fitchmultz/${repo}`));
  /** @type {Report[]} */
  const reports = failureReports(qualifications, runUrl);
  const incomplete = inventory
    .filter((entry) => !reports.some((report) => report.repo === entry.repo && report.complete))
    .map((entry) => entry.repo);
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
  reports.push({
    key: "<!-- pi-compatibility:infrastructure -->",
    failed: invalid || (conclusion !== "success" && !reports.some((report) => report.failed)),
    complete: conclusion === "success" && !invalid,
    title: "Pi compatibility: fleet qualification infrastructure",
    body: `<!-- pi-compatibility:infrastructure -->\n\nLatest run: ${runUrl}\n\nQualification result: ${conclusion}. ${invalid ? diagnostic : ""} A failed run without a package failure needs investigation in the resolver, fork build or runner jobs. Incomplete publication is infrastructure; it is not an extension incompatibility.`,
  });
  return { reports, error };
}

async function main() {
  const [directory, conclusion] = process.argv.slice(2);
  assert.ok(
    present(directory) && present(conclusion),
    "Usage: report-canary.mjs ARTIFACT_DIRECTORY QUALIFICATION_RESULT",
  );
  const repository = process.env.GITHUB_REPOSITORY ?? "";
  assert.equal(
    repository,
    "fitchmultz/.github",
    "Canary reports belong in the automation repository",
  );
  const runPrefix = `https://github.com/${repository}/actions/runs/`;
  const id = string(process.env.GITHUB_RUN_ID);
  const attempt = string(process.env.GITHUB_RUN_ATTEMPT);
  const runUrl = `${runPrefix}${id}`;
  const selection = process.env.CANARY_REPOSITORY ?? "all";
  const { reports, error } = canaryReports(directory, conclusion, runUrl, selection);
  if (error !== undefined) {
    console.error(error);
    process.exitCode = 1;
  }
  /** @param {string} path @param {string} [method] @param {object} [body] */
  async function github(path, method = "GET", body) {
    const response = await releaseFetch(
      "GitHub",
      `https://api.github.com/repos/${repository}${path !== "" ? `/${path}` : ""}`,
      {
        method,
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${process.env.GH_TOKEN ?? ""}`,
          "Content-Type": "application/json",
        },
        signal: AbortSignal.timeout(30_000),
        ...(body ? { body: JSON.stringify(body) } : {}),
      },
    );
    if (!response.ok) {
      throw new Error(`GitHub canary report ${method} ${path}: HTTP ${response.status}`);
    }
    return response.json();
  }
  // A rerun reuses the run ID. Pin the reporting attempt, not the latest attempt at read time.
  const run = readRecord(await github(`actions/runs/${id}/attempts/${attempt}`));
  const startedAt = string(run.run_started_at ?? run.created_at);
  assert.ok(Number.isFinite(Date.parse(startedAt)), "Missing canary attempt start time");
  const current = { startedAt, id, attempt: Number(attempt) };
  const marker = `<!-- pi-canary-run: started_at=${startedAt} run_id=${id} attempt=${attempt} -->`;
  /** @type {Map<string,CanaryRun|undefined>} */
  const legacyRuns = new Map();
  /** @param {string} body @returns {Promise<CanaryRun|undefined>} */
  async function recordedRun(body) {
    const match = body.match(
      /^<!-- pi-canary-run: started_at=(\S+) run_id=(\d+) attempt=(\d+) -->$/m,
    );
    if (match) {
      return { startedAt: string(match[1]), id: string(match[2]), attempt: Number(match[3]) };
    }
    const legacyId = body.split(runPrefix, 2)[1]?.match(/^\d+\b/)?.[0];
    if (legacyId === undefined || body.includes("<!-- pi-canary-run:")) {
      return;
    }
    if (!legacyRuns.has(legacyId)) {
      try {
        const legacy = readRecord(await github(`actions/runs/${legacyId}`));
        legacyRuns.set(legacyId, {
          startedAt: string(legacy.run_started_at ?? legacy.created_at),
          id: legacyId,
          attempt: Number(legacy.run_attempt ?? 1),
        });
      } catch {
        console.warn(
          `Cannot read legacy canary run ${legacyId}; continuing with the current report.`,
        );
        legacyRuns.set(legacyId, undefined);
      }
    }
    return legacyRuns.get(legacyId);
  }
  // Resolve the current default branch independently of the trigger's webhook payload.
  const defaultBranch = readRecord(await github("")).default_branch;
  const issues = await listIssues();
  async function listIssues() {
    /** @type {Issue[]} */
    const entries = [];
    for (let page = 1; ; page++) {
      const batch = await github(`issues?state=all&per_page=100&page=${page}`);
      const items = records(batch);
      for (const issue of items) {
        if (issue.pull_request !== undefined) {
          continue;
        }
        assert.ok(typeof issue.number === "number");
        entries.push({
          number: issue.number,
          body: string(issue.body ?? ""),
          state: string(issue.state),
          updated_at: string(issue.updated_at ?? "0"),
        });
      }
      if (items.length < 100) {
        break;
      }
    }
    return entries;
  }
  for (const report of reports) {
    await update(report);
  }
  /** @param {Report} report */
  async function update(report) {
    const { canonical, duplicates } = matchIssues(issues, report);
    const recorded = await recordedRun(canonical?.body ?? "");
    if (recorded && newerRun(recorded, current)) {
      console.log(
        `STALE ${report.title}: keeping newer run ${recorded.id} attempt ${recorded.attempt} instead of ${id} attempt ${attempt}.`,
      );
      return;
    }
    await updateTracker();
    async function updateTracker() {
      if (report.failed || report.complete) {
        const body = report.body.replace(report.key, `${report.key}\n${marker}`);
        if (canonical) {
          await github(`issues/${String(canonical.number)}`, "PATCH", {
            title: report.title,
            body,
            state: report.failed ? "open" : "closed",
            ...(report.failed ? {} : { state_reason: "completed" }),
          });
        } else if (report.failed) {
          await github("issues", "POST", { title: report.title, body });
        }
      }
    }
    const superseded = report.complete ? duplicates : [];
    for (const duplicate of superseded) {
      await github(`issues/${String(duplicate.number)}/comments`, "POST", {
        body: `Superseded by ${canonical ? `#${String(canonical.number)}` : "the repository's single compatibility issue"}, which now tracks ${report.repo ?? "this report"} across all hosts. Latest run: ${runUrl}`,
      });
      await github(`issues/${String(duplicate.number)}`, "PATCH", {
        state: "closed",
        state_reason: "not_planned",
      });
    }
    console.log(
      `${statusLabel(report)} ${report.title}${canonical ? ` (#${String(canonical.number)})` : ""}${superseded.length > 0 ? `; superseded ${superseded.map((issue) => `#${String(issue.number)}`).join(", ")}` : ""}`,
    );
  }
  const canRetire =
    selection === "all" &&
    error === undefined &&
    present(defaultBranch) &&
    process.env.GITHUB_REF === `refs/heads/${defaultBranch}`;
  for (const { repo, issue } of canRetire ? retiredIssues(issues) : []) {
    await github(`issues/${String(issue.number)}/comments`, "POST", {
      body: `fitchmultz/${repo} is no longer in this canary revision's fleet.json. Closing this automation-owned tracking issue as not planned, not as a passing compatibility check. The last qualification evidence above is retained. Latest canary: ${runUrl}`,
    });
    await github(`issues/${String(issue.number)}`, "PATCH", {
      state: "closed",
      state_reason: "not_planned",
    });
    console.log(`RETIRED Pi compatibility: ${repo} (#${String(issue.number)})`);
  }
}

if (present(process.argv[1]) && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main();
}
