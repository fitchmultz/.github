import assert from "node:assert/strict";
import fs from "node:fs";
import path, { posix } from "node:path";
import { forEachChild, parse as parseShell } from "unbash";
import { parse } from "yaml";
import { checkQuality, defaultCheckTimeoutMs, inventory } from "./check-quality.mjs";
import * as c from "./common.mjs";

/** @import { Reporter } from "./common.mjs" */
/** @import { Case, Command, If, PipelineNode, SyntaxNode, Word, WordPart } from "unbash" */

export const DEFAULT_COMMAND_TIMEOUT_MS = defaultCheckTimeoutMs;
// Rust CI takes about 4–7 minutes; leave 5 minutes in the baseline job for setup and reporting.
export const RUST_CLIPPY_TIMEOUT_MS = 1_200_000;
const usage =
  "Usage: node scripts/check-baseline.mjs\n\nOptions:\n  -h, --help  Show this help message\n";
const envTool = (/** @type {string} */ k, /** @type {string} */ d, v = process.env[k]?.trim()) =>
  c.present(v) ? v : d;
const shellcheck = envTool("SHELLCHECK", "shellcheck");
const actionlint = envTool("ACTIONLINT", "actionlint");
const ruff = envTool("RUFF", "ruff");

/** @param {Reporter} report @param {string} cmd @param {readonly string[]} args @param {{ quiet?: boolean, cwd?: string, input?: string, timeout?: number, env?: NodeJS.ProcessEnv }} [opts] */
async function run(
  report,
  cmd,
  args,
  { quiet = false, timeout = DEFAULT_COMMAND_TIMEOUT_MS, ...opts } = {},
) {
  report.log(`$ ${cmd} ${args.join(" ")}`);
  const res = await c.spawnCapture(cmd, args, { timeout, ...opts });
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
    return c.readRecord(parse(source), `${file}: expected a YAML mapping`);
  } catch (error) {
    if (error instanceof assert.AssertionError) {
      throw error;
    }
    throw new Error(`${file}: invalid YAML: ${c.errorMessage(error)}`, { cause: error });
  }
}

/** @param {unknown} value @param {string} loc */
const readRecords = (value, loc) =>
  c
    .readArray(value, `${loc}: expected a list`)
    .map((item, i) => c.readRecord(item, `${loc} step ${i + 1}: expected a mapping`));

/** @typedef {typeof parseYamlRecord} ReadYamlRecord */

/** @param {string} raw */
const stepShellName = (raw) => posix.basename(raw.trim().split(/\s+/)[0] ?? "");

/** @param {string} file @param {Reporter} report @param {ReadYamlRecord} yaml */
async function checkComposite(file, report, yaml) {
  const runs = c.readRecord(yaml(file).runs, `${file}: missing runs`);
  if (runs.using !== "composite") {
    return;
  }
  for (const [i, step] of readRecords(runs.steps, `${file}: runs.steps`).entries()) {
    if (step.run === undefined) {
      continue;
    }
    const loc = `${file}: step ${i + 1}`;
    const shell = stepShellName(c.string(step.shell, `${loc}: missing step shell`));
    if (shell === "bash" || shell === "sh") {
      report.log(loc);
      const input = c
        .string(step.run, `${loc}: invalid step run`)
        .replaceAll(/\$\{\{.*?\}\}/gs, "EXPRESSION");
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

/** @param {unknown} runsOn @param {string} loc @returns {boolean} */
function neutralHomeRunner(runsOn, loc) {
  const labels = c.isRecord(runsOn) ? runsOn.labels : runsOn;
  if (typeof labels === "string") {
    return [...labels.matchAll(/fromJSON\(\s*'(\[[^']*\])'\s*\)/gi)].some(([, list]) => {
      if (list === undefined) {
        return false;
      }
      try {
        return neutralHomeRunner(JSON.parse(list), loc);
      } catch (e) {
        throw new Error(`${loc}: invalid runs-on fromJSON expression: ${c.errorMessage(e)}`, {
          cause: e,
        });
      }
    });
  }
  if (!Array.isArray(labels)) {
    return false;
  }
  const names = new Set(labels.filter(c.present).map((l) => l.toLowerCase()));
  return (
    ["self-hosted", "linux", "home-linux-isolated"].every((l) => names.has(l)) &&
    !names.has("x64") &&
    !names.has("arm64")
  );
}

/** @param {string} expression @returns {boolean} */
function isX64StepGuard(expression) {
  const text = expression
    .trim()
    .replace(/^\$\{\{([\s\S]*)\}\}$/, "$1")
    .trim();
  return (
    /^(?:runner\.arch\s*==\s*'X64'|'X64'\s*==\s*runner\.arch)$/i.test(text) ||
    guardConjuncts(text).some(isX64StepGuard)
  );
}

/** @param {string} text */
function guardConjuncts(text) {
  const conjuncts = [];
  let depth = 0;
  let start = 0;
  let wrapped = text.startsWith("(");
  for (const { 0: token, index } of text.matchAll(/'(?:''|[^'])*'|[()']|&&|\|\|/g)) {
    if (token === "'" || (depth === 0 && token === "||")) {
      return [];
    }
    if (token === "(") {
      depth += 1;
    } else if (token === ")") {
      depth -= 1;
      if (depth === 0 && index !== text.length - 1) {
        wrapped = false;
      }
      if (depth < 0) {
        return [];
      }
    } else if (depth === 0 && token === "&&") {
      conjuncts.push(text.slice(start, index));
      start = index + 2;
    }
  }
  if (depth !== 0) {
    return [];
  }
  if (wrapped) {
    return [text.slice(1, -1)];
  }
  return start > 0 ? [...conjuncts, text.slice(start)] : conjuncts;
}

