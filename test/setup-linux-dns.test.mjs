import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { parse } from "yaml";
import { readRecord, records, string } from "../scripts/common.mjs";
import { drainStream, installDarwinMvShim, writeTool } from "./shell-test-helpers.mjs";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const script = fileURLToPath(new URL("../scripts/setup-linux-dns.sh", import.meta.url));
const checkoutScript = fileURLToPath(new URL("../scripts/checkout-fork-temp.sh", import.meta.url));

/** @param {string} targetDir @param {readonly string[]} tools */
function populateSysBin(targetDir, tools) {
  mkdirSync(targetDir, { recursive: true });
  for (const name of tools) {
    const found = ["/usr/bin", "/bin"]
      .map((dir) => join(dir, name))
      .find((candidate) => existsSync(candidate));
    assert.ok(found !== undefined, `required system tool missing: ${name}`);
    symlinkSync(found, join(targetDir, name));
  }
}

/**
 * @param {import("node:test").TestContext} t
 * @param {{
 *   active?: boolean,
 *   domainOutput?: string,
 *   domainStatus?: number,
 *   domainStderr?: string,
 *   includeSystemctl?: boolean,
 *   includeResolvectl?: boolean,
 * }} [options]
 */
function harness(
  t,
  {
    active = true,
    domainOutput = "Global:\nLink 2 (eth0):\n",
    domainStatus = 0,
    domainStderr = "",
    includeSystemctl = true,
    includeResolvectl = true,
  } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "pi-linux-dns-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, "bin");
  const sysbin = join(root, "sysbin");
  const etc = join(root, "etc");
  const log = join(root, "calls.log");
  mkdirSync(bin, { recursive: true });
  populateSysBin(sysbin, [
    "awk",
    "bash",
    "cat",
    "chmod",
    "env",
    "install",
    "mktemp",
    "mv",
    "rm",
    "sleep",
    "tee",
    "test",
  ]);

  writeTool(
    bin,
    "sudo",
    `mapped=()
for arg in "$@"; do
  mapped+=("\${arg/#\\/etc\\//${etc}/}")
done
printf 'sudo %s\\n' "\${mapped[*]}" >> "${log}"
exec "\${mapped[@]}"`,
  );
  installDarwinMvShim(bin, join(sysbin, "mv"));

  if (includeSystemctl) {
    writeTool(
      bin,
      "systemctl",
      `printf 'systemctl %s\\n' "$*" >> "${log}"
if [ "\${1:-}" = "is-active" ]; then
  ${active ? "exit 0" : "exit 3"}
fi`,
    );
  }

  if (includeResolvectl) {
    const domainFile = join(root, "domain.out");
    const domainErrFile = join(root, "domain.err");
    writeFileSync(domainFile, domainOutput);
    writeFileSync(domainErrFile, domainStderr);
    writeTool(
      bin,
      "resolvectl",
      `printf 'resolvectl %s\\n' "$*" >> "${log}"
if [ "\${1:-}" = "domain" ]; then
  cat "${domainFile}"
  cat "${domainErrFile}" >&2
  exit ${domainStatus}
fi`,
    );
  }

  const env = { PATH: `${bin}:${sysbin}`, HOME: root };

  /** @param {...string} args */
  const run = (...args) =>
    spawnSync("bash", [script, ...args], {
      encoding: "utf8",
      env,
    });

  /** @param {string} mask @param {...string} args */
  const runWithUmask = (mask, ...args) =>
    spawnSync("bash", ["-c", 'umask "$1"; shift; exec bash "$@"', "_", mask, script, ...args], {
      encoding: "utf8",
      env,
    });

  const dropinDir = join(etc, "systemd/resolved.conf.d");
  const dropin = join(dropinDir, "ci-dns.conf");

  /** @param {readonly string[]} calls @param {string} queryCall */
  const assertExactWriteSequence = (calls, queryCall) => {
    const teeCall = calls[4];
    assert.ok(teeCall !== undefined, `expected tee call in: ${calls.join("\n")}`);
    const prefix = "sudo tee -- ";
    assert.ok(teeCall.startsWith(prefix), `unexpected tee call: ${teeCall}`);
    const stagedPath = teeCall.slice(prefix.length);
    assert.equal(dirname(stagedPath), dropinDir);
    assert.match(stagedPath.slice(dropinDir.length + 1), /^ci-dns\.conf\.[^/]+$/);
    assert.deepEqual(calls, [
      "systemctl is-active --quiet systemd-resolved",
      "resolvectl domain",
      `sudo install -d -m 0755 ${dropinDir}`,
      `sudo mktemp ${dropinDir}/ci-dns.conf.XXXXXX`,
      `sudo tee -- ${stagedPath}`,
      `sudo chmod -- 0644 ${stagedPath}`,
      `sudo test -d ${dropin}`,
      `sudo mv -fT -- ${stagedPath} ${dropin}`,
      "sudo systemctl restart systemd-resolved",
      "systemctl restart systemd-resolved",
      "sudo resolvectl flush-caches",
      "resolvectl flush-caches",
      queryCall,
    ]);
  };

  return {
    root,
    bin,
    env,
    log,
    run,
    runWithUmask,
    dropinDir,
    dropin,
    assertExactWriteSequence,
    calls: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []),
  };
}

