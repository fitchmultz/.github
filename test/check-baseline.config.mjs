import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempDisposableSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { spawnCapture } from "../scripts/process.mjs";
import {
  baselineCheckout,
  baselineLink,
  baselineScript,
  baseWaiver,
  hermeticEnv,
  recordFile,
  standardsRecord,
} from "./fixtures/baseline-fixture.mjs";

await test("baseline CLI supports --help/-h and rejects unknown flags or extra args", () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "baseline-cli-"));
  for (const flag of ["--help", "-h"]) {
    const help = spawnSync(process.execPath, [baselineScript, flag], {
      cwd: dir.path,
      env: hermeticEnv(),
      encoding: "utf8",
    });
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /^Usage: node scripts\/check-baseline\.mjs/);
  }
  /** @type {readonly { args: readonly string[], pattern: RegExp }[]} */
  const invalid = [
    { args: ["--bogus"], pattern: /Unknown option: --bogus/ },
    { args: ["extra"], pattern: /Unexpected arguments: extra/ },
    { args: ["--help", "extra"], pattern: /Unexpected arguments: --help extra/ },
  ];
  for (const { args, pattern } of invalid) {
    const result = spawnSync(process.execPath, [baselineScript, ...args], {
      cwd: dir.path,
      env: hermeticEnv(),
      encoding: "utf8",
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, pattern);
  }
});

await test("baseline requires the canonical link in a tracked root instruction file", (t) => {
  const { cwd, track, run } = baselineCheckout(t);
  writeFileSync(join(cwd, "AGENTS.md"), baselineLink);
  track("nested/AGENTS.md", baselineLink);
  track("AGENTS.override.md", `${baselineLink}.old`);
  assert.match(
    run(1),
    /Link https:\/\/fitchhub\.com\/standards\/agent-baseline\.md in AGENTS\.md or AGENTS\.override\.md/,
  );
  track("AGENTS.override.md", `[Baseline](${baselineLink})`);
  writeFileSync(join(cwd, "scratch.ts"), "not checked");
  run(0);
});

await test("baseline enforces waiver validity, file size limits, and unwaivable workflow pins", (t) => {
  const { cwd, track, run } = baselineCheckout(t);
  track("AGENTS.md", baselineLink);
  run(0);

  rmSync(join(cwd, recordFile));
  assert.match(run(1), /Failed to read standards record/);

  /** @type {readonly { patch: Record<string, unknown>, pattern: RegExp }[]} */
  const badWaivers = [
    { patch: { expiresOn: "2000-01-01" }, pattern: /Waiver test-waiver expired on 2000-01-01/ },
    { patch: { scope: "missing/file.yml" }, pattern: /Waiver test-waiver is stale\/orphaned/ },
    {
      patch: { removalCommand: "exit 0" },
      pattern: /Waiver test-waiver is stale: removalCommand exited 0/,
    },
  ];
  for (const { patch, pattern } of badWaivers) {
    track(recordFile, standardsRecord([{ ...baseWaiver, ...patch }]));
    assert.match(run(1), pattern);
  }

  track(recordFile, standardsRecord([baseWaiver]));
  run(0);

  const oversized = join(cwd, "oversized.sh");
  writeFileSync(oversized, `#!/bin/sh\n${"# padding\n".repeat(600)}`);
  assert.match(run(1), /oversized\.sh: .*601 lines \(limit 600\)/);
  rmSync(oversized);

  // Privileged floating release workflow calls cannot be waived, and pins must match across files.
  const scope = ".github/workflows/npm-version.yml";
  const shared = "fitchmultz/.github/.github/workflows";
  const sha = "a".repeat(40);
  const writeCaller = (/** @type {string} */ ref) =>
    track(
      scope,
      JSON.stringify({
        on: "workflow_dispatch",
        permissions: { actions: "write", contents: "read" },
        jobs: { bump: { uses: `${shared}/npm-release-bump.yml@${ref}`, secrets: "inherit" } },
      }),
    );
  writeCaller("main");
  track(
    recordFile,
    standardsRecord([{ ...baseWaiver, rule: "agent-baseline/workflow-pin", scope }]),
  );
  assert.match(run(1), /npm-version\.yml: bump uses: .*full 40-character commit SHA/);

  track(recordFile, standardsRecord([]));
  track(
    ".github/workflows/ci.yml",
    JSON.stringify({
      on: "pull_request",
      permissions: { contents: "read" },
      jobs: {
        baseline: { uses: `${shared}/baseline.yml@main` },
        checks: { uses: `${shared}/pi-compatibility.yml@${sha}` },
      },
    }),
  );
  writeCaller(sha);
  run(0);
  writeCaller("b".repeat(40));
  assert.match(run(1), /found multiple SHAs/);
});

