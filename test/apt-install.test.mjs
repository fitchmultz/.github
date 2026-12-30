import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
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
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { drainStream, installDarwinMvShim, writeTool } from "./shell-test-helpers.mjs";

const script = fileURLToPath(new URL("../scripts/apt-install.sh", import.meta.url));

/**
 * @param {import("node:test").TestContext} t
 * @param {{
 *   systemd?: boolean,
 *   hosted?: boolean,
 *   dpkgArch?: string,
 *   updateStatus?: number,
 *   useLockRoot?: boolean,
 *   lockRootTrailingSlash?: boolean,
 *   installed?: Record<string, string> | null,
 *   installFailures?: number,
 *   extraEnv?: Record<string, string>,
 * }} [options]
 */
function harness(
  t,
  {
    systemd = true,
    hosted = false,
    dpkgArch = "amd64",
    updateStatus = 0,
    useLockRoot = true,
    lockRootTrailingSlash = false,
    installed = null,
    installFailures = 0,
    extraEnv = {},
  } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "pi-apt-install-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, "bin");
  const lockRoot = join(root, "fs");
  const systemdRoot = join(root, "systemd");
  const log = join(root, "events.log");
  const dpkgLog = join(root, "dpkg-query.log");
  const realPythonResult = spawnSync("bash", ["-c", "command -v python3"], {
    encoding: "utf8",
    env: { PATH: "/usr/bin:/bin" },
  });
  assert.equal(realPythonResult.error, undefined, "python3 lookup failed");
  assert.equal(realPythonResult.status, 0, "python3 is required for apt-install tests");
  const realPython = realPythonResult.stdout.trim();
  assert.ok(realPython !== "", "python3 is required for apt-install tests");
  mkdirSync(bin, { recursive: true });
  for (const rel of [
    "var/lib/apt/lists",
    "var/lib/dpkg",
    "var/cache/apt/archives",
    "etc/apt/sources.list.d",
  ]) {
    mkdirSync(join(lockRoot, rel), { recursive: true });
  }
  const chromeSource = join(lockRoot, "etc/apt/sources.list.d/google-chrome.sources");
  const ubuntuSource = join(lockRoot, "etc/apt/sources.list.d/ubuntu.sources");
  const osReleasePath = join(lockRoot, "etc/os-release");
  const usrLibOsReleasePath = join(lockRoot, "usr/lib/os-release");
  writeFileSync(chromeSource, "stale\n");
  writeFileSync(
    osReleasePath,
    'ID=ubuntu\nVERSION_CODENAME=resolute\nPRETTY_NAME="Ubuntu 26.04"\n',
  );
  if (systemd) {
    mkdirSync(systemdRoot, { recursive: true });
  }

  if (useLockRoot) {
    writeTool(bin, "sudo", 'exec "$@"');
  } else {
    writeTool(
      bin,
      "sudo",
      `case "\${1:-}" in
  systemctl|systemd-run|apt-get) exec "$@" ;;
  python3|rm) printf 'sudo %s\\n' "$1" >> "${log}"; exit 0 ;;
  *) printf 'unexpected sudo: %s\\n' "$*" >&2; exit 99 ;;
esac`,
    );
  }
  writeTool(bin, "systemctl", `printf 'systemctl %s\\n' "$*" >> "${log}"`);
  writeTool(bin, "systemd-run", `printf 'systemd-run %s\\n' "$*" >> "${log}"`);
  writeTool(bin, "dpkg", `[[ "$*" == "--print-architecture" ]]\nprintf "${dpkgArch}\\n"`);
  installDarwinMvShim(bin);
  writeTool(
    bin,
    "apt-get",
    `printf 'apt-get %s\\n' "$*" >> "${log}"
if [[ "$*" == *" update "* ]]; then exit ${updateStatus}; fi
if [[ "$*" == *" install "* ]]; then
  count_file="${log}-installs"
  count=0
  if [[ -f "$count_file" ]]; then read -r count < "$count_file"; fi
  count=$((count + 1))
  printf '%s\\n' "$count" > "$count_file"
  if (( count <= ${installFailures} )); then exit 100; fi
fi`,
  );
  if (installed !== null) {
    const statusFile = join(root, "dpkg-status.tsv");
    const lines = Object.entries(installed).map(([pkg, status]) => `${pkg}\t${status}`);
    writeFileSync(statusFile, lines.length > 0 ? `${lines.join("\n")}\n` : "");
    writeTool(
      bin,
      "dpkg-query",
      `if [[ "$#" -lt 4 || "$1" != "-W" || "$2" != '-f=\${Status}\\n' || "$3" != "--" ]]; then
  printf 'unexpected dpkg-query args: %s\\n' "$*" >&2
  exit 2
fi
shift 3
printf '%s\\n' "$*" >> "${dpkgLog}"
rc=0
seen=()
for want in "$@"; do
  dup=0
  for prev in "\${seen[@]:-}"; do
    if [[ "$prev" == "$want" ]]; then dup=1; break; fi
  done
  if [[ "$dup" -eq 1 ]]; then continue; fi
  seen+=("$want")
  found=0
  while IFS=$'\\t' read -r pkg status; do
    if [[ "$pkg" == "$want" ]]; then
      printf '%s\\n' "$status"
      found=1
      break
    fi
  done < "${statusFile}"
  if [[ "$found" -eq 0 ]]; then rc=1; fi
done
exit "$rc"`,
    );
  }

  /** @type {Record<string, string>} */
  const env = {
    PATH: `${bin}:/usr/bin:/bin`,
    HOME: root,
    PI_APT_SYSTEMD_ROOT: systemdRoot,
    RUNNER_ENVIRONMENT: hosted ? "github-hosted" : "self-hosted",
    ...(useLockRoot ? { PI_APT_LOCK_ROOT: lockRootTrailingSlash ? `${lockRoot}/` : lockRoot } : {}),
    ...extraEnv,
  };

  return {
    root,
    bin,
    realPython,
    env,
    lockRoot,
    chromeSource,
    ubuntuSource,
    osReleasePath,
    usrLibOsReleasePath,
    log,
    dpkgLog,
    /** @param {...string} packages */
    run: (...packages) => spawnSync("bash", [script, ...packages], { encoding: "utf8", env }),
    /** @param {string} mask @param {...string} packages */
    runWithUmask: (mask, ...packages) =>
      spawnSync(
        "bash",
        ["-c", 'umask "$1"; shift; exec bash "$@"', "_", mask, script, ...packages],
        {
          encoding: "utf8",
          env,
        },
      ),
    events: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []),
    dpkgQueries: () =>
      existsSync(dpkgLog) ? readFileSync(dpkgLog, "utf8").trim().split("\n") : [],
  };
}

