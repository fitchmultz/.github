import fleet from "../fleet.json" with { type: "json" };
import { readRecord } from "../scripts/validation.mjs";
import { isolatedEnvironment } from "../scripts/workspace.mjs";
import { sourceMarker } from "../scripts/npm-release-core.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { packResult, packageDifference, publishedTarball } from "../scripts/npm-package.mjs";
import { packedManifest } from "../scripts/npm-release-evidence.mjs";
import { formatVersion, stageVersion, versionOnly } from "../scripts/npm-version-files.mjs";
import {
  completeRelease,
  fixture,
  git,
  integrity,
  officialHostFixture,
  packFixture,
  rawChangelog,
  read,
  success,
  write,
} from "./fixtures/npm-version-harness.mjs";

const script = fileURLToPath(new URL("../scripts/npm-version.mjs", import.meta.url));
const repository = "fitchmultz/pi-oracle";

await test("formatting reuses the comparison install without importing build output or unrelated edits", (t) => {
  const f = fixture(t);
  const modules = join(f.root, "development", "node_modules");
  mkdirSync(join(modules, "formatter"), { recursive: true });
  writeFileSync(join(modules, "formatter", "index.js"), 'module.exports = "Formatted notes";');
  writeFileSync(join(f.root, "development", "generated.txt"), "build output");
  const manifest = read(join(f.writer, "package.json"));
  manifest["scripts"] = { format: "node format.cjs" };
  write(join(f.writer, "package.json"), manifest);
  writeFileSync(
    join(f.writer, "format.cjs"),
    `const fs = require("node:fs");
if (fs.existsSync("generated.txt")) throw new Error("Build output leaked");
fs.writeFileSync("CHANGELOG.md", require("formatter"));
fs.writeFileSync("integration.txt", "unrelated edit");
`,
  );
  formatVersion(f.writer, modules);
  assert.equal(readFileSync(join(f.writer, "CHANGELOG.md"), "utf8"), "Formatted notes");
  assert.equal(readFileSync(join(f.writer, "integration.txt"), "utf8"), "Release integration\n");
});

await test("direct release commits apply the project formatter across releases", (t) => {
  const f = fixture(t);
  const manifest = read(join(f.writer, "package.json"));
  manifest["scripts"] = { format: "node format.cjs" };
  write(join(f.writer, "package.json"), manifest);
  writeFileSync(
    join(f.writer, "format.cjs"),
    `const fs = require("node:fs");
const path = "CHANGELOG.md";
fs.writeFileSync(path, fs.readFileSync(path, "utf8").replace(/^\\* /gm, "- "));
`,
  );
  git(f.writer, "add", ".");
  git(f.writer, "commit", "--quiet", "-m", "Add project formatter");
  git(f.writer, "push", "--quiet", "origin", "main");
  success(f.reconcile());
  const firstBump = f.ref("main");
  let notes = rawChangelog(f, firstBump);
  assert.match(notes, /\n- Add project formatter\n/);
  assert.doesNotMatch(notes, /\n\* Add project formatter/);

  completeRelease(f, firstBump, "4.0.1", f.first);
  const nextSource = f.advance("A later main merge", "* Newly merged changelog note.");
  success(f.reconcile());
  const secondBump = f.ref("main");
  notes = rawChangelog(f, secondBump);
  assert.match(notes, /\n- Newly merged changelog note\./);
  assert.doesNotMatch(notes, /\n\* Newly merged changelog note\./);
  assert.match(notes, /\n- A later main merge\n/);
  assert.doesNotMatch(notes, /\n\* A later main merge/);
  assert.match(
    readFileSync(f.output, "utf8"),
    new RegExp(`commit=${secondBump}\\nversion=4\\.0\\.2\\nsource=${nextSource}`),
  );
});

