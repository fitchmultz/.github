import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { forEachChild, parse as parseShell } from "unbash";
import { parse } from "yaml";
import { checkQuality, inventory } from "./check-quality.mjs";
import * as c from "./common.mjs";

/** @import { Reporter } from "./common.mjs" */
/** @import { Assignment, Case, Command, Elif, If, SyntaxNode, Word, WordPart } from "unbash" */

const MAX_VALUES = 64;
const MAX_EXPANSION_PASSES = 8;
const MAX_INLINE_DEPTH = 6;
const RUST_CLIPPY_TIMEOUT_MS = 1_800_000;
const usage =
  "Usage: node scripts/check-baseline.mjs\n\nOptions:\n  -h, --help  Show this help message\n";
const errMsg = (/** @type {unknown} */ e) => (e instanceof Error ? e.message : String(e));
const envTool = (/** @type {string} */ k, /** @type {string} */ d, v = process.env[k]?.trim()) =>
  c.present(v) ? v : d;
const shellcheck = envTool("SHELLCHECK", "shellcheck");
const actionlint = envTool("ACTIONLINT", "actionlint");
const ruff = envTool("RUFF", "ruff");

/** @param {Reporter} report @param {string} cmd @param {readonly string[]} args @param {{ quiet?: boolean, cwd?: string, input?: string, timeout?: number, env?: NodeJS.ProcessEnv }} [opts] */
async function run(report, cmd, args, { quiet = false, timeout = 600_000, ...opts } = {}) {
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

/** @param {string} text @param {number} start */
function skipSingleQuoted(text, start) {
  for (let i = start + 1; i < text.length; i += 1) {
    if (text[i] === "'") {
      if (text[i + 1] !== "'") {
        return i;
      }
      i += 1;
    }
  }
  return -1;
}

/** @param {string} expr @returns {{ parts: string[], wrapped: boolean } | undefined} */
function scanConjuncts(expr) {
  /** @type {string[]} */
  const parts = [];
  let depth = 0;
  let start = 0;
  let wrapped = expr.startsWith("(") && expr.endsWith(")");
  for (let i = 0; i < expr.length; i += 1) {
    const ch = expr[i];
    if (ch === "'") {
      i = skipSingleQuoted(expr, i);
      if (i < 0) {
        return;
      }
    } else if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      depth -= 1;
      if (depth < 0) {
        return;
      }
      wrapped = wrapped && (depth > 0 || i === expr.length - 1);
    } else if (depth === 0 && expr.startsWith("||", i)) {
      return;
    } else if (depth === 0 && expr.startsWith("&&", i)) {
      parts.push(expr.slice(start, i).trim());
      i += 1;
      start = i + 1;
    }
  }
  return depth === 0 ? { parts: [...parts, expr.slice(start).trim()], wrapped } : undefined;
}

const x64GuardClause = /^(?:runner\.arch\s*==\s*'X64'|'X64'\s*==\s*runner\.arch)$/i;

