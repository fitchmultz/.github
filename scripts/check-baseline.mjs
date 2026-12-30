import assert from "node:assert/strict";
import { closeSync, existsSync, lstatSync, openSync, readFileSync, readSync } from "node:fs";
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  matchesGlob,
  relative,
  resolve,
  sep,
} from "node:path";
import { forEachChild, parse as parseShell } from "unbash";
import { parse } from "yaml";
import { checkQuality, inventory } from "./check-quality.mjs";
import {
  concurrently,
  consoleReporter,
  isRecord,
  present,
  readArray,
  readRecord,
  spawnCapture,
  string,
} from "./common.mjs";

/** @import { Reporter } from "./common.mjs" */
/** @import { Assignment, Case, Command, CompoundList, Elif, If, SyntaxNode, Word, WordPart } from "unbash" */

const MAX_VALUES = 64;
const MAX_EXPANSION_PASSES = 8;
const MAX_INLINE_DEPTH = 6;
const RUST_CLIPPY_TIMEOUT_MS = 1_800_000;
const usage =
  "Usage: node scripts/check-baseline.mjs\n\nOptions:\n  -h, --help  Show this help message\n";

/** @param {string | undefined} value @param {string} fallback */
const toolCommand = (value, fallback) => {
  const trimmed = value?.trim() ?? "";
  return trimmed === "" ? fallback : trimmed;
};

const shellcheck = toolCommand(process.env.SHELLCHECK, "shellcheck");
const actionlint = toolCommand(process.env.ACTIONLINT, "actionlint");
const ruff = toolCommand(process.env.RUFF, "ruff");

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

/** @param {string} file */
function parseYamlRecord(file) {
  /** @type {unknown} */
  let parsed;
  try {
    parsed = parse(readFileSync(file, "utf8"));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`${file}: invalid YAML: ${message}`, { cause: error });
  }
  return readRecord(parsed, `${file}: expected a YAML mapping`);
}

/** @param {unknown} value @param {string} location */
const readRecords = (value, location) =>
  readArray(value, `${location}: expected a list`).map((item, index) =>
    readRecord(item, `${location} step ${index + 1}: expected a mapping`),
  );