const workflowExpression = /\$\{\{(?:\s*(runner\.arch|env\.(\w+))\s*|.*?)\}\}/gis;
const ghaRunnerArchVar = "__GHA_RUNNER_ARCH";
const ghaEnvPrefix = "__GHA_ENV_";

/** @param {string} text @param {string} loc */
function shellSource(text, loc) {
  /** @type {Map<number, string>} */
  const quoted = new Map();
  /** @param {SyntaxNode} node */
  function findSingleQuotes(node) {
    if (node.type === "Script" && node.source !== undefined) {
      return; // Escaped backticks have offsets into a different source.
    }
    if (node.type === "SingleQuoted" || node.type === "AnsiCQuoted") {
      for (const { index } of text.slice(node.pos, node.end).matchAll(workflowExpression)) {
        quoted.set(node.pos + index, node.type === "AnsiCQuoted" ? "$" : "");
      }
    }
    forEachChild(node, findSingleQuotes);
  }
  if (text.includes("'") && /\$\{\{\s*(?:runner\.arch|env\.\w+)\s*\}\}/i.test(text)) {
    // Keep offsets while letting unbash distinguish quotes from apostrophes in comments and strings.
    const masked = text.replaceAll(workflowExpression, (s) => "_".repeat(s.length));
    findSingleQuotes(parseShellChecked(masked, loc));
  }
  return text.replaceAll(workflowExpression, (_, context, name, offset) => {
    if (typeof context !== "string") {
      return "EXPRESSION";
    }
    const expr =
      typeof name === "string" ? `\${${ghaEnvPrefix}${name}}` : `\${${ghaRunnerArchVar}}`;
    const quotePrefix = typeof offset === "number" ? quoted.get(offset) : undefined;
    return quotePrefix === undefined ? expr : `'"${expr}"${quotePrefix}'`;
  });
}

// Workflow scripts are trusted repository files; track definite single-string values directly
// and reject variables that diverge across non-architecture branches at download/Docker sinks.
/** @typedef {{ readonly prefix: string, readonly platform: boolean }} BranchedValue */
/** @typedef {{ readonly arm64: string }} ArchitectureProbe */
/** @typedef {string | BranchedValue | ArchitectureProbe} Value */
/** @typedef {Map<string, Value>} Values */

const runnerArchitecture = { arm64: "ARM64" };
const machineArchitecture = { arm64: "aarch64" };
const debianArchitecture = { arm64: "arm64" };
const architectureCommand = /^\$\(\s*(?:uname\s+-m|arch|dpkg\s+--print-architecture)\s*\)$/;

/** @param {string} prefix @param {boolean} [platform] @returns {BranchedValue} */
const branchedValue = (prefix, platform = false) => ({
  prefix,
  platform: platform || prefix.startsWith("--platform="),
});

const variableName = /^[A-Za-z_]\w*$/;

/** @param {WordPart} part */
function variableReference(part) {
  if (part.type === "SimpleExpansion") {
    const name = part.text.slice(1);
    return variableName.test(name) ? { name, fallback: undefined } : undefined;
  }
  if (
    part.type !== "ParameterExpansion" ||
    part.prefix !== undefined ||
    part.index !== undefined ||
    !variableName.test(part.parameter)
  ) {
    return;
  }
  const { parameter: name, operation } = part;
  if (operation === undefined) {
    return { name, fallback: undefined };
  }
  if (operation.type === "Default" && (operation.operator === "-" || operation.operator === ":-")) {
    return { name, fallback: operation.operand, emptyIsUnset: operation.operator === ":-" };
  }
  return;
}

