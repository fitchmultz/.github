import {
  existsSync,
  lstatSync,
  mkdtempDisposableSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getNodeValue, parseTree } from "jsonc-parser";
import { parseSync } from "oxc-parser";
import { buildGraph, checkProgram } from "./quality-compiler-sandbox.mjs";
import { concurrently, consoleReporter, run, spawnCapture } from "./process.mjs";
import { errorMessage, isRecord, readArray, readRecord, string } from "./validation.mjs";
import { worktreePaths } from "./workspace.mjs";
import { tsCommentViolations } from "./oxlint-ts-comments.mjs";

/** @import { Stats } from "node:fs" */
/** @import { Reporter } from "./process.mjs" */
/** @import { ParseError } from "jsonc-parser" */

// Node and the compiler can report the same directory through different aliases, for example
// /private/tmp and /tmp on macOS, so owned paths are compared canonically.
const automation = realpathSync.native(fileURLToPath(new URL("..", import.meta.url)));
const root = realpathSync.native(process.cwd());
// The configuration job normally takes about one minute, including setup and tests.
export const defaultCheckTimeoutMs = 300_000;
const usage =
  "Usage: node scripts/check-quality.mjs [all|check|lint|format:check]\n\n" +
  "Options:\n  -h, --help  Show this help message\n";

const forkPackSnapshots = new Set([
  "test/fixtures/fork-pack/scripts/local-package-install.mjs",
  "test/fixtures/fork-pack/scripts/npm-command.mjs",
  "test/fixtures/fork-pack/scripts/package-artifacts.mjs",
  "test/fixtures/fork-pack/scripts/package-workspaces.mjs",
  "test/fixtures/fork-pack/scripts/release-packages.mjs",
]);

/** @param {boolean} trackedOnly */
export function inventory(trackedOnly) {
  const files = worktreePaths(root, trackedOnly).filter((path) => {
    if (root === automation && forkPackSnapshots.has(path)) {
      return false;
    }
    const entry = lstatSync(join(root, path), { throwIfNoEntry: false });
    return entry !== undefined && (entry.isFile() || entry.isSymbolicLink());
  });
  const sources = files.filter((path) => /\.[cm]?[jt]sx?$/.test(path));
  const configs = files.filter((file) => /(?:^|\/)tsconfig(?:\.[^/]+)?\.json$/.test(file));
  const records =
    root === automation
      ? files.filter((path) => /\.(?:md|jsonc?|ya?ml)$/.test(path) && path !== "package-lock.json")
      : [];
  return { files, sources, records, configs };
}
const categories = [
  "correctness",
  "suspicious",
  "perf",
  "pedantic",
  "style",
  "restriction",
  "nursery",
];
// Automation has one strict config; callers own the config hierarchy for their packages.
const selection = [...(root === automation ? ["--disable-nested-config"] : []), "--no-ignore=all"];
const lintSelection = [...selection, "--deny-warnings"];
const configMessage = "Invalid tsc --showConfig output";
const strictFamily = [
  "noImplicitAny",
  "strictNullChecks",
  "strictFunctionTypes",
  "strictBindCallApply",
  "strictBuiltinIteratorReturn",
  "strictPropertyInitialization",
  "noImplicitThis",
  "useUnknownInCatchVariables",
  "alwaysStrict",
];
/**
 * @param {string} name
 * @param {string} [bin]
 */
const tool = (name, bin = name) => join(automation, "node_modules", name, "bin", bin);
const oxlint = tool("oxlint");

/**
 * Runs one native check from the repository root and reports its actual exit.
 * @param {Reporter} output
 * @param {string} label
 * @param {string} script
 * @param {readonly string[]} args
 * @param {{ quiet?: boolean, cwd?: string, timeout?: number }} [options]
 * @returns {Promise<{ passed: boolean, stdout: string }>}
 */
async function check(
  script,
  output,
  label,
  args,
  { quiet = false, cwd = root, timeout = defaultCheckTimeoutMs } = {},
) {
  const result = await spawnCapture(process.execPath, [script, ...args], {
    cwd,
    timeout,
    // The type-aware Oxlint subprocess needs the pinned tsrs even in a separate checkout.
    env: {
      ...process.env,
      PATH: `${join(automation, "node_modules/.bin")}${delimiter}${process.env["PATH"] ?? ""}`,
    },
  });
  if (result.stderr !== "") {
    output.error(result.stderr);
  }
  if (!quiet) {
    output.write(result.stdout);
  }
  const exit = result.error === undefined ? String(result.status) : result.error.message;
  output.log(`${label}: exit ${exit}${result.signal === null ? "" : ` (${result.signal})`}`);
  return { passed: result.status === 0, stdout: result.stdout };
}