await test("baseline checks shell scripts, composite actions, tool env overrides, and contextual YAML errors", (t) => {
  const { track, run } = baselineCheckout(t);
  track("AGENTS.md", baselineLink);
  track("tools/has spaces.sh", "#!/bin/sh\necho $1\n");
  track("bin/check", "#!/usr/bin/env bash\necho $1\n");
  track(".github/actions/js/action.yml", "runs:\n  using: node24\n  main: index.js\n");
  track(
    ".github/actions/non-shell/action.yml",
    `runs:\n  using: composite\n  steps:\n    - uses: actions/checkout@${"a".repeat(40)}\n    - shell: python\n      run: print(1)\n`,
  );
  const compositeHeader =
    "runs:\n  using: composite\n  steps:\n    - shell: '  /bin/sh -e {0}'\n      run: |\n";
  track(".github/actions/nested/action.yaml", `${compositeHeader}        echo $1\n`);
  const workflowHeader = "on: push\njobs:\n  build:\n    runs-on: ubuntu-latest\n    steps:\n";
  track(".github/workflows/ci.yml", `${workflowHeader}      - run: echo $1\n`);

  const shell = run(1);
  assert.match(shell, /In tools\/has spaces\.sh line 2:[^\n]*\n[^\n]*\n[^\n]*SC2086/);
  assert.match(shell, /In bin\/check line 2:[^\n]*\n[^\n]*\n[^\n]*SC2086/);
  assert.match(
    shell,
    /nested\/action\.yaml: step 1\n\$ shellcheck -s sh -\s+In - line 1:[^\n]*\n[^\n]*\n[^\n]*SC2086/,
  );
  assert.match(shell, /ci\.yml:.*SC2086/);

  track("tools/has spaces.sh", '#!/bin/sh\necho "$1"\n');
  track("bin/check", '#!/usr/bin/env bash\necho "$1"\n');
  track(".github/actions/nested/action.yaml", `${compositeHeader}        echo "$1"\n`);
  track(".github/workflows/ci.yml", `${workflowHeader}      - run: echo "$1"\n`);
  track("tools/example.py", "value = 1\n");
  run(0, { SHELLCHECK: "   ", ACTIONLINT: "", RUFF: "\t" });
  assert.match(run(1, { SHELLCHECK: "/missing/shellcheck" }), /ENOENT/);
  assert.match(run(1, { ACTIONLINT: "/missing/actionlint" }), /ENOENT/);
  assert.match(run(1, { RUFF: "/missing/ruff" }), /\/missing\/ruff ENOENT/);

  track(
    ".github/workflows/bad-json.yml",
    "on: push\njobs:\n  broken:\n    runs-on: ${{ fromJSON('[not-json]') }}\n    steps:\n      - run: echo ok\n",
  );
  track(
    ".github/workflows/bad-shell.yml",
    "on: push\njobs:\n  broken:\n    runs-on: [self-hosted, Linux, home-linux-isolated]\n    steps:\n      - run: if [ a = b ]; then echo unclosed\n",
  );
  track(".github/actions/bad/action.yml", "name: broken\n");
  const errors = run(1);
  assert.match(errors, /\.github\/actions\/bad\/action\.yml: missing runs/);
  assert.match(errors, /\.github\/workflows\/bad-json\.yml: broken: invalid runs-on fromJSON/);
  assert.match(errors, /\.github\/workflows\/bad-shell\.yml: broken step 1: shell parse error/);
});

