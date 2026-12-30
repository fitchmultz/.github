import fleet from "../fleet.json" with { type: "json" };
import { fleetLanes, readRecord, records, runnerPlatform, string } from "../scripts/common.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  evidence,
  failureReports,
  matchIssues,
  reportKey,
  retiredIssues,
} from "../scripts/report-canary.mjs";

const script = fileURLToPath(new URL("../scripts/report-canary.mjs", import.meta.url));
const pass = {
  repo: "pi-fitch-kit",
  flavor: "official",
  lane: "official",
  host: { version: "0.86.1", provenance: { version: "0.86.1" } },
  platform: "linux",
  node: "v26.13.1",
  source: "a".repeat(40),
  result: "passed",
};
const fork = {
  ...pass,
  flavor: "fork",
  lane: "fork",
  host: { version: "0.86.1", provenance: { ref: "b".repeat(40) } },
};
const run = "https://github.com/fitchmultz/.github/actions/runs/123";
const inventory = [{ repo: "pi-fitch-kit", kind: "extension", nodes: ["26"] }];

/**
 * @typedef {{
 *   url: string,
 *   method: string,
 *   headers: Record<string, string>,
 *   body: unknown,
 * }} RecordedCall
 */

/**
 * @typedef {{
 *   status: number,
 *   statusText?: string,
 *   headers?: Record<string, string>,
 *   bodyText?: string,
 *   json?: unknown,
 * }} MockResponseSpec
 */

/**
 * Builds complete qualification artifacts for every repository in `fleet.json`.
 * @param {string} [failedRepo]
 * @returns {{ path: string, data: Record<string, unknown> }[]}
 */
function fullFleetArtifacts(failedRepo) {
  /** @type {{ path: string, data: Record<string, unknown> }[]} */
  const artifacts = [];
  for (const entry of fleet) {
    const lanes = fleetLanes(entry);
    for (const [index, lane] of lanes.entries()) {
      const isFailed = entry.repo === failedRepo && index === 0;
      const host =
        lane.host === "fork"
          ? { version: "0.86.1", provenance: { ref: "b".repeat(40) } }
          : { version: "0.86.1", provenance: { version: "0.86.1" } };
      artifacts.push({
        path: `${entry.repo}-${lane.host}-${lane.os}-${lane.node}-${String(index)}/qualification.json`,
        data: {
          repo: entry.repo,
          flavor: lane.host,
          lane: lane.host,
          host,
          platform: runnerPlatform(lane.os),
          node: `v${lane.node}.13.1`,
          source: "a".repeat(40),
          result: isFailed ? "failed" : "passed",
          ...(isFailed ? { phase: "package-contracts", error: "seeded failure" } : {}),
        },
      });
    }
  }
  return artifacts;
}

/**
 * Runs `scripts/report-canary.mjs` in an isolated subprocess with mocked GitHub REST responses.
 * Always unlinks `callsFile` before invocation and verifies clean process completion before reading.
 * @param {{
 *   artifacts?: { path: string, data: unknown }[],
 *   conclusion?: string,
 *   argv?: string[],
 *   ref?: string,
 *   defaultBranch?: string,
 *   selection?: string,
 *   runId?: string,
 *   issuesPages?: unknown[][],
 *   workflowRuns?: unknown[],
 *   overrides?: Record<string, MockResponseSpec>,
 * }} [options]
 */
function runCanary(options = {}) {
  const {
    artifacts = [],
    conclusion = "success",
    argv,
    ref = "refs/heads/main",
    defaultBranch = "main",
    selection = "all",
    runId = "123",
    issuesPages = [[]],
    workflowRuns = [],
    overrides = {},
  } = options;
  const root = mkdtempSync(join(tmpdir(), "pi-canary-harness-"));
  const evidenceDir = join(root, "evidence");
  const callsFile = join(root, "calls.json");
  mkdirSync(evidenceDir, { recursive: true });
  try {
    for (const artifact of artifacts) {
      const target = join(evidenceDir, artifact.path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, JSON.stringify(artifact.data));
    }
    rmSync(callsFile, { force: true });
    const cliArgs = argv ?? [evidenceDir, conclusion];
    const result = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "--eval",
        `
          import { writeFileSync } from "node:fs";
          import { pathToFileURL } from "node:url";
          const calls = [];
          const issuesPages = ${JSON.stringify(issuesPages)};
          const workflowRuns = ${JSON.stringify(workflowRuns)};
          const overrides = ${JSON.stringify(overrides)};
          const defaultBranch = ${JSON.stringify(defaultBranch)};
          globalThis.fetch = async (input, init = {}) => {
            const url = String(input);
            const method = init.method ?? "GET";
            const headers = {};
            for (const [key, value] of new Headers(init.headers).entries()) {
              headers[key] = value;
            }
            const body = typeof init.body === "string" ? JSON.parse(init.body) : null;
            calls.push({ url, method, headers, body });
            const override = overrides[method + " " + url] ?? overrides[url];
            if (override !== undefined) {
              const payload = override.bodyText !== undefined ? override.bodyText : JSON.stringify(override.json ?? {});
              return new Response(payload, {
                status: override.status,
                statusText: override.statusText ?? "",
                headers: override.headers ?? { "content-type": "application/json" },
              });
            }
            if (method === "GET") {
              if (url === "https://api.github.com/repos/fitchmultz/.github") {
                return Response.json({ default_branch: defaultBranch });
              }
              const pageMatch = /^https:\\/\\/api\\.github\\.com\\/repos\\/fitchmultz\\/\\.github\\/issues\\?state=all&per_page=100&page=(\\d+)$/.exec(url);
              if (pageMatch !== null) {
                const pageIndex = Number(pageMatch[1]) - 1;
                return Response.json(issuesPages[pageIndex] ?? []);
              }
              if (url === "https://api.github.com/repos/fitchmultz/.github/actions/workflows/pi-canary.yml/runs?branch=" + encodeURIComponent(defaultBranch) + "&status=completed&per_page=100") {
                return Response.json({ workflow_runs: workflowRuns });
              }
              throw new Error("Unexpected GitHub read: " + url);
            }
            return Response.json({});
          };
          process.argv = [process.execPath, ${JSON.stringify(script)}, ...${JSON.stringify(cliArgs)}];
          try {
            await import(pathToFileURL(${JSON.stringify(script)}));
          } finally {
            writeFileSync(${JSON.stringify(callsFile)}, JSON.stringify(calls));
          }
        `,
      ],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          GITHUB_REPOSITORY: "fitchmultz/.github",
          GITHUB_RUN_ID: runId,
          GH_TOKEN: "fixture-only",
          GITHUB_REF: ref,
          CANARY_REPOSITORY: selection,
        },
      },
    );
    assert.equal(result.error, undefined, result.error?.message);
    assert.equal(
      existsSync(callsFile),
      true,
      `Expected harness callsFile to be written (status=${String(result.status)}, stderr=${result.stderr})`,
    );
    /** @type {RecordedCall[]} */
    const calls = records(JSON.parse(readFileSync(callsFile, "utf8"))).map((call) => {
      const rawHeaders = readRecord(call.headers);
      /** @type {Record<string, string>} */
      const headers = {};
      for (const [key, value] of Object.entries(rawHeaders)) {
        headers[key] = string(value);
      }
      return {
        url: string(call.url),
        method: string(call.method),
        headers,
        body: call.body,
      };
    });
    return { result, calls };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