/** @param {string} expression @returns {boolean} */
function isX64StepGuard(expression) {
  const raw = expression.trim();
  const text = raw.replace(/^\$\{\{([\s\S]*)\}\}$/, "$1").trim();
  if (x64GuardClause.test(text)) {
    return true;
  }
  const s = scanConjuncts(text);
  if (s === undefined) {
    return false;
  }
  return s.wrapped
    ? isX64StepGuard(text.slice(1, -1))
    : s.parts.length > 1 && s.parts.some(isX64StepGuard);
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

/** @param {string} cmd @param {readonly string[]} args */
function* downloadTargets(cmd, args) {
  let options = true;
  let skip = false;
  for (const arg of args) {
    const urlOpt = options ? /^--(expand-)?url=(.*)$/.exec(arg) : null;
    if (skip) {
      skip = false;
    } else if (!options || !arg.startsWith("-")) {
      yield arg;
    } else if (arg === "--") {
      options = false;
    } else if (urlOpt?.[2] !== undefined && (urlOpt[1] === undefined || cmd === "curl")) {
      yield urlOpt[2];
    } else {
      skip = takesDownloadOpt(cmd, arg);
    }
  }
}

/** @template T @param {ReadonlyMap<string, ReadonlySet<T>>} map */
const cloneMap = (map) => new Map([...map.entries()].map(([k, set]) => [k, new Set(set)]));

/** @template T @param {Set<T>} target @param {Iterable<T>} items */
function addBounded(target, items) {
  for (const item of items) {
    if (target.size >= MAX_VALUES) {
      return target;
    }
    target.add(item);
  }
  return target;
}

/** @template T @param {readonly ReadonlyMap<string, ReadonlySet<T>>[]} branches */
function mergeMaps(branches) {
  /** @type {Map<string, Set<T>>} */
  const merged = new Map();
  for (const branch of branches) {
    for (const [name, possible] of branch) {
      if (possible.size > 0) {
        merged.set(name, addBounded(merged.get(name) ?? new Set(), possible));
      }
    }
  }
  return merged;
}

/** @typedef {{ values: Map<string, Set<string>>, functions: Map<string, Set<SyntaxNode | undefined>> }} ShellState */

/** @param {SyntaxNode} body @returns {Set<SyntaxNode | undefined>} */
const boundFn = (body) => new Set([body]);

/** @param {readonly ReadonlyMap<string, ReadonlySet<SyntaxNode | undefined>>[]} branches */
function mergeFunctions(branches) {
  /** @type {Map<string, Set<SyntaxNode | undefined>>} */
  const merged = new Map();
  for (const name of new Set(branches.flatMap((b) => [...b.keys()]))) {
    /** @type {Set<SyntaxNode | undefined>} */
    const bodies = new Set();
    let unbound = false;
    for (const branch of branches) {
      const e = branch.get(name);
      unbound = unbound || e === undefined || e.size === 0 || e.has(undefined);
      if (e !== undefined) {
        const concrete = [...e].filter((b) => b !== undefined);
        addBounded(bodies, concrete);
      }
    }
    if (bodies.size > 0) {
      merged.set(name, unbound ? bodies.add(undefined) : bodies);
    }
  }
  return merged;
}

/** @param {readonly ShellState[]} states @returns {ShellState} */
const mergeStates = (states) => ({
  values: mergeMaps(states.map((s) => s.values)),
  functions: mergeFunctions(states.map((s) => s.functions)),
});

/** @param {ReadonlySet<string>} left @param {ReadonlySet<string>} right @returns {Set<string>} */
function cartesianConcat(left, right) {
  const all = [...left].flatMap((a) => [...right].map((b) => a + b));
  return addBounded(new Set(), all);
}

const expansionToken = /\$\$|\$\{(\w+)(?::-([^}]*))?\}|\$(\w+)/g;

/** @param {RegExpExecArray} match @param {ReadonlyMap<string, Set<string>>} values @param {boolean} singleOnly */
function tokenReplacements(match, values, singleOnly) {
  if (match[0] === "$$") {
    return ["$$"];
  }
  const vals = [...(values.get(match[1] ?? match[3] ?? "") ?? [])];
  const fb = match[2];
  const list = vals.length === 0 ? [""] : vals;
  const resolved = fb === undefined ? vals : [...new Set(list.map((v) => (v === "" ? fb : v)))];
  return resolved.length === 0 || (singleOnly && resolved.length !== 1) ? [match[0]] : resolved;
}

/** @param {string} text @param {ReadonlyMap<string, Set<string>>} values @param {boolean} singleOnly */
function expandPass(text, values, singleOnly) {
  let cur = new Set([""]);
  let cursor = 0;
  for (const m of text.matchAll(expansionToken)) {
    if (m.index > cursor) {
      cur = cartesianConcat(cur, new Set([text.slice(cursor, m.index)]));
    }
    cur = cartesianConcat(cur, new Set(tokenReplacements(m, values, singleOnly)));
    cursor = m.index + m[0].length;
  }
  return cursor < text.length ? cartesianConcat(cur, new Set([text.slice(cursor)])) : cur;
}