await test("no-ops cleanly when systemctl is missing", (t) => {
  const h = harness(t, { includeSystemctl: false });
  const result = h.run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(h.dropin), false);
  assert.deepEqual(h.calls(), []);
});

await test("no-ops cleanly when systemd-resolved is not active", (t) => {
  const h = harness(t, { active: false });
  const result = h.run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(h.dropin), false);
  assert.deepEqual(h.calls(), ["systemctl is-active --quiet systemd-resolved"]);
});

await test("fails before writing config when resolvectl is missing", (t) => {
  const h = harness(t, { includeResolvectl: false });
  const result = h.run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /resolvectl/);
  assert.equal(existsSync(h.dropinDir), false);
  assert.deepEqual(h.calls(), ["systemctl is-active --quiet systemd-resolved"]);
});

await test("fails without swallowing stderr or writing config when resolvectl domain fails", (t) => {
  const h = harness(t, {
    domainStatus: 1,
    domainStderr: "Failed to get domain: resolver unavailable\n",
  });
  const result = h.run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Failed to get domain: resolver unavailable/);
  assert.equal(existsSync(h.dropinDir), false);
  assert.deepEqual(h.calls(), [
    "systemctl is-active --quiet systemd-resolved",
    "resolvectl domain",
  ]);
});

await test("writes parallel global DNS without Domains=~. when no link carries a catch-all routing domain", (t) => {
  const h = harness(t, { domainOutput: "Global:\nLink 2 (eth0): reddog.microsoft.com\n" });
  const result = h.run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(h.dropin, "utf8"), "[Resolve]\nDNS=1.1.1.1 1.0.0.1 9.9.9.9\n");
  h.assertExactWriteSequence(h.calls(), "resolvectl query archive.ubuntu.com security.ubuntu.com");
});

await test("excludes Global: ~. and wrapped Global catch-all domains from link detection", (t) => {
  for (const domainOutput of [
    "Global: ~.\nLink 2 (eth0): reddog.microsoft.com\n",
    "Global: example.org\n        ~.\nLink 2 (eth0): reddog.microsoft.com\n",
  ]) {
    const h = harness(t, { domainOutput });
    const result = h.run();
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(h.dropin, "utf8"), "[Resolve]\nDNS=1.1.1.1 1.0.0.1 9.9.9.9\n");
    h.assertExactWriteSequence(
      h.calls(),
      "resolvectl query archive.ubuntu.com security.ubuntu.com",
    );
  }
});

