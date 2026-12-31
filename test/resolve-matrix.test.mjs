import fleet from "../fleet.json" with { type: "json" };
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { sha256 } from "../scripts/json-io.mjs";
import { readRecord, string } from "../scripts/validation.mjs";
import {
  forkSha,
  mainSha,
  mainUrl,
  passed,
  platformLabels,
  readOutputs,
  resolveFixture,
  sourceCommitResponse,
  sourceSha,
  treeSha,
} from "./fixtures/resolve-matrix-fixture.mjs";

/** @import { FleetEntry } from "../scripts/fleet.mjs" */
/** @import { FixtureOptions } from "./fixtures/resolve-matrix-fixture.mjs" */

const splitScripts = { "check:static": "lint", "check:runtime": "test" };
/** @type {readonly FleetEntry[]} */
const smallInventory = [
  { repo: "pi-fitch-kit" },
  { repo: "pi-subagents", extraPlatforms: ["macos-latest"] },
];

await test("default and explicit both resolve the full fleet once for official and fork hosts", async (t) => {
  const result = await resolveFixture(t);
  const explicit = await resolveFixture(t, { HOST: "both", OFFICIAL_VERSION: "latest" });
  passed(result);
  assert.deepEqual(result.outputs, explicit.outputs);
  assert.equal(result.outputs["forkRef"], mainSha);
  assert.equal(result.outputs["officialVersion"], "9.8.7");
  assert.equal(result.outputs["officialInstallerSha256"], "");
  assert.equal(result.outputs["testedTree"], "");
  assert.deepEqual(result.staticJobs, []);
  assert.ok(result.lanes.every((lane) => lane["hasStatic"] === false));
  assert.deepEqual(
    [...new Set(result.lanes.map((lane) => lane["repo"]))],
    fleet.map((entry) => entry.repo),
  );
  for (const entry of fleet) {
    assert.deepEqual(
      [
        ...new Set(
          result.lanes.filter((lane) => lane["repo"] === entry.repo).map((lane) => lane["host"]),
        ),
      ],
      ["official", "fork"],
    );
  }
  const official = result.lanes.filter((lane) => lane["host"] === "official");
  const fork = result.lanes.filter((lane) => lane["host"] === "fork");
  assert.ok(official.every((lane) => lane["version"] === "9.8.7" && lane["label"] === "official"));
  assert.ok(fork.every((lane) => lane["version"] === "" && lane["label"] === "fork"));
  assert.deepEqual(platformLabels(official, "pi-fitch-kit"), ["ubuntu-latest/26"]);
  assert.deepEqual(platformLabels(fork, "pi-subagents"), ["ubuntu-latest/26", "macos-latest/26"]);
  assert.deepEqual(platformLabels(fork, "macuse"), ["macos-latest/26"]);
  assert.equal(result.requests.filter((url) => url === mainUrl).length, 1);
  assert.equal(
    result.requests.filter((url) => url.startsWith("https://registry.npmjs.org/")).length,
    2,
  );
  assert.equal(result.requests.filter((url) => url.endsWith("/SHA256SUMS")).length, 1);
  assert.ok(
    result.requests
      .filter((url) => url.includes("/commits/"))
      .every((url) => url.endsWith("/commits/main")),
  );
});

await test("host filters isolate official or fork lanes without looking up the unselected host", async (t) => {
  const both = await resolveFixture(t, {}, { inventory: smallInventory });
  const official = await resolveFixture(t, { HOST: "official" }, { inventory: smallInventory });
  passed(official);
  assert.deepEqual(
    official.lanes,
    both.lanes.filter((lane) => lane["host"] === "official"),
  );
  assert.equal(official.outputs["forkRef"], "");
  assert.equal(official.requests.includes(mainUrl), false);

  const pinnedFork = await resolveFixture(
    t,
    {
      HOST: "fork",
      FORK_REF: forkSha,
      SOURCE_REF: "compatibility/pi-releases",
      OFFICIAL_VERSION: "latest",
    },
    { official: false, inventory: smallInventory },
  );
  passed(pinnedFork);
  assert.deepEqual(
    pinnedFork.lanes,
    both.lanes.filter((lane) => lane["host"] === "fork"),
  );
  assert.equal(pinnedFork.outputs["forkRef"], forkSha);
  assert.equal(pinnedFork.outputs["officialVersion"], "");
  assert.equal(
    pinnedFork.requests.filter((url) => url.endsWith("/commits/compatibility%2Fpi-releases"))
      .length,
    smallInventory.length,
  );
  assert.equal(
    pinnedFork.requests.filter((url) => url.endsWith(`/contents/package.json?ref=${sourceSha}`))
      .length,
    smallInventory.length,
  );

  const maintainedFork = await resolveFixture(
    t,
    { HOST: "fork", REPOSITORY: "fitchmultz/pi-fitch-kit" },
    { official: false, inventory: smallInventory },
  );
  passed(maintainedFork);
  assert.equal(maintainedFork.outputs["forkRef"], mainSha);
  assert.deepEqual(maintainedFork.requests, [
    mainUrl,
    "https://api.github.com/repos/fitchmultz/pi-fitch-kit/commits/main",
    `https://api.github.com/repos/fitchmultz/pi-fitch-kit/contents/package.json?ref=${sourceSha}`,
  ]);
});

