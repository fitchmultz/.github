import assert from "node:assert/strict";
import { setTimeout as sleepFor } from "node:timers/promises";
import {
  appendGitHubOutput,
  appendStepSummary,
  githubHeaders,
  parseJsonResponse,
} from "./github-actions.mjs";
import { parseNextLink } from "./http-link.mjs";
import {
  FULL_SHA_PATTERN,
  isPositiveSafeInteger,
  isRecord,
  readArray,
  readMatch,
  readRecord,
  REPO_SLUG_PATTERN,
  RUN_ID_PATTERN,
} from "./validation.mjs";

export { parseNextLink };
export const PROFILES = /** @type {const} */ (["macos-26", "xcode-27"]);
export const EVENTS = /** @type {const} */ ([
  "pull_request",
  "push",
  "schedule",
  "workflow_dispatch",
]);
export const OWNER_ID = 57411549;
export const CONTROLLER_BOT_ID = 374476034;
export const LEASE_MS = 150_000;
const POLL_MS = 5_000;
// Accept only recent offers so most of HAR's reservation TTL remains for the handoff.
const RESERVATION_FRESHNESS_MS = 45_000;
const RESERVATION_TTL_MS = 120_000;
const REQUEST_TIMEOUT_MS = 15_000;
const DEFAULT_TIMEOUT_MINUTES = 95;
const DEFAULT_HARD_STOP_MS = (DEFAULT_TIMEOUT_MINUTES - 1) * 60_000;

/** @param {unknown} value */
export function validateProfile(value) {
  const profile = PROFILES.find((candidate) => candidate === value);
  assert.ok(profile !== undefined, "Invalid macOS profile: expected macos-26 or xcode-27");
  return profile;
}

/** @param {unknown} value */
export function validateSuites(value) {
  const suites = readMatch(value, /^[a-z0-9._-]+(?:,[a-z0-9._-]+)*$/, "Invalid macOS suite list");
  assert.ok(suites.length <= 128, "Invalid macOS suite list");
  const items = suites.split(",");
  assert.ok(new Set(items).size === items.length, "Duplicate macOS suite");
  return suites;
}

/** @param {unknown} value */
export const validateSha = (value) =>
  readMatch(value, FULL_SHA_PATTERN, "Expected a lowercase 40-hex commit SHA");

/** @param {unknown} value */
export function validateEvent(value) {
  const event = EVENTS.find((candidate) => candidate === value);
  assert.ok(
    event !== undefined,
    "Invalid macOS event: expected pull_request, push, schedule, or workflow_dispatch",
  );
  return event;
}

/** @param {unknown} value */
export const validateWorkflowFile = (value) =>
  readMatch(
    value,
    /^[A-Za-z0-9._-]+\.ya?ml$/,
    "Expected a workflow filename ending in .yml or .yaml",
  );

/** @typedef {{fetch?: typeof fetch, now?: () => number, sleep?: (ms: number) => Promise<void>, token?: string, warn?: (message: string) => void}} Dependencies */
/** @typedef {Dependencies & {repo: string, sha: string, profile: string, suites: string, hardStopMs?: number}} CapacityOptions */
/** @typedef {{route: string, message: string, runUrl?: string, hostedRunId?: number}} Result */
/** @typedef {{runId: string, attempt: string}} StatusContext */
/** @typedef {{body: unknown, next: string | null, etag: string | null}} Page */

class TransientGitHubError extends Error {}
class GitHubNotFoundError extends Error {
  /** @param {URL} url */
  constructor(url) {
    super(`GET ${url.pathname}: HTTP 404`);
    this.url = url.href;
  }
}

/** @param {unknown} error */
function isTransportError(error) {
  return (
    error instanceof TypeError ||
    (error instanceof Error && ["AbortError", "TimeoutError"].includes(error.name))
  );
}

/**
 * @template T
 * @param {() => Promise<T>} poll
 * @param {(message: string) => void} warn
 * @returns {Promise<T | null>}
 */
async function retryablePoll(poll, warn) {
  try {
    return await poll();
  } catch (error) {
    if (!(error instanceof TransientGitHubError)) {
      throw error;
    }
    warn(`${error.message}; retrying if time remains`);
    return null;
  }
}

