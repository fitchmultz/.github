import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { constants as osConstants, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout } from "node:timers/promises";
import { checkResources, probeCli } from "../scripts/cli-probe.mjs";
import { readObject, writeJson } from "../scripts/json-io.mjs";
import { readRecord, records } from "../scripts/validation.mjs";

await test("qualification help is available without required arguments; ordinary invocations still require them", () => {
  /** @param {...string} args */
  const invoke = (...args) =>
    spawnSync(process.execPath, ["scripts/qualify.mjs", ...args], { encoding: "utf8" });
  for (const flag of ["-h", "--help"]) {
    const result = invoke(flag);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Usage:.*--repo.*--source.*--host.*--output/);
    assert.match(result.stdout, /Examples?:/);
    assert.match(result.stdout, /Exit codes:/);
    assert.doesNotMatch(result.stdout, /\$ npm/);
  }
  const missing = invoke();
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /Required: --repo/);
  assert.doesNotMatch(missing.stderr, /\n\s+at /);
  const unknown = invoke("--unknown");
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /Unknown option '--unknown'/);
  assert.doesNotMatch(unknown.stderr, /\n\s+at /);
});

/** @param {import("node:test").TestContext} t */
function failedSetup(t, failCleanup = false) {
  const fixture = mkdtempSync(join(tmpdir(), "qualify-"));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  // Record only this process's root, never scan a shared temp directory.
  const preload = join(fixture, "temp-root.mjs");
  const receipt = join(fixture, "allocated");
  writeFileSync(
    preload,
    `import fs from "node:fs";
     import { syncBuiltinESMExports } from "node:module";
     const { mkdtempSync } = fs;
     fs.mkdtempSync = () => {
       const root = mkdtempSync(${JSON.stringify(join(fixture, "pc-"))});
       fs.writeFileSync(${JSON.stringify(receipt)}, root);
       return root;
     };
     if (${failCleanup}) fs.rmSync = () => { throw new Error("fixture removal denied"); };
     syncBuiltinESMExports();`,
  );
  const result = spawnSync(
    process.execPath,
    [
      "--import",
      preload,
      "scripts/qualify.mjs",
      "--repo",
      "pi-fitch-kit",
      "--host",
      "official",
      "--source",
      fixture,
      "--output",
      join(fixture, "output"),
    ],
    { encoding: "utf8", env: { ...process.env, GIT_DIR: join(fixture, "missing.git") } },
  );
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /\$ git rev-parse HEAD/);
  assert.match(result.stderr, /Error: git exited/);
  return { root: readFileSync(receipt, "utf8"), stderr: result.stderr };
}

await test("qualification removes the isolated profile when Git cannot resolve HEAD", (t) => {
  assert.equal(existsSync(failedSetup(t).root), false);
});

