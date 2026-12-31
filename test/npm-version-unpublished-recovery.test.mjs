import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { sourceMarker } from "../scripts/npm-release-core.mjs";
import {
  completeRelease,
  failedRelease,
  fixture,
  git,
  rawChangelog,
  recordFailedRelease,
  success,
} from "./fixtures/npm-version-harness.mjs";

await test("supersession rejects the wrong target, published bytes, and a release run that did not fail on main", async (t) => {
  const f = fixture(t);
  const bump = failedRelease(f);
  const fixed = f.advance("Fixed source");
  const baseline = f.state();
  const [initial, release] = baseline.releases;
  const [original] = baseline.runs;
  assert.ok(initial && release && original);
  const { registry } = baseline;
  const rejection = /requires a failed or skipped-publish original main release run/;
  for (const [name, changes, version, source, expected] of /** @type {const} */ ([
    ["wrong version", {}, "4.0.2", bump, /does not match the latest automatic version/],
    ["wrong source", {}, "4.0.1", f.first, /does not match the latest automatic version/],
    [
      "npm published",
      {
        registry: {
          ...registry,
          versions: {
            ...registry.versions,
            "4.0.1": { ...registry.versions["4.0.0"], version: "4.0.1" },
          },
        },
      },
      "4.0.1",
      bump,
      /already published on npm/,
    ],
    [
      "GitHub published",
      { releases: [initial, { ...release, draft: false }] },
      "4.0.1",
      bump,
      /already published on GitHub/,
    ],
    ["missing run", { runs: [] }, "4.0.1", bump, rejection],
    [
      "successful run",
      { runs: [{ ...original, conclusion: "success" }] },
      "4.0.1",
      bump,
      rejection,
    ],
    ["active run", { runs: [{ ...original, status: "in_progress" }] }, "4.0.1", bump, rejection],
    ["other branch", { runs: [{ ...original, head_branch: "other" }] }, "4.0.1", bump, rejection],
  ])) {
    await t.test(name, () => {
      f.setState({ ...baseline, ...changes });
      const records = f.state().releases;
      const result = f.reconcile("workflow_dispatch", [
        "--supersede-version",
        version,
        "--supersede-source",
        source,
      ]);
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, expected);
      assert.equal(f.ref("main"), fixed);
      assert.deepEqual(f.state().releases, records);
    });
  }
});

await test("only the trusted main version caller's operator dispatch can request a paired supersession", (t) => {
  const f = fixture(t);
  const args = [
    "reconcile",
    "--source",
    f.source,
    "--app-slug",
    "pi-durable",
    "--supersede-version",
    "4.0.1",
    "--supersede-source",
    f.first,
  ];
  for (const [event, env, expected] of /** @type {const} */ ([
    ["push", {}, /operator workflow_dispatch/],
    ["workflow_dispatch", { GITHUB_REF: "refs/heads/other" }, /only runs from main/],
    ["workflow_dispatch", { GITHUB_ACTIONS: "false" }, /only runs in GitHub Actions/],
    [
      "workflow_dispatch",
      { GITHUB_WORKFLOW_REF: "fitchmultz/pi-oracle/.github/workflows/other.yml@refs/heads/main" },
      /trusted npm-version.yml caller/,
    ],
  ])) {
    const result = f.invoke(args, event, env);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, expected);
  }
  const unpaired = f.reconcile("workflow_dispatch", ["--supersede-version", "4.0.1"]);
  assert.notEqual(unpaired.status, 0);
  assert.match(unpaired.stderr, /requires both --supersede-version and --supersede-source/);
  assert.equal(f.ref("main"), f.first);
});

