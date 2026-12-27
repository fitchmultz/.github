import assert from "node:assert/strict";
import timers from "node:timers/promises";

const TRANSIENT_STATUSES = new Set([502, 503, 504]);
const RETRY_DELAYS_MS = [200, 600];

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
/** @param {number|undefined} delay @param {AbortSignal|null|undefined} signal */
async function retryAfter(delay, signal) {
  if (delay === undefined || signal?.aborted === true) {
    return false;
  }
  try {
    await timers.setTimeout(delay, undefined, signal ? { signal } : {});
    return true;
  } catch {
    // An abort during backoff preserves the original response or transport failure.
    return false;
  }
}

/** @param {Response} response @param {number|undefined} delay @param {AbortSignal|null|undefined} signal */
async function retryResponse(response, delay, signal) {
  // Callers use only the status on errors, including registry visibility polls.
  if (response.ok) {
    return false;
  }
  await response.body?.cancel().catch(() => {
    /* Preserve the HTTP failure even if the stream already failed. */
  });
  return TRANSIENT_STATUSES.has(response.status) && retryAfter(delay, signal);
}
/** @param {string} service @param {string | URL} input @param {NonNullable<Parameters<typeof fetch>[1]>} [options] */
export async function releaseFetch(service, input, options = {}) {
  const method = options.method ?? "GET";
  const url = requestUrl(service, input);
  const delays = ["GET", "HEAD"].includes(method.toUpperCase()) ? RETRY_DELAYS_MS : [];
  for (let attempt = 0; ; attempt++) {
    let response;
    try {
      response = await fetch(input, options);
    } catch (cause) {
      const delay = delays[attempt];
      if (await retryAfter(delay, options.signal)) {
        continue;
      }
      throw new Error(`${service} ${method} ${url.origin}${url.pathname}: transport failed`, {
        cause,
      });
    }
    if (!(await retryResponse(response, delays[attempt], options.signal))) {
      return response;
    }
  }
}
