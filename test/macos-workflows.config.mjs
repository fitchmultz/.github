import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import test from "node:test";
import { parse } from "yaml";
import { readRecord, string } from "../scripts/validation.mjs";
import { gitRepo, tempDir } from "./fixtures/automation-ci.mjs";
import { findRun, jobs, runStep, steps } from "./fixtures/automation-workflows.mjs";

await test("macOS reusable workflows default to a numeric 95-minute job budget", () => {
  for (const workflow of ["macos-run", "macos-worker"]) {
    const path = new URL(`../.github/workflows/${workflow}.yml`, import.meta.url);
    const trigger = readRecord(readRecord(parse(readFileSync(path, "utf8")))["on"]);
    const inputs = readRecord(readRecord(trigger["workflow_call"])["inputs"]);
    const jobNames = workflow === "macos-run" ? ["private", "capacity", "hosted"] : ["worker"];
    assert.equal(readRecord(inputs["timeout-minutes"])["default"], 95);
    for (const name of jobNames) {
      assert.equal(
        readRecord(jobs(workflow)[name])["timeout-minutes"],
        "${{ fromJSON(inputs.timeout-minutes) }}",
      );
    }
  }
});

await test("only main-bound PRs enter the public capacity bridge", () => {
  const run = jobs("macos-run");
  assert.match(
    string(readRecord(run["capacity"])["if"]),
    /\(github\.event_name == 'pull_request' &&\s*github\.base_ref == 'main' &&/,
  );
});

await test("hosted job name stays static when skipped while private withholds its profile name on failed admission", () => {
  const run = jobs("macos-run");
  const privateName = String(readRecord(run["private"])["name"]);
  assert.match(privateName, /macOS - CI not run \(no admitted free runner\)/);
  assert.match(privateName, /format\('macOS \(\{0\}\)', inputs\.profile\)/);
  assert.equal(readRecord(run["hosted"])["name"], "macOS (hosted)");
  assert.equal(readRecord(run["capacity"])["name"], "macOS capacity (${{ inputs.profile }})");
});

await test("a failed second worktree add preserves its exit and all suites see the caller event and detached SHA", (t) => {
  const repo = gitRepo(t);
  const runnerTemp = tempDir(t);
  repo.write(
    "scripts/ci-mac.sh",
    `set -eu
    if git symbolic-ref --quiet HEAD; then exit 10; fi
    printf '%s:%s:%s:%s\\n' "$1" "$GITHUB_EVENT_NAME" "$CI_MAC_EVENT" "$(git rev-parse HEAD)"
    touch "$RUNNER_TEMP/ran-first"
  `,
  );
  const sha = repo.commit();
  const run = jobs("macos-run");
  for (const job of [run["private"], run["hosted"], jobs("macos-worker")["worker"]]) {
    const suite = findRun(steps(job), "bash scripts/ci-mac.sh");
    const result = runStep(
      {
        run: `
      git() {
        if [[ "$1 $2" == 'worktree add' && -e "$RUNNER_TEMP/ran-first" ]]; then
          echo 'fixture: second worktree add failed' >&2
          return 23
        fi
        command git "$@"
      }
      rm -f -- "$RUNNER_TEMP/ran-first"
      ${string(suite["run"])}
    `,
      },
      repo.root,
      {
        ...repo.env,
        RUNNER_TEMP: runnerTemp,
        MAC_SUITE: "alpha,beta",
        MAC_EVENT: "pull_request",
        GITHUB_EVENT_NAME: "workflow_dispatch",
      },
    );
    assert.equal(result.status, 23, result.stderr);
    assert.match(result.stderr, /fixture: second worktree add failed/);
    assert.doesNotMatch(result.stderr, /rmdir:/);
    assert.deepEqual(result.stdout.match(/^(?:alpha|beta):.*$/gm), [
      `alpha:pull_request:pull_request:${sha}`,
    ]);
    assert.deepEqual(readdirSync(runnerTemp), ["ran-first"]);
    assert.equal(repo.git("worktree", "list", "--porcelain").match(/^worktree /gm)?.length, 1);
  }
});