/** @param {string} file @param {Reporter} report */
async function checkComposite(file, report) {
  const action = parseYamlRecord(file);
  const runs = readRecord(action.runs, `${file}: missing runs`);
  if (runs.using !== "composite") {
    return;
  }
  for (const [index, step] of readRecords(runs.steps, `${file}: runs.steps`).entries()) {
    if (step.run === undefined) {
      continue;
    }
    const loc = `${file}: step ${index + 1}`;
    const shell = string(step.shell, `${loc}: missing step shell`).trim().split(/\s+/)[0];
    if (shell === "bash" || shell === "sh") {
      report.log(loc);
      const input = string(step.run, `${loc}: invalid step run`).replaceAll(
        /\$\{\{.*?\}\}/gs,
        "EXPRESSION",
      );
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

/** @param {unknown} runsOn @param {string} location */
function neutralHomeRunner(runsOn, location) {
  const labels = isRecord(runsOn) ? runsOn.labels : runsOn;
  if (typeof labels === "string") {
    // Check each literal label set separately: a macOS ARM64 branch doesn't pin Linux.
    for (const [, list] of labels.matchAll(/fromJSON\(\s*'(\[[^']*\])'\s*\)/gi)) {
      if (list === undefined) {
        continue;
      }
      /** @type {unknown} */
      let parsed;
      try {
        parsed = JSON.parse(list);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`${location}: invalid runs-on fromJSON expression: ${message}`, {
          cause: error,
        });
      }
      if (neutralHomeRunner(parsed, location)) {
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

/** @param {string} text @param {number} index */
function skipSingleQuoted(text, index) {
  for (let cursor = index + 1; cursor < text.length; cursor += 1) {
    if (text[cursor] === "'") {
      if (text[cursor + 1] !== "'") {
        return cursor;
      }
      cursor += 1;
    }
  }
  return -1;
}

/**
 * Scans a GitHub expression at parenthesis depth 0.
 * Returns top-level `&&` parts and whether outer parens wrap the whole expression,
 * or undefined if syntax is unbalanced or a top-level `||` appears.
 * @param {string} expression
 * @returns {{ parts: string[], wrapped: boolean } | undefined}
 */
function scanConjuncts(expression) {
  /** @type {string[]} */
  const parts = [];
  let depth = 0;
  let start = 0;
  let wrapped = expression.startsWith("(") && expression.endsWith(")");
  for (let index = 0; index < expression.length; index += 1) {
    const char = expression[index];
    if (char === "'") {
      index = skipSingleQuoted(expression, index);
      if (index < 0) {
        return;
      }
    } else if (char === "(") {
      depth += 1;
    } else if (char === ")") {
      depth -= 1;
      if (depth < 0) {
        return;
      }
      if (depth === 0 && index < expression.length - 1) {
        wrapped = false;
      }
    } else if (depth === 0 && expression.startsWith("||", index)) {
      return;
    } else if (depth === 0 && expression.startsWith("&&", index)) {
      parts.push(expression.slice(start, index).trim());
      index += 1;
      start = index + 1;
    }
  }
  if (depth !== 0) {
    return;
  }
  parts.push(expression.slice(start).trim());
  return { parts, wrapped };
}

const x64GuardClause = /^(?:runner\.arch\s*==\s*'X64'|'X64'\s*==\s*runner\.arch)$/i;

/** @param {string} expression @returns {boolean} */
function isX64StepGuard(expression) {
  const text = expression
    .trim()
    .replace(/^\$\{\{([\s\S]*)\}\}$/, "$1")
    .trim();
  if (x64GuardClause.test(text)) {
    return true;
  }
  const scanned = scanConjuncts(text);
  if (scanned === undefined) {
    return false;
  }
  if (scanned.wrapped) {
    return isX64StepGuard(text.slice(1, -1));
  }
  return scanned.parts.length > 1 && scanned.parts.some(isX64StepGuard);
}

/** @param {string} text */
const shellSource = (text) =>
  text
    .replaceAll(/\$\{\{\s*runner\.arch\s*\}\}/gi, "${RUNNER_ARCH}")
    .replaceAll(/\$\{\{\s*env\.(\w+)\s*\}\}/gi, "$${$1}")
    .replaceAll(/\$\{\{.*?\}\}/gs, "EXPRESSION");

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

/** @param {string} command @param {readonly string[]} args */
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
    } else if (command === "curl" && arg.startsWith("--expand-url=")) {
      yield arg.slice(13);
    } else {
      skip = takesDownloadOptionValue(command, arg);
    }
  }
}

/** @param {ReadonlyMap<string, Set<string>>} map */
const cloneValues = (map) => new Map([...map.entries()].map(([name, set]) => [name, new Set(set)]));

/** @param {readonly Map<string, Set<string>>[]} branches */
function mergeMaps(branches) {
  /** @type {Map<string, Set<string>>} */
  const merged = new Map();
  for (const branch of branches) {
    for (const [name, possible] of branch) {
      const target = merged.get(name) ?? new Set();
      for (const value of possible) {
        if (target.size < MAX_VALUES) {
          target.add(value);
        }
      }
      merged.set(name, target);
    }
  }
  return merged;
}

/** @param {ReadonlySet<string>} left @param {ReadonlySet<string>} right */
function cartesianConcat(left, right) {
  /** @type {Set<string>} */
  const combined = new Set();
  for (const prefix of left) {
    for (const suffix of right) {
      if (combined.size >= MAX_VALUES) {
        return combined;
      }
      combined.add(prefix + suffix);
    }
  }
  return combined;
}

const expansionToken = /\$\$|\$\{(\w+)(?::-([^}]*))?\}|\$(\w+)/g;

/**
 * @param {RegExpExecArray} match
 * @param {ReadonlyMap<string, Set<string>>} values
 * @param {boolean} singleOnly
 * @returns {string[]}
 */
function tokenReplacements(match, values, singleOnly) {
  if (match[0] === "$$") {
    return ["$$"];
  }
  const known = values.get(match[1] ?? match[3] ?? "");
  const fallback = match[2];
  if (fallback !== undefined) {
    const resolved =
      known === undefined || known.size === 0
        ? [fallback]
        : [...new Set([...known].map((value) => (value === "" ? fallback : value)))];
    return singleOnly && resolved.length !== 1 ? [match[0]] : resolved;
  }
  return known === undefined || known.size === 0 || (singleOnly && known.size !== 1)
    ? [match[0]]
    : [...known];
}

/** @param {string} text @param {ReadonlyMap<string, Set<string>>} values @param {boolean} singleOnly */
function expandPass(text, values, singleOnly) {
  /** @type {Set<string>} */
  let current = new Set([""]);
  let cursor = 0;
  for (const match of text.matchAll(expansionToken)) {
    if (match.index > cursor) {
      current = cartesianConcat(current, new Set([text.slice(cursor, match.index)]));
    }
    current = cartesianConcat(current, new Set(tokenReplacements(match, values, singleOnly)));
    cursor = match.index + match[0].length;
  }
  return cursor < text.length ? cartesianConcat(current, new Set([text.slice(cursor)])) : current;
}

/** @param {string} text @param {ReadonlyMap<string, Set<string>>} values @param {boolean} singleOnly */
function expandValues(text, values, singleOnly) {
  /** @type {Set<string>} */
  let current = new Set([text]);
  for (let pass = 0; pass < MAX_EXPANSION_PASSES; pass += 1) {
    /** @type {Set<string>} */
    const next = new Set();
    for (const candidate of current) {
      for (const expanded of expandPass(candidate, values, singleOnly)) {
        if (next.size < MAX_VALUES) {
          next.add(expanded);
        }
      }
    }
    if (next.size === current.size && [...next].every((item) => current.has(item))) {
      break;
    }
    current = next;
  }
  return current;
}

/** @param {string} text @param {ReadonlyMap<string, Set<string>>} values */
const expandSingle = (text, values) => [...expandValues(text, values, true)][0] ?? text;

/** @param {WordPart} part @param {(text: string) => Set<string>} evalText */
function expandWordPart(part, evalText) {
  if (part.type === "DoubleQuoted" || part.type === "LocaleString") {
    return part.parts.reduce(
      (acc, child) =>
        cartesianConcat(
          acc,
          child.type === "Literal" ? new Set([child.value]) : evalText(child.text),
        ),
      new Set([""]),
    );
  }
  if (part.type === "SimpleExpansion" || part.type === "ParameterExpansion") {
    return evalText(part.text);
  }
  return new Set(["value" in part ? part.value : part.text]);
}

/**
 * Evaluates a parsed Word without expanding variables inside single-quoted segments.
 * @param {Word} word
 * @param {ReadonlyMap<string, Set<string>>} values
 * @param {boolean} multi
 */
function expandWord(word, values, multi) {
  if (word.parts === undefined) {
    return new Set([word.value]);
  }
  /** @param {string} text */
  const evalText = (text) => expandValues(text, values, !multi);
  return word.parts.reduce(
    (acc, part) => cartesianConcat(acc, expandWordPart(part, evalText)),
    new Set([""]),
  );
}

/** @param {string} text */
const escapeGlob = (text) => text.replaceAll(/[*?[\]{}()!]/g, (char) => `[${char}]`);

/** @param {Word} word @param {(text: string) => string} expand */
function caseGlobPattern(word, expand) {
  if (word.parts === undefined) {
    return escapeGlob(word.value);
  }
  return word.parts
    .map((part) => {
      if (part.type === "Glob") {
        return part.text;
      }
      if (part.type === "DoubleQuoted" || part.type === "LocaleString") {
        return part.parts
          .map((child) => escapeGlob(child.type === "Literal" ? child.value : expand(child.text)))
          .join("");
      }
      if (part.type === "SimpleExpansion" || part.type === "ParameterExpansion") {
        return expand(part.text);
      }
      return escapeGlob("value" in part ? part.value : part.text);
    })
    .join("");
}

/** @param {Word} word */
const isWildcardPattern = (word) =>
  word.parts?.length === 1 && word.parts[0]?.type === "Glob" && word.parts[0].kind === "star";

const sudoOptionWithValue =
  /^-(?:[ugCDhprtTU]|-(?:user|group|close-from|chdir|host|prompt|role|type|command-timeout|other-user))$/;
const envOptionWithValue =
  /^-(?:[uCS]|-(?:unset|chdir|split-string|block-signal|default-signal|ignore-signal|argv0))$/;
const assignmentToken = /^([A-Za-z_]\w*)=(.*)$/s;

/** @param {string} arg @param {string | undefined} next @param {Map<string, Set<string>>} scoped */
function applyEnvOption(arg, next, scoped) {
  if (arg === "-i" || arg === "-" || arg === "--ignore-environment") {
    scoped.clear();
  } else if ((arg === "-u" || arg === "--unset") && next !== undefined) {
    scoped.delete(next);
  } else if (arg.startsWith("--unset=")) {
    scoped.delete(arg.slice(8));
  }
}

/**
 * Unwraps option+assignment wrappers (`sudo`, `env`).
 * @param {readonly string[]} args
 * @param {Map<string, Set<string>>} scopedValues
 * @param {RegExp} optionWithValue
 * @param {((arg: string, next: string | undefined, scoped: Map<string, Set<string>>) => void) | undefined} handleOption
 */
function unwrapOptionWrapper(args, scopedValues, optionWithValue, handleOption) {
  let index = 0;
  let parsingOptions = true;
  while (index < args.length) {
    const arg = args[index] ?? "";
    if (parsingOptions && arg === "--") {
      parsingOptions = false;
      index += 1;
      continue;
    }
    if (parsingOptions && arg.startsWith("-")) {
      handleOption?.(arg, args[index + 1], scopedValues);
      index += optionWithValue.test(arg) ? 2 : 1;
      continue;
    }
    const assign = assignmentToken.exec(arg);
    if (assign?.[1] !== undefined && assign[2] !== undefined) {
      scopedValues.set(assign[1], new Set([assign[2]]));
      index += 1;
      continue;
    }
    return { command: basename(arg), args: args.slice(index + 1) };
  }
  return;
}

/** @param {readonly string[]} args */
function unwrapCommandBuiltin(args) {
  let index = 0;
  while (index < args.length) {
    const arg = args[index] ?? "";
    if (arg === "--") {
      index += 1;
      break;
    }
    if (!arg.startsWith("-") || arg === "-") {
      break;
    }
    if (/[vV]/.test(arg)) {
      return;
    }
    index += 1;
  }
  const next = args[index];
  return next === undefined ? undefined : { command: basename(next), args: args.slice(index + 1) };
}

/**
 * Unwraps nested `sudo`, `command`, and `env` execution wrappers.
 * @param {string} initialCommand
 * @param {readonly string[]} initialArgs
 * @param {Map<string, Set<string>>} scopedValues
 */
function unwrapExecution(initialCommand, initialArgs, scopedValues) {
  let command = initialCommand;
  let args = initialArgs;
  for (let depth = 0; depth < 8; depth += 1) {
    /** @type {{ command: string, args: readonly string[] } | undefined} */
    let next;
    if (command === "sudo") {
      next = unwrapOptionWrapper(args, scopedValues, sudoOptionWithValue, undefined);
    } else if (command === "command") {
      next = unwrapCommandBuiltin(args);
    } else if (command === "env") {
      next = unwrapOptionWrapper(args, scopedValues, envOptionWithValue, applyEnvOption);
    } else {
      return { command, args };
    }
    if (next === undefined) {
      return;
    }
    command = next.command;
    args = next.args;
  }
  return { command, args };
}

/** @param {readonly string[]} args */
function extractInlineShellScript(args) {
  let sawC = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    if (arg === "--") {
      return sawC ? args[index + 1] : undefined;
    }
    if (!arg.startsWith("-") && !arg.startsWith("+")) {
      return sawC ? arg : undefined;
    }
    if (arg.startsWith("-") && !arg.startsWith("--") && arg.includes("c")) {
      sawC = true;
    }
    if (/^[-+][A-Za-z]*o$/.test(arg)) {
      index += 1;
    }
  }
  return;
}

