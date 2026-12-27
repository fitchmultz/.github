import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";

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
 * @property {readonly string[]} [nodes]
 * @property {readonly string[]} [extraPlatforms]
 * @property {Record<string,number>} [contractTimeoutMs]
 * @property {boolean} [releaseQualification]
 */

/**
 * @typedef {{ os: string, node: string, host: "official" | "fork", label: "official" | "fork" }} FleetLane
 */

/** @typedef {Omit<SpawnSyncOptions, "encoding"> & { quiet?: boolean }} RunOptions */

export const codingAgent = "@earendil-works/pi-coding-agent";
export const defaultOfficialNode = "24";
export const defaultForkNode = "26";
export const extraPlatformNode = "26";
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
 * @param {string} [forkNode]
 * @returns {FleetLane[]}
 */
function hostLanes(os, node, forkNode = node) {
  return [
    { os, node, host: "official", label: "official" },
    { os, node: forkNode, host: "fork", label: "fork" },
  ];
}

/**
 * Resolves the required (os, node, host) matrix lanes for one repository entry.
 * Entries without an explicit `nodes` array use the diagonal pair (official on Node 24,
 * fork on Node 26); entries with `nodes` run the full host x node cross-product.
 * @param {FleetEntry} entry
 * @param {"both" | "official" | "fork"} [hostMode]
 * @returns {FleetLane[]}
 */
export function fleetLanes(entry, hostMode = "both") {
  const primaryOs = entry.os ?? "ubuntu-latest";
  const primary =
    entry.nodes === undefined
      ? hostLanes(primaryOs, defaultOfficialNode, defaultForkNode)
      : entry.nodes.flatMap((node) => hostLanes(primaryOs, node));
  const extra = (entry.extraPlatforms ?? []).flatMap((os) => hostLanes(os, extraPlatformNode));
  return [...primary, ...extra].filter((lane) => hostMode === "both" || lane.host === hostMode);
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
/**
 * @param {string} file
 * @returns {unknown}
 */
export const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));
/**
 * @param {string} file
 * @param {unknown} value
 */
export const writeJson = (file, value) =>
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
/** @param {string} file */
export const sha256 = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");
/**
 * Parsed JSON objects keep unknown field values until each field is checked.
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
export const isRecord = (value) =>
  typeof value === "object" && value !== null && !Array.isArray(value);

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
export const readObject = (path) => readRecord(readJson(path));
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
 * @returns {Record<string, string>}
 */
export function githubHeaders() {
  /** @type {Record<string, string>} */
  const headers = { Accept: "application/vnd.github+json" };
  const token = process.env.GH_TOKEN;
  if (token !== undefined && token !== "") {
    headers.Authorization = `Bearer ${token}`;
  }
  return headers;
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
export function run(command, args, { quiet = false, ...options } = {}) {
  console.log(`$ ${command} ${args.join(" ")}`);
  const result = spawnSync(command, args, {
    encoding: "utf8",
    timeout: 600_000,
    maxBuffer: 64 * 1024 * 1024,
    ...options,
  });
  if (!quiet || result.status !== 0) {
    forwardOutput(result.stdout, process.stdout);
    forwardOutput(result.stderr, process.stderr);
  }
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(`${command} exited ${String(result.status)} (${result.signal ?? "no signal"})`);
  }
  return result.stdout;
}

/**
 * @typedef {object} Reporter
 * @property {(text: string) => Promise<void>} write Write raw text to stdout.
 * @property {(line: string) => Promise<void>} log Write one line to stdout.
 * @property {(text: string) => Promise<void>} error Write raw text to stderr.
 * @property {(line: string) => Promise<void>} errorLine Write one line to stderr.
 */

/**
 * Writes a complete chunk to a stream and waits for the write callback and any drain.
 * @param {NodeJS.WritableStream} stream
 * @param {string} chunk
 * @returns {Promise<void>}
 */
