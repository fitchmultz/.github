import { join } from "node:path";
import { installDarwinMvShim, writeTool } from "./shell-tools.mjs";
import { readLines, shellSandbox } from "./shell-sandbox.mjs";

/**
 * @param {import("node:test").TestContext} t
 * @param {{ resolver?: "absent" | "inactive" | "active", domainOutput?: string,
 *   noResolvectl?: boolean, domainFailure?: boolean, flushFailure?: boolean,
 *   queryFailure?: boolean }} [options]
 */
export function dnsSandbox(
  t,
  {
    resolver = "active",
    domainOutput = "Global:\nLink 2 (eth0):\n",
    noResolvectl = false,
    domainFailure = false,
    flushFailure = false,
    queryFailure = false,
  } = {},
) {
  const shell = shellSandbox(t, "setup-linux-dns", [
    "awk",
    "bash",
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
  const { root, bin } = shell;
  const etc = join(root, "etc");
  const dropinDir = join(etc, "systemd/resolved.conf.d");
  const dropin = join(dropinDir, "ci-dns.conf");
  const log = join(root, "resolver-calls");
  writeTool(
    bin,
    "sudo",
    `mapped=()
for arg in "$@"; do
  mapped+=("\${arg/#\\/etc\\//${etc}/}")
done
exec "\${mapped[@]}"`,
  );
  installDarwinMvShim(bin);

  if (resolver !== "absent") {
    writeTool(
      bin,
      "systemctl",
      `case "$1" in
  is-active) exit ${resolver === "active" ? 0 : 3} ;;
  restart) [[ -s "${dropin}" ]]; printf 'restart %s\\n' "$2" >> "${log}" ;;
  *) exit 99 ;;
esac`,
    );
  }
  if (!noResolvectl) {
    writeTool(
      bin,
      "resolvectl",
      `case "$1" in
  domain) ${
    domainFailure ? "echo 'resolver unavailable' >&2; exit 7" : 'printf "%s" "$PI_TEST_DOMAINS"'
  } ;;
  flush-caches) echo flush-caches >> "${log}"; exit ${flushFailure ? 1 : 0} ;;
  query) printf '%s\\n' "$*" >> "${log}"
    ${queryFailure ? "echo 'DNS lookup failed' >&2; exit 8" : ":"} ;;
  *) exit 99 ;;
esac`,
    );
  }
  shell.env["PI_TEST_DOMAINS"] = domainOutput;
  return { ...shell, dropinDir, dropin, calls: () => readLines(log) };
}
