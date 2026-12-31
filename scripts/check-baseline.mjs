import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseToml } from "smol-toml";
import { parse } from "yaml";
import { checkQuality, defaultCheckTimeoutMs, inventory } from "./check-quality.mjs";
import { parseJson } from "./json-io.mjs";
import { concurrently, consoleReporter, spawnCapture } from "./process.mjs";
import {
  errorMessage,
  isRecord,
  present,
  readArray,
  readRecord,
  records,
  string,
} from "./validation.mjs";
import { checkRunnerArchitecture, readRecords, stepShellName } from "./workflow-architecture.mjs";
import {
  actionFilePattern,
  checkRepositoryWorkflowPins,
  workflowFilePattern,
} from "./workflow-pins.mjs";

/** @import { Reporter } from "./process.mjs" */
/** @import { ReadYamlRecord } from "./workflow-architecture.mjs" */

export const DEFAULT_COMMAND_TIMEOUT_MS = defaultCheckTimeoutMs;
// Rust CI takes about 4–7 minutes; leave 5 minutes in the baseline job for setup and reporting.
export const RUST_CLIPPY_TIMEOUT_MS = 1_200_000;
const usage =
  "Usage: node scripts/check-baseline.mjs\n\nOptions:\n  -h, --help  Show this help message\n";
const envTool = (/** @type {string} */ k, /** @type {string} */ d, v = process.env[k]?.trim()) =>
  present(v) ? v : d;
const shellcheck = envTool("SHELLCHECK", "shellcheck");
const actionlint = envTool("ACTIONLINT", "actionlint");
const ruff = envTool("RUFF", "ruff");
const root = process.cwd();
const ownCheckout = fs.realpathSync.native(root) === path.dirname(import.meta.dirname);
const sizeCheck = fileURLToPath(new URL("../tools/check-size.sh", import.meta.url));
const waiverCheck = fileURLToPath(new URL("../tools/check-waivers.mjs", import.meta.url));

/** @param {Reporter} report @param {string} cmd @param {readonly string[]} args @param {{ quiet?: boolean, cwd?: string, input?: string, timeout?: number, env?: NodeJS.ProcessEnv }} [opts] */
async function run(
  report,
  cmd,
  args,
  { quiet = false, timeout = DEFAULT_COMMAND_TIMEOUT_MS, ...opts } = {},
) {
  report.log(`$ ${cmd} ${args.join(" ")}`);
  const res = await spawnCapture(cmd, args, { timeout, ...opts });
  if (!quiet || res.status !== 0) {
    report.write(res.stdout);
    report.error(res.stderr);
  }
  if (res.error !== undefined) {
    if (res.signal !== null) {
      const detail =
        "killed" in res.error && res.error.killed === true
          ? `timed out after ${timeout} ms (${res.signal})`
          : `terminated by ${res.signal}`;
      throw new Error(`${cmd} ${detail}`, { cause: res.error });
    }
    throw res.error;
  }
  if (res.status !== 0) {
    throw new Error(`${cmd} exited ${String(res.status)} (${res.signal ?? "no signal"})`);
  }
  return res.stdout;
}

/** @param {string} file */
function parseYamlRecord(file) {
  const source = fs.readFileSync(file, "utf8");
  try {
    return readRecord(parse(source), `${file}: expected a YAML mapping`);
  } catch (error) {
    if (error instanceof assert.AssertionError) {
      throw error;
    }
    throw new Error(`${file}: invalid YAML: ${errorMessage(error)}`, { cause: error });
  }
}

/** @param {string} file @param {Reporter} report @param {ReadYamlRecord} yaml */
async function checkComposite(file, report, yaml) {
  const runs = readRecord(yaml(file)["runs"], `${file}: missing runs`);
  if (runs["using"] !== "composite") {
    return;
  }
  for (const [i, step] of readRecords(runs["steps"], `${file}: runs.steps`).entries()) {
    if (step["run"] === undefined) {
      continue;
    }
    const loc = `${file}: step ${i + 1}`;
    const shell = stepShellName(string(step["shell"], `${loc}: missing step shell`));
    if (shell === "bash" || shell === "sh") {
      report.log(loc);
      const input = string(step["run"], `${loc}: invalid step run`).replaceAll(
        /\$\{\{.*?\}\}/gs,
        "EXPRESSION",
      );
      await run(report, shellcheck, ["-s", shell, "-"], { input });
    }
  }
}