await test("SIGINT and SIGTERM clean up the qualification root during a live npm command", async (t) => {
  for (const signal of /** @type {const} */ (["SIGINT", "SIGTERM"])) {
    const fixture = mkdtempSync(join(tmpdir(), "qualify-interrupt-"));
    t.after(() => rmSync(fixture, { recursive: true, force: true }));
    const preload = join(fixture, "interrupt.mjs");
    const receipt = join(fixture, "allocated");
    const ready = join(fixture, "ready");
    const npm = `
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(ready)}, "");
setTimeout(() => process.exit(1), 10_000);
`;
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
syncBuiltinESMExports();
`,
    );
    const child = spawn(
      process.execPath,
      [
        "--import",
        preload,
        "scripts/qualify.mjs",
        "--repo",
        "pi-fitch-kit",
        "--host",
        "official",
        "--source",
        fixture,
        "--output",
        join(fixture, "output"),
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

await test("failed cleanup reports the root without masking the Git setup error", (t) => {
  const { root, stderr } = failedSetup(t, true);
  assert.ok(stderr.includes(`Qualification cleanup failed for ${root}:`));
  assert.match(stderr, /fixture removal denied/);
});

await test("fork host without --target and invalid --host fail fast before creating output or invoking npm", (t) => {
  const fixture = mkdtempSync(join(tmpdir(), "qualify-args-"));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const output = join(fixture, "output");

  const missingTarget = spawnSync(
    process.execPath,
    [
      "scripts/qualify.mjs",
      "--repo",
      "pi-fitch-kit",
      "--host",
      "fork",
      "--source",
      fixture,
      "--output",
      output,
    ],
    { encoding: "utf8" },
  );
  assert.equal(missingTarget.status, 1);
  assert.match(missingTarget.stderr, /Fork lane requires the built artifact directory/);
  assert.equal(existsSync(output), false);
  assert.doesNotMatch(missingTarget.stdout, /\$ npm/);

  const invalidHost = spawnSync(
    process.execPath,
    [
      "scripts/qualify.mjs",
      "--repo",
      "pi-fitch-kit",
      "--host",
      "staging",
      "--source",
      fixture,
      "--output",
      output,
    ],
    { encoding: "utf8" },
  );
  assert.equal(invalidHost.status, 1);
  assert.match(invalidHost.stderr, /Host must be official or fork/);
  assert.equal(existsSync(output), false);
  assert.doesNotMatch(invalidHost.stdout, /\$ npm/);
});

/**
 * Runs qualify.mjs against a minimal committed repo missing check:compat so report creation
 * succeeds before failing in the prepare phase, exercising finalization paths deterministically.
 * @param {import("node:test").TestContext} t
 * @param {{ seedProbe?: boolean, failProbeCopy?: boolean, failRootCleanup?: boolean, seedStaleOutputProbe?: boolean }} options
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
  /** @param {string[]} args */
  const git = (args) => {
    const res = spawnSync("git", args, { cwd: source, env: gitEnv, encoding: "utf8" });
    assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
  };
  git(["init", "--quiet", "--initial-branch=main"]);
  git(["-c", "core.hooksPath=/dev/null", "add", "."]);
  git([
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
  ]);
  if (options.seedStaleOutputProbe === true) {
    mkdirSync(join(output, "probes"), { recursive: true });
    writeFileSync(join(output, "probes", "stale.txt"), "stale\n");
  }
  const preload = join(fixture, "hook.mjs");
  const receipt = join(fixture, "allocated");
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
       if (${options.seedProbe === true}) {
         fs.mkdirSync(join(allocatedRoot, "probes"), { recursive: true });
         fs.writeFileSync(join(allocatedRoot, "probes", "fresh.txt"), "fresh\\n");
       }
       return allocatedRoot;
     };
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
     }
     syncBuiltinESMExports();`,
  );
  const result = spawnSync(
    process.execPath,
    [
      "--import",
      preload,
      "scripts/qualify.mjs",
      "--repo",
      "fixture-pkg",
      "--host",
      "official",
      "--source",
      source,
      "--output",
      output,
    ],
    { encoding: "utf8", env: gitEnv },
  );
  assert.equal(result.status, 1, result.stderr);
  return {
    root: readFileSync(receipt, "utf8"),
    output,
    report: readObject(join(output, "qualification.json")),
  };
}

await test("probe-copy failure preserves root and records secondaryErrors without masking primary failure", (t) => {
  const { root, report } = failedPostReport(t, { seedProbe: true, failProbeCopy: true });
  assert.equal(existsSync(root), true);
  assert.equal(existsSync(join(root, "probes", "fresh.txt")), true);
  assert.equal(report["result"], "failed");
  assert.equal(report["phase"], "prepare");
  assert.match(String(report["error"]), /Repository must supply its package-specific check:compat/);
  assert.equal(report["preservedRoot"], root);
  const secondary = records(report["secondaryErrors"]);
  assert.equal(secondary.length, 1);
  const [first] = secondary;
  assert.ok(first !== undefined);
  assert.equal(first["phase"], "probe-copy");
  assert.match(String(first["error"]), /fixture probe copy denied/);
});

await test("rerun removes stale output/probes even when no fresh probes were produced", (t) => {
  const { root, output } = failedPostReport(t, {
    seedProbe: true,
    seedStaleOutputProbe: true,
  });
  assert.equal(existsSync(root), false);
  assert.equal(existsSync(join(output, "probes", "stale.txt")), false);
  assert.equal(existsSync(join(output, "probes", "fresh.txt")), true);

  const earlyFail = failedPostReport(t, {
    seedProbe: false,
    seedStaleOutputProbe: true,
  });
  assert.equal(existsSync(earlyFail.root), false);
  assert.equal(existsSync(join(earlyFail.output, "probes")), false);
});

await test("post-report cleanup failure records preservedRoot and secondaryErrors without masking primary failure", (t) => {
  const { root, report } = failedPostReport(t, { failRootCleanup: true });
  assert.equal(existsSync(root), true);
  assert.equal(report["result"], "failed");
  assert.equal(report["phase"], "prepare");
  assert.match(String(report["error"]), /Repository must supply its package-specific check:compat/);
  assert.equal(report["preservedRoot"], root);
  const secondary = records(report["secondaryErrors"]);
  assert.equal(secondary.length, 1);
  const [first] = secondary;
  assert.ok(first !== undefined);
  assert.equal(first["phase"], "cleanup");
  assert.match(String(first["error"]), /fixture removal denied/);
});

await test("checkResources enforces +path/-path overrides, literal and glob matching, and containment", (t) => {
  const parent = mkdtempSync(join(tmpdir(), "qualify-resources-"));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  writeFileSync(join(parent, "outside.ts"), "export default function () {}\n");
  writeFileSync(join(parent, "shared.json"), "{}\n");
  const pkg = join(parent, "pkg");
  mkdirSync(join(pkg, "themes"), { recursive: true });
  writeFileSync(join(pkg, "themes", "dark.json"), "{}\n");
  writeFileSync(join(pkg, "themes", "light.json"), "{}\n");

  /** @param {Record<string, unknown>} pi */
  const setPi = (pi) => writeJson(join(pkg, "package.json"), { name: "fixture-pkg", pi });

  // +path force-include restores a candidate excluded by !, while missing +path fails
  setPi({ themes: ["themes/*.json", "!themes/*.json", "+themes/dark.json"] });
  checkResources(pkg);
  setPi({ themes: ["themes/*.json", "+themes/missing.json"] });
  assert.throws(() => checkResources(pkg), /Missing packaged themes: \+themes\/missing\.json/);

  // -path exact exclusions are ignored as missing paths and filter glob matches (and +path)
  setPi({ themes: ["themes/*.json", "-themes/light.json"] });
  checkResources(pkg);
  setPi({ themes: ["themes/*.json", "!themes/*.json", "+themes/dark.json", "-themes/dark.json"] });
  assert.throws(() => checkResources(pkg), /Missing packaged themes: themes\/\*\.json/);

  // Glob character class in pattern and ! exclusion matches dark.json
  rmSync(join(pkg, "themes", "light.json"));
  setPi({ themes: ["themes/[dl]ark.json"] });
  checkResources(pkg);
  setPi({ themes: ["themes/*.json", "!themes/[dl]ark.json"] });
  assert.throws(() => checkResources(pkg), /Missing packaged themes: themes\/\*\.json/);

  // Literal [cb].json passes via existsSync, exact -path excludes both glob and literal matches
  writeFileSync(join(pkg, "themes", "[cb].json"), "{}\n");
  setPi({ themes: ["themes/[cb].json"] });
  checkResources(pkg);
  setPi({ themes: ["themes/dark.json", "-themes/dark.json"] });
  assert.throws(() => checkResources(pkg), /Missing packaged themes: themes\/dark\.json/);
  setPi({ themes: ["themes/dark.json", "!themes/*.json"] });
  assert.throws(() => checkResources(pkg), /Missing packaged themes: themes\/dark\.json/);
  rmSync(join(pkg, "themes", "dark.json"));
  setPi({ themes: ["themes/*.json", "-themes/[cb].json"] });
  assert.throws(() => checkResources(pkg), /Missing packaged themes: themes\/\*\.json/);
  writeFileSync(join(pkg, "themes", "b.json"), "{}\n");
  checkResources(pkg);

  // Missing explicit files and non-matching globs fail
  setPi({ themes: ["themes/missing.json"] });
  assert.throws(() => checkResources(pkg), /Missing packaged themes: themes\/missing\.json/);
  setPi({ themes: ["themes/missing*.json"] });
  assert.throws(() => checkResources(pkg), /Missing packaged themes: themes\/missing\*\.json/);

  // Lexical ../, glob ../, and absolute path escapes are rejected
  for (const entry of ["../outside.ts", "../*.ts", join(parent, "outside.ts")]) {
    setPi({ extensions: [entry] });
    assert.throws(() => checkResources(pkg), /escapes package directory/);
  }
  setPi({ themes: ["themes/b.json", "+../shared.json"] });
  assert.throws(() => checkResources(pkg), /escapes package directory/);

  // Symlink escapes outside packageDir are rejected via realpath containment,
  // even when a literal glob-named file exists or a directory bang exclusion would have pruned traversal.
  symlinkSync("../../shared.json", join(pkg, "themes", "shared.json"));
  writeFileSync(join(pkg, "themes", "*.json"), "{}\n");
  mkdirSync(join(pkg, "themes", "sub"), { recursive: true });
  symlinkSync("../../../shared.json", join(pkg, "themes", "sub", "shared.json"));
  for (const themes of [
    ["themes/shared.json"],
    ["themes/*.json"],
    ["themes/b.json", "+themes/shared.json"],
    ["themes/**/*.json", "!themes/sub"],
  ]) {
    setPi({ themes });
    assert.throws(() => checkResources(pkg), /escapes package directory/);
  }
});

await test("probeCli clears stale observation.json, logs command timeoutMs, includes signal/stderr, and annotates JSONL parse errors", (t) => {
  const root = mkdtempSync(join(tmpdir(), "qualify-probe-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const probeDir = join(root, "probe");
  mkdirSync(probeDir, { recursive: true });
  const staleObservation = join(probeDir, "observation.json");
  writeJson(staleObservation, { stale: true });

  const failingCli = join(root, "fail-cli.mjs");
  writeFileSync(failingCli, 'console.error("probe stderr detail"); process.exit(7);\n');
  const stubHost = {
    directory: root,
    packageDir: root,
    packageDirs: {},
    version: "1.0.0",
    index: failingCli,
    cli: failingCli,
    indexSha256: "0".repeat(64),
    cliSha256: "0".repeat(64),
    cohort: {},
    companions: { typebox: "1.0.0" },
    runtimeLockSha256: "0".repeat(64),
    runtimeGraphSha256: "0".repeat(64),
  };

  assert.throws(
    () => probeCli(stubHost, root, probeDir, process.env),
    /CLI probe exited 7 \(no signal\)\nprobe stderr detail/,
  );
  assert.equal(existsSync(staleObservation), false);
  const command = readRecord(readObject(join(probeDir, "command.json")));
  assert.equal(command["timeoutMs"], 45_000);
  assert.equal(command["status"], 7);
  assert.equal(command["signal"], null);

  const badJsonCli = join(root, "bad-json-cli.mjs");
  writeFileSync(badJsonCli, 'console.log(JSON.stringify({ ok: true })); console.log("{broken");\n');
  assert.throws(
    () => probeCli({ ...stubHost, cli: badJsonCli }, root, probeDir, process.env),
    (error) =>
      error instanceof SyntaxError &&
      error.message.startsWith(`${join(probeDir, "stdout.jsonl")}:2:`),
  );
});
