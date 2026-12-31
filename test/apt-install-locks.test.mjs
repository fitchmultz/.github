import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { aptSandbox } from "./fixtures/apt-install.mjs";
import { shellExit } from "./fixtures/shell-interrupt.mjs";

await test("will not open a symlinked dpkg lock", (t) => {
  const h = aptSandbox(t, { realLocks: true });
  const target = join(h.root, "lock-target");
  writeFileSync(target, "original\n");
  symlinkSync(target, join(h.fs, "var/lib/dpkg/lock-frontend"));

  const result = h.run("zstd");
  assert.notEqual(result.status, 0);
  assert.equal(readFileSync(target, "utf8"), "original\n");
  assert.deepEqual(h.events(), []);
});

await test(
  "waits for a real dpkg lock before repairing hosted sources and starting apt-get",
  { timeout: 10_000 },
  async (t) => {
    const h = aptSandbox(t, { hosted: true, realLocks: true });
    writeFileSync(h.ubuntuSource, "");
    const listsLock = join(h.fs, "var/lib/apt/lists/lock");
    const dpkgLock = join(h.fs, "var/lib/dpkg/lock-frontend");
    const holder = spawn(
      "python3",
      [
        "-c",
        `import fcntl, sys
with open(sys.argv[1], "a") as dpkg:
    fcntl.lockf(dpkg, fcntl.LOCK_EX)
    print("ready", file=sys.stderr, flush=True)
    sys.stdin.read(1)
    with open(sys.argv[2], "r+") as lists:
        try:
            fcntl.lockf(lists, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except (BlockingIOError, PermissionError):
            pass
        else:
            sys.exit("APT lists lock was not held")`,
        dpkgLock,
        listsLock,
      ],
      { env: h.env, stdio: "pipe" },
    );
    const holderExited = shellExit(holder);
    const readyLines = createInterface({ input: holder.stderr });
    t.after(() => {
      readyLines.close();
      holder.stdin.end();
      if (holder.exitCode === null && holder.signalCode === null) {
        holder.kill("SIGKILL");
      }
    });
    let ready = false;
    for await (const line of readyLines) {
      assert.equal(line, "ready");
      ready = true;
      break;
    }
    assert.ok(ready, "lock holder exited before acquiring the lock");

    const script = h.spawnRun("zstd");
    const completed = shellExit(script);
    const stderr = createInterface({ input: script.stderr });
    t.after(() => {
      stderr.close();
      if (script.exitCode === null && script.signalCode === null) {
        script.kill("SIGKILL");
      }
    });
    for await (const line of stderr) {
      assert.equal(line, `Waiting for APT/dpkg lock: ${dpkgLock}`);
      assert.equal(readFileSync(h.ubuntuSource, "utf8"), "");
      assert.deepEqual(h.events(), []);
      holder.stdin.end();
      assert.deepEqual(await holderExited, { code: 0, signal: null });
      assert.deepEqual(await completed, { code: 0, signal: null });
      assert.match(readFileSync(h.ubuntuSource, "utf8"), /archive\.ubuntu\.com/);
      assert.deepEqual(h.events(), ["install -y zstd"]);
      return;
    }
    assert.fail("APT exited without waiting for the held dpkg lock");
  },
);

await test("handles EACCES as a busy lock rather than rejecting the install", (t) => {
  const h = aptSandbox(t, { realLocks: true });
  writeFileSync(
    join(h.root, "sitecustomize.py"),
    `import errno, fcntl, sys
original = fcntl.lockf
injected = False
def lockf(fd, cmd):
    global injected
    if not injected and cmd & fcntl.LOCK_NB:
        injected = True
        raise PermissionError(errno.EACCES, "lock contended")
    if cmd == fcntl.LOCK_EX:
        print("blocking acquire", file=sys.stderr, flush=True)
    return original(fd, cmd)
fcntl.lockf = lockf
`,
  );
  h.env["PYTHONPATH"] = h.root;
  const result = h.run("zstd");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /Waiting for APT\/dpkg lock: .*\/var\/lib\/apt\/lists\/lock/);
  assert.match(result.stderr, /blocking acquire/);
});