await test("the signed version commit synchronizes the declared Roam plugin with npm metadata", (t) => {
  const f = fixture(t);
  const path = join(f.writer, "package.json");
  write(path, {
    ...read(path),
    chord: { plugins: ["./roam"] },
    scripts: { format: `node -e "require('node:fs').appendFileSync('roam/plugin.json', '\\n')"` },
  });
  mkdirSync(join(f.writer, "roam"));
  const plugin = "roam/plugin.json";
  const pluginPackage = "roam/package.json";
  const original =
    '{\n\t"nested": { "version": "4.0.0" },\n\t"id": 9007199254740992,\n\t"version" : "4.0.0"\n}\n';
  const originalPackage =
    '{\n\t"name": "pi-oracle-roam",\n\t"version": "1.0.0",\n\t"private": true\n}\n';
  writeFileSync(join(f.writer, plugin), original);
  writeFileSync(join(f.writer, pluginPackage), originalPackage);
  chmodSync(join(f.writer, plugin), 0o755);
  const parent = f.advance("Add a Roam plugin");
  success(f.reconcile());
  const bump = f.ref();
  assert.equal(git(f.source, "ls-tree", "--format=%(objectmode)", bump, "--", plugin), "100755");
  assert.equal(versionOnly(f.source, parent, bump), true);
  assert.equal(
    git(f.source, "diff", "--name-only", parent, bump),
    "CHANGELOG.md\npackage-lock.json\npackage.json\nroam/package.json\nroam/plugin.json",
  );
  for (const file of ["package.json", "package-lock.json", plugin, pluginPackage]) {
    assert.equal(
      readRecord(JSON.parse(git(f.source, "show", `${bump}:${file}`)))["version"],
      "4.0.1",
    );
  }
  assert.equal(
    readFileSync(join(f.source, plugin), "utf8"),
    original.replace(': "4.0.0"\n', ': "4.0.1"\n'),
  );
  assert.equal(
    readFileSync(join(f.source, pluginPackage), "utf8"),
    originalPackage.replace('"1.0.0"', '"4.0.1"'),
  );
  assert.match(rawChangelog(f), /## 4\.0\.1 /);
  const bumped = readFileSync(join(f.source, plugin), "utf8");
  writeFileSync(join(f.source, plugin), bumped.replace("9007199254740992", "9007199254740993"));
  git(f.source, "commit", "-am", "Change plugin identity");
  assert.equal(versionOnly(f.source, parent, "HEAD"), false);
  writeFileSync(join(f.source, plugin), original);
  git(f.source, "commit", "-am", "Leave the plugin at its old version");
  assert.equal(versionOnly(f.source, parent, "HEAD"), false);
  assert.equal(versionOnly(f.source, "HEAD", bump), true, "the bot can repair a stale version");
  assert.equal(
    versionOnly(f.source, "HEAD", bump, "4.0.1"),
    false,
    "a published mismatch needs a release",
  );
  assert.equal(versionOnly(f.source, parent, bump), true);
});

await test("version-only checks accept large note-only ranges with literal Git paths", (t) => {
  const { writer, first } = fixture(t);
  const blob = git(writer, "rev-parse", `${first}:CHANGELOG.md`);
  const name = `${"note".repeat(34)}-[1]\t\n.md`;
  const entries = Array.from(
    { length: 16_384 },
    (_, index) => `100644 blob ${blob}\t${index}-${name}\0`,
  ).join("");
  /** @param {string} input */
  const tree = (input) => {
    const result = spawnSync("git", ["mktree", "-z"], { cwd: writer, input, encoding: "utf8" });
    success(result);
    return result.stdout.trim();
  };
  const fragments = tree(entries);
  const root = tree(
    `${git(writer, "ls-tree", "-z", first)}040000 tree ${fragments}\tchangelog.d\0`,
  );
  const next = git(writer, "commit-tree", root, "-p", first, "-m", "Add release-note fragments");
  t.mock.method(console, "log", () => {});
  assert.equal(versionOnly(writer, first, next), true);
  assert.equal(versionOnly(writer, next, first), true);
});

await test("fixing a malformed plugin is a release change, but a malformed target is invalid", (t) => {
  const f = fixture(t);
  const path = join(f.writer, "package.json");
  write(path, { ...read(path), chord: { plugins: ["./roam"] } });
  mkdirSync(join(f.writer, "roam"));
  const plugin = join(f.writer, "roam/plugin.json");
  write(plugin, { version: "4.0.0" });
  const valid = f.advance("Add a valid plugin");
  for (const text of ["{", "[]"]) {
    writeFileSync(plugin, text);
    git(f.writer, "commit", "-am", "Malformed plugin");
    assert.equal(versionOnly(f.writer, "HEAD", valid, "4.0.0"), false);
    assert.throws(() => versionOnly(f.writer, valid, "HEAD"), /JSON|property name/i);
  }
});

await test("only declared, versioned plugin files inside the checkout are updated", (t) => {
  const f = fixture(t);
  const path = join(f.writer, "package.json");
  const plugins = [
    ".",
    "roam",
    "./plugins/*",
    "./literal/widget[1]",
    "../outside",
    "linked",
    "alias",
  ];
  write(path, { ...read(path), chord: { plugins } });
  write(join(f.writer, "plugin.json"), { version: "4.0.0" });
  for (const dir of [
    "roam",
    "plugins/one",
    "plugins/two",
    "plugins/helper",
    "literal/widget[1]",
    "literal/widget1",
    "other",
    "../outside",
    "alias",
  ]) {
    mkdirSync(join(f.writer, dir), { recursive: true });
    if (dir !== "alias" && dir !== "plugins/helper") {
      write(join(f.writer, dir, "plugin.json"), { version: "4.0.0" });
    }
  }
  write(join(f.writer, "roam/package.json"), { name: "roam-pkg", version: "1.0.0" });
  write(join(f.writer, "plugins/two/package.json"), { name: "unversioned-pkg" });
  write(join(f.writer, "plugins/helper/package.json"), { name: "helper-pkg", version: "1.0.0" });
  symlinkSync("../outside", join(f.writer, "linked"));
  symlinkSync("../../outside/plugin.json", join(f.writer, "alias/plugin.json"));
  write(join(f.writer, "plugins/two/plugin.json"), { name: "unversioned" });
  const staged = stageVersion(f.writer, {
    version: "4.0.1",
    date: "2026-10-01",
    notes: "Update",
    supersededVersion: undefined,
    fragmentNotes: [],
  });
  assert.equal(staged.filter((file) => file === "package.json").length, 1);
  assert.equal(read(join(f.writer, "plugin.json"))["version"], "4.0.1");
  for (const dir of ["roam", "plugins/one", "literal/widget[1]"]) {
    assert.equal(read(join(f.writer, dir, "plugin.json"))["version"], "4.0.1");
  }
  assert.equal(read(join(f.writer, "roam/package.json"))["version"], "4.0.1");
  assert.deepEqual(read(join(f.writer, "plugins/two/package.json")), { name: "unversioned-pkg" });
  assert.equal(read(join(f.writer, "plugins/helper/package.json"))["version"], "1.0.0");
  assert.deepEqual(read(join(f.writer, "plugins/two/plugin.json")), { name: "unversioned" });
  for (const dir of ["literal/widget1", "other", "../outside"]) {
    assert.equal(read(join(f.writer, dir, "plugin.json"))["version"], "4.0.0");
  }
});

await test("an undeclared plugin.json is ordinary package content", (t) => {
  const f = fixture(t);
  const plugin = join(f.writer, "plugin.json");
  write(plugin, { version: "4.0.0" });
  const parent = f.advance("Add unrelated manifest");
  success(f.reconcile());
  assert.equal(read(join(f.source, "plugin.json"))["version"], "4.0.0");
  write(plugin, { version: "4.0.1" });
  git(f.writer, "commit", "-am", "Change unrelated manifest");
  assert.equal(versionOnly(f.writer, parent, "HEAD"), false);
});

await test("manual releases ship current main and queued merges wait for the next schedule after publication", (t) => {
  const f = fixture(t);
  const second = f.advance("Another main merge", "- Newly merged changelog note.");
  const committed = f.reconcile("workflow_dispatch");
  success(committed);
  assert.match(
    committed.stdout,
    /Could not compare main with the published package, so it is released as a change: .*no tarball URL/,
  );

  const bump = f.ref("main");
  assert.equal(git(f.root, "--git-dir", f.remote, "merge-base", second, bump), second);
  assert.equal(
    readRecord(JSON.parse(git(f.root, "--git-dir", f.remote, "show", `${bump}:package.json`)))[
      "version"
    ],
    "4.0.1",
  );
  assert.equal(
    readRecord(
      readRecord(
        readRecord(
          JSON.parse(git(f.root, "--git-dir", f.remote, "show", `${bump}:package-lock.json`)),
        )["packages"],
      )[""],
    )["version"],
    "4.0.1",
  );
  assert.match(
    git(f.root, "--git-dir", f.remote, "show", "-s", "--format=%B", bump),
    new RegExp(`^chore\\(release\\): 4\\.0\\.1\\n\\n${sourceMarker(f.first)}`),
  );
  assert.match(
    readFileSync(f.output, "utf8"),
    new RegExp(`commit=${bump}\\nversion=4\\.0\\.1\\nsource=${f.first}`),
  );

  const notes = rawChangelog(f, bump);
  assert.equal(
    /<!-- npm-release:unreleased:start -->\n([\s\S]*?)\n<!-- npm-release:unreleased:end -->/.exec(
      notes,
    )?.[1],
    "- Newly merged changelog note.\n\n### Changed\n\nA real pending change.\nA second pending change.",
  );
  const pendingEnd = "<!-- npm-release:unreleased:end -->";
  assert.equal(
    notes.slice(notes.indexOf(pendingEnd) + pendingEnd.length, notes.indexOf("## 4.0.0")).trim(),
    `- Initial source ([${f.first.slice(0, 7)}](https://github.com/${repository}/commit/${f.first}))\n\n### What's Changed\n\n` +
      "* Initial source\n* Another main merge\n\n" +
      `**Full Changelog**: https://github.com/${repository}/compare/v4.0.0...v4.0.1`,
  );

  const later = f.advance("A later main merge");
  {
    const s = f.state();

    s.runs = [
      {
        id: 99,
        head_sha: bump,
        referenced_workflows: [
          {
            path: "fitchmultz/.github/.github/workflows/npm-release-qualified.yml@main",
            sha: "a".repeat(40),
          },
        ],
        head_branch: "main",
        event: "push",
        status: "completed",
        conclusion: "failure",
      },
    ];
    s.artifacts = [{ run_id: s.runs[0]?.["id"], name: `npm-candidate-${bump}`, expired: false }];

    f.setState(s);
  }
  const unpublishedWorkflowRun = f.reconcile("workflow_run");
  success(unpublishedWorkflowRun);
  assert.doesNotMatch(
    readFileSync(f.log, "utf8"),
    /\/rerun/,
    "workflow_run must not rerun unpublished failures",
  );

  const waiting = f.reconcile("schedule");
  success(waiting);
  assert.match(waiting.stdout, /Waiting for pi-oracle@4\.0\.1 to complete/);
  assert.doesNotMatch(waiting.stdout, /published package/, "A release in flight is not compared");
  assert.equal(
    f.ref("main"),
    later,
    "No second release commit may be created while 4.0.1 is incomplete",
  );
  assert.match(
    readFileSync(f.log, "utf8"),
    /POST \/repos\/fitchmultz\/pi-oracle\/actions\/runs\/99\/rerun-failed-jobs/,
  );

  {
    const s = f.state();
    assert.ok(s.artifacts[0]);
    s.artifacts[0]["expired"] = true;
    f.setState(s);
    const blocked = f.reconcile("schedule");
    assert.equal(blocked.status, 1);
    assert.match(blocked.stderr, /Cannot fully rerun release 99.*supersede-source/);
    assert.doesNotMatch(readFileSync(f.log, "utf8"), /\/runs\/99\/rerun\n/);
    const sha = "a".repeat(40);
    assert.ok(s.runs[0]);
    s.runs[0]["referenced_workflows"] = [
      {
        path: `fitchmultz/.github/.github/workflows/npm-release-qualified.yml@${sha}`,
        sha,
      },
    ];
    f.setState(s);
  }
  success(f.reconcile("schedule"));
  assert.match(
    readFileSync(f.log, "utf8"),
    /POST \/repos\/fitchmultz\/pi-oracle\/actions\/runs\/99\/rerun\n/,
  );

  {
    const s = f.state();

    s.runs = [];
    s.releases = [
      { tag_name: "v4.0.1", draft: true, body: `<!-- pi-npm-release: ${bump} sha512-original -->` },
    ];

    f.setState(s);
  }
  const missingRun = f.reconcile("schedule");
  assert.notEqual(missingRun.status, 0);
  assert.match(
    missingRun.stderr,
    /No original release run remains.*cannot reproduce its provenance/,
  );
  assert.doesNotMatch(readFileSync(f.log, "utf8"), /\/dispatches/);

  const publishedDraftLogOffset = readFileSync(f.log, "utf8").length;
  {
    const s = f.state();

    s.runs = [
      {
        id: 105,
        head_sha: bump,
        head_branch: "main",
        event: "push",
        status: "completed",
        conclusion: "failure",
        run_attempt: 1,
      },
    ];
    s.artifacts = [{ run_id: s.runs[0]?.["id"], name: `npm-candidate-${bump}`, expired: false }];
    s.releases = [
      {
        tag_name: "v4.0.1",
        draft: true,
        body: `${sourceMarker(f.first)}\n<!-- pi-npm-release: ${bump} sha512-verified-bytes -->`,
      },
    ];
    s.registry["dist-tags"]["latest"] = "4.0.1";
    s.registry.versions["4.0.1"] = {
      ...s.registry.versions["4.0.0"],
      version: "4.0.1",
      dist: { integrity: "sha512-verified-bytes" },
    };

    f.setState(s);
  }
  const finalizeFromWorkflowRun = f.reconcile("workflow_run");
  success(finalizeFromWorkflowRun);
  assert.match(
    readFileSync(f.log, "utf8").slice(publishedDraftLogOffset),
    /POST \/repos\/fitchmultz\/pi-oracle\/actions\/runs\/105\/rerun-failed-jobs/,
  );

  const attempt2Offset = readFileSync(f.log, "utf8").length;
  {
    const s = f.state();

    s.runs = [
      {
        id: 105,
        head_sha: bump,
        head_branch: "main",
        event: "push",
        status: "completed",
        conclusion: "failure",
        run_attempt: 2,
      },
    ];

    f.setState(s);
  }
  success(f.reconcile("workflow_run"));
  assert.match(
    readFileSync(f.log, "utf8").slice(attempt2Offset),
    /POST \/repos\/fitchmultz\/pi-oracle\/actions\/runs\/105\/rerun-failed-jobs/,
  );

  for (const stopCase of [
    {
      runs: [
        {
          id: 105,
          head_sha: bump,
          head_branch: "main",
          event: "push",
          status: "completed",
          conclusion: "failure",
          run_attempt: 3,
        },
      ],
      artifacts: [{ run_id: 105, name: `npm-candidate-${bump}`, expired: false }],
    },
    {
      runs: [
        {
          id: 105,
          head_sha: bump,
          head_branch: "main",
          event: "push",
          status: "completed",
          conclusion: "success",
          run_attempt: 1,
        },
      ],
      artifacts: [{ run_id: 105, name: `npm-candidate-${bump}`, expired: false }],
    },
    {
      runs: [
        {
          id: 105,
          head_sha: bump,
          head_branch: "main",
          event: "push",
          status: "completed",
          conclusion: "failure",
          run_attempt: 1,
        },
      ],
      artifacts: [{ run_id: 105, name: `npm-candidate-${bump}`, expired: true }],
    },
    { runs: [] },
  ]) {
    const offset = readFileSync(f.log, "utf8").length;
    f.setState({ ...f.state(), ...stopCase });
    success(f.reconcile("workflow_run"));
    assert.doesNotMatch(readFileSync(f.log, "utf8").slice(offset), /\/rerun|\/dispatches/);
  }

  completeRelease(f, bump, "4.0.1", f.first, "sha512-verified-bytes");
  success(f.reconcile("workflow_run"));
  assert.equal(f.ref("main"), later, "Release completion must not start another version");
  success(f.reconcile("schedule"));
  const nextBump = f.ref("main");
  assert.notEqual(nextBump, later);
  assert.equal(
    readRecord(JSON.parse(git(f.root, "--git-dir", f.remote, "show", `${nextBump}:package.json`)))[
      "version"
    ],
    "4.0.2",
  );
  assert.match(
    git(f.root, "--git-dir", f.remote, "show", "-s", "--format=%B", nextBump),
    new RegExp(sourceMarker(later)),
  );
});

await test("queued versioning cannot cross a release workflow update", (t) => {
  const f = fixture(t);
  writeFileSync(join(f.writer, ".github/workflows/npm-version.yml"), "name: updated automation\n");
  git(f.writer, "commit", "-am", "Update release automation");
  git(f.writer, "push", "origin", "main");
  const main = f.ref();
  const result = f.invoke(
    ["reconcile", "--source", f.source, "--app-slug", "pi-durable", "--package-qualified"],
    "schedule",
    { GITHUB_SHA: f.first },
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Release workflows changed on main/);
  assert.equal(f.ref(), main);
});

await test("concurrent pushes to main during versioning retry cleanly on the fast-forwarded head", (t) => {
  const f = fixture(t);
  {
    const s = f.state();

    const concurrentAdvances = ["Concurrent main merge 1", "Concurrent main merge 2"];

    f.setState({ ...s, concurrentAdvances });
  }
  const result = f.reconcile();
  success(result);
  assert.match(
    result.stdout,
    /Main advanced past .* before fast-forward \(attempt 1\/3\); retrying/,
  );
  assert.match(
    result.stdout,
    /Main advanced past .* before fast-forward \(attempt 2\/3\); retrying/,
  );
  const bump = f.ref("main");
  assert.equal(
    readRecord(JSON.parse(git(f.root, "--git-dir", f.remote, "show", `${bump}:package.json`)))[
      "version"
    ],
    "4.0.1",
  );
  assert.equal(
    git(f.root, "--git-dir", f.remote, "show", `${bump}:concurrent.txt`),
    "Concurrent main merge 2",
  );
  const notes = rawChangelog(f, bump);
  assert.match(notes, /\* Concurrent main merge 1\n\* Concurrent main merge 2\n/);
});

await test("an unverified Bot cannot issue a version commit", (t) => {
  const f = fixture(t);
  git(f.writer, "pull", "--quiet", "--ff-only", "origin", "main");
  const changelog = join(f.writer, "CHANGELOG.md");
  writeFileSync(
    changelog,
    readFileSync(changelog, "utf8").replace("## Unreleased\n", "## Unreleased\n\n- Manual edit.\n"),
  );
  git(f.writer, "add", "CHANGELOG.md");
  git(f.writer, "commit", "--quiet", "-m", "chore(release): 4.0.1", "-m", sourceMarker(f.first));
  git(f.writer, "push", "--quiet", "origin", "main");
  const spoofed = f.ref("main");

  const state = f.state();
  f.setState({ ...state, botCommits: [spoofed], unverifiedCommits: [spoofed] });
  success(f.reconcile());
  const realBump = f.ref("main");
  assert.notEqual(
    realBump,
    spoofed,
    "An unsigned Bot commit with a release subject and marker must not halt versioning",
  );
  assert.equal(
    readRecord(JSON.parse(git(f.root, "--git-dir", f.remote, "show", `${realBump}:package.json`)))[
      "version"
    ],
    "4.0.1",
  );
});

await test("nothing is released when main matches the published release apart from version metadata", (t) => {
  const f = fixture(t, {
    exports: { ".": { types: "./index.d.ts", import: "./index.js", default: "./index.cjs" } },
  });
  git(f.writer, "pull", "--quiet", "--ff-only", "origin", "main");
  git(f.writer, "revert", "--no-edit", f.first);
  git(f.writer, "push", "--quiet", "origin", "main");
  const reverted = f.ref("main");
  const idle = f.reconcile();
  success(idle);
  assert.match(idle.stdout, /Main has nothing to release since v4\.0\.0/);
  assert.doesNotMatch(
    idle.stdout,
    /published package/,
    "Unchanged repository files need no package comparison",
  );
  assert.equal(f.ref("main"), reverted);

  const manifest = read(join(f.writer, "package.json"));
  manifest["exports"] = {
    ".": { default: "./index.cjs", import: "./index.js", types: "./index.d.ts" },
  };
  write(join(f.writer, "package.json"), manifest);
  git(f.writer, "add", "package.json");
  git(f.writer, "commit", "--quiet", "-m", "Reorder export conditions");
  git(f.writer, "push", "--quiet", "origin", "main");
  success(f.reconcile());
  const released = f.ref("main");
  assert.notEqual(
    released,
    reverted,
    "Reordered package.json exports conditions must trigger a release",
  );
  assert.equal(
    readRecord(JSON.parse(git(f.root, "--git-dir", f.remote, "show", `${released}:package.json`)))[
      "version"
    ],
    "4.0.1",
  );
});

await test("the comparison rebuilds path-sensitive packages in the published layout", (t) => {
  const f = fixture(t);
  const manifest = read(join(f.writer, "package.json"));
  manifest["files"] = ["index.js"];
  manifest["scripts"] = { build: "node build.cjs" };
  write(join(f.writer, "package.json"), manifest);
  const index = join(f.writer, "index.js");
  writeFileSync(
    index,
    "module.exports = true;\n// ../official/host/node_modules/@earendil-works/pi-coding-agent/dist/index.js\n",
  );
  const tarballPath = packFixture(f.root, f.writer);
  writeFileSync(index, "module.exports = true;\n");
  writeFileSync(
    join(f.writer, "build.cjs"),
    `const entry = require.resolve("@earendil-works/pi-coding-agent/dist/index.js");
require("node:assert/strict").equal(require(entry), true);
const origin = require("node:path").relative(process.cwd(), entry);
require("node:fs").appendFileSync("index.js", "// " + origin + "\\n");
`,
  );
  const main = f.advance("Build an unchanged package");
  const s = f.state();
  s.registry.versions["4.0.0"] = {
    ...manifest,
    dist: {
      tarball: "https://registry.npmjs.org/pi-oracle/-/pi-oracle-4.0.0.tgz",
      integrity: integrity(readFileSync(tarballPath)),
    },
  };
  f.setState({ ...s, tarballPath, officialHost: officialHostFixture(f.root) });

  const unchanged = f.reconcile();
  success(unchanged);
  assert.match(unchanged.stdout, /Main builds the package published as v4\.0\.0/);
  assert.equal(f.ref(), main);
  writeFileSync(index, "module.exports = false;\n");
  const changed = f.advance("Change the files installed from the npm package");
  const result = f.reconcile();
  success(result);
  assert.match(result.stdout, /Main changes the published pi-oracle@4\.0\.0: index\.js differs/);
  assert.notEqual(f.ref(), changed);
});

await test("a package is the published one only when every installed file and manifest field is the same", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "npm-package-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  /** @typedef {(directory:string, manifest:(patch:object)=>void)=>void} Edit */
  /** @param {string} name @param {Edit} [edit] */
  const pack = (name, edit) => {
    const directory = join(root, name);
    mkdirSync(join(directory, "bin"), { recursive: true });
    write(join(directory, "package.json"), {
      name: "pi-oracle",
      version: "4.0.0",
      exports: { import: "./index.js", default: "./index.cjs" },
      scripts: { test: "node --test", postinstall: "node index.js" },
      dependencies: { typebox: "1.0.0" },
      devDependencies: { oxlint: "1.0.0" },
      overrides: { minimatch: "10.2.1" },
    });
    writeFileSync(join(directory, "index.js"), "export const copied = true;\n");
    writeFileSync(join(directory, "bin", "copy.sh"), "#!/bin/sh\n");
    writeFileSync(join(directory, "CHANGELOG.md"), "## 4.0.0\n");
    edit?.(directory, (change) => {
      const manifest = read(join(directory, "package.json"));
      write(join(directory, "package.json"), { ...manifest, ...change });
    });
    const result = spawnSync("npm", ["pack", "--json", "--ignore-scripts"], {
      cwd: directory,
      encoding: "utf8",
      env: isolatedEnvironment(root),
    });
    success(result);
    const packed = packResult(JSON.parse(result.stdout));
    return join(directory, packed.filename);
  };
  const published = pack("published");
  /** @type {[string,Edit,string|null][]} */
  const cases = [
    [
      "version metadata and development-only fields",
      (directory, manifest) => {
        manifest({
          version: "4.0.1",
          devDependencies: { oxlint: "2.0.0" },
          scripts: { test: "node --test test/", postinstall: "node index.js", lint: "oxlint" },
        });
        writeFileSync(join(directory, "CHANGELOG.md"), "## 4.0.1\n\n## 4.0.0\n");
        mkdirSync(join(directory, "changelog.d"), { recursive: true });
        writeFileSync(join(directory, "changelog.d", "README.md"), "# Pending notes\n");
        writeFileSync(join(directory, "changelog.d", "note.md"), "- Ignored fragment.\n");
      },
      null,
    ],
    [
      "a root override bump",
      (_directory, manifest) => manifest({ overrides: { minimatch: "10.2.2" } }),
      null,
    ],
    [
      "project tooling requirements",
      (_directory, manifest) =>
        manifest({ packageManager: "npm@12.2.3", devEngines: { runtime: { name: "node" } } }),
      null,
    ],
    [
      "a changed file",
      (directory) => writeFileSync(join(directory, "index.js"), "export const copied = false;\n"),
      "index.js differs",
    ],
    [
      "a new file",
      (directory) => writeFileSync(join(directory, "extra.js"), ""),
      "extra.js is new",
    ],
    [
      "a removed file",
      (directory) => rmSync(join(directory, "bin", "copy.sh")),
      "bin/copy.sh is no longer packed",
    ],
    [
      "an executable file",
      (directory) => chmodSync(join(directory, "bin", "copy.sh"), 0o755),
      "bin/copy.sh differs",
    ],
    [
      "a runtime dependency",
      (_directory, manifest) => manifest({ dependencies: { typebox: "1.0.1" } }),
      "package.json differs",
    ],
    [
      "a runtime engine requirement",
      (_directory, manifest) => manifest({ engines: { node: ">=24" } }),
      "package.json differs",
    ],
    [
      "an install script",
      (_directory, manifest) =>
        manifest({ scripts: { test: "node --test", postinstall: "node bin/copy.sh" } }),
      "package.json differs",
    ],
    [
      "the order of export conditions",
      (_directory, manifest) =>
        manifest({ exports: { default: "./index.cjs", import: "./index.js" } }),
      "package.json differs",
    ],
  ];
  for (const [name, edit, expected] of cases) {
    await t.test(name, () => {
      assert.equal(
        packageDifference(pack(name, edit), published, join(root, `${name} files`), process.env),
        expected,
      );
    });
  }
  await t.test("packed Roam versions are metadata, but must agree with the release", () => {
    /** @param {string} label @param {string} version */
    const plugin = (
      label,
      version,
      id = "9007199254740992",
      pluginVersion = version,
      pluginPkgVersion = version,
    ) =>
      pack(label, (directory, manifest) => {
        manifest({ version, chord: { plugins: ["./roam"] } });
        mkdirSync(join(directory, "roam"));
        writeFileSync(
          join(directory, "roam/plugin.json"),
          `{"id":${id},"version":"${pluginVersion}"}\n`,
        );
        writeFileSync(
          join(directory, "roam/package.json"),
          `{"name":"pi-oracle-roam","version":"${pluginPkgVersion}"}\n`,
        );
      });
    const old = plugin("old", "4.0.0");
    const next = plugin("next", "4.0.1");
    const changed = plugin("changed", "4.0.1", "9007199254740993");
    const stale = plugin("stale", "4.0.1", undefined, "4.0.0");
    const stalePkg = plugin("stale-pkg", "4.0.1", undefined, "4.0.1", "1.0.0");
    assert.equal(packageDifference(next, old, join(root, "bump"), process.env), null);
    assert.equal(
      packageDifference(next, stale, join(root, "repair"), process.env),
      "roam/plugin.json differs",
    );
    assert.equal(
      packageDifference(next, stalePkg, join(root, "repair-pkg"), process.env),
      "roam/package.json differs",
    );
    assert.equal(
      packageDifference(stale, next, join(root, "regress"), process.env),
      "roam/plugin.json differs",
    );
    assert.equal(
      packageDifference(stale, old, join(root, "drift"), process.env),
      "roam/plugin.json differs",
    );
    assert.equal(
      packageDifference(changed, old, join(root, "edit"), process.env),
      "roam/plugin.json differs",
    );
    assert.equal(packedManifest(next)["version"], "4.0.1");
    assert.throws(() => packedManifest(stale), /roam\/plugin\.json/);
    assert.throws(() => packedManifest(stalePkg), /roam\/package\.json/);
    for (const [label, text] of Object.entries({ syntax: "{", shape: "[]" })) {
      const malformed = pack(label, (directory, manifest) => {
        manifest({ version: "4.0.0", chord: { plugins: ["./roam"] } });
        mkdirSync(join(directory, "roam"));
        writeFileSync(join(directory, "roam/plugin.json"), text);
        writeFileSync(
          join(directory, "roam/package.json"),
          '{"name":"pi-oracle-roam","version":"4.0.0"}\n',
        );
      });
      assert.equal(
        packageDifference(next, malformed, join(root, `${label}-repair`), process.env),
        "roam/plugin.json differs",
      );
      assert.throws(
        () => packageDifference(malformed, next, join(root, `${label}-broken`), process.env),
        /JSON|property name/i,
      );
    }
  });
  await t.test("the published bytes must match the registry integrity", async (subtest) => {
    const bytes = readFileSync(published);
    subtest.mock.method(globalThis, "fetch", async () => new Response(bytes));
    const dist = {
      tarball: "https://registry.npmjs.org/pi-oracle/-/pi-oracle-4.0.0.tgz",
      integrity: integrity(bytes),
    };
    assert.deepEqual(readFileSync(await publishedTarball({ dist }, root)), bytes);
    await assert.rejects(
      publishedTarball(
        {
          dist: {
            ...dist,
            integrity: integrity(Buffer.from("other")),
          },
        },
        root,
      ),
      /differs from its registry integrity/,
    );
  });
});