await test("exits with usage error when invoked without package arguments", (t) => {
  const h = harness(t);
  const result = h.run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /^Usage: .* <package>\.\.\.\n$/);
  assert.deepEqual(h.events(), []);
});

await test("stops apt timers, waits on units and kernel locks once, then runs apt-get install", (t) => {
  const h = harness(t);
  const result = h.run("fd-find", "ripgrep");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(h.chromeSource), false);
  assert.equal(existsSync(h.ubuntuSource), false);
  assert.deepEqual(h.events(), [
    "systemctl stop apt-daily.timer apt-daily-upgrade.timer",
    "systemd-run --property=After=apt-daily.service apt-daily-upgrade.service --wait /bin/true",
    "apt-get -o Acquire::Retries=3 install -y fd-find ripgrep",
  ]);
});

await test("restores a missing hosted Ubuntu archive once before installing the requested extras", (t) => {
  const h = harness(t, { systemd: false, hosted: true, lockRootTrailingSlash: true });
  const result = h.run("zstd", "jq", "librsvg2-bin");
  assert.equal(result.status, 0, result.stderr);
  const sources = readFileSync(h.ubuntuSource, "utf8");
  assert.match(
    sources,
    /URIs: https:\/\/archive\.ubuntu\.com\/ubuntu\/\nSuites: resolute resolute-updates resolute-backports/,
  );
  assert.match(
    sources,
    /URIs: https:\/\/security\.ubuntu\.com\/ubuntu\/\nSuites: resolute-security/,
  );
  assert.equal(
    sources.match(/^Signed-By: \/usr\/share\/keyrings\/ubuntu-archive-keyring\.gpg$/gm)?.length,
    2,
  );
  assert.deepEqual(h.events(), ["apt-get -o Acquire::Retries=3 install -y zstd jq librsvg2-bin"]);
});