await test("excludes specific routing domains like ~.example.com from catch-all detection", (t) => {
  const h = harness(t, { domainOutput: "Global:\nLink 2 (eth0): ~.example.com\n" });
  const result = h.run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(h.dropin, "utf8"), "[Resolve]\nDNS=1.1.1.1 1.0.0.1 9.9.9.9\n");
  h.assertExactWriteSequence(h.calls(), "resolvectl query archive.ubuntu.com security.ubuntu.com");
});

await test("matches Domains=~. when a link carries a catch-all routing domain and passes -- to explicit query", (t) => {
  const h = harness(t, { domainOutput: "Global:\nLink 2 (eth0): ~. internal.cloudapp.net\n" });
  const result = h.run("archive.ubuntu.com");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    readFileSync(h.dropin, "utf8"),
    "[Resolve]\nDNS=1.1.1.1 1.0.0.1 9.9.9.9\nDomains=~.\n",
  );
  h.assertExactWriteSequence(h.calls(), "resolvectl query -- archive.ubuntu.com");
});

await test("detects ~. on wrapped continuation lines inside a Link section", (t) => {
  const h = harness(t, {
    domainOutput:
      "Global:\nLink 2 (eth0): internal.cloudapp.net\n               ~. corp.example.com\n",
  });
  const result = h.run("archive.ubuntu.com", "security.ubuntu.com");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    readFileSync(h.dropin, "utf8"),
    "[Resolve]\nDNS=1.1.1.1 1.0.0.1 9.9.9.9\nDomains=~.\n",
  );
  h.assertExactWriteSequence(
    h.calls(),
    "resolvectl query -- archive.ubuntu.com security.ubuntu.com",
  );
});

await test("enforces 0755 dir and 0644 file permissions under umask 077 and replaces symlinks without following", (t) => {
  const fresh = harness(t);
  const freshResult = fresh.runWithUmask("077");
  assert.equal(freshResult.status, 0, freshResult.stderr);
  assert.equal(statSync(fresh.dropinDir).mode & 0o777, 0o755);
  assert.equal(statSync(fresh.dropin).mode & 0o777, 0o644);
  assert.deepEqual(readdirSync(fresh.dropinDir), ["ci-dns.conf"]);

  const symlinked = harness(t);
  const victim = join(symlinked.root, "victim.conf");
  writeFileSync(victim, "untouched\n");
  mkdirSync(symlinked.dropinDir, { recursive: true, mode: 0o700 });
  symlinkSync(victim, symlinked.dropin);
  const symlinkResult = symlinked.runWithUmask("077");
  assert.equal(symlinkResult.status, 0, symlinkResult.stderr);
  assert.equal(lstatSync(symlinked.dropin).isSymbolicLink(), false);
  assert.equal(lstatSync(symlinked.dropin).isFile(), true);
  assert.equal(statSync(symlinked.dropin).mode & 0o777, 0o644);
  assert.equal(readFileSync(victim, "utf8"), "untouched\n");
  assert.deepEqual(readdirSync(symlinked.dropinDir), ["ci-dns.conf"]);
});

await test("replaces a symlink pointing to an external directory without moving files into it", (t) => {
  const h = harness(t);
  const externalDir = join(h.root, "external-dir");
  mkdirSync(externalDir, { recursive: true });
  mkdirSync(h.dropinDir, { recursive: true, mode: 0o700 });
  symlinkSync(externalDir, h.dropin);

  const result = h.runWithUmask("077");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(lstatSync(h.dropin).isSymbolicLink(), false);
  assert.equal(lstatSync(h.dropin).isFile(), true);
  assert.equal(statSync(h.dropin).mode & 0o777, 0o644);
  assert.equal(readFileSync(h.dropin, "utf8"), "[Resolve]\nDNS=1.1.1.1 1.0.0.1 9.9.9.9\n");
  assert.deepEqual(readdirSync(externalDir), []);
  assert.deepEqual(readdirSync(h.dropinDir), ["ci-dns.conf"]);
});

