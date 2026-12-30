import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  closeSync,
  constants,
  cpSync,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readlinkSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

/** @import { SpawnSyncOptions } from "node:child_process" */

/**
 * Fleet entry fields read by the shared helpers.
 * @typedef {object} FleetEntry
 * @property {string} repo
 * @property {string} [kind]
 * @property {string} [npmPackage]
 * @property {string} [npmRelease]
 * @property {boolean} [npmBootstrap]
 * @property {string} [os]
 * @property {string} [staticOs]
 * @property {readonly string[]} [nodes]
 * @property {readonly string[]} [extraPlatforms]
 * @property {readonly string[]} [darwinPaths]
 * @property {Record<string,number>} [contractTimeoutMs]
 * @property {boolean} [releaseQualification]
 */

/**
 * @typedef {{ os: string, node: string, host: "official" | "fork", label: "official" | "fork" }} FleetLane
 */

/** @typedef {Omit<SpawnSyncOptions, "encoding" | "stdio"> & { quiet?: boolean }} RunOptions */

export const codingAgent = "@earendil-works/pi-coding-agent";
export const FULL_SHA_PATTERN = /^[a-f0-9]{40}$/;
export const SHA256_PATTERN = /^[a-f0-9]{64}$/;
export const RUN_ID_PATTERN = /^[1-9]\d*$/;
export const REPO_SLUG_PATTERN = /^(?!\.\.?$)[A-Za-z0-9._-]+$/;
export const NPM_REGISTRY = "https://registry.npmjs.org/";
export const GITHUB_API_VERSION = "2022-11-28";
export const FORK_INSTALL_FILES = Object.freeze([
  "package.json",
  "package-lock.json",
  "install-lock/package.json",
  "install-lock/package-lock.json",
]);
const defaultNode = "26";
/**
 * @param {string} os
 * @returns {"darwin" | "linux"}
 */
export const runnerPlatform = (os) => {
  if (os.startsWith("macos-")) {
    return "darwin";
  }
  if (os.startsWith("ubuntu-")) {
    return "linux";
  }
  throw new Error(`Unsupported runner OS: ${os}`);
};

/**
 * @param {string} os
 * @param {string} node
 * @returns {FleetLane[]}
 */
function hostLanes(os, node) {
  return [
    { os, node, host: "official", label: "official" },
    { os, node, host: "fork", label: "fork" },
  ];
}

/**
 * Resolves the required (os, node, host) matrix lanes for one repository entry.
 * Entries without an explicit `nodes` array use the default Node major; entries with `nodes`
 * run the full host x node cross-product.
 * @param {FleetEntry} entry
 * @param {"both" | "official" | "fork"} [hostMode]
 * @returns {FleetLane[]}
 */
export function fleetLanes(entry, hostMode = "both") {
  assert.ok(entry.nodes === undefined || entry.nodes.length > 0, `${entry.repo}: nodes is empty`);
  const primaryOs = entry.os ?? "ubuntu-latest";
  const primary = (entry.nodes ?? [defaultNode]).flatMap((node) => hostLanes(primaryOs, node));
  const extra = (entry.extraPlatforms ?? []).flatMap((os) => hostLanes(os, defaultNode));
  /** @type {Map<string, FleetLane>} */
  const lanes = new Map();
  for (const lane of [...primary, ...extra]) {
    if (hostMode === "both" || lane.host === hostMode) {
      lanes.set(`${lane.os}\0${lane.node}\0${lane.host}`, lane);
    }
  }
  return [...lanes.values()];
}

/**
 * Derives a compatibility entry from a package.json manifest for repositories outside fleet.json.
 * @param {string} repo
 * @param {unknown} manifest
 * @returns {FleetEntry}
 */
export function entryFromManifest(repo, manifest) {
  const record = readRecord(manifest, `Invalid package.json manifest for ${repo}`);
  const pi = isRecord(record.pi) ? record.pi : {};
  const hasExtensions = Array.isArray(pi.extensions) && pi.extensions.length > 0;
  const osList = Array.isArray(record.os) ? record.os : [];
  const macOnly = osList.length > 0 && osList.every((value) => value === "darwin");
  return {
    repo,
    kind: hasExtensions ? "extension" : "assets",
    ...(macOnly ? { os: "macos-latest" } : {}),
  };
}
// Only explicitly bootstrapping channels may lack a registry release.
/**
 * @param {FleetEntry | undefined} entry
 * @param {string} [name]
 * @returns {boolean}
 */
