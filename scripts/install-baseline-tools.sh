#!/usr/bin/env bash
set -euo pipefail

case "$(uname -m)" in
  x86_64|amd64)
    shellcheck_arch=x86_64
    shellcheck_sha=28827970d4166f58329182a0593f506ea54b40e34f18414ff43392baff9dc754
    actionlint_arch=amd64
    actionlint_sha=8aca8db96f1b94770f1b0d72b6dddcb1ebb8123cb3712530b08cc387b349a3d8
    ruff_arch=x86_64
    ruff_sha=eb8f0373b712c82e328f85665d1db98ca3442c7e3a7bf6ba64bc9cbaaf94d5d5
    ;;
  aarch64|arm64)
    shellcheck_arch=aarch64
    shellcheck_sha=ce1d8583a588c1065afc6808ee2d80746d463228323281e625300b3c5df35491
    actionlint_arch=arm64
    actionlint_sha=325e971b6ba9bfa504672e29be93c24981eeb1c07576d730e9f7c8805afff0c6
    ruff_arch=aarch64
    ruff_sha=331d7d3e4a1c2f2faf54336f796c5b77f31befd57fab370b9eeec02b29c46e19
    ;;
  *)
    printf 'Unsupported Linux architecture: %s\n' "$(uname -m)" >&2
    exit 1
    ;;
esac

directory=$(mktemp -d "$RUNNER_TEMP/baseline.XXXXXXXX")
download=
cleanup() {
  if [[ -n "$download" ]]; then
    kill "$download" 2>/dev/null || true
    wait "$download" 2>/dev/null || true
  fi
  rm -rf -- "$directory"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
cd "$directory"
mkdir bin
fetch() {
  curl -fsSL --retry 3 -o "$1" "$2" &
  download=$!
  wait "$download"
  download=
  printf '%s  %s\n' "$3" "$1" | sha256sum -c -
  tar -xf "$1" "$4"
  mv -- "$4" bin/
  rm -- "$1"
}

# SC2337 requires ShellCheck 0.12 or newer.
fetch shellcheck.tar.xz \
  "https://github.com/koalaman/shellcheck/releases/download/v0.12.0/shellcheck-v0.12.0.linux.${shellcheck_arch}.tar.xz" \
  "$shellcheck_sha" shellcheck-v0.12.0/shellcheck
fetch actionlint.tar.gz \
  "https://github.com/rhysd/actionlint/releases/download/v1.7.12/actionlint_1.7.12_linux_${actionlint_arch}.tar.gz" \
  "$actionlint_sha" actionlint
fetch ruff.tar.gz \
  "https://github.com/astral-sh/ruff/releases/download/0.17.8/ruff-${ruff_arch}-unknown-linux-gnu.tar.gz" \
  "$ruff_sha" "ruff-${ruff_arch}-unknown-linux-gnu/ruff"
{
  echo "SHELLCHECK=$PWD/bin/shellcheck"
  echo "ACTIONLINT=$PWD/bin/actionlint"
  echo "RUFF=$PWD/bin/ruff"
} >> "$GITHUB_ENV"
echo "$PWD/bin" >> "$GITHUB_PATH"
# Later steps use these binaries until the runner clears RUNNER_TEMP.
trap - EXIT INT TERM
