import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { createHash } from "node:crypto";
import fs, {
  chmodSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import test from "node:test";
import { inspect } from "node:util";
import { entryFromManifest, fleetLanes, runnerPlatform } from "../scripts/fleet.mjs";
import {
  appendGitHubOutput,
  appendStepSummary,
  GITHUB_API_VERSION,
  githubHeaders,
  parseJsonResponse,
} from "../scripts/github-actions.mjs";
import {
  readJson,
  readObject,
  sha256,
  sha256Hex,
  sha512Sri,
  writeJson,
} from "../scripts/json-io.mjs";
import { normalizeRepoUrl, NPM_REGISTRY, publishedMetadata } from "../scripts/npm-registry.mjs";
import { concurrently, run, spawnCapture } from "../scripts/process.mjs";
import {
  compareCodeUnits,
  FULL_SHA_PATTERN,
  isOutsideDirectory,
  isPositiveSafeInteger,
  isRecord,
  readMatch,
  REPO_SLUG_PATTERN,
  RUN_ID_PATTERN,
  SHA256_PATTERN,
} from "../scripts/validation.mjs";
import {
  FORK_INSTALL_FILES,
  isolatedEnvironment,
  stageSource,
  worktreePaths,
} from "../scripts/workspace.mjs";
import * as commonShim from "../scripts/common.mjs";
import * as fleetModule from "../scripts/fleet.mjs";
import * as githubActionsModule from "../scripts/github-actions.mjs";
import * as jsonIoModule from "../scripts/json-io.mjs";
import * as npmRegistryModule from "../scripts/npm-registry.mjs";
import * as processModule from "../scripts/process.mjs";
import * as validationModule from "../scripts/validation.mjs";
import * as workspaceModule from "../scripts/workspace.mjs";

/** @param {import("node:test").TestContext} t @param {string} name */
function temporaryDirectory(t, name) {
  const root = mkdtempSync(join(tmpdir(), name));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

/** @param {import("node:test").TestContext} t @param {string[]} names */
function restoreEnvironment(t, names) {
  const snapshot = names.map((name) => /** @type {const} */ ([name, process.env[name]]));
  t.after(() => {
    for (const [name, value] of snapshot) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  });
}

await test("runnerPlatform maps Linux and macOS lanes and rejects unsupported platforms", () => {
  assert.equal(runnerPlatform("ubuntu-latest"), "linux");
  assert.equal(runnerPlatform("macos-latest"), "darwin");
  for (const os of ["windows-latest", "win32", "freebsd"]) {
    assert.throws(() => runnerPlatform(os), { message: `Unsupported runner OS: ${os}` });
  }
});

await test("isolation paths preserve one filesystem identity through directory aliases", (t) => {
  const root = temporaryDirectory(t, "pi-isolation-");
  const target = join(root, "target");
  const alias = join(root, "alias");
  mkdirSync(target);
  symlinkSync(target, alias, "dir");
  const env = isolatedEnvironment(join(alias, "new-root"));
  assert.ok(env["HOME"] !== undefined && env["TMPDIR"] !== undefined);
  assert.equal(env["HOME"], realpathSync.native(env["HOME"]));
  assert.equal(env["TMPDIR"], realpathSync.native(env["TMPDIR"]));
  assert.equal(env["USERPROFILE"], env["HOME"]);
  assert.equal(env["TMP"], env["TMPDIR"]);
  assert.equal(env["TEMP"], env["TMPDIR"]);
});

await test("isolatedEnvironment forwards host proxy configuration without leaking unrelated env vars", (t) => {
  const root = temporaryDirectory(t, "pi-proxy-env-");
  const keys = [
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "no_proxy",
    "NODE_USE_ENV_PROXY",
    "UNRELATED_SECRET",
  ];
  restoreEnvironment(t, keys);
  process.env["HTTP_PROXY"] = "http://192.168.122.1:3128";
  process.env["HTTPS_PROXY"] = "http://192.168.122.1:3128";
  process.env["NO_PROXY"] = "localhost,127.0.0.1,::1";
  process.env["http_proxy"] = "http://192.168.122.1:3128";
  process.env["https_proxy"] = "http://192.168.122.1:3128";
  process.env["no_proxy"] = "localhost,127.0.0.1,::1";
  process.env["NODE_USE_ENV_PROXY"] = "1";
  process.env["UNRELATED_SECRET"] = "must-not-leak";
  const env = isolatedEnvironment(join(root, "iso"));
  assert.equal(env["HTTP_PROXY"], "http://192.168.122.1:3128");
  assert.equal(env["HTTPS_PROXY"], "http://192.168.122.1:3128");
  assert.equal(env["NO_PROXY"], "localhost,127.0.0.1,::1");
  assert.equal(env["http_proxy"], "http://192.168.122.1:3128");
  assert.equal(env["https_proxy"], "http://192.168.122.1:3128");
  assert.equal(env["no_proxy"], "localhost,127.0.0.1,::1");
  assert.equal(env["NODE_USE_ENV_PROXY"], "1");
  assert.equal(env["UNRELATED_SECRET"], undefined);
});

const scoped = {
  repo: "pi-mcp-adapter",
  npmPackage: "@fitchmultz/pi-mcp-adapter",
  npmRelease: "automatic",
};
const unscoped = { repo: "pi-oracle", npmPackage: "pi-oracle", npmRelease: "automatic" };

await test("published metadata normalizes npm records and rejects registry 404s", (t) => {
  const bin = temporaryDirectory(t, "pi-fake-npm-");
  const npm = join(bin, "npm");
  /** @param {string} body */
  const fake = (body) => {
    writeFileSync(npm, `#!/bin/sh\n${body}\n`);
    chmodSync(npm, 0o755);
  };
  const env = { ...process.env, PATH: `${bin}${delimiter}${process.env["PATH"] ?? ""}` };
  fake(`echo '{"error":{"code":"E404","summary":"Not Found"}}'; exit 1`);
  for (const repo of ["pi-subagents", "pi-mcp-adapter", "pi-apply-edits"]) {
    assert.throws(
      () => publishedMetadata({ ...scoped, repo, npmPackage: `@fitchmultz/${repo}` }, [], { env }),
      /npm exited 1/,
    );
  }
  assert.throws(() => publishedMetadata(unscoped, [], { env }), /npm exited 1/);
  fake(`printf 'npm ERR! code E404\\r\\n' >&2; exit 1`);
  assert.throws(() => publishedMetadata(scoped, [], { env }), /npm exited 1/);
  fake(`echo 'npm error code E404' >&2; exit 1`);
  assert.throws(() => publishedMetadata(scoped, [], { env }), /npm exited 1/);
  fake(`echo 'HTTP 404 Not Found'; exit 1`);
  assert.throws(() => publishedMetadata(scoped, [], { env }), /npm exited 1/);
  for (const message of [
    "npm error code ETIMEDOUT",
    "proxy: npm error code E404",
    "npm error code E404 from proxy",
  ]) {
    fake(`echo '{"error":{"code":"E500","summary":"proxy-E404"}}'; echo '${message}' >&2; exit 1`);
    assert.throws(() => publishedMetadata(scoped, [], { env }), /npm exited 1/);
  }
  const record = {
    name: "@fitchmultz/pi-mcp-adapter",
    version: "1.2.3",
    repository: { url: "git+https://github.com/fitchmultz/pi-mcp-adapter.git" },
    dist: { integrity: "sha512-fixture" },
  };
  // npm 11 emits an object; the independently observed npm 12.2.0 view response is a singleton array.
  for (const metadata of [record, [record]]) {
    fake(`printf '%s\\n' "$@" > "$ARGV_LOG"; echo '${JSON.stringify(metadata)}'`);
    const argv = join(bin, "argv");
    assert.deepEqual(
      publishedMetadata(scoped, ["--registry", "https://registry.example", "--prefer-online"], {
        env: { ...env, ARGV_LOG: argv },
      }),
      record,
    );
    assert.deepEqual(readFileSync(argv, "utf8").trimEnd().split("\n"), [
      "view",
      "@fitchmultz/pi-mcp-adapter@latest",
      "--json",
      "--registry",
      "https://registry.example",
      "--prefer-online",
    ]);
  }
  for (const metadata of [
    null,
    "metadata",
    1,
    [],
    [record, record],
    [null],
    [[record]],
    {},
    { ...record, name: "@someone/pi-mcp-adapter" },
    { ...record, version: "latest" },
    { ...record, version: undefined },
    { ...record, repository: {} },
    { ...record, dist: {} },
    { ...record, dist: { integrity: "sha1-not-supported" } },
  ]) {
    fake(`echo '${JSON.stringify(metadata)}'`);
    assert.throws(
      () => publishedMetadata(scoped, [], { env }),
      /Invalid published npm metadata for @fitchmultz\/pi-mcp-adapter/,
    );
  }
  const stdout = t.mock.method(process.stdout, "write", () => true);
  const stderr = t.mock.method(process.stderr, "write", () => true);
  fake(`echo '{not json}'; echo 'npm diagnostic' >&2`);
  assert.throws(
    () => publishedMetadata(scoped, [], { env }),
    (error) => {
      assert.ok(error instanceof SyntaxError && error.cause instanceof SyntaxError);
      assert.equal(error.message, `Invalid JSON from npm view ${scoped.npmPackage}@latest`);
      return true;
    },
  );
  assert.ok(stdout.mock.calls.some((call) => call.arguments[0] === "{not json}\n"));
  assert.ok(stderr.mock.calls.some((call) => call.arguments[0] === "npm diagnostic\n"));
  fake(
    `echo partial-stdout; echo partial-stderr >&2; exec "${process.execPath}" -e 'setInterval(() => {}, 1000)'`,
  );
  assert.throws(() => publishedMetadata(scoped, [], { env, timeout: 300 }), { code: "ETIMEDOUT" });
  assert.ok(stdout.mock.calls.some((call) => call.arguments[0] === "partial-stdout\n"));
  assert.ok(stderr.mock.calls.some((call) => call.arguments[0] === "partial-stderr\n"));
});

await test("fleetLanes resolves Node 26 host defaults, explicit nodes, and macOS extra platforms", () => {
  assert.deepEqual(fleetLanes({ repo: "ordinary", kind: "extension" }), [
    { os: "ubuntu-latest", node: "26", host: "official", label: "official" },
    { os: "ubuntu-latest", node: "26", host: "fork", label: "fork" },
  ]);
  assert.deepEqual(fleetLanes({ repo: "ordinary", kind: "extension" }, "fork"), [
    { os: "ubuntu-latest", node: "26", host: "fork", label: "fork" },
  ]);
  assert.deepEqual(
    fleetLanes({
      repo: "complex",
      kind: "extension",
      nodes: ["27"],
      extraPlatforms: ["macos-latest"],
    }),
    [
      { os: "ubuntu-latest", node: "27", host: "official", label: "official" },
      { os: "ubuntu-latest", node: "27", host: "fork", label: "fork" },
      { os: "macos-latest", node: "26", host: "official", label: "official" },
      { os: "macos-latest", node: "26", host: "fork", label: "fork" },
    ],
  );
  assert.deepEqual(
    entryFromManifest("ext", { pi: { extensions: ["./index.ts"], skills: ["./skills"] } }),
    { repo: "ext", kind: "extension" },
  );
  assert.deepEqual(entryFromManifest("skills", { pi: { skills: ["./skills"] } }), {
    repo: "skills",
    kind: "assets",
  });
  assert.deepEqual(
    entryFromManifest("mac", { os: ["darwin"], pi: { extensions: ["./index.ts"] } }),
    { repo: "mac", kind: "extension", os: "macos-latest" },
  );
});

await test("concurrently captures synchronous throws and replays every buffered output", async () => {
  /** @type {string[]} */
  const stdout = [];
  /** @type {string[]} */
  const stderr = [];
  /** @type {import("../scripts/process.mjs").Reporter} */
  const reporter = {
    write: (text) => {
      stdout.push(text);
    },
    log: (line) => {
      stdout.push(`${line}\n`);
    },
    error: (text) => {
      stderr.push(text);
    },
    errorLine: (line) => {
      stderr.push(`${line}\n`);
    },
  };
  const thrown = new Error("synchronous task failure");
  await assert.rejects(
    concurrently(reporter, [
      async (output) => {
        output.log("first");
        return "first";
      },
      () => {
        throw thrown;
      },
      async (output) => {
        output.errorLine("third-error");
        throw new Error("asynchronous task failure");
      },
      async (output) => {
        output.write("");
        output.error("");
        return "empty";
      },
    ]),
    (error) => error === thrown,
  );
  assert.deepEqual(stdout, ["first\n"]);
  assert.deepEqual(stderr, ["third-error\n"]);
});

await test("spawnCapture fails with a bounded error above the 64 MiB subprocess output limit", async () => {
  const chunkSize = 256 * 1024;
  const result = await spawnCapture(process.execPath, [
    "-e",
    `const chunk = "x".repeat(${String(chunkSize)}); for (let index = 0; index < 257; index += 1) process.stdout.write(chunk);`,
  ]);
  assert.ok(result.error !== undefined);
  assert.match(result.error.message, /maxBuffer/);
  assert.equal(result.status, null);
  assert.ok(result.stdout.length <= 64 * 1024 * 1024);
  assert.ok(result.stdout.length >= 64 * 1024 * 1024 - chunkSize);
});

await test("isolatedEnvironment avoids current-directory PATH entries and resolves only nonempty shared npm caches", (t) => {
  const directory = temporaryDirectory(t, "pi-isolation-path-");
  restoreEnvironment(t, ["PATH", "npm_config_cache", "https_proxy"]);
  process.env["PATH"] = "";
  process.env["npm_config_cache"] = "";
  process.env["https_proxy"] = "";
  const local = isolatedEnvironment(directory);
  assert.equal(local["PATH"], dirname(process.execPath));
  assert.equal(local["npm_config_cache"], join(realpathSync.native(directory), "npm-cache"));
  assert.equal(local["npm_config_registry"], "https://registry.npmjs.org");
  assert.equal(local["https_proxy"], undefined);
  const bin = join(directory, "bin");
  const tools = join(directory, "tools");
  process.env["PATH"] = ["", bin, ".", "relative/bin", "", tools, ""].join(delimiter);
  assert.equal(
    isolatedEnvironment(directory)["PATH"],
    [dirname(process.execPath), bin, tools].join(delimiter),
  );
  delete process.env["PATH"];
  process.env["npm_config_cache"] = "shared-cache";
  const shared = isolatedEnvironment(directory);
  assert.equal(shared["PATH"], dirname(process.execPath));
  assert.equal(shared["npm_config_cache"], resolve("shared-cache"));
});

await test("fleet defaults collapse duplicate lanes and reject empty nodes or an incorrect mac-only inference", () => {
  assert.deepEqual(entryFromManifest("mixed", { os: ["linux", "darwin"] }), {
    repo: "mixed",
    kind: "assets",
  });
  assert.throws(() => fleetLanes({ repo: "empty", nodes: [] }), /empty: nodes is empty/);
  assert.deepEqual(
    fleetLanes(
      {
        repo: "duplicates",
        nodes: ["26", "26"],
        extraPlatforms: ["ubuntu-latest", "macos-latest", "macos-latest"],
      },
      "official",
    ),
    [
      { os: "ubuntu-latest", node: "26", host: "official", label: "official" },
      { os: "macos-latest", node: "26", host: "official", label: "official" },
    ],
  );
});

await test("concurrently preserves task order even when tasks finish out of order", async () => {
  const { promise, resolve: finish } = Promise.withResolvers();
  /** @type {string[]} */
  const output = [];
  /** @param {string} text */
  const record = (text) => {
    output.push(text);
  };
  /** @type {import("../scripts/process.mjs").Reporter} */
  const reporter = {
    write: record,
    log: record,
    error: record,
    errorLine: record,
  };
  assert.deepEqual(await concurrently(reporter, []), []);
  assert.deepEqual(
    await concurrently(reporter, [
      async (log) => {
        await promise;
        log.write("first");
        return 1;
      },
      async (log) => {
        log.write("second");
        finish(undefined);
        return 2;
      },
    ]),
    [1, 2],
  );
  assert.deepEqual(output, ["first", "second"]);
  const firstError = new Error("failed first task");
  const { promise: secondFailed, resolve: releaseFirst } = Promise.withResolvers();
  await assert.rejects(
    concurrently(reporter, [
      async (log) => {
        await secondFailed;
        log.errorLine("first task");
        throw firstError;
      },
      async (log) => {
        log.errorLine("second task");
        releaseFirst(undefined);
        throw new Error("failed earlier");
      },
    ]),
    (error) => error === firstError,
  );
  assert.deepEqual(output.slice(2), ["first task\n", "second task\n"]);
  await assert.rejects(
    concurrently(reporter, [
      () => {
        AbortSignal.abort("non-Error rejection").throwIfAborted();
        return Promise.resolve();
      },
    ]),
    { message: "non-Error rejection" },
  );
});

await test("spawnCapture distinguishes exit, signal, timeout, launch errors, and invalid options", async () => {
  assert.deepEqual(
    await spawnCapture(
      process.execPath,
      ["-e", "process.stdout.write('out'); process.stderr.write('err'); process.exitCode = 7"],
      { timeout: 0 },
    ),
    {
      status: 7,
      signal: null,
      stdout: "out",
      stderr: "err",
      error: undefined,
    },
  );
  const terminated = await spawnCapture("/bin/sh", ["-c", 'kill -TERM "$$"']);
  assert.equal(terminated.status, null);
  assert.equal(terminated.signal, "SIGTERM");
  assert.ok(terminated.error instanceof Error);
  const timedOut = await spawnCapture(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    timeout: 300,
  });
  assert.equal(timedOut.status, null);
  assert.equal(timedOut.signal, "SIGTERM");
  assert.ok(
    timedOut.error instanceof Error && "killed" in timedOut.error && timedOut.error.killed === true,
  );
  const missing = await spawnCapture("/nonexistent-pi-test-command", []);
  assert.equal(missing.status, null);
  assert.equal(missing.signal, null);
  assert.ok(
    missing.error instanceof Error && "code" in missing.error && missing.error.code === "ENOENT",
  );
  const invalid = await spawnCapture("invalid\0command", []);
  assert.equal(invalid.status, null);
  assert.equal(invalid.signal, null);
  assert.equal(invalid.stdout, "");
  assert.equal(invalid.stderr, "");
  assert.ok(
    invalid.error instanceof Error &&
      "code" in invalid.error &&
      invalid.error.code === "ERR_INVALID_ARG_VALUE",
  );
  for (const timeout of [-1, Number.NaN, Infinity, 1.5, 2_147_483_648, Number.MAX_SAFE_INTEGER]) {
    assert.throws(() => spawnCapture(process.execPath, [], { timeout }), /timeout must be/);
  }
});

await test("spawnCapture forwards stdin, cwd, and the supplied environment", async (t) => {
  const cwd = realpathSync.native(temporaryDirectory(t, "pi-spawn-cwd-"));
  const result = await spawnCapture(
    process.execPath,
    [
      "-e",
      `process.stdout.write(JSON.stringify([process.cwd(), process.env.FIXTURE, require("node:fs").readFileSync(0, "utf8")]));`,
    ],
    { cwd, env: { FIXTURE: "value" }, input: "input\n" },
  );
  assert.deepEqual(result, {
    status: 0,
    signal: null,
    stdout: JSON.stringify([cwd, "value", "input\n"]),
    stderr: "",
    error: undefined,
  });
});

await test("spawnCapture keeps a timeout failure when SIGTERM cleanup exits with a numeric code", async () => {
  const result = await spawnCapture(
    "/bin/sh",
    ["-c", "trap 'exit 7' TERM; while :; do sleep 0.05; done"],
    { timeout: 500 },
  );
  assert.equal(result.status, null);
  assert.equal(result.signal, null);
  assert.ok(
    result.error instanceof Error && "killed" in result.error && result.error.killed === true,
  );
  assert.equal("code" in result.error && result.error.code, 7);
});

await test("spawnCapture resolves with an AbortError without spawning when signal is already aborted", async (t) => {
  const root = temporaryDirectory(t, "pi-spawn-aborted-");
  const execFileSpy = t.mock.method(childProcess, "execFile");
  syncBuiltinESMExports();
  t.after(() => {
    execFileSpy.mock.restore();
    syncBuiltinESMExports();
  });
  const customReason = new Error("already canceled");
  for (let iteration = 0; iteration < 10; iteration += 1) {
    const marker = join(root, `marker-${String(iteration)}`);
    const signal = iteration % 2 === 0 ? AbortSignal.abort() : AbortSignal.abort(customReason);
    const result = await spawnCapture(
      process.execPath,
      ["-e", `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "spawned")`],
      { signal },
    );
    assert.equal(existsSync(marker), false, `iteration ${String(iteration)} spawned child`);
    assert.equal(result.status, null);
    assert.equal(result.signal, null);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr, "");
    assert.ok(result.error instanceof Error);
    assert.equal(result.error.name, "AbortError");
    assert.equal("code" in result.error && result.error.code, "ABORT_ERR");
    assert.equal(result.error.cause, signal.reason);
  }
  assert.equal(execFileSpy.mock.callCount(), 0);
});