/** @param {string} file */
function shellScript(file) {
  if (path.extname(file) !== "") {
    return /\.(?:sh|bash|ksh)$/.test(file);
  }
  if (!fs.lstatSync(file).isFile()) {
    return false;
  }
  const fd = fs.openSync(file, "r");
  try {
    const buf = Buffer.alloc(256);
    return /^#![^\r\n]*[ /](?:bash|dash|ksh|sh)(?:\s|$)/.test(
      buf.toString("utf8", 0, fs.readSync(fd, buf)),
    );
  } finally {
    fs.closeSync(fd);
  }
}

// actionlint 1.7.12 cannot validate queue: https://github.com/rhysd/actionlint/issues/657
/** @param {string} file @param {ReadYamlRecord} yaml */
function validatedQueue(file, yaml) {
  if (file !== ".github/workflows/npm-version.yml" && file !== ".github/workflows/pi-canary.yml") {
    return false;
  }
  const { concurrency, jobs } = yaml(file);
  return (
    isRecord(concurrency) &&
    concurrency["queue"] === "max" &&
    (concurrency["cancel-in-progress"] ?? false) === false &&
    !Object.values(readRecord(jobs, `${file}: missing jobs`)).some(
      (j) => isRecord(j) && isRecord(j["concurrency"]) && "queue" in j["concurrency"],
    )
  );
}

/** @param {readonly string[]} files @param {Reporter} report */
async function checkShell(files, report) {
  /** @type {Map<string, ReturnType<ReadYamlRecord>>} */
  const parsed = new Map();
  /** @type {ReadYamlRecord} */
  const yaml = (file) => {
    const record = parsed.get(file) ?? parseYamlRecord(file);
    parsed.set(file, record);
    return record;
  };
  const scripts = files.filter(shellScript);
  const actions = files.filter((f) => actionFilePattern.test(f));
  /** @type {((o: Reporter) => Promise<unknown>)[]} */
  const tasks = actions.map((f) => (o) => checkComposite(f, o, yaml));
  if (scripts.length > 0) {
    tasks.push((o) => run(o, shellcheck, ["--", ...scripts]));
  }
  const workflows = files.filter((f) => workflowFilePattern.test(f));
  tasks.push(async (o) => {
    await run(o, process.execPath, [waiverCheck, "--root", root, "--probe"]);
    checkRepositoryWorkflowPins(
      workflows.map((file) => [file, yaml(file)]),
      actions.map((file) => [file, yaml(file)]),
    );
  });
  const checkWorkflow = (/** @type {string} */ file) => async (/** @type {Reporter} */ o) => {
    try {
      checkRunnerArchitecture(file, yaml);
      return true;
    } catch (error) {
      o.errorLine(errorMessage(error));
      return false;
    }
  };
  tasks.push(...workflows.map(checkWorkflow));
  if (workflows.length > 0) {
    tasks.push(async (o) => {
      await run(o, shellcheck, ["--version"]);
      const base = ["-shellcheck", shellcheck];
      // actionlint 1.7.12 lacks GitHub's reusable-workflow job identity (rhysd/actionlint#757).
      const identity = workflows.filter(
        (file) =>
          ownCheckout &&
          /^\.github\/workflows\/(?:baseline|npm-release(?:-bump|-coverage|-plan|-prepare|-qualified)?|pi-compatibility|resolve-hosts)\.yml$/.test(
            file,
          ),
      );
      const queued = workflows.filter((file) => validatedQueue(file, yaml));
      const strict = workflows.filter((f) => !queued.includes(f) && !identity.includes(f));
      /** @param {string[]} list @param {string[]} [extra] */
      const lint = (list, extra = []) =>
        list.length > 0 ? run(o, actionlint, [...base, ...extra, ...list]) : Promise.resolve();
      await lint(strict);
      await lint(identity, [
        "-ignore",
        'property "workflow_(sha|repository)" is not defined in object type \\{check_run_id:',
      ]);
      await lint(queued, ["-ignore", 'unexpected key "queue" for "concurrency" section']);
    });
  }
  const results = await concurrently(report, tasks);
  if (results.includes(false)) {
    throw new Error("Workflow architecture checks failed");
  }
}

/** @param {string} file */
function readCargoManifest(file) {
  return parseToml(fs.readFileSync(file, "utf8"));
}

