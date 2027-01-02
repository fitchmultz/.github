import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import test from "node:test";
import { parse } from "yaml";
import { readRecord, string } from "../scripts/validation.mjs";
import { gitRepo, tempDir } from "./fixtures/automation-ci.mjs";
import { findRun, findStep, jobs, runStep, steps, uses } from "./fixtures/automation-workflows.mjs";

const run = jobs("macos-run");
const hostedJobs = [run["hosted"], jobs("macos-worker")["worker"]];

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
  assert.match(
    string(readRecord(run["capacity"])["if"]),
    /\(github\.event_name == 'pull_request' &&\s*github\.base_ref == 'main' &&/,
  );
});

await test("private and hosted job names stay static when skipped", () => {
  assert.equal(readRecord(run["private"])["name"], "macOS (private)");
  assert.equal(readRecord(run["hosted"])["name"], "macOS (hosted)");
  assert.equal(readRecord(run["capacity"])["name"], "macOS capacity (${{ inputs.profile }})");
});

await test("a queued hosted worker keeps its place until the isolated reservation is ready", () => {
  const capacity = readRecord(run["capacity"]);
  const capacitySteps = steps(capacity);
  const hosted = findStep(capacitySteps, (step) => step["id"] === "hosted");
  const reserve = findStep(capacitySteps, (step) => step["id"] === "reserve");
  const local = findStep(capacitySteps, (step) => step["id"] === "local");
  const wait = findStep(capacitySteps, (step) => step["id"] === "hosted_wait");
  assert.deepEqual(capacitySteps.slice(-4), [hosted, reserve, local, wait]);
  assert.equal(hosted["if"], "inputs.mode == 'hosted-first'");
  assert.equal(hosted["run"], "node scripts/macos-capacity.mjs hosted");
  assert.equal(reserve["name"], "Reserve isolated macOS capacity");
  assert.equal(reserve["if"], "steps.hosted.outputs.route == 'queued'");
  assert.equal(reserve["run"], "node scripts/macos-capacity.mjs reserve");
  assert.equal(
    local["name"],
    "Check isolated macOS capacity: ${{ inputs.profile }}:${{ inputs.suite }} @ ${{ github.sha }}",
  );
  assert.equal(
    local["if"],
    [
      "inputs.mode == 'local-first'",
      "steps.hosted.outputs.route == 'unconfigured'",
      "steps.hosted.outputs.route == 'not-acquired'",
      "steps.reserve.outputs.route == 'reserved-local'",
      "steps.reserve.outputs.route == 'not-acquired'",
    ].join(" || "),
  );
  assert.equal(local["run"], "node scripts/macos-capacity.mjs local");
  assert.equal(wait["name"], "Wait for hosted macOS worker");
  assert.equal(wait["if"], "steps.reserve.outputs.route == 'hosted-acquired'");
  assert.equal(wait["run"], "node scripts/macos-capacity.mjs wait");
  for (const step of [reserve, wait]) {
    assert.deepEqual(step["env"], {
      GH_TOKEN: "${{ github.token }}",
      MAC_HOSTED_RUN_ID: "${{ steps.hosted.outputs.hosted_run_id }}",
    });
  }
  assert.equal(
    readRecord(capacity["outputs"])["route"],
    "${{ steps.local.outputs.route || steps.hosted_wait.outputs.route || steps.hosted.outputs.route }}",
  );
  assert.match(string(readRecord(run["hosted"])["if"]), /== 'hosted-fallback'/);
});