await test("preserves an empty ubuntu.sources file on self-hosted runners", (t) => {
  const h = harness(t, { systemd: false, hosted: false });
  writeFileSync(h.ubuntuSource, "");
  const result = h.run("zstd");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(h.ubuntuSource, "utf8"), "");
  assert.deepEqual(h.events(), ["apt-get -o Acquire::Retries=3 install -y zstd"]);
});

await test("preserves a healthy source and aborts the retry on an index error", (t) => {
  const h = harness(t, { systemd: false, hosted: true, updateStatus: 100, installFailures: 1 });
  const existing =
    "Types: deb\nURIs: mirror+file:/etc/apt/apt-mirrors.txt\nSuites: resolute\nComponents: main universe\n";
  writeFileSync(h.ubuntuSource, existing);
  const result = h.run("zstd");
  assert.equal(result.status, 100, result.stderr);
  assert.match(
    result.stderr,
    /apt-install: initial install failed \(exit 100\); refreshing package lists and retrying\n/,
  );
  assert.equal(readFileSync(h.ubuntuSource, "utf8"), existing);
  assert.deepEqual(h.events(), [
    "apt-get -o Acquire::Retries=3 install -y zstd",
    "apt-get -o Acquire::Retries=3 update --error-on=any",
  ]);
});

await test("installs against existing lists and updates only after an install failure with stderr retry log", (t) => {
  const h = harness(t, { systemd: false });
  const result = h.run("zstd", "jq");
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stderr, /initial install failed/);
  assert.deepEqual(h.events(), ["apt-get -o Acquire::Retries=3 install -y zstd jq"]);

  const retried = harness(t, { systemd: false, installFailures: 1 });
  const retriedResult = retried.run("zstd", "jq");
  assert.equal(retriedResult.status, 0, retriedResult.stderr);
  assert.match(
    retriedResult.stderr,
    /apt-install: initial install failed \(exit 100\); refreshing package lists and retrying\n/,
  );
  assert.deepEqual(retried.events(), [
    "apt-get -o Acquire::Retries=3 install -y zstd jq",
    "apt-get -o Acquire::Retries=3 update --error-on=any",
    "apt-get -o Acquire::Retries=3 install -y zstd jq",
  ]);

  const exhausted = harness(t, { systemd: false, installFailures: 2 });
  const exhaustedResult = exhausted.run("zstd", "jq");
  assert.equal(exhaustedResult.status, 100, exhaustedResult.stderr);
  assert.match(
    exhaustedResult.stderr,
    /apt-install: initial install failed \(exit 100\); refreshing package lists and retrying\n/,
  );
  assert.deepEqual(exhausted.events(), [
    "apt-get -o Acquire::Retries=3 install -y zstd jq",
    "apt-get -o Acquire::Retries=3 update --error-on=any",
    "apt-get -o Acquire::Retries=3 install -y zstd jq",
  ]);
});