await test("versioned changelogs preserve notes and prior releases when headings have no blank line", (t) => {
  const f = fixture(t, { unreleased: false });
  git(f.writer, "pull", "--quiet", "--ff-only", "origin", "main");
  writeFileSync(
    join(f.writer, "CHANGELOG.md"),
    "# Changes\n## Unreleased\n- Tight unreleased note.\n## 4.0.0\nPrevious release.\n",
  );
  writeFileSync(join(f.writer, "change.txt"), "Updated");
  git(f.writer, "add", ".");
  git(f.writer, "commit", "--quiet", "-m", "Tight changelog");
  git(f.writer, "push", "--quiet", "origin", "main");
  success(f.reconcile());
  const notes = rawChangelog(f);
  assert.match(
    notes,
    /## 4\.0\.1[\s\S]*- Tight unreleased note\.[\s\S]*## 4\.0\.0\nPrevious release\./,
  );
});

await test("release notes keep fenced code intact inside Markdown lists and quotes", (t) => {
  const f = fixture(t);
  const dir = join(f.writer, "changelog.d");
  const orderedFence = "~~~js\n   example()\n   ~~~";
  const examples = [
    "- ~~~js\n  example()\n  ~~~",
    "- ```md\n  ## fake\n  ```",
    "1. ```js\n   code()\n   ```",
    "> ```js\n> code()\n> ```",
    "- > ```md\n  > ## quoted list\n  > ```",
    "> > + Intro\n> >\n> >   ~~~~md\n> >   ## nested\n> >     ~~~~~",
    "+\t~~~md\n\t## tab-indented\n\t~~~",
    "1) Intro\n\n   ```md\n   ## continuation\n     ```",
    "Steps:\n2. ~~~js\n   example()",
    "Steps:\n1.\n    ~~~js\n    example()",
    `Steps:\n\n2. ${orderedFence}`,
    `1. first\n2. ${orderedFence}`,
    `Steps:\n1. ${orderedFence}`,
    `Steps:\n===\n2. ${orderedFence}`,
    `Steps:\n---\n2. ${orderedFence}`,
    `Steps:\n\n---\n2. ${orderedFence}`,
    `Steps:\n* * *\n2. ${orderedFence}`,
    `Steps:\n___\n2. ${orderedFence}`,
    `### Heading\n2. ${orderedFence}`,
    `    Indented code\n2. ${orderedFence}`,
    `<!-- comment -->\n2. ${orderedFence}`,
    `<!--\ncomment\n-->\n2. ${orderedFence}`,
    `<!--\n## Commented heading\n\`\`\`md\n-->\n2. ${orderedFence}`,
    "> <!--\n> ## Quoted comment\n> ~~~\n> -->\n> 2. ~~~js\n>    example()\n>    ~~~",
    "> Steps:\n> 2. ~~~js\n>    example()",
  ];
  mkdirSync(dir);
  writeFileSync(join(dir, "heading.md"), "## Fragment notes\n");
  for (const [index, example] of examples.entries()) {
    writeFileSync(join(dir, `container-${index}.md`), `${example}\n`);
  }
  const preamble = "# Changes\n\n<!--\n## 4.0.1\n~~~\n-->\n\n> > ```md\n> > ## 4.0.1";
  writeFileSync(
    join(f.writer, "CHANGELOG.md"),
    `${preamble}\n\n## Unreleased\n\n## 4.0.0\n\nPrevious release.\n`,
  );
  f.advance("Document fenced code in Markdown containers");
  success(f.reconcile());
  const changelog = rawChangelog(f);
  assert.ok(changelog.startsWith(`${preamble}\n\n## Unreleased`));
  assert.match(changelog, /^## 4\.0\.1 - /m);
  assert.match(changelog, /^### Fragment notes$/m);
  for (const example of examples) {
    assert.ok(changelog.includes(example), `Changed the example: ${example}`);
  }
});

await test("changelog.d/*.md fragments sort deterministically, keep README.md, and nest level-2 headings", (t) => {
  const f = fixture(t, { unreleased: false });
  const manifest = read(join(f.writer, "package.json"));
  manifest["scripts"] = { format: "node format.cjs" };
  write(join(f.writer, "package.json"), manifest);
  writeFileSync(
    join(f.writer, "format.cjs"),
    `const fs = require("node:fs");
const path = "CHANGELOG.md";
fs.writeFileSync(path, fs.readFileSync(path, "utf8").replace(/^\\* /gm, "- "));
`,
  );
  mkdirSync(join(f.writer, "changelog.d"), { recursive: true });
  writeFileSync(join(f.writer, "changelog.d", "README.md"), "# Release fragments\n");
  writeFileSync(
    join(f.writer, "changelog.d", "20-second.md"),
    "## Added\n\n* Second fragment note.\n",
  );
  writeFileSync(join(f.writer, "changelog.d", "10-first.md"), "* First fragment note.\n");
  git(f.writer, "add", ".");
  git(f.writer, "commit", "--quiet", "-m", "Add initial fragments");
  git(f.writer, "push", "--quiet", "origin", "main");

  success(f.reconcile());
  const head = f.ref("main");
  const listed = git(
    f.root,
    "--git-dir",
    f.remote,
    "ls-tree",
    "--name-only",
    "-r",
    head,
    "--",
    "changelog.d",
  );
  assert.equal(
    listed,
    "changelog.d/README.md",
    "Consumed fragments must be removed while keeping README.md",
  );
  const notes = rawChangelog(f, head);
  assert.equal(
    /<!-- npm-release:unreleased:start -->\n([\s\S]*?)\n<!-- npm-release:unreleased:end -->/.exec(
      notes,
    )?.[1],
    "- First fragment note.\n\n### Added\n\n- Second fragment note.",
  );
  const heading = /^##[ \t]+\d+\.\d+\.\d+[^\n]*$/m.exec(notes);
  assert.ok(heading, "Version section heading is missing");
  const rest = notes.slice(heading.index + heading[0].length);
  const next = /^##[ \t]+/m.exec(rest);
  const section = rest.slice(0, next === null ? rest.length : next.index);
  assert.ok(
    section.includes("<!-- npm-release:unreleased:end -->"),
    "Note markers must stay inside the version section",
  );
});

await test("version automation stays held when a package's required release gates are not wired", () => {
  const gated = fleet.filter(
    (item) => item.npmRelease === "automatic" && item.releaseQualification,
  );
  assert.ok(gated.length > 0, "Expected at least one release-qualified npm package in fleet.json");
  for (const { repo: name } of gated) {
    const result = spawnSync(
      process.execPath,
      [script, "reconcile", "--source", ".", "--app-slug", "pi-durable"],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          GITHUB_ACTIONS: "true",
          GITHUB_REF: "refs/heads/main",
          GITHUB_REPOSITORY: `fitchmultz/${name}`,
        },
      },
    );
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /package-specific release qualification/);
  }
});