const probe =
  /^(?:\$\(\s*(?:uname\s+-m|dpkg\s+--print-architecture)\s*\)|\$RUNNER_ARCH|\$\{RUNNER_ARCH\})$/;
const x86UrlPattern =
  /^https?:\/\/[^/\s"'?#]+[/?#][^\s"']*(?<![a-z0-9])(?:x86_64|x86-64|amd64|x64)(?![a-z0-9])/i;
const declarationBuiltins = new Set(["export", "local", "declare", "typeset", "readonly"]);

/** @param {string} selector */
const arm64For = (selector) => {
  const linuxArch = selector.includes("uname") ? "aarch64" : "arm64";
  return selector.includes("RUNNER_ARCH") ? "ARM64" : linuxArch;
};

/** @param {If | Elif} node @param {string} source @param {(text: string) => string} expand */
function architectureTest(node, source, expand) {
  if (node.type === "If" && node.else === undefined && node.elif.length === 0) {
    return;
  }
  const condition = expand(source.slice(node.clause.pos, node.clause.end)).trim();
  const match =
    /^(!\s+)?(?:\[{1,2}|test)\s+(!\s+)?["']?(.+?)["']?\s+(==?|!=)\s+["']?(.+?)["']?(?:\s+\]{1,2})?$/.exec(
      condition,
    );
  if (match === null) {
    return;
  }
  const [, outerNot, innerNot, left = "", operator, right = ""] = match;
  /** @type {boolean} */
  let equalsArm64;
  if (probe.test(left)) {
    equalsArm64 = right === arm64For(left);
  } else if (probe.test(right)) {
    equalsArm64 = left === arm64For(right);
  } else {
    return;
  }
  const flips =
    Number(operator === "!=") + Number(outerNot !== undefined) + Number(innerNot !== undefined);
  return flips % 2 === 1 ? !equalsArm64 : equalsArm64;
}

/**
 * @param {readonly string[]} args
 * @param {(text: string) => ReadonlySet<string>} possibilities
 */
function hasAmd64DockerPlatform(args, possibilities) {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    if (arg === "--") {
      return false;
    }
    for (const candidate of possibilities(arg)) {
      const next = args[index + 1];
      if (
        candidate === "--platform=linux/amd64" ||
        (candidate === "--platform" &&
          next !== undefined &&
          [...possibilities(next)].includes("linux/amd64"))
      ) {
        return true;
      }
    }
  }
  return false;
}

/** @param {string} source @param {string} location */
function parseShellChecked(source, location) {
  try {
    const parsed = parseShell(source);
    if (parsed.errors !== undefined && parsed.errors.length > 0) {
      throw new Error(`${location}: shell parse error: ${parsed.errors[0]?.message ?? "invalid"}`);
    }
    return parsed;
  } catch (error) {
    if (error instanceof Error && error.message.startsWith(`${location}:`)) {
      throw error;
    }
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`${location}: failed to parse shell script: ${message}`, { cause: error });
  }
}

