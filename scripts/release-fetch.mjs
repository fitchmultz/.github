import assert from "node:assert/strict";
import timers from "node:timers/promises";

const TRANSIENT_STATUSES = new Set([429, 502, 503, 504]);
const RETRY_AFTER_STATUSES = new Set([429, 503]);
const RETRY_BASE_DELAY_MS = 500;
const RETRY_MAX_DELAY_MS = 8_000;
const RETRY_BUDGET_MS = 30_000;
const MAX_RETRIES = 4;
const LONG_WEEKDAYS = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
];

/** @typedef {NonNullable<Parameters<typeof fetch>[1]> & { attemptTimeoutMs?: number | undefined }} ReleaseFetchOptions */
/** @typedef {{ service: string, method: string, url: URL, retryable: boolean, signal: AbortSignal|null|undefined, attemptTimeoutMs: number|undefined, remainingBudgetMs: number }} ReleaseRequest */

/** @param {string} service @param {string|URL} input */
function requestUrl(service, input) {
  // Native fetch echoes invalid or credential-bearing URLs in its errors.
  assert.ok(URL.canParse(String(input)), `${service} request URL is invalid`);
  const url = new URL(input);
  assert.ok(
    url.username === "" && url.password === "",
    `${service} request URL must not contain credentials`,
  );
  return url;
}

/** @param {string} value @returns {number|undefined} */
function parseHttpDate(value) {
  // RFC 9110 asctime-date omits the zone and is defined in GMT.
  const candidate = value.endsWith("GMT") ? value : `${value} GMT`;
  const timestamp = Date.parse(candidate);
  if (Number.isNaN(timestamp)) {
    return;
  }
  const date = new Date(timestamp);
  const utcYear = date.getUTCFullYear();
  const canonical = date.toUTCString();
  if (utcYear >= 0 && utcYear <= 9999 && value === canonical) {
    return timestamp;
  }
  // Date.parse normalizes impossible dates and times instead of rejecting them;
  // accept only legacy HTTP-date renderings of the parsed UTC instant.
  const weekday = canonical.slice(0, 3);
  const day = canonical.slice(5, 7);
  const month = canonical.slice(8, 11);
  const year = canonical.slice(12, 16);
  const time = canonical.slice(17, 25);
  const longWeekday = LONG_WEEKDAYS[date.getUTCDay()] ?? "";
  const asctime = `${weekday} ${month} ${day} ${time} ${year}`;
  const spacePaddedAsctime = `${weekday} ${month} ${day.replace(/^0/, " ")} ${time} ${year}`;
  const rfc850 = `${longWeekday}, ${day}-${month}-${year.slice(2)} ${time} GMT`;
  return value === asctime || value === spacePaddedAsctime || value === rfc850
    ? timestamp
    : undefined;
}

/**
 * Parses a valid HTTP Retry-After seconds value or HTTP-date into its millisecond delay.
 * @param {string|null} header
 * @returns {number|undefined}
 */
function retryAfterDelay(header) {
  if (header === null) {
    return;
  }
  const value = header.trim();
  if (/^\d+(?:\.\d+)?$/.test(value)) {
    return Number(value) * 1000;
  }
  const timestamp = parseHttpDate(value);
  if (timestamp === undefined) {
    return;
  }
  return Math.max(timestamp - Date.now(), 0);
}

/** @param {number} attempt */
const exponentialDelay = (attempt) =>
  Math.min(RETRY_BASE_DELAY_MS * 2 ** attempt, RETRY_MAX_DELAY_MS);

/** @param {ReleaseRequest} request @param {number} delay @returns {number|undefined} */
function claimBudget(request, delay) {
  if (delay > request.remainingBudgetMs) {
    return;
  }
  request.remainingBudgetMs -= delay;
  return delay;
}

/** @param {ReleaseRequest} request @returns {AbortSignal | undefined} */
function attemptSignal(request) {
  if (request.attemptTimeoutMs === undefined) {
    return;
  }
  const timeout = AbortSignal.timeout(request.attemptTimeoutMs);
  return request.signal ? AbortSignal.any([request.signal, timeout]) : timeout;
}

/**
 * @param {ReleaseRequest} request
 * @param {Response} response
 * @param {number} attempt
 * @returns {number|undefined}
 */