const checkCompiler = check.bind(undefined, tool("typescript", "tsc"));

/** @param {".oxlintrc" | ".oxfmtrc"} stem */
function configArgs(stem) {
  if (root !== automation) {
    return [];
  }
  // An explicit root config is safe here because automation intentionally disables nesting.
  const config = [`${stem}.json`, `${stem}.jsonc`].find((file) => existsSync(join(root, file)));
  return config === undefined ? [] : ["-c", config];
}

/**
 * Lints `files` with every rule off, so Oxlint reports each directive it would honor as unused.
 * The strict scope has no recorded quality exception that could authorize a directive.
 * @param {readonly string[]} files
 * @param {Reporter} output
 * @returns {Promise<boolean>}
 */
async function directivesAbsent(files, output) {
  using directory = mkdtempDisposableSync(join(tmpdir(), "strict-quality-"));
  const config = join(directory.path, "directives.json");
  writeFileSync(
    config,
    JSON.stringify({
      categories: Object.fromEntries(categories.map((category) => [category, "off"])),
      options: { reportUnusedDisableDirectives: "error", respectEslintDisableDirectives: true },
    }),
  );
  return (
    await check(oxlint, output, "directives", ["-c", config, ...lintSelection, "--", ...files])
  ).passed;
}

/** @param {string} file @param {string} source */
function parseForPolicy(file, source) {
  if (!file.endsWith("js") && !file.endsWith(".jsx")) {
    return parseSync(file, source);
  }
  // Oxlint accepts JSX in JavaScript files, including CommonJS.
  const initial = parseSync(file, source, {
    lang: "jsx",
    sourceType: file.endsWith(".cjs") ? "commonjs" : "unambiguous",
  });
  if ((file.endsWith(".js") || file.endsWith(".jsx")) && initial.errors.length > 0) {
    const commonjs = parseSync(file, source, { lang: "jsx", sourceType: "commonjs" });
    if (commonjs.errors.length === 0) {
      return commonjs;
    }
  }
  return initial;
}

/** @param {string} path @returns {Stats | undefined} */
function statOrUndefined(path) {
  try {
    return statSync(path, { throwIfNoEntry: false });
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      (error.code === "ENOENT" || error.code === "ENOTDIR" || error.code === "ELOOP")
    ) {
      return;
    }
    throw error;
  }
}

/**
 * Check parsed comments directly: Oxlint's native directives can suppress even a
 * rule run with a separate configuration and ESLint directives disabled.
 * @param {readonly string[]} files
 * @param {Reporter} output
 */
function baselinePolicy(files, output) {
  let passed = true;
  for (const file of files) {
    const fullPath = join(root, file);
    const stat = statOrUndefined(fullPath);
    if (stat === undefined) {
      output.errorLine(`${file}: missing symlink target`);
      passed = false;
      continue;
    }
    if (!stat.isFile()) {
      output.errorLine(`${file}: expected a regular file`);
      passed = false;
      continue;
    }
    const source = readFileSync(fullPath, "utf8");
    if (!/@ts-/i.test(source)) {
      continue;
    }
    const { comments, errors } = parseForPolicy(file, source);
    for (const error of errors) {
      output.errorLine(error.codeframe ?? `${file}: ${error.message}`);
      passed = false;
    }
    for (const comment of comments) {
      const baseLine = source.slice(0, comment.start).split(/\r\n|[\r\n\u2028\u2029]/).length;
      for (const violation of tsCommentViolations(file, comment.value)) {
        const line = baseLine + violation.lineOffset;
        output.errorLine(`${file}:${line}: repo-policy/ban-ts-comment: ${violation.message}`);
        passed = false;
      }
    }
  }
  return passed;
}

/** @param {string} fromFile @param {string} referencePath */
function resolveReferencePath(fromFile, referencePath) {
  const target = resolve(root, dirname(fromFile), referencePath);
  const directory = statOrUndefined(target)?.isDirectory() === true;
  return relative(root, directory ? join(target, "tsconfig.json") : target);
}

/** @param {string} project @param {string} stdout */
function parseShowConfig(project, stdout) {
  try {
    return readRecord(JSON.parse(stdout), configMessage);
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new SyntaxError(`${project}: ${configMessage}: ${error.message}`, { cause: error });
    }
    throw error;
  }
}