/**
 * @param {string} script
 * @param {Map<string, Set<string>>} initialValues
 * @param {string} location
 * @param {number} [depth]
 */
function analyzeShell(script, initialValues, location, depth = 0) {
  const source = shellSource(script);
  let values = cloneValues(initialValues);
  /** @type {Map<string, SyntaxNode>} */
  const functions = new Map();
  /** @type {Set<string>} */
  const callStack = new Set();

  /** @param {string} text */
  const expand = (text) => expandSingle(text, values);
  /** @param {string} text */
  const possibilities = (text) => expandValues(text, values, false);

  /** @param {() => void} callback */
  function isolated(callback) {
    const before = values;
    values = cloneValues(before);
    try {
      callback();
    } finally {
      values = before;
    }
  }

  /** @param {CompoundList} branch */
  function branchValues(branch) {
    const before = values;
    values = cloneValues(before);
    visit(branch);
    const after = values;
    values = before;
    return after;
  }

  /** @param {Map<string, Set<string>>} target @param {Assignment} assignment */
  function applyAssignment(target, assignment) {
    if (assignment.value.type !== "Word") {
      return;
    }
    const rhs = expandWord(assignment.value, values, true);
    target.set(
      assignment.name,
      assignment.append === true
        ? cartesianConcat(target.get(assignment.name) ?? new Set([""]), rhs)
        : rhs,
    );
  }

  /** @param {string} name @param {readonly string[]} callArgs @param {Map<string, Set<string>> | undefined} scoped */
  function callFunction(name, callArgs, scoped) {
    const body = functions.get(name);
    if (body === undefined || callStack.has(name)) {
      return;
    }
    callStack.add(name);
    const before = values;
    /** @type {[string, Set<string> | undefined][]} */
    const savedPositional = callArgs.map((_, i) => [String(i + 1), before.get(String(i + 1))]);
    if (scoped !== undefined) {
      values = scoped;
    }
    for (const [index, arg] of callArgs.entries()) {
      values.set(String(index + 1), possibilities(arg));
    }
    try {
      visit(body);
    } finally {
      if (scoped !== undefined) {
        values = before;
      } else {
        restorePositional(values, savedPositional);
      }
      callStack.delete(name);
    }
  }

  /** @param {readonly string[]} rawNames @param {readonly string[]} callArgs @param {Map<string, Set<string>> | undefined} scoped */
  function dispatchFunctions(rawNames, callArgs, scoped) {
    for (const rawName of rawNames) {
      if (rawName === "eval" || rawName.includes("$")) {
        const before = values;
        const branches = [...functions.keys()].map((name) => {
          const branchScope = cloneValues(scoped ?? before);
          callFunction(name, callArgs, branchScope);
          return branchScope;
        });
        if (scoped === undefined && branches.length > 0) {
          values = mergeMaps([before, ...branches]);
        }
      } else if (functions.has(rawName)) {
        callFunction(rawName, callArgs, scoped);
      }
    }
  }

  /** @param {string} command @param {readonly string[]} args @param {Map<string, Set<string>>} scopedValues */
  function checkExternalCommand(command, args, scopedValues) {
    if (command === "bash" || command === "sh") {
      const inline = extractInlineShellScript(args);
      if (inline !== undefined && depth < MAX_INLINE_DEPTH) {
        analyzeShell(inline, scopedValues, location, depth + 1);
      }
      return;
    }
    const download =
      (command === "curl" || command === "wget") &&
      [...downloadTargets(command, args)].some((arg) =>
        [...possibilities(arg)].some((url) => x86UrlPattern.test(url)),
      );
    const docker = command === "docker" && hasAmd64DockerPlatform(args, possibilities);
    if (download || docker) {
      throw new Error(
        `${location}: home-linux-isolated can run on ARM64. Select the ${download ? "download" : "Docker platform"} by architecture or pin X64 in runs-on.`,
      );
    }
  }

  /** @param {Command} node */
  function checkCommandInvocation(node) {
    if (node.name === undefined) {
      return;
    }
    const rawNames = [...expandWord(node.name, values, true)];
    const rawArgs = node.args.map((arg) =>
      arg.type === "Word" ? ([...expandWord(arg, values, false)][0] ?? arg.value) : arg.text,
    );
    const prefixAssignments = node.prefix.filter((item) => item.type === "Assignment");
    const scopedValues = cloneValues(values);
    for (const assignment of prefixAssignments) {
      applyAssignment(scopedValues, assignment);
    }
    dispatchFunctions(rawNames, rawArgs, prefixAssignments.length > 0 ? scopedValues : undefined);
    for (const rawName of rawNames) {
      const commandScope = cloneValues(scopedValues);
      const unwrapped = unwrapExecution(basename(rawName), rawArgs, commandScope);
      if (unwrapped !== undefined) {
        checkExternalCommand(unwrapped.command, unwrapped.args, commandScope);
      }
    }
  }

  /** @param {Command} node */
  function visitCommand(node) {
    if (node.name === undefined) {
      for (const item of [...node.prefix, ...node.suffix]) {
        visit(item);
      }
      return;
    }
    for (const item of node.prefix) {
      if (item.type === "Assignment") {
        forEachChild(item, visit);
      } else {
        visit(item);
      }
    }
    forEachChild(node.name, visit);
    const keepAssignments = declarationBuiltins.has(node.name.value);
    for (const item of node.suffix) {
      if (item.type === "Assignment" && !keepAssignments) {
        forEachChild(item, visit);
      } else {
        visit(item);
      }
    }
    checkCommandInvocation(node);
  }

  /** @param {Case} node @param {string} arch */
  function visitKnownCase(node, arch) {
    let matched = false;
    let fallthrough = false;
    for (const item of node.items) {
      if (
        !fallthrough &&
        !item.pattern.some((word) => matchesGlob(arch, caseGlobPattern(word, expand)))
      ) {
        continue;
      }
      matched = true;
      visit(item.body);
      if (item.terminator !== ";&" && item.terminator !== ";;&") {
        return true;
      }
      fallthrough = item.terminator === ";&";
    }
    return matched;
  }

  /** @param {Case} node */
  function visitCase(node) {
    const selector = [...expandWord(node.word, values, false)][0] ?? expand(node.word.value);
    if (probe.test(selector) && visitKnownCase(node, arm64For(selector))) {
      return;
    }
    const before = values;
    /** @type {Map<string, Set<string>>[]} */
    const finished = [];
    /** @type {Map<string, Set<string>> | undefined} */
    let carry;
    for (const item of node.items) {
      values = carry === undefined ? cloneValues(before) : mergeMaps([before, carry]);
      visit(item.body);
      if (item.terminator !== ";&") {
        finished.push(values);
      }
      carry = item.terminator === ";&" || item.terminator === ";;&" ? values : undefined;
    }
    if (carry !== undefined) {
      finished.push(carry);
    }
    const fallback = node.items.some((item) => item.pattern.some(isWildcardPattern));
    values = mergeMaps(fallback ? finished : [...finished, before]);
  }

  /** @param {If} node */
  function visitIf(node) {
    const branches = [];
    for (const clause of [node, ...node.elif]) {
      visit(clause.clause);
      const target = architectureTest(clause, source, expand);
      if (target !== false) {
        branches.push(branchValues(clause.then));
      }
      if (target === true) {
        values = mergeMaps(branches);
        return;
      }
    }
    if (node.else !== undefined) {
      visit(node.else);
    }
    values = mergeMaps([...branches, values]);
  }

  /** @param {SyntaxNode} node */
  function visit(node) {
    if (node.type === "Function") {
      functions.set(node.name.value, node.body);
    } else if (node.type === "Subshell") {
      isolated(() => visit(node.body));
    } else if (
      node.type === "CommandExpansion" ||
      node.type === "ArithmeticCommandExpansion" ||
      node.type === "ProcessSubstitution"
    ) {
      const inner = node.script;
      if (inner !== undefined) {
        isolated(() => visit(inner));
      }
    } else if (node.type === "Pipeline" && node.operators.length > 0) {
      for (const stage of node.commands) {
        isolated(() => visit(stage));
      }
    } else if (node.type === "Case") {
      visitCase(node);
    } else if (node.type === "If") {
      visitIf(node);
    } else if (node.type === "Assignment") {
      applyAssignment(values, node);
      forEachChild(node, visit);
    } else if (node.type === "Command") {
      visitCommand(node);
    } else {
      forEachChild(node, visit);
    }
  }

  visit(parseShellChecked(source, location));
}

