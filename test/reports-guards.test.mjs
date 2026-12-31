import assert from "node:assert/strict";
import test from "node:test";
import { failure, official, repo, runCanary, staticPass } from "./fixtures/canary-report.mjs";

await test("canary selection deduplicates known repositories and rejects unknown or empty segments", () => {
  const fullRepo = `fitchmultz/${repo}`;
  for (const selection of ["fitchmultz/unknown", `${fullRepo},`, ""]) {
    const { status, stderr, requests } = runCanary({ selection });
    assert.equal(status, 1);
    assert.match(stderr, /Unknown fleet selection:/);
    assert.deepEqual(requests, []);
  }

  const { status, stderr, writes } = runCanary({
    selection: `${fullRepo},${fullRepo}`,
    conclusion: "failure",
    artifacts: [failure],
  });
  assert.equal(status, 0, stderr);
  assert.deepEqual(
    writes.map(({ method, path, body }) => [method, path, body["title"]]),
    [["POST", "/issues", `Pi compatibility: ${repo}`]],
  );
});

await test("invalid CLI inputs, artifacts, and repository scope fail closed before calling GitHub", () => {
  /** @type {[import("./fixtures/canary-report.mjs").CanaryOptions, RegExp][]} */
  const cases = [
    [
      {
        artifacts: [{ ...staticPass, flavor: "official", platform: "linux", node: "v26.15.1" }],
        conclusion: "failure",
      },
      /0\/qualification\.json: Static qualification artifact must not specify flavor/,
    ],
    [
      {
        artifacts: [{ ...official, repo: "not-in-fleet" }],
        conclusion: "failure",
        selection: "all",
      },
      /not in selected fleet inventory: not-in-fleet/,
    ],
    [
      { artifacts: [{ ...official, repo: "pi-oracle" }], conclusion: "failure" },
      /not in selected fleet inventory: pi-oracle/,
    ],
    [{ repository: `fitchmultz/${repo}` }, /Canary reports belong in the automation repository/],
    [
      { artifacts: [official], conclusion: "neutral", selection: "all" },
      /Invalid qualification result: neutral/,
    ],
    [{ argv: ["evidence"] }, /Usage: report-canary\.mjs/],
    [{ argv: ["evidence", "success", "extra"] }, /Usage: report-canary\.mjs/],
  ];
  for (const [options, diagnostic] of cases) {
    const { status, stderr, requests } = runCanary(options);
    assert.notEqual(status, 0);
    assert.deepEqual(requests, []);
    assert.match(stderr, diagnostic);
  }
});

await test("invalid GitHub issue numbers fail closed before writing", () => {
  /** @type {unknown[]} */
  const badNumbers = [0, Number.MAX_SAFE_INTEGER + 1, "131"];
  for (const number of badNumbers) {
    const { status, stderr, writes } = runCanary({
      issues: [{ number, state: "open", body: `<!-- pi-compatibility:${repo} -->` }],
    });
    assert.notEqual(status, 0);
    assert.deepEqual(writes, []);
    assert.match(stderr, /Invalid GitHub issue number/);
  }
});

await test("GitHub API errors surface status, request ID, and sanitized message without leaking HTML", () => {
  const forbidden = runCanary({
    artifacts: [official],
    conclusion: "failure",
    selection: "all",
    overrides: {
      "GET /": {
        status: 403,
        statusText: "Forbidden",
        headers: { "x-github-request-id": "req-abc-123" },
        json: { message: "Forbidden" },
      },
    },
  });
  assert.notEqual(forbidden.status, 0);
  assert.match(
    forbidden.stderr,
    /GitHub canary report GET \/: HTTP 403 Forbidden \(request req-abc-123\)/,
  );

  const unprocessable = runCanary({
    artifacts: [failure],
    conclusion: "failure",
    overrides: {
      "POST /issues": {
        status: 422,
        statusText: "Unprocessable Entity",
        json: { message: "Validation Failed:\nissue title is too long" },
      },
    },
  });
  assert.equal(unprocessable.status, 1);
  assert.match(
    unprocessable.stderr,
    /GitHub canary report POST issues: HTTP 422 Unprocessable Entity: Validation Failed: issue title is too long/,
  );

  const invalidJson = runCanary({
    artifacts: [official],
    conclusion: "failure",
    selection: "all",
    overrides: {
      "GET /issues?state=all&per_page=100&page=1": {
        status: 200,
        statusText: "OK",
        bodyText: "<html>not json</html>",
      },
    },
  });
  assert.notEqual(invalidJson.status, 0);
  assert.match(
    invalidJson.stderr,
    /GitHub canary report GET https:\/\/api\.github\.com\/repos\/fitchmultz\/\.github\/issues: invalid JSON \(HTTP 200\)/,
  );
  assert.doesNotMatch(invalidJson.stderr, /<html>not json<\/html>/);
});
