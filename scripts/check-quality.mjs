import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readArray, readRecord, worktreePaths } from "./common.mjs";

// Node and the compiler can report the same directory through different aliases, for example
// /private/tmp and /tmp on macOS, so owned paths are compared canonically.
const root = realpathSync.native(fileURLToPath(new URL("..", import.meta.url)));
const maintained = worktreePaths(root).filter(
  (path) => !path.startsWith("test/fixtures/fork-pack/scripts/") && existsSync(join(root, path)),
);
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
// Nested configurations and ignore files would otherwise relax or drop explicitly selected files.
const lintSelection = ["--no-ignore=all", "--deny-warnings"];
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
 * TypeScript's include globs don't read Git ignores. Select roots from Git while still
 * following imports. Keep the temporary project local so TypeScript can resolve @types/node.
 * @param {string} project
 * @param {readonly string[]} files
 */
function checkProgram(project, files) {
  const directory = mkdtempSync(join(root, "node_modules", ".quality-"));
  try {
    writeFileSync(
      join(directory, "tsconfig.json"),
      JSON.stringify({
        extends: join(root, project, "tsconfig.json"),
        include: [],
        files: files.map((file) => join(root, file)),
      }),
    );
    const compiler = check("compiler", tsc, ["-p", directory, "--noEmit"]);
    const membership = check(
      "compiler membership",
      tsc,
      ["-p", directory, "--listFilesOnly"],
      true,
    );
    return { compiler, membership };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/** @param {string} project @param {readonly string[]} expected */
function verifyProject(project, expected) {
  const { compiler, membership } = checkProgram(project, expected);
  const program = new Set(
    (membership.passed ? membership.stdout : "")
      .split(/\r?\n/)
      .filter((line) => line !== "")
      .map((file) => relative(root, realpathSync.native(file))),
  );
  console.log(
    `${project}/tsconfig.json: ${expected.length} maintained sources: ${expected.join(" ")}`,
  );
  const missingEntrypoints = expected.filter((file) => !program.has(file));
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
  const disabled = [
    ...["strict", "noUncheckedIndexedAccess", "exactOptionalPropertyTypes"].filter(
      (option) => options[option] !== true,
    ),
    // --showConfig omits options implied by strict, but includes explicit overrides.
    ...strictFamily.filter((option) => options[option] === false),
  ];
  if (disabled.length > 0) {
    console.log(`${project}/tsconfig.json: must enable ${disabled.join(", ")}`);
  }
  // A file can be present in the program without being checked.
  const unchecked = expected.filter(
    (file) =>
      options.noCheck === true ||
      (/\.[cm]?jsx?$/.test(file) && (options.allowJs !== true || options.checkJs !== true)) ||
      (/\.d\.[cm]?ts$/.test(file) && options.skipLibCheck === true),
  );
  if (unchecked.length > 0) {
    console.log(`${project}/tsconfig.json skips type checking: ${unchecked.join(" ")}`);
  }

  return [
    compiler.passed,
    membership.passed,
    missingEntrypoints.length === 0,
    shown.passed,
    unrooted.length === 0,
    disabled.length === 0,
    unchecked.length === 0,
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