/**
 * @param {Map<string, Set<string>>} target
 * @param {readonly [string, Set<string> | undefined][]} saved
 */
function restorePositional(target, saved) {
  for (const [key, previous] of saved) {
    if (previous === undefined) {
      target.delete(key);
    } else {
      target.set(key, previous);
    }
  }
}

/** @param {string} script @param {Map<string, unknown>} env @param {string} location */
function checkHomeCommands(script, env, location) {
  /** @type {Map<string, Set<string>>} */
  const initialValues = new Map();
  for (const [name, value] of env) {
    if (typeof value === "string") {
      initialValues.set(name, new Set([shellSource(value)]));
    }
  }
  analyzeShell(script, initialValues, location);
}

/** @param {string} uses */
function resolveLocalAction(uses) {
  if (!uses.startsWith("./")) {
    return;
  }
  const cwd = process.cwd();
  const dir = resolve(cwd, uses);
  const rel = relative(cwd, dir);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    return;
  }
  for (const name of ["action.yml", "action.yaml"]) {
    const candidate = resolve(dir, name);
    if (existsSync(candidate)) {
      return relative(cwd, candidate);
    }
  }
  return;
}

/**
 * @param {readonly Record<string, unknown>[]} steps
 * @param {Map<string, unknown>} baseEnv
 * @param {string} parentLocation
 * @param {boolean} requireBashShell
 * @param {Set<string>} visitedActions
 */