/** @param {CapacityOptions} options */
function capacity(options) {
  const [owner, name, ...extra] = options.repo.split("/");
  const repo = `${readMatch(owner, REPO_SLUG_PATTERN)}/${readMatch(name, REPO_SLUG_PATTERN)}`;
  assert.equal(extra.length, 0, "Expected GitHub repository as owner/name");
  const sha = validateSha(options.sha);
  const profile = validateProfile(options.profile);
  const suites = validateSuites(options.suites);
  const fetcher = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? sleepFor;
  const warn = options.warn ?? console.warn;
  const api = new URL(`https://api.github.com/repos/${repo}/`);
  const hardStop = now() + (options.hardStopMs ?? DEFAULT_HARD_STOP_MS);
  /** @type {Map<string, Page>} */
  const cache = new Map();

  /** @param {URL} url @param {string} method @param {{body?: unknown, etag?: string | null}} [requestOptions] */
  function request(url, method, { body, etag } = {}) {
    const headers = githubHeaders(options.token);
    headers["X-GitHub-Api-Version"] = "2026-03-10";
    if (etag !== undefined && etag !== null) {
      headers["If-None-Match"] = etag;
    }
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
    }
    return fetcher(url, {
      method,
      headers,
      redirect: "error",
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(Math.max(1, Math.min(REQUEST_TIMEOUT_MS, hardStop - now()))),
    });
  }

  /** @param {URL} url @param {"GET" | "POST"} method @param {Parameters<typeof request>[2]} [requestOptions] */
  async function requestRetryable(url, method, requestOptions) {
    const label = `${method} ${url.pathname}`;
    let response;
    try {
      response = await request(url, method, requestOptions);
    } catch (error) {
      if (!isTransportError(error)) {
        throw error;
      }
      throw new TransientGitHubError(`${label}: temporary network error`);
    }
    if (response.status === 429 || response.status >= 500) {
      throw new TransientGitHubError(`${label}: HTTP ${response.status}`);
    }
    return response;
  }

  /** @param {URL} url */
  async function read(url) {
    const cached = cache.get(url.href);
    const response = await requestRetryable(url, "GET", { etag: cached?.etag ?? null });
    if (response.status === 304 && cached) {
      return cached;
    }
    if (response.status === 404) {
      throw new GitHubNotFoundError(url);
    }
    assert.ok(response.ok, `GET ${url.pathname}: HTTP ${response.status}`);
    const page = await readPage(response, url);
    cache.set(url.href, page);
    return page;
  }

  /** @param {URL} first @param {number} cap */
  async function* pages(first, cap) {
    const seen = new Set();
    let url = first;
    while (seen.size < cap) {
      assert.ok(!seen.has(url.href), "GitHub pagination repeated a page");
      seen.add(url.href);
      const page = await read(url);
      yield page.body;
      if (page.next === null) {
        return;
      }
      url = new URL(page.next, url);
      assert.ok(
        url.origin === api.origin && url.username === "" && url.password === "",
        "Invalid GitHub pagination URL",
      );
      url.hash = "";
    }
  }

  return {
    api,
    repo,
    sha,
    profile,
    suites,
    now,
    sleep,
    warn,
    hardStop,
    request,
    requestRetryable,
    read,
    pages,
  };
}

/** @param {Response} response @param {string} method @param {URL} url */
async function readJson(response, method, url) {
  return parseJsonResponse("GitHub", method, url, response.status, await response.text());
}

/** @param {Response} response @param {URL} url @returns {Promise<Page>} */
async function readPage(response, url) {
  let body;
  try {
    body = await readJson(response, "GET", url);
  } catch (error) {
    if (!isTransportError(error)) {
      throw error;
    }
    throw new TransientGitHubError(`GET ${url.pathname}: temporary response body error`);
  }
  return {
    body,
    next: parseNextLink(response.headers.get("link")),
    etag: response.headers.get("etag"),
  };
}

/** @param {Record<string, unknown>} job */
function hasRunner(job) {
  return isPositiveSafeInteger(job["runner_id"]);
}

/** @param {Record<string, unknown>} job */
function hasSteps(job) {
  return Array.isArray(job["steps"]) && job["steps"].length > 0;
}

/** @param {Record<string, unknown>} job */
function failedJob(job) {
  const conclusion = job["conclusion"];
  const steps = job["steps"];
  if (!hasRunner(job) || !Array.isArray(steps) || steps.length === 0) {
    return false;
  }
  if (conclusion === "cancelled") {
    return steps.some((step) => isRecord(step) && step["conclusion"] === "failure");
  }
  return typeof conclusion === "string" && !["success", "skipped"].includes(conclusion);
}

