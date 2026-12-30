import fleet from "../fleet.json" with { type: "json" };
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import timers from "node:timers/promises";
import { sha256 } from "../scripts/json-io.mjs";
import { codingAgent } from "../scripts/npm-registry.mjs";
import { readRecord, records, string } from "../scripts/validation.mjs";
import { resolveMatrix } from "../scripts/resolve-matrix.mjs";
import { officialHost } from "./fixtures/official-host.mjs";

/** @import { FleetEntry } from "../scripts/fleet.mjs" */
/**
 * @typedef {{official?:boolean, fault?:string, main?:object, mainStatus?:number,
 *   manifests?:Record<string,object>, inventory?:readonly FleetEntry[], sourceCommit?:object, manifestFile?:object,
 *   pullRequest?:(url: URL) => Response}} FixtureOptions
 */

const sourceSha = "a".repeat(40);
const forkSha = "b".repeat(40);
const mainSha = "c".repeat(40);
const mainUrl = "https://api.github.com/repos/fitchmultz/pi/commits/main";
const sourceCommitResponse = { sha: sourceSha, commit: { tree: { sha: "d".repeat(40) } } };

/** @param {string} output @returns {Record<string, string>} */
function readOutputs(output) {
  return Object.fromEntries(
    readFileSync(output, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
  );
}

/** @param {NodeJS.ProcessEnv} environment */
function applyEnvironment(environment) {
  for (const [key, value] of Object.entries(environment)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
}
// Execute the actual script, including environment parsing and GITHUB_OUTPUT writes.
// Only external HTTP is replaced; no matrix-selection logic is reimplemented here.
/** @param {import("node:test").TestContext} t @param {NodeJS.ProcessEnv} [environment] @param {FixtureOptions} [options] */
async function resolveFixture(
  t,
  environment = {},
  {
    official = true,
    fault,
    main = { sha: mainSha },
    mainStatus = 200,
    manifests = {},
    inventory,
    sourceCommit = sourceCommitResponse,
    manifestFile,
    pullRequest,
  } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "pi-resolve-"));
  const output = join(root, "output");
  writeFileSync(output, "");
  /** @type {NodeJS.ProcessEnv} */
  const env = {
    REPOSITORY: "all",
    ALLOW_UNLISTED: undefined,
    DOCS_ONLY: undefined,
    HOST: undefined,
    EVENT: undefined,
    PR_NUMBER: undefined,
    PLATFORMS: undefined,
    FLEET_RUN: undefined,
    SOURCE_REF: undefined,
    OFFICIAL_VERSION: undefined,
    FORK_REF: undefined,
    PI_OFFICIAL_INSTALLER_CACHE: undefined,
    PI_OFFICIAL_INSTALLER_SHA256: undefined,
    GH_TOKEN: undefined,
    ...environment,
    GITHUB_OUTPUT: output,
  };
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  /** @type {string[]} */
  const requests = [];
  const version =
    env["OFFICIAL_VERSION"] === "latest" || env["OFFICIAL_VERSION"] === ""
      ? undefined
      : env["OFFICIAL_VERSION"];
  const publication = official ? officialHost(version, fault) : undefined;
  const fetch = t.mock.method(globalThis, "fetch", async (/** @type {string | URL} */ url) => {
    requests.push(String(url));
    const response = publication?.(String(url));
    if (response) {
      return response;
    }
    const parsed = new URL(url);
    assert.equal(parsed.hostname, "api.github.com");
    const { pathname } = parsed;
    if (String(url) === mainUrl) {
      return Response.json(main, { status: mainStatus });
    }
    if (pathname.includes("/pulls/")) {
      assert.ok(pullRequest, `Unexpected pull request lookup: ${String(url)}`);
      return pullRequest(parsed);
    }
    const match = pathname.match(
      /^\/repos\/fitchmultz\/([^/]+)\/(commits\/[^/]+|contents\/package\.json)$/,
    );
    assert.ok(
      match?.[1] !== undefined && match[2] !== undefined,
      `Unexpected GitHub request: ${String(url)}`,
    );
    const manifest = manifests[match[1]];
    assert.ok(
      (inventory ?? fleet).some((entry) => entry.repo === match[1]) || manifest,
      `Unexpected GitHub request: ${String(url)}`,
    );
    if (match[2].startsWith("commits/")) {
      return Response.json(sourceCommit);
    }
    assert.equal(parsed.searchParams.get("ref"), sourceSha);
    if (manifestFile) {
      return Response.json(manifestFile);
    }
    if (manifest) {
      return Response.json({ content: Buffer.from(JSON.stringify(manifest)).toString("base64") });
    }
    return Response.json({
      content: Buffer.from(
        JSON.stringify({ devDependencies: { [codingAgent]: "0.1.0" } }),
      ).toString("base64"),
    });
  });
  const log = t.mock.method(console, "log", () => {
    /* Capture CLI output through GITHUB_OUTPUT. */
  });
  /** @type {string[]} */
  const warnings = [];
  const warn = t.mock.method(console, "warn", (/** @type {string} */ warning) => {
    warnings.push(warning);
  });
  try {
    applyEnvironment(env);
    let error;
    try {
      await resolveMatrix(inventory);
    } catch (caught) {
      assert.ok(caught instanceof Error);
      error = caught;
    }
    const outputs = readOutputs(output);
    return {
      error,
      requests,
      warnings,
      outputs,
      lanes:
        outputs["matrix"] !== undefined
          ? records(readRecord(JSON.parse(outputs["matrix"]))["include"])
          : [],
    };
  } finally {
    fetch.mock.restore();
    log.mock.restore();
    warn.mock.restore();
    applyEnvironment(previous);
    rmSync(root, { recursive: true, force: true });
  }
}

