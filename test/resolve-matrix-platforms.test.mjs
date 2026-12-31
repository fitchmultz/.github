import assert from "node:assert/strict";
import test from "node:test";
import {
  forkSha,
  mainSha,
  passed,
  platformLabels,
  resolveFixture,
  sourceSha,
} from "./fixtures/resolve-matrix-fixture.mjs";

/** @import { FleetEntry } from "../scripts/fleet.mjs" */

const splitScripts = { "check:static": "lint", "check:runtime": "test" };
/** @type {readonly FleetEntry[]} */
const scopedInventory = [
  {
    repo: "pi-fitch-kit",
    extraPlatforms: ["macos-latest"],
    darwinPaths: ["native/**/*.swift", ".github/workflows/native.yml"],
  },
];
/** @type {readonly FleetEntry[]} */
const mixedFleet = [
  { repo: "pi-subagents", extraPlatforms: ["macos-latest"] },
  { repo: "macuse", os: "macos-latest", staticOs: "ubuntu-latest" },
];
const prEnv = {
  REPOSITORY: "fitchmultz/pi-fitch-kit",
  EVENT: "pull_request",
  PR_NUMBER: "42",
  SOURCE_REF: sourceSha,
};
const pullUrl = "https://api.github.com/repos/fitchmultz/pi-fitch-kit/pulls/42";
const linuxLanes = ["ubuntu-latest/26", "ubuntu-latest/26"];
const macLanes = ["macos-latest/26", "macos-latest/26"];
const allLanes = [...linuxLanes, ...macLanes];
const docsPage = Array.from({ length: 100 }, (_, index) => ({ filename: `docs/${index}.md` }));

/** @param {number} page */
const filesUrl = (page) => `${pullUrl}/files?per_page=100&page=${page}`;
/** @param {object[]} files @param {number} nextPage */
const nextFiles = (files, nextPage) =>
  Response.json(files, { headers: { link: `<${filesUrl(nextPage)}>; rel="next"` } });

await test("platform overrides filter runtime lanes without fetching PR files and keep primary macOS in fleet-pr", async (t) => {
  for (const PLATFORMS of ["linux", "all"]) {
    const result = await resolveFixture(t, { ...prEnv, PLATFORMS }, { inventory: scopedInventory });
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
    { inventory: mixedFleet, manifests: { macuse: { scripts: splitScripts } } },
  );
  passed(linuxFleet);
  assert.deepEqual(platformLabels(linuxFleet.lanes, "pi-subagents"), linuxLanes);
  assert.deepEqual(platformLabels(linuxFleet.lanes, "macuse"), []);
  assert.deepEqual(linuxFleet.staticJobs, [
    { repo: "macuse", repository: "fitchmultz/macuse", ref: sourceSha, os: "ubuntu-latest" },
  ]);

  const fleetPr = await resolveFixture(
    t,
    { PLATFORMS: "fleet-pr", EVENT: "pull_request", FLEET_RUN: "true" },
    { inventory: mixedFleet },
  );
  const fullFleet = await resolveFixture(
    t,
    { PLATFORMS: "all", EVENT: "workflow_dispatch", FLEET_RUN: "true" },
    { inventory: mixedFleet },
  );
  passed(fleetPr);
  passed(fullFleet);
  assert.deepEqual(platformLabels(fleetPr.lanes, "macuse"), macLanes);
  assert.deepEqual(platformLabels(fleetPr.lanes, "pi-subagents"), linuxLanes);
  assert.deepEqual(platformLabels(fullFleet.lanes, "pi-subagents"), allLanes);
});

await test("an unsplit macOS-only package cannot qualify with an empty runtime matrix", async (t) => {
  const options = {
    inventory: [{ repo: "pi-fitch-kit", os: "macos-latest", darwinPaths: ["native/**"] }],
    /** @param {URL} url */
    pullRequest: (url) =>
      url.href === filesUrl(1)
        ? Response.json([{ filename: "docs/README.md" }])
        : Response.json({ changed_files: 1, merge_commit_sha: sourceSha }),
  };
  const auto = await resolveFixture(t, prEnv, options);
  passed(auto);
  assert.deepEqual(platformLabels(auto.lanes, "pi-fitch-kit"), macLanes);

  const linux = await resolveFixture(t, { ...prEnv, PLATFORMS: "linux" }, options);
  assert.match(linux.error?.message ?? "", /No qualification jobs .* with platforms: linux/);
  assert.deepEqual(linux.outputs, {});

  const manifests = { "pi-fitch-kit": { scripts: splitScripts } };
  for (const PLATFORMS of ["auto", "linux"]) {
    const split = await resolveFixture(t, { ...prEnv, PLATFORMS }, { ...options, manifests });
    assert.ifError(split.error);
    assert.deepEqual(split.lanes, []);
    assert.deepEqual(split.staticJobs, [
      {
        repository: "fitchmultz/pi-fitch-kit",
        repo: "pi-fitch-kit",
        ref: sourceSha,
        os: "macos-latest",
      },
    ]);
  }
});