/**
 * Dispatch trusted worker YAML on main, and wait for evidence from its exact run.
 * @param {CapacityOptions & {workflow: string, event: string, pickupTimeoutMs?: number, visibilityTimeoutMs?: number}} options
 * @returns {Promise<Result>}
 */
export async function dispatchHostedWorker(options) {
  const client = capacity(options);
  if (options.workflow === "") {
    return {
      route: "unconfigured",
      message: "No hosted macOS worker workflow was specified. Checking isolated capacity.",
    };
  }
  const workflow = validateWorkflowFile(options.workflow);
  const event = validateEvent(options.event);
  const dispatch = new URL(`actions/workflows/${workflow}/dispatches`, client.api);
  const response = await client.request(dispatch, "POST", {
    body: {
      ref: "main",
      inputs: {
        mac_worker: "true",
        mac_sha: client.sha,
        mac_profile: client.profile,
        mac_suite: client.suites,
        mac_event: event,
      },
    },
  });
  if (response.status === 404 || response.status === 422) {
    return {
      route: "unconfigured",
      message: `Hosted macOS worker is not configured on main (HTTP ${response.status}). Checking isolated capacity.`,
    };
  }
  assert.equal(response.status, 200, `Dispatching hosted macOS worker: HTTP ${response.status}`);
  const dispatchAt = client.now();
  const runId = readRecord(await readJson(response, "POST", dispatch))["workflow_run_id"];
  assert.ok(isPositiveSafeInteger(runId), "Missing hosted worker run ID");
  const pickupDeadline = Math.min(
    dispatchAt + (options.pickupTimeoutMs ?? 120_000),
    client.hardStop,
  );
  const visibilityTimeoutMs = options.visibilityTimeoutMs ?? 30_000;
  return waitForHostedRun(client, runId, {
    pickupDeadline,
    visibilityTimeoutMs,
    visibilityDeadline: Math.min(pickupDeadline, dispatchAt + visibilityTimeoutMs),
  });
}

/** @typedef {"pending" | "settling" | "passed" | "cancelled" | "failed" | "job-failed"} HostedState */
/** @typedef {{seen: boolean, warned: boolean, deadline: number | null}} EndpointVisibility */
/** @typedef {{timeoutMs: number, run: EndpointVisibility, jobs: EndpointVisibility}} HostedVisibility */

/**
 * @param {ReturnType<typeof capacity>} client
 * @param {URL} run
 * @param {HostedVisibility} visibility
 * @returns {Promise<{acquired: boolean, awaitingConclusion: boolean, state: HostedState | null}>}
 */
async function hostedState(client, run, visibility) {
  const runPage = await retryablePoll(() => client.read(run), client.warn);
  if (runPage === null) {
    return { acquired: false, awaitingConclusion: false, state: null };
  }
  visibility.run.seen = true;
  visibility.jobs.deadline ??= Math.min(client.hardStop, client.now() + visibility.timeoutMs);
  const detail = readRecord(runPage.body);
  assert.equal(typeof detail["status"], "string", "Expected a hosted worker run status");
  const completed = detail["status"] === "completed";
  let acquired = false;
  const state = await retryablePoll(async () => {
    const jobs = [];
    const jobsUrl = new URL(`${run.href}/jobs?per_page=30`);
    for await (const page of client.pages(jobsUrl, Number.POSITIVE_INFINITY)) {
      visibility.jobs.seen = true;
      const batch = readArray(readRecord(page)["jobs"], "Expected hosted worker jobs")
        .map((job) => readRecord(job))
        .filter((job) => Array.isArray(job["labels"]) && job["labels"].includes(client.profile));
      acquired ||= batch.some(hasRunner);
      if (batch.some(failedJob)) {
        return /** @type {const} */ ("job-failed");
      }
      jobs.push(...batch);
    }
    return hostedConclusion(jobs, detail);
  }, client.warn);
  return {
    acquired,
    awaitingConclusion: completed && (state === "settling" || state === null),
    state,
  };
}

/**
 * @param {ReturnType<typeof capacity>} client
 * @param {URL} run
 * @param {HostedVisibility} visibility
 */
