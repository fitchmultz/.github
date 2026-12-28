import assert from "node:assert/strict";
import { closeSync, lstatSync, openSync, readFileSync, readSync } from "node:fs";
import { basename, dirname, extname, matchesGlob } from "node:path";
import { forEachChild, parse as parseShell } from "unbash";
import { parse } from "yaml";
import { checkQuality, inventory } from "./check-quality.mjs";
import {
  concurrently,
  consoleReporter,
  isRecord,
  present,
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

/** @param {unknown} runsOn */
function neutralHomeRunner(runsOn) {
  const labels = isRecord(runsOn) ? runsOn.labels : runsOn;
  if (typeof labels === "string") {
    // Check each literal label set separately: a macOS ARM64 branch doesn't pin Linux.
    for (const [, list] of labels.matchAll(/fromJSON\(\s*'(\[[^']*\])'\s*\)/gi)) {
      if (list !== undefined && neutralHomeRunner(JSON.parse(list))) {
        return true;
      }
    }
    return false;
  }
  if (!Array.isArray(labels)) {
    return false;
  }
  const names = new Set(labels.filter(present).map((label) => label.toLowerCase()));
  return (
    names.has("self-hosted") &&
    names.has("linux") &&
    names.has("home-linux-isolated") &&
    !names.has("x64") &&
    !names.has("arm64")
  );
}

/** @param {string} text */
function shellSource(text) {
  return text
    .replaceAll(/\$\{\{\s*runner\.arch\s*\}\}/gi, "$RUNNER_ARCH")
    .replaceAll(/\$\{\{\s*env\.(\w+)\s*\}\}/gi, "$$$1")
    .replaceAll(/\$\{\{.*?\}\}/gs, "EXPRESSION");
}

// curl -O takes no value, unlike wget -O. A short option's value may be attached.
// https://curl.se/docs/manpage.html and https://www.gnu.org/software/wget/manual/wget.html
/** @param {string} command @param {string} option */
function takesDownloadOptionValue(command, option) {
  if (option.startsWith("--")) {
    return /^--(?:header|referer|user-agent|data(?:-[\w-]+)?|output(?:-document|-file)?|post-data|body-data|cookie|proxy|request|form|json|url-query|proxy-header|write-out|dump-header|upload-file)$/.test(
      option,
    );
  }
  const argument = command === "curl" ? /[AbcCdDeEFHhKmoPQrTtuUwXxyYz]/ : /[aABDeilnoOPQRtTUwX]/;
  return option.search(argument) === option.length - 1;
}

/** @param {string} command @param {string[]} args */
function* downloadTargets(command, args) {
  let options = true;
  let skip = false;
  for (const arg of args) {
    if (skip) {
      skip = false;
    } else if (!options || !arg.startsWith("-")) {
      yield arg;
    } else if (arg === "--") {
      options = false;
    } else if (arg.startsWith("--url=")) {
      yield arg.slice(6);
    } else {
      skip = takesDownloadOptionValue(command, arg);
    }
  }
}