/** @param {Awaited<ReturnType<typeof resolveFixture>>} result */
function passed(result) {
  assert.ifError(result.error);
  assert.ok(result.lanes.length > 0);
  assert.ok(result.lanes.every((lane) => lane["ref"] === sourceSha));
}

/** @param {Record<string,unknown>[]} lanes @param {string} repo */
const platformLabels = (lanes, repo) =>
  lanes
    .filter((lane) => lane["repo"] === repo)
    .map((lane) => `${string(lane["os"])}/${string(lane["node"])}`);

await test("npm latest without a published GitHub release emits no matrix or fork build outputs", async (t) => {
  const result = await resolveFixture(t, { OFFICIAL_VERSION: "" }, { fault: "missing release" });
  assert.match(result.error?.message ?? "", /releases\/tags\/v9\.8\.7 \(HTTP 404\)/);
  assert.deepEqual(result.outputs, {});
});

await test("default and explicit both preserve all fleet repositories and required Node/platform lanes", async (t) => {
  const result = await resolveFixture(t);
  const explicit = await resolveFixture(t, { HOST: "both", OFFICIAL_VERSION: "latest" });
  passed(result);
  passed(explicit);
  assert.deepEqual(result.outputs, explicit.outputs);
  for (const run of [result, explicit]) {
    assert.equal(run.requests.filter((url) => url === mainUrl).length, 1);
  }
  assert.equal(result.outputs["forkRef"], mainSha);
  assert.equal(result.outputs["officialVersion"], "9.8.7");
  assert.equal(result.outputs["officialInstallerSha256"], "");
  assert.equal(result.outputs["testedTree"], "");
  assert.deepEqual(readRecord(JSON.parse(string(result.outputs["static-matrix"]))), {
    include: [],
  });
  assert.ok(result.lanes.every((lane) => lane["hasStatic"] === false));
  assert.equal(result.lanes.length, 28);
  assert.deepEqual(
    [...new Set(result.lanes.map((lane) => lane["repo"]))],
    fleet.map((entry) => entry.repo),
  );
  for (const entry of fleet) {
    const lanes = result.lanes.filter((lane) => lane["repo"] === entry.repo);
    assert.deepEqual([...new Set(lanes.map((lane) => lane["host"]))], ["official", "fork"]);
  }
  assert.ok(
    result.lanes
      .filter((lane) => lane["host"] === "official")
      .every((lane) => lane["version"] === "9.8.7" && lane["label"] === "official"),
  );
  const official = result.lanes.filter((lane) => lane["host"] === "official");
  const fork = result.lanes.filter((lane) => lane["host"] === "fork");
  assert.deepEqual(platformLabels(official, "pi-fitch-kit"), ["ubuntu-latest/26"]);
  assert.deepEqual(platformLabels(fork, "pi-fitch-kit"), ["ubuntu-latest/26"]);
  assert.deepEqual(platformLabels(fork, "pi-mcp-adapter"), ["ubuntu-latest/26"]);
  assert.deepEqual(platformLabels(fork, "pi-codex-goal"), ["ubuntu-latest/26"]);
  assert.deepEqual(platformLabels(fork, "pi-cursor-sdk"), ["ubuntu-latest/26"]);
  assert.deepEqual(platformLabels(fork, "pi-agent-browser-native"), ["ubuntu-latest/26"]);
  assert.deepEqual(platformLabels(fork, "pi-posthorse"), ["ubuntu-latest/26"]);
  assert.deepEqual(platformLabels(fork, "pi-subagents"), ["ubuntu-latest/26", "macos-latest/26"]);
  assert.deepEqual(platformLabels(fork, "pi-apply-edits"), ["ubuntu-latest/26", "macos-latest/26"]);
  assert.deepEqual(platformLabels(fork, "pi-oracle"), ["ubuntu-latest/26"]);
  assert.deepEqual(platformLabels(fork, "pi-zai-mcp"), ["ubuntu-latest/26"]);
  assert.deepEqual(platformLabels(fork, "macuse"), ["macos-latest/26"]);
  assert.ok(
    result.requests
      .filter((url) => url.includes("/commits/"))
      .every((url) => url.endsWith("/commits/main")),
  );
  assert.equal(
    result.requests.filter((url) => url.startsWith("https://registry.npmjs.org/")).length,
    2,
    "Resolve the cohort once across the fleet",
  );
  assert.equal(result.requests.filter((url) => url.endsWith("/SHA256SUMS")).length, 1);
});

