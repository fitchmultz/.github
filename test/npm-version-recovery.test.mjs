import { readRecord } from "../scripts/validation.mjs";
import { sourceMarker } from "../scripts/npm-release-core.mjs";
import {
  changelogHeadings,
  changelogSection,
  formatVersion,
  isAncestor,
  manifestAt,
  stageVersion,
  treeFragments,
  versionHeadingPattern,
  versionOnly,
} from "../scripts/npm-version-files.mjs";
import { isVersionCommit, request } from "../scripts/npm-version.mjs";
import assert from "node:assert/strict";
import { once } from "node:events";
import { chmodSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import test from "node:test";
import { inspect } from "node:util";
import {
  completeRelease,
  crossDeviceModules,
  failedRelease,
  fixture,
  git,
  rawChangelog,
  read,
  recordFailedRelease,
  success,
  write,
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
  const cases = /** @type {const} */ ([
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
  ]);
  for (const [name, changes, version, source, expected] of cases) {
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
  const f = fixture(t, {
    repo: "fitchmultz/pi-cursor-sdk",
    packageName: "pi-cursor-sdk",
  });
  const args = ["--package-qualified"];
  const bump = failedRelease(f, args);
  const old = structuredClone(f.state());
  const oldTag = git(f.root, "--git-dir", f.remote, "rev-parse", "refs/tags/v4.0.1");
  const oldChangelog = git(f.root, "--git-dir", f.remote, "show", `${bump}:CHANGELOG.md`);
  const oldSection = oldChangelog.slice(
    oldChangelog.indexOf("## 4.0.1"),
    oldChangelog.indexOf("## 4.0.0"),
  );
  const fixed = f.advance("Remove the helper reported by post-merge review", correctiveNote);

  success(f.reconcile("push", args));
  assert.equal(f.ref("main"), fixed, "Ordinary main events must still wait for the failed version");

  {
    const s = f.state();
    s.registry.versions["4.0.3"] = { ...s.registry.versions["4.0.0"], version: "4.0.3" };
    f.setState(s);
  }
  git(f.writer, "tag", "v4.0.5", fixed);
  git(f.writer, "push", "--quiet", "origin", "v4.0.5");
  const recovery = ["--supersede-version", "4.0.1", "--supersede-source", bump];
  const logOffset = readFileSync(f.log, "utf8").length;
  const superseded = f.reconcile("workflow_dispatch", [...args, ...recovery]);
  success(superseded);
  assert.doesNotMatch(
    superseded.stdout,
    /published package/,
    "An operator's supersession commits its replacement without a package comparison",
  );

  const firstReplacement = f.ref("main");
  assert.notEqual(firstReplacement, fixed);
  assert.equal(
    readRecord(
      JSON.parse(git(f.root, "--git-dir", f.remote, "show", `${firstReplacement}:package.json`)),
    )["version"],
    "4.0.6",
  );
  assert.equal(git(f.root, "--git-dir", f.remote, "merge-base", fixed, firstReplacement), fixed);
  const firstMessage = git(
    f.root,
    "--git-dir",
    f.remote,
    "show",
    "-s",
    "--format=%B",
    firstReplacement,
  );
  assert.match(firstMessage, new RegExp(sourceMarker(fixed)));
  assert.match(firstMessage, new RegExp(`<!-- pi-npm-supersedes: 4\\.0\\.1 ${bump} -->`));
  assert.match(
    readFileSync(f.output, "utf8"),
    new RegExp(`commit=${firstReplacement}\\nversion=4\\.0\\.6\\nsource=${fixed}`),
  );

  const notes = rawChangelog(f, firstReplacement);
  const oldStart = notes.indexOf("## 4.0.1");
  const replacement = notes.slice(notes.indexOf("## 4.0.6"), oldStart);
  const pending =
    /<!-- npm-release:unreleased:start -->\n([\s\S]*?)<!-- npm-release:unreleased:end -->/
      .exec(replacement)?.[1]
      ?.trim();
  assert.equal(
    pending,
    correctiveNote,
    "Only current Unreleased notes belong in the mutable pending block",
  );
  const carried = "### Changed\n\nA real pending change.\nA second pending change.";
  assert.equal(
    replacement.split(carried).length,
    2,
    "The replacement must carry the curated block exactly once",
  );
  assert.ok(
    replacement.includes(
      `<!-- npm-release:unreleased:end -->\n\n<!-- npm-release:carried:start -->\n${carried}\n<!-- npm-release:carried:end -->\n\n- Supersedes unpublished 4.0.1`,
    ),
    "Curated notes must remain outside the pending block and before generated notes",
  );
  assert.ok(
    replacement.includes(
      `- Supersedes unpublished 4.0.1 from ${bump}. Includes all changes since v4.0.0; the original release records remain unchanged.`,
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
  assert.equal(git(f.root, "--git-dir", f.remote, "rev-parse", "refs/tags/v4.0.1"), oldTag);

  recordFailedRelease(f, firstReplacement, "4.0.6", fixed, "schedule");
  const failedRecords = structuredClone(f.state());
  const failedTag = git(f.root, "--git-dir", f.remote, "rev-parse", "refs/tags/v4.0.6");
  const previousSections = git(
    f.root,
    "--git-dir",
    f.remote,
    "show",
    `${firstReplacement}:CHANGELOG.md`,
  ).split("## 4.0.6")[1];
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
  const secondReplacement = f.ref("main");
  const secondMessage = git(
    f.root,
    "--git-dir",
    f.remote,
    "show",
    "-s",
    "--format=%B",
    secondReplacement,
  );
  assert.match(secondMessage, new RegExp(sourceMarker(fixedAgain)));
  assert.match(
    secondMessage,
    new RegExp(`<!-- pi-npm-supersedes: 4\\.0\\.6 ${firstReplacement} -->`),
  );

  const secondText = git(
    f.root,
    "--git-dir",
    f.remote,
    "show",
    `${secondReplacement}:CHANGELOG.md`,
  );
  const secondSection = secondText.slice(
    secondText.indexOf("## 4.0.7"),
    secondText.indexOf("## 4.0.6"),
  );
  for (const literal of [
    "A real pending change.",
    "A second pending change.",
    correctiveNote,
    "- Second corrective note.",
  ].filter(Boolean)) {
    assert.equal(
      secondSection.split(literal).length,
      2,
      `Second replacement must contain ${literal} exactly once`,
    );
  }
  const secondPending =
    /<!-- npm-release:unreleased:start -->\n([\s\S]*?)<!-- npm-release:unreleased:end -->/
      .exec(secondSection)?.[1]
      ?.trim();
  assert.equal(secondPending, "- Second corrective note.");
  const secondCarried =
    /<!-- npm-release:carried:start -->\n([\s\S]*?)\n<!-- npm-release:carried:end -->/.exec(
      secondSection,
    )?.[1];
  assert.equal(
    secondCarried,
    ["### Changed\n\nA real pending change.\nA second pending change.", correctiveNote]
      .filter(Boolean)
      .join("\n\n"),
  );
  assert.equal(
    secondText.split("## 4.0.6")[1],
    previousSections,
    "Both older sections must remain unchanged",
  );
  assert.equal(
    secondSection.split("What's Changed").length,
    2,
    "Do not copy prior generated notes",
  );

  assert.deepEqual(f.state().releases, failedRecords.releases);
  assert.deepEqual(f.state().runs, failedRecords.runs);
  assert.deepEqual(f.state().artifacts, failedRecords.artifacts);
  assert.equal(git(f.root, "--git-dir", f.remote, "rev-parse", "refs/tags/v4.0.6"), failedTag);
  assert.equal(git(f.root, "--git-dir", f.remote, "rev-parse", "refs/tags/v4.0.1"), oldTag);

  completeRelease(f, secondReplacement, "4.0.7", fixedAgain, "sha512-fixed");
  const afterRecovery = f.advance("Ordinary change after recovery");
  success(f.reconcile("push", args));
  const ordinaryBump = f.ref("main");
  assert.equal(
    readRecord(
      JSON.parse(git(f.root, "--git-dir", f.remote, "show", `${ordinaryBump}:package.json`)),
    )["version"],
    "4.0.8",
  );
  assert.match(
    git(f.root, "--git-dir", f.remote, "show", "-s", "--format=%B", ordinaryBump),
    new RegExp(sourceMarker(afterRecovery)),
  );
});

await test("supersession recovers an unpublished release whose workflow concluded success with publish skipped", (t) => {
  const f = fixture(t);
  const bump = failedRelease(f);
  const fixed = f.advance("Fix release publish condition");
  {
    const s = f.state();

    assert.ok(s.runs[0]);
    s.runs[0]["conclusion"] = "success";
    const runJobs = [
      { name: "plan / plan", status: "completed", conclusion: "success" },
      { name: "Release qualification", status: "completed", conclusion: "success" },
      { name: "release / publish", status: "completed", conclusion: "skipped" },
    ];
    f.setState({ ...s, jobsByRun: { [String(s.runs[0]["id"])]: runJobs } });
  }
  success(
    f.reconcile("workflow_dispatch", ["--supersede-version", "4.0.1", "--supersede-source", bump]),
  );
  const replacement = f.ref("main");
  assert.notEqual(replacement, fixed);
  assert.equal(
    readRecord(
      JSON.parse(git(f.root, "--git-dir", f.remote, "show", `${replacement}:package.json`)),
    )["version"],
    "4.0.2",
  );
  const changelog = git(f.root, "--git-dir", f.remote, "show", `${replacement}:CHANGELOG.md`);
  assert.match(
    changelog,
    /<!-- npm-release:unreleased:start -->\s*<!-- npm-release:unreleased:end -->/,
  );
  const message = git(f.root, "--git-dir", f.remote, "show", "-s", "--format=%B", replacement);
  assert.match(message, new RegExp(`<!-- pi-npm-supersedes: 4\\.0\\.1 ${bump} -->`));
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
  const cases = [
    { runs: [latest, prior], jobsByRun: { 93: [job()] } },
    { runs: [latest, prior], jobsByRun: { 93: [job("plan"), job("release / publish")] } },
    { runs: [latest], jobsByRun: { 99: [job("plan"), job("publish")] } },
    { runs: [latest], jobsByRun: { 99: [job("release / publish")] } },
    { runs: [{ ...latest, status: "in_progress" }] },
    { runs: [{ ...latest, conclusion: "cancelled" }] },
    { runs: [{ ...latest, event: "pull_request" }] },
    { runs: [{ ...latest, event: 123 }] },
    {
      runs: [{ ...latest, conclusion: "success" }],
      jobsByRun: { 99: [{ name: {} }, job("plan")] },
    },
  ];
  for (const candidate of cases) {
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

await test("workflow_run finalization stops on invalid run_attempt values without rerunning", (t) => {
  const f = fixture(t);
  const bump = failedRelease(f);
  const s = f.state();
  s.registry["dist-tags"]["latest"] = "4.0.1";
  s.registry.versions["4.0.1"] = {
    ...s.registry.versions["4.0.0"],
    version: "4.0.1",
    dist: { integrity: "sha512-verified-bytes" },
  };
  s.releases = [
    ...s.releases.filter((release) => release["tag_name"] !== "v4.0.1"),
    {
      tag_name: "v4.0.1",
      draft: true,
      body: `${sourceMarker(f.first)}\n<!-- pi-npm-release: ${bump} sha512-verified-bytes -->`,
    },
  ];
  const baseRun = {
    id: 105,
    head_sha: bump,
    head_branch: "main",
    event: "push",
    status: "completed",
    conclusion: "failure",
  };
  s.artifacts = [{ run_id: 105, name: `npm-candidate-${bump}`, expired: false }];

  for (const runAttempt of [null, 0, -1, 1.5, "1"]) {
    const offset = readFileSync(f.log, "utf8").length;
    f.setState({ ...s, runs: [{ ...baseRun, run_attempt: runAttempt }] });
    success(f.reconcile("workflow_run"));
    assert.doesNotMatch(readFileSync(f.log, "utf8").slice(offset), /\/rerun|\/dispatches/);
  }
});

await test("the active eligible release takes priority over completed runs and invalid run IDs never become URLs", (t) => {
  const f = fixture(t);
  const bump = failedRelease(f);
  const s = f.state();
  const [original] = s.runs;
  assert.ok(original);
  const active = { ...original, id: 105, status: "in_progress" };
  const unrelated = [
    { ...active, id: 106, head_branch: "topic" },
    { ...active, id: 107, event: "pull_request" },
  ];
  f.setState({ ...s, pageSize: 1, runs: [...unrelated, original, active] });
  const waiting = f.reconcile("schedule");
  success(waiting);
  assert.match(waiting.stdout, /npm release run 105 is in_progress/);
  assert.doesNotMatch(readFileSync(f.log, "utf8"), /\/rerun|\/dispatches/);
  f.setState({ ...s, runs: [...unrelated, { ...original, id: "../dispatches" }] });
  const invalid = f.reconcile("schedule");
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /Invalid npm release run ID/);
  assert.doesNotMatch(readFileSync(f.log, "utf8"), /\/rerun|\/dispatches/);

  const candidate = { name: `npm-candidate-${bump}`, expired: false };
  f.setState({
    ...s,
    pageSize: 1,
    runs: [...unrelated, original],
    releases: [...s.releases, { tag_name: "v4.0.1", draft: false, prerelease: true }],
    artifacts: [
      { ...candidate, run_id: 105 },
      { name: "other", run_id: 99 },
      { ...candidate, run_id: 99 },
    ],
  });
  success(f.reconcile("schedule"));
  assert.match(readFileSync(f.log, "utf8"), /\/runs\/99\/rerun-failed-jobs/);
});

await test("a published stable release takes priority over a draft and must match its tag and source", (t) => {
  const f = fixture(t);
  const bump = failedRelease(f);
  const main = f.advance("A queued source change");
  completeRelease(f, bump, "4.0.1", f.first);
  const s = f.state();
  const stable = s.releases.find((release) => release["tag_name"] === "v4.0.1");
  assert.ok(stable && typeof stable["body"] === "string");
  s.releases.unshift({ tag_name: "v4.0.1", draft: true });
  f.setState({ ...s, pageSize: 1 });
  success(f.reconcile("workflow_run"));
  assert.equal(f.ref(), main);

  git(f.writer, "push", "--quiet", "origin", ":refs/tags/v4.0.1");
  git(f.source, "tag", "-d", "v4.0.1");
  const absent = f.reconcile("schedule");
  assert.equal(absent.status, 1);
  assert.match(absent.stderr, /Published GitHub release v4\.0\.1 does not match/);

  completeRelease(f, bump, "4.0.1", f.first);
  stable["body"] = stable["body"].replace(sourceMarker(f.first), sourceMarker(main));
  f.setState(s);
  const mismatch = f.reconcile("schedule");
  assert.equal(mismatch.status, 1);
  assert.match(mismatch.stderr, /Published GitHub release v4\.0\.1 does not match/);
  assert.doesNotMatch(readFileSync(f.log, "utf8"), /\/rerun|\/dispatches/);

  for (const badBody of [
    `<!-- pi-npm-release: ${bump} sha512-wrong -->\n${sourceMarker(f.first)}`,
    `prefix <!-- pi-npm-release: ${bump} sha512-4.0.1 -->\n${sourceMarker(f.first)}`,
    `<!-- pi-npm-release: ${bump} sha512-4.0.1 -->\n<!-- pi-npm-release: ${bump} sha512-4.0.1 -->\n${sourceMarker(f.first)}`,
  ]) {
    completeRelease(f, bump, "4.0.1", f.first);
    const badState = f.state();
    const publishedRelease = badState.releases.find((release) => release["tag_name"] === "v4.0.1");
    assert.ok(publishedRelease);
    publishedRelease["body"] = badBody;
    f.setState(badState);
    const bad = f.reconcile("schedule");
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /Published GitHub release v4\.0\.1 does not match/);
  }

  completeRelease(f, bump, "4.0.1", f.first);
  const registryAhead = f.state();
  registryAhead.registry.versions["4.0.2"] = {
    ...registryAhead.registry.versions["4.0.1"],
    version: "4.0.2",
  };
  registryAhead.registry["dist-tags"]["latest"] = "4.0.2";
  f.setState(registryAhead);
  success(f.reconcile("schedule"));
  assert.match(readFileSync(f.log, "utf8"), /generate-notes previous=v4\.0\.1/);
});

await test("literal fragments and committed bytes survive Git pathspecs and checkout filters", (t) => {
  const f = fixture(t);
  const fragments = join(f.writer, "changelog.d");
  mkdirSync(join(fragments, "nested"), { recursive: true });
  for (const file of [
    "fix-[1].md",
    "fix-1.md",
    "R*.md",
    "README.md",
    "nested/hidden.md",
    "other.txt",
  ]) {
    writeFileSync(join(fragments, file), `A note for ${file}.\n`);
  }
  symlinkSync("README.md", join(fragments, "symlink.md"));
  writeFileSync(join(f.writer, ".gitattributes"), "CHANGELOG.md text eol=crlf\n");
  writeFileSync(
    join(f.writer, "format.cjs"),
    `
    const fs = require("node:fs");
    const path = "CHANGELOG.md";
    fs.writeFileSync(path, fs.readFileSync(path, "utf8").replace(/\\r?\\n/g, "\\r\\n"));`,
  );
  const manifest = read(join(f.writer, "package.json"));
  write(join(f.writer, "package.json"), { ...manifest, scripts: { format: "node format.cjs" } });
  const main = f.advance("Add literal note paths");
  const notes = treeFragments(f.writer, main);
  assert.deepEqual(notes.paths, [
    "changelog.d/R*.md",
    "changelog.d/fix-1.md",
    "changelog.d/fix-[1].md",
  ]);
  git(f.writer, "tag", "v999999999999999999.0.0");
  git(f.writer, "push", "--quiet", "origin", "v999999999999999999.0.0");
  success(f.reconcile());
  assert.match(readFileSync(f.output, "utf8"), /^version=4\.0\.1$/m);
  assert.equal(
    git(f.root, "--git-dir", f.remote, "ls-tree", "-r", "--name-only", "main", "--", "changelog.d"),
    [
      "changelog.d/README.md",
      "changelog.d/nested/hidden.md",
      "changelog.d/other.txt",
      "changelog.d/symlink.md",
    ].join("\n"),
  );
  const remote = git(f.root, "--git-dir", f.remote, "show", "main:CHANGELOG.md");
  assert.doesNotMatch(remote, /\r/);
  assert.match(remote, /A note for fix-\[1\]\.md\./);
  assert.match(readFileSync(join(f.source, "CHANGELOG.md"), "utf8"), /\r\n/);
});

await test("generated notes and a signed commit SHA are mandatory before updating main", (t) => {
  const f = fixture(t);
  const baseline = f.state();
  const cases = /** @type {const} */ ([
    [{ generatedNotes: "\r\n\t " }, /Generated release notes are empty/],
    [{ createdTreeSha: "b".repeat(40) }, /Remote release tree differs from local version tree/],
    [{ createdCommitVerified: false }, /GitHub did not sign the automatic version commit/],
    [{ createdCommitSha: "not-an-object-id" }, /did not return a valid signed commit SHA/],
    [
      { invalidNpmJson: "secret-npm-body" },
      /npm GET https:\/\/registry\.npmjs\.org\/pi-oracle: invalid JSON \(HTTP 200\)/,
    ],
  ]);
  for (const [state, error] of cases) {
    f.setState({ ...baseline, ...state });
    const result = f.reconcile();
    assert.equal(result.status, 1);
    assert.match(result.stderr, error);
    assert.doesNotMatch(result.stderr, /secret-npm-body/);
    assert.equal(f.ref(), f.first);
    assert.doesNotMatch(readFileSync(f.log, "utf8"), /PATCH/);
  }
});

await test("ref update 422 fails immediately on ruleset/validation errors and retries only non-fast-forward", (t) => {
  const f = fixture(t);
  const baseline = f.state();
  f.setState({
    ...baseline,
    refUpdateError: { status: 422, body: { message: "Repository rule violations found\nLine 2" } },
  });
  const ruleset = f.reconcile();
  assert.equal(ruleset.status, 1);
  assert.match(
    ruleset.stderr,
    /GitHub PATCH https:\/\/api\.github\.com\/repos\/fitchmultz\/pi-oracle\/git\/refs\/heads\/main: HTTP 422: Repository rule violations found Line 2/,
  );
  assert.equal(f.state().botCommits.length, 1);
  assert.equal(f.ref(), f.first);
  assert.equal(readFileSync(f.output, "utf8"), "");

  f.setState({
    ...baseline,
    refUpdateError: { status: 422, text: "sentinel-422-html" },
  });
  const invalidJson = f.reconcile();
  assert.equal(invalidJson.status, 1);
  assert.match(invalidJson.stderr, /GitHub PATCH .*: invalid JSON \(HTTP 422\)/);
  assert.doesNotMatch(invalidJson.stderr, /sentinel-422-html/);
  assert.equal(f.state().botCommits.length, 1);

  f.setState({
    ...baseline,
    refUpdateError: { status: 422, body: { message: "Update is not a fast-forward" } },
  });
  const nonFastForward = f.reconcile();
  assert.equal(nonFastForward.status, 1);
  assert.match(
    nonFastForward.stderr,
    /Main advanced concurrently across 3 version commit attempts/,
  );
  assert.equal(f.state().botCommits.length, 3);
});

await test("three concurrent ref advances exhaust reconciliation without replacing main", (t) => {
  const f = fixture(t);
  const concurrentAdvances = ["Concurrent one", "Concurrent two", "Concurrent three"];
  f.setState({ ...f.state(), concurrentAdvances });
  const result = f.reconcile();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Main advanced concurrently across 3 version commit attempts/);
  assert.equal(f.state().botCommits.length, 3);
  assert.equal(
    git(f.root, "--git-dir", f.remote, "show", "main:concurrent.txt"),
    "Concurrent three",
  );
  assert.equal(readFileSync(f.output, "utf8"), "");
});

await test("CLI help and invalid positional and supersession inputs are explicit", (t) => {
  const f = fixture(t);
  for (const flag of ["--help", "-h"]) {
    const help = f.invoke([flag], "push", { GITHUB_ACTIONS: "false" });
    success(help);
    assert.match(
      help.stdout,
      /chord\.plugins[\s\S]*Required environment:[\s\S]*RELEASE_GH_TOKEN[\s\S]*Exit codes: 0/,
    );
  }
  const cases = /** @type {const} */ ([
    [[], /Choose reconcile/],
    [["other"], /Choose reconcile/],
    [["reconcile", "extra"], /Choose reconcile/],
    [["reconcile", "--bad"], /Unknown option/],
    [["reconcile", "--package-qualified"], /requires --source and --app-slug/],
    [
      ["reconcile", "--supersede-version", "4.0.1", "--supersede-source", "main"],
      /exact failed version commit SHA/,
    ],
    [
      ["reconcile", "--supersede-version", "4.0.1-rc.1", "--supersede-source", f.first],
      /stable x\.y\.z/,
    ],
  ]);
  for (const [args, error] of cases) {
    const result = f.invoke([...args], "workflow_dispatch");
    assert.equal(result.status, 1);
    assert.match(result.stderr, error);
  }
  assert.equal(f.ref(), f.first);
});

await test("pagination parses Link parameters, stays on the initial origin, and rejects loops", async (t) => {
  /** @type {string[]} */
  const visited = [];
  const server = createServer((incoming, outgoing) => {
    const path = incoming.url ?? "";
    visited.push(path);
    assert.equal(incoming.headers.authorization, "Bearer pagination-token");
    if (path === "/relative") {
      outgoing.setHeader(
        "Link",
        '</ignored>; title="example; rel=next, too"; rel=prev, </second>; title="x, y"; REL=NeXt',
      );
    } else if (path === "/cycle") {
      outgoing.setHeader("Link", '</cycle#different>; rel="next"');
    } else if (path === "/cross") {
      outgoing.setHeader("Link", '<https://example.invalid/secret-pagination-query>; rel="next"');
    } else if (path === "/credentials") {
      const host = incoming.headers.host ?? "";
      outgoing.setHeader(
        "Link",
        `<http://sentinel-user:sentinel-password@${host}/secret>; rel="next"`,
      );
    }
    outgoing.end(JSON.stringify([path]));
  });
  server.listen(0, "127.0.0.1");
  t.after(
    () =>
      new Promise((resolve, reject) => {
        server.close((error) => {
          if (error) {
            reject(error);
          } else {
            resolve(undefined);
          }
        });
        server.closeAllConnections();
      }),
  );
  await once(server, "listening");
  const address = server.address();
  assert.ok(address !== null && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}`;
  const options = { token: "pagination-token", paginate: true };
  assert.deepEqual(await request(`${origin}/relative`, options), ["/relative", "/second"]);
  await assert.rejects(request(`${origin}/cycle`, options), /repeats a visited URL/);
  for (const path of ["cross", "credentials"]) {
    await assert.rejects(request(`${origin}/${path}`, options), (error) => {
      assert.match(String(error), /expected the initial origin without credentials/);
      assert.doesNotMatch(String(error), /sentinel-user|sentinel-password|secret-pagination-query/);
      return true;
    });
  }
  assert.deepEqual(visited, ["/relative", "/second", "/cycle", "/cross", "/credentials"]);
});

await test("GitHub callers bound pagination and redact invalid JSON while preserving its cause", async (t) => {
  let requests = 0;
  t.mock.method(
    globalThis,
    "fetch",
    async (/** @type {string | URL} */ value, /** @type {RequestInit} */ options) => {
      const url = new URL(value);
      assert.ok(options.signal instanceof AbortSignal);
      requests++;
      if (url.pathname === "/pages") {
        return new Response("[]", {
          headers: { Link: `<?page=${requests}>; rel="alternate next"` },
        });
      }
      return new Response(url.pathname === "/empty" ? "" : "sentinel-body");
    },
  );
  const options = { token: "sentinel-token", paginate: true };
  await assert.rejects(request("https://api.github.com/pages", options), /exceeded 50 pages/);
  assert.equal(requests, 50);
  for (const path of ["empty", "broken"]) {
    await assert.rejects(
      request(`https://api.github.com/${path}?q=sentinel-query`, options),
      (error) => {
        assert.ok(error instanceof Error && error.cause instanceof SyntaxError);
        assert.equal(
          error.message,
          `GitHub GET https://api.github.com/${path}: invalid JSON (HTTP 200)`,
        );
        assert.doesNotMatch(inspect(error), /sentinel-/);
        return true;
      },
    );
  }
  assert.equal(
    await request("https://api.github.com/empty", { ...options, paginate: false }),
    undefined,
  );
});

await test("only a verified expected Bot with a trusted committer and one Git parent can issue a bump", async (t) => {
  const f = fixture(t);
  const remote = f.writer;
  const message = `chore(release): 4.0.1\n\n${sourceMarker(f.first)}`;
  const notes = join(remote, "CHANGELOG.md");
  writeFileSync(notes, "only a changelog change\n");
  git(remote, "add", "CHANGELOG.md");
  git(remote, "commit", "-m", message);
  const sha = git(remote, "rev-parse", "HEAD");
  const tree = git(remote, "rev-parse", "HEAD^{tree}");
  const initial = git(remote, "rev-parse", "v4.0.0");
  const root = git(remote, "commit-tree", tree, "-m", message);
  const merge = git(remote, "commit-tree", tree, "-p", f.first, "-p", initial, "-m", message);
  const details = {
    sha,
    author: { login: "release-app[bot]", type: "Bot" },
    commit: { verification: { verified: true } },
    committer: { login: "web-flow", type: "User" },
  };
  const commit = { sha, message };
  assert.ok(await isVersionCommit(commit, f.first, () => details, remote, "release-app[bot]"));
  for (const badMessage of [
    `feat: not a release\n\n${sourceMarker(f.first)}`,
    "chore(release): 4.0.1\n\nNo source marker",
  ]) {
    assert.equal(
      await isVersionCommit(
        { sha, message: badMessage },
        f.first,
        () => details,
        remote,
        "release-app[bot]",
      ),
      null,
    );
  }
  for (const result of [
    { ...details, author: { login: "other[bot]", type: "Bot" } },
    { ...details, committer: { login: "human", type: "User" } },
    { ...details, author: { login: "release-app[bot]", type: "User" } },
  ]) {
    assert.equal(
      await isVersionCommit(commit, f.first, () => result, remote, "release-app[bot]"),
      null,
    );
  }
  writeFileSync(join(remote, "unrelated.txt"), "not a version file\n");
  git(remote, "add", "unrelated.txt");
  git(remote, "commit", "-m", message);
  const unrelatedSha = git(remote, "rev-parse", "HEAD");
  assert.equal(
    await isVersionCommit(
      { sha: unrelatedSha, message },
      sha,
      () => ({ ...details, sha: unrelatedSha }),
      remote,
      "release-app[bot]",
    ),
    null,
  );
  git(remote, "reset", "--hard", sha);
  for (const [head, parent] of [
    [root, undefined],
    [merge, f.first],
  ]) {
    assert.ok(head !== undefined);
    assert.equal(
      await isVersionCommit(
        { sha: head, message },
        parent,
        () => ({ ...details, sha: head, parents: [{ sha: f.first }] }),
        remote,
        "release-app[bot]",
      ),
      null,
    );
  }

  const manifestPath = join(remote, "package.json");
  write(manifestPath, { ...read(manifestPath), chord: { plugins: ["./roam"] } });
  mkdirSync(join(remote, "roam"));
  writeFileSync(join(remote, "roam/plugin.json"), "{");
  git(remote, "add", ".");
  git(remote, "commit", "-m", message);
  const broken = git(remote, "rev-parse", "HEAD");
  assert.equal(
    await isVersionCommit(
      { sha: broken, message },
      sha,
      () => ({
        ...details,
        sha: broken,
        commit: { verification: { verified: false } },
      }),
      remote,
      "release-app[bot]",
    ),
    null,
  );
  assert.throws(() => versionOnly(remote, sha, broken), SyntaxError);
});

await test("version-only changes cannot disguise type or mode changes or unrelated manifest fields", (t) => {
  const f = fixture(t);
  const { writer } = f;
  const project = join(writer, "package.json");
  write(project, {
    ...read(project),
    chord: { plugins: ["roam"] },
    packages: { "": { version: "nested" } },
  });
  mkdirSync(join(writer, "changelog.d"));
  writeFileSync(join(writer, "changelog.d", "note.md"), "pending\n");
  mkdirSync(join(writer, "roam"));
  write(join(writer, "roam/plugin.json"), { version: "4.0.0" });
  const base = f.advance("Add regular version-managed files");
  for (const file of [
    "package.json",
    "package-lock.json",
    "CHANGELOG.md",
    "changelog.d/note.md",
    "roam/plugin.json",
  ]) {
    chmodSync(join(writer, file), 0o755);
    git(writer, "update-index", "--chmod=+x", file);
    git(writer, "commit", "-m", `Make ${file} executable`);
    assert.equal(versionOnly(writer, base, "HEAD"), false, file);
    git(writer, "reset", "--hard", base);
  }
  const link = join(writer, "changelog.d", "note.md");
  rmSync(link);
  symlinkSync("../CHANGELOG.md", link);
  git(writer, "add", ".");
  git(writer, "commit", "-m", "Replace a fragment with a symlink");
  assert.equal(versionOnly(writer, base, "HEAD"), false);
  const symlink = git(writer, "rev-parse", "HEAD");
  rmSync(link);
  symlinkSync("../package.json", link);
  git(writer, "add", ".");
  git(writer, "commit", "-m", "Retarget the fragment symlink");
  assert.equal(versionOnly(writer, symlink, "HEAD"), false);
  git(writer, "reset", "--hard", base);

  git(writer, "update-index", "--add", "--cacheinfo", `160000,${base},changelog.d/link.md`);
  git(writer, "commit", "-m", "Add a submodule with a fragment name");
  assert.equal(versionOnly(writer, base, "HEAD"), false);
  assert.equal(versionOnly(writer, "HEAD", base), false);
  git(writer, "reset", "--hard", base);

  write(join(writer, "roam/package.json"), { version: "4.0.0" });
  git(writer, "add", "roam/package.json");
  git(writer, "commit", "-m", "Add a declared plugin package manifest");
  assert.equal(versionOnly(writer, base, "HEAD"), false);
  assert.equal(versionOnly(writer, "HEAD", base), false);
  git(writer, "reset", "--hard", base);

  write(project, { ...read(project), packages: { "": { version: "changed" } } });
  git(writer, "add", "package.json");
  git(writer, "commit", "-m", "Change a nested field of the main manifest");
  assert.equal(versionOnly(writer, base, "HEAD"), false);
  git(writer, "reset", "--hard", base);

  const lock = join(writer, "package-lock.json");
  const baseLock = read(lock);
  write(project, { ...read(project), version: "4.0.1" });
  write(join(writer, "roam/plugin.json"), { version: "4.0.1" });
  for (const [label, mutatedLock] of /** @type {const} */ ([
    [
      "non-version lockfile diff",
      {
        ...baseLock,
        version: "4.0.1",
        requires: false,
        packages: { "": { name: "pi-oracle", version: "4.0.1" } },
      },
    ],
    [
      "mismatched lockfile top-level version",
      {
        ...baseLock,
        version: "4.0.0",
        packages: { "": { name: "pi-oracle", version: "4.0.1" } },
      },
    ],
    [
      "mismatched lockfile root package version",
      {
        ...baseLock,
        version: "4.0.1",
        packages: { "": { name: "pi-oracle", version: "4.0.0" } },
      },
    ],
    ["missing lockfile root package entry", { ...baseLock, version: "4.0.1", packages: {} }],
  ])) {
    write(lock, mutatedLock);
    git(writer, "add", "package.json", "package-lock.json", "roam/plugin.json");
    git(writer, "commit", "-m", label);
    assert.equal(versionOnly(writer, base, "HEAD"), false, label);
    git(writer, "reset", "--hard", base);
    write(project, { ...read(project), version: "4.0.1" });
    write(join(writer, "roam/plugin.json"), { version: "4.0.1" });
  }
  write(project, { ...read(project), version: "4.0.1" });
  write(join(writer, "roam/plugin.json"), { version: "4.0.1" });
  git(writer, "add", "package.json", "roam/plugin.json");
  git(writer, "commit", "-m", "Leave package-lock.json unchanged at stale version");
  assert.equal(versionOnly(writer, base, "HEAD"), false, "unchanged stale lockfile");
  git(writer, "reset", "--hard", base);

  write(project, { ...read(project), version: "4.0.1" });
  write(join(writer, "roam/plugin.json"), { version: "4.0.1" });
  write(lock, {
    ...baseLock,
    version: "4.0.1",
    packages: { "": { name: "pi-oracle", version: "4.0.1" } },
  });
  git(writer, "add", "package.json", "package-lock.json", "roam/plugin.json");
  git(writer, "commit", "-m", "Matching version bump across manifest, lockfile, and plugin");
  assert.equal(versionOnly(writer, base, "HEAD"), true);
  git(writer, "reset", "--hard", base);

  rmSync(project);
  git(writer, "add", "package.json");
  git(writer, "commit", "-m", "Remove package.json");
  assert.equal(versionOnly(writer, base, "HEAD"), false);
});

await test("Git inspection preserves stderr and signals rather than classifying failures as absent", (t) => {
  const f = fixture(t);
  assert.throws(() => treeFragments(f.writer, "missing-ref"), /ls-tree.*missing-ref.*fatal/);
  assert.throws(
    () => isAncestor(f.writer, f.first, "missing-ref"),
    /merge-base.*missing-ref.*fatal/,
  );
  const path = process.env["PATH"] ?? "";
  const bin = join(f.root, "bin");
  mkdirSync(bin);
  writeFileSync(
    join(bin, "git"),
    `#!/bin/sh
if [ "$1" = show ]; then
  case "$2" in
    *:package.json) echo "could not read object" >&2; kill -TERM $$ ;;
  esac
fi
PATH="$ORIGINAL_PATH" exec git "$@"
`,
    { mode: 0o755 },
  );
  process.env["ORIGINAL_PATH"] = path;
  process.env["PATH"] = `${bin}:${path}`;
  try {
    assert.throws(
      () => versionOnly(f.writer, f.first, f.first),
      /git show .*: SIGTERM: could not read object/,
    );
  } finally {
    process.env["PATH"] = path;
    delete process.env["ORIGINAL_PATH"];
  }
});

const releaseNotes = {
  version: "4.0.1",
  notes: "## Generated\n\n```md\n## Generated example\n```",
  date: "2026-12-29",
  supersededVersion: undefined,
  fragmentNotes: ["## Fragment section\n\n~~~md\n## Fragment example\n~~~"],
};

await test("changelog versioning preserves fenced examples, nests notes, and normalizes line endings", (t) => {
  const f = fixture(t);
  const path = join(f.source, "CHANGELOG.md");
  const header = "# Changes\n\n````md\n## 4.0.1\n```\n## Unreleased\n````";
  const current = [
    header,
    "## Unreleased\n\n   ~~~~md\n## Unreleased\n## Example\n   ~~~~\n- Current",
    "## 4.0.0\n\nOld release",
  ].join("\n\n");
  writeFileSync(path, current.replaceAll("\n", "\r\n"));
  stageVersion(f.source, releaseNotes);
  const changelog = readFileSync(path, "utf8");
  assert.ok(changelog.startsWith(header));
  assert.match(
    changelog,
    /<!-- npm-release:unreleased:start -->\n {3}~~~~md\n## Unreleased\n## Example\n {3}~~~~/,
  );
  assert.match(changelog, /### Fragment section\n\n~~~md\n## Fragment example\n~~~/);
  assert.match(changelog, /### Generated\n\n```md\n## Generated example\n```/);
  assert.ok(changelog.endsWith("## 4.0.0\n\nOld release\n"));
  assert.doesNotMatch(changelog, /\r/);
  writeFileSync(path, "");
  stageVersion(f.source, releaseNotes);
  const empty = readFileSync(path, "utf8");
  assert.ok(empty.startsWith("## 4.0.1 - "));
  assert.equal(empty.match(/\n+$/)?.[0], "\n");
});

await test("malformed changelog sections and supersession markers fail before version metadata changes", (t) => {
  const f = fixture(t);
  const { source } = f;
  const path = join(source, "CHANGELOG.md");
  const manifest = join(source, "package.json");
  const lock = join(source, "package-lock.json");
  const before = [readFileSync(manifest, "utf8"), readFileSync(lock, "utf8")];
  const pending =
    "<!-- npm-release:unreleased:start -->\nCurated note\n<!-- npm-release:unreleased:end -->";
  const carriedStart = "<!-- npm-release:carried:start -->";
  const carriedEnd = "<!-- npm-release:carried:end -->";
  const recovery = { ...releaseNotes, supersededVersion: "4.0.0" };
  const cases = /** @type {const} */ ([
    ["```md\n", releaseNotes, /Unclosed fenced code block/],
    ["# Changes\n\n~~~~md\n## Example\n~~~", releaseNotes, /Unclosed fenced code block/],
    [
      "# Changes\n\n<!-- draft\n## Unreleased\n## 4.0.0",
      releaseNotes,
      /Unclosed top-level HTML comment/,
    ],
    ["## [v4.0.1] - yesterday\n", releaseNotes, /already has a heading/],
    ["## Unreleased\n\n## [UNRELEASED]\n", releaseNotes, /Duplicate changelog heading/],
    [`## Unreleased\n\n${pending}`, releaseNotes, /embedded npm-release markers/],
    ["# Changes\n", { ...releaseNotes, fragmentNotes: [pending] }, /embedded npm-release markers/],
    ["# Changes\n", { ...releaseNotes, notes: pending }, /embedded npm-release markers/],
    ["# Changes\n", recovery, /superseded version changelog section is missing/],
    ["## 4.0.0\n\n## [4.0.0]\n", recovery, /Duplicate changelog heading/],
    ["## 4.0.0\n\nMissing markers\n", recovery, /note markers are missing or ambiguous/],
    [`## 4.0.0\n\n${pending}\n${pending}`, recovery, /note markers are missing or ambiguous/],
    [`## 4.0.0\n\n${pending}\n${carriedStart}`, recovery, /note markers are missing or ambiguous/],
    [
      `## 4.0.0\n\n${carriedEnd}\n${pending}\n${carriedStart}`,
      recovery,
      /note markers are missing or ambiguous/,
    ],
    [
      `## 4.0.0\n\n${carriedStart}\n${pending}\n${carriedEnd}`,
      recovery,
      /note markers overlap or are out of order/,
    ],
    ["# Changes\n", { ...recovery, supersededVersion: "4.0.0-rc.1" }, /stable x\.y\.z/],
  ]);
  for (const [changelog, spec, error] of cases) {
    writeFileSync(path, changelog);
    assert.throws(
      () => stageVersion(source, { ...spec, fragmentNotes: [...spec.fragmentNotes] }),
      error,
    );
    assert.deepEqual([readFileSync(manifest, "utf8"), readFileSync(lock, "utf8")], before);
    assert.equal(readFileSync(path, "utf8"), changelog);
  }
  writeFileSync(
    path,
    `## 4.0.0\n\n${pending}\n${carriedStart}\n## Carried\n\n~~~md\n## Literal\n~~~\n${carriedEnd}`,
  );
  stageVersion(source, recovery);
  assert.match(
    readFileSync(path, "utf8"),
    /<!-- npm-release:carried:start -->\n### Carried\n\n~~~md\n## Literal\n~~~\n\nCurated note\n<!-- npm-release:carried:end -->/,
  );
});

await test("an unclosed committed fragment aborts reconciliation before staging version metadata", (t) => {
  const f = fixture(t);
  const dir = join(f.writer, "changelog.d");
  mkdirSync(dir);
  const fence = /Unclosed fenced code block/;
  const cases = /** @type {const} */ ([
    ["~~~md\n## Example\n", fence],
    ["- ~~~md\n  ## Example\n", fence],
    ["> > ```md\n> > ## Example\n\n", fence],
    ["Steps:\n\n2. ~~~js\n   example()", fence],
    ["Steps:\n01) ~~~js\n    example()", fence],
    ["<!-- draft\n## Example\n", /Unclosed top-level HTML comment/],
  ]);
  for (const [text, error] of cases) {
    writeFileSync(join(dir, "unclosed.md"), text);
    const main = f.advance("Add an unclosed Markdown block");
    const result = f.reconcile();
    assert.equal(result.status, 1);
    assert.match(result.stderr, error);
    assert.equal(f.ref(), main);
    assert.match(readFileSync(join(f.source, "package.json"), "utf8"), /"version": "4\.0\.0"/);
    assert.equal(readFileSync(f.output, "utf8"), "");
  }
});

await test("staging and formatting reject symlinks without changing release metadata or external targets", (t) => {
  const f = fixture(t);
  const { writer } = f;
  const path = join(writer, "CHANGELOG.md");
  const outside = join(f.root, "outside.md");
  const manifest = join(writer, "package.json");
  writeFileSync(outside, "outside\n");
  rmSync(path);
  symlinkSync(outside, path);
  const before = readFileSync(manifest, "utf8");
  assert.throws(
    () => stageVersion(writer, releaseNotes),
    /Expected CHANGELOG.md to be a regular file/,
  );
  assert.equal(readFileSync(manifest, "utf8"), before);
  assert.equal(readFileSync(outside, "utf8"), "outside\n");

  rmSync(path);
  writeFileSync(path, "Original changelog\n");
  for (const file of ["package.json", "package-lock.json"]) {
    const target = join(writer, file);
    const saved = readFileSync(target, "utf8");
    const external = join(f.root, `outside-${file}`);
    writeFileSync(external, saved);
    rmSync(target);
    symlinkSync(external, target);
    assert.throws(
      () => stageVersion(writer, releaseNotes),
      new RegExp(`Expected ${file.replaceAll(".", "\\.")} to be a regular file`),
    );
    assert.equal(readFileSync(path, "utf8"), "Original changelog\n");
    assert.equal(readFileSync(external, "utf8"), saved);
    rmSync(target);
    writeFileSync(target, saved);
  }
  const original = { ...read(manifest), scripts: { format: "node format.cjs" } };
  write(manifest, original);
  writeFileSync(
    join(writer, "format.cjs"),
    `
    const fs = require("node:fs");
    fs.writeFileSync("package.json", "{}");
    fs.unlinkSync("CHANGELOG.md");
    fs.symlinkSync(${JSON.stringify(outside)}, "CHANGELOG.md");
  `,
  );
  const localModules = join(writer, "node_modules");
  const comparisonModules = join(f.root, "comparison", "node_modules");
  mkdirSync(localModules, { recursive: true });
  mkdirSync(comparisonModules, { recursive: true });
  writeFileSync(join(localModules, "sentinel"), "keep\n");
  writeFileSync(join(comparisonModules, "sentinel"), "keep\n");
  git(writer, "add", "-f", "node_modules/sentinel");
  assert.throws(
    () => formatVersion(writer, comparisonModules),
    /Expected CHANGELOG.md to be a regular file/,
  );
  assert.deepEqual(read(manifest), original);
  assert.equal(readFileSync(path, "utf8"), "Original changelog\n");
  assert.equal(readFileSync(join(localModules, "sentinel"), "utf8"), "keep\n");
  git(writer, "rm", "--cached", "-f", "node_modules/sentinel");
  rmSync(localModules, { recursive: true });
  const rename = crossDeviceModules(t, comparisonModules);
  assert.throws(
    () => formatVersion(writer, comparisonModules),
    /Expected CHANGELOG.md to be a regular file/,
  );
  assert.equal(rename.mock.callCount(), 1);
  assert.equal(readFileSync(join(comparisonModules, "sentinel"), "utf8"), "keep\n");
  assert.equal(readFileSync(outside, "utf8"), "outside\n");
});

await test("reconciliation aborts if the project formatter reverts package-lock.json to the prior version", (t) => {
  const f = fixture(t);
  const originalLock = readFileSync(join(f.writer, "package-lock.json"), "utf8");
  const manifest = read(join(f.writer, "package.json"));
  manifest["scripts"] = { format: "node format.cjs" };
  write(join(f.writer, "package.json"), manifest);
  writeFileSync(
    join(f.writer, "format.cjs"),
    `require("node:fs").writeFileSync("package-lock.json", ${JSON.stringify(originalLock)});\n`,
  );
  const main = f.advance("Add formatter that reverts lockfile");
  const result = f.reconcile();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Automatic version commit changed non-version files/);
  assert.equal(f.ref("main"), main);
  assert.equal(f.state().botCommits.length, 0);
  assert.doesNotMatch(readFileSync(f.log, "utf8"), /PATCH/);
});

await test("manifestAt strips a leading UTF-8 BOM on historical published tags and wraps syntax errors", (t) => {
  const f = fixture(t);
  const manifestPath = join(f.writer, "package.json");
  const original = readFileSync(manifestPath, "utf8");
  writeFileSync(manifestPath, `\uFEFF${original}`);
  git(f.writer, "add", "package.json");
  git(f.writer, "commit", "--quiet", "-m", "Historical tag with UTF-8 BOM");
  const bomTagCommit = git(f.writer, "rev-parse", "HEAD");
  git(f.source, "tag", "-d", "v4.0.0");
  git(f.writer, "tag", "-f", "v4.0.0", bomTagCommit);
  git(f.writer, "push", "--quiet", "origin", "main");
  git(f.writer, "push", "--quiet", "-f", "origin", "v4.0.0");
  writeFileSync(manifestPath, original);
  f.advance("Post-BOM change");

  assert.equal(manifestAt(f.writer, "v4.0.0", "package.json")?.["version"], "4.0.0");
  success(f.reconcile());
  const bump = f.ref("main");
  assert.equal(manifestAt(f.source, bump, "package.json")?.["version"], "4.0.1");

  writeFileSync(manifestPath, "{");
  git(f.writer, "add", "package.json");
  git(f.writer, "commit", "--quiet", "-m", "Broken manifest JSON");
  const broken = git(f.writer, "rev-parse", "HEAD");
  assert.throws(
    () => manifestAt(f.writer, broken, "package.json"),
    (error) => {
      assert.ok(error instanceof SyntaxError && error.cause instanceof SyntaxError);
      assert.match(error.message, new RegExp(`^${broken}:package\\.json: `));
      return true;
    },
  );
});

await test("changelogHeadings and changelogSection normalize CRLF and CR line endings", () => {
  const crlf = [
    "# Changelog",
    "",
    "## 1.2.3 - 2026-12-30",
    "",
    "- Fix bug",
    "",
    "```md",
    "## 1.2.3 - fenced",
    "```",
    "",
    "## 1.2.2",
    "",
    "Old release",
    "",
  ].join("\r\n");
  const headings = changelogHeadings(crlf);
  assert.deepEqual(
    headings.map(({ line }) => line),
    ["## 1.2.3 - 2026-12-30", "## 1.2.2"],
  );
  const section = changelogSection(crlf, headings, versionHeadingPattern("1.2.3"));
  assert.ok(section !== null);
  assert.equal(section.body.trim(), "- Fix bug\n\n```md\n## 1.2.3 - fenced\n```");

  const cr = "# Changelog\r## 1.2.3\r- Note\r## 1.2.2\rOld\r";
  const crHeadings = changelogHeadings(cr);
  const crSection = changelogSection(cr, crHeadings, versionHeadingPattern("1.2.3"));
  assert.ok(crSection !== null);
  assert.equal(crSection.body.trim(), "- Note");
});
