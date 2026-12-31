import assert from "node:assert/strict";
import test from "node:test";
import { reportKey } from "../scripts/report-canary.mjs";
import {
  completedRun,
  failure,
  fleetEvidence,
  fork,
  issue,
  official,
  repo,
  runCanary,
} from "./fixtures/canary-report.mjs";

const highRun = "9007199254740993";
const lowerRun = "9007199254740992";

await test("each repository watermark spans canonical, duplicate, and closed history using BigInt", () => {
  for (const highestIssue of [131, 100, 132]) {
    const issues = [
      issue(131, repo, {
        updated_at: "2026-04-05T00:00:00Z",
        runId: highestIssue === 131 ? highRun : "100",
      }),
      issue(100, repo, {
        updated_at: "2026-04-01T00:00:00Z",
        runId: highestIssue === 100 ? highRun : "100",
      }),
      issue(132, repo, {
        state: "closed",
        updated_at: "2026-04-06T00:00:00Z",
        runId: highestIssue === 132 ? highRun : "100",
      }),
    ];
    const { status, stdout, stderr, writes } = runCanary({ runId: lowerRun, issues });
    assert.equal(status, 0, stderr);
    assert.deepEqual(writes, []);
    assert.ok(stdout.includes(`STALE Pi compatibility: ${repo} (run ${lowerRun} < ${highRun})`));
  }
});

