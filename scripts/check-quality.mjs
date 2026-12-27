import { spawnSync } from "node:child_process";
import {
  constants,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempDisposableSync,
  readdirSync,
  realpathSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { readArray, readRecord, string, worktreePaths } from "./common.mjs";

// Node and the compiler can report the same directory through different aliases, for example
// /private/tmp and /tmp on macOS, so owned paths are compared canonically.
const automation = realpathSync.native(fileURLToPath(new URL("..", import.meta.url)));
const root = realpathSync.native(process.cwd());

/** @param {boolean} trackedOnly */
export function inventory(trackedOnly) {
  const files = worktreePaths(root, trackedOnly).filter(
    (path) =>
      (root !== automation || !path.startsWith("test/fixtures/fork-pack/scripts/")) &&
      (trackedOnly || existsSync(join(root, path))),
  );
  const sources = files.filter((path) => /\.[cm]?[jt]sx?$/.test(path));
  const configs = files.filter((file) => /(?:^|\/)tsconfig(?:\.[^/]+)?\.json$/.test(file));
  const records =
    root === automation
      ? files.filter((path) => /\.(?:md|json|ya?ml)$/.test(path) && path !== "package-lock.json")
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
// Nested configurations and ignore files would otherwise relax or drop explicitly selected files.
const selection = ["--disable-nested-config", "--no-ignore=all"];
const lintSelection = [...selection, "--deny-warnings"];
const configMessage = "Invalid tsc --showConfig output";
// Keep the file listing machine-readable even when a project enables compiler reports.
const listingOptions = [
  "--listEmittedFiles",
  "--diagnostics",
  "--extendedDiagnostics",
  "--explainFiles",
  "--traceResolution",
].flatMap((option) => [option, "false"]);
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
const tsc = tool("typescript", "tsc");
const oxlint = tool("oxlint");

/**
 * Runs one native check from the repository root and reports its actual exit.
 * @param {string} label
 * @param {string} script
 * @param {readonly string[]} args
 * @param {boolean} [quiet] Return stdout without printing it.
 * @param {string} [cwd]
 * @returns {{ passed: boolean, stdout: string }}
 */
function check(label, script, args, quiet = false, cwd = root) {
  const result = spawnSync(process.execPath, [script, ...args], {
    cwd,
    // The type-aware Oxlint subprocess needs the pinned tsrs even in a separate checkout.
    env: {
      ...process.env,
      PATH: `${join(automation, "node_modules/.bin")}${delimiter}${process.env.PATH ?? ""}`,
    },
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
  using directory = mkdtempDisposableSync(join(tmpdir(), "strict-quality-"));
  const config = join(directory.path, "directives.json");
  writeFileSync(
    config,
    JSON.stringify({
      categories: Object.fromEntries(categories.map((category) => [category, "off"])),
      options: { reportUnusedDisableDirectives: "error", respectEslintDisableDirectives: true },
    }),
  );
  return check("directives", oxlint, ["-c", config, ...lintSelection, "--", ...files]).passed;
}

/**
 * TypeScript's include globs don't read Git ignores. Select roots from Git while still
 * following imports. Keep the temporary project local so TypeScript can resolve @types/node.
 * @param {string} project
 * @param {readonly string[]} files
 */
function checkProgram(project, files) {
  using directory = mkdtempDisposableSync(join(dirname(join(root, project)), ".quality-"));
  writeFileSync(
    join(directory.path, "tsconfig.json"),
    JSON.stringify({
      extends: join(root, project),
      include: [],
      files: files.map((file) => join(root, file)),
    }),
  );
  const compiler = check("compiler", tsc, ["-p", directory.path, "--noEmit"]);
  const membership = check(
    "compiler membership",
    tsc,
    ["-p", directory.path, "--listFilesOnly", ...listingOptions],
    true,
  );
  return {
    passed: compiler.passed && membership.passed,
    program: programFiles(root, membership.passed ? membership.stdout : ""),
  };
}

/** @param {string} base @param {string} listing */
function programFiles(base, listing) {
  return new Set(
    listing
      .split(/\r?\n/)
      .filter(Boolean)
      .map((file) => relative(base, realpathSync.native(file))),
  );
}

/** Workspace links must resolve to staged declarations, unlike links into pnpm's store.
 * @param {string} directory
 * @param {string} source
 */
function stagedLink(directory, source) {
  if (!existsSync(source)) {
    return source;
  }
  const workspace = relative(root, realpathSync.native(source));
  const parts = workspace.split(sep);
  return parts[0] === ".." || parts.includes("node_modules") ? source : join(directory, workspace);
}

/**
 * Keep compiler outputs, including existing caches, private to the build.
 * @param {string} directory
 * @param {string} modules
 * @param {readonly string[]} outputs
 * @returns {{path: string, source: string, target: string}[]}
 */
function dependencyEntries(directory, modules, outputs) {
  const entries = [];
  mkdirSync(join(directory, modules), { recursive: true });
  for (const entry of readdirSync(join(root, modules), { withFileTypes: true })) {
    const path = join(modules, entry.name);
    const source = join(root, path);
    if (outputs.includes(source)) {
      continue;
    }
    if (
      (basename(modules) === "node_modules" && entry.name.startsWith("@") && entry.isDirectory()) ||
      outputs.some((output) => output.startsWith(source + sep))
    ) {
      entries.push(...dependencyEntries(directory, path, outputs));
      continue;
    }
    const target = entry.isSymbolicLink() ? stagedLink(directory, source) : source;
    entries.push({ path, source, target });
  }
  return entries;
}

/**
 * References are not inherited through extends. Build the original configs together:
 * --noEmit breaks composite imports (TS6310) and still writes build info.
 * @param {readonly string[]} files
 * @param {readonly ReturnType<typeof effectiveProject>[]} projects
 */
function buildGraph(files, projects) {
  using directory = mkdtempDisposableSync(join(tmpdir(), "quality-build-"));
  const copy = { recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE };
  for (const file of files) {
    cpSync(join(root, file), join(directory.path, file), copy);
  }
  const outputs = projects.flatMap(({ project, options }) =>
    [options.tsBuildInfoFile, options.outDir, options.declarationDir, options.outFile]
      .filter((path) => typeof path === "string")
      .map((path) => resolve(root, dirname(project), path)),
  );
  const dependencies = [...new Set(files.map(dirname))].flatMap((parent) => {
    const modules = join(parent, "node_modules");
    return existsSync(modules) ? dependencyEntries(directory.path, modules, outputs) : [];
  });
  // TypeScript realpaths imported declarations. A linked dependency importing a workspace
  // peer would otherwise read stale declarations from the checkout instead of this build.
  const hasWorkspaces = dependencies.some(({ source, target }) => source !== target);
  for (const { path, source, target } of dependencies) {
    const destination = join(directory.path, path);
    if (hasWorkspaces && source === target) {
      cpSync(source, destination, copy);
    } else {
      symlinkSync(target, destination, "dir");
    }
  }
  const build = check(
    "compiler graph",
    tsc,
    [
      "--build",
      "--force",
      "--listFiles",
      ...listingOptions,
      ...projects.map(({ project }) => project),
    ],
    true,
    directory.path,
  );
  if (!build.passed) {
    console.error(build.stdout);
  }
  return {
    passed: build.passed,
    program: programFiles(realpathSync.native(directory.path), build.passed ? build.stdout : ""),
  };
}

/** @param {string} project */
function effectiveProject(project) {
  const shown = check("compiler config", tsc, ["-p", project, "--showConfig"], true);
  if (!shown.passed) {
    console.error(project, shown.stdout);
  }
  const effective = shown.passed ? readRecord(JSON.parse(shown.stdout), configMessage) : {};
  const roots = new Set(
    readArray(effective.files ?? [], configMessage).map((file) =>
      typeof file === "string" ? relative(root, resolve(root, dirname(project), file)) : "",
    ),
  );
  const options = readRecord(effective.compilerOptions ?? {}, configMessage);
  const references = readArray(effective.references ?? [], configMessage).map((reference) => {
    const path = string(readRecord(reference, configMessage).path, configMessage);
    const target = resolve(root, dirname(project), path);
    const directory = statSync(target, { throwIfNoEntry: false })?.isDirectory() === true;
    return relative(root, directory ? join(target, "tsconfig.json") : target);
  });
  return { project, roots, options, references, passed: shown.passed };
}

/** @param {ReturnType<typeof effectiveProject>} config @param {readonly string[]} expected @param {ReturnType<typeof buildGraph>} [graph] */
function verifyProject({ project, roots, options, passed }, expected, graph) {
  if (!passed || expected.length === 0) {
    return passed;
  }
  const compiler = graph ?? checkProgram(project, expected);
  console.log(`${project}: ${expected.length} maintained sources: ${expected.join(" ")}`);
  const missingEntrypoints = expected.filter((file) => !compiler.program.has(file));
  for (const file of missingEntrypoints) {
    console.log(`scope: ${file} is outside the compiler program`);
  }

  // Imported helpers can also belong to another project. Check roots against each owner.
  const unrooted = expected.filter((file) => !roots.has(file));
  if (unrooted.length > 0) {
    console.log(`${project} is missing project roots: ${unrooted.join(" ")}`);
  }
  const disabled = [
    ...[
      "strict",
      "noUncheckedIndexedAccess",
      "exactOptionalPropertyTypes",
      "erasableSyntaxOnly",
    ].filter((option) => options[option] !== true),
    ...(readArray(options.lib ?? [], configMessage).includes("esnext.disposable")
      ? []
      : ["ESNext.Disposable"]),
    // --showConfig omits options implied by strict, but includes explicit overrides.
    ...strictFamily.filter((option) => options[option] === false),
  ];
  if (disabled.length > 0) {
    console.log(`${project}: must enable ${disabled.join(", ")}`);
  }
  // A file can be present in the program without being checked.
  const unchecked = expected.filter(
    (file) =>
      options.noCheck === true ||
      (/\.[cm]?jsx?$/.test(file) && (options.allowJs !== true || options.checkJs !== true)) ||
      (/\.d\.[cm]?ts$/.test(file) && options.skipLibCheck === true),
  );
  if (unchecked.length > 0) {
    console.log(`${project} skips type checking: ${unchecked.join(" ")}`);
  }

  return [
    compiler.passed,
    missingEntrypoints.length === 0,
    unrooted.length === 0,
    disabled.length === 0,
    unchecked.length === 0,
  ].every(Boolean);
}

/** @param {ReturnType<typeof inventory>} scope */
function typecheck({ files, configs, sources }) {
  if (root === automation) {
    const primary = verifyProject(
      effectiveProject("./tsconfig.json"),
      sources.filter((path) => !path.startsWith("scripts/observer/")),
    );
    const observer = verifyProject(
      effectiveProject("scripts/observer/tsconfig.json"),
      sources.filter((path) => path.startsWith("scripts/observer/")),
    );
    return primary && observer;
  }
  // A solution can have no roots and reference arbitrarily named project files.
  // Expand the graph once, without writing build outputs or .tsbuildinfo into the checkout.
  const paths = new Set(configs);
  /** @type {ReturnType<typeof effectiveProject>[]} */
  const projects = [];
  for (const path of paths) {
    const project = effectiveProject(path);
    projects.push(project);
    for (const reference of project.references) {
      paths.add(reference);
    }
  }
  const missing = sources.filter((file) => !projects.some(({ roots }) => roots.has(file)));
  if (missing.length > 0) {
    console.error(`tsconfig: missing project roots: ${missing.join(" ")}`);
  }
  const graph = new Set(
    projects.flatMap(({ project, references }) =>
      references.length === 0 ? [] : [project, ...references],
    ),
  );
  const build =
    graph.size > 0
      ? buildGraph(
          files,
          projects.filter(({ project }) => graph.has(project)),
        )
      : undefined;
  const results = projects.map((project) =>
    verifyProject(
      project,
      sources.filter((file) => project.roots.has(file)),
      graph.has(project.project) ? build : undefined,
    ),
  );
  return missing.length === 0 && build?.passed !== false && results.every(Boolean);
}

/** @param {readonly string[]} sources */
function lintSources(sources) {
  const config = root === automation ? ["-c", ".oxlintrc.json"] : [];
  const lintArgs = [...config, "--type-aware", ...lintSelection, "--", ...sources];
  const lintFiles = check("lint scope", oxlint, ["--debug=files", ...lintArgs], true);
  const linted = new Set(lintFiles.stdout.trimEnd().split(/\r?\n/));
  const unlinted = sources.filter((file) => !linted.has(file));
  for (const file of unlinted) {
    console.log(`scope: ${file} is outside the lint selection`);
  }
  const lint = check("lint", oxlint, lintArgs).passed;
  const directives = directivesAbsent(sources);
  if (existsSync(join(root, "oxlint-suppressions.json"))) {
    throw new Error("Remove bulk Oxlint suppressions");
  }
  return lintFiles.passed && unlinted.length === 0 && lint && directives;
}

/** @param {ReturnType<typeof inventory>} scope @param {string} [task] */
export function checkQuality(scope, task = "all") {
  const { sources, records } = scope;
  if (!["all", "check", "lint", "format:check"].includes(task)) {
    throw new Error(`Unknown quality check: ${task}`);
  }
  /** @param {string} name */
  const skip = (name) => task !== "all" && task !== name;
  const compiler = skip("check") || typecheck(scope);
  if (sources.length === 0) {
    return compiler;
  }
  const lint = skip("lint") || lintSources(sources);
  const config = root === automation ? ["-c", ".oxfmtrc.json"] : [];
  const format =
    skip("format:check") ||
    check("format", tool("oxfmt"), [
      "--check",
      ...config,
      ...selection,
      "--",
      ...sources,
      ...records,
    ]).passed;
  return compiler && lint && format;
}

if (import.meta.main && !checkQuality(inventory(false), process.argv[2])) {
  process.exitCode = 1;
}