export async function writeAll(stream, chunk) {
  if (chunk === "") {
    return;
  }
  /** @type {Promise<void>} */
  const written = new Promise((complete, fail) => {
    let settled = false;
    let flushed = false;
    let drained = false;
    const cleanup = () => {
      stream.off("drain", onDrain);
      stream.off("error", onError);
    };
    /** @param {Error} [error] */
    const finish = (error) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      if (error === undefined) {
        complete();
      } else {
        fail(error);
      }
    };
    const maybeFinish = () => {
      if (flushed && drained) {
        finish();
      }
    };
    const onDrain = () => {
      drained = true;
      maybeFinish();
    };
    /** @param {Error} error */
    const onError = (error) => {
      finish(error);
    };
    /** @param {Error | null | undefined} error */
    const onWritten = (error) => {
      if (error !== null && error !== undefined) {
        finish(error);
        return;
      }
      flushed = true;
      maybeFinish();
    };
    stream.once("error", onError);
    const accepted = stream.write(chunk, onWritten);
    if (accepted) {
      drained = true;
      maybeFinish();
    } else {
      stream.once("drain", onDrain);
    }
  });
  await written;
}

/** @type {Reporter} */
export const consoleReporter = {
  write: (text) => writeAll(process.stdout, text),
  log: (line) => writeAll(process.stdout, `${line}\n`),
  error: (text) => writeAll(process.stderr, text),
  errorLine: (line) => writeAll(process.stderr, `${line}\n`),
};

/**
 * Buffers stdout and stderr independently so concurrent checks can replay deterministic output.
 * @returns {{ reporter: Reporter, replay: (target: Reporter) => Promise<void> }}
 */
export function bufferedReporter() {
  /** @type {string[]} */
  const stdout = [];
  /** @type {string[]} */
  const stderr = [];
  return {
    reporter: {
      write: async (text) => {
        if (text !== "") {
          stdout.push(text);
        }
      },
      log: async (line) => {
        stdout.push(`${line}\n`);
      },
      error: async (text) => {
        if (text !== "") {
          stderr.push(text);
        }
      },
      errorLine: async (line) => {
        stderr.push(`${line}\n`);
      },
    },
    replay: async (target) => {
      const out = stdout.join("");
      const err = stderr.join("");
      if (out !== "") {
        await target.write(out);
      }
      if (err !== "") {
        await target.error(err);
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
      await buffer.replay(target);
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
  const timeout =
    options.timeout !== undefined && options.timeout > 0 ? options.timeout : undefined;
  return new Promise((complete) => {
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
        const exitFailure = error !== null && typeof error.code === "number";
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
    const stdin = child.stdin;
    if (stdin !== null) {
      stdin.on("error", () => undefined);
      stdin.end(options.input);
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
    dist.integrity.length > 0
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
    "Invalid published npm metadata: expected one package record with exact version, source and integrity",
  );
  return metadata;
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
  if (result.error) {
    throw result.error;
  }
  if (result.status === 0) {
    return parsePublishedMetadata(result.stdout, entry.npmPackage);
  }
  forwardOutput(result.stdout, process.stdout);
  forwardOutput(result.stderr, process.stderr);
  if (awaitsFirstPublication(entry) && /\bE404\b/.test(`${result.stdout}\n${result.stderr}`)) {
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
  /** @type {NodeJS.ProcessEnv} */
  const env = {
    PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH ?? ""}`,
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
    npm_config_registry: "https://registry.npmjs.org",
    npm_config_cache: process.env.npm_config_cache ?? join(root, "npm-cache"),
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
  return paths.split("\0").filter(Boolean);
}

/**
 * @param {string} source
 * @param {string} target
 */
export function stageSource(source, target) {
  run("git", ["clone", "--no-hardlinks", "--quiet", source, target]);
  for (const file of worktreePaths(source)) {
    const destination = resolve(target, file);
    if (!existsSync(join(source, file))) {
      rmSync(destination, { recursive: true, force: true });
      continue;
    }
    mkdirSync(dirname(destination), { recursive: true });
    cpSync(join(source, file), destination, { recursive: true });
  }
}