await test("run logs commands, captures piped output, and forwards quiet failures", (t) => {
  const stdout = t.mock.method(process.stdout, "write", () => true);
  const stderr = t.mock.method(process.stderr, "write", () => true);
  const log = t.mock.method(console, "log", () => undefined);
  const native = childProcess.spawnSync;
  const wrapped = t.mock.method(
    childProcess,
    "spawnSync",
    (
      /** @type {string} */ command,
      /** @type {readonly string[]} */ args,
      /** @type {import("node:child_process").SpawnSyncOptionsWithStringEncoding} */ options,
    ) => native(command, args, options),
  );
  syncBuiltinESMExports();
  try {
    const options = { quiet: true, timeout: undefined, stdio: "ignore" };
    assert.equal(
      run(
        process.execPath,
        ["-e", "process.stdout.write('quiet'); process.stderr.write('hidden')"],
        options,
      ),
      "quiet",
    );
    const first = wrapped.mock.calls.at(0);
    assert.ok(first !== undefined);
    assert.partialDeepStrictEqual(first.arguments[2], { timeout: 600_000, stdio: "pipe" });
    assert.equal(log.mock.callCount(), 1);
    assert.equal(stdout.mock.callCount(), 0);
    assert.equal(stderr.mock.callCount(), 0);
    assert.throws(
      () =>
        run(
          process.execPath,
          ["-e", "process.stdout.write('out'); process.stderr.write('err'); process.exitCode = 7"],
          { quiet: true },
        ),
      /exited 7/,
    );
    assert.equal(stdout.mock.calls[0]?.arguments[0], "out");
    assert.equal(stderr.mock.calls[0]?.arguments[0], "err");
    assert.equal(
      run("/bin/sh", ["-c", "printf visible; printf diagnostic >&2"], { quiet: false }),
      "visible",
    );
    assert.equal(stdout.mock.calls[1]?.arguments[0], "visible");
    assert.equal(stderr.mock.calls[1]?.arguments[0], "diagnostic");
    assert.throws(
      () => run("/bin/sh", ["-c", 'printf before-signal; kill -TERM "$$"'], { quiet: true }),
      /exited null \(SIGTERM\)/,
    );
    assert.equal(stdout.mock.calls[2]?.arguments[0], "before-signal");
    assert.throws(
      () =>
        run(
          "/bin/sh",
          [
            "-c",
            "trap 'exit 0' TERM; printf timeout-out; printf timeout-err >&2; while :; do sleep 0.05; done",
          ],
          { quiet: true, timeout: 500 },
        ),
      { code: "ETIMEDOUT" },
    );
    assert.equal(wrapped.mock.calls.at(-1)?.result?.status, 0);
    assert.equal(stdout.mock.calls[3]?.arguments[0], "timeout-out");
    assert.equal(stderr.mock.calls[2]?.arguments[0], "timeout-err");
    assert.throws(() => run("/nonexistent-pi-test-command", [], { quiet: true }), {
      code: "ENOENT",
    });
  } finally {
    wrapped.mock.restore();
    syncBuiltinESMExports();
  }
});

