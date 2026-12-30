import assert from "node:assert/strict";
import {
  chmodSync,
  cpSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { NPM_REGISTRY } from "./npm-registry.mjs";
import { run } from "./process.mjs";
import { present } from "./validation.mjs";

export const FORK_INSTALL_FILES = Object.freeze([
  "package.json",
  "package-lock.json",
  "install-lock/package.json",
  "install-lock/package-lock.json",
]);

/**
 * @param {string} directory
 * @returns {NodeJS.ProcessEnv}
 */
export function isolatedEnvironment(directory) {
  // Canonicalize once so native Git/SDK identity checks agree across directory aliases (for example macOS /var -> /private/var).
  mkdirSync(directory, { recursive: true });
  const root = realpathSync.native(directory);
  const home = join(root, "home");
  const tmp = join(root, "tmp");
  const userConfig = join(root, "user.npmrc");
  const globalConfig = join(root, "global.npmrc");
  mkdirSync(join(home, ".pi", "agent"), { recursive: true });
  mkdirSync(tmp, { recursive: true });
  const hostPaths = (process.env["PATH"] ?? "")
    .split(delimiter)
    .filter((entry) => entry !== "" && isAbsolute(entry));
  const cache = process.env["npm_config_cache"];
  /** @type {NodeJS.ProcessEnv} */
  const env = {
    PATH: [dirname(process.execPath), ...hostPaths].join(delimiter),
    HOME: home,
    USERPROFILE: home,
    APPDATA: home,
    LOCALAPPDATA: home,
    USER: "pi-compatibility",
    LOGNAME: "pi-compatibility",
    USERNAME: "pi-compatibility",
    XDG_CONFIG_HOME: home,
    XDG_CACHE_HOME: join(root, "cache"),
    TMPDIR: tmp,
    TMP: tmp,
    TEMP: tmp,
    PI_OFFLINE: "1",
    PI_SKIP_VERSION_CHECK: "1",
    PI_TELEMETRY: "0",
    TERM: "xterm-256color",
    CI: "true",
    GIT_TERMINAL_PROMPT: "0",
    npm_config_registry: NPM_REGISTRY.slice(0, -1),
    npm_config_cache: present(cache) ? resolve(cache) : join(root, "npm-cache"),
    npm_config_audit: "false",
    npm_config_fund: "false",
    npm_config_userconfig: userConfig,
    npm_config_globalconfig: globalConfig,
  };
  // Leave agentDir HOME-derived: several tests deliberately substitute HOME.
  writeFileSync(userConfig, "");
  writeFileSync(globalConfig, "");
  for (const name of [
    "SystemRoot",
    "SYSTEMROOT",
    "WINDIR",
    "COMSPEC",
    "PATHEXT",
    "PSModulePath",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "no_proxy",
    "NODE_USE_ENV_PROXY",
  ]) {
    const value = process.env[name];
    if (value !== undefined && value !== "") {
      env[name] = value;
    }
  }
  return env;
}

/**
 * Includes tracked paths missing from disk so staging can remove their cloned copies.
 * @param {string} source
 * @param {boolean} [trackedOnly]
 * @returns {string[]}
 */
export function worktreePaths(source, trackedOnly = false) {
  const others = trackedOnly ? [] : ["--others", "--exclude-standard"];
  const paths = run("git", ["ls-files", "-z", "--cached", ...others], {
    cwd: source,
    quiet: true,
  });
  return [...new Set(paths.split("\0").filter(Boolean))];
}

/**
 * Never traverse a worktree symlink as a parent. Replace blockers only in the staged copy.
 * @param {string} root
 * @param {string} file
 * @param {boolean} create
 */
function stageParents(root, file, create) {
  let parent = root;
  for (const part of file.split("/").slice(0, -1)) {
    parent = join(parent, part);
    const entry = lstatSync(parent, { throwIfNoEntry: false });
    if (entry?.isDirectory() !== true) {
      if (!create) {
        return false;
      }
      rmSync(parent, { recursive: true, force: true });
      mkdirSync(parent);
    }
  }
  return true;
}

/** @param {string} src @param {string} dest */
function stageDirectory(src, dest) {
  const git = join(src, ".git");
  const gitStat = lstatSync(git, { throwIfNoEntry: false });
  // Do not let Git follow a symlink or gitfile to metadata outside the nested worktree.
  if (gitStat !== undefined && !gitStat.isDirectory()) {
    cpSync(src, dest, { recursive: true, verbatimSymlinks: true });
    return;
  }
  // A tracked file can become a directory; Git enumerates its non-ignored children separately.
  mkdirSync(dest, { recursive: true });
  if (gitStat === undefined) {
    return;
  }
  // Validate nested .git metadata symlinks before copying or invoking Git on src.
  validateStagedSymlinks(realpathSync(src), realpathSync(git));
  cpSync(git, join(dest, ".git"), { recursive: true, verbatimSymlinks: true });
  for (const nested of worktreePaths(src)) {
    if (nested !== "./") {
      stageEntry(src, dest, nested);
    }
  }
}

/** @param {string} source @param {string} target @param {string} file */
function stageEntry(source, target, file) {
  const path = file.replace(/\/$/, "");
  const src = join(source, path);
  const dest = join(target, path);
  const srcStat = stageParents(source, path, false)
    ? lstatSync(src, { throwIfNoEntry: false })
    : undefined;
  if (srcStat === undefined) {
    if (stageParents(target, path, false)) {
      rmSync(dest, { recursive: true, force: true });
    }
    return;
  }
  stageParents(target, path, true);
  if (srcStat.isSymbolicLink()) {
    // Copy the link itself without resolving dangling targets or cycles before validation.
    rmSync(dest, { recursive: true, force: true });
    symlinkSync(readlinkSync(src), dest);
    return;
  }
  const destStat = lstatSync(dest, { throwIfNoEntry: false });
  if (
    destStat &&
    (destStat.isSymbolicLink() ||
      destStat.isDirectory() !== srcStat.isDirectory() ||
      destStat.isFile() !== srcStat.isFile())
  ) {
    rmSync(dest, { recursive: true, force: true });
  }
  if (srcStat.isDirectory()) {
    stageDirectory(src, dest);
    return;
  }
  cpSync(src, dest, { recursive: true, verbatimSymlinks: true });
  if (srcStat.isFile() && (srcStat.mode & 0o777) !== (lstatSync(dest).mode & 0o777)) {
    chmodSync(dest, srcStat.mode & 0o777);
  }
}

/** @param {string} root @param {string} link */
function stagedLinkFrame(root, link) {
  const destination = readlinkSync(link);
  assert.ok(
    !isAbsolute(destination),
    `Staged symlink ${relative(root, link)} has an absolute target`,
  );
  const parts = destination.split(sep).filter((part) => part !== "" && part !== ".");
  return { link, parts: parts.reverse() };
}

/** @param {string} path */
function isStagedSymlink(path) {
  try {
    return lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() === true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOTDIR") {
      // An in-tree path through a regular file is dangling just like a missing path.
      return false;
    }
    throw error;
  }
}