await test("refuses to replace a real directory at ci-dns.conf and cleans up the staged temp file", (t) => {
  const h = harness(t);
  mkdirSync(h.dropin, { recursive: true });

  const result = h.run();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Refusing to replace directory/);
  assert.equal(lstatSync(h.dropin).isDirectory(), true);
  assert.deepEqual(readdirSync(h.dropin), []);
  assert.deepEqual(readdirSync(h.dropinDir), ["ci-dns.conf"]);
  assert.equal(
    h.calls().some((line) => line.includes("systemctl restart")),
    false,
  );
});

await test("propagates awk exit 2 failure instead of silently treating catch-all detection as false", (t) => {
  const h = harness(t);
  writeTool(
    h.bin,
    "awk",
    `printf 'awk: simulated fatal error\\n' >&2
exit 2`,
  );
  const result = h.run();
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /awk: simulated fatal error/);
  assert.equal(existsSync(h.dropinDir), false);
  assert.equal(
    h.calls().some((line) => line.includes("systemctl restart")),
    false,
  );
});

await test("resets link state on non-Link headers so subsequent indented ~. is ignored", (t) => {
  const h = harness(t, {
    domainOutput: "Global:\nLink 2 (eth0): reddog.microsoft.com\nOther:\n       ~.\n",
  });
  const result = h.run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(h.dropin, "utf8"), "[Resolve]\nDNS=1.1.1.1 1.0.0.1 9.9.9.9\n");
  h.assertExactWriteSequence(h.calls(), "resolvectl query archive.ubuntu.com security.ubuntu.com");
});

await test("tolerates non-zero resolvectl flush-caches and propagates resolvectl query errors", (t) => {
  const flushFail = harness(t);
  writeTool(
    flushFail.bin,
    "resolvectl",
    `printf 'resolvectl %s\\n' "$*" >> "${flushFail.log}"
case "\${1:-}" in
  domain) printf 'Global:\\nLink 2 (eth0):\\n' ;;
  flush-caches) exit 1 ;;
esac`,
  );
  const flushResult = flushFail.run();
  assert.equal(flushResult.status, 0, flushResult.stderr);
  flushFail.assertExactWriteSequence(
    flushFail.calls(),
    "resolvectl query archive.ubuntu.com security.ubuntu.com",
  );

  const queryFail = harness(t);
  writeTool(
    queryFail.bin,
    "resolvectl",
    `printf 'resolvectl %s\\n' "$*" >> "${queryFail.log}"
case "\${1:-}" in
  domain) printf 'Global:\\nLink 2 (eth0):\\n' ;;
  query) printf 'archive.ubuntu.com: resolve call failed\\n' >&2; exit 1 ;;
esac`,
  );
  const queryResult = queryFail.run();
  assert.equal(queryResult.status, 1, queryResult.stderr);
  assert.match(queryResult.stderr, /archive\.ubuntu\.com: resolve call failed/);
});