async function visibleHostedState(client, run, visibility) {
  for (;;) {
    try {
      return await hostedState(client, run, visibility);
    } catch (error) {
      if (!(error instanceof GitHubNotFoundError)) {
        throw error;
      }
      const endpoint = error.url === run.href ? visibility.run : visibility.jobs;
      const now = client.now();
      if (endpoint.seen || endpoint.deadline === null || now >= endpoint.deadline) {
        throw error;
      }
      if (!endpoint.warned) {
        client.warn(
          `GET ${error.url}: HTTP 404; waiting for GitHub to expose the dispatched worker`,
        );
        endpoint.warned = true;
      }
      // A 404 gives no evidence of pickup or completion. Recheck both endpoints after waiting.
      await client.sleep(Math.min(POLL_MS, endpoint.deadline - now));
    }
  }
}

/** @param {ReturnType<typeof capacity>} client @param {unknown} runId @param {number} [visibilityDeadline] @param {number} [visibilityTimeoutMs] */
function hostedRun(client, runId, visibilityDeadline = client.now(), visibilityTimeoutMs = 30_000) {
  assert.ok(isPositiveSafeInteger(runId), "Invalid hosted worker run ID");
  const run = new URL(`actions/runs/${runId}`, client.api);
  const runUrl = `https://github.com/${client.repo}/actions/runs/${runId}`;
  /** @type {HostedVisibility} */
  const visibility = {
    timeoutMs: visibilityTimeoutMs,
    run: { seen: false, warned: false, deadline: visibilityDeadline },
    jobs: { seen: false, warned: false, deadline: null },
  };
  return { run, runUrl, poll: () => visibleHostedState(client, run, visibility) };
}

/**
 * @param {Record<string, unknown>[]} jobs
 * @param {Record<string, unknown>} detail
 * @returns {HostedState}
 */
function hostedConclusion(jobs, detail) {
  if (detail["status"] !== "completed") {
    return "pending";
  }
  if (jobs.some((job) => job["status"] !== "completed" || typeof job["conclusion"] !== "string")) {
    // The run can finish before the jobs endpoint exposes its concluding snapshot.
    return "settling";
  }
  const active = jobs.filter((job) => job["conclusion"] !== "skipped");
  const ran = active.some((job) => hasRunner(job) && hasSteps(job));
  if (
    detail["conclusion"] === "success" &&
    ran &&
    active.every((job) => job["conclusion"] === "success")
  ) {
    return "passed";
  }
  return detail["conclusion"] === "cancelled" ? "cancelled" : "failed";
}

/**
 * @param {HostedState | null} state
 * @param {boolean} acquired
 * @param {string} runUrl
 * @returns {Result | null}
 */
function hostedResult(state, acquired, runUrl) {
  switch (state) {
    case "passed":
      return { route: "hosted-passed", message: "Hosted macOS worker passed.", runUrl };
    case "pending":
    case "settling":
    case null:
      return null;
    case "job-failed":
      throw new Error(`Hosted macOS worker failed: ${runUrl}`);
    case "cancelled":
      if (!acquired) {
        return {
          route: "not-acquired",
          message:
            "Hosted macOS worker was cancelled before it started. Checking isolated capacity.",
          runUrl,
        };
      }
      break;
    case "failed":
      break;
  }
  throw new Error(`Hosted macOS worker completed without passing: ${runUrl}`);
}

/** @param {ReturnType<typeof capacity>} client @param {URL} run @param {string} runUrl */
async function cancelHostedRun(client, run, runUrl) {
  const url = new URL(`${run.href}/cancel`);
  const response = await retryablePoll(() => client.requestRetryable(url, "POST"), client.warn);
  if (response === null) {
    return null;
  }
  assert.ok(
    [202, 409].includes(response.status),
    `Cancelling hosted macOS worker: HTTP ${response.status} (${runUrl})`,
  );
  return response.status;
}

/**
 * @param {ReturnType<typeof capacity>} client
 * @param {ReturnType<typeof hostedRun>} worker
 * @param {Record<string, unknown>} offer
 * @returns {Promise<Result | null>}
 */
async function confirmAndCancelPickup(client, { run, runUrl, poll }, offer) {
  if (client.now() >= client.hardStop) {
    return null;
  }
  // Recheck runner assignment after reading the reservation and before every cancellation POST.
  const sample = await poll();
  const result = reserveResult(sample, runUrl);
  if (
    result !== null ||
    sample.state !== "pending" ||
    client.now() >= client.hardStop ||
    !freshReservation(offer, client.now())
  ) {
    return result;
  }
  const cancellation = await cancelHostedRun(client, run, runUrl);
  if (cancellation === null) {
    return null;
  }
  return confirmCancellation(client, poll, runUrl, offer, cancellation === 409);
}