await test("fork reverse dependencies preserve all required fork lanes without any official npm or CLI lookup", async (t) => {
  const both = await resolveFixture(t);
  const fork = await resolveFixture(
    t,
    {
      HOST: "fork",
      FORK_REF: forkSha,
      SOURCE_REF: "compatibility/pi-releases",
      OFFICIAL_VERSION: "latest",
    },
    { official: false },
  );
  passed(both);
  passed(fork);
  assert.deepEqual(
    fork.lanes,
    both.lanes.filter((lane) => lane["host"] === "fork"),
  );
  assert.equal(fork.outputs["forkRef"], forkSha);
  assert.equal(fork.lanes.length, 14);
  assert.equal(new Set(fork.lanes.map((lane) => lane["repo"])).size, 12);
  assert.ok(fork.lanes.some((lane) => lane["repo"] === "pi-posthorse"));
  assert.ok(fork.lanes.some((lane) => lane["repo"] === "pi-agent-skills"));
  assert.ok(
    fork.lanes.every(
      (lane) => lane["host"] === "fork" && lane["label"] === "fork" && lane["version"] === "",
    ),
  );
  assert.equal(
    fork.requests.filter((url) => url.endsWith("/commits/compatibility%2Fpi-releases")).length,
    12,
  );
  assert.equal(
    fork.requests.filter((url) => url.endsWith(`/contents/package.json?ref=${sourceSha}`)).length,
    12,
  );
});

await test("an individual PR qualifies latest rather than selecting its stale locked development version", async (t) => {
  const result = await resolveFixture(t, {
    REPOSITORY: "fitchmultz/pi-fitch-kit",
    SOURCE_REF: sourceSha,
  });
  passed(result);
  assert.deepEqual(
    result.lanes.map(({ host, label, version, node }) => ({ host, label, version, node })),
    [
      { host: "official", label: "official", version: "9.8.7", node: "26" },
      { host: "fork", label: "fork", version: "", node: "26" },
    ],
  );
  assert.equal(result.outputs["testedTree"], "d".repeat(40));
  assert.ok(
    result.requests.includes(
      `https://api.github.com/repos/fitchmultz/pi-fitch-kit/commits/${sourceSha}`,
    ),
  );
  assert.equal(result.requests.filter((url) => url.endsWith("/latest")).length, 1);
});

await test("resolved identities stay frozen across later jobs instead of resolving a newer host mid-run", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-matrix-cache-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cache = join(root, "installer.json");
  const result = await resolveFixture(t, {
    OFFICIAL_VERSION: "9.8.6",
    FORK_REF: forkSha,
    SOURCE_REF: "main",
    PI_OFFICIAL_INSTALLER_CACHE: cache,
  });
  passed(result);
  assert.equal(result.lanes.length, 28);
  assert.equal(new Set(result.lanes.map((lane) => lane["repo"])).size, 12);
  assert.ok(
    result.lanes
      .filter((lane) => lane["host"] === "official")
      .every((lane) => lane["version"] === "9.8.6"),
  );
  assert.equal(result.outputs["forkRef"], forkSha);
  assert.equal(result.outputs["officialVersion"], "9.8.6");
  assert.equal(result.outputs["officialInstallerSha256"], sha256(cache));
  assert.equal(
    result.requests.filter((url) => url.endsWith("/latest") || url === mainUrl).length,
    0,
  );
});

await test("an individual fork selection resolves maintained main without official lookups", async (t) => {
  const result = await resolveFixture(
    t,
    { HOST: "fork", REPOSITORY: "fitchmultz/pi-fitch-kit" },
    { official: false },
  );
  passed(result);
  assert.equal(result.outputs["forkRef"], mainSha);
  assert.equal(result.lanes.length, 1);
  assert.ok(result.lanes.every((lane) => lane["host"] === "fork"));
  assert.deepEqual(result.requests, [
    mainUrl,
    "https://api.github.com/repos/fitchmultz/pi-fitch-kit/commits/main",
    `https://api.github.com/repos/fitchmultz/pi-fitch-kit/contents/package.json?ref=${sourceSha}`,
  ]);
});

