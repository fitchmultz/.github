import assert from "node:assert/strict";
import test from "node:test";
import { reportKey } from "../scripts/report-canary.mjs";
import { string } from "../scripts/validation.mjs";
import {
  failure,
  fleetEvidence,
  fork,
  issue,
  official,
  repo,
  runCanary,
} from "./fixtures/canary-report.mjs";

await test("only full default-branch canaries retire removed repos while reporting missing evidence", () => {
  const issues = [
    issue(96, "pi-local-agents-only", {
      body: `${reportKey("pi-local-agents-only")}\nOriginal failed evidence`,
    }),
    issue(97, "pi-edit-session-in-place"),
    issue(128, "macuse"),
    issue(130, "infrastructure"),
    issue(131, repo),
  ];
  /**
   * @type {{
   *   ref: string,
   *   defaultBranch: string,
   *   conclusion: string,
   *   artifacts: unknown[],
   *   mayRetire: boolean,
   *   diagnostic: RegExp,
   * }[]}
   */
  const scenarios = [
    {
      ref: "refs/heads/main",
      defaultBranch: "main",
      conclusion: "failure",
      artifacts: [official],
      mayRetire: true,
      diagnostic: /Incomplete or inconsistent source evidence:.*macuse/,
    },
    {
      ref: "refs/heads/trunk",
      defaultBranch: "trunk",
      conclusion: "failure",
      artifacts: [official],
      mayRetire: true,
      diagnostic: /Incomplete or inconsistent source evidence:.*macuse/,
    },
    {
      ref: "refs/heads/candidate",
      defaultBranch: "main",
      conclusion: "failure",
      artifacts: [official],
      mayRetire: false,
      diagnostic: /Incomplete or inconsistent source evidence:.*macuse/,
    },
    {
      ref: "refs/heads/main",
      defaultBranch: "",
      conclusion: "failure",
      artifacts: [official],
      mayRetire: false,
      diagnostic: /Incomplete or inconsistent source evidence:.*macuse/,
    },
    {
      ref: "refs/heads/main",
      defaultBranch: "main",
      conclusion: "download-failed",
      artifacts: [official],
      mayRetire: false,
      diagnostic: /No qualification evidence was downloaded\./,
    },
    {
      ref: "refs/heads/main",
      defaultBranch: "main",
      conclusion: "success",
      artifacts: [official],
      mayRetire: false,
      diagnostic: /Incomplete or inconsistent source evidence:.*macuse/,
    },
  ];
  for (const scenario of scenarios) {
    const { status, stdout, stderr, requests, writes } = runCanary({
      artifacts: scenario.artifacts,
      conclusion: scenario.conclusion,
      ref: scenario.ref,
      defaultBranch: scenario.defaultBranch,
      selection: "all",
      issues,
    });
    if (scenario.conclusion === "failure") {
      assert.equal(status, 0, stderr);
    } else {
      assert.equal(status, 1, stderr);
      assert.match(stderr, scenario.diagnostic);
      assert.doesNotMatch(stdout, /PASS/);
    }
    if (scenario.defaultBranch === "") {
      assert.equal(
        requests.some(({ path }) => path.includes("/actions/workflows/")),
        false,
      );
    }
    for (const number of [96, 97]) {
      const mutations = writes.filter(({ path }) =>
        new RegExp(`^/issues/${String(number)}(?:/comments)?$`).test(path),
      );
      if (!scenario.mayRetire) {
        assert.deepEqual(mutations, []);
        continue;
      }
      assert.deepEqual(
        mutations.map(({ method }) => method),
        ["POST", "PATCH"],
      );
      assert.match(string(mutations[0]?.body["body"]), /not as a passing compatibility check/);
      assert.match(string(mutations[0]?.body["body"]), /actions\/runs\/123/);
      assert.deepEqual(mutations[1]?.body, { state: "closed", state_reason: "not_planned" });
    }
    assert.equal(
      writes.some(({ path }) => path.startsWith("/issues/128")),
      false,
      "missing artifacts cannot retire active entries",
    );
    const infraWrite = writes.find(({ path }) => path === "/issues/130");
    assert.equal(infraWrite?.body["state"], "open");
    assert.match(string(infraWrite.body["body"]), scenario.diagnostic);
    if (scenario.mayRetire) {
      assert.match(stdout, /RETIRED Pi compatibility: pi-local-agents-only \(#96\)/);
      assert.match(stdout, /RETIRED Pi compatibility: pi-edit-session-in-place \(#97\)/);
    } else {
      assert.doesNotMatch(stdout, /RETIRED/);
    }
  }

  const targetedPartial = runCanary({ artifacts: [official], issues });
  assert.equal(targetedPartial.status, 1);
  assert.match(
    targetedPartial.stderr,
    /Incomplete or inconsistent source evidence: pi-fitch-kit\./,
  );
  assert.deepEqual(targetedPartial.writes, []);

  const targetedComplete = runCanary({ artifacts: [official, fork], issues });
  assert.equal(targetedComplete.status, 0, targetedComplete.stderr);
  assert.deepEqual(
    targetedComplete.writes.map(({ method, path, body }) => [
      method,
      path,
      body["state"],
      body["state_reason"],
    ]),
    [["PATCH", "/issues/131", "closed", "completed"]],
  );
});

await test("complete passing artifacts do not hide a cancelled or skipped fleet run", () => {
  for (const conclusion of ["cancelled", "skipped"]) {
    const { status, stderr, writes } = runCanary({
      artifacts: fleetEvidence(),
      conclusion,
      selection: "all",
      issues: [issue(130, "infrastructure", { state: "closed" }), issue(131, repo)],
    });
    assert.equal(status, 0, stderr);
    assert.deepEqual(
      writes.map(({ path, body }) => [path, body["state"]]),
      [
        ["/issues/131", "closed"],
        ["/issues/130", "open"],
      ],
    );
    const infraBody = string(writes[1]?.body["body"]);
    assert.ok(infraBody.includes(`Qualification result: ${conclusion}.`));
    assert.doesNotMatch(infraBody, /Incomplete or inconsistent source evidence:/);
  }
});

await test("pagination ignores pull requests, sends GitHub API headers, and supersedes duplicates", () => {
  const page1 = [
    ...Array.from({ length: 99 }, (_, index) =>
      issue(1000 + index, repo, { updated_at: "2026-04-10T00:00:00Z", pull_request: {} }),
    ),
    issue(131, repo, { updated_at: "2026-04-05T00:00:00Z" }),
  ];
  const page2 = [
    issue(101, repo, { body: null }),
    issue(102, repo, { body: "" }),
    issue(100, repo, { updated_at: "2026-04-01T00:00:00Z" }),
  ];
  const { status, stdout, stderr, requests, writes } = runCanary({
    issuePages: [page1, page2],
  });
  assert.equal(status, 0, stderr);
  assert.deepEqual(
    requests.filter(({ method }) => method === "GET").map(({ url }) => url),
    [
      "https://api.github.com/repos/fitchmultz/.github",
      "https://api.github.com/repos/fitchmultz/.github/issues?state=all&per_page=100&page=1",
      "https://api.github.com/repos/fitchmultz/.github/issues?state=all&per_page=100&page=2",
      "https://api.github.com/repos/fitchmultz/.github/actions/workflows/pi-canary.yml/runs?branch=main&status=completed&per_page=100&page=1",
    ],
  );
  for (const request of requests) {
    assert.equal(request.headers["x-github-api-version"], "2022-11-28");
    assert.equal(request.headers["accept"], "application/vnd.github+json");
    assert.equal(request.headers["authorization"], "Bearer fixture-only");
    assert.equal(
      request.headers["content-type"],
      request.method === "GET" ? undefined : "application/json",
    );
  }
  assert.deepEqual(
    writes.map(({ method, path }) => [method, path]),
    [
      ["PATCH", "/issues/131"],
      ["POST", "/issues/100/comments"],
      ["PATCH", "/issues/100"],
    ],
  );
  assert.equal(writes[0]?.body["state"], "closed");
  assert.equal(writes[0].body["state_reason"], "completed");
  assert.match(string(writes[1]?.body["body"]), /Superseded by #131/);
  assert.deepEqual(writes[2]?.body, { state: "closed", state_reason: "not_planned" });
  assert.match(stdout, /PASS Pi compatibility: pi-fitch-kit \(#131\); superseded #100/);
});

await test("infrastructure and repository trackers create, reopen, close, and supersede duplicates", () => {
  const infraCreate = runCanary({
    artifacts: [official],
    conclusion: "failure",
    selection: "all",
  });
  assert.equal(infraCreate.status, 0, infraCreate.stderr);
  assert.equal(infraCreate.writes.length, 1);
  assert.equal(infraCreate.writes[0]?.method, "POST");
  assert.equal(infraCreate.writes[0].path, "/issues");
  assert.equal(
    infraCreate.writes[0].body["title"],
    "Pi compatibility: fleet qualification infrastructure",
  );
  assert.match(
    string(infraCreate.writes[0].body["body"]),
    /Incomplete or inconsistent source evidence:/,
  );

  const completeFailedPkg = runCanary({
    artifacts: fleetEvidence(repo),
    conclusion: "failure",
    selection: "all",
    issues: [
      issue(130, "infrastructure"),
      issue(131, repo, { state: "closed" }),
      issue(132, "infrastructure"),
    ],
  });
  assert.equal(completeFailedPkg.status, 0, completeFailedPkg.stderr);
  const closedInfra = completeFailedPkg.writes.find(({ path }) => path === "/issues/130");
  assert.equal(closedInfra?.body["state"], "closed");
  assert.equal(closedInfra.body["state_reason"], "completed");
  assert.doesNotMatch(
    string(closedInfra.body["body"]),
    /Incomplete or inconsistent source evidence:/,
  );
  const supersededInfra = completeFailedPkg.writes.filter(({ path }) =>
    /^\/issues\/132(?:\/comments)?$/.test(path),
  );
  assert.deepEqual(
    supersededInfra.map(({ method }) => method),
    ["POST", "PATCH"],
  );
  assert.match(
    string(supersededInfra[0]?.body["body"]),
    /Superseded by #130, which now tracks this report across all hosts\./,
  );
  assert.deepEqual(supersededInfra[1]?.body, { state: "closed", state_reason: "not_planned" });
  const reopenedPkg = completeFailedPkg.writes.find(({ path }) => path === "/issues/131");
  assert.equal(reopenedPkg?.body["state"], "open");
  assert.equal("state_reason" in reopenedPkg.body, false);
  assert.match(string(reopenedPkg.body["body"]), /SDK probe failed/);

  const failedWithIncomplete = runCanary({
    artifacts: fleetEvidence(repo).filter(
      (item) => !(item.repo === "macuse" && item.flavor === "fork"),
    ),
    conclusion: "failure",
    selection: "all",
    issues: [
      issue(130, "infrastructure", { state: "closed" }),
      issue(131, repo, { state: "closed" }),
    ],
  });
  assert.equal(failedWithIncomplete.status, 0, failedWithIncomplete.stderr);
  const reopenedInfra = failedWithIncomplete.writes.find(({ path }) => path === "/issues/130");
  assert.equal(reopenedInfra?.body["state"], "open");
  assert.equal("state_reason" in reopenedInfra.body, false);
  assert.match(
    string(reopenedInfra.body["body"]),
    /Incomplete or inconsistent source evidence: macuse\./,
  );
  assert.equal(
    failedWithIncomplete.writes.find(({ path }) => path === "/issues/131")?.body["state"],
    "open",
  );

  const createPkg = runCanary({ artifacts: [failure, fork], conclusion: "failure" });
  assert.equal(createPkg.status, 0, createPkg.stderr);
  assert.deepEqual(
    createPkg.writes.map(({ method, path, body }) => [method, path, body["title"]]),
    [["POST", "/issues", `Pi compatibility: ${repo}`]],
  );

  const fullSuccess = runCanary({
    artifacts: fleetEvidence(),
    selection: "all",
    issues: [issue(130, "infrastructure"), issue(131, repo)],
  });
  assert.equal(fullSuccess.status, 0, fullSuccess.stderr);
  assert.deepEqual(
    fullSuccess.writes.map(({ method, path, body }) => [
      method,
      path,
      body["state"],
      body["state_reason"],
    ]),
    [
      ["PATCH", "/issues/131", "closed", "completed"],
      ["PATCH", "/issues/130", "closed", "completed"],
    ],
  );
});

await test("a failed repository supersedes duplicate trackers only when its evidence is complete", () => {
  for (const complete of [false, true]) {
    const { status, stderr, writes } = runCanary({
      artifacts: complete ? [failure, fork] : [failure],
      conclusion: "failure",
      issues: [issue(131), issue(132)],
    });
    assert.equal(status, 0, stderr);
    assert.deepEqual(
      writes.map(({ method, path }) => [method, path]),
      [
        ["PATCH", "/issues/131"],
        ...(complete
          ? [
              ["POST", "/issues/132/comments"],
              ["PATCH", "/issues/132"],
            ]
          : []),
      ],
    );
    assert.equal(writes[0]?.body["state"], "open");
    if (complete) {
      assert.match(string(writes[1]?.body["body"]), /Superseded by #131/);
      assert.deepEqual(writes[2]?.body, { state: "closed", state_reason: "not_planned" });
    }
  }
});