function responseDelay(request, response, attempt) {
  if (!hasRetry(request, attempt) || !TRANSIENT_STATUSES.has(response.status)) {
    return;
  }
  if (RETRY_AFTER_STATUSES.has(response.status)) {
    const delay = retryAfterDelay(response.headers.get("retry-after"));
    if (delay !== undefined) {
      // Honor Retry-After within the cumulative wait budget instead of firing into an active limit.
      return claimBudget(request, delay);
    }
  }
  return claimBudget(request, exponentialDelay(attempt));
}

/** @param {number|undefined} delay @param {AbortSignal|null|undefined} signal */
async function wait(delay, signal) {
  if (delay === undefined || signal?.aborted === true) {
    return false;
  }
  try {
    await timers.setTimeout(delay, undefined, signal ? { signal } : {});
    return true;
  } catch {
    // The caller reports an aborted backoff with the signal's reason.
    return false;
  }
}

/** @param {string} service @param {string} method @param {URL} url @param {unknown} cause */
function transportError(service, method, url, cause) {
  return new Error(`${service} ${method} ${url.origin}${url.pathname}: transport failed`, {
    cause,
  });
}

/**
 * @param {ReleaseRequest} request
 * @param {unknown} cause
 */
function transportFailure(request, cause) {
  /** @type {unknown} */
  const reason = request.signal?.aborted === true ? request.signal.reason : cause;
  return transportError(request.service, request.method, request.url, reason);
}

/** @param {ReleaseRequest} request @param {number} attempt */
const hasRetry = (request, attempt) => request.retryable && attempt < MAX_RETRIES;

/**
 * @param {ReleaseRequest} request
 * @param {number} attempt
 * @returns {Promise<boolean>}
 */
async function retryTransportFailure(request, attempt) {
  if (!hasRetry(request, attempt) || request.signal?.aborted === true) {
    return false;
  }
  return await wait(claimBudget(request, exponentialDelay(attempt)), request.signal);
}

/** @param {Response} response */
async function bufferResponse(response) {
  const body = await response.arrayBuffer();
  return new Response(body.byteLength === 0 ? null : body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

/**
 * @param {ReleaseRequest} request
 * @param {string | URL} input
 * @param {NonNullable<Parameters<typeof fetch>[1]>} options
 * @param {number} attempt
 * @returns {Promise<Response|undefined>}
 */
async function fetchAttempt(request, input, options, attempt) {
  const signal = attemptSignal(request);
  const attemptOptions = signal === undefined ? options : { ...options, signal };
  try {
    const response = await fetch(input, attemptOptions);
    return response.ok && request.retryable && request.attemptTimeoutMs !== undefined
      ? await bufferResponse(response)
      : response;
  } catch (cause) {
    if (await retryTransportFailure(request, attempt)) {
      return;
    }
    throw transportFailure(request, cause);
  }
}

/** @param {Response} response */
async function discardResponse(response) {
  // Callers use only the status on errors, including registry visibility polls.
  await response.body?.cancel().catch(() => {
    /* Preserve the HTTP failure even if the stream already failed. */
  });
}

/** @param {string} service @param {string | URL} input @param {ReleaseFetchOptions} [options] */
export async function releaseFetch(service, input, options = {}) {
  const { attemptTimeoutMs, ...fetchOptions } = options;
  if (attemptTimeoutMs !== undefined) {
    assert.ok(
      Number.isFinite(attemptTimeoutMs) && attemptTimeoutMs > 0,
      `${service} attemptTimeoutMs must be a positive finite number`,
    );
  }
  const method = fetchOptions.method ?? "GET";
  const request = {
    service,
    method,
    url: requestUrl(service, input),
    retryable: ["GET", "HEAD"].includes(method.toUpperCase()),
    signal: fetchOptions.signal,
    attemptTimeoutMs,
    remainingBudgetMs: RETRY_BUDGET_MS,
  };
  for (let attempt = 0; ; attempt++) {
    const response = await fetchAttempt(request, input, fetchOptions, attempt);
    if (response === undefined) {
      continue;
    }
    if (response.ok) {
      return response;
    }
    const delay = responseDelay(request, response, attempt);
    await discardResponse(response);
    if (delay === undefined) {
      return response;
    }
    if (await wait(delay, request.signal)) {
      continue;
    }
    if (request.signal?.aborted === true) {
      throw transportFailure(request, request.signal.reason);
    }
    return response;
  }
}
