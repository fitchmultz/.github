import assert from "node:assert/strict";
import timers from "node:timers/promises";

const TRANSIENT_STATUSES = new Set([429, 502, 503, 504]);
const RETRY_AFTER_STATUSES = new Set([429, 503]);
const RETRY_BASE_DELAY_MS = 500;
const RETRY_MAX_DELAY_MS = 8_000;
const MAX_RETRIES = 4;
const WEEKDAY = "(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)";
const LONG_WEEKDAY = "(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)";
const MONTH_NAMES = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];
const MONTH = `(${MONTH_NAMES.join("|")})`;
const DAY = "(0[1-9]|[12]\\d|3[01])";
const TIME = "([01]\\d|2[0-3]):([0-5]\\d):([0-5]\\d)";
const IMF_FIXDATE = new RegExp(`^${WEEKDAY}, ${DAY} ${MONTH} (\\d{4}) ${TIME} GMT$`);
const RFC850_DATE = new RegExp(`^${LONG_WEEKDAY}, ${DAY}-${MONTH}-(\\d{2}) ${TIME} GMT$`);
const ASCTIME_DATE = new RegExp(
  `^${WEEKDAY} ${MONTH} (0[1-9]|[12]\\d|3[01]| \\d) ${TIME} (\\d{4})$`,
);

/** @typedef {{ year: number, month: number, day: number, hour: number, minute: number, second: number }} DateParts */
/** @typedef {{ service: string, method: string, url: URL, retryable: boolean, signal: AbortSignal|null|undefined }} ReleaseRequest */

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

/**
 * @param {DateParts} parts
 * @returns {number|undefined}
 */
function utcDateTimestamp({ year, month, day, hour, minute, second }) {
  const timestamp = Date.UTC(year, month, day, hour, minute, second);
  const date = new Date(timestamp);
  const matches =
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month &&
    date.getUTCDate() === day &&
    date.getUTCHours() === hour &&
    date.getUTCMinutes() === minute &&
    date.getUTCSeconds() === second;
  return matches ? timestamp : undefined;
}

/** @param {string} value @returns {number|undefined} */
function parseHttpDate(value) {
  const imf = IMF_FIXDATE.exec(value);
  if (imf !== null) {
    return utcDateTimestamp({
      year: Number(imf[3]),
      month: MONTH_NAMES.indexOf(String(imf[2])),
      day: Number(String(imf[1]).trim()),
      hour: Number(imf[4]),
      minute: Number(imf[5]),
      second: Number(imf[6]),
    });
  }
  const rfc850 = RFC850_DATE.exec(value);
  if (rfc850 !== null) {
    const shortYear = Number(rfc850[3]);
    const year = (shortYear < 50 ? 2000 : 1900) + shortYear;
    return utcDateTimestamp({
      year,
      month: MONTH_NAMES.indexOf(String(rfc850[2])),
      day: Number(String(rfc850[1]).trim()),
      hour: Number(rfc850[4]),
      minute: Number(rfc850[5]),
      second: Number(rfc850[6]),
    });
  }
  const asctime = ASCTIME_DATE.exec(value);
  if (asctime !== null) {
    return utcDateTimestamp({
      year: Number(asctime[6]),
      month: MONTH_NAMES.indexOf(String(asctime[1])),
      day: Number(String(asctime[2]).trim()),
      hour: Number(asctime[3]),
      minute: Number(asctime[4]),
      second: Number(asctime[5]),
    });
  }
  return;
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

/** @param {Response} response @param {number} attempt */
function responseDelay(response, attempt) {
  if (!TRANSIENT_STATUSES.has(response.status)) {
    return;
  }
  if (RETRY_AFTER_STATUSES.has(response.status)) {
    const delay = retryAfterDelay(response.headers.get("retry-after"));
    if (delay !== undefined) {
      // Waiting longer than the retry budget would fire requests into an active limit.
      return delay <= RETRY_MAX_DELAY_MS ? delay : undefined;
    }
  }
  return exponentialDelay(attempt);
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
  return hasRetry(request, attempt) && (await wait(exponentialDelay(attempt), request.signal));
}

/**
 * @param {ReleaseRequest} request
 * @param {string | URL} input
 * @param {NonNullable<Parameters<typeof fetch>[1]>} options
 * @param {number} attempt
 * @returns {Promise<Response|undefined>}
 */
async function fetchAttempt(request, input, options, attempt) {
  try {
    return await fetch(input, options);
  } catch (cause) {
    if (await retryTransportFailure(request, attempt)) {
      return;
    }
    throw transportFailure(request, cause);
  }
}

/**
 * @param {ReleaseRequest} request
 * @param {Response} response
 * @param {number} attempt
 * @returns {number|undefined}
 */
function responseRetryDelay(request, response, attempt) {
  if (!hasRetry(request, attempt)) {
    return;
  }
  return responseDelay(response, attempt);
}

/** @param {Response} response */
async function discardResponse(response) {
  // Callers use only the status on errors, including registry visibility polls.
  await response.body?.cancel().catch(() => {
    /* Preserve the HTTP failure even if the stream already failed. */
  });
}

/** @param {string} service @param {string | URL} input @param {NonNullable<Parameters<typeof fetch>[1]>} [options] */
export async function releaseFetch(service, input, options = {}) {
  const method = options.method ?? "GET";
  const request = {
    service,
    method,
    url: requestUrl(service, input),
    retryable: ["GET", "HEAD"].includes(method.toUpperCase()),
    signal: options.signal,
  };
  for (let attempt = 0; ; attempt++) {
    const response = await fetchAttempt(request, input, options, attempt);
    if (response === undefined) {
      continue;
    }
    if (response.ok) {
      return response;
    }
    const delay = responseRetryDelay(request, response, attempt);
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