await test("static gates run once per frozen source only for complete split contracts", async (t) => {
  const scripts = { "check:static": "lint", "check:runtime": "test" };
  const result = await resolveFixture(
    t,
    {
      REPOSITORY:
        "fitchmultz/pi-subagents,fitchmultz/macuse,fitchmultz/pi-subagents,fitchmultz/pi-fitch-kit",
    },
    {
      manifests: {
        "pi-subagents": { scripts },
        macuse: { scripts },
        "pi-fitch-kit": { scripts: { "check:runtime": "test" } },
      },
    },
  );
  passed(result);
  assert.deepEqual(readRecord(JSON.parse(string(result.outputs["static-matrix"])))["include"], [
    {
      repo: "pi-subagents",
      repository: "fitchmultz/pi-subagents",
      ref: sourceSha,
      os: "ubuntu-latest",
    },
    { repo: "macuse", repository: "fitchmultz/macuse", ref: sourceSha, os: "ubuntu-latest" },
  ]);
  assert.deepEqual(platformLabels(result.lanes, "macuse"), ["macos-latest/26", "macos-latest/26"]);
  assert.equal(result.lanes.filter((lane) => lane["hasStatic"] === true).length, 6);
  assert.ok(result.lanes.every((lane) => lane["hasStatic"] === (lane["repo"] !== "pi-fitch-kit")));
});

await test("docs-only resolves just the static job at the selected commit without fetching either host", async (t) => {
  const env = { DOCS_ONLY: "true", REPOSITORY: "fitchmultz/macuse", SOURCE_REF: sourceSha };
  const scripts = { "check:static": "lint", "check:runtime": "test" };
  const result = await resolveFixture(t, env, { manifests: { macuse: { scripts } } });
  assert.ifError(result.error);
  assert.deepEqual(result.requests, [
    `https://api.github.com/repos/fitchmultz/macuse/commits/${sourceSha}`,
    `https://api.github.com/repos/fitchmultz/macuse/contents/package.json?ref=${sourceSha}`,
  ]);
  assert.deepEqual(result.outputs["matrix"], '{"include":[]}');
  assert.deepEqual(readRecord(JSON.parse(string(result.outputs["static-matrix"])))["include"], [
    { repo: "macuse", repository: env.REPOSITORY, ref: sourceSha, os: "ubuntu-latest" },
  ]);

  const missing = await resolveFixture(t, env);
  assert.match(missing.error?.message ?? "", /macuse.*check:static/);
  assert.deepEqual(missing.outputs, {});
});

await test("official-only selection preserves every official lane without resolving the fork", async (t) => {
  const both = await resolveFixture(t, { HOST: "both" });
  const official = await resolveFixture(t, { HOST: "official" });
  passed(both);
  passed(official);
  assert.deepEqual(
    official.lanes,
    both.lanes.filter((lane) => lane["host"] === "official"),
  );
  assert.equal(official.lanes.length, 14);
  assert.equal(official.outputs["forkRef"], "");
  assert.equal(official.requests.includes(mainUrl), false);
});

await test("invalid host selectors fail closed before fetching or emitting outputs", async (t) => {
  for (const HOST of ["", "Official", "none", "Fork", "fork ", "all"]) {
    const result = await resolveFixture(t, { HOST });
    assert.match(result.error?.message ?? "", /Host must be both, official or fork/);
    assert.deepEqual(result.outputs, {});
    assert.deepEqual(result.requests, []);
  }
});

const scopedInventory = [
  {
    repo: "pi-fitch-kit",
    extraPlatforms: ["macos-latest"],
    darwinPaths: ["native/**/*.swift", ".github/workflows/native.yml", "package-lock.json"],
  },
];
const prEnvironment = {
  REPOSITORY: "fitchmultz/pi-fitch-kit",
  EVENT: "pull_request",
  PR_NUMBER: "42",
  SOURCE_REF: sourceSha,
};
const pullUrl = "https://api.github.com/repos/fitchmultz/pi-fitch-kit/pulls/42";
const linuxLanes = ["ubuntu-latest/26", "ubuntu-latest/26"];
const allLanes = [...linuxLanes, "macos-latest/26", "macos-latest/26"];
const docsPage = Array.from({ length: 100 }, (_, index) => ({
  filename: `docs/${index}.md`,
}));

/** @param {number} page */
const filesUrl = (page) => `${pullUrl}/files?per_page=100&page=${page}`;

/** @param {object[]} files @param {number} nextPage */
const nextFiles = (files, nextPage) =>
  Response.json(files, { headers: { link: `<${filesUrl(nextPage)}>; rel="next"` } });