await test("githubHeaders accepts a printable token and never echoes malformed header values", (t) => {
  restoreEnvironment(t, ["GH_TOKEN"]);
  delete process.env["GH_TOKEN"];
  assert.deepEqual(githubHeaders(), { Accept: "application/vnd.github+json" });
  process.env["GH_TOKEN"] = "valid-token";
  assert.equal(githubHeaders()["Authorization"], "Bearer valid-token");
  assert.equal(githubHeaders("explicit-token")["Authorization"], "Bearer explicit-token");
  assert.equal(GITHUB_API_VERSION, "2022-11-28");
  for (const value of [
    "",
    " \t ",
    "hidden-secret\r\nX-Custom: injected",
    "hidden-secreté",
    "hidden-secret\u007f",
  ]) {
    process.env["GH_TOKEN"] = value;
    assert.throws(githubHeaders, { message: "Invalid GH_TOKEN" });
  }
});

await test("isRecord accepts only plain and null-prototype objects, including ESM namespaces", async () => {
  for (const value of [{}, Object.create(null), await import("../scripts/validation.mjs")]) {
    assert.equal(isRecord(value), true);
  }
  for (const value of [
    null,
    [],
    new Date(),
    /x/,
    new Map(),
    new Set(),
    Buffer.alloc(0),
    new Uint8Array(),
    new Error(),
  ]) {
    assert.equal(isRecord(value), false);
  }
});