/** @param {string} root @param {string} link @param {Map<string, string>} resolved */
function resolveStagedSymlink(root, link, resolved) {
  const frames = [stagedLinkFrame(root, link)];
  const active = new Set([link]);
  let current = dirname(link);
  while (frames.length > 0) {
    const frame = frames.at(-1);
    assert.ok(frame !== undefined);
    const part = frame.parts.pop();
    if (part === undefined) {
      assert.ok(
        current !== root,
        `Staged symlink ${relative(root, frame.link)} resolves to the checkout root`,
      );
      resolved.set(frame.link, current);
      active.delete(frame.link);
      frames.pop();
      continue;
    }
    if (part === "..") {
      assert.ok(
        current !== root,
        `Staged symlink ${relative(root, frame.link)} escapes the staged checkout`,
      );
      current = dirname(current);
      continue;
    }
    const candidate = join(current, part);
    const cached = resolved.get(candidate);
    if (cached !== undefined) {
      current = cached;
    } else if (isStagedSymlink(candidate)) {
      assert.ok(!active.has(candidate), `Staged symlink cycle at ${relative(root, candidate)}`);
      active.add(candidate);
      // Resolve this link before applying the remaining components of its parent frame.
      frames.push(stagedLinkFrame(root, candidate));
    } else {
      current = candidate;
    }
  }
}

/** @param {string} root @param {string} [start] */
function validateStagedSymlinks(root, start = root) {
  const directories = [start];
  /** @type {Map<string, string>} */
  const resolved = new Map();
  while (directories.length > 0) {
    const directory = directories.pop();
    assert.ok(directory !== undefined);
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (directory === root && entry.name === ".git" && entry.isDirectory()) {
        continue;
      }
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        directories.push(path);
      } else if (entry.isSymbolicLink() && !resolved.has(path)) {
        resolveStagedSymlink(root, path, resolved);
      }
    }
  }
}

/**
 * @param {string} source
 * @param {string} target
 */
export function stageSource(source, target) {
  const unmerged = run("git", ["ls-files", "--unmerged", "-z"], { cwd: source, quiet: true });
  assert.ok(unmerged === "", `Cannot stage ${source}: Git index has unmerged entries`);
  const existed = lstatSync(target, { throwIfNoEntry: false }) !== undefined;
  run("git", ["clone", "--no-hardlinks", "--quiet", source, target]);
  try {
    const paths = new Set(worktreePaths(source));
    for (const file of worktreePaths(target, true)) {
      if (!paths.has(file)) {
        rmSync(join(target, file), { recursive: true, force: true });
      }
    }
    for (const file of paths) {
      stageEntry(source, target, file);
    }
    validateStagedSymlinks(realpathSync(target));
  } catch (error) {
    if (!existed) {
      rmSync(target, { recursive: true, force: true });
    }
    throw error;
  }
}