await test("parses os-release safely without executing commands and supports /usr/lib/os-release fallback", (t) => {
  const nonUbuntu = harness(t, { systemd: false, hosted: true });
  writeFileSync(
    nonUbuntu.osReleasePath,
    'ID=debian\nVERSION_CODENAME=trixie\nPRETTY_NAME="Debian GNU/Linux 13"\n',
  );
  const nonUbuntuResult = nonUbuntu.run("zstd");
  assert.equal(nonUbuntuResult.status, 1);
  assert.match(
    nonUbuntuResult.stderr,
    /Cannot restore the Ubuntu archive for this runner: Debian GNU\/Linux 13 \(amd64\)\./,
  );
  assert.equal(existsSync(nonUbuntu.ubuntuSource), false);
  assert.deepEqual(nonUbuntu.events(), []);

  const incomplete = harness(t, { systemd: false, hosted: true });
  writeFileSync(incomplete.osReleasePath, "NAME=Minimal\n");
  const incompleteResult = incomplete.run("zstd");
  assert.equal(incompleteResult.status, 1);
  assert.doesNotMatch(incompleteResult.stderr, /unbound variable/i);
  assert.match(
    incompleteResult.stderr,
    /Cannot restore the Ubuntu archive for this runner: unknown \(amd64\)\./,
  );
  assert.deepEqual(incomplete.events(), []);

  const missing = harness(t, { systemd: false, hosted: true });
  rmSync(missing.osReleasePath);
  const missingResult = missing.run("zstd");
  assert.equal(missingResult.status, 1);
  assert.doesNotMatch(missingResult.stderr, /unbound variable/i);
  assert.match(
    missingResult.stderr,
    /Cannot restore the Ubuntu archive for this runner: unknown \(amd64\)\./,
  );

  const injected = harness(t, { systemd: false, hosted: true });
  const marker = join(injected.root, "pwned");
  writeFileSync(
    injected.osReleasePath,
    `ID=ubuntu\nVERSION_CODENAME=$(touch "${marker}")\nPRETTY_NAME="$(touch "${marker}")"\n$(touch "${marker}")=1\n`,
  );
  const injectedResult = injected.run("zstd");
  assert.equal(injectedResult.status, 1);
  assert.equal(existsSync(marker), false);
  assert.deepEqual(injected.events(), []);

  const fallback = harness(t, { systemd: false, hosted: true });
  rmSync(fallback.osReleasePath);
  mkdirSync(dirname(fallback.usrLibOsReleasePath), { recursive: true });
  writeFileSync(
    fallback.usrLibOsReleasePath,
    "ID='ubuntu'\nVERSION_CODENAME='noble'\nPRETTY_NAME='Ubuntu 24.04'",
  );
  const fallbackResult = fallback.run("zstd");
  assert.equal(fallbackResult.status, 0, fallbackResult.stderr);
  assert.match(
    readFileSync(fallback.ubuntuSource, "utf8"),
    /Suites: noble noble-updates noble-backports/,
  );
});

await test("atomically replaces a symlinked ubuntu.sources with mode 0644 even under umask 077", (t) => {
  const h = harness(t, { systemd: false, hosted: true });
  const victim = join(h.root, "victim.txt");
  writeFileSync(victim, "");
  rmSync(dirname(h.ubuntuSource), { recursive: true, force: true });
  mkdirSync(dirname(h.ubuntuSource), { recursive: true, mode: 0o700 });
  symlinkSync(victim, h.ubuntuSource);

  const result = h.runWithUmask("077", "zstd");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(lstatSync(h.ubuntuSource).isSymbolicLink(), false);
  assert.equal(lstatSync(h.ubuntuSource).isFile(), true);
  assert.equal(statSync(h.ubuntuSource).mode & 0o777, 0o644);
  assert.equal(statSync(dirname(h.ubuntuSource)).mode & 0o777, 0o755);
  assert.equal(readFileSync(victim, "utf8"), "");
  assert.deepEqual(readdirSync(dirname(h.ubuntuSource)), ["ubuntu.sources"]);
});

await test("replaces a symlink pointing to an external directory at ubuntu.sources without touching it", (t) => {
  const h = harness(t, { systemd: false, hosted: true });
  const externalDir = join(h.root, "external-dir");
  mkdirSync(externalDir, { recursive: true });
  rmSync(dirname(h.ubuntuSource), { recursive: true, force: true });
  mkdirSync(dirname(h.ubuntuSource), { recursive: true, mode: 0o700 });
  symlinkSync(externalDir, h.ubuntuSource);

  const result = h.runWithUmask("077", "zstd");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(lstatSync(h.ubuntuSource).isSymbolicLink(), false);
  assert.equal(lstatSync(h.ubuntuSource).isFile(), true);
  assert.equal(statSync(h.ubuntuSource).mode & 0o777, 0o644);
  assert.match(readFileSync(h.ubuntuSource, "utf8"), /^Types: deb\n/);
  assert.deepEqual(readdirSync(externalDir), []);
  assert.deepEqual(readdirSync(dirname(h.ubuntuSource)), ["ubuntu.sources"]);
  assert.deepEqual(h.events(), ["apt-get -o Acquire::Retries=3 install -y zstd"]);
});