await test("both hosted routes share dependency caches while PR workers only restore them", () => {
  const [fallback, worker] = hostedJobs.map((job, index) => {
    const jobSteps = steps(job);
    const setupNode = findStep(jobSteps, (step) => uses(step, "actions/setup-node"));
    assert.equal(readRecord(setupNode["with"])["package-manager-cache"], false);
    const npm = findStep(jobSteps, (step) =>
      index === 0 ? uses(step, "actions/cache") : step["id"] === "npm-restore",
    );
    const discovery = findStep(jobSteps, (step) => step["id"] === "caches");
    const rust = findStep(jobSteps, (step) => uses(step, "Swatinem/rust-cache"));
    const suite = findRun(jobSteps, "bash scripts/ci-mac.sh");
    assert.ok(jobSteps.indexOf(npm) < jobSteps.indexOf(suite));
    assert.ok(jobSteps.indexOf(discovery) < jobSteps.indexOf(rust));
    assert.ok(jobSteps.indexOf(rust) < jobSteps.indexOf(suite));
    return { npm, discovery, rust, suite };
  });
  assert.ok(fallback);
  assert.ok(worker);
  assert.deepEqual(fallback.discovery, worker.discovery);
  assert.deepEqual(fallback.suite, worker.suite);
  assert.deepEqual(fallback.npm["with"], worker.npm["with"]);
  assert.equal(fallback.npm["if"], worker.npm["if"]);
  assert.equal(fallback.npm["uses"], "actions/cache@55cc8345863c7cc4c66a329aec7e433d2d1c52a9");
  assert.equal(fallback.npm["if"], "hashFiles('package-lock.json') != ''");
  assert.deepEqual(fallback.npm["with"], {
    path: "~/.npm",
    key: "macos-npm-${{ runner.os }}-${{ runner.arch }}-${{ hashFiles('package-lock.json') }}",
    "restore-keys": "macos-npm-${{ runner.os }}-${{ runner.arch }}-",
  });
  assert.equal(
    fallback.rust["uses"],
    "Swatinem/rust-cache@d1527c8f67ef9af357290475d4af4b0fab8f12e0",
  );
  assert.equal(fallback.rust["if"], "steps.caches.outputs.rust-workspaces != ''");
  assert.equal(worker.rust["uses"], fallback.rust["uses"]);
  assert.equal(worker.rust["if"], fallback.rust["if"]);
  assert.deepEqual(fallback.rust["with"], {
    workspaces: "${{ steps.caches.outputs.rust-workspaces }}",
    "shared-key": "${{ steps.caches.outputs.rust-cache-key }}",
    "cache-bin": false,
    "cache-on-failure": true,
  });
  assert.deepEqual(worker.rust["with"], {
    ...readRecord(fallback.rust["with"]),
    "save-if":
      "${{ inputs.event != 'pull_request' && github.ref == 'refs/heads/main' && " +
      `contains(fromJSON('["push","schedule","workflow_dispatch"]'), inputs.event) }}`,
  });
  assert.equal(
    worker.npm["uses"],
    "actions/cache/restore@55cc8345863c7cc4c66a329aec7e433d2d1c52a9",
  );
  const workerSteps = steps(jobs("macos-worker")["worker"]);
  assert.ok(workerSteps.every((step) => !uses(step, "actions/cache")));
  const npmSave = findStep(
    workerSteps,
    (step) => uses(step, "actions/cache/save") && readRecord(step["with"])["path"] === "~/.npm",
  );
  assert.ok(
    workerSteps.indexOf(findRun(workerSteps, "bash scripts/ci-mac.sh")) <
      workerSteps.indexOf(npmSave),
  );
  assert.equal(npmSave["uses"], "actions/cache/save@55cc8345863c7cc4c66a329aec7e433d2d1c52a9");
  assert.equal(
    npmSave["if"],
    "inputs.event != 'pull_request' && steps.npm-restore.outputs.cache-primary-key != '' && " +
      "steps.npm-restore.outputs.cache-hit != 'true'",
  );
  assert.deepEqual(npmSave["with"], {
    path: "~/.npm",
    key: "${{ steps.npm-restore.outputs.cache-primary-key }}",
  });
  assert.deepEqual(fallback.suite["env"], {
    RUST_WORKSPACES: "${{ steps.caches.outputs.rust-workspaces }}",
  });
  assert.ok(
    steps(run["private"]).every(
      (step) =>
        step["id"] !== "caches" &&
        !String(step["id"]).startsWith("extra-cache-") &&
        !String(step["run"]).includes("CI_MAC_CACHE_DIR") &&
        !uses(step, "actions/cache") &&
        !uses(step, "actions/cache/restore") &&
        !uses(step, "actions/cache/save") &&
        !uses(step, "Swatinem/rust-cache"),
    ),
  );
});

