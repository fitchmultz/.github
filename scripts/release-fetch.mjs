import assert from "node:assert/strict";
import { lookup as dnsLookup } from "node:dns/promises";
import { addAbortListener } from "node:events";
import { BlockList, isIP } from "node:net";
import timers from "node:timers/promises";

const TRANSIENT_STATUSES = new Set([408, 429, 502, 503, 504]);
const RETRY_AFTER_STATUSES = new Set([429, 503]);
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 20;
const MAX_ERROR_BODY_BYTES = 4096;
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

const nativeFetch = globalThis.fetch;
const localAddresses = new BlockList();
localAddresses.addSubnet("0.0.0.0", 8, "ipv4");
localAddresses.addSubnet("127.0.0.0", 8, "ipv4");
localAddresses.addSubnet("169.254.0.0", 16, "ipv4");
localAddresses.addAddress("::", "ipv6");
localAddresses.addAddress("::1", "ipv6");
localAddresses.addSubnet("fe80::", 10, "ipv6");

/** @typedef {NonNullable<Parameters<typeof fetch>[1]>} FetchOptions */
/** @typedef {(hostname: string) => Promise<readonly {address: string}[]>} RedirectLookup */
/** @typedef {FetchOptions & { attemptTimeoutMs?: number | undefined, preserveErrorBody?: boolean, lookup?: RedirectLookup }} ReleaseFetchOptions */
/** @typedef {{ service: string, method: string, url: URL, retryable: boolean, signal: AbortSignal|null|undefined, attemptTimeoutMs: number|undefined, remainingBudgetMs: number, fetchImpl: typeof fetch, lookup: RedirectLookup|undefined }} ReleaseRequest */

class InvalidReleaseRequest extends Error {}