function checkStepsArchitecture(steps, baseEnv, parentLocation, requireBashShell, visitedActions) {
  for (const [index, step] of steps.entries()) {
    if (typeof step.if === "string" && isX64StepGuard(step.if)) {
      continue;
    }
    const env = new Map([...baseEnv, ...(isRecord(step.env) ? Object.entries(step.env) : [])]);
    const location = `${parentLocation} step ${index + 1}`;
    if (typeof step.run === "string") {
      const shell = typeof step.shell === "string" ? step.shell.trim().split(/\s+/)[0] : undefined;
      if (!requireBashShell || shell === "bash" || shell === "sh") {
        checkHomeCommands(step.run, env, location);
      }
    } else if (typeof step.uses === "string") {
      const actionFile = resolveLocalAction(step.uses);
      if (actionFile !== undefined && !visitedActions.has(actionFile)) {
        visitedActions.add(actionFile);
        const action = parseYamlRecord(actionFile);
        const runs = readRecord(action.runs, `${actionFile}: missing runs`);
        if (runs.using === "composite") {
          checkStepsArchitecture(
            readRecords(runs.steps, `${actionFile}: runs.steps`),
            env,
            `${location} -> ${actionFile}`,
            true,
            visitedActions,
          );
        }
      }
    }
  }
}