for (const [signal, expectedCode] of /** @type {const} */ ([
  ["SIGHUP", 129],
  ["SIGINT", 130],
  ["SIGTERM", 143],
])) {
  await test(`cleans up staged ci-dns.conf temp file and exits ${expectedCode} on ${signal}`, async (t) => {
    const h = harness(t);
    const readyFile = join(h.root, "tee-ready");
    writeTool(
      h.bin,
      "tee",
      `printf '%s\\n' "$2" > "${readyFile}.tmp"
mv -f "${readyFile}.tmp" "${readyFile}"
exec sleep 60`,
    );

    const child = spawn("bash", [script], {
      env: h.env,
      stdio: "pipe",
      detached: true,
    });
    const childPid = child.pid;
    assert.ok(childPid !== undefined);
    t.after(() => {
      try {
        process.kill(-childPid, "SIGKILL");
      } catch {
        // Process group already terminated.
      }
    });

    const stdoutDone = drainStream(child.stdout);
    const stderrDone = drainStream(child.stderr);
    /** @type {Promise<{ code: number | null, signal: NodeJS.Signals | null }>} */
    const exitDone = new Promise((resolveExit, reject) => {
      child.once("error", reject);
      child.once("close", (code, sig) => resolveExit({ code, signal: sig }));
    });

    const deadline = Date.now() + 5_000;
    while (!existsSync(readyFile)) {
      if (child.exitCode !== null || child.signalCode !== null) {
        const [, stderr] = await Promise.all([stdoutDone, stderrDone]);
        throw new Error(`script exited before tee started: ${stderr}`);
      }
      if (Date.now() >= deadline) {
        throw new Error("Timed out waiting for tee stub");
      }
      await new Promise((resolveWait) => {
        setTimeout(resolveWait, 10);
      });
    }

    const stagedPath = readFileSync(readyFile, "utf8").trim();
    assert.equal(existsSync(stagedPath), true);

    process.kill(-childPid, signal);
    const [exit, , stderr] = await Promise.all([exitDone, stdoutDone, stderrDone]);
    assert.equal(exit.signal, null, stderr);
    assert.equal(exit.code, expectedCode, stderr);
    assert.equal(existsSync(stagedPath), false);
    assert.deepEqual(readdirSync(h.dropinDir), []);
    assert.equal(
      h.calls().some((line) => line.includes("systemctl restart")),
      false,
    );
  });
}

await test("setup-linux-dns composite action resolves $GITHUB_ACTION_PATH/../../../scripts/setup-linux-dns.sh to the real script", () => {
  const actionPath = join(repoRoot, ".github/actions/setup-linux-dns/action.yml");
  const action = readRecord(parse(readFileSync(actionPath, "utf8")));
  const runs = readRecord(action.runs);
  assert.equal(runs.using, "composite");
  const steps = records(runs.steps);
  assert.equal(steps.length, 1);
  const step = steps[0];
  assert.ok(step !== undefined);
  assert.equal(step.if, "runner.os == 'Linux'");
  assert.equal(step.shell, "bash");
  const runCmd = string(step.run).trim();
  const match = /^bash "\$GITHUB_ACTION_PATH\/([^"]+)"$/.exec(runCmd);
  assert.ok(match !== null, `unexpected action run command: ${runCmd}`);
  const relativeTarget = match[1];
  assert.ok(relativeTarget !== undefined);
  assert.equal(relativeTarget, "../../../scripts/setup-linux-dns.sh");
  const resolvedTarget = resolve(dirname(actionPath), relativeTarget);
  assert.equal(resolvedTarget, script);
  assert.equal(existsSync(resolvedTarget), true);
});

/**
 * @param {import("node:test").TestContext} t
 * @param {{ gitBody?: string, trBody?: string, extraEnv?: Record<string, string> }} [options]
 */