await test("one repository report keeps every host, Node and platform result together", () => {
  const reports = failureReports(
    [
      pass,
      fork,
      {
        ...pass,
        node: "v26.14.0",
        result: "failed",
        phase: "package-contracts",
        error: "seeded fixture failure",
      },
    ],
    run,
    inventory,
  );
  assert.equal(reports.length, 1);
  assert.ok(reports[0]);
  assert.equal(reports[0].key, reportKey("pi-fitch-kit"));
  assert.equal(reports[0].title, "Pi compatibility: pi-fitch-kit");
  assert.equal(reports[0].failed, true);
  assert.match(reports[0].body, /seeded fixture failure/);
  assert.match(reports[0].body, /Apple Silicon macOS and Linux/);
  assert.match(reports[0].body, /v26\.14\.0/);
  assert.match(reports[0].body, /--target 0\.86\.1/);
  assert.match(reports[0].body, new RegExp(`fork ${"b".repeat(40)}`));
  // New host identities update the same report instead of opening another issue.
  assert.equal(
    failureReports(
      [
        {
          ...pass,
          host: { version: "0.87.0", provenance: { version: "0.87.0" } },
          result: "failed",
        },
      ],
      `${run}4`,
      inventory,
    )[0]?.key,
    reports[0].key,
  );
});

await test("only evidence for every required host, platform and Node major can close a report", () => {
  /** @param {import("../scripts/report-canary.mjs").Evidence[]} results */
  const complete = (results) => failureReports(results, run, inventory)[0]?.complete;
  assert.equal(complete([pass, fork]), true);
  const [partial] = failureReports([pass], run, inventory);
  assert.ok(partial);
  assert.equal(partial.failed, false);
  assert.equal(partial.complete, false);
  assert.equal(complete([pass, { ...pass, node: "v26.14.0" }]), false);
  assert.equal(complete([pass, { ...fork, platform: "darwin" }]), false);
  assert.equal(complete([pass, { ...fork, node: "v22.21.0" }]), false);
  assert.equal(complete([pass, { ...fork, source: "c".repeat(40) }]), false);
  assert.equal(
    complete([
      { ...pass, source: "" },
      { ...fork, source: "" },
    ]),
    false,
  );
  const [unknown] = failureReports([{ ...pass, repo: "retired" }], run, inventory);
  assert.ok(unknown);
  assert.equal(unknown.complete, false);
});

await test("real fleet shapes enforce extraPlatforms, macOS-primary and multi-node matrices", () => {
  const extraInventory = [
    { repo: "pi-subagents", kind: "extension", extraPlatforms: ["macos-latest"] },
  ];
  const subLinuxOfficial = { ...pass, repo: "pi-subagents" };
  const subLinuxFork = { ...fork, repo: "pi-subagents" };
  const subDarwinOfficial = { ...subLinuxOfficial, platform: "darwin" };
  const subDarwinFork = { ...subLinuxFork, platform: "darwin" };
  assert.equal(
    failureReports([subLinuxOfficial, subLinuxFork, subDarwinOfficial], run, extraInventory)[0]
      ?.complete,
    false,
  );
  assert.equal(
    failureReports(
      [subLinuxOfficial, subLinuxFork, subDarwinOfficial, subDarwinFork],
      run,
      extraInventory,
    )[0]?.complete,
    true,
  );

  const macInventory = [
    { repo: "macuse", kind: "extension", os: "macos-latest", staticOs: "ubuntu-latest" },
  ];
  const macOfficial = { ...pass, repo: "macuse", platform: "darwin", runtimeOnly: true };
  const macFork = { ...fork, repo: "macuse", platform: "darwin", runtimeOnly: true };
  const macStatic = {
    repo: "macuse",
    lane: "static",
    source: pass.source,
    result: "passed",
  };
  assert.equal(
    failureReports(
      [{ ...macOfficial, platform: "linux" }, { ...macFork, platform: "linux" }, macStatic],
      run,
      macInventory,
    )[0]?.complete,
    false,
  );
  assert.equal(failureReports([macOfficial, macFork], run, macInventory)[0]?.complete, false);
  assert.equal(
    failureReports([macOfficial, macFork, macStatic], run, macInventory)[0]?.complete,
    true,
  );

  const multiNodeInventory = [{ repo: "pi-fitch-kit", kind: "extension", nodes: ["24", "26"] }];
  const node24Official = { ...pass, node: "v24.24.0" };
  const node24Fork = { ...fork, node: "v24.24.0" };
  assert.equal(
    failureReports([pass, fork, node24Official], run, multiNodeInventory)[0]?.complete,
    false,
  );
  assert.equal(
    failureReports([pass, fork, node24Official, node24Fork], run, multiNodeInventory)[0]?.complete,
    true,
  );
});

await test("completeness rejects mixed host identities, unresolved targets and dirty sources", () => {
  const extraInventory = [
    { repo: "pi-subagents", kind: "extension", extraPlatforms: ["macos-latest"] },
  ];
  const linuxOfficial = { ...pass, repo: "pi-subagents" };
  const linuxFork = { ...fork, repo: "pi-subagents" };
  const darwinOfficial = { ...linuxOfficial, platform: "darwin" };
  const darwinFork = { ...linuxFork, platform: "darwin" };

  assert.equal(
    failureReports(
      [
        linuxOfficial,
        linuxFork,
        {
          ...darwinOfficial,
          host: { version: "0.87.0", provenance: { version: "0.87.0" } },
        },
        darwinFork,
      ],
      run,
      extraInventory,
    )[0]?.complete,
    false,
    "mixed official host versions must not be complete",
  );
  assert.equal(
    failureReports(
      [
        linuxOfficial,
        linuxFork,
        darwinOfficial,
        {
          ...darwinFork,
          host: { version: "0.86.1", provenance: { ref: "c".repeat(40) } },
        },
      ],
      run,
      extraInventory,
    )[0]?.complete,
    false,
    "mixed fork host commits must not be complete",
  );
  assert.equal(
    failureReports([{ ...pass, host: undefined, target: undefined }, fork], run, inventory)[0]
      ?.complete,
    false,
    "missing host identity must not be complete",
  );
  assert.equal(
    failureReports([{ ...pass, host: undefined, target: "unresolved" }, fork], run, inventory)[0]
      ?.complete,
    false,
    "explicit unresolved target must not be complete",
  );
  assert.equal(
    failureReports([{ ...pass, sourceDirty: true }, fork], run, inventory)[0]?.complete,
    false,
    "dirty runtime source must not be complete",
  );
  assert.equal(
    failureReports(
      [
        { ...pass, runtimeOnly: true },
        { ...fork, runtimeOnly: true },
        {
          repo: pass.repo,
          lane: "static",
          source: pass.source,
          result: "passed",
          sourceDirty: true,
        },
      ],
      run,
      inventory,
    )[0]?.complete,
    false,
    "dirty static source must not be complete",
  );
});