/** @param {string} project @param {Reporter} output */
async function effectiveProject(project, output) {
  const shown = await checkCompiler(
    output,
    "compiler config",
    ["-p", resolve(root, project), "--showConfig"],
    { quiet: true },
  );
  if (!shown.passed) {
    output.errorLine(`${project} ${shown.stdout}`);
  }
  const effective = shown.passed ? parseShowConfig(project, shown.stdout) : {};
  const roots = new Set(
    readArray(effective["files"] ?? [], configMessage).map((file) =>
      relative(root, resolve(root, dirname(project), string(file, configMessage))),
    ),
  );
  const options = readRecord(effective["compilerOptions"] ?? {}, configMessage);
  const references = readArray(effective["references"] ?? [], configMessage).map((reference) =>
    resolveReferencePath(
      project,
      string(readRecord(reference, configMessage)["path"], configMessage),
    ),
  );
  return { project, roots, options, references, passed: shown.passed };
}

/** @param {string} file @returns {Record<string, unknown> | undefined} */
export function readRawTsconfig(file) {
  try {
    const raw = readFileSync(resolve(root, file), "utf8").replace(/^\uFEFF/, "");
    /** @type {ParseError[]} */
    const errors = [];
    const tree = parseTree(raw, errors, { allowTrailingComma: true });
    if (errors.length > 0 || tree?.type !== "object") {
      return;
    }
    return readRecord(getNodeValue(tree));
  } catch {
    return;
  }
}

/** @param {string} fromFile @param {string} specifier */
function resolveLocalExtend(fromFile, specifier) {
  if (!specifier.startsWith(".")) {
    return;
  }
  const candidate = resolve(root, dirname(fromFile), specifier);
  const stat = statOrUndefined(candidate);
  if (stat?.isFile() === true) {
    return relative(root, candidate);
  }
  if (
    stat?.isDirectory() === true &&
    statOrUndefined(join(candidate, "tsconfig.json"))?.isFile() === true
  ) {
    return relative(root, join(candidate, "tsconfig.json"));
  }
  if (statOrUndefined(`${candidate}.json`)?.isFile() === true) {
    return relative(root, `${candidate}.json`);
  }
  return;
}

/** @param {Record<string, unknown>} raw */
function rawExtendsSpecs(raw) {
  if (typeof raw["extends"] === "string") {
    return [raw["extends"]];
  }
  return Array.isArray(raw["extends"])
    ? raw["extends"].filter((spec) => typeof spec === "string")
    : [];
}

/** @param {string} file @param {Record<string, unknown>} raw */
function rawReferencePaths(file, raw) {
  if (!Array.isArray(raw["references"])) {
    return [];
  }
  /** @type {string[]} */
  const targets = [];
  for (const reference of raw["references"]) {
    if (isRecord(reference) && typeof reference["path"] === "string") {
      targets.push(resolveReferencePath(file, reference["path"]));
    }
  }
  return targets;
}

/** @param {readonly string[]} configs */
function extendsOnlyBases(configs) {
  /** @type {Map<string, Record<string, unknown> | undefined>} */
  const rawByPath = new Map();
  /** @type {Set<string>} */
  const extended = new Set();
  const pending = [...configs];
  for (const file of pending) {
    if (rawByPath.has(file)) {
      continue;
    }
    const raw = readRawTsconfig(file);
    rawByPath.set(file, raw);
    if (raw === undefined) {
      continue;
    }
    for (const spec of rawExtendsSpecs(raw)) {
      const target = resolveLocalExtend(file, spec);
      if (target !== undefined) {
        extended.add(target);
        pending.push(target);
      }
    }
    pending.push(...rawReferencePaths(file, raw));
  }
  return new Set(
    configs.filter((file) => {
      const raw = rawByPath.get(file);
      return (
        extended.has(file) &&
        raw !== undefined &&
        raw["files"] === undefined &&
        raw["include"] === undefined &&
        raw["references"] === undefined
      );
    }),
  );
}

/** @param {string} file */
function isDeclarationFile(file) {
  const name = basename(file);
  // TypeScript also treats arbitrary-extension declarations such as style.d.css.ts as declarations.
  return (
    name.endsWith(".d.mts") ||
    name.endsWith(".d.cts") ||
    (name.endsWith(".ts") && name.includes(".d."))
  );
}

/**
 * @param {Awaited<ReturnType<typeof effectiveProject>>} config
 * @param {readonly string[]} expected
 * @param {Reporter} output
 * @param {Awaited<ReturnType<typeof buildGraph>>} [graph]
 */
