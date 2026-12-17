import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { readArray, readRecord } from "./common.mjs";

// Node and the compiler can report the same directory through different aliases, for example
// /private/tmp and /tmp on macOS, so owned paths are compared canonically.
const root = realpathSync.native(fileURLToPath(new URL("..", import.meta.url)));
// Inventory maintained paths independently of compiler roots and tool ignores.
/** @param {string} directory @returns {string[]} */
function inventory(directory) {
  return readdirSync(join(root, directory), { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (
      ["node_modules", ".git", ".pi", ".npm-cache"].includes(entry.name) ||
      path === "evidence" ||
      path === "test/fixtures/fork-pack/scripts"
    ) {
      return [];
    }
    return entry.isDirectory() ? inventory(path) : [path];
  });
}
const maintained = inventory("");
const sources = maintained.filter((path) => /\.[cm]?[jt]sx?$/.test(path));
const records = maintained.filter(
  (path) => /\.(?:md|json|ya?ml)$/.test(path) && path !== "package-lock.json",
);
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
  noUnusedLocals: true,
  noUnusedParameters: true,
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
};
// Nested configurations and ignore files would otherwise relax or drop explicitly selected files.
const lintSelection = ["--no-ignore=all", "--deny-warnings"];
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

/** @param {string} project @param {readonly string[]} expected */
function verifyProject(project, expected) {
  const compiler = check("compiler", tsc, ["-p", project]);
  const membership = check("compiler membership", tsc, ["-p", project, "--listFilesOnly"], true);
  const owned = new Set(
    (membership.passed ? membership.stdout : "")
      .split(/\r?\n/)
      .filter((line) => line !== "")
      .map((file) => relative(root, realpathSync.native(file)))
      .filter(ownedSource)
      .filter((path) => /\.[cm]?[jt]sx?$/.test(path)),
  );
  console.log(
    `${project}/tsconfig.json: ${expected.length} maintained sources: ${expected.join(" ")}`,
  );
  const missingEntrypoints = expected.filter((file) => !owned.has(file));
  for (const file of missingEntrypoints) {
    console.log(`scope: ${file} is outside the compiler program`);
  }

  const shown = check("compiler config", tsc, ["-p", project, "--showConfig"], true);
  const effective = shown.passed ? readRecord(JSON.parse(shown.stdout), configMessage) : {};
  // Imported helpers can also belong to another project. Check roots against each owner.
  const roots = new Set(
    readArray(effective.files ?? [], configMessage).map((file) =>
      typeof file === "string" ? relative(root, resolve(root, project, file)) : "",
    ),
  );
  const unrooted = expected.filter((file) => !roots.has(file));
  if (unrooted.length > 0) {
    console.log(`${project}/tsconfig.json is missing project roots: ${unrooted.join(" ")}`);
  }
  const options = readRecord(effective.compilerOptions ?? {}, configMessage);
  const compilerViolations = [
    ...Object.entries({ ...requiredCompilerOptions, skipLibCheck: project === "scripts/observer" })
      .filter(([name, value]) => options[name] !== value)
      .map(([name, value]) => `tsconfig.json must set ${name} to ${String(value)}`),
    ...strictFamily
      .filter((name) => options[name] === false)
      .map((name) => `tsconfig.json must not disable ${name}`),
  ];
  for (const violation of compilerViolations) {
    console.log(`compiler config: ${violation}`);
  }

  return [
    compiler.passed,
    membership.passed,
    missingEntrypoints.length === 0,
    shown.passed,
    unrooted.length === 0,
    compilerViolations.length === 0,
  ].every(Boolean);
}
const primary = verifyProject(
  ".",
  sources.filter((path) => !path.startsWith("scripts/observer/")),
);
const observer = verifyProject(
  "scripts/observer",
  sources.filter((path) => path.startsWith("scripts/observer/")),
);
const lintArgs = ["-c", ".oxlintrc.json", "--type-aware", ...lintSelection, ...sources];
const lintFiles = check("lint scope", oxlint, ["--debug=files", ...lintArgs], true);
const linted = new Set(lintFiles.stdout.trimEnd().split(/\r?\n/));
const unlinted = sources.filter((file) => !linted.has(file));
for (const file of unlinted) {
  console.log(`scope: ${file} is outside the lint selection`);
}
const lint = check("lint", oxlint, lintArgs).passed;
const directives = directivesAbsent(sources);
const format = check("format", tool("oxfmt"), [
  "--check",
  "-c",
  ".oxfmtrc.json",
  "--no-ignore=all",
  ...sources,
  ...records,
]).passed;
if (existsSync(join(root, "oxlint-suppressions.json"))) {
  throw new Error("Remove bulk Oxlint suppressions");
}
if (
  ![primary, observer, lintFiles.passed, unlinted.length === 0, lint, directives, format].every(
    Boolean,
  )
) {
  process.exitCode = 1;
}