export const awaitsFirstPublication = (entry, name = entry?.npmPackage) =>
  entry?.npmBootstrap === true &&
  entry.npmPackage !== undefined &&
  name === entry.npmPackage &&
  name === `@fitchmultz/${entry.repo}` &&
  entry.npmRelease === "automatic";

const MAX_TEXT_BYTES = 32 * 1024 * 1024;

/** @param {string} file */
function readBoundedText(file) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    assert.ok(stat.isFile(), `${file}: Expected a regular file`);
    const sizeError = `${file}: Text exceeds ${String(MAX_TEXT_BYTES)} bytes`;
    assert.ok(stat.size <= MAX_TEXT_BYTES, sizeError);
    const buffer = Buffer.allocUnsafe(64 * 1024);
    const decoder = new TextDecoder("utf-8", { fatal: true });
    const chunks = [];
    let remaining = MAX_TEXT_BYTES;
    while (remaining > 0) {
      const bytes = readSync(fd, buffer, 0, Math.min(remaining, buffer.length), null);
      if (bytes === 0) {
        break;
      }
      chunks.push(decoder.decode(buffer.subarray(0, bytes), { stream: true }));
      remaining -= bytes;
    }
    if (remaining === 0) {
      // The file can grow after the first fstat; never read past the bound to check for EOF.
      assert.ok(fstatSync(fd).size <= MAX_TEXT_BYTES, sizeError);
    }
    chunks.push(decoder.decode());
    return chunks.join("");
  } catch (error) {
    if (
      error instanceof TypeError &&
      "code" in error &&
      error.code === "ERR_ENCODING_INVALID_ENCODED_DATA"
    ) {
      throw new TypeError(`${file}: Invalid UTF-8`, { cause: error });
    }
    throw error;
  } finally {
    closeSync(fd);
  }
}

/**
 * @param {string} file
 * @returns {unknown}
 */
export function readJson(file) {
  const source = readBoundedText(file);
  try {
    return JSON.parse(source);
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new SyntaxError(`${file}: ${error.message}`, { cause: error });
    }
    throw error;
  }
}
/**
 * @param {string} file
 * @param {unknown} value
 */