await test("retirement enforces the highest watermark across open and closed issues per removed repo", () => {
  const issues = [
    issue(96, "pi-local-agents-only", { runId: 200 }),
    issue(97, "pi-local-agents-only", { runId: 100 }),
    issue(98, "pi-edit-session-in-place", { runId: 100 }),
    issue(99, "pi-edit-session-in-place", { state: "closed", runId: 300 }),
    issue(100, "removed-other", { runId: 100 }),
  ];
  const { status, stdout, stderr, writes } = runCanary({
    artifacts: fleetEvidence(),
    selection: "all",
    issues,
  });
  assert.equal(status, 0, stderr);
  assert.deepEqual(
    writes.map(({ method, path }) => [method, path]),
    [
      ["POST", "/issues/100/comments"],
      ["PATCH", "/issues/100"],
    ],
  );
  assert.match(
    stdout,
    /STALE RETIREMENT Pi compatibility: pi-local-agents-only \(#96\) \(run 123 < 200\)/,
  );
  assert.match(
    stdout,
    /STALE RETIREMENT Pi compatibility: pi-local-agents-only \(#97\) \(run 123 < 200\)/,
  );
  assert.match(
    stdout,
    /STALE RETIREMENT Pi compatibility: pi-edit-session-in-place \(#98\) \(run 123 < 300\)/,
  );
  assert.match(stdout, /RETIRED Pi compatibility: removed-other \(#100\)/);
});

await test("monotonic BigInt guard blocks stale reruns, allows equal retries, and uses workflow watermarks", () => {
  const issues = [
    issue(96, "pi-local-agents-only", { runId: highRun }),
    issue(130, "infrastructure", {
      body: `${reportKey("infrastructure")}\n\nLatest run: https://github.com/fitchmultz/.github/actions/runs/${highRun}`,
    }),
    issue(131, repo, { updated_at: "2026-04-05T00:00:00Z", runId: highRun }),
    issue(100, repo, { updated_at: "2026-04-01T00:00:00Z", runId: 100 }),
  ];

  const stale = runCanary({
    artifacts: fleetEvidence("pi-oracle"),
    conclusion: "failure",
    selection: "all",
    runId: lowerRun,
    issues,
  });
  assert.equal(stale.status, 0, stale.stderr);
  assert.deepEqual(stale.writes, []);

  const retry = runCanary({ runId: highRun, issues });
  assert.equal(retry.status, 0, retry.stderr);
  assert.equal(
    retry.writes.some(
      ({ method, path, body }) =>
        method === "PATCH" && path === "/issues/131" && body["state"] === "closed",
    ),
    true,
  );

  // Completed push and schedule runs both establish a clean-pass watermark when no issues exist.
  const staleAfterPush = runCanary({
    artifacts: fleetEvidence(repo),
    conclusion: "failure",
    selection: "all",
    runId: "123",
    runPages: [[completedRun(100), completedRun(200, { event: "push" })]],
  });
  assert.equal(staleAfterPush.status, 0, staleAfterPush.stderr);
  assert.deepEqual(staleAfterPush.writes, []);
  assert.match(staleAfterPush.stdout, /STALE Pi compatibility: pi-fitch-kit \(run 123 < 200\)/);

  const equalWorkflowRun = runCanary({
    artifacts: [failure, fork],
    conclusion: "failure",
    runId: "200",
    runPages: [[completedRun(200)]],
  });
  assert.equal(equalWorkflowRun.status, 0, equalWorkflowRun.stderr);
  assert.deepEqual(
    equalWorkflowRun.writes.map(({ method, path }) => [method, path]),
    [["POST", "/issues"]],
  );

  const nonBlocking = runCanary({
    artifacts: [failure, fork],
    conclusion: "failure",
    runId: "100",
    issues: [issue(201, "macuse", { runId: 200 }), issue(202, repo, { runId: 99 })],
    runPages: [
      [
        completedRun(200, { event: "workflow_dispatch" }),
        completedRun(201, { status: "in_progress" }),
        completedRun(202, { conclusion: "cancelled" }),
        completedRun(203, { event: "push", conclusion: "skipped" }),
        completedRun(99, { event: "push", conclusion: "failure" }),
      ],
    ],
  });
  assert.equal(nonBlocking.status, 0, nonBlocking.stderr);
  assert.deepEqual(
    nonBlocking.writes.map(({ method, path }) => [method, path]),
    [["PATCH", "/issues/202"]],
  );
});

await test("fleet workflow watermark paginates past ignored runs to block reporting and retirement", () => {
  const ignoredRuns = Array.from({ length: 100 }, (_, index) =>
    completedRun(
      400 - index,
      index % 2 === 0 ? { event: "workflow_dispatch" } : { conclusion: "cancelled" },
    ),
  );
  const { status, stdout, stderr, requests, writes } = runCanary({
    artifacts: fleetEvidence(repo),
    conclusion: "failure",
    selection: "all",
    issues: [issue(96, "pi-local-agents-only", { runId: 100 })],
    runPages: [ignoredRuns, [completedRun(200, { conclusion: "failure" })]],
  });
  assert.equal(status, 0, stderr);
  assert.deepEqual(
    requests.filter(({ path }) => path.includes("/actions/workflows/")).map(({ url }) => url),
    [
      "https://api.github.com/repos/fitchmultz/.github/actions/workflows/pi-canary.yml/runs?branch=main&status=completed&per_page=100&page=1",
      "https://api.github.com/repos/fitchmultz/.github/actions/workflows/pi-canary.yml/runs?branch=main&status=completed&per_page=100&page=2",
    ],
  );
  assert.deepEqual(writes, []);
  assert.match(stdout, /STALE Pi compatibility: pi-fitch-kit \(run 123 < 200\)/);
  assert.match(
    stdout,
    /STALE RETIREMENT Pi compatibility: pi-local-agents-only \(#96\) \(run 123 < 200\)/,
  );
});

await test("invalid GITHUB_RUN_ID and malformed workflow runs fail closed before mutating trackers", () => {
  /** @type {(string | null)[]} */
  const badRunIds = [null, "0", "0123", "-5"];
  for (const runId of badRunIds) {
    const result = runCanary({ artifacts: [official], conclusion: "failure", runId });
    assert.notEqual(result.status, 0);
    assert.deepEqual(result.requests, []);
    assert.match(result.stderr, /GITHUB_RUN_ID/);
  }

  /** @type {[unknown, RegExp][]} */
  const badPages = [
    [{}, /Expected an array/],
    [[completedRun(0)], /Invalid GitHub workflow run id/],
    [[completedRun(Number.MAX_SAFE_INTEGER + 1)], /Invalid GitHub workflow run id/],
    [[{ ...completedRun(200), id: "200" }], /Invalid GitHub workflow run id/],
  ];
  for (const [page, diagnostic] of badPages) {
    const result = runCanary({
      artifacts: [failure],
      conclusion: "failure",
      runPages: [page],
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, diagnostic);
    assert.deepEqual(result.writes, []);
  }
});