/** @param {string} service @param {string|URL} input @param {URL} [base] */
function requestUrl(service, input, base) {
  // Native fetch echoes invalid or credential-bearing URLs in its errors.
  const url = URL.parse(String(input), base?.href);
  if (url === null) {
    throw new InvalidReleaseRequest(`${service} request URL is invalid`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new InvalidReleaseRequest(`${service} request URL must use HTTP or HTTPS`);
  }
  if (url.username !== "" || url.password !== "") {
    throw new InvalidReleaseRequest(`${service} request URL must not contain credentials`);
  }
  if (base?.protocol === "https:" && url.protocol === "http:") {
    throw new InvalidReleaseRequest(`${service} redirect would downgrade HTTPS to HTTP`);
  }
  return url;
}

/** @param {URL} url */
const addressHostname = (url) => url.hostname.replace(/^\[|\]$/g, "");

/** @param {string} hostname */
function isLocalAddress(hostname) {
  const family = isIP(hostname);
  if (family !== 0) {
    // BlockList also matches IPv4 rules against IPv4-mapped IPv6 addresses.
    return localAddresses.check(hostname, family === 4 ? "ipv4" : "ipv6");
  }
  const name = hostname.replace(/\.$/, "");
  return name === "localhost" || name.endsWith(".localhost");
}

/** @param {string} hostname */
const lookupRedirectHost = (hostname) => dnsLookup(hostname, { all: true });

/** @param {RedirectLookup} lookup @param {string} hostname @param {AbortSignal|null|undefined} signal */
async function resolveRedirectHost(lookup, hostname, signal) {
  if (!signal) {
    return await lookup(hostname);
  }
  signal.throwIfAborted();
  /** @type {PromiseWithResolvers<undefined>} */
  const aborted = Promise.withResolvers();
  const subscription = addAbortListener(signal, () => aborted.resolve(undefined));
  try {
    const addresses = await Promise.race([lookup(hostname), aborted.promise]);
    signal.throwIfAborted();
    return addresses ?? [];
  } finally {
    subscription[Symbol.dispose]();
  }
}

/** @param {ReleaseRequest} request @param {URL} target @param {AbortSignal|null|undefined} signal */
async function validateRedirectTarget(request, target, signal) {
  if (isLocalAddress(addressHostname(request.url))) {
    return;
  }
  const hostname = addressHostname(target);
  const message = `${request.service} redirect target is a local address`;
  if (isLocalAddress(hostname)) {
    throw new InvalidReleaseRequest(message);
  }
  if (request.lookup !== undefined && isIP(hostname) === 0) {
    const addresses = await resolveRedirectHost(request.lookup, hostname, signal);
    if (addresses.some(({ address }) => isLocalAddress(address))) {
      throw new InvalidReleaseRequest(message);
    }
    if (addresses.length === 0) {
      throw new InvalidReleaseRequest(
        `${request.service} redirect target did not resolve to an address`,
      );
    }
  }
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

/** @param {Response} response @param {string} method */
async function bufferResponse(response, method) {
  const body = await response.arrayBuffer();
  const headers = new Headers(response.headers);
  if (method.toUpperCase() !== "HEAD" && headers.has("content-encoding")) {
    headers.delete("content-encoding");
    headers.delete("content-length");
  }
  return new Response(body.byteLength === 0 ? null : body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/** @param {FetchOptions} options @param {number} status @param {boolean} crossOrigin */
function redirectOptions(options, status, crossOrigin) {
  const method = (options.method ?? "GET").toUpperCase();
  const switchToGet =
    ((status === 301 || status === 302) && method === "POST") ||
    (status === 303 && method !== "GET" && method !== "HEAD");
  if (!switchToGet && options.body instanceof ReadableStream) {
    throw new InvalidReleaseRequest("Cannot replay a streaming request body after a redirect");
  }
  if (!switchToGet && !crossOrigin) {
    return options;
  }
  const headers = new Headers(options.headers);
  if (crossOrigin) {
    for (const name of ["authorization", "cookie", "proxy-authorization", "host"]) {
      headers.delete(name);
    }
  }
  if (!switchToGet) {
    return { ...options, headers };
  }
  for (const name of [
    "content-encoding",
    "content-language",
    "content-length",
    "content-location",
    "content-type",
  ]) {
    headers.delete(name);
  }
  return { ...options, method: "GET", body: null, headers };
}

/** @param {ReleaseRequest} request @param {FetchOptions} options */
async function fetchRedirects(request, options) {
  let url = request.url;
  const { fetchImpl } = request;
  if (options.redirect !== undefined && options.redirect !== "follow") {
    return await fetchImpl(url.href, options);
  }
  let init = { ...options, redirect: /** @type {const} */ ("manual") };
  for (let hops = 0; ; hops++) {
    const response = await fetchImpl(url.href, init);
    if (!REDIRECT_STATUSES.has(response.status)) {
      return response;
    }
    const location = response.headers.get("location");
    if (location === null) {
      return response;
    }
    await discardResponse(response);
    if (hops >= MAX_REDIRECTS) {
      throw new InvalidReleaseRequest(`${request.service} exceeded the HTTP redirect limit`);
    }
    const target = requestUrl(request.service, location, url);
    await validateRedirectTarget(request, target, init.signal);
    init = {
      ...redirectOptions(init, response.status, target.origin !== url.origin),
      redirect: "manual",
    };
    url = target;
  }
}

/** @param {URL} url @param {FetchOptions} options */
function checkRequestOptions(url, options) {
  const { body, ...withoutBody } = options;
  const method = (options.method ?? "GET").toUpperCase();
  try {
    // Distinguish native construction errors from other TypeErrors thrown by a transport.
    // A transport can already have consumed a valid streaming upload.
    return new Request(
      url.href,
      body instanceof ReadableStream && method !== "GET" && method !== "HEAD"
        ? withoutBody
        : options,
    );
  } catch (cause) {
    return cause;
  }
}

/**
 * @param {ReleaseRequest} request
 * @param {FetchOptions} options
 * @param {number} attempt
 * @returns {Promise<Response|undefined>}
 */
async function fetchAttempt(request, options, attempt) {
  const signal = attemptSignal(request);
  const attemptOptions = signal === undefined ? options : { ...options, signal };
  try {
    const response = await fetchRedirects(request, attemptOptions);
    return response.ok && request.retryable && request.attemptTimeoutMs !== undefined
      ? await bufferResponse(response, request.method)
      : response;
  } catch (cause) {
    if (cause instanceof InvalidReleaseRequest) {
      throw cause;
    }
    if (
      cause instanceof TypeError &&
      cause.cause === undefined &&
      signal?.aborted !== true &&
      request.signal?.aborted !== true &&
      checkRequestOptions(request.url, attemptOptions) instanceof TypeError
    ) {
      // Native request-construction errors can include the raw header value.
      throw transportFailure(request, new TypeError("Invalid request options or headers"));
    }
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

/** @param {Response} response */
async function preserveErrorResponse(response) {
  if (response.body === null) {
    return response;
  }
  const bytes = new Uint8Array(MAX_ERROR_BODY_BYTES);
  let length = 0;
  /** @type {ReadableStreamDefaultReader<Uint8Array>} */
  const reader = response.body.getReader();
  try {
    while (length < bytes.length) {
      const chunk = await reader.read();
      if (chunk.done) {
        break;
      }
      const prefix = chunk.value.subarray(0, bytes.length - length);
      bytes.set(prefix, length);
      length += prefix.length;
    }
  } catch {
    // The status and any available prefix remain useful after a failed body read.
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const headers = new Headers(response.headers);
  headers.delete("content-encoding");
  headers.delete("content-length");
  return new Response(bytes.subarray(0, length), {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/** @param {string} service @param {string | URL} input @param {FetchOptions} fetchOptions @param {number | undefined} attemptTimeoutMs @param {RedirectLookup | undefined} lookup @returns {ReleaseRequest} */
function createRequest(service, input, fetchOptions, attemptTimeoutMs, lookup) {
  assert.ok(
    attemptTimeoutMs === undefined ||
      (Number.isSafeInteger(attemptTimeoutMs) &&
        attemptTimeoutMs > 0 &&
        attemptTimeoutMs <= 2_147_483_647),
    `${service} attemptTimeoutMs must be a positive integer no greater than 2147483647`,
  );
  const method = fetchOptions.method ?? "GET";
  const fetchImpl = globalThis.fetch;
  return {
    service,
    method,
    url: requestUrl(service, input),
    retryable: ["GET", "HEAD"].includes(method.toUpperCase()),
    signal: fetchOptions.signal,
    attemptTimeoutMs,
    remainingBudgetMs: RETRY_BUDGET_MS,
    fetchImpl,
    // Fetch stubs can opt into DNS validation with a deterministic resolver.
    lookup: lookup ?? (fetchImpl === nativeFetch ? lookupRedirectHost : undefined),
  };
}

/** @param {string} service @param {string | URL} input @param {ReleaseFetchOptions} [options] */
export async function releaseFetch(service, input, options = {}) {
  const { attemptTimeoutMs, lookup, preserveErrorBody = false, ...fetchOptions } = options;
  const request = createRequest(service, input, fetchOptions, attemptTimeoutMs, lookup);
  for (let attempt = 0; ; attempt++) {
    const response = await fetchAttempt(request, fetchOptions, attempt);
    if (response === undefined) {
      continue;
    }
    if (response.ok) {
      return response;
    }
    const delay = responseDelay(request, response, attempt);
    if (delay === undefined && preserveErrorBody) {
      const preserved = await preserveErrorResponse(response);
      if (request.signal?.aborted === true) {
        throw transportFailure(request, request.signal.reason);
      }
      return preserved;
    }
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