/** @param {WordPart} part @returns {readonly WordPart[]} */
const unquote = (part) =>
  part.type === "DoubleQuoted" || part.type === "LocaleString" ? part.parts : [part];
/** @param {WordPart} part */
const partText = (part) => ("value" in part ? part.value : part.text);

const amd64Platform = /^linux\/(?:amd64(?:\/v\d+)?|x86_64)$/i;
/** @param {string} arg */
const isAmd64PlatformOption = (arg) =>
  arg.startsWith("--platform=") && amd64Platform.test(arg.slice("--platform=".length));

/** @param {string | BranchedValue} value */
const isPlatformFlag = (value) =>
  typeof value === "string"
    ? value === "--platform" || isAmd64PlatformOption(value)
    : value.platform;

/** @param {Value} value */
const shellArgument = (value) =>
  typeof value !== "string" && "arm64" in value ? value.arm64 : value;

/** @param {string} name @param {Values} values @param {Values} stepEnv @returns {Value | undefined} */
function resolveVariable(name, values, stepEnv) {
  if (name === ghaRunnerArchVar) {
    return runnerArchitecture;
  }
  if (name.startsWith(ghaEnvPrefix)) {
    return stepEnv.get(name.slice(ghaEnvPrefix.length)) ?? "";
  }
  return values.get(name) ?? (name === "RUNNER_ARCH" ? runnerArchitecture : undefined);
}

/** @param {WordPart} part @param {Values} values @param {Values} stepEnv @returns {Value} */
function expandPart(part, values, stepEnv) {
  if (part.type === "CommandExpansion" && architectureCommand.test(part.text)) {
    return part.text.includes("dpkg") ? debianArchitecture : machineArchitecture;
  }
  const ref = variableReference(part);
  if (ref === undefined) {
    return partText(part);
  }
  const bound = resolveVariable(ref.name, values, stepEnv);
  if (ref.fallback === undefined) {
    return bound ?? part.text;
  }
  if (bound === undefined || (bound === "" && ref.emptyIsUnset)) {
    return expandWord(ref.fallback, values, stepEnv);
  }
  if (typeof bound !== "string" && "prefix" in bound) {
    return isPlatformFlag(shellArgument(expandWord(ref.fallback, values, stepEnv)))
      ? branchedValue(bound.prefix, true)
      : bound;
  }
  return bound;
}

/** @param {Value} left @param {Value} right @returns {Value} */
function appendValue(left, right) {
  if (left === "" || right === "") {
    return left === "" ? right : left;
  }
  const a = shellArgument(left);
  const b = shellArgument(right);
  if (typeof a !== "string") {
    return branchedValue(a.prefix, a.platform || (typeof b !== "string" && b.platform));
  }
  return typeof b === "string" ? a + b : branchedValue(a + b.prefix, b.platform);
}

/** @param {Word} word @param {Values} values @param {Values} stepEnv @returns {Value} */
function expandWord(word, values, stepEnv) {
  /** @type {Value} */
  let value = "";
  for (const part of word.parts?.flatMap(unquote) ?? []) {
    value = appendValue(value, expandPart(part, values, stepEnv));
  }
  return word.parts === undefined ? word.value : value;
}

/** @param {string} text */
const escapeGlob = (text) => text.replaceAll(/[*?[\]{}()!]/g, (ch) => `[${ch}]`);

/** @param {Word} word */
function caseGlobPattern(word) {
  if (word.parts === undefined) {
    return escapeGlob(word.value);
  }
  return word.parts
    .map((part) =>
      part.type === "Glob" ? part.text : escapeGlob(unquote(part).map(partText).join("")),
    )
    .join("");
}

// curl -O takes no value, unlike wget -O. A short option's value may be attached.
const longDownloadOpt =
  /^--(?:header|referer|user-agent|data(?:-[\w-]+)?|output(?:-document|-file)?|post-data|body-data|cookie|proxy|request|form|json|url-query|proxy-header|write-out|dump-header|upload-file)$/;
const curlLongDownloadOpt =
  /^--(?:output-dir|max-time|connect-timeout|connect-to|form-string|oauth2-bearer|cacert|key|proto|proto-redir)$/;