await test("single-repository selection emits testedTree and latest host; pinned identities stay frozen", async (t) => {
  const latest = await resolveFixture(
    t,
    { REPOSITORY: "fitchmultz/pi-fitch-kit", SOURCE_REF: sourceSha },
    { inventory: smallInventory },
  );
  passed(latest);
  assert.deepEqual(
    latest.lanes.map(({ host, label, version, node }) => ({ host, label, version, node })),
    [
      { host: "official", label: "official", version: "9.8.7", node: "26" },
      { host: "fork", label: "fork", version: "", node: "26" },
    ],
  );
  assert.equal(latest.outputs["testedTree"], treeSha);
  assert.ok(
    latest.requests.includes(
      `https://api.github.com/repos/fitchmultz/pi-fitch-kit/commits/${sourceSha}`,
    ),
  );
  assert.equal(latest.requests.filter((url) => url.endsWith("/latest")).length, 1);

  using root = mkdtempDisposableSync(join(tmpdir(), "pi-matrix-cache-"));
  const cache = join(root.path, "installer.json");
  const frozen = await resolveFixture(
    t,
    {
      OFFICIAL_VERSION: "9.8.6",
      FORK_REF: forkSha,
      SOURCE_REF: "main",
      PI_OFFICIAL_INSTALLER_CACHE: cache,
    },
    { inventory: smallInventory },
  );
  passed(frozen);
  assert.ok(
    frozen.lanes
      .filter((lane) => lane["host"] === "official")
      .every((lane) => lane["version"] === "9.8.6"),
  );
  assert.equal(frozen.outputs["forkRef"], forkSha);
  assert.equal(frozen.outputs["officialVersion"], "9.8.6");
  assert.equal(frozen.outputs["officialInstallerSha256"], sha256(cache));
  assert.equal(
    frozen.requests.filter((url) => url.endsWith("/latest") || url === mainUrl).length,
    0,
  );
});

await test("static gates deduplicate comma-separated targets and run once only for complete split contracts", async (t) => {
  const result = await resolveFixture(
    t,
    {
      REPOSITORY:
        "fitchmultz/pi-subagents,fitchmultz/macuse,fitchmultz/pi-subagents,fitchmultz/pi-fitch-kit",
    },
    {
      manifests: {
        "pi-subagents": { scripts: splitScripts },
        macuse: { scripts: splitScripts },
        "pi-fitch-kit": { scripts: { "check:runtime": "test" } },
      },
    },
  );
  passed(result);
  assert.deepEqual(
    [...new Set(result.lanes.map((lane) => lane["repo"]))],
    ["pi-subagents", "macuse", "pi-fitch-kit"],
  );
  assert.equal(result.outputs["testedTree"], "");
  assert.deepEqual(result.staticJobs, [
    {
      repo: "pi-subagents",
      repository: "fitchmultz/pi-subagents",
      ref: sourceSha,
      os: "ubuntu-latest",
    },
    { repo: "macuse", repository: "fitchmultz/macuse", ref: sourceSha, os: "ubuntu-latest" },
  ]);
  assert.deepEqual(platformLabels(result.lanes, "macuse"), ["macos-latest/26", "macos-latest/26"]);
  assert.ok(result.lanes.every((lane) => lane["hasStatic"] === (lane["repo"] !== "pi-fitch-kit")));
});

