import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { forEachChild, parse as parseShell } from "unbash";
import { parse } from "yaml";
import { checkQuality, inventory } from "./check-quality.mjs";
import * as c from "./common.mjs";

/** @import { Reporter } from "./common.mjs" */
/** @import { Case, Command, CompoundList, If, SyntaxNode, Word, WordPart } from "unbash" */

// Static configuration jobs normally complete in about one minute.
export const DEFAULT_COMMAND_TIMEOUT_MS = 300_000;
// Rust CI takes about 4–7 minutes; leave 5 minutes in the baseline job for setup and reporting.
export const RUST_CLIPPY_TIMEOUT_MS = 1_200_000;
const usage =
  "Usage: node scripts/check-baseline.mjs\n\nOptions:\n  -h, --help  Show this help message\n";
const errMsg = (/** @type {unknown} */ e) => (e instanceof Error ? e.message : String(e));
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
    throw res.error;
  }
  if (res.status !== 0) {
    throw new Error(`${cmd} exited ${String(res.status)} (${res.signal ?? "no signal"})`);
  }
  return res.stdout;
}

/** @param {string} file */
function parseYamlRecord(file) {
  try {
    return c.readRecord(parse(fs.readFileSync(file, "utf8")), `${file}: expected a YAML mapping`);
  } catch (error) {
    if (error instanceof assert.AssertionError) {
      throw error;
    }
    throw new Error(`${file}: invalid YAML: ${errMsg(error)}`, { cause: error });
  }
}

/** @param {unknown} value @param {string} loc */
const readRecords = (value, loc) =>
  c
    .readArray(value, `${loc}: expected a list`)
    .map((item, i) => c.readRecord(item, `${loc} step ${i + 1}: expected a mapping`));

/** @param {string} file @param {Reporter} report */
async function checkComposite(file, report) {
  const runs = c.readRecord(parseYamlRecord(file).runs, `${file}: missing runs`);
  if (runs.using !== "composite") {
    return;
  }
  for (const [i, step] of readRecords(runs.steps, `${file}: runs.steps`).entries()) {
    if (step.run === undefined) {
      continue;
    }
    const loc = `${file}: step ${i + 1}`;
    const shell = c.string(step.shell, `${loc}: missing step shell`).trim().split(/\s+/)[0];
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

/** @param {string} list @param {string} loc */
function parseRunnerJson(list, loc) {
  try {
    return /** @type {unknown} */ (JSON.parse(list));
  } catch (e) {
    throw new Error(`${loc}: invalid runs-on fromJSON expression: ${errMsg(e)}`, { cause: e });
  }
}

/** @param {unknown} runsOn @param {string} loc @returns {boolean} */
function neutralHomeRunner(runsOn, loc) {
  const labels = c.isRecord(runsOn) ? runsOn.labels : runsOn;
  if (typeof labels === "string") {
    return [...labels.matchAll(/fromJSON\(\s*'(\[[^']*\])'\s*\)/gi)].some(
      ([, list]) => list !== undefined && neutralHomeRunner(parseRunnerJson(list, loc), loc),
    );
  }
  if (!Array.isArray(labels)) {
    return false;
  }
  const names = new Set(labels.filter(c.present).map((l) => l.toLowerCase()));
  const req = ["self-hosted", "linux", "home-linux-isolated"];
  return req.every((l) => names.has(l)) && !names.has("x64") && !names.has("arm64");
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
  if (start > 0) {
    conjuncts.push(text.slice(start));
  }
  return conjuncts;
}

/** @param {string} text */
const shellSource = (text) =>
  text
    .replaceAll(/\$\{\{\s*runner\.arch\s*\}\}/gi, "${RUNNER_ARCH}")
    .replaceAll(/\$\{\{\s*env\.(\w+)\s*\}\}/gi, "$${$1}")
    .replaceAll(/\$\{\{.*?\}\}/gs, "EXPRESSION");

// curl -O takes no value, unlike wget -O. A short option's value may be attached.
const longDownloadOpt =
  /^--(?:header|referer|user-agent|data(?:-[\w-]+)?|output(?:-document|-file)?|post-data|body-data|cookie|proxy|request|form|json|url-query|proxy-header|write-out|dump-header|upload-file)$/;

/** @param {string} cmd @param {string} opt */
const takesDownloadOpt = (cmd, opt) =>
  opt.startsWith("--")
    ? longDownloadOpt.test(opt)
    : opt.search(cmd === "curl" ? /[AbcCdDeEFHhKmoPQrTtuUwXxyYz]/ : /[aABDeilnoOPQRtTUwX]/) ===
      opt.length - 1;

/** @param {string} cmd @param {readonly Set<string>[]} args */
function* downloadTargets(cmd, args) {
  let options = true;
  let skip = false;
  for (const values of args) {
    if (skip) {
      skip = false;
      continue;
    }
    for (const arg of values) {
      const urlOpt = options ? /^--(expand-)?url=(.*)$/.exec(arg) : null;
      if (!options || !arg.startsWith("-")) {
        yield arg;
      } else if (urlOpt?.[2] !== undefined && (urlOpt[1] === undefined || cmd === "curl")) {
        yield urlOpt[2];
      }
    }
    // Only a definite flag affects how the following arguments are read.
    const single = onlyValue(values);
    if (options && single?.startsWith("-") === true) {
      options = single !== "--";
      skip = options && takesDownloadOpt(cmd, single);
    }
  }
}

/** @typedef {{ readonly type: "literal", readonly value: string }} Literal */
/** @typedef {{ readonly type: "concat", readonly parts: readonly Expr[] }} Concatenation */
/** @typedef {{ readonly type: "choice", readonly options: readonly [Expr, ...Expr[]] }} Choice */
/** @typedef {{ readonly type: "fallback", readonly expr: Expr, readonly fallback: string }} Fallback */
/** @typedef {Literal | Concatenation | Choice | Fallback} Expr */
/** @typedef {Map<string, Expr>} Values */
/** @param {Set<string>} words */
const onlyValue = (words) => (words.size === 1 ? words.values().next().value : undefined);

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
  if (operation.type === "Default" && operation.operator === ":-") {
    return { name, fallback: operation.operand.value };
  }
  return;
}