await test("unsupported runner OS values are rejected for both runtime and static jobs", async (t) => {
  const os = "windows-latest";
  for (const PLATFORMS of ["auto", "fleet-pr"]) {
    const result = await resolveFixture(
      t,
      { REPOSITORY: "fitchmultz/pi-fitch-kit", PLATFORMS, HOST: "fork", FORK_REF: forkSha },
      { inventory: [{ repo: "pi-fitch-kit", os }] },
    );
    assert.match(result.error?.message ?? "", /Unsupported runner OS: windows-latest/);
    assert.deepEqual(result.outputs, {});
  }
  const staticOnly = await resolveFixture(
    t,
    { REPOSITORY: "fitchmultz/pi-fitch-kit", DOCS_ONLY: "true" },
    {
      inventory: [{ repo: "pi-fitch-kit", staticOs: os }],
      manifests: { "pi-fitch-kit": { scripts: splitScripts } },
    },
  );
  assert.match(staticOnly.error?.message ?? "", /Unsupported runner OS: windows-latest/);
  assert.deepEqual(staticOnly.outputs, {});
});

await test("auto retains macOS lanes outside caller PRs or without a Darwin path list", async (t) => {
  for (const env of [
    { EVENT: "push" },
    { FLEET_RUN: "true" },
    { PR_NUMBER: "" },
    { PR_NUMBER: "0" },
  ]) {
    const result = await resolveFixture(
      t,
      { ...prEnv, ...env, PLATFORMS: "auto" },
      { inventory: scopedInventory },
    );
    passed(result);
    assert.deepEqual(platformLabels(result.lanes, "pi-fitch-kit"), allLanes);
    assert.ok(result.requests.every((url) => !url.includes("/pulls/")));
  }
  const withoutPaths = await resolveFixture(
    t,
    { ...prEnv, REPOSITORY: "fitchmultz/macuse" },
    { inventory: [{ repo: "macuse", os: "macos-latest" }] },
  );
  passed(withoutPaths);
  assert.deepEqual(platformLabels(withoutPaths.lanes, "macuse"), macLanes);
  assert.ok(withoutPaths.requests.every((url) => !url.includes("/pulls/")));
});

await test("auto restores macOS for Darwin changes across pagination, renames, hidden paths, and literal prefixes", async (t) => {
  for (const match of [
    { filename: "native/cli/runner.swift", status: "removed" },
    {
      filename: "docs/moved.md",
      previous_filename: ".github/workflows/native.yml",
      status: "renamed",
    },
  ]) {
    const result = await resolveFixture(t, prEnv, {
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

  /** @type {[string[], string, string[]][]} */
  const patterns = [
    [["native/**/*.swift"], "native/.hidden/a.swift", allLanes],
    [["native/*.swift"], "native/.helper.swift", allLanes],
    [["**"], ".github/workflows/a.yml", allLanes],
    [[], "native/cli.swift", linuxLanes],
    [["#native.yml"], "#native.yml", allLanes],
    [["!native.yml"], "!native.yml", allLanes],
    [["!native.yml"], "docs/README.md", linuxLanes],
  ];
  for (const [darwinPaths, filename, expected] of patterns) {
    const result = await resolveFixture(t, prEnv, {
      inventory: [{ repo: "pi-fitch-kit", extraPlatforms: ["macos-latest"], darwinPaths }],
      pullRequest: (url) =>
        url.href === filesUrl(1)
          ? Response.json([{ filename }])
          : Response.json({ changed_files: 1, merge_commit_sha: sourceSha }),
    });
    passed(result);
    assert.deepEqual(platformLabels(result.lanes, "pi-fitch-kit"), expected, filename);
    assert.deepEqual(result.warnings, []);
  }
});

await test("auto skips macOS only with a complete non-matching PR file list for the tested commit", async (t) => {
  for (const pr of [
    { merge_commit_sha: sourceSha },
    { merge_commit_sha: mainSha, head: { sha: sourceSha } },
  ]) {
    const result = await resolveFixture(t, prEnv, {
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

await test("auto keeps macOS when PR file evidence is unavailable, truncated, stale, or hits the 3000-file cap", async (t) => {
  /** @type {[string, (url: URL) => Response, string | undefined][]} */
  const responses = [
    ["unavailable", () => Response.json({}, { status: 403 }), "HTTP 403"],
    ["empty", () => Response.json([]), undefined],
    [
      "missing previous name",
      () => Response.json([{ filename: "docs/moved.md", status: "renamed" }]),
      "previous PR file name",
    ],
    [
      "truncated",
      (url) =>
        url.href === filesUrl(1)
          ? Response.json(docsPage)
          : Response.json({ changed_files: 101, merge_commit_sha: sourceSha }),
      undefined,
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
      undefined,
    ],
  ];
  for (const [name, pullRequest, warning] of responses) {
    const result = await resolveFixture(t, prEnv, { inventory: scopedInventory, pullRequest });
    passed(result);
    assert.deepEqual(platformLabels(result.lanes, "pi-fitch-kit"), allLanes, name);
    if (warning === undefined) {
      assert.deepEqual(result.warnings, [], name);
    } else {
      assert.equal(result.warnings.length, 1, name);
      assert.match(
        result.warnings[0] ?? "",
        /^Could not scope macOS for fitchmultz\/pi-fitch-kit#42: /,
      );
      assert.ok((result.warnings[0] ?? "").includes(warning), name);
    }
  }

  const capped = await resolveFixture(t, prEnv, {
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