await test("split contracts need static evidence from the tested source and emit --runtime-only repro", () => {
  const runtime = [
    { ...pass, runtimeOnly: true },
    { ...fork, runtimeOnly: true },
  ];
  const staticPass = { repo: pass.repo, lane: "static", source: pass.source, result: "passed" };
  /** @param {...import("../scripts/report-canary.mjs").Evidence} extra */
  const report = (...extra) => {
    const [result] = failureReports([...runtime, ...extra], run, inventory);
    assert.ok(result);
    return result;
  };
  assert.equal(report().complete, false);
  assert.equal(report({ ...staticPass, source: "another" }).complete, false);
  assert.equal(report(staticPass).complete, true);
  assert.equal(
    failureReports(
      [
        {
          repo: pass.repo,
          lane: "static",
          flavor: "official",
          platform: "linux",
          node: "v26.13.1",
          source: pass.source,
          result: "passed",
        },
        fork,
      ],
      run,
      inventory,
    )[0]?.complete,
    false,
    "static evidence carrying flavor/platform/node must never satisfy a runtime lane",
  );

  const failedStatic = report({ ...staticPass, result: "failed" });
  assert.equal(failedStatic.failed, true);
  assert.match(failedStatic.body, /npm run check:static/);
  assert.doesNotMatch(failedStatic.body, /undefined/);

  const [failedRuntime] = failureReports(
    [{ ...pass, runtimeOnly: true, result: "failed", error: "runtime broke" }],
    run,
    inventory,
  );
  assert.ok(failedRuntime);
  assert.match(failedRuntime.body, /^node scripts\/qualify\.mjs .* --published --runtime-only$/m);

  const [failedFull] = failureReports(
    [{ ...pass, runtimeOnly: false, result: "failed", error: "full broke" }],
    run,
    inventory,
  );
  assert.ok(failedFull);
  assert.match(failedFull.body, /^node scripts\/qualify\.mjs .* --published$/m);
  assert.doesNotMatch(failedFull.body, /--runtime-only/);
});

await test("published npm failures replay the published consumer check", () => {
  const [report] = failureReports(
    [{ ...pass, repo: "pi-oracle", result: "failed", phase: "published-npm" }],
    run,
  );
  assert.ok(report);
  assert.match(report.body, /^node scripts\/qualify\.mjs .* --published\b/m);
});

await test("provenance fallback chain prefers ref, then host.version, then provenance.version, then target", () => {
  /** @param {Partial<import("../scripts/report-canary.mjs").Evidence>} overrides */
  const bodyFor = (overrides) => {
    const [report] = failureReports([{ ...pass, result: "failed", ...overrides }], run, inventory);
    assert.ok(report);
    return report.body;
  };
  const sha = "d".repeat(40);
  assert.match(
    bodyFor({
      host: { version: "0.86.1", provenance: { ref: sha, version: "0.86.2" } },
      target: "0.87.0",
    }),
    new RegExp(`official ${sha}`),
  );
  assert.match(
    bodyFor({
      host: { version: "0.86.1", provenance: { version: "0.86.2" } },
      target: "0.87.0",
    }),
    /official 0\.86\.1/,
  );
  assert.match(
    bodyFor({
      host: { provenance: { version: "0.86.2" } },
      target: "0.87.0",
    }),
    /official 0\.86\.2/,
  );
  assert.match(
    bodyFor({
      host: undefined,
      target: "0.87.0",
      phase: "host-install",
    }),
    /official 0\.87\.0/,
  );
  assert.match(
    bodyFor({
      host: { version: "", provenance: { ref: "", version: "" } },
      target: "",
    }),
    /official unresolved/,
  );
});

await test("dynamic backtick fencing, empty-error fallback, shell quoting and secondaryErrors", () => {
  const [emptyError] = failureReports([{ ...pass, result: "failed", error: "" }], run, inventory);
  assert.ok(emptyError);
  assert.match(emptyError.body, /```text\nSee the failing job log\n```/);

  const [tripleBacktick] = failureReports(
    [{ ...pass, result: "failed", error: "before\n```js\nfail()\n```\nafter" }],
    run,
    inventory,
  );
  assert.ok(tripleBacktick);
  assert.match(tripleBacktick.body, /````text\nbefore\n```js\nfail\(\)\n```\nafter\n````/);

  const [quadBacktick] = failureReports(
    [{ ...pass, result: "failed", error: "````fence````" }],
    run,
    inventory,
  );
  assert.ok(quadBacktick);
  assert.match(quadBacktick.body, /`````text\n````fence````\n`````/);

  const [truncatedBacktick] = failureReports(
    [{ ...pass, result: "failed", error: `${"x".repeat(5005)}\`\`\`\`` }],
    run,
    inventory,
  );
  assert.ok(truncatedBacktick);
  assert.match(truncatedBacktick.body, /```text\nx{5000}\n```/);

  const [quotedRepro] = failureReports(
    [
      {
        ...pass,
        host: undefined,
        target: "0.86.1; rm -rf 'bad' $HOME",
        result: "failed",
        error: "bad target",
      },
    ],
    run,
    inventory,
  );
  assert.ok(quotedRepro);
  assert.match(
    quotedRepro.body,
    /--repo pi-fitch-kit --source \/path\/to\/checkout --host official --target '0\.86\.1; rm -rf '\\''bad'\\'' \$HOME' --output/,
  );

  const [noSecondary] = failureReports(
    [{ ...pass, result: "failed", error: "primary boom" }],
    run,
    inventory,
  );
  const [emptySecondary] = failureReports(
    [{ ...pass, result: "failed", error: "primary boom", secondaryErrors: [] }],
    run,
    inventory,
  );
  assert.ok(noSecondary && emptySecondary);
  assert.equal(emptySecondary.body, noSecondary.body);

  const [withSecondary] = failureReports(
    [
      {
        ...pass,
        result: "failed",
        error: "primary boom",
        secondaryErrors: [{ phase: "cleanup", error: "rm failed\n```nested```" }],
      },
    ],
    run,
    inventory,
  );
  assert.ok(withSecondary);
  assert.match(
    withSecondary.body,
    /````text\nprimary boom\n\nSecondary error \(cleanup\):\nrm failed\n```nested```\n````/,
  );

  const [boundedSecondary] = failureReports(
    [
      {
        ...pass,
        result: "failed",
        error: "p".repeat(6000),
        secondaryErrors: [{ phase: "cleanup", error: "s".repeat(2000) }],
      },
    ],
    run,
    inventory,
  );
  assert.ok(boundedSecondary);
  const blockMatch = /```text\n([\s\S]*?)\n```/.exec(boundedSecondary.body);
  assert.ok(blockMatch?.[1] !== undefined);
  assert.ok(blockMatch[1].length <= 5000);
  assert.match(blockMatch[1], /Secondary error \(cleanup\):/);
});

