import assert from "node:assert/strict";
import { closeSync, lstatSync, openSync, readFileSync, readSync } from "node:fs";
import { basename, dirname, extname } from "node:path";
import { parse } from "yaml";
import { checkQuality, inventory } from "./check-quality.mjs";
import {
  concurrently,
  consoleReporter,
  isRecord,
  readRecord,
  records,
  spawnCapture,
  string,
} from "./common.mjs";

/** @import { Reporter } from "./common.mjs" */

const shellcheck = process.env.SHELLCHECK ?? "shellcheck";
const actionlint = process.env.ACTIONLINT ?? "actionlint";
const ruff = process.env.RUFF ?? "ruff";

/**
 * @param {Reporter} report
 * @param {string} command
 * @param {readonly string[]} args
 * @param {{ quiet?: boolean, cwd?: string, input?: string, timeout?: number, env?: NodeJS.ProcessEnv }} [options]
 * @returns {Promise<string>}
 */
async function run(report, command, args, { quiet = false, timeout = 600_000, ...options } = {}) {
  report.log(`$ ${command} ${args.join(" ")}`);
  const result = await spawnCapture(command, args, { timeout, ...options });
  if (!quiet || result.status !== 0) {
    report.write(result.stdout);
    report.error(result.stderr);
  }
  if (result.error !== undefined) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(`${command} exited ${String(result.status)} (${result.signal ?? "no signal"})`);
  }
  return result.stdout;
}

/** @param {string} file @param {Reporter} report */
async function checkComposite(file, report) {
  const action = readRecord(parse(readFileSync(file, "utf8")));
  const runs = readRecord(action.runs, `${file}: missing runs`);
  if (runs.using !== "composite") {
    return;
  }
  for (const [index, step] of records(runs.steps).entries()) {
    if (step.run === undefined) {
      continue;
    }
    const shell = string(step.shell, `${file}: missing step shell`).split(/\s+/)[0];
    if (shell === "bash" || shell === "sh") {
      report.log(`${file}: step ${index + 1}`);
      // GitHub substitutes expressions before passing the script to the selected shell.
      const input = string(step.run).replaceAll(/\$\{\{.*?\}\}/gs, "EXPRESSION");
      await run(report, shellcheck, ["-s", shell, "-"], { input });
    }
  }
}

/** @param {string} file */
function shellScript(file) {
  if (extname(file) !== "") {
    return /\.(?:sh|bash|ksh)$/.test(file);
  }
  if (!lstatSync(file).isFile()) {
    return false;
  }
  // Extensionless commands can also be binaries. Read just the shebang.
  const descriptor = openSync(file, "r");
  try {
    const prefix = Buffer.alloc(256);
    const length = readSync(descriptor, prefix);
    return /^#![^\r\n]*[ /](?:bash|dash|ksh|sh)(?:\s|$)/.test(prefix.toString("utf8", 0, length));
  } finally {
    closeSync(descriptor);
  }
}

// actionlint 1.7.12 cannot validate queue: https://github.com/rhysd/actionlint/issues/657
// Its ignore applies to the entire file, so never extend it to a job's queue.
/** @param {string} file */
function versionQueue(file) {
  if (file !== ".github/workflows/npm-version.yml") {
    return false;
  }
  const { concurrency, jobs } = readRecord(parse(readFileSync(file, "utf8")));
  return (
    isRecord(concurrency) &&
    concurrency.queue === "max" &&
    (concurrency["cancel-in-progress"] ?? false) === false &&
    !Object.values(readRecord(jobs)).some(
      (job) => isRecord(job) && isRecord(job.concurrency) && "queue" in job.concurrency,
    )
  );
}

/** @param {readonly string[]} files @param {Reporter} report */
async function checkShell(files, report) {
  const scripts = files.filter(shellScript);
  /** @type {((output: Reporter) => Promise<unknown>)[]} */
  const tasks = [];
  if (scripts.length > 0) {
    tasks.push((output) => run(output, shellcheck, ["--", ...scripts]));
  }
  for (const file of files.filter((path) => /(?:^|\/)action\.ya?ml$/.test(path))) {
    tasks.push((output) => checkComposite(file, output));
  }
  const workflows = files.filter((file) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(file));
  if (workflows.length > 0) {
    tasks.push(async (output) => {
      // actionlint silently skips its shell integration if the executable is missing.
      await run(output, shellcheck, ["--version"]);
      const args = [
        "-shellcheck",
        shellcheck,
        // actionlint 1.7.12: https://github.com/rhysd/actionlint/issues/757
        "-ignore",
        'property "workflow_(sha|repository)" is not defined',
      ];
      const version = workflows.find(versionQueue);
      const strict = workflows.filter((file) => file !== version);
      if (strict.length > 0) {
        await run(output, actionlint, [...args, ...strict]);
      }
      if (version !== undefined) {
        await run(output, actionlint, [
          ...args,
          "-ignore",
          'unexpected key "queue" for "concurrency" section',
          version,
        ]);
      }
    });
  }
  await concurrently(report, tasks);
}

/** @param {readonly string[]} files @param {Reporter} report */
async function checkRust(files, report) {
  const env = { ...process.env, CARGO_BUILD_WARNINGS: "deny" };
  /** @type {Set<string>} */
  const workspaces = new Set();
  for (const file of files.filter((path) => basename(path) === "Cargo.toml")) {
    const manifest = (
      await run(report, "cargo", ["locate-project", "--workspace", "--message-format", "plain"], {
        cwd: dirname(file),
        env,
        quiet: true,
      })
    ).trim();
    workspaces.add(dirname(manifest));
  }
  for (const cwd of workspaces) {
    await run(report, "cargo", ["fmt", "--all", "--check"], { cwd, env });
    await run(
      report,
      "cargo",
      ["clippy", "--locked", "--workspace", "--all-targets", "--", "-D", "warnings"],
      { cwd, env, timeout: 0 },
    );
  }
}

/** @param {readonly string[]} python @param {Reporter} report */
async function checkPython(python, report) {
  await concurrently(report, [
    (output) => run(output, ruff, ["check", "--", ...python]),
    (output) => run(output, ruff, ["format", "--check", "--", ...python]),
  ]);
}

const scope = inventory(true);
const { files } = scope;
assert.ok(
  ["AGENTS.md", "AGENTS.override.md"].some(
    (file) =>
      files.includes(file) &&
      /https:\/\/fitchhub\.com\/standards\/agent-baseline\.md(?=$|[\s)>])/.test(
        readFileSync(file, "utf8"),
      ),
  ),
  "Link https://fitchhub.com/standards/agent-baseline.md in AGENTS.md or AGENTS.override.md",
);
const python = files.filter((file) => /\.pyi?$/.test(file));
const quality = { passed: true };
/** @type {((report: Reporter) => Promise<unknown>)[]} */
const tasks = [
  (report) => checkShell(files, report),
  async (report) => {
    quality.passed = await checkQuality(scope, "all", report);
  },
  (report) => checkRust(files, report),
];
if (python.length > 0) {
  tasks.push((report) => checkPython(python, report));
}
/** @type {Error | undefined} */
let failure;
try {
  await concurrently(consoleReporter, tasks);
} catch (error) {
  failure = error instanceof Error ? error : new Error(String(error));
}
if (!quality.passed) {
  process.exitCode = 1;
}
if (failure !== undefined) {
  process.stderr.write(`${failure.stack ?? failure.message}\n`);
  process.exitCode = 1;
}
