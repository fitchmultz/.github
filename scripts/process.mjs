import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";

/** @import { SpawnSyncOptions } from "node:child_process" */

/** @typedef {Omit<SpawnSyncOptions, "encoding" | "stdio"> & { quiet?: boolean }} RunOptions */

/**
 * @typedef {object} Reporter
 * @property {(text: string) => void} write Write raw text to stdout.
 * @property {(line: string) => void} log Write one line to stdout.
 * @property {(text: string) => void} error Write raw text to stderr.
 * @property {(line: string) => void} errorLine Write one line to stderr.
 */

/**
 * @typedef {object} CapturedResult
 * @property {number | null} status
 * @property {NodeJS.Signals | null} signal
 * @property {string} stdout
 * @property {string} stderr
 * @property {Error | undefined} error
 */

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
 * @param {unknown} reason
 * @returns {Error}
 */
const toFailure = (reason) => (reason instanceof Error ? reason : new Error(String(reason)));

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
 * @param {AbortSignal} signal
 * @returns {Error}
 */
function abortError(signal) {
  return Object.assign(
    new Error(
      "The operation was aborted",
      signal.reason === undefined ? undefined : { cause: signal.reason },
    ),
    { name: "AbortError", code: "ABORT_ERR" },
  );
}

/**
 * Spawns a command asynchronously and buffers stdout and stderr.
 * When `signal` aborts, waits for child `close` before settling so callers never race cleanup with a live child.
 * @param {string} command
 * @param {readonly string[]} args
 * @param {{ cwd?: string, env?: NodeJS.ProcessEnv, input?: string, timeout?: number, signal?: AbortSignal }} [options]
 * @returns {Promise<CapturedResult>}
 */
export function spawnCapture(command, args, options = {}) {
  const { timeout, signal } = options;
  assert.ok(
    timeout === undefined ||
      timeout === 0 ||
      (Number.isSafeInteger(timeout) && timeout > 0 && timeout <= 2_147_483_647),
    "timeout must be 0 or a positive integer no greater than 2147483647",
  );
  if (signal?.aborted === true) {
    return Promise.resolve({
      status: null,
      signal: null,
      stdout: "",
      stderr: "",
      error: abortError(signal),
    });
  }
  return new Promise((complete) => {
    /** @type {import("node:child_process").ChildProcess | undefined} */
    let started;
    let settled = false;
    /** @param {CapturedResult} result */
    const finish = (result) => {
      if (!settled) {
        settled = true;
        complete(result);
      }
    };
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
          ...(signal === undefined ? {} : { signal }),
        },
        (error, stdout, stderr) => {
          const exitFailure =
            error !== null && typeof error.code === "number" && error.killed !== true;
          const failed = error !== null && !exitFailure;
          const buildResult = () => ({
            status: failed ? null : child.exitCode,
            signal: child.signalCode,
            stdout: typeof stdout === "string" ? stdout : "",
            stderr: typeof stderr === "string" ? stderr : "",
            error: failed ? error : undefined,
          });
          if (child.exitCode === null && child.signalCode === null && child.pid !== undefined) {
            child.once("close", () => {
              finish(buildResult());
            });
            return;
          }
          finish(buildResult());
        },
      );
      started = child;
      child.stdin?.on("error", () => undefined).end(options.input);
    } catch (error) {
      started?.stdin?.destroy();
      started?.kill();
      finish({ status: null, signal: null, stdout: "", stderr: "", error: toFailure(error) });
    }
  });
}

/**
 * Runs a command asynchronously while keeping the Node event loop responsive to signals.
 * @param {string} command
 * @param {readonly string[]} args
 * @param {{ cwd?: string, env?: NodeJS.ProcessEnv, quiet?: boolean, timeout?: number, signal?: AbortSignal }} [options]
 * @returns {Promise<string>}
 */
export async function runAsync(
  command,
  args,
  { cwd, env, quiet = false, timeout = 600_000, signal } = {},
) {
  console.log(`$ ${command} ${args.join(" ")}`);
  const result = await spawnCapture(command, args, {
    ...(cwd === undefined ? {} : { cwd }),
    ...(env === undefined ? {} : { env }),
    timeout,
    ...(signal === undefined ? {} : { signal }),
  });
  if (!quiet || result.error !== undefined || result.status !== 0) {
    forwardOutput(result.stdout, process.stdout);
    forwardOutput(result.stderr, process.stderr);
  }
  if (result.error !== undefined) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(`${command} exited ${String(result.status)} (${result.signal ?? "no signal"})`);
  }
  return result.stdout;
}