await test("report grouping and lane ordering are deterministic by code units", () => {
  const customInventory = [
    { repo: "a-repo", kind: "extension" },
    { repo: "Z-repo", kind: "extension" },
  ];
  const aOfficial = { ...pass, repo: "a-repo" };
  const aFork = { ...fork, repo: "a-repo" };
  const zOfficial = { ...pass, repo: "Z-repo" };
  const zFork = { ...fork, repo: "Z-repo" };

  const forward = failureReports([aOfficial, zOfficial, aFork, zFork], run, customInventory);
  const reversed = failureReports([zFork, aFork, zOfficial, aOfficial], run, customInventory);
  assert.deepEqual(
    forward.map((report) => report.repo),
    ["Z-repo", "a-repo"],
    "code-unit sort puts uppercase ASCII before lowercase ASCII",
  );
  assert.deepEqual(forward, reversed);
});

await test("evidence() validates all qualification fields at the parsing boundary", () => {
  const parsedRuntime = evidence({
    ...pass,
    error: "line 1\nline 2",
    runtimeOnly: true,
    sourceDirty: false,
    secondaryErrors: [{ phase: "cleanup", error: "rm failed\nstack" }],
  });
  assert.equal(parsedRuntime.repo, "pi-fitch-kit");
  assert.equal(parsedRuntime.target, "0.86.1");
  assert.equal(parsedRuntime.runtimeOnly, true);
  assert.equal(parsedRuntime.sourceDirty, false);
  assert.deepEqual(parsedRuntime.secondaryErrors, [
    { phase: "cleanup", error: "rm failed\nstack" },
  ]);

  const parsedStatic = evidence({
    repo: "macuse",
    lane: "static",
    phase: "static",
    source: "a".repeat(40),
    result: "passed",
  });
  assert.equal(parsedStatic.lane, "static");
  assert.equal(parsedStatic.target, "unresolved");
  assert.equal(parsedStatic.runtimeOnly, false);
  assert.equal(parsedStatic.sourceDirty, false);

  /** @type {unknown[]} */
  const invalidPayloads = [
    null,
    [],
    { ...pass, repo: "" },
    { ...pass, repo: "bad repo" },
    { ...pass, repo: "../escape" },
    { ...pass, repo: "infrastructure" },
    { ...pass, result: "skipped" },
    { ...pass, result: 123 },
    { ...pass, source: "short" },
    { ...pass, source: "A".repeat(40) },
    { ...pass, lane: "" },
    { ...pass, lane: "official\ninjected" },
    { ...pass, lane: "official\r" },
    { ...pass, lane: "static", flavor: "official" },
    { ...pass, flavor: "custom" },
    { ...pass, flavor: 42 },
    { ...pass, node: "v26.1.0\ninjected" },
    { ...pass, platform: "linux\rinjected" },
    { ...pass, phase: "install\nbad" },
    { ...pass, target: "0.86.1\nbad" },
    { ...pass, runtimeOnly: "true" },
    { ...pass, sourceDirty: 1 },
    { ...pass, host: null },
    { ...pass, host: "0.86.1" },
    { ...pass, host: { version: "0.86.1\nbad" } },
    { ...pass, host: { provenance: "invalid" } },
    { ...pass, host: { provenance: { ref: "abc\ndef" } } },
    { ...pass, host: { provenance: { version: "1.0\r\n" } } },
    { ...pass, error: 123 },
    { ...pass, secondaryErrors: "not-array" },
    { ...pass, secondaryErrors: [null] },
    { ...pass, secondaryErrors: [{ phase: "", error: "x" }] },
    { ...pass, secondaryErrors: [{ phase: "clean\nup", error: "x" }] },
    { ...pass, secondaryErrors: [{ phase: "cleanup", error: 123 }] },
  ];
  for (const payload of invalidPayloads) {
    assert.throws(
      () => evidence(payload),
      `Expected evidence() to reject ${JSON.stringify(payload)}`,
    );
  }
});