async function verifyProject({ project, roots, options, passed }, expected, output, graph) {
  if (!passed || expected.length === 0) {
    return passed;
  }
  const compiler =
    graph ?? (await checkProgram(root, project, options, expected, output, checkCompiler));
  output.log(`${project}: ${expected.length} maintained sources: ${expected.join(" ")}`);
  const missingEntrypoints = compiler.passed
    ? expected.filter((file) => !compiler.program.has(file))
    : [];
  for (const file of missingEntrypoints) {
    output.log(`scope: ${file} is outside the compiler program`);
  }

  // Imported helpers can also belong to another project. Check roots against each owner.
  const unrooted = expected.filter((file) => !roots.has(file));
  if (unrooted.length > 0) {
    output.log(`${project} is missing project roots: ${unrooted.join(" ")}`);
  }
  const libs = readArray(options["lib"] ?? [], configMessage);
  const disabled = [
    ...[
      "strict",
      "noUnusedLocals",
      "noUnusedParameters",
      "noImplicitReturns",
      "noFallthroughCasesInSwitch",
      "noImplicitOverride",
      "noUncheckedIndexedAccess",
      "noPropertyAccessFromIndexSignature",
      "exactOptionalPropertyTypes",
      "noUncheckedSideEffectImports",
      "forceConsistentCasingInFileNames",
      "verbatimModuleSyntax",
      ...(root === automation ? ["erasableSyntaxOnly"] : []),
    ].filter((option) => options[option] !== true),
    ...(libs.includes("es2025") || libs.includes("esnext") ? [] : ["ES2025 or ESNext"]),
    ...(libs.includes("esnext.disposable") ? [] : ["ESNext.Disposable"]),
    // --showConfig omits options implied by strict, but includes explicit overrides.
    ...strictFamily.filter((option) => options[option] === false),
  ];
  if (disabled.length > 0) {
    output.log(`${project}: must enable ${disabled.join(", ")}`);
  }
  const notDisabled = ["allowUnusedLabels", "allowUnreachableCode"].filter(
    (option) => options[option] !== false,
  );
  if (notDisabled.length > 0) {
    output.log(`${project}: must disable ${notDisabled.join(", ")}`);
  }
  // A file can be present in the program without being checked.
  const unchecked = expected.filter(
    (file) =>
      options["noCheck"] === true ||
      (/\.[cm]?jsx?$/.test(file) && (options["allowJs"] !== true || options["checkJs"] !== true)) ||
      (options["skipLibCheck"] === true && isDeclarationFile(file)),
  );
  if (unchecked.length > 0) {
    output.log(`${project} skips type checking: ${unchecked.join(" ")}`);
  }

  return [
    compiler.passed,
    missingEntrypoints.length === 0,
    unrooted.length === 0,
    disabled.length === 0,
    notDisabled.length === 0,
    unchecked.length === 0,
  ].every((result) => result);
}

/**
 * @param {readonly string[]} sources
 * @param {Reporter} output
 */
async function typecheckAutomation(sources, output) {
  const primary = await verifyProject(
    await effectiveProject("./tsconfig.json", output),
    sources.filter((path) => !path.startsWith("scripts/observer/")),
    output,
  );
  const observer = await verifyProject(
    await effectiveProject("scripts/observer/tsconfig.json", output),
    sources.filter((path) => path.startsWith("scripts/observer/")),
    output,
  );
  return primary && observer;
}

/**
 * @param {ReturnType<typeof inventory>} scope
 * @param {Reporter} output
 */
async function typecheckSolution({ files, configs, sources }, output) {
  // A solution can have no roots and reference arbitrarily named project files.
  // Expand the graph once, without writing build outputs or .tsbuildinfo into the checkout.
  const skippedBases = extendsOnlyBases(configs);
  const paths = new Set(configs.filter((config) => !skippedBases.has(config)));
  /** @type {Awaited<ReturnType<typeof effectiveProject>>[]} */
  const projects = [];
  for (const path of paths) {
    const project = await effectiveProject(path, output);
    projects.push(project);
    for (const reference of project.references) {
      paths.add(reference);
    }
  }
  const configsPassed = projects.every(({ passed }) => passed);
  const missing = configsPassed
    ? sources.filter((file) => !projects.some(({ roots }) => roots.has(file)))
    : [];
  if (missing.length > 0) {
    output.errorLine(`tsconfig: missing project roots: ${missing.join(" ")}`);
  }
  const graph = new Set(
    projects.flatMap(({ project, references }) =>
      references.length === 0 ? [] : [project, ...references],
    ),
  );
  const build =
    configsPassed && graph.size > 0
      ? await buildGraph(
          root,
          files,
          projects.filter(({ project }) => graph.has(project)),
          output,
          checkCompiler,
        )
      : undefined;
  const results = [];
  for (const project of projects) {
    if (!configsPassed && graph.has(project.project)) {
      continue;
    }
    results.push(
      await verifyProject(
        project,
        sources.filter((file) => project.roots.has(file)),
        output,
        graph.has(project.project) ? build : undefined,
      ),
    );
  }
  return (
    configsPassed &&
    missing.length === 0 &&
    build?.passed !== false &&
    results.every((result) => result)
  );
}