/** @param {string} text @param {ReadonlyMap<string, Set<string>>} values @param {boolean} singleOnly */
function expandValues(text, values, singleOnly) {
  let cur = new Set([text]);
  for (let pass = 0; pass < MAX_EXPANSION_PASSES; pass += 1) {
    /** @type {Set<string>} */
    const next = new Set();
    for (const item of cur) {
      addBounded(next, expandPass(item, values, singleOnly));
    }
    if (next.size === cur.size && [...next].every((item) => cur.has(item))) {
      break;
    }
    cur = next;
  }
  return cur;
}

/** @param {string} text */
const escapeGlob = (text) => text.replaceAll(/[*?[\]{}()!]/g, (ch) => `[${ch}]`);

/** @param {WordPart} part @param {(text: string) => Set<string>} evalText */
function expandWordPart(part, evalText) {
  if (part.type === "DoubleQuoted" || part.type === "LocaleString") {
    return part.parts.reduce(
      (acc, ch) =>
        cartesianConcat(acc, ch.type === "Literal" ? new Set([ch.value]) : evalText(ch.text)),
      new Set([""]),
    );
  }
  return part.type === "SimpleExpansion" || part.type === "ParameterExpansion"
    ? evalText(part.text)
    : new Set(["value" in part ? part.value : part.text]);
}

/** @param {Word} word @param {ReadonlyMap<string, Set<string>>} values @param {boolean} multi */
function expandWord(word, values, multi) {
  if (word.parts === undefined) {
    return new Set([word.value]);
  }
  const evalText = (/** @type {string} */ t) => expandValues(t, values, !multi);
  return word.parts.reduce(
    (acc, p) => cartesianConcat(acc, expandWordPart(p, evalText)),
    new Set([""]),
  );
}

/** @param {Word} word @param {(text: string) => string} expand */
function caseGlobPattern(word, expand) {
  if (word.parts === undefined) {
    return escapeGlob(word.value);
  }
  const partText = (/** @type {WordPart} */ p) => {
    if (p.type === "Glob") {
      return p.text;
    }
    if (p.type === "DoubleQuoted" || p.type === "LocaleString") {
      return p.parts
        .map((ch) => escapeGlob(ch.type === "Literal" ? ch.value : expand(ch.text)))
        .join("");
    }
    return p.type === "SimpleExpansion" || p.type === "ParameterExpansion"
      ? expand(p.text)
      : escapeGlob("value" in p ? p.value : p.text);
  };
  return word.parts.map(partText).join("");
}

/** @param {Word} word */
const isWildcardPattern = (word) =>
  word.parts?.length === 1 && word.parts[0]?.type === "Glob" && word.parts[0].kind === "star";

const sudoOptWithVal =
  /^-(?:[ugCDhprtTU]|-(?:user|group|close-from|chdir|host|prompt|role|type|command-timeout|other-user))$/;
const envOptWithVal =
  /^-(?:[uC]|-(?:unset|chdir|block-signal|default-signal|ignore-signal|argv0))$/;
const assignmentToken = /^([A-Za-z_]\w*)=(.*)$/s;

/** Splits a GNU `env -S` / `--split-string` value into tokens. @param {string} text */
const splitEnvString = (text) =>
  [...text.matchAll(/(?:'[^']*'|"(?:\\.|[^"\\])*"|\\.|[^\s'"])+/g)].map(([token]) =>
    token.replaceAll(/'([^']*)'|"((?:\\.|[^"\\])*)"|\\(.)/g, (_, sq, dq, esc) => {
      if (typeof sq === "string") {
        return sq;
      }
      return typeof dq === "string" ? dq.replaceAll(/\\(.)/g, "$1") : String(esc ?? "");
    }),
  );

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

/** @param {readonly string[]} args @param {number} i */
function envSplitArg(args, i) {
  const arg = args[i] ?? "";
  if ((arg === "-S" || arg === "--split-string") && args[i + 1] !== undefined) {
    return { text: args[i + 1] ?? "", consumed: 2 };
  }
  const inline = /^(?:-S|--split-string=)(.+)$/.exec(arg);
  return inline?.[1] !== undefined ? { text: inline[1], consumed: 1 } : undefined;
}

