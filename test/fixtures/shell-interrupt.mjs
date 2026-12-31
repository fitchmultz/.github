import assert from "node:assert/strict";
import { createInterface } from "node:readline";

/**
 * @param {import("node:child_process").ChildProcessWithoutNullStreams} child
 * @returns {Promise<{ code: number | null, signal: NodeJS.Signals | null }>}
 */
export function shellExit(child) {
  child.stdout.resume();
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
}

/**
 * @param {import("node:test").TestContext} t
 * @param {import("node:child_process").ChildProcessWithoutNullStreams} child
 * @param {NodeJS.Signals} signal
 * @param {number} code
 */
export async function interruptShell(t, child, signal, code) {
  const exited = shellExit(child);
  const stderr = createInterface({ input: child.stderr });
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }
    stderr.close();
  });

  for await (const line of stderr) {
    const ready = /^ready ([1-9]\d*)$/.exec(line);
    if (ready === null) {
      continue;
    }
    const pid = Number(ready[1]);
    t.after(() => {
      try {
        process.kill(pid, "SIGKILL");
      } catch (error) {
        assert.ok(error instanceof Error && "code" in error);
        assert.equal(error.code, "ESRCH");
      }
    });
    assert.ok(child.kill(signal));
    assert.deepEqual(await exited, { code, signal: null });
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    return;
  }
  assert.fail(`Shell exited before the fixture was ready (${JSON.stringify(await exited)})`);
}

export const blockingTool = "printf 'ready %s\\n' \"$$\" >&2\nexec sleep 10";