await test("platform overrides filter runtime lanes only, without fetching PR files", async (t) => {
  for (const PLATFORMS of ["linux", "all"]) {
    const result = await resolveFixture(
      t,
      { ...prEnvironment, PLATFORMS },
      {
        inventory: scopedInventory,
      },
    );
    passed(result);
    assert.deepEqual(
      platformLabels(result.lanes, "pi-fitch-kit"),
      PLATFORMS === "linux" ? linuxLanes : allLanes,
    );
    assert.ok(result.requests.every((url) => !url.includes("/pulls/")));
  }

  const linuxFleet = await resolveFixture(
    t,
    { REPOSITORY: "all", PLATFORMS: "linux", FLEET_RUN: "true" },
    { manifests: { macuse: { scripts: { "check:static": "lint", "check:runtime": "test" } } } },
  );
  passed(linuxFleet);
  assert.equal(linuxFleet.lanes.length, 22);
  assert.deepEqual(platformLabels(linuxFleet.lanes, "macuse"), []);
  assert.deepEqual(
    records(readRecord(JSON.parse(string(linuxFleet.outputs["static-matrix"])))["include"]),
    [{ repo: "macuse", repository: "fitchmultz/macuse", ref: sourceSha, os: "ubuntu-latest" }],
  );
});

await test("automation PRs keep primary macOS lanes without dropping extras from full fleet runs", async (t) => {
  const scoped = await resolveFixture(t, {
    PLATFORMS: "fleet-pr",
    EVENT: "pull_request",
    FLEET_RUN: "true",
  });
  const all = await resolveFixture(t, {
    PLATFORMS: "all",
    EVENT: "workflow_dispatch",
    FLEET_RUN: "true",
  });
  passed(scoped);
  passed(all);
  assert.equal(scoped.lanes.length, 24);
  assert.equal(all.lanes.length, 28);
  assert.deepEqual(platformLabels(scoped.lanes, "macuse"), ["macos-latest/26", "macos-latest/26"]);
  for (const repo of ["pi-subagents", "pi-apply-edits"]) {
    assert.deepEqual(platformLabels(scoped.lanes, repo), linuxLanes);
    assert.deepEqual(platformLabels(all.lanes, repo), allLanes);
  }
});

await test("an unsplit macOS-only package cannot qualify with an empty runtime matrix", async (t) => {
  const inventory = [{ repo: "pi-fitch-kit", os: "macos-latest", darwinPaths: ["native/**"] }];
  const options = {
    inventory,
    /** @param {URL} url */
    pullRequest: (url) =>
      url.href === filesUrl(1)
        ? Response.json([{ filename: "docs/README.md" }])
        : Response.json({ changed_files: 1, merge_commit_sha: sourceSha }),
  };
  const auto = await resolveFixture(t, prEnvironment, options);
  passed(auto);
  assert.deepEqual(platformLabels(auto.lanes, "pi-fitch-kit"), [
    "macos-latest/26",
    "macos-latest/26",
  ]);

  const linux = await resolveFixture(t, { ...prEnvironment, PLATFORMS: "linux" }, options);
  assert.match(linux.error?.message ?? "", /No qualification jobs .* with platforms: linux/);
  assert.deepEqual(linux.outputs, {});

  const manifests = {
    "pi-fitch-kit": { scripts: { "check:static": "lint", "check:runtime": "test" } },
  };
  for (const PLATFORMS of ["auto", "linux"]) {
    const split = await resolveFixture(
      t,
      { ...prEnvironment, PLATFORMS },
      { ...options, manifests },
    );
    assert.ifError(split.error);
    assert.deepEqual(split.lanes, []);
    assert.deepEqual(
      records(readRecord(JSON.parse(string(split.outputs["static-matrix"])))["include"]),
      [
        {
          repository: "fitchmultz/pi-fitch-kit",
          repo: "pi-fitch-kit",
          ref: sourceSha,
          os: "macos-latest",
        },
      ],
    );
  }
});

await test("invalid platform selectors fail before resolving hosts or emitting outputs", async (t) => {
  for (const PLATFORMS of ["", "Linux", "macos", "all ", "none"]) {
    const result = await resolveFixture(t, { PLATFORMS });
    assert.match(result.error?.message ?? "", /Platforms must be auto, all, linux or fleet-pr/);
    assert.deepEqual(result.outputs, {});
    assert.deepEqual(result.requests, []);
  }
});

await test("auto retains configured macOS lanes outside caller PRs or without a Darwin path list", async (t) => {
  for (const environment of [
    { EVENT: "push" },
    { EVENT: "schedule" },
    { EVENT: "workflow_call" },
    { EVENT: "workflow_dispatch" },
    { FLEET_RUN: "true" },
    { PR_NUMBER: "" },
  ]) {
    const result = await resolveFixture(
      t,
      { ...prEnvironment, ...environment, PLATFORMS: "auto" },
      { inventory: scopedInventory },
    );
    passed(result);
    assert.deepEqual(platformLabels(result.lanes, "pi-fitch-kit"), allLanes);
    assert.ok(result.requests.every((url) => !url.includes("/pulls/")));
  }

  const macuse = await resolveFixture(t, { ...prEnvironment, REPOSITORY: "fitchmultz/macuse" });
  passed(macuse);
  assert.deepEqual(platformLabels(macuse.lanes, "macuse"), ["macos-latest/26", "macos-latest/26"]);
  assert.ok(macuse.requests.every((url) => !url.includes("/pulls/")));
});