await test("marker ownership checks line 1 only and handles CRLF, quotes, fences and duplicates", () => {
  const report = { key: reportKey("pi-fitch-kit") };
  const ownedLf = {
    number: 10,
    state: "open",
    updated_at: "2026-04-02T00:00:00Z",
    body: `${report.key}\nLatest qualification: ${run}`,
  };
  const ownedCrlf = {
    number: 11,
    state: "open",
    updated_at: "2026-04-03T00:00:00Z",
    body: `${report.key}\r\nLatest qualification: ${run}`,
  };
  const ownedOldest = {
    number: 12,
    state: "open",
    updated_at: "2026-04-01T00:00:00Z",
    body: `${report.key}\nOldest`,
  };
  const ownedClosed = {
    number: 13,
    state: "closed",
    updated_at: "2026-04-05T00:00:00Z",
    body: `${report.key}\nClosed`,
  };
  const proseMention = {
    number: 14,
    state: "open",
    updated_at: "2026-04-06T00:00:00Z",
    body: `Discussion\n${report.key}`,
  };
  const quotedMention = {
    number: 15,
    state: "open",
    updated_at: "2026-04-06T00:00:00Z",
    body: `> ${report.key}`,
  };
  const fencedMention = {
    number: 16,
    state: "open",
    updated_at: "2026-04-06T00:00:00Z",
    body: `\`\`\`html\n${report.key}\n\`\`\``,
  };
  const inlineTrailing = {
    number: 17,
    state: "open",
    updated_at: "2026-04-06T00:00:00Z",
    body: `${report.key} trailing text`,
  };
  const prItem = {
    number: 18,
    state: "open",
    updated_at: "2026-04-07T00:00:00Z",
    body: report.key,
    pull_request: {},
  };

  const matched = matchIssues(
    [
      ownedOldest,
      ownedClosed,
      proseMention,
      quotedMention,
      fencedMention,
      inlineTrailing,
      prItem,
      ownedLf,
      ownedCrlf,
    ],
    report,
  );
  assert.equal(matched.canonical, ownedCrlf);
  assert.deepEqual(matched.duplicates, [ownedLf, ownedOldest]);
  assert.equal(matchIssues([ownedClosed], report).canonical, ownedClosed);
  assert.equal(
    matchIssues([proseMention, quotedMention, fencedMention, inlineTrailing, prItem], report)
      .canonical,
    undefined,
  );

  const retiredList = retiredIssues(
    [
      { number: 96, state: "open", body: `${reportKey("pi-local-agents-only")}\r\nEvidence` },
      { number: 97, state: "open", body: reportKey("pi-edit-session-in-place") },
      { number: 1, state: "open", body: reportKey("pi-fitch-kit") },
      { number: 2, state: "closed", body: reportKey("pi-local-agents-only") },
      { number: 3, state: "open", body: reportKey("infrastructure") },
      { number: 4, state: "open", body: reportKey("pi-local-agents-only"), pull_request: {} },
      { number: 5, state: "open", body: `Quoted\n${reportKey("pi-local-agents-only")}` },
      { number: 6, state: "open", body: `\`\`\`\n${reportKey("pi-local-agents-only")}\n\`\`\`` },
      { number: 7, state: "open", body: `> ${reportKey("pi-local-agents-only")}` },
      { number: 8, state: "open", body: `${reportKey("pi-local-agents-only")} extra` },
      { number: 9, state: "open", body: "<!-- pi-compatibility:broken marker -->" },
      { number: 10, state: "open", body: "<!-- pi-compatibility:pi-fitch-kit-extra -->" },
    ],
    inventory,
  );
  assert.deepEqual(
    retiredList.map(({ repo, issue }) => [repo, issue.number]),
    [
      ["pi-local-agents-only", 96],
      ["pi-edit-session-in-place", 97],
      ["pi-fitch-kit-extra", 10],
    ],
  );
  assert.equal(
    retiredIssues(
      [{ number: 96, state: "open", body: reportKey("pi-local-agents-only") }],
      [{ repo: "pi-local-agents-only" }],
    ).length,
    0,
    "a re-enrolled repository remains active",
  );
});