/** @param {ReturnType<typeof capacity>} client @param {ReturnType<typeof hostedRun>["poll"]} poll @param {string} runUrl @param {Record<string, unknown>} offer @param {boolean} conflict @returns {Promise<Result>} */
async function confirmCancellation(client, poll, runUrl, offer, conflict) {
  while (client.now() < client.hardStop) {
    const sample = await poll();
    // A conflict on a still-pending worker leaves it hosted; an inconclusive read does not.
    if (sample.state === "failed" || (conflict && sample.state === "pending")) {
      return hostedAcquired(runUrl);
    }
    const confirmed = reserveResult(sample, runUrl);
    if (confirmed?.route === "not-acquired") {
      if (conflict || client.now() - statusUpdatedAt(offer) >= RESERVATION_TTL_MS) {
        return confirmed;
      }
      return {
        route: "reserved-local",
        message:
          "Hosted macOS worker was cancelled before it started. Using reserved isolated capacity.",
        runUrl,
      };
    }
    if (confirmed !== null) {
      return confirmed;
    }
    const remaining = client.hardStop - client.now();
    if (remaining > 0) {
      await client.sleep(Math.min(POLL_MS, remaining));
    }
  }
  throw new Error(
    `Could not confirm hosted macOS worker cancellation within the CI time budget: ${runUrl}`,
  );
}

/**
 * @param {ReturnType<typeof capacity>} client
 * @param {number} runId
 * @param {{pickupDeadline?: number, visibilityDeadline?: number, visibilityTimeoutMs?: number, alreadyAcquired?: boolean}} timing
 * @returns {Promise<Result>}
 */
async function waitForHostedRun(client, runId, timing) {
  const pickupDeadline = timing.pickupDeadline ?? client.now();
  const pickupCheckDeadline = Math.min(
    client.hardStop,
    pickupDeadline + REQUEST_TIMEOUT_MS + POLL_MS,
  );
  const { runUrl, poll } = hostedRun(
    client,
    runId,
    timing.visibilityDeadline,
    timing.visibilityTimeoutMs,
  );
  let acquired = timing.alreadyAcquired === true;
  let awaitingCompletion = acquired;

  for (;;) {
    const sample = await poll();
    acquired ||= sample.acquired;
    awaitingCompletion ||= acquired || sample.awaitingConclusion;
    const result = hostedResult(sample.state, acquired, runUrl);
    if (result !== null) {
      return result;
    }
    const now = client.now();
    if (!awaitingCompletion && now >= pickupDeadline && sample.state === "pending") {
      return {
        route: "queued",
        message:
          "Hosted macOS worker is still queued. Keeping its place while checking for a reservation.",
        runUrl,
        hostedRunId: runId,
      };
    }
    let deadline = pickupCheckDeadline;
    if (awaitingCompletion) {
      deadline = client.hardStop;
    } else if (now < pickupDeadline) {
      deadline = pickupDeadline;
    }
    if (now >= deadline) {
      throw new Error(
        awaitingCompletion
          ? `Hosted macOS worker exceeded the CI time budget: ${runUrl}`
          : `Could not confirm hosted macOS runner pickup within the CI time budget: ${runUrl}`,
      );
    }
    await client.sleep(Math.min(POLL_MS, deadline - now));
  }
}

/** @param {CapacityOptions & {hostedRunId: number}} options */
export function waitForAcquiredHostedWorker(options) {
  return waitForHostedRun(capacity(options), options.hostedRunId, { alreadyAcquired: true });
}

/** @param {unknown} value */
function statusDescription(value) {
  return typeof value === "string"
    ? value
        .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ")
        .trim()
        .slice(0, 140)
    : "";
}

/** @param {Record<string, unknown>} status */
export function macStatusRoute(status) {
  const state = status["state"];
  const description = status["description"];
  if (
    (state === "pending" && description === "Queued for isolated macOS VM") ||
    isReservation(status)
  ) {
    return "queued";
  }
  if (state === "pending" && description === "Running on isolated macOS VM") {
    return "running";
  }
  if (state === "success" && description === "Passed on isolated macOS VM") {
    return "local-passed";
  }
  if (state === "success" && description === "Hosted fallback") {
    return "hosted-fallback";
  }
  const sanitized = statusDescription(description);
  throw new Error(
    `Isolated macOS status: ${sanitized === "" ? "unexpected state or description" : sanitized}`,
  );
}

