import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { sourceMarker } from "../scripts/npm-release-core.mjs";
import {
  completeRelease,
  failedRelease,
  fixture,
  git,
  success,
} from "./fixtures/npm-version-harness.mjs";

await test("queued main merges wait for the in-flight release and the next scheduled batch", (t) => {
  const f = fixture(t);
  const current = f.advance("A merge before manual dispatch");
  success(f.reconcile("workflow_dispatch"));
  const bump = f.ref();
  assert.equal(f.remoteGit("rev-parse", `${bump}^`), current);
  assert.match(f.remoteGit("show", "-s", "--format=%B", bump), new RegExp(sourceMarker(f.first)));

  const queued = f.advance("A merge queued during publication");
  success(f.reconcile("push"));
  assert.equal(f.ref(), queued);
  completeRelease(f, bump, "4.0.1", f.first);
  success(f.reconcile("workflow_run"));
  assert.equal(f.ref(), queued);
  success(f.reconcile("schedule"));
  assert.equal(f.version(), "4.0.2");
  assert.equal(f.remoteGit("rev-parse", "main^"), queued);
  assert.match(f.remoteGit("show", "-s", "--format=%B", "main"), new RegExp(sourceMarker(queued)));
});

await test("scheduled retries keep the original candidate or require immutable automation", (t) => {
  const f = fixture(t);
  const bump = failedRelease(f);
  const main = f.advance("Queue another merge");
  const baseline = f.state();
  const [run] = baseline.runs;
  assert.ok(run);
  const sha = "a".repeat(40);
  const expired = [{ run_id: run["id"], name: `npm-candidate-${bump}`, expired: true }];
  const workflow = "fitchmultz/.github/.github/workflows/npm-release-qualified.yml";
  const unrelated = [
    { ...run, id: 106, head_branch: "topic", status: "in_progress" },
    { ...run, id: 107, event: "pull_request", status: "in_progress" },
  ];
  const eligible = [{ name: "other", run_id: run["id"] }, ...baseline.artifacts];
  for (const [name, event, patch, expected] of /** @type {const} */ ([
    ["unpublished workflow completion", "workflow_run", {}, null],
    [
      "active eligible run",
      "schedule",
      { runs: [...unrelated, run, { ...run, id: 105, status: "in_progress" }], pageSize: 1 },
      null,
    ],
    [
      "retained candidate ignores unrelated runs and prereleases",
      "schedule",
      {
        runs: [...unrelated, run],
        releases: [...baseline.releases, { tag_name: "v4.0.1", draft: false, prerelease: true }],
        artifacts: eligible,
        pageSize: 1,
      },
      "/99/rerun-failed-jobs",
    ],
    [
      "expired candidate on floating automation",
      "schedule",
      {
        artifacts: expired,
        runs: [{ ...run, referenced_workflows: [{ path: `${workflow}@main`, sha }] }],
      },
      /without a single immutable automation revision/,
    ],
    [
      "expired candidate on pinned automation",
      "schedule",
      {
        artifacts: expired,
        runs: [{ ...run, referenced_workflows: [{ path: `${workflow}@${sha}`, sha }] }],
      },
      "/99/rerun",
    ],
    [
      "draft without original run after main advances",
      "schedule",
      { runs: [] },
      /cannot reproduce its provenance/,
    ],
    [
      "malformed run ID",
      "schedule",
      { runs: [{ ...run, id: "../dispatches" }] },
      /Invalid npm release run ID/,
    ],
  ])) {
    f.setState({ ...baseline, ...patch });
    const offset = readFileSync(f.log, "utf8").length;
    const result = f.reconcile(event);
    if (expected instanceof RegExp) {
      assert.equal(result.status, 1, name);
      assert.match(result.stderr, expected, name);
    } else {
      success(result);
    }
    const writes = readFileSync(f.log, "utf8")
      .slice(offset)
      .split("\n")
      .filter((line) => line.startsWith("POST "));
    assert.deepEqual(
      writes,
      typeof expected === "string"
        ? [`POST /repos/fitchmultz/pi-oracle/actions/runs${expected}`]
        : [],
      name,
    );
    assert.equal(f.ref(), main, name);
  }
});