/** @param {string} value @returns {Literal} */
const literal = (value) => ({ type: "literal", value });
const empty = literal("");

/** @param {readonly (Expr | string)[]} parts @returns {Expr} */
function concat(parts) {
  /** @type {Expr[]} */
  const joined = [];
  let text = "";
  for (const part of parts) {
    if (typeof part === "string") {
      text += part;
    } else if (part.type !== "literal" || part.value !== "") {
      if (text !== "") {
        joined.push(literal(text));
        text = "";
      }
      // Normalize source text here, but keep previously bound expressions shared.
      // Flattening a reference would copy its parts each time it appears in an assignment.
      joined.push(part);
    }
  }
  if (text !== "") {
    joined.push(literal(text));
  }
  const [first] = joined;
  return joined.length < 2 ? (first ?? empty) : { type: "concat", parts: joined };
}

/** @param {readonly Expr[]} options @returns {Expr} */
function choice(options) {
  /** @type {Set<Expr | string>} */
  const seen = new Set();
  const [first, ...rest] = options.filter((expr) => {
    const key = expr.type === "literal" ? expr.value : expr;
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
  if (first === undefined) {
    return empty;
  }
  return rest.length === 0 ? first : { type: "choice", options: [first, ...rest] };
}

/** @param {Expr} expr @param {string} text @returns {Expr} */
function fallback(expr, text) {
  if (expr.type === "literal") {
    return expr.value === "" ? literal(text) : expr;
  }
  return { type: "fallback", expr, fallback: text };
}

/** @param {Word} word @param {Values} values */
function wordExpr(word, values) {
  const parts = word.parts?.flatMap(
    /** @returns {readonly WordPart[]} */
    (part) => (part.type === "DoubleQuoted" || part.type === "LocaleString" ? part.parts : [part]),
  );
  if (parts === undefined) {
    return literal(word.value);
  }
  return concat(
    parts.map((part) => {
      const ref = variableReference(part);
      if (ref === undefined) {
        return "value" in part ? part.value : part.text;
      }
      const expr = values.get(ref.name);
      if (expr === undefined) {
        return ref.fallback ?? part.text;
      }
      return ref.fallback === undefined ? expr : fallback(expr, ref.fallback);
    }),
  );
}

/** @param {Expr} expr @param {Map<Choice, number>} overrides @param {Map<Expr, string>} memo @returns {string} */
function render(expr, overrides, memo) {
  const cached = memo.get(expr);
  if (cached !== undefined) {
    return cached;
  }
  let result;
  switch (expr.type) {
    case "literal":
      result = expr.value;
      break;
    case "concat":
      result = expr.parts.map((part) => render(part, overrides, memo)).join("");
      break;
    case "choice":
      result = render(expr.options[overrides.get(expr) ?? 0] ?? expr.options[0], overrides, memo);
      break;
    case "fallback": {
      const value = render(expr.expr, overrides, memo);
      result = value === "" ? expr.fallback : value;
      break;
    }
  }
  memo.set(expr, result);
  return result;
}

/** @param {Expr} root */
function expandExpr(root) {
  /** @type {Map<Choice, number>} */
  const overrides = new Map();
  const renderRoot = () => render(root, overrides, new Map());
  const expanded = new Set([renderRoot()]);
  /** @type {Set<Expr>} */
  const seen = new Set();
  /** @param {Expr} expr */
  function collect(expr) {
    if (seen.has(expr)) {
      return;
    }
    seen.add(expr);
    if (expr.type === "choice") {
      // Keep the path to this choice active while visiting its alternatives, including
      // choices reachable only through a non-default arm. Never revisit a shared node.
      for (const [index, option] of expr.options.entries()) {
        overrides.set(expr, index);
        if (index !== 0) {
          expanded.add(renderRoot());
        }
        collect(option);
      }
      overrides.delete(expr);
    } else if (expr.type === "concat") {
      expr.parts.forEach(collect);
    } else if (expr.type === "fallback") {
      collect(expr.expr);
    }
  }
  collect(root);
  return expanded;
}

/** @param {Word} word @param {Values} values */
const expandWord = (word, values) => expandExpr(wordExpr(word, values));

/** @param {string} text */
const escapeGlob = (text) => text.replaceAll(/[*?[\]{}()!]/g, (ch) => `[${ch}]`);

/** @param {Word} word */
function caseGlobPattern(word) {
  return (
    word.parts
      ?.map((p) => {
        if (p.type === "Glob") {
          return p.text;
        }
        if (p.type === "DoubleQuoted" || p.type === "LocaleString") {
          return escapeGlob(
            p.parts.map((ch) => (ch.type === "Literal" ? ch.value : ch.text)).join(""),
          );
        }
        return escapeGlob("value" in p ? p.value : p.text);
      })
      .join("") ?? escapeGlob(word.value)
  );
}

const probe =
  /^(?:\$\(\s*(?:uname\s+-m|dpkg\s+--print-architecture)\s*\)|\$RUNNER_ARCH|\$\{RUNNER_ARCH\})$/;
const x86UrlPattern =
  /^https?:\/\/[^/\s"'?#]+[/?#][^\s"']*(?<![a-z0-9])(?:x86_64|x86-64|amd64|x64)(?![a-z0-9])/i;
/** @param {string} selector */
function arm64For(selector) {
  if (selector.includes("RUNNER_ARCH")) {
    return "ARM64";
  }
  return selector.includes("uname") ? "aarch64" : "arm64";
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

/** @param {CompoundList} clause */
function testComparison(clause) {
  const [statement] = clause.commands;
  if (clause.commands.length !== 1 || statement === undefined || statement.background === true) {
    return;
  }
  let { command } = statement;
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
  if (expression.type === "TestBinary") {
    const { left, operator, right } = expression;
    return { left, operator, right, negations };
  }
  return;
}

/** @param {Word} word @param {Values} values */
function archOperand(word, values) {
  if (word.parts?.some((part) => part.type === "Glob") === true) {
    return;
  }
  const value = onlyValue(expandWord(word, values));
  if (
    value !== undefined &&
    probe.test(value) &&
    word.parts?.every((part) => part.type === "SingleQuoted") === true
  ) {
    return;
  }
  return value;
}

/** @param {CompoundList} clause @param {Values} values */
function architectureTest(clause, values) {
  const comparison = testComparison(clause);
  if (comparison === undefined || !["=", "==", "!="].includes(comparison.operator)) {
    return;
  }
  const { left, right, operator, negations } = comparison;
  const a = archOperand(left, values);
  const b = archOperand(right, values);
  if (a === undefined || b === undefined) {
    return;
  }
  const [selector, architecture] = probe.test(a) ? [a, b] : [b, a];
  if (!probe.test(selector) || !/^[A-Za-z0-9._-]+$/.test(architecture)) {
    return;
  }
  return (
    (arm64For(selector) === architecture) !== ((negations + Number(operator === "!=")) % 2 === 1)
  );
}

const sudoOptWithVal =
  /^-(?:[^-ugCDhprtTU]*[ugCDhprtTU]|-(?:user|group|close-from|chdir|host|prompt|role|type|command-timeout|other-user))$/;
const envOptWithVal =
  /^-(?:[^-uC]*[uC]|-(?:unset|chdir|block-signal|default-signal|ignore-signal|argv0))$/;

/** @param {string} wrapper @param {Set<string>[]} args */
function stripWrapper(wrapper, args) {
  const takesValue = wrapper === "sudo" ? sudoOptWithVal : envOptWithVal;
  while (args[0] !== undefined) {
    const opt = onlyValue(args[0]) ?? "";
    if (!opt.startsWith("-")) {
      break;
    }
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
    while (args[0] !== undefined && /^[A-Za-z_]\w*=/.test(onlyValue(args[0]) ?? "")) {
      args.shift();
    }
  }
  return true;
}

/** @param {string} name @param {Set<string>[]} args */
function unwrapExecution(name, args) {
  let command = name;
  while (command === "sudo" || command === "env" || command === "command") {
    if (!stripWrapper(command, args)) {
      return;
    }
    const next = args.shift();
    command = next === undefined ? "" : path.basename(onlyValue(next) ?? "");
  }
  return { command, args };
}

/** @param {string} source @param {string} loc */
function parseShellChecked(source, loc) {
  let parsed;
  try {
    parsed = parseShell(source);
  } catch (error) {
    throw new Error(`${loc}: failed to parse shell script: ${errMsg(error)}`, { cause: error });
  }
  if (parsed.errors !== undefined && parsed.errors.length > 0) {
    throw new Error(`${loc}: shell parse error: ${parsed.errors[0]?.message ?? "invalid"}`);
  }
  return parsed;
}

/** @param {string} script @param {Values} env @param {string} loc */
function checkHomeCommands(script, env, loc) {
  const source = shellSource(script);
  let values = env;
  /** @param {CompoundList} branch */
  function branchValues(branch) {
    const before = values;
    values = new Map(before);
    visit(branch);
    const after = values;
    values = before;
    return after;
  }

  /** @param {Values[]} branches */
  function mergeValues(branches) {
    values = new Map();
    for (const name of new Set(branches.flatMap((branch) => [...branch.keys()]))) {
      values.set(name, choice(branches.map((branch) => branch.get(name) ?? empty)));
    }
  }

  /** @param {Case} node */
  function visitCase(node) {
    const selector = onlyValue(expandWord(node.word, values));
    const patterns = node.items.map((item) => item.pattern.map(caseGlobPattern));
    if (selector !== undefined && probe.test(selector)) {
      const arm = arm64For(selector);
      const index = patterns.findIndex((group) => group.some((p) => path.matchesGlob(arm, p)));
      const branch = node.items[index];
      if (branch !== undefined) {
        visit(branch.body);
        return;
      }
      // Still check architecture cases that failed to provide an ARM arm.
    }
    mergeValues([
      ...node.items.map((item) => branchValues(item.body)),
      ...(patterns.some((group) => group.includes("*")) ? [] : [values]),
    ]);
  }

  /** @param {If} node */
  function visitIf(node) {
    const branches = [];
    for (const clause of [node, ...node.elif]) {
      visit(clause.clause);
      const target =
        node.else === undefined && node.elif.length === 0
          ? undefined
          : architectureTest(clause.clause, values);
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

  /** @param {Command} node */
  function checkCommand(node) {
    const name = path.basename(node.name?.value ?? "");
    if (!["curl", "wget", "docker", "sudo", "env", "command"].includes(name)) {
      return;
    }
    const invocation = unwrapExecution(
      name,
      node.args.map((arg) => (arg.type === "Word" ? expandWord(arg, values) : new Set([arg.text]))),
    );
    if (invocation === undefined) {
      return;
    }
    const { command, args } = invocation;
    const download =
      (command === "curl" || command === "wget") &&
      [...downloadTargets(command, args)].some((url) => x86UrlPattern.test(url));
    const end = args.findIndex((arg) => onlyValue(arg) === "--");
    const flags = end < 0 ? args : args.slice(0, end);
    const docker =
      command === "docker" &&
      flags.some(
        (arg, i) =>
          arg.has("--platform=linux/amd64") ||
          (arg.has("--platform") && flags[i + 1]?.has("linux/amd64") === true),
      );
    if (download || docker) {
      throw new Error(
        `${loc}: home-linux-isolated can run on ARM64. Select the ${download ? "download" : "Docker platform"} by architecture or pin X64 in runs-on.`,
      );
    }
  }

  /** @param {SyntaxNode} node */
  function visit(node) {
    if (node.type === "If") {
      visitIf(node);
    } else if (node.type === "Case") {
      visitCase(node);
    } else if (node.type === "Command" && node.name !== undefined) {
      checkCommand(node);
      const declarations = ["export", "readonly"].includes(node.name.value) ? node.args : [];
      forEachChild(node, (child) =>
        child.type === "Assignment" && !declarations.includes(child)
          ? forEachChild(child, visit)
          : visit(child),
      );
    } else {
      if (
        node.type === "Assignment" &&
        node.append !== true &&
        node.index === undefined &&
        node.value.type === "Word"
      ) {
        values.set(node.name, wordExpr(node.value, values));
      }
      forEachChild(node, visit);
    }
  }

  visit(parseShellChecked(source, loc));
}

/** @param {string} uses @param {Map<string, unknown>} env @param {string} loc @param {Set<string>} visited */
function checkLocalAction(uses, env, loc, visited) {
  const dir = path.resolve(uses);
  const rel = path.relative("", dir);
  const outside = rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
  if (!uses.startsWith("./") || outside) {
    return;
  }
  const found = ["action.yml", "action.yaml"].map((n) => path.resolve(dir, n)).find(fs.existsSync);
  const actionFile = found === undefined ? undefined : path.relative("", found);
  if (actionFile === undefined || visited.has(actionFile)) {
    return;
  }
  const runs = c.readRecord(parseYamlRecord(actionFile).runs, `${actionFile}: missing runs`);
  if (runs.using === "composite") {
    const steps = readRecords(runs.steps, `${actionFile}: runs.steps`);
    checkStepsArchitecture(
      steps,
      env,
      `${loc} -> ${actionFile}`,
      true,
      new Set(visited).add(actionFile),
    );
  }
}

/** @param {Map<string, unknown>} env */
function envToValues(env) {
  const pairs = [...env].filter((e) => typeof e[1] === "string");
  return new Map(pairs.map(([k, v]) => [k, literal(shellSource(String(v)))]));
}

/** @param {readonly Record<string, unknown>[]} steps @param {Map<string, unknown>} baseEnv @param {string} parentLoc @param {boolean} requireBash @param {Set<string>} visited */
function checkStepsArchitecture(steps, baseEnv, parentLoc, requireBash, visited) {
  for (const [i, step] of steps.entries()) {
    if (typeof step.if === "string" && isX64StepGuard(step.if)) {
      continue;
    }
    const env = new Map([...baseEnv, ...(c.isRecord(step.env) ? Object.entries(step.env) : [])]);
    const loc = `${parentLoc} step ${i + 1}`;
    if (typeof step.run === "string") {
      const shell = typeof step.shell === "string" ? step.shell.trim().split(/\s+/)[0] : undefined;
      if (!requireBash || shell === "bash" || shell === "sh") {
        checkHomeCommands(step.run, envToValues(env), loc);
      }
    } else if (typeof step.uses === "string") {
      checkLocalAction(step.uses, env, loc, visited);
    }
  }
}

/** @param {string} file */
function checkRunnerArchitecture(file) {
  const workflow = parseYamlRecord(file);
  for (const [id, job] of Object.entries(c.readRecord(workflow.jobs, `${file}: missing jobs`))) {
    const jobLoc = `${file}: ${id}`;
    if (!c.isRecord(job) || !neutralHomeRunner(job["runs-on"], jobLoc)) {
      continue;
    }
    const env = new Map([workflow.env, job.env].filter(c.isRecord).flatMap(Object.entries));
    const steps = readRecords(job.steps, `${jobLoc}: steps`);
    checkStepsArchitecture(steps, env, jobLoc, false, new Set());
  }
}

// actionlint 1.7.12 cannot validate queue: https://github.com/rhysd/actionlint/issues/657
/** @param {string} file */
function validatedQueue(file) {
  if (file !== ".github/workflows/npm-version.yml" && file !== ".github/workflows/pi-canary.yml") {
    return false;
  }
  const { concurrency, jobs } = parseYamlRecord(file);
  const ok =
    c.isRecord(concurrency) &&
    concurrency.queue === "max" &&
    (concurrency["cancel-in-progress"] ?? false) === false;
  const list = Object.values(c.readRecord(jobs, `${file}: missing jobs`));
  return (
    ok && !list.some((j) => c.isRecord(j) && c.isRecord(j.concurrency) && "queue" in j.concurrency)
  );
}

/** @param {readonly string[]} files @param {Reporter} report */
async function checkShell(files, report) {
  const scripts = files.filter(shellScript);
  const actions = files.filter((p) => /(?:^|\/)action\.ya?ml$/.test(p));
  /** @type {((o: Reporter) => Promise<unknown>)[]} */
  const tasks = actions.map((f) => (o) => checkComposite(f, o));
  if (scripts.length > 0) {
    tasks.push((o) => run(o, shellcheck, ["--", ...scripts]));
  }
  const workflows = files.filter((f) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(f));
  if (workflows.length > 0) {
    tasks.push(async (o) => {
      workflows.forEach(checkRunnerArchitecture);
      await run(o, shellcheck, ["--version"]);
      const ignoreWf = 'property "workflow_(sha|repository)" is not defined';
      const base = ["-shellcheck", shellcheck, "-ignore", ignoreWf];
      const queued = workflows.filter(validatedQueue);
      const strict = workflows.filter((f) => !queued.includes(f));
      if (strict.length > 0) {
        await run(o, actionlint, [...base, ...strict]);
      }
      if (queued.length > 0) {
        const q = ["-ignore", 'unexpected key "queue" for "concurrency" section'];
        await run(o, actionlint, [...base, ...q, ...queued]);
      }
    });
  }
  await c.concurrently(report, tasks);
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
  if (args.length > 0) {
    if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
      process.stdout.write(usage);
    } else {
      const first = args[0] ?? "";
      const isFlag = first.startsWith("-");
      const detail = isFlag
        ? `Unknown option: ${first}`
        : `Unexpected arguments: ${args.join(" ")}`;
      process.stderr.write(`${detail}\n${usage}`);
      process.exitCode = 1;
    }
    return;
  }
  const scope = inventory(true);
  const url = "https://fitchhub.com/standards/agent-baseline.md";
  const urlRe = /https:\/\/fitchhub\.com\/standards\/agent-baseline\.md(?=$|[\s)>])/;
  const okLink = ["AGENTS.md", "AGENTS.override.md"].some(
    (f) => scope.files.includes(f) && fs.existsSync(f) && urlRe.test(fs.readFileSync(f, "utf8")),
  );
  assert.ok(okLink, `Link ${url} in AGENTS.md or AGENTS.override.md`);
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
    const py = (/** @type {string[]} */ a) => (/** @type {Reporter} */ o) =>
      run(o, ruff, [...a, "--", ...python]);
    tasks.push((r) => c.concurrently(r, [py(["check"]), py(["format", "--check"])]));
  }
  try {
    await c.concurrently(c.consoleReporter, tasks);
  } catch (e) {
    process.stderr.write(`${e instanceof Error ? (e.stack ?? e.message) : String(e)}\n`);
    process.exitCode = 1;
  }
  if (!quality.passed) {
    process.exitCode = 1;
  }
}

if (import.meta.main) {
  await main(process.argv.slice(2));
}
