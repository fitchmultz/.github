import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { constants as osConstants, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout } from "node:timers/promises";
import { readObject, writeJson } from "../scripts/json-io.mjs";
import { records } from "../scripts/validation.mjs";

/** @import { TestContext } from "node:test" */

/** @param {readonly string[]} args */
const invokeQualify = (args) =>
  spawnSync(process.execPath, ["scripts/qualify.mjs", ...args], { encoding: "utf8" });

/** @param {string} repo @param {string} host @param {string} source @param {string} output */
const qualifyArgs = (repo, host, source, output) => [
  "scripts/qualify.mjs",
  "--repo",
  repo,
  "--host",
  host,
  "--source",
  source,
  "--output",
  output,
];

/**
 * Writes a preload module that intercepts `fs.mkdtempSync` to record this child's temp root,
 * plus optional extra hooks before calling `syncBuiltinESMExports()`.
 * @param {string} fixture
 * @param {string} receipt
 * @param {string} [extra]
 */
function writePreload(fixture, receipt, extra = "") {
  const preload = join(fixture, "preload.mjs");
  writeFileSync(
    preload,
    `import fs from "node:fs";
import { join } from "node:path";
import { syncBuiltinESMExports } from "node:module";
const { mkdtempSync, cpSync, rmSync } = fs;
let allocatedRoot;
fs.mkdtempSync = () => {
  allocatedRoot = mkdtempSync(${JSON.stringify(join(fixture, "pc-"))});
  fs.writeFileSync(${JSON.stringify(receipt)}, allocatedRoot);
  return allocatedRoot;
};
${extra}
syncBuiltinESMExports();`,
  );
  return preload;
}

await test("qualification help and invalid arguments fail fast without invoking npm", (t) => {
  for (const flag of ["-h", "--help"]) {
    const result = invokeQualify([flag]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Usage:.*--repo.*--source.*--host.*--output/);
    assert.match(result.stdout, /Examples?:/);
    assert.match(result.stdout, /Exit codes:/);
    assert.doesNotMatch(result.stdout, /\$ npm/);
  }

  const fixture = mkdtempSync(join(tmpdir(), "qualify-args-"));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const output = join(fixture, "output");

  for (const { args, stderr, checkNoStack } of [
    { args: [], stderr: /Required: --repo/, checkNoStack: true },
    { args: ["--unknown"], stderr: /Unknown option '--unknown'/, checkNoStack: true },
    {
      args: qualifyArgs("pi-fitch-kit", "fork", fixture, output).slice(1),
      stderr: /Fork lane requires the built artifact directory/,
      checkNoStack: false,
    },
    {
      args: qualifyArgs("pi-fitch-kit", "staging", fixture, output).slice(1),
      stderr: /Host must be official or fork/,
      checkNoStack: false,
    },
  ]) {
    const result = invokeQualify(args);
    assert.equal(result.status, 1);
    assert.match(result.stderr, stderr);
    assert.doesNotMatch(result.stdout, /\$ npm/);
    assert.equal(existsSync(output), false);
    if (checkNoStack) {
      assert.doesNotMatch(result.stderr, /\n\s+at /);
    }
  }
});

/** @param {TestContext} t @param {boolean} [failCleanup] */
function failedSetup(t, failCleanup = false) {
  const fixture = mkdtempSync(join(tmpdir(), "qualify-"));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const receipt = join(fixture, "allocated");
  const preload = writePreload(
    fixture,
    receipt,
    failCleanup ? 'fs.rmSync = () => { throw new Error("fixture removal denied"); };' : "",
  );
  const result = spawnSync(
    process.execPath,
    [
      "--import",
      preload,
      ...qualifyArgs("pi-fitch-kit", "official", fixture, join(fixture, "output")),
    ],
    { encoding: "utf8", env: { ...process.env, GIT_DIR: join(fixture, "missing.git") } },
  );
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /\$ git rev-parse HEAD/);
  assert.match(result.stderr, /Error: git exited/);
  return { root: readFileSync(receipt, "utf8"), stderr: result.stderr };
}

await test("Git setup failure removes the isolated profile and surfaces cleanup errors without masking Git", (t) => {
  assert.equal(existsSync(failedSetup(t).root), false);

  const { root, stderr } = failedSetup(t, true);
  assert.ok(stderr.includes(`Qualification cleanup failed for ${root}:`));
  assert.match(stderr, /fixture removal denied/);
});

await test("SIGINT and SIGTERM clean up the qualification root during a live npm command", async (t) => {
  for (const signal of /** @type {const} */ (["SIGINT", "SIGTERM"])) {
    const fixture = mkdtempSync(join(tmpdir(), "qualify-interrupt-"));
    t.after(() => rmSync(fixture, { recursive: true, force: true }));
    const receipt = join(fixture, "allocated");
    const ready = join(fixture, "ready");
    const npm = `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(ready)}, ""); setTimeout(() => process.exit(1), 10_000);`;
    const preload = join(fixture, "interrupt.mjs");
    writeFileSync(
      preload,
      `import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const { execFile } = childProcess;
const { mkdtempSync } = fs;
childProcess.execFile = (command, args, ...options) => command === "npm"
  ? execFile(process.execPath, ["--input-type=module", "-e", ${JSON.stringify(npm)}], ...options)
  : execFile(command, args, ...options);
fs.mkdtempSync = () => {
  const root = mkdtempSync(${JSON.stringify(join(fixture, "pc-"))});
  fs.writeFileSync(${JSON.stringify(receipt)}, root);
  return root;
};
syncBuiltinESMExports();`,
    );
    const child = spawn(
      process.execPath,
      [
        "--import",
        preload,
        ...qualifyArgs("pi-fitch-kit", "official", fixture, join(fixture, "output")),
      ],
      { stdio: "ignore" },
    );
    const closed = once(child, "close");
    t.after(async () => {
      child.kill("SIGKILL");
      await closed;
    });
    const deadline = Date.now() + 5000;
    while (!existsSync(ready) && child.exitCode === null && Date.now() < deadline) {
      await setTimeout(10);
    }
    assert.ok(existsSync(ready), "npm did not start");
    const root = readFileSync(receipt, "utf8");
    assert.ok(existsSync(root));
    assert.ok(child.kill(signal));
    assert.deepEqual(await closed, [128 + osConstants.signals[signal], null]);
    assert.equal(existsSync(root), false);
  }
});