/** @param {readonly string[]} rawArgs @param {Map<string, Set<string>>} scoped @param {RegExp} optWithVal @param {boolean} isEnv */
function unwrapOptionWrapper(rawArgs, scoped, optWithVal, isEnv) {
  let args = [...rawArgs];
  let i = 0;
  let parsing = true;
  let splits = 0;
  while (i < args.length) {
    const arg = args[i] ?? "";
    if (parsing && arg === "--") {
      parsing = false;
      i += 1;
      continue;
    }
    if (parsing && arg.startsWith("-")) {
      const split = isEnv && splits < 4 ? envSplitArg(args, i) : undefined;
      if (split !== undefined) {
        args = [...splitEnvString(split.text), ...args.slice(i + split.consumed)];
        i = 0;
        splits += 1;
        continue;
      }
      if (isEnv) {
        applyEnvOption(arg, args[i + 1], scoped);
      }
      i += optWithVal.test(arg) ? 2 : 1;
      continue;
    }
    const assign = assignmentToken.exec(arg);
    if (assign?.[1] !== undefined && assign[2] !== undefined) {
      scoped.set(assign[1], new Set([assign[2]]));
      i += 1;
      continue;
    }
    return { command: path.basename(arg), args: args.slice(i + 1) };
  }
  return;
}

/** @param {readonly string[]} args */
function unwrapCommandBuiltin(args) {
  let i = 0;
  while (i < args.length && (args[i] ?? "").startsWith("-") && args[i] !== "-") {
    const arg = args[i] ?? "";
    i += 1;
    if (arg === "--") {
      break;
    }
    if (/[vV]/.test(arg)) {
      return;
    }
  }
  const next = args[i];
  return next === undefined ? undefined : { command: path.basename(next), args: args.slice(i + 1) };
}

/** @type {Record<string, (args: readonly string[], scoped: Map<string, Set<string>>) => { command: string, args: readonly string[] } | undefined>} */
const executionUnwrappers = {
  sudo: (args, scoped) => unwrapOptionWrapper(args, scoped, sudoOptWithVal, false),
  env: (args, scoped) => unwrapOptionWrapper(args, scoped, envOptWithVal, true),
  command: (args) => unwrapCommandBuiltin(args),
};

/** @param {string} command @param {readonly string[]} args @param {Map<string, Set<string>>} scoped */
function unwrapExecution(command, args, scoped) {
  let cur = { command, args };
  for (let depth = 0; depth < 8; depth += 1) {
    const unwrap = executionUnwrappers[cur.command];
    if (unwrap === undefined) {
      return cur;
    }
    const next = unwrap(cur.args, scoped);
    if (next === undefined) {
      return;
    }
    cur = next;
  }
  return cur;
}

const bashOptionWithValue = /^(?:[-+][A-Za-z]*[oO]|--rcfile|--init-file)$/;

/** @param {readonly string[]} args */
function extractInlineShellScript(args) {
  let sawC = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg === "--") {
      return sawC ? args[i + 1] : undefined;
    }
    if (!arg.startsWith("-") && !arg.startsWith("+")) {
      return sawC ? arg : undefined;
    }
    if (arg.startsWith("-") && !arg.startsWith("--") && arg.includes("c")) {
      sawC = true;
    }
    if (bashOptionWithValue.test(arg)) {
      i += 1;
    }
  }
  return;
}

const probe =
  /^(?:\$\(\s*(?:uname\s+-m|dpkg\s+--print-architecture)\s*\)|\$RUNNER_ARCH|\$\{RUNNER_ARCH\})$/;
