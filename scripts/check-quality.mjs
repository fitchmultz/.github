import { randomBytes } from "node:crypto";
import {
  constants,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempDisposableSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import {
  basename,
  delimiter,
  dirname,
  isAbsolute,
  join,
  parse,
  relative,
  resolve,
  sep,
} from "node:path";
import { fileURLToPath } from "node:url";
import { getNodeValue, parseTree } from "jsonc-parser";
import { parseSync } from "oxc-parser";
import {
  concurrently,
  consoleReporter,
  errorMessage,
  isRecord,
  readArray,
  readRecord,
  spawnCapture,
  string,
  worktreePaths,
} from "./common.mjs";
import { tsCommentViolations } from "./oxlint-ts-comments.mjs";

/** @import { CopySyncOptions, Stats } from "node:fs" */
/** @import { Reporter } from "./common.mjs" */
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

/** @param {boolean} trackedOnly */
export function inventory(trackedOnly) {
  const files = worktreePaths(root, trackedOnly).filter((path) => {
    if (root === automation && path.startsWith("test/fixtures/fork-pack/scripts/")) {
      return false;
    }
    const entry = lstatSync(join(root, path), { throwIfNoEntry: false });
    return entry !== undefined && (entry.isFile() || entry.isSymbolicLink());
  });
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
 * @param {Reporter} output
 * @param {string} label
 * @param {string} script
 * @param {readonly string[]} args
 * @param {{ quiet?: boolean, cwd?: string, timeout?: number }} [options]
 * @returns {Promise<{ passed: boolean, stdout: string }>}
 */
async function check(
  output,
  label,
  script,
  args,
  { quiet = false, cwd = root, timeout = defaultCheckTimeoutMs } = {},
) {
  const result = await spawnCapture(process.execPath, [script, ...args], {
    cwd,
    timeout,
    // The type-aware Oxlint subprocess needs the pinned tsrs even in a separate checkout.
    env: {
      ...process.env,
      PATH: `${join(automation, "node_modules/.bin")}${delimiter}${process.env.PATH ?? ""}`,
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
    await check(output, "directives", oxlint, ["-c", config, ...lintSelection, "--", ...files])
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

/** @param {string} project */
const projectArg = (project) => (project.startsWith("-") ? `./${project}` : project);

/** @param {string} path @returns {Stats | undefined} */
function lstatOrUndefined(path) {
  try {
    return lstatSync(path, { throwIfNoEntry: false });
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOTDIR") {
      return;
    }
    throw error;
  }
}

// Matches Linux MAXSYMLINKS / POSIX ELOOP bound on total symlink dereferences per path.
const maxSymlinkHops = 40;
const pathSeparator = sep === "\\" ? /[\\/]+/ : /\/+/;

/** @param {string} value */
function pathSegments(value) {
  return value
    .split(pathSeparator)
    .filter((part) => part !== "" && part !== ".")
    .reverse();
}

/** @param {string} link */
function symlinkFrame(link) {
  const raw = readlinkSync(link);
  const rawRoot = isAbsolute(raw) ? parse(raw).root : "";
  return { rawRoot, frame: { link, parts: pathSegments(raw.slice(rawRoot.length)) } };
}

/** @param {Set<string>} active @param {string} candidate @param {number} hops */
const exceedsSymlinkLimit = (active, candidate, hops) =>
  active.has(candidate) || hops > maxSymlinkHops;

/**
 * Canonicalizes `target` component-by-component without lexically collapsing `link/..`
 * before following `link`, falling back to the longest existing ancestor on `ENOENT`/`ENOTDIR`,
 * and returning `undefined` on a symlink cycle or exceeding the POSIX symlink hop bound.
 * @param {string} target
 * @returns {string | undefined}
 */
function canonicalPath(target) {
  const input = isAbsolute(target) ? target : `${process.cwd()}${sep}${target}`;
  const rootDir = parse(input).root;
  /** @type {{ link: string | undefined, parts: string[] }[]} */
  const frames = [{ link: undefined, parts: pathSegments(input.slice(rootDir.length)) }];
  /** @type {Set<string>} */
  const active = new Set();
  let hops = 0;
  let current = rootDir;
  /** @type {boolean} */
  let existing = true;
  while (frames.length > 0) {
    const frame = frames.at(-1);
    const part = frame?.parts.pop();
    if (part === undefined) {
      if (frame?.link !== undefined) {
        active.delete(frame.link);
      }
      frames.pop();
      continue;
    }
    if (part === "..") {
      current = dirname(current);
      existing = existing || lstatOrUndefined(current)?.isDirectory() === true;
      continue;
    }
    const candidate = join(current, part);
    /** @type {Stats | undefined} */
    const stat = existing ? lstatOrUndefined(candidate) : undefined;
    if (stat === undefined) {
      current = candidate;
      existing = false;
      continue;
    }
    if (stat.isSymbolicLink()) {
      if (exceedsSymlinkLimit(active, candidate, ++hops)) {
        return;
      }
      active.add(candidate);
      const next = symlinkFrame(candidate);
      if (next.rawRoot !== "") {
        current = next.rawRoot;
      }
      frames.push(next.frame);
      continue;
    }
    current = candidate;
    existing = stat.isDirectory();
  }
  return current;
}

/** @param {string} base @param {string} projectDir @param {string} configuredPath */
function escapesDirectory(base, projectDir, configuredPath) {
  if (isAbsolute(configuredPath)) {
    return true;
  }
  const canonicalBase = realpathSync.native(base);
  const resolved = canonicalPath(`${projectDir}${sep}${configuredPath}`);
  if (resolved === undefined) {
    return true;
  }
  const rel = relative(canonicalBase, resolved);
  return rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
}

/**
 * Overrides `tsBuildInfoFile` into `sandboxDir` and confines escaping output directories.
 * @param {string} base
 * @param {string} projectDir
 * @param {Record<string, unknown>} options
 * @param {string} sandboxDir
 * @param {string} key
 */
function sandboxCompilerOverrides(base, projectDir, options, sandboxDir, key) {
  /** @type {Record<string, string>} */
  const overrides = {
    tsBuildInfoFile: join(sandboxDir, `${key}.tsbuildinfo`),
  };
  if (typeof options.outDir === "string" && escapesDirectory(base, projectDir, options.outDir)) {
    overrides.outDir = join(sandboxDir, `${key}-out`);
  }
  if (
    typeof options.declarationDir === "string" &&
    escapesDirectory(base, projectDir, options.declarationDir)
  ) {
    overrides.declarationDir = join(sandboxDir, `${key}-decl`);
  }
  return overrides;
}

/**
 * TypeScript's include globs don't read Git ignores. Select roots from Git while still
 * following imports. Keep the temporary config alongside the original project (and remove it
 * in `finally`) so TypeScript preserves @types resolution and default rootDir semantics while
 * keeping compiler outputs out of the checkout.
 * @param {string} project
 * @param {Record<string, unknown>} options
 * @param {readonly string[]} files
 * @param {Reporter} output
 */
async function checkProgram(project, options, files, output) {
  using directory = mkdtempDisposableSync(join(tmpdir(), "quality-program-"));
  const membershipInfo = join(directory.path, "membership.tsbuildinfo");
  const projectDir = dirname(join(root, project));
  const overrides = sandboxCompilerOverrides(root, projectDir, options, directory.path, "compiler");
  if (typeof options.rootDir === "string") {
    overrides.rootDir = resolve(projectDir, options.rootDir);
  }
  const tempConfig = join(projectDir, `.quality-${randomBytes(6).toString("hex")}.tsconfig.json`);
  try {
    writeFileSync(
      tempConfig,
      JSON.stringify({
        extends: join(root, project),
        compilerOptions: overrides,
        include: [],
        files: files.map((file) => join(root, file)),
      }),
    );
    const compiler = await check(output, "compiler", tsc, ["-p", tempConfig, "--noEmit"]);
    if (!compiler.passed) {
      return { passed: false, program: new Set() };
    }
    const membership = await check(
      output,
      "compiler membership",
      tsc,
      [
        "-p",
        tempConfig,
        "--listFilesOnly",
        "--noEmit",
        "--tsBuildInfoFile",
        membershipInfo,
        ...listingOptions,
      ],
      { quiet: true },
    );
    return {
      passed: membership.passed,
      program: programFiles(root, membership.passed ? membership.stdout : ""),
    };
  } finally {
    rmSync(tempConfig, { force: true });
  }
}

/** @param {string} base @param {string} listing */
function programFiles(base, listing) {
  return new Set(
    listing
      .split(/\r?\n/)
      .filter(Boolean)
      .map((file) => {
        const absolute = resolve(file);
        return relative(base, join(realpathSync.native(dirname(absolute)), basename(absolute)));
      }),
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
  if (parts[0] === ".." || parts.includes("node_modules")) {
    return source;
  }
  const staged = join(directory, workspace);
  return existsSync(staged) ? staged : source;
}

/** @param {string} staged @param {string} source */
function needsDirectSymlink(staged, source) {
  if (lstatSync(source, { throwIfNoEntry: false })?.isSymbolicLink() !== true) {
    return false;
  }
  if (isAbsolute(readlinkSync(source))) {
    return false;
  }
  const resolved = canonicalPath(source);
  if (resolved === undefined) {
    return false;
  }
  const rel = relative(root, resolved);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    return true;
  }
  return !rel.split(sep).includes("node_modules") && !existsSync(join(staged, rel));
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
 * Wraps each staged tsconfig in `projects` to keep build info and escaping outputs inside `sandbox`.
 * @param {string} staged
 * @param {string} sandbox
 * @param {readonly Awaited<ReturnType<typeof effectiveProject>>[]} projects
 */
function sandboxStagedProjects(staged, sandbox, projects) {
  for (const [index, { project, options, references }] of projects.entries()) {
    const stagedConfig = join(staged, project);
    if (!existsSync(stagedConfig)) {
      continue;
    }
    const stagedDir = dirname(stagedConfig);
    const original = `.quality-orig-${index}.json`;
    renameSync(stagedConfig, join(stagedDir, original));
    const overrides = sandboxCompilerOverrides(
      staged,
      stagedDir,
      options,
      sandbox,
      `project-${index}`,
    );
    const wrapper = {
      extends: `./${original}`,
      compilerOptions: overrides,
      ...(references.length > 0
        ? {
            references: references.map((reference) => {
              const rel = relative(stagedDir, join(staged, reference));
              return { path: rel.startsWith(".") ? rel : `./${rel}` };
            }),
          }
        : {}),
    };
    writeFileSync(stagedConfig, JSON.stringify(wrapper));
  }
}

/**
 * Copies regular source files into `staged` first, then stages tracked symlinks so relative
 * symlinks targeting outside `root` or gitignored files stay valid.
 * @param {string} staged
 * @param {readonly string[]} sourceFiles
 * @param {CopySyncOptions} copy
 */
function stageSourceFiles(staged, sourceFiles, copy) {
  /** @type {string[]} */
  const sourceLinks = [];
  for (const file of sourceFiles) {
    const src = join(root, file);
    if (lstatSync(src, { throwIfNoEntry: false })?.isSymbolicLink() === true) {
      sourceLinks.push(file);
    } else {
      cpSync(src, join(staged, file), copy);
    }
  }
  for (const file of sourceLinks) {
    const src = join(root, file);
    const dest = join(staged, file);
    if (needsDirectSymlink(staged, src)) {
      mkdirSync(dirname(dest), { recursive: true });
      symlinkSync(src, dest);
    } else {
      cpSync(src, dest, copy);
    }
  }
}

/**
 * Collects every ancestor directory (up to `.`) of `files` so hoisted `node_modules` are staged.
 * @param {readonly string[]} files
 */
function ancestorDirectories(files) {
  /** @type {Set<string>} */
  const parents = new Set();
  for (const file of files) {
    let parent = dirname(file);
    while (!parents.has(parent)) {
      parents.add(parent);
      const next = dirname(parent);
      if (next === parent) {
        break;
      }
      parent = next;
    }
  }
  return [...parents];
}

/**
 * References are not inherited through extends. Build the original configs together:
 * --noEmit breaks composite imports (TS6310) and still writes build info.
 * @param {readonly string[]} files
 * @param {readonly Awaited<ReturnType<typeof effectiveProject>>[]} projects
 * @param {Reporter} output
 */
async function buildGraph(files, projects, output) {
  using directory = mkdtempDisposableSync(join(tmpdir(), "quality-build-"));
  const staged = join(directory.path, "work");
  const sandbox = join(directory.path, "out");
  mkdirSync(staged);
  mkdirSync(sandbox);
  const copy = { recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE };
  const sourceFiles = files.filter((file) => !file.split("/").includes("node_modules"));
  stageSourceFiles(staged, sourceFiles, copy);
  sandboxStagedProjects(staged, sandbox, projects);
  const outputs = projects.flatMap(({ project, options }) =>
    [options.tsBuildInfoFile, options.outDir, options.declarationDir]
      .filter((path) => typeof path === "string")
      .map((path) => resolve(root, dirname(project), path)),
  );
  const dependencies = ancestorDirectories(sourceFiles).flatMap((parent) => {
    const modules = join(parent, "node_modules");
    return existsSync(join(root, modules)) ? dependencyEntries(staged, modules, outputs) : [];
  });
  // TypeScript realpaths imported declarations. A linked dependency importing a workspace
  // peer would otherwise read stale declarations from the checkout instead of this build.
  const hasWorkspaces = dependencies.some(({ source, target }) => source !== target);
  for (const { path, source, target } of dependencies) {
    const destination = join(staged, path);
    if (hasWorkspaces && source === target && !needsDirectSymlink(staged, source)) {
      cpSync(source, destination, copy);
    } else if (hasWorkspaces && source === target) {
      symlinkSync(source, destination);
    } else {
      symlinkSync(target, destination, "dir");
    }
  }
  const build = await check(
    output,
    "compiler graph",
    tsc,
    [
      "--build",
      "--force",
      "--listFiles",
      ...listingOptions,
      ...projects.map(({ project }) => projectArg(project)),
    ],
    { quiet: true, cwd: staged },
  );
  if (!build.passed) {
    const diagnostics = build.stdout
      .split(/\r?\n/)
      .filter((line) => !(isAbsolute(line) && existsSync(line)))
      .join("\n")
      .trim();
    if (diagnostics !== "") {
      output.errorLine(diagnostics);
    }
  }
  return {
    passed: build.passed,
    program: programFiles(realpathSync.native(staged), build.passed ? build.stdout : ""),
  };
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
  const shown = await check(
    output,
    "compiler config",
    tsc,
    ["-p", projectArg(project), "--showConfig"],
    { quiet: true },
  );
  if (!shown.passed) {
    output.errorLine(`${project} ${shown.stdout}`);
  }
  const effective = shown.passed ? parseShowConfig(project, shown.stdout) : {};
  const roots = new Set(
    readArray(effective.files ?? [], configMessage).map((file) =>
      relative(root, resolve(root, dirname(project), string(file, configMessage))),
    ),
  );
  const options = readRecord(effective.compilerOptions ?? {}, configMessage);
  const references = readArray(effective.references ?? [], configMessage).map((reference) =>
    resolveReferencePath(project, string(readRecord(reference, configMessage).path, configMessage)),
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
  if (typeof raw.extends === "string") {
    return [raw.extends];
  }
  return Array.isArray(raw.extends) ? raw.extends.filter((spec) => typeof spec === "string") : [];
}

/** @param {string} file @param {Record<string, unknown>} raw */
function rawReferencePaths(file, raw) {
  if (!Array.isArray(raw.references)) {
    return [];
  }
  /** @type {string[]} */
  const targets = [];
  for (const reference of raw.references) {
    if (isRecord(reference) && typeof reference.path === "string") {
      targets.push(resolveReferencePath(file, reference.path));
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
        raw.files === undefined &&
        raw.include === undefined &&
        raw.references === undefined
      );
    }),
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
  const compiler = graph ?? (await checkProgram(project, options, expected, output));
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
  const disabled = [
    ...[
      "strict",
      "noUnusedLocals",
      "noUnusedParameters",
      "noImplicitReturns",
      "noFallthroughCasesInSwitch",
      "noImplicitOverride",
      "noUncheckedIndexedAccess",
      "exactOptionalPropertyTypes",
      "noUncheckedSideEffectImports",
      "forceConsistentCasingInFileNames",
      "erasableSyntaxOnly",
    ].filter((option) => options[option] !== true),
    ...(readArray(options.lib ?? [], configMessage).includes("esnext.disposable")
      ? []
      : ["ESNext.Disposable"]),
    // --showConfig omits options implied by strict, but includes explicit overrides.
    ...strictFamily.filter((option) => options[option] === false),
  ];
  if (disabled.length > 0) {
    output.log(`${project}: must enable ${disabled.join(", ")}`);
  }
  // A file can be present in the program without being checked.
  const unchecked = expected.filter(
    (file) =>
      options.noCheck === true ||
      (/\.[cm]?jsx?$/.test(file) && (options.allowJs !== true || options.checkJs !== true)) ||
      (/\.d\.[cm]?ts$/.test(file) && options.skipLibCheck === true),
  );
  if (unchecked.length > 0) {
    output.log(`${project} skips type checking: ${unchecked.join(" ")}`);
  }

  return [
    compiler.passed,
    missingEntrypoints.length === 0,
    unrooted.length === 0,
    disabled.length === 0,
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
          files,
          projects.filter(({ project }) => graph.has(project)),
          output,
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
  const config = root === automation ? ["-c", ".oxlintrc.json"] : [];
  const lintArgs = [...config, "--type-aware", ...lintSelection, "--", ...sources];
  const lintFiles = await check(output, "lint scope", oxlint, ["--debug=files", ...lintArgs], {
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
      (await check(report, "lint", oxlint, lintArgs)).passed,
    async (/** @type {Reporter} */ report) =>
      root === automation ? directivesAbsent(sources, report) : baselinePolicy(sources, report),
  ];
  const [lint, policy] = await concurrently(output, tasks);
  if (existsSync(join(root, "oxlint-suppressions.json"))) {
    throw new Error("Remove bulk Oxlint suppressions");
  }
  return lintFiles.passed && unlinted.length === 0 && lint === true && policy === true;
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
  if (sources.length > 0 && !skip("lint")) {
    tasks.push((output) => lintSources(sources, output));
  }
  if (sources.length + records.length > 0 && !skip("format:check")) {
    const config = root === automation ? ["-c", ".oxfmtrc.json"] : [];
    tasks.push(
      async (output) =>
        (
          await check(output, "format", tool("oxfmt"), [
            "--check",
            ...config,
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