/** @param {Record<string, unknown>} status @param {string} context */
function isTrustedStatus(status, context) {
  const creator = status["creator"];
  const actual = status["context"];
  return (
    typeof actual === "string" &&
    actual.toLowerCase() === context &&
    isRecord(creator) &&
    (creator["id"] === OWNER_ID || creator["id"] === CONTROLLER_BOT_ID)
  );
}

/** @param {ReturnType<typeof capacity>} client @param {URL} statuses @param {string} context */
async function recentStatus(client, statuses, context) {
  for await (const page of client.pages(statuses, 10)) {
    const receipt = readArray(page)
      .filter(isRecord)
      .find((status) => isTrustedStatus(status, context));
    if (receipt !== undefined) {
      return receipt;
    }
  }
  return null;
}

/** @param {ReturnType<typeof capacity>} client @param {StatusContext} options */
function statusPoll(client, options) {
  const runId = readMatch(options.runId, RUN_ID_PATTERN, "Invalid workflow run ID");
  const attempt = readMatch(options.attempt, RUN_ID_PATTERN, "Invalid workflow run attempt");
  const context = `macos capacity / ${runId}.${attempt} / ${client.profile}:${client.suites}`;
  const statuses = new URL(`commits/${client.sha}/statuses?per_page=100`, client.api);
  return () => retryablePoll(() => recentStatus(client, statuses, context), client.warn);
}

/** @param {Record<string, unknown>} status */
function isReservation(status) {
  return status["state"] === "pending" && status["description"] === "Reserved isolated macOS VM";
}

/** @param {Record<string, unknown>} status */
function statusUpdatedAt(status) {
  const updated = status["updated_at"];
  return typeof updated === "string" ? Date.parse(updated) : Number.NaN;
}

/** @param {Record<string, unknown>} status @param {number} now */
function freshReservation(status, now) {
  return isReservation(status) && now - statusUpdatedAt(status) <= RESERVATION_FRESHNESS_MS;
}

/** @param {string} runUrl @returns {Result} */
function hostedAcquired(runUrl) {
  return {
    route: "hosted-acquired",
    message: "Waiting for the hosted macOS worker to finish.",
    runUrl,
  };
}

/** @param {Awaited<ReturnType<typeof hostedState>>} sample @param {string} runUrl */
function reserveResult(sample, runUrl) {
  return sample.acquired ? hostedAcquired(runUrl) : hostedResult(sample.state, false, runUrl);
}

/** @param {CapacityOptions & StatusContext & {hostedRunId: number}} options @returns {Promise<Result>} */
export async function reserveIsolatedMac(options) {
  const client = capacity(options);
  const worker = hostedRun(client, options.hostedRunId);
  const findStatus = statusPoll(client, options);
  while (client.now() < client.hardStop) {
    const sample = await worker.poll();
    const result = reserveResult(sample, worker.runUrl);
    if (result !== null) {
      return result;
    }
    if (sample.state === "pending" && client.now() < client.hardStop) {
      const offer = await findStatus();
      if (offer !== null && freshReservation(offer, client.now())) {
        const confirmed = await confirmAndCancelPickup(client, worker, offer);
        if (confirmed !== null) {
          return confirmed;
        }
      }
    }
    const remaining = client.hardStop - client.now();
    if (remaining > 0) {
      await client.sleep(Math.min(POLL_MS, remaining));
    }
  }
  throw new Error(
    `Hosted macOS worker did not acquire a runner within the CI time budget; leaving it queued: ${worker.runUrl}`,
  );
}

/**
 * Accept the newest matching status by creation time, ignoring unrelated or untrusted writers.
 * @param {CapacityOptions & StatusContext & {claimTimeoutMs?: number}} options
 * @returns {Promise<Result>}
 */