const x86UrlPattern =
  /^https?:\/\/[^/\s"'?#]+[/?#][^\s"']*(?<![a-z0-9])(?:x86_64|x86-64|amd64|x64)(?![a-z0-9])/i;
const localBuiltins = new Set(["local", "declare", "typeset"]);
const persistentPrefixBuiltins = new Set(["export", "readonly"]);
const validIdentifier = /^[A-Za-z_]\w*$/;

/** @param {string} s */
const arm64For = (s) => {
  if (s.includes("RUNNER_ARCH")) {
    return "ARM64";
  }
  return s.includes("uname") ? "aarch64" : "arm64";
};

const archTestRe = /^(!\s+)?(\[\[|\[|test)\s+(!\s+)?(.+?)\s+(==?|!=)\s+(.+?)(?:\s+(\]\]|\]))?$/;
/** @type {Record<string, string | undefined>} */
const closingBracket = { "[[": "]]", "[": "]", test: undefined };
const archLiteral = /^[A-Za-z0-9._-]+$/;
const unquote = (/** @type {string} */ s) => (/^"[^"]*"$|^'[^']*'$/.test(s) ? s.slice(1, -1) : s);
const probeOf = (/** @type {string} */ s) => (probe.test(unquote(s)) ? unquote(s) : undefined);
const literalOf = (/** @type {string} */ s) =>
  archLiteral.test(unquote(s)) ? unquote(s) : undefined;

/** @param {If | Elif} node @param {string} source @param {(text: string) => string} expand */
function architectureTest(node, source, expand) {
  if (node.type === "If" && node.else === undefined && node.elif.length === 0) {
    return;
  }
  const match = archTestRe.exec(expand(source.slice(node.clause.pos, node.clause.end)).trim());
  if (match === null || closingBracket[match[2] ?? ""] !== match[7]) {
    return;
  }
  const [, outerNot, , innerNot, left = "", op, right = ""] = match;
  const lp = probeOf(left);
  const [archProbe, lit] =
    lp === undefined ? [probeOf(right), literalOf(left)] : [lp, literalOf(right)];
  if (archProbe === undefined || lit === undefined) {
    return;
  }
  const eq = lit === arm64For(archProbe);
  const neg = Number(op === "!=") + Number(outerNot !== undefined) + Number(innerNot !== undefined);
  return neg % 2 === 1 ? !eq : eq;
}

/** @param {readonly string[]} args @param {(text: string) => ReadonlySet<string>} possibilities */
function hasAmd64DockerPlatform(args, possibilities) {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg === "--") {
      return false;
    }
    const next = args[i + 1];
    const hit = [...possibilities(arg)].some(
      (v) =>
        v === "--platform=linux/amd64" ||
        (v === "--platform" && next !== undefined && possibilities(next).has("linux/amd64")),
    );
    if (hit) {
      return true;
    }
  }
  return false;
}

/** @param {string} source @param {string} loc */
function parseShellChecked(source, loc) {
  try {
    const parsed = parseShell(source);
    if (parsed.errors !== undefined && parsed.errors.length > 0) {
      throw new Error(`${loc}: shell parse error: ${parsed.errors[0]?.message ?? "invalid"}`);
    }
    return parsed;
  } catch (error) {
    if (error instanceof Error && error.message.startsWith(`${loc}:`)) {
      throw error;
    }
    throw new Error(`${loc}: failed to parse shell script: ${errMsg(error)}`, { cause: error });
  }
}

/** @param {Map<string, Set<string>>} target @param {ReadonlyMap<string, Set<string> | undefined>} saved */
function restoreBindings(target, saved) {
  for (const [key, prev] of saved) {
    if (prev === undefined) {
      target.delete(key);
    } else {
      target.set(key, prev);
    }
  }
}

/** @param {Map<string, Set<string>>} values */
function takePositionalBindings(values) {
  /** @type {Map<string, Set<string> | undefined>} */
  const saved = new Map();
  for (const [key, val] of values) {
    if (/^(?:[1-9]\d*|@|\*)$/.test(key)) {
      saved.set(key, val);
      values.delete(key);
    }
  }
  return saved;
}

/** @param {Map<string, Set<string>>} target @param {Assignment} assignment */
function applyAssignmentTo(target, assignment) {
  if (assignment.value.type !== "Word") {
    return;
  }
  const rhs = expandWord(assignment.value, target, true);
  const prev = target.get(assignment.name) ?? new Set([""]);
  target.set(assignment.name, assignment.append === true ? cartesianConcat(prev, rhs) : rhs);
}