/**
 * Runs qualify.mjs against a minimal committed repo missing check:compat so report creation
 * succeeds before failing in the prepare phase, exercising finalization paths deterministically.
 * @param {TestContext} t
 * @param {{ seedProbe?: boolean | undefined, failProbeCopy?: boolean | undefined, failRootCleanup?: boolean | undefined, seedStaleOutputProbe?: boolean | undefined }} options
 */
function failedPostReport(t, options) {
  const fixture = mkdtempSync(join(tmpdir(), "qualify-post-report-"));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const source = join(fixture, "source");
  const output = join(fixture, "output");
  mkdirSync(source);
  writeJson(join(source, "package.json"), { name: "fixture-pkg", version: "1.0.0" });
  const gitEnv = {
    ...process.env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_NO_LAZY_FETCH: "1",
    GIT_OPTIONAL_LOCKS: "0",
  };
  for (const args of [
    ["init", "--quiet", "--initial-branch=main"],
    ["-c", "core.hooksPath=/dev/null", "add", "."],
    [
      "-c",
      "user.name=Qualify test",
      "-c",
      "user.email=qualify@example.invalid",
      "-c",
      "core.hooksPath=/dev/null",
      "commit",
      "--quiet",
      "-m",
      "fixture",
    ],
  ]) {
    const res = spawnSync("git", args, { cwd: source, env: gitEnv, encoding: "utf8" });
    assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
  }
  if (options.seedStaleOutputProbe === true) {
    mkdirSync(join(output, "probes"), { recursive: true });
    writeFileSync(join(output, "probes", "stale.txt"), "stale\n");
  }
  const receipt = join(fixture, "allocated");
  const preload = writePreload(
    fixture,
    receipt,
    `if (${options.seedProbe === true}) {
  const orig = fs.mkdtempSync;
  fs.mkdtempSync = () => {
    const root = orig();
    fs.mkdirSync(join(root, "probes"), { recursive: true });
    fs.writeFileSync(join(root, "probes", "fresh.txt"), "fresh\\n");
    return root;
  };
}
if (${options.failProbeCopy === true}) {
  fs.cpSync = (src, dest, opts) => {
    if (allocatedRoot !== undefined && src === join(allocatedRoot, "probes")) {
      throw new Error("fixture probe copy denied");
    }
    return cpSync(src, dest, opts);
  };
}
if (${options.failRootCleanup === true}) {
  fs.rmSync = (target, opts) => {
    if (allocatedRoot !== undefined && target === allocatedRoot) {
      throw new Error("fixture removal denied");
    }
    return rmSync(target, opts);
  };
}`,
  );
  const result = spawnSync(
    process.execPath,
    ["--import", preload, ...qualifyArgs("fixture-pkg", "official", source, output)],
    { encoding: "utf8", env: gitEnv },
  );
  assert.equal(result.status, 1, result.stderr);
  return {
    root: readFileSync(receipt, "utf8"),
    output,
    report: readObject(join(output, "qualification.json")),
  };
}

await test("post-report finalization failures preserve the root and record secondaryErrors without masking primary failure", (t) => {
  for (const { phase, options, expectedError, expectFreshProbe } of [
    {
      phase: "probe-copy",
      options: { seedProbe: true, failProbeCopy: true },
      expectedError: /fixture probe copy denied/,
      expectFreshProbe: true,
    },
    {
      phase: "cleanup",
      options: { failRootCleanup: true },
      expectedError: /fixture removal denied/,
      expectFreshProbe: false,
    },
  ]) {
    const { root, report } = failedPostReport(t, options);
    assert.equal(existsSync(root), true);
    if (expectFreshProbe) {
      assert.equal(existsSync(join(root, "probes", "fresh.txt")), true);
    }
    assert.equal(report["result"], "failed");
    assert.equal(report["phase"], "prepare");
    assert.match(
      String(report["error"]),
      /Repository must supply its package-specific check:compat/,
    );
    assert.equal(report["preservedRoot"], root);
    const secondary = records(report["secondaryErrors"]);
    assert.equal(secondary.length, 1);
    const [first] = secondary;
    assert.ok(first !== undefined);
    assert.equal(first["phase"], phase);
    assert.match(String(first["error"]), expectedError);
  }
});

await test("rerun removes stale output/probes with or without fresh probes", (t) => {
  const withFresh = failedPostReport(t, { seedProbe: true, seedStaleOutputProbe: true });
  assert.equal(existsSync(withFresh.root), false);
  assert.equal(existsSync(join(withFresh.output, "probes", "stale.txt")), false);
  assert.equal(existsSync(join(withFresh.output, "probes", "fresh.txt")), true);

  const withoutFresh = failedPostReport(t, { seedProbe: false, seedStaleOutputProbe: true });
  assert.equal(existsSync(withoutFresh.root), false);
  assert.equal(existsSync(join(withoutFresh.output, "probes")), false);
});
