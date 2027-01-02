import assert from "node:assert/strict";
import { lookup as dnsLookup } from "node:dns/promises";
import { addAbortListener } from "node:events";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP } from "node:net";
import { addAbortSignal, PassThrough, pipeline, Readable } from "node:stream";
import timers from "node:timers/promises";
import { callbackify } from "node:util";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";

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
// Node configures fetch's proxy dispatcher at startup. CLI options override NODE_OPTIONS and
// NODE_USE_ENV_PROXY. Unlike the proxy URLs, NO_PROXY is reread by the dispatcher on each hop.
const envOptions = process.env["NODE_OPTIONS"]?.match(/(?:[^ "]+|"(?:[^"\\]|\\.)*")+/g) ?? [];
const proxyFlag = [
  ...envOptions.map((option) => option.replace(/^"(.*)"$/, "$1")),
  ...process.execArgv,
].findLast((option) => /^--(?:no[-_])?use[-_]env[-_]proxy(?:=.*)?$/.test(option));
const useEnvProxy =
  proxyFlag === undefined
    ? process.env["NODE_USE_ENV_PROXY"] === "1"
    : !/^--no[-_]/.test(proxyFlag);
const httpProxy = Boolean(process.env["http_proxy"] ?? process.env["HTTP_PROXY"]);
const httpsProxy = Boolean(process.env["https_proxy"] ?? process.env["HTTPS_PROXY"]) || httpProxy;
const localAddresses = new BlockList();
localAddresses.addSubnet("0.0.0.0", 8, "ipv4");
localAddresses.addSubnet("127.0.0.0", 8, "ipv4");
localAddresses.addSubnet("169.254.0.0", 16, "ipv4");
localAddresses.addAddress("::", "ipv6");
localAddresses.addAddress("::1", "ipv6");
localAddresses.addSubnet("fe80::", 10, "ipv6");

/** @typedef {NonNullable<Parameters<typeof fetch>[1]>} FetchOptions */
/** @typedef {import("node:dns").LookupAllOptions} LookupAllOptions */
/** @typedef {(hostname: string, options: LookupAllOptions) => Promise<readonly {address: string}[]>} RedirectLookup */
/** @typedef {FetchOptions & { attemptTimeoutMs?: number | undefined, preserveErrorBody?: boolean, fetch?: typeof fetch, lookup?: RedirectLookup }} ReleaseFetchOptions */
/** @typedef {{ service: string, method: string, url: URL, retryable: boolean, signal: AbortSignal|null|undefined, attemptTimeoutMs: number|undefined, retryBudget: ReturnType<typeof createReleaseRetryBudget>, fetchImpl: typeof fetch, lookup: RedirectLookup|undefined }} ReleaseRequest */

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

/** @param {URL} url */
function usesEnvProxy(url) {
  const secure = url.protocol === "https:";
  if (!useEnvProxy || !(secure ? httpsProxy : httpProxy)) {
    return false;
  }
  // Match the EnvHttpProxyAgent bundled with Node fetch (not node:http's NO_PROXY rules).
  const hostname = addressHostname(url).replace(/^(.+)\.$/, "$1");
  const defaultPort = secure ? 443 : 80;
  const urlPort = Number(url.port);
  const port = urlPort === 0 ? defaultPort : urlPort;
  const noProxy = process.env["no_proxy"] ?? process.env["NO_PROXY"] ?? "";
  return !noProxy.split(/[,\s]+/).some((entry) => {
    if (entry === "") {
      return false;
    }
    const hostAndPort = /^\[(.+)\](?::(\d+))?$/.exec(entry) ?? /^([^:]+):(\d+)$/.exec(entry);
    const excludedPort = Number(hostAndPort?.[2] ?? 0);
    if (excludedPort !== 0 && excludedPort !== port) {
      return false;
    }
    const excludedHost = (hostAndPort?.[1] ?? entry)
      .replace(/^\*?\./, "")
      .replace(/^(.+)\.$/, "$1")
      .toLowerCase();
    return (
      excludedHost === "*" ||
      (!entry.startsWith("*") && hostname === excludedHost) ||
      hostname.endsWith(`.${excludedHost}`)
    );
  });
}

/** @param {string} hostname */
const stripTrailingDot = (hostname) => hostname.replace(/\.$/, "");

/** @param {string} hostname */
function isLocalAddress(hostname) {
  const family = isIP(hostname);
  if (family !== 0) {
    // BlockList also matches IPv4 rules against IPv4-mapped IPv6 addresses.
    return localAddresses.check(hostname, family === 4 ? "ipv4" : "ipv6");
  }
  const name = stripTrailingDot(hostname);
  return name === "localhost" || name.endsWith(".localhost");
}

/** @param {RedirectLookup} lookup @param {string} hostname @param {LookupAllOptions} options @param {AbortSignal|null|undefined} signal */
async function resolveRedirectHost(lookup, hostname, options, signal) {
  if (!signal) {
    return await lookup(hostname, options);
  }
  signal.throwIfAborted();
  /** @type {PromiseWithResolvers<undefined>} */
  const aborted = Promise.withResolvers();
  const subscription = addAbortListener(signal, () => aborted.resolve(undefined));
  try {
    const addresses = await Promise.race([lookup(hostname, options), aborted.promise]);
    signal.throwIfAborted();
    return addresses ?? [];
  } finally {
    subscription[Symbol.dispose]();
  }
}

/** @param {string} service @param {string} hostname */
function rejectLocalRedirect(service, hostname) {
  if (isLocalAddress(hostname)) {
    throw new InvalidReleaseRequest(`${service} redirect target is a local address`);
  }
}

/** @param {string} service @param {readonly {address: string}[]} records */
function validateRedirectAddresses(service, records) {
  const [first, ...others] = records.map(({ address }) => {
    rejectLocalRedirect(service, address);
    const family = isIP(address);
    if (family === 0) {
      throw new InvalidReleaseRequest(`${service} redirect target did not resolve to an address`);
    }
    return { address, family };
  });
  if (first === undefined) {
    throw new InvalidReleaseRequest(`${service} redirect target did not resolve to an address`);
  }
  return { first, addresses: [first, ...others] };
}

/** @param {ReleaseRequest} request @param {AbortSignal} signal @returns {import("node:net").LookupFunction} */
function connectionLookup(request, signal) {
  const lookup = request.lookup ?? dnsLookup;
  const checkedLookup = callbackify(
    async (/** @type {string} */ hostname, /** @type {LookupAllOptions} */ options) => {
      const records = await resolveRedirectHost(lookup, hostname, options, signal);
      return validateRedirectAddresses(request.service, records);
    },
  );
  return (hostname, options, callback) => {
    checkedLookup(hostname, { ...options, all: true }, (error, result) => {
      if (error !== null) {
        callback(error instanceof Error ? error : new Error(String(error)), "");
      } else if (options.all === true) {
        callback(null, result.addresses);
      } else {
        callback(null, result.first.address, result.first.family);
      }
    });
  };
}

const redirectDecoders = new Map([
  ["br", createBrotliDecompress],
  ["deflate", createInflate],
  ["gzip", createGunzip],
  ["x-gzip", createGunzip],
]);

/** @param {Headers} headers */
function deleteEncodingHeaders(headers) {
  headers.delete("content-encoding");
  headers.delete("content-length");
}

/** @param {AsyncIterable<Buffer>} source @param {readonly string[]} codings @param {AbortSignal} signal */
async function* decodeRedirect(source, codings, signal) {
  const iterator = source[Symbol.asyncIterator]();
  const chunks = { [Symbol.asyncIterator]: () => iterator };
  for await (const first of chunks) {
    if (first.length === 0) {
      continue;
    }
    // Empty HTTP bodies never reach a decoder, regardless of response framing.
    const decoders = codings.toReversed().map((coding) => {
      const decode = redirectDecoders.get(coding);
      assert.ok(decode);
      return decode();
    });
    const decoded = decoders.at(-1);
    assert.ok(decoded);
    const input = Readable.from(
      (async function* () {
        yield first;
        yield* chunks;
      })(),
      { objectMode: false },
    );
    pipeline([input, ...decoders], () => undefined);
    yield* addAbortSignal(signal, decoded);
    return;
  }
}

/** @param {import("node:http").IncomingMessage} incoming @param {Headers} headers */
function redirectBody(incoming, headers) {
  const codings = headers
    .get("content-encoding")
    ?.toLowerCase()
    .split(",")
    .map((x) => x.trim());
  if (!codings || !codings.every((coding) => redirectDecoders.has(coding))) {
    return Readable.toWeb(incoming, { type: "bytes" });
  }
  deleteEncodingHeaders(headers);
  const body = new PassThrough();
  const canceled = new AbortController();
  // Cancel the socket even when the decoder is still waiting for its first chunk.
  body.once("close", () => {
    canceled.abort();
    incoming.destroy();
  });
  pipeline(
    incoming,
    (source) => decodeRedirect(source, codings, canceled.signal),
    body,
    () => undefined, // The body stream carries decompression and transport errors.
  );
  return Readable.toWeb(body, { type: "bytes" });
}

/** @param {import("node:http").IncomingMessage} incoming @param {string} method */
function redirectResponse(incoming, method) {
  const { statusCode, statusMessage } = incoming;
  assert.ok(statusCode !== undefined);
  const headers = new Headers();
  for (const [name, values] of Object.entries(incoming.headers)) {
    for (const value of Array.isArray(values) ? values : [values]) {
      if (value !== undefined) {
        headers.append(name, value);
      }
    }
  }
  const noBody = method === "HEAD" || [204, 205, 304].includes(statusCode);
  if (noBody) {
    incoming.resume();
  }
  return new Response(noBody ? null : redirectBody(incoming, headers), {
    status: statusCode,
    statusText: statusMessage ?? "",
    headers,
  });
}

/** @param {ReleaseRequest} request @param {URL} url @param {FetchOptions} options @returns {Promise<Response>} */
function fetchPinnedRedirect(request, url, options) {
  const { method, headers, signal, body } = new Request(url, options);
  if (!headers.has("accept-encoding")) {
    headers.set("accept-encoding", "identity");
  }
  if (!headers.has("user-agent")) {
    headers.set("user-agent", "node");
  }
  const send = url.protocol === "https:" ? httpsRequest : httpRequest;
  const hostname = addressHostname(url);
  /** @type {import("node:https").RequestOptions} */
  const requestOptions = {
    method,
    headers: Object.fromEntries(headers),
    signal,
    // Each redirect must connect using its own checked DNS answers, even on the same origin.
    agent: false,
    lookup: connectionLookup(request, signal),
    // A request header must not override the URL's TLS identity.
    servername: isIP(hostname) === 0 ? stripTrailingDot(hostname) : "",
  };
  return new Promise((resolve, reject) => {
    const outgoing = send(url, requestOptions, (incoming) => {
      try {
        resolve(redirectResponse(incoming, method));
      } catch (error) {
        incoming.destroy();
        reject(error);
      }
    });
    outgoing.on("error", reject);
    if (body === null) {
      outgoing.end();
    } else {
      pipeline(Readable.fromWeb(body), outgoing, (error) => {
        if (error) {
          reject(error);
        }
      });
    }
  });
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

/** @param {number} status */
export const isTransientReleaseStatus = (status) => TRANSIENT_STATUSES.has(status);

/**
 * HTTP callers budget cumulative backoff and set their own per-attempt timeouts.
 * For subprocesses, opt in to a single deadline for both attempts and backoff.
 * @param {{ includeAttemptTime?: boolean }} [options]
 */
export function createReleaseRetryBudget({ includeAttemptTime = false } = {}) {
  const deadline = includeAttemptTime ? performance.now() + RETRY_BUDGET_MS : undefined;
  let remaining = RETRY_BUDGET_MS;
  const remainingMs = () =>
    deadline === undefined
      ? remaining
      : Math.max(0, Math.min(remaining, Math.floor(deadline - performance.now())));
  /** @param {number} attempt */
  const canRetry = (attempt) => attempt < MAX_RETRIES;
  return {
    remainingMs,
    canRetry,
    /** @param {number} attempt @param {number} [delay] */
    claimDelay(attempt, delay = Math.min(RETRY_BASE_DELAY_MS * 2 ** attempt, RETRY_MAX_DELAY_MS)) {
      if (!canRetry(attempt) || delay > remainingMs()) {
        return;
      }
      remaining -= delay;
      return delay;
    },
  };
}

/** @param {ReleaseRequest} request @returns {AbortSignal | undefined} */
function attemptSignal(request) {
  if (request.signal?.aborted === true) {
    return request.signal;
  }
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
  if (!hasRetry(request, attempt) || !isTransientReleaseStatus(response.status)) {
    return;
  }
  // Honor Retry-After within the cumulative wait budget instead of firing into an active limit.
  const delay = RETRY_AFTER_STATUSES.has(response.status)
    ? retryAfterDelay(response.headers.get("retry-after"))
    : undefined;
  return request.retryBudget.claimDelay(attempt, delay);
}

/** @param {number|undefined} delay @param {AbortSignal|null|undefined} signal */
export async function waitForReleaseBackoff(delay, signal) {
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
 * @param {AbortSignal|null} [signal]
 */
function transportFailure(request, cause, signal = request.signal) {
  /** @type {unknown} */
  const reason = signal?.aborted === true ? signal.reason : cause;
  return transportError(request.service, request.method, request.url, reason);
}

/** @param {ReleaseRequest} request @param {number} attempt */
const hasRetry = (request, attempt) => request.retryable && request.retryBudget.canRetry(attempt);

/**
 * @param {ReleaseRequest} request
 * @param {number} attempt
 * @returns {Promise<boolean>}
 */
async function retryTransportFailure(request, attempt) {
  if (!hasRetry(request, attempt) || request.signal?.aborted === true) {
    return false;
  }
  return await waitForReleaseBackoff(request.retryBudget.claimDelay(attempt), request.signal);
}

/** @param {Response} response @param {string} method */
async function bufferResponse(response, method) {
  const body = await response.arrayBuffer();
  const headers = new Headers(response.headers);
  if (method.toUpperCase() !== "HEAD" && headers.has("content-encoding")) {
    deleteEncodingHeaders(headers);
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
  const publicOrigin = !isLocalAddress(addressHostname(url));
  const pinRedirects = publicOrigin && fetchImpl === nativeFetch && fetchImpl === globalThis.fetch;
  let init = { ...options, redirect: /** @type {const} */ ("manual") };
  for (let hops = 0; ; hops++) {
    const response = await fetchRedirectHop(request, url, init, pinRedirects && hops > 0);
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
    if (publicOrigin) {
      const hostname = addressHostname(target);
      rejectLocalRedirect(request.service, hostname);
      if (!pinRedirects && request.lookup !== undefined && isIP(hostname) === 0) {
        const records = await resolveRedirectHost(
          request.lookup,
          hostname,
          { all: true },
          init.signal,
        );
        validateRedirectAddresses(request.service, records);
      }
    }
    init = {
      ...redirectOptions(init, response.status, target.origin !== url.origin),
      redirect: "manual",
    };
    url = target;
  }
}

/** @param {ReleaseRequest} request @param {URL} url @param {FetchOptions} options @param {boolean} pinDirect */
function fetchRedirectHop(request, url, options, pinDirect) {
  if (
    pinDirect &&
    (request.lookup !== undefined || "dispatcher" in options || !usesEnvProxy(url))
  ) {
    return fetchPinnedRedirect(request, url, options);
  }
  return request.fetchImpl(url.href, options);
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
    throw transportFailure(request, cause, signal);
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
  deleteEncodingHeaders(headers);
  return new Response(bytes.subarray(0, length), {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/** @param {string} service @param {string | URL} input @param {FetchOptions} fetchOptions @param {number | undefined} attemptTimeoutMs @param {typeof fetch} fetchImpl @param {RedirectLookup | undefined} lookup @returns {ReleaseRequest} */
function createRequest(service, input, fetchOptions, attemptTimeoutMs, fetchImpl, lookup) {
  assert.ok(
    attemptTimeoutMs === undefined ||
      (Number.isSafeInteger(attemptTimeoutMs) &&
        attemptTimeoutMs > 0 &&
        attemptTimeoutMs <= 2_147_483_647),
    `${service} attemptTimeoutMs must be a positive integer no greater than 2147483647`,
  );
  const method = fetchOptions.method ?? "GET";
  return {
    service,
    method,
    url: requestUrl(service, input),
    retryable: ["GET", "HEAD"].includes(method.toUpperCase()),
    signal: fetchOptions.signal,
    attemptTimeoutMs,
    retryBudget: createReleaseRetryBudget(),
    fetchImpl,
    lookup,
  };
}

/** @param {string} service @param {string | URL} input @param {ReleaseFetchOptions} [options] */
export async function releaseFetch(service, input, options = {}) {
  const {
    attemptTimeoutMs,
    fetch: fetchImpl = globalThis.fetch,
    lookup,
    preserveErrorBody = false,
    ...fetchOptions
  } = options;
  const request = createRequest(service, input, fetchOptions, attemptTimeoutMs, fetchImpl, lookup);
  for (let attempt = 0; ; attempt++) {
    let response = await fetchAttempt(request, fetchOptions, attempt);
    if (response === undefined) {
      continue;
    }
    if (response.ok) {
      return response;
    }
    const delay = responseDelay(request, response, attempt);
    if (delay === undefined && preserveErrorBody) {
      response = await preserveErrorResponse(response);
    } else {
      await discardResponse(response);
    }
    if (delay !== undefined && (await waitForReleaseBackoff(delay, request.signal))) {
      continue;
    }
    if (request.signal?.aborted === true) {
      throw transportFailure(request, request.signal.reason);
    }
    return response;
  }
}