/** @param {string} script @param {Map<string, unknown>} env @param {string} location */
function checkHomeCommands(script, env, location) {
  const source = shellSource(script);
  /** @type {Map<string, Set<string>>} */
  let values = new Map();
  for (const [name, value] of env) {
    if (typeof value === "string") {
      values.set(name, new Set([shellSource(value)]));
    }
  }
  /** @param {string} text */
  const expand = (text) =>
    text.replaceAll(/\$\{?(\w+)\}?/g, (match, name) => {
      const value = values.get(string(name));
      return value?.size === 1 ? ([...value][0] ?? match) : match;
    });
  /** @param {string} text */
  function possibilities(text) {
    const name = /^\$\{?(\w+)\}?$/.exec(text)?.[1];
    return values.get(name ?? "") ?? new Set([expand(text)]);
  }
  /** @param {import("unbash").CompoundList} branch */
  function branchValues(branch) {
    const before = values;
    values = new Map(before);
    visit(branch);
    const after = values;
    values = before;
    return after;
  }
  /** @param {Map<string, Set<string>>[]} branches */
  function mergeValues(branches) {
    /** @type {Map<string, Set<string>>} */
    const merged = new Map();
    for (const branch of branches) {
      for (const [name, possible] of branch) {
        merged.set(name, new Set([...(merged.get(name) ?? []), ...possible]));
      }
    }
    values = merged;
  }
  const probe =
    /^(?:\$\(\s*(?:uname\s+-m|dpkg\s+--print-architecture)\s*\)|\$RUNNER_ARCH|\$\{RUNNER_ARCH\})$/;
  /** @param {string} selector */
  function arm64For(selector) {
    const linuxArch = selector.includes("uname") ? "aarch64" : "arm64";
    return selector.includes("RUNNER_ARCH") ? "ARM64" : linuxArch;
  }
  /** @param {import("unbash").If | import("unbash").Elif} node */
  function architectureTest(node) {
    if (node.type === "If" && node.else === undefined && node.elif.length === 0) {
      return;
    }
    const condition = expand(source.slice(node.clause.pos, node.clause.end));
    const test = /^(?:\[{1,2}|test)\s+["']?(.+?)["']?\s+==?\s+["']?(\w+)["']?(?:\s+\]{1,2})?$/.exec(
      condition.trim(),
    );
    return test?.[1] !== undefined && probe.test(test[1])
      ? test[2] === arm64For(test[1])
      : undefined;
  }
  /** @param {import("unbash").Command} node */
  function checkCommand(node) {
    let command = basename(node.name?.value ?? "");
    const args = node.args.map((arg) => (arg.type === "Word" ? expand(arg.value) : arg.text));
    if (command === "sudo" || command === "command") {
      command = basename(args.shift() ?? "");
    }
    const download =
      (command === "curl" || command === "wget") &&
      [...downloadTargets(command, args)].some((arg) =>
        [...possibilities(arg)].some((url) =>
          /^https?:\/\/[^/\s"']+\/[^\s"'?#]*(?<![a-z0-9])(?:x86_64|amd64)(?![a-z0-9])/i.test(url),
        ),
      );
    const docker =
      command === "docker" &&
      args.some(
        (arg, index) =>
          arg === "--platform=linux/amd64" ||
          (arg === "--platform" && args[index + 1] === "linux/amd64"),
      );
    if (download || docker) {
      throw new Error(
        `${location}: home-linux-isolated can run on ARM64. Select the ${download ? "download" : "Docker platform"} by architecture or pin X64 in runs-on.`,
      );
    }
  }
  /** @param {import("unbash").Case} node */
  function visitCase(node) {
    const selector = expand(node.word.value);
    if (probe.test(selector)) {
      const arch = arm64For(selector);
      const branch = node.items.find((item) =>
        item.pattern.some((word) => word.value === arch || matchesGlob(arch, word.text)),
      );
      if (branch !== undefined) {
        visit(branch.body);
        return;
      }
    }
    const fallback = node.items.some((item) => item.pattern.some((word) => word.value === "*"));
    mergeValues([
      ...node.items.map((item) => branchValues(item.body)),
      ...(fallback ? [] : [values]),
    ]);
  }
  /** @param {import("unbash").SyntaxNode} node */
  function visit(node) {
    // On ARM64 only the selected branch runs. Other conditions can take either path.
    if (node.type === "Case") {
      visitCase(node);
      return;
    }
    if (node.type === "If") {
      const branches = [];
      for (const clause of [node, ...node.elif]) {
        visit(clause.clause);
        const target = architectureTest(clause);
        if (target !== false) {
          branches.push(branchValues(clause.then));
        }
        if (target === true) {
          mergeValues(branches);
          return;
        }
      }
      if (node.else !== undefined) {
        visit(node.else);
      }
      mergeValues([...branches, values]);
      return;
    }
    if (node.type === "Assignment" && node.value.type === "Word") {
      values.set(node.name, possibilities(node.value.value));
    }
    if (node.type === "Command") {
      checkCommand(node);
    }
    forEachChild(node, visit);
  }
  visit(parseShell(source));
}

/** @param {string} file */
function checkRunnerArchitecture(file) {
  const workflow = readRecord(parse(readFileSync(file, "utf8")));
  for (const [id, job] of Object.entries(readRecord(workflow.jobs))) {
    if (!isRecord(job) || !neutralHomeRunner(job["runs-on"])) {
      continue;
    }
    for (const [index, step] of records(job.steps).entries()) {
      if (typeof step.run !== "string") {
        continue;
      }
      if (
        typeof step.if === "string" &&
        /^\s*(?:\$\{\{\s*)?runner\.arch\s*==\s*'X64'\s*(?:\}\})?\s*$/i.test(step.if)
      ) {
        continue;
      }
      const env = new Map(
        [workflow.env, job.env, step.env].filter(isRecord).flatMap((vars) => Object.entries(vars)),
      );
      checkHomeCommands(step.run, env, `${file}: ${id} step ${index + 1}`);
    }
  }
}

// actionlint 1.7.12 cannot validate queue: https://github.com/rhysd/actionlint/issues/657
// Validate each allowed workflow's concurrency.queue explicitly so the file-scoped
// actionlint ignore can never mask an invalid or unintended queue key elsewhere.
/** @param {unknown} section */
function validQueueMax(section) {
  return (
    isRecord(section) &&
    section.queue === "max" &&
    (section["cancel-in-progress"] ?? false) === false
  );
}

/** @param {string} file */
function validatedQueue(file) {
  if (file !== ".github/workflows/npm-version.yml" && file !== ".github/workflows/pi-canary.yml") {
    return false;
  }
  const { concurrency, jobs } = readRecord(parse(readFileSync(file, "utf8")));
  const jobEntries = Object.entries(readRecord(jobs));
  if (file === ".github/workflows/npm-version.yml") {
    return (
      validQueueMax(concurrency) &&
      !jobEntries.some(
        ([, job]) => isRecord(job) && isRecord(job.concurrency) && "queue" in job.concurrency,
      )
    );
  }
  const report = readRecord(jobs).report;
  return (
    !(isRecord(concurrency) && "queue" in concurrency) &&
    isRecord(report) &&
    validQueueMax(report.concurrency) &&
    !jobEntries.some(
      ([id, job]) =>
        id !== "report" && isRecord(job) && isRecord(job.concurrency) && "queue" in job.concurrency,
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
      for (const file of workflows) {
        checkRunnerArchitecture(file);
      }
      // actionlint silently skips its shell integration if the executable is missing.
      await run(output, shellcheck, ["--version"]);
      const args = [
        "-shellcheck",
        shellcheck,
        // actionlint 1.7.12: https://github.com/rhysd/actionlint/issues/757
        "-ignore",
        'property "workflow_(sha|repository)" is not defined',
      ];
      const queued = workflows.filter(validatedQueue);
      const queuedSet = new Set(queued);
      const strict = workflows.filter((file) => !queuedSet.has(file));
      if (strict.length > 0) {
        await run(output, actionlint, [...args, ...strict]);
      }
      if (queued.length > 0) {
        await run(output, actionlint, [
          ...args,
          "-ignore",
          'unexpected key "queue" for "concurrency" section',
          ...queued,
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