/** @param {string} file */
function checkRunnerArchitecture(file) {
  const workflow = parseYamlRecord(file);
  for (const [id, job] of Object.entries(readRecord(workflow.jobs, `${file}: missing jobs`))) {
    const jobLocation = `${file}: ${id}`;
    if (!isRecord(job) || !neutralHomeRunner(job["runs-on"], jobLocation)) {
      continue;
    }
    const env = new Map(
      [workflow.env, job.env].filter(isRecord).flatMap((vars) => Object.entries(vars)),
    );
    checkStepsArchitecture(
      readRecords(job.steps, `${jobLocation}: steps`),
      env,
      jobLocation,
      false,
      new Set(),
    );
  }
}

// actionlint 1.7.12 cannot validate queue: https://github.com/rhysd/actionlint/issues/657
// Validate each allowed workflow's concurrency.queue explicitly so the file-scoped
// actionlint ignore can never mask an invalid or unintended queue key elsewhere.
/** @param {unknown} section */
const validQueueMax = (section) =>
  isRecord(section) &&
  section.queue === "max" &&
  (section["cancel-in-progress"] ?? false) === false;

/** @param {string} file */
function validatedQueue(file) {
  if (file !== ".github/workflows/npm-version.yml" && file !== ".github/workflows/pi-canary.yml") {
    return false;
  }
  const { concurrency, jobs } = parseYamlRecord(file);
  return (
    validQueueMax(concurrency) &&
    !Object.values(readRecord(jobs, `${file}: missing jobs`)).some(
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
    const locateArgs = ["locate-project", "--workspace", "--message-format", "plain"];
    const manifest = (
      await run(report, "cargo", locateArgs, { cwd: dirname(file), env, quiet: true })
    ).trim();
    workspaces.add(dirname(manifest));
  }
  const clippyArgs = ["clippy", "--locked", "--workspace", "--all-targets", "--", "-D", "warnings"];
  for (const cwd of workspaces) {
    await concurrently(report, [
      (output) => run(output, "cargo", ["fmt", "--all", "--check"], { cwd, env }),
      (output) => run(output, "cargo", clippyArgs, { cwd, env, timeout: RUST_CLIPPY_TIMEOUT_MS }),
    ]);
  }
}

/** @param {readonly string[]} python @param {Reporter} report */
async function checkPython(python, report) {
  await concurrently(report, [
    (output) => run(output, ruff, ["check", "--", ...python]),
    (output) => run(output, ruff, ["format", "--check", "--", ...python]),
  ]);
}

/** @param {readonly string[]} args */
async function main(args) {
  if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
    process.stdout.write(usage);
    return;
  }
  if (args.length > 0) {
    const msg =
      args[0]?.startsWith("-") === true
        ? `Unknown option: ${args[0]}`
        : `Unexpected arguments: ${args.join(" ")}`;
    process.stderr.write(`${msg}\n${usage}`);
    process.exitCode = 1;
    return;
  }
  const scope = inventory(true);
  const { files } = scope;
  const baselineUrl = /https:\/\/fitchhub\.com\/standards\/agent-baseline\.md(?=$|[\s)>])/;
  assert.ok(
    ["AGENTS.md", "AGENTS.override.md"].some(
      (file) =>
        files.includes(file) && existsSync(file) && baselineUrl.test(readFileSync(file, "utf8")),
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
    ...(python.length > 0 ? [(/** @type {Reporter} */ report) => checkPython(python, report)] : []),
  ];
  try {
    await concurrently(consoleReporter, tasks);
  } catch (error) {
    const failure = error instanceof Error ? error : new Error(String(error));
    process.stderr.write(`${failure.stack ?? failure.message}\n`);
    process.exitCode = 1;
  }
  if (!quality.passed) {
    process.exitCode = 1;
  }
}

if (import.meta.main) {
  await main(process.argv.slice(2));
}
