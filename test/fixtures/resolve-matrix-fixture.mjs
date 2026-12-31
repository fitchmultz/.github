import fleet from "../../fleet.json" with { type: "json" };
import assert from "node:assert/strict";
import { mkdtempDisposableSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { codingAgent } from "../../scripts/npm-registry.mjs";
import { resolveMatrix } from "../../scripts/resolve-matrix.mjs";
import { readRecord, records, string } from "../../scripts/validation.mjs";
import { scopedEnvironment } from "./environment.mjs";
import { officialHost } from "./official-host.mjs";

/** @import { TestContext } from "node:test" */
/** @import { FleetEntry } from "../../scripts/fleet.mjs" */
/**
 * @typedef {{ official?: boolean | undefined, fault?: string | undefined, main?: object | undefined, mainStatus?: number | undefined, manifests?: Record<string, object> | undefined, inventory?: readonly FleetEntry[] | undefined, sourceCommit?: object | undefined, manifestFile?: object | undefined, pullRequest?: ((url: URL) => Response) | undefined }} FixtureOptions
 * @typedef {{ error: Error | undefined, requests: string[], warnings: string[], outputs: Record<string, string>, lanes: Record<string, unknown>[], staticJobs: Record<string, unknown>[] }} ResolveResult
 */

export const sourceSha = "a".repeat(40);
export const forkSha = "b".repeat(40);
export const mainSha = "c".repeat(40);
export const treeSha = "d".repeat(40);
export const mainUrl = "https://api.github.com/repos/fitchmultz/pi/commits/main";
export const sourceCommitResponse = { sha: sourceSha, commit: { tree: { sha: treeSha } } };

const envKeys = [
  "ALLOW_UNLISTED",
  "DOCS_ONLY",
  "HOST",
  "EVENT",
  "PR_NUMBER",
  "PLATFORMS",
  "FLEET_RUN",
  "SOURCE_REF",
  "OFFICIAL_VERSION",
  "FORK_REF",
  "PI_OFFICIAL_INSTALLER_CACHE",
  "PI_OFFICIAL_INSTALLER_SHA256",
  "GH_TOKEN",
];

/** @param {string} output @returns {Record<string, string>} */
export function readOutputs(output) {
  return Object.fromEntries(
    readFileSync(output, "utf8")
      .trim()
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
  );
}

/** @param {string} rawUrl @param {FixtureOptions} options @returns {Response} */
function githubResponse(rawUrl, options) {
  const {
    main = { sha: mainSha },
    mainStatus = 200,
    manifests = {},
    inventory,
    sourceCommit = sourceCommitResponse,
    manifestFile,
    pullRequest,
  } = options;
  const parsed = new URL(rawUrl);
  assert.equal(parsed.hostname, "api.github.com");
  if (rawUrl === mainUrl) {
    return Response.json(main, { status: mainStatus });
  }
  if (parsed.pathname.includes("/pulls/")) {
    assert.ok(pullRequest !== undefined, `Unexpected pull request lookup: ${rawUrl}`);
    return pullRequest(parsed);
  }
  const match = parsed.pathname.match(
    /^\/repos\/fitchmultz\/([^/]+)\/(commits\/[^/]+|contents\/package\.json)$/,
  );
  assert.ok(
    match?.[1] !== undefined && match[2] !== undefined,
    `Unexpected GitHub request: ${rawUrl}`,
  );
  const manifest = manifests[match[1]];
  assert.ok(
    (inventory ?? fleet).some((entry) => entry.repo === match[1]) || manifest !== undefined,
    `Unexpected GitHub request: ${rawUrl}`,
  );
  if (match[2].startsWith("commits/")) {
    return Response.json(sourceCommit);
  }
  assert.equal(parsed.searchParams.get("ref"), sourceSha);
  if (manifestFile !== undefined) {
    return Response.json(manifestFile);
  }
  const content = manifest ?? { devDependencies: { [codingAgent]: "0.1.0" } };
  return Response.json({ content: Buffer.from(JSON.stringify(content)).toString("base64") });
}

/** @param {TestContext} t @param {NodeJS.ProcessEnv} [environment] @param {FixtureOptions} [options] @returns {Promise<ResolveResult>} */
export async function resolveFixture(t, environment = {}, options = {}) {
  using root = mkdtempDisposableSync(join(tmpdir(), "pi-resolve-"));
  const output = join(root.path, "output");
  writeFileSync(output, "");
  /** @type {NodeJS.ProcessEnv} */
  const overrides = { REPOSITORY: "all" };
  for (const key of envKeys) {
    overrides[key] = undefined;
  }
  Object.assign(overrides, environment, { GITHUB_OUTPUT: output });
  using scoped = scopedEnvironment(overrides);
  /** @type {string[]} */
  const requests = [];
  /** @type {string[]} */
  const warnings = [];
  const version =
    scoped.env["OFFICIAL_VERSION"] === "latest" || scoped.env["OFFICIAL_VERSION"] === ""
      ? undefined
      : scoped.env["OFFICIAL_VERSION"];
  const publication = options.official === false ? undefined : officialHost(version, options.fault);
  const fetch = t.mock.method(globalThis, "fetch", async (/** @type {string | URL} */ url) => {
    const rawUrl = String(url);
    requests.push(rawUrl);
    return publication?.(rawUrl) ?? githubResponse(rawUrl, options);
  });
  const log = t.mock.method(console, "log", () => undefined);
  const warn = t.mock.method(console, "warn", (/** @type {string} */ warning) => {
    warnings.push(warning);
  });
  try {
    /** @type {Error | undefined} */
    let error;
    try {
      await resolveMatrix(options.inventory);
    } catch (caught) {
      assert.ok(caught instanceof Error);
      error = caught;
    }
    const outputs = readOutputs(output);
    /** @param {string} key */
    const matrix = (key) =>
      outputs[key] !== undefined ? records(readRecord(JSON.parse(outputs[key]))["include"]) : [];
    return {
      error,
      requests,
      warnings,
      outputs,
      lanes: matrix("matrix"),
      staticJobs: matrix("static-matrix"),
    };
  } finally {
    fetch.mock.restore();
    log.mock.restore();
    warn.mock.restore();
  }
}

/** @param {ResolveResult} result @returns {void} */
export function passed(result) {
  assert.ifError(result.error);
  assert.ok(result.lanes.length > 0);
  assert.ok(result.lanes.every((lane) => lane["ref"] === sourceSha));
}

/** @param {readonly Record<string, unknown>[]} lanes @param {string} repo @returns {string[]} */
export function platformLabels(lanes, repo) {
  return lanes
    .filter((lane) => lane["repo"] === repo)
    .map((lane) => `${string(lane["os"])}/${string(lane["node"])}`);
}
