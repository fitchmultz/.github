import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { blockingTool, interruptShell } from "./fixtures/shell-interrupt.mjs";
import { shellSandbox } from "./fixtures/shell-sandbox.mjs";
import { writeTool } from "./fixtures/shell-tools.mjs";

const sha = "0123456789abcdef0123456789abcdef01234567";

/** @param {import("node:test").TestContext} t @param {"ok" | "offline" | "mismatch" | "block"} [mode] */
function checkoutSandbox(t, mode = "ok") {
  const h = shellSandbox(t, "checkout-fork-temp");
  const temp = join(h.root, "runner-temp");
  mkdirSync(temp);
  h.env["RUNNER_TEMP"] = "runner-temp";
  h.env["GITHUB_WORKSPACE"] = h.root;
  const branch = {
    ok: ":",
    offline: "echo 'fetch unavailable' >&2; exit 128",
    mismatch: ":",
    block: blockingTool,
  }[mode];
  writeTool(
    h.bin,
    "git",
    `if [[ "$1" == init ]]; then exit 0; fi
[[ "$1" == -C && -d "$2" ]]
case "$3" in
  fetch) ${branch} ;;
  checkout) : ;;
  rev-parse) echo "${mode === "mismatch" ? "b".repeat(40) : sha}" ;;
  *) exit 99 ;;
esac`,
  );
  return { ...h, fork: join(temp, "pi-fork-build") };
}

for (const [name, value] of /** @type {const} */ ([
  ["RUNNER_TEMP", "missing"],
  ["RUNNER_TEMP", "line1\nline2"],
  ["GITHUB_WORKSPACE", "runner-temp"],
])) {
  await test(`rejects invalid ${name} before creating the checkout`, (t) => {
    const h = checkoutSandbox(t);
    h.env[name] = value;
    const result = h.run("checkout", sha);
    assert.equal(result.status, 1);
    assert.ok(result.stderr.includes(name));
    assert.equal(existsSync(h.fork), false);
  });
}

for (const args of [
  ["unknown"],
  ["checkout", sha.toUpperCase()],
  ["checkout", sha.slice(1)],
  ["checkout", sha, "extra"],
  ["stage-cache-inputs", "extra"],
]) {
  await test(`rejects ${args.join(" ")} before changing the workspace`, (t) => {
    const h = checkoutSandbox(t);
    h.env["LC_ALL"] = "en_US.UTF-8";
    const result = h.run(...args);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Usage:/);
    assert.equal(existsSync(h.fork), false);
  });
}

await test("ignores CDPATH for a relative runner temp when checking out and staging cache inputs", (t) => {
  const h = checkoutSandbox(t);
  const decoy = join(h.root, ".git-decoy");
  const decoyFork = join(decoy, "runner-temp/pi-fork-build");
  mkdirSync(decoyFork, { recursive: true });
  writeFileSync(join(decoyFork, "package-lock.json"), "decoy");
  h.env["CDPATH"] = decoy;

  const checkout = h.run("checkout", sha);
  assert.equal(checkout.status, 0, checkout.stderr);
  writeFileSync(join(h.fork, "package-lock.json"), "real lockfile");
  const staged = h.run("stage-cache-inputs");
  assert.equal(staged.status, 0, staged.stderr);
  assert.equal(
    readFileSync(join(h.root, ".pi-fork-cache-inputs/package-lock.json"), "utf8"),
    "real lockfile",
  );
});

for (const [mode, status, error] of /** @type {const} */ ([
  ["offline", 128, /fetch unavailable/],
  ["mismatch", 1, /Expected fork commit/],
])) {
  await test(`cleans up a checkout after ${mode === "offline" ? "fetch failure" : "a commit mismatch"}`, (t) => {
    const h = checkoutSandbox(t, mode);
    const result = h.run("checkout", sha);
    assert.equal(result.status, status);
    assert.match(result.stderr, error);
    assert.equal(existsSync(h.fork), false);
  });
}

await test("does not remove a pre-existing checkout", (t) => {
  const h = checkoutSandbox(t);
  mkdirSync(h.fork);
  const keep = join(h.fork, "keep");
  writeFileSync(keep, "existing checkout");
  const result = h.run("checkout", sha);
  assert.notEqual(result.status, 0);
  assert.equal(readFileSync(keep, "utf8"), "existing checkout");
});

await test("removes the checkout when interrupted during its creation", (t) => {
  const h = checkoutSandbox(t);
  writeTool(h.bin, "mkdir", '/bin/mkdir "$@"\nkill -TERM "$PPID"');
  const result = h.run("checkout", sha);
  assert.equal(result.status, 143, result.stderr);
  assert.equal(existsSync(h.fork), false);
});

await test(
  "reaps in-flight Git and removes a partial checkout on cancellation",
  { timeout: 10_000 },
  async (t) => {
    const h = checkoutSandbox(t, "block");
    await interruptShell(t, h.spawnRun("checkout", sha), "SIGTERM", 143);
    assert.equal(existsSync(h.fork), false);
  },
);
