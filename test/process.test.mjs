import assert from "node:assert/strict";
import { existsSync, mkdtempDisposableSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { concurrently, run, spawnCapture } from "../scripts/process.mjs";

function recordingReporter() {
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
  return { reporter, stdout, stderr };
}

/** @param {import("node:test").TestContext} t */
function captureOutput(t) {
  let stdout = "";
  let stderr = "";
  t.mock.method(console, "log", () => undefined);
  t.mock.method(process.stdout, "write", (/** @type {string | Uint8Array} */ chunk) => {
    stdout += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  });
  t.mock.method(process.stderr, "write", (/** @type {string | Uint8Array} */ chunk) => {
    stderr += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  });
  return {
    stdout: () => stdout,
    stderr: () => stderr,
  };
}

await test("concurrently returns values and replays buffered output in task order", async () => {
  const { reporter, stdout, stderr } = recordingReporter();
  assert.deepEqual(await concurrently(reporter, []), []);

  const { promise: releaseFirst, resolve: finishFirst } = Promise.withResolvers();
  assert.deepEqual(
    await concurrently(reporter, [
      async (output) => {
        await releaseFirst;
        output.write("first");
        output.write("");
        output.error("");
        return 1;
      },
      async (output) => {
        output.write("second");
        finishFirst(undefined);
        return 2;
      },
    ]),
    [1, 2],
  );
  assert.deepEqual(stdout, ["first", "second"]);
  assert.deepEqual(stderr, []);
});

await test("concurrently settles all tasks, replays output, and throws the first failure in task order", async () => {
  const { reporter, stdout, stderr } = recordingReporter();
  const syncThrown = new Error("synchronous task failure");
  const { promise: afterLaterFail, resolve: markLaterFailed } = Promise.withResolvers();
  await assert.rejects(
    concurrently(reporter, [
      async (output) => {
        await afterLaterFail;
        output.log("first-ok");
        return "ok";
      },
      () => {
        throw syncThrown;
      },
      async (output) => {
        output.errorLine("third-error");
        markLaterFailed(undefined);
        throw new Error("asynchronous task failure");
      },
    ]),
    (error) => error === syncThrown,
  );
  assert.deepEqual(stdout, ["first-ok\n"]);
  assert.deepEqual(stderr, ["third-error\n"]);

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

await test("spawnCapture forwards cwd, env, stdin, stdout, stderr, and exit codes", async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "pi-spawn-cwd-"));
  const cwd = realpathSync.native(dir.path);
  const exited = await spawnCapture(
    process.execPath,
    [
      "-e",
      `process.stdout.write(JSON.stringify([process.cwd(), process.env.FIXTURE, require("node:fs").readFileSync(0, "utf8")])); process.stderr.write("err"); process.exitCode = 7;`,
    ],
    { cwd, env: { FIXTURE: "value" }, input: "input\n", timeout: 0 },
  );
  assert.deepEqual(exited, {
    status: 7,
    signal: null,
    stdout: JSON.stringify([cwd, "value", "input\n"]),
    stderr: "err",
    error: undefined,
  });
});

await test("spawnCapture reports signal termination, timeouts, and trapped SIGTERM timeouts", async () => {
  const terminated = await spawnCapture("/bin/sh", ["-c", 'kill -TERM "$$"']);
  assert.equal(terminated.status, null);
  assert.equal(terminated.signal, "SIGTERM");
  assert.ok(terminated.error instanceof Error);

  const timedOut = await spawnCapture("/bin/sh", ["-c", "exec sleep 5"], { timeout: 300 });
  assert.equal(timedOut.status, null);
  assert.equal(timedOut.signal, "SIGTERM");
  assert.ok(
    timedOut.error instanceof Error && "killed" in timedOut.error && timedOut.error.killed === true,
  );

  // Keep timeout failure even when SIGTERM cleanup exits with a numeric code.
  const trappedTimeout = await spawnCapture(
    "/bin/sh",
    ["-c", "trap 'exit 7' TERM; while :; do sleep 0.05; done"],
    { timeout: 250 },
  );
  assert.equal(trappedTimeout.status, null);
  assert.equal(trappedTimeout.signal, null);
  assert.ok(
    trappedTimeout.error instanceof Error &&
      "killed" in trappedTimeout.error &&
      trappedTimeout.error.killed === true,
  );
  assert.equal("code" in trappedTimeout.error && trappedTimeout.error.code, 7);
});