await test("a failed unpublished release can be replaced twice without changing prior records", (t) => {
  const correctiveNote = "- Correct the unpublished release finding.";
  const f = fixture(t, { repo: "fitchmultz/pi-cursor-sdk", packageName: "pi-cursor-sdk" });
  const args = ["--package-qualified"];
  const bump = failedRelease(f, args);
  const old = structuredClone(f.state());
  const oldTag = f.remoteGit("rev-parse", "refs/tags/v4.0.1");
  const oldChangelog = f.remoteGit("show", `${bump}:CHANGELOG.md`);
  const oldSection = oldChangelog.slice(
    oldChangelog.indexOf("## 4.0.1"),
    oldChangelog.indexOf("## 4.0.0"),
  );
  const fixed = f.advance("Remove the helper reported by post-merge review", correctiveNote);

  success(f.reconcile("push", args));
  assert.equal(f.ref(), fixed);

  const s = f.state();
  s.registry.versions["4.0.3"] = { ...s.registry.versions["4.0.0"], version: "4.0.3" };
  f.setState(s);
  git(f.writer, "tag", "v4.0.5", fixed);
  git(f.writer, "push", "--quiet", "origin", "v4.0.5");

  const logOffset = readFileSync(f.log, "utf8").length;
  const superseded = f.reconcile("workflow_dispatch", [
    ...args,
    "--supersede-version",
    "4.0.1",
    "--supersede-source",
    bump,
  ]);
  success(superseded);
  assert.doesNotMatch(superseded.stdout, /published package/);

  const firstReplacement = f.ref();
  assert.equal(f.version(), "4.0.6");
  assert.equal(f.remoteGit("rev-parse", `${firstReplacement}^`), fixed);
  const firstMessage = f.remoteGit("show", "-s", "--format=%B", firstReplacement);
  assert.match(firstMessage, new RegExp(sourceMarker(fixed)));
  assert.match(firstMessage, new RegExp(`<!-- pi-npm-supersedes: 4\\.0\\.1 ${bump} -->`));
  assert.equal(
    readFileSync(f.output, "utf8"),
    `commit=${firstReplacement}\nversion=4.0.6\nsource=${fixed}\n`,
  );

  const notes = rawChangelog(f, firstReplacement);
  const oldStart = notes.indexOf("## 4.0.1");
  const replacement = notes.slice(notes.indexOf("## 4.0.6"), oldStart);
  const carried = "### Changed\n\nA real pending change.\nA second pending change.";
  assert.equal(
    /<!-- npm-release:unreleased:start -->\n([\s\S]*?)<!-- npm-release:unreleased:end -->/
      .exec(replacement)?.[1]
      ?.trim(),
    correctiveNote,
  );
  assert.ok(
    replacement.includes(
      `<!-- npm-release:unreleased:end -->\n\n<!-- npm-release:carried:start -->\n${carried}\n<!-- npm-release:carried:end -->\n\n- Supersedes unpublished 4.0.1 from ${bump}. Includes all changes since v4.0.0; the original release records remain unchanged.`,
    ),
  );
  assert.equal(notes.slice(oldStart, notes.indexOf("## 4.0.0")), oldSection);

  const generated = readFileSync(f.log, "utf8").slice(logOffset);
  assert.deepEqual(
    generated.split("\n").filter((line) => line.startsWith("generate-notes ")),
    ["generate-notes previous=v4.0.0"],
  );
  assert.doesNotMatch(generated, /\/rerun|\/dispatches|DELETE/);
  assert.deepEqual(f.state().releases, old.releases);
  assert.deepEqual(f.state().runs, old.runs);
  assert.deepEqual(f.state().artifacts, old.artifacts);
  assert.equal(f.remoteGit("rev-parse", "refs/tags/v4.0.1"), oldTag);

  recordFailedRelease(f, firstReplacement, "4.0.6", fixed, "schedule");
  const failedRecords = structuredClone(f.state());
  const failedTag = f.remoteGit("rev-parse", "refs/tags/v4.0.6");
  const previousSections = f
    .remoteGit("show", `${firstReplacement}:CHANGELOG.md`)
    .split("## 4.0.6")[1];
  const fixedAgain = f.advance("Fix the second failed release", "- Second corrective note.");

  success(
    f.reconcile("workflow_dispatch", [
      ...args,
      "--supersede-version",
      "4.0.6",
      "--supersede-source",
      firstReplacement,
    ]),
  );
  const secondReplacement = f.ref();
  const secondMessage = f.remoteGit("show", "-s", "--format=%B", secondReplacement);
  assert.match(secondMessage, new RegExp(sourceMarker(fixedAgain)));
  assert.match(
    secondMessage,
    new RegExp(`<!-- pi-npm-supersedes: 4\\.0\\.6 ${firstReplacement} -->`),
  );

  const secondText = f.remoteGit("show", `${secondReplacement}:CHANGELOG.md`);
  const secondSection = secondText.slice(
    secondText.indexOf("## 4.0.7"),
    secondText.indexOf("## 4.0.6"),
  );
  assert.equal(
    /<!-- npm-release:unreleased:start -->\n([\s\S]*?)<!-- npm-release:unreleased:end -->/
      .exec(secondSection)?.[1]
      ?.trim(),
    "- Second corrective note.",
  );
  assert.equal(
    /<!-- npm-release:carried:start -->\n([\s\S]*?)\n<!-- npm-release:carried:end -->/.exec(
      secondSection,
    )?.[1],
    `${carried}\n\n${correctiveNote}`,
  );
  assert.equal(secondText.split("## 4.0.6")[1], previousSections);
  assert.equal(secondSection.split("What's Changed").length, 2);
  assert.deepEqual(f.state().releases, failedRecords.releases);
  assert.deepEqual(f.state().runs, failedRecords.runs);
  assert.deepEqual(f.state().artifacts, failedRecords.artifacts);
  assert.equal(f.remoteGit("rev-parse", "refs/tags/v4.0.6"), failedTag);
  assert.equal(f.remoteGit("rev-parse", "refs/tags/v4.0.1"), oldTag);

  completeRelease(f, secondReplacement, "4.0.7", fixedAgain, "sha512-fixed");
  const afterRecovery = f.advance("Ordinary change after recovery");
  success(f.reconcile("push", args));
  assert.equal(f.version(), "4.0.8");
  assert.match(
    f.remoteGit("show", "-s", "--format=%B", "main"),
    new RegExp(sourceMarker(afterRecovery)),
  );
});