/** @param {ReturnType<typeof inventory>} scope @param {Reporter} output */
async function typecheck(scope, output) {
  return root === automation
    ? typecheckAutomation(scope.sources, output)
    : typecheckSolution(scope, output);
}

/** @param {readonly string[]} sources @param {Reporter} output */
async function lintSources(sources, output) {
  const lintArgs = [...configArgs(".oxlintrc"), "--type-aware", ...lintSelection, "--", ...sources];
  const lintFiles = await check(oxlint, output, "lint scope", ["--debug=files", ...lintArgs], {
    quiet: true,
  });
  const linted = new Set(lintFiles.stdout.split(/\r?\n/).filter(Boolean));
  const unlinted = lintFiles.passed ? sources.filter((file) => !linted.has(file)) : [];
  for (const file of unlinted) {
    output.log(`scope: ${file} is outside the lint selection`);
  }
  /** @type {((reporter: Reporter) => Promise<boolean>)[]} */
  const tasks = [
    async (/** @type {Reporter} */ report) =>
      (await check(oxlint, report, "lint", lintArgs)).passed,
    async (/** @type {Reporter} */ report) =>
      root === automation ? directivesAbsent(sources, report) : baselinePolicy(sources, report),
  ];
  const [lint, policy] = await concurrently(output, tasks);
  return lintFiles.passed && unlinted.length === 0 && lint === true && policy === true;
}

function bulkSuppressions() {
  // Unlike source inventory, include gitignored local suppressions that the linter could read.
  const paths = run(
    "git",
    [
      "ls-files",
      "-z",
      "--cached",
      "--others",
      "--deduplicate",
      "--exclude=node_modules/",
      "--",
      ":(glob)**/oxlint-suppressions.json",
    ],
    { cwd: root, quiet: true },
  );
  return paths
    .split("\0")
    .filter((path) => path !== "" && statOrUndefined(join(root, path))?.isFile() === true);
}

/**
 * @param {ReturnType<typeof inventory>} scope
 * @param {string} [task]
 * @param {Reporter} [reporter]
 */
export async function checkQuality(scope, task = "all", reporter = consoleReporter) {
  const { sources, records } = scope;
  if (!["all", "check", "lint", "format:check"].includes(task)) {
    throw new Error(`Unknown quality check: ${task}`);
  }
  /** @param {string} name */
  const skip = (name) => task !== "all" && task !== name;
  /** @type {((output: Reporter) => Promise<boolean>)[]} */
  const tasks = [];
  if (!skip("check")) {
    tasks.push((output) => typecheck(scope, output));
  }
  if (!skip("lint")) {
    const suppressions = bulkSuppressions();
    if (suppressions.length > 0) {
      reporter.errorLine(`Remove bulk Oxlint suppressions: ${suppressions.sort().join(", ")}`);
      return false;
    }
    if (sources.length > 0) {
      tasks.push((output) => lintSources(sources, output));
    }
  }
  if (sources.length + records.length > 0 && !skip("format:check")) {
    tasks.push(
      async (output) =>
        (
          await check(tool("oxfmt"), output, "format", [
            "--check",
            ...configArgs(".oxfmtrc"),
            ...selection,
            "--",
            ...sources,
            ...records,
          ])
        ).passed,
    );
  }
  const results = await concurrently(reporter, tasks);
  return results.every((passed) => passed);
}

/** @param {readonly string[]} args */
async function runCli(args) {
  if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
    process.stdout.write(usage);
    return;
  }
  if (args[0]?.startsWith("-") === true && args[0] !== "--help" && args[0] !== "-h") {
    process.stderr.write(`Unknown option: ${args[0]}\n${usage}`);
    process.exitCode = 1;
    return;
  }
  if (args.length > 1) {
    process.stderr.write(`Unexpected arguments: ${args.slice(1).join(" ")}\n${usage}`);
    process.exitCode = 1;
    return;
  }
  if (!(await checkQuality(inventory(false), args[0]))) {
    process.exitCode = 1;
  }
}

if (import.meta.main) {
  try {
    await runCli(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${errorMessage(error)}\n`);
    process.exitCode = 1;
  }
}