await test("docs-only resolves just the static job without fetching hosts and rejects unsplit repos", async (t) => {
  const env = { DOCS_ONLY: "true", REPOSITORY: "fitchmultz/macuse", SOURCE_REF: sourceSha };
  const result = await resolveFixture(t, env, { manifests: { macuse: { scripts: splitScripts } } });
  assert.ifError(result.error);
  assert.deepEqual(result.requests, [
    `https://api.github.com/repos/fitchmultz/macuse/commits/${sourceSha}`,
    `https://api.github.com/repos/fitchmultz/macuse/contents/package.json?ref=${sourceSha}`,
  ]);
  assert.deepEqual(result.lanes, []);
  assert.deepEqual(result.staticJobs, [
    { repo: "macuse", repository: env.REPOSITORY, ref: sourceSha, os: "ubuntu-latest" },
  ]);

  const missing = await resolveFixture(t, env);
  assert.match(missing.error?.message ?? "", /macuse.*check:static/);
  assert.deepEqual(missing.outputs, {});
});

await test("unlisted caller repositories derive lanes from package.json without overriding listed entries", async (t) => {
  const linux = await resolveFixture(
    t,
    { REPOSITORY: "fitchmultz/pi-followups", ALLOW_UNLISTED: "true", SOURCE_REF: sourceSha },
    { manifests: { "pi-followups": { pi: { extensions: ["./index.ts"] } } } },
  );
  passed(linux);
  assert.deepEqual(platformLabels(linux.lanes, "pi-followups"), [
    "ubuntu-latest/26",
    "ubuntu-latest/26",
  ]);

  const mac = await resolveFixture(
    t,
    { REPOSITORY: "fitchmultz/pi-mac-only", ALLOW_UNLISTED: "true", SOURCE_REF: sourceSha },
    {
      manifests: {
        "pi-mac-only": {
          os: ["darwin"],
          scripts: splitScripts,
          pi: { extensions: ["./index.ts"] },
        },
      },
    },
  );
  passed(mac);
  assert.deepEqual(mac.staticJobs, [
    {
      repo: "pi-mac-only",
      repository: "fitchmultz/pi-mac-only",
      ref: sourceSha,
      os: "macos-latest",
    },
  ]);
  assert.deepEqual(platformLabels(mac.lanes, "pi-mac-only"), [
    "macos-latest/26",
    "macos-latest/26",
  ]);

  const listed = await resolveFixture(
    t,
    { REPOSITORY: "fitchmultz/pi-fitch-kit", ALLOW_UNLISTED: "true" },
    { manifests: { "pi-fitch-kit": { os: ["darwin"] } } },
  );
  passed(listed);
  assert.deepEqual(platformLabels(listed.lanes, "pi-fitch-kit"), [
    "ubuntu-latest/26",
    "ubuntu-latest/26",
  ]);
});

await test("invalid selectors, inventories, and unavailable hosts fail closed without emitting outputs", async (t) => {
  /** @type {[NodeJS.ProcessEnv, FixtureOptions, RegExp, string[] | null][]} */
  const cases = [
    [{ HOST: "" }, {}, /Host must be both, official or fork/, []],
    [{ HOST: "Official" }, {}, /Host must be both, official or fork/, []],
    [{ PLATFORMS: "" }, {}, /Platforms must be auto, all, linux or fleet-pr/, []],
    [{ PLATFORMS: "macos" }, {}, /Platforms must be auto, all, linux or fleet-pr/, []],
    [{ HOST: "fork", REPOSITORY: "fitchmultz/unknown" }, {}, /No applicable fleet repository/, []],
    [{ REPOSITORY: "fitchmultz/pi-fitch-kit," }, {}, /No applicable fleet repository/, []],
    [
      { REPOSITORY: "fitchmultz/pi-fitch-kit,fitchmultz/unknown", ALLOW_UNLISTED: "true" },
      {},
      /No applicable fleet repository/,
      [],
    ],
    [
      { REPOSITORY: "fitchmultz/..", ALLOW_UNLISTED: "true" },
      {},
      /No applicable fleet repository/,
      [],
    ],
    [{ HOST: "fork", FORK_REF: "main" }, {}, /Fork host must be pinned to a full commit SHA/, []],
    [
      { REPOSITORY: "fitchmultz/pi-fitch-kit" },
      { inventory: [{ repo: "pi-fitch-kit" }, { repo: "pi-fitch-kit" }] },
      /Duplicate fleet\.json repository: pi-fitch-kit/,
      [],
    ],
    [
      { REPOSITORY: "fitchmultz/pi-fitch-kit" },
      { inventory: [{ repo: "pi-fitch-kit" }, { repo: ".." }] },
      /Invalid fleet\.json repository slug/,
      [],
    ],
    [{ HOST: "fork" }, { official: false, mainStatus: 500 }, /HTTP 500/, [mainUrl]],
    [
      { HOST: "fork" },
      { official: false, main: { sha: "main" } },
      /Fork host must be pinned to a full commit SHA/,
      [mainUrl],
    ],
    [
      { OFFICIAL_VERSION: "" },
      { fault: "missing release", inventory: smallInventory },
      /releases\/tags\/v9\.8\.7 \(HTTP 404\)/,
      null,
    ],
  ];
  for (const [env, options, expected, expectedRequests] of cases) {
    const result = await resolveFixture(t, env, options);
    assert.match(result.error?.message ?? "", expected);
    assert.deepEqual(result.outputs, {});
    if (expectedRequests !== null) {
      assert.deepEqual(result.requests, expectedRequests);
    }
  }
});

