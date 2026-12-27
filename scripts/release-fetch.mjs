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
 * @param {number} year
 * @param {number} month
 * @param {number} day
 * @param {number} hour
 * @param {number} minute
 * @param {number} second
 * @returns {number|undefined}
 */
function utcDateTimestamp(year, month, day, hour, minute, second) {
  if (
    month < 0 ||
    day < 1 ||
    day > 31 ||
    hour < 0 ||
    hour > 23 ||
    minute < 0 ||
    minute > 59 ||
    second < 0 ||
    second > 59
  ) {
    return undefined;
  }
  const timestamp = Date.UTC(year, month, day, hour, minute, second);
  if (Number.isNaN(timestamp)) {
    return undefined;
  }
  const date = new Date(timestamp);
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month ||
    date.getUTCDate() !== day ||
    date.getUTCHours() !== hour ||
    date.getUTCMinutes() !== minute ||
    date.getUTCSeconds() !== second
  ) {
    return undefined;
  }
  return timestamp;
}

/** @param {string} value @returns {number|undefined} */
function parseHttpDate(value) {
  const imf = IMF_FIXDATE.exec(value);
  if (imf !== null) {
    return utcDateTimestamp(
      Number(imf[3]),
      MONTH_NAMES.indexOf(String(imf[2])),
      Number(String(imf[1]).trim()),
      Number(imf[4]),
      Number(imf[5]),
      Number(imf[6]),
    );
  }
  const rfc850 = RFC850_DATE.exec(value);
  if (rfc850 !== null) {
    const shortYear = Number(rfc850[3]);
    const year = (shortYear < 50 ? 2000 : 1900) + shortYear;
    return utcDateTimestamp(
      year,
      MONTH_NAMES.indexOf(String(rfc850[2])),
      Number(String(rfc850[1]).trim()),
      Number(rfc850[4]),
      Number(rfc850[5]),
      Number(rfc850[6]),
    );
  }
  const asctime = ASCTIME_DATE.exec(value);
  if (asctime !== null) {
    return utcDateTimestamp(
      Number(asctime[6]),
      MONTH_NAMES.indexOf(String(asctime[1])),
      Number(String(asctime[2]).trim()),
      Number(asctime[3]),
      Number(asctime[4]),
      Number(asctime[5]),
    );
  }
  return undefined;
}

/**
 * Parses an HTTP Retry-After seconds value or HTTP-date into a bounded millisecond delay.
 * @param {string|null} header
 * @returns {number|undefined}
 */
function retryAfterDelay(header) {
  if (header === null) {
    return undefined;
  }
  const value = header.trim();
  if (/^\d+(?:\.\d+)?$/.test(value)) {
    return Math.min(Number(value) * 1000, RETRY_MAX_DELAY_MS);
  }
  const timestamp = parseHttpDate(value);
  if (timestamp === undefined) {
    return undefined;
  }
  return Math.min(Math.max(timestamp - Date.now(), 0), RETRY_MAX_DELAY_MS);
}

/** @param {number} attempt */
const exponentialDelay = (attempt) =>
  Math.min(RETRY_BASE_DELAY_MS * 2 ** attempt, RETRY_MAX_DELAY_MS);

/** @param {Response} response @param {number} attempt */
function responseDelay(response, attempt) {
  if (!TRANSIENT_STATUSES.has(response.status)) {
    return undefined;
  }
  if (RETRY_AFTER_STATUSES.has(response.status)) {
    const delay = retryAfterDelay(response.headers.get("retry-after"));
    if (delay !== undefined) {
      return delay;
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

/** @param {string} service @param {string | URL} input @param {NonNullable<Parameters<typeof fetch>[1]>} [options] */
export async function releaseFetch(service, input, options = {}) {
  const method = options.method ?? "GET";
  const url = requestUrl(service, input);
  const retryable = ["GET", "HEAD"].includes(method.toUpperCase());
  const signal = options.signal;
  for (let attempt = 0; ; attempt++) {
    let response;
    try {
      response = await fetch(input, options);
    } catch (cause) {
      if (retryable && attempt < MAX_RETRIES && (await wait(exponentialDelay(attempt), signal))) {
        continue;
      }
      throw transportError(service, method, url, signal?.aborted === true ? signal.reason : cause);
    }
    if (response.ok) {
      return response;
    }
    const delay = retryable && attempt < MAX_RETRIES ? responseDelay(response, attempt) : undefined;
    // Callers use only the status on errors, including registry visibility polls.
    await response.body?.cancel().catch(() => {
      /* Preserve the HTTP failure even if the stream already failed. */
    });
    if (delay === undefined) {
      return response;
    }
    if (!(await wait(delay, signal))) {
      if (signal?.aborted === true) {
        throw transportError(service, method, url, signal.reason);
      }
      return response;
    }
  }
}
