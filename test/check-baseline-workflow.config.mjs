import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempDisposableSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parse } from "yaml";
import { DEFAULT_COMMAND_TIMEOUT_MS, RUST_CLIPPY_TIMEOUT_MS } from "../scripts/check-baseline.mjs";
import { defaultCheckTimeoutMs } from "../scripts/check-quality.mjs";
import { readRecord, records, string } from "../scripts/validation.mjs";
import { findRun } from "./fixtures/automation-workflows.mjs";
import {
  baselineCheckout,
  baselineWorkflowPath,
  hermeticEnv,
} from "./fixtures/baseline-fixture.mjs";

/** @param {string} name */
function readWorkflow(name) {
  const file = new URL(`../.github/workflows/${name}.yml`, import.meta.url);
  return readRecord(parse(readFileSync(file, "utf8")));
}

/** @param {unknown} expression */
const normalizeExpr = (expression) => string(expression).replaceAll(/\s+/g, " ");

await test("baseline tooling fits its job budget and uses the automation runtime, not the caller's", () => {
  const baselineWf = readWorkflow("baseline");
  const baselineJob = readRecord(readRecord(baselineWf["jobs"])["baseline"]);
  const minutes = baselineJob["timeout-minutes"];
  assert.ok(typeof minutes === "number" && minutes > 0);
  for (const [name, timeout] of Object.entries({
    DEFAULT_COMMAND_TIMEOUT_MS,
    RUST_CLIPPY_TIMEOUT_MS,
    defaultCheckTimeoutMs,
  })) {
    assert.ok(
      timeout > 0 && timeout < minutes * 60_000,
      `${name} must be positive and shorter than the baseline job timeout`,
    );
  }

  const steps = records(baselineJob["steps"]);
  const rustStep = findRun(steps, "rustup component add");
  assert.equal(
    string(rustStep["if"]),
    "hashFiles('source/**/Cargo.toml', '!source/**/node_modules/**') != ''",
  );

  for (const script of ["resolve-node-version.mjs", "check-baseline.mjs"]) {
    const step = findRun(steps, script);
    assert.equal(
      readRecord(step["env"])["AUTOMATION_NODE"],
      "${{ steps.automation_node.outputs.node }}",
    );
    assert.match(string(step["run"]), /"\$AUTOMATION_NODE"\s+\.\.\/automation\/scripts\//);
  }
});

await test("private runner admission and check names keep skipped jobs from satisfying protection", () => {
  const workflow = readWorkflow("baseline");
  assert.deepEqual(workflow["permissions"], { contents: "read" });
  const baselineJob = readRecord(readRecord(workflow["jobs"])["baseline"]);
  const admission = normalizeExpr(baselineJob["if"]).slice(3, -2).trim();
  assert.equal(
    admission,
    [
      "toJSON(github.event.repository.private) == 'false' || (",
      "github.event.repository.private == true &&",
      "vars.SELF_HOSTED_RUNNERS == 'true' &&",
      `contains(fromJSON('["57411549","337509799"]'), github.actor_id) &&`,
      `contains(fromJSON('["fitchmultz","pi-durable[bot]"]'), github.triggering_actor) &&`,
      "( (github.event_name == 'push' && github.ref == 'refs/heads/main') ||",
      "github.event_name == 'workflow_dispatch' ||",
      "(github.event_name == 'pull_request' &&",
      "github.event.pull_request.head.repo.full_name != '' &&",
      "github.event.pull_request.head.repo.full_name == github.repository &&",
      "contains(fromJSON('[57411549,337509799]'), github.event.pull_request.user.id)) ) )",
    ].join(" "),
  );
  assert.deepEqual(readWorkflow("pi-canary")["concurrency"], {
    group: "pi-release-canary",
    "cancel-in-progress": false,
    queue: "max",
  });
  const compatibility = readRecord(readWorkflow("pi-compatibility")["jobs"]);
  for (const [id, value] of Object.entries(compatibility)) {
    const job = readRecord(value);
    const condition = normalizeExpr(job["if"]);
    if (job["runs-on"] === "ubuntu-latest") {
      assert.match(
        condition,
        /&& toJSON\(github\.event\.repository\.private\) == 'false' \}\}$/,
        id,
      );
    } else {
      assert.ok(condition.includes(admission), id);
    }
  }
  for (const [name, job] of Object.entries({
    baseline: baselineJob,
    compatibility: readRecord(compatibility["compatibility"]),
  })) {
    assert.equal(
      normalizeExpr(job["name"]),
      `\${{ (${admission}) && '${name}' || '${name} - CI not run (no admitted free runner)' }}`,
    );
  }
});