await test("spawnCapture reports launch errors and rejects invalid timeout options", async () => {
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

  for (const timeout of [-1, Number.NaN, Infinity, 1.5, 2_147_483_648]) {
    assert.throws(() => spawnCapture(process.execPath, [], { timeout }), /timeout must be/);
  }
});

await test("spawnCapture fails with a bounded error above the 64 MiB subprocess output limit", async () => {
  const limit = 64 * 1024 * 1024;
  const result = await spawnCapture("dd", ["if=/dev/zero", "bs=1048576", "count=65"]);
  assert.equal(result.status, null);
  assert.ok(result.error instanceof Error);
  assert.equal("code" in result.error && result.error.code, "ERR_CHILD_PROCESS_STDIO_MAXBUFFER");
  assert.equal(result.stdout.length, limit);
});

await test("spawnCapture resolves with an AbortError without spawning when signal is already aborted", async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), "pi-spawn-aborted-"));
  const customReason = new Error("already canceled");
  for (const [index, signal] of [AbortSignal.abort(), AbortSignal.abort(customReason)].entries()) {
    const marker = join(root.path, `marker-${String(index)}`);
    const result = await spawnCapture("/bin/sh", ["-c", `printf spawned > "$1"`, "--", marker], {
      signal,
    });
    assert.equal(existsSync(marker), false);
    assert.equal(result.status, null);
    assert.equal(result.signal, null);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr, "");
    assert.ok(result.error instanceof Error);
    assert.equal(result.error.name, "AbortError");
    assert.equal("code" in result.error && result.error.code, "ABORT_ERR");
    assert.equal(result.error.cause, signal.reason);
  }
});

await test("run captures piped stdout, honors quiet mode, and forwards output on failure", async (t) => {
  await t.test("suppresses quiet stdout and stderr while forcing piped capture", (sub) => {
    const out = captureOutput(sub);
    const options = { quiet: true, timeout: undefined, stdio: "ignore" };
    assert.equal(run("/bin/sh", ["-c", "printf quiet; printf hidden >&2"], options), "quiet");
    assert.equal(out.stdout(), "");
    assert.equal(out.stderr(), "");
  });

  await t.test("forwards stdout and stderr when quiet is false", (sub) => {
    const out = captureOutput(sub);
    assert.equal(
      run("/bin/sh", ["-c", "printf visible; printf diagnostic >&2"], { quiet: false }),
      "visible",
    );
    assert.equal(out.stdout(), "visible");
    assert.equal(out.stderr(), "diagnostic");
  });

  for (const scenario of /** @type {const} */ ([
    {
      name: "forwards quiet output on non-zero exit",
      command: "/bin/sh",
      args: ["-c", "printf out; printf err >&2; exit 7"],
      options: { quiet: true },
      error: /exited 7/,
      stdout: "out",
      stderr: "err",
    },
    {
      name: "forwards quiet output on signal termination",
      command: "/bin/sh",
      args: ["-c", 'printf before-signal; kill -TERM "$$"'],
      options: { quiet: true },
      error: /exited null \(SIGTERM\)/,
      stdout: "before-signal",
      stderr: "",
    },
    {
      name: "forwards quiet output on timeout even when SIGTERM handler exits 0",
      command: "/bin/sh",
      args: [
        "-c",
        "trap 'exit 0' TERM; printf timeout-out; printf timeout-err >&2; while :; do sleep 0.05; done",
      ],
      options: { quiet: true, timeout: 250 },
      error: { code: "ETIMEDOUT" },
      stdout: "timeout-out",
      stderr: "timeout-err",
    },
    {
      name: "throws launch error for missing command",
      command: "/nonexistent-pi-test-command",
      args: [],
      options: { quiet: true },
      error: { code: "ENOENT" },
      stdout: "",
      stderr: "",
    },
  ])) {
    await t.test(scenario.name, (sub) => {
      const out = captureOutput(sub);
      assert.throws(() => run(scenario.command, scenario.args, scenario.options), scenario.error);
      assert.equal(out.stdout(), scenario.stdout);
      assert.equal(out.stderr(), scenario.stderr);
    });
  }
});
