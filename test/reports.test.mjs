import { readRecord, records, string } from "../scripts/common.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  failureReports,
  matchIssues,
  reportKey,
  retiredIssues,
} from "../scripts/report-canary.mjs";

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
  assert.match(reports[0].body, /--target 0.86.1/);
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

await test("split contracts need static evidence from the tested source before closing", () => {
  const runtime = [
    { ...pass, runtimeOnly: true },
    { ...fork, runtimeOnly: true },
  ];
  const evidence = { repo: pass.repo, lane: "static", source: pass.source, result: "passed" };
  /** @param {...import("../scripts/report-canary.mjs").Evidence} extra */
  const report = (...extra) => {
    const [result] = failureReports([...runtime, ...extra], run, inventory);
    assert.ok(result);
    return result;
  };
  assert.equal(report().complete, false);
  assert.equal(report({ ...evidence, source: "another" }).complete, false);
  assert.equal(report(evidence).complete, true);
  const failed = report({ ...evidence, result: "failed" });
  assert.equal(failed.failed, true);
  assert.match(failed.body, /npm run check:static/);
  assert.doesNotMatch(failed.body, /undefined/);
});

await test("published npm failures replay the published consumer check", () => {
  const [report] = failureReports(
    [{ ...pass, repo: "pi-oracle", result: "failed", phase: "published-npm" }],
    run,
  );
  assert.ok(report);
  assert.match(report.body, /^node scripts\/qualify\.mjs .* --published\b/m);
});

await test("retirement requires an open automation marker for a repository absent from the fleet", () => {
  /** @param {number} number @param {string} repo */
  const issue = (number, repo, overrides = {}) => ({
    number,
    state: "open",
    body: reportKey(repo),
    ...overrides,
  });
  const issues = [
    issue(96, "pi-local-agents-only"),
    issue(97, "pi-edit-session-in-place"),
    issue(1, "pi-fitch-kit"),
    issue(2, "pi-local-agents-only", { state: "closed" }),
    issue(3, "infrastructure"),
    issue(4, "pi-local-agents-only", { pull_request: {} }),
    issue(6, "x", { title: "Pi compatibility: retired", body: "Not an automation-owned issue" }),
    issue(7, "x", { body: "<!-- pi-compatibility:pi-fitch-kit-extra -->" }),
    issue(8, "x", { body: "<!-- pi-compatibility:broken marker -->" }),
  ];
  assert.deepEqual(
    retiredIssues(issues, inventory).map(({ repo, issue: item }) => [repo, item.number]),
    [
      ["pi-local-agents-only", 96],
      ["pi-edit-session-in-place", 97],
      ["pi-fitch-kit-extra", 7],
    ],
  );
  assert.ok(issues[0]);
  assert.equal(
    retiredIssues([issues[0]], [{ repo: "pi-local-agents-only" }]).length,
    0,
    "a re-enrolled repository remains active",
  );
});

await test("only full canaries maintain fleet trackers and retire removed entries on the default branch", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-retired-reports-"));
  const script = fileURLToPath(new URL("../scripts/report-canary.mjs", import.meta.url));
  const callsFile = join(root, "calls.json");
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
  try {
    /** @param {string} ref @param {string} defaultBranch @param {string} conclusion */
    function invoke(ref, defaultBranch, conclusion, selection = "all") {
      const result = spawnSync(
        process.execPath,
        [
          "--input-type=module",
          "--eval",
          `
        import { writeFileSync } from "node:fs";
        import { pathToFileURL } from "node:url";
        const calls = [];
        globalThis.fetch = async (url, options) => {
          calls.push({ url, method: options.method, body: options.body ? JSON.parse(options.body) : null });
          let response = {};
          if (options.method === "GET") {
            if (url === "https://api.github.com/repos/fitchmultz/.github") response = { default_branch: ${JSON.stringify(defaultBranch)} };
            else if (url === "https://api.github.com/repos/fitchmultz/.github/issues?state=all&per_page=100&page=1") response = ${JSON.stringify(issues)};
            else throw new Error("Unexpected GitHub read: " + url);
          }
          return { ok: true, json: async () => response };
        };
        process.argv = [process.execPath, ${JSON.stringify(script)}, ${JSON.stringify(root)}, "${conclusion}"];
        await import(pathToFileURL(${JSON.stringify(script)}));
        writeFileSync(${JSON.stringify(callsFile)}, JSON.stringify(calls));
      `,
        ],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            GITHUB_REPOSITORY: "fitchmultz/.github",
            GITHUB_RUN_ID: "123",
            GH_TOKEN: "fixture-only",
            GITHUB_REF: ref,
            CANARY_REPOSITORY: selection,
          },
        },
      );
      const calls = records(JSON.parse(readFileSync(callsFile, "utf8"))).map((call) => ({
        url: string(call.url),
        method: call.method,
        body: call.body,
      }));
      return { result, calls };
    }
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
      if (conclusion !== "success") {
        writeFileSync(join(root, "qualification.json"), JSON.stringify(pass));
      }
      const { result, calls } = invoke(ref, defaultBranch, conclusion);
      if (conclusion !== "failure") {
        assert.equal(result.status, 1, result.stderr);
        assert.match(result.stderr, /no qualification evidence/i);
        assert.doesNotMatch(result.stdout, /PASS/);
      } else {
        assert.equal(result.status, 0, result.stderr);
      }
      for (const number of [96, 97]) {
        const mutations = calls.filter((call) => call.url.includes(`/issues/${number}`));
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
      assert.equal(
        readRecord(infrastructure?.body).state,
        "open",
        "a failed run still reports missing evidence as infrastructure",
      );
      if (mayRetire) {
        assert.match(result.stdout, /RETIRED Pi compatibility: pi-local-agents-only \(#96\)/);
      } else {
        assert.doesNotMatch(result.stdout, /RETIRED/);
      }
    }
    const targeted = () => invoke("refs/heads/main", "main", "success", "fitchmultz/pi-fitch-kit");
    writeFileSync(join(root, "qualification.json"), JSON.stringify(pass));
    const partial = targeted();
    assert.equal(partial.result.status, 1);
    assert.match(
      partial.result.stderr,
      /Incomplete or inconsistent source evidence: pi-fitch-kit\./,
    );
    assert.ok(partial.calls.every((call) => call.method === "GET"));

    mkdirSync(join(root, "fork"));
    writeFileSync(join(root, "fork", "qualification.json"), JSON.stringify(fork));
    const complete = targeted();
    assert.equal(complete.result.status, 0, complete.result.stderr);
    assert.deepEqual(
      complete.calls
        .filter((call) => call.method !== "GET")
        .map((call) => [call.method, call.url, readRecord(call.body).state]),
      [["PATCH", "https://api.github.com/repos/fitchmultz/.github/issues/131", "closed"]],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

await test("an installation failure retains the requested host before provenance is available", () => {
  const [report] = failureReports(
    [{ ...pass, host: undefined, target: "0.87.0", result: "failed", phase: "host-install" }],
    run,
    inventory,
  );
  assert.ok(report);
  assert.match(report.body, /official 0.87.0/);
  assert.match(report.body, /host-install/);
});

await test("one open repository issue takes precedence over a closed tracker", () => {
  const report = { key: reportKey("pi-fitch-kit") };
  const closed = { body: report.key, state: "closed" };
  const open = { body: report.key, state: "open" };
  assert.deepEqual(matchIssues([closed, open], report), { canonical: open, duplicates: [] });
  assert.equal(matchIssues([closed], report).canonical, closed);
});