await test("JSON helpers report the filename, preserve syntax causes, and replace files atomically", (t) => {
  const directory = temporaryDirectory(t, "pi-json-");
  const file = join(directory, "metadata.json");
  writeFileSync(file, "{");
  assert.throws(
    () => readJson(file),
    (error) => {
      assert.ok(error instanceof SyntaxError && error.cause instanceof SyntaxError);
      assert.ok(error.message.includes(file));
      return true;
    },
  );
  writeJson(file, [1]);
  assert.throws(() => readObject(file), { message: `${file}: Expected a JSON object` });
  chmodSync(file, 0o600);
  const before = openSync(file, "r");
  try {
    writeJson(file, { value: 2 });
    assert.equal(readFileSync(before, "utf8"), "[\n  1\n]\n");
    assert.deepEqual(readObject(file), { value: 2 });
    assert.equal(lstatSync(file).mode & 0o777, 0o600);
  } finally {
    closeSync(before);
  }
  for (const value of [undefined, Symbol("invalid"), () => 1]) {
    assert.throws(() => writeJson(file, value), /Cannot serialize JSON.*metadata\.json/);
  }
  /** @type {{ self?: unknown }} */
  const circular = {};
  circular.self = circular;
  for (const value of [1n, circular]) {
    assert.throws(
      () => writeJson(file, value),
      (error) => {
        assert.ok(error instanceof TypeError && error.cause instanceof TypeError);
        assert.equal(error.message, `Cannot serialize JSON for ${file}`);
        return true;
      },
    );
  }
  mkdirSync(join(directory, "blocked"));
  assert.throws(() => writeJson(join(directory, "blocked"), { value: 3 }));
  assert.deepEqual(readdirSync(directory).sort(), ["blocked", "metadata.json"]);
  assert.deepEqual(readObject(file), { value: 2 });
});

