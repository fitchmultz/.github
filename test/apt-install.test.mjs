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

function harness(t, { systemd = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), "pi-apt-install-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, "bin");
  const lockRoot = join(root, "fs");
  const systemdRoot = join(root, "systemd");
  const log = join(root, "events.log");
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
  writeFileSync(chromeSource, "stale\n");
  if (systemd) mkdirSync(systemdRoot, { recursive: true });

  const writeTool = (name, body) => {
    const target = join(bin, name);
    writeFileSync(target, `#!/usr/bin/env bash\nset -euo pipefail\n${body}\n`);
    chmodSync(target, 0o755);
  };

  writeTool("sudo", 'exec "$@"');
  writeTool("systemctl", `printf 'systemctl %s\\n' "$*" >> "${log}"`);
  writeTool("systemd-run", `printf 'systemd-run %s\\n' "$*" >> "${log}"`);
  writeTool("apt-get", `printf 'apt-get %s\\n' "$*" >> "${log}"`);

  const env = {
    PATH: `${bin}:/usr/bin:/bin`,
    HOME: root,
    PI_APT_SYSTEMD_ROOT: systemdRoot,
    PI_APT_LOCK_ROOT: lockRoot,
  };

  return {
    env,
    lockRoot,
    chromeSource,
    log,
    events: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []),
  };
}

test("stops apt timers, waits on units and kernel locks once, then runs update and install", (t) => {
  const h = harness(t);
  const result = spawnSync("bash", [script, "fd-find", "ripgrep"], {
    encoding: "utf8",
    env: h.env,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(h.chromeSource), false);
  assert.deepEqual(h.events(), [
    "systemctl stop apt-daily.timer apt-daily-upgrade.timer",
    "systemd-run --property=After=apt-daily.service apt-daily-upgrade.service --wait /bin/true",
    "apt-get -o Acquire::Retries=3 update",
    "apt-get -o Acquire::Retries=3 install -y fd-find ripgrep",
  ]);
});

test("blocks in kernel fcntl lock until an active dpkg lock-frontend holder exits", async (t) => {
  const h = harness(t, { systemd: false });
  const lockFile = join(h.lockRoot, "var/lib/dpkg/lock-frontend");
  const readyFile = join(h.lockRoot, "holder-ready");

  const holder = spawn(
    "python3",
    [
      "-c",
      `import fcntl, os, pathlib, sys, time
fd = os.open(sys.argv[1], os.O_RDWR | os.O_CREAT, 0o640)
fcntl.lockf(fd, fcntl.LOCK_EX)
pathlib.Path(sys.argv[2]).write_text("locked\\n")
time.sleep(0.25)
with open(sys.argv[3], "a") as out:
    out.write("holder released\\n")
os.close(fd)`,
      lockFile,
      readyFile,
      h.log,
    ],
    { stdio: "inherit" },
  );

  while (!existsSync(readyFile)) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }

  const child = spawn("bash", [script, "zstd"], { env: h.env, stdio: "pipe" });
  const [holderCode, childCode] = await Promise.all([
    new Promise((resolve) => holder.on("close", resolve)),
    new Promise((resolve) => child.on("close", resolve)),
  ]);
  assert.equal(holderCode, 0);
  assert.equal(childCode, 0);
  assert.deepEqual(h.events(), [
    "holder released",
    "apt-get -o Acquire::Retries=3 update",
    "apt-get -o Acquire::Retries=3 install -y zstd",
  ]);
});
