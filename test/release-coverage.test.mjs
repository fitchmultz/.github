import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { releaseCoverage } from "../scripts/release-coverage.mjs";
import { git, write } from "./fixtures/npm-version-harness.mjs";

function fixture(t, change) {
  const source = mkdtempSync(join(tmpdir(), "pi-release-coverage-"));
  t.after(() => rmSync(source, { recursive: true, force: true }));
  const run = (...args) => git(source, ...args);
  run("init", "--quiet", "--initial-branch=main");
  run("config", "user.name", "Release test");
  run("config", "user.email", "release-test@example.invalid");
  function commit(message) {
    run("add", ".");
    run("commit", "--quiet", "-m", message);
    return run("rev-parse", "HEAD");
  }
  function version(version) {
    write(join(source, "package.json"), { name: "pi-oracle", version });
    write(join(source, "package-lock.json"), { version, packages: { "": { version } } });
  }
  version("1.0.0");
  const releaseSource = commit("First merged PR");
  mkdirSync(join(source, "changelog.d"));
  const fragment = join(source, "changelog.d/fix.md");
  writeFileSync(fragment, "Fix something.");
  const parent = commit("Another merged PR");
  const testedTree = run("rev-parse", "HEAD^{tree}");
  version("1.0.1");
  rmSync(fragment);
  writeFileSync(join(source, "CHANGELOG.md"), "## 1.0.1\n\nFix something.\n");
  change?.(source);
  const sourceRef = commit(`chore(release): 1.0.1\n\n<!-- pi-npm-source: ${releaseSource} -->`);
  const hosts = { officialVersion: "1.10.0", forkRef: "a".repeat(40), automationRef: "b".repeat(40) };
  const plan = { ...hosts, source, sourceRef, releaseSource, repository: "fitchmultz/pi-oracle" };
  const prHead = "c".repeat(40);
  const receipt = { ...hosts, testedSha: parent, testedTree, prHead, prBase: releaseSource, extra: {},
    lanes: [{ os: "ubuntu-latest", host: "official", node: "24" }, { os: "ubuntu-latest", host: "fork", node: "26" }] };
  const workflow = { id: 2, event: "pull_request", conclusion: "success", head_sha: prHead, path: ".github/workflows/pi-compatibility.yml" };
  const bot = { sha: sourceRef, author: { type: "Bot" }, commit: { verification: { verified: true } } };
  function api(path) {
    if (path === `commits/${sourceRef}`) return bot;
    if (path === `commits/${parent}/pulls?per_page=100`) {
      return [{ merge_commit_sha: parent, merged_at: "2026-12-01", base: { ref: "main" }, head: { sha: prHead } }];
    }
    assert.equal(path, `actions/workflows/${workflow.path.split("/").at(-1)}/runs?event=pull_request&status=success&head_sha=${prHead}&per_page=100`);
    return { workflow_runs: [{ ...workflow, id: 1 }, workflow] };
  }
  return { plan, receipt, api, workflow, bot };
}

test("a verified version bump with consumed fragments reuses the actual parent's tree and fleet lanes", async (t) => {
  const { plan, receipt, api, workflow, bot } = fixture(t);
  const covered = async (patch = {}) => (await releaseCoverage(plan, api, (id) => {
    if (id === 1) throw new Error("Expired artifact");
    return { ...receipt, ...patch };
  })).covered;
  assert.equal(await covered(), true);
  for (const field of ["testedTree", "prHead", "officialVersion", "forkRef", "automationRef"]) {
    assert.equal(await covered({ [field]: "e".repeat(40) }), false, field);
  }
  assert.equal(await covered({ lanes: receipt.lanes.slice(1) }), false);
  assert.equal(await covered({ extra: { editorRef: plan.forkRef } }), false);
  assert.equal((await releaseCoverage(plan, api, () => { throw new Error("Missing"); })).covered, false);
  workflow.conclusion = "failure";
  assert.equal(await covered(), false);
  workflow.conclusion = "success";
  bot.commit.verification.verified = false;
  assert.equal(await covered(), false);
});

test("a custom workflow can bind its own lanes and tooling", async (t) => {
  const { plan, receipt, api, workflow } = fixture(t);
  workflow.path = ".github/workflows/ci.yml";
  plan.workflowPath = workflow.path;
  receipt.lanes = [{ os: "macos-latest", host: "fork", node: "24" }];
  plan.requiredLanes = JSON.stringify(receipt.lanes);
  receipt.extra = { editorRef: "f".repeat(40) };
  plan.extraJson = JSON.stringify(receipt.extra);
  assert.equal((await releaseCoverage(plan, api, () => receipt)).covered, true);
  receipt.lanes[0].node = "26";
  assert.equal((await releaseCoverage(plan, api, () => receipt)).covered, false);
});

test("a signed bump with a non-version package change cannot reuse qualification", async (t) => {
  const { plan, api, receipt } = fixture(t, (source) =>
    write(join(source, "package.json"), { name: "pi-oracle", version: "1.0.1", main: "other.js" }));
  assert.equal((await releaseCoverage(plan, api, () => receipt)).covered, false);
});