/** @param {readonly string[]} args @param {Map<string, Set<string>>} values @param {Map<string, Set<SyntaxNode | undefined>>} functions */
function handleUnset(args, values, functions) {
  let mode = "";
  let parsing = true;
  for (const arg of args) {
    if (parsing && arg === "--") {
      parsing = false;
    } else if (parsing && arg.startsWith("-") && arg.length > 1) {
      if (arg.includes("f")) {
        mode = "f";
      } else if (arg.includes("v")) {
        mode = "v";
      }
    } else if (mode === "f") {
      functions.delete(arg);
    } else if (mode === "v" || values.has(arg)) {
      values.delete(arg);
    } else {
      functions.delete(arg);
    }
  }
}

/** @param {readonly string[]} args @param {(text: string) => ReadonlySet<string>} possibilities */
function joinEvalCandidates(args, possibilities) {
  let joined = new Set([""]);
  for (const [i, arg] of args.entries()) {
    const part = possibilities(arg);
    joined = cartesianConcat(joined, i === 0 ? part : cartesianConcat(new Set([" "]), part));
  }
  return [...joined].filter((val) => val.trim() !== "");
}

/** @param {string} script @param {ReadonlyMap<string, ReadonlySet<string>>} initialValues @param {string} loc @param {number} [depth] @param {ReadonlyMap<string, ReadonlySet<SyntaxNode | undefined>>} [initialFunctions] @returns {ShellState} */
function analyzeShell(script, initialValues, loc, depth = 0, initialFunctions = new Map()) {
  const source = shellSource(script);
  let values = cloneMap(initialValues);
  let functions = cloneMap(initialFunctions);
  /** @type {Set<string>} */
  const callStack = new Set();
  /** @type {Map<string, Set<string> | undefined>[]} */
  const localFrames = [];

  const expand = (/** @type {string} */ text) => [...expandValues(text, values, true)][0] ?? text;
  const possibilities = (/** @type {string} */ text) => expandValues(text, values, false);
  /** @param {Map<string, Set<string> | undefined> | undefined} map @param {string} key */
  const saveSlot = (map, key) => {
    if (map !== undefined && !map.has(key)) {
      map.set(key, values.get(key));
    }
  };

  /** @param {() => void} callback @returns {ShellState} */
  function isolated(callback) {
    const [prevValues, prevFunctions] = [values, functions];
    values = cloneMap(prevValues);
    functions = cloneMap(prevFunctions);
    try {
      callback();
      return { values, functions };
    } finally {
      [values, functions] = [prevValues, prevFunctions];
    }
  }

  /** @param {string} name @param {SyntaxNode} body @param {readonly string[]} callArgs @param {readonly Assignment[]} prefixes */
  function invokeFunctionBody(name, body, callArgs, prefixes) {
    callStack.add(name);
    const savedPos = takePositionalBindings(values);
    callArgs.forEach((arg, i) => {
      values.set(String(i + 1), possibilities(arg));
    });
    /** @type {Map<string, Set<string> | undefined>} */
    const savedPrefix = new Map();
    for (const a of prefixes) {
      saveSlot(savedPrefix, a.name);
      applyAssignmentTo(values, a);
    }
    /** @type {Map<string, Set<string> | undefined>} */
    const localFrame = new Map();
    localFrames.push(localFrame);
    try {
      visit(body);
    } finally {
      localFrames.pop();
      restoreBindings(values, localFrame);
      restoreBindings(values, savedPrefix);
      takePositionalBindings(values);
      restoreBindings(values, savedPos);
      callStack.delete(name);
    }
  }

  /** @param {string} name @param {readonly string[]} callArgs @param {readonly Assignment[]} prefixes */
  function callFunction(name, callArgs, prefixes) {
    const cands = functions.get(name);
    if (cands === undefined || callStack.has(name)) {
      return;
    }
    const unbound = cands.has(undefined);
    const bodies = [...cands].filter((b) => b !== undefined);
    if (bodies.length === 0) {
      return;
    }
    if (!unbound && bodies.length === 1 && bodies[0] !== undefined) {
      invokeFunctionBody(name, bodies[0], callArgs, prefixes);
      return;
    }
    const out = bodies.map((b) => isolated(() => invokeFunctionBody(name, b, callArgs, prefixes)));
    ({ values, functions } = mergeStates(unbound ? [...out, { values, functions }] : out));
  }

  /** @param {string} cmd @param {readonly string[]} args @param {Map<string, Set<string>>} scoped @param {boolean} hasPrefix */
  function checkExternalCommand(cmd, args, scoped, hasPrefix) {
    if (cmd === "eval") {
      const ev = (/** @type {string} */ t) => expandValues(t, scoped, false);
      const cands = depth < MAX_INLINE_DEPTH ? joinEvalCandidates(args, ev) : [];
      const branches = cands.map((s) => analyzeShell(s, scoped, loc, depth + 1, functions));
      if (!hasPrefix && branches.length > 0) {
        ({ values, functions } = mergeStates(branches));
      }
      return;
    }
    if (cmd === "bash" || cmd === "sh") {
      const inline = extractInlineShellScript(args);
      if (inline !== undefined && depth < MAX_INLINE_DEPTH) {
        analyzeShell(inline, scoped, loc, depth + 1);
      }
      return;
    }
    const download =
      (cmd === "curl" || cmd === "wget") &&
      [...downloadTargets(cmd, args)].some((arg) =>
        [...possibilities(arg)].some((u) => x86UrlPattern.test(u)),
      );
    const docker = cmd === "docker" && hasAmd64DockerPlatform(args, possibilities);
    if (download || docker) {
      const kind = download ? "download" : "Docker platform";
      throw new Error(
        `${loc}: home-linux-isolated can run on ARM64. Select the ${kind} by architecture or pin X64 in runs-on.`,
      );
    }
  }

  /** @param {Command} node */
  function visitLocalBuiltin(node) {
    const g = node.args.some((a) => a.type === "Word" && /^-[A-Za-z]*g[A-Za-z]*$/.test(a.value));
    const frame = g ? undefined : localFrames[localFrames.length - 1];
    for (const item of node.suffix) {
      if (item.type === "Assignment") {
        saveSlot(frame, item.name);
        applyAssignmentTo(values, item);
        forEachChild(item, visit);
      } else if (item.type === "Word") {
        forEachChild(item, visit);
        if (frame !== undefined && validIdentifier.test(item.value)) {
          saveSlot(frame, item.value);
          values.delete(item.value);
        }
      } else {
        visit(item);
      }
    }
  }

  /** @param {Command} node */
  function checkCommandInvocation(node) {
    if (node.name === undefined) {
      return;
    }
    const rawNames = [...expandWord(node.name, values, true)];
    const rawArgs = node.args.map((a) =>
      a.type === "Word" ? ([...expandWord(a, values, false)][0] ?? a.value) : a.text,
    );
    const prefixes = node.prefix.filter((item) => item.type === "Assignment");
    /** @param {string} rawName */
    const dispatchName = (rawName) => {
      if (rawName === "unset") {
        handleUnset(rawArgs, values, functions);
        return;
      }
      const cmdScope = cloneMap(values);
      for (const a of prefixes) {
        applyAssignmentTo(cmdScope, a);
      }
      const callFn = (/** @type {string} */ n) =>
        isolated(() => callFunction(n, rawArgs, prefixes));
      const branches = rawName.includes("$") ? [...functions.keys()].map(callFn) : [];
      if (branches.length > 0) {
        ({ values, functions } = mergeStates([{ values, functions }, ...branches]));
      } else if (functions.has(rawName)) {
        callFunction(rawName, rawArgs, prefixes);
      }
      const unwrapped = unwrapExecution(path.basename(rawName), rawArgs, cmdScope);
      if (unwrapped !== undefined) {
        checkExternalCommand(unwrapped.command, unwrapped.args, cmdScope, prefixes.length > 0);
      }
    };
    if (rawNames.length === 1 && rawNames[0] !== undefined) {
      dispatchName(rawNames[0]);
    } else if (rawNames.length > 1) {
      ({ values, functions } = mergeStates(rawNames.map((n) => isolated(() => dispatchName(n)))));
    }
  }

  /** @param {Command} node */
  function visitCommand(node) {
    const persist = node.name === undefined || persistentPrefixBuiltins.has(node.name.value);
    const visitItems = (/** @type {readonly SyntaxNode[]} */ items) => {
      for (const item of items) {
        if (item.type === "Assignment" && !persist) {
          forEachChild(item, visit);
        } else {
          visit(item);
        }
      }
    };
    visitItems(node.prefix);
    if (node.name === undefined) {
      visitItems(node.suffix);
      return;
    }
    forEachChild(node.name, visit);
    if (localBuiltins.has(node.name.value)) {
      visitLocalBuiltin(node);
      return;
    }
    visitItems(node.suffix);
    if (!persist) {
      checkCommandInvocation(node);
    }
  }

  /** @param {Case} node @param {string} arch */
  function visitKnownCase(node, arch) {
    let matched = false;
    let fallthrough = false;
    for (const item of node.items) {
      const hit = item.pattern.some((w) => path.matchesGlob(arch, caseGlobPattern(w, expand)));
      if (!fallthrough && !hit) {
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
    // Intentional invariant (PR #235 / cca2616): when an arch probe has no ARM64-matching arm,
    // fall through so x86_64-only `case` statements without ARM64 handling are rejected.
    if (probe.test(selector) && visitKnownCase(node, arm64For(selector))) {
      return;
    }
    const before = mergeStates([{ values, functions }]);
    /** @type {ShellState[]} */
    const finished = [];
    /** @type {ShellState | undefined} */
    let carry;
    for (const item of node.items) {
      ({ values, functions } = mergeStates(carry === undefined ? [before] : [before, carry]));
      visit(item.body);
      const after = { values, functions };
      if (item.terminator !== ";&") {
        finished.push(after);
      }
      carry = item.terminator === ";&" || item.terminator === ";;&" ? after : undefined;
    }
    const all = carry === undefined ? finished : [...finished, carry];
    const fallback = node.items.some((item) => item.pattern.some(isWildcardPattern));
    ({ values, functions } = mergeStates(fallback ? all : [...all, before]));
  }

  /** @param {If} node */
  function visitIf(node) {
    /** @type {ShellState[]} */
    const branches = [];
    for (const clause of [node, ...node.elif]) {
      visit(clause.clause);
      const target = architectureTest(clause, source, expand);
      if (target === true && branches.length === 0) {
        visit(clause.then);
        return;
      }
      if (target !== false) {
        branches.push(isolated(() => visit(clause.then)));
      }
      if (target === true) {
        ({ values, functions } = mergeStates(branches));
        return;
      }
    }
    if (node.else !== undefined) {
      visit(node.else);
    }
    ({ values, functions } = mergeStates([...branches, { values, functions }]));
  }

  /** @param {SyntaxNode} node */
  function visit(node) {
    if (node.type === "Function") {
      functions.set(node.name.value, boundFn(node.body));
    } else if (node.type === "Subshell") {
      isolated(() => visit(node.body));
    } else if ("script" in node && node.script !== undefined) {
      const inner = node.script;
      isolated(() => visit(inner));
    } else if (node.type === "Pipeline" && node.operators.length > 0) {
      for (const stage of node.commands) {
        isolated(() => visit(stage));
      }
    } else if (node.type === "Case") {
      visitCase(node);
    } else if (node.type === "If") {
      visitIf(node);
    } else if (node.type === "Assignment") {
      applyAssignmentTo(values, node);
      forEachChild(node, visit);
    } else if (node.type === "Command") {
      visitCommand(node);
    } else {
      forEachChild(node, visit);
    }
  }

  visit(parseShellChecked(source, loc));
  return { values, functions };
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
  visited.add(actionFile);
  try {
    const runs = c.readRecord(parseYamlRecord(actionFile).runs, `${actionFile}: missing runs`);
    if (runs.using === "composite") {
      const steps = readRecords(runs.steps, `${actionFile}: runs.steps`);
      checkStepsArchitecture(steps, env, `${loc} -> ${actionFile}`, true, visited);
    }
  } finally {
    visited.delete(actionFile);
  }
}

/** @param {Map<string, unknown>} env */
function envToValues(env) {
  const pairs = [...env].filter((e) => typeof e[1] === "string");
  return new Map(pairs.map(([k, v]) => [k, new Set([shellSource(String(v))])]));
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
        analyzeShell(step.run, envToValues(env), loc);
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