await test("refuses to replace a real directory at ubuntu.sources and cleans up the staged temp file", (t) => {
  const h = harness(t, { systemd: false, hosted: true });
  mkdirSync(h.ubuntuSource, { recursive: true });

  const result = h.run("zstd");
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Refusing to replace directory/);
  assert.equal(lstatSync(h.ubuntuSource).isDirectory(), true);
  assert.deepEqual(readdirSync(h.ubuntuSource), []);
  assert.deepEqual(readdirSync(dirname(h.ubuntuSource)), ["ubuntu.sources"]);
  assert.deepEqual(h.events(), []);
});

await test("enforces ASCII-only codename and package regex checks under LC_ALL=en_US.UTF-8", (t) => {
  const badCodename = harness(t, {
    systemd: false,
    hosted: true,
    extraEnv: { LC_ALL: "en_US.UTF-8" },
  });
  writeFileSync(
    badCodename.osReleasePath,
    'ID=ubuntu\nVERSION_CODENAME=Resolute\nPRETTY_NAME="Ubuntu 26.04"\n',
  );
  const badCodenameResult = badCodename.run("zstd");
  assert.equal(badCodenameResult.status, 1);
  assert.match(badCodenameResult.stderr, /Cannot restore the Ubuntu archive/);
  assert.deepEqual(badCodename.events(), []);

  const upperPkg = harness(t, {
    systemd: false,
    useLockRoot: false,
    installed: { Ripgrep: "install ok installed" },
    extraEnv: { LC_ALL: "en_US.UTF-8" },
  });
  const upperPkgResult = upperPkg.run("Ripgrep");
  assert.equal(upperPkgResult.status, 0, upperPkgResult.stderr);
  assert.deepEqual(upperPkg.dpkgQueries(), []);
  assert.deepEqual(upperPkg.events(), [
    "sudo python3",
    "sudo rm",
    "apt-get -o Acquire::Retries=3 install -y Ripgrep",
  ]);
});

await test("refuses to follow a symlinked lock file via O_NOFOLLOW", (t) => {
  const h = harness(t, { systemd: false });
  const target = join(h.root, "lock-target");
  writeFileSync(target, "original\n");
  symlinkSync(target, join(h.lockRoot, "var/lib/dpkg/lock-frontend"));

  const result = h.run("zstd");
  assert.notEqual(result.status, 0);
  assert.equal(readFileSync(target, "utf8"), "original\n");
  assert.deepEqual(h.events(), []);
});