await test("writeJson preserves group write permission under a restrictive umask", (t) => {
  const file = join(temporaryDirectory(t, "pi-json-mode-"), "metadata.json");
  writeFileSync(file, "{}");
  chmodSync(file, 0o664);
  const jsonIo = new URL("../scripts/json-io.mjs", import.meta.url);
  const result = childProcess.spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import { writeJson } from ${JSON.stringify(jsonIo.href)};
       process.umask(0o022);
       writeJson(process.argv[1], { updated: true });`,
      file,
    ],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  assert.deepEqual(readObject(file), { updated: true });
  assert.equal(lstatSync(file).mode & 0o777, 0o664);
});

await test("writeJson replaces a symlink without inheriting its permissions or modifying its target", (t) => {
  const directory = temporaryDirectory(t, "pi-json-link-");
  const file = join(directory, "link.json");
  const target = join(directory, "target.json");
  const umask = process.umask(0o022);
  try {
    writeJson(target, { old: true });
    symlinkSync("target.json", file);
    writeJson(file, { new: true });
    const replacement = lstatSync(file);
    assert.ok(replacement.isFile());
    assert.equal(replacement.mode & 0o777, 0o644);
    assert.deepEqual(readObject(file), { new: true });
    assert.deepEqual(readObject(target), { old: true });
  } finally {
    process.umask(umask);
  }
});

await test("writeJson fsyncs both the temp file and parent directory and preserves original errors when cleanup fails", (t) => {
  const directory = temporaryDirectory(t, "pi-json-durability-");
  const file = join(directory, "durable.json");
  /** @type {string[]} */
  const events = [];
  const nativeFsync = fs.fsyncSync;
  const nativeRename = fs.renameSync;
  const nativeRm = fs.rmSync;
  const fsyncMock = t.mock.method(fs, "fsyncSync", (/** @type {number} */ fd) => {
    events.push("fsync");
    nativeFsync(fd);
  });
  const renameMock = t.mock.method(
    fs,
    "renameSync",
    (/** @type {fs.PathLike} */ oldPath, /** @type {fs.PathLike} */ newPath) => {
      events.push("rename");
      nativeRename(oldPath, newPath);
    },
  );
  syncBuiltinESMExports();
  try {
    writeJson(file, { durable: true });
    assert.deepEqual(events, ["fsync", "rename", "fsync"]);
    assert.deepEqual(readObject(file), { durable: true });
  } finally {
    fsyncMock.mock.restore();
    renameMock.mock.restore();
    syncBuiltinESMExports();
  }

  const originalFailure = new Error("simulated rename failure");
  const failingRename = t.mock.method(fs, "renameSync", () => {
    throw originalFailure;
  });
  const failingRm = t.mock.method(fs, "rmSync", () => {
    throw new Error("cleanup failed");
  });
  syncBuiltinESMExports();
  try {
    assert.throws(
      () => writeJson(file, { durable: false }),
      (error) => error === originalFailure,
    );
  } finally {
    failingRename.mock.restore();
    failingRm.mock.restore();
    syncBuiltinESMExports();
    for (const entry of readdirSync(directory)) {
      if (entry.startsWith(".json-")) {
        nativeRm(join(directory, entry), { force: true });
      }
    }
  }
});

await test("readJson rejects a FIFO without waiting for a writer", (t) => {
  const file = join(temporaryDirectory(t, "pi-json-fifo-"), "metadata.json");
  run("mkfifo", [file], { quiet: true });
  const jsonIo = new URL("../scripts/json-io.mjs", import.meta.url);
  const result = childProcess.spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import { readJson } from ${JSON.stringify(jsonIo.href)}; readJson(process.argv[1]);`,
      file,
    ],
    { encoding: "utf8", timeout: 2_000 },
  );
  assert.equal(result.error, undefined);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /metadata\.json: Expected a regular file/);
});

await test("readJson enforces the byte limit before reading an oversized regular file", (t) => {
  const file = join(temporaryDirectory(t, "pi-json-oversized-"), "metadata.json");
  writeFileSync(file, "{}");
  truncateSync(file, 32 * 1024 * 1024 + 1);
  assert.throws(() => readJson(file), /metadata\.json: Text exceeds 33554432 bytes/);
});