await test("hosted suites restore by profile and dispatched PR workers skip fingerprinting and saving", () => {
  const prefix = "macos-extra-${{ runner.os }}-${{ runner.arch }}-${{ inputs.profile }}-";
  const workerCanSave =
    "inputs.event != 'pull_request' && github.ref == 'refs/heads/main' && " +
    `contains(fromJSON('["push","schedule","workflow_dispatch"]'), inputs.event)`;
  const changed = "steps.extra-cache-check.outputs.save == 'true'";
  for (const [index, job] of hostedJobs.entries()) {
    const jobSteps = steps(job);
    const prepare = findRun(jobSteps, "CI_MAC_CACHE_DIR=%s");
    const restore = findStep(jobSteps, (step) => step["id"] === "extra-cache-restore");
    const before = findStep(jobSteps, (step) => step["id"] === "extra-cache-baseline");
    const suite = findRun(jobSteps, "bash scripts/ci-mac.sh");
    const after = findStep(jobSteps, (step) => step["id"] === "extra-cache-check");
    const save = findStep(
      jobSteps,
      (step) =>
        uses(step, "actions/cache/save") && readRecord(step["with"])["path"] === "~/.cache/ci-mac",
    );
    const indexes = [prepare, restore, before, suite, after, save].map((step) =>
      jobSteps.indexOf(step),
    );
    assert.deepEqual(
      indexes,
      indexes.toSorted((a, b) => a - b),
    );
    assert.equal(before["if"], index === 0 ? undefined : workerCanSave);
    assert.equal(
      after["if"],
      index === 0 ? undefined : "steps.extra-cache-baseline.outcome == 'success'",
    );
    assert.equal(restore["uses"], "actions/cache/restore@55cc8345863c7cc4c66a329aec7e433d2d1c52a9");
    assert.equal(restore["if"], undefined, "PR workers can restore the cache");
    assert.deepEqual(restore["with"], {
      path: "~/.cache/ci-mac",
      key: `${prefix}\${{ github.run_id }}-\${{ github.run_attempt }}`,
      "restore-keys": prefix,
    });
    assert.equal(save["uses"], "actions/cache/save@55cc8345863c7cc4c66a329aec7e433d2d1c52a9");
    assert.equal(save["continue-on-error"], true);
    assert.equal(save["if"], index === 0 ? changed : `${changed} && ${workerCanSave}`);
    assert.deepEqual(save["with"], {
      path: "~/.cache/ci-mac",
      key: "${{ steps.extra-cache-restore.outputs.cache-primary-key }}",
    });
  }
});

await test("the Bash suite-cache check saves only new or changed, non-empty files", (t) => {
  for (const job of hostedJobs) {
    const root = tempDir(t);
    const home = join(root, "home with spaces");
    const cacheDir = join(home, ".cache/ci-mac");
    const envFile = join(root, "env");
    const output = join(root, "output");
    // Use macOS's Bash 3.2 instead of a newer Homebrew Bash when running on macOS.
    const env = {
      PATH: "/bin:/usr/bin",
      HOME: home,
      RUNNER_TEMP: root,
      GITHUB_ENV: envFile,
      GITHUB_OUTPUT: output,
    };
    const jobSteps = steps(job);
    const prepare = findRun(jobSteps, "CI_MAC_CACHE_DIR=%s");
    const before = findStep(jobSteps, (step) => step["id"] === "extra-cache-baseline");
    const after = findStep(jobSteps, (step) => step["id"] === "extra-cache-check");
    const prepared = runStep(prepare, root, env);
    assert.equal(prepared.status, 0, prepared.stderr);
    assert.equal(readFileSync(envFile, "utf8"), `CI_MAC_CACHE_DIR=${cacheDir}\n`);
    const cacheEnv = { ...env, CI_MAC_CACHE_DIR: cacheDir };
    const recordRestoredCache = () => {
      const result = runStep(before, root, cacheEnv);
      assert.equal(result.status, 0, result.stderr);
    };
    /** @param {boolean} expected */
    const checkSave = (expected) => {
      writeFileSync(output, "");
      const result = runStep(after, root, cacheEnv);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(readFileSync(output, "utf8"), `save=${expected}\n`);
    };

    mkdirSync(join(cacheDir, "empty"));
    recordRestoredCache();
    checkSave(false);
    const binary = join(cacheDir, "empty", "compiled binary\nwith a newline");
    writeFileSync(binary, "before");
    checkSave(true);
    recordRestoredCache();
    checkSave(false);
    writeFileSync(binary, "update");
    checkSave(true);
    rmSync(binary);
    checkSave(false);
    rmSync(cacheDir, { recursive: true });
    checkSave(false);
  }
});