await test("blocks on an active dpkg lock, logs wait to stderr, and repairs empty hosted Ubuntu source", async (t) => {
  const h = harness(t, { systemd: false, hosted: true, lockRootTrailingSlash: true });
  writeFileSync(h.ubuntuSource, "");
  const listsLockFile = join(h.lockRoot, "var/lib/apt/lists/lock");
  const dpkgLockFile = join(h.lockRoot, "var/lib/dpkg/lock-frontend");
  const readyFile = join(h.lockRoot, "holder-ready");

  // apt-install.sh locks lists/lock first and holds it while blocking on dpkg/lock-frontend.
  // Probing lists/lock with LOCK_EX | LOCK_NB proves kernel-level contention before releasing.
  const holder = spawn(
    h.realPython,
    [
      "-c",
      `import errno, fcntl, os, pathlib, sys, time
dpkg_fd = os.open(sys.argv[2], os.O_RDWR | os.O_CREAT, 0o640)
fcntl.lockf(dpkg_fd, fcntl.LOCK_EX)
pathlib.Path(sys.argv[3]).write_text("locked\\n")
deadline = time.monotonic() + 5.0
contended = False
while time.monotonic() < deadline:
    probe_fd = os.open(sys.argv[1], os.O_RDWR | os.O_CREAT, 0o640)
    try:
        fcntl.lockf(probe_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        fcntl.lockf(probe_fd, fcntl.LOCK_UN)
    except OSError as exc:
        if exc.errno in (errno.EACCES, errno.EAGAIN):
            contended = True
            break
        raise
    finally:
        os.close(probe_fd)
    time.sleep(0.01)
if not contended:
    sys.exit(2)
if pathlib.Path(sys.argv[5]).stat().st_size != 0:
    sys.exit(3)
with open(sys.argv[4], "a") as out:
    out.write("contended holder released\\n")
os.close(dpkg_fd)`,
      listsLockFile,
      dpkgLockFile,
      readyFile,
      h.log,
      h.ubuntuSource,
    ],
    { stdio: "inherit" },
  );
  t.after(() => {
    if (holder.exitCode === null && holder.signalCode === null) {
      holder.kill("SIGKILL");
    }
  });

  /** @type {Error|null} */
  let holderFailure = null;
  const checkHolder = () => {
    if (holderFailure !== null) {
      throw holderFailure;
    }
  };
  /** @type {Promise<number|null>} */
  const holderDone = new Promise((resolve, reject) => {
    holder.once("error", (err) => {
      holderFailure = err;
      reject(err);
    });
    holder.once("close", (code, signal) => {
      if (!existsSync(readyFile)) {
        holderFailure = new Error(
          `lock holder exited before signaling readiness (code=${String(code)}, signal=${String(signal)})`,
        );
      }
      resolve(code);
    });
  });

  const deadline = Date.now() + 5_000;
  while (!existsSync(readyFile)) {
    checkHolder();
    if (Date.now() >= deadline) {
      throw new Error("Timed out waiting for lock holder readiness");
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 10);
    });
  }

  const child = spawn("bash", [script, "zstd"], { env: h.env, stdio: "pipe" });
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }
  });
  const childStdoutDone = drainStream(child.stdout);
  const childStderrDone = drainStream(child.stderr);
  /** @type {Promise<number|null>} */
  const childDone = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });

  const [holderCode, childCode, childStdout, childStderr] = await Promise.all([
    holderDone,
    childDone,
    childStdoutDone,
    childStderrDone,
  ]);
  assert.equal(holderCode, 0, childStderr);
  assert.equal(childCode, 0, childStderr);
  assert.match(childStdout, /Restoring missing Ubuntu APT sources for resolute from Canonical\./);
  assert.ok(
    childStderr.includes(`Waiting for APT/dpkg lock: ${dpkgLockFile}\n`),
    `expected lock wait message in stderr, got: ${childStderr}`,
  );
  assert.match(readFileSync(h.ubuntuSource, "utf8"), /^Types: deb\n/);
  assert.deepEqual(h.events(), [
    "contended holder released",
    "apt-get -o Acquire::Retries=3 install -y zstd",
  ]);
});

await test("skips systemd, locks, sudo, and apt-get when all plain packages are already installed", (t) => {
  const h = harness(t, {
    useLockRoot: false,
    installed: {
      "fd-find": "install ok installed",
      ripgrep: "install ok installed",
      "libcap2-bin": "install ok installed",
    },
  });
  const result = h.run("fd-find", "ripgrep", "libcap2-bin", "fd-find");
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(h.dpkgQueries(), ["fd-find ripgrep libcap2-bin fd-find"]);
  assert.deepEqual(h.events(), []);
});