function checkoutHarness(t, { gitBody = "", trBody = "", extraEnv = {} } = {}) {
  const root = mkdtempSync(join(tmpdir(), "pi-checkout-fork-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, "bin");
  const runnerTemp = join(root, "runner-temp");
  const workspace = join(root, "workspace");
  mkdirSync(bin, { recursive: true });
  mkdirSync(runnerTemp, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  if (gitBody !== "") {
    writeTool(bin, "git", gitBody);
  }
  if (trBody !== "") {
    writeTool(bin, "tr", trBody);
  }
  /** @type {Record<string, string>} */
  const env = {
    PATH: `${bin}:/usr/bin:/bin`,
    HOME: root,
    RUNNER_TEMP: runnerTemp,
    GITHUB_WORKSPACE: workspace,
    ...extraEnv,
  };
  return {
    root,
    bin,
    runnerTemp,
    workspace,
    forkDir: join(runnerTemp, "pi-fork-build"),
    env,
    /** @param {...string} args */
    run: (...args) =>
      spawnSync("bash", [checkoutScript, ...args], {
        encoding: "utf8",
        cwd: workspace,
        env,
      }),
  };
}

await test("checkout-fork-temp rejects invalid arity, empty SHA, and non-lowercase-40-hex SHAs before mkdir", (t) => {
  const validSha = "a".repeat(40);
  const invalidCases = [
    [],
    ["unknown"],
    ["checkout"],
    ["checkout", ""],
    ["checkout", "a".repeat(39)],
    ["checkout", "a".repeat(41)],
    ["checkout", "A".repeat(40)],
    ["checkout", "g".repeat(40)],
    ["checkout", validSha, "extra"],
    ["stage-cache-inputs", "extra"],
  ];
  for (const args of invalidCases) {
    const h = checkoutHarness(t, { extraEnv: { LC_ALL: "en_US.UTF-8" } });
    const result = h.run(...args);
    assert.equal(result.status, 1, `expected exit 1 for ${JSON.stringify(args)}`);
    assert.match(result.stderr, /^Usage: .* checkout FORK_SHA \| stage-cache-inputs\n$/);
    assert.equal(
      existsSync(h.forkDir),
      false,
      `must not create fork dir for ${JSON.stringify(args)}`,
    );
  }
});

await test("checkout-fork-temp guards CDPATH on both cd calls and aborts if tr fails", (t) => {
  const sha = "0123456789abcdef0123456789abcdef01234567";
  const decoyRoot = mkdtempSync(join(tmpdir(), "pi-checkout-cdpath-"));
  t.after(() => rmSync(decoyRoot, { recursive: true, force: true }));
  mkdirSync(join(decoyRoot, "runner-temp"), { recursive: true });
  mkdirSync(join(decoyRoot, "pi-fork-build"), { recursive: true });

  const h = checkoutHarness(t, {
    extraEnv: { CDPATH: decoyRoot },
    gitBody: `if [ "\${1:-}" = "init" ]; then
  exit 0
fi
if [ "\${1:-}" = "-C" ]; then
  dir="$2"
  shift 2
  case "\${1:-}" in
    fetch|checkout) exit 0 ;;
    rev-parse) printf '${sha}\\n'; exit 0 ;;
  esac
fi
printf 'unexpected git args: %s\\n' "$*" >&2
exit 99`,
  });
  const checkedOut = h.run("checkout", sha);
  assert.equal(checkedOut.status, 0, checkedOut.stderr);
  assert.equal(checkedOut.stdout, "");
  assert.equal(existsSync(h.forkDir), true);

  writeFileSync(join(h.forkDir, "package-lock.json"), '{"lockfileVersion":3}\n');
  const staged = h.run("stage-cache-inputs");
  assert.equal(staged.status, 0, staged.stderr);
  assert.equal(staged.stdout, "");
  assert.equal(
    readFileSync(join(h.workspace, ".pi-fork-cache-inputs/package-lock.json"), "utf8"),
    '{"lockfileVersion":3}\n',
  );

  const trFailed = checkoutHarness(t, {
    trBody: `printf 'tr: simulated error\\n' >&2
exit 2`,
  });
  const trResult = trFailed.run("checkout", sha);
  assert.equal(trResult.status, 2, trResult.stderr);
  assert.match(trResult.stderr, /tr: simulated error/);
  assert.equal(existsSync(trFailed.forkDir), false);
});

await test("checkout-fork-temp cleans up partial fork dir on fetch failure, mismatch diagnostic, and signals", async (t) => {
  const wantSha = "a".repeat(40);
  const gotSha = "b".repeat(40);

  // Fetch failure removes partial fork dir
  const fetchFail = checkoutHarness(t, {
    gitBody: `if [ "\${1:-}" = "init" ]; then
  printf 'init\\n' > "$3/marker"
  exit 0
fi
if [ "\${1:-}" = "-C" ] && [ "\${3:-}" = "fetch" ]; then
  printf 'fatal: simulated fetch failure\\n' >&2
  exit 128
fi
exit 99`,
  });
  const fetchResult = fetchFail.run("checkout", wantSha);
  assert.equal(fetchResult.status, 128, fetchResult.stderr);
  assert.match(fetchResult.stderr, /fatal: simulated fetch failure/);
  assert.equal(existsSync(fetchFail.forkDir), false);

  // HEAD mismatch prints diagnostic and cleans up fork dir
  const mismatch = checkoutHarness(t, {
    gitBody: `if [ "\${1:-}" = "init" ]; then exit 0; fi
if [ "\${1:-}" = "-C" ]; then
  case "\${3:-}" in
    fetch|checkout) exit 0 ;;
    rev-parse) printf '${gotSha}\\n'; exit 0 ;;
  esac
fi
exit 99`,
  });
  const mismatchResult = mismatch.run("checkout", wantSha);
  assert.equal(mismatchResult.status, 1, mismatchResult.stderr);
  assert.equal(mismatchResult.stderr, `Expected fork commit ${wantSha}, got ${gotSha}\n`);
  assert.equal(existsSync(mismatch.forkDir), false);

  // Pre-existing fork dir is not deleted when mkdir fails
  const preexisting = checkoutHarness(t);
  mkdirSync(preexisting.forkDir);
  writeFileSync(join(preexisting.forkDir, "keep"), "ok\n");
  const preexistingResult = preexisting.run("checkout", wantSha);
  assert.notEqual(preexistingResult.status, 0);
  assert.equal(readFileSync(join(preexisting.forkDir, "keep"), "utf8"), "ok\n");

  // SIGHUP / SIGINT / SIGTERM cleanup removes partial fork dir
  for (const [signal, expectedCode] of /** @type {const} */ ([
    ["SIGHUP", 129],
    ["SIGINT", 130],
    ["SIGTERM", 143],
  ])) {
    const sigHarness = checkoutHarness(t);
    const readyFile = join(sigHarness.root, "fetch-ready");
    writeTool(
      sigHarness.bin,
      "git",
      `if [ "\${1:-}" = "init" ]; then exit 0; fi
if [ "\${1:-}" = "-C" ] && [ "\${3:-}" = "fetch" ]; then
  printf 'ready\\n' > "${readyFile}.tmp"
  mv -f "${readyFile}.tmp" "${readyFile}"
  exec sleep 60
fi
exit 99`,
    );
    const child = spawn("bash", [checkoutScript, "checkout", wantSha], {
      cwd: sigHarness.workspace,
      env: sigHarness.env,
      stdio: "pipe",
      detached: true,
    });
    const childPid = child.pid;
    assert.ok(childPid !== undefined);
    t.after(() => {
      try {
        process.kill(-childPid, "SIGKILL");
      } catch {
        // Process group already terminated.
      }
    });

    const stdoutDone = drainStream(child.stdout);
    const stderrDone = drainStream(child.stderr);
    /** @type {Promise<{ code: number | null, signal: NodeJS.Signals | null }>} */
    const exitDone = new Promise((resolveExit, reject) => {
      child.once("error", reject);
      child.once("close", (code, sig) => resolveExit({ code, signal: sig }));
    });

    const deadline = Date.now() + 5_000;
    while (!existsSync(readyFile)) {
      if (child.exitCode !== null || child.signalCode !== null) {
        const [, stderr] = await Promise.all([stdoutDone, stderrDone]);
        throw new Error(`checkout exited before fetch started: ${stderr}`);
      }
      if (Date.now() >= deadline) {
        throw new Error("Timed out waiting for git fetch stub");
      }
      await new Promise((resolveWait) => {
        setTimeout(resolveWait, 10);
      });
    }

    assert.equal(existsSync(sigHarness.forkDir), true);
    process.kill(-childPid, signal);
    const [exit, , stderr] = await Promise.all([exitDone, stdoutDone, stderrDone]);
    assert.equal(exit.signal, null, stderr);
    assert.equal(exit.code, expectedCode, stderr);
    assert.equal(existsSync(sigHarness.forkDir), false);
  }
});