await test("baseline reports independent workflow failures with actionlint and checks local composite actions", (t) => {
  const { cwd, track, run } = baselineCheckout(t);
  track("AGENTS.md", baselineLink);
  track(".github/actionlint.yaml", "self-hosted-runner:\n  labels: [home-linux-isolated]\n");
  const labels = ["self-hosted", "Linux", "home-linux-isolated"];

  // Local composite action: per-invocation env, guarded call, switched action, and cycle termination.
  track(
    ".github/actions/fetch-arch/action.yml",
    'name: fetch-arch\ndescription: fetch tool\nruns:\n  using: composite\n  steps:\n    - shell: bash\n      run: curl -fsSL "https://example.org/tool-${ARCH}.tar.gz"\n',
  );
  track(
    ".github/actions/loop/action.yml",
    "name: loop\ndescription: recursive\nruns:\n  using: composite\n  steps:\n    - uses: ./.github/actions/loop\n",
  );
  /** @param {readonly Record<string, unknown>[]} steps */
  const writeReview = (steps) =>
    track(
      ".github/workflows/review.yml",
      JSON.stringify({ on: "push", jobs: { build: { "runs-on": labels, steps } } }),
    );
  writeReview([
    { uses: "./.github/actions/fetch-arch", env: { ARCH: "arm64" } },
    { uses: "./.github/actions/fetch-arch", env: { ARCH: "amd64" } },
  ]);
  assert.match(run(1), /fetch-arch\/action\.yml step 1:.*home-linux-isolated/);

  writeReview([
    {
      if: "success() && runner.arch == 'X64'",
      uses: "./.github/actions/fetch-arch",
      env: { ARCH: "amd64" },
    },
    { uses: "./.github/actions/fetch-arch", env: { ARCH: "arm64" } },
    { uses: "./.github/actions/loop" },
  ]);
  run(0);

  // Independent workflow architecture errors report alongside actionlint errors and YAML/ENOENT diagnostics.
  const workflow =
    "on: push\njobs:\n  tools:\n    runs-on: [self-hosted, Linux, home-linux-isolated]\n    steps:\n      - run: curl https://example.org/tool-amd64\n";
  track(".github/workflows/first.yml", workflow);
  track(".github/workflows/second.yml", workflow);
  track(".github/workflows/typo.yml", workflow.replace("  tools:", "  typo:\n    unknown: true"));
  const log = run(1);
  assert.ok(log.includes("first.yml: tools step 1: home-linux-isolated"), log);
  assert.ok(log.includes("second.yml: tools step 1: home-linux-isolated"), log);
  assert.match(log, /typo\.yml:.*unexpected key "unknown"/);

  const action = ".github/actions/invalid/action.yml";
  track(action, "runs: [\n");
  assert.match(run(1), /invalid\/action\.yml: invalid YAML/);
  rmSync(join(cwd, action));
  symlinkSync("missing.yml", join(cwd, action));
  const missing = run(1);
  assert.match(missing, /ENOENT:.*invalid\/action\.yml/);
  assert.doesNotMatch(missing, /invalid\/action\.yml: invalid YAML/);
});

