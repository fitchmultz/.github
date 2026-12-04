import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { codingAgent, readJson } from "../scripts/common.mjs";

const fleet = readJson(new URL("../fleet.json", import.meta.url));
const sourceSha = "a".repeat(40);
const forkSha = "b".repeat(40);
const mainSha = "c".repeat(40);
const mainUrl = "https://api.github.com/repos/fitchmultz/pi/commits/main";
let invocation = 0;

// Execute the actual script, including environment parsing and GITHUB_OUTPUT writes.
// Only external HTTP is replaced; no matrix-selection logic is reimplemented here.
async function resolveFixture(t, environment = {}, { official = true, candidate = "9.8.7", main = { sha: mainSha }, mainStatus = 200, unlistedManifests = {} } = {}) {
  const root = mkdtempSync(join(tmpdir(), "pi-resolve-"));
  const output = join(root, "output");
  const env = { REPOSITORY: "all", ALLOW_UNLISTED: undefined, HOST: undefined, SOURCE_REF: undefined, OFFICIAL_VERSION: undefined,
    FORK_REF: undefined, GH_TOKEN: undefined, ...environment, GITHUB_OUTPUT: output };
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  const requests = [];
  const fetch = t.mock.method(globalThis, "fetch", async (url) => {
    requests.push(String(url));
    const { hostname, pathname } = new URL(url);
    if (hostname === "registry.npmjs.org") {
      assert.ok(official, `Official npm must not be consulted: ${url}`);
      const [, encodedName, requestedVersion] = pathname.split("/");
      const name = decodeURIComponent(encodedName);
      assert.ok([codingAgent, "@earendil-works/pi-ai"].includes(name));
      const version = requestedVersion === "latest" ? candidate : requestedVersion;
      return Response.json({ name, version, dist: { integrity: "sha512-fixture", tarball: "https://registry.npmjs.org/fixture.tgz" },
        dependencies: name === codingAgent ? { "@earendil-works/pi-ai": `^${version}` } : {} });
    }
    assert.equal(hostname, "api.github.com");
    if (String(url) === mainUrl) return Response.json(main, { status: mainStatus });
    const match = pathname.match(/^\/repos\/fitchmultz\/([^/]+)\/(commits\/[^/]+|contents\/package\.json)$/);
    const unlistedManifest = match ? unlistedManifests[match[1]] : undefined;
    assert.ok(match && (fleet.some((entry) => entry.repo === match[1]) || unlistedManifest), `Unexpected GitHub request: ${url}`);
    if (match[2].startsWith("commits/")) return Response.json({ sha: sourceSha });
    assert.equal(new URL(url).searchParams.get("ref"), sourceSha);
    if (unlistedManifest) {
      return Response.json({ content: Buffer.from(JSON.stringify(unlistedManifest)).toString("base64") });
    }
    assert.ok(official, "Fork selection must not read the official candidate manifest");
    return Response.json({ content: Buffer.from(JSON.stringify({ devDependencies: { [codingAgent]: "0.1.0" } })).toString("base64") });
  });
  const log = t.mock.method(console, "log", () => {});
  try {
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    let error;
    try {
      await import(`../scripts/resolve-matrix.mjs?fixture=${++invocation}`);
    } catch (caught) {
      error = caught;
    }
    const outputs = Object.fromEntries((existsSync(output) ? readFileSync(output, "utf8").trim().split("\n") : [])
      .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
    return { error, requests, outputs, lanes: outputs.matrix ? JSON.parse(outputs.matrix).include : [] };
  } finally {
    fetch.mock.restore();
    log.mock.restore();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  }
}

function passed(result) {
  assert.ifError(result.error);
  assert.ok(result.lanes.length);
  assert.ok(result.lanes.every((lane) => lane.ref === sourceSha));
}

const platformLabels = (lanes, repo) => lanes.filter((lane) => lane.repo === repo).map((lane) => `${lane.os}/${lane.node}`);

test("default and explicit both preserve all 20 repositories and required Node/platform lanes", async (t) => {
  const result = await resolveFixture(t);
  const explicit = await resolveFixture(t, { HOST: "both" });
  passed(result);
  passed(explicit);
  assert.deepEqual(result.outputs, explicit.outputs);
  for (const run of [result, explicit]) assert.equal(run.requests.filter((url) => url === mainUrl).length, 1);
  assert.equal(result.outputs.forkRef, mainSha);
  assert.equal(result.outputs.needsFork, "true");
  assert.equal(result.lanes.length, 54);
  assert.deepEqual([...new Set(result.lanes.map((lane) => lane.repo))], fleet.map((entry) => entry.repo));
  for (const entry of fleet) {
    const lanes = result.lanes.filter((lane) => lane.repo === entry.repo);
    assert.deepEqual([...new Set(lanes.map((lane) => lane.host))], entry.kind === "cli" ? ["none"] : ["official", "fork"]);
  }
  assert.ok(result.lanes.filter((lane) => lane.host === "official").every((lane) => lane.version === "9.8.7" && lane.label === "official"));
  const official = result.lanes.filter((lane) => lane.host === "official");
  const fork = result.lanes.filter((lane) => lane.host === "fork");
  assert.deepEqual(platformLabels(official, "pi-fitch-kit"), ["ubuntu-latest/24"]);
  assert.deepEqual(platformLabels(fork, "pi-fitch-kit"), ["ubuntu-latest/26"]);
  assert.deepEqual(platformLabels(official, "pi-pstack"), ["ubuntu-latest/24"]);
  assert.deepEqual(platformLabels(fork, "pi-pstack"), ["ubuntu-latest/26"]);
  assert.deepEqual(platformLabels(fork, "pi-mcp-adapter"), ["ubuntu-latest/26"]);
  assert.deepEqual(platformLabels(fork, "pi-codex-goal"), ["ubuntu-latest/26"]);
  assert.deepEqual(platformLabels(fork, "pi-cursor-sdk"), ["ubuntu-latest/26"]);
  assert.deepEqual(platformLabels(fork, "pi-agent-browser-native"), ["ubuntu-latest/24", "ubuntu-latest/26"]);
  assert.deepEqual(platformLabels(fork, "pi-posthorse"), ["ubuntu-latest/24", "ubuntu-latest/26"]);
  assert.deepEqual(platformLabels(fork, "pi-subagents"), ["ubuntu-latest/24", "ubuntu-latest/26", "macos-latest/26"]);
  assert.deepEqual(platformLabels(fork, "pi-apply-edits"), ["ubuntu-latest/24", "ubuntu-latest/26", "macos-latest/26"]);
  assert.deepEqual(platformLabels(fork, "pi-oracle"), ["ubuntu-latest/26"]);
  assert.deepEqual(platformLabels(fork, "pi-zai-mcp"), ["ubuntu-latest/26"]);
  assert.deepEqual(platformLabels(fork, "macuse"), ["macos-latest/24", "macos-latest/26"]);
  assert.deepEqual(platformLabels(fork, "pi-emphasis"), ["ubuntu-latest/26"]);
  assert.ok(result.requests.filter((url) => url.includes("/commits/")).every((url) => url.endsWith("/commits/main")));
  assert.equal(result.requests.filter((url) => url.startsWith("https://registry.npmjs.org/")).length, 2, "Cohort preflight is cached across the fleet");
});

test("fork reverse dependencies preserve all 27 required fork lanes without any official npm or CLI lookup", async (t) => {
  const both = await resolveFixture(t);
  const fork = await resolveFixture(t, { HOST: "fork", FORK_REF: forkSha, SOURCE_REF: "compatibility/pi-releases", OFFICIAL_VERSION: "latest" }, { official: false });
  passed(both);
  passed(fork);
  assert.deepEqual(fork.lanes, both.lanes.filter((lane) => lane.host === "fork"));
  assert.equal(fork.outputs.forkRef, forkSha);
  assert.equal(fork.outputs.needsFork, "true");
  assert.equal(fork.lanes.length, 27);
  assert.equal(new Set(fork.lanes.map((lane) => lane.repo)).size, 20);
  assert.ok(fork.lanes.some((lane) => lane.repo === "pi-posthorse"));
  assert.ok(fork.lanes.some((lane) => lane.repo === "pi-agent-skills"));
  assert.ok(fork.lanes.some((lane) => lane.repo === "pi-emphasis"));
  assert.ok(fork.lanes.some((lane) => lane.repo === "pi-pstack"));
  assert.ok(fork.lanes.every((lane) => lane.host === "fork" && lane.label === "fork" && lane.version === ""));
  assert.equal(fork.requests.length, 20);
  assert.ok(fork.requests.every((url) => url.startsWith("https://api.github.com/") && url.endsWith("/commits/compatibility%2Fpi-releases") && !url.includes("/pi-evidence/")));
});

test("an individual PR qualifies latest rather than selecting its stale locked development version", async (t) => {
  const result = await resolveFixture(t, { REPOSITORY: "fitchmultz/pi-calculator", SOURCE_REF: sourceSha });
  passed(result);
  assert.deepEqual(result.lanes.map(({ host, label, version, node }) => ({ host, label, version, node })), [
    { host: "official", label: "official", version: "9.8.7", node: "24" },
    { host: "fork", label: "fork", version: "", node: "26" },
  ]);
  assert.ok(result.requests.includes(`https://api.github.com/repos/fitchmultz/pi-calculator/commits/${sourceSha}`));
  assert.equal(result.requests.filter((url) => url.endsWith("/latest")).length, 1);
});

test("resolved identities stay frozen across later jobs instead of resolving a newer host mid-run", async (t) => {
  const result = await resolveFixture(t, { OFFICIAL_VERSION: "9.8.6", FORK_REF: forkSha, SOURCE_REF: "main" });
  passed(result);
  assert.equal(result.lanes.length, 54);
  assert.equal(new Set(result.lanes.map((lane) => lane.repo)).size, 20);
  assert.ok(result.lanes.filter((lane) => lane.host === "official").every((lane) => lane.version === "9.8.6"));
  assert.equal(result.outputs.forkRef, forkSha);
  assert.equal(result.requests.filter((url) => url.endsWith("/latest") || url === mainUrl).length, 0);
});

test("an individual fork selection resolves maintained main without official lookups", async (t) => {
  const result = await resolveFixture(t, { HOST: "fork", REPOSITORY: "fitchmultz/pi-calculator" }, { official: false });
  passed(result);
  assert.equal(result.outputs.forkRef, mainSha);
  assert.equal(result.lanes.length, 1);
  assert.ok(result.lanes.every((lane) => lane.host === "fork"));
  assert.deepEqual(result.requests, [mainUrl, "https://api.github.com/repos/fitchmultz/pi-calculator/commits/main"]);
});

test("archived packages are no longer in the fleet and fork selection never emits host-free lanes", async (t) => {
  const archived = ["pi-evidence", "pi-local-agents-only", "pi-edit-session-in-place",
    "pi-verbosity-control", "pi-workflows", "pi-zai-agents", "pi-tool-duration", "ponytail", "pi-todo-list"];
  for (const repo of archived) {
    for (const HOST of ["both", "fork"]) {
      const missing = await resolveFixture(t, { REPOSITORY: `fitchmultz/${repo}`, HOST }, { official: false });
      assert.match(missing.error?.message ?? "", /No applicable fleet repository/);
      assert.deepEqual(missing.outputs, {});
      assert.deepEqual(missing.requests, []);
    }
  }
  const fork = await resolveFixture(t, { HOST: "fork", FORK_REF: forkSha, SOURCE_REF: "compatibility/pi-releases" }, { official: false });
  passed(fork);
  assert.ok(fork.lanes.every((lane) => lane.host === "fork"));
  assert.ok(!fork.lanes.some((lane) => lane.host === "none" || archived.includes(lane.repo)));
});

test("invalid host selectors fail closed before fetching or emitting outputs", async (t) => {
  for (const HOST of ["", "official", "none", "Fork", "fork ", "all"]) {
    const result = await resolveFixture(t, { HOST });
    assert.match(result.error?.message ?? "", /Host must be both or fork/);
    assert.deepEqual(result.outputs, {});
    assert.deepEqual(result.requests, []);
  }
});

test("failed or invalid maintained-main resolution emits no qualification outputs", async (t) => {
  for (const options of [{ mainStatus: 503 }, { main: { sha: "main" } }, { main: {} }]) {
    const result = await resolveFixture(t, { HOST: "fork" }, { official: false, ...options });
    assert.match(result.error?.message ?? "", /HTTP 503|Fork host must be pinned to a full commit SHA/);
    assert.deepEqual(result.outputs, {});
    assert.deepEqual(result.requests, [mainUrl]);
  }
});

test("unknown repositories and nonimmutable fork targets still fail closed", async (t) => {
  for (const environment of [
    { HOST: "fork", REPOSITORY: "fitchmultz/unknown" },
    { HOST: "both", REPOSITORY: "fitchmultz/pi-calculator,fitchmultz/unknown" },
    { HOST: "both", REPOSITORY: "fitchmultz/pi-calculator," },
    { HOST: "fork", FORK_REF: "main" },
  ]) {
    const result = await resolveFixture(t, environment);
    assert.match(result.error?.message ?? "", /No applicable fleet repository|Fork host must be pinned to a full commit SHA/);
    assert.deepEqual(result.outputs, {});
    assert.deepEqual(result.requests, []);
  }
});

test("comma-separated repository selection resolves only the listed repositories in order", async (t) => {
  const result = await resolveFixture(t, { REPOSITORY: "fitchmultz/pi-calculator,fitchmultz/pi-stash" });
  passed(result);
  assert.deepEqual([...new Set(result.lanes.map((lane) => lane.repo))], ["pi-calculator", "pi-stash"]);
  assert.equal(result.lanes.length, 4);
});

test("unlisted caller repositories derive lanes from their own package.json when ALLOW_UNLISTED=true", async (t) => {
  const linux = await resolveFixture(
    t,
    { REPOSITORY: "fitchmultz/pi-followups", ALLOW_UNLISTED: "true", SOURCE_REF: sourceSha },
    { unlistedManifests: { "pi-followups": { name: "@fitchmultz/pi-followups", private: true, pi: { extensions: ["./extensions/followups.ts"] } } } },
  );
  passed(linux);
  assert.deepEqual(linux.lanes.map(({ repo, os, node, host }) => ({ repo, os, node, host })), [
    { repo: "pi-followups", os: "ubuntu-latest", node: "24", host: "official" },
    { repo: "pi-followups", os: "ubuntu-latest", node: "26", host: "fork" },
  ]);

  const mac = await resolveFixture(
    t,
    { REPOSITORY: "fitchmultz/pi-mac-only", ALLOW_UNLISTED: "true", SOURCE_REF: sourceSha },
    { unlistedManifests: { "pi-mac-only": { name: "@fitchmultz/pi-mac-only", private: true, os: ["darwin"], pi: { extensions: ["./index.ts"] } } } },
  );
  passed(mac);
  assert.deepEqual(mac.lanes.map(({ os, node, host }) => ({ os, node, host })), [
    { os: "macos-latest", node: "24", host: "official" },
    { os: "macos-latest", node: "26", host: "fork" },
  ]);
});
