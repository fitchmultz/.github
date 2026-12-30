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

/** @typedef {{ readonly type: "literal", readonly value: string }} Literal */
/** @typedef {{ readonly type: "concat", readonly parts: readonly Expr[] }} Concatenation */
/** @typedef {{ readonly type: "choice", readonly options: readonly [Expr, ...Expr[]] }} Choice */
/** @typedef {{ readonly type: "fallback", readonly expr: Expr, readonly fallback: string }} Fallback */
/** @typedef {Literal | Concatenation | Choice | Fallback} Expr */
/** @typedef {Map<string, Expr>} Values */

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

/** @typedef {(ch: string) => bigint} CharStep */
/** @typedef {{ readonly stateCount: number, readonly startMask: bigint, readonly acceptMask: bigint, readonly stepChar: (state: number, ch: string) => bigint }} Nfa */

/** @param {number} state */
const bit = (state) => 1n << BigInt(state);

/** @param {readonly (CharStep | undefined)[]} edges @param {bigint} acceptMask @param {bigint} [startMask] @returns {Nfa} */
const machine = (edges, acceptMask, startMask = bit(0)) => ({
  stateCount: edges.length,
  startMask,
  acceptMask,
  stepChar: (state, ch) => edges[state]?.(ch) ?? 0n,
});

/** @param {string} text @param {number} [start] @param {number} [end] */
function literalSteps(text, start = 0, end = start + text.length) {
  return text.split("").map((expected, i) => {
    const next = bit(i === text.length - 1 ? end : start + i + 1);
    return (/** @type {string} */ ch) => (ch === expected ? next : 0n);
  });
}

/** @param {string} text */
const exactNfa = (text) => machine([...literalSteps(text), undefined], bit(text.length));

/** @type {WeakMap<Expr, boolean>} */
const nullable = new WeakMap();

/** @param {Expr} expr @returns {boolean} */
function canBeEmpty(expr) {
  const cached = nullable.get(expr);
  if (cached !== undefined) {
    return cached;
  }
  const result =
    (expr.type === "literal" && expr.value === "") ||
    (expr.type === "concat" && expr.parts.every(canBeEmpty)) ||
    (expr.type === "choice" && expr.options.some(canBeEmpty)) ||
    (expr.type === "fallback" && expr.fallback === "" && canBeEmpty(expr.expr));
  nullable.set(expr, result);
  return result;
}

/** @type {WeakMap<Expr, boolean>} */
const ambiguous = new WeakMap();

/** @param {Expr} expr @returns {boolean} */
function hasChoice(expr) {
  const cached = ambiguous.get(expr);
  if (cached !== undefined) {
    return cached;
  }
  const result =
    expr.type === "choice" ||
    (expr.type === "concat" && expr.parts.some(hasChoice)) ||
    (expr.type === "fallback" && hasChoice(expr.expr));
  ambiguous.set(expr, result);
  return result;
}

/** @param {Expr} root @param {Nfa} nfa */
function matchNfa(root, nfa) {
  /** @type {Map<Expr, (bigint | undefined)[]>} */
  const memo = new Map();

  /** @param {bigint} mask @param {(state: number) => bigint} step */
  function advance(mask, step) {
    let next = 0n;
    for (
      let state = 0, bits = mask;
      state < nfa.stateCount && bits !== 0n;
      state += 1, bits >>= 1n
    ) {
      if ((bits & 1n) !== 0n) {
        const successors = step(state);
        next |= successors;
      }
    }
    return next;
  }

  /** @param {string} text @param {number} state */
  function stepText(text, state) {
    let active = bit(state);
    for (let i = 0; active !== 0n && i < text.length; i += 1) {
      active = advance(active, (s) => nfa.stepChar(s, text.charAt(i)));
    }
    return active;
  }

  /** @param {readonly Expr[]} parts @param {number} state */
  function stepConcat(parts, state) {
    let active = 0n;
    let stillEmpty = true;
    for (const part of parts) {
      const emptyPart = canBeEmpty(part);
      let next = advance(active, (s) => stepNonEmpty(part, s));
      if (emptyPart) {
        next |= active;
      }
      if (stillEmpty) {
        const successors = stepNonEmpty(part, state);
        next |= successors;
      }
      active = next;
      stillEmpty &&= emptyPart;
      if (active === 0n && !stillEmpty) {
        break;
      }
    }
    return active;
  }

  /** @param {Expr} expr @param {number} state @returns {bigint} */
  function stepNonEmpty(expr, state) {
    const entries = memo.get(expr) ?? [];
    const cached = entries[state];
    if (cached !== undefined) {
      return cached;
    }
    let result;
    switch (expr.type) {
      case "literal":
        result = expr.value === "" ? 0n : stepText(expr.value, state);
        break;
      case "concat":
        result = stepConcat(expr.parts, state);
        break;
      case "choice":
        result = 0n;
        for (const option of expr.options) {
          const successors = stepNonEmpty(option, state);
          result |= successors;
        }
        break;
      case "fallback":
        result =
          stepNonEmpty(expr.expr, state) |
          (canBeEmpty(expr.expr) && expr.fallback !== "" ? stepText(expr.fallback, state) : 0n);
        break;
    }
    entries[state] = result;
    memo.set(expr, entries);
    return result;
  }

  // Track empty paths separately so a fallback cannot retain its empty input.
  const reached = advance(nfa.startMask, (state) => stepNonEmpty(root, state));
  const emptyPaths = canBeEmpty(root) ? nfa.startMask : 0n;
  return ((reached | emptyPaths) & nfa.acceptMask) !== 0n;
}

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

