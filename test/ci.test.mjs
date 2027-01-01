import assert from "node:assert/strict";
import { mkdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { readArray, readRecord, string } from "../scripts/validation.mjs";
import { ciCommand, gitRepo, noDecision, tempDir } from "./fixtures/automation-ci.mjs";

/** @param {import("node:test").TestContext} t @param {unknown} [inventory] */
function scopeFixture(t, inventory = [{ repo: "pi-fitch-kit" }, { repo: "pi-zai-mcp" }]) {
  const repo = gitRepo(t);
  /** @param {unknown} next */
  const fleet = (next) => repo.write("fleet.json", JSON.stringify(next));
  fleet(inventory);
  repo.write("scripts/qualify.mjs", "runtime\n");
  const base = repo.commit();
  const ci = ciCommand(repo.root, repo.env, join(repo.root, ".git"));
  /** @param {string} head */
  const scope = (head, event = "pull_request", before = base) =>
    ci(["scope", "--event", event, "--base", before, "--head", head]);
  return { ...repo, base, fleet, scope };
}

/** @param {ReturnType<ReturnType<typeof scopeFixture>["scope"]>} result @param {string} repository @param {"linux" | "fleet-pr" | "all"} platforms */
function planned(result, repository, platforms) {
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.outputs, {
    "fleet-required": String(repository !== ""),
    "fleet-repository": repository,
    "fleet-platforms": platforms,
  });
}

await test("manual dispatch qualifies the entire fleet without a Git comparison", (t) => {
  planned(ciCommand(tempDir(t))(["scope", "--event", "workflow_dispatch"]), "all", "all");
});

await test("non-qualification changes skip the fleet and preserve unusual filenames", (t) => {
  const f = scopeFixture(t);
  const paths = [
    "docs/guide with\nnewline.md",
    "README.md",
    "test/hosts.test.mjs",
    "scripts/npm-release.mjs",
    ".github/workflows/baseline.yml",
    ".github/actionlint.yaml",
    ".github/workflows/macos-run.yml",
    ".github/workflows/macos-worker.yml",
    "scripts/macos-capacity.mjs",
  ];
  for (const path of paths) {
    f.write(path, "changed\n");
  }
  const result = f.scope(f.commit());
  planned(result, "", "linux");
  const plan = readRecord(JSON.parse(result.stdout));
  const files = readArray(plan["files"]).map((file) => string(file));
  assert.deepEqual(new Set(files), new Set(paths));
});

await test("Linux build setup qualifies only Linux, while an unknown path also qualifies macOS", (t) => {
  const f = scopeFixture(t);
  for (const path of [
    ".github/actions/setup-linux-dns/action.yml",
    "scripts/apt-install.sh",
    "scripts/apt_wait_locks.py",
    "scripts/install-baseline-tools.sh",
    "scripts/setup-linux-dns.sh",
  ]) {
    f.write(path, "changed\n");
  }
  planned(f.scope(f.commit()), "all", "linux");
  f.write("future.config", "changed\n");
  const head = f.commit();
  const result = f.scope(head);
  planned(result, "all", "fleet-pr");
  assert.match(result.summary, /future\.config/);
  planned(f.scope(head, "push"), "all", "all");
});

await test("CI wiring uses the smoke repository, or the whole fleet when the smoke entry is gone", (t) => {
  const f = scopeFixture(t);
  f.write(".github/workflows/ci.yml", "workflow change\n");
  const workflowChange = f.commit();
  planned(f.scope(workflowChange), "fitchmultz/pi-fitch-kit", "linux");
  f.write("scripts/ci.mjs", "CLI change\n");
  const cliChange = f.commit();
  planned(f.scope(cliChange, "pull_request", workflowChange), "fitchmultz/pi-fitch-kit", "linux");

  f.fleet([{ repo: "pi-zai-mcp" }]);
  const narrowedFleet = f.commit();
  f.write("scripts/ci.mjs", "another CLI change\n");
  planned(f.scope(f.commit(), "pull_request", narrowedFleet), "all", "fleet-pr");
});

await test("a runtime file renamed into docs still triggers full qualification", (t) => {
  const f = scopeFixture(t);
  mkdirSync(join(f.root, "docs"));
  renameSync(join(f.root, "scripts/qualify.mjs"), join(f.root, "docs/old-runtime.md"));
  const result = f.scope(f.commit());
  planned(result, "all", "fleet-pr");
  assert.match(result.summary, /scripts\/qualify\.mjs/);
});