await test("auto restores both macOS lanes for Darwin changes on later PR pages, including renames out of native paths", async (t) => {
  for (const match of [
    { filename: "native/cli/runner.swift", status: "removed" },
    {
      filename: "docs/moved.md",
      previous_filename: ".github/workflows/native.yml",
      status: "renamed",
    },
    { filename: "package-lock.json" },
  ]) {
    const result = await resolveFixture(t, prEnvironment, {
      inventory: scopedInventory,
      pullRequest: (url) => {
        if (url.href === filesUrl(1)) {
          return nextFiles(docsPage, 2);
        }
        assert.equal(url.href, filesUrl(2));
        return Response.json([match]);
      },
    });
    passed(result);
    assert.deepEqual(platformLabels(result.lanes, "pi-fitch-kit"), allLanes);
    assert.deepEqual(
      result.requests.filter((url) => url.includes("/pulls/")),
      [filesUrl(1), filesUrl(2)],
    );
  }
});

await test("auto skips macOS only with a complete non-matching PR file list for the tested commit", async (t) => {
  for (const pr of [
    { merge_commit_sha: sourceSha },
    { merge_commit_sha: mainSha, head: { sha: sourceSha } },
  ]) {
    const result = await resolveFixture(t, prEnvironment, {
      inventory: scopedInventory,
      pullRequest: (url) => {
        if (url.href === filesUrl(1)) {
          return nextFiles(docsPage, 2);
        }
        if (url.href === filesUrl(2)) {
          return Response.json([{ filename: "native/cli/README.md" }]);
        }
        assert.equal(url.href, pullUrl);
        return Response.json({ changed_files: 101, ...pr });
      },
    });
    passed(result);
    assert.deepEqual(platformLabels(result.lanes, "pi-fitch-kit"), linuxLanes);
    assert.deepEqual(
      result.requests.filter((url) => url.includes("/pulls/")),
      [filesUrl(1), filesUrl(2), pullUrl],
    );
  }
});

await test("auto matches wildcard Darwin paths through hidden files and directories", async (t) => {
  /** @type {[string, string][]} */
  const cases = [
    ["native/**/*.swift", "native/.hidden/a.swift"],
    ["native/*.swift", "native/.helper.swift"],
    ["**", ".github/workflows/a.yml"],
  ];
  for (const [pattern, filename] of cases) {
    const result = await resolveFixture(t, prEnvironment, {
      inventory: [
        { repo: "pi-fitch-kit", extraPlatforms: ["macos-latest"], darwinPaths: [pattern] },
      ],
      pullRequest: (url) =>
        url.href === filesUrl(1)
          ? Response.json([{ filename }])
          : Response.json({ changed_files: 1, merge_commit_sha: sourceSha }),
    });
    passed(result);
    assert.deepEqual(
      platformLabels(result.lanes, "pi-fitch-kit"),
      allLanes,
      `${pattern}: ${filename}`,
    );
  }
});