await test("readJson rejects malformed UTF-8 instead of substituting a replacement character", (t) => {
  const file = join(temporaryDirectory(t, "pi-json-encoding-"), "metadata.json");
  const text = "👋";
  writeFileSync(file, `${" ".repeat(64 * 1024 - 7)}{"a":"${text}"}`);
  assert.deepEqual(readJson(file), { a: text });
  writeFileSync(
    file,
    Buffer.concat([Buffer.from('{"a":"'), Buffer.from([0xff]), Buffer.from('"}')]),
  );
  assert.throws(() => readJson(file), /metadata\.json: Invalid UTF-8/);
});

await test("readJson accepts a UTF-8 BOM before JSON", (t) => {
  const file = join(temporaryDirectory(t, "pi-json-bom-"), "metadata.json");
  writeFileSync(file, '\ufeff{"value":true}');
  assert.deepEqual(readJson(file), { value: true });
});

await test("readMatch and digest helpers accept exact values and report mismatches", (t) => {
  assert.equal(readMatch("abc-12", /^[a-z]+-\d+$/), "abc-12");
  assert.throws(() => readMatch(12, /^\d+$/, "expected text"), { message: "expected text" });
  assert.throws(() => readMatch("x", /^\d+$/, "expected digits"), { message: "expected digits" });
  const file = join(temporaryDirectory(t, "pi-sha-"), "bytes");
  assert.throws(() => sha256(file), { code: "ENOENT" });
  const bytes = Buffer.concat([
    Buffer.alloc(65_536, 1),
    Buffer.alloc(65_536, 2),
    Buffer.alloc(17, 3),
  ]);
  for (const input of [Buffer.alloc(0), bytes]) {
    writeFileSync(file, input);
    assert.equal(sha256(file), createHash("sha256").update(input).digest("hex"));
    assert.equal(sha256Hex(input), sha256(file));
    assert.equal(sha512Sri(input), `sha512-${createHash("sha512").update(input).digest("base64")}`);
  }
  for (const url of [
    "git+https://example.com/repo.git/",
    "https://example.com/repo.git",
    "https://example.com/repo/",
  ]) {
    assert.equal(normalizeRepoUrl(url), "https://example.com/repo");
  }
});