await test("both hosted Xcode 27 routes restore Metal by build prefix and reserve a fresh key for non-PR saves", () => {
  const [fallback, worker] = hostedJobs.map((job) => {
    const jobSteps = steps(job);
    const check = findStep(jobSteps, (step) => step["id"] === "metal-check");
    const restore = findStep(jobSteps, (step) => step["id"] === "metal-restore");
    const install = findStep(jobSteps, (step) => step["id"] === "metal-install");
    const save = findStep(
      jobSteps,
      (step) =>
        uses(step, "actions/cache/save") &&
        readRecord(step["with"])["path"] === "${{ runner.temp }}/metal-toolchain",
    );
    const suite = findRun(jobSteps, "bash scripts/ci-mac.sh");
    const order = [check, restore, install, save, suite].map((step) => jobSteps.indexOf(step));
    assert.deepEqual(
      order,
      [...order].sort((a, b) => a - b),
    );
    return { check, restore, install, save };
  });
  assert.deepEqual(fallback, worker);
  assert.ok(fallback);
  assert.equal(fallback.check["if"], "inputs.profile == 'xcode-27'");
  assert.equal(
    fallback.restore["if"],
    "inputs.profile == 'xcode-27' && steps.metal-check.outputs.installed != 'true'",
  );
  assert.equal(fallback.install["if"], fallback.restore["if"]);
  assert.equal(
    fallback.save["if"],
    "inputs.profile == 'xcode-27' && steps.metal-install.outputs.downloaded == 'true' && " +
      "env.MAC_EVENT != 'pull_request' && github.ref == 'refs/heads/main' && " +
      `contains(fromJSON('["push","schedule","workflow_dispatch"]'), env.MAC_EVENT)`,
  );
  assert.equal(fallback.save["continue-on-error"], true);
  assert.equal(
    fallback.restore["uses"],
    "actions/cache/restore@55cc8345863c7cc4c66a329aec7e433d2d1c52a9",
  );
  assert.equal(
    fallback.save["uses"],
    "actions/cache/save@55cc8345863c7cc4c66a329aec7e433d2d1c52a9",
  );
  const prefix =
    "metal-toolchain-${{ runner.os }}-${{ runner.arch }}-xcode-${{ steps.metal-check.outputs.xcode-build }}-";
  assert.deepEqual(fallback.restore["with"], {
    path: "${{ runner.temp }}/metal-toolchain",
    key: `${prefix}\${{ github.run_id }}-\${{ github.run_attempt }}`,
    "restore-keys": prefix,
  });
  assert.deepEqual(fallback.save["with"], {
    path: "${{ runner.temp }}/metal-toolchain",
    key: "${{ steps.metal-restore.outputs.cache-primary-key }}",
  });
  assert.deepEqual(fallback.install["env"], {
    EXPORT_DIR: "${{ runner.temp }}/metal-toolchain",
    CACHE_HIT: "${{ steps.metal-restore.outputs.cache-matched-key != '' }}",
  });
  assert.equal(
    readRecord(readRecord(run["hosted"])["env"])["MAC_EVENT"],
    "${{ github.event_name }}",
  );
  assert.equal(
    readRecord(readRecord(jobs("macos-worker")["worker"])["env"])["MAC_EVENT"],
    "${{ inputs.event }}",
  );
  assert.ok(steps(run["private"]).every((step) => step["id"] !== "metal-check"));
});

await test("Metal preflight does not query Xcode when the compiler is already installed", (t) => {
  const root = tempDir(t);
  const check = findStep(steps(run["hosted"]), (step) => step["id"] === "metal-check");
  const output = join(root, "output");
  for (const installed of [true, false]) {
    writeFileSync(output, "");
    const result = runStep(
      {
        run: `
          xcrun() { [[ "$*" == '-sdk macosx metal --version' && "$INSTALLED" == true ]]; }
          xcodebuild() {
            printf 'queried Xcode\\n' >&2
            [[ "$*" == '-version' ]] || return 1
            printf 'Xcode 27.3\\nBuild version 27C47\\n'
          }
          ${string(check["run"])}
        `,
      },
      root,
      { GITHUB_OUTPUT: output, INSTALLED: String(installed) },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, installed ? "" : "queried Xcode\n");
    assert.equal(
      readFileSync(output, "utf8"),
      installed ? "installed=true\n" : "installed=false\nxcode-build=27C47\n",
    );
  }
});

