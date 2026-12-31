import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { readLines, shellSandbox } from "./shell-sandbox.mjs";
import { writeTool } from "./shell-tools.mjs";

/**
 * @param {import("node:test").TestContext} t
 * @param {{ os?: string, arch?: string, failure?: "download" | "checksum" | "extract" }} [options]
 */
export function baselineSandbox(t, { os = "Linux", arch = "x86_64", failure } = {}) {
  const h = shellSandbox(t, "install-baseline-tools");
  const { root, bin, env } = h;
  const runnerTemp = join(root, "runner-temp");
  const githubEnv = join(root, "github-env");
  const githubPath = join(root, "github-path");
  const downloads = join(root, "downloads");
  const verified = join(root, "verified");
  mkdirSync(runnerTemp);
  mkdirSync(verified);
  env["RUNNER_TEMP"] = runnerTemp;
  env["GITHUB_ENV"] = githubEnv;
  env["GITHUB_PATH"] = githubPath;
  for (const tool of ["shellcheck", "actionlint", "ruff", "ty"]) {
    writeTool(bin, tool, "exit 1");
  }
  writeTool(bin, "uname", `case "$1" in -s) echo "${os}";; -m) echo "${arch}";; *) exit 99;; esac`);

  writeTool(
    bin,
    "curl",
    `args=" $* "
[[ "$args" == *" --proto =https "* && "$args" == *" --proto-redir =https "* ]]
[[ "$args" == *" --tlsv1.2 "* && "$args" == *" --connect-timeout "* && "$args" == *" --max-time "* && "$args" == *" --retry "* ]]
while [[ "$1" != -o ]]; do shift; done
archive="$2"
url="\${@: -1}"
[[ "$url" == https://github.com/* ]]
echo "$url" >> "${downloads}"
if [[ "$archive" == actionlint.tar.gz ]]; then
  ${failure === "download" ? "echo 'curl: download failed' >&2; exit 22" : ":"}
fi
printf '%s\\n' "$url" > "$archive"`,
  );

  writeTool(
    bin,
    "sha256sum",
    `[[ "$*" == "-c -" ]]
read -r checksum archive
[[ "$checksum" =~ ^[0-9a-f]{64}$ && -s "$archive" ]]
if [[ "$archive" == actionlint.tar.gz ]]; then
  ${failure === "checksum" ? "echo 'actionlint.tar.gz: FAILED' >&2; exit 1" : ":"}
fi
printf '%s\\n' "$checksum" > "${verified}/$archive"`,
  );

  writeTool(
    bin,
    "tar",
    `[[ " $* " == *" --no-same-owner "* && " $* " == *" -- "* && -f "${verified}/$2" ]]
if [[ "$2" == actionlint.tar.gz ]]; then
  ${failure === "extract" ? "echo 'tar: corrupt archive' >&2; exit 2" : ":"}
fi
member="\${@: -1}"
mkdir -p "$(dirname -- "$member")"
printf '%s %s %s\\n' "$(< "$2")" "$(< "${verified}/$2")" "$member" > "$member"
chmod 0755 "$member"`,
  );

  return {
    ...h,
    runnerTemp,
    githubEnv,
    githubPath,
    downloads: () => readLines(downloads),
    toolBin: () => readFileSync(githubPath, "utf8").trimEnd().split("\n").at(-1) ?? "",
  };
}
