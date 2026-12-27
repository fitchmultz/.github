import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const script = fileURLToPath(new URL("../scripts/apt-install.sh", import.meta.url));

/** @param {import("node:test").TestContext} t @param {{systemd?:boolean,hosted?:boolean,updateStatus?:number,useLockRoot?:boolean,installed?:Record<string,string>|null,installFailures?:number}} [options] */
function harness(
  t,
  {
    systemd = true,
    hosted = false,
    updateStatus = 0,
    useLockRoot = true,
    installed = null,
    installFailures = 0,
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
  writeFileSync(chromeSource, "stale\n");
  writeFileSync(
    join(lockRoot, "etc/os-release"),
    'ID=ubuntu\nVERSION_CODENAME=resolute\nPRETTY_NAME="Ubuntu 26.04"\n',
  );
  if (systemd) {
    mkdirSync(systemdRoot, { recursive: true });
  }

  /** @param {string} name @param {string} body */
  const writeTool = (name, body) => {
    const target = join(bin, name);
    writeFileSync(target, `#!/usr/bin/env bash\nset -euo pipefail\n${body}\n`);
    chmodSync(target, 0o755);
  };

  if (useLockRoot) {
    writeTool("sudo", 'exec "$@"');
  } else {
    writeTool(
      "sudo",
      `case "\${1:-}" in
  systemctl|systemd-run|apt-get) exec "$@" ;;
  python3|rm) printf 'sudo %s\\n' "$1" >> "${log}"; exit 0 ;;
  *) printf 'unexpected sudo: %s\\n' "$*" >&2; exit 99 ;;
esac`,
    );
  }
  writeTool("systemctl", `printf 'systemctl %s\\n' "$*" >> "${log}"`);
  writeTool("systemd-run", `printf 'systemd-run %s\\n' "$*" >> "${log}"`);
  writeTool("dpkg", '[[ "$*" == "--print-architecture" ]]\nprintf "amd64\\n"');
  writeTool(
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

  const env = {
    PATH: `${bin}:/usr/bin:/bin`,
    HOME: root,
    PI_APT_SYSTEMD_ROOT: systemdRoot,
    RUNNER_ENVIRONMENT: hosted ? "github-hosted" : "self-hosted",
    ...(useLockRoot ? { PI_APT_LOCK_ROOT: lockRoot } : {}),
  };

  return {
    realPython,
    env,
    lockRoot,
    chromeSource,
    ubuntuSource,
    log,
    /** @param {...string} packages */
    run: (...packages) => spawnSync("bash", [script, ...packages], { encoding: "utf8", env }),
    events: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []),
    dpkgQueries: () =>
      existsSync(dpkgLog) ? readFileSync(dpkgLog, "utf8").trim().split("\n") : [],
  };
}

await test("stops apt timers, waits on units and kernel locks once, then runs update and install", (t) => {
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
  const h = harness(t, { systemd: false, hosted: true });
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

await test("preserves a healthy source and aborts the retry on an index error", (t) => {
  const h = harness(t, { systemd: false, hosted: true, updateStatus: 100, installFailures: 1 });
  const existing =
    "Types: deb\nURIs: mirror+file:/etc/apt/apt-mirrors.txt\nSuites: resolute\nComponents: main universe\n";
  writeFileSync(h.ubuntuSource, existing);
  const result = h.run("zstd");
  assert.equal(result.status, 100, result.stderr);
  assert.equal(readFileSync(h.ubuntuSource, "utf8"), existing);
  assert.deepEqual(h.events(), [
    "apt-get -o Acquire::Retries=3 install -y zstd",
    "apt-get -o Acquire::Retries=3 update --error-on=any",
  ]);
});

await test("installs against existing lists and updates only after an install failure", (t) => {
  const h = harness(t, { systemd: false });
  const result = h.run("zstd", "jq");
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(h.events(), ["apt-get -o Acquire::Retries=3 install -y zstd jq"]);

  const retried = harness(t, { systemd: false, installFailures: 1 });
  const retriedResult = retried.run("zstd", "jq");
  assert.equal(retriedResult.status, 0, retriedResult.stderr);
  assert.deepEqual(retried.events(), [
    "apt-get -o Acquire::Retries=3 install -y zstd jq",
    "apt-get -o Acquire::Retries=3 update --error-on=any",
    "apt-get -o Acquire::Retries=3 install -y zstd jq",
  ]);

  const exhausted = harness(t, { systemd: false, installFailures: 2 });
  const exhaustedResult = exhausted.run("zstd", "jq");
  assert.equal(exhaustedResult.status, 100, exhaustedResult.stderr);
  assert.deepEqual(exhausted.events(), [
    "apt-get -o Acquire::Retries=3 install -y zstd jq",
    "apt-get -o Acquire::Retries=3 update --error-on=any",
    "apt-get -o Acquire::Retries=3 install -y zstd jq",
  ]);
});

await test("blocks on an active dpkg lock before repairing an empty hosted Ubuntu source", async (t) => {
  const h = harness(t, { systemd: false, hosted: true });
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
  /** @type {Promise<number|null>} */
  const childDone = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });

  const [holderCode, childCode] = await Promise.all([holderDone, childDone]);
  assert.equal(holderCode, 0);
  assert.equal(childCode, 0);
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

await test("falls through to apt-get update and install when a package is missing or not fully installed", (t) => {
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