await test("falls through to apt-get install when a package is missing or not fully installed", (t) => {
  const missing = harness(t, {
    systemd: false,
    useLockRoot: false,
    installed: { "fd-find": "install ok installed" },
  });
  const missingResult = missing.run("fd-find", "ripgrep");
  assert.equal(missingResult.status, 0, missingResult.stderr);
  assert.deepEqual(missing.dpkgQueries(), ["fd-find ripgrep"]);
  assert.deepEqual(missing.events(), [
    "sudo python3",
    "sudo rm",
    "apt-get -o Acquire::Retries=3 install -y fd-find ripgrep",
  ]);

  const configFilesOnly = harness(t, {
    systemd: false,
    useLockRoot: false,
    installed: {
      "fd-find": "install ok installed",
      zstd: "deinstall ok config-files",
    },
  });
  const partialResult = configFilesOnly.run("fd-find", "zstd");
  assert.equal(partialResult.status, 0, partialResult.stderr);
  assert.deepEqual(configFilesOnly.dpkgQueries(), ["fd-find zstd"]);
  assert.deepEqual(configFilesOnly.events(), [
    "sudo python3",
    "sudo rm",
    "apt-get -o Acquire::Retries=3 install -y fd-find zstd",
  ]);
});

await test("falls through for flags, version specifiers, .deb paths, and PI_APT_LOCK_ROOT", (t) => {
  const nonPlainCases = [
    ["--no-install-recommends", "zstd"],
    ["zstd=1.5.5+dfsg2-2build1"],
    ["zstd", "zstd=1.5.5+dfsg2-2build1"],
    ["./local.deb"],
    ["local.deb"],
  ];
  for (const args of nonPlainCases) {
    const h = harness(t, {
      systemd: false,
      useLockRoot: false,
      installed: {
        zstd: "install ok installed",
        "--no-install-recommends": "install ok installed",
        "zstd=1.5.5+dfsg2-2build1": "install ok installed",
        "./local.deb": "install ok installed",
        "local.deb": "install ok installed",
      },
    });
    const result = h.run(...args);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(h.dpkgQueries(), []);
    assert.deepEqual(h.events(), [
      "sudo python3",
      "sudo rm",
      `apt-get -o Acquire::Retries=3 install -y ${args.join(" ")}`,
    ]);
  }

  const locked = harness(t, {
    systemd: false,
    useLockRoot: true,
    installed: {
      "fd-find": "install ok installed",
      ripgrep: "install ok installed",
    },
  });
  const lockedResult = locked.run("fd-find", "ripgrep");
  assert.equal(lockedResult.status, 0, lockedResult.stderr);
  assert.deepEqual(locked.dpkgQueries(), []);
  assert.deepEqual(locked.events(), ["apt-get -o Acquire::Retries=3 install -y fd-find ripgrep"]);
});

await test("rejects restoring hosted Ubuntu sources on non-amd64 architectures", (t) => {
  const h = harness(t, { systemd: false, hosted: true, dpkgArch: "arm64" });
  const result = h.run("zstd");
  assert.equal(result.status, 1);
  assert.match(
    result.stderr,
    /Cannot restore the Ubuntu archive for this runner: Ubuntu 26\.04 \(arm64\)\./,
  );
  assert.equal(existsSync(h.ubuntuSource), false);
  assert.deepEqual(h.events(), []);
});

await test("retries blocking fcntl lockf when non-blocking acquire raises EACCES", (t) => {
  const pyHookDir = mkdtempSync(join(tmpdir(), "pi-apt-eacces-"));
  t.after(() => rmSync(pyHookDir, { recursive: true, force: true }));
  const hookLog = join(pyHookDir, "lockf.log");
  writeFileSync(
    join(pyHookDir, "sitecustomize.py"),
    `import errno, fcntl, os
_orig_lockf = fcntl.lockf
_raised = False
def _wrapped_lockf(fd, cmd, *args, **kwargs):
    global _raised
    if not _raised and (cmd & fcntl.LOCK_NB):
        _raised = True
        with open(os.environ["PI_TEST_LOCKF_LOG"], "a", encoding="utf-8") as out:
            out.write("eacces\\n")
        raise PermissionError(errno.EACCES, "lock contended")
    if (cmd & fcntl.LOCK_NB) == 0:
        with open(os.environ["PI_TEST_LOCKF_LOG"], "a", encoding="utf-8") as out:
            out.write("blocking\\n")
    return _orig_lockf(fd, cmd, *args, **kwargs)
fcntl.lockf = _wrapped_lockf
`,
  );
  const h = harness(t, {
    systemd: false,
    extraEnv: { PYTHONPATH: pyHookDir, PI_TEST_LOCKF_LOG: hookLog },
  });
  const listsLockFile = join(h.lockRoot, "var/lib/apt/lists/lock");
  const result = h.run("zstd");
  assert.equal(result.status, 0, result.stderr);
  assert.ok(
    result.stderr.includes(`Waiting for APT/dpkg lock: ${listsLockFile}\n`),
    `expected lock wait message in stderr, got: ${result.stderr}`,
  );
  assert.deepEqual(readFileSync(hookLog, "utf8").trim().split("\n"), ["eacces", "blocking"]);
  assert.deepEqual(h.events(), ["apt-get -o Acquire::Retries=3 install -y zstd"]);
});