await test("PRs start at the merge base; pushes include changes before the last commit", (t) => {
  const f = scopeFixture(t);
  f.write("scripts/qualify.mjs", "base-only change\n");
  const advancedBase = f.commit();
  f.git("checkout", "--quiet", "--detach", f.base);
  f.write("README.md", "PR docs\n");
  planned(f.scope(f.commit(), "pull_request", advancedBase), "", "linux");
  f.write("scripts/qualify.mjs", "pushed runtime change\n");
  f.commit();
  f.write("docs/guide.md", "last push commit is docs\n");
  planned(f.scope(f.commit(), "push"), "all", "all");
});

await test("missing comparison evidence cannot produce a fast path", (t) => {
  const f = scopeFixture(t);
  planned(f.scope(f.base), "all", "fleet-pr");
  noDecision(f.scope("f".repeat(40)));
  noDecision(f.scope(f.base.slice(0, 12)));
  noDecision(f.scope(f.git("rev-parse", "HEAD:fleet.json")));
  noDecision(f.scope(f.git("commit-tree", `${f.base}^{tree}`, "-m", "unrelated root")));
});

await test("fleet edits select only added and changed repositories, ahead of the CI smoke fallback", (t) => {
  const f = scopeFixture(t);
  f.fleet([
    { repo: "pi-fitch-kit" },
    { repo: "pi-zai-mcp", futureField: true },
    { repo: "pi-oracle" },
  ]);
  f.write(".github/workflows/ci.yml", "wiring edit\n");
  planned(f.scope(f.commit()), "fitchmultz/pi-zai-mcp,fitchmultz/pi-oracle", "linux");
});

await test("removals, object order, and release-only settings do not require qualification", (t) => {
  const f = scopeFixture(t, [
    { repo: "pi-fitch-kit" },
    { repo: "pi-oracle", nodes: ["26"], releaseQualification: true },
    { repo: "pi-zai-mcp" },
  ]);
  f.fleet([
    { releaseQualification: false, nodes: ["26"], repo: "pi-oracle" },
    { repo: "pi-fitch-kit" },
  ]);
  planned(f.scope(f.commit()), "", "linux");
});

await test("changed macOS and Xcode runtime lanes qualify all platforms, even alongside Linux-only edits", (t) => {
  const f = scopeFixture(t);
  f.fleet([{ repo: "pi-fitch-kit" }, { repo: "pi-zai-mcp", extraPlatforms: ["xcode-27"] }]);
  const extra = f.commit();
  planned(f.scope(extra), "fitchmultz/pi-zai-mcp", "all");

  f.fleet([
    { repo: "pi-fitch-kit", os: "macos-latest" },
    { repo: "pi-zai-mcp", extraPlatforms: ["xcode-27"] },
  ]);
  f.write("scripts/setup-linux-dns.sh", "Linux runtime change\n");
  planned(f.scope(f.commit(), "pull_request", extra), "all", "all");
});

await test("a macOS static runner does not turn a Linux runtime lane into a macOS lane", (t) => {
  const f = scopeFixture(t);
  f.fleet([{ repo: "pi-fitch-kit" }, { repo: "pi-zai-mcp", staticOs: "macos-latest" }]);
  planned(f.scope(f.commit()), "fitchmultz/pi-zai-mcp", "linux");
});

await test("unusable inventories before or after a change require full qualification", (t) => {
  const f = scopeFixture(t);
  rmSync(join(f.root, "fleet.json"));
  const missing = f.commit();
  planned(f.scope(missing), "all", "fleet-pr");
  f.write("fleet.json", "{not-json\n");
  planned(f.scope(f.commit(), "push"), "all", "all");
  for (const inventory of [
    [],
    [{ repo: "fitchmultz/pi-zai-mcp" }],
    [{ repo: "pi-zai-mcp" }, { repo: "pi-zai-mcp" }],
  ]) {
    f.fleet(inventory);
    planned(f.scope(f.commit()), "all", "fleet-pr");
  }
  f.fleet([{ repo: "pi-fitch-kit" }, { repo: "pi-zai-mcp" }]);
  planned(f.scope(f.commit(), "pull_request", missing), "all", "fleet-pr");
});