await test("a qualified caller versions its package on main", (t) => {
  const f = fixture(t, {
    repo: "fitchmultz/pi-agent-browser-native",
    packageName: "pi-agent-browser-native",
  });
  const held = f.reconcile();
  assert.notEqual(held.status, 0);
  assert.match(held.stderr, /package-specific release qualification/);
  success(f.reconcile(undefined, ["--package-qualified"]));
  const head = f.ref("main");
  assert.notEqual(head, f.first);
  assert.equal(
    readRecord(JSON.parse(git(f.root, "--git-dir", f.remote, "show", `${head}:package.json`)))[
      "version"
    ],
    "4.0.1",
  );
  assert.equal(
    git(f.source, "rev-parse", "HEAD^{tree}"),
    git(f.root, "--git-dir", f.remote, "rev-parse", `${head}^{tree}`),
    "Published GitHub-signed commit tree must match the local version tree byte-for-byte",
  );
});

await test("first automatic release succeeds when the version workflow was installed at or before the latest manual release", async (t) => {
  for (const order of ["at-release", "before-release"]) {
    await t.test(order, (subtest) => {
      const f = fixture(subtest);
      const releaseCommit = order === "at-release" ? f.first : f.advance("Initial manual release");
      git(f.source, "tag", "-d", "v4.0.0");
      git(f.writer, "fetch", "--quiet", "origin", "main");
      git(f.writer, "tag", "-f", "v4.0.0", releaseCommit);
      git(f.writer, "push", "--quiet", "-f", "origin", "v4.0.0");

      const next = f.advance("First post-release merge");
      const later = f.advance("Second post-release merge");
      success(f.reconcile());

      const bump = f.ref("main");
      assert.equal(git(f.root, "--git-dir", f.remote, "merge-base", later, bump), later);
      assert.equal(
        readRecord(JSON.parse(git(f.root, "--git-dir", f.remote, "show", `${bump}:package.json`)))[
          "version"
        ],
        "4.0.1",
      );
      assert.match(
        git(f.root, "--git-dir", f.remote, "show", "-s", "--format=%B", bump),
        new RegExp(`^chore\\(release\\): 4\\.0\\.1\\n\\n${sourceMarker(next)}`),
      );
      assert.match(
        readFileSync(f.output, "utf8"),
        new RegExp(`commit=${bump}\\nversion=4\\.0\\.1\\nsource=${next}`),
      );
    });
  }
});