await test("Resolve Node.js version step handles explicit input, nvmrc/node-version, fallback, and rejects multiline/CR", () => {
  const workflow = readRecord(parse(readFileSync(baselineWorkflowPath, "utf8")));
  const steps = records(readRecord(readRecord(workflow["jobs"])["baseline"])["steps"]);
  const command = string(findRun(steps, "resolve-node-version.mjs")["run"]);

  using root = mkdtempDisposableSync(join(tmpdir(), "baseline-node-step-"));
  const automation = join(root.path, "automation");
  mkdirSync(join(automation, "scripts"), { recursive: true });
  copyFileSync(
    new URL("../scripts/resolve-node-version.mjs", import.meta.url),
    join(automation, "scripts/resolve-node-version.mjs"),
  );

  /** @param {string} name @param {Record<string, string>} files @param {string} [requested] */
  function runStep(name, files, requested = "") {
    const parent = join(root.path, name);
    const source = join(parent, "source");
    mkdirSync(source, { recursive: true });
    symlinkSync(automation, join(parent, "automation"), "dir");
    for (const [file, content] of Object.entries(files)) {
      writeFileSync(join(source, file), content);
    }
    const output = join(source, "github-output");
    writeFileSync(output, "");
    const result = spawnSync("bash", ["-eo", "pipefail", "-c", command], {
      cwd: source,
      env: hermeticEnv({
        AUTOMATION_NODE: process.execPath,
        GITHUB_OUTPUT: output,
        REQUESTED_NODE_VERSION: requested,
      }),
      encoding: "utf8",
    });
    return { result, output: readFileSync(output, "utf8") };
  }

  /** @type {readonly { name: string, files: Record<string, string>, requested?: string, expected: string }[]} */
  const validCases = [
    {
      name: "explicit",
      files: { ".nvmrc": "22\n" },
      requested: "lts/*",
      expected: "version=lts/*\n",
    },
    { name: "nvmrc-alias", files: { ".nvmrc": "lts/*\n# alias\n" }, expected: "version=lts/*\n" },
    { name: "nvmrc-inline", files: { ".nvmrc": "24 # LTS\n" }, expected: "version=24\n" },
    {
      name: "nvmrc-bom-crlf",
      files: { ".nvmrc": "\uFEFF# header\r\n\r\n  24.24.0 # pinned \r\n" },
      expected: "version=24.24.0\n",
    },
    {
      name: "node-version",
      files: { ".node-version": "\uFEFFnode\r\n" },
      expected: "version=node\n",
    },
    {
      name: "package-fallback",
      files: { "package.json": JSON.stringify({ engines: { node: "22" } }) },
      expected: "version=22\n",
    },
    {
      name: "default-26",
      files: { "package.json": '{"name":"fixture"}' },
      expected: "version=26\n",
    },
  ];
  for (const { name, files, requested, expected } of validCases) {
    const { result, output } = runStep(name, files, requested);
    assert.equal(result.status, 0, `${name}: ${result.stderr}`);
    assert.equal(output, expected, name);
  }

  /** @type {readonly { name: string, files: Record<string, string>, requested?: string, pattern: RegExp }[]} */
  const invalidCases = [
    {
      name: "invalid-pkg",
      files: { "package.json": '{"engines":' },
      pattern: /Invalid package\.json/,
    },
    {
      name: "req-trailing-lf",
      files: {},
      requested: "24\n\n",
      pattern: /Invalid multiline Node\.js version/,
    },
    {
      name: "req-cr",
      files: {},
      requested: "24\r26",
      pattern: /Invalid multiline Node\.js version/,
    },
    {
      name: "nvmrc-cr",
      files: { ".nvmrc": "24\r26\n" },
      pattern: /Invalid multiline Node\.js version/,
    },
  ];
  for (const { name, files, requested, pattern } of invalidCases) {
    const { result, output } = runStep(name, files, requested);
    assert.notEqual(result.status, 0, name);
    assert.equal(output, "", name);
    assert.match(result.stderr, pattern, name);
  }
});

await test("Install caller dependencies step handles root/nested npm and pnpm locks with --ignore-scripts and </dev/null", (t) => {
  const { cwd, stage, track } = baselineCheckout(t);
  const workflow = readRecord(parse(readFileSync(baselineWorkflowPath, "utf8")));
  const steps = records(readRecord(readRecord(workflow["jobs"])["baseline"])["steps"]);
  const command = string(findRun(steps, "pnpm install")["run"]);
  assert.match(command, /pnpm install[^\n]*--frozen-lockfile/);
  assert.match(command, /pnpm install[^\n]*--ignore-scripts/);
  assert.match(command, /npm ci[^\n]*--ignore-scripts/);

  const sentinel = join(cwd, "postinstall-sentinel");
  track(
    "dep/package.json",
    JSON.stringify({
      name: "dep",
      version: "1.0.0",
      scripts: {
        postinstall: `node -e 'require("node:fs").writeFileSync(${JSON.stringify(sentinel)}, "ran")'`,
      },
    }),
  );
  for (const directory of [".", "nested project"]) {
    const dependency = directory === "." ? "./dep" : "../dep";
    track(
      join(directory, "package.json"),
      JSON.stringify({
        name: "fixture",
        version: "1.0.0",
        dependencies: { dep: `file:${dependency}` },
      }),
    );
    const project = join(cwd, directory);
    execFileSync("npm", ["install", "--offline", "--ignore-scripts", "--package-lock-only"], {
      cwd: project,
      env: hermeticEnv(),
    });
    execFileSync("git", ["add", "package-lock.json"], { cwd: project });
  }
  const pnpmDir = "pnpm project";
  track(
    `${pnpmDir}/package.json`,
    JSON.stringify({ name: "fixture", dependencies: { dep: "link:../dep" } }),
  );
  execFileSync("pnpm", ["install", "--offline", "--ignore-scripts", "--lockfile-only"], {
    cwd: join(cwd, pnpmDir),
    env: hermeticEnv(),
  });
  execFileSync("git", ["add", `${pnpmDir}/pnpm-lock.yaml`], { cwd });
  track("vendor/node_modules/example/package-lock.json", "not a project");
  track("vendor/node_modules/example/pnpm-lock.yaml", "not a project");
  stage();

  execFileSync("bash", ["-eo", "pipefail", "-c", command], {
    cwd,
    env: hermeticEnv({ npm_config_offline: "true" }),
  });
  for (const directory of [".", "nested project", pnpmDir]) {
    assert.ok(existsSync(join(cwd, directory, "node_modules/dep/package.json")), directory);
  }
  assert.equal(
    existsSync(sentinel),
    false,
    "postinstall script must not run under --ignore-scripts",
  );
});