const HTTP_START = 19;
const PATH_BOUNDARY = 29;
const PATH_ALNUM = 30;
const PENDING_BOUNDARY = 41;
const ACCEPTED = 42;
const hostChar = /[^/\s"'?#]/;
const alnum = /[a-z0-9]/;

/** @param {string} ch @param {boolean} leftBoundary */
function stepUrlPath(ch, leftBoundary) {
  if (/[\s"']/.test(ch)) {
    return 0n;
  }
  const continuing = bit(alnum.test(ch) ? PATH_ALNUM : PATH_BOUNDARY);
  return leftBoundary
    ? continuing | (ch === "a" ? bit(31) : 0n) | (ch === "x" ? bit(35) : 0n)
    : continuing;
}

/** @type {readonly CharStep[]} */
const downloadEdges = [
  // 0–18: case-sensitive curl/wget option prefixes.
  ...literalSteps("--url=", 0, HTTP_START),
  ...literalSteps("--expand-url=", 6, HTTP_START),
  // 19–30: scheme, nonempty host, and path/query/fragment boundary.
  ...literalSteps("http", HTTP_START),
  (ch) => (ch === "s" ? bit(24) : literalColon(ch)),
  literalColon,
  ...literalSteps("//", 25),
  (ch) => (hostChar.test(ch) ? bit(28) : 0n),
  (ch) => (hostChar.test(ch) ? bit(28) : urlPathStart(ch)),
  (ch) => stepUrlPath(ch, true),
  (ch) => stepUrlPath(ch, false),
  // 31–42: architecture tokens and their right boundary.
  ...literalSteps("md64", 31, PENDING_BOUNDARY),
  (ch) => (ch === "8" ? bit(36) : shortX86(ch)),
  ...literalSteps("6", 36),
  (ch) => (ch === "_" || ch === "-" ? bit(38) : 0n),
  ...literalSteps("64", 38, PENDING_BOUNDARY),
  ...literalSteps("4", 40, PENDING_BOUNDARY),
  (ch) => (alnum.test(ch) ? 0n : bit(ACCEPTED)),
  () => bit(ACCEPTED),
];

/** @param {string} ch */
function literalColon(ch) {
  return ch === ":" ? bit(25) : 0n;
}
/** @param {string} ch */
function urlPathStart(ch) {
  return /[/?#]/.test(ch) ? bit(PATH_BOUNDARY) : 0n;
}
/** @param {string} ch */
function shortX86(ch) {
  return ch === "6" ? bit(40) : 0n;
}

/** @param {"plain" | "wget" | "curl"} mode @returns {Nfa} */
function x86DownloadNfa(mode) {
  return {
    stateCount: downloadEdges.length,
    startMask: bit(HTTP_START) | (mode === "plain" ? 0n : bit(0)) | (mode === "curl" ? bit(6) : 0n),
    acceptMask: bit(PENDING_BOUNDARY) | bit(ACCEPTED),
    stepChar: (state, ch) =>
      downloadEdges[state]?.(state >= HTTP_START && /[A-Z]/.test(ch) ? ch.toLowerCase() : ch) ?? 0n,
  };
}

const downloadNfas = {
  plain: x86DownloadNfa("plain"),
  wget: x86DownloadNfa("wget"),
  curl: x86DownloadNfa("curl"),
};
const doubleDashNfa = exactNfa("--");
const startsWithDashNfa = machine([(ch) => (ch === "-" ? bit(1) : 0n), () => bit(1)], bit(1));

/** @param {RegExp} takesValue @param {boolean} [allowDash] */
function shortValueNfa(takesValue, allowDash = false) {
  const next = (/** @type {string} */ ch) => (takesValue.test(ch) ? bit(3) : bit(2));
  return machine(
    [
      (ch) => (ch === "-" ? bit(1) : 0n),
      (ch) => (ch === "-" ? 0n : next(ch)),
      (ch) => (!allowDash && ch === "-" ? 0n : next(ch)),
      undefined,
    ],
    bit(3),
  );
}

// curl -O takes no value, unlike wget -O. An attached value must not consume the next argument.
const shortDownloadOpts = {
  curl: shortValueNfa(/[AbcCdDeEFHhKmoPQrTtuUwXxyYz]/, true),
  wget: shortValueNfa(/[aABDeilnoOPQRtTUwX]/, true),
};
/** @param {string} names */
const longOptions = (names) => names.split(" ").map((name) => exactNfa(`--${name}`));
const longDownloadOpts = longOptions(
  "header referer user-agent data output output-document output-file post-data body-data cookie proxy request form json url-query proxy-header write-out dump-header upload-file",
);
const dataOption = "--data-";
const dataOptionNfa = machine(
  [
    ...literalSteps(dataOption),
    (ch) => (/[\w-]/.test(ch) ? bit(dataOption.length + 1) : 0n),
    (ch) => (/[\w-]/.test(ch) ? bit(dataOption.length + 1) : 0n),
  ],
  bit(dataOption.length + 1),
);

/** @param {"curl" | "wget"} cmd @param {Expr} arg */
function isDownloadOpt(cmd, arg) {
  return (
    matchNfa(arg, startsWithDashNfa) &&
    (matchNfa(arg, shortDownloadOpts[cmd]) ||
      matchNfa(arg, dataOptionNfa) ||
      longDownloadOpts.some((nfa) => matchNfa(arg, nfa)))
  );
}

/** @param {"curl" | "wget"} cmd @param {readonly Expr[]} args */
function hasX86DownloadTarget(cmd, args) {
  let options = true;
  let skip = false;
  for (const arg of args) {
    if (skip) {
      skip = false;
      continue;
    }
    if (matchNfa(arg, downloadNfas[options ? cmd : "plain"])) {
      return true;
    }
    if (options && !hasChoice(arg)) {
      options = !matchNfa(arg, doubleDashNfa);
      skip = options && isDownloadOpt(cmd, arg);
    }
  }
  return false;
}

/** @param {number} state @param {CharStep | undefined} next @returns {CharStep} */
const skipSpace = (state, next) => (ch) => (/\s/.test(ch) ? bit(state) : (next?.(ch) ?? 0n));

/** @param {string} command @param {string} [arg] */
function commandProbeNfa(command, arg) {
  /** @type {(CharStep | undefined)[]} */
  const edges = literalSteps("$(");
  const [first, ...rest] = literalSteps(command, edges.length);
  edges.push(skipSpace(edges.length, first), ...rest);
  if (arg !== undefined) {
    const argStart = edges.length + 1;
    const [firstArg, ...restArg] = literalSteps(arg, argStart);
    edges.push(
      (ch) => (/\s/.test(ch) ? bit(argStart) : 0n),
      skipSpace(argStart, firstArg),
      ...restArg,
    );
  }
  const close = edges.length;
  edges.push(
    skipSpace(close, (ch) => (ch === ")" ? bit(close + 1) : 0n)),
    undefined,
  );
  return machine(edges, bit(close + 1));
}

/** @type {readonly [string, readonly Nfa[]][]} */
const architectureProbes = [
  ["ARM64", [exactNfa("$RUNNER_ARCH"), exactNfa("${RUNNER_ARCH}")]],
  ["aarch64", [commandProbeNfa("uname", "-m"), commandProbeNfa("arch")]],
  ["arm64", [commandProbeNfa("dpkg", "--print-architecture")]],
];

/** @param {Expr} expr */
function probeArm64(expr) {
  if (hasChoice(expr)) {
    return;
  }
  return architectureProbes.find(([, probes]) => probes.some((nfa) => matchNfa(expr, nfa)))?.[0];
}

/** @param {string} ch */
const archLiteral = (ch) => (/[A-Za-z0-9._-]/.test(ch) ? bit(1) : 0n);
const archLiteralNfa = machine([archLiteral, archLiteral], bit(1));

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
  const expr = wordExpr(word, values);
  if (hasChoice(expr)) {
    return;
  }
  const singleQuoted = word.parts?.every((part) => part.type === "SingleQuoted") === true;
  return {
    expr,
    arm: singleQuoted ? undefined : probeArm64(expr),
    isLiteral: matchNfa(expr, archLiteralNfa),
  };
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
  const [probeSide, archSide] = a.arm === undefined ? [b, a] : [a, b];
  if (probeSide.arm === undefined || !archSide.isLiteral) {
    return;
  }
  return (
    matchNfa(archSide.expr, exactNfa(probeSide.arm)) !==
    ((negations + Number(operator === "!=")) % 2 === 1)
  );
}

const containsVvNfa = machine([(ch) => (/[vV]/.test(ch) ? bit(1) : bit(0)), () => bit(1)], bit(1));
const envAssignNfa = machine(
  [
    (ch) => (/[A-Za-z_]/.test(ch) ? bit(1) : 0n),
    (ch) => (ch === "=" ? bit(2) : envNamePart(ch)),
    () => bit(2),
  ],
  bit(2),
);

/** @param {string} ch */
function envNamePart(ch) {
  return /\w/.test(ch) ? bit(1) : 0n;
}

const sudoOpts = [
  shortValueNfa(/[ugCDhprtTU]/),
  ...longOptions("user group close-from chdir host prompt role type command-timeout other-user"),
];
const envOpts = [
  shortValueNfa(/[uC]/),
  ...longOptions("unset chdir block-signal default-signal ignore-signal argv0"),
];
const commandNames = ["curl", "wget", "docker", "sudo", "env", "command"];
const basenameNfas = commandNames.map((name) => ({
  name,
  nfa: machine(
    [
      (ch) => (ch === "/" ? bit(0) | bit(1) : bit(0)),
      ...literalSteps(name, 1),
      (ch) => (ch === "/" ? bit(name.length + 1) : 0n),
    ],
    bit(name.length + 1),
    bit(0) | bit(1),
  ),
}));

/** @param {string} wrapper @param {Expr[]} args */
function stripWrapper(wrapper, args) {
  const opts = wrapper === "sudo" ? sudoOpts : envOpts;
  while (args[0] !== undefined && !hasChoice(args[0]) && matchNfa(args[0], startsWithDashNfa)) {
    const opt = args[0];
    args.shift();
    if (matchNfa(opt, doubleDashNfa)) {
      break;
    }
    if (wrapper === "command") {
      if (matchNfa(opt, containsVvNfa)) {
        return false;
      }
    } else if (opts.some((nfa) => matchNfa(opt, nfa))) {
      args.shift();
    }
  }
  if (wrapper !== "command") {
    while (args[0] !== undefined && !hasChoice(args[0]) && matchNfa(args[0], envAssignNfa)) {
      args.shift();
    }
  }
  return true;
}

/** @param {string} name @param {Expr[]} args */
function unwrapExecution(name, args) {
  let command = name;
  while (command === "sudo" || command === "env" || command === "command") {
    if (!stripWrapper(command, args)) {
      return;
    }
    const next = args.shift();
    if (next === undefined || hasChoice(next)) {
      return;
    }
    const matched = basenameNfas.find(({ nfa }) => matchNfa(next, nfa));
    if (matched === undefined) {
      return;
    }
    command = matched.name;
  }
  return { command, args };
}

const platformEqAmd64Nfa = exactNfa("--platform=linux/amd64");
const platformFlagNfa = exactNfa("--platform");
const linuxAmd64Nfa = exactNfa("linux/amd64");

/** @param {readonly Expr[]} args */
function selectsAmd64Platform(args) {
  const end = args.findIndex((arg) => !hasChoice(arg) && matchNfa(arg, doubleDashNfa));
  const flags = end < 0 ? args : args.slice(0, end);
  return flags.some((arg, i) => {
    const next = flags[i + 1];
    return (
      matchNfa(arg, platformEqAmd64Nfa) ||
      (next !== undefined && matchNfa(arg, platformFlagNfa) && matchNfa(next, linuxAmd64Nfa))
    );
  });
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
    const arm = probeArm64(wordExpr(node.word, values));
    const patterns = node.items.map((item) => item.pattern.map(caseGlobPattern));
    if (arm !== undefined) {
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
    if (!commandNames.includes(name)) {
      return;
    }
    const invocation = unwrapExecution(
      name,
      node.args.map((arg) => (arg.type === "Word" ? wordExpr(arg, values) : literal(arg.text))),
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