await test("scheduled reconciliation dispatches npm-release.yml when no draft or run exists for the pending bump", (t) => {
  const f = fixture(t);
  success(f.reconcile());
  const bump = f.ref("main");
  const logOffset = readFileSync(f.log, "utf8").length;
  const s = f.state();
  s.runs = [];
  s.releases = s.releases.filter((release) => release["tag_name"] !== "v4.0.1");
  f.setState(s);

  const dispatched = f.reconcile("schedule");
  success(dispatched);
  assert.match(
    dispatched.stdout,
    new RegExp(`Dispatched npm release on main; no run exists for ${bump}`),
  );
  assert.match(
    readFileSync(f.log, "utf8").slice(logOffset),
    /POST \/repos\/fitchmultz\/pi-oracle\/actions\/workflows\/npm-release\.yml\/dispatches/,
  );
});

await test("symlinked CLI entrypoint prints help and reports invalid arguments", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "npm-version-cli-link-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const link = join(dir, "npm-version-link.mjs");
  symlinkSync(script, link);

  const help = spawnSync(process.execPath, [link, "--help"], { encoding: "utf8" });
  success(help);
  assert.match(help.stdout, /Usage:[\s\S]*npm-version\.mjs reconcile/);

  const invalid = spawnSync(process.execPath, [link, "--bad"], { encoding: "utf8" });
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /Unknown option/);
});