await test("auto keeps macOS when PR file evidence is unavailable, truncated, or stale", async (t) => {
  /** @type {[string, (url:URL) => Response][]} */
  const responses = [
    ["unavailable", () => Response.json({ message: "Resource not accessible" }, { status: 403 })],
    ["empty", () => Response.json([])],
    [
      "missing previous name",
      () => Response.json([{ filename: "docs/moved.md", status: "renamed" }]),
    ],
    [
      "truncated",
      (url) =>
        url.href === filesUrl(1)
          ? Response.json(docsPage)
          : Response.json({ changed_files: 101, merge_commit_sha: sourceSha }),
    ],
    [
      "newer PR commit",
      (url) =>
        url.href === filesUrl(1)
          ? Response.json(docsPage)
          : Response.json({
              changed_files: 100,
              merge_commit_sha: mainSha,
              head: { sha: forkSha },
            }),
    ],
  ];
  for (const [name, pullRequest] of responses) {
    const result = await resolveFixture(t, prEnvironment, {
      inventory: scopedInventory,
      pullRequest,
    });
    passed(result);
    assert.deepEqual(platformLabels(result.lanes, "pi-fitch-kit"), allLanes, name);
    const warning = new Map([
      ["unavailable", "HTTP 403"],
      ["missing previous name", "previous PR file name"],
    ]).get(name);
    if (warning === undefined) {
      assert.deepEqual(result.warnings, [], name);
    } else {
      assert.equal(result.warnings.length, 1, name);
      const message = result.warnings[0] ?? "";
      assert.match(message, /^Could not scope macOS for fitchmultz\/pi-fitch-kit#42: /);
      assert.ok(message.includes(warning), name);
    }
  }

  const capped = await resolveFixture(t, prEnvironment, {
    inventory: scopedInventory,
    pullRequest: (url) => {
      const page = Number(url.searchParams.get("page"));
      return page === 30 ? Response.json(docsPage) : nextFiles(docsPage, page + 1);
    },
  });
  passed(capped);
  assert.deepEqual(platformLabels(capped.lanes, "pi-fitch-kit"), allLanes);
  assert.equal(capped.requests.filter((url) => url.includes("/pulls/")).length, 30);
});

await test("failed or invalid maintained-main resolution emits no qualification outputs", async (t) => {
  t.mock.method(timers, "setTimeout", async () => undefined);
  for (const options of [{ mainStatus: 503 }, { main: { sha: "main" } }, { main: {} }]) {
    const result = await resolveFixture(t, { HOST: "fork" }, { official: false, ...options });
    assert.match(
      result.error?.message ?? "",
      /HTTP 503|Fork host must be pinned to a full commit SHA/,
    );
    assert.deepEqual(result.outputs, {});
    assert.deepEqual(
      result.requests,
      options.mainStatus === 503 ? [mainUrl, mainUrl, mainUrl, mainUrl, mainUrl] : [mainUrl],
    );
  }
});

await test("unknown repositories and nonimmutable fork targets still fail closed", async (t) => {
  for (const environment of [
    { HOST: "fork", REPOSITORY: "fitchmultz/unknown" },
    { HOST: "both", REPOSITORY: "fitchmultz/pi-fitch-kit,fitchmultz/unknown" },
    { HOST: "both", REPOSITORY: "fitchmultz/pi-fitch-kit," },
    { HOST: "fork", FORK_REF: "main" },
  ]) {
    const result = await resolveFixture(t, environment);
    assert.match(
      result.error?.message ?? "",
      /No applicable fleet repository|Fork host must be pinned to a full commit SHA/,
    );
    assert.deepEqual(result.outputs, {});
    assert.deepEqual(result.requests, []);
  }
});

await test("comma-separated repository selection resolves only the listed repositories in order", async (t) => {
  const result = await resolveFixture(t, {
    REPOSITORY: "fitchmultz/pi-fitch-kit,fitchmultz/pi-zai-mcp",
  });
  passed(result);
  assert.deepEqual(
    [...new Set(result.lanes.map((lane) => lane["repo"]))],
    ["pi-fitch-kit", "pi-zai-mcp"],
  );
  assert.equal(result.lanes.length, 4);
  assert.equal(result.outputs["testedTree"], "");
});

await test("unlisted caller repositories derive lanes from their own package.json when ALLOW_UNLISTED=true", async (t) => {
  const linux = await resolveFixture(
    t,
    { REPOSITORY: "fitchmultz/pi-followups", ALLOW_UNLISTED: "true", SOURCE_REF: sourceSha },
    {
      manifests: {
        "pi-followups": {
          name: "@fitchmultz/pi-followups",
          private: true,
          pi: { extensions: ["./extensions/followups.ts"] },
        },
      },
    },
  );
  passed(linux);
  assert.deepEqual(
    linux.lanes.map(({ repo, os, node, host }) => ({ repo, os, node, host })),
    [
      { repo: "pi-followups", os: "ubuntu-latest", node: "26", host: "official" },
      { repo: "pi-followups", os: "ubuntu-latest", node: "26", host: "fork" },
    ],
  );

  const mac = await resolveFixture(
    t,
    { REPOSITORY: "fitchmultz/pi-mac-only", ALLOW_UNLISTED: "true", SOURCE_REF: sourceSha },
    {
      manifests: {
        "pi-mac-only": {
          name: "@fitchmultz/pi-mac-only",
          private: true,
          os: ["darwin"],
          scripts: { "check:static": "lint", "check:runtime": "test" },
          pi: { extensions: ["./index.ts"] },
        },
      },
    },
  );
  passed(mac);
  assert.deepEqual(readRecord(JSON.parse(string(mac.outputs["static-matrix"])))["include"], [
    {
      repo: "pi-mac-only",
      repository: "fitchmultz/pi-mac-only",
      ref: sourceSha,
      os: "macos-latest",
    },
  ]);
  assert.deepEqual(
    mac.lanes.map(({ os, node, host }) => ({ os, node, host })),
    [
      { os: "macos-latest", node: "26", host: "official" },
      { os: "macos-latest", node: "26", host: "fork" },
    ],
  );
});
await test("unsupported runner OS values cannot enter any platform mode, including static jobs", async (t) => {
  const os = "windows-latest";
  for (const PLATFORMS of ["all", "auto", "linux", "fleet-pr"]) {
    const result = await resolveFixture(
      t,
      { REPOSITORY: "fitchmultz/pi-fitch-kit", PLATFORMS, HOST: "fork", FORK_REF: forkSha },
      { inventory: [{ repo: "pi-fitch-kit", os }] },
    );
    assert.match(result.error?.message ?? "", /Unsupported runner OS: windows-latest/);
    assert.deepEqual(result.outputs, {});
  }
  const result = await resolveFixture(
    t,
    { REPOSITORY: "fitchmultz/pi-fitch-kit", DOCS_ONLY: "true" },
    {
      inventory: [{ repo: "pi-fitch-kit", staticOs: os }],
      manifests: {
        "pi-fitch-kit": { scripts: { "check:static": "lint", "check:runtime": "test" } },
      },
    },
  );
  assert.match(result.error?.message ?? "", /Unsupported runner OS: windows-latest/);
  assert.deepEqual(result.outputs, {});
});

await test("empty Darwin path lists match nothing, and ! and # prefixes are literal", async (t) => {
  /** @type {[string[], string, string[]][]} */
  const cases = [
    [[], "native/cli.swift", linuxLanes],
    [["#native.yml"], "#native.yml", allLanes],
    [["!native.yml"], "!native.yml", allLanes],
    [["!native.yml"], "docs/README.md", linuxLanes],
  ];
  for (const [darwinPaths, filename, lanes] of cases) {
    const result = await resolveFixture(t, prEnvironment, {
      inventory: [{ repo: "pi-fitch-kit", extraPlatforms: ["macos-latest"], darwinPaths }],
      pullRequest: (url) =>
        url.href === filesUrl(1)
          ? Response.json([{ filename }])
          : Response.json({ changed_files: 1, merge_commit_sha: sourceSha }),
    });
    passed(result);
    assert.deepEqual(platformLabels(result.lanes, "pi-fitch-kit"), lanes);
    assert.deepEqual(result.warnings, []);
  }
});

await test("unlisted selection permits only a single valid slug and never overrides a listed entry", async (t) => {
  for (const REPOSITORY of [
    "fitchmultz/pi-fitch-kit,fitchmultz/unknown",
    "fitchmultz/..",
    "fitchmultz/.",
  ]) {
    const result = await resolveFixture(t, { REPOSITORY, ALLOW_UNLISTED: "true" });
    assert.match(result.error?.message ?? "", /No applicable fleet repository/);
    assert.deepEqual(result.outputs, {});
    assert.deepEqual(result.requests, []);
  }
  const listed = await resolveFixture(
    t,
    { REPOSITORY: "fitchmultz/pi-fitch-kit", ALLOW_UNLISTED: "true" },
    { manifests: { "pi-fitch-kit": { os: ["darwin"] } } },
  );
  passed(listed);
  assert.deepEqual(platformLabels(listed.lanes, "pi-fitch-kit"), linuxLanes);
});

await test("invalid or duplicate inventory repositories fail before selecting any targets", async (t) => {
  for (const [inventory, expected] of /** @type {[FleetEntry[], RegExp][]} */ ([
    [
      [{ repo: "pi-fitch-kit" }, { repo: "pi-fitch-kit" }],
      /Duplicate fleet.json repository: pi-fitch-kit/,
    ],
    [[{ repo: "pi-fitch-kit" }, { repo: ".." }], /Invalid fleet.json repository slug/],
  ])) {
    const result = await resolveFixture(
      t,
      { REPOSITORY: "fitchmultz/pi-fitch-kit" },
      { inventory },
    );
    assert.match(result.error?.message ?? "", expected);
    assert.deepEqual(result.outputs, {});
    assert.deepEqual(result.requests, []);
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

await test("resolve-matrix CLI freezes a source and emits the pinned fork lane offline", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-matrix-cli-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const output = join(root, "output");
  const repository = "fitchmultz/pi-fitch-kit";
  const api = `https://api.github.com/repos/${repository}`;
  const responses = {
    [`${api}/commits/main`]: sourceCommitResponse,
    [`${api}/contents/package.json?ref=${sourceSha}`]: { content: "e30=", encoding: "base64" },
  };
  const preload = `
    const responses = ${JSON.stringify(responses)};
    globalThis.fetch = async (url) => {
      if (!Object.hasOwn(responses, url)) throw new Error("Unexpected request: " + url);
      return Response.json(responses[url]);
    };
  `;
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
  assert.equal(outputs["testedTree"], sourceCommitResponse.commit.tree.sha);
  assert.equal(outputs["officialVersion"], "");
  assert.equal(outputs["officialInstallerSha256"], "");
});