await test("shared input primitives use exact formats and deterministic code-unit order", () => {
  for (const [pattern, accepted, rejected] of /** @type {const} */ ([
    [FULL_SHA_PATTERN, "a".repeat(40), ["a".repeat(39), "A".repeat(40), "a".repeat(41)]],
    [SHA256_PATTERN, "b".repeat(64), ["b".repeat(63), "B".repeat(64), "b".repeat(65)]],
    [RUN_ID_PATTERN, "123", ["0", "01", "1e3", "123\n"]],
    [REPO_SLUG_PATTERN, ".one-2_three", ["", ".", "..", "../repo", "owner/repo"]],
  ])) {
    assert.match(accepted, pattern);
    for (const value of rejected) {
      assert.doesNotMatch(value, pattern);
    }
  }
  assert.equal(NPM_REGISTRY, "https://registry.npmjs.org/");
  assert.deepEqual(FORK_INSTALL_FILES, [
    "package.json",
    "package-lock.json",
    "install-lock/package.json",
    "install-lock/package-lock.json",
  ]);
  assert.ok(Object.isFrozen(FORK_INSTALL_FILES));
  assert.deepEqual(["\ue000", "ä", "a", "😀", "Z"].sort(compareCodeUnits), [
    "Z",
    "a",
    "ä",
    "😀",
    "\ue000",
  ]);
  assert.equal(compareCodeUnits("equal", "equal"), 0);
  for (const value of [1, Number.MAX_SAFE_INTEGER]) {
    assert.ok(isPositiveSafeInteger(value));
  }
  for (const value of [0, -1, "1", 1.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(isPositiveSafeInteger(value), false);
  }
  const base = resolve("repo");
  for (const path of [base, join(base, "child"), join(base, "..notes")]) {
    assert.equal(isOutsideDirectory(base, path), false);
  }
  for (const path of [dirname(base), `${base}-other`]) {
    assert.equal(isOutsideDirectory(base, path), true);
  }
});

await test("GitHub output and summary helpers append without partial invalid output", (t) => {
  const root = temporaryDirectory(t, "pi-action-output-");
  const output = join(root, "output");
  const summary = join(root, "summary");
  const env = { GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary };
  appendGitHubOutput({ skipped: true }, {});
  appendStepSummary("skipped", { GITHUB_STEP_SUMMARY: "" });
  appendGitHubOutput({ result: "a=b", covered: true }, env);
  appendGitHubOutput({ run: 2 }, env);
  for (const key of ["", "invalid=key", "invalid\0key", "invalid\rkey", "invalid\nkey"]) {
    assert.throws(
      () => appendGitHubOutput({ valid: "still not written", [key]: "value" }, env),
      /Invalid GitHub output key/,
    );
  }
  for (const value of ["invalid\0value", "invalid\rvalue", "invalid\nvalue"]) {
    assert.throws(
      () => appendGitHubOutput({ valid: "still not written", invalid: value }, env),
      /Invalid GitHub output value/,
    );
  }
  assert.equal(readFileSync(output, "utf8"), "result=a=b\ncovered=true\nrun=2\n");
  appendStepSummary("# Heading\n- Item", env);
  appendStepSummary("More", env);
  assert.equal(readFileSync(summary, "utf8"), "# Heading\n- Item\nMore\n");
});

await test("parseJsonResponse reports the request without including malformed response bytes", () => {
  const url = new URL("https://user:password@example.com/packages?token=secret#fragment");
  assert.deepEqual(parseJsonResponse("npm", "GET", url, 200, '{"ok":true}'), { ok: true });
  assert.throws(
    () => parseJsonResponse("npm", "GET", url, 503, "raw-response-secret"),
    (error) => {
      assert.ok(error instanceof Error && error.cause instanceof SyntaxError);
      assert.equal(error.message, "npm GET https://example.com/packages: invalid JSON (HTTP 503)");
      assert.equal(error.cause.message, "Response is not valid JSON");
      assert.equal(error.cause.stack, undefined);
      assert.doesNotMatch(inspect(error), /raw-response-secret|password|token=|fragment/);
      return true;
    },
  );
});

/** @param {string} cwd @param {string[]} args @param {string} [input] */
function git(cwd, args, input) {
  return run("git", args, { cwd, quiet: true, ...(input === undefined ? {} : { input }) });
}

await test("stageSource overlays modes, symlinks, kind transitions, and only Git-visible changes", (t) => {
  const directory = temporaryDirectory(t, "pi-stage-");
  const source = join(directory, "source");
  mkdirSync(source);
  git(source, ["init", "--quiet"]);
  writeFileSync(join(source, ".gitignore"), "*.ignored\n");
  for (const name of ["flat", "mode", "deleted", "staged-deleted"]) {
    writeFileSync(join(source, name), "old");
  }
  chmodSync(join(source, "mode"), 0o755);
  mkdirSync(join(source, "nested"));
  writeFileSync(join(source, "nested/old"), "old");
  symlinkSync("missing-before", join(source, "dangling"));
  symlinkSync("nested", join(source, "ancestor-link"));
  git(source, ["add", "."]);
  git(source, [
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "--quiet",
    "-m",
    "Initial",
  ]);

  for (const name of ["flat", "nested", "deleted", "dangling", "ancestor-link"]) {
    rmSync(join(source, name), { recursive: true });
  }
  git(source, ["rm", "--quiet", "staged-deleted"]);
  mkdirSync(join(source, "flat/child"), { recursive: true });
  writeFileSync(join(source, "flat/child/new"), "new");
  writeFileSync(join(source, "flat/child/private.ignored"), "private");
  writeFileSync(join(source, "nested"), "directory to file");
  writeFileSync(join(source, "untracked"), "untracked");
  writeFileSync(join(source, "root.ignored"), "private");
  writeFileSync(join(source, "mode"), "updated");
  chmodSync(join(source, "mode"), 0o644);
  symlinkSync("missing-after", join(source, "dangling"));
  mkdirSync(join(source, "ancestor-link"));
  writeFileSync(join(source, "ancestor-link/entry"), "symlink to directory");

  const target = join(directory, "target");
  stageSource(source, target);
  assert.equal(readlinkSync(join(target, "dangling")), "missing-after");
  assert.equal(readFileSync(join(target, "flat/child/new"), "utf8"), "new");
  assert.equal(readFileSync(join(target, "nested"), "utf8"), "directory to file");
  assert.equal(readFileSync(join(target, "ancestor-link/entry"), "utf8"), "symlink to directory");
  assert.equal(readFileSync(join(target, "mode"), "utf8"), "updated");
  assert.equal(lstatSync(join(target, "mode")).mode & 0o777, 0o644);
  assert.equal(readFileSync(join(target, "untracked"), "utf8"), "untracked");
  for (const path of ["deleted", "staged-deleted", "root.ignored", "flat/child/private.ignored"]) {
    assert.equal(existsSync(join(target, path)), false, path);
  }
});

/** @param {import("node:test").TestContext} t @param {readonly (readonly [string, string])[]} links */
function checkoutWithSymlinks(t, links) {
  const root = temporaryDirectory(t, "pi-stage-links-");
  const source = join(root, "source");
  const target = join(root, "target");
  mkdirSync(join(source, "sub"), { recursive: true });
  writeFileSync(join(source, "sub/known.txt"), "internal");
  git(source, ["init", "--quiet"]);
  for (const [path, destination] of links) {
    const link = join(source, path);
    mkdirSync(dirname(link), { recursive: true });
    symlinkSync(destination, link);
  }
  git(source, ["add", "."]);
  git(source, [
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "--quiet",
    "-m",
    "Symlink fixture",
  ]);
  return { source, target };
}

await test("stageSource rejects symlinks that escape the checkout or form a resolution cycle", async (t) => {
  for (const [label, links, error] of /** @type {const} */ ([
    ["escaping relative leaf", [["package.json", "../outside"]], /escapes the staged checkout/],
    ["absolute link", [["link", "/outside-checkout"]], /absolute target/],
    [
      "escaping chain",
      [
        ["a", "sub"],
        ["sub/b", "../../outside"],
      ],
      /escapes the staged checkout/,
    ],
    [
      "escaping after expansion",
      [
        ["a/alias", "../sub"],
        ["a/link", "alias/../../outside"],
      ],
      /escapes the staged checkout/,
    ],
    ["leaves then reenters", [["link", "../target/sub/known.txt"]], /escapes the staged checkout/],
    [
      "symlink cycle",
      [
        ["first", "second"],
        ["second", "first"],
      ],
      /symlink cycle/,
    ],
    ["points to checkout root", [["root", "."]], /resolves to the checkout root/],
  ])) {
    await t.test(label, (subtest) => {
      const { source, target } = checkoutWithSymlinks(subtest, links);
      assert.throws(() => stageSource(source, target), error);
      assert.equal(lstatSync(target, { throwIfNoEntry: false }), undefined);
    });
  }
});

await test("stageSource does not invoke nested Git for gitfiles or .git symlinks", (t) => {
  const root = temporaryDirectory(t, "pi-stage-nested-git-");
  const source = join(root, "source");
  const nested = join(source, "sub");
  const target = join(root, "target");
  const outside = join(root, "outside");
  const gitfile = join(nested, ".git");
  mkdirSync(nested, { recursive: true });
  const commit = [
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "--quiet",
    "--allow-empty",
    "-m",
    "Nested repository fixture",
  ];
  git(source, ["init", "--quiet"]);
  git(nested, ["init", "--quiet", "--separate-git-dir", outside]);
  git(nested, commit);
  git(source, ["add", "sub"]);
  git(source, commit);
  assert.match(git(source, ["ls-files", "--stage", "sub"]), /^160000 /);

  // The enclosing checkout can still enumerate its gitlink, but invoking Git inside it fails.
  writeFileSync(join(outside, "config"), "[broken\n");
  writeFileSync(join(nested, "sibling"), "local content");
  const copied = join(root, "gitfile-target");
  stageSource(source, copied);
  assert.equal(readFileSync(join(copied, "sub/.git"), "utf8"), readFileSync(gitfile, "utf8"));
  assert.equal(readFileSync(join(copied, "sub/sibling"), "utf8"), "local content");

  rmSync(gitfile);
  symlinkSync("../../outside", gitfile);
  assert.throws(
    () => stageSource(source, target),
    /Staged symlink sub\/\.git escapes the staged checkout/,
  );
  assert.equal(lstatSync(target, { throwIfNoEntry: false }), undefined);
  rmSync(outside, { recursive: true });
  mkdirSync(target);
  assert.throws(
    () => stageSource(source, target),
    /Staged symlink sub\/\.git escapes the staged checkout/,
  );
  assert.equal(readlinkSync(join(target, "sub/.git")), "../../outside");
  assert.equal(readFileSync(join(target, "sub/sibling"), "utf8"), "local content");
});

await test("stageSource stages nested repositories without their ignored worktree files", (t) => {
  const { source, target } = checkoutWithSymlinks(t, []);
  const nested = join(source, "nested");
  mkdirSync(nested);
  git(nested, ["init", "--quiet"]);
  writeFileSync(join(nested, ".gitignore"), "private\n");
  writeFileSync(join(nested, "tracked"), "tracked content");
  git(nested, ["add", "."]);
  git(nested, [
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "--quiet",
    "-m",
    "Nested fixture",
  ]);
  git(source, ["add", "nested"]);
  writeFileSync(join(nested, "tracked"), "updated");
  writeFileSync(join(nested, "visible"), "untracked content");
  writeFileSync(join(nested, "private"), "ignored content");
  stageSource(source, target);
  const staged = join(target, "nested");
  assert.equal(git(staged, ["rev-parse", "HEAD"]), git(nested, ["rev-parse", "HEAD"]));
  assert.equal(readFileSync(join(staged, "tracked"), "utf8"), "updated");
  assert.equal(readFileSync(join(staged, "visible"), "utf8"), "untracked content");
  assert.equal(existsSync(join(staged, "private")), false);

  // Escaping symlink inside nested .git/ must fail before invoking Git on nested.
  const externalConfig = join(dirname(source), "external-config");
  writeFileSync(externalConfig, "[broken\n");
  rmSync(join(nested, ".git/config"));
  symlinkSync("../../../external-config", join(nested, ".git/config"));
  const rejectedTarget = join(dirname(target), "rejected-nested");
  assert.throws(
    () => stageSource(source, rejectedTarget),
    /Staged symlink \.git\/config escapes the staged checkout/,
  );
  assert.equal(existsSync(rejectedTarget), false);
});

await test("stageSource preserves valid internal symlinks and dangling links after validating chains", (t) => {
  const links = /** @type {const} */ ([
    ["docs/link", "missing.md"],
    ["a/b", "../c/missing.md"],
    ["a/alias", "../sub"],
    ["a/revisited", "alias/../a/alias/known.txt"],
    ["a/non-directory", "../sub/known.txt/missing.md"],
  ]);
  const { source, target } = checkoutWithSymlinks(t, links);
  stageSource(source, target);
  for (const [path, destination] of links) {
    assert.equal(readlinkSync(join(target, path)), destination);
  }
  assert.equal(readFileSync(join(target, "a/revisited"), "utf8"), "internal");
  assert.equal(existsSync(join(target, "docs/link")), false);
  assert.equal(existsSync(join(target, "a/b")), false);
  assert.equal(existsSync(join(target, "a/non-directory")), false);
});

await test("worktreePaths deduplicates unmerged entries and stageSource refuses to clone them", (t) => {
  const root = temporaryDirectory(t, "pi-stage-conflict-");
  const source = join(root, "source");
  const target = join(root, "target");
  mkdirSync(source);
  git(source, ["init", "--quiet"]);
  git(source, [
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "--quiet",
    "--allow-empty",
    "-m",
    "Initial",
  ]);
  const blob = git(source, ["hash-object", "-w", "--stdin"], "conflict\n").trim();
  git(
    source,
    ["update-index", "--index-info"],
    [1, 2, 3].map((stage) => `100644 ${blob} ${String(stage)}\tconflict\n`).join(""),
  );
  writeFileSync(join(source, "untracked"), "");
  assert.deepEqual(worktreePaths(source, true), ["conflict"]);
  assert.deepEqual(worktreePaths(source).sort(), ["conflict", "untracked"]);
  assert.throws(() => stageSource(source, target), /Git index has unmerged entries/);
  assert.equal(existsSync(target), false);
});
await test("scripts/common.mjs compatibility shim re-exports every moved domain helper", () => {
  /** @type {Record<string, unknown>} */
  const expected = {
    entryFromManifest: fleetModule.entryFromManifest,
    fleetLanes: fleetModule.fleetLanes,
    runnerPlatform: fleetModule.runnerPlatform,
    appendGitHubOutput: githubActionsModule.appendGitHubOutput,
    appendStepSummary: githubActionsModule.appendStepSummary,
    GITHUB_API_VERSION: githubActionsModule.GITHUB_API_VERSION,
    githubHeaders: githubActionsModule.githubHeaders,
    parseJsonResponse: githubActionsModule.parseJsonResponse,
    readJson: jsonIoModule.readJson,
    readObject: jsonIoModule.readObject,
    sha256: jsonIoModule.sha256,
    sha256Hex: jsonIoModule.sha256Hex,
    sha512Sri: jsonIoModule.sha512Sri,
    writeJson: jsonIoModule.writeJson,
    codingAgent: npmRegistryModule.codingAgent,
    normalizeRepoUrl: npmRegistryModule.normalizeRepoUrl,
    NPM_REGISTRY: npmRegistryModule.NPM_REGISTRY,
    publishedMetadata: npmRegistryModule.publishedMetadata,
    concurrently: processModule.concurrently,
    consoleReporter: processModule.consoleReporter,
    run: processModule.run,
    spawnCapture: processModule.spawnCapture,
    compareCodeUnits: validationModule.compareCodeUnits,
    errorMessage: validationModule.errorMessage,
    FULL_SHA_PATTERN: validationModule.FULL_SHA_PATTERN,
    isOutsideDirectory: validationModule.isOutsideDirectory,
    isPositiveSafeInteger: validationModule.isPositiveSafeInteger,
    isRecord: validationModule.isRecord,
    present: validationModule.present,
    readArray: validationModule.readArray,
    readMatch: validationModule.readMatch,
    readRecord: validationModule.readRecord,
    records: validationModule.records,
    REPO_SLUG_PATTERN: validationModule.REPO_SLUG_PATTERN,
    RUN_ID_PATTERN: validationModule.RUN_ID_PATTERN,
    SHA256_PATTERN: validationModule.SHA256_PATTERN,
    string: validationModule.string,
    FORK_INSTALL_FILES: workspaceModule.FORK_INSTALL_FILES,
    isolatedEnvironment: workspaceModule.isolatedEnvironment,
    stageSource: workspaceModule.stageSource,
    worktreePaths: workspaceModule.worktreePaths,
  };
  assert.deepEqual(
    Object.keys(commonShim).sort(compareCodeUnits),
    Object.keys(expected).sort(compareCodeUnits),
  );
  /** @type {Record<string, unknown>} */
  const actual = commonShim;
  for (const [name, value] of Object.entries(expected)) {
    assert.strictEqual(actual[name], value, `scripts/common.mjs export ${name}`);
  }
});
