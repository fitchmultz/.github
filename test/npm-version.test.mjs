import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { sourceMarker } from "../scripts/npm-release-core.mjs";
import { fixture, git, rawChangelog, success } from "./fixtures/npm-version-harness.mjs";

await test("queued versioning cannot cross a release workflow update", (t) => {
  const f = fixture(t);
  writeFileSync(join(f.writer, ".github/workflows/npm-version.yml"), "name: updated automation\n");
  const main = f.advance("Update release automation");
  const result = f.invoke(
    ["reconcile", "--source", f.source, "--app-slug", "pi-durable", "--package-qualified"],
    "schedule",
    { GITHUB_SHA: f.first },
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Release workflows changed on main/);
  assert.equal(f.ref(), main);
});

for (const [name, concurrentAdvances, released] of /** @type {const} */ ([
  ["rebuilds the signed version on the concurrent head", ["Concurrent one"], true],
  [
    "stops without replacing main when reconciliation is exhausted",
    ["Concurrent one", "Concurrent two", "Concurrent three"],
    false,
  ],
])) {
  await test(name, (t) => {
    const f = fixture(t);
    f.setState({ ...f.state(), concurrentAdvances });
    const result = f.reconcile();
    assert.equal(f.remoteGit("show", "main:concurrent.txt"), concurrentAdvances.at(-1));
    if (released) {
      success(result);
      assert.equal(f.version(), "4.0.1");
      assert.match(rawChangelog(f), /Concurrent one/);
    } else {
      assert.equal(result.status, 1);
      assert.match(result.stderr, /Main advanced concurrently across 3 version commit attempts/);
      assert.equal(f.version(), "4.0.0");
      assert.equal(readFileSync(f.output, "utf8"), "");
    }
  });
}

await test("version automation never advances main with incomplete notes or an untrusted commit", (t) => {
  const f = fixture(t);
  const baseline = f.state();
  for (const [patch, error] of /** @type {const} */ ([
    [{ generatedNotes: "\r\n\t " }, /Generated release notes are empty/],
    [{ createdTreeSha: "b".repeat(40) }, /Remote release tree differs from local version tree/],
    [{ createdCommitVerified: false }, /GitHub did not sign the automatic version commit/],
    [{ createdCommitSha: "not-an-object-id" }, /did not return a valid signed commit SHA/],
    [{ invalidNpmJson: "sentinel-npm-body" }, /npm GET .*invalid JSON \(HTTP 200\)/],
  ])) {
    f.setState({ ...baseline, ...patch });
    const result = f.reconcile();
    assert.equal(result.status, 1);
    assert.match(result.stderr, error);
    assert.doesNotMatch(result.stderr, /sentinel-npm-body/);
    assert.equal(f.ref(), f.first);
    assert.doesNotMatch(readFileSync(f.log, "utf8"), /PATCH/);
  }
});

await test("ref updates stop on ruleset failures instead of retrying them as races", (t) => {
  const f = fixture(t);
  const baseline = f.state();
  for (const [body, expected] of /** @type {const} */ ([
    [
      { body: { message: "Repository rule violations found\nLine 2" } },
      /GitHub PATCH .*HTTP 422: Repository rule violations found Line 2/,
    ],
    [{ text: "sentinel-422-html" }, /GitHub PATCH .*invalid JSON \(HTTP 422\)/],
  ])) {
    const offset = readFileSync(f.log, "utf8").length;
    f.setState({ ...baseline, refUpdateError: { status: 422, ...body } });
    const result = f.reconcile();
    assert.equal(result.status, 1);
    assert.match(result.stderr, expected);
    assert.doesNotMatch(result.stderr, /sentinel-422-html/);
    assert.equal(
      readFileSync(f.log, "utf8")
        .slice(offset)
        .match(/^PATCH /gm)?.length,
      1,
    );
    assert.equal(f.ref(), f.first);
    assert.equal(readFileSync(f.output, "utf8"), "");
  }
});

await test("a package that requires release qualification cannot version without it", (t) => {
  const f = fixture(t, {
    repo: "fitchmultz/pi-agent-browser-native",
    packageName: "pi-agent-browser-native",
  });
  const held = f.reconcile();
  assert.equal(held.status, 1);
  assert.match(held.stderr, /package-specific release qualification/);
  assert.equal(f.ref(), f.first);
  success(f.reconcile(undefined, ["--package-qualified"]));
  assert.equal(f.version(), "4.0.1");
  assert.equal(f.remoteGit("rev-parse", "main^{tree}"), git(f.source, "rev-parse", "HEAD^{tree}"));
});

await test("first automatic release identifies the first change after a manual release", (t) => {
  const f = fixture(t);
  const manualRelease = f.advance("Manual release after workflow installation");
  git(f.source, "tag", "-d", "v4.0.0");
  f.remoteGit("tag", "-f", "v4.0.0", manualRelease);
  const firstChange = f.advance("First post-release merge");
  const latest = f.advance("Second post-release merge");
  success(f.reconcile());
  assert.equal(f.remoteGit("rev-parse", "main^"), latest);
  assert.equal(f.version(), "4.0.1");
  assert.match(
    f.remoteGit("show", "-s", "--format=%B", "main"),
    new RegExp(sourceMarker(firstChange)),
  );
  assert.equal(
    readFileSync(f.output, "utf8"),
    `commit=${f.ref()}\nversion=4.0.1\nsource=${firstChange}\n`,
  );
});

await test("the symlinked CLI runs its help and validates positional, option, and supersession arguments", (t) => {
  const f = fixture(t);
  const dir = mkdtempSync(join(tmpdir(), "npm-version-cli-link-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const link = join(dir, "npm-version-link.mjs");
  symlinkSync(fileURLToPath(new URL("../scripts/npm-version.mjs", import.meta.url)), link);
  const help = spawnSync(process.execPath, [link, "--help"], { encoding: "utf8" });
  success(help);
  assert.match(help.stdout, /Usage:[\s\S]*npm-version\.mjs reconcile[\s\S]*RELEASE_GH_TOKEN/);
  for (const [args, error] of /** @type {const} */ ([
    [[], /Choose reconcile/],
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
  ])) {
    const result = f.invoke([...args], "workflow_dispatch");
    assert.equal(result.status, 1);
    assert.match(result.stderr, error);
  }
  assert.equal(f.ref(), f.first);
});