await test("actionlint exceptions allow only job workflow identity and validated queue: max sections", (t) => {
  const { track, run } = baselineCheckout(t);
  track("AGENTS.md", baselineLink);

  const writeIdentity = (/** @type {string} */ expr) =>
    track(
      ".github/workflows/identity.yml",
      `on: workflow_call\njobs:\n  check:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ok\n        env:\n          IDENTITY: \${{ ${expr} }}\n`,
    );
  writeIdentity("job.workflow_sha || job.workflow_repository");
  run(0);
  writeIdentity("job.workflow_shas");
  assert.match(run(1), /property "workflow_shas" is not defined/);
  writeIdentity("runner.workflow_sha");
  assert.match(run(1), /property "workflow_sha" is not defined/);
  writeIdentity("job.workflow_sha");

  const versionFile = ".github/workflows/npm-version.yml";
  const canaryFile = ".github/workflows/pi-canary.yml";
  const versionWf =
    "on: push\nconcurrency:\n  group: npm-version\n  cancel-in-progress: false\n  queue: max\n" +
    "jobs:\n  build:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ok\n";
  const canaryWf =
    "on: workflow_dispatch\nconcurrency:\n  group: pi-release-canary\n  cancel-in-progress: false\n  queue: max\n" +
    "jobs:\n  qualify:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ok\n";
  track(versionFile, versionWf);
  track(canaryFile, canaryWf);
  run(0);
  track(versionFile, versionWf.replace("  cancel-in-progress: false\n", ""));
  run(0);

  // Reject wrong queue value, cancel-in-progress: true, job-level queue, and unrelated workflows.
  track(versionFile, versionWf.replace("queue: max", "queue: typo"));
  track(canaryFile, canaryWf.replace("cancel-in-progress: false", "cancel-in-progress: true"));
  track(".github/workflows/ci.yaml", versionWf);
  const bad1 = run(1);
  assert.match(bad1, /npm-version\.yml:.*unexpected key "queue"/);
  assert.match(bad1, /pi-canary\.yml:.*unexpected key "queue"/);
  assert.match(bad1, /ci\.yaml:.*unexpected key "queue"/);

  track(
    versionFile,
    versionWf.replace(
      "    steps:",
      "    concurrency:\n      group: job\n      queue: typo\n    steps:",
    ),
  );
  track(canaryFile, canaryWf.replace("queue: max", "queue: typo"));
  const bad2 = run(1);
  assert.match(bad2, /npm-version\.yml:.*unexpected key "queue"/);
  assert.match(bad2, /pi-canary\.yml:.*unexpected key "queue"/);
});

await test("baseline drains large piped output before exiting and reports signal termination", async (t) => {
  const { cwd, stage, track } = baselineCheckout(t);
  track("AGENTS.md", baselineLink);
  track("tools/example.py", "value = 1\n");
  const bin = join(cwd, "bin");
  mkdirSync(bin, { recursive: true });
  const fakeRuff = join(bin, "ruff");
  writeFileSync(
    fakeRuff,
    `#!/usr/bin/env node
if (process.argv[2] !== "check") {
  process.exit(0);
}
process.stdout.write("o".repeat(300000) + "\\nRUFF-STDOUT-TAIL\\n");
process.stderr.write("e".repeat(300000) + "\\nRUFF-STDERR-TAIL\\n");
process.exitCode = 1;
`,
  );
  chmodSync(fakeRuff, 0o755);
  stage();

  const drained = await spawnCapture(process.execPath, [baselineScript], {
    cwd,
    env: hermeticEnv({ RUFF: fakeRuff }),
  });
  assert.equal(drained.status, 1);
  assert.ok(drained.stdout.includes(`${"o".repeat(300000)}\nRUFF-STDOUT-TAIL\n`));
  assert.ok(drained.stderr.includes(`${"e".repeat(300000)}\nRUFF-STDERR-TAIL\n`));
  assert.ok(drained.stderr.indexOf("RUFF-STDERR-TAIL") < drained.stderr.indexOf("ruff exited 1"));

  writeFileSync(fakeRuff, "#!/usr/bin/env node\nprocess.kill(process.pid, 'SIGTERM');\n");
  const signalled = await spawnCapture(process.execPath, [baselineScript], {
    cwd,
    env: hermeticEnv({ RUFF: fakeRuff }),
  });
  assert.equal(signalled.status, 1);
  assert.ok(signalled.stderr.includes(`${fakeRuff} terminated by SIGTERM`), signalled.stderr);
});
