import assert from "node:assert/strict";
import { parseJsonResponse } from "./github-actions.mjs";
import { newer, publishedIntegrity, registry, registryData } from "./npm-release-core.mjs";
import { releaseFetch } from "./release-fetch.mjs";
import { readRecord } from "./validation.mjs";

/** @typedef {(manifest: unknown) => { name: string, version: string }} IdentityValidator */
/** @typedef {{ name: string, version: string, integrity: string }} PublishedCandidate */
/** @typedef {ReturnType<typeof registryData>} RegistryData */

export const VISIBILITY_BUDGET_MS = 900_000;
export const MIN_VISIBILITY_ATTEMPT_MS = 5_000;

/** @param {number} deadline @returns {number} */
export function visibilityRemaining(deadline) {
  const remaining = deadline - Date.now();
  assert.ok(
    remaining > 0,
    "Published npm registry visibility timed out; retain the candidate and retry, never unpublish",
  );
  return remaining;
}

/** @param {URL} url @param {number|undefined} deadline @returns {Promise<Response>} */
export async function visibilityFetch(url, deadline) {
  try {
    if (deadline === undefined) {
      return await releaseFetch("npm", url, { attemptTimeoutMs: 30_000 });
    }
    const timeoutMs = Math.min(
      30_000,
      Math.max(MIN_VISIBILITY_ATTEMPT_MS, visibilityRemaining(deadline)),
    );
    return await releaseFetch("npm", url, { signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    if (!(error instanceof Error && error.cause instanceof Error)) {
      throw error;
    }
    if (error.cause.name === "TimeoutError") {
      if (deadline !== undefined) {
        visibilityRemaining(deadline);
      }
      throw error.cause;
    }
    throw new Error(`${error.message}: ${error.cause.message}`, { cause: error });
  }
}

/** @param {IdentityValidator} identity @param {string} name @param {number} [deadline] @returns {Promise<RegistryData | null>} */
export async function metadata(identity, name, deadline) {
  const url = new URL(encodeURIComponent(name), registry);
  const response = await visibilityFetch(url, deadline);
  if (response.status === 404 && deadline !== undefined) {
    return null;
  }
  assert.ok(response.ok, `Owned npm package metadata: HTTP ${response.status}`);
  const data = registryData(
    parseJsonResponse("npm", "GET", url, response.status, await response.text()),
    name,
  );
  const latest = data.latest === undefined ? undefined : data.versions[data.latest];
  if (deadline === undefined) {
    assert.ok(latest !== undefined, "npm latest metadata is missing");
  }
  if (latest !== undefined) {
    identity(latest);
  }
  return data;
}

/** @param {IdentityValidator} identity @param {PublishedCandidate} candidate @param {unknown} published @param {string} [integrityMessage] @returns {void} */
export function verifyPublishedBytes(
  identity,
  candidate,
  published,
  integrityMessage = "Published bytes differ from the verified tarball",
) {
  identity(published);
  assert.equal(readRecord(published)["version"], candidate.version);
  assert.equal(publishedIntegrity(published), candidate.integrity, integrityMessage);
}

/** @param {IdentityValidator} identity @param {PublishedCandidate} candidate @param {number} deadline @returns {Promise<boolean>} */
export async function verifyExact(identity, candidate, deadline) {
  const url = new URL(`${encodeURIComponent(candidate.name)}/${candidate.version}`, registry);
  const response = await visibilityFetch(url, deadline);
  if (response.status === 404) {
    return false;
  }
  assert.ok(
    response.ok,
    `Published exact-version verification: HTTP ${response.status}; retain the candidate and retry, never unpublish`,
  );
  verifyPublishedBytes(
    identity,
    candidate,
    parseJsonResponse("npm", "GET", url, response.status, await response.text()),
  );
  return true;
}

/** @param {IdentityValidator} identity @param {PublishedCandidate} candidate @param {number} deadline @returns {Promise<string | null>} */
export async function pendingVisibility(identity, candidate, deadline) {
  const data = await metadata(identity, candidate.name, deadline);
  if (!data) {
    return "package metadata HTTP 404";
  }
  const published = data.versions[candidate.version];
  if (published === undefined) {
    return "package version entry missing";
  }
  verifyPublishedBytes(identity, candidate, published);
  const { latest } = data;
  if (
    latest !== undefined &&
    data.versions[latest] !== undefined &&
    (latest === candidate.version || newer(latest, candidate.version))
  ) {
    return null;
  }
  return `latest=${latest ?? "missing"}`;
}

/** @param {IdentityValidator} identity @param {PublishedCandidate} candidate @returns {Promise<void>} */
export async function verifyPublication(identity, candidate) {
  // npm processing has taken over seven minutes in production; allow fifteen minutes inside the twenty-five-minute job.
  const deadline = Date.now() + VISIBILITY_BUDGET_MS;
  let exactVerified = false;
  while (true) {
    /** @type {string | null} */
    let pending;
    try {
      if (!exactVerified) {
        exactVerified = await verifyExact(identity, candidate, deadline);
      }
      pending = exactVerified
        ? await pendingVisibility(identity, candidate, deadline)
        : "exact version HTTP 404";
    } catch (error) {
      if (error instanceof Error && error.name === "TimeoutError") {
        visibilityRemaining(deadline);
        pending = "registry request timed out";
      } else {
        throw error;
      }
    }
    if (pending === null) {
      visibilityRemaining(deadline);
      return;
    }
    console.log(
      `Waiting for npm registry visibility: ${candidate.name}@${candidate.version} (${pending})`,
    );
    // Keep globalThis.setTimeout so test/npm-release-publish.test.mjs can advance virtual elapsed time synchronously.
    await new Promise((done) => {
      setTimeout(done, Math.min(10_000, visibilityRemaining(deadline)));
    });
  }
}