await test("matrix rejects unfrozen source identities and malformed package metadata before emitting outputs", async (t) => {
  const REPOSITORY = "fitchmultz/pi-fitch-kit";
  const SOURCE_REF = "feature/planning";
  /** @type {[FixtureOptions, string, string][]} */
  const cases = [
    [{ sourceCommit: { ...sourceCommitResponse, sha: "main" } }, "Invalid commit SHA", SOURCE_REF],
    [
      { sourceCommit: { ...sourceCommitResponse, commit: { tree: { sha: null } } } },
      "Invalid tree SHA",
      SOURCE_REF,
    ],
    [{ manifestFile: { content: " \n" } }, "Invalid package.json content", sourceSha],
    [
      { manifestFile: { content: "e30=", encoding: "utf8" } },
      "Invalid package.json content",
      sourceSha,
    ],
    [
      { manifestFile: { content: Buffer.from("{").toString("base64"), encoding: "base64" } },
      "Invalid package.json",
      sourceSha,
    ],
    [{ manifests: { "pi-fitch-kit": { scripts: [] } } }, "Invalid package.json scripts", sourceSha],
  ];
  for (const [options, diagnostic, ref] of cases) {
    const result = await resolveFixture(
      t,
      { REPOSITORY, SOURCE_REF, HOST: "fork", FORK_REF: forkSha },
      options,
    );
    assert.ok(
      result.error?.message.startsWith(`${diagnostic} for ${REPOSITORY}@${ref}`) === true,
      result.error?.message,
    );
    assert.deepEqual(result.outputs, {});
    if (ref === SOURCE_REF) {
      assert.deepEqual(result.requests, [
        `https://api.github.com/repos/${REPOSITORY}/commits/feature%2Fplanning`,
      ]);
    }
  }
});

await test("resolve-matrix CLI freezes a source and emits the pinned fork lane offline", () => {
  using root = mkdtempDisposableSync(join(tmpdir(), "pi-matrix-cli-"));
  const output = join(root.path, "output");
  const repository = "fitchmultz/pi-fitch-kit";
  const api = `https://api.github.com/repos/${repository}`;
  const responses = {
    [`${api}/commits/main`]: sourceCommitResponse,
    [`${api}/contents/package.json?ref=${sourceSha}`]: { content: "e30=", encoding: "base64" },
  };
  const preload = `const r=${JSON.stringify(responses)};globalThis.fetch=async(u)=>{if(!Object.hasOwn(r,u))throw new Error("Unexpected: "+u);return Response.json(r[u]);};`;
  const result = spawnSync(
    process.execPath,
    [`--import=data:text/javascript,${encodeURIComponent(preload)}`, "scripts/resolve-matrix.mjs"],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        REPOSITORY: repository,
        GITHUB_OUTPUT: output,
        HOST: "fork",
        FORK_REF: forkSha,
        PLATFORMS: "all",
        DOCS_ONLY: "false",
        SOURCE_REF: "",
        GH_TOKEN: undefined,
      },
    },
  );
  assert.equal(result.status, 0, result.stderr);
  const outputs = readOutputs(output);
  assert.deepEqual(readRecord(JSON.parse(result.stdout)), { targets: outputs, lanes: 1 });
  assert.deepEqual(readRecord(JSON.parse(string(outputs["matrix"])))["include"], [
    {
      repository,
      repo: "pi-fitch-kit",
      ref: sourceSha,
      os: "ubuntu-latest",
      node: "26",
      host: "fork",
      label: "fork",
      hasStatic: false,
      version: "",
    },
  ]);
  assert.equal(outputs["forkRef"], forkSha);
  assert.equal(outputs["testedTree"], treeSha);
  assert.equal(outputs["officialVersion"], "");
  assert.equal(outputs["officialInstallerSha256"], "");
});