await test("release completion only retries matching published drafts with a retained candidate and attempts left", (t) => {
  const f = fixture(t);
  const bump = failedRelease(f);
  const baseline = f.state();
  const [original] = baseline.runs;
  const release = baseline.releases.find((item) => item["tag_name"] === "v4.0.1");
  assert.ok(original && release);
  const draft = {
    ...release,
    body: `${sourceMarker(f.first)}\n<!-- pi-npm-release: ${bump} sha512-published -->`,
  };
  const registry = {
    ...baseline.registry,
    "dist-tags": { latest: "4.0.1" },
    versions: {
      ...baseline.registry.versions,
      "4.0.1": {
        ...baseline.registry.versions["4.0.0"],
        version: "4.0.1",
        dist: { integrity: "sha512-published" },
      },
    },
  };
  for (const [name, run, artifacts, matching, retry] of /** @type {const} */ ([
    ["last eligible attempt", { ...original, run_attempt: 2 }, baseline.artifacts, true, true],
    ["exhausted", { ...original, run_attempt: 3 }, baseline.artifacts, true, false],
    ["zero attempt", { ...original, run_attempt: 0 }, baseline.artifacts, true, false],
    ["malformed attempt", { ...original, run_attempt: "1" }, baseline.artifacts, true, false],
    [
      "not a failed run",
      { ...original, run_attempt: 1, conclusion: "success" },
      baseline.artifacts,
      true,
      false,
    ],
    ["candidate unavailable", { ...original, run_attempt: 1 }, [], true, false],
    ["published bytes differ", { ...original, run_attempt: 1 }, baseline.artifacts, false, false],
  ])) {
    f.setState({
      ...baseline,
      registry,
      releases: [matching ? draft : release],
      runs: [run],
      artifacts,
    });
    const offset = readFileSync(f.log, "utf8").length;
    success(f.reconcile("workflow_run"));
    const calls = readFileSync(f.log, "utf8").slice(offset);
    if (retry) {
      assert.match(calls, /\/99\/rerun-failed-jobs$/m, name);
    } else {
      assert.doesNotMatch(calls, /POST /, name);
    }
    assert.equal(f.ref(), bump, name);
  }
});

await test("a published release takes priority over a draft and must match npm bytes, signed source, and tag", (t) => {
  const f = fixture(t);
  const bump = failedRelease(f);
  const main = f.advance("A queued source change");
  completeRelease(f, bump, "4.0.1", f.first);
  const baseline = f.state();
  const stable = baseline.releases.find((release) => release["tag_name"] === "v4.0.1");
  assert.ok(stable && typeof stable["body"] === "string");
  f.setState({
    ...baseline,
    pageSize: 1,
    releases: [{ tag_name: "v4.0.1", draft: true }, ...baseline.releases],
  });
  success(f.reconcile("workflow_run"));
  assert.equal(f.ref(), main);

  const marker = `<!-- pi-npm-release: ${bump} sha512-4.0.1 -->`;
  const source = sourceMarker(f.first);
  for (const [name, body] of /** @type {const} */ ([
    ["integrity mismatch", `${marker.replace("sha512-4.0.1", "sha512-wrong")}\n${source}`],
    ["source mismatch", `${marker}\n${sourceMarker(main)}`],
    ["ambiguous marker", `${marker}\n${marker}\n${source}`],
  ])) {
    f.setState({ ...baseline, releases: [{ ...stable, body }] });
    const result = f.reconcile("schedule");
    assert.equal(result.status, 1, name);
    assert.match(result.stderr, /Published GitHub release v4\.0\.1 does not match/, name);
    assert.equal(f.ref(), main, name);
  }
  f.setState(baseline);
  f.remoteGit("tag", "-d", "v4.0.1");
  git(f.source, "tag", "-d", "v4.0.1");
  const missingTag = f.reconcile("schedule");
  assert.equal(missingTag.status, 1);
  assert.match(missingTag.stderr, /Published GitHub release v4\.0\.1 does not match/);
  assert.equal(f.ref(), main);
  assert.doesNotMatch(readFileSync(f.log, "utf8"), /\/rerun|\/dispatches/);

  completeRelease(f, bump, "4.0.1", f.first);
  const ahead = f.state();
  ahead.registry.versions["4.0.2"] = { ...ahead.registry.versions["4.0.1"], version: "4.0.2" };
  ahead.registry["dist-tags"]["latest"] = "4.0.2";
  f.setState(ahead);
  success(f.reconcile("schedule"));
  assert.match(readFileSync(f.log, "utf8"), /generate-notes previous=v4\.0\.1/);
});

await test("scheduled reconciliation dispatches missing publication on main", (t) => {
  const f = fixture(t);
  success(f.reconcile());
  const bump = f.ref();
  success(f.reconcile("schedule"));
  assert.match(
    readFileSync(f.log, "utf8"),
    /POST .*\/actions\/workflows\/npm-release\.yml\/dispatches/,
  );
  assert.equal(f.ref(), bump);
});