await test("Metal imports a prefix hit or replaces a corrupt bundle with a verified download", (t) => {
  const install = findStep(steps(run["hosted"]), (step) => step["id"] === "metal-install");
  for (const scenario of ["hit", "stale", "unavailable"]) {
    const root = tempDir(t);
    const exportDir = join(root, "metal-toolchain");
    const output = join(root, "output");
    const cached = "cached Metal.exportedBundle";
    writeFileSync(output, "");
    mkdirSync(join(exportDir, cached), { recursive: true });
    const result = runStep(
      {
        run: `
          ready=false
          attempts=0
          xcrun() { [[ "$*" == '-sdk macosx metal --version' && "$ready" == true ]]; }
          xcodebuild() {
            [[ "$2" == MetalToolchain ]] || return 1
            case "$1" in
              -importComponent)
                [[ "$3" == -importPath && -d "$4" ]] || return 1
                printf 'import:%s\\n' "\${4##*/}"
                [[ "$SCENARIO" == hit ]]
                ;;
              -deleteComponent) return 1 ;;
              -downloadComponent)
                [[ "$3" == -exportPath && -d "$4" ]] || return 1
                attempts=$((attempts + 1))
                printf 'download:%s\\n' "$attempts"
                [[ "$SCENARIO" == stale && "$attempts" == 5 ]] || return 43
                mkdir "$4/new.exportedBundle"
                ready=true
                ;;
              *) return 1 ;;
            esac
          }
          sleep() {
            printf 'wait:%s\\n' "$1"
            if [[ "$SCENARIO" == hit && "$1" == 8 ]]; then ready=true; fi
          }
          ${string(install["run"])}
        `,
      },
      root,
      {
        GITHUB_OUTPUT: output,
        EXPORT_DIR: exportDir,
        CACHE_HIT: String(scenario !== "unavailable"),
        SCENARIO: scenario,
      },
    );
    assert.equal(result.status, scenario === "unavailable" ? 1 : 0, result.stderr);
    assert.equal(readFileSync(output, "utf8"), scenario === "stale" ? "downloaded=true\n" : "");
    const calls = result.stdout.trim().split("\n");
    if (scenario === "hit") {
      assert.deepEqual(calls, [`import:${cached}`, "wait:1", "wait:2", "wait:4", "wait:8"]);
    } else {
      assert.deepEqual(
        calls.filter((call) => call.startsWith("import:")),
        scenario === "stale" ? [`import:${cached}`] : [],
      );
      assert.deepEqual(
        calls.filter((call) => call.startsWith("download:")),
        ["download:1", "download:2", "download:3", "download:4", "download:5"],
      );
      assert.deepEqual(
        calls.filter((call) => call.startsWith("wait:")),
        ["wait:20", "wait:40", "wait:60", "wait:80"],
      );
      assert.deepEqual(readdirSync(exportDir), scenario === "stale" ? ["new.exportedBundle"] : []);
    }
  }
});

await test("Rust discovery ignores untracked locks and exposes installed rustup proxies to later steps", (t) => {
  const repo = gitRepo(t);
  const home = tempDir(t);
  const cargoBin = join(home, ".cargo/bin");
  const bin = tempDir(t);
  const shellTools = runStep({ run: "command -v bash; command -v git" }, repo.root, repo.env);
  assert.equal(shellTools.status, 0, shellTools.stderr);
  for (const path of shellTools.stdout.trimEnd().split("\n")) {
    symlinkSync(path, join(bin, basename(path)));
  }
  mkdirSync(cargoBin, { recursive: true });
  writeFileSync(join(cargoBin, "rustc"), "#!/bin/bash\n", { mode: 0o755 });
  const output = join(bin, "output");
  const githubPath = join(bin, "path");
  writeFileSync(output, "");
  writeFileSync(githubPath, "");
  const env = {
    ...repo.env,
    PATH: bin,
    HOME: home,
    GITHUB_OUTPUT: output,
    GITHUB_PATH: githubPath,
    MAC_PROFILE: "macos-26",
    MAC_SUITE: "alpha,beta",
  };
  const discovery = findStep(steps(run["hosted"]), (step) => step["id"] === "caches");
  repo.write("untracked/Cargo.lock", "");
  const noWorkspaces = runStep(discovery, repo.root, env);
  assert.equal(noWorkspaces.status, 0, noWorkspaces.stderr);
  assert.equal(readFileSync(output, "utf8"), "");
  assert.equal(readFileSync(githubPath, "utf8"), "");

  for (const dir of [".", "cli", "packages/env/daemon", "with space"]) {
    repo.write(`${dir}/Cargo.lock`, "");
    repo.git("add", "--", `${dir}/Cargo.lock`);
  }
  for (const suite of ["alpha", "beta", "alpha,beta"]) {
    writeFileSync(output, "");
    writeFileSync(githubPath, "");
    const found = runStep(discovery, repo.root, { ...env, MAC_SUITE: suite });
    assert.equal(found.status, 0, found.stderr);
    assert.match(
      readFileSync(output, "utf8"),
      /^rust-cache-key=macos-26\nrust-workspaces<<(.+)\n\.\ncli\npackages\/env\/daemon\nwith space\n\1\n$/,
    );
    assert.equal(readFileSync(githubPath, "utf8"), `${cargoBin}\n`);
  }
});

