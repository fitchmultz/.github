#!/usr/bin/env bash
set -euo pipefail

# GitHub-hosted Ubuntu and the isolated home Linux runners are x86-64.
cd "$(mktemp -d "$RUNNER_TEMP/baseline.XXXXXXXX")"
fetch() {
  curl -fsSL --retry 3 -o "$1" "$2"
  printf '%s  %s\n' "$3" "$1" | sha256sum -c -
  tar -xf "$1" "$4"
}

# SC2337 requires ShellCheck 0.12 or newer.
fetch shellcheck.tar.xz \
  https://github.com/koalaman/shellcheck/releases/download/v0.12.0/shellcheck-v0.12.0.linux.x86_64.tar.xz \
  28827970d4166f58329182a0593f506ea54b40e34f18414ff43392baff9dc754 shellcheck-v0.12.0/shellcheck
fetch actionlint.tar.gz \
  https://github.com/rhysd/actionlint/releases/download/v1.7.12/actionlint_1.7.12_linux_amd64.tar.gz \
  8aca8db96f1b94770f1b0d72b6dddcb1ebb8123cb3712530b08cc387b349a3d8 actionlint
fetch ruff.tar.gz \
  https://github.com/astral-sh/ruff/releases/download/0.17.8/ruff-x86_64-unknown-linux-gnu.tar.gz \
  eb8f0373b712c82e328f85665d1db98ca3442c7e3a7bf6ba64bc9cbaaf94d5d5 ruff-x86_64-unknown-linux-gnu/ruff
{
  echo "SHELLCHECK=$PWD/shellcheck-v0.12.0/shellcheck"
  echo "ACTIONLINT=$PWD/actionlint"
  echo "RUFF=$PWD/ruff-x86_64-unknown-linux-gnu/ruff"
} >> "$GITHUB_ENV"
