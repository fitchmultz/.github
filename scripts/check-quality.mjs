import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { readArray, readRecord } from "./common.mjs";

// Node and the compiler can report the same directory through different aliases, for example
// /private/tmp and /tmp on macOS, so owned paths are compared canonically.
const root = realpathSync.native(fileURLToPath(new URL("..", import.meta.url)));
// The strict scope is these entrypoints and every owned module the compiler resolves from them.
const entrypoints = [
  "scripts/select-development-host.mjs",
  "scripts/check-quality.mjs",
  "scripts/oxlint-ts-comments.mjs",
];
const records = [
  ".oxfmtrc.json",
  ".oxlintrc.json",
  "tsconfig.json",
  "package.json",
  "AGENTS.md",
  "docs/code-quality.md",
  "docs/development.md",
];
const categories = [
  "correctness",
  "suspicious",
  "perf",
  "pedantic",
  "style",
  "restriction",
  "nursery",
];
const strictFamily = [
  "alwaysStrict",
  "noImplicitAny",
  "noImplicitThis",
  "strictBindCallApply",
  "strictBuiltinIteratorReturn",
  "strictFunctionTypes",
  "strictNullChecks",
  "strictPropertyInitialization",
  "useUnknownInCatchVariables",
];
const requiredCompilerOptions = {
  strict: true,
  noImplicitReturns: true,
  noFallthroughCasesInSwitch: true,
  noImplicitOverride: true,
  noUncheckedIndexedAccess: true,
  exactOptionalPropertyTypes: true,
  noUncheckedSideEffectImports: true,
  forceConsistentCasingInFileNames: true,
  allowJs: true,
  checkJs: true,
  noEmit: true,
  noCheck: false,
  skipLibCheck: false,
};
// Nested configurations and ignore files would otherwise relax or drop explicitly selected files.
const lintSelection = ["--no-ignore", "--deny-warnings"];
const configMessage = "Invalid tsc --showConfig output";
/**
 * @param {string} name
 * @param {string} [bin]
 */
const tool = (name, bin = name) => join(root, "node_modules", name, "bin", bin);
const tsc = tool("typescript", "tsc");
const oxlint = tool("oxlint");

/**
 * Runs one native check from the repository root and reports its actual exit.
 * @param {string} label
 * @param {string} script
 * @param {readonly string[]} args
 * @param {boolean} [quiet] Return stdout without printing it.
 * @returns {{ passed: boolean, stdout: string }}
 */
function check(label, script, args, quiet = false) {
  const result = spawnSync(process.execPath, [script, ...args], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "inherit"],
  });
  const stdout = typeof result.stdout === "string" ? result.stdout : "";
  if (!quiet) {
    process.stdout.write(stdout);
  }
  const exit = result.error === undefined ? String(result.status) : result.error.message;
  console.log(`${label}: exit ${exit}${result.signal === null ? "" : ` (${result.signal})`}`);
  return { passed: result.status === 0, stdout };
}

/**
 * @param {string} file
 * @returns {boolean}
 */
const ownedSource = (file) =>
  file !== "" &&
  !isAbsolute(file) &&
  !file.startsWith("..") &&
  !file.split(sep).includes("node_modules");

/**
 * Lints `files` with every rule off, so Oxlint reports each directive it would honor as unused.
 * The strict scope has no recorded quality exception that could authorize a directive.
 * @param {readonly string[]} files
 * @returns {boolean}
 */
function directivesAbsent(files) {
  const directory = mkdtempSync(join(tmpdir(), "strict-quality-"));
  const config = join(directory, "directives.json");
  try {
    writeFileSync(
      config,
      JSON.stringify({
        categories: Object.fromEntries(categories.map((category) => [category, "off"])),
        options: { reportUnusedDisableDirectives: "error", respectEslintDisableDirectives: true },
      }),
    );
    return check("directives", oxlint, ["-c", config, ...lintSelection, ...files]).passed;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/**
 * Checks formatting and confirms that Oxfmt selected every file: an ignore file excludes
 * explicitly listed paths without failing.
 * @param {readonly string[]} files
 * @returns {boolean}
 */
function formatted(files) {
  const result = check("format", tool("oxfmt"), ["--check", "-c", ".oxfmtrc.json", ...files]);
  const selected = /\bon (\d+) files?\b/.exec(result.stdout)?.[1];
  if (selected === String(files.length)) {
    return result.passed;
  }
  console.log(`format: checked ${selected ?? "no"} of ${files.length} selected files`);
  return false;
}

const compiler = check("compiler", tsc, ["-p", "tsconfig.json"]);
// The compiler's resolved program defines the strict scope, so every imported owned module is
// linted and formatted without a second hand-maintained file list.
const membership = check(
  "compiler membership",
  tsc,
  ["-p", "tsconfig.json", "--listFilesOnly"],
  true,
);
const owned = (membership.passed ? membership.stdout : "")
  .split(/\r?\n/)
  .filter((line) => line !== "")
  .map((file) => relative(root, realpathSync.native(file)))
  .filter(ownedSource);
console.log(`strict scope (${owned.length} files): ${owned.join(" ")}`);
const missingEntrypoints = entrypoints.filter((file) => !owned.includes(file));
for (const file of missingEntrypoints) {
  console.log(`scope: ${file} is outside the compiler program`);
}

const shown = check("compiler config", tsc, ["-p", "tsconfig.json", "--showConfig"], true);
const effective = shown.passed ? readRecord(JSON.parse(shown.stdout), configMessage) : {};
// Semantic lint receives compiler types only for root files of the project, not for files that
// the program reaches through imports.
const roots = new Set(
  readArray(effective.files ?? [], configMessage).map((file) =>
    typeof file === "string" ? relative(root, resolve(root, file)) : "",
  ),
);
const unrooted = owned.filter((file) => !roots.has(file));
if (unrooted.length > 0) {
  console.log(`tsconfig.json must list the strict scope in files: ${unrooted.join(" ")}`);
}
const options = readRecord(effective.compilerOptions ?? {}, configMessage);
const compilerViolations = [
  ...Object.entries(requiredCompilerOptions)
    .filter(([name, value]) => options[name] !== value)
    .map(([name, value]) => `tsconfig.json must set ${name} to ${String(value)}`),
  ...strictFamily
    .filter((name) => options[name] === false)
    .map((name) => `tsconfig.json must not disable ${name}`),
];
for (const violation of compilerViolations) {
  console.log(`compiler config: ${violation}`);
}

const lintArgs = ["-c", ".oxlintrc.json", "--type-aware", ...lintSelection, ...owned];
const lintFiles =
  owned.length > 0 ? check("lint scope", oxlint, ["--debug=files", ...lintArgs], true) : null;
const linted = new Set(lintFiles?.stdout.trimEnd().split(/\r?\n/));
const unlinted = owned.filter((file) => !linted.has(file));
for (const file of unlinted) {
  console.log(`scope: ${file} is outside the lint selection`);
}
const lint = owned.length > 0 && check("lint", oxlint, lintArgs).passed;
const directives = owned.length > 0 && directivesAbsent(owned);
const format = owned.length > 0 && formatted([...owned, ...records]);
if (owned.length === 0) {
  console.log("lint, directives, format: blocked (no compiler-resolved owned source)");
}
const passed = [
  compiler.passed,
  membership.passed,
  missingEntrypoints.length === 0,
  shown.passed,
  unrooted.length === 0,
  compilerViolations.length === 0,
  lintFiles?.passed === true,
  unlinted.length === 0,
  lint,
  directives,
  format,
];
if (passed.includes(false)) {
  process.exitCode = 1;
}
