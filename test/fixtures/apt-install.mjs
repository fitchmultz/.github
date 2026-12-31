import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { installDarwinMvShim, writeTool } from "./shell-tools.mjs";
import { readLines, shellSandbox } from "./shell-sandbox.mjs";

/**
 * @param {import("node:test").TestContext} t
 * @param {{ hosted?: boolean, systemd?: boolean, rooted?: boolean, arch?: string,
 *   installFailures?: number, updateFailure?: boolean, realLocks?: boolean }} [options]
 */
export function aptSandbox(
  t,
  {
    hosted = false,
    systemd = false,
    rooted = true,
    arch = "amd64",
    installFailures = 0,
    updateFailure = false,
    realLocks = false,
  } = {},
) {
  const shell = shellSandbox(t, "apt-install");
  const { root, bin, env } = shell;
  const fs = join(root, "fs");
  const systemdRoot = join(root, "systemd");
  const sourcesDir = join(fs, "etc/apt/sources.list.d");
  const chromeSource = join(sourcesDir, "google-chrome.sources");
  const osRelease = join(fs, "etc/os-release");
  const log = join(root, "events");
  for (const dir of [
    sourcesDir,
    join(fs, "var/lib/dpkg"),
    join(fs, "var/lib/apt/lists"),
    join(fs, "var/cache/apt/archives"),
  ]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(chromeSource, "stale\n");
  writeFileSync(osRelease, 'ID=ubuntu\nVERSION_CODENAME=resolute\nPRETTY_NAME="Ubuntu 26.04"\n');
  if (systemd) {
    mkdirSync(systemdRoot);
  }
  env["PI_APT_SYSTEMD_ROOT"] = systemdRoot;
  env["RUNNER_ENVIRONMENT"] = hosted ? "github-hosted" : "self-hosted";
  if (rooted) {
    env["PI_APT_LOCK_ROOT"] = `${fs}/`;
  }

  writeTool(
    bin,
    "sudo",
    `case "$1" in
  apt-get|systemctl|systemd-run) exec "$@" ;;
  python3)
    ${rooted ? `[[ "$3" == "${fs}" ]] && exec "$@"` : `echo sudo >> "${log}"; exit 0`}
    ;;
  chmod|install|mktemp|mv|rm|tee|test)
    ${
      rooted
        ? `for arg in "\${@:2}"; do [[ "$arg" != /* || "$arg" == "${fs}/"* ]] || exit 99; done
    exec "$@"`
        : `[[ "$1" == rm ]] && exit 0`
    }
    ;;
esac
exit 99`,
  );
  installDarwinMvShim(bin);
  writeTool(bin, "dpkg", `echo "${arch}"`);
  writeTool(bin, "dpkg-query", "exit 1");
  if (!realLocks) {
    writeTool(bin, "python3", ":");
  }
  writeTool(bin, "systemctl", `printf 'systemctl %s\\n' "$*" >> "${log}"`);
  writeTool(bin, "systemd-run", `printf 'systemd-run %s\\n' "$*" >> "${log}"`);
  writeTool(
    bin,
    "apt-get",
    `if [[ "$1" == -o ]]; then shift 2; fi
printf '%s\\n' "$*" >> "${log}"
case "$1" in
  install)
    count=0
    if [[ -f "${log}.count" ]]; then read -r count < "${log}.count"; fi
    echo "$((count + 1))" > "${log}.count"
    if (( count < ${installFailures} )); then exit 100; fi
    ;;
  update) ${updateFailure ? "exit 101" : ":"} ;;
  *) exit 99 ;;
esac`,
  );

  return {
    ...shell,
    fs,
    log,
    osRelease,
    sourcesDir,
    chromeSource,
    ubuntuSource: join(sourcesDir, "ubuntu.sources"),
    events: () => readLines(log),
    /** @param {string} body */
    dpkgQuery: (body) => writeTool(bin, "dpkg-query", body),
  };
}
