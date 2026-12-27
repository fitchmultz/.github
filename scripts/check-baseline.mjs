import assert from "node:assert/strict";
import { closeSync, lstatSync, openSync, readFileSync, readSync } from "node:fs";
import { basename, dirname, extname } from "node:path";
import { parse } from "yaml";
import { checkQuality, inventory } from "./check-quality.mjs";
import { readRecord, records, run, string } from "./common.mjs";

const shellcheck = process.env.SHELLCHECK ?? "shellcheck";
const actionlint = process.env.ACTIONLINT ?? "actionlint";
const ruff = process.env.RUFF ?? "ruff";

/** @param {string} file */
function checkComposite(file) {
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
      console.log(`${file}: step ${index + 1}`);
      // GitHub substitutes expressions before passing the script to the selected shell.
      const input = string(step.run).replaceAll(/\$\{\{.*?\}\}/gs, "EXPRESSION");
      run(shellcheck, ["-s", shell, "-"], { input });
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

/** @param {readonly string[]} files */
function checkShell(files) {
  const scripts = files.filter(shellScript);
  if (scripts.length > 0) {
    run(shellcheck, ["--", ...scripts]);
  }
  for (const file of files.filter((path) => /(?:^|\/)action\.ya?ml$/.test(path))) {
    checkComposite(file);
  }
  const workflows = files.filter((file) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(file));
  if (workflows.length > 0) {
    // actionlint silently skips its shell integration if the executable is missing.
    run(shellcheck, ["--version"]);
    run(actionlint, [
      "-shellcheck",
      shellcheck,
      "-ignore",
      'property "workflow_(sha|repository)" is not defined',
      ...workflows,
    ]);
  }
}

/** @param {readonly string[]} files */
function checkRust(files) {
  /** @type {Set<string>} */
  const workspaces = new Set();
  for (const file of files.filter((path) => basename(path) === "Cargo.toml")) {
    const manifest = run("cargo", ["locate-project", "--workspace", "--message-format", "plain"], {
      cwd: dirname(file),
      quiet: true,
    }).trim();
    workspaces.add(dirname(manifest));
  }
  for (const cwd of workspaces) {
    run("cargo", ["fmt", "--all", "--check"], { cwd });
    run("cargo", ["clippy", "--locked", "--workspace", "--all-targets", "--", "-D", "warnings"], {
      cwd,
      timeout: 0,
    });
  }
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
checkShell(files);
if (!checkQuality(scope)) {
  process.exitCode = 1;
}
checkRust(files);
const python = files.filter((file) => /\.pyi?$/.test(file));
if (python.length > 0) {
  run(ruff, ["check", "--", ...python]);
  run(ruff, ["format", "--check", "--", ...python]);
}