await test("tolerates non-zero exit from systemctl stop apt timers", (t) => {
  const h = harness(t, { systemd: true });
  writeTool(
    h.bin,
    "systemctl",
    `printf 'systemctl %s\\n' "$*" >> "${h.log}"
exit 5`,
  );
  const result = h.run("zstd");
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(h.events(), [
    "systemctl stop apt-daily.timer apt-daily-upgrade.timer",
    "systemd-run --property=After=apt-daily.service apt-daily-upgrade.service --wait /bin/true",
    "apt-get -o Acquire::Retries=3 install -y zstd",
  ]);
});

await test("falls through when dpkg-query exits 0 with empty stdout", (t) => {
  const h = harness(t, { systemd: false, useLockRoot: false });
  writeTool(h.bin, "dpkg-query", `printf '%s\\n' "$*" >> "${h.dpkgLog}"`);
  const result = h.run("zstd");
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(h.dpkgQueries(), ["-W -f=${Status}\\n -- zstd"]);
  assert.deepEqual(h.events(), [
    "sudo python3",
    "sudo rm",
    "apt-get -o Acquire::Retries=3 install -y zstd",
  ]);
});

for (const [signal, expectedCode] of /** @type {const} */ ([
  ["SIGHUP", 129],
  ["SIGINT", 130],
  ["SIGTERM", 143],
])) {
  for (const tool of ["python3", "tee"]) {
    await test(
      `reaps live ${tool} child and exits ${expectedCode} on external ${signal}`,
      { timeout: 5_000 },
      async (t) => {
        const h = harness(t, { systemd: false, hosted: true });
        writeTool(
          h.bin,
          tool,
          `[ -f "$${tool === "python3" ? 1 : 2}" ]
printf 'ready %s\\n' "$$" >&2
exec sleep 60`,
        );

        const child = spawn("bash", [script, "zstd"], { env: h.env, stdio: "pipe" });
        const lines = createInterface({ input: child.stderr });
        /** @type {number | undefined} */
        let toolPid;
        t.after(() => {
          if (child.exitCode === null && child.signalCode === null) {
            child.kill("SIGKILL");
          }
          if (toolPid !== undefined) {
            try {
              process.kill(toolPid, "SIGKILL");
            } catch (error) {
              assert.ok(error instanceof Error && "code" in error);
              assert.equal(error.code, "ESRCH");
            }
          }
          lines.close();
        });

        for await (const line of lines) {
          const match = /^ready ([1-9]\d*)$/.exec(line);
          if (match === null) {
            continue;
          }
          const pid = Number(match[1]);
          toolPid = pid;
          assert.equal(process.kill(pid, 0), true);
          const sourcesDir = dirname(h.ubuntuSource);
          if (tool === "tee") {
            const [staged, ...rest] = readdirSync(sourcesDir);
            assert.match(staged ?? "", /^ubuntu\.sources\./);
            assert.deepEqual(rest, []);
          }
          const exited = once(child, "exit");
          assert.equal(child.kill(signal), true);
          assert.deepEqual(await exited, [expectedCode, null]);
          assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
          toolPid = undefined;
          assert.deepEqual(
            readdirSync(sourcesDir),
            tool === "tee" ? [] : ["google-chrome.sources"],
          );
          assert.deepEqual(h.events(), []);
          return;
        }
        assert.fail(`${tool} exited before reporting readiness`);
      },
    );
  }
}