await test("only full canaries maintain fleet trackers and retire removed entries on the default branch", () => {
  const issues = [
    {
      number: 96,
      state: "open",
      body: `${reportKey("pi-local-agents-only")}\nOriginal failed evidence`,
    },
    { number: 97, state: "open", body: reportKey("pi-edit-session-in-place") },
    { number: 128, state: "open", body: reportKey("macuse") },
    { number: 129, state: "open", body: reportKey("pi-agent-skills") },
    { number: 130, state: "open", body: "<!-- pi-compatibility:infrastructure -->" },
    { number: 131, state: "open", body: reportKey(pass.repo) },
  ];
  for (const { ref, defaultBranch, mayRetire, conclusion = "failure" } of [
    { ref: "refs/heads/main", defaultBranch: "main", mayRetire: false, conclusion: "success" },
    {
      ref: "refs/heads/main",
      defaultBranch: "main",
      mayRetire: false,
      conclusion: "download-failed",
    },
    { ref: "refs/heads/candidate", defaultBranch: "main", mayRetire: false },
    { ref: "refs/heads/main", defaultBranch: "main", mayRetire: true },
    { ref: "refs/heads/trunk", defaultBranch: "trunk", mayRetire: true },
    { ref: "refs/heads/main", defaultBranch: "trunk", mayRetire: false },
    { ref: "refs/heads/main", defaultBranch: "", mayRetire: false },
    { ref: "", defaultBranch: "main", mayRetire: false },
  ]) {
    const artifacts = conclusion === "success" ? [] : [{ path: "qualification.json", data: pass }];
    const { result, calls } = runCanary({
      artifacts,
      ref,
      defaultBranch,
      conclusion,
      issuesPages: [issues],
    });
    if (conclusion !== "failure") {
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /no qualification evidence/i);
      assert.doesNotMatch(result.stdout, /PASS/);
    } else {
      assert.equal(result.status, 0, result.stderr);
    }
    for (const number of [96, 97]) {
      const mutations = calls.filter((call) => call.url.includes(`/issues/${String(number)}`));
      if (!mayRetire) {
        assert.deepEqual(
          mutations,
          [],
          `do not retire from ref "${ref}" with default branch "${defaultBranch}"`,
        );
        continue;
      }
      assert.deepEqual(
        mutations.map((call) => call.method),
        ["POST", "PATCH"],
      );
      assert.match(
        string(readRecord(mutations[0]?.body).body),
        /not as a passing compatibility check/,
      );
      assert.match(string(readRecord(mutations[0]?.body).body), /actions\/runs\/123/);
      assert.deepEqual(readRecord(mutations[1]?.body), {
        state: "closed",
        state_reason: "not_planned",
      });
      assert.ok(!("body" in readRecord(mutations[1]?.body)), "retain the last failure evidence");
    }
    assert.ok(
      !calls.some((call) => /issues\/(128|129)(?:\/|$)/.test(call.url)),
      "missing artifacts cannot retire active entries",
    );
    const infrastructure = calls.find((call) => call.url.endsWith("/issues/130"));
    const infraBody = readRecord(infrastructure?.body);
    assert.equal(
      infraBody.state,
      "open",
      "a failed run still reports missing evidence as infrastructure",
    );
    if (conclusion === "failure") {
      assert.match(
        string(infraBody.body),
        /Incomplete or inconsistent source evidence:.*macuse/,
        "non-success runs with incomplete repos include the diagnostic in infrastructure body",
      );
    }
    if (mayRetire) {
      assert.match(result.stdout, /RETIRED Pi compatibility: pi-local-agents-only \(#96\)/);
    } else {
      assert.doesNotMatch(result.stdout, /RETIRED/);
    }
  }

  const partial = runCanary({
    artifacts: [{ path: "qualification.json", data: pass }],
    conclusion: "success",
    selection: "fitchmultz/pi-fitch-kit",
    issuesPages: [issues],
  });
  assert.equal(partial.result.status, 1);
  assert.match(partial.result.stderr, /Incomplete or inconsistent source evidence: pi-fitch-kit\./);
  assert.ok(partial.calls.every((call) => call.method === "GET"));

  const complete = runCanary({
    artifacts: [
      { path: "official/qualification.json", data: pass },
      { path: "fork/qualification.json", data: fork },
    ],
    conclusion: "success",
    selection: "fitchmultz/pi-fitch-kit",
    issuesPages: [issues],
  });
  assert.equal(complete.result.status, 0, complete.result.stderr);
  assert.deepEqual(
    complete.calls
      .filter((call) => call.method !== "GET")
      .map((call) => [
        call.method,
        call.url,
        readRecord(call.body).state,
        readRecord(call.body).state_reason,
      ]),
    [
      [
        "PATCH",
        "https://api.github.com/repos/fitchmultz/.github/issues/131",
        "closed",
        "completed",
      ],
    ],
  );
});

await test("integration covers 100-item pagination, PR filtering, duplicate supersession and headers", () => {
  const page1 = [
    ...Array.from({ length: 99 }, (_, index) => ({
      number: 1000 + index,
      state: "open",
      body: reportKey("pi-fitch-kit"),
      updated_at: "2026-04-10T00:00:00Z",
      pull_request: { url: "https://example.invalid/pr" },
    })),
    {
      number: 131,
      state: "open",
      body: reportKey("pi-fitch-kit"),
      updated_at: "2026-04-05T00:00:00Z",
    },
  ];
  const page2 = [
    {
      number: 100,
      state: "open",
      body: reportKey("pi-fitch-kit"),
      updated_at: "2026-04-01T00:00:00Z",
    },
  ];
  const { result, calls } = runCanary({
    artifacts: [
      { path: "official/qualification.json", data: pass },
      { path: "fork/qualification.json", data: fork },
    ],
    conclusion: "success",
    selection: "fitchmultz/pi-fitch-kit",
    issuesPages: [page1, page2],
  });
  assert.equal(result.status, 0, result.stderr);
  const getUrls = calls.filter((call) => call.method === "GET").map((call) => call.url);
  assert.deepEqual(getUrls, [
    "https://api.github.com/repos/fitchmultz/.github",
    "https://api.github.com/repos/fitchmultz/.github/issues?state=all&per_page=100&page=1",
    "https://api.github.com/repos/fitchmultz/.github/issues?state=all&per_page=100&page=2",
    "https://api.github.com/repos/fitchmultz/.github/actions/workflows/pi-canary.yml/runs?branch=main&status=completed&per_page=100",
  ]);
  for (const call of calls) {
    assert.equal(call.headers["x-github-api-version"], "2022-11-28");
    assert.equal(call.headers.accept, "application/vnd.github+json");
    assert.equal(call.headers.authorization, "Bearer fixture-only");
    if (call.method === "GET") {
      assert.equal(call.headers["content-type"], undefined);
    } else {
      assert.equal(call.headers["content-type"], "application/json");
    }
  }
  const writes = calls.filter((call) => call.method !== "GET");
  assert.deepEqual(
    writes.map((call) => [call.method, call.url]),
    [
      ["PATCH", "https://api.github.com/repos/fitchmultz/.github/issues/131"],
      ["POST", "https://api.github.com/repos/fitchmultz/.github/issues/100/comments"],
      ["PATCH", "https://api.github.com/repos/fitchmultz/.github/issues/100"],
    ],
  );
  assert.equal(readRecord(writes[0]?.body).state, "closed");
  assert.equal(readRecord(writes[0]?.body).state_reason, "completed");
  assert.match(string(readRecord(writes[1]?.body).body), /Superseded by #131/);
  assert.deepEqual(readRecord(writes[2]?.body), {
    state: "closed",
    state_reason: "not_planned",
  });
  assert.match(result.stdout, /PASS Pi compatibility: pi-fitch-kit \(#131\); superseded #100/);
});

await test("integration covers infrastructure open, reopen, close on complete failed-package run and report creation/reopen", () => {
  // 1. Open new infrastructure issue via POST when none exists and evidence is incomplete.
  const infraCreate = runCanary({
    artifacts: [{ path: "qualification.json", data: pass }],
    conclusion: "failure",
    issuesPages: [[]],
  });
  assert.equal(infraCreate.result.status, 0, infraCreate.result.stderr);
  const createdInfra = infraCreate.calls.filter((call) => call.method === "POST");
  assert.equal(createdInfra.length, 1);
  assert.equal(createdInfra[0]?.url, "https://api.github.com/repos/fitchmultz/.github/issues");
  assert.equal(
    readRecord(createdInfra[0].body).title,
    "Pi compatibility: fleet qualification infrastructure",
  );
  assert.match(
    string(readRecord(createdInfra[0].body).body),
    /Incomplete or inconsistent source evidence:/,
  );

  // 2. Reopen closed infrastructure issue via PATCH on failure with incomplete evidence.
  const infraReopen = runCanary({
    artifacts: [{ path: "qualification.json", data: pass }],
    conclusion: "failure",
    issuesPages: [[{ number: 130, state: "closed", body: reportKey("infrastructure") }]],
  });
  assert.equal(infraReopen.result.status, 0, infraReopen.result.stderr);
  const reopenedInfra = infraReopen.calls.find((call) => call.url.endsWith("/issues/130"));
  assert.equal(reopenedInfra?.method, "PATCH");
  assert.equal(readRecord(reopenedInfra.body).state, "open");
  assert.ok(!("state_reason" in readRecord(reopenedInfra.body)));

  // 3. Close open infrastructure issue when a package failed but ALL fleet evidence is complete.
  const completeFailedPkg = runCanary({
    artifacts: fullFleetArtifacts("pi-fitch-kit"),
    conclusion: "failure",
    issuesPages: [
      [
        { number: 130, state: "open", body: reportKey("infrastructure") },
        { number: 131, state: "closed", body: reportKey("pi-fitch-kit") },
      ],
    ],
  });
  assert.equal(completeFailedPkg.result.status, 0, completeFailedPkg.result.stderr);
  const closedInfra = completeFailedPkg.calls.find((call) => call.url.endsWith("/issues/130"));
  assert.equal(closedInfra?.method, "PATCH");
  assert.equal(readRecord(closedInfra.body).state, "closed");
  assert.equal(readRecord(closedInfra.body).state_reason, "completed");
  const reopenedPkg = completeFailedPkg.calls.find((call) => call.url.endsWith("/issues/131"));
  assert.equal(reopenedPkg?.method, "PATCH");
  assert.equal(readRecord(reopenedPkg.body).state, "open");
  assert.ok(!("state_reason" in readRecord(reopenedPkg.body)));

  // 3b. Reopen closed infrastructure issue when a package fails AND another repo has missing evidence.
  const partialFailedFleet = fullFleetArtifacts("pi-fitch-kit").filter(
    (artifact) => !artifact.path.startsWith("macuse-fork-"),
  );
  const failedWithIncomplete = runCanary({
    artifacts: partialFailedFleet,
    conclusion: "failure",
    issuesPages: [
      [
        { number: 130, state: "closed", body: reportKey("infrastructure") },
        { number: 131, state: "closed", body: reportKey("pi-fitch-kit") },
      ],
    ],
  });
  assert.equal(failedWithIncomplete.result.status, 0, failedWithIncomplete.result.stderr);
  const reopenedInfraWithPkgFail = failedWithIncomplete.calls.find((call) =>
    call.url.endsWith("/issues/130"),
  );
  assert.equal(reopenedInfraWithPkgFail?.method, "PATCH");
  assert.equal(readRecord(reopenedInfraWithPkgFail.body).state, "open");
  assert.ok(!("state_reason" in readRecord(reopenedInfraWithPkgFail.body)));
  assert.match(
    string(readRecord(reopenedInfraWithPkgFail.body).body),
    /Incomplete or inconsistent source evidence: macuse\./,
  );
  const reopenedFailedPkg = failedWithIncomplete.calls.find((call) =>
    call.url.endsWith("/issues/131"),
  );
  assert.equal(reopenedFailedPkg?.method, "PATCH");
  assert.equal(readRecord(reopenedFailedPkg.body).state, "open");

  // 4. Create new repo tracker via POST when a package fails with no existing tracker.
  const createPkg = runCanary({
    artifacts: [
      { path: "official/qualification.json", data: { ...pass, result: "failed", error: "boom" } },
      { path: "fork/qualification.json", data: fork },
    ],
    conclusion: "failure",
    selection: "fitchmultz/pi-fitch-kit",
    issuesPages: [[]],
  });
  assert.equal(createPkg.result.status, 0, createPkg.result.stderr);
  const postedPkg = createPkg.calls.filter((call) => call.method === "POST");
  assert.equal(postedPkg.length, 1);
  assert.equal(postedPkg[0]?.url, "https://api.github.com/repos/fitchmultz/.github/issues");
  assert.equal(readRecord(postedPkg[0].body).title, "Pi compatibility: pi-fitch-kit");

  // 5. Full-fleet success closes open infrastructure and repo trackers with completed reason.
  const fullSuccess = runCanary({
    artifacts: fullFleetArtifacts(),
    conclusion: "success",
    issuesPages: [
      [
        { number: 130, state: "open", body: reportKey("infrastructure") },
        { number: 131, state: "open", body: reportKey("pi-fitch-kit") },
      ],
    ],
  });
  assert.equal(fullSuccess.result.status, 0, fullSuccess.result.stderr);
  const successWrites = fullSuccess.calls.filter((call) => call.method !== "GET");
  assert.deepEqual(
    successWrites.map((call) => [
      call.method,
      call.url,
      readRecord(call.body).state,
      readRecord(call.body).state_reason,
    ]),
    [
      [
        "PATCH",
        "https://api.github.com/repos/fitchmultz/.github/issues/131",
        "closed",
        "completed",
      ],
      [
        "PATCH",
        "https://api.github.com/repos/fitchmultz/.github/issues/130",
        "closed",
        "completed",
      ],
    ],
  );
});

await test("monotonic BigInt run-ID guard skips stale reruns and permits equal/newer IDs", () => {
  const highRun = "9007199254740993";
  const lowerRun = "9007199254740992";
  const issues = [
    {
      number: 96,
      state: "open",
      body: `${reportKey("pi-local-agents-only")}\nLatest qualification: https://github.com/fitchmultz/.github/actions/runs/${highRun}`,
    },
    {
      number: 130,
      state: "open",
      body: `${reportKey("infrastructure")}\n\nLatest run: https://github.com/fitchmultz/.github/actions/runs/${highRun}`,
    },
    {
      number: 131,
      state: "open",
      updated_at: "2026-04-05T00:00:00Z",
      body: `${reportKey("pi-fitch-kit")}\nLatest qualification: https://github.com/fitchmultz/.github/actions/runs/${highRun}`,
    },
    {
      number: 100,
      state: "open",
      updated_at: "2026-04-01T00:00:00Z",
      body: `${reportKey("pi-fitch-kit")}\nLatest qualification: https://github.com/fitchmultz/.github/actions/runs/100`,
    },
  ];

  // Stale rerun: lowerRun < highRun skips PATCH, POST creation, duplicate supersession and retirement.
  const stale = runCanary({
    artifacts: fullFleetArtifacts("pi-oracle"),
    conclusion: "failure",
    runId: lowerRun,
    issuesPages: [issues],
  });
  assert.equal(stale.result.status, 0, stale.result.stderr);
  assert.deepEqual(
    stale.calls.filter((call) => call.method !== "GET"),
    [],
    "stale rerun must not mutate, create, comment on, or retire any issue",
  );

  // Same-run retry: equal BigInt run ID is allowed.
  const retry = runCanary({
    artifacts: [
      { path: "official/qualification.json", data: pass },
      { path: "fork/qualification.json", data: fork },
    ],
    conclusion: "success",
    selection: "fitchmultz/pi-fitch-kit",
    runId: highRun,
    issuesPages: [issues],
  });
  assert.equal(retry.result.status, 0, retry.result.stderr);
  assert.ok(
    retry.calls.some(
      (call) =>
        call.method === "PATCH" &&
        call.url.endsWith("/issues/131") &&
        readRecord(call.body).state === "closed",
    ),
  );

  // Clean-pass fleet run watermark: empty issues[] still blocks stale reruns via completed schedule runs.
  const staleAfterCleanPass = runCanary({
    artifacts: fullFleetArtifacts("pi-fitch-kit"),
    conclusion: "failure",
    runId: "100",
    issuesPages: [[]],
    workflowRuns: [{ id: 200, status: "completed", conclusion: "success", event: "schedule" }],
  });
  assert.equal(staleAfterCleanPass.result.status, 0, staleAfterCleanPass.result.stderr);
  assert.deepEqual(
    staleAfterCleanPass.calls.filter((call) => call.method !== "GET"),
    [],
    "stale rerun after a clean passing schedule run must not create or mutate trackers",
  );
  assert.match(staleAfterCleanPass.result.stdout, /STALE Pi compatibility: pi-fitch-kit/);

  // Equal run ID against completed schedule run still executes (same-run retry).
  const equalWorkflowRun = runCanary({
    artifacts: [
      { path: "official/qualification.json", data: { ...pass, result: "failed", error: "boom" } },
      { path: "fork/qualification.json", data: fork },
    ],
    conclusion: "failure",
    selection: "fitchmultz/pi-fitch-kit",
    runId: "200",
    issuesPages: [[]],
    workflowRuns: [{ id: 200, status: "completed", conclusion: "success", event: "schedule" }],
  });
  assert.equal(equalWorkflowRun.result.status, 0, equalWorkflowRun.result.stderr);
  assert.equal(
    equalWorkflowRun.calls.filter((call) => call.method === "POST").length,
    1,
    "equal run ID must remain permitted for same-run retry",
  );

  // Completed workflow_dispatch runs and single-repo trackers for another repo must not block an unrelated repo.
  const dispatchDoesNotBlock = runCanary({
    artifacts: [
      { path: "official/qualification.json", data: { ...pass, result: "failed", error: "boom" } },
      { path: "fork/qualification.json", data: fork },
    ],
    conclusion: "failure",
    selection: "fitchmultz/pi-fitch-kit",
    runId: "100",
    issuesPages: [
      [
        {
          number: 201,
          state: "open",
          body: `${reportKey("macuse")}\nLatest qualification: https://github.com/fitchmultz/.github/actions/runs/200`,
        },
      ],
    ],
    workflowRuns: [
      { id: 200, status: "completed", conclusion: "success", event: "workflow_dispatch" },
    ],
  });
  assert.equal(dispatchDoesNotBlock.result.status, 0, dispatchDoesNotBlock.result.stderr);
  assert.equal(
    dispatchDoesNotBlock.calls.filter((call) => call.method === "POST").length,
    1,
    "workflow_dispatch runs and another repo's tracker must not falsely block an unrelated repo",
  );

  // Invalid GITHUB_RUN_ID fails closed before any GitHub API calls.
  for (const badRunId of ["", "0", "-5", "0123", "abc"]) {
    const invalid = runCanary({
      artifacts: [{ path: "qualification.json", data: pass }],
      conclusion: "failure",
      runId: badRunId,
    });
    assert.notEqual(invalid.result.status, 0);
    assert.equal(invalid.calls.length, 0);
    assert.match(invalid.result.stderr, /GITHUB_RUN_ID/);
  }
});

await test("integration fails closed on unknown repos, invalid CLI args, invalid issue numbers and API errors", () => {
  // Static artifact specifying flavor fails closed before any GitHub call.
  const staticWithFlavor = runCanary({
    artifacts: [
      {
        path: "static/qualification.json",
        data: {
          repo: "pi-fitch-kit",
          lane: "static",
          flavor: "official",
          platform: "linux",
          node: "v26.13.1",
          source: pass.source,
          result: "passed",
        },
      },
    ],
    conclusion: "failure",
    selection: "fitchmultz/pi-fitch-kit",
  });
  assert.notEqual(staticWithFlavor.result.status, 0);
  assert.equal(staticWithFlavor.calls.length, 0);
  assert.match(
    staticWithFlavor.result.stderr,
    /Static qualification artifact must not specify flavor/,
  );

  // Unknown repo in full-fleet run fails before any GitHub call.
  const unknownFull = runCanary({
    artifacts: [{ path: "rogue/qualification.json", data: { ...pass, repo: "not-in-fleet" } }],
    conclusion: "failure",
  });
  assert.notEqual(unknownFull.result.status, 0);
  assert.equal(unknownFull.calls.length, 0);
  assert.match(unknownFull.result.stderr, /not in selected fleet inventory: not-in-fleet/);

  // Artifact for repo outside targeted selection fails before any GitHub call.
  const unknownTargeted = runCanary({
    artifacts: [{ path: "other/qualification.json", data: { ...pass, repo: "pi-oracle" } }],
    conclusion: "failure",
    selection: "fitchmultz/pi-fitch-kit",
  });
  assert.notEqual(unknownTargeted.result.status, 0);
  assert.equal(unknownTargeted.calls.length, 0);
  assert.match(unknownTargeted.result.stderr, /not in selected fleet inventory: pi-oracle/);

  // Invalid conclusion fails before any GitHub call.
  const badConclusion = runCanary({
    artifacts: [{ path: "qualification.json", data: pass }],
    conclusion: "neutral",
  });
  assert.notEqual(badConclusion.result.status, 0);
  assert.equal(badConclusion.calls.length, 0);
  assert.match(badConclusion.result.stderr, /Invalid qualification result: neutral/);

  // Wrong CLI arity (1 arg or 3 args) fails before any GitHub call.
  for (const argv of [["evidence"], ["evidence", "success", "extra"]]) {
    const badArity = runCanary({ argv });
    assert.notEqual(badArity.result.status, 0);
    assert.equal(badArity.calls.length, 0);
    assert.match(badArity.result.stderr, /Usage: report-canary\.mjs/);
  }

  // Invalid issue.number fails before any write mutation.
  for (const badNumber of [0, -1, 1.5, 9007199254740992, "131"]) {
    const badIssue = runCanary({
      artifacts: [
        { path: "official/qualification.json", data: pass },
        { path: "fork/qualification.json", data: fork },
      ],
      conclusion: "success",
      selection: "fitchmultz/pi-fitch-kit",
      issuesPages: [[{ number: badNumber, state: "open", body: reportKey("pi-fitch-kit") }]],
    });
    assert.notEqual(badIssue.result.status, 0);
    assert.deepEqual(
      badIssue.calls.filter((call) => call.method !== "GET"),
      [],
    );
    assert.match(badIssue.result.stderr, /Invalid GitHub issue number/);
  }

  // Non-OK GitHub API error surfaces status, statusText and x-github-request-id.
  const apiError = runCanary({
    artifacts: [{ path: "qualification.json", data: pass }],
    conclusion: "failure",
    overrides: {
      "GET https://api.github.com/repos/fitchmultz/.github": {
        status: 403,
        statusText: "Forbidden",
        headers: { "x-github-request-id": "req-abc-123" },
        json: { message: "Forbidden" },
      },
    },
  });
  assert.notEqual(apiError.result.status, 0);
  assert.match(
    apiError.result.stderr,
    /GitHub canary report GET \/: HTTP 403 Forbidden \(request req-abc-123\)/,
  );

  // Invalid JSON response wraps parse failure with method and path.
  const invalidJson = runCanary({
    artifacts: [{ path: "qualification.json", data: pass }],
    conclusion: "failure",
    overrides: {
      "GET https://api.github.com/repos/fitchmultz/.github/issues?state=all&per_page=100&page=1": {
        status: 200,
        statusText: "OK",
        bodyText: "<html>not json</html>",
      },
    },
  });
  assert.notEqual(invalidJson.result.status, 0);
  assert.match(
    invalidJson.result.stderr,
    /GitHub canary report GET issues\?state=all&per_page=100&page=1: invalid JSON response/,
  );
});