export async function waitForIsolatedMac(options) {
  const client = capacity(options);
  const findStatus = statusPoll(client, options);
  const initialClaimDeadline = Math.min(
    client.now() + (options.claimTimeoutMs ?? 90_000),
    client.hardStop,
  );
  let deadline = initialClaimDeadline;
  let lastHeartbeat = Number.NEGATIVE_INFINITY;
  for (;;) {
    const receipt = await findStatus();
    const now = client.now();
    if (receipt !== null) {
      const route = macStatusRoute(receipt);
      if (route === "local-passed") {
        return { route, message: "Passed on isolated macOS VM" };
      }
      if (route === "hosted-fallback") {
        return { route, message: "Hosted fallback" };
      }
      const timestamp = statusUpdatedAt(receipt);
      assert.ok(Number.isFinite(timestamp), "Missing update time for the isolated macOS lease");
      const reserved = isReservation(receipt);
      if (timestamp > lastHeartbeat && (!reserved || now - timestamp < RESERVATION_TTL_MS)) {
        lastHeartbeat = timestamp;
        const leaseDeadline = Math.min(timestamp, now) + LEASE_MS;
        deadline = reserved ? Math.max(initialClaimDeadline, leaseDeadline) : leaseDeadline;
      }
    }
    if (now >= Math.min(deadline, client.hardStop)) {
      return {
        route: "hosted-fallback",
        message: "No active isolated macOS lease within the CI time budget. Using hosted macOS.",
      };
    }
    await client.sleep(Math.min(POLL_MS, deadline - now, client.hardStop - now));
  }
}

/** @param {string | undefined} value @param {number} fallback @param {number} max */
function positiveInteger(value, fallback, max) {
  if (value === undefined) {
    return fallback;
  }
  const result = Number(value);
  assert.ok(
    Number.isSafeInteger(result) && result > 0 && result <= max,
    "Invalid macOS CI time budget",
  );
  return result;
}

/** @param {string | undefined} command @param {CapacityOptions} options @param {NodeJS.ProcessEnv} env */
function runCommand(command, options, env) {
  const context = { runId: env["GITHUB_RUN_ID"] ?? "", attempt: env["GITHUB_RUN_ATTEMPT"] ?? "" };
  if (command === "hosted") {
    return dispatchHostedWorker({
      ...options,
      workflow: env["MAC_WORKFLOW"] ?? "",
      event: env["GITHUB_EVENT_NAME"] ?? "",
      pickupTimeoutMs:
        positiveInteger(env["MAC_PICKUP_TIMEOUT_SECONDS"], 120, Number.MAX_SAFE_INTEGER) * 1000,
    });
  }
  if (command === "local") {
    return waitForIsolatedMac({
      ...options,
      ...context,
      claimTimeoutMs:
        positiveInteger(env["MAC_CLAIM_TIMEOUT_SECONDS"], 90, Number.MAX_SAFE_INTEGER) * 1000,
    });
  }
  if (command === "reserve" || command === "wait") {
    const hostedRunId = Number(
      readMatch(env["MAC_HOSTED_RUN_ID"], RUN_ID_PATTERN, "Invalid hosted worker run ID"),
    );
    return command === "reserve"
      ? reserveIsolatedMac({ ...options, ...context, hostedRunId })
      : waitForAcquiredHostedWorker({ ...options, hostedRunId });
  }
  throw new Error("Usage: node scripts/macos-capacity.mjs hosted|reserve|local|wait");
}

async function main() {
  const env = process.env;
  const started = positiveInteger(env["MAC_STARTED_AT_MS"], Date.now(), Number.MAX_SAFE_INTEGER);
  const timeout = positiveInteger(env["MAC_TIMEOUT_MINUTES"], DEFAULT_TIMEOUT_MINUTES, 120);
  const result = await runCommand(
    process.argv[2],
    {
      repo: env["GITHUB_REPOSITORY"] ?? "",
      sha: env["GITHUB_SHA"] ?? "",
      profile: env["MAC_PROFILE"] ?? "",
      suites: env["MAC_SUITE"] ?? "",
      hardStopMs: Math.max(
        0,
        started + timeout * 60_000 - Math.min(60_000, timeout * 6_000) - Date.now(),
      ),
    },
    env,
  );
  appendGitHubOutput({
    route: result.route,
    ...(result.hostedRunId === undefined ? {} : { hosted_run_id: result.hostedRunId }),
  });
  const message =
    result.runUrl === undefined ? result.message : `${result.message} ${result.runUrl}`;
  console.log(message);
  appendStepSummary(message);
}

if (import.meta.main) {
  try {
    await main();
  } catch (error) {
    const message = error instanceof Error ? error.message : "macOS capacity check failed";
    console.error(`macOS capacity: ${message}`);
    appendStepSummary(message.replace(/[&<>]/g, (char) => `&#${char.charCodeAt(0)};`));
    process.exitCode = 1;
  }
}