await test("supersession recovers an unpublished release whose workflow concluded success with publish skipped", (t) => {
  const f = fixture(t);
  const bump = failedRelease(f);
  const fixed = f.advance("Fix release publish condition");
  const s = f.state();
  assert.ok(s.runs[0]);
  s.runs[0]["conclusion"] = "success";
  f.setState({
    ...s,
    jobsByRun: {
      [String(s.runs[0]["id"])]: [
        { name: "plan / plan", status: "completed", conclusion: "success" },
        { name: "Release qualification", status: "completed", conclusion: "success" },
        { name: "release / publish", status: "completed", conclusion: "skipped" },
      ],
    },
  });
  success(
    f.reconcile("workflow_dispatch", ["--supersede-version", "4.0.1", "--supersede-source", bump]),
  );
  assert.notEqual(f.ref(), fixed);
  assert.equal(f.version(), "4.0.2");
  assert.match(
    f.remoteGit("show", "main:CHANGELOG.md"),
    /<!-- npm-release:unreleased:start -->\s*<!-- npm-release:unreleased:end -->/,
  );
  assert.match(
    f.remoteGit("show", "-s", "--format=%B", "main"),
    new RegExp(`<!-- pi-npm-supersedes: 4\\.0\\.1 ${bump} -->`),
  );
});

await test("supersession requires an eligible completed run and no successful publish on any page", (t) => {
  const f = fixture(t);
  const bump = failedRelease(f);
  const main = f.advance("Repair main after a failed release");
  const baseline = f.state();
  const [latest] = baseline.runs;
  assert.ok(latest);
  const prior = { ...latest, id: 93 };
  const job = (name = "publish") => ({ name, status: "completed", conclusion: "success" });
  for (const candidate of [
    { runs: [latest, prior], jobsByRun: { 93: [job()] } },
    { runs: [latest], jobsByRun: { 99: [job("plan"), job("release / publish")] } },
    { runs: [{ ...latest, conclusion: "cancelled" }] },
    { runs: [{ ...latest, event: "pull_request" }] },
    { runs: [{ ...latest, event: 123 }] },
    {
      runs: [{ ...latest, conclusion: "success" }],
      jobsByRun: { 99: [{ name: {} }, job("plan")] },
    },
  ]) {
    f.setState({ ...baseline, pageSize: 1, ...candidate });
    const result = f.reconcile("workflow_dispatch", [
      "--supersede-version",
      "4.0.1",
      "--supersede-source",
      bump,
    ]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /requires a failed or skipped-publish original main release run/);
    assert.equal(f.ref(), main);
  }
  f.setState({ ...baseline, jobsByRun: { 99: null } });
  const missingJobs = f.reconcile("workflow_dispatch", [
    "--supersede-version",
    "4.0.1",
    "--supersede-source",
    bump,
  ]);
  assert.equal(missingJobs.status, 1);
  assert.match(missingJobs.stderr, /Expected an array/);
  assert.equal(f.ref(), main);
});

await test("supersession rejects replacing a failed version before main advances past it", (t) => {
  const f = fixture(t);
  const bump = failedRelease(f);
  const result = f.reconcile("workflow_dispatch", [
    "--supersede-version",
    "4.0.1",
    "--supersede-source",
    bump,
  ]);
  assert.equal(result.status, 1);
  assert.match(
    result.stderr,
    /Supersession requires fixed main after the failed automatic version/,
  );
  assert.equal(f.ref("main"), bump);
});