export function writeJson(file, value) {
  let json;
  try {
    json = JSON.stringify(value, null, 2);
  } catch (error) {
    throw new TypeError(`Cannot serialize JSON for ${file}`, { cause: error });
  }
  assert.ok(typeof json === "string", `Cannot serialize JSON for ${file}`);
  const temporary = join(dirname(file), `.json-${randomUUID()}.tmp`);
  const stat = lstatSync(file, { throwIfNoEntry: false });
  const mode = stat?.isFile() === true ? stat.mode & 0o777 : undefined;
  const fd = openSync(temporary, "wx", mode);
  try {
    try {
      writeFileSync(fd, `${json}\n`);
      if (mode !== undefined) {
        fchmodSync(fd, mode);
      }
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, file);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}
/** @param {string} file */
export function sha256(file) {
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(64 * 1024);
  const fd = openSync(file, "r");
  try {
    let bytes = readSync(fd, buffer);
    while (bytes > 0) {
      hash.update(buffer.subarray(0, bytes));
      bytes = readSync(fd, buffer);
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest("hex");
}
/** @param {NodeJS.ArrayBufferView} bytes */
export const sha256Hex = (bytes) => createHash("sha256").update(bytes).digest("hex");
/** @param {string} url */
export const normalizeRepoUrl = (url) =>
  url
    .replace(/^git\+/, "")
    .replace(/\.git\/?$/, "")
    .replace(/\/$/, "");
/** @param {NodeJS.ArrayBufferView} bytes */
export const sha512Sri = (bytes) => `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
/** @param {string} a @param {string} b */
export function compareCodeUnits(a, b) {
  if (a < b) {
    return -1;
  }
  return a > b ? 1 : 0;
}
/** @param {unknown} value @returns {value is number} */
export const isPositiveSafeInteger = (value) =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;
/** @param {string} base @param {string} target */
export function isOutsideDirectory(base, target) {
  const path = relative(base, target);
  return path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path);
}
/**
 * Parsed JSON objects keep unknown field values until each field is checked.
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
export function isRecord(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  /** @type {unknown} */
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * @param {unknown} value
 * @param {string} [message]
 * @returns {Record<string, unknown>}
 */
export function readRecord(value, message = "Expected a JSON object") {
  assert.ok(isRecord(value), message);
  return value;
}

/**
 * @param {unknown} value
 * @param {string} [message]
 * @returns {readonly unknown[]}
 */
export function readArray(value, message = "Expected an array") {
  assert.ok(Array.isArray(value), message);
  return value;
}

/** @param {string} path */
export const readObject = (path) => readRecord(readJson(path), `${path}: Expected a JSON object`);
/** @param {unknown} value */
export const records = (value) => readArray(value).map((item) => readRecord(item));
/** @param {unknown} value @param {string} [message] */
export function string(value, message = "Expected a string") {
  assert.ok(typeof value === "string", message);
  return value;
}
/** @param {unknown} value @returns {value is string} */
export const present = (value) => typeof value === "string" && value !== "";

/** @param {unknown} error */
export const errorMessage = (error) =>
  error instanceof Error ? (error.stack ?? error.message) : String(error);
/**
 * @param {unknown} value
 * @param {RegExp} pattern
 * @param {string} [message]
 * @returns {string}
 */
export function readMatch(value, pattern, message) {
  assert.ok(typeof value === "string", message ?? `Expected a string matching ${String(pattern)}`);
  assert.match(value, pattern, message);
  return value;
}

/**
 * GitHub REST headers, authenticated when GH_TOKEN is set.
 * @param {string} [token]
 * @returns {Record<string, string>}
 */
export function githubHeaders(token = process.env.GH_TOKEN) {
  /** @type {Record<string, string>} */
  const headers = { Accept: "application/vnd.github+json" };
  if (token !== undefined) {
    assert.ok(token.trim() !== "" && !/[^\x20-\x7E]/.test(token), "Invalid GH_TOKEN");
    headers.Authorization = `Bearer ${token}`;
  }
  return headers;
}

/** @param {Record<string, string | number | boolean>} fields @param {NodeJS.ProcessEnv} [env] */
export function appendGitHubOutput(fields, env = process.env) {
  const output = env.GITHUB_OUTPUT;
  if (present(output)) {
    const lines = Object.entries(fields).map(([key, value]) => {
      const text = String(value);
      assert.ok(key !== "" && !/[\0\r\n=]/.test(key), "Invalid GitHub output key");
      assert.ok(!/[\0\r\n]/.test(text), "Invalid GitHub output value");
      return `${key}=${text}\n`;
    });
    appendFileSync(output, lines.join(""));
  }
}

/** @param {string} markdown @param {NodeJS.ProcessEnv} [env] */
export function appendStepSummary(markdown, env = process.env) {
  if (present(env.GITHUB_STEP_SUMMARY)) {
    appendFileSync(env.GITHUB_STEP_SUMMARY, `${markdown}\n`);
  }
}

/** @param {string} service @param {string} method @param {URL} url @param {number} status @param {string} text @returns {unknown} */
export function parseJsonResponse(service, method, url, status, text) {
  try {
    return JSON.parse(text);
  } catch (cause) {
    // V8 may include response bytes in both the message and stack.
    if (cause instanceof SyntaxError) {
      cause.message = "Response is not valid JSON";
      delete cause.stack;
    }
    throw new Error(
      `${service} ${method} ${url.origin}${url.pathname}: invalid JSON (HTTP ${String(status)})`,
      {
        cause,
      },
    );
  }
}

/**
 * spawnSync leaves stdout/stderr undefined when the process cannot start, although its
 * declarations promise strings.
 * @param {string | null | undefined} text
 * @param {NodeJS.WriteStream} stream
 */
function forwardOutput(text, stream) {
  if (typeof text === "string" && text !== "") {
    stream.write(text);
  }
}

/**
 * @param {string} command
 * @param {readonly string[]} args
 * @param {RunOptions} [options]
 * @returns {string}
 */
export function run(command, args, { quiet = false, timeout = 600_000, ...options } = {}) {
  console.log(`$ ${command} ${args.join(" ")}`);
  const result = spawnSync(command, args, {
    maxBuffer: 64 * 1024 * 1024,
    ...options,
    encoding: "utf8",
    stdio: "pipe",
    timeout,
  });
  if (!quiet || result.error !== undefined || result.status !== 0) {
    forwardOutput(result.stdout, process.stdout);
    forwardOutput(result.stderr, process.stderr);
  }
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(`${command} exited ${String(result.status)} (${result.signal ?? "no signal"})`);
  }
  return typeof result.stdout === "string" ? result.stdout : "";
}

/**
 * @typedef {object} Reporter
 * @property {(text: string) => void} write Write raw text to stdout.
 * @property {(line: string) => void} log Write one line to stdout.
 * @property {(text: string) => void} error Write raw text to stderr.
 * @property {(line: string) => void} errorLine Write one line to stderr.
 */

/** @type {Readonly<Reporter>} */
export const consoleReporter = Object.freeze({
  write: (text) => {
    process.stdout.write(text);
  },
  log: (line) => {
    console.log(line);
  },
  error: (text) => {
    process.stderr.write(text);
  },
  errorLine: (line) => {
    console.error(line);
  },
});

/**
 * Buffers stdout and stderr independently so concurrent checks can replay deterministic output.
 * @returns {{ reporter: Reporter, replay: (target: Reporter) => void }}
 */
function bufferedReporter() {
  /** @type {string[]} */
  const stdout = [];
  /** @type {string[]} */
  const stderr = [];
  return {
    reporter: {
      write: (text) => {
        if (text !== "") {
          stdout.push(text);
        }
      },
      log: (line) => {
        stdout.push(`${line}\n`);
      },
      error: (text) => {
        if (text !== "") {
          stderr.push(text);
        }
      },
      errorLine: (line) => {
        stderr.push(`${line}\n`);
      },
    },
    replay: (target) => {
      const out = stdout.join("");
      const err = stderr.join("");
      if (out !== "") {
        target.write(out);
      }
      if (err !== "") {
        target.error(err);
      }
    },
  };
}

/**
 * Runs tasks concurrently and replays each task's buffered output in task order.
 * Every task settles and every output replays before the first failure in task order is thrown.
 * @template T
 * @param {Reporter} target
 * @param {readonly ((reporter: Reporter) => Promise<T>)[]} tasks
 * @returns {Promise<T[]>}
 */
export async function concurrently(target, tasks) {
  const buffers = tasks.map(() => bufferedReporter());
  const outcomes = await Promise.allSettled(
    tasks.map(async (task, index) => {
      const buffer = buffers[index];
      assert.ok(buffer !== undefined, "Missing buffered reporter");
      return task(buffer.reporter);
    }),
  );
  /** @type {T[]} */
  const values = [];
  /** @type {Error | undefined} */
  let failure;
  for (const [index, outcome] of outcomes.entries()) {
    const buffer = buffers[index];
    if (buffer !== undefined) {
      buffer.replay(target);
    }
    if (outcome.status === "fulfilled") {
      values.push(outcome.value);
    } else if (failure === undefined) {
      failure = toFailure(outcome.reason);
    }
  }
  if (failure !== undefined) {
    throw failure;
  }
  return values;
}

/**
 * @param {unknown} reason
 * @returns {Error}
 */
const toFailure = (reason) => (reason instanceof Error ? reason : new Error(String(reason)));

/**
 * @typedef {object} CapturedResult
 * @property {number | null} status
 * @property {NodeJS.Signals | null} signal
 * @property {string} stdout
 * @property {string} stderr
 * @property {Error | undefined} error
 */

/**
 * Spawns a command asynchronously and buffers stdout and stderr.
 * @param {string} command
 * @param {readonly string[]} args
 * @param {{ cwd?: string, env?: NodeJS.ProcessEnv, input?: string, timeout?: number }} [options]
 * @returns {Promise<CapturedResult>}
 */
export function spawnCapture(command, args, options = {}) {
  const { timeout } = options;
  assert.ok(
    timeout === undefined ||
      timeout === 0 ||
      (Number.isSafeInteger(timeout) && timeout > 0 && timeout <= 2_147_483_647),
    "timeout must be 0 or a positive integer no greater than 2147483647",
  );
  return new Promise((complete) => {
    /** @type {import("node:child_process").ChildProcess | undefined} */
    let started;
    try {
      const child = execFile(
        command,
        args,
        {
          cwd: options.cwd,
          env: options.env,
          encoding: "utf8",
          maxBuffer: 64 * 1024 * 1024,
          timeout,
        },
        (error, stdout, stderr) => {
          const exitFailure =
            error !== null && typeof error.code === "number" && error.killed !== true;
          const failed = error !== null && !exitFailure;
          complete({
            status: failed ? null : child.exitCode,
            signal: child.signalCode,
            stdout: typeof stdout === "string" ? stdout : "",
            stderr: typeof stderr === "string" ? stderr : "",
            error: failed ? error : undefined,
          });
        },
      );
      started = child;
      child.stdin?.on("error", () => undefined).end(options.input);
    } catch (error) {
      started?.stdin?.destroy();
      started?.kill();
      complete({ status: null, signal: null, stdout: "", stderr: "", error: toFailure(error) });
    }
  });
}

/**
 * Published `latest` fields that qualification reads; every other registry field is retained.
 * @typedef {Record<string, unknown> & {
 *   version: string,
 *   repository: Record<string, unknown> & { url: string },
 *   dist: Record<string, unknown> & { integrity: string },
 * }} PublishedMetadata
 */

/**
 * @param {unknown} value
 * @returns {value is PublishedMetadata}
 */
function isPublishedMetadata(value) {
  if (!isRecord(value)) {
    return false;
  }
  const { version, repository, dist } = value;
  return (
    typeof version === "string" &&
    /^\d+\.\d+\.\d+$/.test(version) &&
    isRecord(repository) &&
    typeof repository.url === "string" &&
    repository.url.length > 0 &&
    isRecord(dist) &&
    typeof dist.integrity === "string" &&
    dist.integrity.startsWith("sha512-")
  );
}

/**
 * npm 11 prints one package record; npm 12.2.0 prints the same record in a singleton array.
 * @param {string} stdout
 * @param {string} name
 * @returns {PublishedMetadata}
 */
function parsePublishedMetadata(stdout, name) {
  /** @type {unknown} */
  const parsed = JSON.parse(stdout);
  /** @type {unknown} */
  const metadata = Array.isArray(parsed) && parsed.length === 1 ? parsed[0] : parsed;
  assert.ok(
    isPublishedMetadata(metadata) && metadata.name === name,
    `Invalid published npm metadata for ${name}: expected one package record with exact version, source and integrity`,
  );
  return metadata;
}

/** @param {string|null|undefined} stdout @param {string|null|undefined} stderr */
function isRegistryNotFound(stdout, stderr) {
  if (/^npm (?:ERR!|error) code E404\r?$/m.test(stderr ?? "")) {
    return true;
  }
  try {
    /** @type {unknown} */
    const value = JSON.parse(stdout ?? "");
    return isRecord(value) && isRecord(value.error) && value.error.code === "E404";
  } catch (error) {
    if (error instanceof SyntaxError) {
      return false;
    }
    throw error;
  }
}

/**
 * Reads published `latest` metadata; returns null only for a registry 404 of a channel that
 * awaits its first publication.
 * @param {FleetEntry & { npmPackage: string }} entry
 * @param {readonly string[]} args
 * @param {{ env?: NodeJS.ProcessEnv | undefined, timeout?: number | undefined }} [options]
 * @returns {PublishedMetadata | null}
 */
export function publishedMetadata(entry, args, { env, timeout } = {}) {
  const command = ["view", `${entry.npmPackage}@latest`, "--json", ...args];
  console.log(`$ npm ${command.join(" ")}`);
  const result = spawnSync("npm", command, {
    encoding: "utf8",
    env,
    timeout,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error === undefined && result.status === 0) {
    try {
      return parsePublishedMetadata(result.stdout, entry.npmPackage);
    } catch (error) {
      if (error instanceof SyntaxError) {
        forwardOutput(result.stdout, process.stdout);
        forwardOutput(result.stderr, process.stderr);
        throw new SyntaxError(`Invalid JSON from npm view ${entry.npmPackage}@latest`, {
          cause: error,
        });
      }
      throw error;
    }
  }
  forwardOutput(result.stdout, process.stdout);
  forwardOutput(result.stderr, process.stderr);
  if (result.error) {
    throw result.error;
  }
  if (awaitsFirstPublication(entry) && isRegistryNotFound(result.stdout, result.stderr)) {
    return null;
  }
  throw new Error(`npm exited ${String(result.status)} (${result.signal ?? "no signal"})`);
}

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
  const hostPaths = (process.env.PATH ?? "")
    .split(delimiter)
    .filter((entry) => entry !== "" && isAbsolute(entry));
  const cache = process.env.npm_config_cache;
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