/** @param {string} cwd @param {NodeJS.ProcessEnv} env @param {Reporter} report */
async function verifyWorkspaceLints(cwd, env, report) {
  // A standalone package can declare its own lints. Inspect Cargo's actual member set for workspaces.
  if (!isRecord(readCargoManifest(path.join(cwd, "Cargo.toml"))["workspace"])) {
    return;
  }
  const metadata = await run(
    report,
    "cargo",
    ["metadata", "--locked", "--no-deps", "--format-version", "1"],
    {
      cwd,
      env,
      quiet: true,
    },
  );
  const parsed = readRecord(parseJson(metadata, `${cwd}: cargo metadata`));
  const members = new Set(readArray(parsed["workspace_members"]));
  for (const pkg of records(parsed["packages"])) {
    if (!members.has(pkg["id"])) {
      continue;
    }
    const file = string(pkg["manifest_path"]);
    const lints = readCargoManifest(file)["lints"];
    if (!isRecord(lints) || lints["workspace"] !== true || Object.keys(lints).length !== 1) {
      throw new Error(
        `${path.relative(root, file)}: set [lints] workspace = true without independent lint overrides`,
      );
    }
  }
}

/** @param {readonly string[]} files @param {Reporter} report */
async function checkRust(files, report) {
  const env = { ...process.env, CARGO_BUILD_WARNINGS: "deny" };
  /** @type {Set<string>} */
  const workspaces = new Set();
  for (const file of files.filter((p) => path.basename(p) === "Cargo.toml")) {
    const args = ["locate-project", "--workspace", "--message-format", "plain"];
    const out = await run(report, "cargo", args, { cwd: path.dirname(file), env, quiet: true });
    workspaces.add(path.dirname(out.trim()));
  }
  const clippy = ["clippy", "--locked", "--workspace", "--all-targets", "--", "-D", "warnings"];
  for (const cwd of workspaces) {
    /** @type {((o: Reporter) => Promise<unknown>)[]} */
    const tasks = [
      (o) => verifyWorkspaceLints(cwd, env, o),
      (o) => run(o, "cargo", ["fmt", "--all", "--check"], { cwd, env }),
      (o) => run(o, "cargo", clippy, { cwd, env, timeout: RUST_CLIPPY_TIMEOUT_MS }),
    ];
    await concurrently(report, tasks);
  }
}

/** @param {readonly string[]} args */
async function main(args) {
  if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
    process.stdout.write(usage);
    return;
  }
  if (args.length > 0) {
    const first = args[0] ?? "";
    const detail =
      first.startsWith("-") && first !== "--help" && first !== "-h"
        ? `Unknown option: ${first}`
        : `Unexpected arguments: ${args.join(" ")}`;
    process.stderr.write(`${detail}\n${usage}`);
    process.exitCode = 1;
    return;
  }
  const scope = inventory(true);
  const docPattern = /https:\/\/fitchhub\.com\/standards\/agent-baseline\.md(?=$|[\s)>])/;
  const hasBaseline = (/** @type {string} */ f) =>
    scope.files.includes(f) && fs.existsSync(f) && docPattern.test(fs.readFileSync(f, "utf8"));
  assert.ok(
    ["AGENTS.md", "AGENTS.override.md"].some(hasBaseline),
    "Link https://fitchhub.com/standards/agent-baseline.md in AGENTS.md or AGENTS.override.md",
  );
  const quality = { passed: true };
  /** @type {((r: Reporter) => Promise<unknown>)[]} */
  const tasks = [
    (r) => run(r, "sh", [sizeCheck, "--root", root]),
    (r) => checkShell(scope.files, r),
    async (r) => {
      quality.passed = await checkQuality(scope, "all", r);
    },
    (r) => checkRust(scope.files, r),
  ];
  const python = scope.files.filter((f) => /\.pyi?$/.test(f));
  if (python.length > 0) {
    const config = ownCheckout ? ["--config", "ruff.toml"] : [];
    /** @type {((o: Reporter) => Promise<unknown>)[]} */
    const checks = [
      (o) => run(o, ruff, ["check", ...config, "--", ...python]),
      (o) => run(o, ruff, ["format", "--check", ...config, "--", ...python]),
    ];
    if (ownCheckout) {
      const ty = envTool("TY", "ty");
      checks.push((o) =>
        run(o, ty, [
          "check",
          "--config-file",
          "ty.toml",
          "--error-on-warning",
          "--output-format",
          "concise",
          "--",
          ...python,
        ]),
      );
    }
    tasks.push((r) => concurrently(r, checks));
  }
  try {
    await concurrently(consoleReporter, tasks);
  } catch (e) {
    process.stderr.write(`${errorMessage(e)}\n`);
    process.exitCode = 1;
  }
  if (!quality.passed) {
    process.exitCode = 1;
  }
}

if (import.meta.main) {
  await main(process.argv.slice(2));
}
