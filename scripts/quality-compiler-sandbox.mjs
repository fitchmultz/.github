import {
  constants,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempDisposableSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";

/** @import { CopySyncOptions, Stats } from "node:fs" */
/** @import { Reporter } from "./process.mjs" */
/** @typedef {{ project: string, options: Record<string, unknown>, references: readonly string[] }} StagedProject */
/** @typedef {(output: Reporter, label: string, args: readonly string[], settings?: { quiet?: boolean, cwd?: string }) => Promise<{ passed: boolean, stdout: string }>} CompilerCheck */

// Keep the file listing machine-readable even when a project enables compiler reports.
const listingOptions = [
  "--listEmittedFiles",
  "--diagnostics",
  "--extendedDiagnostics",
  "--explainFiles",
  "--traceResolution",
].flatMap((option) => [option, "false"]);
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
  const outDir = options["outDir"];
  if (typeof outDir === "string" && escapesDirectory(base, projectDir, outDir)) {
    overrides["outDir"] = join(sandboxDir, `${key}-out`);
  }
  const declarationDir = options["declarationDir"];
  if (typeof declarationDir === "string" && escapesDirectory(base, projectDir, declarationDir)) {
    overrides["declarationDir"] = join(sandboxDir, `${key}-decl`);
  }
  return overrides;
}

/**
 * Select roots from Git while still following imports. Extending the original config preserves
 * its relative options. Anchor defaults that TypeScript takes from the leaf config's directory.
 * @param {string} root
 * @param {string} project
 * @param {Record<string, unknown>} options
 * @param {readonly string[]} files
 * @param {Reporter} output
 * @param {CompilerCheck} check
 */
export async function checkProgram(root, project, options, files, output, check) {
  using directory = mkdtempDisposableSync(join(tmpdir(), "quality-program-"));
  const membershipInfo = join(directory.path, "membership.tsbuildinfo");
  const projectDir = dirname(join(root, project));
  const overrides = sandboxCompilerOverrides(root, projectDir, options, directory.path, "compiler");
  const tempConfig = join(directory.path, "tsconfig.json");
  writeFileSync(
    tempConfig,
    JSON.stringify({
      extends: join(root, project),
      compilerOptions: {
        ...overrides,
        // Without either output directory, TypeScript permits cross-directory inputs
        // when rootDir is unset, so leave it unset for those no-emit checks.
        ...(options["rootDir"] === undefined &&
        (options["outDir"] !== undefined || options["declarationDir"] !== undefined)
          ? { rootDir: projectDir }
          : {}),
        ...(options["typeRoots"] === undefined
          ? {
              typeRoots: ancestorDirectories([join(root, project)]).map((dir) =>
                join(dir, "node_modules/@types"),
              ),
            }
          : {}),
      },
      include: [],
      files: files.map((file) => join(root, file)),
    }),
  );
  const compiler = await check(output, "compiler", ["-p", tempConfig, "--noEmit"]);
  if (!compiler.passed) {
    return { passed: false, program: new Set() };
  }
  const membership = await check(
    output,
    "compiler membership",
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
 * @param {string} root
 * @param {string} directory
 * @param {string} source
 */
function stagedLink(root, directory, source) {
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

/** @param {string} root @param {string} staged @param {string} source */
function needsDirectSymlink(root, staged, source) {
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
 * @param {string} root
 * @param {string} directory
 * @param {string} modules
 * @param {readonly string[]} outputs
 * @returns {{path: string, source: string, target: string}[]}
 */
function dependencyEntries(root, directory, modules, outputs) {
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
      entries.push(...dependencyEntries(root, directory, path, outputs));
      continue;
    }
    const target = entry.isSymbolicLink() ? stagedLink(root, directory, source) : source;
    entries.push({ path, source, target });
  }
  return entries;
}

/**
 * Wraps each staged tsconfig in `projects` to keep build info and escaping outputs inside `sandbox`.
 * @param {string} staged
 * @param {string} sandbox
 * @param {readonly StagedProject[]} projects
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
 * @param {string} root
 * @param {string} staged
 * @param {readonly string[]} sourceFiles
 * @param {CopySyncOptions} copy
 */
function stageSourceFiles(root, staged, sourceFiles, copy) {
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
    mkdirSync(dirname(dest), { recursive: true });
    symlinkSync(needsDirectSymlink(root, staged, src) ? src : readlinkSync(src), dest);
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
 * @param {string} root
 * @param {readonly string[]} files
 * @param {readonly StagedProject[]} projects
 * @param {Reporter} output
 * @param {CompilerCheck} check
 */
export async function buildGraph(root, files, projects, output, check) {
  using directory = mkdtempDisposableSync(join(tmpdir(), "quality-build-"));
  const staged = join(directory.path, "work");
  const sandbox = join(directory.path, "out");
  mkdirSync(staged);
  mkdirSync(sandbox);
  const copy = { recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE };
  const sourceFiles = files.filter((file) => !file.split("/").includes("node_modules"));
  stageSourceFiles(root, staged, sourceFiles, copy);
  sandboxStagedProjects(staged, sandbox, projects);
  const outputs = projects.flatMap(({ project, options }) =>
    [options["tsBuildInfoFile"], options["outDir"], options["declarationDir"]]
      .filter((path) => typeof path === "string")
      .map((path) => resolve(root, dirname(project), path)),
  );
  const dependencies = ancestorDirectories(sourceFiles).flatMap((parent) => {
    const modules = join(parent, "node_modules");
    return existsSync(join(root, modules)) ? dependencyEntries(root, staged, modules, outputs) : [];
  });
  // TypeScript realpaths imported declarations. A linked dependency importing a workspace
  // peer would otherwise read stale declarations from the checkout instead of this build.
  const hasWorkspaces = dependencies.some(({ source, target }) => source !== target);
  for (const { path, source, target } of dependencies) {
    const destination = join(staged, path);
    if (hasWorkspaces && source === target && !needsDirectSymlink(root, staged, source)) {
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