await test("hosted suite cleanup and cache checks lint with standalone ShellCheck", () => {
  for (const job of hostedJobs) {
    const jobSteps = steps(job);
    for (const step of [
      findRun(jobSteps, "bash scripts/ci-mac.sh"),
      findRun(jobSteps, "CI_MAC_CACHE_DIR=%s"),
      findStep(jobSteps, ({ id }) => id === "extra-cache-baseline"),
      findStep(jobSteps, ({ id }) => id === "extra-cache-check"),
    ]) {
      const result = spawnSync("shellcheck", ["-s", "bash", "-"], {
        input: string(step["run"]),
        encoding: "utf8",
      });
      assert.equal(result.status, 0, result.error?.message ?? result.stdout + result.stderr);
    }
  }
});

await test("hosted worktrees preserve root and nested Cargo targets after passing and failing suites", (t) => {
  for (const job of hostedJobs) {
    const suite = findRun(steps(job), "bash scripts/ci-mac.sh");
    for (const lastSuite of ["second", "failure"]) {
      const repo = gitRepo(t);
      const runnerTemp = tempDir(t);
      const workspaces = [".", "cli", "packages/env/daemon"];
      for (const ws of workspaces) {
        repo.write(`${ws}/Cargo.lock`, "");
      }
      repo.write(
        "scripts/ci-mac.sh",
        `set -eu
        for ws in . cli packages/env/daemon; do
          target="$ws/target"
          [[ ! -e "$GITHUB_WORKSPACE/$target" ]]
          if [[ "$1" == first ]]; then
            if [[ "$ws" == cli ]]; then
              [[ ! -e "$target" ]]
              mkdir "$target"
            else
              [[ -f "$target/restored" ]]
            fi
          else
            [[ "$(<"$target/built")" == first ]]
          fi
          printf '%s\\n' "$1" > "$target/built"
        done
        printf 'suite:%s\\n' "$1"
        if [[ "$1" == failure ]]; then exit 29; fi
      `,
      );
      repo.commit();
      repo.write("target/restored", "root");
      repo.write("packages/env/daemon/target/restored", "nested");
      const result = runStep(suite, repo.root, {
        ...repo.env,
        RUNNER_TEMP: runnerTemp,
        MAC_SUITE: lastSuite === "failure" ? "first,failure,unexpected" : "first,second",
        MAC_EVENT: "pull_request",
        GITHUB_WORKSPACE: repo.root,
        RUST_WORKSPACES: workspaces.join("\n"),
      });
      assert.equal(result.status, lastSuite === "failure" ? 29 : 0, result.stderr);
      assert.deepEqual(result.stdout.match(/^suite:.*$/gm), ["suite:first", `suite:${lastSuite}`]);
      for (const ws of workspaces) {
        assert.equal(readFileSync(join(repo.root, ws, "target/built"), "utf8"), `${lastSuite}\n`);
      }
      assert.deepEqual(readdirSync(runnerTemp), []);
      assert.equal(repo.git("worktree", "list", "--porcelain").match(/^worktree /gm)?.length, 1);
    }
  }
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
  for (const job of [run["private"], ...hostedJobs]) {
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
        GITHUB_WORKSPACE: repo.root,
        RUST_WORKSPACES: "",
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