const x86UrlPattern =
  /^https?:\/\/[^/\s"'?#]+[/?#][^\s"']*(?<![a-z0-9])(?:x86_64|x86-64|amd64|x64)(?![a-z0-9])/i;

const shortDownloadOptChars = {
  curl: /[AbcCdDeEFHhKmoPQrTtuUwXxyYz]/,
  wget: /[aABDeilnoOPQRtTUwX]/,
};

/** @param {"curl" | "wget"} cmd @param {string} opt */
const takesDownloadOpt = (cmd, opt) =>
  opt.startsWith("--")
    ? longDownloadOpt.test(opt) ||
      (cmd === "wget" ? opt === "--base" : curlLongDownloadOpt.test(opt))
    : opt.search(shortDownloadOptChars[cmd]) === opt.length - 1;

/** @param {"curl" | "wget"} cmd @param {string} prefix */
function attachedNonUrlOpt(cmd, prefix) {
  if (prefix.startsWith("--")) {
    return (
      /^--[\w-]+=/.test(prefix) &&
      !prefix.startsWith("--url=") &&
      !(cmd === "curl" && prefix.startsWith("--expand-url="))
    );
  }
  return prefix.startsWith("-") && prefix.search(shortDownloadOptChars[cmd]) >= 1;
}

/** @param {"curl" | "wget"} cmd @param {readonly (string | BranchedValue)[]} args */
function hasX86DownloadTarget(cmd, args) {
  let options = true;
  let skip = false;
  for (const arg of args) {
    if (skip) {
      skip = false;
    } else if (typeof arg !== "string") {
      if (!options || !attachedNonUrlOpt(cmd, arg.prefix)) {
        return true;
      }
    } else if (!options || !arg.startsWith("-")) {
      if (x86UrlPattern.test(arg)) {
        return true;
      }
    } else {
      const urlOpt = /^--(expand-)?url=(.*)$/.exec(arg);
      if (
        urlOpt?.[2] !== undefined &&
        (urlOpt[1] === undefined || cmd === "curl") &&
        x86UrlPattern.test(urlOpt[2])
      ) {
        return true;
      }
      options = arg !== "--";
      skip = options && takesDownloadOpt(cmd, arg);
    }
  }
  return false;
}

/** @param {Command} command */
function commandComparison(command) {
  const name = command.name?.value;
  if (
    (name !== "[" && name !== "test") ||
    command.prefix.length !== 0 ||
    command.redirects.length !== 0
  ) {
    return;
  }
  const words = command.args.filter((arg) => arg.type === "Word");
  if (words.length !== command.args.length || (name === "[" && words.pop()?.value !== "]")) {
    return;
  }
  const negations = Number(words[0]?.value === "!");
  const [left, operator, right] = words.slice(negations);
  if (
    words.length !== negations + 3 ||
    left === undefined ||
    operator === undefined ||
    right === undefined
  ) {
    return;
  }
  return { left, operator: operator.value, right, negations };
}

/** @param {PipelineNode} pipeline */
function testComparison(pipeline) {
  let command = pipeline;
  let negations = 0;
  if (command.type === "Pipeline") {
    const [single] = command.commands;
    if (command.operators.length !== 0 || command.commands.length !== 1 || single === undefined) {
      return;
    }
    negations = command.prefixes.filter((prefix) => prefix.type === "Negation").length;
    command = single;
  }
  if (command.type === "Command") {
    const comparison = commandComparison(command);
    return comparison === undefined
      ? undefined
      : { ...comparison, negations: negations + comparison.negations };
  }
  if (command.type !== "TestCommand") {
    return;
  }
  let { expression } = command;
  if (expression.type === "TestNot") {
    negations += expression.negations.length;
    expression = expression.operand;
  }
  return expression.type === "TestBinary"
    ? { left: expression.left, operator: expression.operator, right: expression.right, negations }
    : undefined;
}

/** @param {Word} word @param {Values} values @param {Values} stepEnv */
function archOperand(word, values, stepEnv) {
  if (word.parts?.some((part) => part.type === "Glob") === true) {
    return;
  }
  const value = expandWord(word, values, stepEnv);
  return typeof value === "string" || "arm64" in value ? value : undefined;
}

/** @param {PipelineNode} command @param {Values} values @param {Values} stepEnv */
function architectureTest(command, values, stepEnv) {
  const comparison = testComparison(command);
  if (comparison === undefined || !["=", "==", "!="].includes(comparison.operator)) {
    return;
  }
  const { left, right, operator, negations } = comparison;
  const a = archOperand(left, values, stepEnv);
  const b = archOperand(right, values, stepEnv);
  if (a === undefined || b === undefined) {
    return;
  }
  const [selector, architecture] = typeof a === "string" ? [b, a] : [a, b];
  if (
    typeof selector === "string" ||
    typeof architecture !== "string" ||
    !/^[A-Za-z0-9._-]+$/.test(architecture)
  ) {
    return;
  }
  return (selector.arm64 === architecture) !== ((negations + Number(operator === "!=")) % 2 === 1);
}

const sudoOptWithVal =
  /^-(?:[^-ugCDhprRtTU]*[ugCDhprRtTU]|-(?:user|group|close-from|chdir|host|prompt|role|type|command-timeout|other-user|chroot))$/;
const envOptWithVal =
  /^-(?:[^-auC]*[auC]|-(?:unset|chdir|block-signal|default-signal|ignore-signal|argv0))$/;
const commandNames = new Set(["curl", "wget", "docker", "sudo", "env", "command"]);

/** @param {string} wrapper @param {(string | BranchedValue)[]} args */
function stripWrapper(wrapper, args) {
  const takesValue = wrapper === "sudo" ? sudoOptWithVal : envOptWithVal;
  while (typeof args[0] === "string" && args[0].startsWith("-")) {
    const opt = args[0];
    args.shift();
    if (opt === "--") {
      break;
    }
    if (wrapper === "command") {
      if (/[vV]/.test(opt)) {
        return false;
      }
    } else if (takesValue.test(opt)) {
      args.shift();
    }
  }
  if (wrapper !== "command") {
    while (
      args[0] !== undefined &&
      /^[A-Za-z_]\w*=/.test(typeof args[0] === "string" ? args[0] : args[0].prefix)
    ) {
      args.shift();
    }
  }
  return true;
}

/** @param {string} name @param {(string | BranchedValue)[]} args */
function unwrapExecution(name, args) {
  let command = name;
  while (command === "sudo" || command === "env" || command === "command") {
    if (!stripWrapper(command, args)) {
      return;
    }
    const next = args.shift();
    if (typeof next !== "string") {
      return;
    }
    command = path.basename(next);
  }
  return { command, args };
}

/** @param {readonly (string | BranchedValue)[]} args */
function selectsAmd64Platform(args) {
  const end = args.indexOf("--");
  const flags = end < 0 ? args : args.slice(0, end);
  return flags.some((arg, i) => {
    const next = flags[i + 1];
    return arg === "--platform"
      ? typeof next !== "string" || amd64Platform.test(next)
      : isPlatformFlag(arg);
  });
}

/** @param {string} source @param {string} loc */
function parseShellChecked(source, loc) {
  let parsed;
  try {
    parsed = parseShell(source);
  } catch (error) {
    throw new Error(`${loc}: failed to parse shell script: ${c.errorMessage(error)}`, {
      cause: error,
    });
  }
  if (parsed.errors !== undefined && parsed.errors.length > 0) {
    throw new Error(`${loc}: shell parse error: ${parsed.errors[0]?.message ?? "invalid"}`);
  }
  return parsed;
}

const loopNodes = new Set(["For", "ArithmeticFor", "While", "Select"]);
const subshellNodes = new Set([
  "Subshell",
  "CommandExpansion",
  "ProcessSubstitution",
  "ArithmeticCommandExpansion",
  "Coproc",
]);
const isBranched = (/** @type {Value | undefined} */ v) => typeof v === "object" && "prefix" in v;
/** @param {Value | undefined} a @param {Value | undefined} b */
const sameValue = (a, b) =>
  a === b || (isBranched(a) && isBranched(b) && a.prefix === b.prefix && a.platform === b.platform);
/** @param {Values} a @param {Values} b */
const sameValues = (a, b) => a.size === b.size && [...a].every(([k, v]) => sameValue(v, b.get(k)));

/** @param {string} script @param {Values} env @param {string} loc */
function checkHomeCommands(script, env, loc) {
  const stepEnv = new Map(env);
  let values = new Map(env);
  let visits = 0;
  const maxVisits = 50_000;
  /** @type {Map<string, Value | undefined> | undefined} */
  let locals;
  /** @param {SyntaxNode} branch @param {boolean} [isolated] */
  function branchValues(branch, isolated = false) {
    const before = values;
    const savedLocals = locals;
    values = new Map(before);
    if (isolated && locals !== undefined) {
      locals = new Map(locals);
    }
    visit(branch);
    const after = values;
    values = before;
    locals = savedLocals;
    return after;
  }

  /** @param {Values[]} branches */
  function mergeValues(branches) {
    values = new Map();
    for (const name of new Set(branches.flatMap((branch) => [...branch.keys()]))) {
      const vals = branches.map((branch) => branch.get(name));
      const [first] = vals;
      if (first !== undefined && vals.every((val) => val === first)) {
        values.set(name, first);
      } else {
        const hasPlatform = vals.some((v) => v !== undefined && isPlatformFlag(shellArgument(v)));
        values.set(name, branchedValue("", hasPlatform));
      }
    }
  }

  /** @param {Case["items"]} items @param {string[][]} patterns @param {string} arm64 */
  function visitMatchingCase(items, patterns, arm64) {
    let fallthrough = false;
    let matched = false;
    for (const [i, item] of items.entries()) {
      if (!fallthrough && patterns[i]?.some((p) => path.matchesGlob(arm64, p)) !== true) {
        continue;
      }
      matched = true;
      visit(item.body);
      fallthrough = item.terminator === ";&";
      if (!fallthrough && item.terminator !== ";;&") {
        break;
      }
    }
    return matched;
  }

  /** @param {Case} node */
  function visitCase(node) {
    const selector = archOperand(node.word, values, stepEnv);
    const patterns = node.items.map((item) => item.pattern.map(caseGlobPattern));
    if (
      typeof selector === "object" &&
      !patterns.flat().some((p) => /\[:[a-z]+:\]/.test(p)) &&
      visitMatchingCase(node.items, patterns, selector.arm64)
    ) {
      return;
    }
    // Still check architecture cases that failed to provide an ARM arm.
    const before = values;
    let retest = before;
    /** @type {Values | undefined} */
    let fallthrough;
    const exits = [];
    for (const item of node.items) {
      mergeValues(fallthrough === undefined ? [retest] : [retest, fallthrough]);
      visit(item.body);
      fallthrough = item.terminator === ";&" ? values : undefined;
      if (fallthrough === undefined) {
        exits.push(values);
      }
      if (item.terminator === ";;&") {
        mergeValues([retest, values]);
        retest = values;
      }
    }
    if (fallthrough !== undefined) {
      exits.push(fallthrough);
    }
    mergeValues(patterns.some((group) => group.includes("*")) ? exits : [...exits, before]);
  }

  /** @param {If} node */
  function visitIf(node) {
    const branches = [];
    for (const clause of [node, ...node.elif]) {
      visit(clause.clause);
      const [statement] = clause.clause.commands;
      const target =
        (node.else === undefined && node.elif.length === 0) ||
        clause.clause.commands.length !== 1 ||
        statement?.background === true ||
        statement === undefined ||
        statement.command.type === "AndOr"
          ? undefined
          : architectureTest(statement.command, values, stepEnv);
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
  }

  /** @param {import("unbash").AndOr} node */
  function visitAndOr(node) {
    /** @type {boolean | undefined} */
    let status;
    for (const [i, command] of node.commands.entries()) {
      const required = node.operators[i - 1] === "&&";
      if (status !== undefined && status !== required) {
        continue;
      }
      const conditional = i > 0 && status === undefined;
      if (conditional) {
        mergeValues([values, branchValues(command)]);
      } else {
        visit(command);
      }
      const result = architectureTest(command, values, stepEnv);
      status = conditional && result === required ? undefined : result;
    }
  }

  /** @param {Command} node */
  function checkCommand(node) {
    const name = path.basename(node.name?.value ?? "");
    if (!commandNames.has(name)) {
      return;
    }
    const invocation = unwrapExecution(
      name,
      node.args.map((arg) =>
        arg.type === "Word" ? shellArgument(expandWord(arg, values, stepEnv)) : arg.text,
      ),
    );
    if (invocation === undefined) {
      return;
    }
    const { command, args } = invocation;
    const download =
      (command === "curl" || command === "wget") && hasX86DownloadTarget(command, args);
    if (download || (command === "docker" && selectsAmd64Platform(args))) {
      throw new Error(
        `${loc}: home-linux-isolated can run on ARM64. Select the ${download ? "download" : "Docker platform"} by architecture or pin X64 in runs-on.`,
      );
    }
  }

  /** @param {Command} node @param {string} name */
  function visitCommand(node, name) {
    checkCommand(node);
    const prints = node.args.some((arg) => arg.type === "Word" && /^-[A-Za-z]*p/.test(arg.value));
    const declarations =
      !prints && ["export", "readonly", "declare", "typeset", "local"].includes(name)
        ? node.args
        : [];
    const local =
      name === "local" ||
      (["declare", "typeset"].includes(name) &&
        !declarations.some((arg) => arg.type === "Word" && /^-[A-Za-z]*g/.test(arg.value)));
    forEachChild(node, (child) => {
      if (child.type === "Assignment" && !declarations.includes(child)) {
        forEachChild(child, visit);
        return;
      }
      if (
        local &&
        locals !== undefined &&
        (child.type === "Assignment" || child.type === "Word") &&
        declarations.includes(child)
      ) {
        const key = child.type === "Assignment" ? child.name : child.value;
        if (variableName.test(key) && !locals.has(key)) {
          locals.set(key, values.get(key));
          if (child.type === "Word") {
            values.delete(key);
          }
          visitSimple(child, "");
          return;
        }
      }
      visit(child);
    });
  }

  /** @param {import("unbash").Function} node */
  function visitFunction(node) {
    const outer = locals;
    locals = new Map();
    visit(node.body);
    for (const [name, value] of locals) {
      if (value === undefined) {
        values.delete(name);
      } else {
        values.set(name, value);
      }
    }
    locals = outer;
  }

  /** @param {SyntaxNode} node @param {Value} [appendBase] */
  function visitSimple(node, appendBase) {
    if (node.type === "Command" && node.name !== undefined) {
      visitCommand(node, node.name.value);
      return;
    }
    if (node.type === "Assignment" && node.index === undefined && node.value.type === "Word") {
      const value = expandWord(node.value, values, stepEnv);
      values.set(
        node.name,
        node.append === true
          ? appendValue(appendBase ?? values.get(node.name) ?? "", value)
          : value,
      );
    }
    forEachChild(node, visit);
  }

  /** @param {SyntaxNode} node */
  function visitLoop(node) {
    forEachChild(node, (child) => {
      if ("body" in node && child === node.body) {
        const before = values;
        const firstPass = branchValues(child);
        mergeValues([before, firstPass]);
        if (!sameValues(before, values)) {
          mergeValues([before, firstPass, branchValues(child)]);
        }
      } else {
        visit(child);
      }
    });
  }

  /** @param {SyntaxNode} node */
  function visit(node) {
    visits += 1;
    if (visits > maxVisits) {
      throw new Error(`${loc}: shell analysis exceeded ${maxVisits} AST visits`);
    }
    if (node.type === "If") {
      visitIf(node);
    } else if (node.type === "Case") {
      visitCase(node);
    } else if (node.type === "AndOr") {
      visitAndOr(node);
    } else if (node.type === "Function") {
      visitFunction(node);
    } else if (
      subshellNodes.has(node.type) ||
      (node.type === "Pipeline" && node.commands.length > 1)
    ) {
      forEachChild(node, (child) => branchValues(child, true));
    } else if (loopNodes.has(node.type)) {
      visitLoop(node);
    } else {
      visitSimple(node);
    }
  }

  visit(parseShellChecked(shellSource(script, loc), loc));
}

/** @param {string} uses @param {Values} env @param {string} loc @param {Set<string>} visited @param {ReadYamlRecord} yaml */
function checkLocalAction(uses, env, loc, visited, yaml) {
  const dir = path.resolve(uses);
  const rel = path.relative("", dir);
  if (
    !uses.startsWith("./") ||
    rel === ".." ||
    rel.startsWith(`..${path.sep}`) ||
    path.isAbsolute(rel)
  ) {
    return;
  }
  const found = ["action.yml", "action.yaml"].map((n) => path.resolve(dir, n)).find(fs.existsSync);
  const actionFile = found === undefined ? undefined : path.relative("", found);
  if (actionFile === undefined || visited.has(actionFile)) {
    return;
  }
  const runs = c.readRecord(yaml(actionFile).runs, `${actionFile}: missing runs`);
  if (runs.using === "composite") {
    checkStepsArchitecture(
      readRecords(runs.steps, `${actionFile}: runs.steps`),
      env,
      `${loc} -> ${actionFile}`,
      "",
      new Set(visited).add(actionFile),
      yaml,
    );
  }
}

/** @param {unknown} env @param {Values} [baseEnv] */
function envToValues(env, baseEnv = new Map()) {
  const result = new Map(baseEnv);
  if (!c.isRecord(env)) {
    return result;
  }
  for (const [key, raw] of Object.entries(env)) {
    if (typeof raw !== "string") {
      result.delete(key);
      continue;
    }
    /** @type {Value} */
    let value = "";
    let start = 0;
    for (const match of raw.matchAll(workflowExpression)) {
      const [text, context, name] = match;
      const replacement = context === undefined ? "EXPRESSION" : runnerArchitecture;
      const expanded = name === undefined ? replacement : (baseEnv.get(name) ?? "");
      value = appendValue(appendValue(value, raw.slice(start, match.index)), expanded);
      start = match.index + text.length;
    }
    result.set(key, appendValue(value, raw.slice(start)));
  }
  return result;
}

/** @param {readonly Record<string, unknown>[]} steps @param {Values} baseEnv @param {string} parentLoc @param {string} defaultShell @param {Set<string>} visited @param {ReadYamlRecord} yaml */
function checkStepsArchitecture(steps, baseEnv, parentLoc, defaultShell, visited, yaml) {
  for (const [i, step] of steps.entries()) {
    if (typeof step.if === "string" && isX64StepGuard(step.if)) {
      continue;
    }
    const loc = `${parentLoc} step ${i + 1}`;
    if (typeof step.run === "string") {
      const shell = typeof step.shell === "string" ? stepShellName(step.shell) : defaultShell;
      if (shell === "bash" || shell === "sh") {
        checkHomeCommands(step.run, envToValues(step.env, baseEnv), loc);
      }
    } else if (typeof step.uses === "string") {
      checkLocalAction(step.uses, envToValues(step.env, baseEnv), loc, visited, yaml);
    }
  }
}

/** @param {Record<string, unknown>} config */
const defaultRunShell = ({ defaults }) =>
  c.isRecord(defaults) && c.isRecord(defaults.run) && typeof defaults.run.shell === "string"
    ? stepShellName(defaults.run.shell)
    : undefined;

/** @param {string} file @param {ReadYamlRecord} yaml */
function checkRunnerArchitecture(file, yaml) {
  const workflow = yaml(file);
  for (const [id, job] of Object.entries(c.readRecord(workflow.jobs, `${file}: missing jobs`))) {
    const jobLoc = `${file}: ${id}`;
    if (!c.isRecord(job) || !neutralHomeRunner(job["runs-on"], jobLoc)) {
      continue;
    }
    const env = envToValues(
      Object.fromEntries([workflow.env, job.env].filter(c.isRecord).flatMap(Object.entries)),
    );
    const shell = defaultRunShell(job) ?? defaultRunShell(workflow) ?? "bash";
    checkStepsArchitecture(
      readRecords(job.steps, `${jobLoc}: steps`),
      env,
      jobLoc,
      shell,
      new Set(),
      yaml,
    );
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
    c.isRecord(concurrency) &&
    concurrency.queue === "max" &&
    (concurrency["cancel-in-progress"] ?? false) === false &&
    !Object.values(c.readRecord(jobs, `${file}: missing jobs`)).some(
      (j) => c.isRecord(j) && c.isRecord(j.concurrency) && "queue" in j.concurrency,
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
  const actions = files.filter((p) => /(?:^|\/)action\.ya?ml$/.test(p));
  /** @type {((o: Reporter) => Promise<unknown>)[]} */
  const tasks = actions.map((f) => (o) => checkComposite(f, o, yaml));
  if (scripts.length > 0) {
    tasks.push((o) => run(o, shellcheck, ["--", ...scripts]));
  }
  const workflows = files.filter((f) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(f));
  const checkWorkflow = (/** @type {string} */ file) => async (/** @type {Reporter} */ o) => {
    try {
      checkRunnerArchitecture(file, yaml);
      return true;
    } catch (error) {
      o.errorLine(c.errorMessage(error));
      return false;
    }
  };
  tasks.push(...workflows.map(checkWorkflow));
  if (workflows.length > 0) {
    tasks.push(async (o) => {
      await run(o, shellcheck, ["--version"]);
      const base = [
        "-shellcheck",
        shellcheck,
        "-ignore",
        'property "workflow_(sha|repository)" is not defined',
      ];
      const queued = workflows.filter((file) => validatedQueue(file, yaml));
      const strict = workflows.filter((f) => !queued.includes(f));
      /** @param {string[]} list @param {string[]} [extra] */
      const lint = (list, extra = []) =>
        list.length > 0 ? run(o, actionlint, [...base, ...extra, ...list]) : Promise.resolve();
      await lint(strict);
      await lint(queued, ["-ignore", 'unexpected key "queue" for "concurrency" section']);
    });
  }
  const results = await c.concurrently(report, tasks);
  if (results.includes(false)) {
    throw new Error("Workflow architecture checks failed");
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
    await c.concurrently(report, [
      (o) => run(o, "cargo", ["fmt", "--all", "--check"], { cwd, env }),
      (o) => run(o, "cargo", clippy, { cwd, env, timeout: RUST_CLIPPY_TIMEOUT_MS }),
    ]);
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
    (r) => checkShell(scope.files, r),
    async (r) => {
      quality.passed = await checkQuality(scope, "all", r);
    },
    (r) => checkRust(scope.files, r),
  ];
  const python = scope.files.filter((f) => /\.pyi?$/.test(f));
  if (python.length > 0) {
    tasks.push((r) =>
      c.concurrently(r, [
        (o) => run(o, ruff, ["check", "--", ...python]),
        (o) => run(o, ruff, ["format", "--check", "--", ...python]),
      ]),
    );
  }
  try {
    await c.concurrently(c.consoleReporter, tasks);
  } catch (e) {
    process.stderr.write(`${c.errorMessage(e)}\n`);
    process.exitCode = 1;
  }
  if (!quality.passed) {
    process.exitCode = 1;
  }
}

if (import.meta.main) {
  await main(process.argv.slice(2));
}
